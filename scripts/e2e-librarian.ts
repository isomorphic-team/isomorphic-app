// End-to-end battery for the tools that change a brain, driven through an in-memory
// MCP client against a real brain and a real content index. It covers:
//
//   - write_page: create, status, the update modes (lifecycle, append, edits, fields,
//     whole-body replace), one refusal per write decider (checkPageWrite,
//     planPageWrite, applyFieldPatch) proving nothing was committed, the ambiguous
//     anchor that aborts a batch, and the read ordering that pins a write to HEAD.
//   - write-through: a landed write advancing the index (GitHub) or leaving it for
//     reconciliation (fs), and search seeing the result.
//   - move_page and delete_page on pages, folders (including a merge into an existing
//     folder), dotfiles and attachments, with inbound links repointed or reported
//     through the index (backlinksTo, fetchInboundLinkersForPaths).
//   - custom tools: a tools/ page discovered by loadCustomToolDefs and invoked after
//     a reconnect.
//   - findings: the key validate prints is the key resolve accepts.
//   - search_pages `expect`.
//   - the page version (blob sha) read_page and view_page report, and the web URL
//     every widget tool carries in both halves of its result.
//   - attachments: binary bytes through a real commit, read_media, the URL-ingest
//     guards, and never overwriting a stored file.
//   - the ORG-scope tools that decide where a brain lands (`brains`, `connect_brain`,
//     `create_brain`), through orgContext / resolveOrgForPerson against real org
//     rows. One org deliberately holds NO brain: listAccessibleBrains cannot see it,
//     so it is the case a first adoption has to get right.
//   - the write-attempt ledger: a retried create or append lands once.
//   - configure_brain refusing to overwrite an existing config.
//
// TWO BACKENDS, ONE BATTERY (e2e-harness.ts). By default it runs against the fs + git
// BrainStore in a temporary directory: no network, no credentials, so it runs in CI.
// With --github it runs the identical assertions against scratch repos on the
// platform org (`brain-librarian-e2e-*`, deleted afterwards), which is the only way
// to prove the GitHub adapter itself. It ends by protecting the scratch repo's default
// branch and checking that successive writes join one pull request.
//
//   pnpm test:e2e-librarian                            (local, offline, in CI)
//   pnpm exec tsx scripts/e2e-librarian.ts --github    (real GitHub, by hand)
//
// The content index runs on a real SQLite database via node:sqlite in both modes,
// shimmed to the D1 surface, so ensureFresh / loadResolvedGraph / backlinksTo run for
// real exactly like prod.
import type { AccessibleBrain } from '../src/lib/orgs.ts';
import { McpServer } from '@modelcontextprotocol/server';
import { d1Index, indexRefs, readPageShas } from '../src/lib/brain-index.ts';
import { registerImportTools } from '../src/tools/importer.ts';
import { registerLibrarianTools } from '../src/tools/librarian.ts';
import { registerBrainTools } from '../src/tools/brains.ts';
import { countOrgChecks } from '../src/lib/org-pass.ts';
import { FEATURES, hasFeature } from '../src/lib/entitlements.ts';
import { entitlementSql } from '../ee/entitlements.ts';
import type { ConsolidationStep } from '../src/lib/review-checks.ts';
import { savePass } from '../src/lib/brain-pass.ts';
import {
	listAccessibleBrains,
	listAccessibleOrgs,
	listStoredBrainsInOrg,
	resolveOrgForPerson,
	assertRole,
	type Role
} from '../src/lib/orgs.ts';
import { registerMediaTools } from '../src/tools/media.ts';
import { registerCoreTools } from '../src/tools/core.ts';
import { brainApi } from '../src/tools/code-mode.ts';
import { registerBrainApp } from '../src/tools/apps.ts';
import { loadCustomToolDefs, registerCustomTools } from '../src/tools/custom.ts';
import { loadBrainConfig, loadOwnership } from '../src/lib/brain-config.ts';
import type { BrainStore } from '../src/lib/brain-repo.ts';
import { brainIdFor } from '../src/lib/orgs.ts';
import { INDEX_MIGRATIONS_DIR, localD1 } from '../src/local/d1-sqlite.ts';
import { guardStore } from '../src/lib/policy-guard.ts';
import { recordDetections } from '../src/lib/policy-store.ts';
import {
	conflictKey,
	policyKey,
	upsertFindings,
	readFindings,
	deleteFindings,
	type QueueFinding
} from '../src/lib/review-queue.ts';
import { webPathFor, webUrlFor } from '../src/lib/web-app.ts';
import { answerEdit } from '../src/lib/review-edits.ts';
import { parseReview } from '../src/lib/tool-payloads.ts';
import { RECORD_VIEW } from '../src/lib/view-directives.ts';
import { todayIso } from '../src/lib/wiki.ts';
import { checker } from './check.ts';
import { BIND_FIXTURE_STORAGE } from './fixture-storage.ts';
import { orgStorage } from '../src/lib/storage-connections.ts';
import {
	GITHUB_MODE,
	connect,
	eventually,
	scratchBrain,
	sleep,
	type CallResult
} from './e2e-harness.ts';

// ---- D1 over node:sqlite, the real migrations (src/local/d1-sqlite.ts) ----
const { db } = localD1();
// The content index in its own database, as a deployment that binds INDEX_DB has it: a
// tool reading the index through the platform database finds no rows here.
const { db: indexDb, sqlite: indexSqlite } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
const indexRows = (id: string) =>
	(
		indexSqlite.prepare('SELECT COUNT(*) AS n FROM brain_pages WHERE brain_id = ?').get(id) as {
			n: number;
		}
	).n;
const seedIndexRow = (id: string) =>
	indexSqlite
		.prepare(
			"INSERT OR REPLACE INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, 'wiki/left.md', 'Left', 'sha', 'left behind')"
		)
		.run(id);

// ---- the brain under test ----
const brain = await scratchBrain('brain-librarian-e2e', 'Librarian E2E test, safe to delete');
const { locator, brainId, name, headSha, settledHead } = brain;
// Swapped for a wrapper by the read-ordering probe; every tool reads it through getContext.
let store: BrainStore = brain.store;
// A second repo, existing but not yet a brain: what connect_brain adopts.
const adoptRepo = `${name}-adopt`;
// The GitHub client for the three PLATFORM operations (create a repo, list an
// installation's repos, check a repo exists). These are GitHub-as-a-platform, not
// a brain as storage, so BrainStore deliberately cannot back them and the offline
// mode has to stand in for them the way it stands in for the repo itself.
let platformOctokit: never;

if (GITHUB_MODE) {
	platformOctokit = brain.octokit as never;
	// Scaffolded like the first so the post-adopt config detection has actual content
	// to look at.
	await brain.scaffoldRepo(adoptRepo, 'Librarian E2E adopt target, safe to delete');
} else {
	// The offline stand-in for GitHub-as-a-platform. Narrow on purpose: it answers
	// only the two reads connect_brain makes, and answers them from a fixed set, so
	// "the installation can reach this repo" is a real branch with a real negative
	// case. What it CANNOT stand in for is the adapter itself, which is what
	// --github is for: there, post-adopt config detection runs against actual repo
	// content, and here it fails closed to needsConfig=false.
	const reachable = new Set([name, adoptRepo]);
	platformOctokit = {
		rest: {
			repos: {
				get: async ({ repo }: { owner: string; repo: string }) => {
					if (reachable.has(repo)) return { data: { name: repo } };
					const err: Error & { status?: number } = new Error('Not Found');
					err.status = 404;
					throw err;
				}
			},
			apps: {
				listReposAccessibleToInstallation: async () => ({
					data: {
						repositories: [...reachable].map((repo) => ({
							name: repo,
							owner: { login: locator.owner }
						}))
					}
				})
			}
		}
	} as never;
}

// ---- in-memory MCP client wired to the real handlers, with a full context ----
const server = new McpServer({ name: 'librarian-e2e', version: '0.0.0' });
// Counts writeBase calls: in PR mode it is what puts a write on the brain's open pull
// request, and a write tool that skips it plans against the default branch instead.
let writeHeadCalls = 0;
// The brain role every tool sees; flipped to prove a gate through the tool itself.
let callerRole: 'owner' | 'editor' | 'viewer' = 'owner';
// The caller's organization role and id; set only where a section proves an organization gate.
let callerOrgRole: 'owner' | 'admin' | 'editor' = 'owner';
let callerOrgId: string | undefined;
// The Worker wires the enterprise consolidation pass in only when it holds a model key.
let consolidate: ConsolidationStep | undefined;
// Makes the advisory part of validate throw, to prove the parts that stand apart survive.
let breakAdvisory = false;
// Wrapped in the guard as the Worker and the local runtime wrap it, so writes here raise
// the same policy findings.
const getContext = async () => {
	const config = await loadBrainConfig(store, locator);
	return {
		store: guardStore(
			{
				...store,
				writeBase: (...a: Parameters<BrainStore['writeBase']>) => {
					writeHeadCalls++;
					return store.writeBase(...a);
				}
			},
			{
				mode: config.policyMode,
				record: (detections) =>
					recordDetections(db, { brainId, mode: config.policyMode }, detections)
			}
		),
		locator,
		role: callerRole,
		orgRole: callerOrgRole,
		orgId: callerOrgId,
		config,
		author: undefined,
		db,
		brainId,
		...(() => {
			const refs = indexRefs(d1Index(indexDb), brainId);
			if (!breakAdvisory) return refs;
			const index = Object.create(refs.index) as typeof refs.index;
			index.allFields = async () => {
				throw new Error('advisory read failed');
			};
			return { ...refs, index };
		})(),
		policySecret: 'e2e-secret',
		consolidate,
		activeBrain: { id: name, label: name }
	};
};
registerLibrarianTools(server, getContext);
registerImportTools(server, getContext);
registerMediaTools(server, getContext);
// The two READ tools the app renders a page from. Registered here for the version
// contract below: only a real store hands out real blob shas, so a stub could not
// tell whether the sha a render reports is the one that page actually has.
registerCoreTools(server, getContext, { webBaseUrl: 'https://brain.example' });
// With a web base, so the result-link contract below runs against the real
// handlers rather than only against webUrlFor.
const WEB_BASE = 'https://brain.example';
registerBrainApp(server, getContext, { webBaseUrl: WEB_BASE });
const main = await connect(server);
const { client, call } = main;

const { check, done } = checker('librarian E2E checks');
// The commit the content index believes it reflects. GitHub writes can advance it
// synchronously; the fs backend deliberately cannot because its revision token is a
// digest of a mutable working tree rather than one immutable commit.
async function indexedSha(): Promise<string | null> {
	const row = await indexDb
		.prepare(`SELECT indexed_commit_sha FROM brain_index_meta WHERE brain_id = ?1`)
		.bind(brainId)
		.first<{ indexed_commit_sha: string | null }>();
	return row?.indexed_commit_sha ?? null;
}
async function fileText(path: string): Promise<string | null> {
	return (await store.readFile(locator, path))?.content ?? null;
}
// "The write landed as exactly ONE commit" is the atomic-bundle guarantee, and it
// has to be asked in a way BOTH backends can answer. Counting commits does that.
// Comparing revision identifiers would not: the fs backend's getRevision reports a digest
// of the working tree (so an edit made outside our tools still invalidates the index)
// while its listCommits reports real git shas, and those are two different identifier
// spaces on purpose.
async function commitCount(): Promise<number> {
	return (await store.listCommits(locator, { limit: 2000 })).length;
}
async function assertOneCommit(label: string, before: number) {
	const n = await eventually(
		async () => (await commitCount()) - before,
		(v) => v === 1
	);
	check(`${label}: exactly one commit`, n === 1, `commits added = ${n}`);
}
// A refusal's contract: it says why, and the brain is exactly as it was.
async function assertRefused(
	label: string,
	r: CallResult,
	why: RegExp,
	before: { commits: number; path: string; text: string | null }
) {
	check(label, r.isError && why.test(r.text), r.text);
	check(`${label}: nothing committed`, (await commitCount()) === before.commits);
	check(`${label}: the page is unchanged`, (await fileText(before.path)) === before.text);
}
async function snapshot(path: string) {
	await settledHead();
	return { commits: await commitCount(), path, text: await fileText(path) };
}
// A widget result carries its web URL in BOTH halves: a host that receives
// structuredContent hands the model that and drops the text, so a link only in the
// text block is a link no model sees. Whole-string equality, not a substring search.
function checkWebUrl(tool: string, r: CallResult, expected: string) {
	check(
		`${tool} carries its URL in structuredContent`,
		r.sc.webUrl === expected,
		String(r.sc.webUrl)
	);
	check(
		`${tool} carries the same URL in its text`,
		/Open in browser: (\S+)$/.exec(r.text)?.[1] === expected,
		r.text.slice(-160)
	);
}
// Poll find_inbound_links until it sees `linker`: proves the tree + content
// index are consistent for `target` before we run a destructive op that reads
// the same index. (find_inbound_links resolves via loadResolvedGraph, the same
// path delete_page / move_page discovery uses, so once it agrees, they will.)
async function waitInbound(target: string, linker: string) {
	const r = await eventually(
		() => call('find_inbound_links', { path: target }),
		(res) => res.text.includes(linker)
	);
	check(`index sees ${linker} → ${target}`, r.text.includes(linker), r.text);
}

try {
	// ── write_page (create): a new page, one bundled commit ──────────────────
	await settledHead();
	let before = await commitCount();
	let r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		title: 'Acme',
		description: 'Rocket-parts customer',
		content: '# Acme\n\nThey buy rockets.\n'
	});
	check('write_page (create) succeeds', !r.isError, r.text);
	check('write_page speaks wiki, not git', !/commit|sha|branch/i.test(r.text), r.text);
	const acmeCreated = await eventually(
		() => fileText('wiki/customers/acme.md'),
		(t) => !!t && /They buy rockets/.test(t)
	);
	check(
		'write_page leaves default-stable status absent on create',
		!/^status:/m.test(acmeCreated ?? ''),
		acmeCreated ?? ''
	);
	await assertOneCommit('write_page create', before);

	// A caller can make the OKF lifecycle state explicit in the create call instead
	// of paying for a second write.
	await settledHead();
	before = await commitCount();
	r = await call('write_page', {
		path: 'wiki/customers/northwind.md',
		title: 'Northwind',
		content: '# Northwind\n\nA stable customer page.\n',
		status: 'stable'
	});
	check('write_page (create with status) succeeds', !r.isError, r.text);
	check('write_page (create with status) reports it', /status stable/.test(r.text), r.text);
	const northwindStable = await eventually(
		() => fileText('wiki/customers/northwind.md'),
		(t) => !!t && /status:\s*stable/.test(t)
	);
	check(
		'write_page honors OKF status on create',
		/status:\s*stable/.test(northwindStable ?? ''),
		northwindStable ?? ''
	);
	await assertOneCommit('write_page create with status', before);

	// ── refusals: one per decider, each proving nothing was committed. The
	//    decisions themselves are pinned in test-page-patch; these prove the tool
	//    acts on them. planPageWrite: mode:create on an existing path. ─────────
	let unchanged = await snapshot('wiki/customers/acme.md');
	r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		content: '# clobber\n',
		mode: 'create'
	});
	await assertRefused(
		'write_page mode:create refuses an existing path',
		r,
		/already exists/i,
		unchanged
	);

	// The target blob must be read only after the write's head is captured. Delay
	// writeBase so the formerly-parallel implementation deterministically starts
	// readFile first and fails this assertion; ordered reads pass and pin the blob to
	// that commit.
	const underlyingStore = store;
	let capturedHead: string | null = null;
	let targetReadBeforeHead = false;
	let targetReadRef: string | undefined;
	store = {
		...underlyingStore,
		writeBase: async (repo, opts) => {
			await sleep(30);
			const head = await underlyingStore.writeBase(repo, opts);
			capturedHead = head.id;
			return head;
		},
		readFile: async (repo, path, ref) => {
			if (path === 'wiki/customers/acme.md') {
				if (!capturedHead) targetReadBeforeHead = true;
				targetReadRef = ref;
			}
			return underlyingStore.readFile(repo, path, ref);
		}
	};
	try {
		r = await call('write_page', {
			path: 'wiki/customers/acme.md',
			fields: { ordering_probe: 'safe' },
			mode: 'update'
		});
	} finally {
		store = underlyingStore;
	}
	check('the ordered-read probe write succeeds', !r.isError, r.text);
	check(
		'target content is read after HEAD and pinned to it',
		!targetReadBeforeHead && !!capturedHead && targetReadRef === capturedHead,
		`beforeHead=${targetReadBeforeHead} ref=${targetReadRef} head=${capturedHead}`
	);

	// ── write-through: a landed write advances the content index itself ──────
	//
	// Issue #31: writes left the index stale at the pre-write HEAD, so the read an
	// agent runs to VERIFY the write paid an incremental reindex — often the slowest
	// call of the session. A direct commit now folds its own pages into the index
	// (writeThroughIndex). Warm the index with a read, then prove a write advances
	// it with NO read in between.
	await settledHead();
	r = await call('search_pages', { query: 'rockets' });
	check('search warms the index', !r.isError, r.text);
	check(
		'index is fresh at HEAD after a read',
		(await indexedSha()) === (await headSha()),
		`indexed=${await indexedSha()} head=${await headSha()}`
	);
	r = await call('write_page', {
		path: 'wiki/notes/write-through-probe.md',
		title: 'Write Through Probe',
		content: '# Write Through Probe\n\nUniquely probe-xylophonic content.\n'
	});
	check('write_page (write-through probe) succeeds', !r.isError, r.text);
	await settledHead();
	check(
		GITHUB_MODE
			? 'the create advanced the index with no read in between'
			: 'the mutable fs backend leaves the index for reconciliation',
		GITHUB_MODE
			? (await indexedSha()) === (await headSha())
			: (await indexedSha()) !== (await headSha()),
		`indexed=${await indexedSha()} head=${await headSha()}`
	);
	r = await call('search_pages', { query: 'xylophonic' });
	check('the verifying search finds the new page', /write-through-probe\.md/.test(r.text), r.text);

	// Search relevance, through the real tool rather than the engine's own golden test
	// (docs/design/search-relevance.md). A sentence-shaped query matched nothing at all
	// before tokenization, whatever the brain held — the literal string is on no page.
	r = await call('search_pages', { query: 'what is the uniquely probe-xylophonic content' });
	check(
		'a sentence-shaped query reaches the page that answers it',
		/write-through-probe\.md/.test(r.text),
		r.text
	);
	check('and the response names the terms it searched', /Searched:/.test(r.text), r.text);
	check(
		'the hit lines still carry a path and line number',
		/write-through-probe\.md:\d+: /.test(r.text),
		r.text
	);

	// A move upserts the new path AND deletes the old one — both must be written
	// through, or the index would keep listing a page that no longer exists.
	r = await call('move_page', {
		path: 'wiki/notes/write-through-probe.md',
		new_path: 'wiki/notes/write-through-probe-moved.md'
	});
	check('move_page (write-through probe) succeeds', !r.isError, r.text);
	await settledHead();
	check(
		GITHUB_MODE
			? 'the move advanced the index with no read in between'
			: 'the fs move leaves the index for reconciliation',
		GITHUB_MODE
			? (await indexedSha()) === (await headSha())
			: (await indexedSha()) !== (await headSha()),
		`indexed=${await indexedSha()} head=${await headSha()}`
	);
	r = await call('search_pages', { query: 'xylophonic' });
	check(
		'search sees the moved path and not the old one',
		/write-through-probe-moved\.md/.test(r.text) && !/write-through-probe\.md:/.test(r.text),
		r.text
	);

	// ── write_page (metadata-only): an OKF lifecycle transition leaves the body
	//    untouched. ───────────────────────────────────────────────────────────
	await settledHead();
	before = await commitCount();
	r = await call('write_page', { path: 'wiki/customers/acme.md', status: 'deprecated' });
	check('write_page (lifecycle update) succeeds', !r.isError, r.text);
	const acmeDeprecated = await eventually(
		() => fileText('wiki/customers/acme.md'),
		(t) => !!t && /status:\s*deprecated/.test(t)
	);
	check(
		'lifecycle update set status to deprecated',
		/status:\s*deprecated/.test(acmeDeprecated ?? ''),
		acmeDeprecated ?? ''
	);
	check(
		'lifecycle update left the body untouched',
		(acmeDeprecated ?? '').includes('They buy rockets.'),
		acmeDeprecated ?? ''
	);
	await assertOneCommit('write_page lifecycle update (metadata-only)', before);

	// ── OKF conformance, against real blobs ──────────────────────────────────
	//
	// `type` is OKF's one required field: the argument must land in the file.
	await settledHead();
	before = await commitCount();
	r = await call('write_page', {
		path: 'wiki/vendors/swoogo.md',
		title: 'Swoogo',
		type: 'Vendor',
		content: '# Swoogo\n\nEvent registration platform.\n'
	});
	check('write_page accepts a type', !r.isError, r.text);
	const swoogo = await eventually(
		() => fileText('wiki/vendors/swoogo.md'),
		(t) => !!t && /type:/.test(t)
	);
	check('type: lands in frontmatter', /^type:\s*Vendor$/m.test(swoogo ?? ''), swoogo ?? '');
	await assertOneCommit('write_page with a type', before);

	// A type set on a later update must merge, not duplicate the key.
	r = await call('write_page', { path: 'wiki/vendors/swoogo.md', type: 'Event Platform' });
	check('write_page can retype an existing page', !r.isError, r.text);
	const retyped = await eventually(
		() => fileText('wiki/vendors/swoogo.md'),
		(t) => !!t && /Event Platform/.test(t)
	);
	check(
		'retype replaces rather than duplicating the key',
		(retyped ?? '').split('\n').filter((l) => /^type:/.test(l)).length === 1,
		retyped ?? ''
	);

	// Nested OKF frontmatter (v0.2 trust family) must survive a write. This is the
	// case that used to be silently destroyed: `generated:` collapsed to '' and
	// `sources:` lost every sub-key but the first.
	const nested = [
		'---',
		'type: Meeting Note',
		'title: Kickoff',
		// Persisted brains may carry the old Isomorphic value. Reads and unrelated
		// writes preserve it even though new status transitions use OKF values.
		'status: published',
		'sources:',
		'  - resource: /source/kickoff.md',
		'    title: Kickoff transcript',
		'generated:',
		'  by: e2e',
		'  at: 2026-07-24T00:00:00Z',
		'---',
		'',
		'# Kickoff',
		'',
		'Notes.'
	].join('\n');
	r = await call('write_page', { path: 'wiki/notes/kickoff.md', content: nested });
	check('write_page accepts nested OKF frontmatter', !r.isError, r.text);
	// Re-save it (metadata-only) so the frontmatter goes through serialize again.
	r = await call('write_page', { path: 'wiki/notes/kickoff.md', description: 'Kickoff notes' });
	check('re-save of a nested-frontmatter page succeeds', !r.isError, r.text);
	const kickoff = await eventually(
		() => fileText('wiki/notes/kickoff.md'),
		(t) => !!t && /description:\s*Kickoff notes/.test(t)
	);
	check(
		'nested sources[].resource survives a re-save',
		/-\s+resource:\s*\/source\/kickoff\.md/.test(kickoff ?? ''),
		kickoff ?? ''
	);
	check(
		'nested sources[].title survives (the sub-key that used to be dropped)',
		/title:\s*Kickoff transcript/.test(kickoff ?? ''),
		kickoff ?? ''
	);
	check(
		'nested generated.by/at survive',
		/by:\s*e2e/.test(kickoff ?? '') && /at:\s*2026-07-24/.test(kickoff ?? ''),
		kickoff ?? ''
	);
	check(
		'legacy published status survives an unrelated write',
		/status:\s*published/.test(kickoff ?? ''),
		kickoff ?? ''
	);

	r = await call('validate', {});
	check(
		'validate: a status OKF does not know is noted once',
		r.text.includes('[status-vocabulary:brain]'),
		r.text
	);

	// ── write_page (append / edits): change PART of a page without sending the
	//    rest of it. The point is that a caller who has never read the page can
	//    still edit it safely, so every check here is "the text I didn't name is
	//    still there". ─────────────────────────────────────────────────────────
	await settledHead();
	before = await commitCount();
	r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		append: '## Contacts\n\n- Wile E. Coyote'
	});
	check('write_page (append) succeeds', !r.isError, r.text);
	check('append reports what it added', /appended/i.test(r.text), r.text);
	const appended = await eventually(
		() => fileText('wiki/customers/acme.md'),
		(t) => !!t && t.includes('## Contacts')
	);
	check(
		'append kept the existing body',
		(appended ?? '').includes('They buy rockets.'),
		appended ?? ''
	);
	check('append kept frontmatter', /status:\s*deprecated/.test(appended ?? ''), appended ?? '');
	check(
		'append landed at the end',
		(appended ?? '').trimEnd().endsWith('- Wile E. Coyote'),
		appended ?? ''
	);
	await assertOneCommit('write_page append', before);

	await settledHead();
	before = await commitCount();
	r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		edits: [{ find: 'They buy rockets.', replace: 'They buy rockets and boosters.' }]
	});
	check('write_page (edits) succeeds', !r.isError, r.text);
	check('edits report the replacement count', /1 replacement/i.test(r.text), r.text);
	const edited = await eventually(
		() => fileText('wiki/customers/acme.md'),
		(t) => !!t && t.includes('and boosters')
	);
	check(
		'edit replaced the anchored text',
		(edited ?? '').includes('They buy rockets and boosters.'),
		edited ?? ''
	);
	check(
		'edit left the appended section alone',
		(edited ?? '').includes('- Wile E. Coyote'),
		edited ?? ''
	);
	check('edit left frontmatter alone', /title:\s*Acme/.test(edited ?? ''), edited ?? '');
	await assertOneCommit('write_page edits', before);

	// Ambiguous anchor: refuse, and write NOTHING (not even the edits that matched).
	await call('write_page', {
		path: 'wiki/customers/acme.md',
		append: '- Wile E. Coyote (billing)'
	});
	const ambiguous = await call('write_page', {
		path: 'wiki/customers/acme.md',
		edits: [
			{ find: 'They buy rockets and boosters.', replace: 'They buy a lot.' },
			{ find: 'Coyote', replace: 'Coyote, Esq.' }
		]
	});
	check(
		'edits refuse an ambiguous anchor',
		ambiguous.isError && /2 times/.test(ambiguous.text),
		ambiguous.text
	);
	const afterAmbiguous = await fileText('wiki/customers/acme.md');
	check(
		'a refused batch writes nothing (earlier edit not applied)',
		(afterAmbiguous ?? '').includes('They buy rockets and boosters.') &&
			!(afterAmbiguous ?? '').includes('They buy a lot.'),
		afterAmbiguous ?? ''
	);

	// checkPageWrite: an argument mix no page could satisfy.
	unchanged = await snapshot('wiki/customers/acme.md');
	r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		content: '# Acme\n',
		append: 'more'
	});
	await assertRefused('content + append is refused', r, /not both/i, unchanged);

	// The destructive path announces its blast radius, so a clobber is visible.
	r = await call('write_page', {
		path: 'wiki/customers/acme.md',
		content: '# Acme\n\nThey buy rockets and boosters.\n'
	});
	check(
		'a whole-body replace says how much it replaced',
		!r.isError && /replaced the whole body \(was \d+ lines/.test(r.text),
		r.text
	);

	// ══ move_page (folder path): repoint inbound md links, keep intra-folder
	//    links, no dangle. A folder path (no .md) moves the whole subtree. ══════
	// A folder with an intra-folder link + an outside page linking in.
	// Frontmatter a move must carry over line for line.
	const FLOW_FM = 'generated: { by: agent/1, at: "2026-06-20T22:53:05Z" }\ncode: "007"';
	await call('write_page', {
		path: 'wiki/proj/alpha.md',
		title: 'Alpha',
		content: '# Alpha\n\nPairs with [Beta](beta.md).\n'
	});
	await call('write_page', {
		path: 'wiki/proj/beta.md',
		title: 'Beta',
		content: `---\n${FLOW_FM}\n---\n\n# Beta\n\nStandalone.\n`
	});
	await call('write_page', {
		path: 'wiki/notes/ref.md',
		title: 'Ref',
		content: '# Ref\n\nSee [Alpha](../proj/alpha.md).\n'
	});
	await waitInbound('wiki/proj/alpha.md', 'wiki/notes/ref.md');

	await settledHead();
	before = await commitCount();
	r = await call('move_page', { path: 'wiki/proj', new_path: 'wiki/work' });
	check('move_page (folder) succeeds', !r.isError, r.text);
	check('move_page (folder) reports a repoint', /1 page\(s\) were repointed/.test(r.text), r.text);
	await assertOneCommit('move_page folder (moved blobs + inbound repoint + log)', before);

	const oldAlpha = await eventually(
		() => fileText('wiki/proj/alpha.md'),
		(t) => t === null
	);
	check('old folder path gone', oldAlpha === null);
	const newAlpha = (await fileText('wiki/work/alpha.md'))!;
	check('moved page kept its intra-folder link', /\(beta\.md\)/.test(newAlpha), newAlpha);
	const newBeta = (await fileText('wiki/work/beta.md'))!;
	check('folder move kept frontmatter lines', newBeta.includes(FLOW_FM), newBeta);
	await call('write_page', {
		path: 'wiki/notes/flow.md',
		content: `---\n${FLOW_FM}\n---\n\n# Flow\n`
	});
	await settledHead();
	r = await call('move_page', { path: 'wiki/notes/flow.md', new_path: 'wiki/notes/flow-2.md' });
	const movedFlow = (await fileText('wiki/notes/flow-2.md')) ?? '';
	check('page move kept frontmatter lines', movedFlow.includes(FLOW_FM), r.text + movedFlow);

	// A replaced page: its `superseded_by` is a link, so a move follows it and validate
	// names the page still pointing at the old one.
	await call('write_page', { path: 'wiki/okf/new metric.md', content: '# New metric\n' });
	await call('write_page', {
		path: 'wiki/okf/old.md',
		status: 'deprecated',
		fields: { superseded_by: '/wiki/okf/new%20metric.md', stale_after: '2020-01-01' },
		content: '# Old metric\n'
	});
	await call('write_page', {
		path: 'wiki/okf/reader.md',
		fields: { stale_after: '2020-01-01' },
		content: '# Reader\n\n[old](old.md) and [new](new%20metric.md)\n'
	});
	// Reserved by OKF at any level, so never read as a concept.
	await call('write_page', {
		path: 'wiki/okf/log.md',
		fields: { stale_after: '2020-01-01' },
		content: '# Log\n'
	});
	await waitInbound('wiki/okf/new metric.md', 'wiki/okf/old.md');
	await settledHead();
	r = await call('validate', {});
	check(
		'validate: page past stale_after',
		r.text.includes('[stale:wiki/okf/reader.md@2020-01-01]'),
		r.text
	);
	check(
		'validate: link to a replaced page',
		r.text.includes('[links-to-superseded:wiki/okf/old.md]'),
		r.text
	);
	check('validate: a nested log.md is not a concept', !r.text.includes('[stale:wiki/okf/log.md'));
	check('validate: an escaped link is not broken', !r.text.includes('new%20metric.md'), r.text);
	r = await call('move_page', { path: 'wiki/okf/new metric.md', new_path: 'wiki/okf/metric.md' });
	const oldMetric = (await fileText('wiki/okf/old.md')) ?? '';
	check(
		'move_page repoints superseded_by',
		oldMetric.includes('superseded_by: /wiki/okf/metric.md'),
		r.text + oldMetric
	);
	await call('delete_page', { path: 'wiki/okf' });
	await settledHead();
	const refAfter = (await fileText('wiki/notes/ref.md'))!;
	check(
		'outside inbound link repointed to new path',
		refAfter.includes('(../work/alpha.md)'),
		refAfter
	);

	// ══ move_page (folder path) MERGING into a folder that already exists. ══════
	// The reported dead end (issue #14): every scaffolded folder carries a
	// .gitkeep, so the destination always already had one, and the move was
	// refused over a file the caller never wrote. Archiving into an existing
	// archive is exactly the case where the destination is never empty.
	await call('write_page', {
		path: 'wiki/todos/task-one.md',
		title: 'Task One',
		content: '# Task One\n\nOpen.\n'
	});
	await call('write_page', {
		path: 'wiki/archive/todos/old-task.md',
		title: 'Old Task',
		content: '# Old Task\n\nDone long ago.\n'
	});
	// Folder markers on BOTH sides, written raw: no tool creates a dotfile.
	await store.write(locator, {
		message: 'scaffold folder markers',
		writes: [
			{ path: 'wiki/todos/.gitkeep', content: '' },
			{ path: 'wiki/archive/todos/.gitkeep', content: '' }
		]
	});
	await settledHead();

	before = await commitCount();
	r = await call('move_page', { path: 'wiki/todos', new_path: 'wiki/archive/todos' });
	check('move_page merges into an existing folder', !r.isError, r.text);
	check('merge is reported as a merge', /Merged into the existing/.test(r.text), r.text);
	await assertOneCommit('move_page folder merge', before);

	const mergedTask = await eventually(
		() => fileText('wiki/archive/todos/task-one.md'),
		(t) => t !== null
	);
	check('moved page landed in the existing folder', mergedTask !== null);
	check(
		'the folder that was already there kept its pages',
		(await fileText('wiki/archive/todos/old-task.md')) !== null
	);
	check(
		"destination's own folder marker survived",
		(await fileText('wiki/archive/todos/.gitkeep')) !== null
	);
	check('source folder is gone', (await fileText('wiki/todos/task-one.md')) === null);
	check("source's folder marker is gone", (await fileText('wiki/todos/.gitkeep')) === null);

	// A REAL collision still stops the move, and names what collided.
	await call('write_page', {
		path: 'wiki/inbox/old-task.md',
		title: 'Old Task',
		content: '# Old Task\n\nA different page with a colliding filename.\n'
	});
	await settledHead();
	r = await call('move_page', { path: 'wiki/inbox', new_path: 'wiki/archive/todos' });
	check('a real content collision still refuses', r.isError, r.text);
	check(
		'the refusal names the colliding path',
		/wiki\/archive\/todos\/old-task\.md/.test(r.text),
		r.text
	);

	// ══ move_page on a non-page FILE: addressable, not mistaken for a folder. ═══
	before = await commitCount();
	r = await call('move_page', {
		path: 'wiki/archive/todos/.gitkeep',
		new_path: 'wiki/inbox/.gitkeep'
	});
	check('move_page moves a dotfile', !r.isError, r.text);
	await assertOneCommit('move_page dotfile', before);
	check(
		'dotfile landed at its new path',
		(await eventually(
			() => fileText('wiki/inbox/.gitkeep'),
			(t) => t !== null
		)) !== null
	);
	r = await call('move_page', { path: 'wiki/nope/.gitkeep', new_path: 'wiki/inbox/x.gitkeep' });
	check('a missing file reports what was looked for', r.isError, r.text);
	check('no phantom "folder has no files"', !/it has no files/.test(r.text), r.text);

	// ══ delete_page on a non-page FILE: same routing, plus a reference check. ═══
	await store.write(locator, {
		message: 'add an asset to delete',
		writes: [{ path: 'wiki/assets/logo.svg', content: '<svg/>\n' }]
	});
	await call('write_page', {
		path: 'wiki/brand.md',
		title: 'Brand',
		content: '# Brand\n\n![Logo](assets/logo.svg)\n'
	});
	await settledHead();

	r = await call('delete_page', { path: 'wiki/nope/.gitkeep' });
	check('delete_page: a missing file says what it looked for', r.isError, r.text);
	check('delete_page: no phantom "no folder found"', !/No folder/.test(r.text), r.text);

	before = await commitCount();
	r = await call('delete_page', { path: 'wiki/assets/logo.svg' });
	check('delete_page deletes a non-page file', !r.isError, r.text);
	check('delete_page warns that a page still embeds it', /wiki\/brand\.md/.test(r.text), r.text);
	await assertOneCommit('delete_page file', before);
	check(
		'the file is gone',
		(await eventually(
			() => fileText('wiki/assets/logo.svg'),
			(t) => t === null
		)) === null
	);

	// The brain is still internally consistent after the move.
	r = await call('validate', {});
	check('validate clean after move_page (folder)', /no broken links/.test(r.text), r.text);

	// ══ move_page (single file): the .md path form still moves + repoints. ═════
	await waitInbound('wiki/work/alpha.md', 'wiki/notes/ref.md');
	await settledHead();
	before = await commitCount();
	r = await call('move_page', { path: 'wiki/work/alpha.md', new_path: 'wiki/work/alpha-1.md' });
	check('move_page (file) succeeds', !r.isError, r.text);
	await assertOneCommit('move_page file (moved blob + inbound repoint + log)', before);
	const refAfterFile = await eventually(
		() => fileText('wiki/notes/ref.md'),
		(t) => !!t && t.includes('(../work/alpha-1.md)')
	);
	check(
		'file move repointed the outside inbound link',
		(refAfterFile ?? '').includes('(../work/alpha-1.md)'),
		refAfterFile ?? ''
	);

	// ══ delete_page: "still referenced" note counts BOTH md and [[wikilinks]] ══
	// Two linkers into acme: one relative-md, one wikilink (by title).
	await call('write_page', {
		path: 'wiki/people/jane.md',
		title: 'Jane',
		content: '# Jane\n\nWorks with [Acme](../customers/acme.md).\n'
	});
	await call('write_page', {
		path: 'wiki/people/bob.md',
		title: 'Bob',
		content: '# Bob\n\nAlso knows [[Acme]].\n'
	});
	await waitInbound('wiki/customers/acme.md', 'wiki/people/jane.md');
	await waitInbound('wiki/customers/acme.md', 'wiki/people/bob.md');

	r = await call('delete_page', { path: 'wiki/customers/acme.md' });
	check('delete_page succeeds', !r.isError, r.text);
	check(
		'delete_page reports 2 referencing pages',
		/2 page\(s\) still link to it/.test(r.text),
		r.text
	);
	check('delete_page lists the md linker (jane)', r.text.includes('wiki/people/jane.md'), r.text);
	check(
		'delete_page lists the wikilink linker (bob)',
		r.text.includes('wiki/people/bob.md'),
		r.text
	);

	// ══ delete_page (folder path): deletes the whole subtree; inbound note counts
	//    [[wikilinks]] into the folder. A folder path (no .md) is the subtree form. ══
	await call('write_page', {
		path: 'wiki/temp/temp-item.md',
		title: 'Temp Item',
		content: '# Temp Item\n\nEphemeral.\n'
	});
	await call('write_page', {
		path: 'wiki/keep/pointer.md',
		title: 'Pointer',
		content: '# Pointer\n\nRefers to [[Temp Item]].\n'
	});
	await waitInbound('wiki/temp/temp-item.md', 'wiki/keep/pointer.md');

	r = await call('delete_page', { path: 'wiki/temp' });
	check('delete_page (folder) succeeds', !r.isError, r.text);
	check(
		'delete_page (folder) reports the wikilink linker',
		/still link into it/.test(r.text) && r.text.includes('wiki/keep/pointer.md'),
		r.text
	);
	const goneItem = await eventually(
		() => fileText('wiki/temp/temp-item.md'),
		(t) => t === null
	);
	check('deleted folder subtree is gone', goneItem === null);

	// ══ What every write records and repoints: the changelog line, the count of links a
	//    retitle repointed, [[filename]] links on a rename, non-page files in a folder. ══
	const logged = async (label: string, line: string) => {
		const log = (await fileText('wiki/log.md')) ?? '';
		check(`${label} is in the changelog`, log.includes(line), log.slice(0, 600));
	};
	await call('write_page', {
		path: 'wiki/trail/first-name.md',
		title: 'Trail One',
		content: 'x\n'
	});
	await logged('a create', 'Created "Trail One"');
	await call('write_page', {
		path: 'wiki/trail-ref.md',
		title: 'Trail ref',
		content: 'By title [[Trail One]] and [[Trail One]], by filename [[first-name]].\n'
	});
	await store.write(locator, {
		writes: [{ path: 'wiki/trail/data.csv', content: 'a,b\n' }],
		message: 'seed a non-page file',
		base: await store.getRevision(locator)
	});
	await waitInbound('wiki/trail/first-name.md', 'wiki/trail-ref.md');
	await settledHead();
	r = await call('write_page', { path: 'wiki/trail/first-name.md', title: 'Trail Two' });
	check(
		'a retitle counts the links it repointed',
		r.text.includes('2 link(s) to the old title repointed'),
		r.text
	);
	await waitInbound('wiki/trail/first-name.md', 'wiki/trail-ref.md');
	await settledHead();
	await call('move_page', {
		path: 'wiki/trail/first-name.md',
		new_path: 'wiki/trail/second-name.md'
	});
	const trailRef = (await fileText('wiki/trail-ref.md')) ?? '';
	check(
		'a rename repoints [[filename]] links',
		trailRef.includes('[[second-name]]') && !trailRef.includes('[[first-name]]'),
		trailRef
	);
	await logged('a move', 'second-name.md');
	await settledHead();
	r = await call('delete_page', { path: 'wiki/trail' });
	check('delete_page (folder) counts pages only', /\b1 page/.test(r.text), r.text);
	check(
		'delete_page (folder) removes non-page files too',
		(await fileText('wiki/trail/data.csv')) === null &&
			(await fileText('wiki/trail/second-name.md')) === null
	);
	await logged('a folder delete', 'wiki/trail');
	await call('delete_page', { path: 'wiki/trail-ref.md' });
	await settledHead();

	// ══ frontmatter fields: write_page `fields` ══
	// The reported case (issue #14): a todo-per-page vault marking finished work
	// done. The invariant under test on every assertion here is that the BODY never
	// moves, because the whole point is not having to read the page first.
	const TODO_BODY = '# Ship the importer\n\nA body line that must survive every field write.\n';
	await call('write_page', {
		path: 'wiki/todos/alpha.md',
		title: 'Todo alpha',
		type: 'Todo',
		content: TODO_BODY
	});
	await settledHead();

	before = await commitCount();
	r = await call('write_page', {
		path: 'wiki/todos/alpha.md',
		fields: { done: '2026-08-10', owner: 'ana', priority: 2 }
	});
	check('write_page fields: succeeds with no content argument', !r.isError, r.text);
	check('write_page fields: names what it set', /set done, owner, priority/.test(r.text), r.text);
	await assertOneCommit('write_page fields', before);
	const alpha = await eventually(
		() => fileText('wiki/todos/alpha.md'),
		(t) => !!t && /done:/.test(t)
	);
	check(
		'write_page fields: key is on the page',
		/done:\s*2026-08-10/.test(alpha ?? ''),
		alpha ?? ''
	);
	check(
		'write_page fields: numbers land as scalars',
		/priority:\s*2/.test(alpha ?? ''),
		alpha ?? ''
	);
	check(
		'write_page fields: the body is untouched',
		(alpha ?? '').includes('A body line that must survive every field write.'),
		alpha ?? ''
	);
	check(
		'write_page fields: managed frontmatter still intact',
		/type:\s*Todo/.test(alpha ?? '') && /title:\s*Todo alpha/.test(alpha ?? ''),
		alpha ?? ''
	);

	r = await call('write_page', { path: 'wiki/todos/alpha.md', fields: { owner: null } });
	check(
		'write_page fields: null removes a key',
		!r.isError && /removed owner/.test(r.text),
		r.text
	);
	const alphaCut = await eventually(
		() => fileText('wiki/todos/alpha.md'),
		(t) => !!t && !/owner:/.test(t)
	);
	check('write_page fields: the key is gone from the file', !/owner:/.test(alphaCut ?? ''));
	check('write_page fields: ...and the rest stayed', /done:\s*2026-08-10/.test(alphaCut ?? ''));

	// applyFieldPatch: a field write cannot flatten a nested block the caller has not
	// read. wiki/notes/kickoff.md carries the nested OKF sources:/generated: blocks.
	unchanged = await snapshot('wiki/notes/kickoff.md');
	r = await call('write_page', { path: 'wiki/notes/kickoff.md', fields: { sources: 'clobber' } });
	await assertRefused('write_page fields: refuses to flatten nested YAML', r, /nested/i, unchanged);
	r = await call('write_page', { path: 'wiki/notes/kickoff.md', fields: { reviewed: 'yes' } });
	check('write_page fields: writes alongside nested YAML', !r.isError, r.text);
	const kickoffAfter = await eventually(
		() => fileText('wiki/notes/kickoff.md'),
		(t) => !!t && /reviewed:\s*yes/.test(t)
	);
	check(
		'write_page fields: the nested block still round-trips',
		/-\s+resource:\s*\/source\/kickoff\.md/.test(kickoffAfter ?? '') &&
			/title:\s*Kickoff transcript/.test(kickoffAfter ?? ''),
		kickoffAfter ?? ''
	);

	// ══ custom tools: author a tool page, discover it via the index, invoke it ══
	// A tool page under tools/ becomes a `tool_<name>` MCP tool. Discovery is the
	// exact loadCustomToolDefs the Worker runs in buildServer; invocation runs the
	// bound read op against the real content index.
	// A dedicated searchable page with a unique term the bound op should find.
	await call('write_page', {
		path: 'wiki/kb/marker.md',
		title: 'Marker',
		content: '# Marker\n\nThe zorptastic sentinel value.\n'
	});
	r = await call('write_page', {
		path: 'wiki/tools/find-term.md',
		description: 'Search the brain for a term.',
		content:
			'Report the matches below.\n\n```tool\ninput: term (string) what to search for\nop: search_pages\narg: query = {{term}}\n```\n'
	});
	check('create tool page succeeds', !r.isError, r.text);
	check('create tool page nudges reconnect', /reconnect/i.test(r.text), r.text);
	await settledHead();

	const { defs, errors } = await loadCustomToolDefs(await getContext());
	check('discovers exactly one tool', defs.length === 1, JSON.stringify(errors));
	check('tool name is tool_find_term', defs[0]?.name === 'tool_find_term', defs[0]?.name);
	check('tool is a bound search_pages op', defs[0]?.op === 'search_pages');
	check(
		'validate reports no malformed tool pages',
		!/won't register/.test((await call('validate', {})).text)
	);
	await call('write_page', {
		path: 'wiki/tools/broken-tool.md',
		content: '```tool\nop: no_such_op\n```\n'
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'validate names a tool page that cannot register, and why',
		/1 custom tool page\(s\) won't register/.test(r.text) &&
			r.text.includes('- wiki/tools/broken-tool.md: '),
		r.text
	);
	await call('delete_page', { path: 'wiki/tools/broken-tool.md' });
	await settledHead();

	// Register on a fresh server+client (a "reconnect") and drive the tool.
	const toolServer = new McpServer({ name: 'librarian-e2e-tools', version: '0.0.0' });
	registerCustomTools(toolServer, getContext, defs);
	const tools = await connect(toolServer, 'e2e-tools');
	const listed = await tools.client.listTools();
	check(
		'tool_find_term appears in the tool list after reconnect',
		listed.tools.some((t) => t.name === 'tool_find_term')
	);
	const inv = await tools.call('tool_find_term', { term: 'zorptastic' });
	check(
		'tool runs its bound op against the brain',
		/wiki\/kb\/marker\.md/.test(inv.text),
		inv.text
	);
	check(
		'tool prepends its instruction body',
		/Report the matches below\./.test(inv.text),
		inv.text
	);
	await tools.close();

	// ══ commitments: the write reply prompts, validate lists what is coming due ═══
	const inDays = (n: number) =>
		new Date(Date.parse(todayIso()) + n * 86_400_000).toISOString().slice(0, 10);
	const comingBlock = (text: string) =>
		/Due and coming due[^\n]*\n(?:[^\n]+\n?)+/.exec(text)?.[0] ?? '';
	r = await call('validate', {});
	check(
		'validate says nothing is due when nothing is',
		r.text.includes('Nothing due or coming due.') && !r.text.includes('other field names'),
		r.text
	);
	r = await call('write_page', {
		path: 'wiki/decisions/pricing.md',
		title: 'Raise the price',
		type: 'Decision',
		content: 'We raise the price in the spring.'
	});
	check(
		'creating a Decision page prompts for check_at',
		/check_at: YYYY-MM-DD/.test(r.text),
		r.text
	);
	check(
		'the create reply offers the record view',
		/does not already show its record/.test(r.text) && r.text.includes('kind: backlinks'),
		r.text
	);
	r = await call('write_page', {
		path: 'wiki/decisions/pricing.md',
		fields: { expected: 'Churn stays under 5%', check_at: inDays(3) }
	});
	check('setting check_at silences the prompt', !/check_at: YYYY-MM-DD/.test(r.text), r.text);
	await call('write_page', {
		path: 'wiki/decisions/hiring.md',
		title: 'Hire a designer',
		type: 'Decision',
		content: 'Hire one.',
		fields: { expected: 'Offer accepted', check_at: inDays(30) }
	});
	await call('write_page', {
		path: 'wiki/notes/standup.md',
		title: 'Standup',
		type: 'Meeting',
		content: 'Notes.'
	});
	r = await call('write_page', {
		path: 'wiki/notes/standup.md',
		append: 'Pat sends the draft by Friday.'
	});
	check(
		'a deadline in appended text prompts for its own page',
		/reads like a commitment/.test(r.text),
		r.text
	);
	r = await call('write_page', { path: 'wiki/notes/standup.md', append: 'Lunch was fine.' });
	check(
		'an append with no deadline gets no prompt',
		!/reads like a commitment/.test(r.text),
		r.text
	);
	await settledHead();
	r = await call('validate', {});
	check(
		'validate lists a commitment due in 3 days',
		comingBlock(r.text).includes(
			'wiki/decisions/pricing.md): check due ' + inDays(3) + ' (in 3 days)'
		) && comingBlock(r.text).includes('Churn stays under 5%'),
		r.text
	);
	check(
		'validate leaves out a commitment due in 30 days',
		comingBlock(r.text) !== '' && !comingBlock(r.text).includes('wiki/decisions/hiring.md'),
		r.text
	);
	check(
		'a coming-due line carries no finding key',
		!/\[[a-z-]+:[^\]]*\]/.test(
			comingBlock(r.text)
				.split('\n')
				.find((l) => l.includes('wiki/decisions/pricing.md') && l.includes('in 3 days')) ?? '['
		),
		r.text
	);
	check(
		'the due block leads with dates without field-name boilerplate',
		r.text.includes('Due and coming due.') && !r.text.includes('other field names'),

		r.text
	);
	check(
		'the coming-due list comes before the findings',
		!r.text.includes('need a decision') ||
			r.text.indexOf('Due and coming due') < r.text.indexOf('need a decision'),
		r.text
	);
	r = await call('write_page', {
		path: 'wiki/decisions/vendor.md',
		title: 'Pick a vendor',
		type: 'Decision',
		content: 'Pick one.',
		fields: { expected: 'Shortlist agreed', due: inDays(2) }
	});
	check('a dated due gets no check_at prompt', !/check_at: YYYY-MM-DD/.test(r.text), r.text);
	await settledHead();
	r = await call('validate', {});
	check(
		'validate lists a commitment kept in due, naming the key',
		comingBlock(r.text).includes('wiki/decisions/vendor.md): due ' + inDays(2)) &&
			comingBlock(r.text).includes('(from `due`'),
		r.text
	);
	await call('write_page', { path: 'wiki/decisions/pricing.md', fields: { outcome: 'held' } });
	await settledHead();
	r = await call('validate', {});
	check(
		'an outcome removes it from the list',
		!comingBlock(r.text).includes('wiki/decisions/pricing.md'),
		r.text
	);

	await call('write_page', {
		path: 'wiki/decisions/ship.md',
		title: 'Ship the draft',
		type: 'Decision',
		content: 'Ship it.',
		fields: { expected: 'Draft out', due: inDays(-3) }
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'an overdue due is a finding in the due area, with its title, ahead of the findings',
		comingBlock(r.text).includes(
			`Ship the draft (wiki/decisions/ship.md): due ${inDays(-3)} (from \`due\`), nothing recorded.`
		) &&
			comingBlock(r.text).includes(`[prediction-due:wiki/decisions/ship.md@${inDays(-3)}]`) &&
			r.text.indexOf('Ship the draft') < r.text.indexOf('need a decision') &&
			r.text.split('[prediction-due:wiki/decisions/ship.md@').length === 2,
		r.text
	);
	await call('write_page', { path: 'wiki/decisions/ship.md', fields: { outcome: 'sent' } });
	await settledHead();

	// A commitment finding renders in the due area, outside the cap on the rest.
	await call('write_page', {
		path: 'wiki/decisions/vendor-review.md',
		title: 'Review the vendor',
		type: 'Decision',
		content: 'Review it.',
		fields: { state: 'proposed', owner: 'Pat' }
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'an open decision with no date is a finding in the due area, with title and owner',
		comingBlock(r.text).includes(
			'Review the vendor (wiki/decisions/vendor-review.md), owner Pat: open (state proposed), no check date.'
		) &&
			comingBlock(r.text).includes('[undated-commitment:wiki/decisions/vendor-review.md]') &&
			r.text.split('[undated-commitment:wiki/decisions/vendor-review.md]').length === 2,
		r.text
	);
	await call('write_page', {
		path: 'wiki/decisions/vendor-review.md',
		fields: { state: 'decided' }
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'closing it in its state field removes the finding',
		!r.text.includes('wiki/decisions/vendor-review.md), owner'),
		r.text
	);

	// Commitment findings show once, in the due area, even when the other findings fill their cap.
	const crowd = Array.from({ length: 14 }, (_, i) => `wiki/crowd/lonely-${i}.md`);
	const addCrowd = async (from: number, to: number) => {
		for (const path of crowd.slice(from, to))
			await call('write_page', { path, title: `Lonely ${path}`, content: 'Nothing links here.' });
	};
	await addCrowd(0, 3);
	await call('write_page', {
		path: 'wiki/decisions/ship.md',
		fields: { outcome: '', due: inDays(-3) }
	});
	await call('write_page', {
		path: 'wiki/decisions/vendor-review.md',
		fields: { state: 'proposed' }
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'with a few other findings listed, each commitment finding still shows once, in the due area',
		r.text.includes('need a decision') &&
			r.text.split('[prediction-due:wiki/decisions/ship.md@').length === 2 &&
			r.text.split('[undated-commitment:wiki/decisions/vendor-review.md]').length === 2 &&
			r.text.indexOf('[prediction-due:') < r.text.indexOf('need a decision'),
		r.text
	);
	await addCrowd(3, 14);
	await settledHead();
	r = await call('validate', {});
	const once = (needle: string) => r.text.split(needle).length - 1 === 1;
	const listAt = r.text.indexOf('need a decision');
	check(
		'commitment findings show once each, in the due area, while other findings fill their cap',
		listAt > 0 &&
			once('[prediction-due:wiki/decisions/ship.md@') &&
			once('[undated-commitment:wiki/decisions/vendor-review.md]') &&
			r.text.indexOf('[prediction-due:') < listAt &&
			r.text.indexOf('[undated-commitment:') < listAt &&
			(r.text.slice(listAt).match(/^\s+\[[a-z-]+:/gm) ?? []).length >= 12,
		r.text
	);
	// Text-only journey: walk past the full report cap without dismissing anything.
	{
		const overview = await call('validate', { focus: 'inbox' });
		const rows = overview.sc.items as { key?: string; kind: string }[] | undefined;
		check(
			'inbox: dated work comes first in a short reply, and tidying is counted, not listed',
			rows?.[0].key?.startsWith('prediction-due:wiki/decisions/ship.md@') === true &&
				rows.every((row) => row.kind !== 'structure') &&
				rows.every((row) => !row.key || overview.text.includes('[' + row.key + ']')) &&
				(overview.sc.counts as { structure: number }).structure > 12 &&
				overview.text.length < r.text.length,
			overview.text
		);
		const start = await call('validate', { focus: 'inbox', kind: 'structure', limit: 5 });
		const keys = new Set<string>();
		let seen = 0;
		let page = start;
		for (let n = 0; n < 30; n++) {
			for (const m of page.text.matchAll(/^\[([^\n]+?)\] /gm)) {
				keys.add(m[1]);
				seen++;
			}
			const next = page.text.match(/^Next: (.+)$/m)?.[1];
			if (!next) break;
			const args = JSON.parse(next);
			if (args.kind !== 'structure' || !args.brain || args.limit !== 5) break;
			page = await call('validate', args);
		}
		check(
			'inbox: every structure finding is reachable in text without repeats or resolving higher priorities',
			!start.isError &&
				keys.size === seen &&
				keys.size > 12 &&
				keys.size === start.sc.total &&
				!start.text.includes('prediction-due:') &&
				start.text.length < 1800,
			start.text
		);
		const due = await call('validate', { focus: 'inbox', kind: 'due' });
		check(
			'inbox: commitments include overdue and undated without maintenance',
			due.text.includes('[prediction-due:wiki/decisions/ship.md@') &&
				due.text.includes('[undated-commitment:wiki/decisions/vendor-review.md]') &&
				!due.text.includes('wiki/crowd') &&
				!due.text.includes('resolve') &&
				!due.text.includes('write_page'),
			due.text
		);
		check(
			'inbox: incompatible requests fail visibly',
			(await call('validate', { focus: 'week', kind: 'due' })).isError &&
				(await call('validate', { focus: 'inbox', finding: 'unknown', limit: 2 })).isError
		);
	}
	await call('write_page', { path: 'wiki/decisions/ship.md', fields: { outcome: 'sent' } });
	await call('write_page', {
		path: 'wiki/decisions/vendor-review.md',
		fields: { state: 'decided' }
	});
	for (const path of crowd) await call('delete_page', { path });
	await settledHead();

	const clientPath = 'wiki/deals/northwind.md';
	const step = 'Call the buyer by Friday';
	const written = await call('write_page', {
		path: clientPath,
		title: 'Northwind renewal',
		type: 'Deal',
		content: step,
		fields: { next_step: step, next_step_due: inDays(-4) }
	});
	check(
		'inline deadline stays on the client without a parallel commitment',
		!written.isError && !written.text.includes('reads like a commitment'),
		written.text
	);
	await settledHead();
	const followUp = () => call('validate', { focus: 'due' });
	const scanDue = () => call('validate', { focus: 'inbox', kind: 'due' });
	r = await call('validate', {});
	const dueNow = await followUp();
	const dueInbox = await scanDue();
	const reviewDates = JSON.stringify((await call('view_review', {})).sc.open);
	check(
		'a client action and date appear once across all four Review reads',
		[r.text, dueNow.text, dueInbox.text, reviewDates].every(
			(text) => text.split(step).length === 2 && text.includes(inDays(-4))
		) &&
			!r.text.includes('deadline-named') &&
			!r.text.includes('Nothing due or coming due'),
		r.text.slice(0, 500) + dueInbox.text
	);
	await call('write_page', { path: clientPath, fields: { next_step_due: inDays(2) } });
	await settledHead();
	const rescheduled = await followUp();
	check(
		'moving a follow-up keeps its action and retires the old date',
		rescheduled.text.includes(step) &&
			rescheduled.text.includes(inDays(2)) &&
			(await scanDue()).text.split(step).length === 2 &&
			!(await scanDue()).text.includes(inDays(-4)),
		rescheduled.text
	);
	await call('write_page', { path: clientPath, fields: { next_step_due: null } });
	await settledHead();
	check(
		'clearing a completed follow-up needs no outcome or extra page',
		!(await followUp()).text.includes(step)
	);
	await call('write_page', { path: clientPath, fields: { next_step_due: inDays(-4) } });
	await call('write_page', { path: 'wiki/deals/northwind.md', fields: { stage: 'lost' } });
	await settledHead();
	r = await call('validate', {});
	check('a closed stage removes it from the block', !r.text.includes(step), r.text);

	// ══ feature offers: one line after the due area, dismissed through resolve ═══
	// The earlier sections leave dated decisions behind; clear them so the brain is the
	// motivating shape: many decisions, none with a check date or outcome.
	for (const name of ['hiring', 'pricing', 'ship', 'vendor-review', 'vendor'])
		await call('delete_page', { path: `wiki/decisions/${name}.md` });
	for (let i = 1; i <= 6; i++)
		await call('write_page', {
			path: `wiki/offers/d${i}.md`,
			title: `Offer decision ${i}`,
			type: 'Decision',
			content: `Decision ${i}.`,
			fields: { owner: 'Pat' }
		});
	await settledHead();
	const OFFER_KEY = '[feature-offer:commitments]';
	r = await call('validate', {});
	const offerAt = r.text.indexOf(OFFER_KEY);
	check(
		'validate offers the commitments feature right after the due area',
		offerAt > r.text.indexOf('Nothing due or coming due') &&
			r.text.slice(0, offerAt).includes('Tell the person:') &&
			r.text.includes('Only if yes:') &&
			r.text.split(OFFER_KEY).length === 2 &&
			(!r.text.includes('need a decision') || offerAt < r.text.indexOf('need a decision')),
		r.text
	);
	check(
		'the offer is not counted in the findings intro',
		!/\n\d+ finding\(s\) need a decision/.test(r.text) ||
			!r.text.slice(r.text.indexOf('need a decision')).includes(OFFER_KEY),
		r.text
	);
	// Each wire from the caller and the findings to the offer, driven through validate.
	callerRole = 'viewer';
	r = await call('validate', {});
	check('a viewer is shown no offer', !r.text.includes('[feature-offer:'), r.text);
	callerRole = 'owner';
	await call('write_page', {
		path: 'wiki/offers/open.md',
		title: 'Open decision',
		type: 'Decision',
		content: 'Still open.',
		fields: { state: 'proposed' }
	});
	await settledHead();
	r = await call('validate', {});
	check(
		'commitment findings suppress the offer and keep the header short',
		r.text.includes('[undated-commitment:wiki/offers/open.md]') &&
			!r.text.includes('[feature-offer:') &&
			!r.text.includes('A check date puts a commitment in this list when it comes due.'),
		r.text
	);
	await call('delete_page', { path: 'wiki/offers/open.md' });
	await settledHead();

	r = await call('resolve', {
		decisions: [
			{ finding: 'feature-offer:commitments', action: 'dismiss', why: 'tracked elsewhere' }
		]
	});
	check('resolve dismisses an offer by its key', !r.isError, r.text);
	await settledHead();
	r = await call('validate', {});
	check('a dismissed offer is gone from validate', !r.text.includes(OFFER_KEY), r.text);
	await call('write_page', {
		path: 'wiki/offers/d1.md',
		fields: { expected: 'Done', check_at: inDays(3) }
	});
	await settledHead();

	// The enterprise offer: a tension this run, an organization admin, no entitlement.
	const EE_OFFER = 'enterprise edition can check';
	const OFFER_ORG = 'org-e2e-offers';
	callerOrgId = OFFER_ORG;
	callerOrgRole = 'admin';
	r = await call('validate', {});
	check('no tension, no enterprise offer', !r.text.includes(EE_OFFER), r.text);
	const twin =
		'The vendor review covers security posture, data residency, uptime history, support response times, pricing tiers, renewal terms, exit provisions and audit rights for the supplier.';
	for (const n of [1, 2])
		await call('write_page', {
			path: `wiki/twins/twin-${n}.md`,
			title: `Twin ${n}`,
			content: twin
		});
	await settledHead();
	r = await call('validate', {});
	check(
		'a near-duplicate tension, an org admin and no entitlement shows the enterprise offer',
		/\[near-duplicate:/.test(r.text) &&
			r.text.includes(EE_OFFER) &&
			r.text.includes('[feature-offer:consolidation]') &&
			r.text.indexOf('[feature-offer:consolidation]') < r.text.indexOf('need a decision'),
		r.text
	);
	callerOrgRole = 'editor';
	r = await call('validate', {});
	check('an organization editor is shown no enterprise offer', !r.text.includes(EE_OFFER), r.text);
	callerOrgRole = 'admin';
	callerOrgId = undefined;
	r = await call('validate', {});
	check(
		'a brain with no organization is shown no enterprise offer',
		!r.text.includes(EE_OFFER),
		r.text
	);
	callerOrgId = OFFER_ORG;
	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId: OFFER_ORG,
				feature: FEATURES.enterprise,
				source: 'manual',
				now: Date.now()
			})
		)
		.run();
	r = await call('validate', {});
	check(
		'an entitled organization is shown no enterprise offer',
		!r.text.includes(EE_OFFER),
		r.text
	);
	await db
		.prepare(entitlementSql({ kind: 'revoke', orgId: OFFER_ORG, feature: FEATURES.enterprise }))
		.run();
	for (const n of [1, 2]) await call('delete_page', { path: `wiki/twins/twin-${n}.md` });
	await settledHead();
	callerOrgId = undefined;
	callerOrgRole = 'owner';

	// ══ run_script's brain: the API a sandboxed script reads through ══
	// brainApi over the real index and store. The sandbox around it is pnpm test:code-mode.
	await call('write_page', {
		path: 'wiki/kb/pointer.md',
		title: 'Pointer',
		fields: { owner: 'ana' },
		content: 'See [the marker](marker.md).\n'
	});
	await settledHead();
	const api = brainApi(await getContext());
	const found = await api.search('zorptastic', { limit: 10 });
	check(
		'brain.search finds a page by a term',
		found.some((h) => h.path === 'wiki/kb/marker.md'),
		JSON.stringify(found)
	);
	const pointer = await api.read('wiki/kb/pointer.md');
	check(
		'brain.read returns title, frontmatter fields and body',
		pointer?.title === 'Pointer' &&
			pointer.fields?.owner === 'ana' &&
			/the marker/.test(pointer.body),
		JSON.stringify(pointer)
	);
	check('brain.read of a missing page is null', (await api.read('wiki/kb/nope.md')) === null);
	const kbPaths = (await api.list('wiki/kb/')).map((p) => p.path);
	check(
		'brain.list filters by prefix',
		kbPaths.includes('wiki/kb/pointer.md') && kbPaths.every((p) => p.startsWith('wiki/kb/')),
		kbPaths.join()
	);
	const linkers = await api.inbound('wiki/kb/marker.md');
	check(
		'brain.inbound lists the pages linking to one',
		linkers.includes('wiki/kb/pointer.md'),
		linkers.join()
	);
	const listing = (await api.list('wiki/kb/')).find((p) => p.path === 'wiki/kb/pointer.md');
	check(
		'brain.list carries indexed frontmatter, each value a list',
		listing?.fields.owner?.join() === 'ana',
		JSON.stringify(listing)
	);

	// brain.open must list what the inbox lists: one source, two readers.
	await call('write_page', {
		path: 'wiki/openlist/late.md',
		title: 'Late decision',
		type: 'Decision',
		content: 'Late.',
		fields: { owner: 'ana', expected: 'It ships', check_at: inDays(-4) }
	});
	await call('write_page', {
		path: 'wiki/openlist/undated.md',
		title: 'Undated decision',
		type: 'Decision',
		content: 'Undated.',
		fields: { owner: 'ben', state: 'open' }
	});
	await call('write_page', {
		path: 'wiki/openlist/soon.md',
		title: 'Soon decision',
		type: 'Decision',
		content: 'Soon.',
		fields: { owner: 'ana', expected: 'Signed', check_at: inDays(5) }
	});
	await call('write_page', {
		path: 'wiki/openlist/client.md',
		title: 'Client',
		type: 'Client',
		content: 'Client.',
		fields: { owner: 'ana', next_step: 'Call them', next_step_due: inDays(-2) }
	});
	await settledHead();
	const open = await brainApi(await getContext()).open();
	const itemAt = (name: string) => open.items.find((i) => i.path === `wiki/openlist/${name}.md`);
	const late = itemAt('late');
	check(
		'brain.open gives a due commitment as data',
		late?.kind === 'due' &&
			late.owner === 'ana' &&
			late.title === 'Late decision' &&
			late.date === inDays(-4) &&
			late.expected === 'It ships' &&
			!!late.key,
		JSON.stringify(late)
	);
	check(
		'brain.open names the page of an undated commitment',
		itemAt('undated')?.kind === 'due' && itemAt('undated')?.owner === 'ben',
		JSON.stringify(open.items)
	);
	check(
		'brain.open lists a date still ahead as coming, with no key',
		itemAt('soon')?.kind === 'coming' && itemAt('soon')?.date === inDays(5) && !itemAt('soon')?.key,
		JSON.stringify(itemAt('soon'))
	);
	check(
		'brain.open gives a passed follow-up date no key, since resolve does not take one',
		itemAt('client')?.kind === 'due' &&
			itemAt('client')?.date === inDays(-2) &&
			!itemAt('client')?.key,
		JSON.stringify(itemAt('client'))
	);
	// The inbox groups a page's dates and leaves tidying to its own kind; a script gets each alone.
	type WireItem = {
		key?: string;
		date?: string;
		followUp?: { sourcePath: string; date: string };
		with?: WireItem[];
	};
	const inbox = await call('validate', { focus: 'inbox', limit: 20 });
	const wire = inbox.sc as { total: number; items: WireItem[] };
	const flat = (items: WireItem[]): string[] =>
		items.flatMap((i) => [
			i.key ?? `${i.followUp!.sourcePath}@${i.followUp!.date}`,
			...flat(i.with ?? [])
		]);
	const scriptList = open.items
		.filter((i) => i.kind !== 'structure')
		.map((i) => i.key ?? `${i.path}@${i.date}`);
	check(
		'brain.open and the inbox list the same items, most urgent first',
		wire.total === wire.items.length &&
			scriptList.length > 0 &&
			scriptList[0] === flat(wire.items)[0] &&
			[...scriptList].sort().join() === flat(wire.items).sort().join(),
		JSON.stringify([wire, scriptList])
	);
	// A conflict finding is for editors, so a viewer's script must not see it.
	const shas = await (await getContext()).index.pageShas();
	const paths = ['wiki/openlist/late.md', 'wiki/openlist/soon.md'];
	const conflictOf = (o: Awaited<ReturnType<typeof api.open>>) =>
		o.items.some((i) => i.key === 'conflict:openlist');
	await upsertFindings(db as never, brainId, [
		{
			key: 'conflict:openlist',
			kind: 'conflict',
			paths,
			headline: 'Two dates.',
			evidence: [],
			proposal: null,
			scores: null,
			pageShas: Object.fromEntries(paths.map((p) => [p, shas.get(p)!])),
			runId: 'r0',
			clusterId: null,
			authorUserId: null
		}
	]);
	const asOwner = await brainApi(await getContext()).open();
	callerRole = 'viewer';
	const asViewer = await brainApi(await getContext()).open();
	callerRole = 'owner';
	check(
		'brain.open shows a conflict to an editor and not to a viewer',
		conflictOf(asOwner) && !conflictOf(asViewer),
		JSON.stringify([asOwner.items, asViewer.items])
	);
	await deleteFindings(db as never, brainId, ['conflict:openlist']);
	// Writing through the script API lands exactly what the tools land.
	const canWrite = async () => {
		if (callerRole === 'viewer') throw new Error('This action requires editor access.');
		return getContext();
	};
	const rw = brainApi(await getContext(), undefined, canWrite);
	const why = (p: Promise<unknown>) =>
		p.then(
			() => 'no error',
			(e: Error) => e.message
		);
	const commitsBefore = await commitCount();
	await rw.list('wiki/scripted/');
	const wroteText = await rw.write({
		path: 'wiki/scripted/one.md',
		title: 'Scripted one',
		type: 'Note',
		content: 'See [soon](../openlist/soon.md).',
		fields: { owner: 'ana' }
	});
	await rw.write({ path: 'wiki/scripted/one.md', append: 'Added line.', fields: { owner: 'ben' } });
	await rw.move('wiki/openlist/soon.md', 'wiki/scripted/soon.md');
	const one = await rw.read('wiki/scripted/one.md');
	check(
		'brain.write creates and patches, and brain.move repoints links',
		wroteText.includes('Brain: ') &&
			one?.fields?.owner === 'ben' &&
			one.body.includes('Added line.') &&
			one.body.includes('(soon.md)'),
		JSON.stringify([wroteText, one])
	);
	const scripted = await rw.list('wiki/scripted/');
	check(
		'a list after a write in the same run sees it',
		scripted.map((p) => p.path).join() === 'wiki/scripted/one.md,wiki/scripted/soon.md' &&
			scripted[0].fields.owner?.join() === 'ben',
		JSON.stringify(scripted)
	);
	await rw.move('wiki/scripted/soon.md', 'wiki/openlist/soon.md');
	await rw.delete('wiki/scripted/one.md');
	const again = await rw.delete('wiki/scripted/one.md');
	check(
		'brain.delete removes a page, and an identical repeat is answered from the ledger',
		(await rw.read('wiki/scripted/one.md')) === null && again.startsWith('Already made'),
		again
	);
	const scriptedCommits = (await commitCount()) - commitsBefore;
	check('each scripted write is one commit', scriptedCommits === 5, String(scriptedCommits));
	const refusals = [
		await why(rw.write({ path: 'source/raw.md', content: 'x' })),
		await why(rw.write({ path: 'wiki/x.md', contents: 'x' })),
		await why(rw.write({ path: 'wiki/x.md', content: 'x', brain: 'other' })),
		await why(rw.delete('wiki/not-there.md')),
		await why(brainApi(await getContext()).write({ path: 'wiki/x.md', content: 'x' }))
	];
	const elsewhereApi = brainApi(await getContext(), undefined, async () => ({
		...(await getContext()),
		brainId: 'another'
	}));
	refusals.push(await why(elsewhereApi.write({ path: 'wiki/x.md', content: 'x' })));
	callerRole = 'viewer';
	refusals.push(
		await why(
			brainApi(await getContext(), undefined, canWrite).write({ path: 'wiki/x.md', content: 'x' })
		)
	);
	callerRole = 'owner';
	check(
		'a script write is refused as the tool refuses it, and commits nothing',
		/source/.test(refusals[0]) &&
			/contents/.test(refusals[1]) &&
			/brain/.test(refusals[2]) &&
			/does not exist/.test(refusals[3]) &&
			/read-only/.test(refusals[4]) &&
			/brain changed/.test(refusals[5]) &&
			/requires editor/.test(refusals[6]) &&
			(await commitCount()) - commitsBefore === scriptedCommits,
		JSON.stringify(refusals)
	);
	for (const name of ['late', 'undated', 'soon', 'client'])
		await call('delete_page', { path: `wiki/openlist/${name}.md` });
	await settledHead();

	// ══ findings: validate surfaces, resolve records, validate stops re-raising ═══
	// The whole point of keying findings. Driven end to end because the ledger is a
	// real file in the repo and the round trip is what a user actually performs: the
	// pure test can prove filterDismissed filters, only this can prove the key
	// validate PRINTS is the key resolve ACCEPTS.
	await call('write_page', {
		path: 'wiki/stranded/lonely-note.md',
		title: 'Lonely Note',
		content: 'A page nothing links to, that links to nothing.'
	});
	await settledHead();

	// Take whichever finding validate actually printed rather than assuming one: the
	// report is capped, so a specific page may legitimately fall outside it, and a
	// test that depends on which page surfaced would be testing the ordering.
	r = await call('validate', {});
	const ISLAND = /\[(island:[^\]]+)\]/.exec(r.text)?.[1] ?? '';
	check('validate raises findings with resolvable keys', ISLAND.length > 0, r.text.slice(0, 400));
	const ISLAND_PAGE = ISLAND.slice('island:'.length);
	const pageBeforeDismiss = await fileText(ISLAND_PAGE);

	r = await call('resolve', {
		decisions: [{ finding: ISLAND, action: 'dismiss', why: 'deliberately standalone' }]
	});
	check('resolve records the dismissal', !r.isError, r.text);
	await settledHead();

	r = await call('validate', {});
	check('validate no longer raises a dismissed finding', !r.text.includes(ISLAND), r.text);
	check('validate says how many it withheld', /previously dismissed/.test(r.text), r.text);

	// Dismissing must not touch the page: it records a decision, it is not a fix.
	check(
		'dismissing edits no content',
		(await fileText(ISLAND_PAGE)) === pageBeforeDismiss && pageBeforeDismiss !== null
	);

	r = await call('resolve', {
		decisions: [{ finding: ISLAND, action: 'undismiss' }]
	});
	check('resolve reverses a dismissal', !r.isError, r.text);
	await settledHead();
	r = await call('validate', {});
	check('validate raises it again after undismiss', r.text.includes(`[${ISLAND}]`), r.text);

	// An import action (delete / alias / suppress / recreate) on a key that is not an
	// import finding is refused, and the refusal names the actions that key takes.
	r = await call('resolve', {
		decisions: [{ finding: 'link:wiki/a.md', action: 'suppress' }]
	});
	check(
		'a non-import key cannot take an import action',
		r.isError && /only applies to an import finding/.test(r.text) && /dismiss/.test(r.text),
		r.text
	);

	// ══ search_pages `expect`: the retrieval measurement, folded into the read ════
	r = await call('search_pages', {
		query: 'Lonely Note',
		expect: 'wiki/stranded/lonely-note.md'
	});
	check('expect reports where the page ranked', /ranked/i.test(r.text), r.text);
	const withoutExpect = await call('search_pages', { query: 'Lonely Note' });
	check(
		'expect measures without changing the results',
		withoutExpect.text.split('\n')[0] === r.text.split('\n')[0],
		`${withoutExpect.text.split('\n')[0]} vs ${r.text.split('\n')[0]}`
	);

	// Journey: a client changes while the saved directory still shows the old name.
	{
		const child = 'wiki/partners/quartz.md',
			directory = 'wiki/partner-directory.md';
		const rename = async (title: string) =>
			call('write_page', { path: child, title, content: '# ' + title + '\n' });
		await rename('Oldquartz');
		const saved = await call('write_page', {
			path: directory,
			title: 'Partner directory',
			content:
				'# Partner directory\n\n```okf-view\nkind: pages\nunder: wiki/partners/\nas: table\ncolumns: [title]\n```\n'
		});
		await rename('Newquartz');
		const stale = await call('search_pages', { query: 'Oldquartz' });
		const current = await call('search_pages', { query: 'Newquartz' });
		const live = await call('read_page', { path: directory });
		check(
			'MCP journey: find the current source and read the live directory without a stale search hit',
			(await fileText(directory))?.includes('Oldquartz') === true &&
				!stale.isError &&
				!stale.text.includes(directory) &&
				current.text.includes(child) &&
				live.text.includes('Newquartz') &&
				!live.text.includes('Oldquartz'),
			[saved.text, stale.text, current.text, live.text].join('\n')
		);
	}
	{
		// A project index split by state, with a guess at "any blocker" and a page whose
		// state the index does not list.
		const index = 'wiki/view-gaps/index.md';
		const section = (filter: string) =>
			'```okf-view\nkind: pages\nunder: wiki/view-gaps/\nfilter: { ' + filter + ' }\n```\n';
		await call('write_page', {
			path: 'wiki/view-gaps/alpha.md',
			content: '# Alpha\n',
			fields: { state: 'active', blocker: 'legal' }
		});
		await call('write_page', {
			path: 'wiki/view-gaps/beta.md',
			content: '# Beta\n',
			fields: { state: 'closed' }
		});
		await call('write_page', {
			path: index,
			content: `# Gaps\n\n${section('state: active')}\n${section('state: shut')}\n${section('blocker: "*"')}`
		});
		const page = await call('read_page', { path: index });
		check(
			'a view on "any value" finds the page, and one on an unused value says what is in use',
			page.text.split('[Alpha]').length === 3 &&
				page.text.includes('`state: shut`. In use: `active`, `closed`.'),
			page.text
		);
		const finding = `view-gap:${index}#state=closed`;
		const audit = await call('validate', { focus: 'inbox', finding });
		check(
			'validate reports the page whose state no view on the index lists',
			!audit.isError && audit.text.includes('wiki/view-gaps/beta.md'),
			audit.text
		);
		await call('resolve', { decisions: [{ finding, action: 'dismiss', why: 'archived' }] });
		const after = await call('validate', { focus: 'inbox', finding });
		check('...and it can be dismissed', !after.text.includes('beta.md'), after.text);
	}
	// ---- page version and web URLs ----
	//
	// A render carries the blob sha of the page it renders, so the viewer can tell a
	// current render from one the branch has moved past. Both read paths report it,
	// and they must agree: the app opens a page through view_page and refreshes it
	// through read_page, so two different answers would make every refresh look like
	// someone else's edit.
	console.log('\npage version and web URLs');
	{
		const path = 'wiki/vendors/versioned.md';
		await call('write_page', { path, content: '# Versioned\n\nFirst.\n', title: 'Versioned' });

		const stored = await store.readFile(locator, path);
		const read = await call('read_page', { path });
		const viewed = await call('view_page', { path });
		const structuredMarkdown = typeof read.sc.markdown === 'string' ? read.sc.markdown : '';
		check(
			'read_page carries the complete page in structuredContent',
			structuredMarkdown === read.text && structuredMarkdown.includes('First.'),
			JSON.stringify(read.sc)
		);

		check(
			'read_page reports the page blob sha',
			read.sc.sha === stored?.version,
			String(read.sc.sha)
		);
		check(
			'view_page reports the same sha for the same page',
			!!viewed.sc.sha && viewed.sc.sha === read.sc.sha,
			`${String(viewed.sc.sha)} vs ${String(read.sc.sha)}`
		);

		// Every widget tool's web URL, in both halves. view_page and browse_brain are
		// pinned to literal URLs; the view routes' query strings are webUrlFor's
		// (pinned in test-web), so here they prove each handler passes its own tool,
		// brain and argument.
		checkWebUrl('view_page', viewed, `${WEB_BASE}/b/${name}/${path}`);
		const named = await call('read_page', { path, brain: name });
		check(
			'read_page carries it only when a brain is named, for a link from another brain',
			!('webUrl' in read.sc) && named.sc.webUrl === `${WEB_BASE}/b/${name}/${path}`,
			String(named.sc.webUrl)
		);

		// Links between brains, through validate. How the other brain is stored is never asked.
		const far = { brain_id: 'b-e2e-far', id: 'far-1a2b3c', handle: '1a2b3c', name: 'Far' };
		const farPage = (p: string) => `${WEB_BASE}${webPathFor(far.id, p)}`;
		const linking = path.replace(/[^/]+$/, 'links-between-brains.md');
		await call('write_page', {
			path: linking,
			title: 'Links between brains',
			content: `[ok](${farPage('wiki/there.md')}) [gone](${farPage('wiki/gone.md')}) [private](${WEB_BASE}/b/closed-ffffff/wiki/secret.md)`
		});
		const linkServer = new McpServer({ name: 'e2e-links', version: '0.0.0' });
		registerLibrarianTools(
			linkServer,
			async () => {
				const ctx = await getContext();
				return {
					...ctx,
					openIndex: (id: string) =>
						id === far.brain_id
							? ({ pageShas: async () => new Map([['wiki/there.md', 's']]) } as never)
							: ctx.openIndex(id)
				};
			},
			{ listBrains: async () => [far as never] }
		);
		const linked = await connect(linkServer);
		const report = await linked.call('validate', {});
		check(
			'validate reports a missing page in another brain, and not one that is there',
			report.text.includes('no page at wiki/gone.md in "Far"') && !report.text.includes('there.md'),
			report.text.slice(0, 600)
		);
		check(
			'and counts a link to a brain the caller cannot open without naming it',
			report.text.includes('1 link(s) to other brains could not be checked') &&
				!/secret\.md|ffffff/.test(report.text),
			report.text.slice(0, 600)
		);
		const inbox = await linked.call('validate', { focus: 'inbox' });
		check(
			'the inbox counts the same broken links',
			inbox.sc.broken === Number(/(\d+) broken link\(s\)/.exec(report.text)?.[1]),
			JSON.stringify(inbox.sc.broken)
		);
		await linked.close();
		await call('delete_page', { path: linking });
		checkWebUrl('browse_brain', await call('browse_brain', {}), `${WEB_BASE}/b/${name}`);
		checkWebUrl(
			'view_graph',
			await call('view_graph', { path }),
			webUrlFor(WEB_BASE, 'view_graph', name, path)!
		);
		checkWebUrl(
			'view_activity',
			await call('view_activity', { path }),
			webUrlFor(WEB_BASE, 'view_activity', name, path)!
		);
		checkWebUrl(
			'view_review',
			await call('view_review', {}),
			webUrlFor(WEB_BASE, 'view_review', name)!
		);

		// The assertion the refresh control rests on. Without it the sha could be any
		// stable string (the path, a constant) and every comparison would report "no
		// change" forever, which is the failure the reader would never see through.
		const beforeSha = read.sc.sha;
		await call('write_page', { path, append: '\nSecond.\n' });
		const after = await call('read_page', { path });
		check(
			'the sha moves when the page is written',
			after.sc.sha !== beforeSha,
			String(after.sc.sha)
		);
		check(
			'and still matches what the store holds',
			after.sc.sha === (await store.readFile(locator, path))?.version,
			String(after.sc.sha)
		);

		// A write to a DIFFERENT page must not move this one's sha, or the viewer would
		// announce an update on every page each time anything in the brain changed.
		await call('write_page', {
			path: 'wiki/vendors/other.md',
			content: '# Other\n',
			title: 'Other'
		});
		const untouched = await call('read_page', { path });
		check(
			'an unrelated write leaves it alone',
			untouched.sc.sha === after.sc.sha,
			String(untouched.sc.sha)
		);
	}

	// ---- attachments: bytes have to survive a real commit ----
	//
	// The only place the binary path is exercised end to end. Everything else about
	// attachments is pure and covered by test:media; what cannot be tested purely is
	// whether a PNG comes back byte-identical after createBlob -> tree -> commit ->
	// read. The inline-content path decodes as UTF-8 and would corrupt these bytes
	// silently, so the round trip compares base64 exactly.
	console.log('\nattachments');
	{
		// A 1x1 transparent PNG. Small, but real: it contains bytes that are not valid
		// UTF-8, which is precisely what a text write path mangles.
		const PNG_1PX =
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
		const host = 'wiki/vendors/acme.md';
		await call('write_page', { path: host, content: '# Acme\n\nA vendor.\n', title: 'Acme' });

		const before = await commitCount();
		const attach = await call('attach_media', {
			page: host,
			filename: 'Acme Logo.png',
			mime_type: 'image/png',
			data: PNG_1PX,
			alt: 'Acme logo'
		});
		check('attach_media succeeds', !attach.isError, attach.text);

		const assetPath = 'wiki/vendors/assets/acme-logo.png';
		const stored = await store.readBinary(locator, assetPath);
		check('the file is stored where it was placed', !!stored, assetPath);
		// The assertion this block exists for.
		check(
			'bytes survive the round trip unchanged',
			stored?.contentBase64 === PNG_1PX,
			`${stored?.contentBase64?.slice(0, 24)}… vs ${PNG_1PX.slice(0, 24)}…`
		);
		check('size is reported from the stored blob', stored?.size === 70, String(stored?.size));

		const hostText = (await fileText(host)) ?? '';
		check(
			'the page gained a relative markdown image link',
			hostText.includes('![Acme logo](assets/acme-logo.png)'),
			hostText
		);
		check('the upload landed as ONE commit', (await commitCount()) === before + 1);

		// read_media hands the model an actual image block, not a description of one.
		const raw = (await client.callTool({
			name: 'read_media',
			arguments: { path: assetPath }
		})) as {
			isError?: boolean;
			content: { type: string; data?: string; mimeType?: string }[];
			structuredContent?: { dataUri?: string; mimeType?: string };
		};
		const img = raw.content.find((c) => c.type === 'image');
		check('read_media returns an image content block', !!img, JSON.stringify(raw.content));
		check('with the same bytes it stored', img?.data === PNG_1PX);
		check('and the right mime type', img?.mimeType === 'image/png');
		// The bytes are for the APP, and only when it asks. A host puts
		// structuredContent in front of the model next to the content blocks, so
		// sending them unasked spends a second and larger copy of the image as text
		// beside the image block it can already see (issue #20).
		check(
			'and NO data URI by default, since the model already has the picture',
			raw.structuredContent?.dataUri === undefined,
			JSON.stringify(raw.structuredContent)
		);
		const forApp = (await client.callTool({
			name: 'read_media',
			arguments: { path: assetPath, include_data: true }
		})) as { structuredContent?: { dataUri?: string } };
		check(
			'include_data returns the data URI the app renders under the iframe CSP',
			forApp.structuredContent?.dataUri === `data:image/png;base64,${PNG_1PX}`
		);

		// find_inbound_links has to work on an ATTACHMENT, not just a page. It is what
		// the app's asset view calls to answer "which pages would lose this if I
		// deleted it", and the failure mode is quiet: an empty list looks like a
		// correct answer.
		//
		// The specific trap: readFile decodes a blob as UTF-8, and on a PNG that does
		// not return null, it returns mojibake — so an existence check written for
		// pages sails straight past and then titles the image from binary garbage.
		const links = await call('find_inbound_links', { path: assetPath });
		check('find_inbound_links works on an attachment', !links.isError, links.text);
		check('and names the page that shows it', links.text.includes(host), links.text);
		check(
			'and titles it by filename rather than from its bytes',
			links.text.includes('acme-logo.png') && !/[�]/.test(links.text),
			links.text
		);

		// Moving an attachment has to repoint what displays it. That rests on the index
		// resolving file links (`fileEdges` in brain-index.ts): without them backlinksTo
		// returns nothing here and the link on the page silently rots.
		const moved = await call('move_page', {
			path: assetPath,
			new_path: 'wiki/vendors/assets/logo.png'
		});
		check('move_page moves an attachment', !moved.isError, moved.text);
		const afterMove = (await fileText(host)) ?? '';
		check(
			'and repoints the page that displays it',
			afterMove.includes('](assets/logo.png)') && !afterMove.includes('acme-logo.png'),
			afterMove
		);
		check(
			'the old path is gone',
			(await store.readBinary(locator, assetPath)) === null,
			'old asset still present'
		);

		// Folder moves must carry attachment bytes and both inside/outside image links.
		for (const failure of ['missing', 'changed'] as const) {
			const folder = `wiki/media-read-${failure}`;
			const asset = `${folder}/logo.png`;
			await store.write(locator, {
				message: 'seed attachment read guard',
				writes: [{ path: asset, content: PNG_1PX, encoding: 'base64' }]
			});
			const beforeReadFailure = await commitCount();
			const realStore = store;
			store = {
				...realStore,
				readBinary: async (repo, path) => {
					const file = await realStore.readBinary(repo, path);
					if (path !== asset) return file;
					return failure === 'missing' ? null : { ...file!, version: 'changed-version' };
				}
			};
			try {
				const refused = await call('move_page', { path: folder, new_path: `${folder}-moved` });
				check(`${failure} attachment read refuses the folder move`, refused.isError, refused.text);
			} finally {
				store = realStore;
			}
			check(
				`${failure} attachment read creates no commit`,
				(await commitCount()) === beforeReadFailure
			);
			check(
				`${failure} attachment read leaves source bytes intact`,
				(await store.readBinary(locator, asset))?.contentBase64 === PNG_1PX
			);
		}

		await call('write_page', {
			path: 'wiki/media-move/inside.md',
			title: 'Inside media move',
			content: '# Inside\n\n![Logo](assets/logo.png)\n'
		});
		await call('write_page', {
			path: 'wiki/media-ref.md',
			title: 'Outside media move',
			content: '# Outside\n\n![Logo](media-move/assets/logo.png)\n'
		});
		await store.write(locator, {
			message: 'seed folder attachment',
			writes: [{ path: 'wiki/media-move/assets/logo.png', content: PNG_1PX, encoding: 'base64' }]
		});
		await settledHead();
		const assetFolderMove = await call('move_page', {
			path: 'wiki/media-move/assets',
			new_path: 'wiki/media-move/images'
		});
		check('an attachment-only folder moves', !assetFolderMove.isError, assetFolderMove.text);
		check(
			'attachment-only folder preserves binary bytes',
			(await store.readBinary(locator, 'wiki/media-move/images/logo.png'))?.contentBase64 ===
				PNG_1PX
		);
		check(
			'attachment-only folder repoints outside image links',
			(await fileText('wiki/media-ref.md'))?.includes('](media-move/images/logo.png)') === true
		);
		check(
			'attachment-only folder repoints its parent page image',
			(await fileText('wiki/media-move/inside.md'))?.includes('](images/logo.png)') === true
		);

		await settledHead();
		const folderBefore = await commitCount();
		const mixedFolderMove = await call('move_page', {
			path: 'wiki/media-move',
			new_path: 'wiki/archive/media-move'
		});
		check(
			'a folder containing pages and attachments moves',
			!mixedFolderMove.isError,
			mixedFolderMove.text
		);
		await assertOneCommit('folder attachment move and link repairs', folderBefore);
		check(
			'mixed folder preserves binary bytes',
			(await store.readBinary(locator, 'wiki/archive/media-move/images/logo.png'))
				?.contentBase64 === PNG_1PX
		);
		check(
			'moved page keeps its relative image link',
			(await fileText('wiki/archive/media-move/inside.md'))?.includes('](images/logo.png)') === true
		);
		check(
			'mixed folder repoints outside image links',
			(await fileText('wiki/media-ref.md'))?.includes('](archive/media-move/images/logo.png)') ===
				true
		);
		check(
			'source attachment is removed',
			(await store.readBinary(locator, 'wiki/media-move/images/logo.png')) === null
		);

		// And deleting one has to say who still shows it, since an image that vanishes
		// leaves a hole rather than a broken link anyone would notice. Asserted on the
		// page being NAMED rather than on the wording: the contract is that nothing
		// dangles silently, and pinning the sentence makes a reworded message look like
		// a regression.
		const del = await call('delete_page', { path: 'wiki/vendors/assets/logo.png' });
		check('delete_page deletes an attachment', !del.isError, del.text);
		check('and warns that a page still shows it', del.text.includes(host), del.text);
		check(
			'the file is actually gone',
			(await store.readBinary(locator, 'wiki/vendors/assets/logo.png')) === null
		);

		// A mime type outside the supported set is refused.
		const badType = await call('attach_media', {
			page: host,
			filename: 'notes.txt',
			mime_type: 'text/plain',
			data: PNG_1PX
		});
		check('attach_media refuses an unsupported type', badType.isError, badType.text);

		// URL ingest, as far as it can be driven with no network: that the argument is
		// wired through to the guards at all, and that the guards refuse before any
		// request goes out. The fetch itself is covered branch by branch against an
		// injected stub in pnpm test:media.
		const noSource = await call('attach_media', { page: host, filename: 'a.png' });
		check('attach_media needs a url or data', noSource.isError, noSource.text);
		const bothSources = await call('attach_media', {
			page: host,
			filename: 'a.png',
			mime_type: 'image/png',
			data: PNG_1PX,
			url: 'https://example.com/a.png'
		});
		check('attach_media refuses url and data together', bothSources.isError, bothSources.text);
		const localUrl = await call('attach_media', { page: host, url: 'https://127.0.0.1/a.png' });
		check(
			'attach_media refuses a url pointing at a local address',
			localUrl.isError && /private address/i.test(localUrl.text),
			localUrl.text
		);

		// Storing must never write over a file that is already there. This is the one
		// failure mode with no visible symptom: the second upload succeeds, the path is
		// unchanged, so every page linking to it silently starts showing the other
		// picture and the transcript says "Stored" both times. Only the repo knows what
		// is already present, so the SERVER has to pick the free name and report it.
		//
		// A 1x1 RED png, so "which file is at this path" is answerable by comparing
		// bytes rather than by trusting the message.
		const PNG_RED =
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
		const firstPath = 'wiki/vendors/assets/shared.png';
		await call('attach_media', {
			path: firstPath,
			filename: 'shared.png',
			mime_type: 'image/png',
			data: PNG_1PX
		});
		const clash = await call('attach_media', {
			path: firstPath,
			filename: 'shared.png',
			mime_type: 'image/png',
			data: PNG_RED
		});
		check('a second attach at a taken path still succeeds', !clash.isError, clash.text);
		check(
			'but lands at a NUMBERED path, not the one asked for',
			clash.text.includes('wiki/vendors/assets/shared-2.png'),
			clash.text
		);
		const original = await store.readBinary(locator, firstPath);
		check(
			'the first file is untouched — its bytes, not the second upload',
			original?.contentBase64 === PNG_1PX,
			`${original?.contentBase64?.slice(0, 24)}…`
		);
		const variant = await store.readBinary(locator, 'wiki/vendors/assets/shared-2.png');
		check('and the second file is stored alongside it', variant?.contentBase64 === PNG_RED);
		// The app inserts its link BEFORE uploading, so a rename it is not told about
		// leaves the page pointing at a name nothing occupies.
		const thirdAttach = (await client.callTool({
			name: 'attach_media',
			arguments: {
				path: firstPath,
				filename: 'shared.png',
				mime_type: 'image/png',
				data: PNG_RED
			}
		})) as { structuredContent?: { path?: string } };
		check(
			'the actual path comes back as data, not only as prose',
			thirdAttach.structuredContent?.path === 'wiki/vendors/assets/shared-3.png',
			JSON.stringify(thirdAttach.structuredContent)
		);
	}

	// ── org + brain tools: where a brain LANDS ───────────────────────────────
	// Everything above acts on a brain that already exists. These tools decide
	// which ORGANIZATION a brain is created in or adopted into, and they resolve
	// through a different path (orgContext / resolveOrgForPerson, not
	// tenantContext) that nothing else in this battery reaches.
	//
	// The org rows are real, in the same D1 the content index runs on, and the
	// decision runs through the real resolveOrgForPerson. `ORG_EMPTY` deliberately
	// holds NO brain: an org with none is invisible to listAccessibleBrains, which
	// is what used to make adopting a FIRST repo into a new org impossible.
	const USER = 'u-e2e';
	const ORG_MAIN = 'org-e2e-main';
	const ORG_EMPTY = 'org-e2e-empty';
	const run = (sql: string, ...binds: unknown[]) =>
		db
			.prepare(sql)
			.bind(...binds)
			.run();
	await run(
		`INSERT INTO app_users (user_id, email, name) VALUES (?1, ?2, ?3)`,
		USER,
		'e2e@example.com',
		'E2E'
	);
	await run(
		`INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
		 VALUES (?1, ?2, 'customer', 1, ?3, ?4, '2026-01-01')`,
		ORG_MAIN,
		'Main Org',
		locator.owner,
		USER
	);
	await run(
		`INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
		 VALUES (?1, ?2, 'customer', 2, ?3, ?4, '2026-02-01')`,
		ORG_EMPTY,
		'Contoso Group',
		locator.owner,
		USER
	);
	// Each customer org owns its own installation (connection), as in production.
	// A third org whose GitHub owner DIFFERS from the other two. Those two share one
	// deliberately, so connect_brain's candidate list can reach the adopt target, which
	// also means the owner cannot reveal which org was resolved. This one can:
	// create_brain names its org's owner on both the success and the failure path.
	const ORG_OTHER = 'org-e2e-other';
	await run(
		`INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
		 VALUES (?1, ?2, 'customer', 3, ?3, ?4, '2026-03-01')`,
		ORG_OTHER,
		'Third Party',
		'other-owner-org',
		USER
	);
	await run(
		`INSERT INTO memberships (org_id, user_id, role) VALUES (?1, ?2, 'owner')`,
		ORG_MAIN,
		USER
	);
	await run(
		`INSERT INTO memberships (org_id, user_id, role) VALUES (?1, ?2, 'owner')`,
		ORG_EMPTY,
		USER
	);
	await run(
		`INSERT INTO memberships (org_id, user_id, role) VALUES (?1, ?2, 'owner')`,
		ORG_OTHER,
		USER
	);
	await run(
		`INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, visibility, created_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, 'org', '2026-01-02')`,
		'b-e2e-main',
		ORG_MAIN,
		locator.owner,
		locator.repo,
		'Main'
	);

	for (const sql of BIND_FIXTURE_STORAGE) await db.prepare(sql).run();

	let activeId = brainId;
	// Mirrors the Worker's orgContext minus the two things a test cannot own: minting
	// an installation token, and first-touch provisioning. The DECISION is the real
	// one, which is why it lives in resolveOrgForPerson rather than in the Worker.
	const orgContext = async (opts?: { requires?: Role; org?: string }) => {
		const picked = await resolveOrgForPerson(db, [USER], { org: opts?.org });
		if (!picked) throw new Error('You do not belong to any organization yet.');
		assertRole(picked.role, opts?.requires);
		return {
			octokit: platformOctokit,
			org: picked.org,
			storage: await orgStorage(db, picked.org),
			role: picked.role,
			db,
			actorUserId: USER,
			author: undefined
		};
	};

	const brainServer = new McpServer({ name: 'librarian-e2e-brains', version: '0.0.0' });
	registerBrainTools(brainServer, {
		multiUser: true,
		getContext: async () => ({ ...(await getContext()), orgId: ORG_MAIN }),
		// The Worker's wiring over the same database, with no other brain taking part.
		orgChecksStatus: async (orgId, self) => ({
			...(await countOrgChecks(await listStoredBrainsInOrg(db, orgId), self, async () => false)),
			entitled: await hasFeature(db, orgId, FEATURES.enterprise),
			modelKey: true
		}),
		orgContext,
		listOrgs: () => listAccessibleOrgs(db, [USER]),
		listBrains: () => listAccessibleBrains(db, [USER]),
		openIndex: d1Index(indexDb),
		activeBrainId: () => activeId,
		setActiveBrain: async (id: string) => {
			activeId = id;
		},
		invalidateConfig: () => {},
		analyticsEnabled: false
	});
	const brainTools = await connect(brainServer, 'e2e-brains');
	const callBrain = brainTools.call;

	let br = await callBrain('brains', {});
	check('brains lists the brain under test', !br.isError && br.text.includes('Main'), br.text);
	const offeredOrgs = (br.sc.orgs as { orgId: string }[] | undefined) ?? [];
	check(
		'brains payload offers BOTH orgs, including the one with no brains',
		offeredOrgs.some((o) => o.orgId === ORG_MAIN) && offeredOrgs.some((o) => o.orgId === ORG_EMPTY),
		JSON.stringify(offeredOrgs)
	);

	// The picker: no `repo` lists what the org's installation can reach and has not
	// already been adopted. The brain under test is adopted, so it must not appear.
	br = await callBrain('connect_brain', { org: 'Contoso Group' });
	// Asserted on the structured ids, not the rendered text: the adopt repo's name has
	// the brain's name as a prefix, so a substring check passes no matter what.
	const candidates = ((br.sc.repos as { id: string }[] | undefined) ?? []).map((r) => r.id);
	check(
		'connect_brain with no repo lists connectable candidates',
		!br.isError && candidates.includes(`${locator.owner}/${adoptRepo}`),
		JSON.stringify(candidates)
	);
	check(
		'...and excludes a repo that is already a brain',
		!candidates.includes(`${locator.owner}/${locator.repo}`),
		JSON.stringify(candidates)
	);

	// THE REGRESSION. Adopting the first repo into an org that holds none. Before the
	// org argument existed this call had no way to name ORG_EMPTY at all, because the
	// only handle was a brain already inside it.
	const adoptedId = brainIdFor(locator.owner, adoptRepo);
	seedIndexRow(adoptedId);
	br = await callBrain('connect_brain', {
		repo: `${locator.owner}/${adoptRepo}`,
		org: 'Contoso Group',
		name: 'Adopted'
	});
	check('connect_brain adopts into a brainless org', !br.isError, br.text);
	check(
		'...clearing index rows an earlier brain left under the same id',
		indexRows(adoptedId) === 0,
		`rows = ${indexRows(adoptedId)}`
	);
	const adopted = (await db
		.prepare(`SELECT org_id, visibility, name FROM brains WHERE repo_name = ?1`)
		.bind(adoptRepo)
		.first()) as { org_id?: string; visibility?: string; name?: string } | null;
	check(
		'...writing the brains row into THAT org, not the default one',
		adopted?.org_id === ORG_EMPTY,
		`org_id = ${adopted?.org_id}`
	);
	// PRIVATE, the same default as create_brain (issue #93). It used to be org-wide,
	// which put a private GitHub repo in front of every org member on adoption.
	check(
		'...PRIVATE by default, the same as create_brain',
		adopted?.visibility === 'private',
		`visibility = ${adopted?.visibility}`
	);
	const adoptGrant = (await db
		.prepare(
			`SELECT bm.role FROM brain_memberships bm JOIN brains b ON b.brain_id = bm.brain_id
			 WHERE b.repo_name = ?1 AND bm.user_id = ?2`
		)
		.bind(adoptRepo, USER)
		.first()) as { role?: string } | null;
	check(
		'...with an explicit admin grant for whoever connected it',
		adoptGrant?.role === 'admin',
		`grant = ${adoptGrant?.role}`
	);
	check(
		'...and the response SAYS it is private, not just the payload',
		/private to you/i.test(br.text),
		br.text
	);
	check(
		'...under the caller’s chosen name',
		adopted?.name === 'Adopted',
		`name = ${adopted?.name}`
	);

	br = await callBrain('brains', {});
	check('the adopted brain now shows in the list', br.text.includes('Adopted'), br.text);

	// Guardrails.
	br = await callBrain('connect_brain', {
		repo: `${locator.owner}/${adoptRepo}`,
		org: 'Contoso Group'
	});
	check(
		'connect_brain refuses a repo that is already a brain here',
		br.isError && /already a brain/i.test(br.text),
		br.text
	);
	br = await callBrain('connect_brain', {
		repo: `${locator.owner}/definitely-not-a-real-repo`,
		org: 'Contoso Group'
	});
	check(
		'connect_brain refuses a repo the installation cannot reach',
		br.isError && /can't access/i.test(br.text),
		br.text
	);
	br = await callBrain('connect_brain', { repo: 'x/y', org: 'no-such-org' });
	check(
		'connect_brain refuses an org handle that matches nothing',
		br.isError && /No organization matching/i.test(br.text),
		br.text
	);

	// ── create_brain: the OTHER way a brain lands in an org ──────────────────
	// Scaffolding a fresh repo goes through the Git Data API, which the offline stand-in
	// cannot honestly fake, so the two modes assert different depths of the same thing.
	// Offline proves the ORG RESOLUTION reached the scaffold (the failure names the
	// resolved org's GitHub owner, and only the third org has a distinct one); --github
	// proves the whole act.
	if (GITHUB_MODE) {
		br = await callBrain('create_brain', { name: 'Created By E2E', org: 'Contoso Group' });
		check('create_brain scaffolds a new brain', !br.isError, br.text);
		const made = (await db
			.prepare(`SELECT brain_id, org_id, visibility, repo_name FROM brains WHERE name = ?1`)
			.bind('Created By E2E')
			.first()) as {
			brain_id?: string;
			org_id?: string;
			visibility?: string;
			repo_name?: string;
		} | null;
		if (made?.repo_name) brain.deleteOnCleanup(made.repo_name);
		check(
			'...into the org the caller named, not the default one',
			made?.org_id === ORG_EMPTY,
			`org_id = ${made?.org_id}`
		);
		check(
			'...PRIVATE by default, the same as connect_brain',
			made?.visibility === 'private',
			`visibility = ${made?.visibility}`
		);
		const grant = (await db
			.prepare(`SELECT role FROM brain_memberships WHERE brain_id = ?1 AND user_id = ?2`)
			.bind(made?.brain_id ?? '', USER)
			.first()) as { role?: string } | null;
		check(
			'...with an explicit admin grant for its creator',
			grant?.role === 'admin',
			`grant = ${grant?.role}`
		);
		check(
			'...and it shows in the brain list',
			(await callBrain('brains', {})).text.includes('Created By E2E')
		);
	} else {
		br = await callBrain('create_brain', { name: 'Scratch', org: 'Third Party' });
		check(
			'create_brain resolves the NAMED org before scaffolding',
			br.isError && br.text.includes('other-owner-org'),
			br.text
		);
		check(
			'...and does not silently fall back to the default org',
			!br.text.includes(locator.owner),
			br.text
		);
	}
	br = await callBrain('create_brain', { name: 'Nope', org: 'no-such-org' });
	check(
		'create_brain refuses an org handle that matches nothing',
		br.isError && /No organization matching/i.test(br.text),
		br.text
	);

	// disconnect_brain deletes the brain's index, which sits outside the platform
	// database's batch. A second brain in the org first: the only one cannot go.
	await run(
		`INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, created_by, visibility,
		                     storage_connection_id)
		 SELECT 'b-e2e-spare', org_id, repo_owner, 'e2e-spare', 'Spare', created_by, 'org',
		        storage_connection_id
		 FROM brains WHERE brain_id = ?1`,
		adoptedId
	);
	seedIndexRow(adoptedId);
	br = await callBrain('disconnect_brain', { brain: 'Adopted' });
	check('disconnect_brain removes the adopted brain', !br.isError, br.text);
	check(
		'...and its index rows with it',
		indexRows(adoptedId) === 0,
		`rows = ${indexRows(adoptedId)}`
	);

	// ---- the retry a lost answer forces (issue #50) ----------------------------
	// The reported failure: a write returns 502, so the caller cannot tell whether
	// the commit landed, and retries. Both ways of guessing wrong are silent, so
	// both are driven here against the real write path and asserted on the FILE and
	// the COMMIT COUNT, not on the message.
	{
		const dedupePath = 'wiki/retry/lost-answer.md';
		let before = await commitCount();
		let r = await call('write_page', {
			path: dedupePath,
			type: 'note',
			mode: 'create',
			content: 'Body written once.'
		});
		check('dedupe: the first create succeeds', !r.isError, r.text);
		await assertOneCommit('dedupe: the first create', before);
		const firstText = r.text;

		// The retry an agent makes when the 502 gave it nothing to go on.
		before = await commitCount();
		r = await call('write_page', {
			path: dedupePath,
			type: 'note',
			mode: 'create',
			content: 'Body written once.'
		});
		check('dedupe: an identical retry does NOT error', !r.isError, r.text);
		check(
			'dedupe: ...and no longer refuses with "already exists"',
			!/already exists/i.test(r.text),
			r.text
		);
		check('dedupe: it says the write already landed', /Already applied/.test(r.text), r.text);
		check(
			'dedupe: it replays the original answer',
			r.text.includes(firstText.split('\n')[0]),
			r.text
		);
		// Before this existed, mode:"create" reported "already exists" here — a
		// refusal about a page the caller believed it had never created.
		check(
			'dedupe: no second commit',
			(await commitCount()) === before,
			`commits added = ${(await commitCount()) - before}`
		);

		// The silent one. A retried append used to write the text twice.
		before = await commitCount();
		r = await call('write_page', { path: dedupePath, append: 'APPENDED-ONCE' });
		check('dedupe: the first append succeeds', !r.isError, r.text);
		await assertOneCommit('dedupe: the first append', before);

		before = await commitCount();
		r = await call('write_page', { path: dedupePath, append: 'APPENDED-ONCE' });
		check('dedupe: an identical append retry does NOT error', !r.isError, r.text);
		check(
			'dedupe: no second commit for the append',
			(await commitCount()) === before,
			`commits added = ${(await commitCount()) - before}`
		);
		const body = (await fileText(dedupePath)) ?? '';
		check(
			'dedupe: the appended text appears EXACTLY once',
			body.split('APPENDED-ONCE').length - 1 === 1,
			body
		);

		// The other direction: the guard must not swallow a genuinely different write.
		before = await commitCount();
		r = await call('write_page', { path: dedupePath, append: 'APPENDED-TWICE' });
		check('dedupe: a DIFFERENT append still writes', !r.isError, r.text);
		await assertOneCommit('dedupe: the different append', before);
		const body2 = (await fileText(dedupePath)) ?? '';
		check('dedupe: ...and lands in the page', body2.includes('APPENDED-TWICE'), body2);

		// A refusal is deterministic and must stay immediately retryable, not sit
		// behind a reserved fingerprint for the length of the grace window.
		before = await commitCount();
		const refused1 = await call('write_page', { path: 'wiki/retry/nope.txt', content: 'x' });
		const refused2 = await call('write_page', { path: 'wiki/retry/nope.txt', content: 'x' });
		check('dedupe: an invalid write is refused', refused1.isError, refused1.text);
		check(
			'dedupe: ...and the identical retry gets the SAME refusal, not a replay',
			refused2.isError && !/Already applied/.test(refused2.text),
			refused2.text
		);
		check('dedupe: ...and neither wrote anything', (await commitCount()) === before);
	}

	// ---- every write plans against writeBase -----------------------------------
	// The fs store's writeBase is its working tree, so this pins only the wiring:
	// test:pending-pr and the protected phase below cover what the GitHub store returns.
	{
		const base = 'wiki/write-head-probe';
		const usesWriteHead = async (label: string, tool: string, args: Record<string, unknown>) => {
			const before = writeHeadCalls;
			const res = await call(tool, args);
			check(`${label} succeeds`, !res.isError, res.text);
			check(`${label} plans against writeBase`, writeHeadCalls > before);
		};
		await usesWriteHead('write_page create', 'write_page', {
			path: `${base}/a.md`,
			content: 'probe'
		});
		await usesWriteHead('write_page update', 'write_page', {
			path: `${base}/a.md`,
			append: 'more'
		});
		await usesWriteHead('edit_page', 'edit_page', { path: `${base}/a.md` });
		await usesWriteHead('attach_media', 'attach_media', {
			page: `${base}/a.md`,
			filename: 'probe.png',
			mime_type: 'image/png',
			data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
		});
		await usesWriteHead('move_page (page)', 'move_page', {
			path: `${base}/a.md`,
			new_path: `${base}/b.md`
		});
		await usesWriteHead('move_page (file)', 'move_page', {
			path: `${base}/assets/probe.png`,
			new_path: `${base}/assets/moved.png`
		});
		await usesWriteHead('move_page (folder)', 'move_page', {
			path: base,
			new_path: `${base}-moved`
		});
		await usesWriteHead('delete_page (file)', 'delete_page', {
			path: `${base}-moved/assets/moved.png`
		});
		await usesWriteHead('delete_page (page)', 'delete_page', { path: `${base}-moved/b.md` });
		await call('write_page', { path: `${base}-moved/c.md`, content: 'probe' });
		await usesWriteHead('delete_page (folder)', 'delete_page', { path: `${base}-moved` });
	}

	// ---- configure_brain leaves an existing config alone (issue #94) ------------
	// Runs last on purpose: the overwrite below replaces the scaffold's config with
	// a whole-repo one, and every check above assumes the scaffold's roots. The
	// scaffold commits a .isomorphic.json, so the brain under test is exactly the
	// repo the guard exists for.
	{
		const configBefore = (await fileText('.isomorphic.json')) ?? '';
		check('the brain under test has a config to protect', configBefore.includes('"wiki/"'));
		let before = await commitCount();

		// The review passes left configure_brain; an old call gets a pointer and changes
		// nothing, rather than being read as a layout write.
		for (const [arg, pass] of [
			['baseline_scan', 'sensitive-data'],
			['consolidate', 'contradictions']
		] as const) {
			br = await callBrain('configure_brain', { [arg]: true });
			check(
				`configure_brain points an old ${arg} call at review_brain and changes nothing`,
				br.isError &&
					br.text.includes(`review_brain with check "${pass}"`) &&
					(await fileText('.isomorphic.json')) === configBefore &&
					(await commitCount()) === before,
				br.text
			);
		}

		let reviewed = await call('review_brain', { check: 'sensitive-data' });
		check(
			'review_brain runs the sensitive-data scan through the real store to a finished pass',
			!reviewed.isError && /Baseline scan finished: [1-9]/.test(reviewed.text),
			reviewed.text
		);
		check('the sensitive-data scan commits nothing', (await commitCount()) === before);

		reviewed = await call('review_brain', { check: 'contradictions' });
		check(
			'contradictions on a deployment without a model key says it is not set up',
			reviewed.isError && reviewed.text.includes('enterprise feature'),
			reviewed.text
		);
		let checked = await call('validate', {});
		check(
			'validate says nothing about a contradictions check that cannot run here',
			!checked.text.includes('Contradiction check'),
			checked.text
		);

		let ran = 0;
		let askedFresh: boolean | undefined;
		consolidate = async (opts) => {
			ran++;
			askedFresh = opts?.fresh;
			return {
				text: 'Consolidation finished: stub.',
				wire: {
					consolidation: {
						status: 'done',
						pairsChecked: 1,
						pairsSkipped: 0,
						pairsScreened: 0,
						pairsUnchanged: 0,
						findings: 0,
						costUsd: 0
					}
				}
			};
		};
		checked = await call('validate', {});
		check(
			'validate tells an admin the contradictions check has not run, and how to run it',
			checked.text.includes('Contradiction check: not run on this brain yet') &&
				checked.text.includes('review_brain with check "contradictions"'),
			checked.text
		);
		reviewed = await call('review_brain', { check: 'contradictions' });
		check(
			'review_brain runs the wired contradictions pass once and returns its reply',
			!reviewed.isError &&
				ran === 1 &&
				askedFresh === undefined &&
				reviewed.text === 'Consolidation finished: stub.',
			reviewed.text
		);
		reviewed = await call('review_brain', { check: 'contradictions', fresh: true });
		check(
			'fresh reaches the pass, and is unset unless asked for',
			!reviewed.isError && ran === 2 && askedFresh === true,
			reviewed.text
		);
		reviewed = await call('review_brain', { check: 'contradictions', against: 'this-brain' });
		check(
			'review_brain refuses to compare a brain against itself, and runs nothing',
			reviewed.isError && /against itself/.test(reviewed.text) && ran === 2,
			reviewed.text
		);
		reviewed = await call('review_brain', { check: 'contradictions', against: 'all' });
		check(
			'review_brain against all refuses where there is no other brain, and runs nothing',
			reviewed.isError && /no other brain/.test(reviewed.text) && ran === 2,
			reviewed.text
		);
		reviewed = await call('review_brain', { check: 'sensitive-data', against: 'this-brain' });
		check(
			'review_brain refuses `against` on any other check',
			reviewed.isError && /only applies to check "contradictions"/.test(reviewed.text),
			reviewed.text
		);
		const finished = Date.UTC(2026, 10, 2);
		await savePass(
			db,
			{ brainId: brain.brainId, kind: 'consolidation' },
			{
				runId: 'e2e-run',
				status: 'done',
				cursor: null,
				counters: { pairsChecked: 7, findings: 2 },
				stoppedReason: null,
				startedAt: finished,
				finishedAt: finished
			},
			finished
		);
		checked = await call('validate', {});
		check(
			'after a pass, validate says when it ran and over how much',
			checked.text.includes(
				'Contradiction check: last finished 2026-11-02 over 7 page pair(s), 2 finding(s) raised.'
			),
			checked.text
		);
		callerRole = 'editor';
		checked = await call('validate', {});
		check(
			'an editor gets the findings but not the contradictions coverage line',
			!checked.text.includes('Contradiction check'),
			checked.text
		);
		// Who may run a pass is pinned by pnpm test:scope: this harness's context does not
		// enforce `requires`.
		callerRole = 'owner';
		consolidate = undefined;
		check('no review pass commits anything', (await commitCount()) === before);
		const validated = await call('validate', {});
		check(
			'validate then tells an admin the existing content was scanned',
			validated.text.includes('Existing content was scanned'),
			validated.text
		);

		// The findings queue through the real tools: a stored finding reaches validate,
		// resolve answers it by key, and it stays listed until a quoted passage changes.
		const left = 'wiki/queue-a.md';
		const right = 'wiki/queue-b.md';
		await call('write_page', { path: left, content: 'The rate is $95.\n' });
		await call('write_page', { path: right, content: 'The rate is $120.\n' });
		await call('validate', {});
		const located = await indexDb
			.prepare('SELECT brain_id FROM brain_pages WHERE path = ?1')
			.bind(left)
			.first<{ brain_id: string }>();
		const brainId = located?.brain_id ?? '';
		const queuedShas = await readPageShas(indexDb, brainId);
		const finding = (key: string, values: [string, string], runId: string): QueueFinding => ({
			key,
			kind: 'conflict',
			paths: [left, right],
			headline: `The rate differs: ${values.join(' against ')}.`,
			evidence: [`${left}: ${values[0]}`, `${right}: ${values[1]}`],
			quotes: [
				{ path: left, text: 'The rate is $95.' },
				{ path: right, text: 'The rate is $120.' }
			],
			proposal: null,
			scores: null,
			pageShas: {
				[left]: queuedShas.get(left) ?? '',
				[right]: queuedShas.get(right) ?? ''
			},
			runId,
			clusterId: null,
			authorUserId: null
		});
		const rateKey = await conflictKey([left, right], ['$95', '$120']);
		const dateKey = await conflictKey([left, right], ['March', 'April']);
		await upsertFindings(db as never, brainId, [
			finding(rateKey, ['$95', '$120'], 'r1'),
			finding(dateKey, ['March', 'April'], 'r1')
		]);
		let report = await call('validate', {});
		check(
			'validate lists a stored finding with its key',
			report.text.includes(`[${rateKey}]`) && report.text.includes(`[${dateKey}]`),
			report.text
		);
		const rateDetail = await call('validate', { focus: 'inbox', finding: rateKey });
		const selected = rateDetail.text.match(/^\[(.+?)\] /)?.[1];
		check(
			'inbox: text-only detail carries the key to resolve',
			selected === rateKey && rateDetail.text.includes('$120'),
			rateDetail.text
		);
		const dismissal = await call('resolve', {
			decisions: [{ finding: selected, action: 'dismiss', why: 'different contracts' }]
		});
		check('resolve dismisses a queue finding by key', !dismissal.isError, dismissal.text);
		{
			// A finding between this brain and another one, with its copy in that brain's queue.
			const elsewhere = 'b-e2e-elsewhere';
			const linked = (key: string, linkedKey: string, other: string) => ({
				...finding(key, ['May', 'June'], 'r1'),
				paths: [left],
				other: { brainId: other, path: 'wiki/far.md', sha: 's' },
				linkedKey
			});
			await upsertFindings(db as never, brainId, [
				linked('conflict:near', 'conflict:far', elsewhere)
			]);
			await upsertFindings(db as never, elsewhere, [
				linked('conflict:far', 'conflict:near', brainId)
			]);
			const hidden = await call('validate', { focus: 'inbox', finding: 'conflict:near' });
			check(
				'inbox: a guessed key cannot expand a conflict with an inaccessible brain',
				hidden.isError && !hidden.text.includes('May') && !hidden.text.includes('wiki/far.md'),
				hidden.text
			);
			const copyOpen = async () => (await readFindings(db as never, elsewhere)).length === 1;
			const answer = (action: string) =>
				call('resolve', { decisions: [{ finding: 'conflict:near', action, why: 'settled' }] });
			const closed = await answer('dismiss');
			check(
				'resolve dismissing a finding between two brains closes its copy in the other brain',
				!closed.isError && !(await copyOpen()),
				closed.text
			);
			const reopened = await answer('undismiss');
			check('...and restoring it opens the copy again', !reopened.isError && (await copyOpen()));
			await deleteFindings(db as never, brainId, ['conflict:near']);
		}
		report = await call('validate', {});
		check(
			'the dismissal silences that fact and not the other on the same pages',
			!report.text.includes(`[${rateKey}]`) && report.text.includes(`[${dateKey}]`),
			report.text
		);
		await call('write_page', { path: left, append: '\nUpdated.\n' });
		report = await call('validate', {});
		check(
			'an edit elsewhere on the page keeps the finding, and a dismissed one stays silent',
			report.text.includes(`[${dateKey}]`) &&
				!report.text.includes('Needs rechecking') &&
				!report.text.includes(`[${rateKey}]`),
			report.text
		);
		await call('write_page', { path: left, edits: [{ find: '$95', replace: '$120' }] });
		report = await call('validate', { focus: 'inbox', kind: 'conflict' });
		check(
			'once a quoted passage changes, the inbox lists it as needing a recheck',
			report.text.includes(`[${dateKey}] Needs rechecking: `) && !report.text.includes('withheld'),
			report.text
		);

		// Clusters: findings about one fact show as one item, and its cluster key answers
		// every member through resolve, one ledger entry each.
		const ca = 'wiki/cluster-a.md';
		const cb = 'wiki/cluster-b.md';
		const cc = 'wiki/cluster-c.md';
		await call('write_page', { path: ca, content: 'Engagements run 3 to 12 months.\n' });
		await call('write_page', { path: cb, content: 'Engagements run 6 to 12 months.\n' });
		await call('write_page', { path: cc, content: 'Engagements run 12 to 14 months.\n' });
		await call('validate', {});
		const clusterShas = await readPageShas(indexDb, brainId);
		const member = async (pair: [string, string], values: [string, string]) => ({
			...finding(await conflictKey(pair, values), values, 'r2'),
			paths: pair,
			pageShas: Object.fromEntries(pair.map((p) => [p, clusterShas.get(p) ?? ''])),
			clusterId: 'engagement length'
		});
		const m1 = await member([ca, cb], ['3 to 12', '6 to 12']);
		const m2 = await member([cb, cc], ['6 to 12', '12 to 14']);
		await upsertFindings(db as never, brainId, [m1, m2]);
		report = await call('validate', {});
		check(
			'two findings about one fact show as one item, each still with its own key',
			report.text.includes('[cluster:engagement length]') &&
				report.text.includes('2 disagreements about "engagement length"') &&
				report.text.includes(`[${m1.key}]`) &&
				report.text.includes(`[${m2.key}]`),
			report.text
		);
		const scan = await call('validate', { focus: 'inbox', kind: 'conflict' });
		const inspect = () => call('validate', { focus: 'inbox', finding: m1.key });
		const detail = await inspect();
		check(
			'inbox: scan individual conflicts without quotes, then expand only one by its resolve key',
			scan.text.includes('[' + m1.key + ']') &&
				scan.text.includes('[' + m2.key + ']') &&
				!scan.text.includes(m1.evidence[0]) &&
				detail.text.includes(m1.evidence[0]) &&
				!detail.text.includes(m2.key) &&
				detail.sc.key === m1.key,
			scan.text + '\n' + detail.text
		);
		const clusterDismissal = await call('resolve', {
			decisions: [
				{ finding: 'cluster:engagement length', action: 'dismiss', why: 'ranges differ by level' }
			]
		});
		const expired = await call('validate', {
			focus: 'inbox',
			brain: scan.sc.brain,
			kind: 'conflict',
			after: m1.key
		});
		check(
			'inbox: a vanished position asks for a restart',
			expired.isError && expired.text.includes('Restart'),
			expired.text
		);
		const gone = await inspect();
		check(
			'inbox: after resolution the old key no longer reveals evidence',
			gone.isError && !gone.text.includes(m1.evidence[0]) && gone.text.includes('no longer'),
			gone.text
		);
		check('resolve answers a cluster by its key', !clusterDismissal.isError, clusterDismissal.text);
		report = await call('validate', {});
		check(
			'the cluster dismissal silences every member',
			!report.text.includes('engagement length') &&
				!report.text.includes(`[${m1.key}]`) &&
				!report.text.includes(`[${m2.key}]`),
			report.text
		);
		const clusterLedger = (await fileText('.isomorphic/review.json')) ?? '';
		check(
			'and writes one ledger entry per finding, never the cluster',
			clusterLedger.includes(m1.key) &&
				clusterLedger.includes(m2.key) &&
				!clusterLedger.includes('cluster:'),
			clusterLedger
		);
		const unknown = await call('resolve', {
			decisions: [{ finding: 'cluster:no such fact', action: 'dismiss', why: 'x' }]
		});
		check(
			'a cluster key that names nothing is refused',
			unknown.isError && unknown.text.includes('names no findings'),
			unknown.text
		);

		{
			const table = 'wiki/records/calls';
			const meeting = 'wiki/meetings/2026-02-28-review.md';
			for (const [path, content] of [
				[
					table + '.md',
					'---\ntype: Record Table\n---\n# Schema\n```okf-table\nfield: occurred_at (date, required)\n```'
				],
				[
					table + '/2026-03.md',
					'## calendar:9\n\n- occurred_at: 2026-03-01\n- gist: Ran the pilot\n- outcome: Accepted'
				],
				[
					meeting,
					'## Decisions\n- Extend the pilot\n\n## Next steps\n- [ ] Confirm renewal\n- [x] Already resolved'
				]
			]) {
				const saved = await call('write_page', { path, content });
				check('seed weekly source ' + path, !saved.isError, saved.text);
			}
			const range = { table: table + '.md', from: '2026-03-01', through: '2026-03-31' };
			const both = await call('search_pages', { records: range, query: 'calls', prefix: 'wiki/' });
			check(
				'a records search names the page-search arguments to remove, and only those sent',
				both.isError &&
					both.text.includes('Remove query and prefix and retry') &&
					!/expect|scope/.test(both.text),
				both.text
			);
			const plain = await call('search_pages', { records: range, scope: 'brain' });
			check(
				'...and runs without them',
				!plain.isError && plain.text.includes('1 matching records'),
				plain.text
			);
			const target = 'wiki/meetings/fold.md';
			const born = await call('write_page', {
				path: target,
				content: 'One.',
				fields: { type: 'Note', status: 'draft', updated: '2001-01-01' }
			});
			const folded = await call('write_page', {
				path: target,
				append: 'Two.',
				fields: { title: 'Folded', status: 'stable', owner: 'ana' }
			});
			const after = await call('read_page', { path: target });
			check(
				'managed keys in fields land in the same write as the body',
				!born.isError &&
					born.text.includes('`updated` value was ignored') &&
					!folded.isError &&
					['type: Note', 'title: Folded', 'status: stable', 'owner: ana', 'Two.'].every((t) =>
						after.text.includes(t)
					) &&
					!after.text.includes('2001-01-01'),
				born.text + folded.text + after.text
			);
			callerRole = 'viewer';
			const beforeWeek = await headSha();
			const weekly = await call('validate', { focus: 'week', weekEnding: '2026-03-03' });
			const again = await call('validate', { focus: 'week', weekEnding: '2026-03-03' });
			check(
				'weekly review is read-only, repeatable and distinguishes records from meeting candidates',
				!weekly.isError &&
					[
						meeting,
						'calendar:9',
						'Ran the pilot',
						'Accepted',
						'Extend the pilot',
						'Confirm renewal',
						'candidates'
					].every((t) => weekly.text.includes(t)) &&
					!weekly.text.includes('Already resolved') &&
					weekly.text === again.text &&
					beforeWeek === (await headSha()),
				weekly.text
			);
			callerRole = 'owner';
		}
		{
			// A follow-up on a project page, a meeting and a record that name only the customer.
			const due = inDays(-7);
			const table = 'wiki/records/touches';
			const day = inDays(-3);
			const seed: Record<string, unknown>[] = [
				{ path: 'wiki/since/globex.md', title: 'Globex', type: 'Customer', content: 'A customer.' },
				{ path: 'wiki/since/initech.md', title: 'Initech', type: 'Customer', content: 'Other.' },
				{
					path: 'wiki/since/rollout.md',
					title: 'Globex rollout',
					type: 'Project',
					content: 'For [[Globex]].',
					fields: {
						next_step: 'Prepare the steering readout',
						next_step_due: due,
						outcome: 'Interim: pilot accepted'
					}
				},
				{
					path: 'wiki/since/terms.md',
					title: 'Globex terms',
					type: 'Decision',
					content: 'For [[Globex]].',
					fields: { check_at: due, expected: 'Signed' }
				},
				{
					path: `wiki/since/${day}-steering.md`,
					type: 'Meeting',
					content: '# Steering\n\nReadout presented to [[Globex]].'
				},
				{
					path: `wiki/since/${inDays(-30)}-kickoff.md`,
					type: 'Meeting',
					content: '# Kickoff\n\nBefore the date, [[Globex]].'
				},
				{
					path: `wiki/since/${day}-other.md`,
					type: 'Meeting',
					content: '# Other\n\nAbout [[Initech]].'
				},
				{
					path: table + '.md',
					content:
						'---\ntype: Record Table\n---\n# Schema\n```okf-table\nfield: occurred_at (date, required)\n```'
				},
				{
					path: `${table}/${day.slice(0, 7)}.md`,
					content:
						`## call:1\n\n- occurred_at: ${day}\n- subject: [[Globex]]\n- gist: Steering group met\n- outcome: Approved\n\n` +
						`## call:2\n\n- occurred_at: ${day}\n- subject: [[Initech]]\n- gist: Unrelated call`
				}
			];
			for (const args of seed) {
				const saved = await call('write_page', args);
				check('seed ' + args.path, !saved.isError, saved.text);
			}
			const key = `follow-up:wiki/since/rollout.md@${due}#next_step_due`;
			const list = async () => call('validate', { focus: 'inbox', kind: 'due', limit: 20 });
			let listed = await list();
			check(
				'an interim outcome leaves the next step in the list, with a key that opens it',
				listed.text.includes(`[${key}]`) && listed.text.includes('expand it by key'),
				listed.text
			);
			const before = await headSha();
			const opened = await call('validate', { focus: 'inbox', finding: key });
			check(
				'opening it quotes the meeting and the record on the shared customer, and nothing else',
				!opened.isError &&
					[
						'Readout presented to',
						'Steering group met Outcome: Approved',
						'through wiki/since/globex.md',
						'done, moved to a new date, or no longer relevant?'
					].every((t) => opened.text.includes(t)) &&
					!['kickoff', 'other.md', 'Unrelated call'].some((t) => opened.text.includes(t)) &&
					before === (await headSha()),
				opened.text
			);
			const check1 = await call('validate', {
				focus: 'inbox',
				finding: `prediction-due:wiki/since/terms.md@${due}`
			});
			check(
				'an overdue check opens the same way and is done by recording its outcome',
				check1.text.includes('Steering group met') &&
					check1.text.includes('"outcome":"<what happened>"') &&
					check1.text.includes('"action":"dismiss"'),
				check1.text
			);
			const refused = await call('resolve', {
				decisions: [{ finding: key, action: 'dismiss', why: 'x' }]
			});
			check(
				'resolve refuses a follow-up and says where it is answered',
				refused.isError && refused.text.includes('write_page'),
				refused.text
			);
			const offered = /^Done: write_page (\{.*?\}\})/m.exec(opened.text)?.[1] ?? '{}';
			const done = await call('write_page', JSON.parse(offered));
			listed = await list();
			check(
				'the write it offers for done settles the follow-up',
				!done.isError && !listed.text.includes('wiki/since/rollout.md'),
				done.text + listed.text
			);
			for (const { path } of seed) await call('delete_page', { path });
		}
		{
			const path = 'wiki/open-questions.md';
			const question = 'Which decision sets the renewal date?';
			const saved = await call('write_page', {
				path,
				content: '# Open questions\n\n- ' + question + '\n- [x] Already answered\n'
			});
			check('create the question page', !saved.isError, saved.text);
			callerRole = 'viewer';
			const asReader = await call('view_review', {});
			const validation = await call('validate', {});
			const onlyQuestions = await call('validate', { focus: 'questions' });
			check(
				'questions focus gives the source and answer path without maintenance output',
				onlyQuestions.text.includes(question) &&
					onlyQuestions.text.includes(path) &&
					onlyQuestions.text.includes('write_page') &&
					!onlyQuestions.text.includes('Already answered') &&
					!onlyQuestions.text.includes('broken link') &&
					!onlyQuestions.text.includes('coming due'),
				onlyQuestions.text
			);
			callerRole = 'owner';
			const questions = (r: typeof asReader) =>
				JSON.stringify((r.sc.open as { questions?: unknown })?.questions ?? null);
			check(
				'a reader sees an unanswered bullet on both surfaces',
				questions(asReader).includes(question) &&
					!questions(asReader).includes('Already answered') &&
					!parseReview(asReader.sc).open.questions?.edit &&
					validation.text.includes(question),
				validation.text
			);
			const answered = await call('write_page', {
				path,
				mode: 'update',
				content: '# Open questions\n\n- ~~' + question + '~~ See [the index](index.md)\n'
			});
			check(
				'answering on the page clears both surfaces',
				!answered.isError &&
					(await call('validate', { focus: 'questions' })).text.includes('No open questions') &&
					!questions(await call('view_review', {})).includes(question) &&
					!(await call('validate', {})).text.includes(question),
				answered.text
			);
		}

		{
			const path = 'wiki/open-questions.md';
			const before = await fileText(path);
			const plain = 'wiki/retention.md';
			await call('write_page', {
				path: plain,
				title: 'Retention',
				content: 'Our customers tend to stay.'
			});
			const claim = 'wiki/renewal-pricing.md';
			await call('write_page', {
				path: claim,
				title: 'Renewal pricing',
				content: 'Renewals tolerate price changes.\n\n' + RECORD_VIEW
			});
			const prior = 'wiki/decisions/earlier-price.md';
			await call('write_page', {
				path: prior,
				title: 'Earlier price',
				content: 'Also mentions [[Retention]].',
				fields: {
					tests: '[[Renewal pricing]]',
					expected: 'Flat cancellations',
					due: inDays(-60),
					outcome: 'Cancellations rose',
					lesson: 'Separate annual renewals.'
				}
			});
			await call('write_page', {
				path: 'wiki/related.md',
				title: 'Related',
				content: 'See [[Renewal pricing]].',
				fields: { check_at: inDays(-2), outcome: 'Unrelated result' }
			});
			const decision = 'wiki/decisions/renewal-price.md';
			const started = await call('write_page', {
				path: decision,
				title: 'Renewal price',
				type: 'Decision',
				content: 'Raise the renewal price.',
				fields: {
					tests: ['[[Renewal pricing]]', '[[Retention]]'],
					expected: 'Churn stays under 5%',
					check_at: inDays(-1)
				}
			});
			check('record the expectation before the result', !started.isError, started.text);
			const dueRow = async () =>
				parseReview((await call('view_review', {})).sc).open.due.find(
					(row) => row.sourcePath === decision
				);
			callerRole = 'viewer';
			const readOnly = await dueRow();
			const dueOnly = await call('validate', { focus: 'due' });
			check(
				'due focus keeps the expected result and omits maintenance advice',
				dueOnly.text.includes(decision) &&
					dueOnly.text.includes('Churn stays under 5%') &&
					!dueOnly.text.includes('broken link') &&
					!dueOnly.text.includes('view_review') &&
					!dueOnly.text.includes('feature-offer:'),
				dueOnly.text
			);
			callerRole = 'owner';
			const dueItem = await dueRow();
			check(
				'Review shows the expectation to both readers and editors but only editors can record an outcome',
				readOnly?.expected === 'Churn stays under 5%' &&
					!readOnly.outcomeSha &&
					!!dueItem?.outcomeSha,
				JSON.stringify(dueItem)
			);
			const outcome = await call('write_page', {
				path: decision,
				sha: dueItem?.outcomeSha,
				mode: 'update',
				fields: { outcome: 'Churn reached 8%' }
			});
			check(
				'an outcome reply compares the expectation and shows completed tests and lessons once',
				outcome.text.includes('Churn stays under 5%') &&
					outcome.text.split('Churn reached 8%').length === 2 &&
					outcome.text.includes(prior) &&
					outcome.text.includes('Flat cancellations') &&
					outcome.text.includes('Cancellations rose') &&
					outcome.text.split('Separate annual renewals.').length === 2 &&
					!outcome.text.includes('Unrelated result'),
				outcome.text
			);
			const record = await call('read_page', { path: claim });
			check(
				'claim read pairs the explicit test with its outcome without changing the claim',
				/Renewal price.*Tests this claim.*Churn stays under 5%.*Churn reached 8%/.test(
					record.text
				) && !(await fileText(claim))?.includes('Churn reached 8%'),
				record.text
			);
			const lesson = 'Check the cohort mix before changing prices again.';
			await call('write_page', { path: decision, fields: { lesson } });
			const read = await call('read_page', { path: plain });
			check(
				'a recorded interpretation appears alongside the result',
				(await call('read_page', { path: claim })).text.includes(lesson)
			);
			const evidenceRead = await call('read_page', { path: plain, evidence: true });
			check(
				'text-only journey: recall the result and lesson before relying on a claim',
				evidenceRead.text.includes('Churn reached 8%') &&
					evidenceRead.text.includes(lesson) &&
					evidenceRead.text.includes(decision) &&
					evidenceRead.sc.markdown === read.text,
				evidenceRead.text
			);
			const tests = read.sc.claimTests as
				| { recent: { path: string; lesson: string; outcome: string; citation?: string }[] }
				| undefined;
			check(
				'a plain claim carries prior results separately from editable Markdown',
				tests?.recent[0]?.path === decision &&
					tests.recent[0].lesson === lesson &&
					tests.recent[0].outcome === 'Churn reached 8%' &&
					read.text === read.sc.markdown &&
					read.text === (await fileText(plain)) &&
					!record.sc.claimTests,
				JSON.stringify(read.sc)
			);
			const link = '[decision](decisions/renewal-price.md)';
			check(
				'recording an outcome offers a linked follow-up without adding it',
				!outcome.isError &&
					!(await dueRow()) &&
					!(await call('validate', { focus: 'due' })).text.includes(decision) &&
					outcome.text.includes(link) &&
					outcome.text.includes(path) &&
					(await fileText(path)) === before,
				outcome.text
			);
			// The person chooses to defer. Use the normal page operations the reply names.
			const question = 'Does the pricing assumption still hold after this ' + link + '?';
			const pending = '- [ ] ' + question;
			const added = await call('write_page', { path, append: '\n' + pending + '\n' });
			const visible = async () =>
				JSON.stringify((await call('view_review', {})).sc.open).includes(question);
			check(
				'a deferred comparison survives into Review',
				!added.isError && (await visible()),
				added.text
			);
			const action = async () =>
				parseReview((await call('view_review', {})).sc).open.questions?.edit;
			const context = parseReview((await call('view_review', {})).sc).open.questions?.evidence?.[0];
			const narrow = (await call('validate', { focus: 'questions' })).text;
			check(
				'returning to a deferred question shows the live decision evidence in Review and validate',
				context?.path === decision &&
					context.expected === 'Churn stays under 5%' &&
					context.outcome === 'Churn reached 8%' &&
					context.lesson === lesson &&
					narrow.includes(lesson) &&
					narrow.includes('Churn reached 8%') &&
					narrow.includes('Churn stays under 5%') &&
					!(await fileText(path))?.includes(lesson),
				narrow
			);
			const initial = await action();
			if (!initial || initial.lines[0] !== pending) throw new Error('Missing answer action');
			const edits = [
				answerEdit(
					initial.lines[0],
					'Keep the assumption until the [next cohort](decisions/renewal-price.md).'
				)!
			];
			await call('write_page', { path, append: '\nAnother editor added context.' });
			const stale = await call('write_page', { path, mode: 'update', sha: initial.sha, edits });
			check(
				'Review refuses an answer against an older page',
				stale.isError && (await visible()),
				stale.text
			);
			const fresh = await action();
			if (!fresh) throw new Error('Missing refreshed action');
			const closed = await call('write_page', { path, mode: 'update', sha: fresh.sha, edits });
			const after = await fileText(path);
			check(
				'answering the comparison preserves its rationale and earlier questions',
				!closed.isError &&
					!(await visible()) &&
					after?.includes(
						'Keep the assumption until the [next cohort](decisions/renewal-price.md).'
					) === true &&
					after.includes('~~Which decision'),
				closed.text
			);
			// A later, explicit request to narrow the claim. The answer alone changed nothing.
			const citation = tests?.recent[0]?.citation;
			check(
				'the claim is unchanged until approved and both conversations describe the guarded edit',
				(await fileText(plain)) === read.text &&
					citation === '[evidence](decisions/renewal-price.md)' &&
					[outcome.text, narrow].every((t) => t.includes('previous wording') && t.includes('sha')),
				narrow
			);
			if (citation) {
				const previous = 'Our customers tend to stay.';
				const revised = 'Annual customers tend to stay.';
				const reason = 'Monthly renewals were more sensitive to price.';
				const change = {
					path: plain,
					mode: 'update',
					edits: [{ find: previous, replace: revised }],
					append: `${inDays(0)} — Previously “${previous}” ${reason} See ${citation}.`
				};
				await call('write_page', { path: plain, append: 'Review the next cohort.' });
				const conflict = await call('write_page', { ...change, sha: read.sc.sha });
				const current = await call('read_page', { path: plain });
				check(
					'a stale claim revision writes neither the change nor its history',
					conflict.isError &&
						current.text.includes(previous) &&
						!current.text.includes(reason) &&
						!current.text.includes(revised)
				);
				const saved = await call('write_page', { ...change, sha: current.sc.sha });
				const final = (await call('read_page', { path: plain })).text;
				check(
					'the approved edit and its linked rationale land together without losing other changes',
					!saved.isError &&
						[previous, revised, reason, citation, 'Review the next cohort.'].every((t) =>
							final.includes(t)
						) &&
						final.indexOf(revised) < final.indexOf(previous),
					final
				);
			}
		}

		// The guard as a producer: a write raises a finding through the real tools, an
		// unrelated edit keeps it, a dismissal clears both surfaces, and fixing closes it.
		const flagged = 'wiki/queue-flagged.md';
		const flaggedKey = policyKey(flagged, 'us-ssn');
		await call('write_page', { path: flagged, content: 'SSN 123-45-6789\n' });
		report = await call('validate', {});
		check(
			'a write with sensitive data raises a keyed finding',
			report.text.includes(`[${flaggedKey}]`) && !report.text.includes('6789'),
			report.text
		);
		await call('write_page', { path: flagged, append: '\nAn unrelated line.\n' });
		report = await call('validate', {});
		check('an unrelated edit keeps it open', report.text.includes(`[${flaggedKey}]`), report.text);
		const review = await call('view_review', {});
		check('the Review screen shows it', review.text.includes(flagged), review.text);
		await call('write_page', { path: flagged, content: 'Removed.\n', mode: 'update' });
		report = await call('validate', {});
		check(
			'removing the data closes it',
			!report.text.includes(`[${flaggedKey}]`) &&
				!(await call('view_review', {})).text.includes(flagged),
			report.text
		);
		await call('write_page', { path: flagged, content: 'SSN 123-45-6789\n', mode: 'update' });
		{
			const rowsOf = (r: { sc: Record<string, unknown> }) =>
				JSON.stringify((r.sc as { open?: unknown }).open ?? null);
			callerRole = 'viewer';
			const reader = await call('view_review', {});
			callerRole = 'owner';
			check(
				'a non-admin gets the open list and no policy block',
				!reader.isError &&
					/\d+ open, \d+ due/.test(reader.text) &&
					reader.sc.policy === undefined &&
					!reader.text.includes(flagged) &&
					!rowsOf(reader).includes(flaggedKey),
				reader.text
			);
			const adminView = await call('view_review', {});
			check(
				'an admin gets both, and the policy finding only in the policy block',
				adminView.sc.policy !== undefined &&
					adminView.text.includes(flagged) &&
					!rowsOf(adminView).includes(flaggedKey),
				adminView.text
			);
		}
		const dismissFlagged = {
			decisions: [{ finding: flaggedKey, action: 'dismiss', why: 'test fixture' }]
		};
		callerRole = 'editor';
		const refused = await call('resolve', dismissFlagged);
		callerRole = 'owner';
		check('an editor cannot silence a policy finding', refused.isError, refused.text);
		await call('resolve', dismissFlagged);
		report = await call('validate', {});
		check(
			'a dismissal clears validate and the Review screen',
			!report.text.includes(`[${flaggedKey}]`) &&
				!(await call('view_review', {})).text.includes(flagged),
			report.text
		);
		// The open list serves any reader; the policy block is the admin's.
		const ending = 'If the person asked to see or review what is open, call view_review.';
		check('validate ends by pointing at view_review', report.text.endsWith(ending), report.text);
		// The admin section counts open policy findings, never dismissed ones.
		const openPolicyCount = (text: string): number | null =>
			/no open findings\. /.test(text)
				? 0
				: /(\d+) open finding\(s\) among those above/.test(text)
					? Number(/(\d+) open finding\(s\) among those above/.exec(text)![1])
					: null;
		const policyOpenWhileDismissed = openPolicyCount(report.text);

		// A dismissal covers the values reviewed, and leaves the repository alone.
		const ledgerText = (await fileText('.isomorphic/review.json')) ?? '';
		check('a policy dismissal stays out of the repository', !ledgerText.includes('policy:'));
		await call('write_page', { path: flagged, append: '\nAnother unrelated line.\n' });
		report = await call('validate', {});
		check(
			'an unrelated edit keeps it dismissed',
			!report.text.includes(`[${flaggedKey}]`),
			report.text
		);
		await call('write_page', { path: flagged, append: '\nSSN 234-56-7890\n' });
		report = await call('validate', {});
		check(
			'a new value reopens it, saying why',
			report.text.includes(`[${flaggedKey}]`) && report.text.includes('new value appeared'),
			report.text
		);
		const outdated = await call('resolve', {
			decisions: [{ finding: flaggedKey, action: 'dismiss', seen_detections: 1 }]
		});
		check('a dismissal based on an old count is refused', outdated.isError, outdated.text);
		const current = await call('resolve', {
			decisions: [{ finding: flaggedKey, action: 'dismiss', seen_detections: 2 }]
		});
		check('the current count is accepted', !current.isError, current.text);
		report = await call('validate', {});
		check('...and covers both', !report.text.includes(`[${flaggedKey}]`), report.text);
		await call('resolve', { decisions: [{ finding: flaggedKey, action: 'undismiss' }] });
		report = await call('validate', {});
		check('undismiss brings it back', report.text.includes(`[${flaggedKey}]`), report.text);
		check(
			'the admin section counts open policy findings and leaves out dismissed ones',
			policyOpenWhileDismissed !== null &&
				openPolicyCount(report.text) === policyOpenWhileDismissed + 1,
			report.text
		);

		// A dismissal held in the review ledger (hand-edited) hides a policy finding from the
		// admin count as well as the list.
		const ledgerBefore = await fileText('.isomorphic/review.json');
		const openBefore = openPolicyCount(report.text);
		const ledgerObj = JSON.parse(ledgerBefore ?? '{"version":1,"dismissed":[]}');
		ledgerObj.dismissed.push({ key: flaggedKey, why: 'hand edit', at: '2026-11-23' });
		await store.write(locator, {
			message: 'hand-dismiss a policy finding',
			writes: [{ path: '.isomorphic/review.json', content: JSON.stringify(ledgerObj) }]
		});
		await settledHead();
		report = await call('validate', {});
		check(
			'a ledger dismissal leaves a policy finding out of the admin count',
			openBefore !== null && openPolicyCount(report.text) === openBefore - 1,
			report.text
		);
		await store.write(locator, {
			message: 'restore the review ledger',
			writes: [
				{ path: '.isomorphic/review.json', content: ledgerBefore ?? '{"version":1,"dismissed":[]}' }
			]
		});
		await settledHead();

		// Pending-import lines stand apart from the advisory part: they print when it throws.
		await store.write(locator, {
			message: 'corrupt import ledger',
			writes: [{ path: '.isomorphic/imports/e2e.json', content: 'not json' }]
		});
		await settledHead();
		breakAdvisory = true;
		report = await call('validate', {});
		breakAdvisory = false;
		check(
			'pending-import lines survive a failure in the advisory part',
			report.text.includes('Import ledger for "e2e" is corrupt') &&
				!report.text.includes(`[${flaggedKey}]`),
			report.text
		);
		await store.write(locator, {
			message: 'remove the corrupt import ledger',
			writes: [
				{
					path: '.isomorphic/imports/e2e.json',
					content: '{"version":1,"imported":[],"suppressed":[],"pending":[]}'
				}
			]
		});
		await settledHead();

		before = await commitCount();
		br = await callBrain('configure_brain', {});
		check('configure_brain refuses when a config already exists', br.isError, br.text);
		check(
			'...and shows the current config so the caller can decide',
			br.text.includes('"wiki/": "content"') && /overwrite: true/.test(br.text),
			br.text
		);
		check(
			'...without writing anything',
			(await commitCount()) === before && (await fileText('.isomorphic.json')) === configBefore
		);
		before = await commitCount();
		br = await callBrain('configure_brain', { overwrite: true, content_roots: ['docs/'] });
		check('configure_brain with overwrite: true replaces it', !br.isError, br.text);
		await assertOneCommit('configure_brain overwrite', before);
		check(
			'...and the new config is what landed',
			((await fileText('.isomorphic.json')) ?? '').includes('"docs/": "content"'),
			(await fileText('.isomorphic.json')) ?? ''
		);

		// Organization checks: one field of the config, set without replacing the file.
		const layout = JSON.parse((await fileText('.isomorphic.json')) ?? '{}');
		before = await commitCount();
		br = await callBrain('configure_brain', { org_checks: true });
		check('configure_brain opts the brain into organization checks', !br.isError, br.text);
		check(
			'...and says where that leaves the organization: one brain and no feature, so nothing runs',
			/In [^.]+, 1 brain takes part\. The scheduled checks do not run until a second brain takes part, and [^.]+ has the contradictions check\.$/.test(
				br.text
			) &&
				(br.sc.organization as { takingPart?: number; entitled?: boolean } | undefined)
					?.takingPart === 1,
			br.text
		);
		await assertOneCommit('configure_brain org_checks', before);
		const optedIn = JSON.parse((await fileText('.isomorphic.json')) ?? '{}');
		check(
			'...setting the one field and keeping the layout the file already had',
			optedIn.charter?.orgChecks === true &&
				JSON.stringify({ ...optedIn, charter: undefined }) === JSON.stringify(layout),
			JSON.stringify(optedIn)
		);
		before = await commitCount();
		br = await callBrain('configure_brain', { org_checks: true });
		check(
			'...and asking again writes nothing',
			!br.isError &&
				/already takes part.*1 brain takes part/.test(br.text) &&
				(await commitCount()) === before,
			br.text
		);
		br = await callBrain('configure_brain', { org_checks: false, name: 'Renamed' });
		check(
			'...and it is refused alongside another setting, changing nothing',
			br.isError && /call of its own/.test(br.text) && (await commitCount()) === before,
			br.text
		);
		br = await callBrain('configure_brain', { org_checks: false });
		check('configure_brain opts it out again', !br.isError && /left out/.test(br.text), br.text);
		check(
			'...by writing false, the layout still as it was',
			JSON.parse((await fileText('.isomorphic.json')) ?? '{}').charter?.orgChecks === false
		);
	}

	// The same workflow in a brain with its own vocabulary.
	{
		const path = 'docs/client.md';
		const action = 'Call the buyer by Friday';
		const date = inDays(-1);
		const mapping = { fields: [{ date: 'callback_on', action: 'call_plan' }] };
		const configure = (follow_ups: unknown) => callBrain('configure_brain', { follow_ups });
		const declared = await configure(mapping);
		await settledHead();
		const inspection = await configure({});
		const replay = await configure(mapping);
		check(
			'follow-up fields: declare, inspect and replay without altering the layout',
			declared.sc.changed === true &&
				inspection.text.includes('callback_on') &&
				replay.sc.changed === false &&
				JSON.parse((await fileText('.isomorphic.json')) ?? '{}').paths?.['docs/'] === 'content',
			declared.text + inspection.text
		);
		const before = await commitCount();
		for (const fields of [
			[{ date: 'updated' }],
			[{ date: 'check_at' }],
			[{ date: 'bad key' }],
			[{ date: 'callback_on' }, { date: 'callback_on' }]
		]) {
			const invalid = await configure({ fields });
			check(
				'invalid follow-up mapping refused before writing',
				invalid.isError && (await commitCount()) === before,
				invalid.text
			);
		}
		const mixed = await callBrain('configure_brain', { follow_ups: mapping, org_checks: true });
		check(
			'follow-ups cannot be combined with an unrelated change',
			mixed.isError && (await commitCount()) === before,
			mixed.text
		);
		const write = await call('write_page', {
			path,
			title: 'Client',
			type: 'Decision',
			content: action,
			fields: { state: 'open', callback_on: date, call_plan: action }
		});
		await settledHead();
		const due = await call('validate', { focus: 'due' });
		const inbox = await call('validate', { focus: 'inbox', kind: 'due' });
		const opened = JSON.stringify((await call('view_review', {})).sc.open) ?? '';
		check(
			'a declared date carries the action through writing, due, inbox and Review without a second reminder',
			!write.isError &&
				!write.text.includes('check_at') &&
				[due.text, inbox.text, opened].every(
					(t) =>
						t.includes(action) &&
						t.includes('callback_on') &&
						t.includes(date) &&
						!t.includes('undated-commitment:' + path)
				),
			write.text + due.text + inbox.text
		);
		const cleared = await configure({ fields: [] });
		await settledHead();
		check(
			'removing a declaration preserves the source fields',
			cleared.sc.changed === true &&
				!(await call('validate', { focus: 'due' })).text.includes(action) &&
				(await fileText(path))?.includes(action) === true,
			cleared.text
		);
	}
	// Ownership is an admin declaration, independent of scheduled checks.
	{
		const path = 'docs/terms.md';
		await store.write(locator, {
			message: 'Seed the source page',
			writes: [{ path, content: '# Terms\n' }]
		});
		await settledHead();
		const owns = [{ subject: 'Executed agreements', path }];
		const ownership = { owns, watches: ['Billing procedure'] };
		const before = await commitCount();
		const set = await callBrain('configure_brain', { ownership });
		check(
			'an admin can declare an owned subject with a source and a watch',
			!set.isError && set.sc.changed === true,
			set.text
		);
		await assertOneCommit('ownership declaration', before);
		const config = JSON.parse((await fileText('.isomorphic.json')) ?? '{}');
		check(
			'ownership preserves paths and scheduled check choice',
			config.paths?.['docs/'] === 'content' &&
				config.charter?.orgChecks === false &&
				config.charter?.owns?.[0].path === path,
			JSON.stringify(config)
		);
		const same = await callBrain('configure_brain', { ownership });
		check(
			'replaying the declaration is a no-op',
			!same.isError && same.sc.changed === false,
			same.text
		);
		const after = await commitCount();
		for (const bad of [
			{ ownership, name: 'rename' },
			{ ownership, org_checks: true },
			{ ownership: { owns: [{ subject: 'Terms', path: 'docs/missing.md' }] } },
			{ ownership: { owns: [{ subject: 'Terms', path: 'docs/../system.md' }] } },
			{ ownership: { owns: [{ subject: 'Terms', path: 'docs/missing/' }] } },
			{ ownership: { owns: [{ subject: 'Terms', path: '.isomorphic/' }] } },
			{ ownership: { owns: [{ subject: 'Terms', path: '/' }] } },
			{ ownership: { owns: [...owns, { subject: 'executed agreements', path }] } },
			{ ownership: { watches: ['Executed agreements'] } },
			{ ownership: { own: owns } }
		]) {
			const refused = await callBrain('configure_brain', bad);
			check(
				'invalid or mixed ownership settings fail without a write',
				refused.isError && (await commitCount()) === after,
				refused.text
			);
		}
		const cleared = await callBrain('configure_brain', { ownership: { watches: [] } });
		const saved = JSON.parse((await fileText('.isomorphic.json')) ?? '{}');
		check(
			'clearing watches leaves ownership alone',
			!cleared.isError &&
				saved.charter?.owns?.[0].path === path &&
				saved.charter.watches.length === 0,
			cleared.text
		);
		await settledHead();
		const declaration = await loadOwnership(store, locator);
		const result = await call('validate', { focus: 'ownership', subject: 'executed agreements' });
		const sources = result.sc.subjects as { owners: Record<string, unknown>[] }[] | undefined;
		const reference = sources?.[0]?.owners[0];
		const source = reference ? await call('read_page', reference) : undefined;
		check(
			'the stored role routes an MCP lookup to a live page that confirms ownership',
			'owns' in declaration &&
				declaration.owns[0]?.path === path &&
				reference?.exact === true &&
				reference?.brain === name &&
				source?.sc.path === path &&
				JSON.stringify(source?.sc.ownedSubjects) === '["Executed agreements"]',
			result.text
		);
		const wide = await callBrain('configure_brain', {
			ownership: { owns: [{ subject: 'Documents', path: 'docs/' }] }
		});
		await settledHead();
		const child = await call('read_page', { path });
		check(
			'a folder can be declared, and a page under it reports the subject',
			!wide.isError && JSON.stringify(child.sc.ownedSubjects) === '["Documents"]',
			wide.text
		);

		// A disagreement already in the queue names the owner in both surfaces that list it.
		const far = { brain_id: 'b-e2e-far', id: 'far-1a2b3c', name: 'Far' } as AccessibleBrain;
		await call('validate', {});
		const version = (await readPageShas(indexDb, brainId)).get(path) ?? '';
		await upsertFindings(db as never, brainId, [
			{
				key: 'conflict:owned',
				kind: 'conflict',
				paths: [path],
				headline: 'The notice period differs.',
				evidence: [],
				proposal: null,
				scores: null,
				pageShas: { [path]: version },
				runId: 'r-owned',
				clusterId: null,
				authorUserId: null,
				other: { brainId: far.brain_id, path: 'wiki/far.md', sha: 's' }
			}
		]);
		const pairServer = new McpServer({ name: 'e2e-ownership', version: '0.0.0' });
		const pairContext = async () => {
			const ctx = await getContext();
			return {
				...ctx,
				openIndex: (id: string) =>
					id === far.brain_id
						? ({ pageShas: async () => new Map([['wiki/far.md', 's']]) } as never)
						: ctx.openIndex(id)
			};
		};
		const deps = {
			listBrains: async () => [far],
			readOwnership: async () => ({ owns: [], watches: [] })
		};
		registerLibrarianTools(pairServer, pairContext, deps);
		registerBrainApp(pairServer, pairContext, { webBaseUrl: WEB_BASE, deps });
		const pair = await connect(pairServer);
		const listed = await pair.call('validate', {});
		const screen = await pair.call('view_review', {});
		const verdict = 'the page to fix is wiki/far.md in';
		check(
			'validate and Review both say the owner’s version stands and which page to fix',
			listed.text.includes('This brain declares it owns "Documents"') &&
				listed.text.includes(verdict) &&
				JSON.stringify(screen.sc.open).includes(verdict),
			listed.text
		);
		await pair.close();
		await deleteFindings(db as never, brainId, ['conflict:owned']);
	}

	// ---- --github: writes on a protected branch join one pull request ----------
	// Runs last: protecting the default branch turns every later write into a pull
	// request. One required approval keeps that pull request open (the App cannot
	// approve its own), so the next writes have something to join. The pauses give
	// GitHub's pull request listing time to show a pull request opened a moment ago.
	if (brain.octokit) {
		const gh = brain.octokit;
		await gh.rest.repos.updateBranchProtection({
			...locator,
			branch: 'main',
			required_status_checks: null,
			enforce_admins: false,
			required_pull_request_reviews: { required_approving_review_count: 1 },
			restrictions: null
		});
		const openPrs = async () =>
			(await gh.rest.pulls.list({ ...locator, state: 'open', per_page: 100 })).data.filter((p) =>
				p.head.ref.startsWith('isomorphic/')
			);
		const mainBefore = await settledHead();
		const dir = 'docs/pr-mode';

		let res = await call('write_page', { path: `${dir}/a.md`, content: 'first' });
		check(
			'protected: the first write becomes a pull request',
			!res.isError && /\/pull\/\d+/.test(res.text),
			res.text
		);
		const first = await eventually(openPrs, (prs) => prs.length === 1);
		check('protected: one pull request is open', first.length === 1, `open = ${first.length}`);
		await sleep(3000);

		res = await call('write_page', { path: `${dir}/a.md`, append: 'second' });
		check('protected: an append to the pending page finds it', !res.isError, res.text);
		check(
			'protected: the reply says it joined the open pull request',
			/joined/.test(res.text),
			res.text
		);
		await sleep(3000);
		res = await call('write_page', { path: `${dir}/b.md`, content: 'third' });
		check('protected: a write to another page succeeds', !res.isError, res.text);

		const prs = await openPrs();
		check(
			'protected: still exactly one pull request',
			prs.length === 1,
			prs.map((p) => p.number).join(',')
		);
		const pr = prs[0];
		check(
			'protected: the pull request is retitled for three changes',
			/and 2 more changes$/.test(pr?.title ?? ''),
			pr?.title
		);
		const atPr = async (path: string) =>
			(await store.readFile(locator, path, pr.head.ref))?.content ?? '';
		const a = await eventually(
			() => atPr(`${dir}/a.md`),
			(t) => t.includes('second')
		);
		check(
			'protected: the branch holds the page with both writes',
			a.includes('first') && a.includes('second'),
			a
		);
		check(
			'protected: the branch holds the third write',
			(await atPr(`${dir}/b.md`)).includes('third')
		);
		check('protected: the default branch did not move', (await headSha()) === mainBefore);

		// The editor opens the pending version, and saving with its sha is accepted.
		const opened = await call('edit_page', { path: `${dir}/a.md` });
		check(
			'protected: edit_page opens the pending version',
			opened.text.includes('second'),
			opened.text
		);
		const saved = await call('write_page', {
			path: `${dir}/a.md`,
			content: 'edited in the editor',
			sha: opened.sc.sha
		});
		check('protected: an editor save with that sha is accepted', !saved.isError, saved.text);
		check(
			'protected: ...and lands on the same pull request',
			(await openPrs()).length === 1,
			saved.text
		);
	}

	await brainTools.close();
} finally {
	await brain.cleanup();
	await main.close();
}

done();
