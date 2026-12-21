---
paths:
  - "wrangler.template.jsonc"
  - "wrangler.objects.template.jsonc"
  - "src/objects/**"
  - "scripts/{setup-config,smoke,test-smoke,preview,test-preview,regen-pr,doctor}.ts"
  - "src/persist.ts"
  - ".github/workflows/**"
  - ".github/dependabot.yml"
  - ".github/codeql/**"
  - "migrations/**"
---

# Deployment config, deploys, and dependency scanning

Runbooks: `docs/ops/deploy-and-rollback.md`, `docs/ops/d1-migrations.md`.

## Secrets and config

- `.dev.vars` is the local source of truth (Wrangler's own filename, reused by `worker:dev`).
  Bootstrap writes it via `src/persist.ts`; `loadDevVarsIntoEnv()` lifts keys into
  `process.env` for Node. Claude's `Read` of it is denied in `.claude/settings.json`.
- The Worker reads the same keys from `Env`. Production secrets go in via `wrangler secret put`.

## `wrangler.jsonc` is GENERATED

`wrangler.jsonc` is **gitignored and generated** from the committed `wrangler.template.jsonc`
by `pnpm setup:config` (`scripts/setup-config.ts`), and so is `wrangler.objects.jsonc`, the
objects Worker's, from `wrangler.objects.template.jsonc`. Never edit them (they are
overwritten, and the PreToolUse hook refuses the edit); never commit them (they are one
deployment's identity).

- **Why:** Wrangler will not interpolate env vars into resource bindings, so a config carries
  literal KV/D1 ids. Committed, they leak one deployment's identity and send every fresh clone's
  `wrangler deploy` into "namespace not found".
- **How:** every deployment-specific value is a `__DOUBLE_UNDERSCORE__` token resolved from
  `process.env` → `.dev.vars` → a local default. `SETTINGS` in `scripts/setup-config.ts` is the
  single list; a template token missing from it is a hard error. Substitution is split/join,
  not `String.replace` (the `$&` gotcha).
- **Local ids are fake on purpose:** Miniflare never resolves them, so the default profile needs
  no Cloudflare account. `--provision` creates the real KV namespace and D1 database;
  `--print-ci` emits the `gh variable set` commands.
- **CI:** `ci.yml` runs `pnpm setup:config` with no secrets (fork PRs stay green). `deploy.yml`
  regenerates from repository **variables** and **skips with a warning** if
  `CF_OAUTH_KV_ID`, `CF_D1_DATABASE_ID` or `CF_INDEX_D1_DATABASE_ID` is unset rather than deploying template defaults.
- **`INDEX_DB` is required:** the content index's own D1 database (schema in
  `migrations-index/`, `pnpm db:migrate:index` locally), the only one holding the full-text
  table. `deploy.yml` skips with a warning when `CF_INDEX_D1_DATABASE_ID` is unset and applies
  its migrations before the code. A new or emptied one fills itself on each brain's next read.
- **The Worker Loader is optional** (`// code-mode:start` ... `// code-mode:end`, kept when
  `CODE_MODE` is set). Dynamic Workers need the Workers Paid plan, so a default config binds
  none and `run_script` is not registered. See the code-mode rules file.
- **Don't hardcode our deployment anywhere.** `src/manifest.ts` takes the OAuth callback origin
  as an argument (`PUBLIC_BASE_URL`); the install-callback page derives its host from the request.

## Template rules

- **No `routes` block, ever.** Custom domains are bound in the Cloudflare dashboard. A `routes`
  entry with `custom_domain: true` makes `wrangler dev` rewrite `request.url`'s host and breaks
  the OAuth provider's host-based routing.
- The DO `migrations` array (`v1` new / `v2` deleted `IsomorphicMindMcp`) is **append-only** by
  Cloudflare's rules. Neither entry may be removed.
- **`triggers.crons` is the Worker's schedule** (the scheduled organization pass, `ee.md`).
  `wrangler deploy` applies it. `deploy.yml` does not run that for this Worker, so after the
  production smoke check it runs `scripts/schedules.ts`, which sets the schedules and
  nothing else; never `wrangler triggers deploy`, which also sets workers.dev and preview
  URLs from the config (`pnpm test:smoke` pins both). `previewConfig` drops `triggers`.

## The objects Worker

The MCP Worker implements no Durable Object (below). The classes live in the **objects Worker**
(`src/objects/worker.ts`, `wrangler.objects.template.jsonc`, name `OBJECTS_WORKER_NAME`), which
the MCP Worker binds by `script_name`: `WRITE_COORDINATOR`, the write coordinator per brain,
and `BRAIN_FILES` (`BrainFilesObject`), the files of a brain the platform holds (`openStorage`
in `worker.ts`). `pnpm test:wiring` fails on a class or a value import of `src/objects/` anywhere else;
`pnpm test:objects` runs both Workers in workerd.

- **It has no public URL** (`workers_dev` and `preview_urls` off) and holds no credential: the
  MCP Worker passes each call the functions that reach a brain's files.
- **It deploys first, with `wrangler deploy`**, which is the only command that applies its
  Durable Object `migrations` (append-only, like the MCP Worker's). `deploy.yml` records its
  live version, deploys it, and rolls it back with the MCP Worker on any later failure,
  except across a class change (a new `migrations` entry), which Cloudflare will not roll
  back: the new objects Worker stays, so merge a class change on its own;
  `pnpm worker:deploy` deploys both in order. It gets no preview URL, so nothing checks it
  before it takes traffic. `/health` pings it, so the smoke checks reach it afterwards.
- **Backups** (`docs/ops/backups.md`): with `BACKUP_BUCKET` and `BACKUP_PUBLIC_KEY` set, each
  `BrainFilesObject` backs its brain up to the `BACKUPS` R2 bucket on an alarm after it
  changes, sealed to the public key. The private key is never deployed, so the Worker still
  holds nothing that reads a brain. The `r2_buckets` block is optional (`backups`, kept when
  `BACKUP_BUCKET` is set: `optionalBlock`, `scripts/optional-block.ts`).
- **So its RPC methods and stored tables only ever grow.** The MCP Worker version live during a
  deploy, and the one a rollback returns to, call the new objects Worker.
- **Worker Previews never bind it**: a binding reaches the named Worker's one namespace.
  With `PREVIEW_OBJECTS_WORKER_NAME` set they bind a shared preview objects Worker, deployed
  by `preview.yml` from the base branch, and `previewConfig` carries the bindings (refusing
  any that name another Worker) and sets `OBJECTS_SCOPE`, which `filesObjectName` prefixes
  to each files object's name. Any new per-brain object must be named through the same scope.
  Without it `previewConfig` drops `durable_objects`, and a Preview's `/health` skips the ping.

## Deploys are versioned, and roll themselves back

`deploy.yml` does **not** call `wrangler deploy` for the MCP Worker (it uploads and routes
traffic in one step, leaving nothing to fall back to). After the objects Worker, it records the
live version id, `versions upload`s (no traffic), smoke checks the version's preview URL,
`versions deploy <id>@100%`, smoke checks production, and on failure `wrangler rollback`s both
Workers to their recorded ids and fails red. Migrations apply in the step before, schema first.

- **The checks live in `scripts/smoke.ts`, pinned by `pnpm test:smoke`.** They decide whether a
  merge stays in production, and fail expensively in both directions. Five unauthenticated
  reads: `/health`; an unauthenticated `POST /mcp` that must be `401` with a Bearer challenge;
  both OAuth metadata documents pointing back at the serving origin; and a signed-out `GET /b/`
  that must redirect to sign-in on the same origin, or 404.
- **Only the pre-promotion smoke waits for a version to settle** (`--settle`, `SETTLE`): 10
  consecutive 200s from `/health`, for up to 20 minutes, because Cloudflare can serve a new
  version only intermittently at first. Never pass it to the production smoke, where the wait
  delays the rollback, and keep `timeout-minutes` 10 above it: a timed-out job skips its rollback.
- **A rollback reverts CODE, never SCHEMA.** Migrations must stay additive (renames and drops go
  expand-then-contract) so the previous version is runnable at any moment. Remote migrations run
  only in CI: `deploy.yml` for production, `preview.yml` for each pull request's own preview
  database. The PreToolUse hook refuses them from a session.
- **Pull request previews** (`preview.yml`, `scripts/preview.ts`, pinned by `pnpm test:preview`)
  are Worker Previews on a separate preview Worker. The job that runs pull request code holds
  no secret; forks are previewed only by a maintainer's `workflow_dispatch`. Design and setup:
  `docs/design/preview-environments.md`.
- **The pre-promotion smoke depends on preview URLs,** which Cloudflare withholds from Workers
  implementing a Durable Object (`metadata.has_preview`). This Worker has them today.
  **Implementing a Durable Object class in this Worker would silently drop the pipeline onto
  promote-then-roll-back**, where a bad version serves real traffic during the smoke. The
  workflow warns rather than failing. A binding to a class implemented in ANOTHER Worker
  (`script_name`) keeps version URLs and Worker Previews (`docs/references.md`).
- **Nothing catches a wrong `PUBLIC_BASE_URL`:** the OAuth provider is built per request origin
  (`src/lib/oauth-provider.ts`), so every check passes on any hostname.

## Dependency and code scanning

- **Dependabot** (`.github/dependabot.yml`): weekly npm, monthly actions, GROUPED (production
  minor/patch, development, security, actions); majors stay individual. `package-ecosystem: npm`
  is correct for pnpm.
- **CodeQL** (`.github/workflows/codeql.yml` + `.github/codeql/codeql-config.yml`) runs the
  `security-and-quality` suite. **Do not enable CodeQL default setup in the repository
  settings**: it takes over and runs the narrower `default` suite, silently dropping the quality
  rules. The config excludes `src/lib/app-bundle.generated.ts`.
- **`pnpm security:audit`** runs in ci.yml as a `continue-on-error` reporting step; `--prod`
  drops the wrangler/miniflare subtree. Drop `continue-on-error` once the tree is clean.
- Snyk was not adopted: it needs an account and token that a fork cannot have.

**A Dependabot PR that bumps a BUNDLED dependency always fails CI** ("Generated artifacts in
sync"), because `pnpm gen:app` inlines what the app imports (`zod`, `marked`, and more) and
Dependabot does not run repository code. A maintainer regenerates with `pnpm regen:pr <number>`
(the `regen-pr` skill). It is deliberately not a workflow: it would bundle an unreviewed
version with a write token at a bot's say-so, and a `GITHUB_TOKEN` push does not re-trigger
checks anyway.
