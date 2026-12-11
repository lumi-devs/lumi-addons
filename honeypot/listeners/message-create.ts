import {
  claimCooldown,
  type ListenerDefinition,
  type ModuleServices,
} from "@lumi/module-kit";
import { Events, type Message, MessageType } from "discord.js";
import { refreshBaitForChannel } from "../bait.js";
import { matchingTrapChannel } from "../channels.js";
import { getConfig, type HoneypotAction, type HoneypotConfig } from "../config.js";
import { ModuleName, PunishmentCooldownMs, StaffWarningCooldownMs } from "../constants.js";
import { sendMemberDirectMessage, sendStaffWarning } from "../dm.js";
import { forwardCaughtMessage } from "../forward.js";
import { exemptionReason } from "../guard.js";
import { sendAlert } from "../notify.js";
import { previewContent } from "../preview.js";
import { applyPunishment, type PunishmentResult } from "../punish.js";
import { banDeleteSeconds, purgeMemberMessages } from "../purge.js";
import {
  bumpStats,
  type CatchRecord,
  recordCatch,
  type StatKey,
} from "../stats.js";
import { caughtCard } from "../ui.js";

/** Only real member messages are signals; joins, boosts, pins and polls are noise. */
const ProcessedMessageTypes = new Set<MessageType>([
  MessageType.Default,
  MessageType.Reply,
  MessageType.ChatInputCommand,
  MessageType.ContextMenuCommand,
  MessageType.ThreadStarterMessage,
]);

const PunishmentStats: Record<Exclude<HoneypotAction, "delete">, StatKey> = {
  softban: "softBanned",
  timeout: "timedOut",
  kick: "kicked",
  ban: "banned",
};

interface CaseInput {
  action: string;
  targetId: string;
  reason: string;
  channelId: string;
  messageId: string;
  timeoutMs?: number;
  metadata: Record<string, unknown>;
}

async function createCaseRecord(
  services: ModuleServices,
  guildId: string,
  input: CaseInput,
): Promise<void> {
  try {
    await services.modlog?.createCase({
      guildId,
      action: input.action,
      targetId: input.targetId,
      moderatorId: services.client.user?.id ?? "0",
      reason: input.reason.slice(0, 500),
      channelId: input.channelId,
      messageId: input.messageId,
      ...(input.timeoutMs !== undefined
        ? {
            durationMs: input.timeoutMs,
            expiresAt: new Date(Date.now() + input.timeoutMs),
          }
        : {}),
      metadata: input.metadata,
    });
  } catch (error) {
    services.observability.logger.warn("honeypot case creation failed", {
      guildId,
      error,
    });
  }
}

async function deleteTrapMessage(
  message: Message<true>,
  config: HoneypotConfig,
): Promise<boolean | null> {
  if (!config.deleteMessage) return null;
  return message.delete().then(
    () => true,
    () => false,
  );
}

function statBumps(
  deleted: boolean | null,
  extra: readonly StatKey[] = [],
): StatKey[] {
  const bump = new Set<StatKey>(["caught", ...extra]);
  if (deleted === true) bump.add("deleted");
  if (deleted === false) bump.add("failed");
  return [...bump];
}

function deleteOutcome(
  deleted: boolean | null,
  config: HoneypotConfig,
): string {
  if (!config.deleteMessage) return "message left in place";
  return deleted === false ? "delete failed" : "message deleted";
}

function staffMessageDetail(
  deleted: boolean | null,
  config: HoneypotConfig,
): string {
  if (!config.deleteMessage) return "Message left in place";
  return deleted === false ? "Delete failed" : "Message deleted";
}

function staffMessageStatus(
  deleted: boolean | null,
  config: HoneypotConfig,
): string {
  if (!config.deleteMessage) return "Left in place";
  return deleted === false ? "Could not be removed" : "Removed from the channel";
}

function catchRecord(
  message: Message<true>,
  trapChannelId: string,
  action: string,
  outcome: string,
): CatchRecord {
  return {
    userId: message.author.id,
    channelId: message.channelId,
    trapChannelId,
    action,
    outcome,
    at: Date.now(),
  };
}

function ignoredMessage(message: Message<true>): boolean {
  if (message.system || message.author.system) return true;
  return !ProcessedMessageTypes.has(message.type);
}

/**
 * A thread can be shared by link, so a reply in someone else's thread is not a
 * reliable signal. The poster never saw the warning. The thread starter is
 * still caught via the message that created it.
 */
function threadReplyFromNonOwner(message: Message<true>): boolean {
  if (!message.channel.isThread()) return false;
  const ownerId = message.channel.ownerId;
  return ownerId !== null && ownerId !== message.author.id;
}

function punishmentOutcome(
  action: Exclude<HoneypotAction, "delete">,
  result: PunishmentResult,
): StatKey {
  return result.outcome === "failed" ? "failed" : PunishmentStats[action];
}

export const messageCreateListener: ListenerDefinition = {
  event: Events.MessageCreate,
  async handler(message: Message, services: ModuleServices) {
    if (!message.inGuild() || message.partial) return;
    if (!services.modules.isEnabled(message.guildId, ModuleName)) return;
    if (ignoredMessage(message)) return;

    const config = await getConfig(services, message.guildId);
    if (config.channelIds.length === 0) return;

    const parentId = message.channel.isThread()
      ? message.channel.parentId
      : null;
    const trapChannelId = matchingTrapChannel(
      config,
      message.channelId,
      parentId,
    );
    if (!trapChannelId) return;
    if (threadReplyFromNonOwner(message)) return;

    const webhook = message.webhookId !== null;
    if (message.author.bot && !webhook) return;

    const content =
      config.includeContent && message.content.trim().length > 0
        ? previewContent(message.content)
        : undefined;
    const reason = `Honeypot trap triggered in #${message.channel.name}`;

    if (webhook) {
      const forwarded = await forwardCaughtMessage(services, message, config);
      const deleted = await deleteTrapMessage(message, config);
      await sendAlert(
        services,
        config,
        caughtCard({
          userId: message.author.id,
          channelId: message.channelId,
          trapChannelId,
          messageUrl: message.url,
          action: "delete",
          outcome: deleteOutcome(deleted, config),
          webhook: true,
          forwarded,
          ...(content ? { content } : {}),
        }),
      );
      await createCaseRecord(services, message.guildId, {
        action: "honeypot",
        targetId: message.author.id,
        reason,
        channelId: message.channelId,
        messageId: message.id,
        metadata: { source: "honeypot", trapChannelId, webhook: true },
      });
      await recordCatch(
        services,
        message.guildId,
        catchRecord(message, trapChannelId, "delete", "webhook"),
        statBumps(deleted),
      );
      await refreshBaitForChannel(
        services,
        message.guildId,
        trapChannelId,
        config,
      );
      return;
    }

    const member =
      message.member ??
      (await message.guild.members
        .fetch(message.author.id)
        .catch(() => null));
    if (!member) return;

    const exemption = exemptionReason(
      member,
      message.guild.ownerId,
      config,
      message.channelId,
    );
    if (exemption) {
      const deleted = await deleteTrapMessage(message, config);
      const warned = await claimCooldown(
        services,
        `honeypot:staff-warn:${message.guildId}:${member.id}`,
        StaffWarningCooldownMs,
      )
        .then((claim) =>
          claim.ok
            ? sendStaffWarning(services, member, {
                guildName: message.guild.name,
                channelName: message.channel.name,
                messageStatus: staffMessageStatus(deleted, config),
                messageUrl: message.url,
              })
            : false,
        )
        .catch(() => false);
      await sendAlert(
        services,
        config,
        caughtCard({
          userId: member.id,
          channelId: message.channelId,
          trapChannelId,
          messageUrl: message.url,
          action: config.action,
          outcome: "ignored",
          webhook: false,
          ignored: exemption,
          detail: staffMessageDetail(deleted, config),
          dmSent: warned,
          ...(content ? { content } : {}),
        }),
      );
      await bumpStats(services, message.guildId, ["ignored"]);
      return;
    }

    const forwarded = await forwardCaughtMessage(services, message, config);
    const deleted = await deleteTrapMessage(message, config);

    if (config.action === "delete") {
      await sendAlert(
        services,
        config,
        caughtCard({
          userId: member.id,
          channelId: message.channelId,
          trapChannelId,
          messageUrl: message.url,
          action: "delete",
          outcome: deleteOutcome(deleted, config),
          webhook: false,
          forwarded,
          ...(content ? { content } : {}),
        }),
      );
      await createCaseRecord(services, message.guildId, {
        action: "honeypot",
        targetId: member.id,
        reason,
        channelId: message.channelId,
        messageId: message.id,
        metadata: { source: "honeypot", trapChannelId },
      });
      await recordCatch(
        services,
        message.guildId,
        catchRecord(message, trapChannelId, "delete", "deleted"),
        statBumps(deleted),
      );
      await refreshBaitForChannel(
        services,
        message.guildId,
        trapChannelId,
        config,
      );
      return;
    }

    const claim = await claimCooldown(
      services,
      `honeypot:punish:${message.guildId}:${member.id}`,
      PunishmentCooldownMs,
    ).catch(() => ({ ok: true as const }));
    if (!claim.ok) return;

    // Send the DM before any punishment. A softban bans the member first, which
    // would close the DM channel before we could explain what happened.
    const dmSent = config.dmMember
      ? await sendMemberDirectMessage(services, member, {
          guildName: message.guild.name,
          channelName: message.channel.name,
          action: config.action,
          timeoutMinutes: config.timeoutMinutes,
          messageUrl: message.url,
        })
      : undefined;

    const result = await applyPunishment(
      message.guild,
      member,
      config.action,
      {
        timeoutMinutes: config.timeoutMinutes,
        deleteMessageSeconds: banDeleteSeconds(config.purgeMinutes),
      },
      reason,
    );
    const succeeded = result.outcome !== "failed";

    let purged = 0;
    if (succeeded && (config.action === "timeout" || config.action === "kick")) {
      const purge = await purgeMemberMessages(
        services,
        message.guild,
        member.id,
        config.purgeMinutes * 60_000,
      ).catch((error) => {
        services.observability.logger.warn("honeypot purge aborted", {
          guildId: message.guildId,
          userId: member.id,
          error,
        });
        return { deleted: 0, channels: 0 };
      });
      purged = purge.deleted;
    }

    const timeoutMs =
      succeeded && config.action === "timeout"
        ? config.timeoutMinutes * 60_000
        : undefined;

    await createCaseRecord(services, message.guildId, {
      action: succeeded ? config.action : "honeypot",
      targetId: member.id,
      reason,
      channelId: message.channelId,
      messageId: message.id,
      metadata: {
        source: "honeypot",
        trapChannelId,
        outcome: result.outcome,
        purged,
        dmSent: dmSent ?? false,
      },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    await sendAlert(
      services,
      config,
      caughtCard({
        userId: member.id,
        channelId: message.channelId,
        trapChannelId,
        messageUrl: message.url,
        action: config.action,
        outcome: result.outcome,
        webhook: false,
        purged,
        dmSent,
        forwarded,
        ...(content ? { content } : {}),
        ...(result.detail ? { detail: result.detail } : {}),
      }),
    );
    await recordCatch(
      services,
      message.guildId,
      catchRecord(message, trapChannelId, config.action, result.outcome),
      statBumps(deleted, [punishmentOutcome(config.action, result)]),
    );
    await refreshBaitForChannel(
      services,
      message.guildId,
      trapChannelId,
      config,
    );
  },
};
