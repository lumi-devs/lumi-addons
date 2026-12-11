import type { HoneypotConfig } from "./config.js";

export function matchingTrapChannel(
  config: HoneypotConfig,
  channelId: string,
  parentId: string | null,
): string | null {
  if (config.channelIds.includes(channelId)) return channelId;
  if (parentId !== null && config.channelIds.includes(parentId)) return parentId;
  return null;
}
