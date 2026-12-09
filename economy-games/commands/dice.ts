import type { CommandDefinition } from "@lumi/module-kit";
import { SlashCommandBuilder } from "discord.js";
import { type DiceChoice, resolveDice, rollDice } from "../games.js";
import { diceResultCard } from "../ui.js";
import { playInstantGame } from "./instantGame.js";

export const diceCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("dice")
    .setDescription("Bet on the roll of two dice")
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
    await playInstantGame(interaction, services, {
      gameLabel: "Dice",
      betType: "dice_bet",
      payoutType: "dice_payout",
      insufficientAction: "place that bet",
      bounds: (config) => [config.diceMin, config.diceMax],
      async prepare(commandInteraction) {
        const choice = commandInteraction.options.getString(
          "choice",
          true,
        ) as DiceChoice;
        return {
          description: `Dice ${choice}`,
          play(wager) {
            const rolled = rollDice();
            const sum = rolled[0] + rolled[1];
            const payout = resolveDice(wager, choice, sum);
            return {
              payout,
              card: diceResultCard(wager, choice, rolled, payout),
            };
          },
        };
      },
    });
  },
};
