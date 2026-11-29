import { type ModuleServices, readTypedConfig } from "@lumi/module-kit";
import { z } from "zod";

export const ConfigKey = "dragme-config";

export const ConfigSchema = z.object({
  requestChannelId: z.string().nullable().default(null),
  timeoutMinutes: z.coerce.number().int().min(1).max(60).default(10),
  blacklistRoleIds: z.array(z.string()).default([]),
});

export type DragmeConfig = z.infer<typeof ConfigSchema>;

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<DragmeConfig> {
  return readTypedConfig(services, ConfigSchema, ConfigKey, guildId, {
    fallback: ConfigSchema.parse({}),
  });
}
