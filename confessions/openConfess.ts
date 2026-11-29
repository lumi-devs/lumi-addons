import { ephemeralCard, makeErrorCard, makeWarningCard } from "@lumi/ui";
import type { ButtonInteraction, ChatInputCommandInteraction } from "discord.js";
import type { ModuleServices } from "@lumi/module-kit";
import { getConfig } from "./config.js";
import { authorHashFor, isBanned, onCooldown } from "./data.js";
import { requireEnabledGuild } from "./listeners/helpers.js";
import { buildConfessModal } from "./ui.js";

type ModalSource = ButtonInteraction | ChatInputCommandInteraction;

export async function openConfessModal(
  interaction: ModalSource,
  services: ModuleServices,
): Promise<void> {
  const guildId = await requireEnabledGuild(interaction, services);
  if (!guildId) return;

  const config = await getConfig(services, guildId);
  if (!config.confessionChannelId) {
    await interaction.reply(
      ephemeralCard(
        makeWarningCard(
          "Not Configured",
          "An administrator needs to choose a confession channel first.",
        ),
      ),
    );
    return;
  }

  const [channel, authorHash] = await Promise.all([
    services.client.channels
      .fetch(config.confessionChannelId)
      .catch(() => null),
    authorHashFor(services, guildId, interaction.user.id),
  ]);
  if (!channel?.isSendable()) {
    await interaction.reply(
      ephemeralCard(
        makeErrorCard(
          "Channel Unavailable",
          "The confession channel is missing or I cannot send messages there.",
        ),
      ),
    );
    return;
  }

  const [banned, cooling] = await Promise.all([
    isBanned(services, guildId, authorHash),
    onCooldown(services, guildId, authorHash),
  ]);
  if (banned) {
    await interaction.reply(
      ephemeralCard(
        makeErrorCard(
          "Blocked",
          "You can no longer submit confessions in this server.",
        ),
      ),
    );
    return;
  }
  if (cooling) {
    await interaction.reply(
      ephemeralCard(
        makeWarningCard(
          "Slow Down",
          `Please wait before your next confession (cooldown: ${config.cooldownMinutes} minute${config.cooldownMinutes === 1 ? "" : "s"}).`,
        ),
      ),
    );
    return;
  }

  await interaction.showModal(buildConfessModal(config.allowImages));
}
