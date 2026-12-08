import { defineConfig } from "@lumi/addon-kit";
import type { ModuleServices, ScopedDataAccessor } from "@lumi/module-kit";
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

const ConfigStore = defineConfig({ key: ConfigKey, schema: ConfigSchema });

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
const GrantedKeyPrefix = "granted:";
const GrantsStatsKey = "stats:grants";
const RevokesStatsKey = "stats:revokes";
const ListPageSize = 1000;

function guildData(
  services: ModuleServices,
  guildId: string,
): ScopedDataAccessor {
  return services.data.guild(guildId);
}

function grantedKey(userId: string): string {
  return `${GrantedKeyPrefix}${userId}`;
}

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<PromoterConfig> {
  try {
    return await ConfigStore.get(services, guildId);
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
    guildData(services, guildId).get<GrantedRecord>(grantedKey(userId));

  if (!services.cache) return load();
  return services.cache.getOrLoad<GrantedRecord>(
    grantedCacheKey(guildId, userId),
    GrantedTtlMs,
    load,
    { negativeTtlMs: GrantedNegativeTtlMs },
  );
}

export async function listGrantedUserIds(
  services: ModuleServices,
  guildId: string,
): Promise<Set<string>> {
  const scope = guildData(services, guildId);
  const ids = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await scope.list<GrantedRecord>({
      prefix: GrantedKeyPrefix,
      limit: ListPageSize,
      ...(after === undefined ? {} : { after }),
    });
    for (const row of page.rows) {
      ids.add(row.key.slice(GrantedKeyPrefix.length));
    }
    const last = page.rows.at(-1);
    if (!page.hasMore || last === undefined) return ids;
    after = last.id;
  }
}

export async function setGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
  record: GrantedRecord,
): Promise<void> {
  await guildData(services, guildId).set(grantedKey(userId), record);
  await invalidateGrantedCache(services, guildId, userId);
}

export async function clearGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const deleted = await guildData(services, guildId).delete(
    grantedKey(userId),
  );
  await invalidateGrantedCache(services, guildId, userId);
  return deleted ? 1 : 0;
}

export async function getStats(
  services: ModuleServices,
  guildId: string,
): Promise<PromoterStats> {
  const values = await guildData(services, guildId).getMany<number>([
    GrantsStatsKey,
    RevokesStatsKey,
  ]);
  const count = (value: number | null | undefined): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    grants: count(values.get(GrantsStatsKey)),
    revokes: count(values.get(RevokesStatsKey)),
  };
}

export async function bumpStats(
  services: ModuleServices,
  guildId: string,
  field: keyof PromoterStats,
): Promise<void> {
  const key = field === "grants" ? GrantsStatsKey : RevokesStatsKey;
  await guildData(services, guildId).incr(key, 1);
}
