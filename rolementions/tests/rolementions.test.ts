import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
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
  const cacheOptionsLog: Array<{ key: string; negativeTtlMs?: number }> = [];
  const incrOptionsLog: Array<{
    roleId: string;
    ttlMs?: number;
  }> = [];
  let storedConfig: unknown = options.config ?? {};
  let configReads = 0;
  let dataGetCalls = 0;
  let dataSetCalls = 0;
  let dataIncrCalls = 0;
  let lockCalls = 0;

  const services = createMockModuleServices({
    moduleName: ModuleName,
    ...(options.withCache === false ? { cache: undefined } : {}),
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
  });

  if (services.cache) {
    const baseGetOrLoad = services.cache.getOrLoad.bind(services.cache);
    services.cache.getOrLoad = (async (
      key: string,
      ttlMs: number,
      loader: () => Promise<unknown>,
      opts?: { negativeTtlMs?: number },
    ) => {
      cacheOptionsLog.push({
        key,
        ...(opts?.negativeTtlMs !== undefined
          ? { negativeTtlMs: opts.negativeTtlMs }
          : {}),
      });
      return baseGetOrLoad(key, ttlMs, loader, opts);
    }) as typeof services.cache.getOrLoad;
  }

  const baseTakeLock = services.helpers.cache.takeLock.bind(
    services.helpers.cache,
  );
  services.helpers.cache.takeLock = (async (key: string, ttlMs: number) => {
    lockCalls += 1;
    return baseTakeLock(key, ttlMs);
  }) as typeof services.helpers.cache.takeLock;

  const baseGet = services.helpers.moduleData.get.bind(
    services.helpers.moduleData,
  );
  services.helpers.moduleData.get = (async <T>(
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
  ): Promise<T | null> => {
    dataGetCalls += 1;
    return baseGet<T>(guildId, moduleName, targetId, key);
  }) as typeof services.helpers.moduleData.get;

  const baseSet = services.helpers.moduleData.set.bind(
    services.helpers.moduleData,
  );
  services.helpers.moduleData.set = (async <T>(
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
    value: T,
    opts?: { ttlMs?: number },
  ) => {
    dataSetCalls += 1;
    return baseSet(guildId, moduleName, targetId, key, value, opts);
  }) as typeof services.helpers.moduleData.set;

  const baseIncr = services.helpers.moduleData.incr.bind(
    services.helpers.moduleData,
  );
  services.helpers.moduleData.incr = (async (
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
    delta = 1,
    opts?: { ttlMs?: number },
  ) => {
    dataIncrCalls += 1;
    incrOptionsLog.push({
      roleId: targetId,
      ...(opts?.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    });
    return baseIncr(guildId, moduleName, targetId, key, delta, opts);
  }) as typeof services.helpers.moduleData.incr;

  return {
    services,
    cacheOptionsLog,
    incrOptionsLog,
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
    const { services, incrOptionsLog, getCounts } = createMockServices();
    const key = mentionsKey(utcDayKey());

    await recordRoleMentions(services, "guild-1", [
      "role-1",
      "role-2",
      "role-1",
    ]);
    await recordRoleMentions(services, "guild-1", ["role-1"]);

    expect(
      await services.helpers.moduleData.get<number>(
        "guild-1",
        ModuleName,
        "role-1",
        key,
      ),
    ).toBe(2);
    expect(
      await services.helpers.moduleData.get<number>(
        "guild-1",
        ModuleName,
        "role-2",
        key,
      ),
    ).toBe(1);
    expect(incrOptionsLog).toEqual([
      { roleId: "role-1", ttlMs: 48 * 3600_000 },
      { roleId: "role-2", ttlMs: 48 * 3600_000 },
      { roleId: "role-1", ttlMs: 48 * 3600_000 },
    ]);
    expect(getCounts()).toMatchObject({
      dataIncrCalls: 3,
      dataGetCalls: 2,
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
