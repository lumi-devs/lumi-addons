import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import {
  ChannelType,
  type Interaction,
  type Message,
  PermissionFlagsBits,
  type VoiceState,
} from "discord.js";
import { ConfigKey, getConfig } from "../config.js";
import {
  claimPendingRequest,
  type DragRequest,
  getPendingRequest,
  listTempAccess,
  ModuleName,
  savePendingRequest,
} from "../data.js";
import { interactionsListener } from "../listeners/interactions.js";
import { messageCreateListener } from "../listeners/message-create.js";
import { voiceStateUpdateListener } from "../listeners/voice-state-update.js";
import { expireSweepTask } from "../tasks/sweep.js";

const handleMessageCreate = messageCreateListener.handler as unknown as (
  message: Message,
  services: ModuleServices,
) => Promise<void>;

const handleInteractionCreate = interactionsListener.handler as unknown as (
  interaction: Interaction,
  services: ModuleServices,
) => Promise<void>;

const handleVoiceStateUpdate = voiceStateUpdateListener.handler as unknown as (
  oldState: VoiceState,
  newState: VoiceState,
  services: ModuleServices,
) => Promise<void>;

function makeRequest(overrides: Partial<DragRequest> = {}): DragRequest {
  const now = Date.now();
  return {
    requestId: "req-1",
    guildId: "guild-1",
    requesterId: "100000000000000001",
    targetUserId: "100000000000000002",
    channelId: "voice-1",
    cardChannelId: "voice-1",
    cardMessageId: "msg-1",
    createdAt: now,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

function createMockServices(
  options: {
    config?: unknown;
    configError?: Error;
    takeLockResult?: (() => Promise<void>) | null;
  } = {},
) {
  let configReads = 0;
  let dataReads = 0;
  const configStore = new Map<string, unknown>();

  const services = createMockModuleServices({
    moduleName: ModuleName,
    config: {
      async get(guildId, key) {
        configReads += 1;
        if (options.configError) throw options.configError;
        if (options.config !== undefined) return options.config;
        return configStore.get(`${guildId}:${key}`);
      },
      async set(guildId, key, value) {
        configStore.set(`${guildId}:${key}`, value);
      },
      async getAll() {
        return Object.fromEntries(configStore);
      },
      async update(guildId, key, updater) {
        const scoped = `${guildId}:${key}`;
        const next = updater(configStore.get(scoped));
        configStore.set(scoped, next);
        return next;
      },
      async reset(guildId, key) {
        configStore.delete(`${guildId}:${key}`);
      },
    },
  });

  if (options.takeLockResult !== undefined) {
    services.locks.takeLock = async () => options.takeLockResult ?? null;
  }

  const guildScope = services.data.guild.bind(services.data);
  services.data.guild = (guildId: string) => {
    dataReads += 1;
    return guildScope(guildId);
  };

  return {
    services,
    getConfigReads: () => configReads,
    getDataReads: () => dataReads,
  };
}

function makePermissions(includeManageRoles = false) {
  return {
    has: (bits: bigint | bigint[]) => {
      const list = Array.isArray(bits) ? bits : [bits];
      return list.every(
        (b) =>
          b === PermissionFlagsBits.ViewChannel ||
          b === PermissionFlagsBits.Connect ||
          b === PermissionFlagsBits.MoveMembers ||
          b === PermissionFlagsBits.SendMessages ||
          (includeManageRoles && b === PermissionFlagsBits.ManageRoles),
      );
    },
  };
}

describe("claimPendingRequest", () => {
  it("returns null when no pending request exists", async () => {
    const { services } = createMockServices();
    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "100000000000000001",
      "req-1",
    );
    expect(claimed).toBeNull();
  });

  it("claims and removes matching pending request", async () => {
    const { services } = createMockServices();
    const request = makeRequest({ requestId: "req-1" });
    await savePendingRequest(services, request, 60_000);

    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "100000000000000001",
      "req-1",
    );

    expect(claimed).toEqual(request);
    expect(
      await getPendingRequest(services, "guild-1", "100000000000000001"),
    ).toBeNull();
  });

  it("does not claim when stored requestId mismatches expected requestId", async () => {
    const { services } = createMockServices();
    const replacement = makeRequest({ requestId: "req-2" });
    await savePendingRequest(services, replacement, 60_000);

    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "100000000000000001",
      "req-1",
    );

    expect(claimed).toBeNull();
    expect(
      await getPendingRequest(services, "guild-1", "100000000000000001"),
    ).toEqual(replacement);
  });
});

describe("getConfig", () => {
  it("returns validated config values from the guild config", async () => {
    const { services, getConfigReads } = createMockServices({
      config: {
        requestChannelId: "123456789012345678",
        timeoutMinutes: "15",
        blacklistRoleIds: ["999"],
      },
    });

    const config = await getConfig(services, "guild-1");

    expect(config).toEqual({
      requestChannelId: "123456789012345678",
      timeoutMinutes: 15,
      blacklistRoleIds: ["999"],
    });
    expect(getConfigReads()).toBe(1);
  });

  it("returns schema defaults when no config is stored", async () => {
    const { services } = createMockServices();

    expect(await getConfig(services, "guild-1")).toEqual({
      requestChannelId: null,
      timeoutMinutes: 10,
      blacklistRoleIds: [],
    });
  });

  it("returns defaults when the config read fails", async () => {
    const { services } = createMockServices({
      configError: new Error("db unavailable"),
    });

    const config = await getConfig(services, "guild-1");

    expect(config).toEqual({
      requestChannelId: null,
      timeoutMinutes: 10,
      blacklistRoleIds: [],
    });
  });

  it("persists config through the guild config key", async () => {
    const { services } = createMockServices();

    await services.config.set("guild-1", ConfigKey, {
      requestChannelId: "text-1",
      timeoutMinutes: 5,
      blacklistRoleIds: [],
    });

    expect(await getConfig(services, "guild-1")).toEqual({
      requestChannelId: "text-1",
      timeoutMinutes: 5,
      blacklistRoleIds: [],
    });
  });
});

describe("dragme message listener", () => {
  it("sends request card to target VC and prevents duplicates on rapid double-mention", async () => {
    const { services } = createMockServices({
      config: {
        requestChannelId: "text-1",
        timeoutMinutes: 10,
        blacklistRoleIds: [],
      },
    });

    let vcSendCalls = 0;
    let deletedMentions = 0;
    const sentToVc: unknown[] = [];
    const notices: string[] = [];

    const requesterMember = {
      id: "100000000000000001",
      roles: { cache: new Map() },
      voice: { channelId: "voice-other" },
    };

    const targetMember = {
      id: "100000000000000002",
      voice: { channelId: "voice-1" },
    };

    const botMember = { id: "100000000000000099" };

    const voiceChannel = {
      id: "voice-1",
      type: ChannelType.GuildVoice,
      userLimit: 0,
      members: new Map([["100000000000000002", targetMember]]),
      isTextBased: () => true,
      permissionsFor: () => makePermissions(),
      send: async (payload: unknown) => {
        vcSendCalls += 1;
        sentToVc.push(payload);
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          id: `msg-${vcSendCalls}`,
          delete: async () => undefined,
        };
      },
    };

    const requestChannel = {
      isTextBased: () => true,
      send: async (payload: unknown) => {
        notices.push(JSON.stringify(payload));
        return {
          delete: async () => undefined,
        };
      },
    };

    const guild = {
      id: "guild-1",
      members: {
        me: botMember,
        cache: new Map([["100000000000000001", requesterMember]]),
        fetch: async (id: string) =>
          id === "100000000000000001" ? requesterMember : targetMember,
        fetchMe: async () => botMember,
      },
      channels: {
        fetch: async (id: string) => (id === "voice-1" ? voiceChannel : null),
      },
    };

    const makeMessage = () =>
      ({
        partial: false,
        inGuild: () => true,
        guild,
        channel: requestChannel,
        channelId: "text-1",
        author: { id: "100000000000000001", bot: false },
        system: false,
        webhookId: null,
        mentions: {
          users: new Map([
            ["100000000000000002", { id: "100000000000000002", bot: false }],
          ]),
        },
        delete: async () => {
          deletedMentions += 1;
        },
      }) as unknown as Parameters<typeof messageCreateListener.handler>[0];

    await Promise.all([
      handleMessageCreate(makeMessage(), services),
      handleMessageCreate(makeMessage(), services),
    ]);

    expect(deletedMentions).toBe(2);
    expect(vcSendCalls).toBe(1);
    expect(sentToVc).toHaveLength(1);
    expect(notices).toHaveLength(2);
    expect(notices.some((r) => r.includes("Request Sent"))).toBe(true);
    expect(notices.some((r) => r.includes("Already Pending"))).toBe(true);
  });

  it("ignores messages outside the configured request channel", async () => {
    const { services, getDataReads } = createMockServices({
      config: {
        requestChannelId: "text-1",
        timeoutMinutes: 10,
        blacklistRoleIds: [],
      },
    });

    const message = {
      partial: false,
      inGuild: () => true,
      guild: { id: "guild-1" },
      channelId: "text-other",
      author: { id: "100000000000000001", bot: false },
      system: false,
      webhookId: null,
      mentions: {
        users: new Map([
          ["100000000000000002", { id: "100000000000000002", bot: false }],
        ]),
      },
    } as unknown as Parameters<typeof messageCreateListener.handler>[0];

    await handleMessageCreate(message, services);
    expect(getDataReads()).toBe(0);
  });

  it("rejects when requester is not in a voice channel", async () => {
    const { services } = createMockServices({
      config: {
        requestChannelId: "text-1",
        timeoutMinutes: 10,
        blacklistRoleIds: [],
      },
    });

    const replies: string[] = [];
    const requesterMember = {
      id: "100000000000000001",
      roles: { cache: new Map() },
      voice: { channelId: null },
    };
    const targetMember = {
      id: "100000000000000002",
      voice: { channelId: "voice-1" },
    };

    const guild = {
      id: "guild-1",
      members: {
        me: { id: "100000000000000099" },
        cache: new Map([["100000000000000001", requesterMember]]),
        fetch: async (id: string) =>
          id === "100000000000000001" ? requesterMember : targetMember,
        fetchMe: async () => ({ id: "100000000000000099" }),
      },
    };

    const message = {
      partial: false,
      inGuild: () => true,
      guild,
      channel: {
        isTextBased: () => true,
        send: async (payload: unknown) => {
          replies.push(JSON.stringify(payload));
          return { delete: async () => undefined };
        },
      },
      channelId: "text-1",
      author: { id: "100000000000000001", bot: false },
      system: false,
      webhookId: null,
      mentions: {
        users: new Map([
          ["100000000000000002", { id: "100000000000000002", bot: false }],
        ]),
      },
      delete: async () => undefined,
    } as unknown as Parameters<typeof messageCreateListener.handler>[0];

    await handleMessageCreate(message, services);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Join Voice First");
  });
});

describe("dragme interaction listener", () => {
  it("only allows the target user to accept and moves requester to their VC", async () => {
    const { services } = createMockServices();
    const request = makeRequest();
    await savePendingRequest(services, request, 60_000);

    let movedTo: string | null = null;
    let cardEdited = false;
    const errorReplies: string[] = [];

    const targetMember = { id: "100000000000000002" };
    const requesterMember = {
      id: "100000000000000001",
      voice: {
        channelId: "voice-other",
        setChannel: async (ch: { id: string }) => {
          movedTo = ch.id;
        },
      },
    };

    const voiceChannel = {
      id: "voice-1",
      type: ChannelType.GuildVoice,
      userLimit: 0,
      members: new Map([
        ["100000000000000002", targetMember],
        ["100000000000000003", { id: "100000000000000003" }],
      ]),
      isTextBased: () => true,
      permissionsFor: () => makePermissions(),
      messages: {
        fetch: async () => ({
          edit: async () => {
            cardEdited = true;
          },
        }),
      },
    };

    (services.client as unknown as { channels: unknown }).channels = {
      fetch: async () => voiceChannel,
    };

    const guild = {
      id: "guild-1",
      members: {
        me: { id: "100000000000000099" },
        fetch: async (id: string) =>
          id === "100000000000000001" ? requesterMember : targetMember,
      },
      channels: {
        fetch: async () => voiceChannel,
      },
    };

    // Bystander in the same VC cannot accept
    const bystanderInteraction = {
      isButton: () => true,
      inCachedGuild: () => true,
      guildId: "guild-1",
      guild,
      user: { id: "100000000000000003" },
      customId: `dragme:accept:${request.requesterId}:${request.requestId}`,
      reply: async (payload: unknown) => {
        errorReplies.push(JSON.stringify(payload));
      },
    } as unknown as Parameters<typeof interactionsListener.handler>[0];

    await handleInteractionCreate(bystanderInteraction, services);
    expect(errorReplies).toHaveLength(1);
    expect(errorReplies[0]).toContain("Not Your Request");
    expect(movedTo).toBeNull();

    // Target user accepts and requester is moved
    const targetInteraction = {
      isButton: () => true,
      inCachedGuild: () => true,
      guildId: "guild-1",
      guild,
      user: { id: "100000000000000002" },
      customId: `dragme:accept:${request.requesterId}:${request.requestId}`,
      deferUpdate: async () => undefined,
      reply: async (payload: unknown) => {
        errorReplies.push(JSON.stringify(payload));
      },
    } as unknown as Parameters<typeof interactionsListener.handler>[0];

    await handleInteractionCreate(targetInteraction, services);
    expect(movedTo as string | null).toBe("voice-1");
    expect(cardEdited).toBe(true);
    expect(
      await getPendingRequest(services, "guild-1", request.requesterId),
    ).toBeNull();
  });

  it("grants temporary access to a locked VC on accept and revokes it on voice leave", async () => {
    const { services } = createMockServices();
    const request = makeRequest();
    await savePendingRequest(services, request, 60_000);

    let grantedFor: string | null = null;
    let revokedFor: string | null = null;
    let movedTo: string | null = null;

    const targetMember = { id: "100000000000000002" };
    const requesterMember = {
      id: "100000000000000001",
      voice: {
        channelId: "voice-other",
        setChannel: async (ch: { id: string }) => {
          movedTo = ch.id;
        },
      },
    };

    const botMember = { id: "100000000000000099" };

    const voiceChannel = {
      id: "voice-1",
      type: ChannelType.GuildVoice,
      userLimit: 0,
      members: new Map([["100000000000000002", targetMember]]),
      isTextBased: () => true,
      permissionsFor: (member: { id: string }) =>
        member.id === botMember.id
          ? makePermissions(true)
          : { has: () => false },
      permissionOverwrites: {
        edit: async (userId: string) => {
          grantedFor = userId;
        },
        delete: async (userId: string) => {
          revokedFor = userId;
        },
      },
      messages: {
        fetch: async () => ({
          edit: async () => undefined,
        }),
      },
    };

    (services.client as unknown as { channels: unknown }).channels = {
      fetch: async () => voiceChannel,
    };

    const guild = {
      id: "guild-1",
      members: {
        me: botMember,
        fetch: async (id: string) =>
          id === "100000000000000001" ? requesterMember : targetMember,
      },
      channels: {
        fetch: async () => voiceChannel,
      },
    };

    const targetInteraction = {
      isButton: () => true,
      inCachedGuild: () => true,
      guildId: "guild-1",
      guild,
      user: { id: "100000000000000002" },
      customId: `dragme:accept:${request.requesterId}:${request.requestId}`,
      deferUpdate: async () => undefined,
      reply: async () => undefined,
    } as unknown as Parameters<typeof interactionsListener.handler>[0];

    await handleInteractionCreate(targetInteraction, services);

    expect(grantedFor as string | null).toBe(request.requesterId);
    expect(movedTo as string | null).toBe("voice-1");
    expect(await listTempAccess(services, "guild-1")).toHaveLength(1);

    await handleVoiceStateUpdate(
      { id: request.requesterId, channelId: "voice-1", guild } as unknown as VoiceState,
      { id: request.requesterId, channelId: null, guild } as unknown as VoiceState,
      services,
    );

    expect(revokedFor as string | null).toBe(request.requesterId);
    expect(await listTempAccess(services, "guild-1")).toHaveLength(0);
  });
});

describe("expireSweepTask lock", () => {
  it("skips sweep when distributed lock is already held", async () => {
    const { services, getDataReads } = createMockServices({
      takeLockResult: null,
    });

    await expireSweepTask.handler(services);

    expect(getDataReads()).toBe(0);
  });
});
