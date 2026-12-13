import {
  isDiscordErrorCode,
  type ModuleServices,
  requireGuildId,
} from "@lumi/module-kit";
import {
  cardCreateOptions,
  createActionButton,
  makeInfoCard,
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
import { authorHashFor, decryptAuthorId } from "../../crypto.js";
import {
  type ConfessionRecord,
  getConfession,
  getReply,
  hasReplyDmOptOut,
  isBanned,
  type ReplyRecord,
  saveReply,
} from "../../data.js";
import { modActionRow } from "../../modUi.js";
import {
  buildReplyModal,
  buildReplyToReplyModal,
  discordJumpUrl,
  MuteDmButtonPrefix,
  quoteText,
  ReplyImageId,
  ReplyTextId,
  replyCard,
} from "../../ui.js";
import { messageImageUrl, stableCdnUrl } from "../../uploads.js";
import {
  deferEphemeral,
  prepareUploadedAttachment,
  replyError,
  replySuccess,
  resolveReplyChannel,
  resolveReplyToken,
  sendModeratorAudit,
  showModal,
} from "../helpers.js";

export async function handleReplyButton(
  interaction: ButtonInteraction,
  services: ModuleServices,
  number: number,
  parentMessageId: string | null,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const record = await getConfession(services, guildId, number);
  if (!record) {
    await replyError(
      interaction,
      "Not Found",
      `Confession #${number} no longer exists in this server.`,
    );
    return;
  }

  if (parentMessageId && !(await getReply(services, guildId, number, parentMessageId))) {
    await replyError(
      interaction,
      "Not Found",
      "That reply no longer exists in this server.",
    );
    return;
  }

  const authorHash = await authorHashFor(services, guildId, interaction.user.id);
  if (await isBanned(services, guildId, authorHash)) {
    await replyError(
      interaction,
      "Blocked",
      "You can no longer submit confessions or replies in this server.",
    );
    return;
  }

  const config = await getConfig(services, guildId);
  await showModal(
    interaction,
    services,
    parentMessageId
      ? buildReplyToReplyModal(number, parentMessageId, config.allowImages)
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
      `**Confession #${options.record.meta.number}**`,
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
  parentMessageId: string | null,
): Promise<void> {
  await deferEphemeral(interaction);

  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const record = await getConfession(services, guildId, number);
  if (!record) {
    await replyError(
      interaction,
      "Not Found",
      `Confession #${number} no longer exists in this server.`,
    );
    return;
  }

  const parent = parentMessageId
    ? await getReply(services, guildId, number, parentMessageId)
    : null;
  if (parentMessageId && !parent) {
    await replyError(
      interaction,
      "Not Found",
      "That reply no longer exists in this server.",
    );
    return;
  }

  const config = await getConfig(services, guildId);
  const text = interaction.fields.getTextInputValue(ReplyTextId).trim();
  if (!text) {
    await replyError(interaction, "Empty Reply", "A reply needs some text.");
    return;
  }

  const authorHash = await authorHashFor(services, guildId, interaction.user.id);
  if (await isBanned(services, guildId, authorHash)) {
    await replyError(
      interaction,
      "Blocked",
      "You can no longer submit confessions or replies in this server.",
    );
    return;
  }

  const upload = await prepareUploadedAttachment(
    interaction,
    config.allowImages,
    ReplyImageId,
  );
  if (!upload.ok) {
    await replyError(interaction, upload.title, upload.body);
    return;
  }

  const target = await resolveReplyChannel(services, record);
  if (!target) {
    await replyError(
      interaction,
      "Unavailable",
      "The confession channel or its thread is no longer available.",
    );
    return;
  }

  const { attachment, sourceUrl } = upload;
  const cardImageUrl = attachment ? `attachment://${attachment.name}` : null;
  const isOp = authorHash === record.meta.authorHash;
  const card = replyCard(
    number,
    parent !== null,
    text,
    cardImageUrl,
    config.reportChannelId !== null,
    isOp,
    parent ? quoteText(parent.text) : null,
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
    await replyError(
      interaction,
      "Could Not Reply",
      "I could not post the reply. Please try again later.",
    );
    return;
  }

  const imageUrl = attachment
    ? stableCdnUrl(messageImageUrl(sent) ?? sourceUrl ?? "") || null
    : null;
  const replyToken = await resolveReplyToken(
    services,
    guildId,
    interaction.user.id,
    config.replyDm,
  );

  try {
    await saveReply(services, guildId, {
      messageId: sent.id,
      number,
      parentMessageId,
      authorHash,
      replyToken,
      text,
      imageUrl,
      isOp,
      channelId: target.id,
      createdAt: Date.now(),
    });
  } catch (error) {
    services.observability.logger.warn("confession reply save failed", {
      guildId,
      error,
    });
    await sent.delete().catch(() => undefined);
    await replyError(
      interaction,
      "Could Not Reply",
      "The reply could not be recorded, so it was removed. Please try again.",
    );
    return;
  }

  await replySuccess(
    interaction,
    "Reply Posted",
    `Your anonymous reply is live on **Confession #${number}**. ([Jump to reply](${sent.url}))`,
  );

  await sendModeratorAudit(
    services,
    config.logChannelId,
    `💬 Moderator Audit — Reply on Confession #${number}`,
    [
      `**Author Hash:** \`${authorHash}\``,
      `**Confession:** #${number} · [Jump to reply](${sent.url})`,
      ...(parent
        ? [
            `**Replying to:** [Parent reply](${discordJumpUrl(guildId, parent.channelId, parent.messageId)})`,
          ]
        : []),
      `**Content:** ${text}`,
    ],
    imageUrl,
    modActionRow(authorHash, number, { kind: "reply", messageId: sent.id }),
  );

  if (config.replyDm) {
    await notifyReplyTarget(services, guildId, {
      record,
      parent,
      replierId: interaction.user.id,
      replyText: text,
      jumpUrl: sent.url,
      isOp,
    });
  }
}
