import { isSnowflake } from "@lumi/module-kit";
import { type CardReply, createActionButton, row } from "@lumi/ui";
import {
  type APIButtonComponent,
  type APIContainerComponent,
  ButtonStyle,
  ComponentType,
  ContainerBuilder,
  MessageFlags,
} from "discord.js";
import { ModuleName } from "./config.js";

export const ModBanButtonPrefix = `${ModuleName}:mb`;
export const ModUnbanButtonPrefix = `${ModuleName}:mu`;
export const ModDeleteConfessionPrefix = `${ModuleName}:mdc`;
export const ModDeleteReplyPrefix = `${ModuleName}:mdr`;
export const ModCardDefaultFooter = "Moderation actions";

const AuthorHashPattern = /^[0-9a-f]{64}$/;

export type ModTarget =
  | { kind: "confession" }
  | { kind: "reply"; messageId: string };

export type ModBanCustomId = {
  action: "ban" | "unban";
  authorHash: string;
  number: number;
};

export type ModDeleteCustomId =
  | { kind: "confession"; number: number }
  | { kind: "reply"; number: number; messageId: string };

export interface ModCardUpdate {
  banned?: boolean;
  deleted?: boolean;
  statusNote?: string;
}

type ContainerLike = APIContainerComponent | { toJSON(): APIContainerComponent };

export function modBanButton(
  authorHash: string,
  number: number,
  banned = false,
) {
  return createActionButton({
    customId: `${banned ? ModUnbanButtonPrefix : ModBanButtonPrefix}:${authorHash}:${number}`,
    label: banned ? "Unban Author" : "Ban Author",
    style: banned ? ButtonStyle.Secondary : ButtonStyle.Danger,
  });
}

export function modDeleteButton(
  target: ModTarget,
  number: number,
  deleted = false,
) {
  return target.kind === "confession"
    ? createActionButton({
        customId: `${ModDeleteConfessionPrefix}:${number}`,
        label: deleted ? "Deleted" : "Delete Confession",
        style: ButtonStyle.Secondary,
        disabled: deleted,
      })
    : createActionButton({
        customId: `${ModDeleteReplyPrefix}:${number}:${target.messageId}`,
        label: deleted ? "Deleted" : "Delete Reply",
        style: ButtonStyle.Secondary,
        disabled: deleted,
      });
}

export function modActionRow(
  authorHash: string,
  number: number,
  target: ModTarget,
  state: { banned?: boolean; deleted?: boolean } = {},
) {
  return row(
    modBanButton(authorHash, number, state.banned === true),
    modDeleteButton(target, number, state.deleted === true),
  );
}

export function parseModBanCustomId(customId: string): ModBanCustomId | null {
  const parts = customId.split(":");
  if (parts.length !== 4 || parts[0] !== ModuleName) return null;
  const action =
    parts[1] === "mb" ? "ban" : parts[1] === "mu" ? "unban" : null;
  const authorHash = parts[2]?.toLowerCase() ?? "";
  const number = Number(parts[3]);
  if (!action || !AuthorHashPattern.test(authorHash)) return null;
  if (!Number.isInteger(number) || number < 0) return null;
  return { action, authorHash, number };
}

export function parseModDeleteCustomId(
  customId: string,
): ModDeleteCustomId | null {
  const parts = customId.split(":");
  if (parts[0] !== ModuleName) return null;
  if (parts[1] === "mdc" && parts.length === 3) {
    const number = Number(parts[2]);
    return Number.isInteger(number) && number >= 1
      ? { kind: "confession", number }
      : null;
  }
  if (parts[1] === "mdr" && parts.length === 4) {
    const number = Number(parts[2]);
    const messageId = parts[3];
    return Number.isInteger(number) && number >= 1 && isSnowflake(messageId)
      ? { kind: "reply", number, messageId }
      : null;
  }
  return null;
}

function patchButton(
  button: APIButtonComponent,
  update: ModCardUpdate,
): APIButtonComponent {
  if (!("custom_id" in button) || typeof button.custom_id !== "string") {
    return button;
  }
  if (update.banned !== undefined) {
    const parsed = parseModBanCustomId(button.custom_id);
    if (parsed) {
      return modBanButton(parsed.authorHash, parsed.number, update.banned).toJSON();
    }
  }
  if (update.deleted === true) {
    const parsed = parseModDeleteCustomId(button.custom_id);
    if (parsed) {
      const target: ModTarget =
        parsed.kind === "confession"
          ? { kind: "confession" }
          : { kind: "reply", messageId: parsed.messageId };
      return modDeleteButton(target, parsed.number, true).toJSON();
    }
  }
  return button;
}

export function updateModCardContainer(
  source: ContainerLike,
  update: ModCardUpdate,
): CardReply {
  const raw = structuredClone("toJSON" in source ? source.toJSON() : source);

  const rowIndex = raw.components.findIndex(
    (c, i) =>
      c.type === ComponentType.ActionRow &&
      !raw.components.slice(i + 1).some((later) => later.type === ComponentType.ActionRow),
  );

  if (rowIndex >= 0) {
    const actionRow = raw.components[rowIndex];
    if (actionRow?.type === ComponentType.ActionRow) {
      actionRow.components = actionRow.components.map((c) =>
        c.type === ComponentType.Button ? patchButton(c, update) : c,
      );
    }
  }

  if (update.statusNote) {
    const beforeRow = raw.components.slice(0, rowIndex >= 0 ? rowIndex : undefined);
    const footer = beforeRow
      .reverse()
      .find((c) => c.type === ComponentType.TextDisplay && c.content.startsWith("-# "));
    if (footer?.type === ComponentType.TextDisplay) {
      footer.content = `-# ${update.statusNote}`;
    }
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [new ContainerBuilder(raw)],
    allowedMentions: { parse: [] },
  };
}
