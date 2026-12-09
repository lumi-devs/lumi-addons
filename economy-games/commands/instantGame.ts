import { type ModuleServices, requireGuildId } from "@lumi/module-kit";
import { type CardReply, ephemeralCard, makeErrorCard } from "@lumi/ui";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { getConfig, validateBet } from "../data.js";
import { economyLedger } from "../economy.js";

type GamesConfig = Awaited<ReturnType<typeof getConfig>>;

export interface InstantGameOptions {
  gameLabel: string;
  betType: string;
  payoutType: string;
  insufficientAction: string;
  bounds: (config: GamesConfig) => readonly [number, number];
  prepare?: (
    interaction: ChatInputCommandInteraction,
  ) => Promise<{ description: string; play: (wager: bigint) => { payout: bigint; card: CardReply } } | null>;
}

export async function playInstantGame(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  options: InstantGameOptions,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) {
    await interaction.reply(
      ephemeralCard(
        makeErrorCard(
          "Server Only",
          `${options.gameLabel} only works inside a server.`,
        ),
      ),
    );
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const bet = interaction.options.getInteger("bet", true);
  const config = await getConfig(services, guildId);
  const [minBet, maxBet] = options.bounds(config);
  const invalid = validateBet(bet, minBet, maxBet);
  if (invalid) {
    await interaction.editReply(makeErrorCard("Invalid Bet", invalid));
    return;
  }

  const prepared = options.prepare ? await options.prepare(interaction) : null;
  if (!prepared) return;

  const wager = BigInt(bet);
  const ledger = economyLedger(services);
  const paid = await ledger.debit(guildId, interaction.user.id, wager, {
    ledger: { type: options.betType, description: prepared.description },
  });
  if (!paid) {
    await interaction.editReply(
      makeErrorCard(
        "Insufficient Funds",
        `You need ${bet} coins to ${options.insufficientAction}.`,
      ),
    );
    return;
  }

  const { payout, card } = prepared.play(wager);
  if (payout > 0n) {
    try {
      await ledger.credit(guildId, interaction.user.id, payout, {
        ledger: { type: options.payoutType, description: prepared.description },
      });
    } catch (error) {
      services.observability.logger.warn(
        `${options.gameLabel} payout credit failed`,
        {
          guildId,
          userId: interaction.user.id,
          error,
        },
      );
      await ledger
        .refund(guildId, interaction.user.id, wager, {
          type: `${options.betType}_refund`,
          description: `${prepared.description} refund`,
        })
        .catch(() => undefined);
      await interaction.editReply(
        makeErrorCard(
          "Payout Failed",
          "Could not credit your winnings, so your bet was refunded.",
        ),
      );
      return;
    }
  }

  await interaction.editReply(card);
}
