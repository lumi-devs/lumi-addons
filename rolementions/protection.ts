import {
  canManageRole,
  type ModuleServices,
  resolveBotMember,
  resolveManageableRole,
  withKeyLock,
} from "@lumi/module-kit";

export { resolveManageableRole };

import type { CardReply } from "@lumi/ui";
import type { Guild, Role } from "discord.js";
import { ModuleName } from "./config.js";
import {
  type BlockRecord,
  deleteBlock,
  getBlock,
  setBlock,
} from "./data.js";
import {
  buildBlockCard,
  buildBlockClearedCard,
  buildRestoreCard,
} from "./ui.js";

async function sendLog(
  services: ModuleServices,
  channelId: string | null,
  card: CardReply,
): Promise<void> {
  if (!channelId) return;
  const channel = await services.client.channels
    .fetch(channelId)
    .catch(() => null);
  if (!channel?.isSendable()) return;
  await channel.send(card).catch(() => undefined);
}

function blockLockKey(guildId: string, roleId: string): string {
  return `${ModuleName}:lock:block:${guildId}:${roleId}`;
}

export type RoleCheck =
  | { ok: true; role: Role }
  | { ok: false; reason: string };

export type BlockApplyOutcome =
  | { ok: true; block: BlockRecord }
  | { ok: false; reason: string };

export interface RestoreOutcome {
  ok: boolean;
  roleMissing?: boolean;
  reason?: string;
}

async function resolveRole(guild: Guild, roleId: string): Promise<Role | null> {
  const cached = guild.roles.cache.get(roleId);
  if (cached) return cached;
  return guild.roles.fetch(roleId).catch(() => null);
}

async function checkRole(guild: Guild, role: Role): Promise<RoleCheck> {
  const me = await resolveBotMember(guild);
  const check = canManageRole(guild, role, me);
  if (!check.ok) {
    return {
      ok: false,
      reason: check.reason ?? "That role cannot be managed.",
    };
  }
  return { ok: true, role };
}

async function restoreBlockLocked(
  services: ModuleServices,
  guild: Guild,
  block: BlockRecord,
  reason: "expired" | "manual",
  logChannelId: string | null,
): Promise<RestoreOutcome> {
  const role = await resolveRole(guild, block.roleId);
  if (!role) {
    await deleteBlock(services, guild.id, block.roleId);
    await sendLog(
      services,
      logChannelId,
      buildBlockClearedCard(block.roleId, block.roleName),
    );
    return { ok: true, roleMissing: true };
  }

  const check = await checkRole(guild, role);
  if (!check.ok) return { ok: false, reason: check.reason };

  try {
    if (role.mentionable !== block.previousMentionable) {
      await role.setMentionable(
        block.previousMentionable,
        `RoleMentions: ${reason} restore`,
      );
    }
  } catch (error) {
    services.observability.logger.warn("role mention restore failed", {
      guildId: guild.id,
      roleId: block.roleId,
      error,
    });
    return {
      ok: false,
      reason:
        "Discord rejected the role update. Check my role position and **Manage Roles**.",
    };
  }

  await deleteBlock(services, guild.id, block.roleId);
  await sendLog(
    services,
    logChannelId,
    buildRestoreCard({
      roleId: block.roleId,
      roleName: role.name,
      previousMentionable: block.previousMentionable,
      reason,
    }),
  );
  return { ok: true };
}

export async function applyBlock(
  services: ModuleServices,
  guild: Guild,
  roleId: string,
  minutes: number,
  manual: boolean,
  logChannelId: string | null,
): Promise<BlockApplyOutcome> {
  return withKeyLock(services, blockLockKey(guild.id, roleId), async () => {
    const existing = await getBlock(services, guild.id, roleId);
    if (existing) {
      if (existing.expiresAt > Date.now()) {
        return { ok: false, reason: "That role is already mention-blocked." };
      }
      await restoreBlockLocked(
        services,
        guild,
        existing,
        "expired",
        logChannelId,
      );
    }

    const check = await resolveManageableRole(guild, roleId);
    if (!check.ok) return check;
    const role = check.role;
    if (!role.mentionable) {
      return {
        ok: false,
        reason:
          "That role is already non-mentionable, so a temporary block is not needed.",
      };
    }

    const durationMinutes = Math.max(1, Math.trunc(minutes));
    const createdAt = Date.now();
    const expiresAt = createdAt + durationMinutes * 60_000;
    const previousMentionable = role.mentionable;

    try {
      await role.setMentionable(
        false,
        `RoleMentions: ${manual ? "manual" : "automatic"} mention block`,
      );
    } catch (error) {
      services.observability.logger.warn("role mention block failed", {
        guildId: guild.id,
        roleId,
        error,
      });
      return {
        ok: false,
        reason:
          "Discord rejected the role update. Check my role position and **Manage Roles**.",
      };
    }

    const block: BlockRecord = {
      roleId,
      roleName: role.name,
      expiresAt,
      previousMentionable,
    };

    try {
      await setBlock(services, guild.id, block);
    } catch (error) {
      await role
        .setMentionable(previousMentionable, "RoleMentions: rollback")
        .catch(() => undefined);
      services.observability.logger.error(
        "role mention block record failed",
        { guildId: guild.id, roleId, error },
      );
      return {
        ok: false,
        reason: "Could not save the block record, so the role was restored.",
      };
    }

    await sendLog(
      services,
      logChannelId,
      buildBlockCard({
        roleId,
        roleName: role.name,
        durationMinutes,
        expiresAt,
        manual,
      }),
    );
    return { ok: true, block };
  });
}

export async function restoreBlock(
  services: ModuleServices,
  guild: Guild,
  block: BlockRecord,
  reason: "expired" | "manual",
  logChannelId: string | null,
): Promise<RestoreOutcome> {
  return withKeyLock(services, blockLockKey(guild.id, block.roleId), () =>
    restoreBlockLocked(services, guild, block, reason, logChannelId),
  );
}

export async function reconcileBlock(
  services: ModuleServices,
  guild: Guild,
  block: BlockRecord,
  logChannelId: string | null,
): Promise<void> {
  await withKeyLock(services, blockLockKey(guild.id, block.roleId), async () => {
    const fresh = await getBlock(services, guild.id, block.roleId);
    if (!fresh) return;

    if (fresh.expiresAt <= Date.now()) {
      await restoreBlockLocked(
        services,
        guild,
        fresh,
        "expired",
        logChannelId,
      );
      return;
    }

    const role = await resolveRole(guild, fresh.roleId);
    if (!role) {
      await deleteBlock(services, guild.id, fresh.roleId);
      await sendLog(
        services,
        logChannelId,
        buildBlockClearedCard(fresh.roleId, fresh.roleName),
      );
      return;
    }

    if (!role.mentionable) return;
    const check = await checkRole(guild, role);
    if (!check.ok) return;

    try {
      await role.setMentionable(
        false,
        "RoleMentions: re-applying active mention block",
      );
      services.observability.logger.info(
        "role mention block drift healed",
        { guildId: guild.id, roleId: fresh.roleId },
      );
    } catch (error) {
      services.observability.logger.warn(
        "role mention block drift heal failed",
        { guildId: guild.id, roleId: fresh.roleId, error },
      );
    }
  });
}
