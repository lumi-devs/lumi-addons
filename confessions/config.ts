import { type ModuleServices, readTypedConfig } from "@lumi/module-kit";
import { z } from "zod";

export const ModuleName = "confessions";
export const ConfigKey = "confessions-config";

export const ConfigSchema = z.object({
  confessionChannelId: z.string().min(1).nullable().default(null),
  logChannelId: z.string().min(1).nullable().default(null),
  reportChannelId: z.string().min(1).nullable().default(null),
  reportPingRoleId: z.string().min(1).nullable().default(null),
  autoThread: z.boolean().default(true),
  allowImages: z.boolean().default(true),
  replyDm: z.boolean().default(true),
  cooldownMinutes: z.number().int().min(0).max(1440).default(5),
});

export type Config = z.infer<typeof ConfigSchema>;

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<Config> {
  return readTypedConfig(services, ConfigSchema, ConfigKey, guildId, {
    fallback: ConfigSchema.parse({}),
  });
}
