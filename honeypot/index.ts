import { type AddonDefinition, defineAddon } from "@lumi/addon-kit";
import { baitAuditTask, ensureBaitForAllGuilds } from "./bait.js";
import honeypotCommand from "./commands/honeypot.js";
import { ConfigSchema } from "./config.js";
import { ModuleName } from "./constants.js";
import { channelDeleteListener } from "./listeners/channel-delete.js";
import { messageCreateListener } from "./listeners/message-create.js";
import { messageDeleteListener } from "./listeners/message-delete.js";
import { deleteLastCatchForUser, readLastCatch } from "./stats.js";

const honeypotModule: AddonDefinition = defineAddon({
  name: ModuleName,
  displayName: "Honeypot",
  emoji: "🍯",
  description:
    "Decoy channels that catch compromised accounts and spam bots, with optional automatic punishment and moderation cases.",
  version: "1.1.0",
  config: ConfigSchema,
  dataLifecycle: {
    async exportUserData(services, guildId, userId) {
      const last = await readLastCatch(services, guildId);
      return last?.userId === userId ? last : null;
    },
    async deleteUserData(services, guildId, userId) {
      const deleted = await deleteLastCatchForUser(services, guildId, userId);
      return { deleted };
    },
  },
  commands: [honeypotCommand],
  listeners: [
    messageCreateListener,
    messageDeleteListener,
    channelDeleteListener,
  ],
  tasks: [baitAuditTask],
  async onReady(services) {
    await ensureBaitForAllGuilds(services).catch((error) => {
      services.observability.logger.warn("honeypot bait startup failed", {
        error,
      });
    });
  },
});

export default honeypotModule;
