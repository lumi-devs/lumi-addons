import {
  type CommandDefinition,
  requireGuild,
  requireGuildId,
  withKeyLock,
} from "@lumi/module-kit";
import {
  ephemeralCard,
  makeEmptyCard,
  makeErrorCard,
  makeSuccessCard,
} from "@lumi/ui";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { ShopItem } from "../data.js";
import {
  addInventory,
  consumeInventory,
  findShopItem,
  findShopItemByKey,
  formatMoney,
  getConfig,
  getInventoryCount,
  getSold,
  grantRole,
  LockTtlMs,
  listInventory,
  listSold,
  ModuleName,
  parseShopItems,
  releaseStock,
  reserveStock,
  roleGrantNote,
  roleToggleNote,
  rollConsumableReward,
  toggleRole,
  userLockKey,
  withLock,
} from "../data.js";
import { inventoryCard, shopViewCard } from "../ui.js";

const ShopPageSize = 10;

function unknownItemMessage(
  items: readonly ShopItem[],
  name: string,
): string {
  if (items.length === 0) return "The shop is empty.";
  const available = items.map((item) => item.name).join(", ");
  return `Unknown item "${name}". Available: ${available}.`;
}

export const shopCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("gameshop")
    .setDescription("Browse, buy, and use server shop items")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("view")
        .setDescription("Browse the shop")
        .addIntegerOption((option) =>
          option
            .setName("page")
            .setDescription("Page number")
            .setMinValue(1)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("buy")
        .setDescription("Buy a shop item")
        .addStringOption((option) =>
          option
            .setName("item")
            .setDescription("Item name")
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("inventory")
        .setDescription("View your inventory")
        .addIntegerOption((option) =>
          option
            .setName("page")
            .setDescription("Page number")
            .setMinValue(1)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("use")
        .setDescription("Use a consumable or role item")
        .addStringOption((option) =>
          option
            .setName("item")
            .setDescription("Item name")
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("equip")
        .setDescription("Equip or unequip a role item")
        .addStringOption((option) =>
          option
            .setName("item")
            .setDescription("Item name")
            .setRequired(true),
        ),
    ),
  guildOnly: true,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction);
    if (!services.modules.isEnabled(guildId, ModuleName)) {
      await interaction.reply(
        ephemeralCard(
          makeErrorCard("Module Disabled", "Economy Games is disabled here."),
        ),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const config = await getConfig(services, guildId);
    const items = parseShopItems(config.shopItems);
    const subcommand = interaction.options.getSubcommand(true);
    const userId = interaction.user.id;

    if (subcommand === "view") {
      if (items.length === 0) {
        await interaction.editReply(
          ephemeralCard(
            makeEmptyCard(
              "Shop",
              "The shop is empty.",
              "An administrator can add items in the module configuration.",
            ),
          ),
        );
        return;
      }
      const totalPages = Math.max(1, Math.ceil(items.length / ShopPageSize));
      const requested = interaction.options.getInteger("page") ?? 1;
      const page = Math.min(Math.max(1, requested), totalPages);
      const pageItems = items.slice(
        (page - 1) * ShopPageSize,
        page * ShopPageSize,
      );
      const soldByKey = await listSold(services, guildId);
      const sold = pageItems.map((item) => soldByKey.get(item.key) ?? 0);
      await interaction.editReply(
        shopViewCard(pageItems, sold, page, totalPages, items.length),
      );
      return;
    }

    if (subcommand === "buy") {
      const name = interaction.options.getString("item", true);
      const item = findShopItem(items, name);
      if (!item) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Unknown Item", unknownItemMessage(items, name)),
          ),
        );
        return;
      }

      const price = BigInt(item.price);
      type BuyOutcome =
        | { kind: "sold_out" }
        | { kind: "insufficient" }
        | { kind: "bought"; count: number; stockLeft: number | null };

      const outcome = await withKeyLock<BuyOutcome>(
        services,
        userLockKey(`shop-buy:${item.key}`, guildId, userId),
        async () => {
          const reserved = await reserveStock(
            services,
            guildId,
            item.name,
            item.stock,
          );
          if (!reserved) {
            return { kind: "sold_out" };
          }

          let paid: boolean;
          try {
            paid = await services.helpers.economy.debit(
              guildId,
              userId,
              price,
              {
                ledger: { type: "shop_purchase", description: item.name },
              },
            );
          } catch (error) {
            await releaseStock(services, guildId, item.name, item.stock);
            throw error;
          }
          if (!paid) {
            await releaseStock(services, guildId, item.name, item.stock);
            return { kind: "insufficient" };
          }

          let count: number;
          try {
            count = await addInventory(
              services,
              guildId,
              userId,
              item.name,
              1,
            );
          } catch (error) {
            await releaseStock(services, guildId, item.name, item.stock);
            await services.helpers.economy
              .refund(guildId, userId, price, {
                type: "shop_refund",
                description: "Failed shop purchase refund",
              })
              .catch(() => undefined);
            throw error;
          }

          const stockLeft =
            item.stock !== null
              ? Math.max(
                  0,
                  item.stock - (await getSold(services, guildId, item.name)),
                )
              : null;

          return { kind: "bought", count, stockLeft };
        },
        { lockTtlMs: LockTtlMs },
      );

      if (outcome.kind === "sold_out") {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Sold Out", `**${item.name}** is sold out.`),
          ),
        );
        return;
      }
      if (outcome.kind === "insufficient") {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard(
              "Insufficient Funds",
              `**${item.name}** costs ${formatMoney(price)}.`,
            ),
          ),
        );
        return;
      }

      const lines = [
        `Purchased **${item.name}** for ${formatMoney(price)}.`,
        `You own **${outcome.count}**.`,
      ];
      if (outcome.stockLeft !== null) {
        lines.push(`Stock left — **${outcome.stockLeft}**.`);
      }
      if (item.roleId) {
        const guild = interaction.guild;
        lines.push(
          guild
            ? roleGrantNote(await grantRole(guild, userId, item.roleId))
            : "Role not granted: the server is unavailable.",
        );
      }
      await interaction.editReply(
        makeSuccessCard(`Bought ${item.name}`, lines),
      );
      return;
    }

    if (subcommand === "inventory") {
      const entries = await listInventory(services, guildId, userId);
      if (entries.length === 0) {
        await interaction.editReply(
          ephemeralCard(
            makeEmptyCard(
              "Inventory",
              "Your inventory is empty.",
              "Buy something with `/gameshop buy`.",
            ),
          ),
        );
        return;
      }
      const totalPages = Math.max(1, Math.ceil(entries.length / ShopPageSize));
      const requested = interaction.options.getInteger("page") ?? 1;
      const page = Math.min(Math.max(1, requested), totalPages);
      const pageEntries = entries.slice(
        (page - 1) * ShopPageSize,
        page * ShopPageSize,
      );
      await interaction.editReply(
        inventoryCard(
          pageEntries.map((entry) => {
            const item = findShopItemByKey(items, entry.key);
            return {
              name: item?.name ?? entry.key,
              count: entry.count,
              description: item?.description ?? "",
            };
          }),
          page,
          totalPages,
          entries.length,
        ),
      );
      return;
    }

    if (subcommand === "use") {
      const name = interaction.options.getString("item", true);
      const item = findShopItem(items, name);
      if (!item) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Unknown Item", unknownItemMessage(items, name)),
          ),
        );
        return;
      }
      if (!item.consumable && !item.roleId) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard(
              "Not Usable",
              `**${item.name}** is a collectible and cannot be used.`,
            ),
          ),
        );
        return;
      }

      const used = await withLock(
        services,
        userLockKey(`shop-use:${item.key}`, guildId, userId),
        LockTtlMs,
        async () => {
          const remaining = await consumeInventory(
            services,
            guildId,
            userId,
            item.name,
          );
          if (remaining < 0) return { kind: "none" as const };
          let reward = 0n;
          if (item.consumable) {
            reward = rollConsumableReward(config);
            if (reward > 0n) {
              try {
                await services.helpers.economy.credit(
                  guildId,
                  userId,
                  reward,
                  {
                    ledger: {
                      type: "shop_use_reward",
                      description: item.name,
                    },
                  },
                );
              } catch (error) {
                await addInventory(
                  services,
                  guildId,
                  userId,
                  item.name,
                  1,
                ).catch(() => undefined);
                throw error;
              }
            }
          }
          return { kind: "used" as const, remaining, reward };
        },
      );

      if (!used) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Shop", "That item is already being used."),
          ),
        );
        return;
      }
      if (used.kind === "none") {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard(
              "Not Owned",
              `You do not own **${item.name}**.`,
            ),
          ),
        );
        return;
      }

      const lines = [
        `Used **${item.name}**.`,
        `Remaining — **${used.remaining}**.`,
      ];
      if (used.reward > 0n) {
        lines.push(`Reward — ${formatMoney(used.reward)}.`);
      }
      if (item.roleId) {
        const guild = interaction.guild;
        lines.push(
          guild
            ? roleGrantNote(await grantRole(guild, userId, item.roleId))
            : "Role not granted: the server is unavailable.",
        );
      }
      await interaction.editReply(
        makeSuccessCard(`Used ${item.name}`, lines),
      );
      return;
    }

    if (subcommand === "equip") {
      const guild = requireGuild(
        interaction,
        "Role items only work in a server.",
      );
      const name = interaction.options.getString("item", true);
      const item = findShopItem(items, name);
      if (!item) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Unknown Item", unknownItemMessage(items, name)),
          ),
        );
        return;
      }
      if (!item.roleId) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard(
              "No Role",
              `**${item.name}** does not grant a role.`,
            ),
          ),
        );
        return;
      }
      const ownedCount = await getInventoryCount(
        services,
        guildId,
        userId,
        item.name,
      );
      if (ownedCount <= 0) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard(
              "Not Owned",
              `You do not own **${item.name}**. Buy it with \`/gameshop buy\` first.`,
            ),
          ),
        );
        return;
      }
      const result = await toggleRole(guild, userId, item.roleId);
      if (!result.toggled) {
        await interaction.editReply(
          ephemeralCard(
            makeErrorCard("Role Update Failed", roleToggleNote(result)),
          ),
        );
        return;
      }
      await interaction.editReply(
        ephemeralCard(
          makeSuccessCard(
            result.equipped ? `Equipped ${item.name}` : `Unequipped ${item.name}`,
            result.equipped
              ? `<@&${item.roleId}> was granted.`
              : `<@&${item.roleId}> was removed.`,
          ),
        ),
      );
      return;
    }

    await interaction.editReply(
      ephemeralCard(makeErrorCard("Shop", "Unknown subcommand.")),
    );
  },
};
