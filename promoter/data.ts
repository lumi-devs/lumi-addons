import { readTypedConfig, type ModuleServices } from "@lumi/module-kit";
import type { UserPrimaryGuild } from "discord.js";
import { z } from "zod";

export const ModuleName = "promoter";
export const ConfigKey = "promoter-config";

const StringListSchema = z
  .preprocess((value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
      return value
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    }
    return value;
  }, z.array(z.string()))
  .default([]);

export const ConfigSchema = z.object({
  promoterRoleId: z.string().nullable().default(null),
  matchTerms: StringListSchema,
  detectServerTag: z.boolean().default(true),
  logChannelId: z.string().nullable().default(null),
  sweepIntervalMinutes: z.number().int().min(1).max(1440).default(10),
});

export type PromoterConfig = z.infer<typeof ConfigSchema>;

export interface GrantedRecord {
  grantedAt: string;
  reason: string;
}

export interface PromoterStats {
  grants: number;
  revokes: number;
}

const GrantedTtlMs = 60_000;
const GrantedNegativeTtlMs = 30_000;
export const GrantedKey = "granted";
const GrantsStatsKey = "stats:grants";
const RevokesStatsKey = "stats:revokes";
const StatsTarget = "_";

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<PromoterConfig> {
  try {
    return await readTypedConfig(services, ConfigSchema, ConfigKey, guildId);
  } catch (error) {
    services.observability.logger.warn(
      "promoter config read failed, using defaults",
      { guildId, error },
    );
    return ConfigSchema.parse({});
  }
}

export function statusMatches(
  statusText: string,
  terms: readonly string[],
): boolean {
  if (!statusText) return false;
  const haystack = statusText.toLowerCase();
  return terms.some((term) => {
    const needle = term.trim().toLowerCase();
    return needle.length > 0 && haystack.includes(needle);
  });
}

export function wearsServerTag(
  primaryGuild: UserPrimaryGuild | null | undefined,
  guildId: string,
): boolean {
  return Boolean(
    primaryGuild?.identityEnabled &&
      primaryGuild.identityGuildId === guildId,
  );
}

export function describeSignals(statusMatched: boolean, tagMatched: boolean): string {
  const signals: string[] = [];
  if (statusMatched) signals.push("custom status");
  if (tagMatched) signals.push("server tag");
  return signals.length > 0 ? signals.join(" + ") : "promotion";
}

function grantedCacheKey(guildId: string, userId: string): string {
  return `${ModuleName}:granted:${guildId}:${userId}`;
}

const ListPageSize = 1000;

async function invalidateGrantedCache(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<void> {
  await services.cache
    ?.delete(grantedCacheKey(guildId, userId))
    .catch(() => undefined);
}

export async function getGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<GrantedRecord | null> {
  const load = (): Promise<GrantedRecord | null> =>
    services.helpers.moduleData.get<GrantedRecord>(
      guildId,
      ModuleName,
      userId,
      GrantedKey,
    );

  if (!services.cache) return load();
  return (await services.cache.getOrLoad(
    grantedCacheKey(guildId, userId),
    GrantedTtlMs,
    load,
    { negativeTtlMs: GrantedNegativeTtlMs },
  )) as GrantedRecord | null;
}

export async function listGrantedUserIds(
  services: ModuleServices,
  guildId: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  let after: { guildId: string; targetId: string; key: string } | undefined;
  while (true) {
    const batch = await services.helpers.moduleData.list<GrantedRecord>({
      guildId,
      moduleName: ModuleName,
      key: GrantedKey,
      limit: ListPageSize,
      ...(after ? { after } : {}),
    });
    for (const entry of batch) {
      ids.add(entry.targetId);
    }
    if (batch.length < ListPageSize) break;
    const last = batch[batch.length - 1];
    if (!last) break;
    after = {
      guildId: last.guildId,
      targetId: last.targetId,
      key: last.key,
    };
  }
  return ids;
}

export async function setGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
  record: GrantedRecord,
): Promise<void> {
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    userId,
    GrantedKey,
    record,
  );
  await invalidateGrantedCache(services, guildId, userId);
}

export async function clearGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const deleted = await services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    userId,
    GrantedKey,
  );
  await invalidateGrantedCache(services, guildId, userId);
  return deleted;
}

export async function getStats(
  services: ModuleServices,
  guildId: string,
): Promise<PromoterStats> {
  const [grants, revokes] = await Promise.all([
    services.helpers.moduleData.get<number>(
      guildId,
      ModuleName,
      StatsTarget,
      GrantsStatsKey,
    ),
    services.helpers.moduleData.get<number>(
      guildId,
      ModuleName,
      StatsTarget,
      RevokesStatsKey,
    ),
  ]);
  return {
    grants: typeof grants === "number" ? grants : 0,
    revokes: typeof revokes === "number" ? revokes : 0,
  };
}

export async function bumpStats(
  services: ModuleServices,
  guildId: string,
  field: keyof PromoterStats,
): Promise<void> {
  const key = field === "grants" ? GrantsStatsKey : RevokesStatsKey;
  await services.helpers.moduleData.incr(
    guildId,
    ModuleName,
    StatsTarget,
    key,
    1,
  );
}
