import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import type { Client, Message } from "discord.js";
import { ConfigKey, ModuleName, StateKey } from "../constants.js";
import { messageCreateListener } from "../listeners/message-create.js";
import { type ThreadState, ThreadStateSchema } from "../state.js";
import { cleanupTask } from "../tasks/cleanup.js";

async function createTestServices(options?: {
  initialState?: ThreadState | null;
  threadId?: string;
  cachedChannels?: Map<string, unknown>;
  onFetchChannel?: (id: string) => Promise<unknown>;
  onModuleDataGet?: () => void;
  onModuleDataSet?: (value: unknown) => void;
  onModuleDataDelete?: (targetId: string) => void;
  onConfigRead?: () => void;
  distributedCache?: boolean;
}): Promise<ModuleServices> {
  const base = createMockModuleServices({
    moduleName: ModuleName,
    client: {
      guilds: {
        cache: new Map([["guild-1", { id: "guild-1" }]]),
      },
      channels: {
        cache: options?.cachedChannels ?? new Map(),
        fetch: async (id: string) =>
          options?.onFetchChannel ? options.onFetchChannel(id) : null,
      },
    } as unknown as Partial<Client>,
  });

  if (options?.distributedCache) {
    (base.helpers.cache as { distributed: boolean }).distributed = true;
  }

  await base.moduleConfig.save("guild-1", ModuleName, ConfigKey, {
    enabledChannelIds: ["parent-1"],
    inactiveDurationMinutes: 30,
    action: "archive",
  });

  const targetId = options?.threadId ?? "thread-1";
  if (options?.initialState) {
    await base.helpers.moduleData.set(
      "guild-1",
      ModuleName,
      targetId,
      StateKey,
      options.initialState,
    );
  }

  base.helpers.moduleData.list = (async () => {
    const current = await base.helpers.moduleData.get<ThreadState>(
      "guild-1",
      ModuleName,
      targetId,
      StateKey,
    );
    return current
      ? [
          {
            guildId: "guild-1",
            moduleName: ModuleName,
            targetId,
            key: StateKey,
            value: current,
            expiresAt: null,
          },
        ]
      : [];
  }) as unknown as typeof base.helpers.moduleData.list;

  const origRead = base.moduleConfig.read.bind(base.moduleConfig);
  base.moduleConfig.read = async (guildId, mod, key) => {
    options?.onConfigRead?.();
    return origRead(guildId, mod, key);
  };

  const origGet = base.helpers.moduleData.get.bind(base.helpers.moduleData);
  base.helpers.moduleData.get = async (guildId, mod, targetId, key) => {
    options?.onModuleDataGet?.();
    return origGet(guildId, mod, targetId, key);
  };

  const origSet = base.helpers.moduleData.set.bind(base.helpers.moduleData);
  base.helpers.moduleData.set = async (
    guildId,
    mod,
    targetId,
    key,
    value,
    opts,
  ) => {
    options?.onModuleDataSet?.(value);
    return origSet(guildId, mod, targetId, key, value, opts);
  };

  const origDelete = base.helpers.moduleData.delete.bind(
    base.helpers.moduleData,
  );
  base.helpers.moduleData.delete = async (guildId, mod, targetId, key) => {
    options?.onModuleDataDelete?.(targetId);
    return origDelete(guildId, mod, targetId, key);
  };

  return base;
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

const handleMessageCreate = messageCreateListener.handler as (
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
  it("short-circuits on setNx debounce marker before calling moduleData.get", async () => {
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
      distributedCache: true,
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
