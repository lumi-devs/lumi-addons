import {
  isDiscordErrorCode,
  withKeyLock,
  withTryKeyLock,
  type ModuleServices,
  type TaskDefinition,
} from "@lumi/module-kit";
import { ModuleName, StateKey } from "../constants.js";
import {
  deleteThreadState,
  readThreadState,
  threadLockKey,
  type ThreadState,
  ThreadStateSchema,
} from "../state.js";

const ScanLimit = 5_000;
const BatchLimit = 100;
const RetryDelayMs = 15 * 60_000;
const CleanupLockTtlMs = 5 * 60_000;

async function processThread(
  services: ModuleServices,
  guildId: string,
  threadId: string,
): Promise<void> {
  await withKeyLock(services, threadLockKey(guildId, threadId), async () => {
    try {
      const current = await readThreadState(services, guildId, threadId);
      if (!current || current.dueAt > Date.now()) return;

      const cached = services.client.channels.cache?.get(threadId);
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
      await services.helpers.moduleData
        .set(guildId, ModuleName, threadId, StateKey, {
          ...current,
          dueAt: Date.now() + RetryDelayMs,
        } satisfies ThreadState)
        .catch(() => undefined);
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
  let cursor: { guildId: string; targetId: string; key: string } | null = null;
  let done = false;

  while (work < budget && !done) {
    if (!services.modules.isEnabled(guildId, ModuleName)) break;

    const entries: Array<{
      guildId: string;
      targetId: string;
      key: string;
      value: unknown;
    }> = await services.helpers.moduleData.list<unknown>({
      guildId,
      moduleName: ModuleName,
      key: StateKey,
      ...(cursor ? { after: cursor } : {}),
      limit: ScanLimit,
    });
    const last = entries.at(-1);
    if (last) {
      cursor = {
        guildId: last.guildId,
        targetId: last.targetId,
        key: last.key,
      };
    }
    done = entries.length < ScanLimit;

    for (const entry of entries) {
      if (work >= budget) break;
      if (!services.modules.isEnabled(guildId, ModuleName)) return work;

      const parsed = ThreadStateSchema.safeParse(entry.value);
      if (!parsed.success) {
        work += 1;
        await deleteThreadState(services, entry.guildId, entry.targetId);
        continue;
      }

      if (parsed.data.dueAt > now) continue;

      work += 1;
      await processThread(services, entry.guildId, entry.targetId);
    }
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
      const lockResult = await withTryKeyLock(
        services,
        `${ModuleName}:cleanup:${guild.id}`,
        CleanupLockTtlMs,
        () => cleanupGuild(services, guild.id, budget, now),
      );
      if (lockResult.acquired) {
        work += lockResult.result;
      }
    }
  },
};
