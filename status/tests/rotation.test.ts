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
  saveEntries,
  saveState,
  type StatusEntry,
} from "../data.js";
import { applyNext, rotateTask } from "../tasks/rotate.js";

function createTestServices(options?: {
  enabledGuilds?: string[];
  takeLockResult?: boolean;
  onList?: () => void;
}) {
  const lockCalls: Array<{
    op: "takeLock" | "release";
    key: string;
    ttlMs?: number;
  }> = [];
  const presenceCalls: unknown[] = [];
  const enabledGuilds = new Set(options?.enabledGuilds ?? ["guild-1"]);

  const services = createMockModuleServices({
    moduleName: ModuleName,
    client: {
      guilds: {
        cache: {
          size: 2,
          reduce: (
            fn: (acc: number, g: { memberCount: number }) => number,
            init: number,
          ) => [{ memberCount: 10 }, { memberCount: 15 }].reduce(fn, init),
        },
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

  const cacheHelper = services.helpers.cache;
  (cacheHelper as { distributed: boolean }).distributed = true;
  cacheHelper.takeLock = async (key: string, ttlMs: number) => {
    lockCalls.push({ op: "takeLock", key, ttlMs });
    if (options?.takeLockResult === false) return null;
    return async () => {
      lockCalls.push({ op: "release", key });
    };
  };

  const md = services.helpers.moduleData;
  const knownGuilds = new Set<string>();
  const origSet = md.set.bind(md);
  md.set = async (
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
    value: unknown,
    opts?: { ttlMs?: number },
  ) => {
    knownGuilds.add(guildId);
    return origSet(guildId, moduleName, targetId, key, value, opts);
  };
  const origList = md.list.bind(md);
  md.list = async <T>(query: Parameters<typeof origList>[0]) => {
    options?.onList?.();
    if (query.guildId !== undefined) {
      return origList<T>(query);
    }
    const rows: Awaited<ReturnType<typeof origList<T>>> = [];
    for (const guildId of knownGuilds) {
      const guildRows = await origList<T>({ ...query, guildId });
      for (const row of guildRows) {
        rows.push({ ...row, guildId });
      }
    }
    return rows;
  };

  return { services, lockCalls, presenceCalls, enabledGuilds };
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
    const { services } = createTestServices();
    const entry: StatusEntry = {
      id: 1,
      text: "Hello {guilds}",
      type: "Playing",
      presence: "online",
    };

    expect(await getEntries(services, "guild-1")).toEqual([]);
    expect(await services.cache!.has(`${ModuleName}:cache:entries:guild-1`)).toBe(true);

    await saveEntries(services, "guild-1", [entry]);
    expect(await services.cache!.has(`${ModuleName}:cache:entries:guild-1`)).toBe(false);
    expect(await getEntries(services, "guild-1")).toEqual([entry]);

    const nextState: RotationState = {
      ...defaultState(),
      enabled: true,
      activatedAt: 1_000,
      nextAt: 2_000,
    };
    await saveState(services, "guild-1", nextState);
    expect(await services.cache!.has(`${ModuleName}:cache:state:guild-1`)).toBe(false);
    expect(await services.cache!.has(`${ModuleName}:cache:controller`)).toBe(false);
    expect(await getState(services, "guild-1")).toEqual(nextState);
  });

  it("caches active controller including idle null without repeated list scans", async () => {
    let listCalls = 0;
    const { services } = createTestServices({
      onList: () => {
        listCalls += 1;
      },
    });

    expect(await getActiveController(services)).toBeNull();
    expect(await getActiveController(services)).toBeNull();
    expect(listCalls).toBe(1);

    await saveState(services, "guild-1", {
      ...defaultState(),
      enabled: true,
      activatedAt: 1_000,
      nextAt: 2_000,
    });

    const controller = await getActiveController(services);
    expect(controller?.guildId).toBe("guild-1");
    expect(await getActiveController(services)).not.toBeNull();
    expect(listCalls).toBe(2);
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
    let listCalls = 0;
    const { services, lockCalls } = createTestServices({
      takeLockResult: false,
      onList: () => {
        listCalls += 1;
      },
    });

    await rotateTask.handler(services);
    expect(listCalls).toBe(0);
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
    services.helpers.moduleData.list = async () => {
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

  it("does not scan moduleData.list on subsequent ticks before nextAt", async () => {
    let listCalls = 0;
    const { services } = createTestServices({
      onList: () => {
        listCalls += 1;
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
    await rotateTask.handler(services);
    expect(listCalls).toBe(1);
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
  it("throws when executed outside a guild", async () => {
    const { services } = createTestServices();
    const { interaction } = createInteraction({
      guildId: null,
      subcommand: "toggle",
    });

    await expect(statusCommand.execute(interaction, services)).rejects.toThrow(
      "This command can only be used in a server.",
    );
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
