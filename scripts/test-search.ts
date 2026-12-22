// Golden test for search relevance — what a query matches, and what comes back
// first. Pure and offline: the ranking half runs on a corpus written by hand, the
// SQL half on D1 shimmed over node:sqlite. No network, no GitHub.
//
//   pnpm test:search
//
// Why this file exists (docs/design/search-relevance.md): search took the whole query
// as one opaque substring, ordered rows by path, and capped only the total hit count.
// So a question-shaped query matched nothing whatever the brain contained,
// alphabetical position stood in for relevance, and one page could eat the entire
// budget. Each section below pins one of those three, and asserts the FAILING
// direction as well — a check that passes against the old engine too is testing
// neither engine.

import {
	elisionNote,
	mergeBrainResults,
	rankPages,
	scorePage,
	signalsFromContent,
	tokenizeQuery,
	type SearchResult
} from '../src/lib/search.ts';
import { d1Index, indexFor, indexRefs, searchBrains } from '../src/lib/brain-index.ts';
import type { BrainContext } from '../src/tools/brain-context.ts';
import { askedOwners, reachableBrains, searchTargets } from '../src/tools/brain-reach.ts';
import { McpServer } from '@modelcontextprotocol/server';
import { connect } from './e2e-harness.ts';
import { registerCoreTools } from '../src/tools/core.ts';
import { sqlBrainStore, sqlFiles } from '../src/lib/brain-store-sql.ts';
import { sqliteDatabase } from './sqlite-database.ts';
import { DEFAULT_BRAIN_CONFIG } from '../src/lib/brain-policy.ts';
import { upsertFindings, type QueueFinding } from '../src/lib/review-queue.ts';
import type { OwnershipState } from '../src/lib/ownership.ts';
import { registerLibrarianTools } from '../src/tools/librarian.ts';
import { chooseBrain, type TenantOpts } from '../src/lib/orgs.ts';
import type { AccessibleBrain } from '../src/lib/orgs.ts';
import { INDEX_MIGRATIONS_DIR, localD1 } from '../src/local/d1-sqlite.ts';
import { searchIndexFts } from '../src/lib/search-fts-index.ts';
import {
	HL_CLOSE,
	HL_OPEN,
	linesFromHighlight,
	rankFtsPages,
	type FtsSignal
} from '../src/lib/search-fts.ts';
import { timedSearch, type SearchLog } from '../src/lib/search-engine.ts';

import { checker } from './check.ts';

const { check, done } = checker('search checks');

// ------------------------------------------------- the pure helpers that remain ----
//
// The query tokenizer feeds FTS5. scorePage, rankPages and signalsFromContent rank pages
// held in memory; the consolidation pass uses them to find a page's nearest neighbours.

{
	const q = tokenizeQuery('What is our referral fee for the partners');
	check(
		'tokenizeQuery drops filler words and keeps the rest in order',
		q.terms.join() === 'referral,fee,partners',
		q.terms.join()
	);
	check(
		'tokenizeQuery keeps at most six terms unless asked for more',
		tokenizeQuery('alpha bravo charlie delta echo foxtrot golf hotel').terms.length === 6 &&
			tokenizeQuery('alpha bravo charlie delta echo foxtrot golf hotel', 12).terms.length === 8
	);
	check('tokenizeQuery lowercases the phrase', tokenizeQuery('Day Rate').phrase === 'day rate');

	const page = (path: string, title: string, content: string) => ({ path, title, content });
	const terms = tokenizeQuery('referral fee payout');
	const signals = [
		page('wiki/stuffed.md', 'Notes', 'referral referral referral referral referral referral'),
		page('wiki/real.md', 'Notes', 'The referral fee has a monthly payout.')
	].map((p) => signalsFromContent(p, terms));
	check(
		'rankPages puts the page holding more of the terms above one repeating a single term',
		rankPages(signals, terms.terms, terms.bigrams)[0]?.path === 'wiki/real.md'
	);
	const one = tokenizeQuery('budget');
	const [inBody, inTitle] = [
		page('wiki/a.md', 'Notes', 'Quarterly budget review.'),
		page('wiki/z.md', 'Budget', 'Quarterly budget review.')
	].map((p) => signalsFromContent(p, one));
	check(
		'scorePage counts a title match above a body match alone',
		scorePage(inTitle, one.terms, one.bigrams) > scorePage(inBody, one.terms, one.bigrams)
	);

	const shown = {
		hits: [],
		ranked: [],
		terms: ['x'],
		pagesMatched: 5,
		pagesShown: 2,
		linesElided: 4,
		budgetHit: false
	};
	const note = elisionNote(shown, { max: 50, perPage: 3 });
	check(
		'elisionNote says how many lines and pages were left out',
		note.includes('4 more on these pages') && note.includes('3 other page(s) also matched'),
		note
	);
	check(
		'elisionNote is empty when nothing was left out',
		elisionNote({ ...shown, pagesMatched: 2, linesElided: 0 }, { max: 50, perPage: 3 }) === ''
	);
}

// The index database's schema, where the full-text table lives.
const { db, sqlite } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
const BRAIN = 'example-org/brain';

// ------------------------------------------------------------ across brains ----
//
// Two decisions, both of which fail SILENTLY rather than loudly, which is why each has
// its failing direction asserted:
//
//   searchTargets      WHICH brains a search reaches. Wrong, and one client's material
//                      appears in another client's conversation, or a search claims to
//                      span brains while quietly answering for one.
//   mergeBrainResults  HOW the global ceiling is spent across those brains. The failure
//                      is a fan-out where the first brain fills the cap and every later
//                      brain reports nothing, which reads as "the others have no
//                      matches" rather than "we stopped looking".

// `score` is the best page's; each page after it scores a little lower.
const signal = (path: string, score: number, over: Partial<FtsSignal> = {}): FtsSignal => ({
	path,
	title: null,
	covered: 1,
	phrase: false,
	bm25: -score,
	wholeWords: true,
	retired: false,
	...over
});
function result(paths: string[], budgetHit = false, score = 5): SearchResult {
	return {
		hits: paths.map((path, i) => ({ path, line: i + 1, text: path })),
		ranked: paths.map((path, i) => signal(path, score - i / 100)),
		terms: ['x'],
		pagesMatched: paths.length,
		pagesShown: paths.length,
		linesElided: 0,
		budgetHit
	};
}

{
	// The loud brain has 40 hits of its own; the quiet one has 3. A ceiling of 20 taken
	// in order would be spent entirely on the loud one.
	const loud = result(Array.from({ length: 40 }, (_, i) => `wiki/loud-${i}.md`));
	const quiet = result(['wiki/q1.md', 'wiki/q2.md', 'wiki/q3.md'], false, 9);
	const m = mergeBrainResults(
		[
			{ brainId: 'acme/wiki', result: loud },
			{ brainId: 'northwind/wiki', result: quiet }
		],
		20
	);
	const nw = m.hits.filter((h) => h.brainId === 'northwind/wiki');
	check('the quiet brain keeps every one of its hits under the ceiling', nw.length === 3);
	check('the ceiling holds', m.hits.length === 20, `${m.hits.length}`);
	check('and hitting it is reported', m.budgetHit);
	const loudOut = m.hits.filter((h) => h.brainId === 'acme/wiki').map((h) => h.path);
	check(
		"within a brain the engine's rank order survives",
		loudOut.every((p, i) => p === `wiki/loud-${i}.md`),
		JSON.stringify(loudOut)
	);
	check('pagesMatched sums across brains', m.pagesMatched === 43, `${m.pagesMatched}`);
}

{
	const at = (hits: { brainId: string; path: string }[]) =>
		hits.map((h) => `${h.brainId} ${h.path}`);
	const twoLines = result(['strong.md'], false, 9);
	twoLines.hits.push({ path: 'strong.md', line: 9, text: 'again' });
	const active = { brainId: 'active', result: result(['weak-1.md', 'weak-2.md']) };
	const other = { brainId: 'other', result: twoLines };
	const want = ['other strong.md', 'other strong.md', 'active weak-1.md', 'active weak-2.md'];
	check(
		'the best page comes first whichever brain is active, with its lines together',
		[
			[active, other],
			[other, active]
		].every((order) => at(mergeBrainResults(order, 50).hits).join() === want.join()),
		at(mergeBrainResults([active, other], 50).hits).join()
	);
	const weakest = { brainId: 'weak', result: result(['only.md'], false, 1) };
	check(
		'a brain whose best page ranks last still has it under a full ceiling',
		at(mergeBrainResults([other, active, weakest], 4).hits).join() ===
			['other strong.md', 'other strong.md', 'active weak-1.md', 'weak only.md'].join()
	);
	const partial = result(['config-page.md'], false, 99);
	partial.ranked = [signal('config-page.md', 99, { wholeWords: false })];
	check(
		'a brain that matched only the starts of words comes after one that matched the words',
		at(mergeBrainResults([{ brainId: 'p', result: partial }, active], 50).hits).at(-1) ===
			'p config-page.md'
	);
}

{
	// One brain: the identity. This is what keeps the single-brain search byte-identical
	// to what it was before fan-out existed.
	const one = result(['wiki/b.md', 'wiki/a.md', 'wiki/c.md']);
	const m = mergeBrainResults([{ brainId: 'acme/wiki', result: one }], 50);
	check(
		'one brain comes back exactly as ranked',
		JSON.stringify(m.hits.map((h) => h.path)) ===
			JSON.stringify(['wiki/b.md', 'wiki/a.md', 'wiki/c.md'])
	);
	check('and no budget is reported hit', !m.budgetHit);
	check(
		"a brain's own budgetHit is carried through",
		mergeBrainResults([{ brainId: 'x', result: result(['a'], true) }], 50).budgetHit
	);
	check('no brains, no hits', mergeBrainResults([], 50).hits.length === 0);
}

{
	// Through the real SQL path, three brains in one D1, deliberately lopsided. The
	// third brain matches the needle and is in nobody's list, which is what makes
	// isolation an assertion rather than a tautology.
	sqlite.prepare('DELETE FROM brain_pages').run();
	const ins = sqlite.prepare(
		'INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)'
	);
	for (let i = 0; i < 60; i++) {
		const path = `wiki/acme-${String(i).padStart(2, '0')}.md`;
		ins.run('acme/wiki', path, `Page ${i}`, 'sha-' + path, '# Page\nthe kickoff plan\n');
	}
	ins.run('northwind/wiki', 'wiki/kickoff.md', 'Kickoff', 's1', '# Kickoff\nthe kickoff agenda\n');
	ins.run(
		'northwind/wiki',
		'wiki/notes/later.md',
		'Later',
		's2',
		'nothing here\nkickoff follow-up\n'
	);
	ins.run(
		'private/wiki',
		'wiki/secret.md',
		'Secret',
		's3',
		'# Secret\nthe kickoff nobody may see\n'
	);

	const wide = await searchBrains(
		['acme/wiki', 'northwind/wiki'].map(d1Index(db)),
		'kickoff',
		undefined,
		{
			perBrain: 15,
			total: 50
		}
	);
	check(
		'a brain absent from the list contributes nothing',
		!wide.hits.some((h) => h.brainId === 'private/wiki')
	);
	const nw = wide.hits.filter((h) => h.brainId === 'northwind/wiki');
	const acme = wide.hits.filter((h) => h.brainId === 'acme/wiki');
	check('the quiet brain still reports its hits', nw.length >= 2, `got ${nw.length}`);
	check('the loud brain is held to its own budget', acme.length === 15, `got ${acme.length}`);
	check(
		'every hit names its brain',
		wide.hits.every((h) => h.brainId)
	);
	check(
		'per-brain results ride along for per-brain notes',
		wide.perBrain.get('northwind/wiki')?.pagesMatched === 2,
		`${wide.perBrain.get('northwind/wiki')?.pagesMatched}`
	);
	check('the terms are reported once', wide.terms.includes('kickoff'), JSON.stringify(wide.terms));

	const scoped = await searchBrains(['northwind/wiki'].map(d1Index(db)), 'kickoff', 'wiki/notes/', {
		perBrain: 50,
		total: 50
	});
	check(
		'prefix restricts to a subtree, per brain',
		scoped.hits.length === 1 && scoped.hits[0].path === 'wiki/notes/later.md',
		JSON.stringify(scoped.hits)
	);
	const none = await searchBrains([].map(d1Index(db)), 'kickoff', undefined, {
		perBrain: 50,
		total: 50
	});
	check('no brains means no hits', none.hits.length === 0);
}

// reachableBrains: whose pages a report of findings may quote.
{
	const opened: string[] = [];
	const openIndex = ((brainId: string) => {
		opened.push(brainId);
		return { pageShas: async () => new Map([['a.md', `sha-${brainId}`]]) };
	}) as unknown as BrainContext['openIndex'];
	const row = (id: string, name: string) =>
		({ id, brain_id: `brain-${id}`, repo_owner: 'o', repo_name: id, name }) as AccessibleBrain;
	const deps = { listBrains: async () => [row('legal', 'Legal'), row('handbook', 'Handbook')] };

	const got = await reachableBrains(['brain-handbook', 'brain-closed'], deps, openIndex);
	check(
		'findings may quote exactly the wanted brains the caller can open',
		got.size === 1 &&
			got.get('brain-handbook')?.handle === 'handbook' &&
			got.get('brain-handbook')?.shas.get('a.md') === 'sha-brain-handbook',
		JSON.stringify([...got])
	);
	const declared = { owns: [{ subject: 'Terms', path: 'a.md' }], watches: [] };
	const asked: string[] = [];
	const owned = await reachableBrains(
		['brain-legal', 'brain-handbook'],
		{
			...deps,
			readOwnership: async (b) => {
				asked.push(b.id);
				if (b.id === 'legal') throw new Error('down');
				return declared;
			}
		},
		openIndex
	);
	const legal = owned.get('brain-legal');
	check(
		'each brain comes with its ownership, and one that cannot be read keeps its findings',
		owned.get('brain-handbook')?.ownership === declared &&
			!!legal?.ownership &&
			'problem' in legal.ownership &&
			asked.length === 2,
		JSON.stringify([...owned])
	);
	opened.splice(1);
	check(
		'only those brains have their index read',
		JSON.stringify(opened) === JSON.stringify(['brain-handbook'])
	);
	check(
		'with no brain list, no other brain is reachable',
		(await reachableBrains(['brain-handbook'], undefined, openIndex)).size === 0
	);
	check(
		'nor when the brain list cannot be read',
		(
			await reachableBrains(
				['brain-handbook'],
				{
					listBrains: async () => {
						throw new Error('down');
					}
				},
				openIndex
			)
		).size === 0
	);
	opened.length = 0;
	check(
		'and nothing is looked up when no finding names another brain',
		(await reachableBrains([], deps, openIndex)).size === 0 && opened.length === 0
	);
}

// searchTargets: which brains a fan-out is allowed to reach.
// The index key (`brain_id`) and the handle differ on purpose, so a target built from
// the wrong one is visible.
const keyOf = (id: string) => `brain-${id.replace('/', '-')}`;
function ctxFor(id: string, label: string): BrainContext {
	return { brainId: keyOf(id), activeBrain: { id, label } } as BrainContext;
}
function brain(id: string, name: string): AccessibleBrain {
	const [repo_owner, repo_name] = id.split('/');
	return {
		id,
		brain_id: keyOf(id),
		org_id: repo_owner,
		repo_owner,
		repo_name,
		name
	} as AccessibleBrain;
}

// askedOwners: which declarations a cross-brain search shows.
{
	const ctx = {
		brainId: 'here',
		config: { ownership: { owns: [{ subject: 'Invoicing', path: 'wiki/bill.md' }], watches: [] } }
	} as unknown as BrainContext;
	const rows = ['there', 'down', 'slow'].map((brain_id) => ({ brain_id }) as AccessibleBrain);
	const deps = {
		listBrains: async () => rows,
		readOwnership: async (b: AccessibleBrain): Promise<OwnershipState> => {
			if (b.brain_id === 'down') throw new Error('down');
			if (b.brain_id === 'slow') return new Promise(() => {});
			return {
				owns: [
					{ subject: 'Tax filing', path: 'wiki/tax/' },
					{ subject: 'Hiring', path: 'wiki/hire.md' }
				],
				watches: []
			};
		}
	};
	const { byBrain, unread } = await askedOwners(ctx, deps, 'who files tax filings and invoices?', [
		'here',
		'there',
		'down',
		'slow',
		'closed'
	]);
	const owns = [...byBrain].map(
		([k, s]) => k + ':' + ('owns' in s && s.owns.map((o) => o.subject))
	);
	check(
		'only the subjects the query names are shown, and a brain that cannot be asked is counted',
		owns.join() === 'here:Invoicing,there:Tax filing' && unread === 3,
		`${owns.join()} ${unread}`
	);
	const half = await askedOwners(ctx, deps, 'tax', ['there']);
	const state = half.byBrain.get('there');
	check(
		'a subject the query names only in part is not claimed',
		!!state && 'owns' in state && state.owns.length === 0
	);
}

{
	const first = { ...brain('org/first', 'Same'), id: 'same-111111', handle: '111111' };
	const second = { ...brain('org/second', 'Same'), id: 'same-222222', handle: '222222' };
	let allowed = [first, second];
	const path = 'wiki/plan.md';
	const reads: string[] = [];
	const searched: string[] = [];
	const openIndex = (brainId: string) => ({
		brainId,
		ensureFresh: async () => ({ truncated: false }),
		search: async () => {
			searched.push(brainId);
			return result([path]);
		},
		hasObservation: async () => false,
		currentTestPaths: async () => []
	});
	const context = async (opts?: TenantOpts) => {
		const selected = chooseBrain(allowed, { brain: opts?.brain, exact: opts?.exact });
		return {
			brainId: selected.brain_id,
			orgId: selected.org_id,
			activeBrain: { id: selected.id, label: 'Same' },
			config: {
				ownership: {
					owns: [
						{ subject: 'Delivery plan', path },
						{ subject: 'Other', path: 'wiki/other.md' },
						{ subject: 'Plans', path: 'wiki/' },
						{ subject: 'Elsewhere', path: 'wiki/plan/' }
					],
					watches: []
				}
			},
			index: openIndex(selected.brain_id),
			openIndex,
			store: {
				readFile: async () => {
					reads.push(selected.id);
					return { content: 'Live ' + selected.id, version: 'v1' };
				}
			}
		} as unknown as BrainContext;
	};
	const server = new McpServer({ name: 'reference-test', version: '1' });
	registerCoreTools(server, context);
	registerLibrarianTools(server, context, { listBrains: async () => allowed });
	const { call, close } = await connect(server);
	const found = await call('search_pages', { query: 'plan', scope: 'all' });
	const refs = found.sc.references as { brain: string; path: string; exact: boolean }[] | undefined;
	const ref = refs?.find((r) => r.brain === second.id);
	check(
		'same labels and paths yield distinct read arguments in wide search',
		refs?.length === 2 && ref?.path === path && ref.exact && found.text.includes(second.id),
		found.text
	);
	const labelled = await call('search_pages', { query: 'delivery plan', scope: 'all' });
	check(
		'without a way to read declarations nothing is claimed',
		!labelled.text.includes('declared source')
	);
	{
		const owned = new McpServer({ name: 'owner-test', version: '1' });
		registerLibrarianTools(owned, context, {
			listBrains: async () => allowed,
			readOwnership: async () => ({
				owns: [{ subject: 'Delivery', path: 'wiki/elsewhere.md' }],
				watches: []
			})
		});
		const client = await connect(owned);
		const r = await client.call('search_pages', { query: 'delivery plan', scope: 'all' });
		const hits = r.sc.hits as { brain: string; owns?: string[] }[];
		check(
			'a hit on the declared source says so, and a declared page that was not found is named',
			hits.find((h) => h.brain === first.id)?.owns?.[0] === 'Delivery plan' &&
				!hits.find((h) => h.brain === second.id)?.owns &&
				r.text.includes('declared source for "Delivery plan"') &&
				r.text.includes('declares wiki/elsewhere.md as the source for "Delivery"') &&
				r.text.includes(`[${second.id}] declares`),
			r.text
		);
		await client.close();
	}
	// A third brain, in another organization, reachable by the same person.
	allowed = [first, second, { ...second, id: 'other-333333', brain_id: 'b3', org_id: 'other-org' }];
	searched.length = 0;
	const inOrg = await call('search_pages', { query: 'plan', scope: 'org' });
	const orgRefs = inOrg.sc.references as { brain: string }[] | undefined;
	check(
		'scope "org" searches the brains of this organization and no other index',
		inOrg.sc.scope === 'org' &&
			searched.sort().join() === [first.brain_id, second.brain_id].sort().join() &&
			orgRefs?.map((r) => r.brain).join() === [first.id, second.id].join() &&
			inOrg.text.includes('2 brains in this organization') &&
			!inOrg.text.includes('other-333333'),
		inOrg.text
	);
	const everywhere = await call('search_pages', { query: 'plan', scope: 'all' });
	check(
		'scope "all" still crosses organizations',
		everywhere.sc.scope === 'all' && everywhere.text.includes('other-333333'),
		everywhere.text
	);
	// The organization follows the brain a call names, not the one the person is in.
	const named = await call('search_pages', {
		query: 'plan',
		scope: 'org',
		brain: 'other-333333'
	});
	check(
		'scope "org" with a named brain searches that brain\'s organization',
		(named.sc.references as { brain: string }[] | undefined)?.map((r) => r.brain).join() ===
			'other-333333' && named.text.includes('[other-333333]'),
		named.text
	);
	const mixed = await call('search_pages', {
		scope: 'org',
		records: { table: 'records/calls.md', from: '2026-01-01', through: '2026-01-31' }
	});
	check(
		'a record query refuses scope "org", as it does "all"',
		mixed.isError && mixed.text.includes('Remove scope: "org"'),
		mixed.text
	);
	allowed = [first, second];
	if (ref) {
		const renamed = { ...second, id: 'renamed-222222' };
		allowed = [first, renamed];
		const live = await call('read_page', ref);
		check(
			'reference survives rename and returns the current source',
			live.text === 'Live ' + renamed.id && (live.sc.reference as typeof ref)?.brain === renamed.id,
			live.text
		);
		check(
			'live read names the subjects declared at that path or a folder above it',
			JSON.stringify(live.sc.ownedSubjects) === '["Delivery plan","Plans"]',
			JSON.stringify(live.sc)
		);
		allowed = [{ ...first, repo_name: second.id }];
		const denied = await call('read_page', ref);
		const unnamed = await call('read_page', { path, exact: true });
		check(
			'revoked or incomplete references never fall through to active or same-name storage',
			denied.isError && unnamed.isError && reads.length === 1,
			JSON.stringify(reads)
		);
	}
	await close();
}

{
	const local = { ...brain('org/home', 'Home'), org_id: 'one', id: 'home-111111' };
	const owner = { ...brain('org/terms', 'Contracts'), org_id: 'one', id: 'contracts-222222' };
	const rival = { ...brain('org/third', 'Third'), org_id: 'one', id: 'third-333333' };
	const foreign = { ...brain('other/hidden', 'Hidden'), org_id: 'two', id: 'hidden-444444' };
	let path = 'wiki/terms.md';
	const subject = 'Executed agreements';
	let visible = [local, owner, foreign];
	let broken = false;
	const reads: string[] = [];
	const server = new McpServer({ name: 'ownership-test', version: '1' });
	registerLibrarianTools(
		server,
		async () =>
			({
				brainId: local.brain_id,
				orgId: 'one',
				activeBrain: { id: local.id, label: 'Home' },
				role: 'viewer',
				config: { ownership: { owns: [], watches: [subject, 'Billing'] } }
			}) as unknown as BrainContext,
		{
			listBrains: async () => visible,
			readOwnership: async (b) => {
				reads.push(b.id);
				if (broken) throw new Error('private backend detail');
				return { owns: [{ subject: 'EXECUTED   AGREEMENTS', path }], watches: [] };
			}
		}
	);
	const { call, close } = await connect(server);
	const lookup = (args = {}) => call('validate', { focus: 'ownership', ...args });
	const report = await lookup();
	const subjects = report.sc.subjects as
		{ subject: string; status: string; owners: unknown[]; watchers: string[] }[] | undefined;
	const entry = subjects?.find((s) => s.subject === subject);
	check(
		'viewer finds exact source and a watch with no visible owner',
		entry?.status === 'declared' &&
			JSON.stringify(entry.owners) === JSON.stringify([{ brain: owner.id, path, exact: true }]) &&
			entry.watchers.includes(local.id) &&
			!!subjects?.some((s) => s.subject === 'Billing' && s.status === 'unclaimed'),
		report.text
	);
	check(
		'lookup reads only accessible siblings in the selected organization',
		reads.join() === owner.id && !JSON.stringify(report).includes(foreign.id),
		reads.join()
	);
	visible.push(rival);
	const dispute = await lookup({ subject: 'executed agreements' });
	check(
		'two declarations never silently choose a winner',
		dispute.text.includes('contested') &&
			dispute.text.includes(owner.id) &&
			dispute.text.includes(rival.id) &&
			!dispute.text.includes('Billing'),
		dispute.text
	);
	path = 'wiki/agreements/';
	visible = [local, owner];
	const folder = await lookup({ subject });
	check(
		'a folder owner comes back as list_pages arguments, never as an unreadable page',
		JSON.stringify((folder.sc.subjects as { owners: unknown[] }[])?.[0]?.owners) ===
			JSON.stringify([{ brain: owner.id, prefix: path }]) && folder.text.includes('list_pages'),
		folder.text
	);
	path = 'wiki/terms.md';
	visible = [local, foreign];
	const revoked = await lookup({ subject });
	check(
		'revocation removes both the handle and path',
		!revoked.isError &&
			!JSON.stringify(revoked).includes(owner.id) &&
			!JSON.stringify(revoked).includes(path),
		revoked.text
	);
	visible.push(owner);
	broken = true;
	const partial = await lookup({ subject });
	check(
		'a failed read gives incomplete coverage without leaking backend details',
		partial.sc.partial === true &&
			partial.text.includes('incomplete') &&
			!JSON.stringify(partial).includes('private backend detail'),
		partial.text
	);
	broken = false;
	visible = [
		local,
		...Array.from({ length: 9 }, (_, i) => ({
			...owner,
			id: 'contracts-' + (100000 + i),
			brain_id: 'source-' + i
		}))
	];
	reads.length = 0;
	const batch = await lookup({ subject });
	const next = batch.sc.next as Record<string, unknown>;
	check(
		'large lookups bound the fan-out and pin the next call to the selected brain',
		reads.length === 8 &&
			batch.sc.partial === true &&
			next?.brain === local.id &&
			next?.subject === subject,
		batch.text
	);
	if (next) {
		const end = await call('validate', next);
		check(
			'the last batch alone cannot establish a single owner',
			reads.length === 9 &&
				end.sc.partial === true &&
				!end.sc.next &&
				end.text.includes('incomplete') &&
				new Set(reads).size === 9,
			end.text
		);
	}
	await close();
}

{
	const { targets: t } = await searchTargets(ctxFor('acme/wiki', 'Acme'), undefined);
	check('with no wiring, a search reaches exactly the brain you are in', t.length === 1);
	check(
		'and it is labelled',
		t[0].handle === 'acme/wiki' && t[0].label === 'Acme',
		JSON.stringify(t)
	);
	check(
		'it searches the index under the brain_id, not the handle',
		t[0].key === 'brain-acme-wiki',
		JSON.stringify(t)
	);
}

{
	const deps = {
		listBrains: async () => [
			brain('northwind/wiki', 'Northwind'),
			brain('acme/wiki', 'Acme'),
			brain('personal/brain', 'Personal')
		]
	};
	const { targets: t, unlisted } = await searchTargets(ctxFor('acme/wiki', 'Acme'), deps);
	check(
		'fanning out reaches every accessible brain',
		t.length === 3 && !unlisted,
		JSON.stringify(t.map((x) => x.handle))
	);
	// The active brain's index is the one brought up to date, and it answers alone when the
	// others cannot be listed.
	check(
		'the active brain leads',
		t[0].handle === 'acme/wiki',
		JSON.stringify(t.map((x) => x.handle))
	);
	check(
		'and is not listed twice',
		t.filter((x) => x.handle === 'acme/wiki').length === 1,
		JSON.stringify(t.map((x) => x.handle))
	);
	check(
		'the others carry their index key, handle and display name',
		t.some(
			(x) =>
				x.key === 'brain-northwind-wiki' && x.handle === 'northwind/wiki' && x.label === 'Northwind'
		),
		JSON.stringify(t)
	);
}

{
	const deps = {
		listBrains: async () => [
			brain('northwind/wiki', 'Northwind'),
			brain('acme/sales', 'Sales'),
			brain('acme/wiki', 'Acme')
		]
	};
	const handles = async (orgId: string | undefined) =>
		(await searchTargets({ ...ctxFor('acme/wiki', 'Acme'), orgId }, deps, 'org')).targets
			.map((x) => x.handle)
			.join();
	check(
		"limited to the organization, another organization's brain is left out",
		(await handles('acme')) === 'acme/wiki,acme/sales',
		await handles('acme')
	);
	check(
		'with no organization known, the search stays in the brain you are in',
		(await handles(undefined)) === 'acme/wiki',
		await handles(undefined)
	);
}

{
	const { targets: t, unlisted } = await searchTargets(ctxFor('acme/wiki', 'Acme'), {
		listBrains: async () => {
			throw new Error('D1 unavailable');
		}
	});
	// A search that can still answer for the brain you are IN must not fail because the
	// wider set could not be resolved.
	check(
		'a broken brain list falls back to the active brain, and says so',
		unlisted && t.length === 1 && t[0].handle === 'acme/wiki'
	);
}

// ------------------------------------------------------------------- FTS5 ----
//
// searchIndexFts answers the same contract through SQLite FTS5. The whole phrase decides
// first, then BM25 (rare terms count for more, title weighted) raised by the share of the
// query's terms a page holds. Porter stemming lets a plural find a singular. node:sqlite
// ships FTS5, so this runs the real thing.

{
	const fts = [
		...Array.from({ length: 6 }, (_, i) => ({
			path: `wiki/updates/update-${i}.md`,
			title: `Update ${i}`,
			content: `# Update ${i}\nThe project moved forward this week.`
		})),
		{
			path: 'wiki/vendors/northwind.md',
			title: 'Shortlist',
			content: '# Shortlist\nNorthwind vendor shortlist.'
		},
		{
			path: 'wiki/vendors/both.md',
			title: 'Kickoff',
			content: `# Kickoff\n${'Long notes from the session. '.repeat(40)}\nProject kickoff with Northwind.`
		},
		{
			path: 'wiki/vendors/heavy.md',
			title: 'Heavy',
			content: '# Heavy\nNorthwind Northwind Northwind Northwind Northwind Northwind.'
		},
		{
			path: 'wiki/finance/referral.md',
			title: 'Referral',
			content:
				'---\ntype: policy\n---\n# Referral\n\nThe referral fee is 10 percent.\nPaid monthly.'
		},
		{ path: 'wiki/feedback.md', title: 'Feedback', content: 'Customer feedback log.' },
		{ path: 'wiki/a-notes.md', title: 'Notes', content: 'Quarterly budget review.' },
		{ path: 'wiki/z-q3.md', title: 'Budget', content: 'Quarterly budget review.' }
	];
	// The index database's schema, where the full-text table and its triggers live.
	const { db, sqlite } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	for (const p of fts) {
		sqlite
			.prepare(
				'INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)'
			)
			.run(BRAIN, p.path, p.title, 'sha-' + p.path, p.content);
	}

	const rare = await searchIndexFts(db, BRAIN, 'northwind project', undefined, 50);
	const order = [...new Set(rare.hits.map((h) => h.path))];
	check(
		'fts: a page holding every term ranks first',
		order[0] === 'wiki/vendors/both.md',
		JSON.stringify(order)
	);
	check(
		'fts: among pages holding one term, the rare term outranks the common one',
		order.indexOf('wiki/vendors/northwind.md') <
			order.findIndex((p) => p.startsWith('wiki/updates/')),
		JSON.stringify(order)
	);

	// Pages of filler words beside the one page about the subject: holding more of the
	// query's words does not beat holding the word that says what it is about.
	const { db: filler, sqlite: fillerSql } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	const add = (path: string, title: string, content: string) =>
		fillerSql
			.prepare(
				'INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)'
			)
			.run(BRAIN, path, title, 'sha-' + path, content);
	for (let i = 0; i < 30; i++)
		add(`wiki/log/entry-${i}.md`, `Entry ${i}`, 'The team changed the current plan this week.');
	add('wiki/marketplace.md', 'Marketplace', '# Marketplace\nThe marketplace opened to partners.');
	const subject = await searchIndexFts(
		filler,
		BRAIN,
		'current team plan marketplace',
		undefined,
		50
	);
	check(
		'fts: the page about the rare term beats pages holding more of the common ones',
		subject.hits[0]?.path === 'wiki/marketplace.md',
		JSON.stringify(subject.hits.slice(0, 3))
	);

	const long = 'team changed current plan week entry log wiki marketplace';
	const late = await searchIndexFts(filler, BRAIN, long, undefined, 50);
	check(
		'fts: a word past the sixth still counts',
		late.terms.includes('marketplace') && late.hits[0]?.path === 'wiki/marketplace.md',
		JSON.stringify([late.terms, late.hits[0]])
	);
	const many = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
	const capped = await searchIndexFts(filler, BRAIN, many, undefined, 50);
	check('fts: the terms of one search are bounded', capped.terms.length === 12);

	const sig = (path: string, over: Partial<FtsSignal>): FtsSignal => ({
		wholeWords: true,
		retired: false,
		path,
		title: null,
		covered: 1,
		phrase: false,
		bm25: -1,
		...over
	});
	const ranked = (terms: number, ...signals: FtsSignal[]) =>
		rankFtsPages(signals, terms)
			.map((s) => s.path)
			.join();
	check(
		'fts rank: at equal bm25 the page holding more of the terms leads',
		ranked(4, sig('a', { covered: 1 }), sig('b', { covered: 3 })) === 'b,a'
	);
	check(
		'fts rank: the share of terms raises a score, and does not decide alone',
		ranked(4, sig('a', { covered: 4, bm25: -1 }), sig('b', { covered: 1, bm25: -3 })) === 'b,a'
	);
	check(
		'fts rank: of two terms, a page holding both comes first whatever its bm25',
		ranked(2, sig('a', { covered: 1, bm25: -9 }), sig('b', { covered: 2 })) === 'b,a'
	);
	check(
		'fts rank: the whole phrase leads',
		ranked(4, sig('a', { covered: 4, bm25: -9 }), sig('b', { phrase: true })) === 'b,a'
	);
	check('fts rank: a full tie breaks on path', ranked(2, sig('b', {}), sig('a', {})) === 'a,b');

	const stem = await searchIndexFts(db, BRAIN, 'fees', undefined, 50);
	check(
		'fts: a plural query finds the singular, on the right line',
		stem.hits[0]?.path === 'wiki/finance/referral.md' &&
			stem.hits.some((h) => h.line === 6 && h.text === 'The referral fee is 10 percent.'),
		JSON.stringify(stem.hits)
	);

	// "north" is not the stem of "Northwind" and no page holds it as a word, so only the
	// prefix retry can find it.
	const partial = await searchIndexFts(db, BRAIN, 'north', undefined, 50);
	check(
		'fts: a search no page matches as words matches as the starts of words',
		partial.hits.some((h) => h.path === 'wiki/vendors/northwind.md'),
		JSON.stringify(partial.hits)
	);
	const whole = await searchIndexFts(db, BRAIN, 'fee', undefined, 50);
	check(
		'fts: a term some page holds as a word is not widened to a prefix',
		whole.hits.length > 0 && whole.hits.every((h) => h.path === 'wiki/finance/referral.md'),
		JSON.stringify(whole.hits)
	);

	const titled = await searchIndexFts(db, BRAIN, 'budget', undefined, 50);
	check(
		'fts: a title match counts, breaking a tie that path order would break the other way',
		titled.hits[0]?.path === 'wiki/z-q3.md',
		JSON.stringify(titled.hits)
	);

	const scoped = await searchIndexFts(db, BRAIN, 'northwind', 'wiki/vendors/both', 50);
	check(
		'fts: a prefix restricts to a subtree',
		scoped.hits.length > 0 && scoped.hits.every((h) => h.path.startsWith('wiki/vendors/both')),
		JSON.stringify(scoped.hits)
	);

	let threw = false;
	try {
		await searchIndexFts(db, BRAIN, 'NEAR( "budget 50% AND OR *', undefined, 50);
	} catch {
		threw = true;
	}
	check('fts: query text is never read as FTS5 syntax', !threw);

	check(
		'fts: highlight lines strip the markers and keep line numbers',
		JSON.stringify(
			linesFromHighlight(
				`a\n${HL_OPEN}x${HL_CLOSE} and ${HL_OPEN}y${HL_CLOSE}\nb ${HL_OPEN}x${HL_CLOSE}`
			)
		) ===
			JSON.stringify([
				{ line: 2, text: 'x and y', matched: 2 },
				{ line: 3, text: 'b x', matched: 1 }
			])
	);
	const lit = (w: string) => HL_OPEN + w + HL_CLOSE;
	const keyed = linesFromHighlight(
		[
			'---',
			`${lit('sources')}:`,
			`  - ${lit('partner')} call`,
			`${lit('source')}: a ${lit('source')} system`,
			`${lit('lead')}_${lit('source')}: referral`,
			'---',
			`${lit('source')}: the ${lit('partner')}`
		].join('\n')
	);
	check(
		'fts: a frontmatter key with no value is not a matching line, and one with a value is',
		keyed.map((l) => `${l.line}:${l.matched}`).join() === '5:2,7:2,3:1,4:1' &&
			keyed[3].text === 'source: a source system',
		JSON.stringify(keyed)
	);
	const { db: fields, sqlite: fieldsSql } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	fieldsSql
		.prepare(
			'INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)'
		)
		.run(
			BRAIN,
			'wiki/northwind.md',
			'Northwind',
			'sha',
			'---\ntype: account\nowner: Dana\n---\n# Northwind\n' + 'Northwind buys widgets.\n'.repeat(20)
		);
	{
		const add = (path: string, content: string, status?: string) => {
			sqlite
				.prepare(
					'INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES (?, ?, ?, ?, ?)'
				)
				.run('retired', path, path, path, content);
			if (status)
				sqlite
					.prepare(
						"INSERT INTO brain_page_fields (brain_id, path, key, value) VALUES ('retired', ?, 'status', ?)"
					)
					.run(path, status);
		};
		add('a-old.md', 'zebra template steps', 'deprecated');
		add('b-older.md', 'zebra template steps', 'Archived');
		add('c-now.md', 'zebra template steps', 'stable');
		add('d-weak.md', `template ${'filler '.repeat(300)}`);
		const r = await searchIndexFts(db, 'retired', 'zebra template', undefined, 50);
		check(
			'deprecated and archived pages rank after an equal current page, marked',
			r.hits[0].path === 'c-now.md' &&
				!r.hits[0].retired &&
				r.hits
					.filter((h) => h.retired)
					.map((h) => h.path)
					.sort()
					.join() === 'a-old.md,b-older.md',
			JSON.stringify(r.hits)
		);
		const word = await searchIndexFts(db, 'retired', 'zebra', undefined, 50);
		check('on a single word too', word.hits[0]?.path === 'c-now.md', JSON.stringify(word.hits));
		const only = await searchIndexFts(db, 'retired', 'zebra steps template', 'a-', 50);
		check('and stay findable when nothing current answers', only.hits[0]?.path === 'a-old.md');
	}
	const owner = await searchIndexFts(fields, BRAIN, 'northwind owner', undefined, 50);
	check(
		'fts: a search naming a frontmatter field shows its value, on a page with many other matches',
		owner.hits.some((h) => h.text === 'owner: Dana'),
		JSON.stringify(owner.hits)
	);
	check(
		'fts: a page with no frontmatter keeps every line, and so does an unclosed block',
		linesFromHighlight(`${lit('source')}: x`).length === 1 &&
			linesFromHighlight(`---\n${lit('source')}: x`).length === 1
	);
}

// ------------------------------------------------------------ the search log ----
//
// timedSearch returns the engine's result and logs a line that names no query, path
// or brain.
{
	const result: SearchResult = {
		hits: [{ path: 'wiki/secret.md', line: 1, text: 'secret text' }],
		ranked: [],
		terms: ['alpha', 'beta'],
		pagesMatched: 1,
		pagesShown: 1,
		linesElided: 0,
		budgetHit: false
	};
	const lines: SearchLog[] = [];
	let clock = 0;
	const got = await timedSearch(
		async () => {
			clock += 42;
			return result;
		},
		(l) => void lines.push(l),
		() => clock
	);
	check("log: the result is the engine's", got === result);
	check(
		'log: one line with the term count, pages matched and time taken',
		lines.length === 1 && lines[0].terms === 2 && lines[0].pages === 1 && lines[0].ms === 42,
		JSON.stringify(lines)
	);
	check(
		'log: the line carries no query term, path or line text',
		!/alpha|beta|\.md|secret/.test(JSON.stringify(lines)),
		JSON.stringify(lines)
	);
	check(
		'log: a log that throws does not cost the answer',
		(await timedSearch(
			async () => result,
			() => {
				throw new Error('log sink down');
			}
		)) === result
	);
	let threw = false;
	try {
		await timedSearch(
			async () => {
				throw new Error('index unavailable');
			},
			(l) => void lines.push(l)
		);
	} catch {
		threw = true;
	}
	check('log: a failing search reaches the caller', threw);

	// The wiring: a deployment's index is its INDEX_DB, searched by FTS5. "fees" finds
	// "fee" only by stemming.
	const { db: own, sqlite: ownSql } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	ownSql
		.prepare(
			"INSERT INTO brain_pages (brain_id, path, title, blob_sha, content) VALUES ('b', 'wiki/fee.md', 'Fee', 's', 'The fee is ten.')"
		)
		.run();
	const realLog = console.log;
	console.log = () => {};
	let answered: SearchResult;
	let symbols: SearchResult;
	try {
		answered = await indexFor({ INDEX_DB: own })('b').search('fees', undefined, 50);
		symbols = await indexFor({ INDEX_DB: own })('b').search('%% __', undefined, 50);
	} finally {
		console.log = realLog;
	}
	check(
		"wiring: a brain's index answers from FTS5 in INDEX_DB",
		answered.hits[0]?.path === 'wiki/fee.md',
		JSON.stringify(answered.hits)
	);
	check('wiring: a query of symbols alone finds nothing', symbols.hits.length === 0);
}

// ---------- validate, scope "org": one list of what is open ----------
{
	const { db: platform } = localD1();
	const { db: index } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	const make = (name: string, org: string, id: string) => ({
		...brain('org/' + name, name),
		org_id: org,
		id: `${name}-${id}`,
		handle: id
	});
	const home = make('sales', 'one', '111111');
	const owner = make('legal', 'one', '222222');
	const closed = make('board', 'one', '333333');
	const foreign = make('elsewhere', 'two', '444444');
	const stores = new Map<string, ReturnType<typeof sqlBrainStore>>();
	const loc = { owner: 'org', repo: 'x' };
	const rates = 'wiki/rates.md';
	const versions = new Map<string, string>();
	for (const b of [home, owner, closed, foreign]) {
		const store = sqlBrainStore(sqlFiles(sqliteDatabase()));
		stores.set(b.brain_id, store);
		const { versions: written } = await store.write(loc, {
			message: 'Seed',
			writes: [
				{ path: rates, content: `---\ntype: Rate\n---\n\n# Rates\n\n${b.id} rate.\n` },
				{
					path: `wiki/${b.id}-plan.md`,
					content: `---\ntype: Commitment\n${b === home ? 'owner: Dana\n' : ''}check_at: 2026-01-05\nexpected: Signed\n---\n\n# Plan\n\nSee [rates](rates.md) and [gone](gone.md).\n`
				}
			]
		});
		versions.set(b.brain_id, written[rates]!);
	}
	const between = (
		here: AccessibleBrain,
		there: AccessibleBrain,
		key: string,
		linkedKey: string
	): QueueFinding => ({
		key,
		kind: 'conflict',
		paths: [rates],
		headline: `The day rate differs (seen from ${here.id}).`,
		evidence: [`${there.id} says otherwise`],
		proposal: null,
		scores: null,
		pageShas: { [rates]: versions.get(here.brain_id)! },
		other: { brainId: there.brain_id, path: rates, sha: versions.get(there.brain_id)! },
		linkedKey,
		runId: 'r1',
		clusterId: null,
		authorUserId: null
	});
	await upsertFindings(platform, home.brain_id, [
		between(home, owner, 'conflict:from-sales', 'conflict:from-legal'),
		between(home, closed, 'conflict:with-board', 'conflict:from-board')
	]);
	await upsertFindings(platform, owner.brain_id, [
		between(owner, home, 'conflict:from-legal', 'conflict:from-sales')
	]);

	let visible: AccessibleBrain[] = [home, owner, foreign];
	let listing = true;
	let signedIn = true;
	const broken = new Set<string>();
	const declared = new Map<string, OwnershipState>();
	const opened: string[] = [];
	const ownershipOf = (b: AccessibleBrain) => declared.get(b.brain_id) ?? { owns: [], watches: [] };
	const server = new McpServer({ name: 'org-list-test', version: '1' });
	registerLibrarianTools(
		server,
		async (opts?: TenantOpts) => {
			const b = chooseBrain(visible, {
				brain: opts?.brain,
				exact: opts?.exact,
				activeBrainId: home.id
			});
			opened.push(b.id);
			if (broken.has(b.id)) throw new Error('private backend detail');
			return {
				store: stores.get(b.brain_id)!,
				locator: loc,
				config: { ...DEFAULT_BRAIN_CONFIG, ownership: ownershipOf(b) },
				db: platform,
				brainId: b.brain_id,
				...indexRefs(d1Index(index), b.brain_id),
				orgId: b.org_id,
				orgRole: 'editor',
				role: 'editor',
				author: signedIn ? { name: 'Dana Reyes', email: 'dana@example.com' } : undefined,
				activeBrain: { id: b.id, label: b.name }
			} as unknown as BrainContext;
		},
		{
			listBrains: async () => {
				if (!listing) throw new Error('down');
				return visible;
			},
			readOwnership: async (b) => ownershipOf(b)
		}
	);
	const { call, close } = await connect(server);
	type Item = { brain: string; key?: string; otherBrain?: string; owner?: string };
	const itemsOf = (r: { sc: Record<string, unknown> }) => (r.sc.items ?? []) as Item[];
	// The first read of a brain indexes it, and a conflict is current only once both are.
	await call('validate', { scope: 'org' });
	opened.length = 0;

	const list = await call('validate', { scope: 'org' });
	const items = itemsOf(list);
	check(
		'org list: one call lists what is open in every brain of the organization',
		items
			.filter((i) => i.key?.startsWith('prediction-due:'))
			.map((i) => i.brain)
			.sort()
			.join() === [owner.id, home.id].sort().join(),
		list.text
	);
	check(
		'org list: a brain in another organization is neither opened nor named',
		!opened.includes(foreign.id) && !JSON.stringify(list).includes(foreign.id),
		opened.join()
	);
	check(
		'org list: a brain of the organization the caller cannot open is not named, nor a finding with it',
		!JSON.stringify(list).includes('board'),
		list.text
	);
	const conflicts = items.filter((i) => i.key?.startsWith('conflict:'));
	check(
		'org list: a conflict in both queues is one item, after the dated work, naming the other brain and no owner',
		conflicts.length === 1 &&
			items.at(-1) === conflicts[0] &&
			conflicts[0].brain === home.id &&
			conflicts[0].otherBrain === owner.id &&
			conflicts[0].owner === undefined,
		list.text
	);
	check(
		'org list: tidying and broken links are counted per brain, not listed',
		items.every((i) => (i as { kind?: string }).kind !== 'structure') &&
			(list.sc.brains as { broken: number }[]).every((b) => b.broken === 1) &&
			list.text.includes(`- ${owner.id}: `),
		list.text
	);

	declared.set(home.brain_id, { owns: [{ subject: 'Day rates', path: rates }], watches: [] });
	const judged = itemsOf(await call('validate', { scope: 'org', kind: 'conflict' }));
	check(
		'org list: ownership puts the item in the brain holding the copy to fix, and names the owner',
		judged.length === 1 &&
			judged[0].brain === owner.id &&
			judged[0].key === 'conflict:from-legal' &&
			judged[0].owner === home.id,
		JSON.stringify(judged)
	);
	declared.clear();

	// Following Next reaches every item once, and each expands in its own brain.
	const seen: string[] = [];
	let page = await call('validate', { scope: 'org', limit: 1 });
	for (let n = 0; n < 10; n++) {
		seen.push(...itemsOf(page).map((i) => `${i.brain} ${i.key}`));
		const next = page.text.match(/^Next: (.+)$/m)?.[1];
		if (!next) break;
		page = await call('validate', JSON.parse(next));
	}
	check(
		'org list: its Next arguments reach every item exactly once',
		seen.join() === items.map((i) => `${i.brain} ${i.key}`).join() && items.length === 3,
		seen.join('\n')
	);
	const due = items.find((i) => i.brain === owner.id)!;
	const detail = await call('validate', { focus: 'inbox', brain: due.brain, finding: due.key });
	check(
		'org list: an item expands with its brain and key',
		!detail.isError && detail.sc.key === due.key,
		detail.text
	);

	const mine = await call('validate', { scope: 'org', owner: 'me' });
	const named = await call('validate', { scope: 'org', owner: 'Nobody' });
	signedIn = false;
	const unknown = await call('validate', { scope: 'org', owner: 'me' });
	signedIn = true;
	check(
		'org list: "me" is the signed-in person, and refused when nobody is',
		itemsOf(mine).length === 1 &&
			itemsOf(mine)[0].brain === home.id &&
			itemsOf(named).length === 0 &&
			!!unknown.isError,
		mine.text
	);

	broken.add(owner.id);
	const part = await call('validate', { scope: 'org' });
	check(
		'org list: a brain that fails is named as missing, and the rest still answer',
		!part.isError &&
			JSON.stringify(part.sc.unread) === JSON.stringify([owner.id]) &&
			part.text.includes('incomplete') &&
			!part.text.includes('private backend detail') &&
			itemsOf(part).some((i) => i.brain === home.id),
		part.text
	);
	broken.clear();
	listing = false;
	const alone = await call('validate', { scope: 'org' });
	check(
		'org list: when the brains cannot be listed, it says the list is incomplete',
		alone.sc.unlisted === true && alone.text.includes('could not be listed'),
		alone.text
	);
	listing = true;
	visible = [home, foreign];
	const revoked = await call('validate', { scope: 'org' });
	check(
		'org list: once access to a brain is gone, it and the conflict with it are gone',
		!JSON.stringify(revoked).includes('legal'),
		revoked.text
	);

	const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
	await stores.get(home.brain_id)!.write(loc, {
		message: 'Look ahead',
		writes: [
			{
				path: 'wiki/later.md',
				content: `---\ntype: Commitment\ncheck_at: ${inDays(200)}\nexpected: Renewed\n---\n\n# Later\n`
			}
		]
	});
	const inbox = (args: Record<string, unknown>) =>
		call('validate', { focus: 'inbox', brain: home.id, ...args });
	const near = await inbox({});
	const far = await inbox({ days: 250 });
	const later = `follow-up:wiki/later.md@${inDays(200)}#check_at`;
	check(
		'inbox: days sets how far ahead dates are listed',
		!near.text.includes('later.md') && far.text.includes('later.md'),
		far.text
	);
	const ahead = await inbox({ finding: later });
	check(
		'inbox: an item past the default window still opens by its key',
		!ahead.isError && ahead.sc.key === later,
		ahead.text
	);
	const own = await inbox({ owner: 'me', days: 250 });
	signedIn = false;
	const nobody = await inbox({ owner: 'me' });
	signedIn = true;
	check(
		'inbox: "me" lists the signed-in person\'s items, and is refused when nobody is signed in',
		itemsOf(own).length === 1 && !!nobody.isError && /who is asking/.test(nobody.text),
		own.text + nobody.text
	);

	for (const args of [
		{ focus: 'due' },
		{ focus: 'ownership' },
		{ finding: 'conflict:from-sales' },
		{ after: 'x' }
	])
		check(
			`org list: refuses ${JSON.stringify(args)}`,
			(await call('validate', { scope: 'org', ...args })).isError === true
		);
	await close();
}

done();
