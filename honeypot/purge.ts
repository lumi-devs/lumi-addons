import { type ModuleServices, mapWithConcurrency } from "@lumi/module-kit";
import {
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  PermissionFlagsBits,
} from "discord.js";
import {
  BulkDeleteMaxAgeMs,
  MaxBanDeleteSeconds,
  MaxPurgeChannels,
  PurgeConcurrency,
  PurgeMaxMessages,
  PurgePageSize,
} from "./constants.js";

const PurgePermissions = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.ManageMessages,
];

export interface PurgeResult {
  deleted: number;
  channels: number;
}

/** Discord's ban endpoint accepts at most seven days of history. */
export function banDeleteSeconds(purgeMinutes: number): number {
  return Math.min(Math.max(purgeMinutes, 0) * 60, MaxBanDeleteSeconds);
}

/**
 * Best-effort guild-wide purge of a member's recent messages. Used for actions
 * that do not delete history on their own (timeout, kick) and for cleanup after
 * the trigger. Channels the bot cannot read or delete in are skipped.
 */
export async function purgeMemberMessages(
  services: ModuleServices,
  guild: Guild,
  userId: string,
  windowMs: number,
): Promise<PurgeResult> {
  if (windowMs <= 0) return { deleted: 0, channels: 0 };

  const cutoff = Date.now() - Math.min(windowMs, BulkDeleteMaxAgeMs);
  const me =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) return { deleted: 0, channels: 0 };
  const channels: GuildTextBasedChannel[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (channels.length >= MaxPurgeChannels) break;
    if (!channel.isTextBased()) continue;
    if (!channel.permissionsFor(me)?.has(PurgePermissions)) continue;
    channels.push(channel as GuildTextBasedChannel);
  }

  let deleted = 0;
  let touched = 0;
  await mapWithConcurrency(channels, PurgeConcurrency, async (channel) => {
    const found = await collectRecentMessages(channel, userId, cutoff);
    if (found.length === 0) return;
    touched++;
    deleted += await deleteFoundMessages(channel, found).catch((error) => {
      services.observability.logger.warn("honeypot purge failed", {
        guildId: guild.id,
        channelId: channel.id,
        error,
      });
      return 0;
    });
  });

  return { deleted, channels: touched };
}

async function collectRecentMessages(
  channel: GuildTextBasedChannel,
  userId: string,
  cutoff: number,
): Promise<Message[]> {
  const found: Message[] = [];
  let before: string | undefined;
  let scanned = 0;

  while (scanned < PurgeMaxMessages) {
    const batch = await channel.messages
      .fetch({
        limit: PurgePageSize,
        ...(before === undefined ? {} : { before }),
      })
      .catch(() => null);
    if (!batch || batch.size === 0) break;

    let oldest: Message | undefined;
    for (const message of batch.values()) {
      oldest = message;
      scanned++;
      if (message.author.id !== userId) continue;
      if (message.createdTimestamp < cutoff) continue;
      found.push(message);
    }

    if (!oldest || oldest.createdTimestamp < cutoff) break;
    before = oldest.id;
  }

  return found;
}

async function deleteFoundMessages(
  channel: GuildTextBasedChannel,
  found: readonly Message[],
): Promise<number> {
  if (found.length === 1) {
    const single = found[0];
    if (!single) return 0;
    return single.delete().then(
      () => 1,
      () => 0,
    );
  }
  const removed = await channel.bulkDelete([...found], true);
  return removed.size;
}
