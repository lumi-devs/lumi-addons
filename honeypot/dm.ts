import type { ModuleServices } from "@lumi/module-kit";
import { cardCreateOptions } from "@lumi/ui";
import type { GuildMember } from "discord.js";
import type { HoneypotAction } from "./config.js";
import { directMessageCard, staffWarningCard } from "./ui.js";

export interface DirectMessageContext {
  guildName: string;
  channelName: string;
  action: HoneypotAction;
  timeoutMinutes: number;
  messageUrl: string | null;
}

export interface StaffWarningContext {
  guildName: string;
  channelName: string;
  messageStatus: string;
  messageUrl: string | null;
}

/**
 * Explain the catch to the member while both sides still share the guild.
 * DM failures are expected (closed DMs) and never block moderation.
 */
export async function sendMemberDirectMessage(
  services: ModuleServices,
  member: GuildMember,
  context: DirectMessageContext,
): Promise<boolean> {
  const card = directMessageCard(context);
  const sent = await member.send(cardCreateOptions(card)).then(
    () => true,
    () => false,
  );
  if (!sent) {
    services.observability.logger.debug(
      "honeypot could not DM the caught member",
      { userId: member.id, guildId: member.guild.id },
    );
  }
  return sent;
}

/**
 * Staff are exempt from punishment, but posting in a trap channel is still a
 * mistake. Their message is deleted and they get a short reminder by DM.
 */
export async function sendStaffWarning(
  services: ModuleServices,
  member: GuildMember,
  context: StaffWarningContext,
): Promise<boolean> {
  const card = staffWarningCard(context);
  const sent = await member.send(cardCreateOptions(card)).then(
    () => true,
    () => false,
  );
  if (!sent) {
    services.observability.logger.debug(
      "honeypot could not DM the exempt member",
      { userId: member.id, guildId: member.guild.id },
    );
  }
  return sent;
}
