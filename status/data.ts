import { type ModuleServices, mapWithConcurrency } from "@lumi/module-kit";
import { z } from "zod";
import { type ControllerCandidate, pickController } from "./logic.js";

export const ModuleName = "status";
export const EntriesKey = "entries";
export const StateKey = "state";

export const MaxEntries = 25;
export const MinIntervalSeconds = 60;
export const MaxIntervalSeconds = 24 * 60 * 60;
export const DefaultIntervalSeconds = 2 * 60;

const CacheTtlMs = 5 * 60_000;
const ControllerCacheKey = `${ModuleName}:cache:controller`;

export interface CachedController {
  controller: ControllerCandidate | null;
}

function entriesCacheKey(guildId: string): string {
  return `${ModuleName}:cache:entries:${guildId}`;
}

function stateCacheKey(guildId: string): string {
  return `${ModuleName}:cache:state:${guildId}`;
}

export const ActivityKinds = [
  "Playing",
  "Watching",
  "Listening",
  "Competing",
  "Custom",
  "Streaming",
] as const;
export type ActivityKind = (typeof ActivityKinds)[number];

export const PresenceStates = [
  "online",
  "idle",
  "dnd",
  "invisible",
] as const;
export type PresenceState = (typeof PresenceStates)[number];

export interface StatusEntry {
  id: number;
  text: string;
  type: ActivityKind;
  presence: PresenceState;
}

export interface RotationState {
  enabled: boolean;
  intervalSeconds: number;
  cursor: number;
  activatedAt: number;
  nextAt: number;
  lastEntryId: number | null;
}

const StatusEntrySchema = z.object({
  id: z.number().int().positive(),
  text: z.string(),
  type: z.enum(ActivityKinds),
  presence: z.enum(PresenceStates),
});

const EntriesSchema = z.array(StatusEntrySchema);

const RotationStateSchema = z.object({
  enabled: z.boolean().default(false),
  intervalSeconds: z
    .number()
    .int()
    .min(MinIntervalSeconds)
    .max(MaxIntervalSeconds)
    .default(DefaultIntervalSeconds),
  cursor: z.number().int().min(0).default(0),
  activatedAt: z.number().default(0),
  nextAt: z.number().default(0),
  lastEntryId: z.number().int().nullable().default(null),
});

export function defaultState(): RotationState {
  return {
    enabled: false,
    intervalSeconds: DefaultIntervalSeconds,
    cursor: 0,
    activatedAt: 0,
    nextAt: 0,
    lastEntryId: null,
  };
}

export function nextEntryId(entries: readonly StatusEntry[]): number {
  return entries.reduce((highest, entry) => Math.max(highest, entry.id), 0) + 1;
}

export async function getEntries(
  services: ModuleServices,
  guildId: string,
): Promise<StatusEntry[]> {
  const load = async (): Promise<StatusEntry[]> => {
    const raw = await services.data.guild(guildId).get<unknown>(EntriesKey);
    const parsed = EntriesSchema.safeParse(raw);
    return parsed.success ? parsed.data : [];
  };

  if (!services.cache) return load();
  return (
    (await services.cache.getOrLoad<StatusEntry[]>(
      entriesCacheKey(guildId),
      CacheTtlMs,
      load,
    )) ?? []
  );
}

export async function saveEntries(
  services: ModuleServices,
  guildId: string,
  entries: readonly StatusEntry[],
): Promise<void> {
  await services.data.guild(guildId).set(EntriesKey, entries);
  await services.cache?.delete(entriesCacheKey(guildId));
}

export async function getState(
  services: ModuleServices,
  guildId: string,
): Promise<RotationState> {
  const load = async (): Promise<RotationState> => {
    const raw = await services.data.guild(guildId).get<unknown>(StateKey);
    const parsed = RotationStateSchema.safeParse(raw ?? {});
    return parsed.success ? parsed.data : defaultState();
  };

  if (!services.cache) return load();
  return (
    (await services.cache.getOrLoad<RotationState>(
      stateCacheKey(guildId),
      CacheTtlMs,
      load,
    )) ?? defaultState()
  );
}

export async function saveState(
  services: ModuleServices,
  guildId: string,
  state: RotationState,
): Promise<void> {
  await services.data.guild(guildId).set(StateKey, state);
  await services.cache?.delete(stateCacheKey(guildId), ControllerCacheKey);
}

export async function getActiveController(
  services: ModuleServices,
): Promise<ControllerCandidate | null> {
  const load = async (): Promise<CachedController> => {
    const enabledGuildIds = [...services.client.guilds.cache.keys()].filter(
      (guildId) => services.modules.isEnabled(guildId, ModuleName),
    );
    const loaded = await mapWithConcurrency(
      enabledGuildIds,
      5,
      async (guildId) => {
        const raw = await services.data.guild(guildId).get<unknown>(StateKey);
        if (raw === null || raw === undefined) return null;
        const parsed = RotationStateSchema.safeParse(raw);
        return parsed.success ? { guildId, value: parsed.data } : null;
      },
    );
    const rows = loaded.filter(
      (row): row is { guildId: string; value: RotationState } => row !== null,
    );
    return { controller: pickController(rows) };
  };

  const cached = services.cache
    ? await services.cache.getOrLoad<CachedController>(
        ControllerCacheKey,
        CacheTtlMs,
        load,
      )
    : await load();

  const controller = cached?.controller ?? null;
  if (
    controller &&
    !services.modules.isEnabled(controller.guildId, ModuleName)
  ) {
    await services.cache?.delete(ControllerCacheKey);
    const refreshed = services.cache
      ? await services.cache.getOrLoad<CachedController>(
          ControllerCacheKey,
          CacheTtlMs,
          load,
        )
      : await load();
    return refreshed?.controller ?? null;
  }

  return controller;
}
