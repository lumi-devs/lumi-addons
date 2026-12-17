import { defineAddon, deleteGuildUserData } from "@lumi/addon-kit";
import type { ModuleDefinition } from "@lumi/module-kit";
import { ConfigSchema } from "./config.js";
import {
  AccessPrefix,
  type DragRequest,
  listByPrefix,
  ModuleName,
  PendingPrefix,
  type TempVcAccess,
} from "./data.js";
import { interactionsListener } from "./listeners/interactions.js";
import { messageCreateListener } from "./listeners/message-create.js";
import { voiceStateUpdateListener } from "./listeners/voice-state-update.js";
import { expireSweepTask } from "./tasks/sweep.js";

const dragmeModule: ModuleDefinition = defineAddon({
  name: ModuleName,
  displayName: "Drag Me",
  emoji: "🫳",
  description:
    "Configure a channel where users ping someone to request joining their voice channel, with one-click accept and decline.",
  version: "2.0.0",
  config: ConfigSchema,
  dataLifecycle: {
    async exportUserData(services, guildId, userId) {
      const [pendingRows, accessRows] = await Promise.all([
        listByPrefix<DragRequest>(services, guildId, PendingPrefix),
        listByPrefix<TempVcAccess>(services, guildId, AccessPrefix),
      ]);

      return {
        requests: pendingRows
          .map(({ value }) => value)
          .filter(
            (req) => req.requesterId === userId || req.targetUserId === userId,
          ),
        temporaryAccess: accessRows
          .map(({ value }) => value)
          .filter((access) => access.userId === userId),
      };
    },
    async deleteUserData(services, guildId, userId) {
      const scope = services.data.guild(guildId);
      const [pendingRows, accessRows] = await Promise.all([
        listByPrefix<DragRequest>(services, guildId, PendingPrefix),
        listByPrefix<TempVcAccess>(services, guildId, AccessPrefix),
      ]);

      let deleted = 0;
      for (const row of pendingRows) {
        if (
          row.value.requesterId !== userId &&
          row.value.targetUserId !== userId
        ) {
          continue;
        }
        if (await scope.delete(row.key)) deleted += 1;
      }

      for (const row of accessRows) {
        if (row.value.userId !== userId) continue;
        if (await scope.delete(row.key)) deleted += 1;
      }

      deleted += (await deleteGuildUserData(services, guildId, userId)).deleted;
      return { deleted };
    },
  },
  commands: [],
  listeners: [
    messageCreateListener,
    interactionsListener,
    voiceStateUpdateListener,
  ],
  tasks: [expireSweepTask],
});

export default dragmeModule;
