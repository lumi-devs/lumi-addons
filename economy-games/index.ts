import { defineAddon, deleteGuildUserData } from "@lumi/addon-kit";
import type {
  ListenerDefinition,
  ModuleDefinition,
  ModuleServices,
} from "@lumi/module-kit";
import type { Interaction } from "discord.js";
import {
  blackjackCommand,
  handleBlackjackButton,
} from "./commands/blackjack.js";
import { coinflipCommand } from "./commands/coinflip.js";
import { crimeCommand, handleCrimeSelect } from "./commands/crime.js";
import { diceCommand } from "./commands/dice.js";
import {
  begCommand,
  fishCommand,
  mineCommand,
  workCommand,
} from "./commands/grind.js";
import { rouletteCommand } from "./commands/roulette.js";
import { shopCommand } from "./commands/shop.js";
import { slotsCommand } from "./commands/slots.js";
import { ConfigSchema, ModuleName } from "./data.js";

const interactionListener: ListenerDefinition = {
  event: "interactionCreate",
  async handler(interaction: Interaction, services: ModuleServices) {
    if (interaction.isButton()) {
      if (interaction.customId.startsWith(`${ModuleName}:blackjack:`)) {
        await handleBlackjackButton(interaction, services);
      }
      return;
    }
    if (interaction.isStringSelectMenu()) {
      if (interaction.customId.startsWith(`${ModuleName}:crime:`)) {
        await handleCrimeSelect(interaction, services);
      }
    }
  },
};

const moduleDefinition: ModuleDefinition = defineAddon({
  name: ModuleName,
  displayName: "Economy Games",
  emoji: "🎰",
  description:
    "Blackjack, roulette, crime, work grinds, and a role-granting shop on the economy ledger.",
  version: "2.1.0",
  config: ConfigSchema,
  dataLifecycle: {
    async exportUserData(
      services: ModuleServices,
      guildId: string,
      userId: string,
    ) {
      const scope = services.data.member(guildId, userId);
      const records: Array<{ key: string; value: unknown }> = [];
      let after: string | undefined;
      for (;;) {
        const page = await scope.list({
          limit: 500,
          ...(after === undefined ? {} : { after }),
        });
        for (const row of page.rows) {
          records.push({ key: row.key, value: row.value });
        }
        const last = page.rows.at(-1);
        if (!page.hasMore || last === undefined) break;
        after = last.id;
      }
      return { records };
    },
    async deleteUserData(
      services: ModuleServices,
      guildId: string,
      userId: string,
    ) {
      const { deleted } = await deleteGuildUserData(services, guildId, userId);
      return { deleted };
    },
  },
  commands: [
    blackjackCommand,
    rouletteCommand,
    coinflipCommand,
    diceCommand,
    slotsCommand,
    crimeCommand,
    workCommand,
    begCommand,
    fishCommand,
    mineCommand,
    shopCommand,
  ],
  listeners: [interactionListener],
  tasks: [],
});

export default moduleDefinition;
