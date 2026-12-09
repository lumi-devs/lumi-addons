import {
  type ListenerDefinition,
  type ModuleServices,
  withKeyLock,
} from "@lumi/module-kit";
import { Events, type ThreadChannel } from "discord.js";
import { deleteThreadState, threadLockKey } from "../state.js";

export const threadDeleteListener: ListenerDefinition = {
  event: Events.ThreadDelete,
  async handler(thread: ThreadChannel, services: ModuleServices) {
    const guildId = thread.guildId;
    if (!guildId) return;

    await withKeyLock(services, threadLockKey(guildId, thread.id), () =>
      deleteThreadState(services, guildId, thread.id),
    );
  },
};
