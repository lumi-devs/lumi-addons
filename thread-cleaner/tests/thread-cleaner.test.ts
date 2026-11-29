import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import type { Message } from "discord.js";
import { ModuleName, StateKey } from "../constants.js";
import { messageCreateListener } from "../listeners/message-create.js";
import { ThreadStateSchema, type ThreadState } from "../state.js";
import { cleanupTask } from "../tasks/cleanup.js";

function createMockServices(options?: {
  setNxImpl?: (key: string, value: string, ttlMs: number) => Promise<boolean>;
  initialState?: ThreadState | null;
  listEntries?: Array<{
    guildId: string;
    targetId: string;
    key: string;
    value: unknown;
  }>;
  cachedChannels?: Map<string, unknown>;
  fetchedChannel?: unknown;
  onFetchChannel?: (id: string) => Promise<unknown>;
  onModuleDataGet?: () => void;
  onModuleDataSet?: (value: unknown) => void;
  onModuleDataDelete?: (targetId: string) => void;
  onConfigRead?: () => void;
  distributedCache?: boolean;
}) {
  let state = options?.initialState ?? null;
  const cacheMap = new Map<string, unknown>();
  const locks = new Set<string>();

  const services = {
    moduleName: ModuleName,
    modules: {
      isEnabled: () => true,
    },
    observability: {
      logger: {
        warn: () => undefined,
        info: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
    },
    moduleConfig: {
      read: async () => {
        options?.onConfigRead?.();
        return {
          enabledChannelIds: ["parent-1"],
          inactiveDurationMinutes: 30,
          action: "archive",
        };
      },
    },
    cache: {
      getOrLoad: async (
        key: string,
        _ttlMs: number,
        loader: () => Promise<unknown>,
      ) => {
        if (cacheMap.has(key)) return cacheMap.get(key);
        const loaded = await loader();
        cacheMap.set(key, loaded);
        return loaded;
      },
    },
    helpers: {
      cache: {
        distributed: options?.distributedCache ?? false,
        setNx:
          options?.setNxImpl ??
          (async () => true),
        takeLock: async (key: string) => {
          if (locks.has(key)) return null;
          locks.add(key);
          return async () => {
            locks.delete(key);
          };
        },
      },
      moduleData: {
        get: async () => {
          options?.onModuleDataGet?.();
          return state;
        },
        set: async (
          _guildId: string,
          _moduleName: string,
          _targetId: string,
          _key: string,
          value: unknown,
        ) => {
          options?.onModuleDataSet?.(value);
          state = value as ThreadState;
        },
        delete: async (
          _guildId: string,
          _moduleName: string,
          targetId: string,
        ) => {
          options?.onModuleDataDelete?.(targetId);
          state = null;
        },
        list: async () => options?.listEntries ?? [],
      },
    },
    client: {
      guilds: {
        cache: new Map([["guild-1", { id: "guild-1" }]]),
      },
      channels: {
        cache: options?.cachedChannels ?? new Map(),
        fetch: async (id: string) => {
          if (options?.onFetchChannel) return options.onFetchChannel(id);
          return options?.fetchedChannel ?? null;
        },
      },
    },
  };

  return services as unknown as ModuleServices;
}

function createThreadMessage(guildId = "guild-1", threadId = "thread-1"): Message {
  return {
    guildId,
    inGuild: () => true,
    channel: {
      id: threadId,
      isThread: () => true,
    },
  } as unknown as Message;
}

describe("ThreadStateSchema", () => {
  it("accepts valid archive and lock states", () => {
    const validArchive = ThreadStateSchema.safeParse({
      parentId: "parent-1",
      dueAt: Date.now() + 60_000,
      action: "archive",
      createdAt: Date.now(),
    });
    expect(validArchive.success).toBe(true);

    const validLock = ThreadStateSchema.safeParse({
      parentId: "parent-1",
      dueAt: Date.now() + 60_000,
      action: "lock",
      createdAt: Date.now(),
    });
    expect(validLock.success).toBe(true);
  });

  it("rejects invalid fields", () => {
    expect(
      ThreadStateSchema.safeParse({
        parentId: "",
        dueAt: 1000,
        action: "archive",
        createdAt: 500,
      }).success,
    ).toBe(false);

    expect(
      ThreadStateSchema.safeParse({
        parentId: "parent-1",
        dueAt: Number.POSITIVE_INFINITY,
        action: "archive",
        createdAt: 500,
      }).success,
    ).toBe(false);

    expect(
      ThreadStateSchema.safeParse({
        parentId: "parent-1",
        dueAt: 1000,
        action: "delete",
        createdAt: 500,
      }).success,
    ).toBe(false);
  });
});

describe("messageCreateListener", () => {
  it("short-circuits on setNx debounce marker before calling moduleData.get", async () => {
    let dbReads = 0;
    let dbWrites = 0;
    const seenKeys = new Set<string>();

    const services = createMockServices({
      initialState: {
        parentId: "parent-1",
        dueAt: Date.now() + 1_000,
        action: "archive",
        createdAt: Date.now() - 10_000,
      },
      setNxImpl: async (key) => {
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      onModuleDataGet: () => {
        dbReads += 1;
      },
      onModuleDataSet: () => {
        dbWrites += 1;
      },
    });

    const msg = createThreadMessage();
    await messageCreateListener.handler(msg, services);
    await messageCreateListener.handler(msg, services);
    await messageCreateListener.handler(msg, services);

    expect(dbReads).toBe(1);
    expect(dbWrites).toBe(1);
  });

  it("skips config read and write when thread is untracked", async () => {
    let dbReads = 0;
    let dbWrites = 0;
    let configReads = 0;

    const services = createMockServices({
      initialState: null,
      onModuleDataGet: () => {
        dbReads += 1;
      },
      onModuleDataSet: () => {
        dbWrites += 1;
      },
      onConfigRead: () => {
        configReads += 1;
      },
    });

    await messageCreateListener.handler(createThreadMessage(), services);

    expect(dbReads).toBe(1);
    expect(dbWrites).toBe(0);
    expect(configReads).toBe(0);
  });
});

describe("cleanupTask", () => {
  it("prevents concurrent cleanupTask runs on the same guild via per-guild lock", async () => {
    let fetchCount = 0;
    let deleteCount = 0;
    let archiveCount = 0;

    const dueState: ThreadState = {
      parentId: "parent-1",
      dueAt: Date.now() - 1_000,
      action: "archive",
      createdAt: Date.now() - 60_000,
    };

    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();

    const services = createMockServices({
      distributedCache: true,
      initialState: dueState,
      listEntries: [
        {
          guildId: "guild-1",
          targetId: "thread-1",
          key: StateKey,
          value: dueState,
        },
      ],
      onFetchChannel: async () => {
        fetchCount += 1;
        await gate;
        return {
          isThread: () => true,
          archived: false,
          setLocked: async () => undefined,
          setArchived: async () => {
            archiveCount += 1;
          },
        };
      },
      onModuleDataDelete: () => {
        deleteCount += 1;
      },
    });

    const first = cleanupTask.handler(services);
    await Promise.resolve();
    const second = cleanupTask.handler(services);
    openGate();

    await Promise.all([first, second]);

    expect(fetchCount).toBe(1);
    expect(archiveCount).toBe(1);
    expect(deleteCount).toBe(1);
  });

  it("skips channels.fetch when cached thread is already archived", async () => {
    let fetchCount = 0;
    let deletedTarget = null as string | null;

    const dueState: ThreadState = {
      parentId: "parent-1",
      dueAt: Date.now() - 1_000,
      action: "archive",
      createdAt: Date.now() - 60_000,
    };

    const cachedChannels = new Map<string, unknown>([
      [
        "thread-archived",
        {
          isThread: () => true,
          archived: true,
        },
      ],
    ]);

    const services = createMockServices({
      initialState: dueState,
      cachedChannels,
      listEntries: [
        {
          guildId: "guild-1",
          targetId: "thread-archived",
          key: StateKey,
          value: dueState,
        },
      ],
      onFetchChannel: async () => {
        fetchCount += 1;
        return null;
      },
      onModuleDataDelete: (targetId) => {
        deletedTarget = targetId;
      },
    });

    await cleanupTask.handler(services);

    expect(fetchCount).toBe(0);
    expect(deletedTarget).toBe("thread-archived");
  });
});
