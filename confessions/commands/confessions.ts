import {
  type CommandDefinition,
  type ModuleServices,
  requireGuildId,
} from "@lumi/module-kit";
import {
  ephemeralCard,
  makeEmptyCard,
  makeErrorCard,
  makeSuccessCard,
  makeWarningCard,
} from "@lumi/ui";
import { SlashCommandBuilder } from "discord.js";
import { type Config, getConfig, ModPermitNode } from "../config.js";
import {
  banAuthor,
  getConfession,
  listRecentConfessions,
  unbanAuthor,
} from "../data.js";
import { deleteConfessionAndSync, logModeration } from "../moderation.js";
import { buildConfessionList } from "../ui.js";

type CommandInteraction = Parameters<CommandDefinition["execute"]>[0];

function readNumber(interaction: CommandInteraction): number | null {
  const value = interaction.options.getInteger("number", false);
  return value !== null && Number.isInteger(value) && value > 0 ? value : null;
}

const replyError = (
  interaction: CommandInteraction,
  title: string,
  body: string,
) => interaction.reply(ephemeralCard(makeErrorCard(title, body)));

async function runList(
  interaction: CommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const items = await listRecentConfessions(services, guildId);
  await interaction.reply(
    ephemeralCard(
      items.length === 0
        ? makeEmptyCard(
            "No Confessions",
            "No confessions have been posted in this server yet.",
            "Use `/confess` to post the first one.",
          )
        : buildConfessionList(guildId, items, 0, interaction.user.id),
    ),
  );
}

async function runUnban(
  interaction: CommandInteraction,
  services: ModuleServices,
  guildId: string,
  config: Config,
): Promise<void> {
  const rawHash = interaction.options.getString("hash")?.trim().toLowerCase();
  const number = rawHash ? null : readNumber(interaction);
  if (!rawHash && number === null) {
    await replyError(
      interaction,
      "Missing Target",
      "Provide a confession number or a 64-character author hash.",
    );
    return;
  }
  if (rawHash && !/^[0-9a-f]{64}$/.test(rawHash)) {
    await replyError(
      interaction,
      "Invalid Hash",
      "The author hash must be 64 hexadecimal characters.",
    );
    return;
  }

  let hash = rawHash;
  if (!hash && number !== null) {
    const record = await getConfession(services, guildId, number);
    if (!record) {
      await replyError(
        interaction,
        "Not Found",
        `Confession #${number} does not exist in this server.`,
      );
      return;
    }
    hash = record.meta.authorHash;
  }
  if (!hash) return;

  const removed = await unbanAuthor(services, guildId, hash);
  if (removed === 0) {
    await replyError(interaction, "Not Banned", "That author is not currently banned.");
    return;
  }

  await logModeration(
    services,
    config,
    number ?? 0,
    number === null ? "author unbanned by hash" : "author unbanned",
  );
  await interaction.reply(
    ephemeralCard(
      makeSuccessCard("Author Unbanned", "The author can participate again."),
    ),
  );
}

async function runTargetAction(
  interaction: CommandInteraction,
  services: ModuleServices,
  guildId: string,
  config: Config,
  action: "ban" | "delete",
): Promise<void> {
  const number = readNumber(interaction);
  if (number === null) {
    await replyError(interaction, "Invalid Number", "Provide a confession number.");
    return;
  }

  const record = await getConfession(services, guildId, number);
  if (!record) {
    await replyError(
      interaction,
      "Not Found",
      `Confession #${number} does not exist in this server.`,
    );
    return;
  }

  if (action === "ban") {
    await banAuthor(services, guildId, record.meta.authorHash, number);
    await logModeration(services, config, number, "author banned");
    await interaction.reply(
      ephemeralCard(
        makeSuccessCard(
          "Author Banned",
          `The anonymous author of **Confession #${number}** can no longer submit confessions or replies.`,
        ),
      ),
    );
    return;
  }

  const problems = await deleteConfessionAndSync(services, guildId, config, record);
  const body = `**Confession #${number}** was removed.`;
  await interaction.reply(
    ephemeralCard(
      problems.length > 0
        ? makeWarningCard("Partially Deleted", `${body} However, ${problems.join(" and ")}.`)
        : makeSuccessCard("Deleted", body),
    ),
  );
}

export const confessionsCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("confessions")
    .setDescription("Moderate anonymous confessions without revealing authors.")
    .addSubcommand((sub) =>
      sub
        .setName("ban")
        .setDescription("Ban the anonymous author of a confession.")
        .addIntegerOption((option) =>
          option
            .setName("number")
            .setDescription("Confession number")
            .setRequired(true)
            .setMinValue(1),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("unban")
        .setDescription("Unban an anonymous author by confession number or hash.")
        .addIntegerOption((option) =>
          option
            .setName("number")
            .setDescription("Confession number")
            .setRequired(false)
            .setMinValue(1),
        )
        .addStringOption((option) =>
          option
            .setName("hash")
            .setDescription("64-character author hash")
            .setMinLength(64)
            .setMaxLength(64)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Delete a confession and its thread.")
        .addIntegerOption((option) =>
          option
            .setName("number")
            .setDescription("Confession number")
            .setRequired(true)
            .setMinValue(1),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List recent confession numbers."),
    ),
  guildOnly: true,
  requiredPermit: ModPermitNode,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) return;

    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "list") return runList(interaction, services, guildId);

    const config = await getConfig(services, guildId);
    if (subcommand === "unban") {
      return runUnban(interaction, services, guildId, config);
    }
    if (subcommand === "ban" || subcommand === "delete") {
      return runTargetAction(interaction, services, guildId, config, subcommand);
    }
  },
};
