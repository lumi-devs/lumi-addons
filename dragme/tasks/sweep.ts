import { type TaskDefinition, withTryKeyLock } from "@lumi/module-kit";
import {
  listPendingRequests,
  ModuleName,
  SweepGraceMs,
  savePendingRequest,
  takePendingRequest,
} from "../data.js";
import { editRequestCard, expiredCard } from "../ui.js";

export const expireSweepTask: TaskDefinition = {
  name: "expire-sweep",
  cron: "*/2 * * * *",
  timezone: "UTC",
  async handler(services) {
    await withTryKeyLock(
      services,
      `${ModuleName}:task:expire-sweep`,
      90_000,
      async () => {
        const now = Date.now();

        for (const guildId of services.client.guilds.cache.keys()) {
          if (!services.modules.isEnabled(guildId, ModuleName)) continue;

          const pending = await listPendingRequests(services, guildId).catch(
            (error) => {
              services.observability.logger.warn(
                "dragme expiry sweep failed",
                { guildId, error },
              );
              return [];
            },
          );

          for (const { requesterId, request } of pending) {
            if (request.expiresAt > now) continue;

            try {
              const claimed = await takePendingRequest(
                services,
                guildId,
                requesterId,
              );
              if (!claimed) continue;
              if (claimed.expiresAt > now) {
                await savePendingRequest(
                  services,
                  claimed,
                  claimed.expiresAt - now + SweepGraceMs,
                );
                continue;
              }
              await editRequestCard(services, claimed, expiredCard(claimed));
            } catch (error) {
              services.observability.logger.warn(
                "dragme expiry sweep failed",
                { guildId, error },
              );
            }
          }
        }
      },
    );
  },
};
