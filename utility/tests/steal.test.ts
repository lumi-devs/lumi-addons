import { describe, expect, test } from "bun:test";
import type { Guild } from "discord.js";
import {
  downloadImage,
  parseEmojis,
  parseMessageRef,
  sanitizeName,
  stealEmojis,
} from "../commands/steal.js";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF_HEADER = Buffer.from("GIF89a", "ascii");

describe("parseMessageRef", () => {
  test("parses a bare message ID using the current guild and channel", () => {
    expect(
      parseMessageRef("123456789012345678", "111111111111111111", "222222222222222222"),
    ).toEqual({
      guildId: "111111111111111111",
      channelId: "222222222222222222",
      messageId: "123456789012345678",
    });
  });

  test("parses Discord message links across supported hosts", () => {
    expect(
      parseMessageRef(
        "https://ptb.discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
        "999999999999999999",
        "888888888888888888",
      ),
    ).toEqual({
      guildId: "111111111111111111",
      channelId: "222222222222222222",
      messageId: "333333333333333333",
    });
  });

  test("rejects non-Discord links and malformed references", () => {
    expect(
      parseMessageRef(
        "https://example.com/channels/111111111111111111/222222222222222222/333333333333333333",
        "1",
        "2",
      ),
    ).toBeNull();
    expect(parseMessageRef("https://discord.com/channels/abc/def/ghi", "1", "2")).toBeNull();
    expect(parseMessageRef("not-a-ref", "1", "2")).toBeNull();
  });
});

describe("parseEmojis", () => {
  test("extracts unique static and animated custom emojis in order", () => {
    const emojis = parseEmojis([
      "hi <:wave:111111111111111111> <a:party:222222222222222222>",
      "dup <:wave_alias:111111111111111111> and <:spark:333333333333333333>",
    ]);
    expect(emojis).toEqual([
      { animated: false, name: "wave", id: "111111111111111111" },
      { animated: true, name: "party", id: "222222222222222222" },
      { animated: false, name: "spark", id: "333333333333333333" },
    ]);
  });

  test("returns empty array when no custom emojis are present", () => {
    expect(parseEmojis(["hello world 🎉"])).toEqual([]);
  });
});

describe("sanitizeName", () => {
  test("normalizes filenames, invalid characters, short names, and long names", () => {
    expect(sanitizeName("my-cool.emoji.png")).toBe("my_cool_emoji");
    expect(sanitizeName("___")).toBe("emoji");
    expect(sanitizeName("a")).toBe("emoji_a");
    expect(sanitizeName("x".repeat(40))).toBe("x".repeat(32));
  });
});

describe("downloadImage & stealEmojis", () => {
  test("accepts PNG, JPEG, and GIF payloads from safeFetchImage", async () => {
    for (const [buffer, contentType] of [
      [PNG_HEADER, "image/png"],
      [JPEG_HEADER, "image/jpeg"],
      [GIF_HEADER, "image/gif"],
    ] as const) {
      const result = await downloadImage("https://cdn.example.com/e.png", async () => ({
        buffer,
        contentType,
      }));
      expect(result).toEqual({ data: buffer });
    }
  });

  test("rejects payloads with unsupported magic bytes", async () => {
    const result = await downloadImage("https://cdn.example.com/e.webp", async () => ({
      buffer: Buffer.from("RIFFxxxxWEBP", "ascii"),
      contentType: "image/webp",
    }));
    expect(result).toEqual({
      error: "Unsupported image format. Use PNG, JPEG, or GIF.",
    });
  });

  test("blocks SSRF URLs via @lumi/module-kit safeFetchImage", async () => {
    const local = await downloadImage("http://127.0.0.1/emoji.png");
    expect("error" in local).toBe(true);
    const file = await downloadImage("file:///etc/passwd");
    expect("error" in file).toBe(true);
  });

  test("downloads up to MAX_STEALS=5 emojis with bounded concurrency before sequential creation", async () => {
    let activeDownloads = 0;
    let maxActiveDownloads = 0;
    const events: string[] = [];

    const emojis = Array.from({ length: 6 }, (_, i) => ({
      animated: i % 2 === 1,
      name: `emoji_${i}`,
      id: `${100000000000000000 + i}`,
    }));

    const fakeGuild = {
      emojis: {
        create: async ({ name }: { attachment: Buffer; name: string }) => {
          events.push(`create:${name}`);
          return {
            id: `created_${name}`,
            name,
            animated: false,
          };
        },
      },
    } as unknown as Guild;

    const outcome = await stealEmojis(fakeGuild, emojis, null, async (url) => {
      activeDownloads += 1;
      maxActiveDownloads = Math.max(maxActiveDownloads, activeDownloads);
      events.push(`download:start:${url}`);
      await Bun.sleep(10);
      activeDownloads -= 1;
      events.push(`download:end:${url}`);
      return { buffer: PNG_HEADER, contentType: "image/png" };
    });

    expect(outcome.stolen).toHaveLength(5);
    expect(outcome.failed).toEqual([]);
    expect(maxActiveDownloads).toBeGreaterThan(1);
    expect(maxActiveDownloads).toBeLessThanOrEqual(3);

    const lastDownloadIdx = events.reduce(
      (last, e, idx) => (e.startsWith("download:end:") ? idx : last),
      -1,
    );
    const firstCreateIdx = events.findIndex((e) => e.startsWith("create:"));
    expect(lastDownloadIdx).toBeGreaterThan(-1);
    expect(firstCreateIdx).toBeGreaterThan(lastDownloadIdx);
  });
});
