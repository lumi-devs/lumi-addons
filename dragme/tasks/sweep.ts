import {
  mapWithConcurrency,
  type TaskDefinition,
  withTryKeyLock,
} from "@lumi/module-kit";
import {
  listPendingRequests,
  listTempAccess,
  ModuleName,
  revokeChannelOverwrite,
  SweepGraceMs,
  savePendingRequest,
  takePendingRequest,
  takeTempAccess,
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

        for (const [guildId, guild] of services.client.guilds.cache) {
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

          const expired = pending.filter(
            ({ request }) => request.expiresAt <= now,
          );
          await mapWithConcurrency(expired, 5, async ({ requesterId }) => {
            try {
              const claimed = await takePendingRequest(
                services,
                guildId,
                requesterId,
              );
              if (!claimed) return;
              if (claimed.expiresAt > now) {
                await savePendingRequest(
                  services,
                  claimed,
                  claimed.expiresAt - now + SweepGraceMs,
                );
                return;
              }
              await editRequestCard(services, claimed, expiredCard(claimed));
            } catch (error) {
              services.observability.logger.warn(
                "dragme expiry sweep failed",
                { guildId, error },
              );
            }
          });

          const tempAccess = await listTempAccess(services, guildId).catch(
            (error) => {
              services.observability.logger.warn(
                "dragme temp access sweep failed",
                { guildId, error },
              );
              return [];
            },
          );

          await mapWithConcurrency(tempAccess, 5, async (access) => {
            try {
              const member =
                guild.members.cache.get(access.userId) ??
                (await guild.members.fetch(access.userId).catch(() => null));
              if (member?.voice.channelId === access.channelId) return;

              const taken = await takeTempAccess(
                services,
                guildId,
                access.userId,
                access.channelId,
              );
              if (!taken) return;

              await revokeChannelOverwrite(
                guild,
                access.channelId,
                access.userId,
                services,
              );
            } catch (error) {
              services.observability.logger.warn(
                "dragme temp access sweep failed",
                { guildId, error },
              );
            }
          });
        }
      },
    );
  },
};
