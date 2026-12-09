import { describe, expect, it } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { Collection } from "discord.js";
import { removeThreadMembers } from "../members.js";

const immediate = async <T>(task: () => Promise<T>): Promise<T> => task();

interface FakeMember {
  id: string;
  bot?: boolean;
}

function fakeServices(warnings: string[] = []): ModuleServices {
  return {
    client: { user: { id: "self" } },
    observability: {
      logger: {
        warn: (message: string) => {
          warnings.push(message);
        },
      },
    },
  } as unknown as ModuleServices;
}

function fakeThread(
  pages: FakeMember[][],
  failures: Record<string, unknown> = {},
) {
  const fetches: Array<{ withMember?: boolean; after?: string; limit?: number }> =
    [];
  const removals: string[] = [];
  const thread = {
    id: "thread-1",
    guildId: "guild-1",
    members: {
      async fetch(options: {
        withMember?: boolean;
        after?: string;
        limit?: number;
      }) {
        fetches.push(options);
        const page = pages.shift() ?? [];
        return new Collection(
          page.map((member) => [
            member.id,
            {
              id: member.id,
              guildMember:
                member.bot === undefined ? null : { user: { bot: member.bot } },
            },
          ]),
        );
      },
      async remove(id: string) {
        const failure = failures[id];
        if (failure) throw failure;
        removals.push(id);
      },
    },
  };
  return { thread, fetches, removals };
}

describe("removeThreadMembers", () => {
  it("removes humans and keeps the bot and other bots", async () => {
    const { thread, removals } = fakeThread([
      [
        { id: "self", bot: true },
        { id: "bot-a", bot: true },
        { id: "human-a", bot: false },
        { id: "left-user" },
      ],
    ]);

    const sweep = await removeThreadMembers(fakeServices(), thread as never, immediate);

    expect(removals).toEqual(["human-a", "left-user"]);
    expect(sweep).toEqual({ removed: 2, kept: 2, failed: 0 });
  });

  it("ignores members Discord already dropped and counts real failures", async () => {
    const warnings: string[] = [];
    const { thread, removals } = fakeThread(
      [[{ id: "gone", bot: false }, { id: "blocked", bot: false }]],
      {
        gone: Object.assign(new Error("Unknown Member"), { code: 10007 }),
        blocked: Object.assign(new Error("Missing Permissions"), { code: 50013 }),
      },
    );

    const sweep = await removeThreadMembers(fakeServices(warnings), thread as never, immediate);

    expect(removals).toEqual([]);
    expect(sweep).toEqual({ removed: 0, kept: 0, failed: 1 });
    expect(warnings).toHaveLength(1);
  });

  it("reads every member page", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `u${index}`,
      bot: false,
    }));
    const { thread, fetches, removals } = fakeThread([
      firstPage,
      [{ id: "u100", bot: false }],
    ]);

    const sweep = await removeThreadMembers(fakeServices(), thread as never, immediate);

    expect(fetches[0]).toMatchObject({ withMember: true, limit: 100 });
    expect(fetches[1]).toMatchObject({ after: "u99", limit: 100 });
    expect(removals).toHaveLength(101);
    expect(sweep.removed).toBe(101);
  });
});
