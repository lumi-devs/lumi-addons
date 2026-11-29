import type { ModuleServices } from "@lumi/module-kit";

export const ModuleName = "dragme";
export const PendingKey = "pending";
export const SweepGraceMs = 10 * 60_000;

export interface DragRequest {
  requestId: string;
  guildId: string;
  requesterId: string;
  targetUserId: string;
  channelId: string;
  cardChannelId: string;
  cardMessageId: string;
  createdAt: number;
  expiresAt: number;
}

export function getPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<DragRequest | null> {
  return services.helpers.moduleData.get<DragRequest>(
    guildId,
    ModuleName,
    requesterId,
    PendingKey,
  );
}

export function savePendingRequest(
  services: ModuleServices,
  request: DragRequest,
  ttlMs: number,
): Promise<void> {
  return services.helpers.moduleData.set(
    request.guildId,
    ModuleName,
    request.requesterId,
    PendingKey,
    request,
    { ttlMs },
  );
}

export function deletePendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<number> {
  return services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    requesterId,
    PendingKey,
  );
}

export function claimPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
  requestId: string,
): Promise<DragRequest | null> {
  return services.helpers.moduleData.takeIf<DragRequest>(
    guildId,
    ModuleName,
    requesterId,
    PendingKey,
    { requestId },
  );
}
