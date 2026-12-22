---
paths:
  - "src/worker.ts"
  - "src/local.ts"
  - "src/lib/{mcp-serve,mcp-preamble,request-log,registered-tools,server-instructions,tool-annotations}.ts"
  - "src/tools/*.ts"
  - "scripts/{test-protocol,test-preamble,test-app-resource,test-annotations,test-instructions}.ts"
---

# The `/mcp` request path and the tool surface

## Two protocol eras (`src/lib/mcp-serve.ts`, `pnpm test:protocol`)

`serveMcp` is the one path the Worker and the local runtime share. A request carrying the
2026-07-28 per-request envelope goes to the SDK's `createMcpHandler`; everything else goes to
`WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined,
enableJsonResponse: true })`. The split uses the SDK's own `isLegacyRequest`.

- **Why not `createMcpHandler`'s built-in 2025 fallback:** it omits `enableJsonResponse`, which
  would move every existing client onto SSE replies. Both legs answer with JSON, no session.
- **`listChanged: false` in both eras.** A 2026 client seeing `true` holds a
  `subscriptions/listen` stream open that a per-request server can never send on.
- MCP SDK v2 (`@modelcontextprotocol/server` / `/client` / `/core`). The 2026-07-28 facts
  (`server/discover` replaces `initialize`, no `ping`, required headers) are in
  `docs/references.md`.
- Non-POST `/mcp` returns 405.

## The preamble (`src/lib/mcp-preamble.ts`, `pnpm test:preamble`)

- **A throw before the transport must still answer.** `loadActiveBrain`, `buildServer` and
  `connect` run outside any tool handler and outside the OAuth provider's error handling, so
  an uncaught throw reaches the user as a bare gateway error. The handler answers with a
  JSON-RPC error carrying the reason and the CF ray id: 200 when the request id is known, 500
  only when no reply can be addressed.
- **`needsBrainPreamble`** skips brain resolution for `initialize`, `server/discover`, `ping`
  and notifications, and is conservative for anything unknown. **`tools/list` still resolves**
  (a brain's own tools belong in it).
- **A handshake builds the caller's instructions** (`isHandshake`): `handshakeInstructions`
  in `worker.ts` reads the active pointer and `listAccessibleBrains`, and
  `composeInstructions` (`src/lib/server-instructions.ts`, `pnpm test:instructions`) appends
  those brains, active first, within `SERVER_INSTRUCTIONS_LIMIT`, with each name reduced to
  one line of data. `withFallback` bounds the lookup at `HANDSHAKE_LOOKUP_MS` and answers
  with the static text on a timeout or error (`pnpm test:preamble`). The active brain's
  past-due commitments join as one line (`assembleHandshake`, `pastDueLine`, `dueSummary`; a dismissed `prediction-due` is not counted):
  `BrainIndex.datedPages` answers only when the index is current for the branch tip and never
  reindexes, and the line has its own `HANDSHAKE_DUE_MS` deadline, so a late lookup drops that
  line and keeps the brain list. `pastDueLine` (`src/lib/open-findings.ts`) builds it for the Worker and for the local runtime,
  which serves the static text plus that line for its default brain (`staticWithDueLine`):
  `ensureFresh` and the line share a 1.5 s limit, after which the static text answers.
- `loadActiveBrain` and `loadCustomTools` fail open, and log the step (`degraded`).
- **A caught error is never dropped unsaid** (`pnpm test:catches`, which scans `src/`,
  `ee/` and `app/`). `degraded(step, err, fallback)` (`src/lib/degraded.ts`) logs which step failed and
  returns the fallback; a catch that is safe to ignore says why in a comment. When the missing
  part changes what the answer means, the reply says so as well: an empty list must not read as
  "nothing is open".
- **`RequestLog` (`src/lib/request-log.ts`) writes one line per tool call**, for every caller and
  whatever `USAGE_ANALYTICS` says, plus `request_failed` for a throw outside every tool. Its
  clock starts when the handler gets the request, so brain resolution counts (`prepMs`). A call
  the SDK refuses before the handler (bad arguments, unknown tool) is logged by `answered`.
  Never an argument, path, page text, person or error message: `crashOf` keeps an error's type
  and stack frames only. An untagged throw is logged at error level, which Workers Issues
  groups, so **a refusal thrown on purpose needs `tagFailure`**. Reading them: `docs/ops/logs.md`.
- **`describeRequest` logs** any `/mcp` answer at 4xx or over 5s from arrival: methods, message SHAPES (key
  names only, never values), protocol era, status, duration, transport error. A slow call
  reaches the user as the edge's 502, not ours, so only this log can name the tool. Read with
  Workers Logs or `wrangler tail --status error` (macOS has no `timeout`: background it and
  `kill`).
- A 502 whose body names `zone: api.anthropic.com` was generated in front of Anthropic's API,
  not by this Worker. Check the zone and the Worker's own logs before assuming the origin.

## Registration

`McpSession.buildServer()` in `worker.ts` registers everything per request. Brain-authored
tools register LAST (a `tool_` name cannot shadow a built-in), then every registration is
wrapped for logging and usage counting. **The only way to replace a registered handler is
`wrapToolHandler` (`src/lib/registered-tools.ts`)**: SDK 2 dispatches through a prebuilt
`executor`, so assigning `tool.handler` is a silent no-op. `pnpm test:usage` drives a real
`tools/call` through it.

Gated registrations: `multiUser` (`AUTH_MODE === 'oauth'`: anyone besides the operator can
sign in) gates members, `brain_access`/`share_brain`, connected accounts, `create_org`, and the
brain tools that add, move, remove or switch (`switch_brain`, `create_brain`, `connect_brain`,
`disconnect_brain`); `USAGE_ANALYTICS` + `multiUser` gate `analytics`; `FEEDBACK_REPO` gates
`submit_feedback`. Every deployment runs the org model, so this is the only mode difference a
tool sees. `whoami` (in `worker.ts`) reports email, role and active brain when signed in, and
the operator's role and brain in static mode, plus `orgs` (`listOrgMemberships`: memberships
only, so a guest grant adds none) for OAuth clients that gate on membership; the app's
settings card reads its `structuredContent`.

The ui:// resource's host contract (`prefersBorder: false`, served at every bundle hash) is
pinned by `pnpm test:app-resource`. `pnpm test:annotations` pins that every widget tool
(`registerAppTool`, in every suite) carries `resourceUri: BRAIN_APP_URI` and no plain
first-party tool carries one.

## Annotations (`src/lib/tool-annotations.ts`, `pnpm test:annotations`)

Anthropic's connector directory rejects a tool without `annotations.title` and the hint that
applies to it: `readOnlyHint: true` for a read, `destructiveHint` for a write
([checklist](https://claude.com/docs/connectors/building/review-criteria)). Claude reads the
same hints to decide what runs without asking. **Every registration spreads
`...toolAnnotations(title, effect)` in place of a bare `title:`**, so the top-level title and
`annotations.title` are one string. `effect` is `read`, `additive` (creates, or moves a
pointer; overwrites nothing that exists) or `destructive` (can overwrite, move, revoke or
delete); when unsure, `destructive`. The helper sets all four hints to a boolean, because an
omitted hint takes the MCP default (open world, not idempotent) and ChatGPT's app review asks
for every hint explicitly. Reads are idempotent, writes are not. Pass `{ openWorld: true }` only
for a tool that downloads from an arbitrary URL or publishes somewhere public (`attach_media`,
`submit_feedback`); committing to the brain's repository is not open world.
`pnpm test:annotations` lists every tool through a real
client and scans every registration site, so a tool that skips the helper fails CI. This is
not the `TOOL_KINDS` axis: `edit_page` is read-only here (it opens the editor; the save is
`write_page`) and counted as a write there.

## Tool descriptions

**Each tool's description stands alone and names itself; cross-tool steering lives in
`SERVER_INSTRUCTIONS`** (hosts load it wholesale). Claude Code cuts the instructions at
`SERVER_INSTRUCTIONS_LIMIT` (4096) characters and an upfront tool description at
`TOOL_DESCRIPTION_LIMIT` (4096), so the instructions hold only what no one tool's description
can: when to reach for the brain, how the tools relate, and the brain's conventions. Detail
about one tool goes in that tool's description. `pnpm test:instructions` and
`pnpm test:annotations` fail past either limit. Any MCP client can connect, so no string a model or user reads names one:
`pnpm test:instructions` scans `src/`, `app/`, `ee/` and `brain-template/` for `HOST_NAMES`
(`scripts/doc-refs.ts`), comments aside. User-facing strings say "your AI assistant". A convention the model cannot infer is stated
in three places, in descending reach: server instructions, the tool's own description or
argument, and `brain-template/AGENTS.md`. A host's tool search ranks by description text, so a
description that mentions another tool by name can outrank that tool: `view_page` once said
"prefer this over read_page" and a search for `read_page` returned `view_page`, and the agent
concluded it could not read pages. A tool an agent will hunt for mid-task gets a
full description, not one terse line. The comments on those descriptions say so; do not tidy
them back.

**`read_page` and `view_page` stay separate.** `read_page` is the app's own navigation channel
and the high-frequency quiet read; merging would put `_meta.ui` on the widget's internal calls
and make every read render a widget. Merges that did happen (`members`, `brains`) were
once-per-conversation surfaces.
