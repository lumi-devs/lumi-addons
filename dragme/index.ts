import { defineAddon, deleteUserData } from "@lumi/addon-kit";
import type { ModuleDefinition } from "@lumi/module-kit";
import { dragmeCommand } from "./commands/dragme.js";
import { ConfigSchema } from "./config.js";
import { type DragRequest, ModuleName, PendingPrefix } from "./data.js";
import { interactionsListener } from "./listeners/interactions.js";
import { expireSweepTask } from "./tasks/sweep.js";

const ExportLimit = 5_000;

const dragmeModule: ModuleDefinition = defineAddon({
  name: ModuleName,
  displayName: "Drag Me",
  emoji: "🫳",
  description:
    "Voice drag requests: ask the people in a voice channel to pull you in, with one-click accept and decline.",
  version: "2.0.0",
  config: ConfigSchema,
  dataLifecycle: {
    async exportUserData(services, guildId, userId) {
      const scope = services.data.guild(guildId);
      const requests: DragRequest[] = [];
      let after: string | undefined;

      for (;;) {
        const page = await scope.list<DragRequest>({
          prefix: PendingPrefix,
          limit: ExportLimit,
          ...(after !== undefined ? { after } : {}),
        });
        for (const row of page.rows) {
          if (
            row.value.requesterId === userId ||
            row.value.targetUserId === userId
          ) {
            requests.push(row.value);
          }
        }
        const next = page.rows.at(-1)?.id;
        if (!page.hasMore || next === undefined) break;
        after = next;
      }

      return requests;
    },
    async deleteUserData(services, guildId, userId) {
      const scope = services.data.guild(guildId);
      let deleted = 0;
      let after: string | undefined;

      for (;;) {
        const page = await scope.list<DragRequest>({
          prefix: PendingPrefix,
          limit: ExportLimit,
          ...(after !== undefined ? { after } : {}),
        });
        for (const row of page.rows) {
          if (
            row.value.requesterId !== userId &&
            row.value.targetUserId !== userId
          ) {
            continue;
          }
          if (await scope.delete(row.key)) deleted += 1;
        }
        const next = page.rows.at(-1)?.id;
        if (!page.hasMore || next === undefined) break;
        after = next;
      }

      deleted += (await deleteUserData(services, userId)).deleted;
      return { deleted };
    },
  },
  commands: [dragmeCommand],
  listeners: [interactionsListener],
  tasks: [expireSweepTask],
  async onLoad() {
    return [];
  },
  async onUnload() {},
});

export default dragmeModule;
