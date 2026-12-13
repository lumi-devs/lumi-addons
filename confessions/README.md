# Confessions

Anonymous confessions for your server. Members run `/confess`, fill in a modal
with an optional title, and the bot posts their message as a card with no author
name. Other members can reply anonymously in a per-confession thread or in the
main channel, including replying to replies.

## Compatibility

Requires Lumi with add-on API v3 (`apiVersion: 3`).

## Anonymity model

Each server gets one random 32-byte salt, stored in the module's durable data.
Public-facing identity is never stored: confession and reply cards carry no
author name, and the author hash saved for moderation is a keyed HMAC:

```
HMAC-SHA256(pepper, salt + ":" + userId)
```

The `pepper` is derived from `CONFESSIONS_PEPPER` (or `BOT_TOKEN` if
`CONFESSIONS_PEPPER` is unset), which lives only in the bot's runtime
environment—never in the database. Even if someone obtains the database (both
the server `salt` and `authorHash`) alongside a list of Discord user IDs, they
cannot recompute or verify who authored a confession or reply without the
runtime secret.

That irreversible hash exists solely so moderators can ban or unban the author
of a confession or reply, mark replies by the original poster (**OP**), and
key cooldowns and DM opt-outs. It is shown in Moderation Log and Report Log
cards, never in public channels.

**No raw user IDs are stored anywhere** in durable data or cache:

- **Reply DM notifications** use an AES-256-GCM encrypted `replyToken` (keyed
  from the same runtime secret), stored on the confession or reply only when
  **Reply DM Notifications** is enabled and the author has not opted out.
- **Reply DM opt-outs** (`dmopt:<hash>`), **bans** (`ban:<hash>`), and
  **cooldowns** are all keyed by `authorHash`, never by raw user ID.

> **Tip:** Set `CONFESSIONS_PEPPER` to a dedicated persistent 32+ byte secret in
> your Lumi `.env` so rotating `BOT_TOKEN` does not invalidate existing author
> hashes, bans, OP checks, or reply tokens.

## How it works

- `/confess` opens an anonymous confession modal with an optional **Title**
  (100 characters) and the confession text. The newest confession card also
  carries a **Make a Confession** button, which moves along as new confessions
  post.
- The confession posts with the title as its heading, or **Confession #N** when
  no title is given. The footer always shows the confession number.
- With **Auto-Thread** enabled, a thread named `Confession #N` opens under the
  card. Replies post there. If the thread is unavailable, replies fall back to
  the confession channel.
- Reply cards show a quote of the parent when replying to a reply and use
  Discord's native reply reference. Backend reply records are keyed directly by
  Discord message ID (`r:<number>:<messageId>`) with no tree numbering.
- A reply author who is the confession's own author is marked with a **👑 OP**
  footer and a gold side panel.
- Each confession card and each reply card has a **Reply** button. Replying to a
  reply targets that reply's author (native message reference plus a quote), not
  the root confession.
- Each card also has a **Report** button when a Report Log Channel is configured.
  Reporting sends a report card to that channel with the reporter, author hash,
  confession reference, content, jump link, and **Ban Author** / **Delete**
  moderation buttons. Each message can only be reported once.
- Moderator Audit cards posted to the Moderation Log include **Ban Author** (which
  toggles to **Unban Author**) and **Delete Confession** / **Delete Reply**
  buttons gated by the `mod.confessions` permit.
- When **Reply DM Notifications** is enabled, the parent author gets a DM with a
  jump link. The DM includes a **Stop these DMs** button; the preference is per
  server and reversible.
- The per-author cooldown throttles new confessions, not replies. The cooldown
  is claimed atomically before posting and released if posting or saving fails,
  so concurrent submissions cannot both succeed.
- A banned author cannot submit confessions or anonymous replies until a
  moderator unbans them.

## Setup

Configure the addon in `/lumi` -> **Modules** -> **Confessions**.

| Field | Default | Meaning |
|---|---|---|
| Confession Channel | - | Where confessions are posted. **Required.** |
| Moderation Log | - | Optional channel for moderation audits and actions. |
| Report Log Channel | - | Optional channel that receives user-submitted reports. The Report button only appears when this is set. |
| Report Ping Role | - | Optional role shown (without pinging) in report messages. |
| Auto-Thread | on | Open a reply thread under each confession. |
| Allow Image Uploads | on | Allow an optional image upload on confessions and replies. |
| Reply DM Notifications | on | DM the parent author when someone replies to them. |
| Cooldown (minutes) | 5 | Minimum gap between confessions from one author. `0` disables it. |

The bot needs **View Channel**, **Send Messages**, and **Embed Links** in the
confession channel. Uploaded images are rendered straight from Discord's
attachment URL, so the bot never re-uploads them. Reports need **Send Messages**
and **Embed Links** in the configured report log channel, and moderator audits
need the same in the moderation log channel. For auto-threads it also needs
**Create Public Threads** and **Send Messages in Threads**. Deleting confessions
uses **Manage Messages**, and removing their threads uses **Manage Threads**. No
privileged gateway intents are required.

## Commands & Permits

| Command | Permit | Description |
|---|---|---|
| `/confess` | Everyone | Open the anonymous confession modal. |
| `/confessions ban <number>` | `mod.confessions` | Ban the anonymous author of a confession. |
| `/confessions unban [number] [hash]` | `mod.confessions` | Lift that author's ban by confession number or 64-character author hash. |
| `/confessions delete <number>` | `mod.confessions` | Delete the confession, its thread, and stored reply records where possible. |
| `/confessions list` | `mod.confessions` | Paginated list of recent confession numbers with jump links. |

Moderation never reveals an author publicly. The Moderation Log and Report Log
cards include **Ban Author** / **Unban Author** and **Delete** buttons gated by
`mod.confessions` (also satisfied by `mod.*`). Deleting a confession does not
clear a ban.

## Data and erasure

Stored per server:

- the random salt and confession counter;
- per confession: number, title, text, image URL, channel/message/thread IDs,
  the keyed `authorHash`, and an optional AES-256-GCM encrypted `replyToken`
  (omitted when reply DMs are disabled or the author opted out);
- per reply: Discord `messageId`, confession number, `parentMessageId`,
  channel ID, text, image URL, `isOp`, timestamp, the keyed `authorHash`, and
  an optional encrypted `replyToken`;
- per-user DM opt-out markers keyed by `authorHash` (`dmopt:<hash>`);
- ban records keyed by `authorHash` (`ban:<hash>`);
- per confession and per reply report markers holding only a timestamp.

Deleting a confession removes its metadata, number index, reply records, reply
report markers, and its message and thread on a best-effort basis.

### GDPR limits

Because identity is one-way keyed-hashed and confessions are keyed by message
ID, it is not possible to look up a user's confessions from their user ID.
`deleteUserData` computes the user's `authorHash` with the server's existing
salt and runtime pepper, deletes that hash's ban record, cooldown entry, and
DM opt-out marker, and clears any encrypted `replyToken`s on confessions or
replies matching that `authorHash`. It cannot and does not remove the
confessions themselves. This limitation is intentional: keeping no reversible
link on hosted content (once `replyToken`s are cleared) is what makes the
anonymity meaningful. `exportUserData` reports whether that user's hash is
currently banned or on cooldown, never the hash itself.
