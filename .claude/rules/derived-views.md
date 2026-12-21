---
paths:
  - "src/lib/{views,view-directives,view-findings}.ts"
  - "scripts/test-views.ts"
---

# Derived views (`okf-view`)

Spec: `docs/design/derived-views-and-sync-prd.md`. A page declares a computed view as a fenced
` ```okf-view ` block. Engine: `src/lib/views.ts` (index-coupled) + `src/lib/view-directives.ts`
(pure parse/segment/snapshot layer, safe for the app bundle). `pnpm test:views`.

Grammar: `kind` is the SOURCE (`backlinks` of `of`/this page; `pages`, optionally `under:
<prefix>`; `folders` = direct sub-folders of `under`, each represented by its folder note,
`under` defaulting to the page's own directory). `as` is the RENDERING (`list|table|count`).
Plus `filter`, `group-by`, `columns`, `describe`, `sort`/`order`, `label`. `kind: count` is
backlinks + `as: count`. A directory index is `kind: pages` + `under` + `group-by`.
A `filter` value is equality (one value or any of a list, case-insensitive) unless it starts
with an operator: `<`, `<=`, `>`, `>=` take a number, `YYYY-MM-DD`, `today` or a day offset
(`-30d`, `+7d`, UTC); `!=` also takes text. A missing or non-comparable field never matches a
comparison, `!=` included. `"*"` alone matches a field that is set and `"!= *"` one that is
missing or blank; a `*` anywhere else is plain text. Parsed into `ViewSpec.conditions` and matched by `matchesCondition`
(pure); `ViewContext.today` pins the date in tests.

Rendering: column headers and lowercase group values are humanized (`next_step_due` becomes
"Next step due"); `group-by` on a key that is also a list filter orders groups by that list,
otherwise alphabetically, with "(none)" last. In `display` only, `YYYY-MM-DD` cells read
"Oct 16 · in 12 days" (or "N days overdue" under a `due` / `*_due` / `*_due_date` key, `DUE_KEY` in `view-directives.ts`); the
snapshot keeps the raw value so a saved file does not change from day to day.
`FOLDER_NOTE_NAMES` lives here as the single source of truth.

- **An empty view says why** (`emptyReason` in `views.ts`), a zero count included: a field none
  of the pages it checks has, or a value none uses, with the values in use. "No matching
  pages" alone means every part of the filter matches something. A wildcard-looking value that
  matches nothing as plain text is named (`plainTextPatterns`), also beside other results. A
  filter on a key outside `indexedFields` renders as an error, since no page could match it.
- **`validate` reports the same about a folder note's views** (`viewFindings` in
  `view-findings.ts`): `view-error`, `view-filter`, and `view-gap` when two or more views over
  the same pages split them by one field and a page's value is in none of them. A page another
  view on the note shows, or that fails a filter those views all share, is not reported; one
  missing the field is not either. Values that are merely unused are not findings.
- **The record view.** `RECORD_VIEW` (`src/lib/view-directives.ts`) is the fence a claim's page
  carries to show dated backlinks. `record: expectations` enables the `due` fallback on
  non-imported expectations with no `check_at`, including closed ones with an outcome.
  The check date is projected for sorting and filtering. Missing outcomes render as
  “No outcome recorded”. Only whole wikilinks in `tests` resolving to the claim count as
  “Tests this claim”. Other rows say “Linked only”. The author supplies `lesson`.
  Plain backlink views keep their literal field semantics.
- **Claim context on plain reads.** Only explicit tests appear in the optional
  `read_page` structured summary. Share date rules with the record view. Never copy
  these excerpts into the Markdown. Only a possible match triggers reconciliation.
  Skip the summary if the index remains stale, on pages
  with their own record view, or above 1,000 indexed `tests` values per brain.
- **Three renderings from one source.** `display` (fence replaced by the live result; what
  `view_page` serves), `snapshotted` (fence + cached rendering between `okf-view:snapshot`
  markers; what is written to the file and what `read_page` serves), `stripSnapshots` (what
  `edit_page` sends the editor, so generated content never round-trips ProseMirror).
- **The snapshot is cosmetic fallback only**, for github.com and raw OKF readers. It refreshes
  only when its own page is written through our tools. Executing consumers compute live from
  the index, after `ensureFresh`.
- **Fail open everywhere:** a view failure falls back to raw content and never blocks a read or
  a save. Malformed directives render a visible note.
- `write_page` edits aimed inside a snapshot region are refused (that text regenerates on save).
