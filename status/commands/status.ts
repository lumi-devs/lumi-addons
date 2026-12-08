import {
  type CommandDefinition,
  type ModuleServices,
  requireGuildId,
  withKeyLock,
} from "@lumi/module-kit";
import {
  ephemeralCard,
  makeErrorCard,
  makeSuccessCard,
  makeWarningCard,
} from "@lumi/ui";
import {
  type ChatInputCommandInteraction,
  SlashCommandBuilder,
} from "discord.js";
import {
  ActivityKinds,
  getEntries,
  getState,
  MaxEntries,
  MaxIntervalSeconds,
  MinIntervalSeconds,
  ModuleName,
  nextEntryId,
  PresenceStates,
  StateKey,
  type StatusEntry,
  saveEntries,
  saveState,
} from "../data.js";
import {
  formatDurationSeconds,
  parseActivityKind,
  parseDurationSeconds,
  parsePresenceState,
  sanitizeStatusText,
} from "../logic.js";
import { applyNext } from "../tasks/rotate.js";
import { listCard } from "../ui.js";

const TypeChoices = ActivityKinds.map((kind) => ({
  name: kind,
  value: kind,
}));
const PresenceChoices = PresenceStates.map((presence) => ({
  name: presence,
  value: presence,
}));

function errorCard(title: string, body: string) {
  return ephemeralCard(makeErrorCard(title, body));
}

async function handleAdd(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const text = sanitizeStatusText(interaction.options.getString("text", true));
  if (!text) {
    await interaction.reply(
      errorCard(
        "Missing Text",
        "Provide status text containing at least one visible character.",
      ),
    );
    return;
  }

  const type = parseActivityKind(interaction.options.getString("type"));
  if (!type) {
    await interaction.reply(
      errorCard("Invalid Type", `Choose one of: ${ActivityKinds.join(", ")}.`),
    );
    return;
  }

  const presence = parsePresenceState(
    interaction.options.getString("presence"),
  );
  if (!presence) {
    await interaction.reply(
      errorCard(
        "Invalid Presence",
        `Choose one of: ${PresenceStates.join(", ")}.`,
      ),
    );
    return;
  }

  const outcome = await withKeyLock(
    services,
    `${ModuleName}:entries:${guildId}`,
    async (): Promise<
      { ok: true; entry: StatusEntry } | { ok: false }
    > => {
      const entries = await getEntries(services, guildId);
      if (entries.length >= MaxEntries) return { ok: false };

      const entry: StatusEntry = {
        id: nextEntryId(entries),
        text,
        type,
        presence,
      };
      await saveEntries(services, guildId, [...entries, entry]);
      return { ok: true, entry };
    },
  );

  if (!outcome.ok) {
    await interaction.reply(
      errorCard(
        "Limit Reached",
        `This server already has the maximum of ${MaxEntries} statuses. Remove one first.`,
      ),
    );
    return;
  }

  const { entry } = outcome;
  await interaction.reply(
    ephemeralCard(
      makeSuccessCard("Status Added", [
        `**#${entry.id}** · ${entry.type} · ${entry.presence}`,
        entry.text,
        "Placeholders `{guilds}` and `{users}` resolve when the status is applied.",
      ]),
    ),
  );
}

async function handleRemove(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const id = interaction.options.getInteger("id", true);
  const removed = await withKeyLock(
    services,
    `${ModuleName}:entries:${guildId}`,
    async (): Promise<boolean> => {
      const entries = await getEntries(services, guildId);
      const remaining = entries.filter((entry) => entry.id !== id);
      if (remaining.length === entries.length) return false;
      await saveEntries(services, guildId, remaining);
      return true;
    },
  );
  if (!removed) {
    await interaction.reply(
      errorCard(
        "Not Found",
        `No status with id **#${id}**. Check \`/status list\`.`,
      ),
    );
    return;
  }

  await interaction.reply(
    ephemeralCard(
      makeSuccessCard("Status Removed", `Entry **#${id}** was deleted.`),
    ),
  );
}

async function handleList(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const [entries, state] = await Promise.all([
    getEntries(services, guildId),
    getState(services, guildId),
  ]);
  await interaction.reply(
    ephemeralCard(
      listCard({
        entries,
        state,
        page: 0,
        userId: interaction.user.id,
      }),
    ),
  );
}

async function handleInterval(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const seconds = parseDurationSeconds(
    interaction.options.getString("duration", true),
  );
  if (
    seconds === null ||
    seconds < MinIntervalSeconds ||
    seconds > MaxIntervalSeconds
  ) {
    await interaction.reply(
      errorCard(
        "Invalid Duration",
        `Use a duration between ${formatDurationSeconds(MinIntervalSeconds)} and ${formatDurationSeconds(MaxIntervalSeconds)}, e.g. \`1m\`, \`5m\`, or \`1h\`.`,
      ),
    );
    return;
  }

  await withKeyLock(
    services,
    `${ModuleName}:${StateKey}:${guildId}`,
    async () => {
      const state = await getState(services, guildId);
      const now = Date.now();
      await saveState(services, guildId, {
        ...state,
        intervalSeconds: seconds,
        nextAt: now + seconds * 1_000,
        activatedAt: state.enabled ? now : state.activatedAt,
      });
    },
  );

  await interaction.reply(
    ephemeralCard(
      makeSuccessCard(
        "Interval Updated",
        `Statuses now rotate every **${formatDurationSeconds(seconds)}**.`,
      ),
    ),
  );
}

async function handleToggle(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const enabled = await withKeyLock(
    services,
    `${ModuleName}:${StateKey}:${guildId}`,
    async () => {
      const state = await getState(services, guildId);
      const nextEnabled = !state.enabled;
      const now = Date.now();
      await saveState(services, guildId, {
        ...state,
        enabled: nextEnabled,
        activatedAt: nextEnabled ? now : state.activatedAt,
        nextAt: nextEnabled ? now : state.nextAt,
      });
      return nextEnabled;
    },
  );

  await interaction.reply(
    ephemeralCard(
      makeSuccessCard(
        enabled ? "Rotation Enabled" : "Rotation Disabled",
        enabled
          ? "The next status is due immediately and applies within a minute."
          : "The current presence stays as-is until rotation is enabled again.",
      ),
    ),
  );
}

async function handlePreview(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  const outcome = await withKeyLock(
    services,
    `${ModuleName}:${StateKey}:${guildId}`,
    async () => {
      const [entries, state] = await Promise.all([
        getEntries(services, guildId),
        getState(services, guildId),
      ]);
      if (entries.length === 0) {
        return { kind: "empty" as const };
      }

      const now = Date.now();
      const base = state.enabled ? { ...state, activatedAt: now } : state;
      const applied = await applyNext(services, guildId, base, entries, now);
      if (!applied) {
        return { kind: "failed" as const };
      }
      return { kind: "applied" as const, applied, state };
    },
  );

  if (outcome.kind === "empty") {
    await interaction.reply(
      errorCard(
        "Nothing to Preview",
        "Add a status with `/status add` before previewing.",
      ),
    );
    return;
  }
  if (outcome.kind === "failed") {
    await interaction.reply(
      errorCard("Nothing to Preview", "The next status could not be applied."),
    );
    return;
  }

  const { applied, state } = outcome;
  const body = [
    `**#${applied.id}** · ${applied.type} · ${applied.presence}`,
    applied.text,
  ];
  if (state.enabled) {
    body.push(
      `Next apply in ${formatDurationSeconds(state.intervalSeconds)}.`,
    );
    await interaction.reply(
      ephemeralCard(makeSuccessCard("Status Applied", body)),
    );
    return;
  }

  body.push("Rotation is disabled, so this preview will not repeat.");
  await interaction.reply(
    ephemeralCard(makeWarningCard("Preview Applied", body)),
  );
}

export const statusCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("status")
    .setDescription("Manage the bot's rotating presence.")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("add")
        .setDescription("Add a rotating status")
        .addStringOption((option) =>
          option
            .setName("text")
            .setDescription("Status text; supports {guilds} and {users}")
            .setMaxLength(128)
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("type")
            .setDescription("Activity type (default Playing)")
            .addChoices(...TypeChoices)
            .setRequired(false),
        )
        .addStringOption((option) =>
          option
            .setName("presence")
            .setDescription("Online status (default online)")
            .addChoices(...PresenceChoices)
            .setRequired(false),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("remove")
        .setDescription("Remove a status by id")
        .addIntegerOption((option) =>
          option
            .setName("id")
            .setDescription("Entry id from /status list")
            .setMinValue(1)
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("list").setDescription("List rotating statuses"),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("interval")
        .setDescription("Set the rotation interval")
        .addStringOption((option) =>
          option
            .setName("duration")
            .setDescription(
              "Between 1m and 24h (1-minute cron resolution), e.g. 1m, 5m, 1h",
            )
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("toggle")
        .setDescription("Enable or disable rotation"),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("preview")
        .setDescription("Apply the next status immediately"),
    ),
  guildOnly: true,
  ownerOnly: true,
  async execute(interaction, services) {
    const guildId = requireGuildId(interaction.guildId);
    if (!guildId) {
      await interaction.reply(
        errorCard("Server Only", "This command can only be used in a server."),
      );
      return;
    }

    if (!services.modules.isEnabled(guildId, ModuleName)) {
      await interaction.reply(
        errorCard("Module Disabled", "The status module is disabled here."),
      );
      return;
    }

    switch (interaction.options.getSubcommand(true)) {
      case "add":
        await handleAdd(interaction, services, guildId);
        return;
      case "remove":
        await handleRemove(interaction, services, guildId);
        return;
      case "list":
        await handleList(interaction, services, guildId);
        return;
      case "interval":
        await handleInterval(interaction, services, guildId);
        return;
      case "toggle":
        await handleToggle(interaction, services, guildId);
        return;
      case "preview":
        await handlePreview(interaction, services, guildId);
        return;
    }
  },
};
