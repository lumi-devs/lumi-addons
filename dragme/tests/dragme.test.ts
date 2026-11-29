import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { dragmeCommand } from "../commands/dragme.js";
import { getConfig } from "../config.js";
import {
  claimPendingRequest,
  type DragRequest,
  ModuleName,
  PendingKey,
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
  const store = new Map<string, DragRequest>();
  const cacheStore = new Map<string, unknown>();
  let configReads = 0;
  let listCalls = 0;

  const keyOf = (guildId: string, targetId: string, key: string) =>
    `${guildId}:${targetId}:${key}`;

  const services = {
    moduleName: ModuleName,
    modules: {
      isEnabled: () => true,
    },
    observability: {
      logger: {
        warn: () => undefined,
        error: () => undefined,
      },
    },
    moduleConfig: {
      read: async () => {
        configReads += 1;
        if (options.configError) throw options.configError;
        return options.config ?? {};
      },
    },
    cache: options.withCache
      ? {
          getOrLoad: async (
            key: string,
            _ttlMs: number,
            loader: () => Promise<unknown>,
          ) => {
            if (cacheStore.has(key)) return cacheStore.get(key);
            const value = await loader();
            cacheStore.set(key, value);
            return value;
          },
        }
      : undefined,
    helpers: {
      cache: {
        distributed: options.distributedLock ?? false,
        takeLock: async () => options.takeLockResult ?? null,
      },
      moduleData: {
        get: async <T>(
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ): Promise<T | null> => {
          return (store.get(keyOf(guildId, targetId, key)) as T) ?? null;
        },
        set: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
          value: DragRequest,
        ) => {
          store.set(keyOf(guildId, targetId, key), value);
        },
        take: async <T>(
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ): Promise<T | null> => {
          const fullKey = keyOf(guildId, targetId, key);
          const value = store.get(fullKey) ?? null;
          store.delete(fullKey);
          return value as T | null;
        },
        delete: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ) => {
          return store.delete(keyOf(guildId, targetId, key)) ? 1 : 0;
        },
        list: async () => {
          listCalls += 1;
          return [];
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    store,
    keyOf,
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
    const { services, store, keyOf } = createMockServices();
    const request = makeRequest({ requestId: "req-1" });
    store.set(keyOf("guild-1", "user-1", PendingKey), request);

    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "user-1",
      "req-1",
    );

    expect(claimed).toEqual(request);
    expect(store.has(keyOf("guild-1", "user-1", PendingKey))).toBe(false);
  });

  it("rolls back when taken requestId mismatches expected requestId", async () => {
    const { services, store, keyOf } = createMockServices();
    const stale = makeRequest({ requestId: "req-1" });
    const replacement = makeRequest({ requestId: "req-2" });
    store.set(keyOf("guild-1", "user-1", PendingKey), replacement);

    const originalGet = services.helpers.moduleData.get;
    let getCalls = 0;
    services.helpers.moduleData.get = (async (...args: Parameters<typeof originalGet>) => {
      getCalls += 1;
      if (getCalls === 1) return stale;
      return originalGet(...args);
    }) as typeof originalGet;

    const claimed = await claimPendingRequest(
      services,
      "guild-1",
      "user-1",
      "req-1",
    );

    expect(claimed).toBeNull();
    expect(store.get(keyOf("guild-1", "user-1", PendingKey))).toEqual(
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
