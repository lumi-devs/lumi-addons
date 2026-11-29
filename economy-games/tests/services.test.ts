import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import type { ChatInputCommandInteraction } from "discord.js";
import { shopCommand } from "../commands/shop.js";
import {
  addInventory,
  ConfigKey,
  claimCooldown,
  consumeInventory,
  getConfig,
  inventoryKey,
  ModuleName,
  reserveStock,
  StockPrefix,
  stockKey,
} from "../data.js";
import moduleDefinition from "../index.js";

function makeMockServices(overrides?: {
  configValues?: Record<string, unknown>;
  withCache?: boolean;
  distributedCache?: boolean;
  moduleDataEntries?: Array<{ key: string; value: unknown }>;
  getInventoryValue?: unknown;
  debitResult?: boolean;
  deleteForGuildUserCount?: number;
  economyDeleted?: number;
}) {
  const calls = {
    configReads: 0,
    cacheGetOrLoad: 0,
    moduleDataList: [] as unknown[],
    moduleDataGet: [] as unknown[],
    deleteForGuildUser: [] as unknown[],
    deleteForUser: [] as unknown[],
    takeLock: [] as string[],
    setNx: [] as string[],
    getString: [] as string[],
  };

  const services = createMockModuleServices({
    moduleName: ModuleName,
    moduleConfig: {
      async read() {
        calls.configReads += 1;
        return overrides?.configValues ?? {};
      },
    },
    helpers: {
      economy: {
        async debit() {
          return overrides?.debitResult ?? true;
        },
        async refund() {},
        async deleteUserData() {
          return { deleted: overrides?.economyDeleted ?? 2, notes: ["econ"] };
        },
      } as never,
    },
  });

  if (overrides?.withCache === false) {
    services.cache = undefined;
  } else if (services.cache) {
    const origGetOrLoad = services.cache.getOrLoad.bind(services.cache);
    services.cache.getOrLoad = async <T>(
      key: string,
      ttlMs: number,
      loader: () => Promise<T>,
    ): Promise<T | null> => {
      calls.cacheGetOrLoad += 1;
      return origGetOrLoad(key, ttlMs, loader);
    };
  }

  const cacheHelper = services.helpers.cache;
  (cacheHelper as { distributed: boolean }).distributed =
    overrides?.distributedCache ?? false;
  const origTakeLock = cacheHelper.takeLock.bind(cacheHelper);
  cacheHelper.takeLock = async (key: string, ttlMs: number) => {
    calls.takeLock.push(key);
    return origTakeLock(key, ttlMs);
  };
  const origSetNx = cacheHelper.setNx.bind(cacheHelper);
  cacheHelper.setNx = async (key: string, value: string, ttlMs: number) => {
    calls.setNx.push(key);
    return origSetNx(key, value, ttlMs);
  };
  const origGetString = cacheHelper.getString.bind(cacheHelper);
  cacheHelper.getString = async (key: string) => {
    calls.getString.push(key);
    return origGetString(key);
  };

  const md = services.helpers.moduleData;
  const origList = md.list.bind(md);
  md.list = async <T>(query: Parameters<typeof md.list<T>>[0]) => {
    calls.moduleDataList.push(query);
    if (overrides?.moduleDataEntries !== undefined) {
      return overrides.moduleDataEntries as Awaited<ReturnType<typeof md.list<T>>>;
    }
    return origList<T>(query);
  };
  const origGet = md.get.bind(md);
  md.get = async <T>(
    guildId: string,
    moduleName: string,
    targetId: string,
    key: string,
  ) => {
    calls.moduleDataGet.push({ guildId, moduleName, targetId, key });
    if (key.startsWith("inventory:") && overrides?.getInventoryValue !== undefined) {
      return overrides.getInventoryValue as T;
    }
    return origGet<T>(guildId, moduleName, targetId, key);
  };
  md.deleteForGuildUser = async (
    guildId: string,
    moduleName: string,
    userId: string,
  ) => {
    calls.deleteForGuildUser.push({ guildId, moduleName, userId });
    return overrides?.deleteForGuildUserCount ?? 3;
  };
  md.deleteForUser = async (moduleName: string, userId: string) => {
    calls.deleteForUser.push({ moduleName, userId });
    return 99;
  };

  return { services, calls };
}

function makeShopInteraction(
  subcommand: string,
  options: { page?: number; item?: string } = {},
) {
  const replies: unknown[] = [];
  const interaction = {
    guildId: "g1",
    guild: {
      id: "g1",
      ownerId: "owner-1",
      members: {
        me: null,
        async fetch() {
          return null;
        },
      },
      roles: {
        async fetch() {
          return null;
        },
      },
    },
    user: { id: "u1" },
    options: {
      getSubcommand: () => subcommand,
      getInteger: (name: string) => (name === "page" ? (options.page ?? null) : null),
      getString: (name: string) => (name === "item" ? (options.item ?? "") : ""),
    },
    async deferReply() {},
    async editReply(payload: unknown) {
      replies.push(payload);
    },
  } as unknown as ChatInputCommandInteraction;

  return { interaction, replies };
}

describe("economy-games: getConfig caching", () => {
  it("caches config via services.cache and clamps max >= min", async () => {
    const { services, calls } = makeMockServices({
      withCache: true,
      configValues: {
        blackjackMin: 100,
        blackjackMax: 20,
        rouletteMin: 50,
        rouletteMax: 10,
        consumableMin: 80,
        consumableMax: 30,
      },
    });

    const first = await getConfig(services, "g1");
    const second = await getConfig(services, "g1");

    expect(calls.cacheGetOrLoad).toBe(2);
    expect(calls.configReads).toBe(1);
    expect(first.blackjackMax).toBe(100);
    expect(first.rouletteMax).toBe(50);
    expect(first.consumableMax).toBe(80);
    expect(second).toEqual(first);
  });

  it("falls back to direct moduleConfig.read when services.cache is absent", async () => {
    const { services, calls } = makeMockServices({
      withCache: false,
      configValues: { blackjackMin: 10, blackjackMax: 200 },
    });

    const first = await getConfig(services, "g1");
    const second = await getConfig(services, "g1");

    expect(calls.configReads).toBe(2);
    expect(first.blackjackMax).toBe(200);
    expect(second.blackjackMax).toBe(200);
    expect(ConfigKey).toBe("economy-games-config");
  });
});

describe("economy-games: shop batching, equip, and buy lock", () => {
  it("/gameshop view batch-reads stock via moduleData.list instead of N+1 get calls", async () => {
    const { services, calls } = makeMockServices({
      configValues: {
        shopItems: [
          "VIP Pass | 500 | VIP role | | | 10",
          "Mystery Box | 100 | Open me | | yes | 5",
          "Trophy | 50 | Shiny | | | ",
        ].join("\n"),
      },
      moduleDataEntries: [
        { key: stockKey("VIP Pass"), value: 4 },
        { key: stockKey("Mystery Box"), value: 5 },
      ],
    });
    const { interaction, replies } = makeShopInteraction("view", { page: 1 });

    await shopCommand.execute(interaction, services);

    expect(calls.moduleDataList).toEqual([
      {
        guildId: "g1",
        moduleName: ModuleName,
        targetId: "_",
        prefix: StockPrefix,
      },
    ]);
    expect(calls.moduleDataGet).toHaveLength(0);
    expect(replies).toHaveLength(1);
    const serialized = JSON.stringify(replies[0]);
    expect(serialized).toContain("6/10 left");
    expect(serialized).toContain("0/5 left");
    expect(serialized).toContain("unlimited stock");
  });

  it("/gameshop equip checks single item via moduleData.get instead of listInventory", async () => {
    const { services, calls } = makeMockServices({
      configValues: {
        shopItems: "VIP Pass | 500 | VIP role | 123456789012345678 | | ",
      },
      getInventoryValue: 0,
    });
    const { interaction, replies } = makeShopInteraction("equip", {
      item: "VIP Pass",
    });

    await shopCommand.execute(interaction, services);

    expect(calls.moduleDataList).toHaveLength(0);
    expect(calls.moduleDataGet).toEqual([
      {
        guildId: "g1",
        moduleName: ModuleName,
        targetId: "u1",
        key: inventoryKey("VIP Pass"),
      },
    ]);
    expect(JSON.stringify(replies[0])).toContain("Not Owned");
  });

  it("/gameshop buy acquires a per-user/item distributed lock via withKeyLock", async () => {
    const { services, calls } = makeMockServices({
      distributedCache: true,
      configValues: {
        shopItems: "Mystery Box | 100 | Open me | | yes | 5",
      },
    });
    const { interaction, replies } = makeShopInteraction("buy", {
      item: "Mystery Box",
    });

    await shopCommand.execute(interaction, services);

    expect(calls.takeLock).toEqual([
      `${ModuleName}:lock:shop-buy:mystery box:g1:u1`,
    ]);
    expect(JSON.stringify(replies[0])).toContain("Bought Mystery Box");
  });
});

describe("economy-games: guild-scoped deletion & distributed cooldown", () => {
  it("deleteUserData scopes deletion to guildId using deleteForGuildUser", async () => {
    const { services, calls } = makeMockServices({
      deleteForGuildUserCount: 4,
      economyDeleted: 2,
    });

    const result = await moduleDefinition.dataLifecycle!.deleteUserData!(
      services,
      "g-target",
      "u-target",
    );

    expect(calls.deleteForGuildUser).toEqual([
      { guildId: "g-target", moduleName: ModuleName, userId: "u-target" },
    ]);
    expect(calls.deleteForUser).toHaveLength(0);
    expect(result?.deleted).toBe(6);
    expect(result?.notes).toContain("moduleData=4");
  });

  it("claimCooldown uses a single setNx and single getString in distributed mode", async () => {
    const { services, calls } = makeMockServices({ distributedCache: true });

    const first = await claimCooldown(services, "g1", "u1", "work", 60_000);
    const second = await claimCooldown(services, "g1", "u1", "work", 60_000);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(calls.setNx).toHaveLength(2);
    expect(calls.getString).toHaveLength(1);
  });

  it("reserveStock and consumeInventory enforce bounds atomically via incrBounded", async () => {
    const { services } = makeMockServices();

    expect(await reserveStock(services, "g1", "VIP Pass", 1)).toBe(true);
    expect(await reserveStock(services, "g1", "VIP Pass", 1)).toBe(false);

    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(-1);
    await addInventory(services, "g1", "u1", "Box", 1);
    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(0);
    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(-1);
  });
});
