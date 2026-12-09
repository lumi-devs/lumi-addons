import type { ModuleServices } from "@lumi/module-kit";

export const ModuleName = "dragme";
export const PendingPrefix = "pending:";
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

function pendingKey(requesterId: string): string {
  return `${PendingPrefix}${requesterId}`;
}

function pendingScope(services: ModuleServices, guildId: string) {
  return services.data.guild(guildId);
}

export function getPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<DragRequest | null> {
  return pendingScope(services, guildId).get<DragRequest>(
    pendingKey(requesterId),
  );
}

export function savePendingRequest(
  services: ModuleServices,
  request: DragRequest,
  ttlMs: number,
): Promise<void> {
  return pendingScope(services, request.guildId).set(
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
  return pendingScope(services, guildId).delete(pendingKey(requesterId));
}

export function takePendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
): Promise<DragRequest | null> {
  return pendingScope(services, guildId).take<DragRequest>(
    pendingKey(requesterId),
  );
}

export function claimPendingRequest(
  services: ModuleServices,
  guildId: string,
  requesterId: string,
  requestId: string,
): Promise<DragRequest | null> {
  return pendingScope(services, guildId).takeIf<DragRequest>(
    pendingKey(requesterId),
    (request) => request.requestId === requestId,
  );
}

export async function listPendingRequests(
  services: ModuleServices,
  guildId: string,
  limit = 5_000,
): Promise<Array<{ requesterId: string; request: DragRequest }>> {
  const scope = pendingScope(services, guildId);
  const results: Array<{ requesterId: string; request: DragRequest }> = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<DragRequest>({
      prefix: PendingPrefix,
      limit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      results.push({
        requesterId: row.key.slice(PendingPrefix.length),
        request: row.value,
      });
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  return results;
}
