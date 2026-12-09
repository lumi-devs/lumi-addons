import {
  type CardReply,
  createPaginationRow,
  formatPageFooter,
  makeInfoCard,
  type Row,
  row,
} from "@lumi/ui";
import { type Config, type LoungeStats, ModuleName } from "./data.js";
import type { BaseOccupancy } from "./lounge.js";

const GroupsPerPage = 5;

function groupBlock(group: BaseOccupancy): string {
  const heading = group.baseExists
    ? `**<#${group.baseId}>** — ${group.baseCount} in base`
    : `**<#${group.baseId}>** — *base channel missing*`;
  const lines = [heading];
  for (const extra of group.extras) {
    lines.push(`> <#${extra.channelId}> · \`#${extra.number}\` — ${extra.count}`);
  }
  if (group.extras.length === 0) {
    lines.push("> *No managed extras.*");
  }
  return lines.join("\n");
}

export function statsCard(
  config: Config,
  groups: readonly BaseOccupancy[],
  stats: LoungeStats,
  userId = "0",
  page = 0,
): CardReply {
  const totalPages = Math.max(1, Math.ceil(groups.length / GroupsPerPage));
  const safePage = Math.min(Math.max(0, Math.trunc(page) || 0), totalPages - 1);
  const slice = groups.slice(
    safePage * GroupsPerPage,
    (safePage + 1) * GroupsPerPage,
  );

  const body: string[] = [
    `Busy at **${config.busyThreshold}** users · up to **${config.maxExtras}** extras per base · **${config.creationCooldownSeconds}s** creation cooldown`,
  ];

  if (groups.length === 0) {
    body.push("*No base lounges configured.*");
  } else {
    for (const group of slice) {
      body.push(groupBlock(group));
    }
  }

  body.push(
    `-# Created **${stats.creations}** · Removed **${stats.deletions}** · Peak **${stats.peakUsers}** concurrent`,
  );

  const actionRows: Row[] = [];
  if (totalPages > 1) {
    const pagination = createPaginationRow({
      customIdPrefix: `${ModuleName}:stats:${userId}`,
      currentPage: safePage,
      totalPages,
    });
    actionRows.push(row(...pagination.components));
  }

  return makeInfoCard("Multi Lounge", body, {
    ...(totalPages > 1
      ? {
          footer: formatPageFooter(
            safePage,
            totalPages,
            `${groups.length} base lounges`,
          ),
        }
      : {}),
    ...(actionRows.length > 0 ? { actionRows } : {}),
  });
}
