# Lumi Addons

First-party addons for [Lumi v2](https://github.com/lumi-devs/Lumi). Each top-level directory is an independent module that Lumi's downloader installs and hot-loads at runtime.

## Install in Discord

1. Run `/lumi` → **Add-ons** → **Repositories** → **Add Repository** and enter:
   ```
   https://github.com/lumi-devs/lumi-addons
   ```
2. Browse the repository and install any addon by name.

Installed addons appear in the `/lumi` **Add-ons** tab, where you can enable, configure, update, or pin them.

## Addons

| Addon | Category | Description |
| :--- | :--- | :--- |
| `activity-roles` | Roles | Grants roles based on a member's activity or custom status. |
| `booster-roles` | Roles | Gives server boosters a personal, customizable role with sharing. |
| `confessions` | Community | Anonymous confessions with replies, cooldowns, and author bans. |
| `dragme` | Voice | Request to be pulled into a voice channel, approved by someone inside. |
| `economy-games` | Economy | Blackjack, roulette, crime, work/beg/fish/mine, and `/gameshop`. |
| `multi-lounge` | Voice | Auto-scaling temporary voice lounges with contiguous numbering. |
| `promoter` | Roles | Auto-role for members advertising the server in status or server tag. |
| `rolementions` | Moderation | Role mention analytics and timed mention protection. |
| `status` | Utility | Owner-managed rotating bot presence. |
| `thread-cleaner` | Moderation | Archives or locks inactive threads automatically. |
| `utility` | Utility | Emoji stealing and text translation. |

## Local Development

Requires [Nix](https://nixos.org/) (provides Bun 1.4.4+ and Node 24) and a local Lumi v2 checkout on `v2/develop` (expected at `../lumi-v2`, or set `LUMI_PATH`).

```bash
# 1. Install Lumi v2 dependencies in ../lumi-v2
(cd ../lumi-v2 && nix develop --command sh -c 'bun install && bun run db:generate')

# 2. Link this repo to Lumi v2 (.lumi and node_modules symlinks)
nix develop --command bun run setup

# 3. Verify everything
nix develop --command bun run validate
nix develop --command bun run typecheck
nix develop --command bun run lint
nix develop --command bun test
```

To test your local addons inside a running Lumi v2 instance, symlink them into Lumi's `data/addons`:

```bash
nix develop --command bun run link
```

## Contributing

1. Scaffold a new addon (or edit an existing one):
   ```bash
   nix develop --command bun run create <addon-name> --category <Category>
   ```
2. Keep each addon flat and self-contained (`manifest.json` `name` must match the directory name, no cross-addon imports, UI via `@lumi/ui` Components V2 only).
3. Run `validate`, `typecheck`, `lint`, and `test` before opening a PR.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contributor guidelines and [AGENTS.md](./AGENTS.md) for the full module specification.

## License

AGPL-3.0-only.
