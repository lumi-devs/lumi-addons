import { describe, expect, it } from "bun:test";
import { PermissionFlagsBits } from "discord.js";
import { sweepCommand } from "../commands/sweep.js";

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
});
