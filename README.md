# Lumi Addons

First-party addons for [Lumi v2](https://github.com/lumi-devs/Lumi). Each top-level directory is an independent module loaded by Lumi at runtime.

## Install in Discord

1. Run `/lumi` → **Add-ons** → **Repositories** → **Add Repository** and paste:
   ```
   https://github.com/lumi-devs/lumi-addons
   ```
2. Open the repository and install any addon by name.

Installed addons live under `/lumi` → **Add-ons**, where you can toggle, configure, update, or pin them.

## Addons

| Addon | Category | Description |
| :--- | :--- | :--- |
| `activity-roles` | Roles | Grants roles based on a member's Discord activity or custom status. |
| `booster-roles` | Roles | Personal custom roles for server boosters, with sharing and grace-period cleanup. |
| `confessions` | Community | Anonymous confessions with threaded replies, cooldowns, and hash-based bans. |
| `dragme` | Voice | Request to be dragged into a voice channel, approved by someone inside. |
| `economy-games` | Economy | Blackjack, roulette, crime, work grinds, and a role shop. |
| `multi-lounge` | Voice | Auto-scaling voice lounges that clone when full and clean up when empty. |
| `promoter` | Roles | Auto-role for members promoting the server in their status or server tag. |
| `rolementions` | Moderation | Role mention analytics and automatic mention blocking for protected roles. |
| `status` | Utility | Owner-managed rotating bot presence. |
| `thread-cleaner` | Moderation | Archives or locks inactive threads automatically. |
| `utility` | Utility | Emoji stealing and text translation. |

## Local Development

You need [Nix](https://nixos.org/) and a local Lumi v2 checkout on `v2/develop` at `../lumi-v2` (or set `LUMI_PATH`).

```bash
# 1. Install Lumi v2 dependencies
(cd ../lumi-v2 && nix develop --command sh -c 'bun install && bun run db:generate')

# 2. Link .lumi and node_modules to your Lumi v2 checkout
nix develop --command bun run setup

# 3. Run checks
nix develop --command bun run validate
nix develop --command bun run typecheck
nix develop --command bun run lint
nix develop --command bun test
```

To test addons against a running local Lumi v2 instance, copy them into Lumi's `data/addons`:

```bash
nix develop --command bun run link
```

## Add-on API v3

Add-ons target `apiVersion: 3`. The bot refuses a version 2 manifest.

- `@lumi/addon-kit` is the SDK: `defineAddon`, `defineConfig`, `hasPermit`, `deleteGuildUserData`, `deleteUserData`.
- Durable state lives in `services.data` (`guild`, `member`, `user`, `channel`, `role`, `global`, `custom` scopes).
- `services.cache` is a namespaced L1+L2 cache.
- Add-ons never receive `services.db`; the repository layer is stripped at runtime.
- UI is Components V2 through `@lumi/ui` builders.

## Contributing

1. Scaffold a new addon:
   ```bash
   nix develop --command bun run create <addon-name> --category <Category>
   ```
2. Keep each addon flat and self-contained:
   - `manifest.json` `name` must match the directory name.
   - No cross-addon imports.
   - Build all UI with `@lumi/ui` Components V2 (no `EmbedBuilder`).
3. Run `validate`, `typecheck`, `lint`, and `test` before opening a PR.

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md) for the full module rules.

## License

AGPL-3.0-only.
