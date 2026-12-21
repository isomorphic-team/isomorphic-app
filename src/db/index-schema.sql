-- Brain content index — the read-path backend for search / graph / backlinks /
-- validate. It is a DERIVED CACHE, never the source of truth: the GitHub repo is.
-- The index is reconciled against the repo HEAD on every read (see ensureFresh in
-- src/lib/brain-index.ts) — if HEAD moved since indexed_commit_sha, the changed
-- pages are reindexed before the read is served, so a query can never return
-- content that is stale relative to the branch it claims to reflect.
--
-- Why it exists: fetching and parsing every page from GitHub per call is bounded by
-- the Worker subrequest budget and costs hundreds of ms; a query here is one or two
-- local D1 statements, unbounded by page count.
--
-- Keyed by brain_id = "owner/repo", universal across identity modes (authjs orgs,
-- the github tenant row, static), so it needs nothing from the org tables.
--
-- REFERENCE ONLY: the current shape, gathered in one place for reading. The
-- canonical schema is `migrations/` (wrangler's migrations framework): apply it
-- locally with `pnpm db:migrate`; the deploy workflow applies it to the remote
-- database. Never apply this file to a database.

-- One row per indexed brain: the commit the index currently reflects, plus whether
-- the last build hit the page ceiling (MAX_SCAN_PAGES) so reads can still say so.
CREATE TABLE IF NOT EXISTS brain_index_meta (
  brain_id            TEXT PRIMARY KEY,   -- "owner/repo"
  indexed_commit_sha  TEXT,               -- HEAD commit the index reflects; NULL = never built
  truncated           INTEGER DEFAULT 0,  -- 1 if the brain exceeded MAX_SCAN_PAGES at build time
  updated_at          INTEGER,            -- ms epoch of the last (re)index
  schema_version      INTEGER NOT NULL DEFAULT 0,  -- INDEX_SCHEMA_VERSION the rows were built with
  records_pending     INTEGER NOT NULL DEFAULT 0,
  rebuild_cursor      TEXT                -- mid-rebuild resume point (last path done); NULL = not mid-rebuild
);

-- One row per content page. `content` is the full file text (incl. frontmatter),
-- so search matches lines exactly as the old live scan did. `blob_sha` is the git
-- blob sha, used to detect which pages changed for incremental reindexing.
CREATE TABLE IF NOT EXISTS brain_pages (
  brain_id  TEXT NOT NULL,
  path      TEXT NOT NULL,
  title     TEXT,
  blob_sha  TEXT NOT NULL,
  content   TEXT NOT NULL,
  search_content TEXT, -- optional FTS override without generated snapshots
  PRIMARY KEY (brain_id, path)
);
CREATE INDEX IF NOT EXISTS brain_pages_brain_idx ON brain_pages (brain_id);

-- One row per DISTINCT link written in a page (markdown link or [[wikilink]]),
-- with an occurrence count. Links are stored RAW (as written) and resolved to a
-- target page at QUERY time against the current brain_pages set — so adding or
-- removing a page automatically fixes/breaks inbound links without reprocessing
-- the pages that point at it. That keeps incremental reindexing correct without a
-- whole-brain re-resolve on every change.
CREATE TABLE IF NOT EXISTS brain_links (
  brain_id    TEXT NOT NULL,
  source      TEXT NOT NULL,   -- page path the link is written in
  raw_target  TEXT NOT NULL,   -- link as written (md href, or wikilink text)
  kind        TEXT NOT NULL,   -- 'md' | 'wiki'
  cnt         INTEGER NOT NULL DEFAULT 1,  -- occurrences in that page (preserves backlink counts)
  PRIMARY KEY (brain_id, source, raw_target, kind)
);
CREATE INDEX IF NOT EXISTS brain_links_brain_idx ON brain_links (brain_id);

-- Queryable frontmatter (FR-2, derived-views PRD): one row per (page, key, value).
-- ALL scalar and list-of-scalar keys are indexed by default (hard caps in
-- brain-index.ts bound rows per page); `indexedFields` in .isomorphic.json can
-- optionally restrict the set. List fields get one row per element so views can
-- filter element-wise. value_num is set when the value parses as a number.
CREATE TABLE IF NOT EXISTS brain_page_fields (
  brain_id  TEXT NOT NULL,
  path      TEXT NOT NULL,
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  value_num REAL,
  PRIMARY KEY (brain_id, path, key, value)
);
CREATE INDEX IF NOT EXISTS brain_page_fields_query_idx
  ON brain_page_fields (brain_id, key, value);
-- Derived only. Keep source positions so conflicting keys remain detectable.
CREATE TABLE brain_record_shards (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  period TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  invalid INTEGER NOT NULL,
  PRIMARY KEY (brain_id, path)
);
CREATE INDEX record_month ON brain_record_shards(brain_id, period);

CREATE TABLE brain_records (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  table_path TEXT NOT NULL,
  record_key TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  fields TEXT NOT NULL,
  prose TEXT NOT NULL,
  PRIMARY KEY (brain_id, path, ordinal)
);
CREATE INDEX record_dates ON brain_records(brain_id, occurred_at);
CREATE INDEX record_identity ON brain_records(brain_id, table_path, record_key);

CREATE TABLE brain_record_links (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  raw_target TEXT NOT NULL,
  cnt INTEGER NOT NULL,
  PRIMARY KEY (brain_id, path, ordinal, kind, raw_target)
);
CREATE INDEX record_targets ON brain_record_links(brain_id, kind, raw_target);
