import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import type { Guild } from "discord.js";
import { Collection } from "discord.js";
import { backfillGuild } from "../backfill.js";
import { ConfigKey, ModuleName } from "../constants.js";
import type { ThreadState } from "../state.js";

const InactiveMs = 30 * 60_000;

interface FakeThreadOptions {
  lastMessageAt?: number | null;
  fetchedAt?: number;
  createdAt?: number;
}

function fakeThread(
  id: string,
  parentId: string,
  options: FakeThreadOptions = {},
) {
  const now = Date.now();
  const fetchedAt = options.fetchedAt ?? now - 60_000;
  return {
    id,
    parentId,
    createdTimestamp: options.createdAt ?? now - 3_600_000,
    lastMessage:
      options.lastMessageAt === null
        ? null
        : { createdTimestamp: options.lastMessageAt ?? fetchedAt },
    messages: {
      async fetch() {
        return new Collection([["message-1", { createdTimestamp: fetchedAt }]]);
      },
    },
  };
}

async function setup(
  threads: ReturnType<typeof fakeThread>[],
  options: {
    enabledChannelIds?: string[];
    action?: "archive" | "lock";
    enabled?: boolean;
    tracked?: { id: string; state: ThreadState };
  } = {},
) {
  const guild = {
    id: "guild-1",
    channels: {
      async fetchActiveThreads() {
        return {
          threads: new Collection(threads.map((thread) => [thread.id, thread])),
          members: new Collection(),
        };
      },
    },
  };
  const services = createMockModuleServices({
    moduleName: ModuleName,
    client: {
      guilds: { cache: new Map([["guild-1", guild]]) },
    } as never,
    modules: { isEnabled: () => options.enabled ?? true },
  });
  await services.config.set("guild-1", ConfigKey, {
    enabledChannelIds: options.enabledChannelIds ?? ["parent-1"],
    inactiveDurationMinutes: 30,
    action: options.action ?? "archive",
  });
  if (options.tracked) {
    await services.data
      .custom("threads", "guild-1")
      .set(options.tracked.id, options.tracked.state);
  }
  return { services, guild: guild as unknown as Guild };
}

function readState(
  services: ReturnType<typeof createMockModuleServices>,
  threadId: string,
): Promise<ThreadState | null> {
  return services.data
    .custom("threads", "guild-1")
    .get<ThreadState>(threadId);
}

describe("backfillGuild", () => {
  it("tracks missing threads from their last activity", async () => {
    const activityAt = Date.now() - 10 * 60_000;
    const thread = fakeThread("thread-1", "parent-1", {
      lastMessageAt: activityAt,
      createdAt: activityAt - 3_600_000,
    });
    const { services, guild } = await setup([thread]);

    const result = await backfillGuild(services, guild);

    expect(result).toEqual({ scanned: 1, tracked: 1 });
    expect(await readState(services, "thread-1")).toEqual({
      parentId: "parent-1",
      dueAt: activityAt + InactiveMs,
      action: "archive",
      createdAt: activityAt - 3_600_000,
    });
  });

  it("uses the latest message when the last message is not cached", async () => {
    const fetchedAt = Date.now() - 5 * 60_000;
    const thread = fakeThread("thread-1", "parent-1", {
      lastMessageAt: null,
      fetchedAt,
    });
    const { services, guild } = await setup([thread]);

    await backfillGuild(services, guild);

    expect((await readState(services, "thread-1"))?.dueAt).toBe(
      fetchedAt + InactiveMs,
    );
  });

  it("keeps existing state untouched", async () => {
    const existing: ThreadState = {
      parentId: "parent-1",
      dueAt: Date.now() + 60_000,
      action: "lock",
      createdAt: Date.now() - 1_000,
    };
    const { services, guild } = await setup(
      [fakeThread("thread-1", "parent-1")],
      { tracked: { id: "thread-1", state: existing } },
    );

    const result = await backfillGuild(services, guild);

    expect(result).toEqual({ scanned: 1, tracked: 0 });
    expect(await readState(services, "thread-1")).toEqual(existing);
  });

  it("ignores threads outside the enabled parent channels", async () => {
    const { services, guild } = await setup([
      fakeThread("thread-1", "parent-1"),
      fakeThread("thread-2", "parent-2"),
    ]);

    const result = await backfillGuild(services, guild);

    expect(result).toEqual({ scanned: 1, tracked: 1 });
    expect(await readState(services, "thread-2")).toBeNull();
  });

  it("does nothing when the module is disabled", async () => {
    const { services, guild } = await setup(
      [fakeThread("thread-1", "parent-1")],
      { enabled: false },
    );

    const result = await backfillGuild(services, guild);

    expect(result).toEqual({ scanned: 0, tracked: 0 });
    expect(await readState(services, "thread-1")).toBeNull();
  });
});
