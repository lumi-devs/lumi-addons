import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import type { ModuleServices } from "@lumi/module-kit";
import { withKeyLock } from "@lumi/module-kit";
import { ModuleName } from "./config.js";

const GuildTarget = "_";
const SaltKey = "salt";
const CounterKey = "counter";
const MetaKey = "meta";
const ReplyIndexPrefix = "r:";
const KidsPrefix = "kids:";
const DmOptPrefix = "dmopt:";
const IndexPrefix = "c:";
const BanPrefix = "ban:";
const SaltCacheTtlMs = 24 * 60 * 60_000;
const StatusCacheTtlMs = 30_000;
const RecentConfessionsLimit = 1000;

function saltCacheKey(guildId: string): string {
  return `${ModuleName}:salt:${guildId}`;
}

function banCacheKey(guildId: string, authorHash: string): string {
  return `${ModuleName}:ban:${guildId}:${authorHash}`;
}

function dmOptOutCacheKey(guildId: string, userId: string): string {
  return `${ModuleName}:dmopt:${guildId}:${userId}`;
}

function withSaltLock<T>(
  services: ModuleServices,
  guildId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withKeyLock(services, `${ModuleName}:salt-lock:${guildId}`, task);
}

export interface ConfessionMeta {
  number: number;
  channelId: string;
  threadId: string | null;
  authorHash: string;
  title?: string | null;
  text?: string | null;
  imageUrl?: string | null;
  replyToken?: string | null;
  authorId?: string | null;
}

export interface ReplyRecord {
  path: string;
  number: number;
  parentPath: string | null;
  authorHash: string;
  replyToken?: string | null;
  authorId?: string | null;
  text: string;
  imageUrl: string | null;
  isOp: boolean;
  messageId: string;
  channelId: string;
  createdAt: number;
}

export interface ConfessionIndex {
  messageId: string;
  channelId: string;
  threadId: string | null;
}

export interface ConfessionRecord {
  meta: ConfessionMeta;
  index: ConfessionIndex;
}

export interface ConfessionListItem {
  number: number;
  index: ConfessionIndex;
}

export interface BanRecord {
  number: number;
  at: number;
}

export interface UserHashStatus {
  banned: boolean;
  cooldown: boolean;
}

export interface UserHashEraseResult {
  deleted: number;
  cooldownCleared: boolean;
  clearedAuthorLinks: number;
  dmOptOutCleared: boolean;
}

const ReplyTokenVersion = "v1";
const ReplyTokenIvBytes = 12;
const ReplyTokenTagBytes = 16;

let fallbackRuntimeSecret: Buffer | null = null;

function getRuntimeSecret(): Buffer {
  const raw = process.env.CONFESSIONS_PEPPER || process.env.BOT_TOKEN || null;
  if (raw) {
    return createHash("sha256")
      .update("lumi:confessions:runtime-secret:v1:")
      .update(raw)
      .digest();
  }
  if (!fallbackRuntimeSecret) {
    fallbackRuntimeSecret = randomBytes(32);
  }
  return fallbackRuntimeSecret;
}

function getHmacPepper(): Buffer {
  return createHmac("sha256", getRuntimeSecret())
    .update("lumi:confessions:hmac-pepper:v1")
    .digest();
}

function getReplyTokenKey(): Buffer {
  return createHmac("sha256", getRuntimeSecret())
    .update("lumi:confessions:reply-token-aes256gcm:v1")
    .digest();
}

export function hashAuthor(salt: string, userId: string): string {
  return createHmac("sha256", getHmacPepper())
    .update(`${salt}:${userId}`)
    .digest("hex");
}

export function encryptAuthorId(userId: string): string {
  const iv = randomBytes(ReplyTokenIvBytes);
  const cipher = createCipheriv("aes-256-gcm", getReplyTokenKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(userId, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    ReplyTokenVersion,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptAuthorId(token: string): string | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== ReplyTokenVersion) return null;
  const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];

  try {
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const ciphertext = Buffer.from(ctB64, "base64url");
    if (iv.length !== ReplyTokenIvBytes || tag.length !== ReplyTokenTagBytes) {
      return null;
    }
    const decipher = createDecipheriv("aes-256-gcm", getReplyTokenKey(), iv, {
      authTagLength: ReplyTokenTagBytes,
    });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    return null;
  }
}

export async function readSalt(
  services: ModuleServices,
  guildId: string,
): Promise<string | null> {
  const key = saltCacheKey(guildId);
  if (services.cache) {
    const cached = await services.cache.get<string>(key);
    if (typeof cached === "string" && cached.length > 0) {
      return cached;
    }
  }
  const salt = await services.helpers.moduleData.get<string>(
    guildId,
    ModuleName,
    GuildTarget,
    SaltKey,
  );
  if (salt && services.cache) {
    await services.cache.set(key, salt, SaltCacheTtlMs).catch(() => undefined);
  }
  return salt;
}

export async function getSalt(
  services: ModuleServices,
  guildId: string,
): Promise<string> {
  const cached = await readSalt(services, guildId);
  if (cached) return cached;

  return withSaltLock(services, guildId, async () => {
    const existing = await readSalt(services, guildId);
    if (existing) return existing;

    const salt = randomBytes(32).toString("hex");
    await services.helpers.moduleData.set(
      guildId,
      ModuleName,
      GuildTarget,
      SaltKey,
      salt,
    );
    if (services.cache) {
      await services.cache
        .set(saltCacheKey(guildId), salt, SaltCacheTtlMs)
        .catch(() => undefined);
    }
    return salt;
  });
}

export async function authorHashFor(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<string> {
  return hashAuthor(await getSalt(services, guildId), userId);
}

export async function nextConfessionNumber(
  services: ModuleServices,
  guildId: string,
): Promise<number> {
  return services.helpers.moduleData.incr(
    guildId,
    ModuleName,
    GuildTarget,
    CounterKey,
  );
}

export async function nextReplyPath(
  services: ModuleServices,
  guildId: string,
  number: number,
  parentPath: string | null,
): Promise<string> {
  const base = parentPath ?? String(number);
  const index = await services.helpers.moduleData.incr(
    guildId,
    ModuleName,
    GuildTarget,
    `${KidsPrefix}${base}`,
  );
  return `${base}.${index}`;
}

export async function saveReply(
  services: ModuleServices,
  guildId: string,
  reply: ReplyRecord,
): Promise<void> {
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    GuildTarget,
    `${ReplyIndexPrefix}${reply.path}`,
    reply,
  );
}

export async function getReply(
  services: ModuleServices,
  guildId: string,
  path: string,
): Promise<ReplyRecord | null> {
  return services.helpers.moduleData.get<ReplyRecord>(
    guildId,
    ModuleName,
    GuildTarget,
    `${ReplyIndexPrefix}${path}`,
  );
}

export async function saveConfession(
  services: ModuleServices,
  guildId: string,
  meta: ConfessionMeta,
  index: ConfessionIndex,
): Promise<void> {
  await Promise.all([
    services.helpers.moduleData.set(
      guildId,
      ModuleName,
      index.messageId,
      MetaKey,
      meta,
    ),
    services.helpers.moduleData.set(
      guildId,
      ModuleName,
      GuildTarget,
      `${IndexPrefix}${meta.number}`,
      index,
    ),
  ]);
}

export async function getConfession(
  services: ModuleServices,
  guildId: string,
  number: number,
): Promise<ConfessionRecord | null> {
  const index = await services.helpers.moduleData.get<ConfessionIndex>(
    guildId,
    ModuleName,
    GuildTarget,
    `${IndexPrefix}${number}`,
  );
  if (!index) return null;

  const meta = await services.helpers.moduleData.get<ConfessionMeta>(
    guildId,
    ModuleName,
    index.messageId,
    MetaKey,
  );
  if (!meta) return null;
  return { meta, index };
}

async function readCounter(
  services: ModuleServices,
  guildId: string,
): Promise<number> {
  const value = await services.helpers.moduleData.get<number>(
    guildId,
    ModuleName,
    GuildTarget,
    CounterKey,
  );
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export async function listRecentConfessions(
  services: ModuleServices,
  guildId: string,
): Promise<ConfessionListItem[]> {
  const counter = await readCounter(services, guildId);
  if (counter < 1) return [];

  const startNumber = Math.max(1, counter - RecentConfessionsLimit + 1);
  const numbers: number[] = [];
  for (let number = counter; number >= startNumber; number -= 1) {
    numbers.push(number);
  }

  const items: ConfessionListItem[] = [];
  for (let offset = 0; offset < numbers.length; offset += 50) {
    const chunk = numbers.slice(offset, offset + 50);
    const keys = chunk.map((number) => `${IndexPrefix}${number}`);
    const values = await services.helpers.moduleData.getMany<ConfessionIndex>(
      guildId,
      ModuleName,
      GuildTarget,
      keys,
    );
    for (let i = 0; i < chunk.length; i += 1) {
      const index = values[keys[i]!];
      if (index) {
        items.push({ number: chunk[i]!, index });
      }
    }
  }

  return items;
}

export async function deleteConfessionRecords(
  services: ModuleServices,
  guildId: string,
  number: number,
  messageId: string,
): Promise<void> {
  await services.helpers.moduleData.deleteTarget(
    guildId,
    ModuleName,
    messageId,
  );
  await services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    GuildTarget,
    `${IndexPrefix}${number}`,
  );
  await services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    GuildTarget,
    `${ReportedPrefix}${number}`,
  );

  const [replies, counters] = await Promise.all([
    services.helpers.moduleData.list<ReplyRecord>({
      guildId,
      moduleName: ModuleName,
      targetId: GuildTarget,
      prefix: `${ReplyIndexPrefix}${number}.`,
      limit: 5000,
    }),
    services.helpers.moduleData.list<unknown>({
      guildId,
      moduleName: ModuleName,
      targetId: GuildTarget,
      prefix: `${KidsPrefix}${number}.`,
      limit: 5000,
    }),
  ]);
  await Promise.all([
    ...replies.map((entry) =>
      services.helpers.moduleData.delete(
        guildId,
        ModuleName,
        GuildTarget,
        entry.key,
      ),
    ),
    ...counters.map((entry) =>
      services.helpers.moduleData.delete(
        guildId,
        ModuleName,
        GuildTarget,
        entry.key,
      ),
    ),
    services.helpers.moduleData.delete(
      guildId,
      ModuleName,
      GuildTarget,
      `${KidsPrefix}${number}`,
    ),
  ]);
}

const ReportedPrefix = "reported:";

export interface TimestampMarker {
  at: number;
}

export function confessionReportKey(number: number): string {
  return `${ReportedPrefix}${number}`;
}

export function replyReportKey(path: string): string {
  return `${ReportedPrefix}reply:${path}`;
}

export async function isReported(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<boolean> {
  const marker = await services.helpers.moduleData.get<TimestampMarker>(
    guildId,
    ModuleName,
    GuildTarget,
    key,
  );
  return marker !== null;
}

export async function markReported(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<void> {
  const marker: TimestampMarker = { at: Date.now() };
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    GuildTarget,
    key,
    marker,
  );
}

function reportClaimKey(guildId: string, key: string): string {
  return `${ModuleName}:report-claim:${guildId}:${key}`;
}
export async function claimReport(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<boolean> {
  return services.helpers.cache
    .setNx(reportClaimKey(guildId, key), String(Date.now()), 60_000)
    .catch(() => false);
}

export async function releaseReportClaim(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<void> {
  await services.helpers.cache
    .del(reportClaimKey(guildId, key))
    .catch(() => undefined);
}

export async function banAuthor(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
  number: number,
): Promise<void> {
  const record: BanRecord = { number, at: Date.now() };
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    GuildTarget,
    `${BanPrefix}${authorHash}`,
    record,
  );
  if (services.cache) {
    await services.cache
      .delete(banCacheKey(guildId, authorHash))
      .catch(() => undefined);
  }
}

export async function unbanAuthor(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<number> {
  const deleted = await services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    GuildTarget,
    `${BanPrefix}${authorHash}`,
  );
  if (services.cache) {
    await services.cache
      .delete(banCacheKey(guildId, authorHash))
      .catch(() => undefined);
  }
  return deleted;
}

export async function isBanned(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> {
  const loader = async (): Promise<boolean> => {
    const record = await services.helpers.moduleData.get<BanRecord>(
      guildId,
      ModuleName,
      GuildTarget,
      `${BanPrefix}${authorHash}`,
    );
    return record !== null;
  };
  if (!services.cache) return loader();
  const cached = await services.cache.getOrLoad<boolean>(
    banCacheKey(guildId, authorHash),
    StatusCacheTtlMs,
    loader,
  );
  return cached === true;
}

function cooldownKey(guildId: string, authorHash: string): string {
  return `${ModuleName}:cooldown:${guildId}:${authorHash}`;
}

export async function onCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> {
  const value = await services.helpers.cache.get<number>(
    cooldownKey(guildId, authorHash),
  );
  return value !== null;
}

export async function claimCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
  minutes: number,
): Promise<boolean> {
  const ttlMs = minutes * 60_000;
  if (ttlMs <= 0) return true;
  return services.helpers.cache
    .setNx(cooldownKey(guildId, authorHash), String(Date.now()), ttlMs)
    .catch(() => false);
}

export async function clearCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<void> {
  await services.helpers.cache.del(cooldownKey(guildId, authorHash));
}

export async function setReplyDmOptOut(
  services: ModuleServices,
  guildId: string,
  userId: string,
  optOut: boolean,
): Promise<void> {
  if (optOut) {
    const marker: TimestampMarker = { at: Date.now() };
    await services.helpers.moduleData.set(
      guildId,
      ModuleName,
      GuildTarget,
      `${DmOptPrefix}${userId}`,
      marker,
    );
  } else {
    await services.helpers.moduleData.delete(
      guildId,
      ModuleName,
      GuildTarget,
      `${DmOptPrefix}${userId}`,
    );
  }
  if (services.cache) {
    await services.cache
      .delete(dmOptOutCacheKey(guildId, userId))
      .catch(() => undefined);
  }
}

export async function hasReplyDmOptOut(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<boolean> {
  const loader = async (): Promise<boolean> => {
    const marker = await services.helpers.moduleData.get<TimestampMarker>(
      guildId,
      ModuleName,
      GuildTarget,
      `${DmOptPrefix}${userId}`,
    );
    return marker !== null;
  };
  if (!services.cache) return loader();
  const cached = await services.cache.getOrLoad<boolean>(
    dmOptOutCacheKey(guildId, userId),
    StatusCacheTtlMs,
    loader,
  );
  return cached === true;
}

export async function readUserHashStatus(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<UserHashStatus | null> {
  const salt = await readSalt(services, guildId);
  if (!salt) return null;

  const authorHash = hashAuthor(salt, userId);
  const [banned, cooldown] = await Promise.all([
    isBanned(services, guildId, authorHash),
    onCooldown(services, guildId, authorHash),
  ]);
  return { banned, cooldown };
}

export async function eraseUserHashData(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<UserHashEraseResult> {
  const salt = await readSalt(services, guildId);
  const targetHash = salt ? hashAuthor(salt, userId) : null;
  const clearedAuthorLinks = await clearAuthorLinks(
    services,
    guildId,
    userId,
    targetHash,
  );
  await setReplyDmOptOut(services, guildId, userId, false);
  const dmOptOutCleared = true;

  if (!targetHash) {
    return {
      deleted: 0,
      cooldownCleared: false,
      clearedAuthorLinks,
      dmOptOutCleared,
    };
  }

  const cooldownCleared = await onCooldown(services, guildId, targetHash);
  const deleted = await unbanAuthor(services, guildId, targetHash);
  if (cooldownCleared) {
    await clearCooldown(services, guildId, targetHash);
  }
  return { deleted, cooldownCleared, clearedAuthorLinks, dmOptOutCleared };
}

async function clearAuthorLinks(
  services: ModuleServices,
  guildId: string,
  userId: string,
  targetHash: string | null,
): Promise<number> {
  let cleared = 0;
  const counter = await readCounter(services, guildId);
  const batchSize = 20;

  for (let start = 1; start <= counter; start += batchSize) {
    const end = Math.min(counter, start + batchSize - 1);
    const numbers: number[] = [];
    for (let number = start; number <= end; number += 1) {
      numbers.push(number);
    }
    await Promise.all(
      numbers.map(async (number) => {
        const record = await getConfession(services, guildId, number);
        if (record) {
          const hasLink =
            record.meta.replyToken != null || record.meta.authorId != null;
          const matches =
            (targetHash !== null && record.meta.authorHash === targetHash) ||
            record.meta.authorId === userId;
          if (matches && hasLink) {
            const updated: ConfessionMeta = {
              ...record.meta,
              replyToken: null,
              ...(record.meta.authorId !== undefined
                ? { authorId: null }
                : {}),
            };
            await services.helpers.moduleData.set(
              guildId,
              ModuleName,
              record.index.messageId,
              MetaKey,
              updated,
            );
            cleared += 1;
          }
        }

        const replies = await services.helpers.moduleData.list<ReplyRecord>({
          guildId,
          moduleName: ModuleName,
          targetId: GuildTarget,
          prefix: `${ReplyIndexPrefix}${number}.`,
          limit: 5000,
        });
        await Promise.all(
          replies
            .filter((entry) => {
              const hasLink =
                entry.value.replyToken != null || entry.value.authorId != null;
              const matches =
                (targetHash !== null &&
                  entry.value.authorHash === targetHash) ||
                entry.value.authorId === userId;
              return matches && hasLink;
            })
            .map(async (entry) => {
              const updated: ReplyRecord = {
                ...entry.value,
                replyToken: null,
                ...(entry.value.authorId !== undefined
                  ? { authorId: null }
                  : {}),
              };
              await services.helpers.moduleData.set(
                guildId,
                ModuleName,
                GuildTarget,
                `${ReplyIndexPrefix}${entry.value.path}`,
                updated,
              );
              cleared += 1;
            }),
        );
      }),
    );
  }
  return cleared;
}
