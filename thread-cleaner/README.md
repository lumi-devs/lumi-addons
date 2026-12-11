# Thread Cleaner

Clears thread members, then archives or locks threads after a configurable period of inactivity.

## Compatibility

Requires Lumi with add-on API v3 (`apiVersion: 3`).

## How it works

When a thread is created under an enabled parent channel, Thread Cleaner records its cleanup deadline. Every message posted in a tracked thread pushes that deadline back, at most once per 60 seconds per thread. Every five minutes a sweep removes the thread's human members, then archives it, or locks it before archiving when the configured action is `lock`. Bots and Thread Cleaner itself stay as members.

Active threads without a record are adopted automatically from their latest message, both on startup and hourly. This covers threads created while the bot was offline, so an old thread cannot sit outside cleanup forever.

Discord applies a shared sublimit to thread-member changes: roughly one operation per second, on top of a short burst. Removals go through a process-wide pacer so the add-on stays under that limit instead of collecting 429s and waiting out their retry delays. A channel with many members therefore takes about a second per member to clear.

Each sweep processes every enabled guild and caps work per guild, so a busy server cannot crowd out cleanup in other servers. Tracking records are read in keyset pages, so guilds with more records than one page are fully scanned instead of only seeing the first page. Processed threads are removed from tracking immediately, so a thread is only cleaned up once. If a thread is deleted manually, its tracking record is removed. Missing threads and unknown-channel API errors are treated as stale and their records are discarded.

## `/sweep`

`/sweep` removes every human member from each active thread under the channel it is run in, then archives the threads (locking first when the configured action is `lock`). It also works when run inside a thread, using that thread's parent channel. Bots are kept, and the summary reports removed members, kept bots, archived threads, and failures. The ephemeral reply updates every couple of seconds with a progress bar, the thread count, and the thread currently being cleaned.

The command is hidden from members who cannot manage messages: it sets `Manage Messages` as the default permission and enforces the same permission at runtime. The bot needs **Manage Threads**.

## Configuration

| Field | Default | Description |
| --- | --- | --- |
| Enabled parent channels | none | Channels whose threads are tracked. Threads under other channels are ignored. |
| Inactivity duration (minutes) | 4320 (3 days) | Minutes without a message before cleanup runs. |
| Cleanup action | `archive` | `archive` archives the thread. `lock` locks the thread, then archives it. |

The inactivity duration is read from the current configuration whenever a message extends a deadline. The cleanup action is captured when the thread is first tracked.

## Permissions and intents

Thread Cleaner needs the **Manage Threads** permission in the enabled parent channels and their threads to remove members and archive threads. It uses the Guilds, GuildMembers, and GuildMessages gateway intents. Message content is never read or stored.

## Privacy

Thread Cleaner stores thread IDs, parent channel IDs, cleanup deadlines, and the chosen cleanup action in a guild-scoped `threads` data scope. It does not store message content, user IDs, or other personal end-user data, so there is no user data export or deletion lifecycle.
