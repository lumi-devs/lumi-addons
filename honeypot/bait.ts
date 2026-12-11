import {
  type ModuleServices,
  mapWithConcurrency,
  type TaskDefinition,
  withKeyLock,
} from "@lumi/module-kit";
import {
  type CardReply,
  cardCreateOptions,
  cardMessage,
  makeWarningCard,
} from "@lumi/ui";
import {
  ChannelType,
  type Guild,
  type Message,
  type NewsChannel,
  type TextChannel,
} from "discord.js";
import { z } from "zod";
import { getConfig, type HoneypotConfig } from "./config.js";
import {
  BaitAuditCron,
  BaitCountPlaceholder,
  BaitKeyPrefix,
  ModuleName,
} from "./constants.js";
import { readStats } from "./stats.js";

const BaitRecordSchema = z.object({
  messageId: z.string().min(1),
  at: z.number().finite(),
  text: z.string().optional(),
});

export type BaitRecord = z.infer<typeof BaitRecordSchema>;

type BaitChannel = TextChannel | NewsChannel;

function baitKey(channelId: string): string {
  return `${BaitKeyPrefix}${channelId}`;
}

function lockKey(guildId: string, channelId: string): string {
  return `honeypot:bait:${guildId}:${channelId}`;
}

export function renderBait(config: HoneypotConfig, caught: number): string {
  return config.baitMessage.replaceAll(
    BaitCountPlaceholder,
    caught.toLocaleString("en-US"),
  );
}

/**
 * The bait is a Components V2 card so it cannot be mistaken for a plain
 * message. The configured text stays the body, with no added title.
 */
export function baitCard(content: string): CardReply {
  return makeWarningCard("", content);
}

export async function readBait(
  services: ModuleServices,
  guildId: string,
  channelId: string,
): Promise<BaitRecord | null> {
  const stored = await services.data.guild(guildId).get<unknown>(
    baitKey(channelId),
  );
  const parsed = BaitRecordSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

async function writeBait(
  services: ModuleServices,
  guildId: string,
  channelId: string,
  messageId: string,
  text: string,
): Promise<void> {
  await services.data
    .guild(guildId)
    .set(baitKey(channelId), { messageId, at: Date.now(), text });
}

export async function clearBait(
  services: ModuleServices,
  guildId: string,
  channelId: string,
): Promise<void> {
  await services.data.guild(guildId).delete(baitKey(channelId));
}

function baitChannel(channel: unknown): BaitChannel | null {
  if (typeof channel !== "object" || channel === null) return null;
  const candidate = channel as {
    type?: ChannelType;
    isSendable?: () => boolean;
  };
  if (
    candidate.type !== ChannelType.GuildText &&
    candidate.type !== ChannelType.GuildAnnouncement
  ) {
    return null;
  }
  if (
    typeof candidate.isSendable !== "function" ||
    !candidate.isSendable()
  ) {
    return null;
  }
  return channel as BaitChannel;
}

async function fetchBaitChannel(
  services: ModuleServices,
  channelId: string,
): Promise<BaitChannel | null> {
  const channel = await services.client.channels
    .fetch(channelId)
    .catch(() => null);
  return baitChannel(channel);
}

export async function ensureBaitForChannel(
  services: ModuleServices,
  guildId: string,
  channelId: string,
  content: string,
): Promise<void> {
  await withKeyLock(services, lockKey(guildId, channelId), async () => {
    const channel = await fetchBaitChannel(services, channelId);
    if (!channel) return;

    const record = await readBait(services, guildId, channelId);
    if (record) {
      const existing = await channel.messages
        .fetch(record.messageId)
        .catch(() => null);
      if (existing) {
        if (record.text === content) return;
        const edited = await existing
          .edit(cardMessage(baitCard(content)))
          .then(() => true, () => false);
        if (edited) {
          await writeBait(
            services,
            guildId,
            channelId,
            existing.id,
            content,
          );
          return;
        }
        await existing.delete().catch(() => undefined);
      }
    }

    const sent = await channel
      .send(cardCreateOptions(baitCard(content)))
      .catch(() => null);
    if (sent) {
      await writeBait(services, guildId, channelId, sent.id, content);
    }
  });
}

async function removeStaleBait(
  services: ModuleServices,
  guildId: string,
  activeChannelIds: readonly string[],
): Promise<void> {
  const active = new Set(activeChannelIds);
  const page = await services.data
    .guild(guildId)
    .list<unknown>({ prefix: BaitKeyPrefix });
  for (const row of page.rows) {
    const channelId = row.key.slice(BaitKeyPrefix.length);
    if (active.has(channelId)) continue;
    const parsed = BaitRecordSchema.safeParse(row.value);
    if (parsed.success) {
      const channel = await fetchBaitChannel(services, channelId);
      if (channel) {
        await channel.messages
          .delete(parsed.data.messageId)
          .catch(() => undefined);
      }
    }
    await clearBait(services, guildId, channelId);
  }
}

export async function ensureBaitForGuild(
  services: ModuleServices,
  guild: Guild,
  config: HoneypotConfig,
): Promise<void> {
  const stats = await readStats(services, guild.id);
  const content = renderBait(config, stats.caught);
  await mapWithConcurrency(config.channelIds, 3, (channelId) =>
    ensureBaitForChannel(services, guild.id, channelId, content).catch(
      (error) => {
        services.observability.logger.warn("honeypot bait refresh failed", {
          guildId: guild.id,
          channelId,
          error,
        });
      },
    ),
  );
  await removeStaleBait(services, guild.id, config.channelIds);
}

/**
 * Refresh the bait in one trap channel after a catch so the live counter in the
 * message stays accurate. Failures are logged and never block moderation.
 */
export async function refreshBaitForChannel(
  services: ModuleServices,
  guildId: string,
  channelId: string,
  config: HoneypotConfig,
): Promise<void> {
  if (!config.channelIds.includes(channelId)) return;
  const stats = await readStats(services, guildId);
  await ensureBaitForChannel(
    services,
    guildId,
    channelId,
    renderBait(config, stats.caught),
  ).catch((error) => {
    services.observability.logger.warn("honeypot bait counter refresh failed", {
      guildId,
      channelId,
      error,
    });
  });
}

export async function ensureBaitForAllGuilds(
  services: ModuleServices,
): Promise<void> {
  for (const guild of services.client.guilds.cache.values()) {
    if (!services.modules.isEnabled(guild.id, ModuleName)) continue;
    try {
      const config = await getConfig(services, guild.id);
      await ensureBaitForGuild(services, guild, config);
    } catch (error) {
      services.observability.logger.warn("honeypot bait audit aborted", {
        guildId: guild.id,
        error,
      });
    }
  }
}

export const baitAuditTask: TaskDefinition = {
  name: "bait-audit",
  cron: BaitAuditCron,
  handler: ensureBaitForAllGuilds,
};

export async function repostDeletedBait(
  services: ModuleServices,
  message: Message,
  config: HoneypotConfig,
): Promise<void> {
  if (!message.inGuild()) return;
  if (!config.channelIds.includes(message.channelId)) return;

  const record = await readBait(services, message.guildId, message.channelId);
  const botId = services.client.user?.id;
  const fromRecord = record?.messageId === message.id;
  const fromBot =
    record === null && botId !== undefined && message.author?.id === botId;
  if (!fromRecord && !fromBot) return;

  const stats = await readStats(services, message.guildId);
  const content = renderBait(config, stats.caught);

  await clearBait(services, message.guildId, message.channelId);
  await ensureBaitForChannel(
    services,
    message.guildId,
    message.channelId,
    content,
  );
}
