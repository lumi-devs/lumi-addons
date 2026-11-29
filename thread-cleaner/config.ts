import { readTypedConfig, type ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import { ConfigKey } from "./constants.js";

export const ConfigSchema = z.object({
  enabledChannelIds: z.array(z.string().min(1)).default([]),
  inactiveDurationMinutes: z.number().int().min(1).max(525_600).default(4_320),
  action: z.enum(["archive", "lock"]).default("archive"),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DefaultConfig: Config = ConfigSchema.parse({});

export async function getConfig(
  services: ModuleServices,
  guildId: string,
): Promise<Config> {
  try {
    return await readTypedConfig(services, ConfigSchema, ConfigKey, guildId);
  } catch (error) {
    services.observability.logger.warn(
      "thread-cleaner config invalid or unreadable, using defaults",
      { guildId, error },
    );
    return { ...DefaultConfig };
  }
}
