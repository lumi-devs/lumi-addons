# AGENTS.md

Machine-optimized specification for AI agents operating in `lumi-addons` (Lumi v2).

## 1. Repository Layout

- Flat module layout: every addon is a top-level directory `<addon-name>/`. No nesting, no grouping, no supermodules.
- Non-addon root entries: `scripts/`, `node_modules/`, `.lumi/`, dotfiles, root docs.

```
<addon-name>/
  manifest.json      # required: discovery metadata (apiVersion: 2)
  index.ts           # required: default export defineModule({...})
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

- **Allowed bare specifiers:** `@lumi/module-kit`, `@lumi/module-kit/*`, `@lumi/foundation`, `@lumi/foundation/*`, `@lumi/ui`, `@lumi/ui/*`, `discord.js`, `zod`, `node:*`, `bun:*`.
- **Relative imports:** MUST end in `.js` and MUST stay inside the addon directory.
- **Forbidden imports:** sibling addons, `#src/*`, `#lib/*`, `lumi`, `@lumi-devs/*`, `@lumi/db`, `@lumi/module-runtime`, Prisma/Redis packages, or any unapproved package.
- **UI:** import components only from `@lumi/ui`. NEVER construct `EmbedBuilder`.

## 4. Manifest Schema (`manifest.json`)

```json
{
  "apiVersion": 2,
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
  "capabilities": [],
  "endUserDataStatement": "What is stored and why."
}
```

Constraints:
- Required keys: `apiVersion` (`2`), `name`, `displayName`, `emoji`, `description` (<= 200 chars), `version` (semver `x.y.z`), `entry` (existing file), `endUserDataStatement`.
- `name` MUST equal the addon directory name.
- `supermodule` and `submodules` keys are forbidden.
- `configFields[].key` MUST be a string matching a key in the module's zod `config` schema.
- `category` values: `Utility`, `Community`, `Moderation`, `Security`, `Economy`, `Voice`, `Roles`.

## 5. Module Entry (`index.ts`) & `@lumi/module-kit` Primitives

Default export `defineModule({...})` from `@lumi/module-kit`.
Required fields: `name`, `displayName`, `emoji`, `description`, `version`, `config`, `commands`, `listeners`, `tasks`, `onLoad`, `onUnload`.
Optional fields: `dataLifecycle`, `components`, `rpcRoutes`, `permitNodes`, `onReady`, `onCommandError`, `dependencies`, `requirements`, `conflicts`.

Use `@lumi/module-kit` primitives directly (never wrap or re-implement):

- **Config:**
  - `config` is a zod schema; resolve defaults via `schema.parse({})`.
  - Read config: `readTypedConfig(services, schema, configKey, guildId, { fallback })` (uses `services.cache`).
  - Invalidate config: `invalidateTypedConfig(services, configKey, guildId)`.
- **Guards & Permissions:**
  - Guild-only commands/interactions: `requireGuild(interaction, message?)`, `requireGuildId(interaction, message?)`.
  - ID validation: `isSnowflake(value)`.
  - Permits: set `requiredPermit` on mod/admin commands; check `hasPermitAccess(services, interaction, node)` for subcommands/components. NEVER set `defaultMemberPermissions` on builders.
  - Bot permissions: `findMissingPermissions(member, required)` from `@lumi/module-kit`.
  - Role/member hierarchy: `resolveGuild`, `resolveMember`, `resolveBotMember`, `canManageMember(bot, target)`, `canManageRole(guild, role)`, `resolveManageableRole(guild, roleId)`.
- **Listeners & Components:**
  - Typed listeners: `defineListener({ event, handler })`.
  - Component/modal routing: one `interactionCreate` listener (or `components`) filtered by customId prefix `${ModuleName}:`.
- **Network & Concurrency:**
  - External images: `safeFetchImage(url, options?)` (SSRF-hardened, DNS-pinned, enforces `image/*`).
  - Bounded fan-out: `mapWithConcurrency(items, limit, fn)`.
  - Discord API errors: `isDiscordErrorCode(error, ...codes)`.
- **Scheduling:**
  - Recurring: `TaskDefinition` with 5-field cron + per-guild state guard.
  - One-shot: `services.scheduler`.
- **Testing (`@lumi/module-kit/testing`):**
  - `createMockModuleServices(overrides?)` for in-memory `ModuleServices`, `moduleData`, and `cache` mocks.

## 6. Data (`services.helpers.moduleData`) & Cache (`services.cache`)

All durable state MUST go through `services.helpers.moduleData` (Postgres + Redis) or `services.helpers.economy` (ledger-backed currency). No local files, no `data/` directory, no secrets.

### `moduleData` Methods
`get`, `getMany`, `set`, `take`, `takeIf`, `delete`, `deleteTarget`, `deleteModule`, `deleteForUser`, `deleteForGuildUser`, `list`, `incr`, `incrBounded`, `count`.

Rules:
- `targetId`: entity ID (`userId`, `channelId`, `messageId`, or `"_"` for guild-wide).
- `key`: record kind.
- Expiring state: pass `{ ttlMs }` to `set`, `incr`, or `incrBounded` instead of manual timestamp expiry.
- Atomic reads/counters: use `getMany` for batched keys, `incr` / `incrBounded` for counters, `take` for atomic read-and-delete, `takeIf(predicate)` for conditional atomic claims.
- Collections: use `list({ prefix, limit })` with bounded pagination; never store unbounded arrays in a single record.
- Locking (`@lumi/module-kit`): `set` has no CAS. Wrap read-modify-write sequences with:
  - `withKeyLock(services, key, task, opts?)`
  - `tryKeyLock(services, key, ttlMs)` / `withTryKeyLock(services, key, ttlMs, fn)` (non-blocking)
  - `withCoalescedKeyLock(key, input, fn, services?, ttlMs?)` (coalesce concurrent updates)
  - `claimCooldown(services, key, ttlMs)` (atomic cooldown claims)
  - Lock keys MUST be namespaced: `${ModuleName}:...`.

### `services.cache` (`NamespacedCache<unknown>`)
Isolated L1 (in-memory) + L2 (Redis) cache per module:
- Hot reads: `services.cache.get<T>(key)` or `services.cache.getOrLoad(key, ttlMs, loader, { negativeTtlMs })` (use `negativeTtlMs` to cache `null` misses).
- Invalidation: call `services.cache.delete(...keys)` on every write/delete path.

### GDPR (`dataLifecycle`)
Whenever user data is stored, implement `dataLifecycle.exportUserData` and `dataLifecycle.deleteUserData`:
- Guild-scoped deletion: `moduleData.deleteForGuildUser(guildId, ModuleName, userId)`
- Global deletion: `moduleData.deleteForUser(ModuleName, userId)`

## 7. UX Rules

- Components V2 only via `@lumi/ui` card builders (`noPingCard` for public role/user mentions).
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
