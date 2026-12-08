import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { dragmeCommand } from "../commands/dragme.js";
import { ConfigKey, getConfig } from "../config.js";
import {
  claimPendingRequest,
  type DragRequest,
  getPendingRequest,
  ModuleName,
  savePendingRequest,
} from "../data.js";
import { expireSweepTask } from "../tasks/sweep.js";

function makeRequest(overrides: Partial<DragRequest> = {}): DragRequest {
  const now = Date.now();
  return {
    requestId: "req-1",
    guildId: "guild-1",
    requesterId: "user-1",
    targetUserId: "user-2",
    channelId: "voice-1",
    cardChannelId: "text-1",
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
    distributedLock?: boolean;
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

  if (options.distributedLock !== undefined) {
    (services.locks as { distributed: boolean }).distributed =
      options.distributedLock;
  }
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

describe("claimPendingRequest", () => {
  it("returns null when no pending request exists", async () => {
    const { services } = createMockServices();
    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "user-1",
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
      "user-1",
      "req-1",
    );

    expect(claimed).toEqual(request);
    expect(await getPendingRequest(services, "guild-1", "user-1")).toBeNull();
  });

  it("does not claim when stored requestId mismatches expected requestId", async () => {
    const { services } = createMockServices();
    const replacement = makeRequest({ requestId: "req-2" });
    await savePendingRequest(services, replacement, 60_000);

    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "user-1",
      "req-1",
    );

    expect(claimed).toBeNull();
    expect(await getPendingRequest(services, "guild-1", "user-1")).toEqual(
      replacement,
    );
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

describe("dragme creation lock", () => {
  it("prevents duplicate cards on rapid double-invocation", async () => {
    const { services } = createMockServices({
      config: {
        requestChannelId: "text-1",
        timeoutMinutes: 10,
        blacklistRoleIds: [],
      },
    });

    let sendCalls = 0;
    const replies: string[] = [];

    const permissions = {
      has: (bits: bigint | bigint[]) => {
        const list = Array.isArray(bits) ? bits : [bits];
        return list.every(
          (b) =>
            b === PermissionFlagsBits.ViewChannel ||
            b === PermissionFlagsBits.Connect ||
            b === PermissionFlagsBits.MoveMembers ||
            b === PermissionFlagsBits.SendMessages,
        );
      },
    };

    const requesterMember = {
      id: "user-1",
      roles: { cache: new Map() },
      voice: { channelId: "voice-other" },
    };

    const targetMember = {
      id: "user-2",
      voice: { channelId: "voice-1" },
    };

    const botMember = { id: "bot-1" };

    const voiceChannel = {
      id: "voice-1",
      type: ChannelType.GuildVoice,
      userLimit: 0,
      members: new Map([["user-2", targetMember]]),
      permissionsFor: () => permissions,
    };

    const requestChannel = {
      id: "text-1",
      isTextBased: () => true,
      permissionsFor: () => permissions,
      send: async () => {
        sendCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          id: `msg-${sendCalls}`,
          delete: async () => undefined,
        };
      },
    };

    const guild = {
      id: "guild-1",
      members: {
        me: botMember,
        cache: new Map([["user-1", requesterMember]]),
        fetch: async (id: string) =>
          id === "user-1" ? requesterMember : targetMember,
        fetchMe: async () => botMember,
      },
      channels: {
        fetch: async (id: string) =>
          id === "voice-1" ? voiceChannel : requestChannel,
      },
    };

    const makeInteraction = () =>
      ({
        guild,
        guildId: "guild-1",
        user: { id: "user-1" },
        options: {
          getUser: () => ({ id: "user-2" }),
          getChannel: () => ({ id: "voice-1" }),
        },
        reply: async (payload: unknown) => {
          replies.push(JSON.stringify(payload));
        },
      }) as unknown as Parameters<typeof dragmeCommand.execute>[0];

    await Promise.all([
      dragmeCommand.execute(makeInteraction(), services),
      dragmeCommand.execute(makeInteraction(), services),
    ]);

    expect(sendCalls).toBe(1);
    expect(replies).toHaveLength(2);
    expect(replies.some((r) => r.includes("Request Posted"))).toBe(true);
    expect(replies.some((r) => r.includes("Already Pending"))).toBe(true);
  });

  it("throws via requireGuild when invoked outside a guild", async () => {
    const { services } = createMockServices();
    const interaction = {
      guild: null,
      guildId: null,
    } as unknown as Parameters<typeof dragmeCommand.execute>[0];

    await expect(dragmeCommand.execute(interaction, services)).rejects.toThrow(
      "Drag requests only work in servers.",
    );
  });
});

describe("expireSweepTask lock", () => {
  it("skips sweep when distributed lock is already held", async () => {
    const { services, getDataReads } = createMockServices({
      distributedLock: true,
      takeLockResult: null,
    });

    await expireSweepTask.handler(services);

    expect(getDataReads()).toBe(0);
  });
});
