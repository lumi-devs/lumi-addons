import {
  type CardOptions,
  type CardReply,
  createActionButton,
  createPaginationRow,
  formatPageFooter,
  formatTimestamp,
  makeCard,
  makeInfoCard,
  row,
} from "@lumi/ui";
import {
  ActionRowBuilder,
  ButtonStyle,
  FileUploadBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  type ModalActionRowComponentBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { ModuleName } from "./config.js";
import type { ConfessionListItem } from "./data.js";

export const ConfessModalId = `${ModuleName}:confess`;
export const NewConfessButtonId = `${ModuleName}:new`;
export const ReplyButtonPrefix = `${ModuleName}:reply`;
export const ReplyToButtonPrefix = `${ModuleName}:replyto`;
export const ReplyModalPrefix = `${ModuleName}:replysubmit`;
export const ReplyToModalPrefix = `${ModuleName}:replytosubmit`;
export const ListButtonPrefix = `${ModuleName}:list`;
export const ReportButtonPrefix = `${ModuleName}:report`;
export const ReportReplyButtonPrefix = `${ModuleName}:reportreply`;
export const MuteDmButtonPrefix = `${ModuleName}:mutedms`;
export const UnmuteDmButtonPrefix = `${ModuleName}:unmutedms`;
export const ConfessTitleId = `${ModuleName}:confession-title`;
export const ConfessTextId = `${ModuleName}:confession-text`;
export const ConfessImageId = `${ModuleName}:confession-image`;
export const ReplyTextId = `${ModuleName}:reply-text`;
export const ReplyImageId = `${ModuleName}:reply-image`;
export const MaxTextLength = 2000;
export const MaxTitleLength = 100;
export const ListPageSize = 10;

export function discordJumpUrl(
  guildId: string,
  channelId: string,
  messageId: string,
): string {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function imageGallery(imageUrl: string): MediaGalleryBuilder {
  return new MediaGalleryBuilder().addItems(
    new MediaGalleryItemBuilder().setURL(imageUrl),
  );
}

function imageUploadLabel(customId: string): LabelBuilder {
  return new LabelBuilder()
    .setLabel("Attach an image (optional)")
    .setFileUploadComponent(
      new FileUploadBuilder().setCustomId(customId).setRequired(false),
    );
}

function textInputRow(
  customId: string,
  label: string,
  style: TextInputStyle,
  options: { maxLength: number; placeholder: string; required?: boolean },
): ActionRowBuilder<ModalActionRowComponentBuilder> {
  return new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId(customId)
      .setLabel(label)
      .setStyle(style)
      .setPlaceholder(options.placeholder)
      .setRequired(options.required ?? true)
      .setMaxLength(options.maxLength),
  );
}

export function quoteText(text: string, limit = 150): string {
  const trimmed = text.length > limit ? `${text.slice(0, limit)}…` : text;
  return trimmed
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export function confessionCard(
  number: number,
  text: string,
  title: string | null,
  imageUrl: string | null,
  reportable: boolean,
  showConfessButton: boolean,
): CardReply {
  const buttons = [
    ...(showConfessButton
      ? [
          createActionButton({
            customId: NewConfessButtonId,
            label: "Make a Confession",
            style: ButtonStyle.Primary,
          }),
        ]
      : []),
    createActionButton({
      customId: `${ReplyButtonPrefix}:${number}`,
      label: "Reply",
      style: ButtonStyle.Secondary,
    }),
    ...(reportable
      ? [
          createActionButton({
            customId: `${ReportButtonPrefix}:${number}`,
            label: "Report",
            style: ButtonStyle.Danger,
          }),
        ]
      : []),
  ];
  const displayTitle = title?.trim() ? title.trim() : `Confession #${number}`;
  const options: CardOptions = {
    footer: `Confession #${number}`,
    actionRows: [row(...buttons)],
    ...(imageUrl ? { mediaGallery: imageGallery(imageUrl) } : {}),
  };
  return makeInfoCard(`🕊️ ${displayTitle}`, text, options);
}

export function replyCard(
  number: number,
  nested: boolean,
  text: string,
  imageUrl: string | null,
  reportable: boolean,
  isOp: boolean,
  quote: string | null,
): CardReply {
  const buttons = [
    createActionButton({
      customId: `${ReplyToButtonPrefix}:${number}`,
      label: "Reply",
      style: ButtonStyle.Secondary,
    }),
    ...(reportable
      ? [
          createActionButton({
            customId: `${ReportReplyButtonPrefix}:${number}`,
            label: "Report",
            style: ButtonStyle.Danger,
          }),
        ]
      : []),
  ];
  const body = quote ? [quote, text] : text;
  const options: CardOptions = {
    ...(isOp ? { footer: "👑 OP" } : {}),
    actionRows: [row(...buttons)],
    ...(imageUrl ? { mediaGallery: imageGallery(imageUrl) } : {}),
  };
  const title = nested ? "Reply to Reply" : `Reply to Confession #${number}`;
  return isOp
    ? makeCard("gold", `↩️ ${title}`, body, options)
    : makeInfoCard(`↩️ ${title}`, body, options);
}

export function buildConfessModal(allowImages: boolean): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(ConfessModalId)
    .setTitle("Anonymous Confession")
    .addComponents(
      textInputRow(ConfessTitleId, "Title (optional)", TextInputStyle.Short, {
        maxLength: MaxTitleLength,
        placeholder: "Give your confession a title…",
        required: false,
      }),
      textInputRow(ConfessTextId, "Your confession", TextInputStyle.Paragraph, {
        maxLength: MaxTextLength,
        placeholder: "This is posted anonymously.",
      }),
    );
  if (allowImages) modal.addComponents(imageUploadLabel(ConfessImageId));
  return modal;
}

function buildTextReplyModal(
  customId: string,
  title: string,
  allowImages: boolean,
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      textInputRow(ReplyTextId, "Your reply", TextInputStyle.Paragraph, {
        maxLength: MaxTextLength,
        placeholder: "This is posted anonymously.",
      }),
    );
  if (allowImages) modal.addComponents(imageUploadLabel(ReplyImageId));
  return modal;
}

export const buildReplyModal = (number: number, allowImages: boolean) =>
  buildTextReplyModal(
    `${ReplyModalPrefix}:${number}`,
    `Reply to Confession #${number}`,
    allowImages,
  );

export const buildReplyToReplyModal = (
  number: number,
  parentMessageId: string,
  allowImages: boolean,
) =>
  buildTextReplyModal(
    `${ReplyToModalPrefix}:${number}:${parentMessageId}`,
    "Reply to Reply",
    allowImages,
  );

function messageTimestamp(messageId: string): number | null {
  try {
    const value = Number((BigInt(messageId) >> 22n) + 1420070400000n);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function buildConfessionList(
  guildId: string,
  items: ConfessionListItem[],
  page: number,
  userId: string,
): CardReply {
  const totalPages = Math.max(1, Math.ceil(items.length / ListPageSize));
  const currentPage = Math.min(Math.max(0, Math.trunc(page)), totalPages - 1);
  const visible = items.slice(
    currentPage * ListPageSize,
    (currentPage + 1) * ListPageSize,
  );

  const lines = visible.map(({ number, index }) => {
    const ts = messageTimestamp(index.messageId);
    const when =
      ts === null ? "unknown time" : formatTimestamp(new Date(ts), "R");
    return `**#${number}** · ${when} · [Jump to message](${discordJumpUrl(guildId, index.channelId, index.messageId)})`;
  });
  if (lines.length === 0) lines.push("No confessions have been posted yet.");

  const actionRows =
    totalPages > 1
      ? [
          createPaginationRow({
            customIdPrefix: `${ListButtonPrefix}:${userId}`,
            currentPage,
            totalPages,
          }),
        ]
      : [];

  return makeInfoCard("Recent Confessions", lines, {
    footer: formatPageFooter(currentPage, totalPages, items.length),
    actionRows,
    separatorAboveActionRows: actionRows.length > 0,
  });
}
