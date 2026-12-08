import { describe, expect, it } from "bun:test";
import type { ScopedDataAccessor } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { type Guild, PermissionFlagsBits, type Role } from "discord.js";
import {
  ConfigKey,
  ConfigSchema,
  ModuleName,
  readConfig,
  saveConfig,
} from "../config.js";
import {
  type BlockRecord,
  getBlock,
  mentionCounterKey,
  recordRoleMentions,
  utcDayKey,
} from "../data.js";
import { migrateLegacyBlocks } from "../migration.js";
import { applyBlock, restoreBlock } from "../protection.js";

interface MockOptions {
  config?: unknown;
  configError?: Error;
}

async function createMockServices(options: MockOptions = {}) {
  const cacheOptionsLog: Array<{ key: string; negativeTtlMs?: number }> = [];
  const incrOptionsLog: Array<{ key: string; ttlMs?: number }> = [];
  let configReads = 0;
  let dataGetCalls = 0;
  let dataSetCalls = 0;
  let dataIncrCalls = 0;
  let lockCalls = 0;

  const services = createMockModuleServices({ moduleName: ModuleName });

  if (options.config !== undefined) {
    await services.config.set("guild-1", ConfigKey, options.config);
  }

  const baseGet = services.config.get.bind(services.config);
  services.config.get = async (guildId, key) => {
    configReads += 1;
    if (options.configError) throw options.configError;
    return baseGet(guildId, key);
  };

  const baseTakeLock = services.locks.takeLock.bind(services.locks);
  services.locks.takeLock = async (key, ttlMs) => {
    lockCalls += 1;
    return baseTakeLock(key, ttlMs);
  };

  const baseGetOrLoad = services.cache?.getOrLoad.bind(services.cache);
  if (services.cache && baseGetOrLoad) {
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

  const data = services.data;
  const instrument = (accessor: ScopedDataAccessor): ScopedDataAccessor => ({
    ...accessor,
    async get<T>(key: string, defaultValue?: T): Promise<T | null> {
      dataGetCalls += 1;
      return accessor.get<T>(key, defaultValue);
    },
    async set<T>(
      key: string,
      value: T,
      setOptions?: { ttlMs?: number },
    ): Promise<void> {
      dataSetCalls += 1;
      return accessor.set(key, value, setOptions);
    },
    async incr(
      key: string,
      delta?: number,
      incrOptions?: { ttlMs?: number },
    ): Promise<number> {
      dataIncrCalls += 1;
      incrOptionsLog.push({
        key,
        ...(incrOptions?.ttlMs !== undefined
          ? { ttlMs: incrOptions.ttlMs }
          : {}),
      });
      return accessor.incr(key, delta, incrOptions);
    },
  });
  services.data = {
    ...data,
    custom: (namespace: string, ...ids: string[]) =>
      instrument(data.custom(namespace, ...ids)),
  };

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
  it("atomically increments deduplicated role counters with a 48h TTL and no locking", async () => {
    const { services, incrOptionsLog, getCounts } =
      await createMockServices();
    const day = utcDayKey();

    await recordRoleMentions(services, "guild-1", [
      "role-1",
      "role-2",
      "role-1",
    ]);
    await recordRoleMentions(services, "guild-1", ["role-1"]);

    expect(
      await services.data
        .custom("mentions", "guild-1")
        .get<number>(mentionCounterKey(day, "role-1")),
    ).toBe(2);
    expect(
      await services.data
        .custom("mentions", "guild-1")
        .get<number>(mentionCounterKey(day, "role-2")),
    ).toBe(1);
    expect(incrOptionsLog).toEqual([
      { key: mentionCounterKey(day, "role-1"), ttlMs: 48 * 3600_000 },
      { key: mentionCounterKey(day, "role-2"), ttlMs: 48 * 3600_000 },
      { key: mentionCounterKey(day, "role-1"), ttlMs: 48 * 3600_000 },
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
  it("round-trips config through saveConfig without serving stale values", async () => {
    const { services, getCounts } = await createMockServices({
      config: { autoBlockMinutes: 30, analyticsEnabled: true },
    });

    const first = await readConfig(services, "guild-1");
    const second = await readConfig(services, "guild-1");

    expect(first.autoBlockMinutes).toBe(30);
    expect(second).toEqual(first);
    expect(getCounts().configReads).toBe(2);

    const updated = { ...first, autoBlockMinutes: 90 };
    expect(await saveConfig(services, "guild-1", updated)).toBe(true);

    const third = await readConfig(services, "guild-1");
    expect(third.autoBlockMinutes).toBe(90);
    expect(getCounts().configReads).toBe(3);
  });

  it("falls back to defaults when the config read fails", async () => {
    const { services } = await createMockServices({
      configError: new Error("db unavailable"),
    });

    expect(await readConfig(services, "guild-1")).toEqual(
      ConfigSchema.parse({}),
    );
  });
});

describe("getBlock", () => {
  it("caches block hits and negative-caches misses, invalidating on applyBlock and restoreBlock", async () => {
    const { services, cacheOptionsLog, getCounts } =
      await createMockServices();
    const { guild, isMentionable } = makeFakeGuild("role-1", true);

    expect(await getBlock(services, "guild-1", "role-1")).toBeNull();
    expect(await getBlock(services, "guild-1", "role-1")).toBeNull();
    expect(getCounts().dataGetCalls).toBe(1);
    expect(cacheOptionsLog[0]?.negativeTtlMs).toBeGreaterThan(0);

    const applied = await applyBlock(
      services,
      guild,
      "role-1",
      15,
      true,
      null,
    );
    expect(applied.ok).toBe(true);
    expect(isMentionable()).toBe(false);

    const hit1 = await getBlock(services, "guild-1", "role-1");
    const hit2 = await getBlock(services, "guild-1", "role-1");
    expect(hit1).not.toBeNull();
    expect(hit2).toEqual(hit1);
    // 1 miss (also served applyBlock's getBlock from the negative cache) + 1 hit after invalidation
    expect(getCounts().dataGetCalls).toBe(2);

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

describe("migrateLegacyBlocks", () => {
  it("moves legacy role-slot records into the block store once", async () => {
    const { services } = await createMockServices();
    const { guild } = makeFakeGuild("role-1", false);
    services.client.guilds.cache.set(guild.id, guild);

    const block: BlockRecord = {
      roleId: "role-1",
      roleName: "Moderators",
      expiresAt: Date.now() + 60_000,
      previousMentionable: true,
    };
    await services.data.member(guild.id, "role-1").set("block", block);

    expect(await migrateLegacyBlocks(services)).toBe(1);
    expect(await getBlock(services, guild.id, "role-1")).toEqual(block);
    expect(
      await services.data.member(guild.id, "role-1").get("block"),
    ).toBeNull();
    expect(await migrateLegacyBlocks(services)).toBe(0);
  });
});
