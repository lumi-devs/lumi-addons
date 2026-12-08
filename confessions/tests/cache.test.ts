import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { getConfig } from "../config.js";
import {
  authorHashFor,
  banAuthor,
  getSalt,
  hasReplyDmOptOut,
  isBanned,
  listRecentConfessions,
  setReplyDmOptOut,
  unbanAuthor,
} from "../data.js";

function createMockServices(options?: {
  initialData?: Record<string, unknown>;
  configValue?: unknown;
  configError?: Error;
}) {
  const store = new Map<string, unknown>(
    Object.entries(options?.initialData ?? {}),
  );
  const cacheStore = new Map<string, unknown>();

  let moduleDataGetCalls = 0;
  let moduleDataSetCalls = 0;
  let moduleDataDeleteCalls = 0;
  let moduleDataListCalls = 0;
  let lockCalls = 0;
  let configReadCalls = 0;
  const cacheDeletes: string[] = [];

  const dataKey = (guildId: string, targetId: string, key: string) =>
    `${guildId}:${targetId}:${key}`;

  const cache: NonNullable<ModuleServices["cache"]> = {
    async get<V = unknown>(key: string): Promise<V | null> {
      return cacheStore.has(key) ? ((cacheStore.get(key) as V) ?? null) : null;
    },
    async has(key) {
      return cacheStore.has(key);
    },
    async getOrLoad<V = unknown>(
      key: string,
      _ttlMs: number,
      loader: () => Promise<V | null>,
    ): Promise<V | null> {
      if (cacheStore.has(key)) {
        return (cacheStore.get(key) as V) ?? null;
      }
      const loaded = await loader();
      cacheStore.set(key, loaded);
      return loaded;
    },
    async getMany<V = unknown>(
      keys: readonly string[],
    ): Promise<Map<string, V | null>> {
      const out = new Map<string, V | null>();
      for (const k of keys) {
        out.set(k, cacheStore.has(k) ? ((cacheStore.get(k) as V) ?? null) : null);
      }
      return out;
    },
    async getManyOrLoad() {
      return {};
    },
    async set(key, value) {
      cacheStore.set(key, value);
    },
    async setMany() {},
    async delete(...keys) {
      for (const k of keys) {
        cacheDeletes.push(k);
        cacheStore.delete(k);
      }
    },
    async clear() {
      cacheStore.clear();
    },
    onInvalidate() {
      return () => {};
    },
    namespace() {
      return cache;
    },
  };

  const services = {
    moduleName: "confessions",
    cache,
    observability: {
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    },
    moduleConfig: {
      async read() {
        configReadCalls += 1;
        if (options?.configError) throw options.configError;
        return options?.configValue ?? {};
      },
      async save() {},
    },
    helpers: {
      moduleData: {
        async get<T>(guildId: string, _mod: string, targetId: string, key: string) {
          moduleDataGetCalls += 1;
          const fullKey = dataKey(guildId, targetId, key);
          return (store.has(fullKey) ? store.get(fullKey) : null) as T | null;
        },
        async getMany<T>(
          guildId: string,
          _mod: string,
          targetId: string,
          keys: readonly string[],
        ) {
          const result: Record<string, T | null> = {};
          for (const key of keys) {
            const fullKey = dataKey(guildId, targetId, key);
            result[key] = (store.has(fullKey) ? store.get(fullKey) : null) as
              | T
              | null;
          }
          return result;
        },
        async set(
          guildId: string,
          _mod: string,
          targetId: string,
          key: string,
          value: unknown,
        ) {
          moduleDataSetCalls += 1;
          store.set(dataKey(guildId, targetId, key), value);
        },
        async delete(guildId: string, _mod: string, targetId: string, key: string) {
          moduleDataDeleteCalls += 1;
          return store.delete(dataKey(guildId, targetId, key)) ? 1 : 0;
        },
        async list() {
          moduleDataListCalls += 1;
          return [];
        },
      },
      cache: {
        distributed: true,
        async takeLock() {
          lockCalls += 1;
          return async () => {};
        },
        async setNx() {
          return true;
        },
        async del() {},
        async get() {
          return null;
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    store,
    cacheStore,
    cacheDeletes,
    counts: () => ({
      moduleDataGetCalls,
      moduleDataSetCalls,
      moduleDataDeleteCalls,
      moduleDataListCalls,
      lockCalls,
      configReadCalls,
    }),
  };
}

describe("getSalt caching and double-checked locking", () => {
  it("returns cached salt without touching moduleData or acquiring lock", async () => {
    const mock = createMockServices();
    mock.cacheStore.set("confessions:salt:guild-1", "cached-salt-abc");

    const salt = await getSalt(mock.services, "guild-1");
    expect(salt).toBe("cached-salt-abc");
    expect(mock.counts().moduleDataGetCalls).toBe(0);
    expect(mock.counts().lockCalls).toBe(0);
  });

  it("populates cache from moduleData on miss without acquiring lock", async () => {
    const mock = createMockServices({
      initialData: { "guild-2:_:salt": "stored-salt-xyz" },
    });

    const salt1 = await getSalt(mock.services, "guild-2");
    expect(salt1).toBe("stored-salt-xyz");
    expect(mock.counts().moduleDataGetCalls).toBe(1);
    expect(mock.counts().lockCalls).toBe(0);

    const hash = await authorHashFor(mock.services, "guild-2", "user-1");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mock.counts().moduleDataGetCalls).toBe(1);
    expect(mock.counts().lockCalls).toBe(0);
  });

  it("acquires lock only once when creating a new salt, then hits cache", async () => {
    const mock = createMockServices();

    const salt1 = await getSalt(mock.services, "guild-3");
    expect(salt1).toMatch(/^[0-9a-f]{64}$/);
    expect(mock.counts().lockCalls).toBe(1);
    expect(mock.counts().moduleDataSetCalls).toBe(1);

    const salt2 = await getSalt(mock.services, "guild-3");
    expect(salt2).toBe(salt1);
    expect(mock.counts().lockCalls).toBe(1);
    expect(mock.counts().moduleDataGetCalls).toBe(2);
  });
});

describe("getConfig caching", () => {
  it("caches config reads via readTypedConfig", async () => {
    const mock = createMockServices({
      configValue: {
        confessionChannelId: "123456789012345678",
        cooldownMinutes: 10,
      },
    });

    const cfg1 = await getConfig(mock.services, "guild-1");
    const cfg2 = await getConfig(mock.services, "guild-1");

    expect(cfg1.confessionChannelId).toBe("123456789012345678");
    expect(cfg1.cooldownMinutes).toBe(10);
    expect(cfg2).toEqual(cfg1);
    expect(mock.counts().configReadCalls).toBe(1);
  });

  it("falls back to defaults when config read throws", async () => {
    const mock = createMockServices({
      configError: new Error("db down"),
    });

    const cfg = await getConfig(mock.services, "guild-1");
    expect(cfg.confessionChannelId).toBeNull();
    expect(cfg.autoThread).toBe(true);
    expect(cfg.cooldownMinutes).toBe(5);
  });
});

describe("isBanned and reply DM opt-out caching", () => {
  it("caches isBanned and invalidates on banAuthor and unbanAuthor", async () => {
    const mock = createMockServices();

    expect(await isBanned(mock.services, "guild-1", "hash-1")).toBe(false);
    expect(await isBanned(mock.services, "guild-1", "hash-1")).toBe(false);
    expect(mock.counts().moduleDataGetCalls).toBe(1);

    await banAuthor(mock.services, "guild-1", "hash-1", 42);
    expect(mock.cacheDeletes).toContain("confessions:ban:guild-1:hash-1");

    expect(await isBanned(mock.services, "guild-1", "hash-1")).toBe(true);
    expect(mock.counts().moduleDataGetCalls).toBe(2);

    await unbanAuthor(mock.services, "guild-1", "hash-1");
    expect(await isBanned(mock.services, "guild-1", "hash-1")).toBe(false);
    expect(mock.counts().moduleDataGetCalls).toBe(3);
  });

  it("caches hasReplyDmOptOut and invalidates on setReplyDmOptOut using authorHash", async () => {
    const mock = createMockServices({
      initialData: { "guild-1:_:salt": "fixed-salt-for-dmopt" },
    });

    const expectedHash = await authorHashFor(mock.services, "guild-1", "user-1");

    expect(await hasReplyDmOptOut(mock.services, "guild-1", "user-1")).toBe(
      false,
    );
    expect(await hasReplyDmOptOut(mock.services, "guild-1", "user-1")).toBe(
      false,
    );
    // 1 salt read + 1 dmopt read (cached on second call)
    expect(mock.counts().moduleDataGetCalls).toBe(2);

    await setReplyDmOptOut(mock.services, "guild-1", "user-1", true);
    expect(mock.cacheDeletes).toContain(
      `confessions:dmopt:guild-1:${expectedHash}`,
    );
    expect(mock.store.has(`guild-1:_:dmopt:${expectedHash}`)).toBe(true);
    expect(mock.store.has("guild-1:_:dmopt:user-1")).toBe(false);

    expect(await hasReplyDmOptOut(mock.services, "guild-1", "user-1")).toBe(
      true,
    );
    expect(mock.counts().moduleDataGetCalls).toBe(3);

    await setReplyDmOptOut(mock.services, "guild-1", "user-1", false);
    expect(await hasReplyDmOptOut(mock.services, "guild-1", "user-1")).toBe(
      false,
    );
    expect(mock.counts().moduleDataGetCalls).toBe(4);
  });
});

describe("listRecentConfessions bounded range", () => {
  it("returns empty array when counter is 0 without calling moduleData.list", async () => {
    const mock = createMockServices();
    const items = await listRecentConfessions(mock.services, "guild-1");
    expect(items).toEqual([]);
    expect(mock.counts().moduleDataListCalls).toBe(0);
  });

  it("queries bounded [counter - 999 .. counter] in descending order", async () => {
    const initialData: Record<string, unknown> = {
      "guild-1:_:counter": 1005,
    };
    for (let n = 1; n <= 1005; n += 1) {
      initialData[`guild-1:_:c:${n}`] = {
        messageId: `msg-${n}`,
        channelId: "ch-1",
        threadId: null,
      };
    }
    const mock = createMockServices({ initialData });

    const items = await listRecentConfessions(mock.services, "guild-1");
    expect(items).toHaveLength(1000);
    expect(items[0]?.number).toBe(1005);
    expect(items[999]?.number).toBe(6);
    expect(mock.counts().moduleDataListCalls).toBe(0);
  });
});
