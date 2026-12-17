import type { ListenerDefinition, ModuleServices } from "@lumi/module-kit";
import { Events, type VoiceState } from "discord.js";
import {
  ModuleName,
  revokeChannelOverwrite,
  takeTempAccess,
} from "../data.js";

export const voiceStateUpdateListener: ListenerDefinition = {
  event: Events.VoiceStateUpdate,
  async handler(
    oldState: VoiceState,
    newState: VoiceState,
    services: ModuleServices,
  ) {
    const leftChannelId = oldState.channelId;
    if (!leftChannelId || leftChannelId === newState.channelId) return;

    const guild = oldState.guild;
    if (!services.modules.isEnabled(guild.id, ModuleName)) return;

    const access = await takeTempAccess(
      services,
      guild.id,
      oldState.id,
      leftChannelId,
    );
    if (!access) return;

    await revokeChannelOverwrite(guild, leftChannelId, oldState.id, services);
  },
};
