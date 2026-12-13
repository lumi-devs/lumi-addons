import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { getConfig } from "../config.js";
import { authorHashFor, getSalt } from "../crypto.js";
import {
  banAuthor,
  hasReplyDmOptOut,
  isBanned,
  listRecentConfessions,
  setReplyDmOptOut,
  unbanAuthor,
} from "../data.js";

function createCacheMock() {
  const store = new Map<string, unknown>();
  const getOrLoadCalls: Array<{
    key: string;
    ttlMs: number;
    negativeTtlMs?: number;
  }> = [];
  const deletedKeys: string[] = [];

  const cache = {
    async getOrLoad<V>(
      key: string,
      ttlMs: number,
      loader: () => Promise<V | null>,
      options?: { negativeTtlMs?: number },
    ): Promise<V | null> {
      if (store.has(key)) return (store.get(key) as V | null) ?? null;
      getOrLoadCalls.push({
        key,
        ttlMs,
        ...(options?.negativeTtlMs !== undefined
          ? { negativeTtlMs: options.negativeTtlMs }
          : {}),
      });
      const loaded = await loader();
      store.set(key, loaded);
      return loaded;
    },
    async set(key: string, value: unknown) {
      store.set(key, value);
    },
    async delete(...keys: string[]) {
      for (const key of keys) {
        deletedKeys.push(key);
        store.delete(key);
      }
    },
    namespace() {
      return cache;
    },
    close() {},
  } as unknown as NonNullable<ModuleServices["cache"]>;

  return { cache, store, getOrLoadCalls, deletedKeys };
}

function createServices(
  options: { configValue?: unknown; configError?: Error } = {},
) {
  const cache = createCacheMock();
  const configStore = new Map<string, unknown>();
  const services = createMockModuleServices({
    cache: cache.cache,
    config: {
      async get(guildId, key) {
        if (options.configError) throw options.configError;
        return configStore.get(`${guildId}:${key}`) ?? options.configValue;
      },
      async set(guildId, key, value) {
        configStore.set(`${guildId}:${key}`, value);
      },
      async getAll() {
        return Object.fromEntries(configStore);
      },
      async update(guildId, key, updater) {
        const next = updater(configStore.get(`${guildId}:${key}`));
        configStore.set(`${guildId}:${key}`, next);
        return next;
      },
      async reset(guildId, key) {
        configStore.delete(`${guildId}:${key}`);
      },
    },
  });

  return { services, cache };
}

describe("getSalt caching and double-checked locking", () => {
  it("generates one salt and serves later reads from cache", async () => {
    const { services, cache } = createServices();

    const salt1 = await getSalt(services, "guild-1");
    expect(salt1).toMatch(/^[0-9a-f]{64}$/);
    expect(await services.data.guild("guild-1").get("salt")).toBe(salt1);

    const callsAfterCreate = cache.getOrLoadCalls.length;
    const salt2 = await getSalt(services, "guild-1");
    expect(salt2).toBe(salt1);
    expect(cache.getOrLoadCalls).toHaveLength(callsAfterCreate);
  });

  it("reuses an existing salt without generating a new one", async () => {
    const { services } = createServices();
    await services.data.guild("guild-2").set("salt", "stored-salt-xyz");

    const salt = await getSalt(services, "guild-2");
    expect(salt).toBe("stored-salt-xyz");

    const hash = await authorHashFor(services, "guild-2", "user-1");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps salts isolated per guild", async () => {
    const { services } = createServices();

    const saltA = await getSalt(services, "guild-a");
    const saltB = await getSalt(services, "guild-b");

    expect(saltA).not.toBe(saltB);
    expect(await services.data.guild("guild-a").get("salt")).toBe(saltA);
    expect(await services.data.guild("guild-b").get("salt")).toBe(saltB);
  });
});

describe("getConfig", () => {
  it("parses configured values", async () => {
    const { services } = createServices({
      configValue: {
        confessionChannelId: "123456789012345678",
        cooldownMinutes: 10,
      },
    });

    const cfg1 = await getConfig(services, "guild-1");
    const cfg2 = await getConfig(services, "guild-1");

    expect(cfg1.confessionChannelId).toBe("123456789012345678");
    expect(cfg1.cooldownMinutes).toBe(10);
    expect(cfg2).toEqual(cfg1);
  });

  it("falls back to defaults for invalid config", async () => {
    const { services } = createServices({
      configValue: { cooldownMinutes: "soon" },
    });

    const cfg = await getConfig(services, "guild-1");
    expect(cfg.confessionChannelId).toBeNull();
    expect(cfg.autoThread).toBe(true);
    expect(cfg.cooldownMinutes).toBe(5);
  });

  it("falls back to defaults when config read throws", async () => {
    const { services } = createServices({
      configError: new Error("db down"),
    });

    const cfg = await getConfig(services, "guild-1");
    expect(cfg.confessionChannelId).toBeNull();
    expect(cfg.autoThread).toBe(true);
    expect(cfg.cooldownMinutes).toBe(5);
  });
});

describe("isBanned and reply DM opt-out caching", () => {
  it("caches isBanned and invalidates on banAuthor and unbanAuthor", async () => {
    const { services, cache } = createServices();

    expect(await isBanned(services, "guild-1", "hash-1")).toBe(false);
    expect(await isBanned(services, "guild-1", "hash-1")).toBe(false);
    expect(
      cache.getOrLoadCalls.filter((call) =>
        call.key.startsWith("confessions:ban:"),
      ),
    ).toHaveLength(1);

    await banAuthor(services, "guild-1", "hash-1", 42);
    expect(cache.deletedKeys).toContain("confessions:ban:guild-1:hash-1");

    expect(await isBanned(services, "guild-1", "hash-1")).toBe(true);

    await unbanAuthor(services, "guild-1", "hash-1");
    expect(await isBanned(services, "guild-1", "hash-1")).toBe(false);
  });

  it("caches hasReplyDmOptOut and invalidates on setReplyDmOptOut using authorHash", async () => {
    const { services, cache } = createServices();
    await services.data.guild("guild-1").set("salt", "fixed-salt-for-dmopt");

    const expectedHash = await authorHashFor(services, "guild-1", "user-1");

    expect(await hasReplyDmOptOut(services, "guild-1", "user-1")).toBe(false);
    expect(await hasReplyDmOptOut(services, "guild-1", "user-1")).toBe(false);

    await setReplyDmOptOut(services, "guild-1", "user-1", true);
    expect(cache.deletedKeys).toContain(
      `confessions:dmopt:guild-1:${expectedHash}`,
    );
    expect(
      await services.data.guild("guild-1").get(`dmopt:${expectedHash}`),
    ).not.toBeNull();
    expect(
      await services.data.guild("guild-1").get("dmopt:user-1"),
    ).toBeNull();

    expect(await hasReplyDmOptOut(services, "guild-1", "user-1")).toBe(true);

    await setReplyDmOptOut(services, "guild-1", "user-1", false);
    expect(await hasReplyDmOptOut(services, "guild-1", "user-1")).toBe(false);
  });
});

describe("listRecentConfessions bounded range", () => {
  it("returns empty array when counter is 0", async () => {
    const { services } = createServices();
    const items = await listRecentConfessions(services, "guild-1");
    expect(items).toEqual([]);
  });

  it("queries bounded [counter - 999 .. counter] in descending order", async () => {
    const { services } = createServices();
    const scope = services.data.guild("guild-1");
    await scope.set("counter", 1005);
    for (let n = 1; n <= 1005; n += 1) {
      await scope.set(`c:${n}`, {
        messageId: `msg-${n}`,
        channelId: "ch-1",
        threadId: null,
      });
    }

    const items = await listRecentConfessions(services, "guild-1");
    expect(items).toHaveLength(1000);
    expect(items[0]?.number).toBe(1005);
    expect(items[999]?.number).toBe(6);
  });
});
