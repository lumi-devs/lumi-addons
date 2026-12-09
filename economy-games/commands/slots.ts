import type { CommandDefinition } from "@lumi/module-kit";
import { SlashCommandBuilder } from "discord.js";
import { resolveSlots, spinSlots } from "../games.js";
import { slotsResultCard } from "../ui.js";
import { playInstantGame } from "./instantGame.js";

export const slotsCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("slots")
    .setDescription("Pull the slot machine")
    .addIntegerOption((option) =>
      option
        .setName("bet")
        .setDescription("Amount to wager")
        .setMinValue(1)
        .setRequired(true),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    await playInstantGame(interaction, services, {
      gameLabel: "Slots",
      betType: "slots_bet",
      payoutType: "slots_payout",
      insufficientAction: "spin",
      bounds: (config) => [config.slotsMin, config.slotsMax],
      async prepare() {
        return {
          description: "Slots spin",
          play(wager) {
            const reels = spinSlots();
            const payout = resolveSlots(wager, reels);
            return { payout, card: slotsResultCard(wager, reels, payout) };
          },
        };
      },
    });
  },
};
