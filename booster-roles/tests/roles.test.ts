import { describe, expect, it } from "bun:test";
import { parseInteractionId } from "../ids.js";
import { colorToHex, parseHexColor, validateRoleName } from "../validation.js";

describe("validateRoleName", () => {
  describe("basic validation", () => {
    it("accepts valid names", () => {
      const result = validateRoleName("My Role", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("My Role");
    });

    it("trims whitespace", () => {
      const result = validateRoleName("  My Role  ", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("My Role");
    });

    it("collapses multiple spaces", () => {
      const result = validateRoleName("My    Role", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("My Role");
    });

    it("normalizes unicode (NFC) for characters that compose", () => {
      const result = validateRoleName("Cafe\u0301", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("Café");
    });

    it("replaces control characters with space", () => {
      const result = validateRoleName("My\u0000Role", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("My Role");
    });

    it("replaces format characters with space", () => {
      const result = validateRoleName("My\u200bRole", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("My Role");
    });
  });

  describe("length limits", () => {
    it("rejects empty string after trim", () => {
      const result = validateRoleName("   ", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("empty");
    });

    it("rejects empty string", () => {
      const result = validateRoleName("", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("empty");
    });

    it("accepts exactly maxLength", () => {
      const name = "a".repeat(32);
      const result = validateRoleName(name, 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.length).toBe(32);
    });

    it("rejects over maxLength", () => {
      const name = "a".repeat(33);
      const result = validateRoleName(name, 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("32");
    });

    it("uses custom maxLength", () => {
      const name = "a".repeat(10);
      const result = validateRoleName(name, 100);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.length).toBe(10);
    });
  });

  describe("reserved names", () => {
    it("rejects 'everyone' case-insensitive", () => {
      const result = validateRoleName("everyone", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects 'EVERYONE'", () => {
      const result = validateRoleName("EVERYONE", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects '@everyone'", () => {
      const result = validateRoleName("@everyone", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects '@@everyone'", () => {
      const result = validateRoleName("@@everyone", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects 'here' case-insensitive", () => {
      const result = validateRoleName("here", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects '@here'", () => {
      const result = validateRoleName("@here", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("allows names containing reserved words", () => {
      const result = validateRoleName("my everyone role", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("my everyone role");
    });
  });

  describe("leading @ stripping (only for reserved check)", () => {
    it("keeps @ in returned value but strips for reserved check", () => {
      const result = validateRoleName("@MyRole", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("@MyRole");
    });

    it("keeps multiple @ in returned value", () => {
      const result = validateRoleName("@@@MyRole", 32);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe("@@@MyRole");
    });

    it("rejects @everyone (stripped for check)", () => {
      const result = validateRoleName("@everyone", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });

    it("rejects @@here (stripped for check)", () => {
      const result = validateRoleName("@@here", 32);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("reserved");
    });
  });
});

describe("parseHexColor", () => {
  describe("valid 6-digit hex", () => {
    it("parses #ff0000", () => {
      const result = parseHexColor("#ff0000");
      expect(result).toBe(0xff0000);
    });

    it("parses ff0000 without #", () => {
      const result = parseHexColor("ff0000");
      expect(result).toBe(0xff0000);
    });

    it("parses 0xff0000", () => {
      const result = parseHexColor("0xff0000");
      expect(result).toBe(0xff0000);
    });

    it("handles uppercase", () => {
      const result = parseHexColor("#FF0000");
      expect(result).toBe(0xff0000);
    });

    it("handles mixed case", () => {
      const result = parseHexColor("#Ff00Ff");
      expect(result).toBe(0xff00ff);
    });
  });

  describe("valid 3-digit hex (shorthand)", () => {
    it("parses #f00", () => {
      const result = parseHexColor("#f00");
      expect(result).toBe(0xff0000);
    });

    it("parses f00 without #", () => {
      const result = parseHexColor("f00");
      expect(result).toBe(0xff0000);
    });

    it("expands each digit", () => {
      const result = parseHexColor("#abc");
      expect(result).toBe(0xaabbcc);
    });
  });

  describe("whitespace handling", () => {
    it("trims leading/trailing spaces", () => {
      const result = parseHexColor("  #ff0000  ");
      expect(result).toBe(0xff0000);
    });

    it("trims tabs and newlines", () => {
      const result = parseHexColor("\t#ff0000\n");
      expect(result).toBe(0xff0000);
    });
  });

  describe("invalid inputs", () => {
    it("returns null for empty string", () => {
      expect(parseHexColor("")).toBeNull();
    });

    it("returns null for whitespace only", () => {
      expect(parseHexColor("   ")).toBeNull();
    });

    it("returns null for 4-digit hex", () => {
      expect(parseHexColor("#ffff")).toBeNull();
    });

    it("returns null for 5-digit hex", () => {
      expect(parseHexColor("#fffff")).toBeNull();
    });

    it("returns null for 7-digit hex", () => {
      expect(parseHexColor("#fffffff")).toBeNull();
    });

    it("returns null for non-hex characters", () => {
      expect(parseHexColor("#gg0000")).toBeNull();
    });

    it("returns null for 'red'", () => {
      expect(parseHexColor("red")).toBeNull();
    });

    it("returns null for rgb()", () => {
      expect(parseHexColor("rgb(255,0,0)")).toBeNull();
    });

    it("returns null for just #", () => {
      expect(parseHexColor("#")).toBeNull();
    });

    it("returns null for 0x without digits", () => {
      expect(parseHexColor("0x")).toBeNull();
    });
  });
});

describe("colorToHex", () => {
  it("converts number to uppercase hex with #", () => {
    expect(colorToHex(0xff0000)).toBe("#FF0000");
  });

  it("pads to 6 digits", () => {
    expect(colorToHex(0xff)).toBe("#0000FF");
  });

  it("handles 0", () => {
    expect(colorToHex(0)).toBe("#000000");
  });

  it("handles white", () => {
    expect(colorToHex(0xffffff)).toBe("#FFFFFF");
  });

  it("masks to 24 bits", () => {
    expect(colorToHex(0x1ff0000)).toBe("#FF0000");
  });
});

describe("parseInteractionId", () => {
  it("parses valid panel ID", () => {
    const result = parseInteractionId("booster-roles:panel:123456789");
    expect(result).not.toBeNull();
    if (result) {
      expect(result.action).toBe("panel");
      expect(result.userId).toBe("123456789");
      expect(result.rest).toEqual([]);
    }
  });

  it("parses ID with rest parts", () => {
    const result = parseInteractionId("booster-roles:share:123456789:987654321");
    expect(result).not.toBeNull();
    if (result) {
      expect(result.action).toBe("share");
      expect(result.userId).toBe("123456789");
      expect(result.rest).toEqual(["987654321"]);
    }
  });

  it("parses multiple rest parts", () => {
    const result = parseInteractionId("booster-roles:action:user:part1:part2:part3");
    expect(result).not.toBeNull();
    if (result) {
      expect(result.action).toBe("action");
      expect(result.userId).toBe("user");
      expect(result.rest).toEqual(["part1", "part2", "part3"]);
    }
  });

  describe("invalid prefix", () => {
    it("returns null for wrong prefix", () => {
      expect(parseInteractionId("other-prefix:panel:123")).toBeNull();
    });

    it("returns null for missing prefix", () => {
      expect(parseInteractionId("panel:123")).toBeNull();
    });

    it("returns null for empty prefix", () => {
      expect(parseInteractionId(":panel:123")).toBeNull();
    });
  });

  describe("missing action", () => {
    it("returns null for empty action", () => {
      expect(parseInteractionId("booster-roles::123")).toBeNull();
    });

    it("returns null for missing action", () => {
      expect(parseInteractionId("booster-roles:")).toBeNull();
    });
  });

  describe("missing userId", () => {
    it("returns null for empty userId", () => {
      expect(parseInteractionId("booster-roles:panel:")).toBeNull();
    });

    it("returns null for missing userId", () => {
      expect(parseInteractionId("booster-roles:panel")).toBeNull();
    });
  });

  it("returns null for empty string", () => {
    expect(parseInteractionId("")).toBeNull();
  });

  it("returns null for completely malformed", () => {
    expect(parseInteractionId("not-a-valid-id")).toBeNull();
  });
});

describe("ConfigSchema maxShares bounds", () => {
  it("accepts maxShares from 0 to 25 and rejects > 25", async () => {
    const { ConfigSchema } = await import("../config.js");
    expect(ConfigSchema.safeParse({ maxShares: 0 }).success).toBe(true);
    expect(ConfigSchema.safeParse({ maxShares: 25 }).success).toBe(true);
    expect(ConfigSchema.safeParse({ maxShares: 26 }).success).toBe(false);
    expect(ConfigSchema.safeParse({ maxShares: -1 }).success).toBe(false);
  });
});
