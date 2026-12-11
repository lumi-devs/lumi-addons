import type { ModuleServices } from "@lumi/module-kit";
import { type CardReply, cardCreateOptions } from "@lumi/ui";
import type { HoneypotConfig } from "./config.js";

export async function sendAlert(
  services: ModuleServices,
  config: HoneypotConfig,
  card: CardReply,
): Promise<boolean> {
  if (!config.logChannelId) return false;
  const channel = await services.client.channels
    .fetch(config.logChannelId)
    .catch(() => null);
  if (!channel?.isSendable()) return false;
  return channel.send(cardCreateOptions(card)).then(
    () => true,
    () => false,
  );
}
