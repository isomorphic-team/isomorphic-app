// Brain content index — the read-path backend for search / graph / backlinks /
// validate. Worker-safe (no node:*): reachable from worker.ts and the tools.
//
// THE INDEX IS A DERIVED CACHE, NOT THE SOURCE OF TRUTH — the GitHub repo is.
// Every read calls ensureFresh() first, which compares the repo's branch HEAD to
// the commit the index reflects (brain_index_meta.indexed_commit_sha):
//   - HEAD unchanged  → serve from the index (one cheap getRef, then D1 queries).
//   - HEAD moved      → reindex the changed pages (diff blob shas), then serve.
// So a query can never return content stale relative to the branch, even when the
// repo was edited outside our tools (github.com, another agent, a merged PR). The
// index just makes reads fast and unbounded; correctness rides on the HEAD guard.
//
// Design notes:
//   - Links are stored RAW and resolved to targets at QUERY time (loadResolvedGraph)
//     against the current page set, so adding/removing a page fixes/breaks inbound
//     links with no whole-brain re-resolve. See src/db/index-schema.sql.
//   - The blob fetch reuses fetchPages (batched GraphQL), so a (re)build costs
//     ceil(changedPages / 100) subrequests, not one per page.

import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
	type BrainLocator,
	type FileEntry,
	type BrainStore,
	MAX_SCAN_PAGES
} from './brain-repo.ts';
import { withoutGeneratedRows } from './view-directives.ts';
import { partitionRecords, refreshRecords } from './record-refresh.ts';
import {
	challengeRows,
	hasObservation,
	observationRows,
	linkedRecords,
	recordIdentities,
	recordWindow,
	queryRecords,
	type RecordQuery
} from './record-index.ts';
import { testsClaim } from './claim-record.ts';
import { brainLinksIn } from './brain-links.ts';
import { classifyMdLink } from './links.ts';
import { BRAIN_INDEX_TABLES } from './brain-forget.ts';
import { searchIndexFts } from './search-fts-index.ts';
import { MAX_SEARCH_TERMS } from './search-fts.ts';
import { timedSearch } from './search-engine.ts';
import { type BrainConfig, CONFIG_PATH, isContentPath, loadIndexConfig } from './brain-config.ts';
import {
	parseFrontmatter,
	extractLinks,
	isFrontmatterBlock,
	pageTitle,
	buildWikilinkIndex,
	resolveWikilink,
	wikilinkKey,
	wikilinkTargetName,
	slugOf
} from './wiki.ts';
import {
	DEFAULT_SEARCH_OPTIONS,
	tokenizeQuery,
	mergeBrainResults,
	type BrainSearchHit,
	type SearchResult
} from './search.ts';

// Version of the index's ROW SHAPE (not the D1 schema — migrations handle that).
// Bumped when (re)indexing starts producing rows older builds lack, so brains
// indexed before the bump lazily rebuild the missing rows from the page content
// already stored in brain_pages — no GitHub refetch. v1: brain_page_fields.
// v2: nested frontmatter is preserved verbatim rather than flattened (see wiki.ts),
// so it no longer produces field rows — brains indexed at v1 hold mangled rows for
// those keys ("resource: /source/x.md" as a value) which a filter could still match.
// v3: titles resolve via pageTitle (frontmatter title > body H1 > folder/filename),
// so stored titles from v1/v2 can disagree with what the page calls itself.
// v4: link extraction skips code spans and fenced blocks, so v1–v3 link rows hold
// "links" that were only ever syntax examples.
// v5: YAML shapes earlier builds misread (a list at its key's indent, a `>` scalar, a
// quoted list item holding a comma, `null`) now produce field rows, and a flow mapping
// no longer does.
// v6: reference-style link definitions, `<bracketed>` destinations and `superseded_by` are
// link rows.
// v7: FTS omits generated view rows. Only pages with snapshots need a second copy.
export const INDEX_SCHEMA_VERSION = 7;

function searchContent(content: string) {
	const authored = withoutGeneratedRows(content);
	return authored === content ? null : authored;
}

// ---------- shared helpers ----------

const deslug = (path: string) => slugOf(path).replace(/-/g, ' ');

// Title resolution lives in wiki.ts (pageTitle) as the single source of truth.

// A page's distinct links with occurrence counts (so backlink counts survive a
// page that links the same target twice). Extracted from the WHOLE content, so a
// link written in frontmatter counts too.
interface ParsedLink {
	rawTarget: string;
	kind: 'md' | 'wiki';
	cnt: number;
}
function parseLinks(content: string): ParsedLink[] {
	const byKey = new Map<string, ParsedLink>();
	for (const l of extractLinks(content)) {
		const key = `${l.kind}\0${l.target}`;
		const existing = byKey.get(key);
		if (existing) existing.cnt++;
		else byKey.set(key, { rawTarget: l.target, kind: l.kind, cnt: 1 });
	}
	return [...byKey.values()];
}

// ---------- frontmatter fields (FR-2, derived-views PRD) ----------
//
// Every scalar / list-of-scalar frontmatter key is indexed by default (decided
// 2026-07-22: zero-config beats an allowlist; `indexedFields` in .isomorphic.json
// optionally restricts). Hard caps bound the rows any single page can produce, so
// "index everything" stays cheap even on a hostile page.

export const MAX_FIELD_KEYS_PER_PAGE = 24;
const MAX_FIELD_VALUE_CHARS = 256;
const MAX_FIELD_LIST_ELEMENTS = 20;

interface FieldRow {
	key: string;
	value: string;
	num: number | null;
}

// A value's numeric interpretation, when it cleanly is one ("3", "-2.5"), so
// numeric fields (rank) can sort/compare numerically. Strict: `Number('')` and
// `Number('  ')` are 0, so require a digit.
function numOf(value: string): number | null {
	if (!/^-?\d/.test(value.trim())) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function fieldRowsOf(content: string, config: BrainConfig): FieldRow[] {
	const { frontmatter } = parseFrontmatter(content);
	if (!frontmatter) return [];
	const rows: FieldRow[] = [];
	const seen = new Set<string>(); // dedupe (key, value) — the table's PK
	let keys = 0;
	for (const [key, raw] of Object.entries(frontmatter)) {
		if (config.indexedFields && !config.indexedFields.includes(key)) continue;
		if (++keys > MAX_FIELD_KEYS_PER_PAGE) break;
		// Nested values are held verbatim and never interpreted, so there is nothing
		// meaningful to index or filter on — skip them rather than store a mangling.
		if (isFrontmatterBlock(raw)) continue;
		const values = Array.isArray(raw) ? raw.slice(0, MAX_FIELD_LIST_ELEMENTS) : [raw];
		for (const v of values) {
			const value = v.trim().slice(0, MAX_FIELD_VALUE_CHARS);
			if (value === '') continue;
			const dedupe = `${key}\0${value}`;
			if (seen.has(dedupe)) continue;
			seen.add(dedupe);
			rows.push({ key, value, num: numOf(value) });
		}
	}
	return rows;
}

// D1 caps statements per batch; keep chunks modest so a large full build stays
// well within limits and each batch is a single transaction.
const BATCH_CHUNK = 40;
async function runBatched(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
	for (let i = 0; i < stmts.length; i += BATCH_CHUNK) {
		await db.batch(stmts.slice(i, i + BATCH_CHUNK));
	}
}

function pageUpsert(
	db: D1Database,
	brainId: string,
	path: string,
	content: string,
	blobSha: string,
	config: BrainConfig
): D1PreparedStatement[] {
	const stmts: D1PreparedStatement[] = [
		db
			.prepare(
				`INSERT OR REPLACE INTO brain_pages (brain_id, path, title, blob_sha, content, search_content)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
			)
			.bind(brainId, path, pageTitle(path, content), blobSha, content, searchContent(content)),
		// This page's links + fields are fully replaced (the old ones are gone).
		db.prepare(`DELETE FROM brain_links WHERE brain_id = ?1 AND source = ?2`).bind(brainId, path),
		db
			.prepare(`DELETE FROM brain_page_fields WHERE brain_id = ?1 AND path = ?2`)
			.bind(brainId, path)
	];
	for (const l of parseLinks(content)) {
		stmts.push(
			db
				.prepare(
					`INSERT OR REPLACE INTO brain_links (brain_id, source, raw_target, kind, cnt)
					 VALUES (?1, ?2, ?3, ?4, ?5)`
				)
				.bind(brainId, path, l.rawTarget, l.kind, l.cnt)
		);
	}
	for (const f of fieldRowsOf(content, config)) {
		stmts.push(
			db
				.prepare(
					`INSERT OR REPLACE INTO brain_page_fields (brain_id, path, key, value, value_num)
					 VALUES (?1, ?2, ?3, ?4, ?5)`
				)
				.bind(brainId, path, f.key, f.value, f.num)
		);
	}
	return stmts;
}

// ---------- freshness guard (the read entrypoint) ----------

export interface IndexState {
	recordsPending?: boolean;
	truncated: boolean; // the brain exceeded MAX_SCAN_PAGES, so the index is partial
}

// The commit sha of a branch's tip — one subrequest, the cheap steady-state check.
// Reconcile the index with the repo HEAD, then return its state. Cheap when the
// index is already current (one getRef); does an incremental — or first-time full —
// reindex only when HEAD has moved. MUST be awaited before any index query.
export async function ensureFresh(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brainId: string,
	config: BrainConfig
): Promise<IndexState> {
	const liveSha = await store.branchRevision(repo, config.defaultBranch);
	const meta = await db
		.prepare(
			`SELECT indexed_commit_sha, truncated, schema_version, rebuild_cursor, records_pending
			 FROM brain_index_meta WHERE brain_id = ?1`
		)
		.bind(brainId)
		.first<{
			indexed_commit_sha: string | null;
			truncated: number;
			records_pending: number;
			schema_version: number;
			rebuild_cursor: string | null;
		}>();

	if (meta && !meta.records_pending && meta.indexed_commit_sha === liveSha) {
		// Content is current, but the rows may predate a row-shape bump (e.g. the
		// brain was indexed before brain_page_fields existed). Rebuild the missing
		// rows from the content already in brain_pages — no GitHub fetch. Bounded per
		// request: schema_version only advances once the walk reaches the end, so a
		// brain too big to rebuild in one request converges over successive reads
		// instead of timing out on every one of them.
		if ((meta.schema_version ?? 0) < INDEX_SCHEMA_VERSION) {
			const next = await rebuildDerivedFromStore(db, brainId, config, meta.rebuild_cursor ?? '');
			await db
				.prepare(
					`UPDATE brain_index_meta SET schema_version = ?2, rebuild_cursor = ?3 WHERE brain_id = ?1`
				)
				.bind(brainId, next === null ? INDEX_SCHEMA_VERSION : (meta.schema_version ?? 0), next)
				.run();
		}
		return { truncated: !!meta.truncated };
	}

	// Stale (or never built) → (re)index. Read the content-shape config from this
	// exact revision: a config commit can land after the request context was built,
	// and recording that commit with rows derived under the prior config would make
	// the mismatch look permanently fresh. This is one pinned blob read, not the old
	// three-call config + write-policy reload.
	const rev = await store.getRevision(repo, config.defaultBranch);
	const freshConfig = await loadIndexConfig(store, repo, rev.id, config);
	const files = (await store.listTree(repo, rev)).filter(
		(e) => e.path.endsWith('.md') && isContentPath(e.path, freshConfig)
	);
	const { pages: entries, records } = await partitionRecords(db, store, repo, brainId, files);
	const truncated = entries.length > MAX_SCAN_PAGES;

	// How the meta row should read afterwards. Both build paths are budgeted, so
	// either may finish only part of the work; the meta row has to say so honestly
	// or the next read will believe a partial index is current.
	let schemaVersion = INDEX_SCHEMA_VERSION;
	let rebuildCursor: string | null = null;
	// The sha to record. Only advance to HEAD once the index actually reflects it.
	// NULL is meaningful here (the schema's "never built"), and is what an
	// over-budget FIRST build leaves behind: rows exist, but they don't yet
	// correspond to any commit, so the next read keeps reconciling.
	let indexedSha: string | null = rev.id;

	if (!meta) {
		// First build. Bounded for the same reason the others are: a brain big enough
		// that its initial index can't be built in one request would otherwise fail,
		// write no meta row, and take the !meta path again on the next read — wedged
		// before it ever had an index, with nothing recorded to resume from.
		const built = await fullBuild(db, store, repo, brainId, entries, freshConfig);
		if (!built) indexedSha = null;
	} else {
		const reconciled = await incrementalReindex(db, store, repo, brainId, entries, freshConfig);
		if (!reconciled) indexedSha = meta.indexed_commit_sha;
		// The incremental pass only rewrote CHANGED pages' rows; on a row-shape bump
		// the unchanged pages still need their new rows built from stored content.
		if ((meta.schema_version ?? 0) < INDEX_SCHEMA_VERSION) {
			rebuildCursor = await rebuildDerivedFromStore(
				db,
				brainId,
				freshConfig,
				meta.rebuild_cursor ?? ''
			);
			if (rebuildCursor !== null) schemaVersion = meta.schema_version ?? 0;
		}
	}

	// A failed shard replacement rolls back its manifest. Keep page reads
	// usable and retry the unfinished record diff even if HEAD stays put.
	let recordsPending = true;
	try {
		recordsPending = !(await refreshRecords(db, store, repo, brainId, records));
	} catch (error) {
		console.warn(
			'[record index] refresh incomplete',
			error instanceof Error ? error.name : 'unknown error'
		);
	}
	await db
		.prepare(
			`INSERT OR REPLACE INTO brain_index_meta (brain_id, indexed_commit_sha, truncated, updated_at, schema_version, rebuild_cursor, records_pending)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
		)
		.bind(
			brainId,
			indexedSha,
			truncated ? 1 : 0,
			Date.now(),
			schemaVersion,
			rebuildCursor,
			recordsPending ? 1 : 0
		)
		.run();

	return { truncated, recordsPending };
}

// How many pages one request will rebuild derived rows for. An unbounded inline
// rebuild makes a large brain UNREADABLE rather than slow: ~3,000 pages is ~13,000
// statements, past the host's 60s tool timeout, and a pass that never finishes never
// records its progress. Bounded, it converges: each read advances the cursor by a
// slice.
export const REBUILD_PAGE_BUDGET = 300;

// Rebuild the DERIVED rows — the page title, its links, and the queryable
// frontmatter fields — for at most REBUILD_PAGE_BUDGET pages, from the content
// already stored in brain_pages. Used on a schema_version bump, where page content
// is current but what we compute FROM it has changed (v1: fields table added;
// v2: nested frontmatter no longer flattened into fields; v3: titles now resolve
// through pageTitle; v4: link extraction skips code; v5: more YAML shapes read;
// v6: more link forms read). No GitHub refetch: content
// is local.
//
// Walks pages in path order starting AFTER `cursor`. Returns the cursor to resume
// from, or null when the brain is fully rebuilt. Each page's rows are cleared
// per-path rather than by one brain-wide DELETE, so a partial pass leaves the
// pages it already did intact and re-running a slice is idempotent.
async function rebuildDerivedFromStore(
	db: D1Database,
	brainId: string,
	config: BrainConfig,
	cursor: string
): Promise<string | null> {
	const rows = await db
		.prepare(
			`SELECT path, content FROM brain_pages
			 WHERE brain_id = ?1 AND path > ?2 ORDER BY path LIMIT ?3`
		)
		.bind(brainId, cursor, REBUILD_PAGE_BUDGET)
		.all<{ path: string; content: string }>();
	if (rows.results.length === 0) return null;

	const stmts: D1PreparedStatement[] = [];
	for (const r of rows.results) {
		stmts.push(
			db
				.prepare(
					`UPDATE brain_pages SET title = ?3, search_content = ?4 WHERE brain_id = ?1 AND path = ?2`
				)
				.bind(brainId, r.path, pageTitle(r.path, r.content), searchContent(r.content)),
			db
				.prepare(`DELETE FROM brain_links WHERE brain_id = ?1 AND source = ?2`)
				.bind(brainId, r.path),
			db
				.prepare(`DELETE FROM brain_page_fields WHERE brain_id = ?1 AND path = ?2`)
				.bind(brainId, r.path)
		);
		for (const l of parseLinks(r.content)) {
			stmts.push(
				db
					.prepare(
						`INSERT OR REPLACE INTO brain_links (brain_id, source, raw_target, kind, cnt)
						 VALUES (?1, ?2, ?3, ?4, ?5)`
					)
					.bind(brainId, r.path, l.rawTarget, l.kind, l.cnt)
			);
		}
		for (const f of fieldRowsOf(r.content, config)) {
			stmts.push(
				db
					.prepare(
						`INSERT OR REPLACE INTO brain_page_fields (brain_id, path, key, value, value_num)
						 VALUES (?1, ?2, ?3, ?4, ?5)`
					)
					.bind(brainId, r.path, f.key, f.value, f.num)
			);
		}
	}
	await runBatched(db, stmts);

	// A short page short-circuits the walk: fewer rows than asked for means this was
	// the last slice.
	if (rows.results.length < REBUILD_PAGE_BUDGET) return null;
	return rows.results[rows.results.length - 1].path;
}

// First-time build: wipe any stragglers for this brain and insert its pages, up to
// REINDEX_PAGE_BUDGET of them. Returns false when the brain has more pages than
// that, i.e. rows landed but the index does not yet cover HEAD — the caller records
// a NULL indexed_commit_sha and the next read continues through incrementalReindex,
// which sees the already-stored pages and only fetches the rest.
async function fullBuild(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brainId: string,
	entries: FileEntry[],
	config: BrainConfig
): Promise<boolean> {
	const complete = entries.length <= REINDEX_PAGE_BUDGET;
	const take = complete ? entries : entries.slice(0, REINDEX_PAGE_BUDGET);
	const { pages } = await store.fetchPages(repo, take);
	const shaByPath = new Map(take.map((e) => [e.path, e.version]));
	const stmts: D1PreparedStatement[] = [
		db.prepare(`DELETE FROM brain_pages WHERE brain_id = ?1`).bind(brainId),
		db.prepare(`DELETE FROM brain_links WHERE brain_id = ?1`).bind(brainId),
		db.prepare(`DELETE FROM brain_page_fields WHERE brain_id = ?1`).bind(brainId)
	];
	for (const p of pages) {
		stmts.push(...pageUpsert(db, brainId, p.path, p.content, shaByPath.get(p.path) ?? '', config));
	}
	await runBatched(db, stmts);
	return complete;
}

// How many changed pages one request will re-fetch and re-upsert. Same reasoning
// as REBUILD_PAGE_BUDGET: a brain that has drifted by thousands of pages (a long
// gap since the last successful read, or a bulk import) must not need a single
// request big enough to reconcile all of it, because that request just times out
// and the index never advances. Over budget, the pass reports incomplete, the
// indexed commit sha is left alone, and the next read picks up the remainder.
export const REINDEX_PAGE_BUDGET = 600;

// Incremental: re-fetch only pages whose blob sha changed (added or modified) and
// drop pages that disappeared. Inbound links to a dropped page are left in place —
// they simply stop resolving at query time and correctly surface as broken.
//
// Returns false when the changed set exceeded REINDEX_PAGE_BUDGET, i.e. the index
// is closer to HEAD but not yet at it.
async function incrementalReindex(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brainId: string,
	entries: FileEntry[],
	config: BrainConfig
): Promise<boolean> {
	const stored = await db
		.prepare(`SELECT path, blob_sha FROM brain_pages WHERE brain_id = ?1`)
		.bind(brainId)
		.all<{ path: string; blob_sha: string }>();
	const storedSha = new Map(stored.results.map((r) => [r.path, r.blob_sha]));
	const livePaths = new Set(entries.map((e) => e.path));

	const allChanged = entries.filter((e) => storedSha.get(e.path) !== e.version);
	const complete = allChanged.length <= REINDEX_PAGE_BUDGET;
	// Deletions are cheap (no fetch), so they always land in full on the first pass.
	const changed = complete ? allChanged : allChanged.slice(0, REINDEX_PAGE_BUDGET);
	const removed = [...storedSha.keys()].filter((p) => !livePaths.has(p));

	const stmts: D1PreparedStatement[] = [];
	for (const path of removed) {
		stmts.push(
			db.prepare(`DELETE FROM brain_pages WHERE brain_id = ?1 AND path = ?2`).bind(brainId, path),
			db.prepare(`DELETE FROM brain_links WHERE brain_id = ?1 AND source = ?2`).bind(brainId, path),
			db
				.prepare(`DELETE FROM brain_page_fields WHERE brain_id = ?1 AND path = ?2`)
				.bind(brainId, path)
		);
	}
	if (changed.length) {
		const { pages } = await store.fetchPages(repo, changed);
		const shaByPath = new Map(changed.map((e) => [e.path, e.version]));
		for (const p of pages) {
			stmts.push(
				...pageUpsert(db, brainId, p.path, p.content, shaByPath.get(p.path) ?? '', config)
			);
		}
	}
	await runBatched(db, stmts);
	return complete;
}

// Write-through: fold one of our own commits into the index instead of leaving the
// next read to reconcile it. The caller holds the revision the write was based on,
// the one it landed, the exact content of every page the bundle touched, and the
// version tag the store gave each written file, so this upserts those rows and
// advances indexed_commit_sha. The read an agent makes to
// verify a write then costs one getRef instead of an incremental reindex.
//
// Only when provably safe: the index must already be CURRENT at the write's base
// revision (otherwise other pages changed under us and the next read reconciles as
// usual) and not mid schema-rebuild. Never applies on the PR path — the caller only
// receives a landed revision for a direct write. Returns whether the index advanced.
// Fail-open by contract: the commit has landed regardless, and callers swallow
// errors; a missed write-through only costs one reconcile.
export async function writeThroughIndex(
	db: D1Database,
	brainId: string,
	config: BrainConfig,
	baseSha: string,
	landedSha: string,
	writes: { path: string; content: string; encoding?: string }[],
	deletes: string[],
	versions: Record<string, string>
): Promise<boolean> {
	// Shard and declaration changes can move a file between indexes. The
	// next refresh must see the complete tree before advancing either.
	if ([...writes.map((w) => w.path), ...deletes].some((p) => /(?:^|\/)records\//.test(p)))
		return false;
	const meta = await db
		.prepare(
			`SELECT indexed_commit_sha, schema_version, rebuild_cursor
			 FROM brain_index_meta WHERE brain_id = ?1`
		)
		.bind(brainId)
		.first<{
			indexed_commit_sha: string | null;
			schema_version: number;
			rebuild_cursor: string | null;
		}>();
	if (!meta || meta.indexed_commit_sha !== baseSha) return false;
	if (meta.schema_version !== INDEX_SCHEMA_VERSION || meta.rebuild_cursor) return false;

	// Only content pages are indexed rows; the log, config, ledgers and attachments
	// in the same bundle are invisible to the index, so they need no rows — the sha
	// still advances past them.
	const isPage = (p: string) => p.endsWith('.md') && isContentPath(p, config);
	const pageWrites = writes.filter((w) => isPage(w.path) && w.encoding !== 'base64');
	// A page without a tag would be stored with one the next diff cannot match.
	if (pageWrites.some((w) => !versions[w.path])) return false;
	const stmts: D1PreparedStatement[] = [];
	for (const w of pageWrites) {
		// Every mutation carries the same generation guard. D1 executes one batch as
		// one transaction, so a concurrent reconcile/write either leaves this base
		// current and the whole replacement lands, or makes every statement a no-op.
		stmts.push(
			db
				.prepare(
					`INSERT OR REPLACE INTO brain_pages (brain_id, path, title, blob_sha, content, search_content)
					 SELECT ?1, ?2, ?3, ?4, ?5, ?8 WHERE EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?6
					     AND schema_version = ?7 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(
					brainId,
					w.path,
					pageTitle(w.path, w.content),
					versions[w.path],
					w.content,
					baseSha,
					INDEX_SCHEMA_VERSION,
					searchContent(w.content)
				),
			db
				.prepare(
					`DELETE FROM brain_links WHERE brain_id = ?1 AND source = ?2 AND EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?3
					     AND schema_version = ?4 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(brainId, w.path, baseSha, INDEX_SCHEMA_VERSION),
			db
				.prepare(
					`DELETE FROM brain_page_fields WHERE brain_id = ?1 AND path = ?2 AND EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?3
					     AND schema_version = ?4 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(brainId, w.path, baseSha, INDEX_SCHEMA_VERSION)
		);
		for (const l of parseLinks(w.content)) {
			stmts.push(
				db
					.prepare(
						`INSERT OR REPLACE INTO brain_links (brain_id, source, raw_target, kind, cnt)
						 SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (
						   SELECT 1 FROM brain_index_meta
						   WHERE brain_id = ?1 AND indexed_commit_sha = ?6
						     AND schema_version = ?7 AND rebuild_cursor IS NULL
						 )`
					)
					.bind(brainId, w.path, l.rawTarget, l.kind, l.cnt, baseSha, INDEX_SCHEMA_VERSION)
			);
		}
		for (const f of fieldRowsOf(w.content, config)) {
			stmts.push(
				db
					.prepare(
						`INSERT OR REPLACE INTO brain_page_fields (brain_id, path, key, value, value_num)
						 SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (
						   SELECT 1 FROM brain_index_meta
						   WHERE brain_id = ?1 AND indexed_commit_sha = ?6
						     AND schema_version = ?7 AND rebuild_cursor IS NULL
						 )`
					)
					.bind(brainId, w.path, f.key, f.value, f.num, baseSha, INDEX_SCHEMA_VERSION)
			);
		}
	}
	for (const p of deletes) {
		if (!isPage(p)) continue;
		stmts.push(
			db
				.prepare(
					`DELETE FROM brain_pages WHERE brain_id = ?1 AND path = ?2 AND EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?3
					     AND schema_version = ?4 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(brainId, p, baseSha, INDEX_SCHEMA_VERSION),
			db
				.prepare(
					`DELETE FROM brain_links WHERE brain_id = ?1 AND source = ?2 AND EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?3
					     AND schema_version = ?4 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(brainId, p, baseSha, INDEX_SCHEMA_VERSION),
			db
				.prepare(
					`DELETE FROM brain_page_fields WHERE brain_id = ?1 AND path = ?2 AND EXISTS (
					   SELECT 1 FROM brain_index_meta
					   WHERE brain_id = ?1 AND indexed_commit_sha = ?3
					     AND schema_version = ?4 AND rebuild_cursor IS NULL
					 )`
				)
				.bind(brainId, p, baseSha, INDEX_SCHEMA_VERSION)
		);
	}
	stmts.push(
		db
			.prepare(
				`UPDATE brain_index_meta
				 SET indexed_commit_sha = ?2,
				     truncated = CASE WHEN (
				       SELECT COUNT(*) FROM brain_pages WHERE brain_id = ?1
				     ) > ?3 THEN 1 ELSE 0 END,
				     updated_at = ?4
				 WHERE brain_id = ?1 AND indexed_commit_sha = ?5
				   AND schema_version = ?6 AND rebuild_cursor IS NULL`
			)
			.bind(brainId, landedSha, MAX_SCAN_PAGES, Date.now(), baseSha, INDEX_SCHEMA_VERSION)
	);

	// A single D1 batch is one transaction. Never split write-through across
	// transactions: a partial page replacement whose blob sha already advanced can
	// look unchanged to incremental reconciliation. Oversized bundles skip
	// write-through and reconcile on the next read.
	if (stmts.length > BATCH_CHUNK) return false;
	const results = await db.batch(stmts);
	const final = results[results.length - 1] as { meta?: { changes?: number } } | undefined;
	return (final?.meta?.changes ?? 0) > 0;
}

// Drop a brain's index entirely so the next ensureFresh does a FULL rebuild. Needed
// when the CONTENT SHAPE changes (e.g. .isomorphic.json contentRoots edited): the
// content blobs are unchanged, so an incremental (sha-diff) reindex wouldn't pick up
// pages that just became in-scope. Deleting the meta row makes ensureFresh take the
// !meta → fullBuild path, which re-walks the tree against the new config.
export async function resetIndex(db: D1Database, brainId: string): Promise<void> {
	await db.batch(
		BRAIN_INDEX_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE brain_id = ?1`).bind(brainId))
	);
}

// Does this repo look like it was adopted but never told where its content lives?
// True when there's NO .isomorphic.json and markdown exists but none of it falls under
// the (default) content roots — the "connected but shows no pages" trap. Fetches the
// tree, so callers gate it on "the page list came back empty" to avoid the cost.
//
// The tree is listed WITHOUT the `.md` filter, or `.isomorphic.json` is never in it
// and a repo with a valid non-default config reads as `needsConfig: true`, whose
// remedy (configure_brain) would replace that config. GitHub's recursive tree call
// returns every blob regardless, so listing everything costs no extra request.
export async function detectNeedsConfig(
	store: BrainStore,
	repo: BrainLocator,
	config: BrainConfig
): Promise<boolean> {
	const rev = await store.getRevision(repo, config.defaultBranch);
	const tree = await store.listTree(repo, rev, { extension: '*' });
	if (tree.some((e) => e.path === CONFIG_PATH)) return false; // author configured it explicitly
	const md = tree.filter((e) => e.path.endsWith('.md'));
	if (md.length === 0) return false; // genuinely empty repo, not a misconfig
	return !md.some((e) => isContentPath(e.path, config)); // md exists, but none is in-scope
}

// ---------- queries (call ensureFresh first) ----------

export interface ResolvedEdge {
	source: string;
	target: string;
	kind: 'md' | 'wiki';
	cnt: number;
}
export interface BrokenLink {
	source: string;
	rawTarget: string;
	kind: 'md' | 'wiki';
	target?: string; // md only: where the (missing) link resolved to
	outside?: true; // md only: the link climbs above the brain root
	brain?: string; // md only: the other brain's name, when the link names one
}
export interface ResolvedGraph {
	pages: { path: string; title: string }[];
	edges: ResolvedEdge[]; // links between two known pages (directed, with counts)
	// Links from a page to a non-page FILE under content (an image, a PDF, a CSV).
	// Kept apart from `edges` rather than merged into them, because the graph view
	// builds its nodes from `pages` alone and computes degree from `edges`: one of
	// these in that list would reference a node the renderer has no data for.
	// Backlink queries read both.
	fileEdges: ResolvedEdge[];
	broken: BrokenLink[]; // links that resolve to no page (powers validate)
}

// Pull the brain's pages + raw links and resolve every link against the current
// page set: markdown links via classifyMdLink, [[wikilinks]] by path/filename/title.
// Two D1 queries, then in-memory resolution; no
// GitHub content fetch. This is the shared primitive behind graph / backlinks /
// validate.
export async function loadResolvedGraph(
	db: D1Database,
	brainId: string,
	config: BrainConfig
): Promise<ResolvedGraph> {
	const pagesRes = await db
		.prepare(`SELECT path, title FROM brain_pages WHERE brain_id = ?1`)
		.bind(brainId)
		.all<{ path: string; title: string | null }>();
	const linksRes = await db
		.prepare(
			`SELECT source, raw_target, kind, cnt FROM brain_links WHERE brain_id = ?1
             UNION ALL
             SELECT path, raw_target, kind, sum(cnt) FROM brain_record_links
             WHERE brain_id = ?1 GROUP BY path, kind, raw_target`
		)
		.bind(brainId)
		.all<{ source: string; raw_target: string; kind: string; cnt: number }>();

	const pages = pagesRes.results.map((r) => ({ path: r.path, title: r.title ?? deslug(r.path) }));
	const pathSet = new Set(pages.map((p) => p.path));
	const wikiIndex = buildWikilinkIndex(pages);

	const edges: ResolvedEdge[] = [];
	const fileEdges: ResolvedEdge[] = [];
	const broken: BrokenLink[] = [];
	for (const l of linksRes.results) {
		const kind = l.kind === 'wiki' ? 'wiki' : 'md';
		if (kind === 'md') {
			// The rule itself lives in links.ts, pure, so the dev harness resolves links
			// exactly the way this does.
			const c = classifyMdLink(l.source, l.raw_target, config, (p) => pathSet.has(p));
			if (c.outside) {
				broken.push({ source: l.source, rawTarget: l.raw_target, kind, outside: true });
				continue;
			}
			const target = c.target!;
			if (c.kind === 'page') edges.push({ source: l.source, target, kind, cnt: l.cnt });
			// Non-page files are kept out of `edges` (see ResolvedGraph). move_page
			// repoints them and delete_page warns about them.
			else if (c.kind === 'file') fileEdges.push({ source: l.source, target, kind, cnt: l.cnt });
			else if (c.kind === 'broken')
				broken.push({ source: l.source, rawTarget: l.raw_target, kind, target });
		} else {
			// [[#Section]] is an anchor within the linking page — nothing to resolve,
			// and not a broken link either.
			if (!wikilinkKey(wikilinkTargetName(l.raw_target))) continue;
			const target = resolveWikilink(wikiIndex, l.raw_target);
			if (target) edges.push({ source: l.source, target, kind, cnt: l.cnt });
			else broken.push({ source: l.source, rawTarget: l.raw_target, kind });
		}
	}
	return { pages, edges, fileEdges, broken };
}

/**
 * Whether the index holds ANY page for this brain. One indexed row, no fetch, no
 * freshness check: the question is "has this brain ever had content", which a
 * stale index answers as well as a fresh one. `listIndexedPages` returns every
 * path and title, which for a 3,000-page brain is the wrong tool for a yes/no.
 */
export async function hasIndexedPages(db: D1Database, brainId: string): Promise<boolean> {
	const row = await db
		.prepare(`SELECT 1 AS one FROM brain_pages WHERE brain_id = ?1 LIMIT 1`)
		.bind(brainId)
		.first<{ one: number }>();
	return row !== null;
}

/** The index's blob sha per page. */
export async function readPageShas(db: D1Database, brainId: string): Promise<Map<string, string>> {
	const { results } = await db
		.prepare('SELECT path, blob_sha FROM brain_pages WHERE brain_id = ?1')
		.bind(brainId)
		.all<{ path: string; blob_sha: string }>();
	return new Map(results.map((r) => [r.path, r.blob_sha]));
}

const LINK_BATCH = 200;

// Every link to a page by its web address (brain-links.ts), read from the stored page
// text in batches: brain_links holds only links inside the brain.
export async function loadBrainLinks(
	db: D1Database,
	brainId: string
): Promise<{ source: string; href: string }[]> {
	const links: { source: string; href: string }[] = [];
	for (let after = ''; ;) {
		const { results } = await db
			.prepare(
				`SELECT path, content FROM brain_pages
				 WHERE brain_id = ?1 AND path > ?2 AND instr(content, '/b/') > 0
				 ORDER BY path LIMIT ?3`
			)
			.bind(brainId, after, LINK_BATCH)
			.all<{ path: string; content: string }>();
		for (const r of results)
			for (const href of brainLinksIn(r.content)) links.push({ source: r.path, href });
		if (results.length < LINK_BATCH) return links;
		after = results[results.length - 1].path;
	}
}

// The brain's content pages with display titles, straight from the index (no link
// resolution). Backs list_pages / browse_brain so the file tree can show titles.
// Call ensureFresh first so the list reflects the current repo.
export async function listIndexedPages(
	db: D1Database,
	brainId: string
): Promise<{ path: string; title: string }[]> {
	const res = await db
		.prepare(`SELECT path, title FROM brain_pages WHERE brain_id = ?1 ORDER BY path`)
		.bind(brainId)
		.all<{ path: string; title: string | null }>();
	return res.results.map((r) => ({ path: r.path, title: r.title ?? deslug(r.path) }));
}

// Backlinks to one page or file: which pages link in, and how (md vs wiki counts).
// `count` is the total, and is what callers should use; the md/wiki split is kept
// only for surfaces that report the two syntaxes separately to a human. Two link
// syntaxes are an authoring convenience; downstream, a link is a link, and making
// every consumer remember to add both is how one of them ends up under-counting.
export function backlinksTo(
	resolved: ResolvedGraph,
	targetPath: string
): { path: string; title: string; count: number; mdCount: number; wikiCount: number }[] {
	const titleByPath = new Map(resolved.pages.map((p) => [p.path, p.title]));
	const agg = new Map<string, { mdCount: number; wikiCount: number }>();
	// Both lists: an asset path can never collide with a page path (one ends in .md,
	// the other cannot), so scanning both is unambiguous and spares every caller from
	// having to know whether it is asking about a page or a picture.
	for (const e of [...resolved.edges, ...resolved.fileEdges]) {
		if (e.target !== targetPath || e.source === targetPath) continue;
		const a = agg.get(e.source) ?? { mdCount: 0, wikiCount: 0 };
		if (e.kind === 'md') a.mdCount += e.cnt;
		else a.wikiCount += e.cnt;
		agg.set(e.source, a);
	}
	return [...agg.entries()].map(([path, c]) => ({
		path,
		title: titleByPath.get(path) ?? path,
		count: c.mdCount + c.wikiCount,
		mdCount: c.mdCount,
		wikiCount: c.wikiCount
	}));
}

// A page's indexed frontmatter: key → values (list fields have several). Loaded
// for a bounded set of candidate paths (e.g. the backlinks of one page) with
// chunked IN queries, so cost tracks the candidate count, not brain size.
export type PageFields = Map<string, string[]>;

// Every page's fields for a brain in ONE statement — for views whose candidate
// set is the whole brain (kind: pages / directory indexes), where per-path IN
// chunks would degenerate into dozens of queries. Row count is bounded by the
// per-page caps (≤ pages × 24 keys), fine to hold in memory.
export async function loadAllFields(
	db: D1Database,
	brainId: string
): Promise<Map<string, PageFields>> {
	const rows = await db
		.prepare(`SELECT path, key, value FROM brain_page_fields WHERE brain_id = ?1`)
		.bind(brainId)
		.all<{ path: string; key: string; value: string }>();
	const byPath = new Map<string, PageFields>();
	for (const r of rows.results) {
		const fields = byPath.get(r.path) ?? new Map<string, string[]>();
		fields.set(r.key, [...(fields.get(r.key) ?? []), r.value]);
		byPath.set(r.path, fields);
	}
	return byPath;
}

export async function loadFieldsFor(
	db: D1Database,
	brainId: string,
	paths: string[]
): Promise<Map<string, PageFields>> {
	const byPath = new Map<string, PageFields>();
	const CHUNK = 50; // bound per-statement bind params (D1 caps ~100)
	for (let i = 0; i < paths.length; i += CHUNK) {
		const chunk = paths.slice(i, i + CHUNK);
		const placeholders = chunk.map((_, j) => `?${j + 2}`).join(', ');
		const rows = await db
			.prepare(
				`SELECT path, key, value FROM brain_page_fields
				 WHERE brain_id = ?1 AND path IN (${placeholders})`
			)
			.bind(brainId, ...chunk)
			.all<{ path: string; key: string; value: string }>();
		for (const r of rows.results) {
			const fields = byPath.get(r.path) ?? new Map<string, string[]>();
			fields.set(r.key, [...(fields.get(r.key) ?? []), r.value]);
			byPath.set(r.path, fields);
		}
	}
	return byPath;
}

/** A page carrying a check date key, with every indexed field it has. */
export interface DatedPage {
	path: string;
	title: string;
	fields: PageFields;
}

/** The most dated pages `loadDatedPages` reads. */
export const MAX_DATED_PAGES = 400;

// Check freshness without triggering a rebuild.
async function indexCurrent(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brainId: string,
	config: BrainConfig
) {
	const liveSha = await store.branchRevision(repo, config.defaultBranch);
	const meta = await db
		.prepare(
			`SELECT indexed_commit_sha, schema_version, rebuild_cursor
			 FROM brain_index_meta WHERE brain_id = ?1`
		)
		.bind(brainId)
		.first<{
			indexed_commit_sha: string | null;
			schema_version: number;
			rebuild_cursor: string | null;
		}>();
	return !(
		!meta ||
		meta.indexed_commit_sha !== liveSha ||
		(meta.schema_version ?? 0) < INDEX_SCHEMA_VERSION ||
		meta.rebuild_cursor
	);
}

// Narrow by the page's own names first. Only a possible hit pays for branch
// verification and resolving collisions against the whole set of page titles.
// Skip oversized sets instead of silently presenting an arbitrary partial history.
async function currentTestPaths(
	db: D1Database,
	brainId: string,
	store: BrainStore,
	repo: BrainLocator,
	config: BrainConfig,
	path: string,
	title: string
): Promise<string[]> {
	const limit = 1000;
	const own = buildWikilinkIndex([{ path, title }]);
	const candidates = async () => {
		const { results } = await db
			.prepare(
				`SELECT path, value FROM brain_page_fields
 WHERE brain_id = ?1 AND key = 'tests' LIMIT ${limit + 1}`
			)
			.bind(brainId)
			.all<{ path: string; value: string }>();
		if (results.length > limit) return [];
		return results.filter((r) => r.path !== path && testsClaim([r.value], own, path));
	};
	let possible = await candidates();
	if (!possible.length) return [];
	if (!(await indexCurrent(db, store, repo, brainId, config))) {
		// Local writes leave the index behind. Reconcile once, then recheck both
		// freshness (the index can take several passes) and the link itself.
		await ensureFresh(db, store, repo, brainId, config);
		if (!(await indexCurrent(db, store, repo, brainId, config))) return [];
		possible = await candidates();
		if (!possible.length) return [];
	}
	const names = buildWikilinkIndex(await listIndexedPages(db, brainId));
	return [
		...new Set(possible.filter((r) => testsClaim([r.value], names, path)).map((r) => r.path))
	];
}

/**
 * Pages that carry `check_at` or `due` and no recorded outcome, with all their indexed fields, or null when the
 * index does not reflect the branch tip right now (never built, mid-reindex, mid-rebuild, or
 * behind a newer commit). It never reindexes: one branch-tip read, one meta read, one query
 * for the dated paths and the chunked field reads for them. For callers that answer without the index when it is not ready.
 */
export async function loadDatedPages(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brainId: string,
	config: BrainConfig
): Promise<DatedPage[] | null> {
	if (!(await indexCurrent(db, store, repo, brainId, config))) return null;
	const rows = await db
		.prepare(
			`SELECT DISTINCT p.path AS path, p.title AS title
			 FROM brain_page_fields f
			 JOIN brain_pages p ON p.brain_id = f.brain_id AND p.path = f.path
			 WHERE f.brain_id = ?1 AND f.key IN ('check_at', 'due')
			   AND NOT EXISTS (
			     SELECT 1 FROM brain_page_fields o
			     WHERE o.brain_id = f.brain_id AND o.path = f.path AND o.key = 'outcome' AND TRIM(o.value) <> ''
			   )
			 ORDER BY p.path LIMIT ${MAX_DATED_PAGES}`
		)
		.bind(brainId)
		.all<{ path: string; title: string | null }>();
	const fields = await loadFieldsFor(
		db,
		brainId,
		rows.results.map((r) => r.path)
	);
	return rows.results.map((r) => ({
		path: r.path,
		title: r.title ?? deslug(r.path),
		fields: fields.get(r.path) ?? new Map()
	}));
}

// Indexed content for a BOUNDED set of paths, straight from the index (no GitHub
// fetch). Chunked like loadFieldsFor so cost tracks the candidate count. Callers
// must keep that set small — validate passes only the brain's folder notes (one
// per folder), never the whole page list, since `content` is the full file text.
export async function loadPageContents(
	db: D1Database,
	brainId: string,
	paths: string[],
	maxBytes?: number
): Promise<Map<string, string>> {
	const byPath = new Map<string, string>();
	const CHUNK = 50; // bound per-statement bind params (D1 caps ~100)
	for (let i = 0; i < paths.length; i += CHUNK) {
		const chunk = paths.slice(i, i + CHUNK);
		const placeholders = chunk.map((_, j) => `?${j + 2}`).join(', ');
		const rows = await db
			.prepare(
				`SELECT path, content FROM brain_pages
				 WHERE brain_id = ?1 AND path IN (${placeholders}) ${maxBytes === undefined ? '' : 'AND length(CAST(content AS BLOB)) <= ?'}`
			)
			.bind(brainId, ...chunk, ...(maxBytes === undefined ? [] : [maxBytes]))
			.all<{ path: string; content: string }>();
		for (const r of rows.results) byPath.set(r.path, r.content);
	}
	return byPath;
}

// The same search over a SET of brains. Each brain runs through its own index's search,
// with its own budget, and mergeBrainResults decides the order and how the global ceiling is
// spent, so pnpm test:search can pin both without a database.
//
// What fan-out costs is not here. Every brain's index lives in the same D1 and the
// phase-1 query is a handful of booleans per matching page, so N brains are N cheap
// statements. The cost is FRESHNESS: ensureFresh is one branchRevision per brain plus
// a full reindex for any whose HEAD moved, which for a rarely-opened brain is the common
// case. So the caller decides which brains to bring up to date (search_pages does only
// the active one) rather than this function doing it for all of them.
//
// `perBrain` results ride along keyed by brain, so a caller can still answer a
// per-brain question (the `expect` probe, an elision note) about the brain it is in.
export interface BrainSearch {
	hits: BrainSearchHit[];
	terms: string[];
	pagesMatched: number;
	budgetHit: boolean;
	perBrain: Map<string, SearchResult>;
}

export async function searchBrains(
	indexes: BrainIndex[],
	query: string,
	prefix: string | undefined,
	limits: { perBrain: number; total: number; perPage?: number }
): Promise<BrainSearch> {
	const perPage = limits.perPage ?? DEFAULT_SEARCH_OPTIONS.perPage;
	const results = await Promise.all(
		indexes.map(async (index) => ({
			brainId: index.brainId,
			result: await index.search(query, prefix, limits.perBrain, perPage)
		}))
	);
	const merged = mergeBrainResults(results, limits.total);
	return {
		...merged,
		terms: results[0]?.result.terms ?? tokenizeQuery(query, MAX_SEARCH_TERMS).terms,
		perBrain: new Map(results.map((r) => [r.brainId, r.result]))
	};
}

// ------------------------------------------------------------------ the seam ----

/**
 * One brain's derived index: the only way tools reach it, as `BrainStore` is the only way
 * they reach content. Tools never hold the database behind it, so where the index is stored
 * is decided in one place (docs/design/brain-index-storage.md).
 */
export interface BrainIndex {
	readonly brainId: string;
	/** Reconcile with the branch revision. MUST be awaited before any read below. */
	ensureFresh(store: BrainStore, repo: BrainLocator, config: BrainConfig): Promise<IndexState>;
	writeThrough(
		config: BrainConfig,
		baseSha: string,
		landedSha: string,
		writes: { path: string; content: string; encoding?: string }[],
		deletes: string[],
		versions: Record<string, string>
	): Promise<boolean>;
	/** Drop every row, so the next read rebuilds from the store. */
	reset(): Promise<void>;
	hasPages(): Promise<boolean>;
	// Indexed pages only. Includes undeclared files to avoid adopting an existing folder.
	recordPaths(): Promise<string[]>;
	challengeRows(start: string, end: string): ReturnType<typeof challengeRows>;
	hasObservation(target: string): Promise<boolean>;
	observationRows(target: string): ReturnType<typeof observationRows>;
	queryRecords(query: RecordQuery, multi: ReadonlySet<string>): ReturnType<typeof queryRecords>;
	recordIdentities(table: string, keys: string[]): ReturnType<typeof recordIdentities>;
	recordWindow(start: string, end: string, limit: number): ReturnType<typeof recordWindow>;
	linkedRecords(paths: string[], start: string, end: string): ReturnType<typeof linkedRecords>;
	listPages(): Promise<{ path: string; title: string }[]>;
	/** Each page's git blob sha, as indexed. */
	pageShas(): Promise<Map<string, string>>;
	pageContents(paths: string[], maxBytes?: number): Promise<Map<string, string>>;
	graph(config: BrainConfig): Promise<ResolvedGraph>;
	/** Links to pages by web address, which may be in another brain. See `checkBrainLinks`. */
	brainLinks(): Promise<{ source: string; href: string }[]>;
	allFields(): Promise<Map<string, PageFields>>;
	fieldsFor(paths: string[]): Promise<Map<string, PageFields>>;
	currentTestPaths(
		store: BrainStore,
		repo: BrainLocator,
		config: BrainConfig,
		path: string,
		title: string
	): Promise<string[]>;
	/** Pages with a check date key and their fields, or null unless the index is current. See `loadDatedPages`. */
	datedPages(
		store: BrainStore,
		repo: BrainLocator,
		config: BrainConfig
	): Promise<DatedPage[] | null>;
	search(
		query: string,
		prefix: string | undefined,
		max: number,
		perPage?: number
	): Promise<SearchResult>;
}

/** Opens the index of any brain, for the tools that read more than the active one. */
export type OpenIndex = (brainId: string) => BrainIndex;

/**
 * Opens indexes for a deployment: the content index lives in its own database, the only
 * one holding the full-text table (a virtual table blocks `d1 export`, which the platform
 * database needs).
 */
export const indexFor = (env: { INDEX_DB: D1Database }): OpenIndex => d1Index(env.INDEX_DB);

/** The two index fields of a tool context: the brain's own index and the opener. */
export const indexRefs = (openIndex: OpenIndex, brainId: string) => ({
	index: openIndex(brainId),
	openIndex
});

/** The index in a D1 database, shared by every brain and keyed by `brain_id`. */
export const d1Index =
	(db: D1Database): OpenIndex =>
	(brainId) => ({
		brainId,
		ensureFresh: (store, repo, config) => ensureFresh(db, store, repo, brainId, config),
		writeThrough: (config, baseSha, landedSha, writes, deletes, versions) =>
			writeThroughIndex(db, brainId, config, baseSha, landedSha, writes, deletes, versions),
		reset: () => resetIndex(db, brainId),
		hasPages: () => hasIndexedPages(db, brainId),
		recordPaths: async () => {
			const found = await db
				.prepare(
					"SELECT path FROM brain_pages WHERE brain_id=?1 AND '/' || path GLOB '*/records/*.md' ORDER BY path"
				)
				.bind(brainId)
				.all<{ path: string }>();
			return found.results.map((row) => row.path);
		},
		challengeRows: (start, end) => challengeRows(db, brainId, start, end),
		hasObservation: (target) => hasObservation(db, brainId, target),
		observationRows: (target) => observationRows(db, brainId, target),
		queryRecords: (query, multi) => queryRecords(db, brainId, query, multi),
		recordIdentities: (table, keys) => recordIdentities(db, brainId, table, keys),
		recordWindow: (start, end, limit) => recordWindow(db, brainId, start, end, limit),
		linkedRecords: (paths, start, end) => linkedRecords(db, brainId, paths, start, end),
		listPages: () => listIndexedPages(db, brainId),
		pageShas: () => readPageShas(db, brainId),
		pageContents: (paths, maxBytes) => loadPageContents(db, brainId, paths, maxBytes),
		graph: (config) => loadResolvedGraph(db, brainId, config),
		brainLinks: () => loadBrainLinks(db, brainId),
		allFields: () => loadAllFields(db, brainId),
		fieldsFor: (paths) => loadFieldsFor(db, brainId, paths),
		currentTestPaths: (store, repo, config, path, title) =>
			currentTestPaths(db, brainId, store, repo, config, path, title),
		datedPages: (store, repo, config) => loadDatedPages(db, store, repo, brainId, config),
		search: (query, prefix, max, perPage) =>
			timedSearch(
				() => searchIndexFts(db, brainId, query, prefix, max, perPage),
				(line) => console.log(JSON.stringify(line))
			)
	});
