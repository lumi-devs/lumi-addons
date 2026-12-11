import {
  canManageRole,
  type ModuleServices,
  mapWithConcurrency,
  resolveGuild,
  resolveManageableRole,
  resolveMember,
  withKeyLock,
} from "@lumi/module-kit";
import { cardCreateOptions } from "@lumi/ui";
import type { Guild, GuildMember, Role } from "discord.js";
import type { Config } from "./config.js";
import {
  addOwnedRole,
  addSharedRole,
  deleteRoleRecord,
  getRoleById,
  getRoleByOwner,
  getUserRoleIndex,
  isBlacklisted,
  listRoleRecords,
  type RoleRecord,
  removeOwnedRole,
  removeSharedRole,
  setRoleRecord,
} from "./data.js";
import {
  buildGraceLogCard,
  buildGraceNoticeCard,
  buildGraceStartedCard,
  buildRoleRemovalCard,
} from "./ui.js";
import {
  colorToHex,
  parseHexColor,
  supportsRoleGradients,
  validateRoleName,
} from "./validation.js";

export function withRoleLock<T>(
  services: ModuleServices,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  return withKeyLock(services, `booster-roles:lock:${key}`, task);
}

export type CreateRoleResult =
  | { ok: true; record: RoleRecord; role: Role }
  | { ok: false; reason: string };

export type ShareResult =
  | { ok: true; record: RoleRecord }
  | { ok: false; reason: string };

export type RemoveShareResult =
  | { ok: true; removed: boolean }
  | { ok: false; reason: string };

export function isEligible(member: GuildMember, config: Config): boolean {
  if (member.premiumSinceTimestamp !== null) return true;
  if (config.qualifyingRoleIds.length === 0) return false;
  return config.qualifyingRoleIds.some((roleId) =>
    member.roles.cache.has(roleId),
  );
}

export async function fetchRole(
  guild: Guild,
  roleId: string,
): Promise<Role | null> {
  const cached = guild.roles.cache.get(roleId);
  if (cached) return cached;
  return guild.roles.fetch(roleId).catch(() => null);
}

export async function cleanupRoleRecordUnlocked(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
): Promise<void> {
  await Promise.all([
    deleteRoleRecord(services, guildId, record),
    removeOwnedRole(services, guildId, record.ownerId, record.roleId),
    mapWithConcurrency(record.shares, 5, (shareId) =>
      removeSharedRole(services, guildId, shareId, record.roleId),
    ),
  ]);
}

export async function cleanupRoleRecord(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
): Promise<void> {
  await withRoleLock(services, `role:${guildId}:${record.roleId}`, () =>
    cleanupRoleRecordUnlocked(services, guildId, record),
  );
}

export interface OwnedRole {
  record: RoleRecord;
  role: Role;
}

export async function loadOwnedRole(
  services: ModuleServices,
  guildId: string,
  ownerId: string,
): Promise<OwnedRole | null> {
  const record = await getRoleByOwner(services, guildId, ownerId);
  if (!record) return null;

  const guild = await resolveGuild(services, guildId);
  if (!guild) return null;

  const role = await fetchRole(guild, record.roleId);
  if (!role) {
    await cleanupRoleRecord(services, guildId, record);
    return null;
  }
  return { record, role };
}

export async function loadRoleById(
  services: ModuleServices,
  guildId: string,
  roleId: string,
): Promise<OwnedRole | null> {
  const record = await getRoleById(services, guildId, roleId);
  if (!record) return null;

  const guild = await resolveGuild(services, guildId);
  if (!guild) return null;

  const role = await fetchRole(guild, roleId);
  if (!role) {
    await cleanupRoleRecord(services, guildId, record);
    return null;
  }
  return { record, role };
}

export async function loadSharedRoles(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<OwnedRole[]> {
  const index = await getUserRoleIndex(services, guildId, userId);
  if (index.shared.length === 0) return [];

  const guild = await resolveGuild(services, guildId);
  if (!guild) return [];

  const results: { record: RoleRecord; role: Role }[] = [];
  for (const roleId of index.shared) {
    const record = await getRoleById(services, guildId, roleId);
    if (!record?.shares.includes(userId)) {
      await removeSharedRole(services, guildId, userId, roleId);
      continue;
    }
    const role = await fetchRole(guild, roleId);
    if (!role) {
      await cleanupRoleRecord(services, guildId, record);
      continue;
    }
    results.push({ record, role });
  }
  return results;
}

export async function createBoosterRole(
  services: ModuleServices,
  guild: Guild,
  member: GuildMember,
  rawName: string,
  config: Config,
): Promise<CreateRoleResult> {
  return withRoleLock(
    services,
    `create:${guild.id}:${member.id}`,
    () => createBoosterRoleUnlocked(services, guild, member, rawName, config),
  );
}

async function createBoosterRoleUnlocked(
  services: ModuleServices,
  guild: Guild,
  member: GuildMember,
  rawName: string,
  config: Config,
): Promise<CreateRoleResult> {
  const name = validateRoleName(rawName, config.maxNameLength);
  if (!name.ok) return { ok: false, reason: name.reason };

  if (await isBlacklisted(services, guild.id, member.id)) {
    return {
      ok: false,
      reason: "You're blacklisted from using custom roles here.",
    };
  }

  if (!config.anchorRoleId) {
    return {
      ok: false,
      reason: "No anchor role is configured. Ask an administrator to set one.",
    };
  }
  const anchorCheck = await resolveManageableRole(guild, config.anchorRoleId);
  if (!anchorCheck.ok) {
    return {
      ok: false,
      reason: anchorCheck.role
        ? anchorCheck.reason
        : "The configured anchor role no longer exists.",
    };
  }
  const anchor = anchorCheck.role;

  if (await getRoleByOwner(services, guild.id, member.id)) {
    return { ok: false, reason: "You already have a custom role." };
  }

  const created = await guild.roles
    .create({
      name: name.value,
      reason: `Booster custom role for ${member.id}`,
      mentionable: false,
      hoist: false,
      permissions: [],
    })
    .catch(() => null);
  if (!created) {
    return {
      ok: false,
      reason: "I couldn't create the role. Check Manage Roles and role hierarchy.",
    };
  }

  const positioned = await created
    .setPosition(Math.max(1, anchor.position), {
      reason: "Positioning booster role below the anchor",
    })
    .then(() => true)
    .catch(() => false);
  if (!positioned) {
    await created.delete("Booster role positioning failed").catch(() => undefined);
    return {
      ok: false,
      reason: "I couldn't position the role. Check Manage Roles and role hierarchy.",
    };
  }

  const assigned = await member.roles
    .add(created, "Assigning created booster role")
    .then(() => true)
    .catch(() => false);
  if (!assigned) {
    await created.delete("Booster role assignment failed").catch(() => undefined);
    return {
      ok: false,
      reason: "I couldn't assign the role to you. Check role hierarchy.",
    };
  }

  const record: RoleRecord = {
    roleId: created.id,
    ownerId: member.id,
    shares: [],
    pendingRemovals: [],
    createdAt: Date.now(),
    graceUntil: null,
  };
  try {
    await setRoleRecord(services, guild.id, record);
  } catch {
    await created.delete("Booster role data write failed").catch(() => undefined);
    return {
      ok: false,
      reason: "I couldn't save the new role. Try again in a moment.",
    };
  }
  try {
    await addOwnedRole(services, guild.id, member.id, created.id);
  } catch {
    await deleteRoleRecord(services, guild.id, record).catch(() => undefined);
    await created.delete("Booster role index write failed").catch(() => undefined);
    return {
      ok: false,
      reason: "I couldn't save the new role. Try again in a moment.",
    };
  }
  return { ok: true, record, role: created };
}

export async function renameBoosterRole(
  guild: Guild,
  role: Role,
  rawName: string,
  config: Config,
): Promise<string | null> {
  const name = validateRoleName(rawName, config.maxNameLength);
  if (!name.ok) return name.reason;

  const check = canManageRole(guild, role);
  if (!check.ok) return check.reason ?? "I couldn't rename the role.";

  const edited = await role
    .edit({ name: name.value, reason: "Booster role rename" })
    .then(() => true)
    .catch(() => false);
  return edited ? null : "I couldn't rename the role.";
}

export async function recolorBoosterRole(
  guild: Guild,
  role: Role,
  rawColor: string,
  rawSecondary?: string,
): Promise<string | null> {
  const color = parseHexColor(rawColor);
  if (color === null) {
    return "That's not a valid hex colour. Try something like `#5865F2`.";
  }

  let secondary: number | null = null;
  const secondaryInput = rawSecondary?.trim() ?? "";
  if (secondaryInput.length > 0) {
    if (!supportsRoleGradients(guild)) {
      return "This server doesn't support gradient role colours yet. Use a single primary colour.";
    }
    const parsed = parseHexColor(secondaryInput);
    if (parsed === null) {
      return "The secondary colour isn't valid. Use a hex value like `#00FF00`, or leave it blank.";
    }
    if (parsed === color) {
      return "Pick a different secondary colour, or leave it blank for a solid colour.";
    }
    secondary = parsed;
  }

  const check = canManageRole(guild, role);
  if (!check.ok) return check.reason ?? "I couldn't recolor the role.";

  const description =
    secondary === null
      ? `Booster role recolour to ${colorToHex(color)}`
      : `Booster role gradient ${colorToHex(color)} → ${colorToHex(secondary)}`;
  const edited = await role
    .edit({
      colors: { primaryColor: color, secondaryColor: secondary },
      reason: description,
    })
    .then(() => true)
    .catch(() => false);
  return edited ? null : "I couldn't recolour the role.";
}

export async function shareRoleWithMember(
  services: ModuleServices,
  guild: Guild,
  record: RoleRecord,
  role: Role,
  targetId: string,
  config: Config,
): Promise<ShareResult> {
  return withRoleLock(services, `role:${guild.id}:${record.roleId}`, async () => {
    const fresh = await getRoleById(services, guild.id, record.roleId);
    if (!fresh) return { ok: false, reason: "That role no longer exists." };
    record = fresh;
  if (targetId === record.ownerId) {
    return { ok: false, reason: "You already own this role." };
  }
  if (record.shares.includes(targetId)) {
    return { ok: false, reason: "That member already has your role." };
  }
  if (record.shares.length >= config.maxShares) {
    return {
      ok: false,
      reason: `You can share with at most ${config.maxShares} member(s).`,
    };
  }
  if (await isBlacklisted(services, guild.id, targetId)) {
    return { ok: false, reason: "That member is blocked from custom roles." };
  }

  const target = await resolveMember(guild, targetId);
  if (!target) {
    return { ok: false, reason: "That member is not in this server." };
  }

  const guard = canManageRole(guild, role);
  if (!guard.ok) {
    return { ok: false, reason: guard.reason ?? "I can't manage that role." };
  }

  const assigned = await target.roles
    .add(role, "Shared booster role")
    .then(() => true)
    .catch(() => false);
  if (!assigned) {
    return {
      ok: false,
      reason: "I couldn't assign the role to that member. Check role hierarchy.",
    };
  }

  record.shares = [...new Set([...record.shares, targetId])];
  try {
    await setRoleRecord(services, guild.id, record);
  } catch {
    record.shares = record.shares.filter((id) => id !== targetId);
    await target.roles
      .remove(role, "Rolling back failed share")
      .catch(() => undefined);
    return { ok: false, reason: "I couldn't save the share. Try again." };
  }
  try {
    await addSharedRole(services, guild.id, targetId, record.roleId);
  } catch {
    record.shares = record.shares.filter((id) => id !== targetId);
    await setRoleRecord(services, guild.id, record).catch(() => undefined);
    await target.roles
      .remove(role, "Rolling back failed share index")
      .catch(() => undefined);
    return { ok: false, reason: "I couldn't save the share. Try again." };
  }
  return { ok: true, record };
  });
}

export async function removeShareFromRole(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
  targetId: string,
  role: Role | null,
): Promise<RemoveShareResult> {
  return withRoleLock(services, `role:${guildId}:${record.roleId}`, async () => {
    const fresh = await getRoleById(services, guildId, record.roleId);
    if (!fresh) return { ok: true, removed: false };
    record = fresh;
    if (!record.shares.includes(targetId)) {
      return { ok: true, removed: false };
    }

    if (role) {
      const target = await resolveMember(role.guild, targetId);
      if (target?.roles.cache.has(role.id)) {
        const removed = await target.roles
          .remove(role, "Booster role unshared")
          .then(() => true)
          .catch(() => false);
        if (!removed) {
          record.pendingRemovals = [
            ...new Set([...record.pendingRemovals, targetId]),
          ];
          await setRoleRecord(services, guildId, record);
          return {
            ok: false,
            reason:
              "I couldn't remove the role from that member. Check role hierarchy.",
          };
        }
      }
    }

    record.shares = record.shares.filter((id) => id !== targetId);
    record.pendingRemovals = record.pendingRemovals.filter(
      (id) => id !== targetId,
    );
    await setRoleRecord(services, guildId, record);
    await removeSharedRole(services, guildId, targetId, record.roleId);
    return { ok: true, removed: true };
  });
}

export async function retryPendingRemovals(
  services: ModuleServices,
  guild: Guild,
  record: RoleRecord,
): Promise<RoleRecord> {
  if (record.pendingRemovals.length === 0) return record;
  return withRoleLock(services, `role:${guild.id}:${record.roleId}`, async () => {
    const fresh = await getRoleById(services, guild.id, record.roleId);
    if (!fresh || fresh.pendingRemovals.length === 0) return fresh ?? record;
    const role = await fetchRole(guild, fresh.roleId);
    const pending: string[] = [];
    const cleared: string[] = [];
    for (const memberId of fresh.pendingRemovals) {
      const member = await resolveMember(guild, memberId);
      if (!role || !member?.roles.cache.has(role.id)) {
        cleared.push(memberId);
        continue;
      }
      const removed = await member.roles
        .remove(role, "Retrying booster role removal")
        .then(() => true)
        .catch(() => false);
      if (removed) cleared.push(memberId);
      else pending.push(memberId);
    }
    if (cleared.length > 0) {
      fresh.pendingRemovals = pending;
      fresh.shares = fresh.shares.filter((id) => !cleared.includes(id));
      await setRoleRecord(services, guild.id, fresh);
      for (const memberId of cleared) {
        await removeSharedRole(services, guild.id, memberId, fresh.roleId);
      }
    }
    return fresh;
  });
}

export async function removeUserFromShares(
  services: ModuleServices,
  guildId: string,
  userId: string,
): Promise<number> {
  const records = await listRoleRecords(services, guildId);
  const guild = await resolveGuild(services, guildId);
  let removed = 0;
  for (const record of records) {
    if (!record.shares.includes(userId)) continue;
    const role = guild ? await fetchRole(guild, record.roleId) : null;
    const result = await removeShareFromRole(
      services,
      guildId,
      record,
      userId,
      role,
    );
    if (result.ok && result.removed) removed += 1;
  }
  return removed;
}

async function stripRoleFromHolders(
  guild: Guild,
  roleId: string,
  record: RoleRecord,
): Promise<void> {
  const members =
    guild.members.cache.size >= guild.memberCount
      ? guild.members.cache
      : await guild.members.fetch().catch(() => guild.members.cache);
  const memberIds = new Set([record.ownerId, ...record.shares]);
  for (const member of members.values()) {
    if (member.roles.cache.has(roleId)) memberIds.add(member.id);
  }
  await mapWithConcurrency([...memberIds], 5, async (memberId) => {
    const member = await resolveMember(guild, memberId);
    if (member?.roles.cache.has(roleId)) {
      await member.roles
        .remove(roleId, "Booster role cleanup")
        .catch(() => undefined);
    }
  });
}

async function logRoleRemoval(
  services: ModuleServices,
  config: Config,
  record: RoleRecord,
  roleName: string,
  reason: string,
): Promise<void> {
  if (!config.logChannelId) return;
  const channel = await services.client.channels
    .fetch(config.logChannelId)
    .catch(() => null);
  if (!channel?.isSendable()) return;

  const card = buildRoleRemovalCard(record.ownerId, roleName, reason);
  await channel.send(cardCreateOptions(card)).catch(() => undefined);
}

async function notifyGraceStarted(
  services: ModuleServices,
  config: Config,
  guildId: string,
  ownerId: string,
  owner: GuildMember | null,
  roleName: string,
  graceUntil: number,
): Promise<void> {
  let dmSent = false;
  if (owner) {
    dmSent = await owner
      .send(cardCreateOptions(buildGraceStartedCard(roleName, graceUntil)))
      .then(
        () => true,
        (error) => {
          services.observability.logger.debug(
            "booster role grace DM failed",
            { guildId, userId: ownerId, error },
          );
          return false;
        },
      );
  }

  if (config.logChannelId) {
    const channel = await services.client.channels
      .fetch(config.logChannelId)
      .catch(() => null);
    if (channel?.isSendable()) {
      await channel
        .send(
          cardCreateOptions(
            buildGraceLogCard(ownerId, roleName, graceUntil, dmSent),
          ),
        )
        .catch(() => undefined);
    }
  }

  if (
    dmSent ||
    !owner ||
    !config.graceNoticeChannelId ||
    config.graceNoticeChannelId === config.logChannelId
  ) {
    return;
  }

  const noticeChannel = await services.client.channels
    .fetch(config.graceNoticeChannelId)
    .catch(() => null);
  if (!noticeChannel?.isSendable()) return;
  const notice = cardCreateOptions(
    buildGraceNoticeCard(ownerId, roleName, graceUntil),
  );
  await noticeChannel
    .send({ ...notice, allowedMentions: { users: [ownerId] } })
    .catch(() => undefined);
}

export async function deleteBoosterRoleUnlocked(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
  config: Config,
  reason: string,
): Promise<boolean> {
  const guild = await resolveGuild(services, guildId);
  let roleName = "custom role";
  let deleted = false;
  let shouldCleanup = false;
  if (guild) {
    const roleCheck = await resolveManageableRole(guild, record.roleId);
    if (roleCheck.ok) {
      roleName = roleCheck.role.name;
      deleted = await roleCheck.role
        .delete(`Booster role cleanup: ${reason}`)
        .then(() => true)
        .catch(() => false);
      if (!deleted) await stripRoleFromHolders(guild, roleCheck.role.id, record);
      shouldCleanup = deleted;
    } else if (roleCheck.role) {
      return false;
    } else {
      deleted = true;
      shouldCleanup = true;
    }
  } else {
    deleted = true;
    shouldCleanup = true;
  }

  if (shouldCleanup) {
    await cleanupRoleRecordUnlocked(services, guildId, record);
    await logRoleRemoval(services, config, record, roleName, reason);
  }
  return deleted;
}

export async function deleteBoosterRole(
  services: ModuleServices,
  guildId: string,
  record: RoleRecord,
  config: Config,
  reason: string,
): Promise<boolean> {
  return withRoleLock(services, `role:${guildId}:${record.roleId}`, async () => {
    const fresh = (await getRoleById(services, guildId, record.roleId)) ?? record;
    return deleteBoosterRoleUnlocked(services, guildId, fresh, config, reason);
  });
}

export async function purgeUserRoles(
  services: ModuleServices,
  guildId: string,
  userId: string,
  config: Config,
): Promise<{ roles: number; shares: number }> {
  const index = await getUserRoleIndex(services, guildId, userId);
  let roles = 0;
  let shares = 0;

  for (const roleId of index.owned) {
    const record = await getRoleById(services, guildId, roleId);
    if (!record) {
      await removeOwnedRole(services, guildId, userId, roleId);
      continue;
    }
    await deleteBoosterRole(
      services,
      guildId,
      record,
      config,
      "user data deletion request",
    );
    roles += 1;
  }

  for (const roleId of index.shared) {
    const record = await getRoleById(services, guildId, roleId);
    if (!record) {
      await removeSharedRole(services, guildId, userId, roleId);
      continue;
    }
    const guild = await resolveGuild(services, guildId);
    const role = guild ? await fetchRole(guild, roleId) : null;
    const result = await removeShareFromRole(
      services,
      guildId,
      record,
      userId,
      role,
    );
    if (result.ok && result.removed) shares += 1;
  }

  return { roles, shares };
}

export async function reconcileBoosterRoleUnlocked(
  services: ModuleServices,
  guild: Guild,
  roleId: string,
  config: Config,
  owner: GuildMember | null,
  lapseReason: string,
  fallbackRecord?: RoleRecord,
): Promise<void> {
  const fresh = await getRoleById(services, guild.id, roleId);
  if (!fresh) {
    if (fallbackRecord) {
      await cleanupRoleRecordUnlocked(services, guild.id, fallbackRecord);
    }
    return;
  }

  const role = await fetchRole(guild, fresh.roleId);
  if (!role) {
    await cleanupRoleRecordUnlocked(services, guild.id, fresh);
    return;
  }

  if (owner && isEligible(owner, config)) {
    if (fresh.graceUntil !== null) {
      fresh.graceUntil = null;
      await setRoleRecord(services, guild.id, fresh);
    }
    if (!owner.roles.cache.has(role.id)) {
      await owner.roles
        .add(role, "Re-granting booster role")
        .catch(() => undefined);
    }
    await mapWithConcurrency(fresh.shares, 5, async (shareId) => {
      const friend = await resolveMember(guild, shareId);
      if (friend && !friend.roles.cache.has(role.id)) {
        await friend.roles
          .add(role, "Re-granting shared booster role")
          .catch(() => undefined);
      }
    });
    return;
  }

  if (fresh.graceUntil !== null) {
    if (fresh.graceUntil <= Date.now()) {
      await deleteBoosterRoleUnlocked(
        services,
        guild.id,
        fresh,
        config,
        "grace period expired",
      );
    }
    return;
  }

  if (config.graceHours <= 0) {
    await deleteBoosterRoleUnlocked(
      services,
      guild.id,
      fresh,
      config,
      lapseReason,
    );
    return;
  }

  fresh.graceUntil = Date.now() + config.graceHours * 3_600_000;
  await setRoleRecord(services, guild.id, fresh);
  await notifyGraceStarted(
    services,
    config,
    guild.id,
    fresh.ownerId,
    owner,
    role.name,
    fresh.graceUntil,
  ).catch((error) => {
    services.observability.logger.warn(
      "booster role grace notification failed",
      { guildId: guild.id, roleId: fresh.roleId, error },
    );
  });
}
