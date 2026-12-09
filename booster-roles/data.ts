import { type ModuleServices, withKeyLock } from "@lumi/module-kit";
import { z } from "zod";

export const RoleKey = "role";
export const UserRolesKey = "roles";
export const BlacklistKey = "blacklist";
const RoleListPrefix = `${RoleKey}:`;
const BlacklistListPrefix = `${BlacklistKey}:`;
const RoleCacheTtlMs = 30_000;
const NegativeOwnerCacheTtlMs = 15_000;
const ListPageLimit = 1_000;

const RoleRecordSchema = z.object({
  roleId: z.string(),
  ownerId: z.string(),
  shares: z.array(z.string()),
  pendingRemovals: z.array(z.string()).default([]),
  createdAt: z.number(),
  graceUntil: z.number().nullable(),
});

const UserRoleIndexSchema = z.object({
  owned: z.array(z.string()).default([]),
  shared: z.array(z.string()).default([]),
});

const BlacklistRecordSchema = z.object({
  at: z.number(),
  by: z.string(),
  reason: z.string().optional(),
});

export type RoleRecord = z.infer<typeof RoleRecordSchema>;
export type UserRoleIndex = z.infer<typeof UserRoleIndexSchema>;
export type BlacklistRecord = z.infer<typeof BlacklistRecordSchema>;

function roleRecordKey(roleId: string): string {
  return `${RoleKey}:${roleId}`;
}

function blacklistRecordKey(userId: string): string {
  return `${BlacklistKey}:${userId}`;
}

function roleCacheKey(guildId: string, roleId: string): string {
  return `booster-roles:role:${guildId}:${roleId}`;
}

function ownerCacheKey(guildId: string, ownerId: string): string {
  return `booster-roles:owner:${guildId}:${ownerId}`;
}

async function cacheGetOrLoad<T>(
  services: ModuleServices,
  key: string,
  ttlMs: number,
  load: () => Promise<T | null>,
  negativeTtlMs?: number,
): Promise<T | null> {
  if (!services.cache) return load();
  try {
    return await services.cache.getOrLoad<T>(
      key,
      ttlMs,
      load,
      negativeTtlMs === undefined ? undefined : { negativeTtlMs },
    );
  } catch (error) {
    services.observability.logger.warn(
      "booster-roles cache getOrLoad failed",
      { key, error },
    );
    return load();
  }
}

async function cacheSet(
  services: ModuleServices,
  key: string,
  value: unknown,
  ttlMs: number,
): Promise<void> {
  if (!services.cache) return;
  try {
    await services.cache.set(key, value, ttlMs);
  } catch (error) {
    services.observability.logger.warn("booster-roles cache set failed", {
      key,
      error,
    });
  }
}

async function cacheDel(
  services: ModuleServices,
  key: string,
): Promise<void> {
  if (!services.cache) return;
  try {
    await services.cache.delete(key);
  } catch (error) {
    services.observability.logger.warn("booster-roles cache delete failed", {
      key,
      error,
    });
  }
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

export async function getRoleById(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<RoleRecord | null> {
  const load = async (): Promise<RoleRecord | null> => {
    const stored = await services.data
      .guild(guildId)
      .get<unknown>(roleRecordKey(roleId));
    const parsed = RoleRecordSchema.safeParse(stored);
    return parsed.success ? parsed.data : null;
  };

  return cacheGetOrLoad(
    services,
    roleCacheKey(guildId, roleId),
    RoleCacheTtlMs,
    load,
  );
}

export async function getRoleByOwner(
  services: ModuleServices,
  guildId: string,
  ownerId: string,
): Promise<RoleRecord | null> {
  const key = ownerCacheKey(guildId, ownerId);
  let loaded = false;
  const loadOwnerRoleId = async (): Promise<string | null> => {
    loaded = true;
    const index = await getUserRoleIndex(services, guildId, ownerId);
    for (const roleId of index.owned) {
      const record = await getRoleById(services, guildId, roleId);
      if (!record || record.ownerId !== ownerId) {
        await removeOwnedRole(services, guildId, ownerId, roleId);
        continue;
      }
      return record.roleId;
    }
    return null;
  };

  const roleId = await cacheGetOrLoad<string>(
    services,
    key,
    RoleCacheTtlMs,
    loadOwnerRoleId,
    NegativeOwnerCacheTtlMs,
  );

  if (!roleId) return null;
  const record = await getRoleById(services, guildId, roleId);
  if (record?.ownerId === ownerId) return record;

  await cacheDel(services, key);
  if (loaded) return null;

  const freshId = await loadOwnerRoleId();
  if (!freshId) return null;
  const freshRecord = await getRoleById(services, guildId, freshId);
  return freshRecord?.ownerId === ownerId ? freshRecord : null;
}

export async function setRoleRecord(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
): Promise<void> {
  await services.data
    .guild(guildId)
    .set(roleRecordKey(record.roleId), record);
  await cacheSet(
    services,
    roleCacheKey(guildId, record.roleId),
    record,
    RoleCacheTtlMs,
  );
  await cacheSet(
    services,
    ownerCacheKey(guildId, record.ownerId),
    record.roleId,
    RoleCacheTtlMs,
  );
}

export async function deleteRoleRecord(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
): Promise<boolean> {
  const deleted = await services.data
    .guild(guildId)
    .delete(roleRecordKey(record.roleId));
  await cacheDel(services, roleCacheKey(guildId, record.roleId));
  await cacheDel(services, ownerCacheKey(guildId, record.ownerId));
  return deleted;
}

export async function listRoleRecords(
  services: ModuleServices,
  guildId: string,
): Promise<RoleRecord[]> {
  const scope = services.data.guild(guildId);
  const records: RoleRecord[] = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      prefix: RoleListPrefix,
      limit: ListPageLimit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      const parsed = RoleRecordSchema.safeParse(row.value);
      if (parsed.success) records.push(parsed.data);
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }
  return records;
}

export async function getUserRoleIndex(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<UserRoleIndex> {
  const stored = await services.data
    .member(guildId, userId)
    .get<unknown>(UserRolesKey);
  const parsed = UserRoleIndexSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : { owned: [], shared: [] };
}

export async function saveUserRoleIndex(
  services: ModuleServices,
  guildId: string,
  userId: string,
  index: UserRoleIndex,
): Promise<void> {
  const next = {
    owned: uniqueIds(index.owned),
    shared: uniqueIds(index.shared),
  };
  const scope = services.data.member(guildId, userId);
  if (next.owned.length === 0 && next.shared.length === 0) {
    await scope.delete(UserRolesKey);
    return;
  }
  await scope.set(UserRolesKey, next);
}

async function mutateUserRoleIndex(
  services: ModuleServices,
  guildId: string,
  userId: string,
  mutate: (index: UserRoleIndex) => void,
): Promise<void> {
  await withKeyLock(
    services,
    `booster-roles:user-index:${guildId}:${userId}`,
    async () => {
      const index = await getUserRoleIndex(services, guildId, userId);
      mutate(index);
      await saveUserRoleIndex(services, guildId, userId, index);
    },
  );
}

export async function addOwnedRole(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await mutateUserRoleIndex(services, guildId, userId, (index) => {
    if (!index.owned.includes(roleId)) index.owned.push(roleId);
  });
}

export async function removeOwnedRole(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await mutateUserRoleIndex(services, guildId, userId, (index) => {
    index.owned = index.owned.filter((id) => id !== roleId);
  });
}

export async function addSharedRole(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await mutateUserRoleIndex(services, guildId, userId, (index) => {
    if (!index.shared.includes(roleId)) index.shared.push(roleId);
  });
}

export async function removeSharedRole(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await mutateUserRoleIndex(services, guildId, userId, (index) => {
    index.shared = index.shared.filter((id) => id !== roleId);
  });
}

export async function getBlacklistRecord(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<BlacklistRecord | null> {
  const stored = await services.data
    .guild(guildId)
    .get<unknown>(blacklistRecordKey(userId));
  const parsed = BlacklistRecordSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export async function isBlacklisted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<boolean> {
  return (await getBlacklistRecord(services, guildId, userId)) !== null;
}

export async function addBlacklist(
  services: ModuleServices,
  guildId: string,
  userId: string,
  by: string,
  reason?: string,
): Promise<void> {
  const record: BlacklistRecord = reason
    ? { at: Date.now(), by, reason }
    : { at: Date.now(), by };
  await services.data
    .guild(guildId)
    .set(blacklistRecordKey(userId), record);
}

export async function removeBlacklist(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<boolean> {
  return services.data.guild(guildId).delete(blacklistRecordKey(userId));
}

export interface ListedBlacklistRecord {
  userId: string;
  record: BlacklistRecord;
}

export async function listBlacklist(
  services: ModuleServices,
  guildId: string,
): Promise<ListedBlacklistRecord[]> {
  const scope = services.data.guild(guildId);
  const records: ListedBlacklistRecord[] = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      prefix: BlacklistListPrefix,
      limit: ListPageLimit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      const parsed = BlacklistRecordSchema.safeParse(row.value);
      if (parsed.success) {
        records.push({
          userId: row.key.slice(BlacklistListPrefix.length),
          record: parsed.data,
        });
      }
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }
  return records;
}
