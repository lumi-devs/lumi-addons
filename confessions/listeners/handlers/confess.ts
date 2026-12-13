import { type ModuleServices, requireGuildId } from "@lumi/module-kit";
import { cardCreateOptions } from "@lumi/ui";
import type { Message, ModalSubmitInteraction } from "discord.js";
import { setConfessButton } from "../../cards.js";
import { getConfig } from "../../config.js";
import { authorHashFor } from "../../crypto.js";
import {
  claimCooldown,
  clearCooldown,
  deleteConfessionRecords,
  getLatestConfession,
  isBanned,
  nextConfessionNumber,
  saveConfession,
} from "../../data.js";
import { modActionRow } from "../../modUi.js";
import {
  ConfessImageId,
  ConfessTextId,
  ConfessTitleId,
  confessionCard,
  discordJumpUrl,
} from "../../ui.js";
import { messageImageUrl, stableCdnUrl } from "../../uploads.js";
import {
  deferEphemeral,
  fetchSendableChannel,
  prepareUploadedAttachment,
  replyError,
  replySuccess,
  replyWarning,
  resolveReplyToken,
  sendModeratorAudit,
} from "../helpers.js";

async function rollbackCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<void> {
  await clearCooldown(services, guildId, authorHash).catch((error) =>
    services.observability.logger.warn("clearCooldown failed", {
      guildId,
      authorHash,
      error,
    }),
  );
}

async function cleanupFailedSave(
  services: ModuleServices,
  guildId: string,
  number: number,
  message: Message,
  threadId: string | null,
): Promise<void> {
  await deleteConfessionRecords(services, guildId, number, message.id).catch(
    () => undefined,
  );
  if (threadId) {
    const thread = await services.client.channels
      .fetch(threadId)
      .catch(() => null);
    if (thread?.isThread()) await thread.delete().catch(() => undefined);
  }
  await message.delete().catch(() => undefined);
}

export async function handleConfessSubmit(
  interaction: ModalSubmitInteraction,
  services: ModuleServices,
): Promise<void> {
  await deferEphemeral(interaction);

  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const config = await getConfig(services, guildId);
  if (!config.confessionChannelId) {
    await replyWarning(
      interaction,
      "Not Configured",
      "An administrator needs to choose a confession channel first.",
    );
    return;
  }

  const channel = await fetchSendableChannel(services, config.confessionChannelId);
  if (!channel) {
    await replyError(
      interaction,
      "Channel Unavailable",
      "The confession channel is missing or I cannot send messages there.",
    );
    return;
  }

  const text = interaction.fields.getTextInputValue(ConfessTextId).trim();
  if (!text) {
    await replyError(interaction, "Empty Confession", "A confession needs some text.");
    return;
  }
  const title =
    interaction.fields.getTextInputValue(ConfessTitleId).trim() || null;

  const authorHash = await authorHashFor(services, guildId, interaction.user.id);
  if (await isBanned(services, guildId, authorHash)) {
    await replyError(
      interaction,
      "Blocked",
      "You can no longer submit confessions in this server.",
    );
    return;
  }

  const upload = await prepareUploadedAttachment(
    interaction,
    config.allowImages,
    ConfessImageId,
  );
  if (!upload.ok) {
    await replyError(interaction, upload.title, upload.body);
    return;
  }

  if (
    !(await claimCooldown(services, guildId, authorHash, config.cooldownMinutes))
  ) {
    await replyWarning(
      interaction,
      "Slow Down",
      `Please wait before your next confession (cooldown: ${config.cooldownMinutes} minute${config.cooldownMinutes === 1 ? "" : "s"}).`,
    );
    return;
  }

  let number: number;
  try {
    number = await nextConfessionNumber(services, guildId);
  } catch (error) {
    services.observability.logger.warn("confession number allocation failed", {
      guildId,
      error,
    });
    await rollbackCooldown(services, guildId, authorHash);
    await replyError(
      interaction,
      "Could Not Post",
      "I could not post the confession. Please try again later.",
    );
    return;
  }

  const previous = await getLatestConfession(services, guildId, number).catch(
    () => null,
  );

  const { attachment, sourceUrl } = upload;
  const cardImageUrl = attachment ? `attachment://${attachment.name}` : null;

  let message: Message;
  try {
    message = await channel.send({
      ...cardCreateOptions(
        confessionCard(
          number,
          text,
          title,
          cardImageUrl,
          config.reportChannelId !== null,
          true,
        ),
      ),
      ...(attachment ? { files: [attachment] } : {}),
    });
  } catch (error) {
    services.observability.logger.warn("confession post failed", {
      guildId,
      error,
    });
    await rollbackCooldown(services, guildId, authorHash);
    await replyError(
      interaction,
      "Could Not Post",
      "I could not post the confession. Please try again later.",
    );
    return;
  }

  const imageUrl = attachment
    ? stableCdnUrl(messageImageUrl(message) ?? sourceUrl ?? "") || null
    : null;

  let threadId: string | null = null;
  if (config.autoThread) {
    threadId = await message
      .startThread({ name: `Confession #${number}` })
      .then((t) => t.id)
      .catch((error) => {
        services.observability.logger.warn("confession thread creation failed", {
          guildId,
          error,
        });
        return null;
      });
  }

  const replyToken = await resolveReplyToken(
    services,
    guildId,
    interaction.user.id,
    config.replyDm,
  );

  try {
    await saveConfession(
      services,
      guildId,
      {
        number,
        channelId: channel.id,
        threadId,
        authorHash,
        title,
        text,
        imageUrl,
        replyToken,
      },
      { messageId: message.id, channelId: channel.id, threadId },
    );
  } catch (error) {
    services.observability.logger.warn("confession record save failed", {
      guildId,
      error,
    });
    await cleanupFailedSave(services, guildId, number, message, threadId);
    await rollbackCooldown(services, guildId, authorHash);
    await replyError(
      interaction,
      "Could Not Save",
      "The confession could not be recorded, so it was removed. Please try again.",
    );
    return;
  }

  await replySuccess(
    interaction,
    "Confession Posted",
    `Your confession is live as **Confession #${number}**.`,
  );

  await sendModeratorAudit(
    services,
    config.logChannelId,
    `🕊️ Moderator Audit — Confession #${number}`,
    [
      `**Author Hash:** \`${authorHash}\``,
      `**Confession:** #${number} · [Jump to message](${discordJumpUrl(guildId, channel.id, message.id)})`,
      ...(title ? [`**Title:** ${title}`] : []),
      `**Content:** ${text}`,
    ],
    imageUrl,
    modActionRow(authorHash, number, { kind: "confession" }),
  );

  if (previous) {
    await setConfessButton(
      services,
      guildId,
      previous.number,
      false,
      config.reportChannelId !== null,
    );
  }
}
