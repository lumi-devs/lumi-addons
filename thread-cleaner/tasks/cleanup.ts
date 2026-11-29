import {
  tryKeyLock,
  withKeyLock,
  type LockRelease,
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

function errorCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  const code = error.code;
  if (typeof code === "number") return code;
  if (typeof code === "string" && /^\d+$/.test(code)) return Number(code);
  return null;
}

function isUnknownChannelError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 10_003 || code === 10_008;
}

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
      if (isUnknownChannelError(error)) {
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
    const queues = new Map<
      string,
      {
        entries: Array<{ guildId: string; targetId: string; key: string; value: unknown }>;
        cursor: { guildId: string; targetId: string; key: string } | null;
        done: boolean;
      }
    >();
    const guildLocks = new Map<string, LockRelease | null>();
    let work = 0;
    let progressed = true;

    try {
      while (work < BatchLimit && progressed) {
        progressed = false;

        for (const guild of ordered) {
          if (work >= BatchLimit) break;

          if (!guildLocks.has(guild.id)) {
            const release = await tryKeyLock(
              services,
              `${ModuleName}:cleanup:${guild.id}`,
              CleanupLockTtlMs,
            );
            guildLocks.set(guild.id, release);
          }
          if (!guildLocks.get(guild.id)) continue;

          let state = queues.get(guild.id);
          if (!state) {
            state = { entries: [], cursor: null, done: false };
            queues.set(guild.id, state);
          }

          if (state.entries.length === 0 && !state.done) {
            state.entries = await services.helpers.moduleData.list<unknown>({
              guildId: guild.id,
              moduleName: ModuleName,
              key: StateKey,
              ...(state.cursor ? { after: state.cursor } : {}),
              limit: ScanLimit,
            });
            const last = state.entries.at(-1);
            if (last) {
              state.cursor = {
                guildId: last.guildId,
                targetId: last.targetId,
                key: last.key,
              };
            }
            state.done = state.entries.length < ScanLimit;
            if (!state.done) progressed = true;
          }

          if (!services.modules.isEnabled(guild.id, ModuleName)) {
            state.entries.length = 0;
            state.done = true;
            continue;
          }

          while (state.entries.length > 0 && work < BatchLimit) {
            const entry = state.entries.shift();
            if (!entry) break;

            const parsed = ThreadStateSchema.safeParse(entry.value);
            if (!parsed.success) {
              work += 1;
              progressed = true;
              await deleteThreadState(services, entry.guildId, entry.targetId);
              break;
            }

            if (parsed.data.dueAt > now) continue;

            work += 1;
            progressed = true;
            await processThread(services, entry.guildId, entry.targetId);
            break;
          }
        }
      }
    } finally {
      await Promise.all(
        [...guildLocks.values()]
          .filter((release): release is LockRelease => release !== null)
          .map((release) => release().catch(() => undefined)),
      );
    }
  },
};
