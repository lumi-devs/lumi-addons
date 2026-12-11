import type {
  ListenerDefinition,
  ModuleServices,
} from "@lumi/module-kit";
import { Events, type Message } from "discord.js";
import { repostDeletedBait } from "../bait.js";
import { getConfig } from "../config.js";
import { ModuleName } from "../constants.js";

export const messageDeleteListener: ListenerDefinition = {
  event: Events.MessageDelete,
  async handler(message: Message, services: ModuleServices) {
    if (!message.inGuild()) return;
    if (!services.modules.isEnabled(message.guildId, ModuleName)) return;

    const config = await getConfig(services, message.guildId);
    await repostDeletedBait(services, message, config).catch((error) => {
      services.observability.logger.warn("honeypot bait repost failed", {
        guildId: message.guildId,
        channelId: message.channelId,
        error,
      });
    });
  },
};
