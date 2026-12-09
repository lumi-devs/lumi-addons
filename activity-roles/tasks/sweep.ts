import {
  type ModuleServices,
  mapWithConcurrency,
  type TaskDefinition,
  withTryKeyLock,
} from "@lumi/module-kit";
import type { Guild } from "discord.js";
import {
  clearGranted,
  listGrantedTargets,
  listRules,
  ModuleName,
} from "../data.js";
import { activitiesFromPresence } from "../logic.js";
import { reconcileMember } from "../runtime.js";

const SweepLockTtlMs = 9 * 60_000;

export interface SweepResult {
  checked: number;
  changed: number;
}

export async function sweepGuild(
  services: ModuleServices,
  guild: Guild,
): Promise<SweepResult> {
  if (!services.modules.isEnabled(guild.id, ModuleName)) {
    return { checked: 0, changed: 0 };
  }
  const lockKey = `${ModuleName}:sweep:${guild.id}`;
  const locked = await withTryKeyLock(
    services,
    lockKey,
    SweepLockTtlMs,
    async () => {
      const [rules, grantedTargets] = await Promise.all([
        listRules(services, guild.id),
        listGrantedTargets(services, guild.id),
      ]);
      if (rules.length === 0 && grantedTargets.length === 0) {
        return { checked: 0, changed: 0 };
      }

      const members = await guild.members
        .fetch({ withPresences: true })
        .catch(() => null);
      if (!members) return { checked: 0, changed: 0 };

      const granted = new Set(grantedTargets);
      let checked = 0;
      let changed = 0;
      const candidates = [...members.values()].filter((member) => {
        if (member.user.bot) return false;
        return Boolean(member.presence) || granted.has(member.id);
      });

      await mapWithConcurrency(candidates, 5, async (member) => {
        checked++;
        const presence = member.presence;
        try {
          const outcome = await reconcileMember(
            services,
            guild,
            member,
            presence ? activitiesFromPresence(presence) : [],
          );
          if (outcome.added.length > 0 || outcome.removed.length > 0) changed++;
        } catch (error) {
          services.observability.logger.warn(
            "activity role sweep member failed",
            {
              guildId: guild.id,
              userId: member.id,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      });

      const staleUserIds = [...granted].filter(
        (userId) => !members.has(userId),
      );
      await mapWithConcurrency(staleUserIds, 5, async (userId) => {
        await clearGranted(services, guild.id, userId).catch((error) => {
          services.observability.logger.warn(
            "activity role sweep clear failed",
            {
              guildId: guild.id,
              userId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
          return 0;
        });
      });

      return { checked, changed };
    },
  );
  return locked.acquired ? locked.result : { checked: 0, changed: 0 };
}

export const sweepTask: TaskDefinition = {
  name: "sweep",
  cron: "*/10 * * * *",
  async handler(services: ModuleServices): Promise<void> {
    for (const guild of services.client.guilds.cache.values()) {
      try {
        await sweepGuild(services, guild);
      } catch (error) {
        services.observability.logger.warn("activity role sweep failed", {
          guildId: guild.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },
};
