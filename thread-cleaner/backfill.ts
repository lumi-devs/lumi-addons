import {
  type ModuleServices,
  mapWithConcurrency,
  type TaskDefinition,
  withKeyLock,
} from "@lumi/module-kit";
import type {
  AnyThreadChannel,
  Guild,
  ReadonlyCollection,
} from "discord.js";
import { getConfig } from "./config.js";
import { ModuleName } from "./constants.js";
import {
  readThreadState,
  type ThreadState,
  threadLockKey,
  writeThreadState,
} from "./state.js";

const BackfillConcurrency = 5;

export interface BackfillResult {
  scanned: number;
  tracked: number;
}

async function lastActivityAt(thread: AnyThreadChannel): Promise<number> {
  if (thread.lastMessage) return thread.lastMessage.createdTimestamp;
  const latest = await thread.messages.fetch({ limit: 1 }).catch(() => null);
  const message = latest?.first();
  if (message) return message.createdTimestamp;
  return thread.createdTimestamp ?? Date.now();
}

/**
 * Threads created while the bot was offline never fire ThreadCreate, so they
 * have no state and the cleanup sweep cannot see them. Adopt every active
 * thread in an enabled parent channel that is still missing state.
 */
export async function backfillGuild(
  services: ModuleServices,
  guild: Guild,
): Promise<BackfillResult> {
  if (!services.modules.isEnabled(guild.id, ModuleName)) {
    return { scanned: 0, tracked: 0 };
  }
  const config = await getConfig(services, guild.id);
  if (config.enabledChannelIds.length === 0) {
    return { scanned: 0, tracked: 0 };
  }

  let threads: ReadonlyCollection<string, AnyThreadChannel>;
  try {
    ({ threads } = await guild.channels.fetchActiveThreads());
  } catch (error) {
    services.observability.logger.warn(
      "thread-cleaner could not list active threads",
      { guildId: guild.id, error },
    );
    return { scanned: 0, tracked: 0 };
  }

  const parents = new Set(config.enabledChannelIds);
  const candidates = [...threads.values()].filter(
    (thread) => thread.parentId !== null && parents.has(thread.parentId),
  );

  let tracked = 0;
  await mapWithConcurrency(candidates, BackfillConcurrency, async (thread) => {
    const parentId = thread.parentId;
    if (!parentId) return;

    await withKeyLock(
      services,
      threadLockKey(guild.id, thread.id),
      async () => {
        const existing = await readThreadState(services, guild.id, thread.id);
        if (existing) return;

        const activityAt = await lastActivityAt(thread);
        const state: ThreadState = {
          parentId,
          dueAt: activityAt + config.inactiveDurationMinutes * 60_000,
          action: config.action,
          createdAt: thread.createdTimestamp ?? activityAt,
        };
        await writeThreadState(services, guild.id, thread.id, state);
        tracked += 1;
      },
    );
  });

  return { scanned: candidates.length, tracked };
}

export async function backfillAllGuilds(
  services: ModuleServices,
): Promise<void> {
  for (const guild of services.client.guilds.cache.values()) {
    try {
      await backfillGuild(services, guild);
    } catch (error) {
      services.observability.logger.warn("thread-cleaner backfill failed", {
        guildId: guild.id,
        error,
      });
    }
  }
}

export const backfillTask: TaskDefinition = {
  name: "backfill-active-threads",
  cron: "0 * * * *",
  timezone: "UTC",
  handler: backfillAllGuilds,
};
