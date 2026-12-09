import type { ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import {
  type ActivityRule,
  type ActivityTypeName,
  ActivityTypeNames,
} from "./logic.js";

export const ModuleName = "activity-roles";

const RulePrefix = "rule:";
const GrantedPrefix = "granted:";
const RuleCacheTtlMs = 30_000;
const GrantedCacheTtlMs = 30_000;
const GrantedNegativeTtlMs = 30_000;
const RulePageLimit = 1_000;
const GrantedPageLimit = 1_000;

const ActivityRuleSchema = z.object({
  type: z.enum(ActivityTypeNames),
  match: z.string().min(1),
  roleId: z.string().min(1),
});

const GrantedSchema = z.object({
  roleIds: z.array(z.string()),
});

function rulesCacheKey(guildId: string): string {
  return `${ModuleName}:rules:${guildId}`;
}

function grantedCacheKey(guildId: string, userId: string): string {
  return `${ModuleName}:granted:${guildId}:${userId}`;
}

function grantedKey(userId: string): string {
  return `${GrantedPrefix}${userId}`;
}

export async function invalidateRuleCache(
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  await services.cache?.delete(rulesCacheKey(guildId)).catch((error) => {
    services.observability.logger.warn("activity role cache delete failed", {
      guildId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export async function invalidateGrantedCache(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<void> {
  await services.cache
    ?.delete(grantedCacheKey(guildId, userId))
    .catch((error) => {
      services.observability.logger.warn("activity role cache delete failed", {
        guildId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function ruleKey(type: ActivityTypeName, match: string): string {
  return `${RulePrefix}${type.toLowerCase()}:${match.trim().toLowerCase()}`;
}

async function loadRules(
  services: ModuleServices,
  guildId: string,
): Promise<ActivityRule[]> {
  const scope = services.data.guild(guildId);
  const rules: ActivityRule[] = [];
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      prefix: RulePrefix,
      limit: RulePageLimit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      const parsed = ActivityRuleSchema.safeParse(row.value);
      if (parsed.success) rules.push(parsed.data);
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  rules.sort(
    (left, right) =>
      left.type.localeCompare(right.type) ||
      left.match.localeCompare(right.match),
  );
  return rules;
}

export async function listRules(
  services: ModuleServices,
  guildId: string,
): Promise<ActivityRule[]> {
  if (!services.cache) {
    return loadRules(services, guildId);
  }
  const cached = await services.cache.getOrLoad<ActivityRule[]>(
    rulesCacheKey(guildId),
    RuleCacheTtlMs,
    () => loadRules(services, guildId),
  );
  return cached ?? [];
}

export async function upsertRule(
  services: ModuleServices,
  guildId: string,
  rule: ActivityRule,
): Promise<void> {
  const match = rule.match.trim();
  await services.data.guild(guildId).set(ruleKey(rule.type, match), {
    type: rule.type,
    match,
    roleId: rule.roleId,
  });
  await invalidateRuleCache(services, guildId);
}

export async function deleteRule(
  services: ModuleServices,
  guildId: string,
  type: ActivityTypeName,
  match: string,
): Promise<boolean> {
  const deleted = await services.data
    .guild(guildId)
    .delete(ruleKey(type, match));
  if (deleted) await invalidateRuleCache(services, guildId);
  return deleted;
}

async function loadGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<string[] | null> {
  const scope = services.data.guild(guildId);
  const key = grantedKey(userId);
  const raw = await scope.get<unknown>(key);
  if (raw === null) return null;
  const parsed = GrantedSchema.safeParse(raw);
  if (!parsed.success) {
    await scope.delete(key).catch((error) => {
      services.observability.logger.warn(
        "activity role invalid granted delete failed",
        {
          guildId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return false;
    });
    return null;
  }
  const unique = [...new Set(parsed.data.roleIds)];
  return unique.length > 0 ? unique : null;
}

export async function getGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<string[]> {
  if (!services.cache) {
    return (await loadGranted(services, guildId, userId)) ?? [];
  }
  const cached = await services.cache.getOrLoad<string[]>(
    grantedCacheKey(guildId, userId),
    GrantedCacheTtlMs,
    () => loadGranted(services, guildId, userId),
    { negativeTtlMs: GrantedNegativeTtlMs },
  );
  return cached ?? [];
}

export async function setGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleIds: readonly string[],
): Promise<void> {
  const scope = services.data.guild(guildId);
  const unique = [...new Set(roleIds)];
  if (unique.length === 0) {
    await scope.delete(grantedKey(userId));
  } else {
    await scope.set(grantedKey(userId), { roleIds: unique });
  }
  await invalidateGrantedCache(services, guildId, userId);
}

export async function clearGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const deleted = await services.data.guild(guildId).delete(grantedKey(userId));
  await invalidateGrantedCache(services, guildId, userId);
  return deleted ? 1 : 0;
}

export async function listGrantedTargets(
  services: ModuleServices,
  guildId: string,
): Promise<string[]> {
  const scope = services.data.guild(guildId);
  const targets = new Set<string>();
  let after: string | undefined;

  for (;;) {
    const page = await scope.list<unknown>({
      prefix: GrantedPrefix,
      limit: GrantedPageLimit,
      ...(after !== undefined ? { after } : {}),
    });
    for (const row of page.rows) {
      const userId = row.key.slice(GrantedPrefix.length);
      if (userId.length > 0) targets.add(userId);
    }
    const next = page.rows.at(-1)?.id;
    if (!page.hasMore || next === undefined) break;
    after = next;
  }

  return [...targets];
}
