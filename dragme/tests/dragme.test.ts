import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { dragmeCommand } from "../commands/dragme.js";
import { getConfig } from "../config.js";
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

function createMockServices(options: {
  config?: unknown;
  configError?: Error;
  withCache?: boolean;
  distributedLock?: boolean;
  takeLockResult?: (() => Promise<void>) | null;
} = {}) {
  let configReads = 0;
  let listCalls = 0;

  const services = createMockModuleServices({
    moduleName: ModuleName,
    ...(options.withCache === false ? { cache: undefined } : {}),
    moduleConfig: {
      read: async () => {
        configReads += 1;
        if (options.configError) throw options.configError;
        return options.config ?? {};
      },
    },
  });

  if (options.distributedLock !== undefined) {
    (services.helpers.cache as { distributed: boolean }).distributed =
      options.distributedLock;
  }
  if (options.takeLockResult !== undefined) {
    services.helpers.cache.takeLock = async () =>
      options.takeLockResult ?? null;
  }

  const baseTakeIf = services.helpers.moduleData.takeIf.bind(
    services.helpers.moduleData,
  );
  services.helpers.moduleData.takeIf = (async <T>(
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
    match: Record<string, unknown> | ((value: T) => boolean),
  ) => {
    const predicate =
      typeof match === "function"
        ? match
        : (value: T) =>
            Boolean(value && typeof value === "object") &&
            Object.entries(match).every(
              ([k, v]) => (value as Record<string, unknown>)[k] === v,
            );
    return baseTakeIf<T>(guildId, moduleName, targetId, key, predicate);
  }) as typeof services.helpers.moduleData.takeIf;

  const baseList = services.helpers.moduleData.list.bind(
    services.helpers.moduleData,
  );
  services.helpers.moduleData.list = (async (query) => {
    listCalls += 1;
    return baseList(query);
  }) as typeof services.helpers.moduleData.list;

  return {
    services,
    getConfigReads: () => configReads,
    getListCalls: () => listCalls,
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
  it("caches config reads when services.cache is present", async () => {
    const { services, getConfigReads } = createMockServices({
      config: {
        requestChannelId: "123456789012345678",
        timeoutMinutes: 15,
        blacklistRoleIds: ["999"],
      },
      withCache: true,
    });

    const first = await getConfig(services, "guild-1");
    const second = await getConfig(services, "guild-1");

    expect(first).toEqual({
      requestChannelId: "123456789012345678",
      timeoutMinutes: 15,
      blacklistRoleIds: ["999"],
    });
    expect(second).toEqual(first);
    expect(getConfigReads()).toBe(1);
  });

  it("returns defaults when moduleConfig.read fails", async () => {
    const { services } = createMockServices({
      configError: new Error("db unavailable"),
      withCache: true,
    });

    const config = await getConfig(services, "guild-1");

    expect(config).toEqual({
      requestChannelId: null,
      timeoutMinutes: 10,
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
      withCache: true,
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
    const { services, getListCalls } = createMockServices({
      distributedLock: true,
      takeLockResult: null,
    });

    await expireSweepTask.handler(services);

    expect(getListCalls()).toBe(0);
  });
});
