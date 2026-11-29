import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import {
  addSharedRole,
  getRoleByOwner,
  getUserRoleIndex,
  removeSharedRole,
  setRoleRecord,
  type RoleRecord,
} from "../data.js";

function createTestServices(options?: {
  delayMs?: number;
  failingCache?: boolean;
}) {
  const warnings: Array<{ msg: string; meta: unknown }> = [];
  let moduleDataGetCalls = 0;

  const base = createMockModuleServices({
    moduleName: "booster-roles",
    observability: {
      logger: {
        warn(msg: string, meta?: unknown) {
          warnings.push({ msg, meta });
        },
      },
    },
  });

  const delay = async () => {
    if (options?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  };

  const origModuleData = base.helpers.moduleData;
  base.helpers.moduleData = {
    ...origModuleData,
    async get(guildId, moduleName, targetId, key) {
      moduleDataGetCalls += 1;
      await delay();
      return origModuleData.get(guildId, moduleName, targetId, key);
    },
    async set(guildId, moduleName, targetId, key, value) {
      await delay();
      return origModuleData.set(guildId, moduleName, targetId, key, value);
    },
    async delete(guildId, moduleName, targetId, key) {
      await delay();
      return origModuleData.delete(guildId, moduleName, targetId, key);
    },
  };

  if (options?.failingCache && base.cache) {
    const origCache = base.cache;
    base.cache = {
      ...origCache,
      async get() {
        throw new Error("cache get boom");
      },
      async getOrLoad() {
        throw new Error("cache getOrLoad boom");
      },
      async set() {
        throw new Error("cache set boom");
      },
      async delete() {
        throw new Error("cache delete boom");
      },
    };
  }

  return {
    services: base,
    cache: base.cache!,
    warnings,
    getModuleDataGetCalls: () => moduleDataGetCalls,
  };
}

describe("getRoleByOwner caching & negative caching", () => {
  it("negative-caches non-owners so repeated lookups do not hit moduleData", async () => {
    const { services, cache, getModuleDataGetCalls } = createTestServices();

    const first = await getRoleByOwner(services, "guild-1", "user-1");
    expect(first).toBeNull();
    expect(getModuleDataGetCalls()).toBe(1);
    expect(await cache.has("booster-roles:owner:guild-1:user-1")).toBe(true);
    expect(
      await cache.get<string | null>("booster-roles:owner:guild-1:user-1"),
    ).toBeNull();

    const second = await getRoleByOwner(services, "guild-1", "user-1");
    expect(second).toBeNull();
    expect(getModuleDataGetCalls()).toBe(1);
  });

  it("invalidates negative cache when setRoleRecord is called on role creation", async () => {
    const { services, cache } = createTestServices();

    expect(await getRoleByOwner(services, "guild-1", "user-2")).toBeNull();
    expect(await cache.has("booster-roles:owner:guild-1:user-2")).toBe(true);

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
    const { services, warnings } = createTestServices({ failingCache: true });

    const result = await getRoleByOwner(services, "guild-1", "user-3");
    expect(result).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("cache getOrLoad failed");
  });
});

describe("UserRoleIndex locking", () => {
  it("serializes concurrent addSharedRole calls for the same (guildId, userId)", async () => {
    const { services } = createTestServices({ delayMs: 10 });

    await Promise.all([
      addSharedRole(services, "guild-1", "user-1", "role-a"),
      addSharedRole(services, "guild-1", "user-1", "role-b"),
      addSharedRole(services, "guild-1", "user-1", "role-c"),
    ]);

    const index = await getUserRoleIndex(services, "guild-1", "user-1");
    expect(index.shared.sort()).toEqual(["role-a", "role-b", "role-c"]);
  });

  it("serializes concurrent addSharedRole and removeSharedRole without losing updates", async () => {
    const { services } = createTestServices({ delayMs: 10 });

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
