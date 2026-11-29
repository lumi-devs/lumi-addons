import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { ChannelType, MessageFlags, type VoiceState } from "discord.js";
import { loungeCommand } from "../commands/lounge.js";
import {
  allBusy,
  getConfig,
  loungeName,
  type ManagedGroup,
  ModuleName,
  nextFreeNumber,
  readStats,
  writeGroup,
} from "../data.js";
import { handleVoiceState, reconcileGuild } from "../lounge.js";

function createMockChannel(options: {
  id: string;
  name?: string;
  memberIds?: string[];
  userLimit?: number;
  deletedTracker?: string[];
}) {
  const members = new Map(
    (options.memberIds ?? []).map((id) => [id, { id }]),
  );
  return {
    id: options.id,
    name: options.name ?? options.id,
    type: ChannelType.GuildVoice,
    parentId: "cat-1",
    bitrate: 64000,
    userLimit: options.userLimit ?? 0,
    rtcRegion: null,
    members,
    permissionOverwrites: { cache: { map: () => [] } },
    delete: async () => {
      options.deletedTracker?.push(options.id);
    },
  };
}

function createMockGuild(options: {
  id?: string;
  channels?: ReturnType<typeof createMockChannel>[];
  createdTracker?: Array<{ id: string; name: string }>;
}) {
  const channelMap = new Map(
    (options.channels ?? []).map((channel) => [channel.id, channel]),
  );
  let nextCreatedIndex = 1;

  return {
    id: options.id ?? "guild-1",
    channels: {
      cache: channelMap,
      fetch: async (id: string) => channelMap.get(id) ?? null,
      create: async (opts: { name: string }) => {
        const id = `created-${nextCreatedIndex++}`;
        const created = createMockChannel({ id, name: opts.name });
        channelMap.set(id, created);
        options.createdTracker?.push({ id, name: opts.name });
        return created;
      },
    },
  };
}

function createMockServices(options: {
  config?: unknown;
  configError?: Error;
  withCache?: boolean;
  moduleEnabled?: boolean;
  guild?: ReturnType<typeof createMockGuild>;
} = {}) {
  const store = new Map<string, unknown>();
  const cacheStore = new Map<string, unknown>();
  const nxStore = new Set<string>();
  let configReads = 0;
  let listCalls = 0;

  const keyOf = (guildId: string, targetId: string, key: string) =>
    `${guildId}:${targetId}:${key}`;

  const services = {
    moduleName: ModuleName,
    modules: {
      isEnabled: () => options.moduleEnabled ?? true,
    },
    observability: {
      logger: {
        debug: () => undefined,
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
    client: {
      guilds: {
        cache: new Map(
          options.guild ? [[options.guild.id, options.guild]] : [],
        ),
        fetch: async (id: string) =>
          options.guild?.id === id ? options.guild : null,
      },
    },
    helpers: {
      cache: {
        distributed: false,
        takeLock: async () => async () => undefined,
        setNx: async (key: string) => {
          if (nxStore.has(key)) return false;
          nxStore.add(key);
          return true;
        },
        del: async (key: string) => {
          nxStore.delete(key);
        },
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
          value: unknown,
        ) => {
          store.set(keyOf(guildId, targetId, key), value);
        },
        delete: async (
          guildId: string,
          _moduleName: string,
          targetId: string,
          key: string,
        ) => {
          return store.delete(keyOf(guildId, targetId, key)) ? 1 : 0;
        },
        list: async <T>(query: {
          guildId: string;
          targetId: string;
          prefix?: string;
        }) => {
          listCalls += 1;
          const prefix = `${query.guildId}:${query.targetId}:${query.prefix ?? ""}`;
          const rows: Array<{ key: string; value: T }> = [];
          for (const [fullKey, value] of store.entries()) {
            if (fullKey.startsWith(prefix)) {
              const key = fullKey.slice(
                `${query.guildId}:${query.targetId}:`.length,
              );
              rows.push({ key, value: value as T });
            }
          }
          return rows;
        },
      },
    },
  } as unknown as ModuleServices;

  return {
    services,
    store,
    getConfigReads: () => configReads,
    getListCalls: () => listCalls,
  };
}

describe("loungeName", () => {
  it("replaces {n} with number", () => {
    expect(loungeName("Lounge {n}", 1)).toBe("Lounge 1");
    expect(loungeName("Lounge {n}", 42)).toBe("Lounge 42");
  });

  it("replaces multiple {n} occurrences", () => {
    expect(loungeName("#{n} Lounge {n}", 3)).toBe("#3 Lounge 3");
  });

  it("handles template without {n}", () => {
    expect(loungeName("Static Name", 5)).toBe("Static Name");
  });

  it("handles empty template", () => {
    expect(loungeName("", 1)).toBe("");
  });
});

describe("nextFreeNumber", () => {
  it("returns 1 for empty array", () => {
    expect(nextFreeNumber([])).toBe(1);
  });

  it("returns 1 when 1 is not used", () => {
    expect(nextFreeNumber([2, 3, 4])).toBe(1);
  });

  it("finds first gap in sequential numbers", () => {
    expect(nextFreeNumber([1, 2, 4, 5])).toBe(3);
  });

  it("returns next number when all sequential", () => {
    expect(nextFreeNumber([1, 2, 3])).toBe(4);
  });

  it("handles duplicates in input", () => {
    expect(nextFreeNumber([1, 1, 2, 3])).toBe(4);
  });

  it("handles unsorted input", () => {
    expect(nextFreeNumber([5, 1, 3])).toBe(2);
  });

  it("handles large numbers", () => {
    expect(nextFreeNumber([1, 2, 999])).toBe(3);
  });
});

describe("allBusy", () => {
  it("returns false for empty counts", () => {
    expect(allBusy([], 2)).toBe(false);
  });

  it("returns true when all counts meet threshold", () => {
    expect(allBusy([2, 2, 3], 2)).toBe(true);
  });

  it("returns false when any count below threshold", () => {
    expect(allBusy([2, 1, 3], 2)).toBe(false);
  });

  it("returns true when single count meets threshold", () => {
    expect(allBusy([5], 3)).toBe(true);
  });

  it("returns false when single count below threshold", () => {
    expect(allBusy([2], 3)).toBe(false);
  });
});

describe("getConfig", () => {
  it("caches config reads via readTypedConfig when services.cache is present", async () => {
    const { services, getConfigReads } = createMockServices({
      withCache: true,
      config: {
        baseChannelIds: ["base-1", "base-1", "base-2"],
        busyThreshold: 3,
      },
    });

    const first = await getConfig(services, "guild-1");
    const second = await getConfig(services, "guild-1");

    expect(getConfigReads()).toBe(1);
    expect(first?.baseChannelIds).toEqual(["base-1", "base-2"]);
    expect(first?.busyThreshold).toBe(3);
    expect(second).toEqual(first);
  });

  it("returns null when config validation fails", async () => {
    const { services } = createMockServices({
      config: { busyThreshold: 0 },
    });

    expect(await getConfig(services, "guild-1")).toBeNull();
  });

  it("returns null when config read throws", async () => {
    const { services } = createMockServices({
      configError: new Error("read failure"),
    });

    expect(await getConfig(services, "guild-1")).toBeNull();
  });
});

describe("handleVoiceState", () => {
  it("creates an extra lounge when base is busy without N+1 listGroups calls", async () => {
    const createdTracker: Array<{ id: string; name: string }> = [];
    const base = createMockChannel({
      id: "base-1",
      name: "Lounge",
      memberIds: ["u1", "u2"],
    });
    const guild = createMockGuild({
      channels: [base],
      createdTracker,
    });
    const { services, store, getListCalls } = createMockServices({
      guild,
      config: {
        baseChannelIds: ["base-1"],
        busyThreshold: 2,
        maxExtras: 3,
        nameTemplate: "Lounge {n}",
        creationCooldownSeconds: 0,
      },
    });

    const movedTo: string[] = [];
    const oldState = { guild, channelId: null } as unknown as VoiceState;
    const newState = {
      guild,
      channelId: "base-1",
      member: {
        id: "u2",
        voice: {
          channelId: "base-1",
          setChannel: async (id: string) => {
            movedTo.push(id);
            base.members.delete("u2");
            const target = guild.channels.cache.get(id);
            target?.members.set("u2", { id: "u2" });
          },
        },
      },
    } as unknown as VoiceState;

    await handleVoiceState(services, oldState, newState);

    expect(getListCalls()).toBe(1);
    expect(createdTracker).toEqual([{ id: "created-1", name: "Lounge 1" }]);
    expect(movedTo).toEqual(["created-1"]);

    const savedGroup = store.get("guild-1:_:group:base-1") as ManagedGroup;
    expect(savedGroup).toEqual({
      baseId: "base-1",
      extras: [{ channelId: "created-1", number: 1 }],
    });

    const stats = await readStats(services, "guild-1");
    expect(stats).toEqual({ creations: 1, deletions: 0, peakUsers: 2 });
  });

  it("preserves remaining extra numbers on departure to avoid renumbering desync", async () => {
    const deletedTracker: string[] = [];
    const createdTracker: Array<{ id: string; name: string }> = [];
    const base = createMockChannel({
      id: "base-1",
      memberIds: ["u1", "u2"],
    });
    const extra1 = createMockChannel({
      id: "extra-1",
      name: "Lounge 1",
      memberIds: [],
      deletedTracker,
    });
    const extra2 = createMockChannel({
      id: "extra-2",
      name: "Lounge 2",
      memberIds: ["u3", "u4"],
      deletedTracker,
    });
    const guild = createMockGuild({
      channels: [base, extra1, extra2],
      createdTracker,
    });
    const { services, store } = createMockServices({
      guild,
      config: {
        baseChannelIds: ["base-1"],
        busyThreshold: 2,
        maxExtras: 3,
        nameTemplate: "Lounge {n}",
        creationCooldownSeconds: 0,
      },
    });

    await writeGroup(services, "guild-1", {
      baseId: "base-1",
      extras: [
        { channelId: "extra-1", number: 1 },
        { channelId: "extra-2", number: 2 },
      ],
    });

    // User leaves extra-1 (now empty) while extra-2 remains occupied.
    await handleVoiceState(
      services,
      { guild, channelId: "extra-1" } as unknown as VoiceState,
      { guild, channelId: null } as unknown as VoiceState,
    );

    expect(deletedTracker).toEqual(["extra-1"]);
    const groupAfterLeave = store.get(
      "guild-1:_:group:base-1",
    ) as ManagedGroup;
    expect(groupAfterLeave.extras).toEqual([
      { channelId: "extra-2", number: 2 },
    ]);

    // Next creation fills gap #1 rather than duplicating "Lounge 2".
    await handleVoiceState(
      services,
      { guild, channelId: null } as unknown as VoiceState,
      {
        guild,
        channelId: "base-1",
        member: {
          id: "u5",
          voice: {
            channelId: "base-1",
            setChannel: async () => undefined,
          },
        },
      } as unknown as VoiceState,
    );

    expect(createdTracker).toEqual([{ id: "created-1", name: "Lounge 1" }]);
  });
});

describe("reconcileGuild", () => {
  it("cleans up removed bases and empty extras with a single listGroups call", async () => {
    const deletedTracker: string[] = [];
    const base1 = createMockChannel({
      id: "base-1",
      memberIds: ["u1"],
    });
    const extraActive = createMockChannel({
      id: "extra-1",
      memberIds: ["u2"],
      deletedTracker,
    });
    const extraEmpty = createMockChannel({
      id: "extra-2",
      memberIds: [],
      deletedTracker,
    });
    const orphanExtra = createMockChannel({
      id: "extra-orphan",
      memberIds: [],
      deletedTracker,
    });
    const guild = createMockGuild({
      channels: [base1, extraActive, extraEmpty, orphanExtra],
    });
    const { services, store, getListCalls } = createMockServices({
      guild,
      config: { baseChannelIds: ["base-1"] },
    });

    await writeGroup(services, "guild-1", {
      baseId: "base-1",
      extras: [
        { channelId: "extra-1", number: 1 },
        { channelId: "extra-2", number: 2 },
      ],
    });
    await writeGroup(services, "guild-1", {
      baseId: "removed-base",
      extras: [{ channelId: "extra-orphan", number: 1 }],
    });

    const totalExtras = await reconcileGuild(services, "guild-1");

    expect(getListCalls()).toBe(1);
    expect(totalExtras).toBe(1);
    expect(deletedTracker).toEqual(["extra-orphan", "extra-2"]);
    expect(store.get("guild-1:_:group:removed-base")).toBeUndefined();
    expect(store.get("guild-1:_:group:base-1")).toEqual({
      baseId: "base-1",
      extras: [{ channelId: "extra-1", number: 1 }],
    });

    const stats = await readStats(services, "guild-1");
    expect(stats).toEqual({ creations: 0, deletions: 2, peakUsers: 2 });
  });
});

describe("loungeCommand", () => {
  it("throws requireGuildId error outside a guild", async () => {
    const { services } = createMockServices();
    const interaction = { guildId: null } as unknown as Parameters<
      typeof loungeCommand.execute
    >[0];

    await expect(
      loungeCommand.execute(interaction, services),
    ).rejects.toThrow("Lounge stats are only available inside a server.");
  });

  it("replies with an ephemeral error card when module is disabled", async () => {
    const { services } = createMockServices({ moduleEnabled: false });
    const replies: unknown[] = [];
    const interaction = {
      guildId: "guild-1",
      reply: async (payload: unknown) => {
        replies.push(payload);
      },
    } as unknown as Parameters<typeof loungeCommand.execute>[0];

    await loungeCommand.execute(interaction, services);

    expect(replies).toHaveLength(1);
    const flags = (replies[0] as { flags?: number }).flags ?? 0;
    expect((flags & MessageFlags.Ephemeral) !== 0).toBe(true);
  });

  it("defers ephemerally and edits reply without requiring ManageGuild", async () => {
    const base1 = createMockChannel({ id: "base-1", memberIds: ["u1"] });
    const guild = createMockGuild({ channels: [base1] });
    const { services } = createMockServices({
      guild,
      config: { baseChannelIds: ["base-1"] },
    });

    const deferred: unknown[] = [];
    const edited: unknown[] = [];
    const interaction = {
      guildId: "guild-1",
      memberPermissions: { has: () => false },
      deferReply: async (opts: unknown) => {
        deferred.push(opts);
      },
      editReply: async (payload: unknown) => {
        edited.push(payload);
      },
    } as unknown as Parameters<typeof loungeCommand.execute>[0];

    await loungeCommand.execute(interaction, services);

    expect(deferred).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(edited).toHaveLength(1);
  });
});
