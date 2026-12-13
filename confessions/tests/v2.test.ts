import { describe, expect, it } from "bun:test";
import { createMockModuleServices } from "@lumi/module-kit/testing";
import { makeWarningCard } from "@lumi/ui";
import { type APIContainerComponent, ComponentType } from "discord.js";
import { ModPermitNode } from "../config.js";
import { encryptAuthorId, hashAuthor } from "../crypto.js";
import {
  confessionReportKey,
  deleteConfessionRecords,
  deleteReplyRecord,
  eraseUserHashData,
  getConfession,
  getReply,
  isReported,
  markReported,
  replyReportKey,
  saveConfession,
  saveReply,
} from "../data.js";
import confessionsModule from "../index.js";
import {
  ModBanButtonPrefix,
  ModCardDefaultFooter,
  ModDeleteConfessionPrefix,
  ModDeleteReplyPrefix,
  ModUnbanButtonPrefix,
  modActionRow,
  updateModCardContainer,
} from "../modUi.js";
import {
  ReplyToButtonPrefix,
  ReportReplyButtonPrefix,
  replyCard,
} from "../ui.js";

function extractTexts(raw: APIContainerComponent): string[] {
  return raw.components
    .filter((c) => c.type === ComponentType.TextDisplay)
    .map((c) => c.content);
}

describe("confessions v2 flat reply storage & cleanup", () => {
  it("stores and fetches flat replies by confession number and messageId", async () => {
    const services = createMockModuleServices();
    await saveReply(services, "guild-1", {
      messageId: "130000000000000001",
      number: 2,
      parentMessageId: null,
      authorHash: "a".repeat(64),
      replyToken: null,
      text: "First reply",
      imageUrl: null,
      isOp: false,
      channelId: "ch-1",
      createdAt: 1000,
    });
    await saveReply(services, "guild-1", {
      messageId: "130000000000000002",
      number: 2,
      parentMessageId: "130000000000000001",
      authorHash: "b".repeat(64),
      replyToken: null,
      text: "Nested reply",
      imageUrl: null,
      isOp: true,
      channelId: "ch-1",
      createdAt: 2000,
    });

    const first = await getReply(services, "guild-1", 2, "130000000000000001");
    const nested = await getReply(services, "guild-1", 2, "130000000000000002");
    expect(first?.text).toBe("First reply");
    expect(first?.parentMessageId).toBeNull();
    expect(nested?.text).toBe("Nested reply");
    expect(nested?.parentMessageId).toBe("130000000000000001");
    expect(nested?.isOp).toBe(true);
  });

  it("deleteReplyRecord deletes only the targeted reply and its report marker", async () => {
    const services = createMockModuleServices();
    await saveReply(services, "guild-1", {
      messageId: "130000000000000001",
      number: 2,
      parentMessageId: null,
      authorHash: "a".repeat(64),
      replyToken: null,
      text: "Keep me",
      imageUrl: null,
      isOp: false,
      channelId: "ch-1",
      createdAt: 1000,
    });
    await saveReply(services, "guild-1", {
      messageId: "130000000000000002",
      number: 2,
      parentMessageId: "130000000000000001",
      authorHash: "b".repeat(64),
      replyToken: null,
      text: "Delete me",
      imageUrl: null,
      isOp: false,
      channelId: "ch-1",
      createdAt: 2000,
    });
    await markReported(services, "guild-1", replyReportKey(2, "130000000000000002"));

    const removed = await deleteReplyRecord(
      services,
      "guild-1",
      2,
      "130000000000000002",
    );
    expect(removed).toBe(true);
    expect(await getReply(services, "guild-1", 2, "130000000000000002")).toBeNull();
    expect(
      await isReported(services, "guild-1", replyReportKey(2, "130000000000000002")),
    ).toBe(false);
    expect(
      (await getReply(services, "guild-1", 2, "130000000000000001"))?.text,
    ).toBe("Keep me");
  });

  it("deleteConfessionRecords cleans replies and report markers without touching other confessions", async () => {
    const services = createMockModuleServices();
    await saveConfession(
      services,
      "guild-1",
      {
        number: 1,
        channelId: "ch-1",
        threadId: null,
        authorHash: "a".repeat(64),
        text: "Confession 1",
      },
      { messageId: "130000000000000010", channelId: "ch-1", threadId: null },
    );
    await saveConfession(
      services,
      "guild-1",
      {
        number: 10,
        channelId: "ch-1",
        threadId: null,
        authorHash: "b".repeat(64),
        text: "Confession 10",
      },
      { messageId: "130000000000000020", channelId: "ch-1", threadId: null },
    );
    await saveReply(services, "guild-1", {
      messageId: "130000000000000011",
      number: 1,
      parentMessageId: null,
      authorHash: "c".repeat(64),
      text: "Reply on 1",
      imageUrl: null,
      isOp: false,
      channelId: "ch-1",
      createdAt: 1000,
    });
    await saveReply(services, "guild-1", {
      messageId: "130000000000000021",
      number: 10,
      parentMessageId: null,
      authorHash: "c".repeat(64),
      text: "Reply on 10",
      imageUrl: null,
      isOp: false,
      channelId: "ch-1",
      createdAt: 2000,
    });
    await markReported(services, "guild-1", confessionReportKey(1));
    await markReported(services, "guild-1", replyReportKey(1, "130000000000000011"));

    await deleteConfessionRecords(
      services,
      "guild-1",
      1,
      "130000000000000010",
    );

    expect(await getConfession(services, "guild-1", 1)).toBeNull();
    expect(await getReply(services, "guild-1", 1, "130000000000000011")).toBeNull();
    expect(await isReported(services, "guild-1", confessionReportKey(1))).toBe(false);
    expect(
      await isReported(services, "guild-1", replyReportKey(1, "130000000000000011")),
    ).toBe(false);

    expect((await getConfession(services, "guild-1", 10))?.meta.text).toBe(
      "Confession 10",
    );
    expect(
      (await getReply(services, "guild-1", 10, "130000000000000021"))?.text,
    ).toBe("Reply on 10");
  });

  it("eraseUserHashData clears replyTokens on flat reply records", async () => {
    const services = createMockModuleServices();
    const scope = services.data.guild("guild-1");
    await scope.set("salt", "fixed-salt");
    await scope.set("counter", 1);
    const authorHash = hashAuthor("fixed-salt", "user-42");

    await saveConfession(
      services,
      "guild-1",
      {
        number: 1,
        channelId: "ch-1",
        threadId: null,
        authorHash,
        text: "Secret",
        replyToken: encryptAuthorId("user-42"),
      },
      { messageId: "130000000000000030", channelId: "ch-1", threadId: null },
    );
    await saveReply(services, "guild-1", {
      messageId: "130000000000000031",
      number: 1,
      parentMessageId: null,
      authorHash,
      replyToken: encryptAuthorId("user-42"),
      text: "My reply",
      imageUrl: null,
      isOp: true,
      channelId: "ch-1",
      createdAt: 1000,
    });

    const erased = await eraseUserHashData(services, "guild-1", "user-42");
    expect(erased.clearedAuthorLinks).toBe(2);
    const reply = await getReply(services, "guild-1", 1, "130000000000000031");
    expect(reply?.replyToken).toBeNull();
  });
});

describe("public replyCard visual parity & moderation card updates", () => {
  it("preserves exact user-facing layout for top-level and nested reply cards", () => {
    const topCard = replyCard(5, false, "Hello", null, true, false, null);
    const topJson = topCard.components[0]!.toJSON() as APIContainerComponent;
    expect(extractTexts(topJson)).toEqual(["## ↩️ Reply to Confession #5", "Hello"]);
    const topActionRow = topJson.components.find(
      (c) => c.type === ComponentType.ActionRow,
    );
    expect(topActionRow?.components.map((b) => "custom_id" in b ? b.custom_id : "")).toEqual([
      `${ReplyToButtonPrefix}:5`,
      `${ReportReplyButtonPrefix}:5`,
    ]);

    const nestedCard = replyCard(
      5,
      true,
      "Nested response",
      null,
      false,
      true,
      "> Hello",
    );
    const nestedJson = nestedCard.components[0]!.toJSON() as APIContainerComponent;
    expect(extractTexts(nestedJson)).toEqual([
      "## ↩️ Reply to Reply",
      "> Hello",
      "Nested response",
      "-# 👑 OP",
    ]);
  });

  it("toggles Ban Author <-> Unban Author and disables Delete in-place", () => {
    const hash = "f".repeat(64);
    const card = makeWarningCard("🚨 Reply Report — Confession #3", ["body"], {
      footer: ModCardDefaultFooter,
      actionRows: [
        modActionRow(hash, 3, {
          kind: "reply",
          messageId: "130000000000000099",
        }),
      ],
      separatorAboveActionRows: true,
    });

    const bannedCard = updateModCardContainer(card.components[0]!, {
      banned: true,
      statusNote: "Author banned · updated by <@123>",
    });
    const bannedJson = bannedCard.components[0]!.toJSON() as APIContainerComponent;
    const bannedButtons = bannedJson.components.find(
      (c) => c.type === ComponentType.ActionRow,
    )!.components;
    expect(
      bannedButtons.map((b) => ("custom_id" in b ? b.custom_id : "")),
    ).toEqual([
      `${ModUnbanButtonPrefix}:${hash}:3`,
      `${ModDeleteReplyPrefix}:3:130000000000000099`,
    ]);
    expect(extractTexts(bannedJson)).toContain(
      "-# Author banned · updated by <@123>",
    );

    const deletedCard = updateModCardContainer(bannedCard.components[0]!, {
      deleted: true,
      statusNote: "Reply deleted by <@123>",
    });
    const deletedJson = deletedCard.components[0]!.toJSON() as APIContainerComponent;
    const deletedButtons = deletedJson.components.find(
      (c) => c.type === ComponentType.ActionRow,
    )!.components;
    expect(deletedButtons[1]).toMatchObject({
      custom_id: `${ModDeleteReplyPrefix}:3:130000000000000099`,
      label: "Deleted",
      disabled: true,
    });

    const unbannedCard = updateModCardContainer(deletedCard.components[0]!, {
      banned: false,
      statusNote: "Author unbanned · updated by <@123>",
    });
    const unbannedJson = unbannedCard.components[0]!.toJSON() as APIContainerComponent;
    const unbannedButtons = unbannedJson.components.find(
      (c) => c.type === ComponentType.ActionRow,
    )!.components;
    expect(
      unbannedButtons.map((b) => ("custom_id" in b ? b.custom_id : "")),
    ).toEqual([
      `${ModBanButtonPrefix}:${hash}:3`,
      `${ModDeleteReplyPrefix}:3:130000000000000099`,
    ]);
    expect(unbannedButtons[1]).toMatchObject({ disabled: true, label: "Deleted" });
  });

  it("declares mod.confessions permitNodes and guards mod components", () => {
    expect(confessionsModule.permitNodes).toEqual([ModPermitNode]);
    const modPrefixes = [
      `${ModBanButtonPrefix}:`,
      `${ModUnbanButtonPrefix}:`,
      `${ModDeleteConfessionPrefix}:`,
      `${ModDeleteReplyPrefix}:`,
    ];
    for (const prefix of modPrefixes) {
      const handler = confessionsModule.components?.find(
        (c) => c.customIdPrefix === prefix,
      );
      expect(handler).toBeDefined();
      expect(handler?.requiredPermit).toBe(ModPermitNode);
      expect(handler?.guildOnly).toBe(true);
    }
  });
});
