import {
  type ModuleServices,
  mapWithConcurrency,
  resolveMember,
  type TaskDefinition,
} from "@lumi/module-kit";
import type { Guild } from "discord.js";
import { type Config, getConfig, ModuleName } from "../config.js";
import { listRoleRecords, type RoleRecord } from "../data.js";
import {
  reconcileBoosterRoleUnlocked,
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
      const owner = await resolveMember(guild, current.ownerId);
      await reconcileBoosterRoleUnlocked(
        services,
        guild,
        current.roleId,
        config,
        owner,
        "the owner no longer qualifies",
      );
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
