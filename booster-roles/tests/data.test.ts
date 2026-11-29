import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import {
  addSharedRole,
  getRoleByOwner,
  getUserRoleIndex,
  removeSharedRole,
  setRoleRecord,
  type RoleRecord,
} from "../data.js";

function createMockServices(options?: {
  delayMs?: number;
  failingCache?: boolean;
}) {
  const store = new Map<string, unknown>();
  const cacheStore = new Map<string, { value: unknown; ttlMs: number }>();
  const warnings: Array<{ msg: string; meta: unknown }> = [];
  let moduleDataGetCalls = 0;

  const keyFor = (
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
  ) => `${guildId}:${moduleName}:${targetId}:${key}`;

  const delay = async () => {
    if (options?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  };

  const services = {
    moduleName: "booster-roles",
    observability: {
      logger: {
        warn(msg: string, meta?: unknown) {
          warnings.push({ msg, meta });
        },
        info() {},
        error() {},
        debug() {},
      },
    },
    cache: {
      async get(key: string) {
        if (options?.failingCache) throw new Error("cache get boom");
        return cacheStore.get(key)?.value ?? null;
      },
      async set(key: string, value: unknown, ttlMs: number) {
        if (options?.failingCache) throw new Error("cache set boom");
        cacheStore.set(key, { value, ttlMs });
      },
      async delete(...keys: string[]) {
        if (options?.failingCache) throw new Error("cache delete boom");
        for (const key of keys) cacheStore.delete(key);
      },
    },
    helpers: {
      cache: {
        distributed: false,
      },
      moduleData: {
        async get(
          guildId: string,
          moduleName: string,
          targetId: string,
          key: string,
        ) {
          moduleDataGetCalls += 1;
          await delay();
          return store.get(keyFor(guildId, moduleName, targetId, key)) ?? null;
        },
        async set(
          guildId: string,
          moduleName: string,
          targetId: string,
          key: string,
          value: unknown,
        ) {
          await delay();
          store.set(keyFor(guildId, moduleName, targetId, key), value);
        },
        async delete(
          guildId: string,
          moduleName: string,
          targetId: string,
          key: string,
        ) {
          await delay();
          return store.delete(keyFor(guildId, moduleName, targetId, key))
            ? 1
            : 0;
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    cacheStore,
    warnings,
    getModuleDataGetCalls: () => moduleDataGetCalls,
  };
}

describe("getRoleByOwner caching & negative caching", () => {
  it("negative-caches non-owners so repeated lookups do not hit moduleData", async () => {
    const { services, cacheStore, getModuleDataGetCalls } =
      createMockServices();

    const first = await getRoleByOwner(services, "guild-1", "user-1");
    expect(first).toBeNull();
    expect(getModuleDataGetCalls()).toBe(1);
    expect(cacheStore.get("booster-roles:owner:guild-1:user-1")?.value).toBe(
      "__none__",
    );

    const second = await getRoleByOwner(services, "guild-1", "user-1");
    expect(second).toBeNull();
    expect(getModuleDataGetCalls()).toBe(1);
  });

  it("invalidates negative cache when setRoleRecord is called on role creation", async () => {
    const { services, cacheStore } = createMockServices();

    expect(await getRoleByOwner(services, "guild-1", "user-2")).toBeNull();
    expect(cacheStore.get("booster-roles:owner:guild-1:user-2")?.value).toBe(
      "__none__",
    );

    const record: RoleRecord = {
      roleId: "role-2",
      ownerId: "user-2",
      shares: [],
      pendingRemovals: [],
      createdAt: Date.now(),
      graceUntil: null,
    };
    await setRoleRecord(services, "guild-1", record);

    const found = await getRoleByOwner(services, "guild-1", "user-2");
    expect(found).toEqual(record);
  });

  it("logs cache errors via logger.warn instead of throwing or silently swallowing", async () => {
    const { services, warnings } = createMockServices({ failingCache: true });

    const result = await getRoleByOwner(services, "guild-1", "user-3");
    expect(result).toBeNull();
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.some((w) => w.msg.includes("cache get failed"))).toBe(true);
    expect(warnings.some((w) => w.msg.includes("cache set failed"))).toBe(true);
  });
});

describe("UserRoleIndex locking", () => {
  it("serializes concurrent addSharedRole calls for the same (guildId, userId)", async () => {
    const { services } = createMockServices({ delayMs: 10 });

    await Promise.all([
      addSharedRole(services, "guild-1", "user-1", "role-a"),
      addSharedRole(services, "guild-1", "user-1", "role-b"),
      addSharedRole(services, "guild-1", "user-1", "role-c"),
    ]);

    const index = await getUserRoleIndex(services, "guild-1", "user-1");
    expect(index.shared.sort()).toEqual(["role-a", "role-b", "role-c"]);
  });

  it("serializes concurrent addSharedRole and removeSharedRole without losing updates", async () => {
    const { services } = createMockServices({ delayMs: 10 });

    await addSharedRole(services, "guild-1", "user-2", "role-1");
    await Promise.all([
      removeSharedRole(services, "guild-1", "user-2", "role-1"),
      addSharedRole(services, "guild-1", "user-2", "role-2"),
      addSharedRole(services, "guild-1", "user-2", "role-3"),
    ]);

    const index = await getUserRoleIndex(services, "guild-1", "user-2");
    expect(index.shared.sort()).toEqual(["role-2", "role-3"]);
  });
});
