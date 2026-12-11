import type { ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import { LastCatchTtlMs } from "./constants.js";

export const StatKeys = {
  caught: "stats:caught",
  deleted: "stats:deleted",
  softBanned: "stats:softban",
  timedOut: "stats:timeout",
  kicked: "stats:kick",
  banned: "stats:ban",
  failed: "stats:failed",
  ignored: "stats:ignored",
  dryRun: "stats:dryrun",
} as const;

export type StatKey = keyof typeof StatKeys;

const LastCatchKey = "last-catch";

const CatchRecordSchema = z.object({
  userId: z.string().min(1),
  channelId: z.string().min(1),
  trapChannelId: z.string().min(1),
  action: z.string().min(1),
  outcome: z.string().min(1),
  at: z.number().finite(),
});

export type CatchRecord = z.infer<typeof CatchRecordSchema>;

export interface HoneypotStats {
  caught: number;
  deleted: number;
  softBanned: number;
  timedOut: number;
  kicked: number;
  banned: number;
  failed: number;
  ignored: number;
  dryRun: number;
}

export async function readStats(
  services: ModuleServices,
  guildId: string,
): Promise<HoneypotStats> {
  const values = await services.data
    .guild(guildId)
    .getMany<number>(Object.values(StatKeys));
  const read = (key: string): number => {
    const value = values.get(key);
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  return {
    caught: read(StatKeys.caught),
    deleted: read(StatKeys.deleted),
    softBanned: read(StatKeys.softBanned),
    timedOut: read(StatKeys.timedOut),
    kicked: read(StatKeys.kicked),
    banned: read(StatKeys.banned),
    failed: read(StatKeys.failed),
    ignored: read(StatKeys.ignored),
    dryRun: read(StatKeys.dryRun),
  };
}

export async function readLastCatch(
  services: ModuleServices,
  guildId: string,
): Promise<CatchRecord | null> {
  const stored = await services.data.guild(guildId).get<unknown>(LastCatchKey);
  const parsed = CatchRecordSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export async function bumpStats(
  services: ModuleServices,
  guildId: string,
  bump: readonly StatKey[],
): Promise<void> {
  const scope = services.data.guild(guildId);
  await Promise.all(
    bump.map((stat) => scope.incr(StatKeys[stat], 1).catch(() => undefined)),
  );
}

export async function recordCatch(
  services: ModuleServices,
  guildId: string,
  record: CatchRecord,
  bump: readonly StatKey[],
): Promise<void> {
  const scope = services.data.guild(guildId);
  await Promise.all([
    bumpStats(services, guildId, bump),
    scope
      .set(LastCatchKey, record, { ttlMs: LastCatchTtlMs })
      .catch(() => undefined),
  ]);
}

export async function deleteLastCatchForUser(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const last = await readLastCatch(services, guildId);
  if (!last || last.userId !== userId) return 0;
  const deleted = await services.data.guild(guildId).delete(LastCatchKey);
  return deleted ? 1 : 0;
}
