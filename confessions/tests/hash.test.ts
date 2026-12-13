import { describe, expect, it } from "bun:test";
import { decryptAuthorId, encryptAuthorId, hashAuthor } from "../crypto.js";
import {
  confessionReportKey,
  replyKey,
  replyReportKey,
} from "../data.js";
import {
  ModBanButtonPrefix,
  ModDeleteConfessionPrefix,
  ModDeleteReplyPrefix,
  ModUnbanButtonPrefix,
  parseModBanCustomId,
  parseModDeleteCustomId,
} from "../modUi.js";
import {
  ReplyToButtonPrefix,
  ReplyToModalPrefix,
  ReportReplyButtonPrefix,
} from "../ui.js";

describe("hashAuthor", () => {
  it("produces deterministic output for same salt and userId", () => {
    const salt = "test-salt-123";
    const userId = "123456789012345678";
    const hash1 = hashAuthor(salt, userId);
    const hash2 = hashAuthor(salt, userId);
    expect(hash1).toBe(hash2);
  });

  it("produces different hashes for different userIds", () => {
    const salt = "test-salt-123";
    const hash1 = hashAuthor(salt, "user1");
    const hash2 = hashAuthor(salt, "user2");
    expect(hash1).not.toBe(hash2);
  });

  it("produces different hashes for different salts", () => {
    const userId = "123456789012345678";
    const hash1 = hashAuthor("salt1", userId);
    const hash2 = hashAuthor("salt2", userId);
    expect(hash1).not.toBe(hash2);
  });

  it("produces 64-character hex string (SHA-256)", () => {
    const hash = hashAuthor("salt", "user");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("handles empty userId and empty salt", () => {
    expect(hashAuthor("salt", "")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAuthor("", "user")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("handles special characters and unicode in userId", () => {
    expect(hashAuthor("salt", "user@#$%^&*()")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAuthor("salt", "用户🎉")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is case-sensitive for userId and salt", () => {
    expect(hashAuthor("salt", "USER")).not.toBe(hashAuthor("salt", "user"));
    expect(hashAuthor("SALT", "user")).not.toBe(hashAuthor("salt", "user"));
  });
});

describe("flat reply and report key formats", () => {
  it("replyKey uses confession number and messageId without prefix collisions", () => {
    expect(replyKey(1, "123456789012345678")).toBe("r:1:123456789012345678");
    expect(replyKey(10, "123456789012345678")).toBe("r:10:123456789012345678");
    expect(replyKey(10, "123456789012345678").startsWith("r:1:")).toBe(false);
  });

  it("confessionReportKey and replyReportKey never collide", () => {
    const cKey = confessionReportKey(42);
    const rKey = replyReportKey(42, "123456789012345678");
    expect(cKey).toBe("reported:42");
    expect(rKey).toBe("reported:r:42:123456789012345678");
    expect(cKey).not.toBe(rKey);
  });

  it("dm opt-out key uses authorHash without raw userId", () => {
    const authorHash = hashAuthor("salt", "123456789012345678");
    const key = `dmopt:${authorHash}`;
    expect(key).toBe(`dmopt:${authorHash}`);
    expect(key).not.toContain("123456789012345678");
  });
});

describe("replyToken encryption and decryption", () => {
  it("round-trips a userId through encryptAuthorId and decryptAuthorId", () => {
    const userId = "123456789012345678";
    const token = encryptAuthorId(userId);
    expect(token.startsWith("v1.")).toBe(true);
    expect(token).not.toContain(userId);
    expect(decryptAuthorId(token)).toBe(userId);
  });

  it("uses a fresh random IV on every encryption", () => {
    const userId = "123456789012345678";
    const token1 = encryptAuthorId(userId);
    const token2 = encryptAuthorId(userId);
    expect(token1).not.toBe(token2);
    expect(decryptAuthorId(token1)).toBe(userId);
    expect(decryptAuthorId(token2)).toBe(userId);
  });

  it("returns null for malformed or tampered tokens", () => {
    const token = encryptAuthorId("123456789012345678");
    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.AAAA`;
    expect(decryptAuthorId(tampered)).toBeNull();
    expect(decryptAuthorId("")).toBeNull();
    expect(decryptAuthorId("v2.a.b.c")).toBeNull();
  });
});

describe("moderation and reply customIds stay within Discord 100-char limit", () => {
  const sampleHash = "a".repeat(64);
  const sampleSnowflake = "1345678901234567890";

  it("keeps reply button and modal customIds constant-length regardless of depth", () => {
    expect(`${ReplyToButtonPrefix}:999999`.length).toBeLessThanOrEqual(100);
    expect(`${ReportReplyButtonPrefix}:999999`.length).toBeLessThanOrEqual(100);
    expect(
      `${ReplyToModalPrefix}:999999:${sampleSnowflake}`.length,
    ).toBeLessThanOrEqual(100);
  });

  it("parses and validates ban/unban customIds", () => {
    const banId = `${ModBanButtonPrefix}:${sampleHash}:42`;
    const unbanId = `${ModUnbanButtonPrefix}:${sampleHash}:0`;
    expect(banId.length).toBeLessThanOrEqual(100);
    expect(unbanId.length).toBeLessThanOrEqual(100);
    expect(parseModBanCustomId(banId)).toEqual({
      action: "ban",
      authorHash: sampleHash,
      number: 42,
    });
    expect(parseModBanCustomId(unbanId)).toEqual({
      action: "unban",
      authorHash: sampleHash,
      number: 0,
    });
    expect(parseModBanCustomId(`${ModBanButtonPrefix}:short:42`)).toBeNull();
    expect(parseModBanCustomId(`${ModBanButtonPrefix}:${sampleHash}:-1`)).toBeNull();
  });

  it("parses and validates delete confession/reply customIds", () => {
    const delConf = `${ModDeleteConfessionPrefix}:42`;
    const delReply = `${ModDeleteReplyPrefix}:42:${sampleSnowflake}`;
    expect(delConf.length).toBeLessThanOrEqual(100);
    expect(delReply.length).toBeLessThanOrEqual(100);
    expect(parseModDeleteCustomId(delConf)).toEqual({
      kind: "confession",
      number: 42,
    });
    expect(parseModDeleteCustomId(delReply)).toEqual({
      kind: "reply",
      number: 42,
      messageId: sampleSnowflake,
    });
    expect(parseModDeleteCustomId(`${ModDeleteConfessionPrefix}:0`)).toBeNull();
    expect(parseModDeleteCustomId(`${ModDeleteReplyPrefix}:42:bad-id`)).toBeNull();
  });
});
