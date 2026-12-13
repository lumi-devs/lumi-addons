import { type ModuleServices, requireGuildId } from "@lumi/module-kit";
import {
  type CardReply,
  cardMessage,
  ephemeralCard,
  makeSuccessCard,
  makeWarningCard,
} from "@lumi/ui";
import { type ButtonInteraction, ComponentType } from "discord.js";
import { getConfig } from "../../config.js";
import {
  banAuthor,
  getConfession,
  getReply,
  isBanned,
  unbanAuthor,
} from "../../data.js";
import {
  deleteConfessionAndSync,
  deleteReplyAndLog,
  logModeration,
} from "../../moderation.js";
import {
  type ModCardUpdate,
  parseModBanCustomId,
  parseModDeleteCustomId,
  updateModCardContainer,
} from "../../modUi.js";
import { replyEphemeral } from "../helpers.js";

function cardContainer(interaction: ButtonInteraction) {
  const first = interaction.message.components[0];
  return first && first.type === ComponentType.Container ? first : null;
}

const feedbackCard = (warning: boolean, title: string, body: string): CardReply =>
  warning ? makeWarningCard(title, body) : makeSuccessCard(title, body);

async function applyCardUpdate(
  interaction: ButtonInteraction,
  update: ModCardUpdate,
  feedback: CardReply,
): Promise<void> {
  const container = cardContainer(interaction);
  if (!container) {
    await replyEphemeral(interaction, feedback);
    return;
  }
  const payload = cardMessage(updateModCardContainer(container, update));
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(payload).catch(() => undefined);
    await interaction.followUp(ephemeralCard(feedback)).catch(() => undefined);
  } else {
    await interaction.update(payload);
    await interaction.followUp(ephemeralCard(feedback)).catch(() => undefined);
  }
}

export async function handleModBanToggle(
  interaction: ButtonInteraction,
  services: ModuleServices,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  const parsed = guildId ? parseModBanCustomId(interaction.customId) : null;
  if (!guildId || !parsed) return;

  const config = await getConfig(services, guildId);
  const shouldBan = parsed.action === "ban";
  const skipLog = !config.logChannelId || interaction.channelId === config.logChannelId;

  let warning = false;
  let title: string;
  let body: string;

  if (shouldBan) {
    const already = await isBanned(services, guildId, parsed.authorHash);
    if (already) {
      warning = true;
      title = "Already Banned";
      body = "That anonymous author is already banned.";
    } else {
      await banAuthor(services, guildId, parsed.authorHash, parsed.number);
      if (!skipLog) await logModeration(services, config, parsed.number, "author banned");
      title = "Author Banned";
      body =
        parsed.number > 0
          ? `The author from **Confession #${parsed.number}** can no longer submit confessions or replies.`
          : "That anonymous author can no longer submit confessions or replies.";
    }
  } else {
    const removed = await unbanAuthor(services, guildId, parsed.authorHash);
    if (removed === 0) {
      warning = true;
      title = "Not Banned";
      body = "That anonymous author was not banned.";
    } else {
      if (!skipLog) await logModeration(services, config, parsed.number, "author unbanned");
      title = "Author Unbanned";
      body = "The anonymous author can participate again.";
    }
  }

  await applyCardUpdate(
    interaction,
    {
      banned: shouldBan,
      statusNote: `Author ${shouldBan ? "banned" : "unbanned"} · updated by <@${interaction.user.id}>`,
    },
    feedbackCard(warning, title, body),
  );
}

export async function handleModDeleteButton(
  interaction: ButtonInteraction,
  services: ModuleServices,
): Promise<void> {
  const guildId = requireGuildId(interaction.guildId);
  const parsed = guildId ? parseModDeleteCustomId(interaction.customId) : null;
  if (!guildId || !parsed) return;

  await interaction.deferUpdate();
  const config = await getConfig(services, guildId);
  const skipLog = Boolean(config.logChannelId) && interaction.channelId === config.logChannelId;

  if (parsed.kind === "confession") {
    const record = await getConfession(services, guildId, parsed.number);
    if (!record) {
      await applyCardUpdate(
        interaction,
        { deleted: true, statusNote: `Already deleted · checked by <@${interaction.user.id}>` },
        makeWarningCard("Already Deleted", `Confession #${parsed.number} no longer exists in this server.`),
      );
      return;
    }
    const problems = await deleteConfessionAndSync(services, guildId, config, record, { skipLog });
    const body = `**Confession #${parsed.number}** was removed.`;
    await applyCardUpdate(
      interaction,
      { deleted: true, statusNote: `Confession deleted by <@${interaction.user.id}>` },
      problems.length > 0
        ? makeWarningCard("Partially Deleted", `${body} However, ${problems.join(" and ")}.`)
        : makeSuccessCard("Deleted", body),
    );
    return;
  }

  const reply = await getReply(services, guildId, parsed.number, parsed.messageId);
  if (!reply) {
    await applyCardUpdate(
      interaction,
      { deleted: true, statusNote: `Already deleted · checked by <@${interaction.user.id}>` },
      makeWarningCard("Already Deleted", "That reply no longer exists in this server."),
    );
    return;
  }
  const problems = await deleteReplyAndLog(services, guildId, config, reply, { skipLog });
  const body = `The reply on **Confession #${parsed.number}** was removed.`;
  await applyCardUpdate(
    interaction,
    { deleted: true, statusNote: `Reply deleted by <@${interaction.user.id}>` },
    problems.length > 0
      ? makeWarningCard("Partially Deleted", `${body} However, ${problems.join(" and ")}.`)
      : makeSuccessCard("Reply Deleted", body),
  );
}
