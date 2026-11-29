import {
  canManageMember,
  canManageRole,
  type ModuleServices,
  withCoalescedKeyLock,
} from "@lumi/module-kit";
import type { Guild, GuildMember } from "discord.js";
import { getGranted, listRules, ModuleName, setGranted } from "./data.js";
import { type ActivitySnapshot, matchRuleRoles } from "./logic.js";

const RoleChangeReason = "Activity role matches presence";

interface RoleAvailability {
  ok: boolean;
  reason: string;
  missing: boolean;
}

export function roleAvailability(
  guild: Guild,
  roleId: string,
): RoleAvailability {
  const role = guild.roles.cache.get(roleId);
  if (!role) {
    return {
      ok: false,
      missing: true,
      reason: "That role no longer exists in this server.",
    };
  }
  const check = canManageRole(guild, role);
  if (!check.ok) {
    return {
      ok: false,
      missing: false,
      reason: check.reason ?? "Cannot manage this role.",
    };
  }
  return { ok: true, missing: false, reason: "" };
}

function logRoleFailure(
  services: ModuleServices,
  guildId: string,
  userId: string,
  roleId: string,
  error: unknown,
): void {
  services.observability.logger.warn("activity role operation failed", {
    guildId,
    userId,
    roleId,
    error: error instanceof Error ? error.message : String(error),
  });
}

export interface ReconcileOutcome {
  matched: string[];
  added: string[];
  removed: string[];
  skipped: string[];
}

const EmptyOutcome: ReconcileOutcome = {
  matched: [],
  added: [],
  removed: [],
  skipped: [],
};

async function reconcileOnce(
  services: ModuleServices,
  guild: Guild,
  member: GuildMember,
  activities: readonly ActivitySnapshot[],
): Promise<ReconcileOutcome> {
  if (member.user.bot) return EmptyOutcome;

  const [rules, grantedBefore] = await Promise.all([
    listRules(services, guild.id),
    getGranted(services, guild.id, member.id),
  ]);
  const matched = matchRuleRoles(activities, rules);
  const desired = new Set(matched);
  const nextGranted = new Set(grantedBefore);
  const added: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];
  const manager = canManageMember(guild, member).ok;
  const beforeKey = [...grantedBefore].sort().join(":");

  for (const roleId of grantedBefore) {
    if (desired.has(roleId)) continue;
    const availability = roleAvailability(guild, roleId);
    if (availability.missing) {
      nextGranted.delete(roleId);
      continue;
    }
    if (!availability.ok || !manager || !member.roles.cache.has(roleId)) {
      if (!member.roles.cache.has(roleId)) {
        nextGranted.delete(roleId);
      } else {
        skipped.push(roleId);
      }
      continue;
    }
    try {
      await member.roles.remove(
        roleId,
        "Activity role no longer matches presence",
      );
      nextGranted.delete(roleId);
      removed.push(roleId);
    } catch (error) {
      skipped.push(roleId);
      logRoleFailure(services, guild.id, member.id, roleId, error);
    }
  }

  for (const roleId of desired) {
    if (member.roles.cache.has(roleId)) continue;
    const availability = roleAvailability(guild, roleId);
    if (!availability.ok || !manager) {
      skipped.push(roleId);
      continue;
    }
    try {
      await member.roles.add(roleId, RoleChangeReason);
      nextGranted.add(roleId);
      added.push(roleId);
    } catch (error) {
      skipped.push(roleId);
      logRoleFailure(services, guild.id, member.id, roleId, error);
    }
  }

  const afterKey = [...nextGranted].sort().join(":");
  if (beforeKey !== afterKey) {
    await setGranted(services, guild.id, member.id, [...nextGranted]);
  }

  return { matched, added, removed, skipped };
}

export function reconcileMember(
  services: ModuleServices,
  guild: Guild,
  member: GuildMember,
  activities: readonly ActivitySnapshot[],
): Promise<ReconcileOutcome> {
  const lockKey = `${ModuleName}:reconcile:${guild.id}:${member.id}`;
  return withCoalescedKeyLock(
    lockKey,
    activities,
    (latestActivities) =>
      reconcileOnce(services, guild, member, latestActivities),
    services,
  );
}
