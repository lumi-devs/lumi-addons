import { type AddonDefinition, defineAddon } from "@lumi/addon-kit";
import { sweepCommand } from "./commands/sweep.js";
import { ConfigSchema } from "./config.js";
import { ModuleName } from "./constants.js";
import { messageCreateListener } from "./listeners/message-create.js";
import { threadCreateListener } from "./listeners/thread-create.js";
import { threadDeleteListener } from "./listeners/thread-delete.js";
import { cleanupTask } from "./tasks/cleanup.js";

const threadCleanerModule: AddonDefinition = defineAddon({
  name: ModuleName,
  displayName: "Thread Cleaner",
  emoji: "🧹",
  description:
    "Clears thread members and archives or locks threads after a configurable period of inactivity.",
  version: "2.1.0",
  config: ConfigSchema,
  commands: [sweepCommand],
  listeners: [
    threadCreateListener,
    messageCreateListener,
    threadDeleteListener,
  ],
  tasks: [cleanupTask],
});

export default threadCleanerModule;
