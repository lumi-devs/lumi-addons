import {
  type CommandDefinition,
  requireGuild,
} from "@lumi/module-kit";
import {
  ephemeralCard,
  makeErrorCard,
  makeSuccessCard,
} from "@lumi/ui";
import { channelMention, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { getConfig } from "../config.js";
import { sendAlert } from "../notify.js";
import { readLastCatch, readStats } from "../stats.js";
import { statusCard, testCard } from "../ui.js";

const honeypotCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("honeypot")
    .setDescription("Inspect the honeypot and test its alert channel.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sub) =>
      sub
        .setName("status")
        .setDescription("Show the honeypot configuration and catch counters."),
    )
    .addSubcommand((sub) =>
      sub
        .setName("test")
        .setDescription("Send a test alert to the configured alert channel."),
    ),
  guildOnly: true,
  requiresAdmin: true,
  async execute(interaction, services) {
    const guild = requireGuild(
      interaction,
      "Honeypot only works inside a server.",
    );
    const subcommand = interaction.options.getSubcommand(true);

    if (subcommand === "status") {
      const [config, stats, last] = await Promise.all([
        getConfig(services, guild.id),
        readStats(services, guild.id),
        readLastCatch(services, guild.id),
      ]);
      await interaction.reply(ephemeralCard(statusCard(config, stats, last)));
      return;
    }

    const config = await getConfig(services, guild.id);
    if (!config.logChannelId) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard(
            "No Alert Channel",
            "Set an alert channel in `/lumi` → **Modules** → **Honeypot** first.",
          ),
        ),
      );
      return;
    }
    const sent = await sendAlert(services, config, testCard(config));
    await interaction.reply(
      ephemeralCard(
        sent
          ? makeSuccessCard(
              "Test Sent",
              `A test alert was posted in ${channelMention(config.logChannelId)}.`,
            )
          : makeErrorCard(
              "Could Not Post",
              "I can't send messages in the configured alert channel. Check View Channel and Send Messages.",
            ),
      ),
    );
  },
};

export default honeypotCommand;
