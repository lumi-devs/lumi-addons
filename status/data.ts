import type { ModuleServices } from "@lumi/module-kit";
import { pickController, type ControllerCandidate } from "./logic.js";

export const ModuleName = "status";
export const TargetId = "_";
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
  const load = async (): Promise<StatusEntry[]> =>
    (await services.helpers.moduleData.get<StatusEntry[]>(
      guildId,
      ModuleName,
      TargetId,
      EntriesKey,
    )) ?? [];

  if (!services.cache) return load();
  return (
    ((await services.cache.getOrLoad(
      entriesCacheKey(guildId),
      CacheTtlMs,
      load,
    )) as StatusEntry[] | null) ?? []
  );
}

export async function saveEntries(
  services: ModuleServices,
  guildId: string,
  entries: readonly StatusEntry[],
): Promise<void> {
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    TargetId,
    EntriesKey,
    entries,
  );
  await services.cache?.delete(entriesCacheKey(guildId));
}

export async function getState(
  services: ModuleServices,
  guildId: string,
): Promise<RotationState> {
  const load = async (): Promise<RotationState> =>
    (await services.helpers.moduleData.get<RotationState>(
      guildId,
      ModuleName,
      TargetId,
      StateKey,
    )) ?? defaultState();

  if (!services.cache) return load();
  return (
    ((await services.cache.getOrLoad(
      stateCacheKey(guildId),
      CacheTtlMs,
      load,
    )) as RotationState | null) ?? defaultState()
  );
}

export async function saveState(
  services: ModuleServices,
  guildId: string,
  state: RotationState,
): Promise<void> {
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    TargetId,
    StateKey,
    state,
  );
  await services.cache?.delete(stateCacheKey(guildId), ControllerCacheKey);
}

export async function getActiveController(
  services: ModuleServices,
): Promise<ControllerCandidate | null> {
  const load = async (): Promise<CachedController> => {
    const rows = await services.helpers.moduleData.list<RotationState>({
      moduleName: ModuleName,
      targetId: TargetId,
      key: StateKey,
    });
    const controller = pickController(
      rows.filter((row) => services.modules.isEnabled(row.guildId, ModuleName)),
    );
    return { controller };
  };

  const cached = services.cache
    ? ((await services.cache.getOrLoad(
        ControllerCacheKey,
        CacheTtlMs,
        load,
      )) as CachedController | null)
    : await load();

  const controller = cached?.controller ?? null;
  if (
    controller &&
    !services.modules.isEnabled(controller.guildId, ModuleName)
  ) {
    await services.cache?.delete(ControllerCacheKey);
    const refreshed = services.cache
      ? ((await services.cache.getOrLoad(
          ControllerCacheKey,
          CacheTtlMs,
          load,
        )) as CachedController | null)
      : await load();
    return refreshed?.controller ?? null;
  }

  return controller;
}
