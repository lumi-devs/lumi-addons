import { describe, expect, it } from "bun:test";
import type { ModuleServices, ScopedDataAccessor } from "@lumi/module-kit";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import type { ChatInputCommandInteraction } from "discord.js";
import { shopCommand } from "../commands/shop.js";
import {
  addInventory,
  type BlackjackState,
  ConfigKey,
  ConfigSchema,
  claimCooldown,
  consumeInventory,
  getConfig,
  inventoryKey,
  ModuleName,
  reserveStock,
  settleBlackjack,
  stockKey,
} from "../data.js";
import type { EconomyCapabilityApi } from "../economy.js";
import { EconomyCapability } from "../economy.js";
import moduleDefinition from "../index.js";

interface DataCalls {
  guildList: number;
  guildGet: number;
  memberList: number;
  memberGet: number;
  takeLock: string[];
  setNx: number;
  getString: number;
}

function trackCalls(services: ModuleServices): DataCalls {
  const calls: DataCalls = {
    guildList: 0,
    guildGet: 0,
    memberList: 0,
    memberGet: 0,
    takeLock: [],
    setNx: 0,
    getString: 0,
  };

  const spy = (
    accessor: ScopedDataAccessor,
    listKey: "guildList" | "memberList",
    getKey: "guildGet" | "memberGet",
  ): ScopedDataAccessor => {
    const list = accessor.list.bind(accessor);
    accessor.list = <T>(options?: Parameters<typeof list<T>>[0]) => {
      calls[listKey] += 1;
      return list<T>(options);
    };
    const get = accessor.get.bind(accessor);
    accessor.get = <T>(key: string, fallback?: T) => {
      calls[getKey] += 1;
      return get<T>(key, fallback);
    };
    return accessor;
  };

  const data = services.data;
  const guild = data.guild.bind(data);
  const member = data.member.bind(data);
  data.guild = (guildId) => spy(guild(guildId), "guildList", "guildGet");
  data.member = (guildId, userId) =>
    spy(member(guildId, userId), "memberList", "memberGet");

  const locks = services.locks;
  const takeLock = locks.takeLock.bind(locks);
  locks.takeLock = (key, ttlMs) => {
    calls.takeLock.push(key);
    return takeLock(key, ttlMs);
  };
  const setNx = locks.setNx.bind(locks);
  locks.setNx = (key, value, ttlMs) => {
    calls.setNx += 1;
    return setNx(key, value, ttlMs);
  };
  const getString = locks.getString.bind(locks);
  locks.getString = (key) => {
    calls.getString += 1;
    return getString(key);
  };

  return calls;
}

function createRegistry(): NonNullable<ModuleServices["capabilities"]> {
  const apis = new Map<string, unknown>();
  return {
    provide<T>(name: string, api: T) {
      apis.set(name, api);
      return () => {
        apis.delete(name);
      };
    },
    get<T>(name: string): T | undefined {
      return apis.get(name) as T | undefined;
    },
    has(name) {
      return apis.has(name);
    },
  };
}

interface LedgerCall {
  kind: "credit" | "refund";
  guildId: string;
  userId: string;
  amount: bigint;
}

function makeServices(
  options: { distributed?: boolean; ledger?: boolean } = {},
): {
  services: ModuleServices;
  calls: DataCalls;
  ledgerCalls: LedgerCall[];
} {
  const capabilities = createRegistry();
  const ledgerCalls: LedgerCall[] = [];
  if (options.ledger !== false) {
    capabilities.provide<EconomyCapabilityApi>(EconomyCapability, {
      async debit() {
        return true;
      },
      async credit(guildId, userId, amount) {
        ledgerCalls.push({ kind: "credit", guildId, userId, amount });
      },
      async refund(guildId, userId, amount) {
        ledgerCalls.push({ kind: "refund", guildId, userId, amount });
      },
    });
  }
  const services = createMockModuleServices({
    moduleName: ModuleName,
    capabilities,
  });
  if (options.distributed) {
    (services.locks as { distributed: boolean }).distributed = true;
  }
  return { services, calls: trackCalls(services), ledgerCalls };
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
      getInteger: (name: string) =>
        name === "page" ? (options.page ?? null) : null,
      getString: (name: string) => (name === "item" ? (options.item ?? "") : ""),
    },
    async deferReply() {},
    async editReply(payload: unknown) {
      replies.push(payload);
    },
  } as unknown as ChatInputCommandInteraction;

  return { interaction, replies };
}

describe("economy-games: config", () => {
  it("reads stored config, clamps max >= min, and uses defaults when absent", async () => {
    const { services } = makeServices();

    const defaults = await getConfig(services, "g1");
    expect(defaults.blackjackMin).toBe(5);
    expect(defaults.blackjackMax).toBe(500);

    await services.config.set("g1", ConfigKey, {
      blackjackMin: 100,
      blackjackMax: 20,
      rouletteMin: 50,
      rouletteMax: 10,
      consumableMin: 80,
      consumableMax: 30,
    });

    const stored = await getConfig(services, "g1");
    expect(stored.blackjackMax).toBe(100);
    expect(stored.rouletteMax).toBe(50);
    expect(stored.consumableMax).toBe(80);
    expect(ConfigKey).toBe("economy-games-config");
  });

  it("falls back to schema defaults when stored config is invalid", async () => {
    const { services } = makeServices();

    await services.config.set("g1", ConfigKey, { blackjackMin: -5 });

    const config = await getConfig(services, "g1");
    expect(config).toEqual(ConfigSchema.parse({}));
  });
});

describe("economy-games: shop batching, equip, and buy lock", () => {
  it("/gameshop view batch-reads stock instead of one get per item", async () => {
    const { services, calls } = makeServices();
    await services.config.set("g1", ConfigKey, {
      shopItems: [
        "VIP Pass | 500 | VIP role | | | 10",
        "Mystery Box | 100 | Open me | | yes | 5",
        "Trophy | 50 | Shiny | | | ",
      ].join("\n"),
    });
    const stock = services.data.guild("g1");
    await stock.set(stockKey("VIP Pass"), 4);
    await stock.set(stockKey("Mystery Box"), 5);

    const { interaction, replies } = makeShopInteraction("view", { page: 1 });
    await shopCommand.execute(interaction, services);

    expect(calls.guildList).toBe(1);
    expect(calls.guildGet).toBe(0);
    expect(replies).toHaveLength(1);
    const serialized = JSON.stringify(replies[0]);
    expect(serialized).toContain("6/10 left");
    expect(serialized).toContain("0/5 left");
    expect(serialized).toContain("unlimited stock");
  });

  it("/gameshop equip checks a single inventory key instead of listing it", async () => {
    const { services, calls } = makeServices();
    await services.config.set("g1", ConfigKey, {
      shopItems: "VIP Pass | 500 | VIP role | 123456789012345678 | | ",
    });

    const { interaction, replies } = makeShopInteraction("equip", {
      item: "VIP Pass",
    });
    await shopCommand.execute(interaction, services);

    expect(calls.memberList).toBe(0);
    expect(calls.memberGet).toBe(1);
    expect(JSON.stringify(replies[0])).toContain("Not Owned");
    expect(
      await services.data.member("g1", "u1").get(inventoryKey("VIP Pass")),
    ).toBeNull();
  });

  it("/gameshop buy acquires a per-user/item distributed lock", async () => {
    const { services, calls } = makeServices({ distributed: true });
    await services.config.set("g1", ConfigKey, {
      shopItems: "Mystery Box | 100 | Open me | | yes | 5",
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

describe("economy-games: data lifecycle", () => {
  it("deleteUserData erases only the member's records in that guild", async () => {
    const { services } = makeServices();
    await services.data.member("g-target", "u-target").set("jail", {
      expiresAt: Date.now() + 60_000,
      reason: "test",
    });
    await services.data
      .member("g-target", "u-target")
      .set(inventoryKey("Box"), 2);
    await services.data.member("g-other", "u-target").set("jail", {
      expiresAt: Date.now() + 60_000,
      reason: "test",
    });

    const result = await moduleDefinition.dataLifecycle!.deleteUserData!(
      services,
      "g-target",
      "u-target",
    );

    expect(result?.deleted).toBe(2);
    expect(
      await services.data.member("g-target", "u-target").list(),
    ).toMatchObject({ rows: [] });
    expect(
      await services.data.member("g-other", "u-target").get("jail"),
    ).not.toBeNull();
  });

  it("exportUserData returns the member's records", async () => {
    const { services } = makeServices();
    await services.data.member("g1", "u1").set(inventoryKey("Box"), 3);

    const exported = await moduleDefinition.dataLifecycle!.exportUserData!(
      services,
      "g1",
      "u1",
    );

    const records = (exported as { records: Array<{ key: string }> }).records;
    expect(records.map((row) => row.key)).toEqual([inventoryKey("Box")]);
  });
});

describe("economy-games: cooldowns and stock", () => {
  it("claimCooldown uses a single setNx and single getString in distributed mode", async () => {
    const { services, calls } = makeServices({ distributed: true });

    const first = await claimCooldown(services, "g1", "u1", "work", 60_000);
    const second = await claimCooldown(services, "g1", "u1", "work", 60_000);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(calls.setNx).toBe(2);
    expect(calls.getString).toBe(1);
  });

  it("reserveStock and consumeInventory enforce bounds atomically", async () => {
    const { services } = makeServices();

    expect(await reserveStock(services, "g1", "VIP Pass", 1)).toBe(true);
    expect(await reserveStock(services, "g1", "VIP Pass", 1)).toBe(false);

    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(-1);
    await addInventory(services, "g1", "u1", "Box", 1);
    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(0);
    expect(await consumeInventory(services, "g1", "u1", "Box")).toBe(-1);
  });
});

describe("economy-games: ledger settlement", () => {
  const config = ConfigSchema.parse({});

  function state(
    player: BlackjackState["player"],
    dealer: BlackjackState["dealer"],
  ): BlackjackState {
    return {
      userId: "u1",
      bet: 100,
      deck: [],
      player,
      dealer,
      expiresAt: Date.now() + 60_000,
      nonce: "n1",
    };
  }

  function withLedger() {
    const { services, ledgerCalls } = makeServices();
    return { services, calls: ledgerCalls };
  }

  it("refunds the stake on a push", async () => {
    const { services, calls } = withLedger();
    const settlement = await settleBlackjack(
      services,
      "g1",
      "u1",
      state(
        [
          { rank: "K", suit: "spades" },
          { rank: "Q", suit: "hearts" },
        ],
        [
          { rank: "J", suit: "spades" },
          { rank: "10", suit: "clubs" },
        ],
      ),
      config,
    );

    expect(settlement.outcome).toBe("push");
    expect(calls).toEqual([
      { kind: "refund", guildId: "g1", userId: "u1", amount: 100n },
    ]);
  });

  it("credits double the stake on a win", async () => {
    const { services, calls } = withLedger();
    const settlement = await settleBlackjack(
      services,
      "g1",
      "u1",
      state(
        [
          { rank: "K", suit: "spades" },
          { rank: "9", suit: "hearts" },
        ],
        [
          { rank: "K", suit: "clubs" },
          { rank: "8", suit: "diamonds" },
        ],
      ),
      config,
    );

    expect(settlement.outcome).toBe("playerWin");
    expect(calls).toEqual([
      { kind: "credit", guildId: "g1", userId: "u1", amount: 200n },
    ]);
  });

  it("fails instead of minting when the economy capability is absent", async () => {
    const { services } = makeServices({ ledger: false });

    await expect(
      settleBlackjack(
        services,
        "g1",
        "u1",
        state(
          [
            { rank: "K", suit: "spades" },
            { rank: "Q", suit: "hearts" },
          ],
          [
            { rank: "J", suit: "spades" },
            { rank: "10", suit: "clubs" },
          ],
        ),
        config,
      ),
    ).rejects.toThrow(/economy module/);
  });
});
