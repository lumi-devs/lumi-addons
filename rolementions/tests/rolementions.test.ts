import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { PermissionFlagsBits, type Guild, type Role } from "discord.js";
import {
  ConfigSchema,
  ModuleName,
  readConfig,
  saveConfig,
} from "../config.js";
import {
  getBlock,
  mentionsKey,
  recordRoleMentions,
  utcDayKey,
  type BlockRecord,
} from "../data.js";
import { applyBlock, restoreBlock } from "../protection.js";

function createMockServices(options: {
  config?: unknown;
  configError?: Error;
  withCache?: boolean;
} = {}) {
  const dataStore = new Map<string, unknown>();
  const cacheStore = new Map<string, unknown>();
  const cacheOptionsLog: Array<{ key: string; negativeTtlMs?: number }> = [];
  let storedConfig: unknown = options.config ?? {};
  let configReads = 0;
  let dataGetCalls = 0;
  let dataSetCalls = 0;
  let dataIncrCalls = 0;
  let lockCalls = 0;

  const keyOf = (guildId: string, targetId: string, key: string) =>
    `${guildId}:${targetId}:${key}`;

  const services = {
    moduleName: ModuleName,
    modules: {
      isEnabled: () => true,
    },
    observability: {
      logger: {
        warn: () => undefined,
        error: () => undefined,
      },
    },
    client: {
      channels: {
        fetch: async () => null,
      },
    },
    moduleConfig: {
      read: async () => {
        configReads += 1;
        if (options.configError) throw options.configError;
        return storedConfig;
      },
      save: async (
        _guildId: string,
        _moduleName: string,
        _key: string,
        value: unknown,
      ) => {
        storedConfig = value;
      },
    },
    cache: options.withCache
      ? {
          getOrLoad: async (
            key: string,
            _ttlMs: number,
            loader: () => Promise<unknown>,
            opts?: { negativeTtlMs?: number },
          ) => {
            cacheOptionsLog.push({
              key,
              ...(opts?.negativeTtlMs !== undefined
                ? { negativeTtlMs: opts.negativeTtlMs }
                : {}),
            });
            if (cacheStore.has(key)) return cacheStore.get(key);
            const value = await loader();
            cacheStore.set(key, value);
            return value;
          },
          delete: async (key: string) => {
            return cacheStore.delete(key);
          },
        }
      : undefined,
    helpers: {
      cache: {
        distributed: false,
        takeLock: async () => {
          lockCalls += 1;
          return null;
        },
      },
      moduleData: {
        get: async <T>(
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ): Promise<T | null> => {
          dataGetCalls += 1;
          return (dataStore.get(keyOf(guildId, targetId, key)) as T) ?? null;
        },
        set: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
          value: unknown,
        ) => {
          dataSetCalls += 1;
          dataStore.set(keyOf(guildId, targetId, key), value);
        },
        delete: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ) => {
          return dataStore.delete(keyOf(guildId, targetId, key)) ? 1 : 0;
        },
        incr: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
          delta = 1,
        ) => {
          dataIncrCalls += 1;
          const fullKey = keyOf(guildId, targetId, key);
          const current =
            typeof dataStore.get(fullKey) === "number"
              ? (dataStore.get(fullKey) as number)
              : 0;
          const next = current + Math.trunc(delta);
          dataStore.set(fullKey, next);
          return next;
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    dataStore,
    cacheStore,
    cacheOptionsLog,
    keyOf,
    getCounts: () => ({
      configReads,
      dataGetCalls,
      dataSetCalls,
      dataIncrCalls,
      lockCalls,
    }),
  };
}

function makeFakeGuild(roleId = "role-1", mentionable = true) {
  let currentMentionable = mentionable;
  const role = {
    id: roleId,
    name: "Moderators",
    managed: false,
    get mentionable() {
      return currentMentionable;
    },
    setMentionable: async (value: boolean) => {
      currentMentionable = value;
      return role;
    },
  } as unknown as Role;

  const guild = {
    id: "guild-1",
    ownerId: "owner-1",
    members: {
      me: {
        id: "bot-1",
        permissions: {
          has: (flag: bigint) => flag === PermissionFlagsBits.ManageRoles,
        },
        roles: {
          highest: {
            comparePositionTo: () => 1,
          },
        },
      },
    },
    roles: {
      cache: new Map([[roleId, role]]),
      fetch: async (id: string) => (id === roleId ? role : null),
    },
  } as unknown as Guild;

  return { guild, role, isMentionable: () => currentMentionable };
}

describe("recordRoleMentions", () => {
  it("atomically increments deduplicated role counters via moduleData.incr without locking", async () => {
    const { services, dataStore, keyOf, getCounts } = createMockServices();
    const key = mentionsKey(utcDayKey());

    await recordRoleMentions(services, "guild-1", [
      "role-1",
      "role-2",
      "role-1",
    ]);
    await recordRoleMentions(services, "guild-1", ["role-1"]);

    expect(dataStore.get(keyOf("guild-1", "role-1", key))).toBe(2);
    expect(dataStore.get(keyOf("guild-1", "role-2", key))).toBe(1);
    expect(getCounts()).toMatchObject({
      dataIncrCalls: 3,
      dataGetCalls: 0,
      dataSetCalls: 0,
      lockCalls: 0,
    });
  });
});

describe("readConfig", () => {
  it("caches config reads and invalidates on saveConfig", async () => {
    const { services, getCounts } = createMockServices({
      config: { autoBlockMinutes: 30, analyticsEnabled: true },
      withCache: true,
    });

    const first = await readConfig(services, "guild-1");
    const second = await readConfig(services, "guild-1");

    expect(first.autoBlockMinutes).toBe(30);
    expect(second).toEqual(first);
    expect(getCounts().configReads).toBe(1);

    const updated = { ...first, autoBlockMinutes: 90 };
    expect(await saveConfig(services, "guild-1", updated)).toBe(true);

    const third = await readConfig(services, "guild-1");
    expect(third.autoBlockMinutes).toBe(90);
    expect(getCounts().configReads).toBe(2);
  });

  it("falls back to defaults when moduleConfig.read fails", async () => {
    const { services } = createMockServices({
      configError: new Error("db unavailable"),
      withCache: true,
    });

    expect(await readConfig(services, "guild-1")).toEqual(
      ConfigSchema.parse({}),
    );
  });
});

describe("getBlock", () => {
  it("caches block hits and negative-caches misses, invalidating on applyBlock and restoreBlock", async () => {
    const { services, cacheOptionsLog, getCounts } = createMockServices({
      withCache: true,
    });
    const { guild, isMentionable } = makeFakeGuild("role-1", true);

    // Negative caching on miss
    expect(await getBlock(services, "guild-1", "role-1")).toBeNull();
    expect(await getBlock(services, "guild-1", "role-1")).toBeNull();
    expect(getCounts().dataGetCalls).toBe(1);
    expect(cacheOptionsLog[0]?.negativeTtlMs).toBeGreaterThan(0);

    // applyBlock writes block and invalidates cache
    const applied = await applyBlock(services, guild, "role-1", 15, true, null);
    expect(applied.ok).toBe(true);
    expect(isMentionable()).toBe(false);

    const hit1 = await getBlock(services, "guild-1", "role-1");
    const hit2 = await getBlock(services, "guild-1", "role-1");
    expect(hit1).not.toBeNull();
    expect(hit2).toEqual(hit1);
    // 1 miss (also served applyBlock's getBlock from negative cache) + 1 hit after invalidation
    expect(getCounts().dataGetCalls).toBe(2);

    // restoreBlock deletes block and invalidates cache
    const restored = await restoreBlock(
      services,
      guild,
      hit1 as BlockRecord,
      "manual",
      null,
    );
    expect(restored.ok).toBe(true);
    expect(isMentionable()).toBe(true);

    expect(await getBlock(services, "guild-1", "role-1")).toBeNull();
    expect(getCounts().dataGetCalls).toBe(3);
  });
});
