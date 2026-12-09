import { type CommandDefinition, requireGuildId } from "@lumi/module-kit";
import { ephemeralCard, makeErrorCard, makeWarningCard } from "@lumi/ui";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { getConfig, ModuleName, readStats } from "../data.js";
import { collectOccupancy, reconcileGuild } from "../lounge.js";
import { statsCard } from "../ui.js";

export const loungeCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("lounge")
    .setDescription("Inspect auto-scaling voice lounges")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("stats")
        .setDescription("Show per-base occupancy and lifetime lounge stats"),
    ),
  requiredPermit: "mod.*",
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard(
            "Server Only",
            "Lounge stats are only available inside a server.",
          ),
        ),
      );
      return;
    }

    if (!services.modules.isEnabled(guildId, ModuleName)) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard(
            "Module Disabled",
            "Multi Lounge is disabled on this server.",
          ),
        ),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const config = await getConfig(services, guildId);
    if (!config) {
      await interaction.editReply(
        makeErrorCard(
          "Config Unavailable",
          "I couldn't read the lounge settings right now. Try again in a moment.",
        ),
      );
      return;
    }
    if (config.baseChannelIds.length === 0) {
      await interaction.editReply(
        makeWarningCard(
          "Not Configured",
          "Add one or more base voice channels in the module settings first.",
        ),
      );
      return;
    }

    await reconcileGuild(services, guildId);
    const [occupancy, stats] = await Promise.all([
      collectOccupancy(services, guildId, config.baseChannelIds),
      readStats(services, guildId),
    ]);

    await interaction.editReply(
      statsCard(config, occupancy, stats, interaction.user?.id ?? "0"),
    );
  },
};
