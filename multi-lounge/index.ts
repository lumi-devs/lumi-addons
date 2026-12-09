import { defineAddon, hasPermit } from "@lumi/addon-kit";
import {
  isSnowflake,
  type ListenerDefinition,
  type ModuleDefinition,
  type ModuleServices,
  type TaskDefinition,
} from "@lumi/module-kit";
import { ephemeralCard, makeErrorCard, makeWarningCard } from "@lumi/ui";
import type { Interaction, VoiceState } from "discord.js";
import { loungeCommand } from "./commands/lounge.js";
import { ConfigSchema, getConfig, ModuleName, readStats } from "./data.js";
import {
  collectOccupancy,
  handleVoiceState,
  reconcileGuild,
} from "./lounge.js";
import { statsCard } from "./ui.js";

const voiceStateListener: ListenerDefinition = {
  event: "voiceStateUpdate",
  async handler(
    oldState: VoiceState,
    newState: VoiceState,
    services: ModuleServices,
  ) {
    const guildId = newState.guild?.id ?? oldState.guild?.id;
    if (!guildId || !services.modules.isEnabled(guildId, ModuleName)) return;
    await handleVoiceState(services, oldState, newState).catch((error) => {
      services.observability.logger.warn(
        "multi-lounge voice state handling failed",
        {
          guildId,
          error,
        },
      );
    });
  },
};

const statsPaginationListener: ListenerDefinition = {
  event: "interactionCreate",
  async handler(interaction: Interaction, services: ModuleServices) {
    if (!interaction.isButton()) return;
    if (!interaction.customId.startsWith(`${ModuleName}:stats:`)) return;
    if (!interaction.inCachedGuild()) return;
    if (!services.modules.isEnabled(interaction.guildId, ModuleName)) return;

    const parts = interaction.customId.split(":");
    if (parts.length !== 5) return;
    const [, , userId, direction, rawPage] = parts;
    if (!userId || !isSnowflake(userId)) return;
    if (direction !== "prev" && direction !== "next") return;

    if (interaction.user.id !== userId) {
      await interaction
        .reply(
          ephemeralCard(
            makeErrorCard(
              "Not Your Panel",
              "Only the user who ran this command can change pages.",
            ),
          ),
        )
        .catch(() => undefined);
      return;
    }

    const allowed = await hasPermit(services, interaction, "mod.*");
    if (!allowed) {
      await interaction
        .reply(
          ephemeralCard(
            makeErrorCard(
              "Permission Denied",
              "You need the `mod.*` permit to view lounge stats.",
            ),
          ),
        )
        .catch(() => undefined);
      return;
    }

    const parsedPage = Number.parseInt(rawPage ?? "0", 10);
    const page = Number.isFinite(parsedPage) && parsedPage >= 0 ? parsedPage : 0;

    await interaction.deferUpdate();
    const config = await getConfig(services, interaction.guildId);
    if (!config) {
      await interaction.editReply(
        makeErrorCard(
          "Config Unavailable",
          "I couldn't read the lounge settings right now. Try again in a moment.",
        ),
      );
      return;
    }
    if (config.baseChannelIds.length === 0) {
      await interaction.editReply(
        makeWarningCard(
          "Not Configured",
          "Add one or more base voice channels in the module settings first.",
        ),
      );
      return;
    }

    const [occupancy, stats] = await Promise.all([
      collectOccupancy(services, interaction.guildId, config.baseChannelIds),
      readStats(services, interaction.guildId),
    ]);
    await interaction.editReply(
      statsCard(config, occupancy, stats, userId, page),
    );
  },
};

const reconcileTask: TaskDefinition = {
  name: "reconcile",
  cron: "*/5 * * * *",
  async handler(services) {
    for (const guild of services.client.guilds.cache.values()) {
      if (!services.modules.isEnabled(guild.id, ModuleName)) continue;
      const release = await services.locks
        .takeLock(`${ModuleName}:reconcile:${guild.id}`, 120_000)
        .catch(() => null);
      if (!release) continue;
      try {
        await reconcileGuild(services, guild.id);
      } catch (error) {
        services.observability.logger.warn(
          "multi-lounge reconcile failed",
          { guildId: guild.id, error },
        );
      } finally {
        await release().catch(() => undefined);
      }
    }
  },
};

const multiLoungeModule: ModuleDefinition = defineAddon({
  name: ModuleName,
  displayName: "Multi Lounge",
  emoji: "🛋️",
  description:
    "Auto-scaling voice lounges that clone a base channel when its group fills up and clean up empty extras.",
  version: "2.0.0",
  config: ConfigSchema,
  commands: [loungeCommand],
  listeners: [voiceStateListener, statsPaginationListener],
  tasks: [reconcileTask],
});

export default multiLoungeModule;
