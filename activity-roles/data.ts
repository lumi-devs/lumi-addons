import type { ModuleServices } from "@lumi/module-kit";
import { z } from "zod";
import {
  ActivityTypeNames,
  type ActivityRule,
  type ActivityTypeName,
} from "./logic.js";

export const ModuleName = "activity-roles";

const RuleTargetId = "_";
const RulePrefix = "rule:";
const GrantedKey = "granted";
const RuleCacheTtlMs = 30_000;
const GrantedCacheTtlMs = 30_000;
const GrantedNegativeTtlMs = 30_000;
const RuleQueryLimit = 5_000;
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

export async function invalidateRuleCache(
  services: ModuleServices,
  guildId: string,
): Promise<void> {
  await services.cache?.delete(rulesCacheKey(guildId)).catch(() => undefined);
}

export async function invalidateGrantedCache(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<void> {
  await services.cache
    ?.delete(grantedCacheKey(guildId, userId))
    .catch(() => undefined);
}

function ruleKey(type: ActivityTypeName, match: string): string {
  return `${RulePrefix}${type.toLowerCase()}:${match.trim().toLowerCase()}`;
}

async function loadRules(
  services: ModuleServices,
  guildId: string,
): Promise<ActivityRule[]> {
  const entries = await services.helpers.moduleData.list<unknown>({
    guildId,
    moduleName: ModuleName,
    targetId: RuleTargetId,
    prefix: RulePrefix,
    limit: RuleQueryLimit,
  });
  const rules: ActivityRule[] = [];
  for (const entry of entries) {
    const parsed = ActivityRuleSchema.safeParse(entry.value);
    if (parsed.success) rules.push(parsed.data);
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
  const cached = await services.cache.getOrLoad(
    rulesCacheKey(guildId),
    RuleCacheTtlMs,
    () => loadRules(services, guildId),
  );
  return (cached as ActivityRule[] | null) ?? [];
}

export async function upsertRule(
  services: ModuleServices,
  guildId: string,
  rule: ActivityRule,
): Promise<void> {
  const match = rule.match.trim();
  await services.helpers.moduleData.set(
    guildId,
    ModuleName,
    RuleTargetId,
    ruleKey(rule.type, match),
    {
      type: rule.type,
      match,
      roleId: rule.roleId,
    },
  );
  await invalidateRuleCache(services, guildId);
}

export async function deleteRule(
  services: ModuleServices,
  guildId: string,
  type: ActivityTypeName,
  match: string,
): Promise<boolean> {
  const deleted = await services.helpers.moduleData.delete(
    guildId,
    ModuleName,
    RuleTargetId,
    ruleKey(type, match),
  );
  if (deleted > 0) await invalidateRuleCache(services, guildId);
  return deleted > 0;
}

async function loadGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<string[] | null> {
  const raw = await services.helpers.moduleData.get<unknown>(
    guildId,
    ModuleName,
    userId,
    GrantedKey,
  );
  if (raw === null) return null;
  const parsed = GrantedSchema.safeParse(raw);
  if (!parsed.success) {
    await services.helpers.moduleData
      .delete(guildId, ModuleName, userId, GrantedKey)
      .catch(() => 0);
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
  const cached = await services.cache.getOrLoad(
    grantedCacheKey(guildId, userId),
    GrantedCacheTtlMs,
    () => loadGranted(services, guildId, userId),
    { negativeTtlMs: GrantedNegativeTtlMs },
  );
  return (cached as string[] | null) ?? [];
}

export async function setGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(roleIds)];
  if (unique.length === 0) {
    await services.helpers.moduleData.delete(
      guildId,
      ModuleName,
      userId,
      GrantedKey,
    );
  } else {
    await services.helpers.moduleData.set(
      guildId,
      ModuleName,
      userId,
      GrantedKey,
      { roleIds: unique },
    );
  }
  await invalidateGrantedCache(services, guildId, userId);
}

export async function clearGranted(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const deleted = await services.helpers.moduleData.deleteTarget(
    guildId,
    ModuleName,
    userId,
  );
  await invalidateGrantedCache(services, guildId, userId);
  return deleted;
}

export async function listGrantedTargets(
  services: ModuleServices,
  guildId: string,
): Promise<string[]> {
  const targets = new Set<string>();
  let after: { guildId: string; targetId: string; key: string } | undefined;

  for (;;) {
    const entries = await services.helpers.moduleData.list<unknown>({
      guildId,
      moduleName: ModuleName,
      key: GrantedKey,
      limit: GrantedPageLimit,
      ...(after ? { after } : {}),
    });
    for (const entry of entries) {
      targets.add(entry.targetId);
    }
    if (entries.length < GrantedPageLimit) break;
    const last = entries[entries.length - 1];
    if (!last) break;
    after = {
      guildId: last.guildId,
      targetId: last.targetId,
      key: last.key,
    };
  }

  return [...targets];
}
