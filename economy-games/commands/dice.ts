import { type CommandDefinition, requireGuildId } from "@lumi/module-kit";
import { ephemeralCard, makeErrorCard } from "@lumi/ui";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { getConfig, validateBet } from "../data.js";
import { economyLedger } from "../economy.js";
import { type DiceChoice, resolveDice, rollDice } from "../games.js";
import { diceResultCard } from "../ui.js";

export const diceCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("dice")
    .setDescription("Bet on the roll of two dice")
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
        .setName("choice")
        .setDescription("Over 7, under 7, or exactly 7")
        .addChoices(
          { name: "Over 7", value: "over" },
          { name: "Under 7", value: "under" },
          { name: "Exactly 7", value: "seven" },
        )
        .setRequired(true),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard("Server Only", "Dice only works inside a server."),
        ),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const bet = interaction.options.getInteger("bet", true);
    const config = await getConfig(services, guildId);
    const invalid = validateBet(bet, config.diceMin, config.diceMax);
    if (invalid) {
      await interaction.editReply(ephemeralCard(makeErrorCard("Invalid Bet", invalid)));
      return;
    }

    const choice = interaction.options.getString("choice", true) as DiceChoice;
    const wager = BigInt(bet);
    const ledger = economyLedger(services);
    const paid = await ledger.debit(guildId, interaction.user.id, wager, {
      ledger: { type: "dice_bet", description: `Dice ${choice}` },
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

    const rolled = rollDice();
    const sum = rolled[0] + rolled[1];
    const payout = resolveDice(wager, choice, sum);
    if (payout > 0n) {
      await ledger.credit(guildId, interaction.user.id, payout, {
        ledger: { type: "dice_payout", description: `Dice ${choice}` },
      });
    }

    await interaction.editReply(
      diceResultCard(wager, choice, rolled, payout),
    );
  },
};
