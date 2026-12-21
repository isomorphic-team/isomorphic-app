// Golden test for the content index (src/lib/brain-index.ts) over the real
// githubStore. Pure, no network: D1 is shimmed over node:sqlite and GitHub is
// scripts/fake-github.ts, so this runs in CI.
//
// Most of it pins that a read does BOUNDED work: one ensureFresh does at most one
// slice of a reindex or a rebuild, and successive reads converge. An unbounded pass
// is not slow, it is permanent: it exceeds the host's 60s tool timeout, the meta row
// is never written, and the next read starts the same pass over. The rest pins
// write-through after a direct commit, needs-config detection, the config read at
// the indexed revision, the GitHub round-trip budget of a read, and migrations
// re-run against a persisted database.
//
//   pnpm test:index

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	detectNeedsConfig,
	ensureFresh,
	INDEX_SCHEMA_VERSION,
	listIndexedPages,
	loadDatedPages,
	MAX_DATED_PAGES,
	d1Index,
	resetIndex,
	writeThroughIndex as writeThroughWithTags,
	REBUILD_PAGE_BUDGET,
	REINDEX_PAGE_BUDGET
} from '../src/lib/brain-index.ts';
import { MAX_SCAN_PAGES } from '../src/lib/brain-repo.ts';
import { githubStore, gitBlobSha } from '../src/lib/brain-store-github.ts';
import { SNAPSHOT_BEGIN, SNAPSHOT_END } from '../src/lib/view-directives.ts';
import { INDEX_MIGRATIONS_DIR, applyMigrations, replayMigrations } from '../src/local/d1-sqlite.ts';
import { DEFAULT_BRAIN_CONFIG, type BrainConfig } from '../src/lib/brain-policy.ts';
import { pageTitle } from '../src/lib/wiki.ts';

import { checker } from './check.ts';
import { checkFtsIndex, rebuildFtsIndex, searchIndexFts } from '../src/lib/search-fts-index.ts';
import { weeklyReview } from '../src/lib/weekly-review.ts';
import { reconsiderations } from '../src/lib/reconsider.ts';
import { replaceShard, recordWindow } from '../src/lib/record-index.ts';
import { BRAIN_INDEX_TABLES, LEGACY_INDEX_TABLES } from '../src/lib/brain-forget.ts';
import { openFolderAsBrain } from './local-brain.ts';
import { pastDueLine } from '../src/lib/open-findings.ts';
import { fakeGithub, type FakePage } from './fake-github.ts';

const { check, done } = checker('content-index checks');

// Write-through as commitBundle drives it: every written file carries the version tag
// the GitHub store returns for it (its git blob id).
type WriteThroughArgs = Parameters<typeof writeThroughWithTags>;
async function writeThroughIndex(
	d1: WriteThroughArgs[0],
	id: string,
	cfg: BrainConfig,
	baseSha: string,
	landedSha: string,
	writes: WriteThroughArgs[5],
	deletes: string[]
): Promise<boolean> {
	const tags: Record<string, string> = {};
	for (const w of writes) tags[w.path] = await gitBlobSha(w.content);
	return writeThroughWithTags(d1, id, cfg, baseSha, landedSha, writes, deletes, tags);
}

// ---- D1 shim over node:sqlite, instrumented to count the work each read does ----
//
// Schema comes from the real migrations, not src/db/index-schema.sql, which is a
// reference copy that can drift from what a deployment actually runs. Its own shim
// rather than localD1's, because this test counts statements and batches. The schema is
// the index database's alone (migrations-index/), so a query reaching for a platform
// table fails here.

let sqlite = new DatabaseSync(':memory:');
applyMigrations(sqlite, INDEX_MIGRATIONS_DIR);

let stmtCount = 0; // statements executed since the last resetCounters()
let batchCount = 0;
// Trips to the database: a batch is one, however many statements it carries.
let roundTrips = 0;
let inBatch = false;
let failBatchStatement: number | null = null;
let beforeBatch: (() => void) | null = null;
function resetCounters() {
	stmtCount = 0;
	batchCount = 0;
	roundTrips = 0;
}

function shimStatement(sql: string, params: unknown[] = []): any {
	return {
		bind: (...p: unknown[]) => shimStatement(sql, p),
		first: async () => {
			stmtCount++;
			roundTrips++;
			return sqlite.prepare(sql).get(...(params as [])) ?? null;
		},
		all: async () => {
			stmtCount++;
			roundTrips++;
			return { results: sqlite.prepare(sql).all(...(params as [])) };
		},
		run: async () => {
			stmtCount++;
			if (!inBatch) roundTrips++;
			const prepared = sqlite.prepare(sql);
			if (prepared.columns().length > 0) {
				const results = prepared.all(...(params as []));
				return { success: true, meta: { changes: 0 }, results };
			}
			const result = prepared.run(...(params as []));
			return { success: true, meta: { changes: Number(result.changes) }, results: [] };
		}
	};
}
const db = {
	prepare: (sql: string) => shimStatement(sql),
	batch: async (stmts: { run: () => Promise<unknown> }[]) => {
		batchCount++;
		roundTrips++;
		beforeBatch?.();
		beforeBatch = null;
		const results: unknown[] = [];
		sqlite.exec('BEGIN');
		inBatch = true;
		try {
			for (let i = 0; i < stmts.length; i++) {
				if (i === failBatchStatement) throw new Error('injected batch failure');
				results.push(await stmts[i].run());
			}
			sqlite.exec('COMMIT');
			return results;
		} catch (err) {
			sqlite.exec('ROLLBACK');
			throw err;
		} finally {
			inBatch = false;
		}
	}
} as never;

// ---- a fake brain: N pages with frontmatter, an H1, and links ----

function makePages(n: number, rev = 0): FakePage[] {
	const out: FakePage[] = [];
	for (let i = 0; i < n; i++) {
		const id = String(i).padStart(4, '0');
		const content = [
			'---',
			`type: Note`,
			`status: ${i % 2 === 0 ? 'draft' : 'stable'}`,
			`rank: ${i}`,
			'---',
			'',
			`# Page ${id} rev${rev}`,
			'',
			`Links to [neighbour](./p-${String((i + 1) % n).padStart(4, '0')}.md) and [[Page 0000 rev${rev}]].`
		].join('\n');
		out.push({ path: `wiki/p-${id}.md`, sha: `sha-${id}-r${rev}`, content });
	}
	return out;
}

// The REAL githubStore over a fake octokit, so this still exercises fetchPages'
// GraphQL batching (which gh.calls.graphql asserts) and not just the index logic
// sitting on top of it.
const gh = fakeGithub();
const store = githubStore(gh.octokit);

const repo = { owner: 'example-org', repo: 'brain' };
const brainId = 'example-org/brain';
const config: BrainConfig = { ...DEFAULT_BRAIN_CONFIG };

function resetDb() {
	sqlite = new DatabaseSync(':memory:');
	applyMigrations(sqlite, INDEX_MIGRATIONS_DIR);
	failBatchStatement = null;
	beforeBatch = null;
	gh.configFilesByRef.clear();
	gh.configReadRefs.length = 0;
}

function meta() {
	return sqlite.prepare(`SELECT * FROM brain_index_meta WHERE brain_id = ?`).get(brainId) as
		| { indexed_commit_sha: string | null; schema_version: number; rebuild_cursor: string | null }
		| undefined;
}

function storedTitles(): Map<string, string> {
	const rows = sqlite
		.prepare(`SELECT path, title FROM brain_pages WHERE brain_id = ?`)
		.all(brainId) as { path: string; title: string }[];
	return new Map(rows.map((r) => [r.path, r.title]));
}

function fieldRowCount(): number {
	return (
		sqlite
			.prepare(`SELECT COUNT(*) AS n FROM brain_page_fields WHERE brain_id = ?`)
			.get(brainId) as { n: number }
	).n;
}

// Drive ensureFresh until the index reports itself current, with a hard cap so a
// non-converging implementation fails the test instead of hanging CI.
async function readUntilConverged(maxReads: number): Promise<{ reads: number; peak: number }> {
	let reads = 0;
	let peak = 0;
	for (;;) {
		resetCounters();
		await ensureFresh(db, store, repo, brainId, config);
		reads++;
		peak = Math.max(peak, stmtCount);
		const m = meta();
		if (
			m &&
			m.indexed_commit_sha === gh.head &&
			m.schema_version === INDEX_SCHEMA_VERSION &&
			!m.rebuild_cursor
		) {
			return { reads, peak };
		}
		if (reads >= maxReads) throw new Error(`did not converge in ${maxReads} reads`);
	}
}

// A read must never issue more statements than ONE bounded slice can produce.
// Calibrated from the measured peaks: a reindex slice of 600 pages costs ~4,800
// statements, a rebuild slice of 300 costs ~1,500, and the worst case (a stale
// brain that is also mid-version-bump, doing both in one read) is ~6,300. 8,000
// leaves headroom for linkier pages while still failing loudly if a whole-brain
// pass ever creeps back in — which is the regression this file exists to catch.
const PER_READ_STATEMENT_CEILING = 8_000;

// A read that does a full slice converges in ceil(pages / slice) reads; more than that
// means some read made less progress than it could.
const REINDEX_SLICE = REINDEX_PAGE_BUDGET;
const REBUILD_SLICE = REBUILD_PAGE_BUDGET;
const readsFor = (pages: number, slice: number) => Math.ceil(pages / slice);

console.log('\nContent index — bounded, resumable ensureFresh\n');

// ---------------------------------------------------------------- scenario 1
// A brain small enough to index in one pass still does so in one pass.
{
	console.log('small brain (50 pages), first build');
	resetDb();
	gh.pages = makePages(50);
	gh.head = 'commit-small';
	resetCounters();
	await ensureFresh(db, store, repo, brainId, config);
	const m = meta();
	check('indexed in a single read', m?.indexed_commit_sha === gh.head);
	check('schema_version at current', m?.schema_version === INDEX_SCHEMA_VERSION);
	check('no rebuild cursor left behind', !m?.rebuild_cursor);
	check('all 50 pages indexed', (await listIndexedPages(db, brainId)).length === 50);

	// Steady state: an unchanged brain must cost essentially nothing.
	resetCounters();
	await ensureFresh(db, store, repo, brainId, config);
	check('steady-state read writes no batches', batchCount === 0, `batches=${batchCount}`);
}

// ---------------------------------------------------------------- scenario 2
// FIRST build of a brain too big for one request. Before the fix this wrote no
// meta row at all when it ran long, so every later read retried it from scratch.
{
	console.log('\nlarge brain (1500 pages), first build');
	resetDb();
	gh.pages = makePages(1500);
	gh.head = 'commit-large';

	resetCounters();
	await ensureFresh(db, store, repo, brainId, config);
	const first = stmtCount;
	check('first read is bounded', first < PER_READ_STATEMENT_CEILING, `statements=${first}`);
	check('first read recorded progress (meta row exists)', !!meta());
	check(
		'first read did NOT claim to cover HEAD',
		meta()?.indexed_commit_sha !== gh.head,
		`sha=${meta()?.indexed_commit_sha}`
	);

	const { reads, peak } = await readUntilConverged(20);
	check(
		'converged in one read per reindex slice',
		reads + 1 <= readsFor(1500, REINDEX_SLICE),
		`reads=${reads + 1}`
	);
	check('every read stayed bounded', peak < PER_READ_STATEMENT_CEILING, `peak=${peak}`);
	console.log(`    (peak statements in one read: ${peak})`);
	check('all 1500 pages indexed', (await listIndexedPages(db, brainId)).length === 1500);

	const titles = storedTitles();
	check(
		'titles resolve from the body H1',
		titles.get('wiki/p-0007.md') === 'Page 0007 rev0',
		`got ${titles.get('wiki/p-0007.md')}`
	);
	check('field rows populated', fieldRowCount() > 1500, `fields=${fieldRowCount()}`);
}

// ---------------------------------------------------------------- scenario 3
// THE PRODUCTION WEDGE. Content is current, but the rows predate a schema bump.
// The whole-brain rebuild used to run inline and write schema_version only at the
// end, so on a big brain it timed out and every subsequent read repeated it.
{
	console.log('\nschema_version bump on a 2500-page brain (the production wedge)');
	resetDb();
	gh.pages = makePages(2500);
	gh.head = 'commit-wedge';
	await readUntilConverged(30); // build it normally first

	// Roll the stored rows back to a pre-bump state: stale titles, no field rows.
	sqlite.prepare(`UPDATE brain_index_meta SET schema_version = 0 WHERE brain_id = ?`).run(brainId);
	sqlite.prepare(`UPDATE brain_pages SET title = 'stale' WHERE brain_id = ?`).run(brainId);
	sqlite.prepare(`DELETE FROM brain_page_fields WHERE brain_id = ?`).run(brainId);

	resetCounters();
	const graphqlBefore = gh.calls.graphql;
	await ensureFresh(db, store, repo, brainId, config);
	const first = stmtCount;
	check(
		'first read after the bump is bounded',
		first < PER_READ_STATEMENT_CEILING,
		`statements=${first}`
	);
	check('rebuild refetched nothing from GitHub', gh.calls.graphql === graphqlBefore);
	check('schema_version NOT yet advanced (work is unfinished)', meta()?.schema_version === 0);
	check('a resume cursor was recorded', !!meta()?.rebuild_cursor);
	check(
		'indexed_commit_sha untouched (content was already current)',
		meta()?.indexed_commit_sha === gh.head
	);

	const { reads, peak } = await readUntilConverged(30);
	check(
		'rebuild converged in one read per rebuild slice',
		reads + 1 <= readsFor(2500, REBUILD_SLICE),
		`reads=${reads + 1}`
	);
	check('every rebuild read stayed bounded', peak < PER_READ_STATEMENT_CEILING, `peak=${peak}`);
	console.log(`    (peak statements in one read: ${peak})`);
	check('schema_version advanced only at the end', meta()?.schema_version === INDEX_SCHEMA_VERSION);
	check('cursor cleared', !meta()?.rebuild_cursor);

	// Equivalence: the incremental rebuild must produce exactly what a correct
	// whole-brain pass would have.
	const titles = storedTitles();
	const expected = new Map(gh.pages.map((p) => [p.path, pageTitle(p.path, p.content)]));
	const mismatched = [...expected].filter(([path, t]) => titles.get(path) !== t);
	check('every title rebuilt correctly', mismatched.length === 0, `${mismatched.length} wrong`);
	check('no page left with the stale title', ![...titles.values()].includes('stale'));
	check('field rows fully repopulated', fieldRowCount() >= 2500 * 3, `fields=${fieldRowCount()}`);
}

// ---------------------------------------------------------------- scenario 4
// The exact production shape: index BOTH behind HEAD and below the schema version.
{
	console.log('\nstale HEAD + schema bump together (the large-brain shape)');
	resetDb();
	gh.pages = makePages(900);
	gh.head = 'commit-a';
	await readUntilConverged(20);

	// Every page rewritten (new blob shas) AND the row shape rolled back.
	gh.pages = makePages(900, 1);
	gh.head = 'commit-b';
	sqlite.prepare(`UPDATE brain_index_meta SET schema_version = 0 WHERE brain_id = ?`).run(brainId);

	const { reads, peak } = await readUntilConverged(25);
	check(
		'converged within one read per reindex slice plus one per rebuild slice',
		reads <= readsFor(900, REINDEX_SLICE) + readsFor(900, REBUILD_SLICE),
		`reads=${reads}`
	);
	check('every read stayed bounded', peak < PER_READ_STATEMENT_CEILING, `peak=${peak}`);
	console.log(`    (peak statements in one read: ${peak})`);
	check('index now reflects the new HEAD', meta()?.indexed_commit_sha === 'commit-b');
	check('schema_version at current', meta()?.schema_version === INDEX_SCHEMA_VERSION);

	const titles = storedTitles();
	check(
		'content refetched (titles show the new revision)',
		titles.get('wiki/p-0042.md') === 'Page 0042 rev1',
		`got ${titles.get('wiki/p-0042.md')}`
	);
	check('page count unchanged', (await listIndexedPages(db, brainId)).length === 900);
}

// ---------------------------------------------------------------- scenario 5
// Deletions still land, and a shrinking brain converges.
{
	console.log('\ndeletions');
	resetDb();
	gh.pages = makePages(700);
	gh.head = 'commit-c';
	await readUntilConverged(20);

	gh.pages = gh.pages.slice(0, 300);
	gh.head = 'commit-d';
	await readUntilConverged(20);
	check(
		'removed pages dropped from the index',
		(await listIndexedPages(db, brainId)).length === 300
	);
	check('index reflects the new HEAD', meta()?.indexed_commit_sha === 'commit-d');
}

// ---------------------------------------------------------------- scenario 6
// getRevision with a named branch: the write path's hottest call used to pay a
// repos.get just to learn the default branch that config already holds.
{
	console.log('\ngetHead with a named branch');
	const before = gh.calls.reposGet;
	const h = await store.getRevision(repo, 'main');
	check('named branch skips the repos.get discovery', gh.calls.reposGet === before);
	check(
		'named branch resolves head',
		h.branch === 'main' && h.id === gh.head && !!h.snapshot,
		JSON.stringify(h)
	);
	const h2 = await store.getRevision(repo, 'missing');
	check(
		'a missing branch falls back to discovery',
		gh.calls.reposGet === before + 1 && h2.branch === 'main',
		JSON.stringify(h2)
	);
}

// ---------------------------------------------------------------- scenario 7
// Write-through: a direct commit folds its own pages into a FRESH index and
// advances the recorded sha, so the read an agent makes to verify the write is
// the cheap fresh path instead of an incremental reindex (issue #31). Also the
// guard rails: a write based on a stale index must not advance it, deletes
// remove rows, and non-content files in the bundle are ignored.
{
	console.log('\nwrite-through after a direct commit');
	resetDb();
	gh.pages = makePages(20);
	gh.head = 'commit-wt-0';
	await ensureFresh(db, store, repo, brainId, config);
	check('precondition: index fresh at HEAD', meta()?.indexed_commit_sha === gh.head);

	// Simulate a write_page create landing on top: one new page + the changelog.
	const newPage = {
		path: 'wiki/new-page.md',
		content: '---\ntitle: New Page\n---\n\n# New Page\n\nBody text.\n'
	};
	gh.pages = [...gh.pages, { path: newPage.path, sha: 'sha-new-1', content: newPage.content }];
	gh.head = 'commit-wt-1';
	const advanced = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-wt-0',
		'commit-wt-1',
		[newPage, { path: 'wiki/log.md', content: '- created new-page' }],
		[]
	);
	check('write-through advanced a fresh index', advanced === true);
	check('meta records the landed commit', meta()?.indexed_commit_sha === 'commit-wt-1');
	const pages = await listIndexedPages(db, brainId);
	check(
		'the new page is indexed without a reconcile',
		pages.some((p) => p.path === 'wiki/new-page.md' && p.title === 'New Page'),
		JSON.stringify(pages.slice(-2))
	);
	check('the changelog is not indexed', !pages.some((p) => p.path === 'wiki/log.md'));

	// The payoff: the verifying read does no GitHub fetch and writes no batches.
	resetCounters();
	const graphqlBefore = gh.calls.graphql;
	await ensureFresh(db, store, repo, brainId, config);
	check(
		'the verifying read is the cheap fresh path',
		gh.calls.graphql === graphqlBefore && batchCount === 0,
		`graphql=${gh.calls.graphql - graphqlBefore} batches=${batchCount}`
	);

	// A write whose BASE does not match the indexed sha must not advance it —
	// other pages may have changed under it; the next read reconciles.
	const refused = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-wt-0',
		'commit-wt-2',
		[newPage],
		[]
	);
	check(
		'a write based on a stale index is refused',
		refused === false && meta()?.indexed_commit_sha === 'commit-wt-1'
	);

	// Deletes remove rows (the delete half of a move).
	gh.head = 'commit-wt-3';
	const deleted = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-wt-1',
		'commit-wt-3',
		[],
		['wiki/new-page.md']
	);
	check(
		'a delete write-through removes the row',
		deleted === true &&
			!(await listIndexedPages(db, brainId)).some((p) => p.path === 'wiki/new-page.md')
	);

	// The stored blob sha is the tag the store returned for the write, so a later
	// incremental reindex diffs it as unchanged instead of refetching it.
	gh.head = 'commit-wt-4';
	await writeThroughWithTags(
		db,
		brainId,
		config,
		'commit-wt-3',
		'commit-wt-4',
		[{ path: 'wiki/empty.md', content: '' }],
		[],
		{ 'wiki/empty.md': 'tag-from-store' }
	);
	const row = sqlite
		.prepare(`SELECT blob_sha FROM brain_pages WHERE brain_id = ? AND path = ?`)
		.get(brainId, 'wiki/empty.md') as { blob_sha: string };
	check(
		'the stored sha is the tag the store returned',
		row.blob_sha === 'tag-from-store',
		row.blob_sha
	);

	// A page with no tag cannot be stored with one the next diff matches, so the
	// whole write-through is skipped and the next read reconciles.
	gh.head = 'commit-wt-5';
	const untagged = await writeThroughWithTags(
		db,
		brainId,
		config,
		'commit-wt-4',
		'commit-wt-5',
		[
			{ path: 'wiki/tagged.md', content: '# Tagged\n' },
			{ path: 'wiki/untagged.md', content: '# Untagged\n' }
		],
		[],
		{ 'wiki/tagged.md': 'tag-1' }
	);
	check(
		'a page write without a tag skips write-through',
		untagged === false &&
			meta()?.indexed_commit_sha === 'commit-wt-4' &&
			!(await listIndexedPages(db, brainId)).some((p) => p.path === 'wiki/tagged.md')
	);
}

// ---------------------------------------------------------------- scenario 7b
// The "needs setup" flag (issue #94). It must see the config file: listTree
// defaults to markdown only, so the file was never in the tree it inspected and a
// repo whose config put its content under a non-default root was flagged as
// unconfigured. The recommended remedy for that flag overwrites the config, which
// is what makes a false positive here destructive rather than cosmetic.
{
	console.log('\nneeds-config detection sees an existing config');
	resetDb();
	gh.head = 'commit-needs-config';
	gh.pages = [{ path: 'brain/page.md', sha: 'sha-brain-page', content: '# Page\n' }];
	check(
		'markdown outside the default roots with NO config is flagged',
		(await detectNeedsConfig(store, repo, config)) === true
	);
	gh.configFilesByRef.set(gh.head, JSON.stringify({ paths: { 'brain/': 'content' } }));
	check(
		'the same tree WITH a .isomorphic.json is not flagged, whatever config the caller holds',
		(await detectNeedsConfig(store, repo, config)) === false
	);
	gh.configFilesByRef.clear();
	gh.pages = [];
	check(
		'an empty repo is not flagged (nothing to configure)',
		(await detectNeedsConfig(store, repo, config)) === false
	);
	gh.pages = [{ path: 'wiki/page.md', sha: 'sha-wiki-page', content: '# Page\n' }];
	check(
		'markdown under the default roots is not flagged',
		(await detectNeedsConfig(store, repo, config)) === false
	);
}

// ---------------------------------------------------------------- scenario 8
// The request context can predate a config commit. The stale path must read the
// index-shaping config from the exact HEAD it is about to record, otherwise the
// wrong page set is stamped permanently current.
{
	console.log('\nconfig changes at the captured revision');
	resetDb();
	gh.head = 'commit-config-1';
	gh.pages = [
		{ path: 'wiki/old-root.md', sha: 'sha-old-root', content: '# Old root\n' },
		{ path: 'notes/new-root.md', sha: 'sha-new-root', content: '# New root\n' }
	];
	gh.configFilesByRef.set(
		gh.head,
		JSON.stringify({ paths: { 'notes/': 'content' }, index: { fields: ['owner'] } })
	);
	await ensureFresh(db, store, repo, brainId, config); // caller still holds the old wiki/ config
	const paths = (await listIndexedPages(db, brainId)).map((p) => p.path);
	check(
		'the config blob was pinned to the indexed commit',
		gh.configReadRefs.length === 1 && gh.configReadRefs[0] === gh.head,
		JSON.stringify(gh.configReadRefs)
	);
	check(
		'the new root is indexed and the old root is absent',
		paths.length === 1 && paths[0] === 'notes/new-root.md',
		JSON.stringify(paths)
	);
	const batchesBefore = batchCount;
	await ensureFresh(db, store, repo, brainId, {
		...config,
		paths: { 'notes/': 'content' },
		indexedFields: ['owner']
	});
	check('the next read recognizes those rows as fresh', batchCount === batchesBefore);
}

// ---------------------------------------------------------------- scenario 9
// Write-through is one bounded transaction. Failure rolls everything back, a
// generation race makes every mutation a no-op, and bundles too large for one
// transaction retain the normal reconcile path.
{
	console.log('\natomic and conditional write-through');
	resetDb();
	const oldPage = {
		path: 'wiki/atomic.md',
		sha: 'sha-atomic-old',
		content: '---\nowner: old\n---\n\n# Atomic old\n\n[Old](./old.md)\n'
	};
	gh.pages = [oldPage];
	gh.head = 'commit-atomic-0';
	await ensureFresh(db, store, repo, brainId, config);

	const replacement = {
		path: oldPage.path,
		content: '---\nowner: new\n---\n\n# Atomic new\n\n[New](./new.md)\n'
	};
	failBatchStatement = 3;
	let failed = false;
	try {
		await writeThroughIndex(
			db,
			brainId,
			config,
			'commit-atomic-0',
			'commit-atomic-1',
			[replacement],
			[]
		);
	} catch {
		failed = true;
	}
	failBatchStatement = null;
	const afterFailure = sqlite
		.prepare(`SELECT title, content FROM brain_pages WHERE brain_id = ? AND path = ?`)
		.get(brainId, oldPage.path) as { title: string; content: string };
	check('an injected write-through failure is reported', failed);
	check(
		'the failed transaction leaves page and metadata untouched',
		afterFailure.title === 'Atomic old' &&
			afterFailure.content === oldPage.content &&
			meta()?.indexed_commit_sha === 'commit-atomic-0'
	);

	// Simulate another request advancing metadata after the optimistic pre-read but
	// before this transaction starts. Its rows must not be touched.
	beforeBatch = () => {
		sqlite
			.prepare(`UPDATE brain_index_meta SET indexed_commit_sha = ? WHERE brain_id = ?`)
			.run('commit-race-winner', brainId);
	};
	const lostRace = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-atomic-0',
		'commit-race-loser',
		[replacement],
		[]
	);
	const afterRace = sqlite
		.prepare(`SELECT title FROM brain_pages WHERE brain_id = ? AND path = ?`)
		.get(brainId, oldPage.path) as { title: string };
	check(
		'a generation race is a complete no-op',
		lostRace === false &&
			afterRace.title === 'Atomic old' &&
			meta()?.indexed_commit_sha === 'commit-race-winner'
	);

	// Restore the expected base, then exceed the 40-statement transaction budget
	// with distinct links. No partial rows or metadata may land.
	sqlite
		.prepare(`UPDATE brain_index_meta SET indexed_commit_sha = ? WHERE brain_id = ?`)
		.run('commit-atomic-0', brainId);
	const manyLinks = Array.from({ length: 40 }, (_, i) => `[L${i}](./target-${i}.md)`).join('\n');
	const oversized = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-atomic-0',
		'commit-oversized',
		[{ path: 'wiki/oversized.md', content: `# Oversized\n\n${manyLinks}\n` }],
		[]
	);
	check(
		'an oversized bundle skips write-through without mutations',
		oversized === false &&
			meta()?.indexed_commit_sha === 'commit-atomic-0' &&
			!storedTitles().has('wiki/oversized.md')
	);

	// An older Worker must not rewrite rows carrying a newer derivation version.
	sqlite
		.prepare(`UPDATE brain_index_meta SET schema_version = ? WHERE brain_id = ?`)
		.run(INDEX_SCHEMA_VERSION + 1, brainId);
	const futureSchema = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-atomic-0',
		'commit-future-schema',
		[replacement],
		[]
	);
	check(
		'a newer schema version refuses write-through',
		futureSchema === false && meta()?.indexed_commit_sha === 'commit-atomic-0'
	);
}

// ---------------------------------------------------------------- scenario 10
// The freshness marker also owns the partial-index warning. Crossing the scan
// threshold in either direction must update it in the same transaction.
{
	console.log('\nwrite-through truncation boundary');
	resetDb();
	sqlite
		.prepare(
			`INSERT INTO brain_index_meta
			 (brain_id, indexed_commit_sha, truncated, updated_at, schema_version, rebuild_cursor)
			 VALUES (?, ?, 0, 0, ?, NULL)`
		)
		.run(brainId, 'commit-limit-0', INDEX_SCHEMA_VERSION);
	const insert = sqlite.prepare(
		`INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)`
	);
	sqlite.exec('BEGIN');
	for (let i = 0; i < MAX_SCAN_PAGES; i++) {
		insert.run(brainId, `wiki/limit-${i}.md`, `Limit ${i}`, `sha-${i}`, `# Limit ${i}\n`);
	}
	sqlite.exec('COMMIT');
	const crossedUp = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-limit-0',
		'commit-limit-1',
		[{ path: 'wiki/over-limit.md', content: '# Over limit\n' }],
		[]
	);
	const truncatedUp = sqlite
		.prepare(`SELECT truncated FROM brain_index_meta WHERE brain_id = ?`)
		.get(brainId) as { truncated: number };
	check('a create crossing the limit sets truncated', crossedUp && truncatedUp.truncated === 1);
	const crossedDown = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-limit-1',
		'commit-limit-2',
		[],
		['wiki/over-limit.md']
	);
	const truncatedDown = sqlite
		.prepare(`SELECT truncated FROM brain_index_meta WHERE brain_id = ?`)
		.get(brainId) as { truncated: number };
	check(
		'a delete returning to the limit clears truncated',
		crossedDown && truncatedDown.truncated === 0
	);
}

// ---------------------------------------------------------------- scenario 11
// Deterministic latency proxy: GitHub round-trip count, not wall-clock time. The
// legacy stale path paid nine calls here (branch check; default-branch discovery;
// config + write-policy reload; tree + GraphQL fetch). The safe optimized path is
// six, and a verifying read after write-through is one ref lookup.
{
	console.log('\nGitHub request-count latency budget');
	resetDb();
	gh.pages = makePages(10);
	gh.head = 'commit-latency-0';
	const coldBefore = gh.callCount();
	await ensureFresh(db, store, repo, brainId, config);
	const coldCalls = gh.callCount() - coldBefore;
	check(
		'a stale read uses 6 GitHub calls instead of the legacy 9',
		coldCalls === 6,
		`calls=${coldCalls}`
	);
	const latencyPage = { path: 'wiki/latency.md', content: '# Latency\n' };
	gh.pages.push({ ...latencyPage, sha: 'sha-latency' });
	gh.head = 'commit-latency-1';
	const advanced = await writeThroughIndex(
		db,
		brainId,
		config,
		'commit-latency-0',
		'commit-latency-1',
		[latencyPage],
		[]
	);
	const verifyBefore = gh.callCount();
	resetCounters();
	await ensureFresh(db, store, repo, brainId, config);
	const verifyCalls = gh.callCount() - verifyBefore;
	check(
		'write-through reduces the verifying read from 6 calls to 1',
		advanced && verifyCalls === 1 && batchCount === 0,
		`calls=${verifyCalls} batches=${batchCount}`
	);
}

// ---------------------------------------------------------------- scenario 12
// The full-text table is kept current by triggers on brain_pages, so it has to
// survive every way the indexer writes that table: the cold build, write-through
// (INSERT OR REPLACE over an existing row, which fires no DELETE trigger), a delete, an
// incremental reindex and a reset. checkFtsIndex compares the FTS index with the rows.
{
	console.log('\nFTS index follows every write to brain_pages');
	resetDb();
	gh.pages = makePages(12);
	gh.head = 'commit-fts-0';
	await ensureFresh(db, store, repo, brainId, config);
	const paths = async (q: string) => [
		...new Set((await searchIndexFts(db, brainId, q, undefined, 50)).hits.map((h) => h.path))
	];
	const consistent = async () => {
		try {
			await checkFtsIndex(db);
			return true;
		} catch {
			return false;
		}
	};
	const victim = gh.pages[0].path;
	const doomed = gh.pages[1].path;

	const staleView = [
		'```okf-view',
		'kind: pages',
		'```',
		'',
		SNAPSHOT_BEGIN,
		'| obsoletequartz |',
		SNAPSHOT_END
	].join('\n');
	const v1 = { path: victim, content: `# Victim\n\n${staleView}\nMentions zanzibar once.\n` };
	gh.pages[0] = { ...v1, sha: 'sha-fts-1' };
	gh.head = 'commit-fts-1';
	const wrote = await writeThroughIndex(db, brainId, config, 'commit-fts-0', gh.head, [v1], []);
	check(
		'fts: a page written through is searchable',
		wrote && (await paths('zanzibar')).join() === victim
	);

	const result = await searchIndexFts(db, brainId, 'zanzibar', undefined, 50);
	check(
		'search excludes generated rows before ranking and preserves source line numbers',
		(await paths('obsoletequartz')).length === 0 &&
			result.hits[0]?.line === 10 &&
			(await consistent())
	);
	// A previously indexed snapshot must disappear even with an unchanged Git head.
	sqlite
		.prepare('UPDATE brain_pages SET search_content=NULL WHERE brain_id=? AND path=?')
		.run(brainId, victim);
	sqlite.prepare('UPDATE brain_index_meta SET schema_version=6 WHERE brain_id=?').run(brainId);
	check(
		'the previous index included snapshot tokens',
		(await paths('obsoletequartz')).join() === victim
	);
	await ensureFresh(db, store, repo, brainId, config);
	check(
		'a warm rebuild removes stale tokens and retains raw source',
		(await paths('obsoletequartz')).length === 0 &&
			sqlite
				.prepare('SELECT content FROM brain_pages WHERE brain_id=? AND path=?')
				.get(brainId, victim)?.content === v1.content &&
			(await consistent())
	);
	const v2 = { path: victim, content: '# Victim\n\nNow about quokkas.\n' };
	gh.pages[0] = { ...v2, sha: 'sha-fts-2' };
	gh.head = 'commit-fts-2';
	await writeThroughIndex(db, brainId, config, 'commit-fts-1', gh.head, [v2], []);
	check(
		'fts: replacing a page drops its old words',
		(await paths('zanzibar')).length === 0 && (await paths('quokka')).join() === victim
	);

	gh.pages = gh.pages.filter((p) => p.path !== doomed);
	gh.head = 'commit-fts-3';
	await writeThroughIndex(db, brainId, config, 'commit-fts-2', gh.head, [], [doomed]);

	// Changed outside the tools: the next read reindexes it.
	gh.pages[1] = { ...gh.pages[1], sha: 'sha-fts-4', content: '# Outside\n\nA wombat edit.\n' };
	gh.head = 'commit-fts-4';
	await ensureFresh(db, store, repo, brainId, config);
	check(
		'fts: an incremental reindex is searchable',
		(await paths('wombat')).join() === gh.pages[1].path
	);
	check('fts: the index matches brain_pages after every write path', await consistent());

	// Each statement sent alone is a round trip to the database, and that, not the
	// query, is what a search costs on D1. Six terms, a phrase and
	// the pages no longer current are ten statements.
	resetCounters();
	const long = await searchIndexFts(
		db,
		brainId,
		'quokka wombat page victim outside edit',
		undefined,
		50
	);
	check(
		'fts: a six-term search is two round trips, one for ranking and one for lines',
		long.hits.length > 0 && roundTrips === 2 && stmtCount === 10,
		`roundTrips=${roundTrips} statements=${stmtCount}`
	);
	resetCounters();
	await searchIndexFts(db, brainId, 'quokka zzznothing', undefined, 50);
	check(
		'fts: a missing term beside one that matches adds no round trip',
		roundTrips === 2,
		`roundTrips=${roundTrips}`
	);
	resetCounters();
	const rescued = await searchIndexFts(db, brainId, 'quokk', undefined, 50);
	check(
		'fts: a search no page matches as words is retried as prefixes, one more round trip',
		rescued.hits.length > 0 && roundTrips === 3,
		`roundTrips=${roundTrips} hits=${rescued.hits.length}`
	);

	const incremental = await paths('quokka wombat page');
	await rebuildFtsIndex(db);
	check(
		'fts: a rebuild returns what the incremental index returned',
		incremental.length > 0 && (await paths('quokka wombat page')).join() === incremental.join(),
		JSON.stringify(incremental)
	);

	await resetIndex(db, brainId);
	check(
		'fts: a reset index holds nothing',
		(await paths('quokka')).length === 0 && (await consistent())
	);
}

// ---------------------------------------------------------- the two schemas agree
// The platform still holds four legacy tables. Record tables exist only in the
// dedicated index database. The index also has FTS-specific columns
// and a record refresh flag on the shared tables.
{
	console.log('\nthe index tables match in both databases');
	const platform = new DatabaseSync(':memory:');
	applyMigrations(platform);
	const own = new DatabaseSync(':memory:');
	applyMigrations(own, INDEX_MIGRATIONS_DIR);
	const shape = (d: DatabaseSync, table: string) =>
		(
			d.prepare(`PRAGMA table_info(${table})`).all() as {
				name: string;
				type: string;
				notnull: number;
			}[]
		)
			.filter(
				(c) =>
					!(table === 'brain_pages' && ['id', 'search_content'].includes(c.name)) &&
					!(table === 'brain_index_meta' && c.name === 'records_pending')
			)
			.map((c) => `${c.name} ${c.type} ${c.notnull}`)
			.sort()
			.join(', ');
	for (const table of LEGACY_INDEX_TABLES) {
		check(
			`${table} has the same columns in both`,
			shape(own, table) !== '' && shape(own, table) === shape(platform, table),
			`index: ${shape(own, table)}\nplatform: ${shape(platform, table)}`
		);
	}
	const tables = (
		own.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
	)
		.map((t) => t.name)
		.filter((n) => n !== 'local_migrations' && !n.startsWith('brain_pages_fts'))
		.sort();
	check(
		'the index database holds the index tables and nothing else',
		tables.join() === [...BRAIN_INDEX_TABLES].sort().join(),
		tables.join()
	);
}

// ---------- migrations against a database that OUTLIVES the process ----------
//
// The rest of this file, and every other battery, migrates a database that is empty
// or in memory, so re-running a migration is free and nothing here could see the
// bug this pins: `pnpm try` keeps its index in the brain's own `.isomorphic/`, and
// its SECOND launch on any folder died with `duplicate column name: schema_version`
// and stayed dead. `CREATE TABLE IF NOT EXISTS` repeats happily; the two
// `ALTER TABLE ... ADD COLUMN` migrations cannot, and SQLite has no
// `ADD COLUMN IF NOT EXISTS`.
{
	const dir = mkdtempSync(join(tmpdir(), 'iso-migrate-'));

	// A file-backed database, opened and migrated twice, which is exactly what two
	// launches of `pnpm try` on one folder do.
	const file = join(dir, 'index.sqlite');
	const first = new DatabaseSync(file);
	applyMigrations(first);
	first.close();

	let reopened = '';
	try {
		const second = new DatabaseSync(file);
		applyMigrations(second);
		// The schema has to still be USABLE, not merely un-thrown: a migration step
		// that silently did not run would leave a column the index writes to missing.
		second.prepare('SELECT schema_version, rebuild_cursor FROM brain_index_meta').all();
		second.close();
	} catch (e) {
		reopened = String(e);
	}
	check('migrations re-run on a persisted database', reopened === '', reopened);

	// A database written by the code that HAD no ledger: every migration applied, no
	// record of it. Those exist on disk in any checkout that ran `pnpm try` before,
	// and they must adopt themselves rather than force the user to delete the file.
	const legacyFile = join(dir, 'legacy.sqlite');
	const legacy = new DatabaseSync(legacyFile);
	replayMigrations(legacy);
	legacy.close();

	let adopted = '';
	try {
		const reopen = new DatabaseSync(legacyFile);
		applyMigrations(reopen);
		reopen.prepare('SELECT schema_version, rebuild_cursor FROM brain_index_meta').all();
		reopen.close();
	} catch (e) {
		adopted = String(e);
	}
	check('a pre-ledger database adopts itself', adopted === '', adopted);
}

console.log('\nDerived state keyed by brain_id: the 0011 re-key');
{
	// Production's shape before 0011: index, ledger and usage rows under "owner/repo".
	// Re-keyed in place, a brain keeps its index; missed, it silently reindexes from
	// GitHub and its usage history reads zero.
	const pre = new DatabaseSync(':memory:');
	replayMigrations(pre, { to: '0011' });
	pre.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by) VALUES
	    ('c1', 'Acme', 'customer', 200, 'acme', 'u');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name) VALUES
	    ('brain-acme-wiki', 'c1', 'acme', 'wiki');
	  INSERT INTO brain_index_meta (brain_id, indexed_commit_sha) VALUES
	    ('acme/wiki', 'abc'), ('gone/repo', 'def');
	  INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES
	    ('acme/wiki', 'wiki/a.md', 'A', 's1', 'x'), ('acme/wiki', 'wiki/b.md', 'B', 's2', 'y');
	  INSERT INTO brain_links (brain_id, source, raw_target, kind) VALUES
	    ('acme/wiki', 'wiki/a.md', 'b.md', 'md');
	  INSERT INTO brain_page_fields (brain_id, path, key, value) VALUES
	    ('acme/wiki', 'wiki/a.md', 'type', 'note');
	  INSERT INTO write_attempts (brain_id, fingerprint, state, started_at) VALUES
	    ('acme/wiki', 'f1', 'done', 1);
	  INSERT INTO usage_daily (day, org_id, brain_id, user_id, tool, calls) VALUES
	    ('2026-09-01', 'c1', 'acme/wiki', 'u', 'read_page', 3),
	    ('2026-09-01', 'c1', '', 'u', 'members', 1);
	`);
	replayMigrations(pre, { from: '0011', to: '0012' });
	const keys = (table: string) =>
		(
			pre.prepare(`SELECT DISTINCT brain_id FROM ${table} ORDER BY 1`).all() as {
				brain_id: string;
			}[]
		).map((r) => r.brain_id);
	for (const table of ['brain_pages', 'brain_links', 'brain_page_fields', 'write_attempts']) {
		check(
			`${table} is re-keyed to the brain's primary key`,
			JSON.stringify(keys(table)) === JSON.stringify(['brain-acme-wiki']),
			JSON.stringify(keys(table))
		);
	}
	check(
		'the index marker moves with its pages, so the brain does not reindex',
		(
			pre
				.prepare(`SELECT indexed_commit_sha AS sha FROM brain_index_meta WHERE brain_id = ?`)
				.get('brain-acme-wiki') as { sha: string } | undefined
		)?.sha === 'abc'
	);
	check(
		'rows for a repo no brain holds are left alone',
		keys('brain_index_meta').includes('gone/repo')
	);
	check(
		"usage keeps its counts under the brain's key, and org-scope rows stay ''",
		JSON.stringify(keys('usage_daily')) === JSON.stringify(['', 'brain-acme-wiki']),
		JSON.stringify(keys('usage_daily'))
	);
}

// ---------------------------------------------------------------- dated pages
// loadDatedPages answers only from a current index and never reindexes.
{
	console.log('\ndated pages: current index only');
	resetDb();
	const dated = (check_at: string): FakePage => ({
		path: 'wiki/d.md',
		sha: 'sha-d-' + check_at,
		content: `---\ntype: Decision\ntests: "[[Page 0000 rev0]]"\ncheck_at: ${check_at}\n---\n\n# Dated\n`
	});
	gh.pages = [...makePages(3), dated('2026-11-01')];
	gh.head = 'commit-dated';
	check(
		'never built: nothing, and nothing is built',
		(await loadDatedPages(db, store, repo, brainId, config)) === null && meta() === undefined
	);
	await readUntilConverged(5);
	const pagesForWeek = d1Index(db)(brainId);
	check(
		'weekly body size limit excludes oversized files at the index',
		(await pagesForWeek.pageContents(['wiki/d.md'], 1)).size === 0 &&
			(await pagesForWeek.pageContents(['wiki/d.md'], 1024)).has('wiki/d.md')
	);
	const testPaths = () =>
		d1Index(db)(brainId).currentTestPaths(store, repo, config, 'wiki/p-0000.md', 'Page 0000 rev0');
	check('current tests resolve against page titles', (await testPaths()).join() === 'wiki/d.md');
	const got = await loadDatedPages(db, store, repo, brainId, config);
	check(
		'current: the dated page with its fields',
		got?.length === 1 &&
			got[0].path === 'wiki/d.md' &&
			got[0].fields.get('check_at')?.[0] === '2026-11-01',
		JSON.stringify(got)
	);
	// The local runtime: ensureFresh, then the line, from the real index.
	{
		const line = await pastDueLine({
			store,
			locator: repo,
			config,
			index: d1Index(db)(brainId),
			today: '2026-11-23'
		});
		check('past-due line over the real index', /1 commitment has reached/.test(line), line);
		check(
			'and none the day before the check date',
			(await pastDueLine({
				store,
				locator: repo,
				config,
				index: d1Index(db)(brainId),
				today: '2026-10-31'
			})) === ''
		);
	}
	gh.head = 'commit-dated-2';
	check(
		'unrelated reads skip reconciliation',
		(
			await d1Index(db)(brainId).currentTestPaths(
				store,
				repo,
				config,
				'wiki/p-0001.md',
				'Page 0001 rev0'
			)
		).length === 0 && meta()?.indexed_commit_sha === 'commit-dated'
	);
	const rows = () =>
		(sqlite.prepare('SELECT COUNT(*) AS n FROM brain_pages').get() as { n: number }).n;
	const before = rows();
	check(
		'behind the branch tip: dropped',
		(await loadDatedPages(db, store, repo, brainId, config)) === null
	);
	check(
		'and the index is left as it was',
		rows() === before && meta()?.indexed_commit_sha === 'commit-dated'
	);
	gh.head = 'commit-dated';
	sqlite.prepare('UPDATE brain_index_meta SET schema_version = 0 WHERE brain_id = ?').run(brainId);
	check(
		'behind the row shape: dropped',
		(await loadDatedPages(db, store, repo, brainId, config)) === null
	);
	sqlite
		.prepare(
			'UPDATE brain_index_meta SET schema_version = ?, rebuild_cursor = ? WHERE brain_id = ?'
		)
		.run(INDEX_SCHEMA_VERSION, 'wiki/p-0001.md', brainId);
	check('mid-rebuild: dropped', (await loadDatedPages(db, store, repo, brainId, config)) === null);
	sqlite
		.prepare('UPDATE brain_index_meta SET rebuild_cursor = NULL WHERE brain_id = ?')
		.run(brainId);
	gh.head = 'commit-dated-removed';
	gh.pages = makePages(3);
	check(
		'a possible match refreshes and drops a deleted test',
		(await testPaths()).length === 0 && meta()?.indexed_commit_sha === gh.head
	);
}

// Closed pages (an `outcome`) do not count toward the dated-page cap.
{
	console.log('\ndated pages: closed pages cannot fill the cap');
	resetDb();
	const closed = Array.from({ length: MAX_DATED_PAGES + 5 }, (_, i) => ({
		path: `wiki/a-${String(i).padStart(4, '0')}.md`,
		sha: `sha-closed-${i}`,
		content: `---\ntype: Decision\ncheck_at: 2026-10-01\noutcome: shipped\n---\n\n# Closed ${i}\n`
	}));
	const open = {
		path: 'wiki/z-open.md',
		sha: 'sha-open',
		content: '---\ntype: Decision\ncheck_at: 2026-10-02\n---\n\n# Open\n'
	};
	gh.pages = [...closed, open];
	gh.head = 'commit-closed';
	await readUntilConverged(5);
	const got = await loadDatedPages(db, store, repo, brainId, config);
	check(
		'only the open dated page is returned, past the cap of closed ones',
		got?.length === 1 && got[0].path === 'wiki/z-open.md',
		`${got?.length} pages`
	);
	// A blank outcome is not a recorded one (openCheck trims). The index drops blank values
	// itself, so the row is written directly.
	sqlite
		.prepare(
			`INSERT INTO brain_page_fields (brain_id, path, key, value, value_num) VALUES (?, 'wiki/z-open.md', 'outcome', '   ', NULL)`
		)
		.run(brainId);
	const blank = await loadDatedPages(db, store, repo, brainId, config);
	check(
		'a whitespace-only outcome still counts as open',
		blank?.length === 1 && blank[0].path === 'wiki/z-open.md',
		`${blank?.length} pages`
	);
}

// ---------- the offline report loader (scripts/local-brain.ts) ----------
//
// probe:report, consolidate:report and search comparisons open a folder with
// openFolderAsBrain. One read indexes at most REINDEX_PAGE_BUDGET pages, and a report
// makes no second read, so the loader has to keep reading until the whole folder is in.
{
	const folder = mkdtempSync(join(tmpdir(), 'loader-'));
	const pages = REINDEX_PAGE_BUDGET + 5;
	for (let i = 0; i < pages; i++)
		writeFileSync(join(folder, `page-${i}.md`), `# Page ${i}\n\nBody ${i}.\n`);
	const brain = await openFolderAsBrain(folder);
	try {
		const n = (await brain.indexDb
			.prepare('SELECT COUNT(*) AS n FROM brain_pages WHERE brain_id = ?1')
			.bind(brain.brainId)
			.first<{ n: number }>())!.n;
		check(
			'the report loader indexes a folder larger than one reindex pass',
			n === pages,
			`${n} of ${pages} pages indexed`
		);
	} finally {
		await brain.cleanup();
		rmSync(folder, { recursive: true, force: true });
	}
}

{
	resetDb();
	const table = 'wiki/records/contact';
	const path = table + '/2026-08.md';
	const row = (key: string, date = '2026-08-05') =>
		`## ${key}\n\n- occurred_at: ${date}\n- subject: [[Ada]], [[Jay]]\n- gist: Met\n\n`;
	const week = () => recordWindow(db, brainId, '2026-08-01', '2026-08-07', 2);
	await replaceShard(
		db,
		brainId,
		path,
		'a',
		row('same') + row('two') + row('three') + row('bad', '2026-02-30')
	);
	const initial = await week();
	check(
		'record window bounds the preview, keeps the total and reports invalid rows',
		initial.total === 3 && initial.rows.length === 2 && initial.skipped === 1
	);
	await replaceShard(db, 'other', path, 'b', row('same'));
	await replaceShard(db, brainId, table + '/2026-07.md', 'c', row('same', '2026-07-01'));
	const conflict = await week();
	const filter = { table: table + '.md', from: '2026-08-05', through: '2026-08-05' };
	const query = d1Index(db)(brainId).queryRecords;
	const multi = new Set(['subject']);
	const grouped = await query({ ...filter, group_by: 'subject' }, multi);
	check(
		'one count per participant, exclusive of conflicts and other brains',
		grouped.total === 2 &&
			grouped.invalid === 1 &&
			grouped.conflicts === 1 &&
			'groups' in grouped &&
			grouped.groups.length === 2 &&
			grouped.groups.every((g) => g.count === 2 && g.latest === '2026-08-05')
	);
	const drilled = await query({ ...filter, where: { subject: '[[Jay]]', gist: 'Met' } }, multi);
	check(
		'drilldown matches the second participant and preserves source keys',
		drilled.total === 2 &&
			'rows' in drilled &&
			drilled.rows.every((r) => r.key !== 'same' && r.path === path)
	);
	const missing = await query({ ...filter, group_by: 'unit', where: { unit: null } }, multi);
	check(
		'a missing group value can be inspected',
		'groups' in missing && missing.groups[0]?.value === null && missing.groups[0]?.count === 2
	);
	const exact = await query({ ...filter, where: { gist: "Met' OR 1=1 --" } }, multi);
	check('filter values are data', exact.total === 0);

	check(
		'a conflicting key outside the week is withheld within its brain and table',
		conflict.total === 2 && conflict.skipped === 2 && !conflict.rows.some((r) => r.key === 'same')
	);
	failBatchStatement = 2;
	try {
		await replaceShard(db, brainId, path, 'd', row('replacement'));
	} catch {
	} finally {
		failBatchStatement = null;
	}
	check(
		'interrupted replacement rolls back rows and links',
		(await week()).total === 2 &&
			(
				sqlite
					.prepare('SELECT COUNT(*) n FROM brain_record_links WHERE brain_id=? AND path=?')
					.get(brainId, path) as { n: number }
			).n === 6
	);
	await replaceShard(db, brainId, path, 'e', row('replacement'));
	check(
		'replacing a shard removes vanished rows and diagnostics',
		(await week()).total === 1 && (await week()).skipped === 0
	);
	await replaceShard(
		db,
		brainId,
		path,
		'large',
		Array.from({ length: 2000 }, (_, i) => row('event-' + i)).join('')
	);
	const large = await week();
	const all = await query({ ...filter, group_by: 'subject', limit: 1 }, multi);
	check(
		'aggregate over all rows before limiting groups',
		all.total === 2000 &&
			'groups' in all &&
			all.groups.length === 1 &&
			all.groups[0].count === 2000 &&
			all.next_offset === 1
	);
	check(
		'thousands of linked rows in one shard use no page slots and return a bounded sample',
		large.total === 2000 &&
			large.rows.length === 2 &&
			(await d1Index(db)(brainId).listPages()).length === 0
	);
	await resetIndex(db, brainId);
	check(
		'reset removes record state for only this brain',
		(await week()).total === 0 &&
			(await recordWindow(db, 'other', '2026-08-01', '2026-08-07', 2)).total === 1
	);
}

{
	resetDb();
	const api = d1Index(db)(brainId);
	const table = 'wiki/records/signals';
	const signal = (key: string, date: string) =>
		'## test:' +
		key +
		'\n- occurred_at: ' +
		date +
		'\n- claim: [[wiki/p-0000]]\n- stance: challenges\n- gist: Observed\n- provenance: ref-' +
		key +
		'\n';
	gh.pages = [
		...makePages(1),
		{
			path: table + '.md',
			sha: 'signals',
			content:
				'---\ntype: Record Table\n---\n# Schema\n```okf-table\nfield: occurred_at (date, required)\nlink: claim (page)\nfield: stance (enum: supports|challenges|qualifies)\nfield: gist (text)\nfield: provenance (text)\n```'
		}
	];
	gh.head = 'signal-pages';
	await api.ensureFresh(store, repo, config);
	const row = async (brain: string, id: string, date: string) =>
		replaceShard(db, brain, table + '/' + date.slice(0, 7) + '.md', id, signal(id, date));
	await row(brainId, 'first', '2026-01-01');
	await row('other', 'elsewhere', '2026-02-01');
	await row(brainId, 'last', '2026-03-31');
	const count = async (date: string) => (await reconsiderations(api, date)).items.length;
	check(
		'only the inclusive 90 UTC days in this brain contribute to reconsideration',
		(await count('2026-03-30')) === 0 &&
			(await count('2026-03-31')) === 1 &&
			(await count('2026-04-01')) === 0
	);
	await row(brainId, 'first', '2025-12-15');
	check(
		'a conflicting identity outside the window disqualifies its challenge',
		(await count('2026-03-31')) === 0
	);
}

{
	resetDb();
	const api = d1Index(db)(brainId);
	const table = 'wiki/records/events';
	const declaration = {
		path: table + '.md',
		sha: 'schema',
		content:
			'---\ntype: Record Table\n---\n# Schema\n```okf-table\nfield: occurred_at (date, required)\n```'
	};
	const month = (n: number) => {
		const period = `2026-${String(n).padStart(2, '0')}`;
		return {
			path: table + '/' + period + '.md',
			sha: 'month' + n,
			content: `## evt:${n}\n\n- occurred_at: ${period}-01\n- subject: [[p-0000]]\n- gist: traceable${n}\n`
		};
	};
	const months = Array.from({ length: 12 }, (_, i) => month(i + 1));
	gh.pages = [...months, declaration, ...makePages(1)];
	gh.head = 'records-full';
	const first = await api.ensureFresh(store, repo, config);
	check(
		'record backlog consumes no page slots and does not delay concept freshness',
		!!first.recordsPending && storedTitles().size === 2 && meta()?.indexed_commit_sha === gh.head
	);
	await api.ensureFresh(store, repo, config);
	const win = () => recordWindow(db, brainId, '2026-01-01', '2026-12-31', 20);
	check(
		'resuming on the same head indexes all months without adding pages',
		(await win()).total === 12 && storedTitles().size === 2
	);
	check(
		'shard links remain discoverable for repointing',
		(await api.graph(config)).edges.some(
			(e) => e.source === month(2).path && e.target === 'wiki/p-0000.md'
		)
	);
	check(
		'direct shard writes defer to the record reconciler',
		!(await writeThroughIndex(db, brainId, config, gh.head, 'next', [month(2)], []))
	);
	gh.pages = [
		declaration,
		...makePages(1),
		{ ...month(2), sha: 'updated', content: month(2).content.replace('traceable2', 'corrected') }
	];
	gh.head = 'records-edit';
	for (let n = 0; n < 3; n++) await api.ensureFresh(store, repo, config);
	const changed = await win();
	check(
		'refresh removes deleted months and replaces changed rows',
		changed.total === 1 && changed.rows[0]?.fields.gist === 'corrected'
	);
	gh.pages = [...makePages(1), month(2)];
	gh.head = 'records-undeclare';
	await api.ensureFresh(store, repo, config);
	check(
		'without a declaration the monthly file is ordinary Markdown again',
		(await win()).total === 0 && storedTitles().has(month(2).path)
	);
	// Model a warm pre-cutover index with both the declaration and shard in FTS.
	gh.pages = [declaration, ...makePages(1), month(2)];
	sqlite
		.prepare('INSERT INTO brain_pages(brain_id,path,title,blob_sha,content) VALUES(?,?,?,?,?)')
		.run(brainId, declaration.path, 'Events', declaration.sha, declaration.content);
	sqlite.exec('ALTER TABLE brain_index_meta DROP COLUMN records_pending');
	sqlite.exec(readFileSync(new URL('0004_record_refresh.sql', INDEX_MIGRATIONS_DIR), 'utf8'));
	await api.ensureFresh(store, repo, config);
	check(
		'migration revisits a warm head and removes the monthly file from page search',
		(await win()).total === 1 &&
			!storedTitles().has(month(2).path) &&
			!(await api.search('traceable2', undefined, 10)).hits.length
	);
	gh.pages = Array.from({ length: 55 }, (_, i) => {
		const name = 'wiki/records/table-' + i;
		return [
			{ ...declaration, path: name + '.md' },
			{ ...month(2), path: name + '/2026-02.md' }
		];
	}).flat();
	gh.head = 'many-tables';
	let passes = 0;
	while ((await api.ensureFresh(store, repo, config)).recordsPending && ++passes < 10) {}
	const report = await weeklyReview(
		{
			listPages: api.listPages,
			recordWindow: api.recordWindow,
			pageContents: async () => {
				throw new Error('fetched record bodies');
			}
		},
		'2026-02-03'
	);
	check(
		'more than fifty monthly sources use only the date index, one occurrence per table',
		report.includes('Showing 20 of 55') && storedTitles().size === 55,
		report.slice(-140)
	);
	gh.head = 'failed-refresh';
	gh.pages[1] = {
		...gh.pages[1],
		sha: 'changed-row',
		content: gh.pages[1].content.replace('traceable2', 'recovered')
	};
	failBatchStatement = 1;
	const failure = await api.ensureFresh(store, repo, config);
	failBatchStatement = null;
	const recovered = await api.ensureFresh(store, repo, config);
	check(
		'record failure keeps the page index current and retries on the same head',
		failure.recordsPending === true &&
			!recovered.recordsPending &&
			meta()?.indexed_commit_sha === gh.head &&
			(await api.recordWindow('2026-02-01', '2026-02-03', 20)).rows.some(
				(r) => r.fields.gist === 'recovered'
			)
	);
}
done();
