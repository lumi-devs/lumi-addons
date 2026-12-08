import {
  defineAddon,
  deleteGuildUserData,
  deleteUserData,
} from "@lumi/addon-kit";
import type {
  ListenerDefinition,
  ModuleDefinition,
  ModuleServices,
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
      const entries = await services.data.member(guildId, userId).list();
      const blacklist = await getBlacklistRecord(services, guildId, userId);
      const index = await getUserRoleIndex(services, guildId, userId);
      const roleIds = [...new Set([...index.owned, ...index.shared])];
      const roles: RoleRecord[] = [];
      for (const roleId of roleIds) {
        const record = await getRoleById(services, guildId, roleId);
        if (record) roles.push(record);
      }
      return { entries: entries.rows, blacklist, roles };
    },
    async deleteUserData(services, guildId, userId) {
      const guildIds = new Set<string>([guildId]);
      for (const targetGuildId of services.client.guilds.cache.keys()) {
        const indexPage = await services.data
          .member(targetGuildId, userId)
          .list({ limit: 1 });
        const blacklist = await getBlacklistRecord(
          services,
          targetGuildId,
          userId,
        );
        if (indexPage.rows.length > 0 || blacklist) {
          guildIds.add(targetGuildId);
        }
      }

      let roles = 0;
      let shares = 0;
      let records = 0;
      for (const targetGuildId of guildIds) {
        const config = await getConfig(services, targetGuildId);
        const result = await purgeUserRoles(
          services,
          targetGuildId,
          userId,
          config,
        );
        roles += result.roles;
        shares += result.shares;
        records += (
          await deleteGuildUserData(services, targetGuildId, userId)
        ).deleted;
        if (await removeBlacklist(services, targetGuildId, userId)) {
          records += 1;
        }
      }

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
  async onLoad() {
    return [];
  },
  async onUnload() {},
});

export default boosterRolesModule;
