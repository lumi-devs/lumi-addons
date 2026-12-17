import type { ModuleServices } from "@lumi/module-kit";
import { ChannelType, type Guild } from "discord.js";

export const ModuleName = "dragme";
export const PendingPrefix = "pending:";
export const AccessPrefix = "access:";
export const SweepGraceMs = 10 * 60_000;
export const AccessTtlMs = 24 * 60 * 60_000;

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

export interface TempVcAccess {
  guildId: string;
  userId: string;
  channelId: string;
  grantedAt: number;
}

function pendingKey(requesterId: string): string {
  return `${PendingPrefix}${requesterId}`;
}

function accessKey(userId: string, channelId: string): string {
  return `${AccessPrefix}${userId}:${channelId}`;
}

function guildScope(services: ModuleServices, guildId: string) {
  return services.data.guild(guildId);
}

export function getPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<DragRequest | null> {
  return guildScope(services, guildId).get<DragRequest>(
    pendingKey(requesterId),
  );
}

export function savePendingRequest(
  services: ModuleServices,
  request: DragRequest,
  ttlMs: number,
): Promise<void> {
  return guildScope(services, request.guildId).set(
    pendingKey(request.requesterId),
    request,
    { ttlMs },
  );
}

export function deletePendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<boolean> {
  return guildScope(services, guildId).delete(pendingKey(requesterId));
}

export function takePendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<DragRequest | null> {
  return guildScope(services, guildId).take<DragRequest>(
    pendingKey(requesterId),
  );
}

export function claimPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
  requestId: string,
): Promise<DragRequest | null> {
  return guildScope(services, guildId).takeIf<DragRequest>(
    pendingKey(requesterId),
    (request) => request.requestId === requestId,
  );
}

export function saveTempAccess(
  services: ModuleServices,
  access: TempVcAccess,
): Promise<void> {
  return guildScope(services, access.guildId).set(
    accessKey(access.userId, access.channelId),
    access,
    { ttlMs: AccessTtlMs },
  );
}

export function takeTempAccess(
  services: ModuleServices,
  guildId: string,
  userId: string,
  channelId: string,
): Promise<TempVcAccess | null> {
  return guildScope(services, guildId).take<TempVcAccess>(
    accessKey(userId, channelId),
  );
}

export async function listByPrefix<T>(
  services: ModuleServices,
  guildId: string,
  prefix: string,
  limit = 5_000,
): Promise<Array<{ key: string; value: T }>> {
  const scope = guildScope(services, guildId);
  const results: Array<{ key: string; value: T }> = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<T>({
      prefix,
      limit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      results.push({ key: row.key, value: row.value });
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  return results;
}

export function listPendingRequests(
  services: ModuleServices,
  guildId: string,
  limit = 5_000,
): Promise<Array<{ requesterId: string; request: DragRequest }>> {
  return listByPrefix<DragRequest>(
    services,
    guildId,
    PendingPrefix,
    limit,
  ).then((rows) =>
    rows.map(({ key, value }) => ({
      requesterId: key.slice(PendingPrefix.length),
      request: value,
    })),
  );
}

export function listTempAccess(
  services: ModuleServices,
  guildId: string,
  limit = 5_000,
): Promise<TempVcAccess[]> {
  return listByPrefix<TempVcAccess>(
    services,
    guildId,
    AccessPrefix,
    limit,
  ).then((rows) => rows.map(({ value }) => value));
}

export async function revokeChannelOverwrite(
  guild: Guild,
  channelId: string,
  userId: string,
  services: ModuleServices,
): Promise<void> {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (
    !channel ||
    (channel.type !== ChannelType.GuildVoice &&
      channel.type !== ChannelType.GuildStageVoice)
  ) {
    return;
  }

  await channel.permissionOverwrites
    ?.delete(userId, "Drag Me: temporary VC access expired")
    .catch((error: unknown) => {
      services.observability.logger.warn("dragme temp access revoke failed", {
        guildId: guild.id,
        userId,
        channelId,
        error,
      });
    });
}
