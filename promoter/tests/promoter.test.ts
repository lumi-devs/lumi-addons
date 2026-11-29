import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { Collection, PermissionFlagsBits, type GuildMember, type Role } from "discord.js";
import {
  ModuleName,
  bumpStats,
  clearGranted,
  getGranted,
  setGranted,
  type GrantedRecord,
} from "../data.js";
import { converge, sweepGuild, sweepIfDue } from "../engine.js";

function createInMemoryCache() {
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  const getOrLoadCalls: Array<{ key: string; ttlMs: number; negativeTtlMs?: number }> = [];
  const deletedKeys: string[] = [];

  return {
    getOrLoadCalls,
    deletedKeys,
    async getOrLoad(
      key: string,
      ttlMs: number,
      loader: () => Promise<unknown>,
      options?: { negativeTtlMs?: number },
    ) {
      getOrLoadCalls.push({ key, ttlMs, negativeTtlMs: options?.negativeTtlMs });
      const existing = store.get(key);
      if (existing && existing.expiresAt > Date.now()) {
        return existing.value;
      }
      const loaded = await loader();
      const ttl = loaded === null ? (options?.negativeTtlMs ?? ttlMs) : ttlMs;
      store.set(key, { value: loaded, expiresAt: Date.now() + ttl });
      return loaded;
    },
    async delete(...keys: string[]) {
      for (const key of keys) {
        deletedKeys.push(key);
        store.delete(key);
      }
    },
  };
}

function createMockRole(id: string, position = 5, managed = false): Role {
  return {
    id,
    managed,
    position,
  } as unknown as Role;
}

function createMockMember(options: {
  id: string;
  guild: unknown;
  roles?: string[];
  bot?: boolean;
  statusText?: string | null;
  primaryGuildId?: string | null;
  onRoleAdd?: (roleId: string) => Promise<void> | void;
  onRoleRemove?: (roleId: string) => Promise<void> | void;
}): GuildMember {
  const roleSet = new Set(options.roles ?? []);
  const activities =
    options.statusText !== undefined && options.statusText !== null
      ? [{ type: 4, state: options.statusText }]
      : [];

  return {
    id: options.id,
    guild: options.guild,
    user: {
      id: options.id,
      bot: options.bot ?? false,
      primaryGuild: options.primaryGuildId
        ? { identityEnabled: true, identityGuildId: options.primaryGuildId }
        : null,
    },
    presence:
      options.statusText === null
        ? null
        : {
            status: "online",
            activities,
          },
    roles: {
      highest: { position: 0 },
      cache: {
        has: (roleId: string) => roleSet.has(roleId),
      },
      add: async (roleId: string) => {
        if (options.onRoleAdd) await options.onRoleAdd(roleId);
        roleSet.add(roleId);
      },
      remove: async (roleId: string) => {
        if (options.onRoleRemove) await options.onRoleRemove(roleId);
        roleSet.delete(roleId);
      },
    },
    displayAvatarURL: () => "https://cdn.discordapp.com/avatars/1/2.png",
  } as unknown as GuildMember;
}

function createMockServices(overrides?: {
  config?: Record<string, unknown>;
  members?: GuildMember[];
  botHighestPosition?: number;
  hasManageRoles?: boolean;
  distributed?: boolean;
}) {
  const cache = createInMemoryCache();
  const dataStore = new Map<string, unknown>();
  const setNxStore = new Map<string, { value: string; expiresAt: number }>();
  const locks = new Set<string>();
  const listCalls: Array<Record<string, unknown>> = [];
  const getCalls: string[] = [];
  const incrCalls: Array<{ key: string; delta: number }> = [];
  const setNxCalls: Array<{ key: string; ttlMs: number }> = [];

  const guildId = "100000000000000001";
  const roleId = "200000000000000002";
  const role = createMockRole(roleId, 5);
  const botHighest = overrides?.botHighestPosition ?? 10;
  const hasManageRoles = overrides?.hasManageRoles ?? true;

  const memberMap = new Collection<string, GuildMember>();
  const guild = {
    id: guildId,
    ownerId: "999999999999999999",
    roles: {
      cache: new Map([[roleId, role]]),
    },
    members: {
      me: {
        id: "300000000000000003",
        permissions: {
          has: (perm: bigint) =>
            perm === PermissionFlagsBits.ManageRoles ? hasManageRoles : true,
        },
        roles: {
          highest: {
            position: botHighest,
            comparePositionTo: (target: Role) => botHighest - target.position,
          },
        },
      },
      fetch: async () => memberMap,
    },
  };

  for (const m of overrides?.members ?? []) {
    (m as unknown as { guild: unknown }).guild = guild;
    memberMap.set(m.id, m);
  }

  const configData = {
    promoterRoleId: roleId,
    matchTerms: ["discord.gg/lumi"],
    detectServerTag: true,
    logChannelId: null,
    sweepIntervalMinutes: 10,
    ...overrides?.config,
  };

  const services = {
    moduleName: ModuleName,
    cache: cache as unknown as ModuleServices["cache"],
    moduleConfig: {
      read: async () => configData,
    },
    modules: {
      isEnabled: () => true,
    },
    observability: {
      logger: {
        warn: () => undefined,
        error: () => undefined,
        info: () => undefined,
        debug: () => undefined,
      },
    },
    client: {
      guilds: {
        cache: new Map([[guildId, guild]]),
        fetch: async () => guild,
      },
      channels: {
        fetch: async () => null,
      },
    },
    helpers: {
      cache: {
        distributed: overrides?.distributed ?? false,
        setNx: async (key: string, value: string, ttlMs: number) => {
          setNxCalls.push({ key, ttlMs });
          const existing = setNxStore.get(key);
          if (existing && existing.expiresAt > Date.now()) {
            return false;
          }
          setNxStore.set(key, { value, expiresAt: Date.now() + ttlMs });
          return true;
        },
        takeLock: async (key: string) => {
          if (locks.has(key)) return null;
          locks.add(key);
          return async () => {
            locks.delete(key);
          };
        },
      },
      moduleData: {
        get: async <T>(
          gId: string,
          _mod: string,
          targetId: string,
          key: string,
        ): Promise<T | null> => {
          const fullKey = `${gId}:${targetId}:${key}`;
          getCalls.push(fullKey);
          return (dataStore.get(fullKey) as T | undefined) ?? null;
        },
        set: async (
          gId: string,
          _mod: string,
          targetId: string,
          key: string,
          value: unknown,
        ) => {
          dataStore.set(`${gId}:${targetId}:${key}`, value);
        },
        delete: async (
          gId: string,
          _mod: string,
          targetId: string,
          key: string,
        ) => {
          return dataStore.delete(`${gId}:${targetId}:${key}`) ? 1 : 0;
        },
        incr: async (
          gId: string,
          _mod: string,
          targetId: string,
          key: string,
          delta = 1,
        ) => {
          incrCalls.push({ key, delta });
          const fullKey = `${gId}:${targetId}:${key}`;
          const next = ((dataStore.get(fullKey) as number | undefined) ?? 0) + delta;
          dataStore.set(fullKey, next);
          return next;
        },
        list: async <T>(query: {
          guildId?: string;
          moduleName: string;
          key?: string;
        }) => {
          listCalls.push(query);
          const prefix = `${query.guildId ?? ""}:`;
          const suffix = `:${query.key ?? ""}`;
          const results: Array<{
            guildId: string;
            moduleName: string;
            targetId: string;
            key: string;
            value: T;
            expiresAt: null;
          }> = [];
          for (const [k, v] of dataStore.entries()) {
            if (k.startsWith(prefix) && k.endsWith(suffix)) {
              const targetId = k.slice(prefix.length, k.length - suffix.length);
              results.push({
                guildId: query.guildId ?? "",
                moduleName: query.moduleName,
                targetId,
                key: query.key ?? "",
                value: v as T,
                expiresAt: null,
              });
            }
          }
          return results;
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    guild,
    guildId,
    roleId,
    cache,
    dataStore,
    listCalls,
    getCalls,
    incrCalls,
    setNxCalls,
    locks,
  };
}

describe("promoter data caching & stats", () => {
  it("caches getGranted including negative results and invalidates on set/clear", async () => {
    const { services, guildId, cache, getCalls } = createMockServices();
    const userId = "400000000000000001";

    expect(await getGranted(services, guildId, userId)).toBeNull();
    expect(await getGranted(services, guildId, userId)).toBeNull();
    expect(getCalls).toHaveLength(1);
    expect(cache.getOrLoadCalls[0]?.negativeTtlMs).toBe(30_000);

    const record: GrantedRecord = {
      grantedAt: "2026-01-01T00:00:00.000Z",
      reason: "custom status",
    };
    await setGranted(services, guildId, userId, record);
    expect(cache.deletedKeys).toContain(`promoter:granted:${guildId}:${userId}`);

    expect(await getGranted(services, guildId, userId)).toEqual(record);
    expect(await getGranted(services, guildId, userId)).toEqual(record);
    expect(getCalls).toHaveLength(2);

    await clearGranted(services, guildId, userId);
    expect(await getGranted(services, guildId, userId)).toBeNull();
    expect(getCalls).toHaveLength(3);
  });

  it("bumps stats atomically via moduleData.incr", async () => {
    const { services, guildId, incrCalls } = createMockServices();
    await bumpStats(services, guildId, "grants");
    await bumpStats(services, guildId, "revokes");
    expect(incrCalls).toEqual([
      { key: "stats:grants", delta: 1 },
      { key: "stats:revokes", delta: 1 },
    ]);
  });
});

describe("promoter converge & concurrency", () => {
  it("coalesces concurrent converge calls for the same member", async () => {
    let addCalls = 0;
    const { services, guild, guildId, incrCalls } = createMockServices();
    const member = createMockMember({
      id: "400000000000000002",
      guild,
      statusText: "Join discord.gg/lumi",
      onRoleAdd: async () => {
        addCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
      },
    });

    const [r1, r2, r3] = await Promise.all([
      converge(services, {
        guildId,
        member,
        statusText: "Join discord.gg/lumi",
        worn: false,
      }),
      converge(services, {
        guildId,
        member,
        statusText: "Join discord.gg/lumi",
        worn: false,
      }),
      converge(services, {
        guildId,
        member,
        statusText: "Join discord.gg/lumi",
        worn: false,
      }),
    ]);

    expect(r1).toBe("granted");
    expect(r2).toBe("holding");
    expect(r3).toBe("holding");
    expect(addCalls).toBe(1);
    expect(incrCalls).toEqual([{ key: "stats:grants", delta: 1 }]);
  });

  it("returns not-manageable when canManageRole fails", async () => {
    const { services, guild, guildId } = createMockServices({
      botHighestPosition: 2,
    });
    const member = createMockMember({
      id: "400000000000000003",
      guild,
      statusText: "discord.gg/lumi",
    });

    const result = await converge(services, {
      guildId,
      member,
      statusText: "discord.gg/lumi",
      worn: false,
    });
    expect(result).toBe("not-manageable");
  });
});

describe("promoter sweepGuild & sweepIfDue", () => {
  it("batch-loads granted records and skips non-promoters without signals", async () => {
    const ctx = createMockServices();
    const mGrant = createMockMember({
      id: "500000000000000001",
      guild: ctx.guild,
      statusText: "discord.gg/lumi",
    });
    const mRevoke = createMockMember({
      id: "500000000000000002",
      guild: ctx.guild,
      roles: [ctx.roleId],
      statusText: "just chilling",
    });
    const mSkip = createMockMember({
      id: "500000000000000003",
      guild: ctx.guild,
      statusText: "nothing here",
    });
    const mBot = createMockMember({
      id: "500000000000000004",
      guild: ctx.guild,
      bot: true,
      statusText: "discord.gg/lumi",
    });

    const { services, guildId, listCalls, getCalls } = createMockServices({
      members: [mGrant, mRevoke, mSkip, mBot],
    });
    await setGranted(services, guildId, mRevoke.id, {
      grantedAt: "2026-01-01T00:00:00.000Z",
      reason: "custom status",
    });

    const summary = await sweepGuild(services, guildId);
    expect(summary).toEqual({ checked: 2, changed: 2 });
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]).toMatchObject({
      guildId,
      moduleName: ModuleName,
      key: "granted",
    });
    expect(getCalls.some((k) => k.includes(mSkip.id))).toBe(false);
    expect(mGrant.roles.cache.has(ctx.roleId)).toBe(true);
    expect(mRevoke.roles.cache.has(ctx.roleId)).toBe(false);
  });

  it("uses atomic setNx in sweepIfDue so concurrent calls only sweep once", async () => {
    const { services, guildId, setNxCalls, listCalls } = createMockServices({
      members: [],
    });

    const [ran1, ran2, ran3] = await Promise.all([
      sweepIfDue(services, guildId),
      sweepIfDue(services, guildId),
      sweepIfDue(services, guildId),
    ]);

    expect([ran1, ran2, ran3].filter(Boolean)).toHaveLength(1);
    expect(setNxCalls).toHaveLength(3);
    expect(listCalls).toHaveLength(1);
  });

  it("skips sweepIfDue when distributed sweep lock is already held", async () => {
    const { services, guildId, locks, listCalls } = createMockServices({
      members: [],
      distributed: true,
    });
    locks.add(`${ModuleName}:sweep-lock:${guildId}`);

    const ran = await sweepIfDue(services, guildId);
    expect(ran).toBe(false);
    expect(listCalls).toHaveLength(0);
  });
});
