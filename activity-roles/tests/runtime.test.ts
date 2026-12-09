import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import {
  ActivityType,
  type Guild,
  type GuildMember,
  PermissionFlagsBits,
} from "discord.js";
import {
  clearGranted,
  deleteRule,
  getGranted,
  listGrantedTargets,
  listRules,
  ModuleName,
  setGranted,
  upsertRule,
} from "../data.js";
import { reconcileMember, roleAvailability } from "../runtime.js";
import { sweepGuild } from "../tasks/sweep.js";

interface MockRow {
  id: string;
  key: string;
  value: unknown;
}

function createMockCache() {
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  const getOrLoadCalls: Array<{
    key: string;
    ttlMs: number;
    options?: { negativeTtlMs?: number };
  }> = [];
  const deleteCalls: string[] = [];

  return {
    store,
    getOrLoadCalls,
    deleteCalls,
    async getOrLoad(
      key: string,
      ttlMs: number,
      loader: () => Promise<unknown>,
      options?: { negativeTtlMs?: number },
    ) {
      getOrLoadCalls.push({ key, ttlMs, options });
      const existing = store.get(key);
      if (existing && existing.expiresAt > Date.now()) {
        return existing.value;
      }
      const loaded = await loader();
      const effectiveTtl =
        loaded === null ? (options?.negativeTtlMs ?? ttlMs) : ttlMs;
      store.set(key, { value: loaded, expiresAt: Date.now() + effectiveTtl });
      return loaded;
    },
    async set(key: string, value: unknown, ttlMs: number) {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    async delete(...keys: string[]) {
      for (const key of keys) {
        deleteCalls.push(key);
        store.delete(key);
      }
    },
    namespace() {
      return this;
    },
    close() {
      store.clear();
    },
  };
}

function createMockServices(overrides?: {
  distributed?: boolean;
  listPage?: (args: {
    prefix?: string;
    after?: string;
    limit?: number;
  }) => Promise<{ rows: MockRow[]; hasMore: boolean }>;
}) {
  const cache = createMockCache();
  const dataStore = new Map<string, unknown>();
  const setCalls: Array<{ key: string; value: unknown }> = [];
  const getCalls: Array<{ key: string }> = [];
  const listCalls: Array<{ after?: string; limit?: number }> = [];
  const deleteCalls: Array<{ key: string }> = [];
  const locksTaken: string[] = [];
  const locksReleased: string[] = [];

  const accessor = {
    async get<T>(key: string): Promise<T | null> {
      getCalls.push({ key });
      return (dataStore.get(key) ?? null) as T | null;
    },
    async set(key: string, value: unknown) {
      setCalls.push({ key, value });
      dataStore.set(key, value);
    },
    async delete(key: string) {
      deleteCalls.push({ key });
      return dataStore.delete(key);
    },
    async list<T>(
      args?: { prefix?: string; limit?: number; after?: string },
    ): Promise<{ rows: Array<{ id: string; key: string; value: T }>; hasMore: boolean }> {
      listCalls.push({ after: args?.after, limit: args?.limit });
      if (overrides?.listPage) {
        return (await overrides.listPage(args ?? {})) as {
          rows: Array<{ id: string; key: string; value: T }>;
          hasMore: boolean;
        };
      }
      const all = [...dataStore.entries()]
        .filter(([key]) => !args?.prefix || key.startsWith(args.prefix))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
      const after = args?.after;
      const remaining =
        after === undefined ? all : all.filter(([key]) => key > after);
      const limit = args?.limit ?? 1_000;
      const page = remaining.slice(0, limit);
      return {
        hasMore: remaining.length > page.length,
        rows: page.map(([key, value]) => ({
          id: key,
          key,
          value: value as T,
        })),
      };
    },
    async clear() {
      let count = 0;
      for (const key of [...dataStore.keys()]) {
        dataStore.delete(key);
        count += 1;
      }
      return count;
    },
  };

  const services = {
    moduleName: ModuleName,
    cache: cache as never,
    data: {
      guild: () => accessor,
      member: () => accessor,
      user: () => accessor,
      channel: () => accessor,
      role: () => accessor,
      global: () => accessor,
      custom: () => accessor,
    },
    locks: {
      distributed: overrides?.distributed ?? false,
      async takeLock(key: string) {
        locksTaken.push(key);
        return async () => {
          locksReleased.push(key);
        };
      },
      async setNx() {
        return true;
      },
      async getString() {
        return null;
      },
    },
    modules: {
      isEnabled: () => true,
    },
    observability: {
      logger: {
        warn: () => undefined,
        info: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    cache,
    dataStore,
    setCalls,
    getCalls,
    listCalls,
    deleteCalls,
    locksTaken,
    locksReleased,
  };
}

function createMockGuild(
  roleIds: string[],
  opts?: { botPosition?: number; manageRoles?: boolean },
) {
  const botPosition = opts?.botPosition ?? 10;
  const manageRoles = opts?.manageRoles ?? true;

  const rolesMap = new Map(
    roleIds.map((id, idx) => [
      id,
      {
        id,
        managed: false,
        position: idx + 1,
      },
    ]),
  );

  const me = {
    id: "bot-1",
    permissions: {
      has: (bit: bigint) =>
        bit === PermissionFlagsBits.ManageRoles ? manageRoles : true,
    },
    roles: {
      highest: {
        position: botPosition,
        comparePositionTo: (role: { position: number }) =>
          botPosition - role.position,
      },
    },
  };

  return {
    id: "guild-1",
    ownerId: "owner-1",
    roles: {
      cache: rolesMap,
    },
    members: {
      me,
      fetch: async () => new Map(),
    },
  } as unknown as Guild;
}

function createMockMember(
  userId: string,
  initialRoles: string[] = [],
  onAdd?: (roleId: string) => Promise<void>,
) {
  const memberRoles = new Set(initialRoles);
  return {
    id: userId,
    user: { bot: false },
    roles: {
      cache: {
        has: (roleId: string) => memberRoles.has(roleId),
      },
      highest: { position: 0 },
      add: async (roleId: string) => {
        if (onAdd) await onAdd(roleId);
        memberRoles.add(roleId);
      },
      remove: async (roleId: string) => {
        memberRoles.delete(roleId);
      },
    },
  } as unknown as GuildMember;
}

describe("activity-roles caching", () => {
  it("caches listRules in services.cache and invalidates on upsertRule/deleteRule", async () => {
    const { services, cache, listCalls } = createMockServices();

    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Minecraft",
      roleId: "role-1",
    });
    expect(cache.deleteCalls).toContain("activity-roles:rules:guild-1");

    const first = await listRules(services, "guild-1");
    const second = await listRules(services, "guild-1");

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(listCalls).toHaveLength(1);
    expect(cache.getOrLoadCalls).toHaveLength(2);

    const removed = await deleteRule(
      services,
      "guild-1",
      "Playing",
      "Minecraft",
    );
    expect(removed).toBe(true);
    expect(
      cache.deleteCalls.filter((k) => k === "activity-roles:rules:guild-1"),
    ).toHaveLength(2);

    const third = await listRules(services, "guild-1");
    expect(third).toEqual([]);
    expect(listCalls).toHaveLength(2);
  });

  it("negative-caches getGranted for members with 0 granted roles and invalidates on setGranted/clearGranted", async () => {
    const { services, cache, getCalls } = createMockServices();

    const first = await getGranted(services, "guild-1", "user-1");
    const second = await getGranted(services, "guild-1", "user-1");

    expect(first).toEqual([]);
    expect(second).toEqual([]);
    expect(getCalls).toHaveLength(1);
    expect(cache.getOrLoadCalls[0]?.options?.negativeTtlMs).toBeGreaterThan(0);

    await setGranted(services, "guild-1", "user-1", ["role-1"]);
    expect(cache.deleteCalls).toContain(
      "activity-roles:granted:guild-1:user-1",
    );

    const third = await getGranted(services, "guild-1", "user-1");
    expect(third).toEqual(["role-1"]);
    expect(getCalls).toHaveLength(2);

    await clearGranted(services, "guild-1", "user-1");
    const fourth = await getGranted(services, "guild-1", "user-1");
    expect(fourth).toEqual([]);
    expect(getCalls).toHaveLength(3);
  });

  it("paginates listGrantedTargets with after cursor beyond one page", async () => {
    const page1: MockRow[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: `granted:user-${i}`,
      key: `granted:user-${i}`,
      value: { roleIds: ["role-1"] },
    }));
    const page2: MockRow[] = [
      {
        id: "granted:user-1000",
        key: "granted:user-1000",
        value: { roleIds: ["role-1"] },
      },
      {
        id: "granted:user-1001",
        key: "granted:user-1001",
        value: { roleIds: ["role-1"] },
      },
    ];

    const { services, listCalls } = createMockServices({
      listPage: async ({ after }) =>
        after === undefined
          ? { rows: page1, hasMore: true }
          : { rows: page2, hasMore: false },
    });

    const targets = await listGrantedTargets(services, "guild-1");
    expect(targets).toHaveLength(1_002);
    expect(listCalls).toHaveLength(2);
    expect(listCalls[1]?.after).toBe("granted:user-999");
  });
});

describe("activity-roles runtime", () => {
  it("batches setGranted into a single DB write after adding multiple roles", async () => {
    const { services, setCalls } = createMockServices();
    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Minecraft",
      roleId: "role-1",
    });
    await upsertRule(services, "guild-1", {
      type: "Listening",
      match: "Spotify",
      roleId: "role-2",
    });
    await upsertRule(services, "guild-1", {
      type: "Custom",
      match: "online",
      roleId: "role-3",
    });
    setCalls.length = 0;

    const guild = createMockGuild(["role-1", "role-2", "role-3"]);
    const member = createMockMember("user-1");

    const outcome = await reconcileMember(services, guild, member, [
      {
        name: "Minecraft",
        type: ActivityType.Playing,
        state: null,
        details: null,
      },
      {
        name: "Spotify",
        type: ActivityType.Listening,
        state: null,
        details: null,
      },
      {
        name: "Custom",
        type: ActivityType.Custom,
        state: "online",
        details: null,
      },
    ]);

    expect(outcome.added).toEqual(["role-1", "role-2", "role-3"]);
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]).toEqual({
      key: "granted:user-1",
      value: { roleIds: ["role-1", "role-2", "role-3"] },
    });
  });

  it("serializes with withKeyLock and coalesces concurrent in-flight reconciles per member", async () => {
    const { services, locksTaken, locksReleased } = createMockServices({
      distributed: true,
    });
    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Minecraft",
      roleId: "role-1",
    });
    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Valorant",
      roleId: "role-2",
    });

    let releaseFirstAdd!: () => void;
    const firstAddStarted = new Promise<void>((resolve) => {
      releaseFirstAdd = resolve;
    });
    let addCount = 0;
    const guild = createMockGuild(["role-1", "role-2"]);
    const member = createMockMember("user-1", [], async () => {
      addCount++;
      if (addCount === 1) {
        await firstAddStarted;
      }
    });

    const p1 = reconcileMember(services, guild, member, [
      {
        name: "Minecraft",
        type: ActivityType.Playing,
        state: null,
        details: null,
      },
    ]);
    const p2 = reconcileMember(services, guild, member, [
      {
        name: "Minecraft",
        type: ActivityType.Playing,
        state: null,
        details: null,
      },
    ]);
    const p3 = reconcileMember(services, guild, member, [
      {
        name: "Valorant",
        type: ActivityType.Playing,
        state: null,
        details: null,
      },
    ]);

    releaseFirstAdd();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1.added).toEqual(["role-1"]);
    expect(r2).toEqual(r3);
    expect(r3.added).toEqual(["role-2"]);
    expect(r3.removed).toEqual(["role-1"]);
    expect(locksTaken).toEqual([
      "activity-roles:reconcile:guild-1:user-1",
      "activity-roles:reconcile:guild-1:user-1",
    ]);
    expect(locksReleased).toEqual(locksTaken);
  });

  it("uses canManageRole in roleAvailability", () => {
    const guild = createMockGuild(["role-1"], {
      botPosition: 5,
      manageRoles: false,
    });
    expect(roleAvailability(guild, "missing")).toEqual({
      ok: false,
      missing: true,
      reason: "That role no longer exists in this server.",
    });
    const noPerm = roleAvailability(guild, "role-1");
    expect(noPerm.ok).toBe(false);
    expect(noPerm.missing).toBe(false);
    expect(noPerm.reason).toContain("Manage Roles");
  });
});

describe("activity-roles sweep", () => {
  it("releases the key lock in a finally block even when members.fetch throws", async () => {
    const { services, locksTaken, locksReleased } = createMockServices({
      distributed: true,
    });
    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Minecraft",
      roleId: "role-1",
    });

    const guild = createMockGuild(["role-1"]);
    (
      guild.members as unknown as { fetch: () => Promise<never> }
    ).fetch = async () => {
      throw new Error("boom");
    };

    const result = await sweepGuild(services, guild);
    expect(result).toEqual({ checked: 0, changed: 0 });
    expect(locksTaken).toEqual(["activity-roles:sweep:guild-1"]);
    expect(locksReleased).toEqual(["activity-roles:sweep:guild-1"]);
  });
});

describe("activity-roles listeners and ui", () => {
  it("escapes backticks in formatRule", async () => {
    const { formatRule } = await import("../ui.js");
    expect(
      formatRule({ type: "Playing", match: "foo`bar", roleId: "role-1" }),
    ).toBe("**Playing** `foo\\`bar` → <@&role-1>");
  });

  it("memberRemoveListener clears granted under key lock", async () => {
    const { memberRemoveListener } = await import(
      "../listeners/member-remove.js"
    );
    const { services, locksTaken, locksReleased } = createMockServices({
      distributed: true,
    });
    await setGranted(services, "guild-1", "user-1", ["role-1"]);
    const guild = createMockGuild(["role-1"]);
    const member = {
      id: "user-1",
      guild,
      user: { bot: false },
    } as unknown as GuildMember;

    await (
      memberRemoveListener.handler as (
        member: GuildMember,
        services: ModuleServices,
      ) => Promise<void>
    )(member, services);

    expect(await getGranted(services, "guild-1", "user-1")).toEqual([]);
    expect(locksTaken).toEqual(["activity-roles:reconcile:guild-1:user-1"]);
    expect(locksReleased).toEqual(["activity-roles:reconcile:guild-1:user-1"]);
  });

  it("memberUpdateListener ignores nickname-only changes", async () => {
    const { memberUpdateListener } = await import(
      "../listeners/member-update.js"
    );
    const { services } = createMockServices();
    await upsertRule(services, "guild-1", {
      type: "Playing",
      match: "Minecraft",
      roleId: "role-1",
    });
    const guild = createMockGuild(["role-1"]);
    const oldMember = {
      partial: false,
      nickname: "old",
      roles: { cache: new Map([["role-2", {}]]) },
    } as unknown as GuildMember;
    const newMember = {
      id: "user-1",
      partial: false,
      nickname: "new",
      guild,
      user: { bot: false },
      roles: { cache: new Map([["role-2", {}]]) },
      presence: {
        status: "online",
        activities: [
          {
            name: "Minecraft",
            type: ActivityType.Playing,
            state: null,
            details: null,
          },
        ],
      },
    } as unknown as GuildMember;

    await (
      memberUpdateListener.handler as (
        oldMember: GuildMember,
        newMember: GuildMember,
        services: ModuleServices,
      ) => Promise<void>
    )(oldMember, newMember, services);
    expect(await getGranted(services, "guild-1", "user-1")).toEqual([]);
  });
});
