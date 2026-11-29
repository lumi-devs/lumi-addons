import { readTypedConfig, type ModuleServices } from "@lumi/module-kit";
import { z } from "zod";

export const ModuleName = "rolementions";
export const ConfigKey = "rolementions-config";

export const MaxAutoBlockMinutes = 43200;

const AutoBlockMinutesSchema = z
  .number()
  .int()
  .min(1)
  .max(MaxAutoBlockMinutes);

export const ProtectedRoleSchema = z.preprocess(
  (raw) => (typeof raw === "string" ? { roleId: raw } : raw),
  z.object({
    roleId: z.string(),
    autoBlockMinutes: AutoBlockMinutesSchema.optional(),
  }),
);

export type ProtectedRole = z.infer<typeof ProtectedRoleSchema>;

export const ConfigSchema = z.object({
  logChannelId: z.string().nullable().default(null),
  protectedRoleIds: z.array(ProtectedRoleSchema).default([]),
  autoBlockMinutes: AutoBlockMinutesSchema.default(60),
  analyticsEnabled: z.boolean().default(true),
});

export type RoleMentionsConfig = z.infer<typeof ConfigSchema>;

export function findProtectedRole(
  config: RoleMentionsConfig,
  roleId: string,
): ProtectedRole | undefined {
  return config.protectedRoleIds.find((entry) => entry.roleId === roleId);
}

export function effectiveAutoBlockMinutes(
  config: RoleMentionsConfig,
  roleId: string,
): number {
  return (
    findProtectedRole(config, roleId)?.autoBlockMinutes ??
    config.autoBlockMinutes
  );
}

export async function readConfig(
  services: ModuleServices,
  guildId: string,
): Promise<RoleMentionsConfig> {
  try {
    return await readTypedConfig(services, ConfigSchema, ConfigKey, guildId);
  } catch (error) {
    services.observability.logger.warn(
      "role-mentions config read failed, using defaults",
      { guildId, error },
    );
    return ConfigSchema.parse({});
  }
}

export async function saveConfig(
  services: ModuleServices,
  guildId: string,
  config: RoleMentionsConfig,
): Promise<boolean> {
  const moduleName = services.moduleName ?? ModuleName;
  try {
    await services.moduleConfig.save(
      guildId,
      moduleName,
      ConfigKey,
      config,
    );
    await services.cache
      ?.delete(
        `module-config:${services.moduleName ?? "default"}:${guildId}:${ConfigKey}`,
      )
      .catch(() => undefined);
    return true;
  } catch (error) {
    services.observability.logger.warn("role-mentions config save failed", {
      guildId,
      error,
    });
    return false;
  }
}
