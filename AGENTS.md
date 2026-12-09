# AGENTS.md

Machine-optimized specification for AI agents operating in `lumi-addons` (Lumi v2).

## 1. Repository Layout

- Flat module layout: every addon is a top-level directory `<addon-name>/`. No nesting, no grouping, no supermodules.
- Non-addon root entries: `scripts/`, `node_modules/`, `.lumi/`, dotfiles, root docs.

```
<addon-name>/
  manifest.json      # required: discovery metadata (apiVersion: 3)
  index.ts           # required: default export defineAddon({...})
  commands/          # optional: SlashCommandBuilder + execute()
  listeners/         # optional: defineListener({ event, handler })
  tasks/             # optional: TaskDefinition (5-field cron)
  ui.ts              # optional: @lumi/ui card/view builders
  data.ts            # optional: moduleData + cache accessors
  tests/             # optional: bun:test unit/runtime tests
  README.md          # required: user-facing documentation
```

## 2. Environment & Setup

`bun` and `node` are provided by the Nix devshell. All commands must run via `nix develop --command ...`.

```bash
(cd ../lumi-v2 && nix develop --command sh -c 'bun install && bun run db:generate')
nix develop --command bun run setup   # creates .lumi -> ../lumi-v2 and node_modules -> .lumi/node_modules
```

Override checkout path with `LUMI_PATH=/path/to/lumi-v2`.

## 3. Import Rules (Enforced by `validate`)

- **Allowed bare specifiers:** `@lumi/addon-kit`, `@lumi/addon-kit/*`, `@lumi/module-kit`, `@lumi/module-kit/*`, `@lumi/module-contracts`, `@lumi/module-contracts/*`, `@lumi/ui`, `@lumi/ui/*`, `discord.js`, `zod`, `node:*`, `bun:*`.
- **Relative imports:** MUST end in `.js` and MUST stay inside the addon directory.
- **Forbidden imports:** sibling addons, `#src/*`, `#lib/*`, `lumi`, `@lumi-devs/*`, `@lumi/db`, `@lumi/module-runtime`, Prisma/Redis packages, or any unapproved package.
- **UI:** import components only from `@lumi/ui`. NEVER construct `EmbedBuilder`.

## 4. Manifest Schema (`manifest.json`)

```json
{
  "apiVersion": 3,
  "name": "example",
  "displayName": "Example",
  "emoji": "✨",
  "category": "Utility",
  "description": "One sentence, <= 200 chars.",
  "version": "2.0.0",
  "entry": "index.ts",
  "configKey": "example-config",
  "configFields": [],
  "requirements": [],
  "conflicts": [],
  "endUserDataStatement": "What is stored and why."
}
```

Constraints:
- Required keys: `apiVersion` (`3`), `name`, `displayName`, `emoji`, `description` (<= 200 chars), `version` (semver `x.y.z`), `entry` (existing file), `endUserDataStatement`.
- `name` MUST equal the addon directory name.
- `supermodule` and `submodules` keys are forbidden.
- `configFields[].key` MUST be a string matching a key in the module's zod `config` schema.
- `category` values: `Utility`, `Community`, `Moderation`, `Security`, `Economy`, `Voice`, `Roles`.

## 5. Module Entry (`index.ts`) & `@lumi/addon-kit` Primitives

Default export `defineAddon({...})` from `@lumi/addon-kit`.
Required fields: `name`, `displayName`, `emoji`, `description`, `version`, `config`, `commands`, `listeners`, `tasks`.
Optional fields: `onLoad`, `onUnload`, `dataLifecycle`, `components`, `rpcRoutes`, `permitNodes`, `onReady`, `onCommandError`, `dependencies`, `requirements`, `conflicts`.
`onLoad` returns disposers; it may be omitted when there is nothing to register.

- **Config:**
  - `config` is a zod schema.
  - `const Config = defineConfig({ key: ConfigKey, schema: ConfigSchema })` from `@lumi/addon-kit`.
  - `await Config.get(services, guildId)` returns parsed config, falling back to schema defaults when the stored blob is missing or invalid.
  - `await Config.save(services, guildId, value)` validates before writing.
- **Guards & Permissions:**
  - Guild IDs: `requireGuildId(interaction.guildId)` returns `string | null`; handle `null`. `requireGuild(interaction)` throws.
  - ID validation: `isSnowflake(value)`.
  - Permits: set `requiredPermit` on mod/admin commands; check `hasPermit(services, interaction, node)` from `@lumi/addon-kit` for subcommands/components. NEVER set `defaultMemberPermissions` on builders.
  - Bot permissions: `findMissingPermissions(member, required)` from `@lumi/module-kit`.
  - Role/member hierarchy: `canManageMember(guild, member)` and `canManageRole(guild, role)` return `{ ok, reason? }`; `resolveManageableRole(guild, roleId)` returns the role or a failure.
- **Listeners & Components:**
  - Component/modal routing: one `interactionCreate` listener (or `components`) filtered by customId prefix `${ModuleName}:`.
- **Network & Concurrency:**
  - External images: `safeFetchImage(url, options?)` (SSRF-hardened, DNS-pinned, enforces `image/*`).
  - Bounded fan-out: `mapWithConcurrency(items, limit, fn)`.
  - Discord API errors: `isDiscordErrorCode(error, ...codes)`.
- **Scheduling:**
  - Recurring: `TaskDefinition` with 5-field cron + per-guild state guard.
  - One-shot: `services.scheduler`.
- **Shop perks:**
  - `services.shop.register(perk)` in `onLoad`, then return the disposer. Economy owns price, debit, refund, stock, limits, and the expiry sweep.
  - Import `ShopPerkDefinition`, `ShopPerkPurchase`, and `ShopPerkGrantResult` from `@lumi/addon-kit`.
  - Store delivery state in `services.data` keyed by `purchase.purchaseId`; make `revoke` idempotent and return `{ ok: false, detail }` when delivery fails.
- **Testing (`@lumi/module-kit/testing`):**
  - `createMockModuleServices(overrides?)` for in-memory `ModuleServices` with `data`, `db`, `locks`, and `shop`.

## 6. Data (`services.data`) & Cache (`services.cache`)

All durable state MUST go through `services.data` (Postgres + Redis). There is no `services.db` in an add-on: the repository layer is stripped at runtime. No local files, no `data/` directory, no secrets.

### Scopes and Methods
Scopes: `guild(guildId)`, `member(guildId, userId)`, `user(userId)`, `channel(guildId, channelId)`,
`role(guildId, roleId)`, `global()`, `custom(namespace, ...ids)`.

Each accessor: `get`, `getMany`, `getOrDefault`, `set`, `delete`, `incr`, `incrBounded`, `take`,
`takeIf`, `list`, `clear`, `withLock`.

Rules:
- Expiring state: pass `{ ttlMs }` to `set`, `incr`, or `incrBounded` instead of manual timestamp expiry.
- Atomic reads/counters: `getMany` for batched keys, `incr` / `incrBounded` for counters, `take` for atomic read-and-delete, `takeIf(predicate)` for conditional atomic claims.
- Collections: use `list({ prefix, limit })` with bounded pagination; it returns `{ rows, hasMore }`, not an array.
- There is no cross-guild list. Iterate `client.guilds.cache` and read each guild's scope.
- Locking: `set` has no CAS. Wrap read-modify-write sequences with:
  - `withKeyLock(services, key, task, opts?)`
  - `tryKeyLock(services, key, ttlMs)` / `withTryKeyLock(services, key, ttlMs, fn)` (non-blocking)
  - `withCoalescedKeyLock(key, input, fn, services?, ttlMs?)` (coalesce concurrent updates)
  - `claimCooldown(services, key, ttlMs)` (atomic cooldown claims)
  - Lock keys MUST be namespaced: `${ModuleName}:...`.

### `services.cache` (`NamespacedCache<unknown>`)
Isolated L1 (in-memory) + L2 (Redis) cache per module. The surface is `get`, `getOrLoad`, `set`,
`delete`, `namespace`, `close`; `has`, `getMany`, `setMany` and `onInvalidate` are gone:
- Hot reads: `services.cache.getOrLoad(key, ttlMs, loader, { negativeTtlMs })` (use `negativeTtlMs` to cache `null` misses).
- Invalidation: call `services.cache.delete(...keys)` on every write/delete path.

### GDPR (`dataLifecycle`)
Whenever user data is stored, implement `dataLifecycle.exportUserData` and `dataLifecycle.deleteUserData`:
- Guild-scoped deletion: `deleteGuildUserData(services, guildId, userId)`
- Global deletion: `deleteUserData(services, userId)`

Both come from `@lumi/addon-kit`. They clear the member and user scopes for this add-on only.

## 7. UX Rules

- Components V2 only via `@lumi/ui` card builders. Every builder already sets `allowedMentions: { parse: [] }`; there is no separate no-ping wrapper.
- Errors and permission denials MUST be ephemeral.
- Interactive panels MUST embed the invoking `userId` in `customId` and reject other users.
- Paginate long lists; format dates with Discord timestamps.

## 8. Verification Commands

All 4 gates MUST pass before committing:

```bash
nix develop --command bun run validate
nix develop --command bun run typecheck
nix develop --command bun run lint
nix develop --command bun test
```

## 9. Hard Style Constraints

- **Zero shims:** no backward-compatibility shims, no v1 fallbacks, no legacy migration code, no local helper wrappers around `@lumi/module-kit`.
- **Zero comments:** no inline or block comments in new code.
- **Strict types:** no `any`; use `unknown` + `zod`.
- **Clean code:** small single-purpose functions, no duplicated logic, no dead code, no phantom imports.
