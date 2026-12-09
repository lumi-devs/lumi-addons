import { describe, expect, it } from "bun:test";
import { createPacer } from "../rateLimit.js";

describe("createPacer", () => {
  it("spaces task starts by the interval", async () => {
    const pace = createPacer(30);
    const starts: number[] = [];
    const started = performance.now();

    await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        pace(async () => {
          starts.push(performance.now() - started);
          return index;
        }),
      ),
    );

    expect(starts).toHaveLength(4);
    for (let index = 1; index < starts.length; index += 1) {
      expect((starts[index] ?? 0) - (starts[index - 1] ?? 0)).toBeGreaterThanOrEqual(25);
    }
  });

  it("keeps running after a task fails", async () => {
    const pace = createPacer(5);

    await expect(
      pace(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(pace(async () => "ok")).resolves.toBe("ok");
  });
});
