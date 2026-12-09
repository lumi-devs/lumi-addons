import {
  errorMessage,
  isDiscordErrorCode,
  type ModuleServices,
  mapWithConcurrency,
  type TaskDefinition,
  withKeyLock,
  withTryKeyLock,
} from "@lumi/module-kit";
import { ModuleName } from "../constants.js";
import { removeThreadMembers } from "../members.js";
import {
  deleteThreadState,
  readThreadState,
  type ThreadState,
  ThreadStateSchema,
  threadLockKey,
  threadScope,
  writeThreadState,
} from "../state.js";

const ScanLimit = 5_000;
const BatchLimit = 100;
const RetryDelayMs = 15 * 60_000;
const CleanupLockTtlMs = 15 * 60_000;

async function processThread(
  services: ModuleServices,
  guildId: string,
  threadId: string,
): Promise<void> {
  await withKeyLock(services, threadLockKey(guildId, threadId), async () => {
    try {
      const current = await readThreadState(services, guildId, threadId);
      if (!current || current.dueAt > Date.now()) return;

      const cached = services.client.channels.cache.get(threadId);
      if (cached) {
        if (!cached.isThread() || cached.archived) {
          await deleteThreadState(services, guildId, threadId);
          return;
        }
      }

      const channel = await services.client.channels.fetch(threadId, {
        force: true,
      });
      if (!channel?.isThread() || channel.archived) {
        await deleteThreadState(services, guildId, threadId);
        return;
      }

      await removeThreadMembers(services, channel).catch((error: unknown) => {
        services.observability.logger.warn(
          "thread-cleaner could not clear thread members",
          { guildId, threadId, error: errorMessage(error) },
        );
      });

      if (current.action === "lock") {
        await channel.setLocked(true);
      }
      await channel.setArchived(true);
      await deleteThreadState(services, guildId, threadId);
    } catch (error) {
      if (isDiscordErrorCode(error, 10003, 10008)) {
        await deleteThreadState(services, guildId, threadId);
        return;
      }
      services.observability.logger.warn(
        "thread-cleaner failed to clean up thread",
        { guildId, threadId, error },
      );

      const current = await readThreadState(services, guildId, threadId);
      if (!current) return;
      await writeThreadState(services, guildId, threadId, {
        ...current,
        dueAt: Date.now() + RetryDelayMs,
      } satisfies ThreadState).catch(() => undefined);
    }
  });
}

async function cleanupGuild(
  services: ModuleServices,
  guildId: string,
  budget: number,
  now: number,
): Promise<number> {
  let work = 0;
  let cursor: string | undefined;
  const scope = threadScope(services, guildId);

  while (work < budget) {
    if (!services.modules.isEnabled(guildId, ModuleName)) break;

    const page = await scope.list<unknown>({
      limit: ScanLimit,
      ...(cursor !== undefined ? { after: cursor } : {}),
    });
    cursor = page.rows.at(-1)?.id;

    const invalidKeys: string[] = [];
    const dueThreadIds: string[] = [];

    for (const entry of page.rows) {
      if (work >= budget) break;
      if (!services.modules.isEnabled(guildId, ModuleName)) return work;

      const parsed = ThreadStateSchema.safeParse(entry.value);
      if (!parsed.success) {
        work += 1;
        invalidKeys.push(entry.key);
        continue;
      }

      if (parsed.data.dueAt > now) continue;

      work += 1;
      dueThreadIds.push(entry.key);
    }

    if (invalidKeys.length > 0) {
      await mapWithConcurrency(invalidKeys, 5, (threadId) =>
        deleteThreadState(services, guildId, threadId),
      );
    }
    if (dueThreadIds.length > 0) {
      await mapWithConcurrency(dueThreadIds, 5, (threadId) =>
        processThread(services, guildId, threadId),
      );
    }

    if (!page.hasMore || cursor === undefined) break;
  }

  return work;
}

export const cleanupTask: TaskDefinition = {
  name: "cleanup-inactive-threads",
  cron: "*/5 * * * *",
  timezone: "UTC",
  async handler(services) {
    const guilds = [...services.client.guilds.cache.values()]
      .filter((guild) => services.modules.isEnabled(guild.id, ModuleName))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (guilds.length === 0) return;

    const offset = Math.floor(Date.now() / 300_000) % guilds.length;
    const ordered = guilds.slice(offset).concat(guilds.slice(0, offset));
    const now = Date.now();
    let work = 0;

    for (let i = 0; i < ordered.length && work < BatchLimit; i += 1) {
      const guild = ordered[i];
      if (!guild) continue;
      const budget = Math.ceil((BatchLimit - work) / (ordered.length - i));
      try {
        const lockResult = await withTryKeyLock(
          services,
          `${ModuleName}:cleanup:${guild.id}`,
          CleanupLockTtlMs,
          () => cleanupGuild(services, guild.id, budget, now),
        );
        if (lockResult.acquired) {
          work += lockResult.result;
        }
      } catch (error) {
        services.observability.logger.warn(
          "thread-cleaner guild cleanup failed",
          { guildId: guild.id, error },
        );
      }
    }
  },
};
