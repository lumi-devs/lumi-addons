import {
  errorMessage,
  isDiscordErrorCode,
  type ModuleServices,
} from "@lumi/module-kit";
import {
  Collection,
  type Snowflake,
  type ThreadChannel,
  type ThreadMember,
} from "discord.js";
import { paceRemoval } from "./rateLimit.js";

const MemberPageLimit = 100;
const GoneMemberCodes = [10003, 10007] as const;

export interface ThreadMemberSweep {
  readonly removed: number;
  readonly kept: number;
  readonly failed: number;
}

export type RemovalPace = <T>(task: () => Promise<T>) => Promise<T>;

async function listMembers(
  thread: ThreadChannel,
): Promise<Collection<Snowflake, ThreadMember>> {
  const members = new Collection<Snowflake, ThreadMember>();
  let after: Snowflake | undefined;

  for (;;) {
    const page = await thread.members.fetch({
      withMember: true,
      limit: MemberPageLimit,
      ...(after === undefined ? {} : { after }),
    });
    for (const member of page.values()) members.set(member.id, member);
    if (page.size < MemberPageLimit) return members;
    after = page.lastKey();
    if (after === undefined) return members;
  }
}

export async function removeThreadMembers(
  services: ModuleServices,
  thread: ThreadChannel,
  pace: RemovalPace = paceRemoval,
): Promise<ThreadMemberSweep> {
  const members = await listMembers(thread);
  const selfId = services.client.user?.id;
  let removed = 0;
  let kept = 0;
  let failed = 0;

  for (const member of members.values()) {
    if (member.id === selfId || member.guildMember?.user.bot === true) {
      kept += 1;
      continue;
    }
    try {
      await pace(() => thread.members.remove(member.id));
      removed += 1;
    } catch (error) {
      if (isDiscordErrorCode(error, ...GoneMemberCodes)) continue;
      failed += 1;
      services.observability.logger.warn(
        "thread-cleaner could not remove a thread member",
        {
          guildId: thread.guildId ?? undefined,
          threadId: thread.id,
          userId: member.id,
          error: errorMessage(error),
        },
      );
    }
  }

  return { removed, kept, failed };
}
