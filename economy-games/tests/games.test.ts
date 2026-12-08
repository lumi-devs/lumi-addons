import { describe, expect, it } from "bun:test";
import {
  flipCoin,
  resolveCoinflip,
  resolveDice,
  resolveSlots,
  rollDice,
  spinSlots,
} from "../games.js";

describe("Coinflip", () => {
  it("pays 1.96x on a correct call", () => {
    expect(resolveCoinflip(100n, "heads", "heads")).toBe(196n);
  });

  it("pays nothing on a wrong call", () => {
    expect(resolveCoinflip(100n, "heads", "tails")).toBe(0n);
  });

  it("flips only heads or tails", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(["heads", "tails"]).toContain(flipCoin());
    }
  });
});

describe("Dice", () => {
  it("pays 2.35x on the correct side", () => {
    expect(resolveDice(100n, "over", 10)).toBe(235n);
    expect(resolveDice(100n, "under", 4)).toBe(235n);
  });

  it("pays 5.7x on exactly seven", () => {
    expect(resolveDice(100n, "seven", 7)).toBe(570n);
  });

  it("loses on seven for over and under", () => {
    expect(resolveDice(100n, "over", 7)).toBe(0n);
    expect(resolveDice(100n, "under", 7)).toBe(0n);
  });

  it("rolls two dice", () => {
    for (let i = 0; i < 50; i += 1) {
      const [first, second] = rollDice();
      expect(first).toBeGreaterThanOrEqual(1);
      expect(first).toBeLessThanOrEqual(6);
      expect(second).toBeGreaterThanOrEqual(1);
      expect(second).toBeLessThanOrEqual(6);
    }
  });
});

describe("Slots", () => {
  it("pays 12x for three of a kind", () => {
    expect(resolveSlots(100n, ["seven", "seven", "seven"])).toBe(1200n);
    expect(resolveSlots(100n, ["cherry", "cherry", "cherry"])).toBe(1200n);
  });

  it("pays 1.5x for exactly two cherries", () => {
    expect(resolveSlots(100n, ["cherry", "cherry", "bell"])).toBe(150n);
    expect(resolveSlots(101n, ["lemon", "cherry", "cherry"])).toBe(151n);
  });

  it("pays nothing for no match", () => {
    expect(resolveSlots(100n, ["lemon", "bell", "seven"])).toBe(0n);
    expect(resolveSlots(100n, ["cherry", "lemon", "bell"])).toBe(0n);
  });

  it("spins three symbols from the reels", () => {
    for (let i = 0; i < 50; i += 1) {
      const reels = spinSlots();
      expect(reels).toHaveLength(3);
      for (const reel of reels) {
        expect(["cherry", "lemon", "bell", "seven"]).toContain(reel);
      }
    }
  });
});
