import { randomBytes } from "node:crypto";
import {
  type ListenerDefinition,
  type ModuleServices,
  resolveBotMember,
  resolveMember,
  withKeyLock,
} from "@lumi/module-kit";
import {
  type CardReply,
  cardCreateOptions,
  formatTimestamp,
  makeErrorCard,
  makeSuccessCard,
} from "@lumi/ui";
import {
  ChannelType,
  channelMention,
  Events,
  type Message,
  PermissionFlagsBits,
  userMention,
} from "discord.js";
import { getConfig } from "../config.js";
import {
  type DragRequest,
  deletePendingRequest,
  getPendingRequest,
  ModuleName,
  SweepGraceMs,
  savePendingRequest,
} from "../data.js";
import { requestCard } from "../ui.js";

const NoticeDeleteMs = 5_000;

async function sendAutoDeleteNotice(
  channel: Message["channel"],
  card: CardReply,
  mentionUserId: string,
): Promise<void> {
  if (!channel.isTextBased() || !("send" in channel)) return;
  const sent = await channel
    .send({
      ...cardCreateOptions(card),
      allowedMentions: { users: [mentionUserId] },
    })
    .catch(() => null);
  if (!sent) return;

  const timer = setTimeout(() => {
    void sent.delete().catch(() => undefined);
  }, NoticeDeleteMs);
  timer.unref?.();
}

export const messageCreateListener: ListenerDefinition = {
  event: Events.MessageCreate,
  async handler(message: Message, services: ModuleServices) {
    let target = message;
    if (target.partial) {
      const fetched = await target.fetch().catch(() => null);
      if (!fetched) return;
      target = fetched;
    }

    if (!target.inGuild()) return;
    if (target.author.bot || target.system || target.webhookId !== null) {
      return;
    }

    const guild = target.guild;
    if (!services.modules.isEnabled(guild.id, ModuleName)) return;

    const config = await getConfig(services, guild.id);
    if (
      !config.requestChannelId ||
      target.channelId !== config.requestChannelId
    ) {
      return;
    }

    const mentionedUsers = [...target.mentions.users.values()].filter(
      (user) => !user.bot && user.id !== target.author.id,
    );
    if (mentionedUsers.length === 0) return;

    await target.delete().catch(() => undefined);

    const notifyError = (title: string, body: string) =>
      sendAutoDeleteNotice(
        target.channel,
        makeErrorCard(title, `${userMention(target.author.id)}, ${body}`),
        target.author.id,
      );

    if (mentionedUsers.length > 1) {
      await notifyError(
        "One User Only",
        "mention a single user whose voice channel you want to join.",
      );
      return;
    }

    const targetUser = mentionedUsers[0];
    if (!targetUser) return;

    const [member, targetMember, botMember] = await Promise.all([
      resolveMember(guild, target.author.id),
      resolveMember(guild, targetUser.id),
      resolveBotMember(guild),
    ]);

    if (!member) {
      await notifyError("Error", "could not resolve your server membership.");
      return;
    }

    if (
      config.blacklistRoleIds.some((roleId) =>
        member.roles.cache.has(roleId),
      )
    ) {
      await notifyError(
        "Can't Do That",
        "you are not allowed to use drag requests.",
      );
      return;
    }

    if (!member.voice.channelId) {
      await notifyError(
        "Join Voice First",
        "join a voice channel first so I can move you when your request is accepted.",
      );
      return;
    }

    const targetVoiceId = targetMember?.voice.channelId;
    if (!targetVoiceId) {
      await notifyError(
        "Not in Voice",
        `${userMention(targetUser.id)} is not in a voice channel right now.`,
      );
      return;
    }

    if (member.voice.channelId === targetVoiceId) {
      await notifyError(
        "Already There",
        `you are already in ${channelMention(targetVoiceId)}.`,
      );
      return;
    }

    const channel = await guild.channels.fetch(targetVoiceId).catch(() => null);
    if (
      !channel ||
      (channel.type !== ChannelType.GuildVoice &&
        channel.type !== ChannelType.GuildStageVoice) ||
      !channel.isTextBased() ||
      !("send" in channel)
    ) {
      await notifyError(
        "Can't Do That",
        "that voice channel cannot receive drag requests.",
      );
      return;
    }

    if (!botMember) {
      await notifyError(
        "Error",
        "could not resolve the bot's server membership.",
      );
      return;
    }

    const voicePermissions = channel.permissionsFor(botMember);
    if (
      !voicePermissions?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.MoveMembers,
      ])
    ) {
      await notifyError(
        "Missing Permissions",
        `I need View Channel, Send Messages, Connect, and Move Members in ${channelMention(channel.id)}.`,
      );
      return;
    }

    if (channel.userLimit > 0 && channel.members.size >= channel.userLimit) {
      await notifyError(
        "Can't Do That",
        `the destination voice channel ${channelMention(channel.id)} is full.`,
      );
      return;
    }

    const timeoutMs = config.timeoutMinutes * 60_000;
    const creation = await withKeyLock(
      services,
      `${ModuleName}:create:${guild.id}:${target.author.id}`,
      async (): Promise<
        | { ok: true; expiresAt: number }
        | { ok: false; title: string; body: string }
      > => {
        const existing = await getPendingRequest(
          services,
          guild.id,
          target.author.id,
        );
        if (existing) {
          if (existing.expiresAt > Date.now()) {
            return {
              ok: false,
              title: "Already Pending",
              body: "you already have a pending drag request.",
            };
          }
          await deletePendingRequest(services, guild.id, target.author.id);
        }

        const now = Date.now();
        const request: DragRequest = {
          requestId: randomBytes(6).toString("hex"),
          guildId: guild.id,
          requesterId: target.author.id,
          targetUserId: targetUser.id,
          channelId: channel.id,
          cardChannelId: channel.id,
          cardMessageId: "",
          createdAt: now,
          expiresAt: now + timeoutMs,
        };

        const sent = await channel
          .send({
            ...cardCreateOptions(requestCard(request)),
            allowedMentions: { users: [targetUser.id] },
          })
          .catch(() => null);
        if (!sent) {
          return {
            ok: false,
            title: "Could Not Send",
            body: `I could not send the drag request to ${channelMention(channel.id)}.`,
          };
        }
        request.cardMessageId = sent.id;

        try {
          await savePendingRequest(services, request, timeoutMs + SweepGraceMs);
        } catch (error) {
          services.observability.logger.error("dragme request save failed", {
            guildId: guild.id,
            error,
          });
          await sent.delete().catch(() => undefined);
          return {
            ok: false,
            title: "Error",
            body: "could not save your drag request.",
          };
        }

        return { ok: true, expiresAt: request.expiresAt };
      },
    );

    if (!creation.ok) {
      await notifyError(creation.title, creation.body);
      return;
    }

    await sendAutoDeleteNotice(
      target.channel,
      makeSuccessCard(
        "Request Sent",
        `${userMention(target.author.id)}, sent a drag request to ${userMention(targetUser.id)} in ${channelMention(channel.id)}. Expires ${formatTimestamp(new Date(creation.expiresAt), "R")}.`,
      ),
      target.author.id,
    );
  },
};
