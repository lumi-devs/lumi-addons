import {
  claimCooldown,
  type ListenerDefinition,
  type ModuleServices,
  withKeyLock,
} from "@lumi/module-kit";
import { Events, type Message } from "discord.js";
import { getConfig } from "../config.js";
import { ExtensionMarkerTtlMs, ModuleName } from "../constants.js";
import {
  readThreadState,
  type ThreadState,
  threadLockKey,
  writeThreadState,
} from "../state.js";

export const messageCreateListener: ListenerDefinition = {
  event: Events.MessageCreate,
  async handler(message: Message, services: ModuleServices) {
    if (message.author?.bot) return;
    if (!message.inGuild() || !message.channel.isThread()) return;

    const guildId = message.guildId;
    if (!services.modules.isEnabled(guildId, ModuleName)) return;

    const threadId = message.channel.id;
    const markerKey = `${ModuleName}:extend:${guildId}:${threadId}`;
    const claim = await claimCooldown(
      services,
      markerKey,
      ExtensionMarkerTtlMs,
    ).catch(() => ({ ok: true as const }));
    if (!claim.ok) return;

    await withKeyLock(services, threadLockKey(guildId, threadId), async () => {
      const state = await readThreadState(services, guildId, threadId);
      if (!state) return;

      const config = await getConfig(services, guildId);
      const nextState: ThreadState = {
        ...state,
        dueAt: Date.now() + config.inactiveDurationMinutes * 60_000,
      };

      await writeThreadState(services, guildId, threadId, nextState).catch(
        (error: unknown) => {
          services.observability.logger.warn(
            "thread-cleaner failed to extend inactivity",
            { guildId, threadId, error },
          );
        },
      );
    });
  },
};
