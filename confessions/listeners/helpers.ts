import { isDiscordErrorCode, type ModuleServices } from "@lumi/module-kit";
import {
  type CardReply,
  cardCreateOptions,
  cardMessage,
  ephemeralCard,
  makeErrorCard,
  makeSuccessCard,
  makeWarningCard,
  type Row,
} from "@lumi/ui";
import {
  type AttachmentBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  MessageFlags,
  type ModalBuilder,
  type ModalSubmitInteraction,
  type SendableChannels,
} from "discord.js";
import { encryptAuthorId } from "../crypto.js";
import { type ConfessionRecord, hasReplyDmOptOut } from "../data.js";
import { ModCardDefaultFooter } from "../modUi.js";
import { attachmentFromUpload, readUploadedImage } from "../uploads.js";

export async function deferEphemeral(
  interaction: Interaction,
): Promise<void> {
  if (!interaction.isRepliable() || interaction.deferred || interaction.replied) {
    return;
  }
  await interaction
    .deferReply({ flags: MessageFlags.Ephemeral })
    .catch(() => undefined);
}

export async function showModal(
  interaction: ButtonInteraction | ChatInputCommandInteraction,
  services: ModuleServices,
  modal: ModalBuilder,
): Promise<void> {
  try {
    await interaction.showModal(modal);
  } catch (error) {
    if (!isDiscordErrorCode(error, 10062)) throw error;
    services.observability.logger.warn(
      "confession modal could not open because the interaction expired",
      { guildId: interaction.guildId ?? undefined },
    );
  }
}

export async function replyEphemeral(
  interaction: Interaction,
  card: CardReply,
): Promise<void> {
  const payload = ephemeralCard(card);
  if (!interaction.isRepliable()) return;
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(cardMessage(payload)).catch(() => undefined);
  } else {
    await interaction.reply(payload).catch(() => undefined);
  }
}

export const replyError = (
  interaction: Interaction,
  title: string,
  body: string,
) => replyEphemeral(interaction, makeErrorCard(title, body));

export const replyWarning = (
  interaction: Interaction,
  title: string,
  body: string,
) => replyEphemeral(interaction, makeWarningCard(title, body));

export const replySuccess = (
  interaction: Interaction,
  title: string,
  body: string,
) => replyEphemeral(interaction, makeSuccessCard(title, body));

export async function fetchSendableChannel(
  services: ModuleServices,
  channelId: string,
): Promise<SendableChannels | null> {
  const channel = await services.client.channels
    .fetch(channelId)
    .catch(() => null);
  return channel?.isSendable() ? channel : null;
}

export type ImagePrepareResult =
  | { ok: true; attachment: AttachmentBuilder | null; sourceUrl: string | null }
  | { ok: false; title: string; body: string };

export async function prepareUploadedAttachment(
  interaction: ModalSubmitInteraction,
  allowImages: boolean,
  fieldId: string,
): Promise<ImagePrepareResult> {
  const upload = allowImages ? readUploadedImage(interaction, fieldId) : null;
  if (!upload) return { ok: true, attachment: null, sourceUrl: null };
  if (
    upload.contentType !== null &&
    !upload.contentType.startsWith("image/")
  ) {
    return {
      ok: false,
      title: "Invalid Image",
      body: "The attached file must be an image.",
    };
  }
  const attachment = await attachmentFromUpload(upload);
  if (!attachment) {
    return {
      ok: false,
      title: "Could Not Process Image",
      body: "The image could not be read. Please try again with a smaller image.",
    };
  }
  return { ok: true, attachment, sourceUrl: upload.url };
}

export async function resolveReplyToken(
  services: ModuleServices,
  guildId: string,
  userId: string,
  replyDmEnabled: boolean,
): Promise<string | null> {
  if (!replyDmEnabled) return null;
  return (await hasReplyDmOptOut(services, guildId, userId))
    ? null
    : encryptAuthorId(userId);
}

export async function resolveReplyChannel(
  services: ModuleServices,
  record: ConfessionRecord,
): Promise<SendableChannels | null> {
  if (record.index.threadId) {
    const thread = await fetchSendableChannel(services, record.index.threadId);
    if (thread) return thread;
  }
  return fetchSendableChannel(services, record.index.channelId);
}

export async function sendModeratorAudit(
  services: ModuleServices,
  logChannelId: string | null,
  title: string,
  lines: string[],
  imageUrl: string | null,
  actionRow: Row,
): Promise<void> {
  if (!logChannelId) return;
  const channel = await fetchSendableChannel(services, logChannelId);
  if (!channel) return;
  await channel
    .send(
      cardCreateOptions(
        makeWarningCard(title, [lines.join("\n")], {
          ...(imageUrl ? { headerImages: [imageUrl] } : {}),
          footer: ModCardDefaultFooter,
          actionRows: [actionRow],
          separatorAboveActionRows: true,
        }),
      ),
    )
    .catch(() => undefined);
}
