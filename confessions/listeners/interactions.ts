import {
  type ComponentHandlerDefinition,
  isSnowflake,
  type ListenerDefinition,
  type ModuleServices,
} from "@lumi/module-kit";
import type {
  ButtonInteraction,
  Interaction,
  ModalSubmitInteraction,
} from "discord.js";
import { ModPermitNode, ModuleName } from "../config.js";
import {
  ModBanButtonPrefix,
  ModDeleteConfessionPrefix,
  ModDeleteReplyPrefix,
  ModUnbanButtonPrefix,
} from "../modUi.js";
import { openConfessModal } from "../openConfess.js";
import {
  ConfessModalId,
  ListButtonPrefix,
  MuteDmButtonPrefix,
  NewConfessButtonId,
  ReplyButtonPrefix,
  ReplyModalPrefix,
  ReplyToButtonPrefix,
  ReplyToModalPrefix,
  ReportButtonPrefix,
  ReportReplyButtonPrefix,
  UnmuteDmButtonPrefix,
} from "../ui.js";
import { handleConfessSubmit } from "./handlers/confess.js";
import { handleDmOptOut, handleListButton } from "./handlers/misc.js";
import {
  handleModBanToggle,
  handleModDeleteButton,
} from "./handlers/moderation.js";
import { handleReplyButton, handleReplySubmit } from "./handlers/reply.js";
import { handleReportButton, handleReportReply } from "./handlers/reports.js";

function parsePositiveInt(raw: string | undefined): number | null {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function buttonComponent(
  customIdPrefix: string,
  fn: (
    interaction: ButtonInteraction,
    services: ModuleServices,
  ) => Promise<void>,
  requiredPermit?: string,
): ComponentHandlerDefinition {
  return {
    customIdPrefix,
    guildOnly: true,
    ...(requiredPermit ? { requiredPermit } : {}),
    async handler(interaction, services) {
      if (interaction.isButton()) await fn(interaction, services);
    },
  };
}

function modalComponent(
  customIdPrefix: string,
  fn: (
    interaction: ModalSubmitInteraction,
    services: ModuleServices,
  ) => Promise<void>,
): ComponentHandlerDefinition {
  return {
    customIdPrefix,
    guildOnly: true,
    async handler(interaction, services) {
      if (interaction.isModalSubmit()) await fn(interaction, services);
    },
  };
}

function numberedButton(
  prefix: string,
  fn: (
    interaction: ButtonInteraction,
    services: ModuleServices,
    number: number,
  ) => Promise<void>,
): ComponentHandlerDefinition {
  return buttonComponent(`${prefix}:`, async (interaction, services) => {
    const number = parsePositiveInt(interaction.customId.split(":")[2]);
    if (number !== null) await fn(interaction, services, number);
  });
}

export const confessionComponents: readonly ComponentHandlerDefinition[] = [
  buttonComponent(NewConfessButtonId, openConfessModal),
  modalComponent(ConfessModalId, handleConfessSubmit),
  numberedButton(ReplyButtonPrefix, (i, s, n) => handleReplyButton(i, s, n, null)),
  numberedButton(ReplyToButtonPrefix, (i, s, n) =>
    handleReplyButton(i, s, n, i.message.id),
  ),
  modalComponent(`${ReplyModalPrefix}:`, async (i, s) => {
    const number = parsePositiveInt(i.customId.split(":")[2]);
    if (number !== null) await handleReplySubmit(i, s, number, null);
  }),
  modalComponent(`${ReplyToModalPrefix}:`, async (i, s) => {
    const parts = i.customId.split(":");
    const number = parsePositiveInt(parts[2]);
    const parentMessageId = parts[3];
    if (number !== null && isSnowflake(parentMessageId)) {
      await handleReplySubmit(i, s, number, parentMessageId);
    }
  }),
  numberedButton(ReportButtonPrefix, handleReportButton),
  numberedButton(ReportReplyButtonPrefix, (i, s, n) =>
    handleReportReply(i, s, n, i.message.id),
  ),
  buttonComponent(
    `${ListButtonPrefix}:`,
    (i, s) => handleListButton(i, s, i.customId.split(":")),
    ModPermitNode,
  ),
  buttonComponent(`${ModBanButtonPrefix}:`, handleModBanToggle, ModPermitNode),
  buttonComponent(`${ModUnbanButtonPrefix}:`, handleModBanToggle, ModPermitNode),
  buttonComponent(
    `${ModDeleteConfessionPrefix}:`,
    handleModDeleteButton,
    ModPermitNode,
  ),
  buttonComponent(`${ModDeleteReplyPrefix}:`, handleModDeleteButton, ModPermitNode),
];

export const dmPreferenceListener: ListenerDefinition = {
  event: "interactionCreate",
  async handler(interaction: Interaction, services: ModuleServices) {
    if (!interaction.isButton()) return;
    if (
      !interaction.customId.startsWith(`${MuteDmButtonPrefix}:`) &&
      !interaction.customId.startsWith(`${UnmuteDmButtonPrefix}:`)
    ) {
      return;
    }
    const [mod, action, guildId] = interaction.customId.split(":");
    if (mod !== ModuleName) return;
    if (action !== "mutedms" && action !== "unmutedms") return;
    await handleDmOptOut(interaction, services, guildId, action === "mutedms");
  },
};
