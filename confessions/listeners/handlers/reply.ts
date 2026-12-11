import { isDiscordErrorCode, type ModuleServices } from "@lumi/module-kit";
import {
  cardCreateOptions,
  createActionButton,
  makeErrorCard,
  makeInfoCard,
  makeSuccessCard,
  row,
} from "@lumi/ui";
import {
  type ButtonInteraction,
  ButtonStyle,
  type Message,
  type MessageReplyOptions,
  type ModalSubmitInteraction,
} from "discord.js";
import { getConfig } from "../../config.js";
import {
  authorHashFor,
  type ConfessionRecord,
  decryptAuthorId,
  encryptAuthorId,
  getConfession,
  getReply,
  hasReplyDmOptOut,
  isBanned,
  nextReplyPath,
  type ReplyRecord,
  saveReply,
} from "../../data.js";
import {
  buildReplyModal,
  buildReplyToReplyModal,
  MuteDmButtonPrefix,
  quoteText,
  ReplyImageId,
  ReplyTextId,
  replyCard,
} from "../../ui.js";
import {
  attachmentFromUpload,
  readUploadedImage,
  stableCdnUrl,
} from "../../uploads.js";
import {
  deferEphemeral,
  isImageUpload,
  replyEphemeral,
  requireEnabledGuild,
  resolveReplyChannel,
  sendModeratorAudit,
  showModal,
} from "../helpers.js";

export async function handleReplyButton(
  interaction: ButtonInteraction,
  services: ModuleServices,
  number: number,
  parentPath: string | null,
): Promise<void> {
  const guildId = await requireEnabledGuild(interaction, services);
  if (!guildId) return;

  const [record, parent, authorHash, config] = await Promise.all([
    getConfession(services, guildId, number),
    parentPath ? getReply(services, guildId, parentPath) : null,
    authorHashFor(services, guildId, interaction.user.id),
    getConfig(services, guildId),
  ]);
  if (!record) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Not Found",
        `Confession #${number} no longer exists in this server.`,
      ),
    );
    return;
  }

  if (parentPath && !parent) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Not Found",
        `Reply #${parentPath} no longer exists in this server.`,
      ),
    );
    return;
  }

  if (await isBanned(services, guildId, authorHash)) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Blocked",
        "You can no longer submit confessions or replies in this server.",
      ),
    );
    return;
  }

  await showModal(
    interaction,
    services,
    parentPath
      ? buildReplyToReplyModal(number, parentPath, config.allowImages)
      : buildReplyModal(number, config.allowImages),
  );
}

export async function notifyReplyTarget(
  services: ModuleServices,
  guildId: string,
  options: {
    record: ConfessionRecord;
    parent: ReplyRecord | null;
    replierId: string;
    replyPath: string;
    replyText: string;
    jumpUrl: string;
    isOp: boolean;
  },
): Promise<void> {
  const token = options.parent
    ? options.parent.replyToken
    : options.record.meta.replyToken;
  const targetId = token ? decryptAuthorId(token) : null;
  if (!targetId || targetId === options.replierId) return;
  if (await hasReplyDmOptOut(services, guildId, targetId)) return;

  const user = await services.client.users.fetch(targetId).catch(() => null);
  if (!user) return;

  const quote =
    options.replyText.length > 150
      ? `${options.replyText.slice(0, 150)}…`
      : options.replyText;
  const card = makeInfoCard(
    options.isOp ? "👑 The OP replied to you" : "💬 Someone replied to you",
    [
      `**Confession #${options.record.meta.number}** · Reply #${options.replyPath}`,
      quote,
      `[Jump to reply](${options.jumpUrl})`,
    ],
    {
      actionRows: [
        row(
          createActionButton({
            customId: `${MuteDmButtonPrefix}:${guildId}`,
            label: "Stop these DMs",
            style: ButtonStyle.Secondary,
          }),
        ),
      ],
    },
  );
  await user.send(cardCreateOptions(card)).catch((error) => {
    if (isDiscordErrorCode(error, 50007, 50278)) {
      services.observability.logger.debug("reply DM blocked", {
        guildId,
        userId: targetId,
      });
      return;
    }
    services.observability.logger.warn("reply DM failed", {
      guildId,
      userId: targetId,
      error,
    });
  });
}

export async function handleReplySubmit(
  interaction: ModalSubmitInteraction,
  services: ModuleServices,
  number: number,
  parentPath: string | null,
): Promise<void> {
  await deferEphemeral(interaction);

  const guildId = await requireEnabledGuild(interaction, services);
  if (!guildId) return;

  const record = await getConfession(services, guildId, number);
  if (!record) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Not Found",
        `Confession #${number} no longer exists in this server.`,
      ),
    );
    return;
  }

  const parent = parentPath
    ? await getReply(services, guildId, parentPath)
    : null;
  if (parentPath && !parent) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Not Found",
        `Reply #${parentPath} no longer exists in this server.`,
      ),
    );
    return;
  }

  const config = await getConfig(services, guildId);
  const text = interaction.fields.getTextInputValue(ReplyTextId).trim();
  if (!text) {
    await replyEphemeral(
      interaction,
      makeErrorCard("Empty Reply", "A reply needs some text."),
    );
    return;
  }

  const upload = config.allowImages
    ? readUploadedImage(interaction, ReplyImageId)
    : null;
  if (!isImageUpload(upload)) {
    await replyEphemeral(
      interaction,
      makeErrorCard("Invalid Image", "The attached file must be an image."),
    );
    return;
  }

  const authorHash = await authorHashFor(services, guildId, interaction.user.id);
  if (await isBanned(services, guildId, authorHash)) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Blocked",
        "You can no longer submit confessions or replies in this server.",
      ),
    );
    return;
  }

  const target = await resolveReplyChannel(services, record);
  if (!target) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Unavailable",
        "The confession channel or its thread is no longer available.",
      ),
    );
    return;
  }

  const attachment = upload ? await attachmentFromUpload(upload) : null;
  if (upload && !attachment) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Could Not Process Image",
        "The image could not be read. Please try again with a smaller image.",
      ),
    );
    return;
  }
  const cardImageUrl = attachment ? `attachment://${attachment.name}` : null;

  const path = await nextReplyPath(services, guildId, number, parentPath);
  const isOp = authorHash === record.meta.authorHash;
  const quote = parent ? quoteText(parent.text) : null;
  const card = replyCard(
    number,
    path,
    text,
    cardImageUrl,
    config.reportChannelId !== null,
    isOp,
    quote,
  );
  const basePayload = {
    ...cardCreateOptions(card),
    ...(attachment ? { files: [attachment] } : {}),
  };
  const payload: MessageReplyOptions = parent
    ? {
        ...basePayload,
        reply: { messageReference: parent.messageId, failIfNotExists: false },
      }
    : basePayload;

  let sent: Message;
  try {
    sent = await target.send(payload);
  } catch (error) {
    services.observability.logger.warn("confession reply failed", {
      guildId,
      error,
    });
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Could Not Reply",
        "I could not post the reply. Please try again later.",
      ),
    );
    return;
  }

  const imageUrl = attachment
    ? stableCdnUrl(sent.attachments.first()?.url ?? "") || null
    : null;

  const replyDmOptOut = config.replyDm
    ? await hasReplyDmOptOut(services, guildId, interaction.user.id)
    : true;

  try {
    await saveReply(services, guildId, {
      path,
      number,
      parentPath,
      authorHash,
      replyToken: replyDmOptOut ? null : encryptAuthorId(interaction.user.id),
      text,
      imageUrl,
      isOp,
      messageId: sent.id,
      channelId: target.id,
      createdAt: Date.now(),
    });
  } catch (error) {
    services.observability.logger.warn("confession reply save failed", {
      guildId,
      error,
    });
    await sent.delete().catch(() => undefined);
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Could Not Reply",
        "The reply could not be recorded, so it was removed. Please try again.",
      ),
    );
    return;
  }

  await replyEphemeral(
    interaction,
    makeSuccessCard(
      "Reply Posted",
      `Your anonymous reply is live as **Reply #${path}**.`,
    ),
  );

  await sendModeratorAudit(
    services,
    config.logChannelId,
    `💬 Moderator Audit — Reply #${path}`,
    [
      `**Author Hash:** \`${authorHash}\``,
      `**Confession:** Confession #${number}`,
      `**Content:** ${text}`,
    ],
    imageUrl,
  );

  if (config.replyDm) {
    await notifyReplyTarget(services, guildId, {
      record,
      parent,
      replierId: interaction.user.id,
      replyPath: path,
      replyText: text,
      jumpUrl: sent.url,
      isOp,
    });
  }
}
