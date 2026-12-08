import {
  type ListenerDefinition,
  type ModuleServices,
  resolveMember,
} from "@lumi/module-kit";
import type { GuildMember, PartialGuildMember } from "discord.js";
import { getConfig, ModuleName } from "../config.js";
import { getRoleById, getRoleByOwner, setRoleRecord } from "../data.js";
import {
  cleanupRoleRecordUnlocked,
  deleteBoosterRoleUnlocked,
  fetchRole,
  isEligible,
  retryPendingRemovals,
  withRoleLock,
} from "../roles.js";

const memberUpdateListener: ListenerDefinition = {
  event: "guildMemberUpdate",
  async handler(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
    services: ModuleServices,
  ) {
    if (!memberStateChanged(oldMember, newMember)) return;
    const guild = newMember.guild;
    const guildId = guild.id;
    if (!services.modules.isEnabled(guildId, ModuleName)) return;

    const record = await getRoleByOwner(services, guildId, newMember.id);
    if (!record) return;

    const config = await getConfig(services, guildId);
    const updated = await retryPendingRemovals(services, guild, record).catch(
      () => record,
    );
    await withRoleLock(
      services,
      `role:${guildId}:${updated.roleId}`,
      async () => {
        const fresh = await getRoleById(
          services,
          guildId,
          updated.roleId,
        );
        if (!fresh) {
          await cleanupRoleRecordUnlocked(services, guildId, updated);
          return;
        }
        const role = await fetchRole(guild, fresh.roleId);
        if (!role) {
          await cleanupRoleRecordUnlocked(services, guildId, fresh);
          return;
        }

        if (isEligible(newMember, config)) {
          if (fresh.graceUntil !== null) {
            fresh.graceUntil = null;
            await setRoleRecord(services, guildId, fresh);
          }
          if (!newMember.roles.cache.has(role.id)) {
            await newMember.roles
              .add(role, "Re-granting booster role")
              .catch(() => undefined);
          }
          for (const shareId of fresh.shares) {
            const friend = await resolveMember(guild, shareId);
            if (friend && !friend.roles.cache.has(role.id)) {
              await friend.roles
                .add(role, "Re-granting shared booster role")
                .catch(() => undefined);
            }
          }
          return;
        }

        if (fresh.graceUntil !== null) {
          if (fresh.graceUntil <= Date.now()) {
            await deleteBoosterRoleUnlocked(
              services,
              guildId,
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
            guildId,
            fresh,
            config,
            "their boost lapsed",
          );
          return;
        }

        fresh.graceUntil = Date.now() + config.graceHours * 3_600_000;
        await setRoleRecord(services, guildId, fresh);
      },
    );
  },
};

export default memberUpdateListener;

function memberStateChanged(
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
): boolean {
  if (oldMember.partial || newMember.partial) return true;
  if (oldMember.nickname !== newMember.nickname) return true;
  if (oldMember.premiumSince?.getTime() !== newMember.premiumSince?.getTime()) {
    return true;
  }
  if (oldMember.user.username !== newMember.user.username) return true;
  if (oldMember.roles.cache.size !== newMember.roles.cache.size) return true;
  for (const roleId of newMember.roles.cache.keys()) {
    if (!oldMember.roles.cache.has(roleId)) return true;
  }
  return false;
}
