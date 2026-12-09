import { describe, expect, it } from "bun:test";
import type { CardReply } from "@lumi/ui";
import { PermissionFlagsBits } from "discord.js";
import { progressCard, sweepCommand } from "../commands/sweep.js";

const textOf = (card: CardReply): string =>
  JSON.stringify((card.components[0] as { toJSON(): unknown }).toJSON());

const totals = (threads: number, removed: number) => ({
  threads,
  removed,
  kept: 0,
  archived: threads,
  failed: 0,
});

describe("/sweep", () => {
  it("is hidden from members without Manage Messages", () => {
    const json = sweepCommand.data.toJSON();

    expect(json.name).toBe("sweep");
    expect(json.default_member_permissions).toBe(
      String(PermissionFlagsBits.ManageMessages),
    );
    expect(sweepCommand.userPermissions).toEqual([
      PermissionFlagsBits.ManageMessages,
    ]);
    expect(sweepCommand.botPermissions).toEqual([
      PermissionFlagsBits.ManageThreads,
    ]);
  });

  it("fills the progress bar as threads finish", () => {
    const idle = textOf(
      progressCard({ totals: totals(0, 0), total: 4, current: null }),
    );
    const half = textOf(
      progressCard({ totals: totals(2, 7), total: 4, current: "Confession #14" }),
    );
    const done = textOf(
      progressCard({ totals: totals(4, 12), total: 4, current: null }),
    );

    expect(idle).toContain("**0%**");
    expect(idle).toContain("░".repeat(20));
    expect(half).toContain("**50%**");
    expect(half).toContain("**2 / 4** threads · **7** members removed");
    expect(half).toContain("Confession #14");
    expect(done).toContain("**100%**");
    expect(done).toContain("█".repeat(20));
  });
});
