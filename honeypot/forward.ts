import type { ModuleServices } from "@lumi/module-kit";
import type { Message } from "discord.js";
import type { HoneypotConfig } from "./config.js";

/**
 * Forward the triggering message to the alert channel so the evidence survives
 * the deletion. A forward keeps attachments and embeds, unlike a jump link.
 */
export async function forwardCaughtMessage(
  services: ModuleServices,
  message: Message<true>,
  config: HoneypotConfig,
): Promise<boolean> {
  if (!config.forwardMessage || !config.logChannelId) return false;
  if (message.channelId === config.logChannelId) return false;

  const channel = await services.client.channels
    .fetch(config.logChannelId)
    .catch(() => null);
  if (!channel?.isTextBased() || !channel.isSendable()) return false;

  return message.forward(channel).then(
    () => true,
    (error) => {
      services.observability.logger.debug("honeypot message forward failed", {
        guildId: message.guildId,
        channelId: message.channelId,
        error,
      });
      return false;
    },
  );
}
