---
paths:
  - "src/lib/brain-import.ts"
  - "src/tools/importer.ts"
  - "scripts/{test-import,e2e-import}.ts"
---

# Bulk import (`sync_records`) and import decisions (`resolve`)

Non-destructive upsert-by-key from an external source (spreadsheet, CRM). Planner:
`src/lib/brain-import.ts` (pure, `pnpm test:import`); tools: `src/tools/importer.ts`. Spec:
`docs/design/derived-views-and-sync-prd.md` (Phase 3).

Invariants, in order:

1. **Human edits are sacred.** Only declared `source_owned` frontmatter is written; the body
   only at create.
2. **Deletions are PROPOSED, never applied**, and only when the call passes the full key
   `manifest`.
3. **No resurrection.** A per-source ledger at `.isomorphic/imports/<source>.json` records
   every key ever imported; a key whose page a human removed becomes a question, not a create.
4. **Idempotent.** An unchanged run makes no commit.

- Pages bind to keys via `source_key`; curators alias a duplicate's key onto the surviving page
  via `source_keys`. Discovery is one `brain_page_fields` query, but diffs run on
  authoritative blobs, never index values.
- At most 200 records per call (`MAX_RECORDS_PER_CALL`); one `commitOrPR` bundle (pages +
  ledger + changelog).
- A create aimed at an existing page ERRORS unless `adopt_existing: true`, which binds the
  unclaimed page (field merge + `source_key`, body untouched).
- **Open questions persist in the ledger's `pending` list** (merged chunk-safely: a call speaks
  only for its own keys; only manifest calls replace absence proposals) and `validate` lists
  them until answered.
- **Answers go through `resolve`** (`delete` / `alias` / `suppress` / `recreate`), the same tool
  that dismisses other findings. The tool was once `resolve_import`; user-facing strings must
  name `resolve`.
- `sourceOfTruth` config is parsed ('app' default; 'source' is reserved and refused).
- `pnpm test:e2e-import` runs the importer end to end offline in CI; `--github` runs it against
  a scratch repo.
- **Not built:** a reconciliation widget.

## Table proposals

The optional `table` path selects a separate `sync_records` planner. Page imports still
require `source_owned`. Table proposals carry a stable key and derived fields only, with
no page path or body. Read the declaration at the write base, parse exactly one schema
and resolve links against the active brain. An `under` path is relative to the folder
containing `records/`. Reject the whole batch on validation errors. A plain table call
is a read-only preview. Never pass these rows to the page importer.

Only `review: true` with a completed MCP form can save table rows. Bind responses to
the actor, brain, revision, table and ordered proposals. Dry runs never prompt.
Recheck identities across months, including changes on the write branch. Save to
monthly files and keep only fingerprints and decisions in `.suppressed`. Skip is
temporary. Refuse multi-file batches on stores without atomic writes.

Harvesting runs on the user's client. Discover supported tables with `list_pages`
using `tables: true`. Before extraction, pass `table`, `source`, `records: []` and
`check_keys` to `sync_records`. Only returned keys need work. This check shares the
admission identity rules, reserves nothing and never opens a form. Recheck on save.

Only explicit `stage: true` stores unattended drafts. Scope pending data by brain
and actor in the platform database, outside the rebuildable content index. Never
put draft fields in Git, logs or weekly evidence. Review with `validate` focus
`pending` and `sync_records` using `pending_batch` and empty records. Revalidate
on resume. Clear decided drafts only after commit or PR creation. Skip retains
the item, discard permits fresh extraction, and expiration never admits a row.
