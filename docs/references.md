# Authoritative references

External sources of truth for the tech this repo is built on. When something about
MCP Apps, the MCP SDK, the ProseMirror editor, or the Cloudflare deploy target is
unclear, check here first and read the primary source — don't answer from memory
(these move fast). Add to this list whenever a load-bearing external fact is found.

---

## MCP Apps / SEP-1865 (the extension the brain UI is built on)

The in-client viewer/editor (`ui://isomorphic-mind/brain-app.html`) is an **MCP App**:
a server-declared HTML resource the host renders in a sandboxed iframe, linked from a
tool via `_meta.ui.resourceUri`, talking back over `tools/call`.

- **Spec (SEP-1865, "Final"):** https://modelcontextprotocol.io/community/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp
- **Overview:** https://modelcontextprotocol.io/extensions/apps/overview
- **ext-apps repo (spec + SDK, `@modelcontextprotocol/ext-apps`):** https://github.com/modelcontextprotocol/ext-apps
- **Versioned spec (dated snapshots):** https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- **API reference (generated):** https://apps.extensions.modelcontextprotocol.io/
- **Blog announcements:** https://blog.modelcontextprotocol.io/posts/2025-11-21-mcp-apps/ · https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/

We use `@modelcontextprotocol/ext-apps`: `/server` (registerAppTool / registerAppResource
/ RESOURCE_MIME_TYPE) on the Worker, `App` + `PostMessageTransport` in the iframe, and
`AppBridge` on the host side (used by the local preview harness).

## Claude as an MCP Apps host

- **Claude MCP Apps design guidelines (host-specific: display modes, sizing, layout):**
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- **Claude's MCP Apps developer docs** (read 2026-11-10; app tools, entry points, the side
  panel and embedded sites are limited-availability previews, needing a remote connector and
  the unified chat-and-Cowork experience):
  - Getting started, incl. `ui.domain` (first 32 hex of SHA-256 of the server URL +
    `.claudemcpcontent.com`): https://claude.com/docs/connectors/building/mcp-apps/getting-started
  - App tools (`app.registerTool` or `onlisttools`/`oncalltool`; 64 tools, 45 s per call,
    100,000 result chars, first 200 description chars listed): https://claude.com/docs/connectors/building/mcp-apps/app-tools
  - Entry points (`_meta["openai/ui"].entrypoints: [{ type: "global" }]` beside
    `ui.resourceUri`; opens with `{}`): https://claude.com/docs/connectors/building/mcp-apps/entry-points
  - Display modes (the side panel reports `fullscreen`; preferredDisplayMode is a
    Claude-only `_meta.ui` field): https://claude.com/docs/connectors/building/mcp-apps/display-modes
  - Embedded sites (`_meta.ui.csp.frameDomains`; blocked for Community listings; the view
    loses camera, microphone and clipboard write): https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- **Known host-rendering gaps (why an iframe may not mount despite a correct payload):**
  - ext-apps#671 — https://github.com/modelcontextprotocol/ext-apps/issues/671
  - anthropics/claude-ai-mcp#236 — https://github.com/anthropics/claude-ai-mcp/issues/236

## MCP core + TypeScript SDK

- **MCP spec / docs:** https://modelcontextprotocol.io
- **TypeScript SDK (v2: `@modelcontextprotocol/server`, `/client`, `/core`):** https://github.com/modelcontextprotocol/typescript-sdk
  (v1 was the single `@modelcontextprotocol/sdk` package, dropped here 2026-09-22)
- **v1 to v2 upgrade guide:** https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/upgrade-to-v2.md
- **Serving the 2026-07-28 revision (`createMcpHandler`, `isLegacyRequest`, `subscriptions/listen`):**
  https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md
- **2026-07-28 facts this repo depends on** (verified 2026-09-22 against 2.0.0): the
  revision has no `initialize` (a client probes with `server/discover`) and no `ping`;
  every request carries a `_meta` envelope plus `MCP-Protocol-Version`, `Mcp-Method` and
  `Mcp-Name` headers, and a request with the envelope but not the headers is refused
  `400`; change notifications only travel on a `subscriptions/listen` SSE stream the
  client opens when a capability says `listChanged: true`. `InMemoryTransport` links
  2025-era instances only, so a 2026 test drives `createMcpHandler` through a `fetch`
  function (`scripts/test-protocol.ts`).
- **Server instructions, how to write them (MCP blog, 2025-11-03):**
  https://blog.modelcontextprotocol.io/posts/2025-11-03-using-server-instructions/ . Cover what
  tool descriptions cannot (how tools relate, workflows, constraints); do not repeat tool
  descriptions or give general behavior rules. The spec sets no length limit and calls the
  field a hint a client may add to the system prompt.
- **Claude Code's limits on server text** (verified 2026-11-09):
  https://code.claude.com/docs/en/mcp.md ("Tool search for MCP server authors"). Server
  instructions, and the description of a tool that loads up front, are cut at 4,096
  characters; a description loaded through tool search, at 16,384. Only tool names and server
  instructions load at session start. The CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH environment variable raises both on
  one user's machine. Claude.ai and Claude Desktop document no limit.

## Editor stack (Phase D WYSIWYG)

- **ProseMirror guide + reference:** https://prosemirror.net/
- `prosemirror-markdown` (parse/serialize): https://github.com/ProseMirror/prosemirror-markdown
- `prosemirror-tables`: https://github.com/ProseMirror/prosemirror-tables
- Preact (React-compat runtime, via `preact/compat`): https://preactjs.com/
- Tailwind CSS v4 (CSS-first): https://tailwindcss.com/docs

## Open Knowledge Format

- **OKF v0.3 specification** (its own repository since v0.3; the copy in `knowledge-catalog` stays at v0.2): https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md
- `status` is an optional lifecycle field with values `draft | stable | deprecated`;
  absence means `stable`, and any other value reads as not current. `type` is the only
  always-required frontmatter key.
- v0.3 breaking changes: a path in frontmatter without a leading `/` resolves from its own
  file's folder, and a `verified` event counts only when it is no older than `generated.at`.
- Wikilinks are not links in OKF. Reference-style links and percent-encoded targets are.

## Deploy target

- **Cloudflare Workers limits (script size, etc.):** https://developers.cloudflare.com/workers/platform/limits/
- Wrangler: https://developers.cloudflare.com/workers/wrangler/
- **Gradual deployments / versions / rollback:** https://developers.cloudflare.com/workers/configuration/versions-and-deployments/
- **Preview URLs:** https://developers.cloudflare.com/workers/configuration/previews/
- **Durable Objects limits:** https://developers.cloudflare.com/durable-objects/platform/limits/
- **D1 supported SQLite extensions:** https://developers.cloudflare.com/d1/sql-api/sql-statements/
- **D1 import/export limits:** https://developers.cloudflare.com/d1/best-practices/import-export-data/
- **Dynamic Workers (Worker Loader), behind `run_script`:** https://developers.cloudflare.com/dynamic-workers/
  (API reference, custom bindings, limits, pricing). Code Mode, the pattern: https://blog.cloudflare.com/code-mode

---

## Verified facts worth remembering

Non-obvious things confirmed against the sources above (with the "why it bit us"):

- **Dynamic Workers: open beta since 2026-03-24, Workers Paid only.** Checked 2026-11-13 against
  the pricing and changelog pages. Billed per unique Dynamic Worker per day (an id plus its code;
  1,000 a month included), with requests and CPU at Workers Standard rates. `globalOutbound: null`
  makes `fetch()` and `connect()` throw. `limits: { cpuMs, subRequests }` is accepted, but local
  workerd (wrangler 4.160) does not enforce `cpuMs`: a busy loop in the sandbox hangs the caller,
  so only the deployed runtime can show the limit working. A never-settling promise is cancelled
  by the runtime's hang detection locally.

- **D1 DOES support FTS5 virtual tables — and creating one costs the whole database its
  export.** Verified against Cloudflare's docs on 2026-08-31, because
  `docs/design/search-relevance.md` made the search-ranking design hinge on the answer and
  said to check rather than recall it. The SQL-statements page lists "FTS5 module (including
  `fts5vocab`)" under supported extensions, so availability was never the constraint. The
  import/export page is: _"Export is not supported for virtual tables, **including databases
  with virtual tables**. As a workaround, delete any virtual tables, export, and then recreate
  virtual tables."_ The blast radius is the DATABASE, not the table, and `platform-db` holds
  `orgs`, `memberships`, `app_users`, `invitations` and `feedback_reports` — so an FTS index
  over a derived cache would put a manual destructive step into the backup path for the
  platform's system of record. So the full-text table lives in the index database
  (`INDEX_DB`), which holds only derived rows and never needs exporting, and never in the
  platform one.
  `node:sqlite` ships FTS5 too (porter tokenizer included), so a test can run the real thing;
  the engine's measurements and where the index lives are in
  [`design/brain-index-storage.md`](design/brain-index-storage.md).

- **`wrangler versions upload` inherits the Worker's secrets; `wrangler deploy` is what you
  give up to get a rollback.** Verified against wrangler 4.85 on 2026-08-18. Secrets set with
  `wrangler secret put` carry into a new version and are only replaced when `--secrets-file`
  is passed, so splitting `deploy` into `versions upload` + `versions deploy` costs nothing in
  secret handling. Machine-readable output comes from `WRANGLER_OUTPUT_FILE_DIRECTORY`, which
  makes wrangler write ndjson records; the `version-upload` entry carries `version_id`,
  `preview_url`, and `preview_alias_url`, so nothing has to scrape stdout. `deployments status
--json` gives the live version as `.versions[] | select(.percentage == 100) | .version_id`,
  and `versions list --json` is **ascending**, so the second-newest is `.[-2]`, not `.[1]`.

- **This Worker DOES get preview URLs, despite the Durable Object migrations array.**
  Cloudflare withholds them from Workers implementing a DO, and `wrangler.template.jsonc`
  still carries the append-only `migrations` array declaring `IsomorphicMindMcp` new in v1 and
  deleted in v2, which looked like it might disqualify us and would have sunk both the deploy
  pipeline's pre-promotion check and the preview-environments design. It does not: the check
  keys off whether the Worker IMPLEMENTS a Durable Object class, not that array. The verdict
  is per version, reported by the server as `metadata.has_preview`, and it is `true` on every
  version from number 77 onward, which is when `preview_urls: true` entered the config. Read
  it with `wrangler versions list --json | jq '[.[] | {number, preview: .metadata.has_preview}]'`.
  **Implementing a Durable Object class in this Worker takes this away silently**, so anything
  depending on it should branch on `has_preview` rather than assume.

- **A Worker that only BINDS to a Durable Object implemented in another Worker keeps its
  version URLs and its Worker Previews.** Tested on 2026-11-09 with wrangler 4.151 and two
  throwaway Workers (deleted afterwards): a host implementing a SQLite-backed class, and a
  consumer binding to it with `script_name`. The host reported `has_preview: false` on every
  version; the consumer `true`. The consumer's version URL, its alias URL and a
  `wrangler preview` deployment (with the binding repeated under `previews.durable_objects`)
  all reached the object over RPC and ran an FTS5 `MATCH` with the porter tokenizer inside
  it. Cloudflare's wording agrees: version URLs "are not generated for Workers that
  implement a Durable Object"
  (https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/). A
  Preview binding to the host reaches the host's production namespace, so isolating a pull
  request's objects takes a separate host or an id prefix.

- **A SQLite-backed Durable Object caps one string, BLOB or row at 8 MB, not 2 MB.** Checked
  2026-11-13 against https://developers.cloudflare.com/durable-objects/platform/limits/ (page
  updated 2026-11-07): 8 MB per string, BLOB or row, and per key plus value; 100 KB per SQL
  statement; 100 bound parameters per query; 10 GB per object. Local workerd does not enforce
  the row cap (a 2.1 MB string stored fine under wrangler 4.160), so only the documented number
  bounds `sqlJournal`'s chunks.

- **One Workers RPC call is capped at 32 MiB serialized.** Checked 2026-11-12 against
  https://developers.cloudflare.com/workers/runtime-apis/rpc/ (Limitations). A write bundle
  crosses to the coordinator object as one argument, so `MAX_BUNDLE_BYTES`
  (`src/lib/write-coordinator.ts`) stays under it.

- **A Worker cannot be rolled back across a Durable Object class change.** Checked 2026-11-12
  against https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/
  (Bindings): a rollback is refused when a class was created, deleted, renamed or transferred
  between the live version and the target. So `deploy.yml`'s rollback of the objects Worker is
  refused after a deploy that added a class, and the step carries on to the re-check.

- **Over Workers RPC, functions in a plain object cross as stubs, and a thrown error loses its
  class.** Verified 2026-11-13 under wrangler 4.160 (workerd 1.20261110) between two Workers
  bound by `script_name`, now pinned by `pnpm test:objects`. An object literal whose properties
  are functions arrives with callable stubs that run in the caller; a string property arrives
  by value. An error thrown on either side arrives as a plain `Error` that keeps `message`,
  `name` and its own enumerable properties (`path` here) but fails `instanceof` its class. So a
  conflict is rebuilt at both ends of the coordinator object's calls (`backendFromRpc`,
  `objectWriteCoordinator`).

- **Worker Previews (`wrangler preview`, open beta) are what `preview.yml` deploys, and they
  are not version URLs.** Verified against the docs and wrangler 4.142 on 2026-10-01:
  https://developers.cloudflare.com/workers/previews/. A Preview reads only the config's
  `previews` block (one per Worker) and inherits no vars, bindings or production secrets; its
  secrets are copied from the Worker's Previews base config when it is created
  (`wrangler preview base-config secret put`). D1 and KV are not provisioned per Preview. It
  has no `--no-bundle`, `--dry-run` or `--outdir`, but bundles a prebuilt `worker.js` given as
  its positional entry. `--var` and `--secrets-file` exist in wrangler's source but not in its
  docs. Limits: 100 Previews per Worker on Free, 500 on Paid, oldest evicted. Logs and traces
  work (dashboard, per Preview); `wrangler tail` does not. Undocumented, and observed on
  the first live run (2026-10-01): the hostname is `<name>-<worker>.<subdomain>.workers.dev`
  for a plain name like `pr-136`, and a per-Worker Editor token creates Previews.
- **API tokens can be scoped to one Worker since 2026-09-15** ("Specified Workers", roles
  Metadata Read-Only, Content Read-Only, Editor, Admin):
  https://developers.cloudflare.com/workers/authorization/workers/. D1 and KV permissions are
  still account-wide, and a Worker-scoped token can deploy a version binding any D1 or KV id in
  the account.

- **SDK 2 dispatches a tool through `executor`, not `handler`** (verified 2026-09-22
  against `@modelcontextprotocol/server` 2.0.0). `registerTool` builds the executor
  from the handler once, so assigning `tool.handler` afterwards is a silent no-op:
  under SDK 1.x that assignment was how usage counting wrapped every tool, and on
  the upgrade every counter would have read zero with nothing failing. The public
  `RegisteredTool.update({ callback })` rebuilds the executor, and it sends
  `list_changed` only on a connected server. `src/lib/registered-tools.ts` is the one
  place that does either (enumerating still needs the private `_registeredTools`),
  and `pnpm test:usage` drives a real `tools/call` through it. Re-run that test
  after any SDK bump. (SDK 1.x stored the function as `handler` too; an earlier
  wrapper used `callback`, which does not exist, and threw on every request.)
- **SDK 2 no longer stamps `execution` on tools.** SDK 1.29 emitted
  `execution: { taskSupport: 'forbidden' }` in every `tools/list` entry, and
  claude.ai web rejected the whole connector over it, so the server used to strip it.
  SDK 2 registers none; `pnpm test:usage` asserts the field stays absent.

- **A stateless `/mcp` POST needs NO `initialize`, and DOES need both accept types.**
  (This is the 2025 leg of `serveMcp`, which a request without the 2026-07-28 envelope
  takes; still true on SDK 2, and the web app's `fetch` client relies on it.)
  Verified 2026-08-31 against `pnpm try` (the same handlers the Worker serves). A bare
  `{"method":"tools/call"}` POST returns `200` with the real result: because the transport
  is stateless (`sessionIdGenerator: undefined`) every request builds a fresh
  `McpServer`, so there is no initialization state to enforce and nothing to carry
  between calls. A non-host MCP client (the web app) is therefore one `fetch` per call,
  with no handshake to maintain. The catch is the header: the request MUST send
  `accept: application/json, text/event-stream`. Either one alone, or a missing header,
  is refused with `406 Not Acceptable` and `-32000 "Client must accept both
application/json and text/event-stream"`, even though `enableJsonResponse: true` means
  the answer is always JSON and no stream is ever opened.
- **`marked` sanitizes NOTHING** (verified against v18.0.11 by rendering the payloads
  directly). `<script>`, `<iframe>`, `<style>`, and `<img onerror=…>` pass through
  verbatim, and so do `javascript:`, `vbscript:`, and `data:` hrefs on both links and
  images. The `sanitize` option was removed in v5 and nothing replaced it. Two further
  details that decide how you defend: marked DOES escape quotes inside attributes
  (`&quot;`), so there is no attribute-injection vector through link titles or image alt
  text; and it emits the href otherwise untouched, so `&#106;avascript:` and
  `javascript&colon;` reach the browser as `javascript:` while a scheme test on the raw
  string sees no scheme at all. Anything rendering a page body has to decode entities
  before checking the scheme. `src/lib/render.ts` is the one place that does it, and
  `pnpm test:render` pins every payload above.
- **MCP Apps display modes are `inline | fullscreen | pip`** — there is **no "sidebar"
  host mode.** A sidebar is a layout you build _inside_ a fullscreen app (Claude's design
  guidelines recommend exactly that for editors). PiP is a floating window, not a dock.
  The app opts in via `app.requestDisplayMode({ mode })` after checking
  `availableDisplayModes` in host context. Claude's side panel is not a mode either: a view
  there reports `fullscreen`, at about half the chat width and down to ~320px, so lay out by
  the host context's containerDimensions, not by mode. Claude grants `fullscreen` only from a recent click or
  key press with focus in the view, and resolves a refused request with the old mode
  instead of rejecting.
- **Resource MIME type is `text/html;profile=mcp-app`**; tool→app link is
  `_meta.ui.resourceUri` (nested form; legacy flat `_meta["ui/resourceUri"]` is
  deprecated).
- **The host's border default is PER-PLATFORM, not per-host.** An app that does not
  declare `_meta.ui.prefersBorder` renders borderless on web and **bordered on mobile**
  (Claude's design guidelines, "Borderless inline"). This app draws its own bordered
  card in inline mode, so the unspecified default nested a border inside a border on
  phones and nowhere else. It is declared `false` on the `ui://` resource, at both the
  `resources/list` entry and the `resources/read` content item (the content item wins
  when both carry `_meta.ui`). Borderless also means no host padding, which is what
  otherwise absorbs `hostContext.safeAreaInsets`, so the app owes those insets on
  mobile (`app/core/phone-layout.ts` applies them). Pinned by `pnpm test:app-resource`.
- **Inline cards size to the app's own content height, with no minimum.** The SDK's
  `autoResize` measures `documentElement` and reports it via
  `ui/notifications/size-changed`, so a one-line render gets a one-line card. The
  design guidelines cap what belongs in one: no nested scrolling, at most 2 actions
  and 4-5 data points, "No drill-ins, breadcrumbs, or multiple views". On mobile a
  vertical pan starting inside an inline app is handed to the CONVERSATION scroll,
  so an inline app's own vertical scroll container does not work there at all, and
  the host caps the inline height and clips the rest. Fullscreen is where a view may
  scroll on a phone. `app/core/phone-layout.ts` holds what this app does about it.
- **claude.ai may not mount the iframe even with a byte-correct protocol exchange**
  (ext-apps#671) — client-side, not fixable from the server. Verify payloads with a
  known-good host (MCPJam Inspector, VS Code Copilot) to isolate host vs. server.
- **The iframe CSP blocks all external hosts** — no CDN, no external stylesheet/font, no
  code-splitting. Everything ships inlined in the one `ui://` resource (`pnpm gen:app`).
- **NATIVE FORM SUBMISSION DOES NOT WORK IN THE APP IFRAME.** The frame is sandboxed, and
  without `allow-forms` the browser blocks submission outright:
  `Blocked form submission to '' because the form's frame is sandboxed and the
'allow-forms' permission is not set.` **Blocked means the `submit` event is never
  DISPATCHED**, so an `onSubmit` handler never runs at all — a correct
  `e.preventDefault()` inside it never gets the chance, which is what makes this so easy
  to miss in review. It takes out the keyboard too, since Enter in an input triggers the
  same native submission. This silently killed all four add-shaped flows (invite member,
  share brain, connect account, add brain): the button appeared to do nothing, with no
  toast and no error. So drive every flow from an explicit `onClick`, and handle Enter
  yourself (`submitOnEnter` in `app/ui/Flow.tsx`). Keep the `<form>` for semantics and
  autofill; never depend on its submit event. Found by `pnpm test:ui`, which renders the
  app in a sandbox exactly like a host's — and note the sandbox flags are the HOST's
  choice, not something the app can request, so this is not fixable from our side.
- **Cloudflare Worker script limit: 3 MB compressed (Free) / 10 MB (Paid), 64 MB
  uncompressed.** The app HTML is compiled _into_ the Worker, so it counts against this.
  Design the app bundle for ≤~500 KiB uncompressed for boot latency; the hard wall is
  far above that.
- **String-replacement codegen corrupts JS:** injecting a bundle with
  `String.replace(marker, code)` makes `$&`/`$$`/`$1`… in the payload act as patterns.
  Always use a **replacer function** (`gen-app.ts`). This once silently broke the whole
  app bundle.
