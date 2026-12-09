import type { ModuleServices } from "@lumi/module-kit";
import type { Guild } from "discord.js";
import { z } from "zod";
import type { TopStatsEntry } from "./ui.js";

export const MentionsPrefix = "mentions:";
const MentionCounterTtlMs = 48 * 3600_000;
const BlockSafetyTtlMs = 30 * 24 * 60 * 60 * 1000;
const BlockCacheTtlMs = 60_000;
const BlockNegativeTtlMs = 15_000;
const ListLimit = 5_000;
const HistoryDayWindow = 3;

export function utcDayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function mentionsKey(day: string): string {
  return `${MentionsPrefix}${day}`;
}

export function mentionCounterKey(day: string, roleId: string): string {
  return `${mentionsKey(day)}:${roleId}`;
}

function recentUtcDays(count: number, now = Date.now()): string[] {
  return Array.from({ length: count }, (_, index) =>
    utcDayKey(new Date(now - index * 86_400_000)),
  );
}

function countValue(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.trunc(numeric));
}

export async function recordRoleMentions(
  services: ModuleServices,
  guildId: string,
  roleIds: readonly string[],
): Promise<void> {
  const scope = services.data.custom("mentions", guildId);
  const day = utcDayKey();

  await Promise.all(
    [...new Set(roleIds)].map((roleId) =>
      scope.incr(mentionCounterKey(day, roleId), 1, {
        ttlMs: MentionCounterTtlMs,
      }),
    ),
  );
}

export async function getTodayCounts(
  services: ModuleServices,
  guildId: string,
): Promise<Map<string, number>> {
  const scope = services.data.custom("mentions", guildId);
  const prefix = `${mentionsKey(utcDayKey())}:`;
  const counts = new Map<string, number>();
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      prefix,
      limit: ListLimit,
      ...(after !== undefined ? { after } : {}),
    });

    for (const row of page.rows) {
      const roleId = row.key.slice(prefix.length);
      const count = countValue(row.value);
      if (roleId.length > 0 && count > 0) counts.set(roleId, count);
    }

    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  return counts;
}

export interface DailyRoleCount {
  day: string;
  count: number;
}

export async function getTodayRankedMentions(
  services: ModuleServices,
  guild: Guild,
): Promise<TopStatsEntry[]> {
  const counts = await getTodayCounts(services, guild.id);
  return [...counts.entries()]
    .map(([roleId, count]) => ({
      roleId,
      roleName: guild.roles.cache.get(roleId)?.name ?? null,
      count,
    }))
    .sort((a, b) => b.count - a.count || a.roleId.localeCompare(b.roleId));
}

export async function getRoleDailyCounts(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<DailyRoleCount[]> {
  const scope = services.data.custom("mentions", guildId);
  const days = recentUtcDays(HistoryDayWindow);
  const values = await scope.getMany<unknown>(
    days.map((day) => mentionCounterKey(day, roleId)),
  );

  return days
    .map((day) => ({
      day,
      count: countValue(values.get(mentionCounterKey(day, roleId))),
    }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.day.localeCompare(a.day));
}

export const BlockRecordSchema = z.object({
  roleId: z.string(),
  roleName: z.string(),
  expiresAt: z.number(),
  previousMentionable: z.boolean(),
});

export type BlockRecord = z.infer<typeof BlockRecordSchema>;

function parseBlock(value: unknown): BlockRecord | null {
  const parsed = BlockRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function blockCacheKey(guildId: string, roleId: string): string {
  return `block:${guildId}:${roleId}`;
}

async function invalidateBlockCache(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<void> {
  await services.cache
    ?.delete(blockCacheKey(guildId, roleId))
    .catch((error: unknown) => {
      services.observability.logger.warn("rolementions cache delete failed", {
        guildId,
        roleId,
        error,
      });
    });
}

export async function getBlock(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<BlockRecord | null> {
  const load = async (): Promise<BlockRecord | null> =>
    parseBlock(await services.data.custom("blocks", guildId).get(roleId));

  if (services.cache) {
    return services.cache.getOrLoad<BlockRecord>(
      blockCacheKey(guildId, roleId),
      BlockCacheTtlMs,
      load,
      { negativeTtlMs: BlockNegativeTtlMs },
    );
  }

  return load();
}

export async function listBlocks(
  services: ModuleServices,
  guildId: string,
): Promise<BlockRecord[]> {
  const scope = services.data.custom("blocks", guildId);
  const blocks: BlockRecord[] = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      limit: ListLimit,
      ...(after !== undefined ? { after } : {}),
    });

    for (const row of page.rows) {
      const block = parseBlock(row.value);
      if (block) blocks.push(block);
    }

    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  return blocks;
}

export async function setBlock(
  services: ModuleServices,
  guildId: string,
  block: BlockRecord,
): Promise<void> {
  await services.data
    .custom("blocks", guildId)
    .set(block.roleId, block, {
      ttlMs: Math.max(0, block.expiresAt - Date.now()) + BlockSafetyTtlMs,
    });
  await invalidateBlockCache(services, guildId, block.roleId);
}

export async function deleteBlock(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<boolean> {
  const deleted = await services.data
    .custom("blocks", guildId)
    .delete(roleId);
  await invalidateBlockCache(services, guildId, roleId);
  return deleted;
}
