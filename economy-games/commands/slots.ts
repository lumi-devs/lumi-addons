import { type CommandDefinition, requireGuildId } from "@lumi/module-kit";
import { ephemeralCard, makeErrorCard } from "@lumi/ui";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { getConfig, validateBet } from "../data.js";
import { economyLedger } from "../economy.js";
import { resolveSlots, spinSlots } from "../games.js";
import { slotsResultCard } from "../ui.js";

export const slotsCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("slots")
    .setDescription("Pull the slot machine")
    .setDMPermission(false)
    .addIntegerOption((option) =>
      option
        .setName("bet")
        .setDescription("Amount to wager")
        .setMinValue(1)
        .setRequired(true),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard("Server Only", "Slots only works inside a server."),
        ),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const bet = interaction.options.getInteger("bet", true);
    const config = await getConfig(services, guildId);
    const invalid = validateBet(bet, config.slotsMin, config.slotsMax);
    if (invalid) {
      await interaction.editReply(ephemeralCard(makeErrorCard("Invalid Bet", invalid)));
      return;
    }

    const wager = BigInt(bet);
    const ledger = economyLedger(services);
    const paid = await ledger.debit(guildId, interaction.user.id, wager, {
      ledger: { type: "slots_bet", description: "Slots spin" },
    });
    if (!paid) {
      await interaction.editReply(
        ephemeralCard(
          makeErrorCard(
            "Insufficient Funds",
            `You need ${bet} coins to spin.`,
          ),
        ),
      );
      return;
    }

    const reels = spinSlots();
    const payout = resolveSlots(wager, reels);
    if (payout > 0n) {
      await ledger.credit(guildId, interaction.user.id, payout, {
        ledger: { type: "slots_payout", description: "Slots win" },
      });
    }

    await interaction.editReply(slotsResultCard(wager, reels, payout));
  },
};
