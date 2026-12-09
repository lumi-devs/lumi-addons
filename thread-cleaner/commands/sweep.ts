import {
  type CommandDefinition,
  errorMessage,
  type ModuleServices,
  mapWithConcurrency,
} from "@lumi/module-kit";
import {
  type CardReply,
  cardMessage,
  ephemeralCard,
  makeEmptyCard,
  makeErrorCard,
  makeInfoCard,
  makeSuccessCard,
  makeWarningCard,
} from "@lumi/ui";
import {
  type AnyThreadChannel,
  type ChatInputCommandInteraction,
  type GuildBasedChannel,
  MessageFlags,
  PermissionFlagsBits,
  type ReadonlyCollection,
  SlashCommandBuilder,
  type Snowflake,
  type ThreadManager,
} from "discord.js";
import { getConfig } from "../config.js";
import { removeThreadMembers } from "../members.js";
import { deleteThreadState } from "../state.js";

const ThreadConcurrency = 4;
const ProgressIntervalMs = 2_000;
const ProgressSize = 20;
const FilledBlock = "█";
const EmptyBlock = "░";
const PartialBlocks = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;

interface ThreadHost {
  readonly id: string;
  readonly threads: ThreadManager;
}

interface SweepTotals {
  threads: number;
  removed: number;
  kept: number;
  archived: number;
  failed: number;
}

export interface ProgressState {
  readonly totals: SweepTotals;
  readonly total: number;
  readonly current: string | null;
}

function threadHost(channel: GuildBasedChannel | null): ThreadHost | null {
  const target = channel?.isThread() ? channel.parent : channel;
  if (!target || !("threads" in target)) return null;
  return { id: target.id, threads: target.threads };
}

function progressBar(done: number, total: number): string {
  const ratio = total > 0 ? Math.min(Math.max(done / total, 0), 1) : 0;
  const eighths = Math.round(ratio * ProgressSize * 8);
  const full = Math.floor(eighths / 8);
  const remainder = eighths % 8;
  const empty = Math.max(0, ProgressSize - full - (remainder > 0 ? 1 : 0));
  return `${FilledBlock.repeat(full)}${PartialBlocks[remainder] ?? ""}${EmptyBlock.repeat(empty)}`;
}

export function progressCard(state: ProgressState): CardReply {
  const percent =
    state.total > 0 ? Math.round((state.totals.threads / state.total) * 100) : 0;
  const body = [
    `${progressBar(state.totals.threads, state.total)} **${percent}%**`,
    `**${state.totals.threads} / ${state.total}** threads · **${state.totals.removed}** members removed`,
  ];
  if (state.current) body.push(`-# ${state.current}`);
  body.push("-# Discord paces thread-member changes at about one per second.");
  return makeInfoCard("🧹 Sweeping threads", body);
}

function summaryCard(hostId: string, totals: SweepTotals): CardReply {
  const body = [
    `**${totals.threads}** ${totals.threads === 1 ? "thread" : "threads"} in <#${hostId}>`,
    `**${totals.removed}** members removed · **${totals.kept}** bots kept`,
    `**${totals.archived}** archived`,
  ];
  if (totals.failed > 0) {
    return makeWarningCard("Sweep finished with errors", [
      ...body,
      `${totals.failed} ${totals.failed === 1 ? "operation" : "operations"} failed. Check the bot logs for details.`,
    ]);
  }
  return makeSuccessCard("Threads swept", body);
}

function startProgress(
  interaction: ChatInputCommandInteraction,
  read: () => ProgressState,
): () => Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let lastKey = "";
  let chain: Promise<void> = Promise.resolve();

  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      chain = chain.then(tick);
    }, delay);
    timer.unref();
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const state = read();
      const key = `${state.totals.threads}:${state.totals.removed}:${state.current ?? ""}`;
      if (key !== lastKey) {
        await interaction.editReply(cardMessage(progressCard(state)));
        lastKey = key;
      }
      schedule(ProgressIntervalMs);
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 10015 || code === 10062 || code === 10008) {
        stopped = true;
        return;
      }
      const retryAfter = (error as { retryAfter?: number }).retryAfter;
      schedule(
        typeof retryAfter === "number"
          ? Math.max(ProgressIntervalMs, retryAfter + 250)
          : 5_000,
      );
    }
  };

  schedule(0);

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await chain;
  };
}

async function sweepThread(
  services: ModuleServices,
  thread: AnyThreadChannel,
  action: "archive" | "lock",
  totals: SweepTotals,
): Promise<void> {
  const members = await removeThreadMembers(services, thread);
  totals.removed += members.removed;
  totals.kept += members.kept;
  totals.failed += members.failed;
  if (action === "lock") await thread.setLocked(true);
  await thread.setArchived(true);
  totals.archived += 1;
  if (thread.guildId) {
    await deleteThreadState(services, thread.guildId, thread.id);
  }
}

async function execute(
  interaction: ChatInputCommandInteraction,
  services: ModuleServices,
): Promise<void> {
  const channel = interaction.channel;
  const host = channel && "guildId" in channel ? threadHost(channel) : null;
  if (!host) {
    await interaction.reply(
      ephemeralCard(
        makeErrorCard(
          "Threads Only",
          "Run `/sweep` in a text channel that has threads.",
        ),
      ),
    );
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let threads: ReadonlyCollection<Snowflake, AnyThreadChannel>;
  try {
    ({ threads } = await host.threads.fetchActive());
  } catch (error) {
    await interaction.editReply(
      cardMessage(
        makeErrorCard(
          "Sweep Failed",
          `Discord rejected the thread fetch: ${errorMessage(error)}`,
        ),
      ),
    );
    return;
  }

  if (threads.size === 0) {
    await interaction.editReply(
      cardMessage(
        makeEmptyCard(
          "Nothing to Sweep",
          `There are no active threads under <#${host.id}>.`,
        ),
      ),
    );
    return;
  }

  const config = await getConfig(services, interaction.guildId ?? "");
  const totals: SweepTotals = {
    threads: 0,
    removed: 0,
    kept: 0,
    archived: 0,
    failed: 0,
  };
  let current: string | null = null;

  const stopProgress = startProgress(interaction, () => ({
    totals,
    total: threads.size,
    current,
  }));

  try {
    await mapWithConcurrency(
      [...threads.values()],
      ThreadConcurrency,
      async (thread) => {
        current = thread.name;
        try {
          await sweepThread(services, thread, config.action, totals);
          totals.threads += 1;
        } catch (error) {
          totals.failed += 1;
          services.observability.logger.warn(
            "thread-cleaner sweep failed for a thread",
            {
              guildId: thread.guildId ?? undefined,
              threadId: thread.id,
              error: errorMessage(error),
            },
          );
        }
      },
    );
  } finally {
    await stopProgress();
  }

  await interaction.editReply(cardMessage(summaryCard(host.id, totals)));
}

export const sweepCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("sweep")
    .setDescription(
      "Remove members from every active thread in this channel, then archive them",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  userPermissions: [PermissionFlagsBits.ManageMessages],
  botPermissions: [PermissionFlagsBits.ManageThreads],
  guildOnly: true,
  cooldownSeconds: 30,
  concurrency: 1,
  execute,
};
