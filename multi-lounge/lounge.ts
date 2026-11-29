import { type ModuleServices, withKeyLock } from "@lumi/module-kit";
import {
  ChannelType,
  DiscordAPIError,
  type Guild,
  type GuildMember,
  type OverwriteData,
  type VoiceChannel,
  type VoiceState,
} from "discord.js";
import {
  allBusy,
  claimCreationCooldown,
  type Config,
  type ExtraLounge,
  getConfig,
  type LoungeStats,
  listGroups,
  loungeName,
  type ManagedGroup,
  nextFreeNumber,
  readStats,
  releaseCreationCooldown,
  removeGroup,
  writeGroup,
  writeStats,
} from "./data.js";

export interface ExtraOccupancy {
  channelId: string;
  number: number;
  count: number;
}

export interface BaseOccupancy {
  baseId: string;
  baseExists: boolean;
  baseCount: number;
  extras: ExtraOccupancy[];
}

async function resolveGuild(
  services: ModuleServices,
  guildId: string,
): Promise<Guild | null> {
  return (
    services.client.guilds.cache.get(guildId) ??
    (await services.client.guilds.fetch(guildId).catch(() => null))
  );
}

async function resolveVoiceChannel(
  guild: Guild,
  channelId: string,
): Promise<VoiceChannel | null> {
  const cached = guild.channels.cache.get(channelId);
  if (cached) {
    return cached.type === ChannelType.GuildVoice ? cached : null;
  }
  try {
    const channel = await guild.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) return null;
    return channel;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === 10003) return null;
    throw error;
  }
}

function overwriteSnapshots(base: VoiceChannel): OverwriteData[] {
  return base.permissionOverwrites.cache.map((overwrite) => ({
    id: overwrite.id,
    type: overwrite.type,
    allow: overwrite.allow,
    deny: overwrite.deny,
  }));
}

async function loadGroupsByBase(
  services: ModuleServices,
  guildId: string,
): Promise<Map<string, ManagedGroup>> {
  const groups = await listGroups(services, guildId);
  return new Map(groups.map((group) => [group.baseId, group]));
}

async function saveGroupExtras(
  services: ModuleServices,
  guildId: string,
  groupsByBase: Map<string, ManagedGroup>,
  baseId: string,
  extras: ExtraLounge[],
): Promise<void> {
  if (extras.length === 0) {
    await removeGroup(services, guildId, baseId);
    groupsByBase.delete(baseId);
    return;
  }
  const group: ManagedGroup = { baseId, extras };
  await writeGroup(services, guildId, group);
  groupsByBase.set(baseId, group);
}

async function flushStatsIfChanged(
  services: ModuleServices,
  guildId: string,
  initial: LoungeStats,
  current: LoungeStats,
): Promise<void> {
  if (
    current.creations !== initial.creations ||
    current.deletions !== initial.deletions ||
    current.peakUsers !== initial.peakUsers
  ) {
    await writeStats(services, guildId, current);
  }
}

async function createLounge(
  guild: Guild,
  base: VoiceChannel,
  number: number,
  template: string,
): Promise<ExtraLounge | null> {
  const overwrites = overwriteSnapshots(base);
  const created = await guild.channels
    .create({
      name: loungeName(template, number).slice(0, 100),
      type: ChannelType.GuildVoice,
      ...(base.parentId ? { parent: base.parentId } : {}),
      bitrate: base.bitrate,
      userLimit: base.userLimit,
      ...(base.rtcRegion ? { rtcRegion: base.rtcRegion } : {}),
      ...(overwrites.length > 0 ? { permissionOverwrites: overwrites } : {}),
      reason: "Multi Lounge: auto-scaled lounge",
    })
    .catch(() => null);
  if (!created) return null;
  return { channelId: created.id, number };
}

async function deleteEmptyExtra(
  services: ModuleServices,
  guild: Guild,
  baseId: string,
  groupsByBase: Map<string, ManagedGroup>,
  extras: ExtraLounge[],
  stats: LoungeStats,
  channelId: string,
): Promise<ExtraLounge[]> {
  const channel = await resolveVoiceChannel(guild, channelId);
  if (channel) {
    if (channel.members.size > 0) return extras;
    const deleted = await channel
      .delete("Multi Lounge: empty lounge")
      .then(() => true)
      .catch(() => false);
    if (!deleted) return extras;
  } else {
    services.observability.logger.debug(
      "multi-lounge extra already deleted externally",
      {
        guildId: guild.id,
        channelId,
      },
    );
  }

  const remaining = extras.filter((extra) => extra.channelId !== channelId);
  await saveGroupExtras(services, guild.id, groupsByBase, baseId, remaining);
  stats.deletions += 1;
  return remaining;
}

async function pruneExtras(
  services: ModuleServices,
  guild: Guild,
  group: ManagedGroup,
  groupsByBase: Map<string, ManagedGroup>,
  stats: LoungeStats,
  removeEmpty: boolean,
): Promise<ExtraLounge[]> {
  const extras: ExtraLounge[] = [];
  let changed = false;

  for (const extra of group.extras) {
    const channel = await resolveVoiceChannel(guild, extra.channelId);
    if (!channel) {
      changed = true;
      stats.deletions += 1;
      continue;
    }
    if (removeEmpty && channel.members.size === 0) {
      const deleted = await channel
        .delete("Multi Lounge: empty lounge")
        .then(() => true)
        .catch(() => false);
      if (deleted) {
        changed = true;
        stats.deletions += 1;
        continue;
      }
    }
    extras.push(extra);
  }

  if (changed) {
    await saveGroupExtras(
      services,
      guild.id,
      groupsByBase,
      group.baseId,
      extras,
    );
  }
  return extras;
}

async function deleteAllExtras(
  services: ModuleServices,
  guild: Guild,
  extras: readonly ExtraLounge[],
  stats: LoungeStats,
): Promise<ExtraLounge[]> {
  const failed: ExtraLounge[] = [];
  for (const extra of extras) {
    const channel = await resolveVoiceChannel(guild, extra.channelId);
    if (channel) {
      const deleted = await channel
        .delete("Multi Lounge: base channel removed")
        .then(() => true)
        .catch((error) => {
          services.observability.logger.warn(
            "multi-lounge extra delete failed",
            {
              guildId: guild.id,
              channelId: extra.channelId,
              error,
            },
          );
          return false;
        });
      if (!deleted) {
        failed.push(extra);
        continue;
      }
    }
    stats.deletions += 1;
  }
  return failed;
}

async function cleanupMissingBase(
  services: ModuleServices,
  guild: Guild,
  baseId: string,
  groupsByBase: Map<string, ManagedGroup>,
  stats: LoungeStats,
): Promise<void> {
  const group = groupsByBase.get(baseId);
  if (!group) return;
  const failed = await deleteAllExtras(services, guild, group.extras, stats);
  await saveGroupExtras(services, guild.id, groupsByBase, baseId, failed);
}

function findBaseForExtra(
  groupsByBase: ReadonlyMap<string, ManagedGroup>,
  channelId: string,
): string | null {
  for (const group of groupsByBase.values()) {
    if (group.extras.some((extra) => extra.channelId === channelId)) {
      return group.baseId;
    }
  }
  return null;
}

async function groupSlotCounts(
  guild: Guild,
  base: VoiceChannel,
  extras: readonly ExtraLounge[],
): Promise<number[]> {
  const counts = [base.members.size];
  for (const extra of extras) {
    const channel = await resolveVoiceChannel(guild, extra.channelId);
    counts.push(channel?.members.size ?? 0);
  }
  return counts;
}

async function updatePeak(
  guild: Guild,
  config: Config,
  groupsByBase: ReadonlyMap<string, ManagedGroup>,
  stats: LoungeStats,
): Promise<void> {
  let total = 0;
  for (const baseId of config.baseChannelIds) {
    const base = await resolveVoiceChannel(guild, baseId);
    if (!base) continue;
    total += base.members.size;
    const group = groupsByBase.get(baseId);
    if (!group) continue;
    for (const extra of group.extras) {
      const channel = await resolveVoiceChannel(guild, extra.channelId);
      total += channel?.members.size ?? 0;
    }
  }
  if (total > stats.peakUsers) {
    stats.peakUsers = total;
  }
}

async function handleDeparture(
  services: ModuleServices,
  guild: Guild,
  config: Config,
  groupsByBase: Map<string, ManagedGroup>,
  stats: LoungeStats,
  channelId: string,
): Promise<void> {
  if (config.baseChannelIds.includes(channelId)) return;
  const baseId = findBaseForExtra(groupsByBase, channelId);
  if (!baseId || !config.baseChannelIds.includes(baseId)) return;
  const group = groupsByBase.get(baseId);
  if (!group) return;
  await deleteEmptyExtra(
    services,
    guild,
    baseId,
    groupsByBase,
    group.extras,
    stats,
    channelId,
  );
}

async function handleArrival(
  services: ModuleServices,
  guild: Guild,
  config: Config,
  groupsByBase: Map<string, ManagedGroup>,
  stats: LoungeStats,
  channelId: string,
  member: GuildMember | null,
): Promise<void> {
  const baseId = config.baseChannelIds.includes(channelId)
    ? channelId
    : findBaseForExtra(groupsByBase, channelId);
  if (!baseId || !config.baseChannelIds.includes(baseId)) return;

  const base = await resolveVoiceChannel(guild, baseId);
  if (!base) {
    await cleanupMissingBase(services, guild, baseId, groupsByBase, stats);
    return;
  }

  const group = groupsByBase.get(baseId) ?? { baseId, extras: [] };
  const extras = await pruneExtras(
    services,
    guild,
    group,
    groupsByBase,
    stats,
    false,
  );
  if (extras.length >= config.maxExtras) return;

  const counts = await groupSlotCounts(guild, base, extras);
  if (!allBusy(counts, config.busyThreshold)) return;

  const number = nextFreeNumber(extras.map((extra) => extra.number));
  const claimed = await claimCreationCooldown(
    services,
    guild.id,
    baseId,
    config.creationCooldownSeconds,
  );
  if (!claimed) return;

  const created = await createLounge(
    guild,
    base,
    number,
    config.nameTemplate,
  );
  if (!created) {
    await releaseCreationCooldown(services, guild.id, baseId);
    return;
  }

  if (member && member.voice.channelId === channelId) {
    const targetChannel = await resolveVoiceChannel(guild, created.channelId);
    if (
      targetChannel &&
      targetChannel.userLimit > 0 &&
      targetChannel.members.size >= targetChannel.userLimit
    ) {
      await targetChannel
        .delete("Multi Lounge: unseeded lounge (target full)")
        .catch(() => undefined);
      await releaseCreationCooldown(services, guild.id, baseId);
      return;
    }

    const moved = await member.voice
      .setChannel(created.channelId, "Multi Lounge: opening a new lounge")
      .then(() => true)
      .catch((error) => {
        services.observability.logger.warn(
          "multi-lounge move to new lounge failed",
          {
            guildId: guild.id,
            channelId: created.channelId,
            userId: member.id,
            error,
          },
        );
        return false;
      });
    if (!moved) {
      await targetChannel
        ?.delete("Multi Lounge: unseeded lounge")
        .catch(() => undefined);
      await releaseCreationCooldown(services, guild.id, baseId);
      return;
    }
  }

  await saveGroupExtras(services, guild.id, groupsByBase, baseId, [
    ...extras,
    created,
  ]);
  stats.creations += 1;
}

export async function handleVoiceState(
  services: ModuleServices,
  oldState: VoiceState,
  newState: VoiceState,
): Promise<void> {
  const guildId = newState.guild?.id ?? oldState.guild?.id;
  const oldChannelId = oldState.channelId;
  const newChannelId = newState.channelId;
  if (!guildId || oldChannelId === newChannelId) return;

  await withKeyLock(services, `multi-lounge:${guildId}`, async () => {
    const config = await getConfig(services, guildId);
    if (!config || config.baseChannelIds.length === 0) return;
    const guild = await resolveGuild(services, guildId);
    if (!guild) return;

    const [groupsByBase, initialStats] = await Promise.all([
      loadGroupsByBase(services, guildId),
      readStats(services, guildId),
    ]);
    const stats: LoungeStats = { ...initialStats };

    if (oldChannelId) {
      await handleDeparture(
        services,
        guild,
        config,
        groupsByBase,
        stats,
        oldChannelId,
      );
    }
    if (newChannelId) {
      await handleArrival(
        services,
        guild,
        config,
        groupsByBase,
        stats,
        newChannelId,
        newState.member,
      );
      await updatePeak(guild, config, groupsByBase, stats);
    }

    await flushStatsIfChanged(services, guildId, initialStats, stats);
  });
}

export async function reconcileGuild(
  services: ModuleServices,
  guildId: string,
): Promise<number> {
  return withKeyLock(services, `multi-lounge:${guildId}`, async () => {
    const config = await getConfig(services, guildId);
    if (!config) return 0;
    const guild = await resolveGuild(services, guildId);
    if (!guild) return 0;

    const configured = new Set(config.baseChannelIds);
    const [groupsByBase, initialStats] = await Promise.all([
      loadGroupsByBase(services, guildId),
      readStats(services, guildId),
    ]);
    const stats: LoungeStats = { ...initialStats };

    for (const baseId of [...groupsByBase.keys()]) {
      if (!configured.has(baseId)) {
        await cleanupMissingBase(services, guild, baseId, groupsByBase, stats);
      }
    }

    let totalExtras = 0;
    if (configured.size > 0) {
      for (const baseId of configured) {
        const base = await resolveVoiceChannel(guild, baseId);
        if (!base) {
          await cleanupMissingBase(
            services,
            guild,
            baseId,
            groupsByBase,
            stats,
          );
          continue;
        }
        const group = groupsByBase.get(baseId) ?? { baseId, extras: [] };
        const extras = await pruneExtras(
          services,
          guild,
          group,
          groupsByBase,
          stats,
          true,
        );
        totalExtras += extras.length;
      }

      await updatePeak(guild, config, groupsByBase, stats);
    }

    await flushStatsIfChanged(services, guildId, initialStats, stats);
    return totalExtras;
  });
}

export async function collectOccupancy(
  services: ModuleServices,
  guildId: string,
  baseIds: readonly string[],
): Promise<BaseOccupancy[]> {
  const guild = await resolveGuild(services, guildId);
  if (!guild) {
    return baseIds.map((baseId) => ({
      baseId,
      baseExists: false,
      baseCount: 0,
      extras: [],
    }));
  }

  const byBase = await loadGroupsByBase(services, guildId);

  const result: BaseOccupancy[] = [];
  for (const baseId of baseIds) {
    const base = await resolveVoiceChannel(guild, baseId);
    const extras = [...(byBase.get(baseId)?.extras ?? [])].sort(
      (a, b) => a.number - b.number,
    );
    const entries = await Promise.all(
      extras.map(async (extra) => {
        const channel = await resolveVoiceChannel(guild, extra.channelId);
        return {
          channelId: extra.channelId,
          number: extra.number,
          count: channel?.members.size ?? 0,
        };
      }),
    );
    result.push({
      baseId,
      baseExists: base !== null,
      baseCount: base?.members.size ?? 0,
      extras: entries,
    });
  }
  return result;
}
