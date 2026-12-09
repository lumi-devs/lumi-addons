import type { CommandDefinition } from "@lumi/module-kit";
import { SlashCommandBuilder } from "discord.js";
import { type CoinSide, flipCoin, resolveCoinflip } from "../games.js";
import { coinflipResultCard } from "../ui.js";
import { playInstantGame } from "./instantGame.js";

export const coinflipCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("coinflip")
    .setDescription("Bet on a coin flip")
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
    await playInstantGame(interaction, services, {
      gameLabel: "Coinflip",
      betType: "coinflip_bet",
      payoutType: "coinflip_payout",
      insufficientAction: "place that bet",
      bounds: (config) => [config.coinflipMin, config.coinflipMax],
      async prepare(commandInteraction) {
        const choice = commandInteraction.options.getString(
          "side",
          true,
        ) as CoinSide;
        return {
          description: `Coinflip ${choice}`,
          play(wager) {
            const landed = flipCoin();
            const payout = resolveCoinflip(wager, choice, landed);
            return {
              payout,
              card: coinflipResultCard(wager, choice, landed, payout),
            };
          },
        };
      },
    });
  },
};
