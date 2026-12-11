import {
  type CardReply,
  type CardSection,
  formatTimestamp,
  makeErrorCard,
  makeInfoCard,
  makeWarningCard,
} from "@lumi/ui";
import { channelMention, userMention } from "discord.js";
import type { HoneypotAction, HoneypotConfig } from "./config.js";
import { MaxTrapChannelsListed } from "./constants.js";
import type { CatchRecord, HoneypotStats } from "./stats.js";

export interface CatchAlert {
  userId: string;
  channelId: string;
  trapChannelId: string;
  messageUrl: string | null;
  action: HoneypotAction;
  outcome: string;
  webhook: boolean;
  content?: string;
  detail?: string;
  ignored?: string;
  purged?: number;
  dmSent?: boolean;
  forwarded?: boolean;
}

export interface DirectMessageInput {
  guildName: string;
  channelName: string;
  action: HoneypotAction;
  timeoutMinutes: number;
  messageUrl: string | null;
}

export interface StaffWarningInput {
  guildName: string;
  channelName: string;
  messageStatus: string;
  messageUrl: string | null;
}

export const ActionLabels: Record<HoneypotAction, string> = {
  delete: "Delete the message",
  softban: "Softban the member",
  timeout: "Timeout the member",
  kick: "Kick the member",
  ban: "Ban the member",
};

const ActionPastTense: Record<HoneypotAction, string> = {
  delete: "Your message was deleted.",
  softban:
    "You are being removed from the server. You can rejoin once your account is secure.",
  timeout: "You are being timed out.",
  kick: "You are being removed from the server.",
  ban: "You are being banned from the server.",
};

function mergedTitle(title: string, subtitle?: string): string {
  return subtitle ? `${title}\n-# ${subtitle}` : title;
}

function block(...lines: string[]): string {
  return lines.join("\n");
}

function channelList(channelIds: readonly string[]): string {
  if (channelIds.length === 0) return "*None configured*";
  const shown = channelIds
    .slice(0, MaxTrapChannelsListed)
    .map((channelId) => channelMention(channelId));
  const hidden = channelIds.length - shown.length;
  return hidden > 0
    ? `${shown.join(", ")} and ${hidden} more`
    : shown.join(", ");
}

function roleList(roleIds: readonly string[]): string {
  if (roleIds.length === 0) return "*None*";
  return roleIds.map((roleId) => `<@&${roleId}>`).join(", ");
}

function lastCatchLine(last: CatchRecord | null): string {
  if (!last) return "*No catches yet*";
  return `${userMention(last.userId)} in ${channelMention(last.channelId)} · ${formatTimestamp(new Date(last.at), "R")}`;
}

function purgeLabel(config: HoneypotConfig): string {
  if (config.action === "delete") return "Not used";
  return config.purgeMinutes === 0 ? "Off" : `${config.purgeMinutes} min`;
}

function punishmentSummary(stats: HoneypotStats): string {
  const parts = [
    stats.softBanned > 0 ? `${stats.softBanned} softban` : null,
    stats.timedOut > 0 ? `${stats.timedOut} timeout` : null,
    stats.kicked > 0 ? `${stats.kicked} kick` : null,
    stats.banned > 0 ? `${stats.banned} ban` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : "*None*";
}

function actionDescription(
  action: HoneypotAction,
  timeoutMinutes: number,
): string {
  if (action === "timeout") {
    return `You are being timed out for ${timeoutMinutes} minute${timeoutMinutes === 1 ? "" : "s"}.`;
  }
  return ActionPastTense[action];
}

function resultLines(alert: CatchAlert): string[] {
  const lines: string[] = [];
  if (alert.content) lines.push(`**__Content__**: ${alert.content}`);
  if (alert.detail) lines.push(`**__Detail__**: ${alert.detail}`);
  if (alert.purged !== undefined && alert.purged > 0) {
    lines.push(`**__Purged__**: ${alert.purged} message(s)`);
  }
  const delivery: string[] = [];
  if (alert.dmSent !== undefined) {
    delivery.push(alert.dmSent ? "DM sent" : "DM blocked");
  }
  if (alert.forwarded) delivery.push("forwarded");
  if (delivery.length > 0) {
    lines.push(`**__Delivery__**: ${delivery.join(" · ")}`);
  }
  return lines;
}

export function statusCard(
  config: HoneypotConfig,
  stats: HoneypotStats,
  last: CatchRecord | null,
): CardReply {
  const sections: CardSection[] = [
    {
      rows: [
        block(
          "### **Setup**",
          `**__Trap channels__**: ${channelList(config.channelIds)}`,
          `**__Action__**: ${ActionLabels[config.action]}`,
          `**__Alert channel__**: ${
            config.logChannelId
              ? channelMention(config.logChannelId)
              : "*None*"
          }`,
        ),
      ],
    },
    {
      rows: [
        block(
          "### **Policy**",
          `**__Delete message__**: ${config.deleteMessage ? "On" : "Off"}`,
          `**__Purge history__**: ${purgeLabel(config)}`,
          `**__Exempt roles__**: ${roleList(config.exemptRoleIds)}`,
        ),
      ],
    },
    {
      rows: [
        block(
          "### **Detections**",
          `**__Caught__**: ${stats.caught}${
            stats.deleted > 0 ? ` (${stats.deleted} deleted)` : ""
          }`,
          `**__Punishments__**: ${punishmentSummary(stats)}`,
          `**__Failed / ignored__**: ${stats.failed} / ${stats.ignored}`,
          `**__Last catch__**: ${lastCatchLine(last)}`,
        ),
      ],
    },
  ];

  return makeInfoCard(
    mergedTitle(
      "🍯 Honeypot",
      "Decoy channels for compromised accounts and spam bots",
    ),
    sections,
    {
      breadcrumbs: ["Honeypot", "Status"],
      footer: "Trap channels and policy live in /lumi → Modules → Honeypot.",
    },
  );
}

export function caughtCard(alert: CatchAlert): CardReply {
  const member = alert.webhook
    ? `<@${alert.userId}> · webhook`
    : `${userMention(alert.userId)} (\`${alert.userId}\`)`;
  const channel =
    alert.trapChannelId === alert.channelId
      ? channelMention(alert.channelId)
      : `${channelMention(alert.channelId)} · parent ${channelMention(alert.trapChannelId)}`;

  const catchLines = [
    "### **Catch**",
    `**__Member__**: ${member}`,
    `**__Channel__**: ${channel}`,
    alert.ignored
      ? `**__Action__**: Not punished · **${alert.ignored}**`
      : `**__Action__**: ${ActionLabels[alert.action]} · **${alert.outcome}**`,
  ];
  if (alert.messageUrl) {
    catchLines.push(`**__Message__**: [Jump to message](${alert.messageUrl})`);
  }

  const result = resultLines(alert);
  const sections: CardSection[] = [{ rows: [block(...catchLines)] }];
  if (result.length > 0) {
    sections.push({ rows: [block("**Result**", ...result)] });
  }

  const footer = alert.ignored
    ? "Staff members are never punished. Review the account if this was unexpected."
    : alert.outcome === "failed"
      ? "The catch was recorded. Check the bot permissions and role hierarchy."
      : "Automatic action from the honeypot.";
  const breadcrumbs = alert.webhook
    ? ["Honeypot", "Webhook"]
    : alert.ignored
      ? ["Honeypot", "Skipped"]
      : alert.outcome === "failed"
        ? ["Honeypot", "Failed"]
        : ["Honeypot", "Catch"];

  if (alert.ignored) {
    return makeInfoCard(
      mergedTitle("🍯 Honeypot Skipped", "Staff members are never punished"),
      sections,
      { breadcrumbs, footer },
    );
  }

  if (alert.outcome === "failed") {
    return makeErrorCard(
      mergedTitle("🍯 Honeypot Triggered", "The action failed"),
      sections,
      { breadcrumbs, footer },
    );
  }

  const subtitle = alert.webhook
    ? "A webhook posted in a trap channel"
    : "A message was caught in a trap channel";
  return makeWarningCard(
    mergedTitle("🍯 Honeypot Triggered", subtitle),
    sections,
    { breadcrumbs, footer },
  );
}

export function directMessageCard(input: DirectMessageInput): CardReply {
  const sections: CardSection[] = [
    {
      rows: [
        block(
          "### **What happened**",
          `**__Server__**: ${input.guildName}`,
          `**__Channel__**: #${input.channelName}`,
          `**__Action__**: ${actionDescription(input.action, input.timeoutMinutes)}`,
        ),
      ],
    },
    {
      rows: [
        block(
          "### **What now**",
          "**__If this was you__**: Contact the server staff if you think this was a mistake.",
          "**__If this wasn't you__**: Your account may be compromised. Change your password, enable two-factor authentication, and scan your device.",
        ),
      ],
    },
  ];

  return makeWarningCard(
    mergedTitle("🍯 Honeypot Triggered", "You posted in a decoy channel"),
    sections,
    {
      footer: input.messageUrl
        ? `[Jump to message](${input.messageUrl})`
        : "Sent automatically by the server's honeypot.",
    },
  );
}

export function staffWarningCard(input: StaffWarningInput): CardReply {
  return makeWarningCard(
    mergedTitle("🍯 Honeypot Channel", "Please do not post here"),
    [
      {
        rows: [
          block(
            "### **What happened**",
            `**__Server__**: ${input.guildName}`,
            `**__Channel__**: #${input.channelName}`,
            `**__Message__**: ${input.messageStatus}`,
          ),
        ],
      },
      {
        rows: [
          block(
            "### **What now**",
            "This channel is a honeypot trap, so staff messages are removed too.",
            "Staff are never punished. Use a normal channel if you need the team.",
          ),
        ],
      },
    ],
    {
      footer: input.messageUrl
        ? `[Jump to message](${input.messageUrl})`
        : "Sent automatically by the server's honeypot.",
    },
  );
}

export function testCard(config: HoneypotConfig): CardReply {
  return makeInfoCard(
    mergedTitle("🍯 Honeypot Test Alert", "This is not a real catch"),
    [
      {
        rows: [
          block(
            "### **Status**",
            "**__Alert channel__**: Working",
            `**__Action__**: ${ActionLabels[config.action]}`,
            `**__Trap channels__**: ${channelList(config.channelIds)}`,
          ),
        ],
      },
    ],
    {
      breadcrumbs: ["Honeypot", "Test alert"],
      footer: "Sent by /honeypot test.",
    },
  );
}
