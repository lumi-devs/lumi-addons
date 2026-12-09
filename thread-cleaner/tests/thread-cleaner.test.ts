import { describe, expect, it } from "bun:test";
import type { ModuleServices, ScopedDataAccessor } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { type Client, Collection, type Message } from "discord.js";
import { ConfigKey, ModuleName } from "../constants.js";
import { messageCreateListener } from "../listeners/message-create.js";
import { type ThreadState, ThreadStateSchema } from "../state.js";
import { cleanupTask } from "../tasks/cleanup.js";

interface TestOptions {
  initialState?: ThreadState | null;
  threadId?: string;
  cachedChannels?: Map<string, unknown>;
  onFetchChannel?: (id: string) => Promise<unknown>;
  onModuleDataGet?: () => void;
  onModuleDataSet?: (value: unknown) => void;
  onModuleDataDelete?: (targetId: string) => void;
  onConfigRead?: () => void;
}

function instrumentAccessor(
  accessor: ScopedDataAccessor,
  options: TestOptions,
  threadId: string,
): ScopedDataAccessor {
  return {
    ...accessor,
    async get<T>(key: string, defaultValue?: T): Promise<T | null> {
      options.onModuleDataGet?.();
      return accessor.get<T>(key, defaultValue);
    },
    async set<T>(
      key: string,
      value: T,
      setOptions?: { ttlMs?: number },
    ): Promise<void> {
      options.onModuleDataSet?.(value);
      return accessor.set(key, value, setOptions);
    },
    async delete(key: string): Promise<boolean> {
      options.onModuleDataDelete?.(key);
      return accessor.delete(key);
    },
    async list<T>(): Promise<{
      rows: Array<{ id: string; key: string; value: T }>;
      hasMore: boolean;
    }> {
      const current = await accessor.get<ThreadState>(threadId);
      return {
        hasMore: false,
        rows: current ? [{ id: threadId, key: threadId, value: current as T }] : [],
      };
    },
  };
}

async function createTestServices(options: TestOptions = {}): Promise<ModuleServices> {
  const base = createMockModuleServices({
    moduleName: ModuleName,
    client: {
      guilds: {
        cache: new Map([["guild-1", { id: "guild-1" }]]),
      },
      channels: {
        cache: options.cachedChannels ?? new Map(),
        fetch: async (id: string) =>
          options.onFetchChannel ? options.onFetchChannel(id) : null,
      },
    } as unknown as Partial<Client>,
  });

  await base.config.set("guild-1", ConfigKey, {
    enabledChannelIds: ["parent-1"],
    inactiveDurationMinutes: 30,
    action: "archive",
  });

  const threadId = options.threadId ?? "thread-1";
  if (options.initialState) {
    await base.data.custom("threads", "guild-1").set(threadId, options.initialState);
  }

  const data = base.data;
  base.data = {
    ...data,
    custom: (namespace: string, ...ids: string[]) =>
      instrumentAccessor(data.custom(namespace, ...ids), options, threadId),
  };

  const origConfigGet = base.config.get.bind(base.config);
  base.config.get = async (guildId, key) => {
    options.onConfigRead?.();
    return origConfigGet(guildId, key);
  };

  return base;
}

function createThreadMessage(
  guildId = "guild-1",
  threadId = "thread-1",
): Message {
  return {
    guildId,
    inGuild: () => true,
    channel: {
      id: threadId,
      isThread: () => true,
    },
  } as unknown as Message;
}

const handleMessageCreate = messageCreateListener.handler as unknown as (
  message: Message,
  services: ModuleServices,
) => Promise<void>;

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
  it("short-circuits on the debounce marker before reading thread state", async () => {
    let dbReads = 0;
    let dbWrites = 0;

    const services = await createTestServices({
      initialState: {
        parentId: "parent-1",
        dueAt: Date.now() + 1_000,
        action: "archive",
        createdAt: Date.now() - 10_000,
      },
      onModuleDataGet: () => {
        dbReads += 1;
      },
      onModuleDataSet: () => {
        dbWrites += 1;
      },
    });

    const msg = createThreadMessage();
    await handleMessageCreate(msg, services);
    await handleMessageCreate(msg, services);
    await handleMessageCreate(msg, services);

    expect(dbReads).toBe(1);
    expect(dbWrites).toBe(1);
  });

  it("skips config read and write when thread is untracked", async () => {
    let dbReads = 0;
    let dbWrites = 0;
    let configReads = 0;

    const services = await createTestServices({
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

    await handleMessageCreate(createThreadMessage(), services);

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

    const services = await createTestServices({
      initialState: dueState,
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

  it("clears human members before archiving", async () => {
    const events: string[] = [];
    const dueState: ThreadState = {
      parentId: "parent-1",
      dueAt: Date.now() - 1_000,
      action: "archive",
      createdAt: Date.now() - 60_000,
    };

    const services = await createTestServices({
      initialState: dueState,
      onFetchChannel: async () => ({
        id: "thread-1",
        guildId: "guild-1",
        isThread: () => true,
        archived: false,
        members: {
          fetch: async () =>
            new Collection([
              ["human-1", { id: "human-1", guildMember: { user: { bot: false } } }],
              ["bot-1", { id: "bot-1", guildMember: { user: { bot: true } } }],
            ]),
          remove: async (id: string) => {
            events.push(`remove:${id}`);
          },
        },
        setLocked: async () => {
          events.push("lock");
        },
        setArchived: async () => {
          events.push("archive");
        },
      }),
    });

    await cleanupTask.handler(services);

    expect(events).toEqual(["remove:human-1", "archive"]);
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

    const services = await createTestServices({
      initialState: dueState,
      threadId: "thread-archived",
      cachedChannels,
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
