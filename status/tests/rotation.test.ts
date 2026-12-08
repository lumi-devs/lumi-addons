import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { statusCommand } from "../commands/status.js";
import {
  defaultState,
  getActiveController,
  getEntries,
  getState,
  ModuleName,
  type RotationState,
  type StatusEntry,
  saveEntries,
  saveState,
} from "../data.js";
import { applyNext, rotateTask } from "../tasks/rotate.js";

interface GuildStub {
  id: string;
  memberCount: number;
}

class GuildCache extends Map<string, GuildStub> {
  reduce<T>(fn: (acc: T, guild: GuildStub) => T, init: T): T {
    let acc = init;
    for (const guild of this.values()) acc = fn(acc, guild);
    return acc;
  }
}

function createTestServices(options?: {
  enabledGuilds?: string[];
  takeLockResult?: boolean;
  onRead?: () => void;
}) {
  const lockCalls: Array<{
    op: "takeLock" | "release";
    key: string;
    ttlMs?: number;
  }> = [];
  const presenceCalls: unknown[] = [];
  const cacheDeletes: string[] = [];
  const enabledGuilds = new Set(options?.enabledGuilds ?? ["guild-1", "guild-2"]);

  const services = createMockModuleServices({
    moduleName: ModuleName,
    client: {
      guilds: {
        cache: new GuildCache([
          ["guild-1", { id: "guild-1", memberCount: 10 }],
          ["guild-2", { id: "guild-2", memberCount: 15 }],
        ]),
      } as never,
      user: {
        setPresence(payload: unknown) {
          presenceCalls.push(payload);
        },
      } as never,
    },
    modules: {
      isEnabled(guildId: string, moduleName: string) {
        return moduleName === ModuleName && enabledGuilds.has(guildId);
      },
    },
  });

  const cache = services.cache;
  if (cache) {
    const baseDelete = cache.delete.bind(cache);
    cache.delete = async (...keys: string[]) => {
      cacheDeletes.push(...keys);
      await baseDelete(...keys);
    };
  }

  (services.locks as { distributed: boolean }).distributed = true;
  services.locks.takeLock = async (key: string, ttlMs: number) => {
    lockCalls.push({ op: "takeLock", key, ttlMs });
    if (options?.takeLockResult === false) return null;
    return async () => {
      lockCalls.push({ op: "release", key });
    };
  };

  const guildScope = services.data.guild.bind(services.data);
  services.data.guild = (guildId: string) => {
    const accessor = guildScope(guildId);
    const get = accessor.get.bind(accessor);
    accessor.get = async <T>(key: string, fallback?: T) => {
      options?.onRead?.();
      return get<T>(key, fallback);
    };
    return accessor;
  };

  return { services, lockCalls, presenceCalls, enabledGuilds, cacheDeletes };
}

function createInteraction(options: {
  guildId: string | null;
  subcommand: string;
  strings?: Record<string, string | null>;
}) {
  const replies: unknown[] = [];
  const interaction = {
    guildId: options.guildId,
    user: { id: "user-1" },
    options: {
      getSubcommand: () => options.subcommand,
      getString: (name: string) => options.strings?.[name] ?? null,
      getInteger: () => 1,
    },
    async reply(payload: unknown) {
      replies.push(payload);
    },
  };
  return { interaction: interaction as never, replies };
}

describe("status caching and invalidation", () => {
  it("caches entries and state and invalidates on save", async () => {
    let reads = 0;
    const { services, cacheDeletes } = createTestServices({
      onRead: () => {
        reads += 1;
      },
    });
    const entry: StatusEntry = {
      id: 1,
      text: "Hello {guilds}",
      type: "Playing",
      presence: "online",
    };

    expect(await getEntries(services, "guild-1")).toEqual([]);
    expect(reads).toBe(1);
    expect(await getEntries(services, "guild-1")).toEqual([]);
    expect(reads).toBe(1);

    await saveEntries(services, "guild-1", [entry]);
    expect(cacheDeletes).toContain("status:cache:entries:guild-1");
    expect(await getEntries(services, "guild-1")).toEqual([entry]);
    expect(reads).toBe(2);

    const nextState: RotationState = {
      ...defaultState(),
      enabled: true,
      activatedAt: 1_000,
      nextAt: 2_000,
    };
    await saveState(services, "guild-1", nextState);
    expect(cacheDeletes).toContain("status:cache:state:guild-1");
    expect(cacheDeletes).toContain("status:cache:controller");
    expect(await getState(services, "guild-1")).toEqual(nextState);
  });

  it("caches the active controller without rescanning every guild", async () => {
    let reads = 0;
    const { services } = createTestServices({
      onRead: () => {
        reads += 1;
      },
    });

    expect(await getActiveController(services)).toBeNull();
    expect(await getActiveController(services)).toBeNull();
    expect(reads).toBe(2);

    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: true,
      activatedAt: 1_000,
      nextAt: 2_000,
    });

    const controller = await getActiveController(services);
    expect(controller?.guildId).toBe("guild-1");
    expect(await getActiveController(services)).not.toBeNull();
    expect(reads).toBe(4);
  });

  it("invalidates cached controller and re-fetches when cached guild is disabled", async () => {
    const { services, enabledGuilds } = createTestServices({
      enabledGuilds: ["guild-1", "guild-2"],
    });

    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: true,
      activatedAt: 2_000,
      nextAt: 3_000,
    });
    await saveState(services, "guild-2", {
      ...defaultState(),
      enabled: true,
      activatedAt: 1_000,
      nextAt: 2_000,
    });

    const first = await getActiveController(services);
    expect(first?.guildId).toBe("guild-1");

    enabledGuilds.delete("guild-1");

    const second = await getActiveController(services);
    expect(second?.guildId).toBe("guild-2");
  });
});

describe("rotateTask locking and execution", () => {
  it("skips execution when distributed lock is already held", async () => {
    let reads = 0;
    const { services, lockCalls } = createTestServices({
      takeLockResult: false,
      onRead: () => {
        reads += 1;
      },
    });

    await rotateTask.handler(services);
    expect(reads).toBe(0);
    expect(lockCalls).toEqual([
      {
        op: "takeLock",
        key: "status:rotate:lock",
        ttlMs: 55_000,
      },
    ]);
  });

  it("releases distributed lock in finally even when rotation throws", async () => {
    const { services, lockCalls } = createTestServices();
    services.data.guild = () => {
      throw new Error("db down");
    };

    await rotateTask.handler(services);
    expect(lockCalls).toEqual([
      {
        op: "takeLock",
        key: "status:rotate:lock",
        ttlMs: 55_000,
      },
      { op: "release", key: "status:rotate:lock" },
    ]);
  });

  it("does not rescan guild state on subsequent ticks before nextAt", async () => {
    let reads = 0;
    const { services } = createTestServices({
      onRead: () => {
        reads += 1;
      },
    });

    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: true,
      intervalSeconds: 300,
      activatedAt: Date.now() - 1_000,
      nextAt: Date.now() + 300_000,
    });

    await rotateTask.handler(services);
    const afterFirstTick = reads;
    await rotateTask.handler(services);
    expect(afterFirstTick).toBeGreaterThan(0);
    expect(reads).toBe(afterFirstTick);
  });

  it("applies due status, advances cursor, and sets nextAt", async () => {
    const { services, presenceCalls, lockCalls } = createTestServices();
    await saveEntries(services, "guild-1", [
      { id: 1, text: "First {guilds}", type: "Playing", presence: "online" },
      { id: 2, text: "Second {users}", type: "Watching", presence: "idle" },
    ]);
    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: true,
      intervalSeconds: 120,
      cursor: 0,
      activatedAt: 1_000,
      nextAt: 0,
    });

    await rotateTask.handler(services);

    expect(presenceCalls).toHaveLength(1);
    expect(presenceCalls[0]).toEqual({
      status: "online",
      activities: [{ name: "First 2", type: 0 }],
    });

    const updated = await getState(services, "guild-1");
    expect(updated.cursor).toBe(1);
    expect(updated.lastEntryId).toBe(1);
    expect(updated.nextAt).toBeGreaterThan(Date.now() + 100_000);
    expect(lockCalls.at(-1)).toEqual({ op: "release", key: "status:rotate:lock" });
  });
});

describe("applyNext and statusCommand", () => {
  it("rejects execution outside a guild with an ephemeral error", async () => {
    const { services } = createTestServices();
    const { interaction, replies } = createInteraction({
      guildId: null,
      subcommand: "toggle",
    });

    await statusCommand.execute(interaction, services);

    expect(replies).toHaveLength(1);
    expect(JSON.stringify(replies[0])).toContain(
      "This command can only be used in a server.",
    );
    expect((await getState(services, "guild-1")).enabled).toBe(false);
  });

  it("rejects intervals below MinIntervalSeconds (60s) and accepts 1m", async () => {
    const { services } = createTestServices();
    const invalid = createInteraction({
      guildId: "guild-1",
      subcommand: "interval",
      strings: { duration: "30s" },
    });
    await statusCommand.execute(invalid.interaction, services);
    expect(invalid.replies).toHaveLength(1);
    expect((await getState(services, "guild-1")).intervalSeconds).toBe(120);

    const valid = createInteraction({
      guildId: "guild-1",
      subcommand: "interval",
      strings: { duration: "1m" },
    });
    await statusCommand.execute(valid.interaction, services);
    expect((await getState(services, "guild-1")).intervalSeconds).toBe(60);
  });

  it("preserves nextAt when previewing while disabled", async () => {
    const { services, presenceCalls } = createTestServices();
    await saveEntries(services, "guild-1", [
      { id: 1, text: "Preview me", type: "Playing", presence: "dnd" },
    ]);
    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: false,
      intervalSeconds: 120,
      cursor: 0,
      nextAt: 42_000,
    });

    const preview = createInteraction({
      guildId: "guild-1",
      subcommand: "preview",
    });
    await statusCommand.execute(preview.interaction, services);

    expect(presenceCalls).toHaveLength(1);
    const after = await getState(services, "guild-1");
    expect(after.cursor).toBe(0);
    expect(after.lastEntryId).toBe(1);
    expect(after.nextAt).toBe(42_000);
  });

  it("updates nextAt when applyNext runs with enabled state", async () => {
    const { services } = createTestServices();
    const entry: StatusEntry = {
      id: 7,
      text: "Active",
      type: "Listening",
      presence: "online",
    };
    await applyNext(
      services,
      "guild-1",
      { ...defaultState(), enabled: true, intervalSeconds: 90, nextAt: 0 },
      [entry],
      10_000,
    );

    const after = await getState(services, "guild-1");
    expect(after.nextAt).toBe(100_000);
    expect(after.lastEntryId).toBe(7);
  });

  it("toggles rotation state under key lock", async () => {
    const { services } = createTestServices();
    const toggle = createInteraction({
      guildId: "guild-1",
      subcommand: "toggle",
    });

    await statusCommand.execute(toggle.interaction, services);
    expect((await getState(services, "guild-1")).enabled).toBe(true);

    await statusCommand.execute(toggle.interaction, services);
    expect((await getState(services, "guild-1")).enabled).toBe(false);
  });
});
