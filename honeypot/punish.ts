import { findMissingPermissions, resolveBotMember } from "@lumi/module-kit";
import {
  type Guild,
  type GuildMember,
  PermissionFlagsBits,
} from "discord.js";
import type { HoneypotAction } from "./config.js";

type ActiveAction = Exclude<HoneypotAction, "delete">;

const RequiredPermissions: Record<ActiveAction, bigint> = {
  softban: PermissionFlagsBits.BanMembers,
  timeout: PermissionFlagsBits.ModerateMembers,
  kick: PermissionFlagsBits.KickMembers,
  ban: PermissionFlagsBits.BanMembers,
};

export interface PunishmentOptions {
  timeoutMinutes: number;
  deleteMessageSeconds: number;
}

export interface PunishmentResult {
  outcome: "timed out" | "kicked" | "softbanned" | "banned" | "failed";
  detail?: string;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message.slice(0, 300);
  }
  return "Discord rejected the action.";
}

export async function applyPunishment(
  guild: Guild,
  member: GuildMember,
  action: ActiveAction,
  options: PunishmentOptions,
  reason: string,
): Promise<PunishmentResult> {
  const me = await resolveBotMember(guild);
  if (!me) {
    return { outcome: "failed", detail: "The bot member is not available." };
  }

  const missing = findMissingPermissions(
    [RequiredPermissions[action]],
    me.permissions,
  );
  if (missing.length > 0) {
    return {
      outcome: "failed",
      detail: `The bot is missing ${missing.join(", ")}.`,
    };
  }

  if (member.id === guild.ownerId) {
    return { outcome: "failed", detail: "The member is the server owner." };
  }
  if (
    me.id !== guild.ownerId &&
    member.roles.highest.position >= me.roles.highest.position
  ) {
    return {
      outcome: "failed",
      detail: "The member's highest role is above the bot's highest role.",
    };
  }

  try {
    switch (action) {
      case "timeout":
        await member.timeout(options.timeoutMinutes * 60_000, reason);
        return { outcome: "timed out" };
      case "kick":
        await member.kick(reason);
        return { outcome: "kicked" };
      case "ban":
        await member.ban({
          reason,
          deleteMessageSeconds: options.deleteMessageSeconds,
        });
        return { outcome: "banned" };
      case "softban":
        // The member must be notified before this point. Banning closes DMs.
        await member.ban({
          reason,
          deleteMessageSeconds: options.deleteMessageSeconds,
        });
        try {
          await guild.members.unban(member.id, `${reason} (softban: unban)`);
        } catch (error) {
          return {
            outcome: "failed",
            detail: `The member was banned but could not be unbanned. Unban them manually. ${errorText(error)}`,
          };
        }
        return { outcome: "softbanned" };
    }
  } catch (error) {
    return { outcome: "failed", detail: errorText(error) };
  }
}
