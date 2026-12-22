---
paths:
  - "src/lib/{advisories,dated-items,since-due,findings,consolidate,probe,wiki,view-directives,server-instructions,review-checks}.ts"
  - "src/tools/{validate,review-brain,brain-reach,importer,review-inbox}.ts"
  - "brain-template/**"
  - "app/core/util.ts"
  - "app/views/Browse.tsx"
  - "scripts/{test-structure,test-consolidate,test-links,consolidate-report}.ts"
---

# OKF conformance, folder notes, and the findings loop

## Open Knowledge Format

Brains target the [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md)
(OKF v0.3). **Read the spec before asserting anything about it**: it postdates most training
data, and `okf-view` is OUR directive syntax, not part of OKF. OKF constrains: every concept is
its own `.md` file; `type:` is the one required frontmatter field (a free-form string, not a
taxonomy); `index.md` / `log.md` are reserved for listing and history; links are ordinary
markdown; consumers tolerate missing fields, unknown types and broken links.

- **One page = one concept.** A concept is the recurring named thing; a record is a dated
  occurrence. Concepts written as sections inside a folder note have no path, so they are
  unlinkable, untypeable and invisible to search and views.
- **`write_page` takes a `type` argument** (a schema slot beats prose the model may not read),
  writes it first in generated frontmatter, and falls back to a `type` in the content's own
  frontmatter.
- **A write changes only the frontmatter lines it means to.** A value outside the flat subset
  (nested, or a one-line `{ by, at }` mapping) is a `FrontmatterBlock` in `wiki.ts`: replayed
  byte for byte, never interpreted, not indexed, and never-equal to the importer. Every writer
  passes `withFrontmatter` the page it changes (`onto`) or the content it was given (`from`), and
  each key whose value did not change keeps its original lines, quoting and comments. A new
  writer that omits them reformats the page.
- **An edit to the body re-dates `generated`** (`composeUpdate`) on a page that has `generated` or
  `verified`, because OKF counts a verification only while it is no older than
  `generated.at`. A metadata edit does not, a page with neither key gains neither, and a
  `generated` the caller supplies wins. The reply says when an earlier check stopped counting.
- **`superseded_by` is a link** (`PATH_FIELDS` in `wiki.ts`): indexed, reported when broken, and
  repointed by `move_page`, like an inline link or a `[label]: target` definition. A link
  that starts with `/` resolves from the brain root and keeps that form through a move.
- **Not adopted:** no brain is scaffolded with `okf_version`, because `write_page`'s `sources`
  are bare paths from the brain root, which v0.3 reads from the page's own folder. Attested
  computations are kept verbatim and never interpreted.
- **One title resolver** (`pageTitle` in `wiki.ts`): `title:` > first body `# H1` > filename,
  or the folder's name for a folder note. Wikilinks resolve by title, so widening this widens
  what `[[Foo]]` finds. Never write a second fallback.
- **Accepted divergences:** `[[wikilinks]]` are an Isomorphic extension; `README.md` as a
  folder note is not an OKF reserved name.

## Folder notes

A folder with a direct child `index.md` (preferred) or `README.md` IS that page. Names live in
`FOLDER_NOTE_NAMES` (`src/lib/view-directives.ts`), re-exported by `app/core/util.ts`, so the
tree, the trail and the view engine cannot disagree.

- **File tree:** clicking a folder opens its note, and the note's own row is hidden; a
  note-less folder expands, and hovering offers "Add folder note" (writes `index.md` seeded
  with a directory view). **The trail does not do this:** a folder crumb always opens the tree
  at that folder, so one control never does two different things.
- `README.md` is accepted for Obsidian/GitHub-convention vaults; `index.md` is what we write.

## Telling the model (the descending-reach pattern)

A convention with no in-band signal is stated in three places, in order of reach:
`SERVER_INSTRUCTIONS` (`src/lib/server-instructions.ts`; reaches every brain, including
adopted repos with no `AGENTS.md`), the tool's own description or argument (the point of
decision), and `brain-template/AGENTS.md` (scaffolded brains). Folder notes, one-concept pages,
and "metadata is a field write" all follow it. `instructions` is sent once per connection
handshake (`initialize`, or `server/discover` on 2026-07-28), so conventions in it cannot be
per brain: they would go stale on `switch_brain`. The per-caller section the Worker appends
(`composeInstructions`) lists brains only, as a snapshot that says so.

## `validate` and `resolve`: defects vs findings

For a narrow conversation, `validate` takes `focus`. `questions` reads
`wiki/open-questions.md` from the store. Only an explicit link labeled `decision` in the
preview triggers an indexed lookup of the expected result, outcome and optional lesson.
`due` reads the indexed page list, fields and
dismissals, sharing `datesFor` with the full report. The `week` focus queries `recordWindow` for
records and loads only bounded meeting note bodies. While `recordsPending` is true
it reports incomplete coverage and withholds totals.
No focused report runs maintenance checks.
A part that could not be read is named: `openFindings` returns `warnings`, which `validate`, the
inbox and the Review screen all show, and links to other brains and drafts have their own lines
(`pnpm test:catches`). `reachableBrains` is the exception and only logs, because saying that a
finding was hidden would reveal that it quotes a brain the caller may not be able to open.
`scope: "org"` is the inbox over every brain of the organization the caller can open
(`src/tools/review-inbox.ts`, `pnpm test:consolidate` and `pnpm test:search`). `searchTargets`
picks the brains, and each is opened with the caller's own role through `getContext`, so an
item shows only where the single-brain inbox would show it. Unlike a search across brains it
reads each brain at its live revision, because dismissals live in the store: `readInboxes`
reads a few at a time within `ORG_INBOX_MS` and the reply names any brain it did not reach.
`organizationInbox` keeps one copy of a finding between two listed brains (`Finding.across`),
decided from the pair: the copy in the brain `copySide` says holds the page to fix, else the
first brain's.

The inbox, for one brain or an organization, is ordered by when a person has to act
(`SECTIONS`, `byUrgency`): overdue, newest first; the next 7 days; later, up to `days`
(`INBOX_DAYS_AHEAD`, 30); then findings to decide, by weight. `structure` items are counted
and listed only by `kind`. Its dates come from `datedItems` (`src/lib/dated-items.ts`, pure),
not from the capped lines of the due area:

- A deadline-named or configured field is listed past or ahead. **Any other field holding a
  date is listed while the date is ahead** (`renewal`, `option_ends`), so a brain declares
  nothing for it, and never once it has passed, because it is then history.
- A date that is not a `prediction-due` finding has a `follow-up:` key that opens it and
  pages past it. `resolve` refuses that key, because the date is changed on its page.
- **An `outcome` answers one date**, the check (`check_at`, else `due`; `openCheck`). A page's
  other deadline fields stay listed until the page's own status is closed or they are cleared.
- **Opening an overdue date shows what is recorded since it** (`sinceDue`,
  `src/lib/since-due.ts`): dated pages and records linked with its page, or with a page it is
  linked with, up to `MAX_SINCE`. It matches on links and dates, never on wording, and closes
  nothing: the reply asks one question and gives the write for each answer (`settleCalls`).
  It reads only that brain. The list itself does not look this up.
- A page's dates are one item, and a Decision or Commitment joins the one dated page it is
  linked with (`under`). With two candidates it joins neither.
- `owner` filters by the page's `owner` (`ownerMatches`). `"me"` is the signed-in person and is
  refused without one. The reply counts the dated items it left out for naming no owner.

Without a focus, `validate` reports two things. **Defects** (broken links, `brokenLinkReport`) have one right
answer, carry no key, and cannot be silenced. **Findings** are advisory, carry a stable
`[key]`, and can be answered with `resolve` (editor+, in `src/tools/importer.ts`). Nothing
advisory blocks a save. A third section, shown to brain admins only, counts open policy findings and
states the guard's coverage (`detectionSection`, see `write-path.md`); the findings themselves
are in the list, with keys.

- **`src/lib/findings.ts`** owns the `Finding` type, keys, and the dismissal ledger at
  `.isomorphic/review.json` in the brain. **Keys are an interface:** derived from kind plus
  the paths involved, never from the headline, so rewording or retitling never resurrects a
  dismissal. A finding about the whole brain names no paths (`FOLDER_NOTE_CONVENTION_KEY`), so
  adding a page does not either; `parseReviewLedger` reads older keys as the current one. Import findings route to the importer's per-source ledger instead.
- **`src/lib/advisories.ts`** (pure) produces the structure findings: `folderNoteSuggestions`
  (a note-less folder holding an overview-shaped page; silent otherwise),
  `inlinedConceptSuggestions` (a folder note with 4+ prose sections that should be pages,
  tuned against false positives), `typeFieldSuggestions` (inconsistency, not absence),
  `ambiguousTitleSuggestions`, `wikilinkPortabilityNote`, `staleFindings` (a passed
  `stale_after`, keyed with its date, or one that is not a date), `supersededFindings` (a
  replaced page still current, or still linked from current pages), `statusVocabularyNote`
  (one line for values outside `OKF_PAGE_STATUSES`), plus `brokenLinkReport`. Anything
  needing a `BrainContext` belongs back in the tool.
- **`predictionDueFindings`** (`advisories.ts`, pure) lists a concept page whose check date
  is on or before today and that has no non-empty `outcome`. `checkDateOf` reads the date: the
  first `check_at` (via `datePart`; unparseable values are ignored), else the first dated `due`,
  unless the page has `source_key` or `source_keys` or a closed `status`,
  `state` or `stage` (`CLOSED_STATUSES`, which includes `lost` and `won`). A page's `check_at` closes only on `outcome`. A follow-up date gets a neutral line
  ("due D (from `due`), nothing recorded") offering an outcome or a new date. `RECORD_VIEW` also accepts `due` on expectations. The line quotes `expected`. Key
  `prediction-due:<path>@<date>`, so a dismissal covers that date and re-dating raises it again. Computed on full and due-focused `validate` calls
  and never queued (the queue is for findings that take work to produce). It reads indexed
  fields, so a brain whose `indexedFields` omits `check_at` (or `due`), or a page whose `check_at` sits
  past `MAX_FIELD_KEYS_PER_PAGE`, is never raised. The Review screen (`view_review`) lists the same open
  findings and due area as rows. Only `prediction-due` counts as Due on Review. Undated
  commitments appear under Needs attention.
  Editors can record an outcome on a due row after checking
  the live page version and confirming no outcome is already present.
  **`comingDueLines`** is the same read for a check date after today and within
  `COMING_DUE_DAYS` (7): an unkeyed list opening the `validate` result (earliest first,
  at most `MAX_COMING_DUE_LINES`), not a finding, so there is nothing to
  dismiss, and a page is never in it and in `prediction-due`.
  **`dueBlock`** is the function that builds the due area the full `validate` report opens with. Its header
  is the instruction the reader acts on (answer from these lines first, give the findings
  below one line, say what is not read); with nothing due it is one line saying the same.
  `openFindings` (`src/lib/open-findings.ts`) assembles everything open (pending imports, the advisory and queued
  findings, dismissals, the due area, the feature offer, open questions, the other-dates block) and returns it
  structured (`due`, `findings`, `otherDates`, `questions`, `offer`); `renderOpenFindings` makes the two texts `validate` prints; `validate` adds only the
  link defects and tool notes around it. `openFindings` partitions: `partitionCommitments` (`findings.ts`, by the kind in the
  key) splits `prediction-due` and `undated-commitment` from the other findings after
  clustering, each group goes through `renderFindings` with its own cap, and the commitment
  group renders in the due area ahead of the coming-due lines, keyed and dismissable. The
  lines of both groups and the other-dates block name a page "title (path), owner x" (owner
  only when the page has one; the bare path when there is no title). The `write_page` reply carries
  `expectationNote` (`change-record.ts`), at most one per write: for a new Decision or
  Commitment page with no check date or `outcome`, for an update that set `expected` on a page
  with no check date, or, on a page of another type with no check date or `outcome`, when the
  text the write added matches `hasDeadlinePhrase` (by, before, until or due, then a weekday,
  month, ISO date or "next week"). A newly recorded outcome with an expectation instead
  prompts comparison. The reply quotes the current pair as data. On a landed write
  `relatedResults` adds up to three other completed, dated tests sharing an explicit claim.
  Skip this optional context above 100 candidate pages or if the lookup fails.
  After the write lands, `deferredReview` offers a linked question if
  the person chooses to revisit a difference later. The agent records it with a separate
  `write_page` on the existing questions page.
- **`openQuestions`** (`open-questions.ts`) reads the template's `wiki/open-questions.md`.
  Review and validate count all top-level bullets except checked tasks and those starting with
  strikethrough. Both show up to 20 previews of 280 characters each. Review offers editors a version-checked
  `write_page` edit for unique, complete one-line bullets. Answer others on the page.
  There is no dismissal key.
- **`otherDueLines`** (`advisories.ts`, pure) lists, unkeyed and after the due block, the dates
  kept under any other deadline-named key (`DUE_KEY` in `view-directives.ts`: a key ending in
  `_due`, `-due`, `_due_date` or `-due-date`, shared with the `display` rendering; never `check_at`, nor `due` unless an `outcome` answered a separate `check_at`) that are today, past or
  within `COMING_DUE_DAYS`, on a concept page with no `source_key` or closed value.
  Next days first, then the most recently passed; `MAX_OTHER_DUE_LINES` (40), then a tail line
  counting the rest, which are further from today. Each line is label, key, date and when; the
  header (`otherDueBlock`) states once how to move a date (read the page first, ask the person what comes next if its next step is past), how to remove one with `{key: null}`, and to ask the person first. Not a finding: these dates recur, so an outcome does not fit. Both
  lists share `capLines`.
- **`undatedCommitmentFindings`** (`advisories.ts`, pure) is the absence half of a commitment:
  a concept page whose first `type` matches `COMMITMENT_TYPE_RE` (decision or commitment),
  that says it is open (a `state` value, or a `status` value that is neither closed nor one of
  `OKF_PAGE_STATUSES`, which describe the page, not the commitment) and has no closed value in
  either key, with no `checkDateOf` date,
  no non-empty `outcome` or `revisit`, and no `source_key` or `source_keys`. A page with no
  status field raises nothing, because a brain whose decisions are records would otherwise be
  flooded. Key `undated-commitment:<path>` (the path alone, so a dismissal survives edits),
  weight 2, below `prediction-due`. The headline names the key and value the page uses and,
  when present, its `raised` date as found; nothing is computed from it. `updated` is not shown:
  it is stamped on every save. Commitment findings and the rest are each capped separately by `renderFindings`.
- **`FEATURE_OFFERS`** (`src/lib/feature-offers.ts`, pure) holds the features `validate` offers
  when a brain does not use them: at most one line (`pickOffer`), directly after the due area,
  keyed `feature-offer:<id>` with no count or date, dismissed through `resolve` like any finding.
  It is rendered apart from the findings, so it never counts in the intro or the cap. Shown to
  editors and above. Core entries go first; an `ee` entry is offered only to an organization admin
  whose organization lacks the entitlement, and `hasFeature` is read only then. `commitments`
  stays silent when commitment findings already fire (`dueBlock`'s header says what a check
  date gets instead). Every registered tool is either in an entry's `uses` or in `NO_OFFER`
  (`scripts/test-structure.ts`, with a reason), so a new tool forces the decision.
- **`src/lib/consolidate.ts`** (pure, `pnpm test:consolidate`) detects where a brain's cheap
  surface disagrees with its content: islands, orphans, note-less and hollow folder notes,
  mixed conventions, folder-echo pages, near-duplicates (bigram Jaccard with each folder's
  template and generated view rows removed, paired through an inverted index, skipped above `MAX_DUP_PAGES`, and the
  report says so), and `same-identifier` (pages sharing a value in `identityFields`: `email`
  plus `"review": {"identityFields": [...]}`). Computed, never generated: deciding costs tokens
  in the caller's session. `pnpm consolidate:report <folder>` runs it offline.
- **`src/lib/review-queue.ts`** (`pnpm test:consolidate`) is the findings queue: D1
  `review_findings` (migration 0019), for findings that take work to produce. It is derived
  state, and a decision stays a dismissal in the ledger. Visibility is per kind
  (`canSeeFinding`), and `upsertFindings` scrubs every row through the detectors. A conflict
  whose page shas no longer match is judged by the passages it quotes (`staleConflicts`,
  `conflictStanding`; `quotes`, migration 0033): listed as before while each is still on its
  page outside generated view rows, dropped when a cited page is now `deprecated`, and
  otherwise listed as "Needs rechecking" under the same key, at `RECHECK_WEIGHT` and outside
  any cluster. No conflict is withheld as a bare count. A conflict's key is the page pair
  plus a fingerprint of the disputed values (`conflictKey`), never the cluster. A cluster is a
  fact label for display (`clusterFindings` groups two or more in `validate`); `cluster:<label>`
  in `resolve` expands to one decision per member (`expandClusterDecisions`). A finding
  between two brains sits in the queue of the brain the check ran from, with that brain's page
  in `paths` and the other brain's in `other`. It quotes both, so `queueReport` shows it only
  to a viewer who can open the other brain (`reachableBrains` in `brain-reach.ts`). Its key
  names the other page by a digest (`otherPageRef`), and it is never clustered. It is listed ahead of a brain's own conflict findings
  (`ACROSS_WEIGHT`), so both copies fall inside `validate`'s cap and can be compared. Which
  side stands is computed on read from both brains' ownership declarations (`ownershipNote`
  in `ownership.ts`), never stored with the finding or decided by the model.
- **`review_brain` runs the deep passes; `validate` only reports.** Separate tools because
  hosts approve per tool and `validate` is a free read they run unasked, while a pass takes
  minutes and, for `contradictions`, model credits. What may run and `validate`'s line about
  the contradictions pass (admins only, where it can run) are `src/lib/review-checks.ts`: the
  line covers the brain's own pass and, when there is one, the latest pass between it and
  other brains (`readContradictionPassAcross`): its own against all or one brain, or another
  brain's against it. The organization's checks advance the pass against all. Each finished
  pass counts the pairs it left unchanged as covered.
  `against` on `review_brain` compares the brain with another in the same organization
  (`againstRefusal`); the caller needs admin on the first and any access to the second.
  `against: "all"` compares it with every other brain of its organization the caller can open
  (`brainsToCompare`), and names in its reply any it could not open (`resolveComparison`).
  The same pass runs on a schedule between the brains of an organization that take part
  (`BrainConfig.orgChecks`, set by `configure_brain` with `org_checks`), and at once with
  `against: "organization"` (`orgChecksRefusal`), which gates on the ORG role
  (`requiresOrg: 'admin'`, `pnpm test:scope`): see `ee.md`. A finding between two brains is
  in both queues, and `resolve` carries a dismissal to the copy (`answerLinkedFindings`).
  `configure_brain` still accepts the old `baseline_scan` / `consolidate` arguments only to
  answer with a pointer: dropped from the schema, they would make the call a layout write.
- `resolve` actions: `dismiss` / `undismiss` for structure, consolidation and policy findings
  (policy dismissals go to D1, see `write-path.md`);
  `delete` / `alias` / `suppress` / `recreate` for import findings.
- Design: `docs/design/consolidation-loop.md`, `docs/design/folder-notes-and-okf-conformance.md`.
