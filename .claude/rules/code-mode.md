---
paths:
  - "src/lib/code-mode.ts"
  - "src/tools/code-mode.ts"
  - "scripts/test-code-mode.ts"
  - "scripts/workers/code-mode-caller.ts"
---

# Code mode (`run_script`)

`run_script` takes a JavaScript function body the model writes against a typed `brain` API
and runs it in a Dynamic Worker. Only what the script logs or returns reaches the model.
Engine: `src/lib/code-mode.ts` (pure); the `brain` over a `BrainContext` and the
registration: `src/tools/code-mode.ts`. Not yet measured against the plain tools on a real
host: Phase 1 of `docs/design/code-mode.md` decides whether it goes further.

- **Registered only where `env.LOADER` exists.** `pnpm setup:config` keeps the template's
  `code-mode` block (`worker_loaders`) only when `CODE_MODE` is set, because Dynamic Workers
  need the Workers Paid plan. The local runtime (`pnpm try`) has no Worker Loader and does not
  register it.
- **The sandbox holds nothing.** `globalOutbound: null` (fetch and connect throw), no `env`,
  `SANDBOX_LIMITS` on CPU and subrequests. `brain` crosses Workers RPC as a plain object whose
  functions are stubs into the MCP Worker, built from the caller's already-resolved context, so
  authorization never runs in the sandbox and needs no props.
- **Offered per person.** Where people sign in, `mayRunScripts` registers it only for an email
  address in `CODE_MODE_USERS` (`*` for everyone; unset, nobody). In static mode the operator
  has it.
- **Writes commit as the script runs** (`write`, `move`, `delete` in `BRAIN_API_METHODS`), one
  commit each, through the functions behind the tools: `writePage`, `movePage` and `deletePage`
  in `src/tools/page-writes.ts`, retry ledger included. Never write to the store from the API.
  The first write asks for the context again at `editor`, so a viewer's script can still read.
  Nothing is staged or rolled back; staging is Phase 3 of the design.
- **Every write attempted is in the reply** (`writeReport`), from the server's record and after
  the output cut. Writes run one at a time, `MAX_WRITES` a run. The harness waits for calls the
  script did not await. After the run ends no write starts, and one under way gets
  `WRITE_SETTLE_MS` before the reply calls its outcome unknown.
- **`BRAIN_API_DECLARATION` is what the model reads**, in the tool description; `pnpm
  test:code-mode` checks it names exactly `BRAIN_API_METHODS`. Change both together.
- **`brain.open` is the inbox as data.** `openItems` (`src/tools/code-mode.ts`, pure) reads the
  `BrainInbox` that `validate` with `focus: "inbox"` prints (`loadInbox`, `rankedItems`,
  `itemOf`), so the two list the same items in the same order. A date ahead, within
  `INBOX_DAYS_AHEAD`, is `coming`. Tidying is included and nothing is grouped. A partial index
  is in `warnings`. A change to
  what is open goes in `openFindings`, never here.
- **`brain.list` carries the indexed frontmatter**, each value a list, so filtering by a field
  costs one call. `read` returns the page's own frontmatter.
- **Every argument from the sandbox is untrusted.** `meteredApi` type-checks each one, caps
  `search`'s limit, and counts calls (`MAX_API_CALLS`); `runScript` adds a wall clock
  (`SCRIPT_WALL_MS`) and `formatScriptResult` cuts output at `OUTPUT_MAX_CHARS`.
- **The worker id is a hash of the modules and the caller's scope** (person and brain), because a
  warm isolate keeps its globals and must not be shared. One script reuses its isolate and counts
  once toward the billed daily total of Dynamic Workers. Output is collected per run by a
  `console` the harness passes in, so two runs in one isolate never mix lines.
- **Local workerd does not enforce `cpuMs`**: a busy loop hangs the caller. The battery pins
  only that every load passes `SANDBOX_LIMITS`; the enforcement is Cloudflare's.

Coverage: `pnpm test:code-mode` (pure checks, then real scripts in workerd through
`scripts/workers/code-mode-caller.ts`); `pnpm test:e2e-librarian` drives `brainApi` over a
real brain.
