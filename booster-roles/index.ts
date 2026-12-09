import {
  defineAddon,
  deleteGuildUserData,
  deleteUserData,
} from "@lumi/addon-kit";
import {
  type ListenerDefinition,
  type ModuleDefinition,
  type ModuleServices,
  mapWithConcurrency,
} from "@lumi/module-kit";
import type { Interaction } from "discord.js";
import boosterRoleCommand from "./commands/boosterrole.js";
import { ConfigSchema, getConfig, ModuleName, PermitNode } from "./config.js";
import {
  getBlacklistRecord,
  getRoleById,
  getUserRoleIndex,
  type RoleRecord,
  removeBlacklist,
} from "./data.js";
import { IdPrefix } from "./ids.js";
import { handleBoosterRoleInteraction } from "./interactions.js";
import memberRemoveListener from "./listeners/member-remove.js";
import memberUpdateListener from "./listeners/member-update.js";
import { purgeUserRoles } from "./roles.js";
import { sweepTask } from "./tasks/sweep.js";

const interactionListener: ListenerDefinition = {
  event: "interactionCreate",
  async handler(interaction: Interaction, services: ModuleServices) {
    if (
      !interaction.isButton() &&
      !interaction.isAnySelectMenu() &&
      !interaction.isModalSubmit()
    ) {
      return;
    }
    if (!interaction.customId.startsWith(IdPrefix)) return;
    await handleBoosterRoleInteraction(interaction, services);
  },
};

const boosterRolesModule: ModuleDefinition = defineAddon({
  name: ModuleName,
  displayName: "Booster Roles",
  emoji: "🎨",
  description:
    "Personal custom roles for server boosters with sharing, moderation, and grace-period cleanup",
  version: "2.0.0",
  config: ConfigSchema,
  dataLifecycle: {
    async exportUserData(services, guildId, userId) {
      const [entries, blacklist, index] = await Promise.all([
        services.data.member(guildId, userId).list(),
        getBlacklistRecord(services, guildId, userId),
        getUserRoleIndex(services, guildId, userId),
      ]);
      const roleIds = [...new Set([...index.owned, ...index.shared])];
      const loadedRoles = await mapWithConcurrency(roleIds, 5, (roleId) =>
        getRoleById(services, guildId, roleId),
      );
      const roles = loadedRoles.filter(
        (record): record is RoleRecord => record !== null,
      );
      return { entries: entries.rows, blacklist, roles };
    },
    async deleteUserData(services, guildId, userId) {
      const guildIds = new Set<string>([guildId]);
      await mapWithConcurrency(
        [...services.client.guilds.cache.keys()],
        5,
        async (targetGuildId) => {
          const [indexPage, blacklist] = await Promise.all([
            services.data.member(targetGuildId, userId).list({ limit: 1 }),
            getBlacklistRecord(services, targetGuildId, userId),
          ]);
          if (indexPage.rows.length > 0 || blacklist) {
            guildIds.add(targetGuildId);
          }
        },
      );

      let roles = 0;
      let shares = 0;
      let records = 0;
      await mapWithConcurrency([...guildIds], 3, async (targetGuildId) => {
        const config = await getConfig(services, targetGuildId);
        const result = await purgeUserRoles(
          services,
          targetGuildId,
          userId,
          config,
        );
        roles += result.roles;
        shares += result.shares;
        const [deletedGuild, removedBlacklist] = await Promise.all([
          deleteGuildUserData(services, targetGuildId, userId),
          removeBlacklist(services, targetGuildId, userId),
        ]);
        records += deletedGuild.deleted + (removedBlacklist ? 1 : 0);
      });

      records += (await deleteUserData(services, userId)).deleted;
      return {
        deleted: roles + shares + records,
        notes: [
          `Deleted ${roles} owned role(s)`,
          `Removed ${shares} shared role assignment(s)`,
          `Deleted ${records} remaining data record(s)`,
        ],
      };
    },
  },
  permitNodes: [PermitNode],
  commands: [boosterRoleCommand],
  listeners: [memberUpdateListener, memberRemoveListener, interactionListener],
  tasks: [sweepTask],
});

export default boosterRolesModule;
