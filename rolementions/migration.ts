import type { ModuleServices } from "@lumi/module-kit";
import { BlockRecordSchema, setBlock } from "./data.js";

const MigrationMarker = "migrate:api-v3-blocks";
const LegacyKey = "block";

/**
 * Roles blocked under the previous storage layout kept their record in the
 * role target slot, which `services.data.member` addresses with the same
 * target id. Without this pass those roles would stay non-mentionable with no
 * record left for the sweep to restore.
 */
export async function migrateLegacyBlocks(
  services: ModuleServices,
): Promise<number> {
  const store = services.data.global();
  if (await store.get(MigrationMarker)) return 0;

  return store.withLock(MigrationMarker, async () => {
    if (await store.get(MigrationMarker)) return 0;

    let migrated = 0;
    for (const guild of services.client.guilds.cache.values()) {
      for (const role of guild.roles.cache.values()) {
        const legacy = services.data.member(guild.id, role.id);
        const parsed = BlockRecordSchema.safeParse(
          await legacy.get(LegacyKey),
        );
        if (!parsed.success) continue;

        await setBlock(services, guild.id, parsed.data);
        await legacy.delete(LegacyKey);
        migrated += 1;
      }
    }

    await store.set(MigrationMarker, Date.now());
    return migrated;
  });
}
