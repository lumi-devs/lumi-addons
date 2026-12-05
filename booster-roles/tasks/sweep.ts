import {
  mapWithConcurrency,
  type ModuleServices,
  resolveMember,
  type TaskDefinition,
} from "@lumi/module-kit";
import type { Guild } from "discord.js";
import { type Config, getConfig, ModuleName } from "../config.js";
import {
  getRoleById,
  listRoleRecords,
  type RoleRecord,
  setRoleRecord,
} from "../data.js";
import {
  cleanupRoleRecordUnlocked,
  deleteBoosterRoleUnlocked,
  fetchRole,
  isEligible,
  retryPendingRemovals,
  withRoleLock,
} from "../roles.js";

async function sweepRole(
  services: ModuleServices,
  guild: Guild,
  record: RoleRecord,
  config: Config,
): Promise<void> {
  const current = await retryPendingRemovals(services, guild, record).catch(
    () => record,
  );
  await withRoleLock(
    services,
    `role:${guild.id}:${current.roleId}`,
    async () => {
      const fresh = await getRoleById(services, guild.id, current.roleId);
      if (!fresh) return;

      const role = await fetchRole(guild, fresh.roleId);
      if (!role) {
        await cleanupRoleRecordUnlocked(services, guild.id, fresh);
        return;
      }

      const owner = await resolveMember(guild, fresh.ownerId);
      if (owner && isEligible(owner, config)) {
        if (fresh.graceUntil !== null) {
          fresh.graceUntil = null;
          await setRoleRecord(services, guild.id, fresh);
        }
        if (!owner.roles.cache.has(role.id)) {
          await owner.roles
            .add(role, "Recovering booster role")
            .catch(() => undefined);
        }
        for (const shareId of fresh.shares) {
          const friend = await resolveMember(guild, shareId);
          if (friend && !friend.roles.cache.has(role.id)) {
            await friend.roles
              .add(role, "Recovering shared booster role")
              .catch(() => undefined);
          }
        }
        return;
      }

      if (fresh.graceUntil !== null && fresh.graceUntil <= Date.now()) {
        await deleteBoosterRoleUnlocked(
          services,
          guild.id,
          fresh,
          config,
          "grace period expired",
        );
        return;
      }
      if (fresh.graceUntil !== null) return;

      if (config.graceHours <= 0) {
        await deleteBoosterRoleUnlocked(
          services,
          guild.id,
          fresh,
          config,
          "the owner no longer qualifies",
        );
        return;
      }

      fresh.graceUntil = Date.now() + config.graceHours * 3_600_000;
      await setRoleRecord(services, guild.id, fresh);
    },
  );
}

async function sweepGuild(
  services: ModuleServices,
  guild: Guild,
): Promise<void> {
  const config = await getConfig(services, guild.id);
  const records = await listRoleRecords(services, guild.id);
  await mapWithConcurrency(records, 3, async (record) => {
    try {
      await sweepRole(services, guild, record, config);
    } catch (error) {
      services.observability.logger.warn("booster role sweep failed", {
        guildId: guild.id,
        roleId: record.roleId,
        error,
      });
    }
  });
}

export async function sweepBoosterRoles(
  services: ModuleServices,
): Promise<void> {
  for (const guild of services.client.guilds.cache.values()) {
    if (!services.modules.isEnabled(guild.id, ModuleName)) continue;
    try {
      await sweepGuild(services, guild);
    } catch (error) {
      services.observability.logger.warn("booster role sweep aborted", {
        guildId: guild.id,
        error,
      });
    }
  }
}

export const sweepTask: TaskDefinition = {
  name: "grace-sweep",
  cron: "*/15 * * * *",
  handler: sweepBoosterRoles,
};
