import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import {
  addBlacklist,
  addSharedRole,
  getBlacklistRecord,
  getRoleById,
  getRoleByOwner,
  getUserRoleIndex,
  listBlacklist,
  listRoleRecords,
  type RoleRecord,
  removeSharedRole,
  setRoleRecord,
} from "../data.js";

function createTestServices(options?: {
  delayMs?: number;
  failingCache?: boolean;
}) {
  const warnings: Array<{ msg: string; meta: unknown }> = [];
  let dataReads = 0;

  const services = createMockModuleServices({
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

  const moduleData = services.db.moduleData;
  const originalGet = moduleData.get;
  const originalSet = moduleData.set;
  const originalDelete = moduleData.delete;

  moduleData.get = async <T>(
    guildId: string | null,
    moduleName: string,
    targetId: string,
    key: string,
  ) => {
    dataReads += 1;
    await delay();
    return originalGet<T>(guildId, moduleName, targetId, key);
  };
  moduleData.set = async <T>(
    guildId: string | null,
    moduleName: string,
    targetId: string,
    key: string,
    value: T,
    setOptions?: { ttlMs?: number },
  ) => {
    await delay();
    return originalSet(guildId, moduleName, targetId, key, value, setOptions);
  };
  moduleData.delete = async (
    guildId: string | null,
    moduleName: string,
    targetId: string,
    key: string,
  ) => {
    await delay();
    return originalDelete(guildId, moduleName, targetId, key);
  };

  if (options?.failingCache && services.cache) {
    services.cache.getOrLoad = async () => {
      throw new Error("cache getOrLoad boom");
    };
    services.cache.set = async () => {
      throw new Error("cache set boom");
    };
    services.cache.delete = async () => {
      throw new Error("cache delete boom");
    };
  }

  return {
    services,
    warnings,
    getDataReadCount: () => dataReads,
  };
}

describe("getRoleByOwner caching & negative caching", () => {
  it("negative-caches non-owners so repeated lookups do not hit storage", async () => {
    const { services, getDataReadCount } = createTestServices();

    const first = await getRoleByOwner(services, "guild-1", "user-1");
    expect(first).toBeNull();
    expect(getDataReadCount()).toBe(1);

    const second = await getRoleByOwner(services, "guild-1", "user-1");
    expect(second).toBeNull();
    expect(getDataReadCount()).toBe(1);
  });

  it("invalidates negative cache when setRoleRecord is called on role creation", async () => {
    const { services } = createTestServices();

    expect(await getRoleByOwner(services, "guild-1", "user-2")).toBeNull();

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

describe("guild-scoped storage", () => {
  const record = (roleId: string, ownerId: string): RoleRecord => ({
    roleId,
    ownerId,
    shares: [],
    pendingRemovals: [],
    createdAt: Date.now(),
    graceUntil: null,
  });

  it("lists every role record of one guild and keeps guilds isolated", async () => {
    const { services } = createTestServices();

    await setRoleRecord(services, "guild-1", record("role-a", "user-1"));
    await setRoleRecord(services, "guild-1", record("role-b", "user-2"));
    await setRoleRecord(services, "guild-2", record("role-c", "user-3"));

    const guildOne = await listRoleRecords(services, "guild-1");
    expect(guildOne.map((entry) => entry.roleId).sort()).toEqual([
      "role-a",
      "role-b",
    ]);
    expect(await getRoleById(services, "guild-1", "role-c")).toBeNull();
  });

  it("lists blacklist entries with their user ids per guild", async () => {
    const { services } = createTestServices();

    await addBlacklist(services, "guild-1", "user-1", "mod-1", "spam");
    await addBlacklist(services, "guild-1", "user-2", "mod-1");
    await addBlacklist(services, "guild-2", "user-3", "mod-2");

    const listed = await listBlacklist(services, "guild-1");
    expect(listed.map((entry) => entry.userId).sort()).toEqual([
      "user-1",
      "user-2",
    ]);
    expect((await getBlacklistRecord(services, "guild-1", "user-1"))?.reason).toBe(
      "spam",
    );
    expect(await getBlacklistRecord(services, "guild-2", "user-1")).toBeNull();
  });
});
