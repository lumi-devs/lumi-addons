import { type AddonDefinition, defineAddon } from "@lumi/addon-kit";
import { rolementionsCommand } from "./commands/rolementions.js";
import { ConfigSchema, ModuleName } from "./config.js";
import { messageCreateListener } from "./listeners/messageCreate.js";
import { statsPaginationListener } from "./listeners/statsPagination.js";
import { migrateLegacyBlocks } from "./migration.js";
import { sweepTask } from "./tasks/sweep.js";

const moduleDefinition: AddonDefinition = defineAddon({
  name: ModuleName,
  displayName: "Role Mentions",
  emoji: "🛡️",
  description:
    "Role mention analytics with timed, automatic mention protection for sensitive roles.",
  version: "2.0.0",
  config: ConfigSchema,
  permitNodes: ["mod.rolementions", "admin.rolementions"],
  commands: [rolementionsCommand],
  listeners: [messageCreateListener, statsPaginationListener],
  tasks: [sweepTask],
  async onLoad() {
    return [];
  },
  async onReady(services) {
    await migrateLegacyBlocks(services).catch((error: unknown) => {
      services.observability.logger.warn(
        "rolementions legacy block migration failed",
        { error },
      );
    });
  },
  async onUnload() {},
});

export default moduleDefinition;
