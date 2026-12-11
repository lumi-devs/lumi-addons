# Honeypot

Catch compromised accounts and spam bots with decoy channels. Anything a non-exempt human posts in a trap channel is treated as a compromise: the message is deleted, the member is optionally punished, evidence is forwarded, and the catch is logged as an alert and a moderation case.

## Compatibility

Requires Lumi with add-on API v3 (`apiVersion: 3`).

## How it works

- Every real member message in a configured trap channel is checked. Threads created under a trap channel are covered too.
- The bait message is required. It is posted in every trap channel, updated when you edit the configured text, and reposted if someone deletes it. Use `{count}` anywhere in the text for a live catch counter.
- Normal bot messages and system messages are ignored. Webhook posts are treated as suspicious: the message is deleted without a member punishment.
- Staff are never punished. The server owner, bots, members with an exempt role, and members with **Administrator**, **Manage Server**, **Ban Members**, **Kick Members**, **Moderate Members**, or **Manage Messages** are skipped. A staff catch still sends an alert so a compromised moderator account is visible.
- Replies in a thread owned by someone else are ignored, because a shared thread link means the poster never saw the warning. The thread starter is still caught when they create the thread.
- Dry run is on by default. Catches are logged and counted, but nothing is deleted, no DM is sent, and nobody is punished.
- In live mode the configured action runs: `delete`, `softban`, `timeout`, `kick`, or `ban`. Softban is the default: the member is banned to remove their recent messages, then unbanned so they can rejoin after securing their account.
- Before a punishment the member receives a DM explaining what happened and how to secure their account. Closed DMs are skipped silently.
- The triggering message is forwarded to the alert channel before it is deleted, so attachments and embeds survive as evidence.
- `purgeMinutes` controls how far back a member's messages are removed. Softban and ban pass that window to Discord's ban endpoint (7 days maximum). Timeout and kick sweep readable channels for the same window, 500 messages per channel.
- Punishments are rate-limited per member to avoid duplicate actions from message bursts.
- Every catch creates a moderation case through the module modlog service, which also posts the configured modlog card.
- A deleted trap or alert channel is pruned from the config automatically, along with its bait record.
- Alerts go to the configured alert channel. Use `/honeypot test` to verify the channel works.

## Setup

Configure through `/lumi` → **Modules** → **Honeypot**.

| Field | Default | Meaning |
|---|---|---|
| Trap channels | none | Decoy channels that catch offenders. |
| Alert channel | none | Where catch alerts are posted and forwarded evidence goes. |
| Bait message | Honeypot warning | Required. Posted in every trap channel, reposted if deleted. `{count}` is replaced with the catch total. |
| Action | softban | `delete`, `softban`, `timeout`, `kick`, or `ban`. |
| Timeout duration | 60 | Minutes, up to 40,320 (28 days). Used by `timeout`. |
| Purge recent messages | 60 | Minutes of the member's history to remove. `0` disables purging. |
| Delete trap message | on | Remove the triggering message. |
| Dry run | on | Log catches without deleting, DMing, or punishing. |
| DM the member | on | Explain the catch in a direct message before the punishment. |
| Forward the message | on | Forward the triggering message to the alert channel before deletion. |
| Exempt roles | none | Members with these roles are ignored. |
| Include message content | on | Add a short, sanitized preview to alerts. |

The bot needs **View Channel**, **Read Message History**, **Send Messages**, and **Manage Messages** in trap channels. Purging also needs those permissions in every channel it scans. Punishments need **Moderate Members** (timeout), **Kick Members**, or **Ban Members** (softban and ban); the bot's highest role must also be above the target's highest role.

Start with dry run on, pick trap channels, adjust the bait message, and run `/honeypot test`. When the alerts look right, turn dry run off. Bait is placed when the bot starts and re-checked every 10 minutes; a deleted bait is reposted immediately.

## Commands

- `/honeypot status` - show the trap channels, policy, catch counters, and the most recent catch.
- `/honeypot test` - send a test alert to the alert channel.

Trap channels are managed in the module config, not with slash commands. Both commands are administrator-only: the slash commands default to **Administrator** and the dispatcher enforces `requiresAdmin`. Responses are ephemeral.

## Permissions and intents

- The module relies on the **Message Content** intent to inspect trap messages and build previews.
- The **Guild Members** intent is needed to resolve members, DM them, and apply punishments.
- Thread catches rely on the **Guild Messages** intent.

## Privacy

Stored per guild under the guild scope:

- Catch counters: total catches, deletions, softbans, timeouts, kicks, bans, failures, ignored staff catches, and dry-run catches.
- The most recent catch: user ID, channel ID, trap channel ID, action, outcome, and timestamp, kept for 30 days. The module's data lifecycle hooks export and delete this record for a member.
- The bait message ID per trap channel, so a deleted bait can be reposted.

Message content is not stored. When content previews are enabled it is sanitized, truncated, and only included in the alert card.
