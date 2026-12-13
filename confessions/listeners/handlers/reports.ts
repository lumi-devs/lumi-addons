import { type ModuleServices, requireGuildId } from "@lumi/module-kit";
import { cardCreateOptions, makeWarningCard, type Row } from "@lumi/ui";
import type { ButtonInteraction } from "discord.js";
import { getConfig } from "../../config.js";
import {
  claimReport,
  confessionReportKey,
  getConfession,
  getReply,
  isBanned,
  isReported,
  markReported,
  releaseReportClaim,
  replyReportKey,
} from "../../data.js";
import { ModCardDefaultFooter, modActionRow } from "../../modUi.js";
import { discordJumpUrl } from "../../ui.js";
import {
  deferEphemeral,
  fetchSendableChannel,
  replyError,
  replySuccess,
  replyWarning,
} from "../helpers.js";

async function submitReport(
  interaction: ButtonInteraction,
  services: ModuleServices,
  options: {
    guildId: string;
    reportChannelId: string;
    pingRoleId: string | null;
    key: string;
    title: string;
    lines: string[];
    imageUrl: string | null;
    actionRow: Row;
    alreadyReported: string;
  },
): Promise<void> {
  if (
    (await isReported(services, options.guildId, options.key)) ||
    !(await claimReport(services, options.guildId, options.key))
  ) {
    await replyWarning(interaction, "Already Reported", options.alreadyReported);
    return;
  }

  await deferEphemeral(interaction);

  const channel = await fetchSendableChannel(services, options.reportChannelId);
  if (!channel) {
    await releaseReportClaim(services, options.guildId, options.key);
    await replyError(
      interaction,
      "Channel Unavailable",
      "The report channel is missing or I cannot send messages there.",
    );
    return;
  }

  const lines = options.pingRoleId
    ? [`<@&${options.pingRoleId}>`, ...options.lines]
    : options.lines;

  try {
    await channel.send(
      cardCreateOptions(
        makeWarningCard(options.title, [lines.join("\n")], {
          ...(options.imageUrl ? { headerImages: [options.imageUrl] } : {}),
          footer: ModCardDefaultFooter,
          actionRows: [options.actionRow],
          separatorAboveActionRows: true,
        }),
      ),
    );
  } catch (error) {
    services.observability.logger.warn("confession report failed", {
      guildId: options.guildId,
      error,
    });
    await releaseReportClaim(services, options.guildId, options.key);
    await replyError(
      interaction,
      "Could Not Report",
      "The report could not be delivered. Please try again later.",
    );
    return;
  }

  await markReported(services, options.guildId, options.key).catch(
    () => undefined,
  );
  await replySuccess(
    interaction,
    "Report Submitted",
    "Thank you. Moderators have been notified.",
  );
}

export async function handleReportButton(
  interaction: ButtonInteraction,
  services: ModuleServices,
  number: number,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const config = await getConfig(services, guildId);
  if (!config.reportChannelId) {
    await replyWarning(
      interaction,
      "Not Configured",
      "Reporting is not configured in this server.",
    );
    return;
  }

  const record = await getConfession(services, guildId, number);
  if (!record) {
    await replyError(
      interaction,
      "Not Found",
      `Confession #${number} no longer exists in this server.`,
    );
    return;
  }

  const banned = await isBanned(services, guildId, record.meta.authorHash);
  const jumpUrl = discordJumpUrl(
    guildId,
    record.index.channelId,
    record.index.messageId,
  );
  await submitReport(interaction, services, {
    guildId,
    reportChannelId: config.reportChannelId,
    pingRoleId: config.reportPingRoleId,
    key: confessionReportKey(number),
    title: `🚨 Confession Report #${record.meta.number}`,
    lines: [
      `**Reporter:** <@${interaction.user.id}> (${interaction.user.id})`,
      `**Author Hash:** \`${record.meta.authorHash}\``,
      `**Confession:** #${record.meta.number} · <#${record.index.channelId}> · [Jump to message](${jumpUrl})`,
      ...(record.meta.title ? [`**Title:** ${record.meta.title}`] : []),
      ...(record.meta.text ? [`**Content:** ${record.meta.text}`] : []),
    ],
    imageUrl: record.meta.imageUrl ?? null,
    actionRow: modActionRow(
      record.meta.authorHash,
      record.meta.number,
      { kind: "confession" },
      { banned },
    ),
    alreadyReported:
      "Moderators have already been notified about this confession.",
  });
}

export async function handleReportReply(
  interaction: ButtonInteraction,
  services: ModuleServices,
  number: number,
  messageId: string,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const config = await getConfig(services, guildId);
  if (!config.reportChannelId) {
    await replyWarning(
      interaction,
      "Not Configured",
      "Reporting is not configured in this server.",
    );
    return;
  }

  const reply = await getReply(services, guildId, number, messageId);
  if (!reply) {
    await replyError(
      interaction,
      "Not Found",
      "That reply no longer exists in this server.",
    );
    return;
  }

  const banned = await isBanned(services, guildId, reply.authorHash);
  const jumpUrl = discordJumpUrl(guildId, reply.channelId, reply.messageId);
  await submitReport(interaction, services, {
    guildId,
    reportChannelId: config.reportChannelId,
    pingRoleId: config.reportPingRoleId,
    key: replyReportKey(number, messageId),
    title: `🚨 Reply Report — Confession #${number}`,
    lines: [
      `**Reporter:** <@${interaction.user.id}> (${interaction.user.id})`,
      `**Author Hash:** \`${reply.authorHash}\``,
      `**Confession:** #${number} · [Jump to reply](${jumpUrl})`,
      `**Content:** ${reply.text}`,
    ],
    imageUrl: reply.imageUrl,
    actionRow: modActionRow(
      reply.authorHash,
      number,
      { kind: "reply", messageId: reply.messageId },
      { banned },
    ),
    alreadyReported:
      "Moderators have already been notified about this reply.",
  });
}
