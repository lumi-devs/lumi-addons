import { defineListener } from "@lumi/module-kit";
import { Events } from "discord.js";
import { deleteThreadState } from "../state.js";

export const threadDeleteListener = defineListener({
  event: Events.ThreadDelete,
  async handler(thread, services) {
    const guildId = thread.guildId;
    if (!guildId) return;

    await deleteThreadState(services, guildId, thread.id);
  },
});
