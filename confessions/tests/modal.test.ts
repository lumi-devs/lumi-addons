import { describe, expect, it, vi } from "bun:test";
import type { ModuleServices } from "@lumi/module-kit";
import { showModal } from "../listeners/helpers.js";

function services(warn: (message: string, meta?: unknown) => void) {
  return {
    observability: { logger: { warn } },
  } as unknown as ModuleServices;
}

describe("showModal", () => {
  it("logs a warning when the interaction expired before the modal opened", async () => {
    const warn = vi.fn();
    const interaction = {
      guildId: "guild",
      showModal: async () => {
        throw Object.assign(new Error("Unknown interaction"), { code: 10062 });
      },
    };

    await showModal(
      interaction as never,
      services(warn),
      {} as never,
    );

    expect(warn).toHaveBeenCalledOnce();
  });

  it("rethrows other failures", async () => {
    const interaction = {
      guildId: "guild",
      showModal: async () => {
        throw Object.assign(new Error("Missing Access"), { code: 50001 });
      },
    };

    await expect(
      showModal(interaction as never, services(vi.fn()), {} as never),
    ).rejects.toThrow("Missing Access");
  });
});
