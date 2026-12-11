import {
  type ListenerDefinition,
  type ModuleServices,
  withKeyLock,
} from "@lumi/module-kit";
import { type DMChannel, Events, type GuildChannel } from "discord.js";
import { clearBait } from "../bait.js";
import { configLockKey, getConfig, saveConfig } from "../config.js";
import { ModuleName } from "../constants.js";

/**
 * A deleted trap or alert channel would otherwise stay in the config forever and
 * make every catch fail. Prune it and drop the stale bait record.
 */
export const channelDeleteListener: ListenerDefinition = {
  event: Events.ChannelDelete,
  async handler(channel: DMChannel | GuildChannel, services: ModuleServices) {
    if (channel.isDMBased()) return;
    const guildId = channel.guildId;
    if (!services.modules.isEnabled(guildId, ModuleName)) return;

    await withKeyLock(services, configLockKey(guildId), async () => {
      const config = await getConfig(services, guildId);
      const channelIds = config.channelIds.filter((id) => id !== channel.id);
      const logChannelId =
        config.logChannelId === channel.id ? null : config.logChannelId;
      const trapRemoved = channelIds.length !== config.channelIds.length;
      const logRemoved = logChannelId !== config.logChannelId;
      if (!trapRemoved && !logRemoved) return;

      await saveConfig(services, guildId, {
        ...config,
        channelIds,
        logChannelId,
      });
      if (trapRemoved) {
        await clearBait(services, guildId, channel.id);
        services.observability.logger.info(
          "honeypot removed a deleted trap channel",
          { guildId, channelId: channel.id },
        );
      }
    });
  },
};
