---
paths:
  - "src/lib/{brain-index,brain-repo,brain-store-github,brain-config,brain-policy,brain-pass,brain-links,links,wiki,write-coordinator}.ts"
  - "src/objects/**"
  - "src/local/**"
  - "src/db/index-schema.sql"
  - "scripts/test-{index,links,store,coordinator,objects}.ts"
  - "scripts/e2e-librarian.ts"
---

# BrainStore and the content index

## `BrainStore`: the storage seam

`src/lib/brain-repo.ts` exports `BrainStore`, the only interface between tools and a brain's
storage, and the neutral types it speaks. `githubStore(octokit)` is in
`src/lib/brain-store-github.ts`; `src/local/brain-store-fs.ts` is the git-on-disk twin.

- **Twelve operations:** `getRevision`, `writeBase`, `branchRevision`, `repoWritePolicy`,
  `listTree`, `fetchPages`, `readFile`, `readBinary`, `findOpenConfigPr`, `listCommits`, `write`,
  `commitOrPR`. It is what the tools do, not a general storage abstraction. A store that
  answers from an earlier read (the Drive store's one listing) also has `refresh`, which
  `copyStep` calls before its last look at the source.
- **Neutral vocabulary.** A brain is addressed by a `BrainLocator`; its state is a `Revision`
  whose `id` is opaque (compare, never parse; a commit sha on GitHub, a working-tree digest on
  fs) and whose `snapshot` is backend-private; a listed file is a `FileEntry` with an opaque
  `version`, the same tag `readFile` and `readBinary` report for it. Keep git words (commit, tree, blob) inside the store implementations.
- **Each store declares `capabilities`** (`StoreCapabilities`: `atomicWrite`, `proposals`,
  `history`). Branch on those, never on which store you hold. Every store is built through
  `defineStore`, which makes a store without `proposals` refuse pull-request mode.
- **A write returns each file's version tag** (`WriteResult.versions`, which a direct
  `commitOrPR` reports as `WriteOutcome.landed` with the new revision): the same value `listTree`
  reports for that file afterwards. The GitHub store uses the blob id (`gitBlobSha`), the fs
  store a size and mtime token, the SQL store (`sqlBrainStore`, `src/lib/brain-store-sql.ts`,
  over `BrainFilesObject` in the objects Worker) the sequence number of the commit that last changed the file, the Drive store the md5 Drive reports; a tag is opaque everywhere else. `pnpm test:store` runs this contract against every backend.
- **If you reach for `ctx.octokit` while touching a brain's CONTENT, it belongs on the store.**
  A raw octokit call in a content path compiles and fails at runtime on the fs backend.
  `octokit` stays on the context (optional) only for GitHub-as-platform calls in
  `src/tools/brains.ts` behind `githubClient(ctx)`: create a repo, list an installation's repos,
  check a repo exists.
- **`write` atomicity is load-bearing.** "An edit batch is never half-applied" rests on
  the ref not moving unless the whole bundle committed, which is why a local brain is a git repo.
  A store without `atomicWrite` lands its bundles through the write coordinator
  (`src/lib/write-coordinator.ts`, `pnpm test:coordinator`): one bundle at a time per brain,
  journaled with each file's prior and intended content, rolled back on failure, and settled by
  the next call after an interruption. A bundle holds at most `MAX_BUNDLE_BYTES` of content,
  counting what it replaces, and a larger one is refused before anything is written. Deployed, it is a Durable Object per brain in the objects
  Worker (`src/objects/worker.ts`, journal in its SQLite via `sqlJournal`, `pnpm test:objects`),
  reached through `objectWriteCoordinator` over the `WRITE_COORDINATOR` binding; locally,
  `inMemoryWriteCoordinator`.
  The Drive store is the one store that uses it, through `driveAccess` in `worker.ts`.
- **A `FileBackend` crosses Workers RPC.** Pass a plain object (its functions become stubs that
  call back into the MCP Worker, so the object holds no credential) with a `storage` naming what
  it reaches; a journal entry is settled only through the same storage. A thrown error crosses
  as a plain `Error` keeping `name` and own properties; `backendFromRpc` (inside the object) and
  `objectWriteCoordinator` (outside) rebuild a `WriteConflictError` from it, so the coordinator
  between them tests with `instanceof`.
- **The Drive store** (`driveBrainStore`, `src/lib/brain-store-drive.ts`) keeps a brain in a
  Google Drive folder (`brains.storage_root`), opened by `openStorage` for a brain bound to
  a `google-drive` connection.
  Drive is addressed by id and lets a folder hold two files of one name, so the store lists
  the folder tree once per store (`listDrive`, build a store per request) and resolves paths
  through that; the oldest file holds a contested path and the rest are `duplicates`. Its
  revision is a digest of the listing. Drive has no conditional write: a write checks each
  file against the revision it was planned on, then again by a metadata read just before the
  upload. `pnpm test:store` runs it over `scripts/fake-google-drive.ts`; nothing has run it
  against real Drive.
- `listTree` defaults to `.md` files; pass an extension filter deliberately.
- `pnpm test:index` wraps its octokit stub in the REAL `githubStore` (so `fetchPages`'s GraphQL
  batching is covered). `pnpm test:e2e-librarian --github` is the only coverage of the GitHub
  adapter against real GitHub: run it when `githubStore` changes.

## The content index (read-path backend)

`search_pages`, `find_inbound_links`, `validate`, `view_graph` and custom-tool discovery query
a derived index in D1 (`src/lib/brain-index.ts`, schema in `migrations/`).

- **Tools reach the index only through `BrainIndex`** (`ctx.index` for the brain in hand,
  `ctx.openIndex(brainId)` for another), never by passing a database to a function in
  `brain-index.ts`. Those functions are the D1 implementation behind `d1Index(db)`; the context
  builders in `worker.ts` and `local.ts` choose the database. `pnpm test:wiring` fails on a
  direct call from `src/` or `ee/`. An operation the index lacks goes on the interface.
- **The index lives in its own database, `INDEX_DB`** (`indexFor`; the local runtime keeps
  it in its own file, `content-index.sqlite`). Schema: `migrations-index/`. No query may join
  an index table to a platform table: `pnpm test:index` runs on the index schema alone and
  the other batteries keep the two in separate databases. `disconnect_brain` resets the
  index before `forgetBrain`, and `create_brain` / `connect_brain` reset it before the brain
  row is written, because the index sits outside the platform batch. A brain dropped by
  `ensureStaticTenant` after a config change keeps its rows in `INDEX_DB`. The platform
  database still carries the four index tables from before the split: nothing reads them,
  `forgetBrain` still deletes a brain's rows from them, and a later migration drops them.
- **Declared monthly files have a separate budget.** `partitionRecords` checks the
  sibling declaration at the indexed revision before the page diff. `refreshRecords`
  reconciles up to eight monthly files per pass, independently of page limits. A
  version advances atomically with its rows and raw links. `records_pending` keeps
  reconciliation running at an unchanged head. Changes under `records/` skip direct
  write-through. Index migrations 0003 and 0004 are required before the cutover.
  Never add the three record tables to platform purge statements.
- **The index is a derived cache, NEVER the source of truth.** Every read calls
  `index.ensureFresh(store, repo, config)`, which compares the branch head to
  `brain_index_meta.indexed_commit_sha` and reindexes changed pages (diffing blob shas) before
  serving. Edits made outside our tools are therefore never missed. There is deliberately no
  webhook: the read-time guard is the correctness mechanism.
- **Keyed by `brainId`, the brain's primary key (`brains.brain_id`), never by where it is
  stored or what it is called.** `brainRefs` (`src/lib/orgs.ts`) sets it; the handle a tool
  or the app passes is `activeBrain.id`, a separate name. The write-retry ledger and usage
  use the same key. The local runtime keys each folder's own index `local/<folder>`.
- **Links are stored raw and resolved at QUERY time** (`loadResolvedGraph`). What a markdown
  link MEANS is one pure rule in `src/lib/links.ts` (page, non-page file, broken, or
  unresolved), shared by the index and the dev harness so they cannot drift. Non-page content
  files (images, PDFs) are real references, kept apart from page edges.
- **Links between brains are web addresses** (`src/lib/brain-links.ts`), found in the stored page
  text when `validate` runs (`index.brainLinks`), never rows in `brain_links`. The viewer and
  `validate` share `parseBrainLink`.
- **Wikilinks: three lanes, one key** (`wikilinkKey`, `buildWikilinkIndex`, `resolveWikilink`
  in `wiki.ts`). The table and the lookup use the same key function, in order: path (every
  multi-segment suffix) → filename → title; ties go to the first page in path order. The app
  viewer calls the same functions, because a link the viewer refuses must be one `validate`
  reports.
- **Link extraction skips code** (`maskCode`): `[[Name]]` in a fence or backticks is an example.
- **`fetchPages` (GraphQL, 100 per request) is the indexer's fetch engine.** `MAX_SCAN_PAGES`
  (5000, `brain-repo.ts`) is a memory/time bound.
- **The write path finds affected pages through the index** (`backlinksTo`, via
  `fetchInboundLinkersForPaths` / `inboundRefs` in `page-writes.ts`), then fetches those blobs
  fresh. Bounded by inbound links, not brain size. `backlinksTo` returns one `count`: use it,
  not `mdCount + wikiCount`.
- **Writes are WRITE-THROUGH.** A successful direct commit upserts rows for exactly the pages it
  touched (`index.writeThrough`, called from `commitBundle`) and advances `indexed_commit_sha`,
  in ONE conditional D1 transaction that no-ops if the index moved. Bundles over the
  40-statement budget, PR writes, and the fs backend skip it and reconcile on the next read.
  Failures are swallowed: the commit is the fact. Each row's `blob_sha` is the version tag the
  write returned; a page without one skips write-through.
- **Queryable frontmatter** (`brain_page_fields`): every scalar or list-of-scalar key, capped
  per page (`MAX_FIELD_KEYS_PER_PAGE`); optional `indexedFields` in `.isomorphic.json`
  restricts. Nested frontmatter blocks are not indexed.
- **`INDEX_SCHEMA_VERSION` (7) bumps trigger a lazy rebuild from stored content**
  (`rebuildDerivedFromStore`: titles, fields, links and search text, no refetch). Bump it when stored rows
  would be wrong under new derivation rules.
- **No unbounded work in one read.** `rebuildDerivedFromStore` walks `REBUILD_PAGE_BUDGET`
  pages per request from `rebuild_cursor` and advances `schema_version` only at the end;
  `incrementalReindex` fetches at most `REINDEX_PAGE_BUDGET` pages and leaves
  `indexed_commit_sha` alone if unfinished. An over-long pass does not degrade to slow, it
  degrades to a brain that can never be read (it hits the host's tool timeout and restarts
  forever). **Any new whole-brain pass: budget, cursor, advance the marker only when done.**
  Its run state goes in `brain_passes` through `src/lib/brain-pass.ts` (`readPass`,
  `continuePass`, `savePass`), one row per brain per kind (`consolidation`, `policy-baseline`);
  don't add a table per pass. (A files object's backup keeps its place in the object's own
  SQLite, `src/lib/brain-backup.ts`: the objects Worker has no D1.) What a pass last checked, item by item, goes in
  `brain_pass_items` (`readPassItems`, `savePassItems`, each row a `PassItem`), so a later pass can skip unchanged items.
- The local runtime's `getRevision` reports a digest of the working tree; `listCommits` reports
  git shas.
