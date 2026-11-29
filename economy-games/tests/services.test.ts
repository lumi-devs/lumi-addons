import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import type { ChatInputCommandInteraction } from "discord.js";
import { shopCommand } from "../commands/shop.js";
import {
  ConfigKey,
  ModuleName,
  StockPrefix,
  claimCooldown,
  getConfig,
  inventoryKey,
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
    moduleDataIncr: [] as unknown[],
    deleteForGuildUser: [] as unknown[],
    deleteForUser: [] as unknown[],
    takeLock: [] as string[],
    setNx: [] as string[],
    getString: [] as string[],
  };

  const memoryCache = new Map<string, unknown>();
  const stringCache = new Map<string, string>();
  const activeLocks = new Set<string>();
  const incrStore = new Map<string, number>();

  const cache =
    overrides?.withCache === false
      ? undefined
      : {
          async getOrLoad<T>(
            key: string,
            _ttlMs: number,
            loader: () => Promise<T>,
          ): Promise<T> {
            calls.cacheGetOrLoad += 1;
            if (memoryCache.has(key)) {
              return memoryCache.get(key) as T;
            }
            const loaded = await loader();
            memoryCache.set(key, loaded);
            return loaded;
          },
        };

  const services = {
    moduleName: ModuleName,
    modules: {
      isEnabled: () => true,
    },
    moduleConfig: {
      async read(_guildId: string, _moduleName: string, _key?: string) {
        calls.configReads += 1;
        return overrides?.configValues ?? {};
      },
    },
    ...(cache ? { cache } : {}),
    helpers: {
      cache: {
        distributed: overrides?.distributedCache ?? false,
        async takeLock(key: string, _ttlMs: number) {
          calls.takeLock.push(key);
          if (activeLocks.has(key)) return null;
          activeLocks.add(key);
          return async () => {
            activeLocks.delete(key);
          };
        },
        async setNx(key: string, value: string, _ttlMs: number) {
          calls.setNx.push(key);
          if (stringCache.has(key)) return false;
          stringCache.set(key, value);
          return true;
        },
        async getString(key: string) {
          calls.getString.push(key);
          return stringCache.get(key) ?? null;
        },
      },
      moduleData: {
        async list(query: unknown) {
          calls.moduleDataList.push(query);
          return overrides?.moduleDataEntries ?? [];
        },
        async get(
          guildId: string,
          moduleName: string,
          targetId: string,
          key: string,
        ) {
          calls.moduleDataGet.push({ guildId, moduleName, targetId, key });
          if (key.startsWith("inventory:")) {
            return overrides?.getInventoryValue ?? null;
          }
          return incrStore.get(`${guildId}:${targetId}:${key}`) ?? null;
        },
        async incr(
          guildId: string,
          moduleName: string,
          targetId: string,
          key: string,
          delta: number,
        ) {
          calls.moduleDataIncr.push({
            guildId,
            moduleName,
            targetId,
            key,
            delta,
          });
          const storeKey = `${guildId}:${targetId}:${key}`;
          const next = (incrStore.get(storeKey) ?? 0) + delta;
          incrStore.set(storeKey, next);
          return next;
        },
        async deleteForGuildUser(
          guildId: string,
          moduleName: string,
          userId: string,
        ) {
          calls.deleteForGuildUser.push({ guildId, moduleName, userId });
          return overrides?.deleteForGuildUserCount ?? 3;
        },
        async deleteForUser(moduleName: string, userId: string) {
          calls.deleteForUser.push({ moduleName, userId });
          return 99;
        },
      },
      economy: {
        async debit() {
          return overrides?.debitResult ?? true;
        },
        async refund() {},
        async deleteUserData(_guildId: string, _userId: string) {
          return { deleted: overrides?.economyDeleted ?? 2, notes: ["econ"] };
        },
      },
    },
  } as unknown as ModuleServices;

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
});
