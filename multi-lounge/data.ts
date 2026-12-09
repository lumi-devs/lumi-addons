import { createHash } from "node:crypto";
import { defineConfig } from "@lumi/addon-kit";
import {
  claimCooldown,
  type ModuleServices,
  type ScopedDataAccessor,
} from "@lumi/module-kit";
import { z } from "zod";

export const ModuleName = "multi-lounge";
export const ConfigKey = "multi-lounge-config";

const GroupPrefix = "group:";
const StatsKey = "stats";
const MaxKeyLength = 128;
const ListPageSize = 1000;

export const ConfigSchema = z.object({
  baseChannelIds: z.array(z.string().min(1)).default([]),
  busyThreshold: z.number().int().min(1).max(99).default(2),
  maxExtras: z.number().int().min(1).max(25).default(5),
  nameTemplate: z.string().trim().min(1).max(100).default("Lounge {n}"),
  creationCooldownSeconds: z.number().int().min(0).max(300).default(10),
});

export type Config = z.infer<typeof ConfigSchema>;

const ConfigStore = defineConfig({ key: ConfigKey, schema: ConfigSchema });

export interface ExtraLounge {
  channelId: string;
  number: number;
}

export interface ManagedGroup {
  baseId: string;
  extras: ExtraLounge[];
}

export interface LoungeStats {
  creations: number;
  deletions: number;
  peakUsers: number;
}

function guildData(
  services: ModuleServices,
  guildId: string,
): ScopedDataAccessor {
  return services.data.guild(guildId);
}

export function loungeName(template: string, n: number): string {
  return template.replace(/\{n\}/g, String(n));
}

export function nextFreeNumber(used: readonly number[]): number {
  const taken = new Set(used);
  let n = 1;
  while (taken.has(n)) n += 1;
  return n;
}

export function allBusy(
  counts: readonly number[],
  threshold: number,
): boolean {
  return counts.length > 0 && counts.every((count) => count >= threshold);
}

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<Config | null> {
  const parsed = await ConfigStore.get(services, guildId).catch(() => null);
  if (!parsed) return null;
  return {
    ...parsed,
    baseChannelIds: [...new Set(parsed.baseChannelIds)],
  };
}

function groupKey(baseId: string): string {
  const key = `${GroupPrefix}${baseId}`;
  if (key.length <= MaxKeyLength) return key;
  const digest = createHash("sha1").update(baseId).digest("hex").slice(0, 16);
  return `${GroupPrefix}${digest}`;
}

function isExtra(value: unknown): value is ExtraLounge {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.channelId === "string" &&
    typeof record.number === "number" &&
    Number.isInteger(record.number) &&
    record.number > 0
  );
}

function toGroup(baseId: string, value: unknown): ManagedGroup {
  if (!value || typeof value !== "object") {
    return { baseId, extras: [] };
  }
  const record = value as Record<string, unknown>;
  const rawExtras = Array.isArray(record.extras) ? record.extras : [];
  const extras = rawExtras
    .filter(isExtra)
    .map((extra) => ({ channelId: extra.channelId, number: extra.number }));
  return { baseId, extras };
}

function baseIdFromEntry(value: unknown, key: string): string {
  if (value && typeof value === "object") {
    const stored = (value as Record<string, unknown>).baseId;
    if (typeof stored === "string" && stored.length > 0) return stored;
  }
  return key.startsWith(GroupPrefix) ? key.slice(GroupPrefix.length) : key;
}

export async function writeGroup(
  services: ModuleServices,
  guildId: string,
  group: ManagedGroup,
): Promise<void> {
  await guildData(services, guildId).set(groupKey(group.baseId), group);
}

export async function removeGroup(
  services: ModuleServices,
  guildId: string,
  baseId: string,
): Promise<void> {
  await guildData(services, guildId).delete(groupKey(baseId));
}

export async function listGroups(
  services: ModuleServices,
  guildId: string,
): Promise<ManagedGroup[]> {
  const scope = guildData(services, guildId);
  const groups: ManagedGroup[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await scope.list<unknown>({
      prefix: GroupPrefix,
      limit: ListPageSize,
      ...(after === undefined ? {} : { after }),
    });
    for (const row of page.rows) {
      groups.push(toGroup(baseIdFromEntry(row.value, row.key), row.value));
    }
    const last = page.rows.at(-1);
    if (!page.hasMore || last === undefined) return groups;
    after = last.id;
  }
}

function normalizeStats(value: unknown): LoungeStats {
  if (!value || typeof value !== "object") {
    return { creations: 0, deletions: 0, peakUsers: 0 };
  }
  const record = value as Record<string, unknown>;
  const count = (entry: unknown): number =>
    typeof entry === "number" && Number.isFinite(entry) && entry > 0
      ? Math.trunc(entry)
      : 0;
  return {
    creations: count(record.creations),
    deletions: count(record.deletions),
    peakUsers: count(record.peakUsers),
  };
}

export async function writeStats(
  services: ModuleServices,
  guildId: string,
  stats: LoungeStats,
): Promise<void> {
  await guildData(services, guildId).set(StatsKey, stats);
}

export async function readStats(
  services: ModuleServices,
  guildId: string,
): Promise<LoungeStats> {
  return normalizeStats(await guildData(services, guildId).get(StatsKey));
}

function cooldownKey(guildId: string, baseId: string): string {
  return `${ModuleName}:create:${guildId}:${baseId}`;
}

export async function isCreationCooldownActive(
  services: ModuleServices,
  guildId: string,
  baseId: string,
): Promise<boolean> {
  try {
    const raw = await services.locks.getString(cooldownKey(guildId, baseId));
    if (raw === null) return false;
    const expiresAt = Number(raw);
    return Number.isFinite(expiresAt) && expiresAt > Date.now();
  } catch {
    return false;
  }
}

export async function claimCreationCooldown(
  services: ModuleServices,
  guildId: string,
  baseId: string,
  seconds: number,
): Promise<boolean> {
  if (seconds <= 0) return true;
  try {
    const claim = await claimCooldown(
      services,
      cooldownKey(guildId, baseId),
      seconds * 1_000,
    );
    return claim.ok;
  } catch {
    return false;
  }
}
