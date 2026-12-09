import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  type ModuleServices,
  type ScopedDataAccessor,
  withKeyLock,
} from "@lumi/module-kit";
import { ModuleName } from "./config.js";

const SaltKey = "salt";
const CounterKey = "counter";
const LatestKey = "latest";
const MetaKey = "meta";
const ReplyIndexPrefix = "r:";
const KidsPrefix = "kids:";
const DmOptPrefix = "dmopt:";
const IndexPrefix = "c:";
const BanPrefix = "ban:";
const CooldownPrefix = "cooldown:";
const ReportClaimPrefix = "report-claim:";
const ReportedPrefix = "reported:";
const SaltCacheTtlMs = 24 * 60 * 60_000;
const StatusCacheTtlMs = 30_000;
const ReportClaimTtlMs = 60_000;
const RecentConfessionsLimit = 1000;
const ListPageSize = 1000;
const CounterBatchSize = 50;
const AuthorLinkBatchSize = 20;

function guildData(
  services: ModuleServices,
  guildId: string,
): ScopedDataAccessor {
  return services.data.guild(guildId);
}

function messageData(
  services: ModuleServices,
  guildId: string,
  messageId: string,
): ScopedDataAccessor {
  return services.data.custom("confession-message", guildId, messageId);
}

function saltCacheKey(guildId: string): string {
  return `${ModuleName}:salt:${guildId}`;
}

function banCacheKey(guildId: string, authorHash: string): string {
  return `${ModuleName}:ban:${guildId}:${authorHash}`;
}

function dmOptOutCacheKey(guildId: string, authorHash: string): string {
  return `${ModuleName}:dmopt:${guildId}:${authorHash}`;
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
}

export interface ReplyRecord {
  path: string;
  number: number;
  parentPath: string | null;
  authorHash: string;
  replyToken?: string | null;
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

interface StoredRow<T> {
  id: string;
  key: string;
  value: T;
}

async function listPrefixed<T>(
  scope: ScopedDataAccessor,
  prefix: string,
): Promise<Array<StoredRow<T>>> {
  const rows: Array<StoredRow<T>> = [];
  let after: string | undefined;
  for (;;) {
    const page = await scope.list<T>({
      prefix,
      limit: ListPageSize,
      ...(after === undefined ? {} : { after }),
    });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (!page.hasMore || last === undefined) return rows;
    after = last.id;
  }
}

async function deletePrefixed(
  scope: ScopedDataAccessor,
  prefix: string,
): Promise<void> {
  const rows = await listPrefixed<unknown>(scope, prefix);
  await Promise.all(rows.map((row) => scope.delete(row.key)));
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
  const load = async (): Promise<string | null> => {
    const salt = await guildData(services, guildId).get<string>(SaltKey);
    return typeof salt === "string" && salt.length > 0 ? salt : null;
  };
  if (!services.cache) return load();
  const cached = await services.cache.getOrLoad<string>(
    saltCacheKey(guildId),
    SaltCacheTtlMs,
    load,
  );
  return typeof cached === "string" && cached.length > 0 ? cached : null;
}

async function cacheSalt(
  services: ModuleServices,
  guildId: string,
  salt: string,
): Promise<void> {
  await services.cache
    ?.set(saltCacheKey(guildId), salt, SaltCacheTtlMs)
    .catch(() => undefined);
}

export async function getSalt(
  services: ModuleServices,
  guildId: string,
): Promise<string> {
  const cached = await readSalt(services, guildId);
  if (cached) return cached;

  return withSaltLock(services, guildId, async () => {
    const stored = await guildData(services, guildId).get<string>(SaltKey);
    if (typeof stored === "string" && stored.length > 0) {
      await cacheSalt(services, guildId, stored);
      return stored;
    }

    const salt = randomBytes(32).toString("hex");
    await guildData(services, guildId).set(SaltKey, salt);
    await cacheSalt(services, guildId, salt);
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
  return guildData(services, guildId).incr(CounterKey);
}

export async function nextReplyPath(
  services: ModuleServices,
  guildId: string,
  number: number,
  parentPath: string | null,
): Promise<string> {
  const base = parentPath ?? String(number);
  const index = await guildData(services, guildId).incr(
    `${KidsPrefix}${base}`,
  );
  return `${base}.${index}`;
}

export async function saveReply(
  services: ModuleServices,
  guildId: string,
  reply: ReplyRecord,
): Promise<void> {
  await guildData(services, guildId).set(
    `${ReplyIndexPrefix}${reply.path}`,
    reply,
  );
}

export async function getReply(
  services: ModuleServices,
  guildId: string,
  path: string,
): Promise<ReplyRecord | null> {
  return guildData(services, guildId).get<ReplyRecord>(
    `${ReplyIndexPrefix}${path}`,
  );
}

export async function saveConfession(
  services: ModuleServices,
  guildId: string,
  meta: ConfessionMeta,
  index: ConfessionIndex,
): Promise<void> {
  const scope = guildData(services, guildId);
  await Promise.all([
    messageData(services, guildId, index.messageId).set(MetaKey, meta),
    scope.set(`${IndexPrefix}${meta.number}`, index),
    scope.set(LatestKey, meta.number),
  ]);
}

export async function getConfession(
  services: ModuleServices,
  guildId: string,
  number: number,
): Promise<ConfessionRecord | null> {
  const index = await guildData(services, guildId).get<ConfessionIndex>(
    `${IndexPrefix}${number}`,
  );
  if (!index) return null;

  const meta = await messageData(
    services,
    guildId,
    index.messageId,
  ).get<ConfessionMeta>(MetaKey);
  if (!meta) return null;
  return { meta, index };
}

async function readCounter(
  services: ModuleServices,
  guildId: string,
): Promise<number> {
  const value = await guildData(services, guildId).get<number>(CounterKey);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export async function getLatestConfession(
  services: ModuleServices,
  guildId: string,
  beforeNumber?: number,
): Promise<ConfessionListItem | null> {
  const scope = guildData(services, guildId);
  const latest = await scope.get<number>(LatestKey);
  if (
    typeof latest === "number" &&
    latest > 0 &&
    (beforeNumber === undefined || latest < beforeNumber)
  ) {
    const index = await scope.get<ConfessionIndex>(`${IndexPrefix}${latest}`);
    if (index) return { number: latest, index };
  }

  const counter = await readCounter(services, guildId);
  const top =
    beforeNumber !== undefined ? Math.min(counter, beforeNumber - 1) : counter;
  const minNumber = Math.max(1, top - RecentConfessionsLimit + 1);
  for (let high = top; high >= minNumber; high -= CounterBatchSize) {
    const low = Math.max(minNumber, high - CounterBatchSize + 1);
    const numbers: number[] = [];
    for (let number = high; number >= low; number -= 1) {
      numbers.push(number);
    }
    const keys = numbers.map((number) => `${IndexPrefix}${number}`);
    const values = await scope.getMany<ConfessionIndex>(keys);
    for (let i = 0; i < numbers.length; i += 1) {
      const index = values.get(keys[i]!);
      if (index) {
        const number = numbers[i]!;
        if (beforeNumber === undefined) {
          await scope.set(LatestKey, number);
        }
        return { number, index };
      }
    }
  }
  return null;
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

  const scope = guildData(services, guildId);
  const items: ConfessionListItem[] = [];
  for (let offset = 0; offset < numbers.length; offset += CounterBatchSize) {
    const chunk = numbers.slice(offset, offset + CounterBatchSize);
    const keys = chunk.map((number) => `${IndexPrefix}${number}`);
    const values = await scope.getMany<ConfessionIndex>(keys);
    for (let i = 0; i < chunk.length; i += 1) {
      const index = values.get(keys[i]!);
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
  const scope = guildData(services, guildId);
  await messageData(services, guildId, messageId).clear();
  await Promise.all([
    scope.delete(`${IndexPrefix}${number}`),
    scope.delete(`${ReportedPrefix}${number}`),
    scope.delete(`${KidsPrefix}${number}`),
    deletePrefixed(scope, `${ReplyIndexPrefix}${number}.`),
    deletePrefixed(scope, `${KidsPrefix}${number}.`),
    deletePrefixed(scope, `${ReportedPrefix}reply:${number}.`),
  ]);
  const latest = await scope.get<number>(LatestKey);
  if (latest === number) {
    await scope.delete(LatestKey);
  }
}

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
  const marker = await guildData(services, guildId).get<TimestampMarker>(key);
  return marker !== null;
}

export async function markReported(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<void> {
  const marker: TimestampMarker = { at: Date.now() };
  await guildData(services, guildId).set(key, marker);
}

export async function claimReport(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<boolean> {
  const scope = guildData(services, guildId);
  const claimKey = `${ReportClaimPrefix}${key}`;
  try {
    return await scope.withLock(claimKey, async () => {
      if ((await scope.get<number>(claimKey)) !== null) return false;
      await scope.set(claimKey, Date.now(), { ttlMs: ReportClaimTtlMs });
      return true;
    });
  } catch {
    return false;
  }
}

export async function releaseReportClaim(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<void> {
  await guildData(services, guildId).delete(`${ReportClaimPrefix}${key}`);
}

export async function banAuthor(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
  number: number,
): Promise<void> {
  const record: BanRecord = { number, at: Date.now() };
  await guildData(services, guildId).set(`${BanPrefix}${authorHash}`, record);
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
  const deleted = await guildData(services, guildId).delete(
    `${BanPrefix}${authorHash}`,
  );
  if (services.cache) {
    await services.cache
      .delete(banCacheKey(guildId, authorHash))
      .catch(() => undefined);
  }
  return deleted ? 1 : 0;
}

export async function isBanned(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> {
  const loader = async (): Promise<boolean> => {
    const record = await guildData(services, guildId).get<BanRecord>(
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

export async function onCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> {
  const value = await guildData(services, guildId).get<number>(
    `${CooldownPrefix}${authorHash}`,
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
  const scope = guildData(services, guildId);
  const key = `${CooldownPrefix}${authorHash}`;
  try {
    return await scope.withLock(key, async () => {
      if ((await scope.get<number>(key)) !== null) return false;
      await scope.set(key, Date.now(), { ttlMs });
      return true;
    });
  } catch {
    return false;
  }
}

export async function clearCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<void> {
  await guildData(services, guildId).delete(`${CooldownPrefix}${authorHash}`);
}

async function clearDmOptOutByHash(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<number> {
  const deleted = await guildData(services, guildId).delete(
    `${DmOptPrefix}${authorHash}`,
  );
  if (services.cache) {
    await services.cache
      .delete(dmOptOutCacheKey(guildId, authorHash))
      .catch(() => undefined);
  }
  return deleted ? 1 : 0;
}

export async function setReplyDmOptOut(
  services: ModuleServices,
  guildId: string,
  userId: string,
  optOut: boolean,
): Promise<void> {
  if (optOut) {
    const authorHash = await authorHashFor(services, guildId, userId);
    const marker: TimestampMarker = { at: Date.now() };
    await guildData(services, guildId).set(
      `${DmOptPrefix}${authorHash}`,
      marker,
    );
    if (services.cache) {
      await services.cache
        .delete(dmOptOutCacheKey(guildId, authorHash))
        .catch(() => undefined);
    }
    return;
  }

  const salt = await readSalt(services, guildId);
  if (!salt) return;
  await clearDmOptOutByHash(services, guildId, hashAuthor(salt, userId));
}

export async function hasReplyDmOptOut(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<boolean> {
  const salt = await readSalt(services, guildId);
  if (!salt) return false;

  const authorHash = hashAuthor(salt, userId);
  const loader = async (): Promise<boolean> => {
    const marker = await guildData(services, guildId).get<TimestampMarker>(
      `${DmOptPrefix}${authorHash}`,
    );
    return marker !== null;
  };
  if (!services.cache) return loader();
  const cached = await services.cache.getOrLoad<boolean>(
    dmOptOutCacheKey(guildId, authorHash),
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
  if (!salt) {
    return {
      deleted: 0,
      cooldownCleared: false,
      clearedAuthorLinks: 0,
      dmOptOutCleared: false,
    };
  }

  const targetHash = hashAuthor(salt, userId);
  const [clearedAuthorLinks, dmOptOutDeleted, cooldownCleared, deleted] =
    await Promise.all([
      clearAuthorLinks(services, guildId, targetHash),
      clearDmOptOutByHash(services, guildId, targetHash),
      onCooldown(services, guildId, targetHash),
      unbanAuthor(services, guildId, targetHash),
    ]);
  if (cooldownCleared) {
    await clearCooldown(services, guildId, targetHash);
  }
  return {
    deleted,
    cooldownCleared,
    clearedAuthorLinks,
    dmOptOutCleared: dmOptOutDeleted > 0,
  };
}

async function clearAuthorLinks(
  services: ModuleServices,
  guildId: string,
  targetHash: string,
): Promise<number> {
  let cleared = 0;
  const counter = await readCounter(services, guildId);
  const scope = guildData(services, guildId);

  for (let start = 1; start <= counter; start += CounterBatchSize) {
    const end = Math.min(counter, start + CounterBatchSize - 1);
    const keys: string[] = [];
    for (let number = start; number <= end; number += 1) {
      keys.push(`${IndexPrefix}${number}`);
    }
    const indices = await scope.getMany<ConfessionIndex>(keys);
    const entries = [...indices.values()].filter(
      (index): index is ConfessionIndex => index !== null,
    );
    for (
      let offset = 0;
      offset < entries.length;
      offset += AuthorLinkBatchSize
    ) {
      const chunk = entries.slice(offset, offset + AuthorLinkBatchSize);
      await Promise.all(
        chunk.map(async (index) => {
          const msgScope = messageData(services, guildId, index.messageId);
          const meta = await msgScope.get<ConfessionMeta>(MetaKey);
          if (
            meta &&
            meta.authorHash === targetHash &&
            meta.replyToken != null
          ) {
            await msgScope.set(MetaKey, { ...meta, replyToken: null });
            cleared += 1;
          }
        }),
      );
    }
  }

  let after: string | undefined;
  for (;;) {
    const page = await scope.list<ReplyRecord>({
      prefix: ReplyIndexPrefix,
      limit: ListPageSize,
      ...(after === undefined ? {} : { after }),
    });
    const matching = page.rows.filter(
      (entry) =>
        entry.value.authorHash === targetHash && entry.value.replyToken != null,
    );
    for (
      let offset = 0;
      offset < matching.length;
      offset += AuthorLinkBatchSize
    ) {
      const chunk = matching.slice(offset, offset + AuthorLinkBatchSize);
      await Promise.all(
        chunk.map(async (entry) => {
          await scope.set(`${ReplyIndexPrefix}${entry.value.path}`, {
            ...entry.value,
            replyToken: null,
          });
          cleared += 1;
        }),
      );
    }
    const last = page.rows.at(-1);
    if (!page.hasMore || last === undefined) break;
    after = last.id;
  }
  return cleared;
}
