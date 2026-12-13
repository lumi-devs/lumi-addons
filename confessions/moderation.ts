import type { ModuleServices } from "@lumi/module-kit";
import { cardCreateOptions, makeInfoCard } from "@lumi/ui";
import { setConfessButton } from "./cards.js";
import type { Config } from "./config.js";
import {
  type ConfessionRecord,
  deleteConfessionRecords,
  deleteReplyRecord,
  getLatestConfession,
  type ReplyRecord,
} from "./data.js";

export async function logModeration(
  services: ModuleServices,
  config: Config,
  number: number,
  action: string,
): Promise<void> {
  if (!config.logChannelId) return;
  const channel = await services.client.channels
    .fetch(config.logChannelId)
    .catch(() => null);
  if (!channel?.isSendable()) return;
  await channel
    .send(
      cardCreateOptions(
        makeInfoCard("Confession Moderation", [
          `**Confession #${number}** — ${action}`,
        ]),
      ),
    )
    .catch(() => undefined);
}

export async function removeConfessionDiscordContent(
  services: ModuleServices,
  record: ConfessionRecord,
): Promise<string[]> {
  const problems: string[] = [];
  const { index } = record;

  if (index.threadId) {
    const thread = await services.client.channels
      .fetch(index.threadId)
      .catch(() => null);
    if (thread?.isThread()) {
      try {
        await thread.delete();
      } catch {
        problems.push("its thread could not be deleted");
      }
    }
  }

  const channel = await services.client.channels
    .fetch(index.channelId)
    .catch(() => null);
  if (channel?.isTextBased() && "messages" in channel) {
    const message = await channel.messages
      .fetch(index.messageId)
      .catch(() => null);
    if (message) {
      try {
        await message.delete();
      } catch {
        problems.push("its message could not be deleted");
      }
    }
  }

  return problems;
}

export async function removeReplyDiscordMessage(
  services: ModuleServices,
  channelId: string,
  messageId: string,
): Promise<string[]> {
  const problems: string[] = [];
  const channel = await services.client.channels
    .fetch(channelId)
    .catch(() => null);
  if (channel?.isTextBased() && "messages" in channel) {
    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (message) {
      try {
        await message.delete();
      } catch {
        problems.push("its message could not be deleted");
      }
    }
  }
  return problems;
}

export async function deleteConfessionAndSync(
  services: ModuleServices,
  guildId: string,
  config: Config,
  record: ConfessionRecord,
  options: { skipLog?: boolean; actionLabel?: string } = {},
): Promise<string[]> {
  const { number } = record.meta;
  const problems = await removeConfessionDiscordContent(services, record);
  await deleteConfessionRecords(
    services,
    guildId,
    number,
    record.index.messageId,
  );

  const newest = await getLatestConfession(services, guildId).catch(() => null);
  if (newest) {
    await setConfessButton(
      services,
      guildId,
      newest.number,
      true,
      config.reportChannelId !== null,
    );
  }

  if (!options.skipLog) {
    await logModeration(
      services,
      config,
      number,
      options.actionLabel ?? "deleted",
    );
  }

  return problems;
}

export async function deleteReplyAndLog(
  services: ModuleServices,
  guildId: string,
  config: Config,
  reply: ReplyRecord,
  options: { skipLog?: boolean; actionLabel?: string } = {},
): Promise<string[]> {
  const problems = await removeReplyDiscordMessage(
    services,
    reply.channelId,
    reply.messageId,
  );
  await deleteReplyRecord(services, guildId, reply.number, reply.messageId);

  if (!options.skipLog) {
    await logModeration(
      services,
      config,
      reply.number,
      options.actionLabel ?? "reply deleted",
    );
  }

  return problems;
}
