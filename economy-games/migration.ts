import type { ModuleServices } from "@lumi/module-kit";
import { StockPrefix } from "./data.js";

const MigrationMarker = "migrate:api-v3-stock";

export async function migrateLegacyStock(
  services: ModuleServices,
): Promise<number> {
  const marker = services.data.global();
  if (await marker.get(MigrationMarker)) return 0;

  return marker.withLock(MigrationMarker, async () => {
    if (await marker.get(MigrationMarker)) return 0;

    let migrated = 0;
    for (const guildId of services.client.guilds.cache.keys()) {
      const legacy = services.data.member(guildId, "_");
      const current = services.data.guild(guildId);
      let after: string | undefined;
      do {
        const page = await legacy.list<unknown>({
          prefix: StockPrefix,
          limit: 100,
          ...(after !== undefined ? { after } : {}),
        });
        for (const row of page.rows) {
          if ((await current.get(row.key)) === null) {
            await current.set(row.key, row.value);
            migrated += 1;
          }
          await legacy.delete(row.key);
        }
        after = page.hasMore ? page.rows.at(-1)?.id : undefined;
      } while (after !== undefined);
    }

    await marker.set(MigrationMarker, Date.now());
    return migrated;
  });
}
