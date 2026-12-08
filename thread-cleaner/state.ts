import type {
  ModuleServices,
  ScopedDataAccessor,
} from "@lumi/module-kit";
import { z } from "zod";
import { ModuleName } from "./constants.js";

export const ThreadStateSchema = z.object({
  parentId: z.string().min(1),
  dueAt: z.number().finite(),
  action: z.enum(["archive", "lock"]),
  createdAt: z.number().finite(),
});

export type ThreadState = z.infer<typeof ThreadStateSchema>;

export function threadLockKey(guildId: string, threadId: string): string {
  return `${ModuleName}:thread:${guildId}:${threadId}`;
}

export function threadScope(
  services: ModuleServices,
  guildId: string,
): ScopedDataAccessor {
  return services.data.custom("threads", guildId);
}

export async function readThreadState(
  services: ModuleServices,
  guildId: string,
  threadId: string,
): Promise<ThreadState | null> {
  try {
    const stored = await threadScope(services, guildId).get<unknown>(threadId);
    const parsed = ThreadStateSchema.safeParse(stored);
    return parsed.success ? parsed.data : null;
  } catch (error) {
    services.observability.logger.warn("thread-cleaner state read failed", {
      guildId,
      threadId,
      error,
    });
    return null;
  }
}

export async function writeThreadState(
  services: ModuleServices,
  guildId: string,
  threadId: string,
  state: ThreadState,
): Promise<void> {
  await threadScope(services, guildId).set(threadId, state);
}

export async function deleteThreadState(
  services: ModuleServices,
  guildId: string,
  threadId: string,
): Promise<void> {
  await threadScope(services, guildId)
    .delete(threadId)
    .catch(() => undefined);
}
