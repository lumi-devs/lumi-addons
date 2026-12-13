import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import { type ModuleServices, withKeyLock } from "@lumi/module-kit";
import { ModuleName } from "./config.js";

const SaltKey = "salt";
const SaltCacheTtlMs = 24 * 60 * 60_000;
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
  fallbackRuntimeSecret ??= randomBytes(32);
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

function saltCacheKey(guildId: string): string {
  return `${ModuleName}:salt:${guildId}`;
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
  return [
    ReplyTokenVersion,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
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
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

export async function readSalt(
  services: ModuleServices,
  guildId: string,
): Promise<string | null> {
  const load = async (): Promise<string | null> => {
    const salt = await services.data.guild(guildId).get<string>(SaltKey);
    return typeof salt === "string" && salt.length > 0 ? salt : null;
  };
  const cached = services.cache
    ? await services.cache.getOrLoad<string>(
        saltCacheKey(guildId),
        SaltCacheTtlMs,
        load,
      )
    : await load();
  return typeof cached === "string" && cached.length > 0 ? cached : null;
}

export async function getSalt(
  services: ModuleServices,
  guildId: string,
): Promise<string> {
  const cached = await readSalt(services, guildId);
  if (cached) return cached;

  return withKeyLock(services, `${ModuleName}:salt-lock:${guildId}`, async () => {
    const scope = services.data.guild(guildId);
    const stored = await scope.get<string>(SaltKey);
    const salt =
      typeof stored === "string" && stored.length > 0
        ? stored
        : randomBytes(32).toString("hex");
    if (!stored) {
      await scope.set(SaltKey, salt);
    }
    await services.cache
      ?.set(saltCacheKey(guildId), salt, SaltCacheTtlMs)
      .catch(() => undefined);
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
