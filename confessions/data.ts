import type { ModuleServices, ScopedDataAccessor } from "@lumi/module-kit";
import { ModuleName } from "./config.js";
import { authorHashFor, hashAuthor, readSalt } from "./crypto.js";

const CounterKey = "counter";
const LatestKey = "latest";
const MetaKey = "meta";
const ReplyPrefix = "r:";
const DmOptPrefix = "dmopt:";
const IndexPrefix = "c:";
const BanPrefix = "ban:";
const CooldownPrefix = "cooldown:";
const ReportClaimPrefix = "report-claim:";
const ReportedPrefix = "reported:";
const StatusCacheTtlMs = 30_000;
const ReportClaimTtlMs = 60_000;
const RecentConfessionsLimit = 1000;
const ListPageSize = 1000;
const CounterBatchSize = 50;
const AuthorLinkBatchSize = 20;

const guildData = (services: ModuleServices, guildId: string): ScopedDataAccessor =>
  services.data.guild(guildId);

const messageData = (
  services: ModuleServices,
  guildId: string,
  messageId: string,
): ScopedDataAccessor =>
  services.data.custom("confession-message", guildId, messageId);

const statusCacheKey = (kind: string, guildId: string, authorHash: string) =>
  `${ModuleName}:${kind}:${guildId}:${authorHash}`;

async function cachedFlag(
  services: ModuleServices,
  key: string,
  loader: () => Promise<boolean>,
): Promise<boolean> {
  if (!services.cache) return loader();
  return (await services.cache.getOrLoad<boolean>(key, StatusCacheTtlMs, loader)) === true;
}

async function evictCache(services: ModuleServices, key: string): Promise<void> {
  await services.cache?.delete(key).catch(() => undefined);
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
  messageId: string;
  number: number;
  parentMessageId: string | null;
  authorHash: string;
  replyToken?: string | null;
  text: string;
  imageUrl: string | null;
  isOp: boolean;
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

export interface TimestampMarker {
  at: number;
}

async function listPrefixed<T>(
  scope: ScopedDataAccessor,
  prefix: string,
): Promise<Array<{ id: string; key: string; value: T }>> {
  const rows: Array<{ id: string; key: string; value: T }> = [];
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

export const nextConfessionNumber = (
  services: ModuleServices,
  guildId: string,
): Promise<number> => guildData(services, guildId).incr(CounterKey);

export const replyKey = (number: number, messageId: string): string =>
  `${ReplyPrefix}${number}:${messageId}`;

export async function saveReply(
  services: ModuleServices,
  guildId: string,
  reply: ReplyRecord,
): Promise<void> {
  await guildData(services, guildId).set(
    replyKey(reply.number, reply.messageId),
    reply,
  );
}

export const getReply = (
  services: ModuleServices,
  guildId: string,
  number: number,
  messageId: string,
): Promise<ReplyRecord | null> =>
  guildData(services, guildId).get<ReplyRecord>(replyKey(number, messageId));

export async function deleteReplyRecord(
  services: ModuleServices,
  guildId: string,
  number: number,
  messageId: string,
): Promise<boolean> {
  const scope = guildData(services, guildId);
  const [deleted] = await Promise.all([
    scope.delete(replyKey(number, messageId)),
    scope.delete(replyReportKey(number, messageId)),
  ]);
  return deleted;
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
  return meta ? { meta, index } : null;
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
    const numbers = Array.from(
      { length: high - low + 1 },
      (_, i) => high - i,
    );
    const values = await scope.getMany<ConfessionIndex>(
      numbers.map((n) => `${IndexPrefix}${n}`),
    );
    for (const number of numbers) {
      const index = values.get(`${IndexPrefix}${number}`);
      if (index) {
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

  const start = Math.max(1, counter - RecentConfessionsLimit + 1);
  const numbers = Array.from(
    { length: counter - start + 1 },
    (_, i) => counter - i,
  );
  const scope = guildData(services, guildId);
  const items: ConfessionListItem[] = [];

  for (let offset = 0; offset < numbers.length; offset += CounterBatchSize) {
    const chunk = numbers.slice(offset, offset + CounterBatchSize);
    const values = await scope.getMany<ConfessionIndex>(
      chunk.map((n) => `${IndexPrefix}${n}`),
    );
    for (const number of chunk) {
      const index = values.get(`${IndexPrefix}${number}`);
      if (index) items.push({ number, index });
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
  await Promise.all([
    messageData(services, guildId, messageId).clear(),
    scope.delete(`${IndexPrefix}${number}`),
    scope.delete(confessionReportKey(number)),
    deletePrefixed(scope, `${ReplyPrefix}${number}:`),
    deletePrefixed(scope, `${ReportedPrefix}r:${number}:`),
  ]);
  const latest = await scope.get<number>(LatestKey);
  if (latest === number) {
    await scope.delete(LatestKey);
  }
}

export const confessionReportKey = (number: number): string =>
  `${ReportedPrefix}${number}`;

export const replyReportKey = (number: number, messageId: string): string =>
  `${ReportedPrefix}r:${number}:${messageId}`;

export async function isReported(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<boolean> {
  return (await guildData(services, guildId).get<TimestampMarker>(key)) !== null;
}

export async function markReported(
  services: ModuleServices,
  guildId: string,
  key: string,
): Promise<void> {
  await guildData(services, guildId).set(key, { at: Date.now() });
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
  await guildData(services, guildId).set(`${BanPrefix}${authorHash}`, {
    number,
    at: Date.now(),
  } satisfies BanRecord);
  await evictCache(services, statusCacheKey("ban", guildId, authorHash));
}

export async function unbanAuthor(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<number> {
  const deleted = await guildData(services, guildId).delete(
    `${BanPrefix}${authorHash}`,
  );
  await evictCache(services, statusCacheKey("ban", guildId, authorHash));
  return deleted ? 1 : 0;
}

export const isBanned = (
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> =>
  cachedFlag(services, statusCacheKey("ban", guildId, authorHash), async () => {
    const record = await guildData(services, guildId).get<BanRecord>(
      `${BanPrefix}${authorHash}`,
    );
    return record !== null;
  });

export async function onCooldown(
  services: ModuleServices,
  guildId: string,
  authorHash: string,
): Promise<boolean> {
  return (
    (await guildData(services, guildId).get<number>(
      `${CooldownPrefix}${authorHash}`,
    )) !== null
  );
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
  await evictCache(services, statusCacheKey("dmopt", guildId, authorHash));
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
    await guildData(services, guildId).set(`${DmOptPrefix}${authorHash}`, {
      at: Date.now(),
    } satisfies TimestampMarker);
    await evictCache(services, statusCacheKey("dmopt", guildId, authorHash));
    return;
  }
  const salt = await readSalt(services, guildId);
  if (salt) {
    await clearDmOptOutByHash(services, guildId, hashAuthor(salt, userId));
  }
}

export async function hasReplyDmOptOut(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<boolean> {
  const salt = await readSalt(services, guildId);
  if (!salt) return false;
  const authorHash = hashAuthor(salt, userId);
  return cachedFlag(
    services,
    statusCacheKey("dmopt", guildId, authorHash),
    async () =>
      (await guildData(services, guildId).get<TimestampMarker>(
        `${DmOptPrefix}${authorHash}`,
      )) !== null,
  );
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

async function clearConfessionAuthorLinks(
  services: ModuleServices,
  guildId: string,
  number: number,
  targetHash: string,
): Promise<number> {
  let cleared = 0;
  const scope = guildData(services, guildId);
  const record = await getConfession(services, guildId, number);
  if (
    record &&
    record.meta.authorHash === targetHash &&
    record.meta.replyToken != null
  ) {
    await messageData(services, guildId, record.index.messageId).set(MetaKey, {
      ...record.meta,
      replyToken: null,
    } satisfies ConfessionMeta);
    cleared += 1;
  }

  const replies = await listPrefixed<ReplyRecord>(scope, `${ReplyPrefix}${number}:`);
  const linked = replies.filter(
    (entry) =>
      entry.value.authorHash === targetHash && entry.value.replyToken != null,
  );
  await Promise.all(
    linked.map((entry) =>
      scope.set(replyKey(number, entry.value.messageId), {
        ...entry.value,
        replyToken: null,
      } satisfies ReplyRecord),
    ),
  );
  return cleared + linked.length;
}

async function clearAuthorLinks(
  services: ModuleServices,
  guildId: string,
  targetHash: string,
): Promise<number> {
  let cleared = 0;
  const counter = await readCounter(services, guildId);

  for (let start = 1; start <= counter; start += AuthorLinkBatchSize) {
    const count = Math.min(AuthorLinkBatchSize, counter - start + 1);
    const counts = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        clearConfessionAuthorLinks(services, guildId, start + idx, targetHash),
      ),
    );
    cleared += counts.reduce((sum, n) => sum + n, 0);
  }
  return cleared;
}
