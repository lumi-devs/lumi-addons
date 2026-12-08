import { type CommandDefinition, requireGuildId } from "@lumi/module-kit";
import { ephemeralCard, makeErrorCard } from "@lumi/ui";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { getConfig, validateBet } from "../data.js";
import { economyLedger } from "../economy.js";
import { type CoinSide, flipCoin, resolveCoinflip } from "../games.js";
import { coinflipResultCard } from "../ui.js";

export const coinflipCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("coinflip")
    .setDescription("Bet on a coin flip")
    .setDMPermission(false)
    .addIntegerOption((option) =>
      option
        .setName("bet")
        .setDescription("Amount to wager")
        .setMinValue(1)
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("side")
        .setDescription("Heads or tails")
        .addChoices(
          { name: "Heads", value: "heads" },
          { name: "Tails", value: "tails" },
        )
        .setRequired(true),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard("Server Only", "Coinflip only works inside a server."),
        ),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const bet = interaction.options.getInteger("bet", true);
    const config = await getConfig(services, guildId);
    const invalid = validateBet(bet, config.coinflipMin, config.coinflipMax);
    if (invalid) {
      await interaction.editReply(ephemeralCard(makeErrorCard("Invalid Bet", invalid)));
      return;
    }

    const choice = interaction.options.getString("side", true) as CoinSide;
    const wager = BigInt(bet);
    const ledger = economyLedger(services);
    const paid = await ledger.debit(guildId, interaction.user.id, wager, {
      ledger: { type: "coinflip_bet", description: `Coinflip ${choice}` },
    });
    if (!paid) {
      await interaction.editReply(
        ephemeralCard(
          makeErrorCard(
            "Insufficient Funds",
            `You need ${bet} coins to place that bet.`,
          ),
        ),
      );
      return;
    }

    const landed = flipCoin();
    const payout = resolveCoinflip(wager, choice, landed);
    if (payout > 0n) {
      await ledger.credit(guildId, interaction.user.id, payout, {
        ledger: { type: "coinflip_payout", description: `Coinflip ${choice}` },
      });
    }

    await interaction.editReply(coinflipResultCard(wager, choice, landed, payout));
  },
};
