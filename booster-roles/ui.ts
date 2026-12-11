import {
  type CardReply,
  type CardSection,
  createActionButton,
  createPaginationRow,
  createStringSelectMenu,
  createUserSelectMenu,
  formatTimestamp,
  makeCard,
  makeInfoCard,
  makeWarningCard,
  type Row,
  row,
  settingsCard,
} from "@lumi/ui";
import {
  ActionRowBuilder,
  ButtonStyle,
  type ModalActionRowComponentBuilder,
  ModalBuilder,
  type Role,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { Config } from "./config.js";
import type { ListedBlacklistRecord, RoleRecord } from "./data.js";
import { Ids } from "./ids.js";
import { colorToHex } from "./validation.js";

export interface SharedRoleView {
  roleId: string;
  ownerId: string;
  name: string;
}

export interface ShareOption {
  label: string;
  value: string;
  description?: string;
}

const BlacklistPageSize = 10;
const AdminListPageSize = 15;
const SharedPageSize = 10;
const RoleIconSize = 128;

function colourLabel(role: Role): string {
  const { primaryColor, secondaryColor, tertiaryColor } = role.colors;
  const stops = [primaryColor, secondaryColor, tertiaryColor].filter(
    (value): value is number => typeof value === "number" && value > 0,
  );
  const hasSecondary = secondaryColor !== null && secondaryColor > 0;
  const hasTertiary = tertiaryColor !== null && tertiaryColor > 0;
  if (stops.length === 0) return "*No colour, using the Discord default*";

  const swatches = stops
    .map((value) => `■ \`${colorToHex(value)}\``)
    .join(" → ");
  const kind = hasTertiary
    ? "holographic"
    : hasSecondary
      ? "gradient"
      : "solid";
  return `${swatches} · __${kind}__`;
}

function memberSummary(
  memberIds: readonly string[],
  limit = 10,
): string {
  if (memberIds.length === 0) return "*Nobody yet*";
  const shown = memberIds
    .slice(0, limit)
    .map((memberId) => `<@${memberId}>`)
    .join(", ");
  const hidden = memberIds.length - limit;
  return hidden > 0 ? `${shown} +${hidden} more` : shown;
}

function numbered(index: number): string {
  return `\`${String(index).padStart(2, "0")}\``;
}

function pageOf(requestedPage: number, totalPages: number): number {
  return Math.min(Math.max(0, Math.trunc(requestedPage) || 0), totalPages - 1);
}

function mergedTitle(title: string, subtitle?: string): string {
  return subtitle ? `${title}\n-# ${subtitle}` : title;
}

function block(...lines: string[]): string {
  return lines.join("\n");
}

export function buildCreatePanel(
  userId: string,
  config: Config,
  hasShared = false,
): CardReply {
  const buttons = [
    createActionButton({
      customId: Ids.create(userId),
      label: "Create My Role",
      style: ButtonStyle.Success,
      emoji: "✨",
    }),
  ];
  if (hasShared) {
    buttons.push(
      createActionButton({
        customId: Ids.shared(userId),
        label: "Shared With Me",
        style: ButtonStyle.Secondary,
        emoji: "📥",
      }),
    );
  }

  const sharing =
    config.maxShares === 0
      ? "Sharing is turned off on this server."
      : `Share it with up to **${config.maxShares}** member(s).`;
  const sections: CardSection[] = [
    {
      rows: [
        block(
          "**What you get**",
          `**__Name__**: Pick your own role name, up to **${config.maxNameLength}** characters.`,
          "**__Colour__**: Any hex colour. Restyle it whenever you like.",
          `**__Sharing__**: ${sharing}`,
        ),
      ],
    },
    {
      rows: [
        block(
          "**Get started**",
          "Create your role below, then use your panel to rename, recolour, share, or delete it.",
        ),
      ],
    },
  ];

  return settingsCard(
    mergedTitle("Your Booster Role", "A custom role, just for you."),
    undefined,
    sections,
    [row(...buttons)],
    {
      accent: "purple",
      breadcrumbs: ["Booster Roles", "Overview"],
      footer: "Thanks for boosting. You keep this role while you continue boosting.",
    },
  );
}

export function buildOwnerPanel(
  record: RoleRecord,
  role: Role,
  config: Config,
): CardReply {
  const graceUntil = record.graceUntil;
  const shareFull =
    config.maxShares === 0 || record.shares.length >= config.maxShares;
  const sections: CardSection[] = [
    {
      rows: [
        block(
          "### **Details**",
          `**__Role__**: <@&${record.roleId}>`,
          `**__Colour__**: ${colourLabel(role)}`,
          `**__Created__**: ${formatTimestamp(new Date(record.createdAt), "R")}`,
        ),
      ],
    },
    {
      rows: [
        block(
          "**Sharing**",
          `**__Members__**: ${memberSummary(record.shares)}`,
          `**__Slots__**: ${
            config.maxShares === 0
              ? "*Sharing disabled*"
              : `**${record.shares.length}** of **${config.maxShares}** used`
          }`,
        ),
      ],
    },
  ];
  if (graceUntil !== null) {
    sections.push({
      rows: [
        block(
          "**Grace period**",
          `**__Ends__**: ${formatTimestamp(new Date(graceUntil), "R")}`,
          "Re-boost or regain a qualifying role before then to keep this role.",
        ),
      ],
    });
  }

  const actions: Row[] = [
    row(
      createActionButton({
        customId: Ids.rename(record.ownerId),
        label: "Rename",
        style: ButtonStyle.Secondary,
        emoji: "✏️",
      }),
      createActionButton({
        customId: Ids.color(record.ownerId),
        label: "Recolour",
        style: ButtonStyle.Secondary,
        emoji: "🎨",
      }),
      createActionButton({
        customId: Ids.manage(record.ownerId),
        label: "Shares",
        style: ButtonStyle.Secondary,
        emoji: "👥",
        disabled: record.shares.length === 0,
      }),
      createActionButton({
        customId: Ids.shared(record.ownerId),
        label: "Shared With Me",
        style: ButtonStyle.Secondary,
        emoji: "📥",
      }),
      createActionButton({
        customId: Ids.delete(record.ownerId),
        label: "Delete",
        style: ButtonStyle.Danger,
        emoji: "🗑️",
      }),
    ),
    row(
      createUserSelectMenu({
        customId: Ids.share(record.ownerId),
        placeholder: shareFull
          ? config.maxShares === 0
            ? "Sharing is disabled"
            : "Share limit reached"
          : "Share with a member…",
        disabled: shareFull,
      }),
    ),
  ];

  return settingsCard(
    mergedTitle("Your Booster Role", "Personalise your reward."),
    undefined,
    sections,
    actions,
    {
      accent: graceUntil !== null ? "warning" : "purple",
      breadcrumbs: ["Booster Roles", "My Role"],
      thumbnailUrl:
        role.iconURL({ extension: "png", size: RoleIconSize }) ?? undefined,
      footer: "Changes apply instantly. Deleted roles can't be restored.",
    },
  );
}

export function buildGraceStartedCard(
  roleName: string,
  graceUntil: number,
): CardReply {
  return makeWarningCard(
    mergedTitle("Grace period started", "You have time to restore your role"),
    [
      {
        rows: [
          block(
            "### **Details**",
            `**__Role__**: ${roleName}`,
            `**__Ends__**: ${formatTimestamp(new Date(graceUntil), "R")}`,
          ),
        ],
      },
      {
        rows: [
          block(
            "### **What now**",
            "Re-boost the server or regain a qualifying role before then. If you don't, the role will be deleted automatically.",
          ),
        ],
      },
    ],
    {
      breadcrumbs: ["Booster Roles", "Grace period"],
      footer: "Run /boosterrole panel to see your role.",
    },
  );
}

export function buildGraceNoticeCard(
  ownerId: string,
  roleName: string,
  graceUntil: number,
): CardReply {
  return makeWarningCard(
    mergedTitle("Booster role grace period", "Your custom role is waiting"),
    [
      {
        rows: [
          block(
            "### **Details**",
            `**__Owner__**: <@${ownerId}>`,
            `**__Role__**: ${roleName}`,
            `**__Ends__**: ${formatTimestamp(new Date(graceUntil), "R")}`,
          ),
        ],
      },
      {
        rows: [
          block(
            "### **What now**",
            "Re-boost the server or regain a qualifying role before then. If you don't, the role will be deleted automatically.",
          ),
        ],
      },
    ],
    {
      breadcrumbs: ["Booster Roles", "Grace period"],
      footer: "Run /boosterrole panel to see your role.",
    },
  );
}

export function buildGraceLogCard(
  ownerId: string,
  roleName: string,
  graceUntil: number,
  dmSent: boolean,
): CardReply {
  return makeInfoCard(
    mergedTitle("Booster Role Grace Started", "The owner lost eligibility"),
    [
      {
        rows: [
          block(
            "### **Details**",
            `**__Owner__**: <@${ownerId}>`,
            `**__Role__**: ${roleName}`,
            `**__Ends__**: ${formatTimestamp(new Date(graceUntil), "R")}`,
            `**__DM__**: ${dmSent ? "Sent" : "Blocked"}`,
          ),
        ],
      },
    ],
    {
      breadcrumbs: ["Booster Roles", "Admin", "Grace"],
      footer: "The role is deleted automatically when the grace period ends.",
    },
  );
}

export function buildRoleRemovalCard(
  ownerId: string,
  roleName: string,
  reason: string,
): CardReply {
  return makeInfoCard(
    mergedTitle("Booster Role Removed", "The custom role was deleted"),
    [
      {
        rows: [
          block(
            "### **Details**",
            `**__Owner__**: <@${ownerId}>`,
            `**__Role__**: ${roleName}`,
            `**__Reason__**: ${reason}`,
          ),
        ],
      },
    ],
    {
      breadcrumbs: ["Booster Roles", "Admin", "Removed"],
      footer: "The role and its shares were cleaned up automatically.",
    },
  );
}

export function buildSharedPanel(
  userId: string,
  views: SharedRoleView[],
  showBack = false,
  requestedPage = 0,
): CardReply {
  const totalPages = Math.max(1, Math.ceil(views.length / SharedPageSize));
  const page = pageOf(requestedPage, totalPages);
  const pageViews = views.slice(
    page * SharedPageSize,
    (page + 1) * SharedPageSize,
  );
  const lines = pageViews.map(
    (view, index) =>
      `${numbered(page * SharedPageSize + index + 1)} <@&${view.roleId}> · from <@${view.ownerId}>`,
  );

  const actionRows: Row[] = [];
  if (totalPages > 1) {
    actionRows.push(
      createPaginationRow({
        customIdPrefix: Ids.sharedPage(userId),
        currentPage: page,
        totalPages,
      }),
    );
  }
  actionRows.push(
    row(
      createStringSelectMenu({
        customId: Ids.renounce(userId),
        placeholder: "Renounce a shared role…",
        options: pageViews.map((view) => ({
          label: view.name,
          value: view.roleId,
          description: `Owner ${view.ownerId}`,
        })),
      }),
    ),
  );
  if (showBack) {
    actionRows.push(
      row(
        createActionButton({
          customId: Ids.panel(userId),
          label: "← Back",
          style: ButtonStyle.Secondary,
        }),
      ),
    );
  }

  return makeCard(
    "purple",
    mergedTitle("Shared Booster Roles", "Roles other members have lent you"),
    [
      {
        rows: [block("### **Shared with you**", lines.join("\n"))],
      },
    ],
    {
      breadcrumbs: ["Booster Roles", "Shared"],
      footer: `Renouncing removes the role from you only. ${views.length} role(s) total.`,
      actionRows,
      separatorAboveActionRows: true,
    },
  );
}

export function buildManageSharesPanel(
  userId: string,
  options: ShareOption[],
): CardReply {
  const selectRow = row(
    createStringSelectMenu({
      customId: Ids.unshare(userId),
      placeholder: "Pick a member to remove",
      options: options.slice(0, 25),
    }),
  );
  const backRow = row(
    createActionButton({
      customId: Ids.panel(userId),
      label: "← Back",
      style: ButtonStyle.Secondary,
    }),
  );
  const members =
    options.length === 0
      ? "*Nobody has your role right now*"
      : options.map((option) => `• ${option.label}`).join("\n");

  return settingsCard(
    mergedTitle("Manage Shares", "Take your role back from a member."),
    undefined,
    [
      {
        rows: [block("### **Current shares**", members)],
      },
      {
        rows: [
          block(
            "**Remove a share**",
            "Pick a member below. They lose the role immediately.",
          ),
        ],
      },
    ],
    [selectRow, backRow],
    {
      accent: "muted",
      breadcrumbs: ["Booster Roles", "My Role", "Shares"],
      footer: "Unsharing only removes the role from that member.",
    },
  );
}

export function buildDeleteConfirmPanel(
  userId: string,
  role: Role,
  shareCount = 0,
): CardReply {
  const actionRow = row(
    createActionButton({
      customId: Ids.deleteConfirm(userId),
      label: "Delete Permanently",
      style: ButtonStyle.Danger,
      emoji: "🗑️",
    }),
    createActionButton({
      customId: Ids.deleteCancel(userId),
      label: "Cancel",
      style: ButtonStyle.Secondary,
    }),
  );
  const holders =
    shareCount > 0
      ? `You and **${shareCount}** shared member(s)`
      : "Only you";

  return makeWarningCard(
    mergedTitle("Delete Your Booster Role", "This action is permanent"),
    [
      {
        rows: [
          block(
            "### **Details**",
            `**__Role__**: <@&${role.id}>`,
            `**__Holders__**: ${holders}`,
          ),
        ],
      },
      { rows: ["This removes the role for everyone and can't be undone."] },
    ],
    {
      breadcrumbs: ["Booster Roles", "My Role", "Delete"],
      actionRows: [actionRow],
      separatorAboveActionRows: true,
      footer: "You can create a new role later while you still qualify.",
    },
  );
}

export function buildBlacklistPageCard(
  records: ListedBlacklistRecord[],
  requestedPage: number,
  adminId: string,
): CardReply {
  const breadcrumbs = ["Booster Roles", "Admin", "Blacklist"];
  if (records.length === 0) {
    return makeInfoCard(
      mergedTitle("Blacklist", "No blocked members"),
      [
        {
          rows: [
            block(
              "### **Status**",
              "Nobody is blocked from custom roles.",
            ),
          ],
        },
      ],
      {
        breadcrumbs,
        footer: "Use /boosterrole admin blacklist-add to block a member.",
      },
    );
  }

  const totalPages = Math.max(1, Math.ceil(records.length / BlacklistPageSize));
  const page = pageOf(requestedPage, totalPages);
  const lines = records
    .slice(page * BlacklistPageSize, (page + 1) * BlacklistPageSize)
    .map(({ userId, record }, index) => {
      const reason = record.reason
        ? `\n-# ${record.reason.slice(0, 200)}`
        : "";
      return `${numbered(page * BlacklistPageSize + index + 1)} <@${userId}> · ${formatTimestamp(new Date(record.at), "R")} · by <@${record.by}>${reason}`;
    });

  const actionRows =
    totalPages > 1
      ? [
          createPaginationRow({
            customIdPrefix: Ids.adminBlacklistPage(adminId),
            currentPage: page,
            totalPages,
          }),
        ]
      : [];

  return makeCard(
    "warning",
    mergedTitle("Blacklist", "Members barred from custom roles"),
    [
      {
        rows: [block("### **Blocked members**", lines.join("\n"))],
      },
    ],
    {
      breadcrumbs,
      footer: `${records.length} blocked member(s)`,
      actionRows,
      separatorAboveActionRows: actionRows.length > 0,
    },
  );
}

export function buildAdminListPageCard(
  records: RoleRecord[],
  requestedPage: number,
  adminId: string,
): CardReply {
  const breadcrumbs = ["Booster Roles", "Admin", "Roles"];
  if (records.length === 0) {
    return makeInfoCard(
      mergedTitle("Custom Roles", "Nothing to show"),
      [
        {
          rows: [
            block(
              "### **Status**",
              "No custom roles have been created yet.",
            ),
          ],
        },
      ],
      {
        breadcrumbs,
        footer: "Members create roles from /boosterrole panel.",
      },
    );
  }

  const totalPages = Math.max(1, Math.ceil(records.length / AdminListPageSize));
  const page = pageOf(requestedPage, totalPages);
  const lines = records
    .slice(page * AdminListPageSize, (page + 1) * AdminListPageSize)
    .map((role, index) => {
      const shares =
        role.shares.length > 0 ? ` · +${role.shares.length} shared` : "";
      return `${numbered(page * AdminListPageSize + index + 1)} <@&${role.roleId}> · <@${role.ownerId}>${shares}`;
    });

  const actionRows =
    totalPages > 1
      ? [
          createPaginationRow({
            customIdPrefix: Ids.adminListPage(adminId),
            currentPage: page,
            totalPages,
          }),
        ]
      : [];

  return makeCard(
    "purple",
    mergedTitle("Custom Roles", "Every member-owned role in this server"),
    [
      {
        rows: [block("### **All booster roles**", lines.join("\n"))],
      },
    ],
    {
      breadcrumbs,
      footer: `${records.length} custom role(s)`,
      actionRows,
      separatorAboveActionRows: actionRows.length > 0,
    },
  );
}

export interface BoosterRoleStats {
  readonly roles: number;
  readonly shares: number;
  readonly uniqueShares: number;
  readonly grace: number;
  readonly expired: number;
  readonly blacklisted: number;
}

export function buildRoleInfoCard(
  record: RoleRecord,
  role: Role | null,
): CardReply {
  const graceUntil = record.graceUntil;
  const detailLines = [
    "### **Details**",
    `**__Role__**: <@&${record.roleId}>`,
    `**__Owner__**: <@${record.ownerId}>`,
    ...(role ? [`**__Colour__**: ${colourLabel(role)}`] : []),
    `**__Created__**: ${formatTimestamp(new Date(record.createdAt), "R")}`,
  ];
  const sections: CardSection[] = [
    {
      rows: [block(...detailLines)],
    },
    {
      rows: [
        block(
          "**Sharing**",
          `**__Members__**: ${memberSummary(record.shares)}`,
          `**__Slots__**: ${record.shares.length} member(s)`,
        ),
      ],
    },
  ];
  if (graceUntil !== null) {
    sections.push({
      rows: [
        block(
          "**Grace period**",
          `**__Ends__**: ${formatTimestamp(new Date(graceUntil), "R")}`,
          "The role is deleted when the grace period expires.",
        ),
      ],
    });
  }

  return settingsCard(
    mergedTitle("Custom Role", "Administrator view"),
    undefined,
    sections,
    [],
    {
      accent: role ? (graceUntil !== null ? "warning" : "purple") : "danger",
      breadcrumbs: ["Booster Roles", "Admin", "Role"],
      footer: role
        ? `Owned by <@${record.ownerId}>.`
        : "The Discord role is missing. The next sweep removes this record.",
    },
  );
}

export function buildStatsCard(stats: BoosterRoleStats): CardReply {
  return settingsCard(
    mergedTitle("Booster Roles", "Live overview"),
    undefined,
    [
      {
        rows: [
          block(
            "### **Inventory**",
            `**__Custom roles__**: ${stats.roles}`,
            `**__Active shares__**: ${stats.shares} across ${stats.uniqueShares} member(s)`,
          ),
        ],
      },
      {
        rows: [
          block(
            "**Lifecycle**",
            `**__In grace period__**: ${stats.grace}`,
            `**__Grace expired__**: ${stats.expired}`,
          ),
        ],
      },
      {
        rows: [
          block(
            "**Safety**",
            `**__Blacklisted__**: ${stats.blacklisted}`,
          ),
        ],
      },
    ],
    [],
    {
      accent: stats.expired > 0 ? "warning" : "purple",
      breadcrumbs: ["Booster Roles", "Admin", "Stats"],
      footer: "Run /boosterrole admin list for the full role list.",
    },
  );
}

export function buildShowcaseCard(memberId: string, role: Role): CardReply {
  const icon = role.iconURL({ extension: "png", size: 256 });
  const rows = block(
    "### **Details**",
    `**__Member__**: <@${memberId}>`,
    `**__Role__**: <@&${role.id}>`,
    `**__Colour__**: ${colourLabel(role)}`,
  );

  return makeCard(
    "purple",
    mergedTitle("New Booster Role", "Someone unlocked their custom role"),
    [{ rows: [rows] }],
    {
      ...(icon ? { thumbnailUrl: icon } : {}),
      footer: "Boost the server to unlock your own custom role.",
    },
  );
}

export function buildNameModal(
  customId: string,
  title: string,
  maxLength: number,
  current?: string,
): ModalBuilder {
  const limit = Math.max(1, Math.min(100, maxLength));
  const input = new TextInputBuilder()
    .setCustomId("name")
    .setLabel("Role name")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("e.g. Stardust")
    .setMaxLength(limit)
    .setRequired(true);
  if (current) input.setValue(current.slice(0, limit));

  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(input),
    );
}

export interface ColorModalOptions {
  readonly primary?: string | undefined;
  readonly secondary?: string | undefined;
  readonly allowGradient?: boolean | undefined;
}

export function buildColorModal(
  customId: string,
  options: ColorModalOptions = {},
): ModalBuilder {
  const primary = new TextInputBuilder()
    .setCustomId("primary")
    .setLabel("Primary colour")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("#5865F2")
    .setMaxLength(9)
    .setRequired(true);
  if (options.primary) primary.setValue(options.primary.slice(0, 9));

  const rows = [
    new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(primary),
  ];

  if (options.allowGradient) {
    const secondary = new TextInputBuilder()
      .setCustomId("secondary")
      .setLabel("Secondary colour (optional)")
      .setStyle(TextInputStyle.Short)
      .setPlaceholder("Leave blank for a solid colour")
      .setMaxLength(9)
      .setRequired(false);
    if (options.secondary) secondary.setValue(options.secondary.slice(0, 9));
    rows.push(
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        secondary,
      ),
    );
  }

  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle("Recolour Your Role")
    .addComponents(...rows);
}
