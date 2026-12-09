import type { CommandDefinition } from "@lumi/module-kit";
import { makeErrorCard } from "@lumi/ui";
import { SlashCommandBuilder } from "discord.js";
import {
  parseRouletteChoice,
  resolveRoulette,
  spinRoulette,
} from "../data.js";
import { rouletteHelpCard, rouletteResultCard } from "../ui.js";
import { playInstantGame } from "./instantGame.js";

export const rouletteCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("roulette")
    .setDescription("Spin the single-zero roulette wheel")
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
        .setDescription("red, black, odd, even, low, high, green, or 0-36")
        .setRequired(false),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    await playInstantGame(interaction, services, {
      gameLabel: "Roulette",
      betType: "roulette_bet",
      payoutType: "roulette_payout",
      insufficientAction: "place that bet",
      bounds: (config) => [config.rouletteMin, config.rouletteMax],
      async prepare(commandInteraction) {
        const rawChoice = commandInteraction.options.getString("choice");
        if (!rawChoice) {
          await commandInteraction.editReply(rouletteHelpCard());
          return null;
        }
        const choice = parseRouletteChoice(rawChoice);
        if (!choice) {
          await commandInteraction.editReply(
            makeErrorCard(
              "Invalid Choice",
              "Choose red, black, odd, even, low, high, green, or an exact number from 0 to 36.",
            ),
          );
          return null;
        }
        return {
          description: `Roulette ${choice.label}`,
          play(wager) {
            const landed = spinRoulette();
            const result = resolveRoulette(wager, choice, landed);
            return {
              payout: result.payout,
              card: rouletteResultCard(wager, choice, landed, result.payout),
            };
          },
        };
      },
    });
  },
};
