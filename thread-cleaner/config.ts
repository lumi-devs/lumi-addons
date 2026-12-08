import { defineConfig } from "@lumi/addon-kit";
import type { ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import { ConfigKey } from "./constants.js";

export const ConfigSchema = z.object({
  enabledChannelIds: z.array(z.string().min(1)).default([]),
  inactiveDurationMinutes: z.number().int().min(1).max(525_600).default(4_320),
  action: z.enum(["archive", "lock"]).default("archive"),
});

export type Config = z.infer<typeof ConfigSchema>;

const config = defineConfig({ key: ConfigKey, schema: ConfigSchema });

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<Config> {
  return config.get(services, guildId);
}
