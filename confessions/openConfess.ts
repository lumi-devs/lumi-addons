import { type ModuleServices, requireGuildId } from "@lumi/module-kit";
import { makeErrorCard, makeWarningCard } from "@lumi/ui";
import type { ButtonInteraction, ChatInputCommandInteraction } from "discord.js";
import { getConfig } from "./config.js";
import { authorHashFor } from "./crypto.js";
import { isBanned, onCooldown } from "./data.js";
import { replyEphemeral, showModal } from "./listeners/helpers.js";
import { buildConfessModal } from "./ui.js";

type ModalSource = ButtonInteraction | ChatInputCommandInteraction;

export async function openConfessModal(
  interaction: ModalSource,
  services: ModuleServices,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  if (!guildId) return;

  const [config, authorHash] = await Promise.all([
    getConfig(services, guildId),
    authorHashFor(services, guildId, interaction.user.id),
  ]);
  if (!config.confessionChannelId) {
    await replyEphemeral(
      interaction,
      makeWarningCard(
        "Not Configured",
        "An administrator needs to choose a confession channel first.",
      ),
    );
    return;
  }

  const [channel, banned, cooling] = await Promise.all([
    services.client.channels
      .fetch(config.confessionChannelId)
      .catch(() => null),
    isBanned(services, guildId, authorHash),
    onCooldown(services, guildId, authorHash),
  ]);
  if (!channel?.isSendable()) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Channel Unavailable",
        "The confession channel is missing or I cannot send messages there.",
      ),
    );
    return;
  }
  if (banned) {
    await replyEphemeral(
      interaction,
      makeErrorCard(
        "Blocked",
        "You can no longer submit confessions in this server.",
      ),
    );
    return;
  }
  if (cooling) {
    await replyEphemeral(
      interaction,
      makeWarningCard(
        "Slow Down",
        `Please wait before your next confession (cooldown: ${config.cooldownMinutes} minute${config.cooldownMinutes === 1 ? "" : "s"}).`,
      ),
    );
    return;
  }

  await showModal(interaction, services, buildConfessModal(config.allowImages));
}
