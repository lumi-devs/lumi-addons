import { describe, expect, it } from "bun:test";
import type {
  ModuleLockService,
  ModuleServices,
  ScopedDataAccessor,
} from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import {
  type Client,
  Collection,
  type GuildMember,
  PermissionFlagsBits,
  type Role,
} from "discord.js";
import {
  bumpStats,
  clearGranted,
  type GrantedRecord,
  getGranted,
  getStats,
  ModuleName,
  setGranted,
} from "../data.js";
import { converge, sweepGuild, sweepIfDue } from "../engine.js";

function createInMemoryCache() {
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

  return { cache, getOrLoadCalls, deletedKeys };
}

function createMockLocks(distributed: boolean) {
  const nxStore = new Map<string, { value: string; expiresAt: number }>();
  const held = new Set<string>();
  const setNxCalls: Array<{ key: string; ttlMs: number }> = [];

  const locks: ModuleLockService = {
    distributed,
    async takeLock(key: string) {
      if (held.has(key)) return null;
      held.add(key);
      return async () => {
        held.delete(key);
      };
    },
    async setNx(key: string, value: string, ttlMs: number) {
      setNxCalls.push({ key, ttlMs });
      const existing = nxStore.get(key);
      if (existing && existing.expiresAt > Date.now()) return false;
      nxStore.set(key, { value, expiresAt: Date.now() + ttlMs });
      return true;
    },
    async getString(key: string) {
      return nxStore.get(key)?.value ?? null;
    },
  };

  return { locks, held, setNxCalls };
}

function trackListCalls(services: ModuleServices) {
  const calls: Array<Parameters<ScopedDataAccessor["list"]>[0]> = [];
  const guild = services.data.guild.bind(services.data);
  services.data.guild = (guildId: string) => {
    const scope = guild(guildId);
    const list = scope.list.bind(scope);
    scope.list = <T>(options?: Parameters<ScopedDataAccessor["list"]>[0]) => {
      calls.push(options);
      return list<T>(options);
    };
    return scope;
  };
  return calls;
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
  const lockState = createMockLocks(overrides?.distributed ?? false);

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

  for (const member of overrides?.members ?? []) {
    (member as unknown as { guild: unknown }).guild = guild;
    memberMap.set(member.id, member);
  }

  const configData = {
    promoterRoleId: roleId,
    matchTerms: ["discord.gg/lumi"],
    detectServerTag: true,
    logChannelId: null,
    sweepIntervalMinutes: 10,
    ...overrides?.config,
  };

  const configStore = new Map<string, unknown>();
  const services = createMockModuleServices({
    cache: cache.cache,
    config: {
      async get(guildId, key) {
        return configStore.get(`${guildId}:${key}`) ?? configData;
      },
      async set(guildId, key, value) {
        configStore.set(`${guildId}:${key}`, value);
      },
      async getAll() {
        return configData;
      },
      async update(guildId, key, updater) {
        const scoped = `${guildId}:${key}`;
        const next = updater(configStore.get(scoped) ?? configData);
        configStore.set(scoped, next);
        return next;
      },
      async reset(guildId, key) {
        configStore.delete(`${guildId}:${key}`);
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
    } as unknown as Partial<Client>,
  });

  services.locks = lockState.locks;

  return {
    services,
    guild,
    guildId,
    roleId,
    cache,
    locks: lockState,
  };
}

describe("promoter data caching & stats", () => {
  it("caches getGranted including negative results and invalidates on set/clear", async () => {
    const { services, guildId, cache } = createMockServices();
    const userId = "400000000000000001";
    const cacheKey = `promoter:granted:${guildId}:${userId}`;

    expect(await getGranted(services, guildId, userId)).toBeNull();
    expect(await getGranted(services, guildId, userId)).toBeNull();
    const reads = cache.getOrLoadCalls.filter((call) => call.key === cacheKey);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.negativeTtlMs).toBe(30_000);

    const record: GrantedRecord = {
      grantedAt: "2026-01-01T00:00:00.000Z",
      reason: "custom status",
    };
    await setGranted(services, guildId, userId, record);
    expect(cache.deletedKeys).toContain(cacheKey);

    expect(await getGranted(services, guildId, userId)).toEqual(record);
    expect(
      cache.getOrLoadCalls.filter((call) => call.key === cacheKey),
    ).toHaveLength(2);

    await clearGranted(services, guildId, userId);
    expect(await getGranted(services, guildId, userId)).toBeNull();
    expect(
      cache.getOrLoadCalls.filter((call) => call.key === cacheKey),
    ).toHaveLength(3);
  });

  it("bumps stats atomically through the guild data scope", async () => {
    const { services, guildId } = createMockServices();
    await bumpStats(services, guildId, "grants");
    await bumpStats(services, guildId, "revokes");
    await bumpStats(services, guildId, "grants");

    expect(await getStats(services, guildId)).toEqual({
      grants: 2,
      revokes: 1,
    });
  });
});

describe("promoter converge & concurrency", () => {
  it("coalesces concurrent converge calls for the same member", async () => {
    let addCalls = 0;
    const { services, guild, guildId } = createMockServices();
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
    expect(await getStats(services, guildId)).toEqual({
      grants: 1,
      revokes: 0,
    });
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

    const { services, guildId, roleId } = createMockServices({
      members: [mGrant, mRevoke, mSkip, mBot],
    });
    await setGranted(services, guildId, mRevoke.id, {
      grantedAt: "2026-01-01T00:00:00.000Z",
      reason: "custom status",
    });

    const listCalls = trackListCalls(services);
    const summary = await sweepGuild(services, guildId);

    expect(summary).toEqual({ checked: 2, changed: 2 });
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]?.prefix).toBe("granted:");
    expect(await getGranted(services, guildId, mSkip.id)).toBeNull();
    expect(mGrant.roles.cache.has(roleId)).toBe(true);
    expect(mRevoke.roles.cache.has(roleId)).toBe(false);
  });

  it("uses atomic setNx in sweepIfDue so concurrent calls only sweep once", async () => {
    const { services, guildId, locks } = createMockServices({
      members: [],
    });
    const listCalls = trackListCalls(services);

    const [ran1, ran2, ran3] = await Promise.all([
      sweepIfDue(services, guildId),
      sweepIfDue(services, guildId),
      sweepIfDue(services, guildId),
    ]);

    expect([ran1, ran2, ran3].filter(Boolean)).toHaveLength(1);
    expect(locks.setNxCalls).toHaveLength(3);
    expect(listCalls).toHaveLength(1);
  });

  it("skips sweepIfDue when distributed sweep lock is already held", async () => {
    const { services, guildId, locks } = createMockServices({
      members: [],
      distributed: true,
    });
    locks.held.add(`${ModuleName}:sweep-lock:${guildId}`);
    const listCalls = trackListCalls(services);

    const ran = await sweepIfDue(services, guildId);
    expect(ran).toBe(false);
    expect(listCalls).toHaveLength(0);
  });
});
