const ReservedNames: Record<string, true> = { everyone: true, here: true };

export type NameValidation =
  | { ok: true; value: string }
  | { ok: false; reason: string };

export function validateRoleName(
  raw: string,
  maxLength: number,
): NameValidation {
  const value = raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (value.length === 0) {
    return { ok: false, reason: "The role name can't be empty." };
  }
  if (value.length > maxLength) {
    return {
      ok: false,
      reason: `The role name must be ${maxLength} characters or fewer.`,
    };
  }
  const normalized = value.replace(/^@+/, "").toLowerCase();
  if (ReservedNames[normalized] === true) {
    return { ok: false, reason: "That name is reserved by Discord." };
  }
  return { ok: true, value };
}

export function parseHexColor(raw: string): number | null {
  let hex = raw.trim().toLowerCase();
  if (hex.startsWith("#")) hex = hex.slice(1);
  else if (hex.startsWith("0x")) hex = hex.slice(2);

  if (/^[0-9a-f]{3}$/.test(hex)) {
    hex = hex
      .split("")
      .map((character) => character + character)
      .join("");
  }
  if (!/^[0-9a-f]{6}$/.test(hex)) return null;
  return Number.parseInt(hex, 16);
}

export function colorToHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}

export const GradientGuildFeature = "ENHANCED_ROLE_COLORS";

export function supportsRoleGradients(guild: {
  readonly features: readonly string[];
}): boolean {
  return guild.features.includes(GradientGuildFeature);
}
