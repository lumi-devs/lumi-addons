import type {
  ListenerDefinition,
  ModuleServices,
} from "@lumi/module-kit";
import type { GuildMember, PartialGuildMember } from "discord.js";
import { getConfig, ModuleName } from "../config.js";
import { getRoleByOwner } from "../data.js";
import {
  reconcileBoosterRoleUnlocked,
  retryPendingRemovals,
  withRoleLock,
} from "../roles.js";

const memberUpdateListener: ListenerDefinition = {
  event: "guildMemberUpdate",
  async handler(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
    services: ModuleServices,
  ) {
    if (!memberStateChanged(oldMember, newMember)) return;
    const guild = newMember.guild;
    const guildId = guild.id;
    if (!services.modules.isEnabled(guildId, ModuleName)) return;

    const record = await getRoleByOwner(services, guildId, newMember.id);
    if (!record) return;

    const config = await getConfig(services, guildId);
    const updated = await retryPendingRemovals(services, guild, record).catch(
      () => record,
    );
    await withRoleLock(services, `role:${guildId}:${updated.roleId}`, () =>
      reconcileBoosterRoleUnlocked(
        services,
        guild,
        updated.roleId,
        config,
        newMember,
        "their boost lapsed",
        updated,
      ),
    );
  },
};

export default memberUpdateListener;

function memberStateChanged(
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
): boolean {
  if (oldMember.partial || newMember.partial) return true;
  if (oldMember.premiumSince?.getTime() !== newMember.premiumSince?.getTime()) {
    return true;
  }
  if (oldMember.roles.cache.size !== newMember.roles.cache.size) return true;
  for (const roleId of newMember.roles.cache.keys()) {
    if (!oldMember.roles.cache.has(roleId)) return true;
  }
  return false;
}
