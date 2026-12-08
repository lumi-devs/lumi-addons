import type {
  ListenerDefinition,
  ModuleServices,
} from "@lumi/module-kit";
import {
  Events,
  type GuildMember,
  type PartialGuildMember,
} from "discord.js";
import { ModuleName } from "../data.js";
import { activitiesFromPresence } from "../logic.js";
import { reconcileMember } from "../runtime.js";

export const memberUpdateListener: ListenerDefinition = {
  event: Events.GuildMemberUpdate,
  async handler(
    oldMember: GuildMember | PartialGuildMember,
    member: GuildMember,
    services: ModuleServices,
  ): Promise<void> {
    if (!memberStateChanged(oldMember, member)) return;
    const guild = member.guild;
    if (!services.modules.isEnabled(guild.id, ModuleName)) return;
    if (member.user.bot) return;
    const presence = member.presence;
    if (!presence) return;
    try {
      await reconcileMember(
        services,
        guild,
        member,
        activitiesFromPresence(presence),
      );
    } catch (error) {
      services.observability.logger.warn("activity role member update failed", {
        guildId: guild.id,
        userId: member.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};

function memberStateChanged(
  oldMember: GuildMember | PartialGuildMember,
  member: GuildMember,
): boolean {
  if (oldMember.partial || member.partial) return true;
  if (oldMember.nickname !== member.nickname) return true;
  if (oldMember.roles.cache.size !== member.roles.cache.size) return true;
  for (const roleId of member.roles.cache.keys()) {
    if (!oldMember.roles.cache.has(roleId)) return true;
  }
  return false;
}
