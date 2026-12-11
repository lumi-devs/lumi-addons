import { defineConfig } from "@lumi/addon-kit";
import type { ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import { ConfigKey } from "./constants.js";

export const ActionSchema = z.enum([
  "delete",
  "softban",
  "timeout",
  "kick",
  "ban",
]);

export type HoneypotAction = z.infer<typeof ActionSchema>;

export const BaitMessageDefault =
  "⚠️ **This channel is a honeypot.** Do not post here. Any message may be treated as spam and result in moderation.\n-# Messages caught here: **{count}**";

export const ConfigSchema = z.object({
  channelIds: z.array(z.string().min(1)).default([]),
  logChannelId: z.string().nullable().default(null),
  action: ActionSchema.default("softban"),
  timeoutMinutes: z.number().int().min(1).max(40_320).default(60),
  purgeMinutes: z.number().int().min(0).max(10_080).default(60),
  deleteMessage: z.boolean().default(true),
  dryRun: z.boolean().default(true),
  dmMember: z.boolean().default(true),
  forwardMessage: z.boolean().default(true),
  exemptRoleIds: z.array(z.string()).default([]),
  includeContent: z.boolean().default(true),
  baitMessage: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .default(BaitMessageDefault),
});

export type HoneypotConfig = z.infer<typeof ConfigSchema>;

export function configLockKey(guildId: string): string {
  return `honeypot:config:${guildId}`;
}

const ConfigStore = defineConfig<HoneypotConfig>({
  key: ConfigKey,
  schema: ConfigSchema,
});

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<HoneypotConfig> {
  try {
    return await ConfigStore.get(services, guildId);
  } catch (error) {
    services.observability.logger.warn(
      "invalid or unreadable honeypot config, using defaults",
      { guildId, error },
    );
    return ConfigSchema.parse({});
  }
}

export async function saveConfig(
  services: ModuleServices,
  guildId: string,
  config: HoneypotConfig,
): Promise<void> {
  await ConfigStore.save(services, guildId, ConfigSchema.parse(config));
}
