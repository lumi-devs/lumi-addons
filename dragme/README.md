# Drag Me

Configure a text channel where members can ping someone whose voice channel they want to join. The mention message is deleted automatically to keep the channel clean, and a drag request card with **Accept**, **Decline**, and **Cancel** buttons is sent directly to the target user's voice channel.

## Compatibility

Requires Lumi with add-on API v3 (`apiVersion: 3`).

## How It Works

1. Join any voice channel.
2. In the configured **Request Channel**, ping/mention the user whose voice channel you want to join.
   - Your mention message is deleted to prevent clutter, and a short auto-deleting confirmation is shown.
3. The bot sends a request card to that user's voice channel.
4. When they click **Accept**, you are moved into their voice channel.
   - If the destination voice channel is locked, the bot grants you temporary **View Channel** + **Connect** access and automatically revokes it when you leave the channel.
   - **Decline** closes the request (only the pinged user can accept or decline).
   - **Cancel** lets the requester withdraw the request.
   - Unanswered requests expire automatically after the configured timeout.

## Setup

Configure the module from the server dashboard or module settings:

| Field | Type | Description |
| --- | --- | --- |
| Request Channel | Text channel | Where users ping someone to request joining their voice channel. Required. |
| Request Timeout | Number | Minutes before an unanswered request expires. Default `10`, range `1`–`60`. |
| Blacklisted Roles | Roles | Members with any of these roles cannot send drag requests. Default none. |

## Permissions

The bot needs these permissions in the **request channel**:

- View Channel
- Send Messages
- Manage Messages (to delete mention messages and keep the channel clean)

The bot needs these permissions in each **destination voice channel**:

- View Channel
- Send Messages
- Connect
- Move Members
- Manage Permissions / Manage Roles (optional, required to grant temporary access to locked voice channels)

Members do not need a special permission to send requests; role blacklists can restrict access.

## Intents

No privileged intents are required. Voice state data comes from the standard `GuildVoiceStates` gateway intent and mentions come from `GuildMessages`.

## Privacy

Pending requests and temporary voice access records are stored in module data and contain the requester ID, target user ID, destination channel ID, request card location, and expiry time. Records are deleted when a request is accepted, declined, cancelled, or swept after expiry, and temporary access records are removed when the user leaves the voice channel. Deleting a user's data removes all of their records.
