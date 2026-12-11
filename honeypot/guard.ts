import type { GuildMember } from "discord.js";
import { PermissionFlagsBits } from "discord.js";
import type { HoneypotConfig } from "./config.js";

/**
 * Reasons a member is never punished. Staff are included so a compromised
 * admin account is reported instead of silently banned by a decoy channel.
 */
export function exemptionReason(
  member: GuildMember,
  ownerId: string,
  config: HoneypotConfig,
  channelId: string,
): string | null {
  if (member.id === ownerId) return "server owner";
  if (member.user.bot) return "bot account";
  if (config.exemptRoleIds.some((roleId) => member.roles.cache.has(roleId))) {
    return "exempt role";
  }
  const permissions = member.permissionsIn(channelId);
  if (permissions.has(PermissionFlagsBits.Administrator)) {
    return "administrator";
  }
  if (permissions.has(PermissionFlagsBits.ManageGuild)) return "manage server";
  if (permissions.has(PermissionFlagsBits.BanMembers)) return "ban members";
  if (permissions.has(PermissionFlagsBits.KickMembers)) return "kick members";
  if (permissions.has(PermissionFlagsBits.ModerateMembers)) {
    return "moderate members";
  }
  if (permissions.has(PermissionFlagsBits.ManageMessages)) {
    return "manage messages";
  }
  return null;
}
