import { randomInt } from "node:crypto";

export type CoinSide = "heads" | "tails";
export type DiceChoice = "over" | "under" | "seven";
export type SlotSymbol = "cherry" | "lemon" | "bell" | "seven";

export const SlotSymbols: readonly SlotSymbol[] = [
  "cherry",
  "lemon",
  "bell",
  "seven",
];

export const SlotGlyphs: Record<SlotSymbol, string> = {
  cherry: "🍒",
  lemon: "🍋",
  bell: "🔔",
  seven: "7️⃣",
};

export function flipCoin(): CoinSide {
  return randomInt(2) === 0 ? "heads" : "tails";
}

export function resolveCoinflip(
  bet: bigint,
  choice: CoinSide,
  landed: CoinSide,
): bigint {
  if (choice !== landed) return 0n;
  return (bet * 196n) / 100n;
}

export function rollDice(): [number, number] {
  return [randomInt(1, 7), randomInt(1, 7)];
}

export function resolveDice(
  bet: bigint,
  choice: DiceChoice,
  sum: number,
): bigint {
  if (choice === "seven") return sum === 7 ? (bet * 57n) / 10n : 0n;
  if (choice === "over") return sum > 7 ? (bet * 47n) / 20n : 0n;
  return sum < 7 ? (bet * 47n) / 20n : 0n;
}

export function spinSlots(): [SlotSymbol, SlotSymbol, SlotSymbol] {
  return [
    SlotSymbols[randomInt(SlotSymbols.length)]!,
    SlotSymbols[randomInt(SlotSymbols.length)]!,
    SlotSymbols[randomInt(SlotSymbols.length)]!,
  ];
}

export function resolveSlots(
  bet: bigint,
  reels: readonly [SlotSymbol, SlotSymbol, SlotSymbol],
): bigint {
  if (reels[0] === reels[1] && reels[1] === reels[2]) {
    return bet * 12n;
  }
  const cherries = reels.filter((symbol) => symbol === "cherry").length;
  if (cherries === 2) return (bet * 3n) / 2n;
  return 0n;
}
