// Golden test for the link graph: how a [[wikilink]] finds its page, what validate
// says about the ones that find nothing, what a markdown link means
// (classifyMdLink), attachments as file edges, and backlinksTo. Pure: D1 is shimmed
// over node:sqlite, GitHub is scripts/fake-github.ts, no network.
//
//   pnpm test:links
//
// Why this file exists (issue #12): the lookup table was keyed by a page's RAW
// filename and queried with the SLUGIFIED link text, so a page whose filename was
// not already slug-shaped could only ever be found through the title lane. On a
// brain of dated meeting notes and Title Case filenames that meant ~100 links
// reported broken whose targets `list_pages` and `read_page` returned happily.
// Every case below is a form a human writes by hand and expects to work.

import {
	backlinksTo,
	d1Index,
	ensureFresh,
	loadResolvedGraph,
	type BrokenLink,
	type ResolvedGraph
} from '../src/lib/brain-index.ts';
import { githubStore } from '../src/lib/brain-store-github.ts';
import { localD1, INDEX_MIGRATIONS_DIR } from '../src/local/d1-sqlite.ts';
import { DEFAULT_BRAIN_CONFIG, type BrainConfig } from '../src/lib/brain-policy.ts';
import {
	extractLinks,
	rebaseMdLinks,
	relativeHref,
	resolveRelative,
	rewriteMdLinks,
	rewriteWikiLinks,
	wikilinkKey
} from '../src/lib/wiki.ts';
import { classifyMdLink } from '../src/lib/links.ts';
import {
	brainLinksIn,
	checkBrainLinks,
	parseBrainLink,
	uncheckedLinksNote
} from '../src/lib/brain-links.ts';
import { webPathFor } from '../src/lib/web-app.ts';
import { brokenLinkReport } from '../src/lib/advisories.ts';

import { checker } from './check.ts';
import { fakeGithub, type FakePage } from './fake-github.ts';

const { check, done } = checker('link checks');

// ---- D1 over node:sqlite (real migrations) + a fake GitHub behind githubStore ----

let { db } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
const gh = fakeGithub();
const store = githubStore(gh.octokit);
const repo = { owner: 'example-org', repo: 'brain' };
const brainId = 'example-org/brain';
const config: BrainConfig = { ...DEFAULT_BRAIN_CONFIG };

async function indexAndResolve(pages: FakePage[]): Promise<ResolvedGraph> {
	({ db } = localD1(':memory:', INDEX_MIGRATIONS_DIR));
	gh.pages = pages;
	gh.head = `commit-${pages.length}`;
	await ensureFresh(db, store, repo, brainId, config);
	return loadResolvedGraph(db, brainId, config);
}

const page = (path: string, content: string): FakePage => ({
	path,
	sha: `sha-${path}`,
	content
});

// A brain shaped like the one in the report: dated notes, Title Case filenames,
// a project folder with a folder note and leaf pages.
const BRAIN: FakePage[] = [
	page(
		'wiki/Meetings/2026-06-26 Weekly Sync.md',
		['---', 'type: Meeting', '---', '', 'Notes from the sync.', '', '## Decisions', ''].join('\n')
	),
	page(
		'wiki/Meetings/2026-07-03 Weekly Sync.md',
		[
			'---',
			'type: Meeting',
			'---',
			'',
			'Follow-up to [[2026-06-26 Weekly Sync]] — same folder, same shape.',
			''
		].join('\n')
	),
	page('wiki/People/Jane Doe.md', ['---', 'type: Person', '---', '', '# Jane Doe', ''].join('\n')),
	page(
		'wiki/Projects/Atlas/index.md',
		['---', 'type: Project', '---', '', 'Atlas is a project.', ''].join('\n')
	),
	page(
		'wiki/Projects/Atlas/Architecture.md',
		['---', 'type: Note', '---', '', '# Atlas Architecture', '', 'How Atlas is built.', ''].join(
			'\n'
		)
	),
	page(
		'wiki/Todos/2026-Q3.md',
		['---', 'type: Todo', 'status: draft', '---', '', '- [ ] something', ''].join('\n')
	),
	page(
		'wiki/index.md',
		[
			'Everything links from here:',
			'',
			'- [[2026-06-26 Weekly Sync]] — a dated note by filename',
			'- [[Jane Doe]] — by title',
			'- [[jane doe]] — by title, wrong case',
			'- [[Atlas]] — a folder note by its folder name',
			'- [[Architecture]] — a leaf page by filename, titled differently',
			'- [[2026-Q3]] — a dated todo',
			'- [[Meetings/2026-06-26 Weekly Sync]] — path form',
			'- [[2026-06-26 Weekly Sync#Decisions]] — with a heading anchor',
			'- [[Jane Doe|Jane]] — with an alias',
			'- [[Atlas Architecture]] — by its H1 title',
			'- [[Nowhere At All]] — genuinely missing',
			''
		].join('\n')
	),
	// The permanent-noise case: a conventions page whose [[…]] are illustrative
	// syntax, not links. In code they are code, and nothing should report them.
	page(
		'wiki/Conventions.md',
		[
			'Link to a person with `[[Name]]`, and to a project with `[[Project]]`.',
			'',
			'```markdown',
			'# Daily note',
			'',
			'See [[daily note]] and [[wiki-links]].',
			'[a broken md link](./nowhere-in-a-fence.md)',
			'```',
			'',
			'Real link: [[Jane Doe]].',
			''
		].join('\n')
	)
];

console.log('\nLink resolution — how a [[wikilink]] finds its page\n');

// ---------------------------------------------------------------- resolution
{
	const graph = await indexAndResolve(BRAIN);
	const from = 'wiki/index.md';
	const brokenFrom = (source: string) => graph.broken.filter((b) => b.source === source);
	const brokenTargets = new Set(graph.broken.map((b) => b.rawTarget));

	const resolves = (label: string, path: string) =>
		check(
			label,
			graph.edges.some((e) => e.source === from && e.target === path),
			`edges from index.md: ${graph.edges
				.filter((e) => e.source === from)
				.map((e) => e.target)
				.join(', ')}`
		);

	// The reported bug: filenames that are not already slug-shaped.
	resolves('dated filename with spaces resolves', 'wiki/Meetings/2026-06-26 Weekly Sync.md');
	resolves('dated filename in another folder resolves', 'wiki/Todos/2026-Q3.md');
	resolves(
		'a single-word filename that differs from the page title resolves',
		'wiki/Projects/Atlas/Architecture.md'
	);
	// The forms that already worked — regression guards.
	resolves('title match still resolves', 'wiki/People/Jane Doe.md');
	resolves('folder note by folder name still resolves', 'wiki/Projects/Atlas/index.md');

	check('wrong case resolves', !brokenTargets.has('jane doe'), [...brokenTargets].join(' | '));
	check(
		'path form resolves',
		!brokenTargets.has('Meetings/2026-06-26 Weekly Sync'),
		[...brokenTargets].join(' | ')
	);
	check(
		'heading anchor is ignored when resolving',
		!brokenTargets.has('2026-06-26 Weekly Sync#Decisions'),
		[...brokenTargets].join(' | ')
	);
	check(
		'H1-derived title resolves',
		!brokenTargets.has('Atlas Architecture'),
		[...brokenTargets].join(' | ')
	);
	check(
		'same-folder link resolves',
		brokenFrom('wiki/Meetings/2026-07-03 Weekly Sync.md').length === 0,
		JSON.stringify(brokenFrom('wiki/Meetings/2026-07-03 Weekly Sync.md'))
	);

	// A missing page is still reported — the fix must not resolve everything.
	check(
		'a genuinely missing target is still broken',
		brokenTargets.has('Nowhere At All'),
		[...brokenTargets].join(' | ')
	);

	// Illustrative syntax inside code is not a link.
	check(
		'wikilinks inside inline code are not links',
		!brokenTargets.has('Name') && !brokenTargets.has('Project'),
		[...brokenTargets].join(' | ')
	);
	check(
		'wikilinks inside a fenced block are not links',
		!brokenTargets.has('daily note') && !brokenTargets.has('wiki-links'),
		[...brokenTargets].join(' | ')
	);
	check(
		'md links inside a fenced block are not links',
		!graph.broken.some((b) => b.rawTarget.includes('nowhere-in-a-fence')),
		JSON.stringify(graph.broken)
	);
	check(
		'a real link on a page that also shows syntax still counts',
		graph.edges.some(
			(e) => e.source === 'wiki/Conventions.md' && e.target === 'wiki/People/Jane Doe.md'
		),
		JSON.stringify(graph.edges.filter((e) => e.source === 'wiki/Conventions.md'))
	);
}

// ---------------------------------------------------------------- keys
{
	check(
		'key: spaces and hyphens are the same key',
		wikilinkKey('2026-06-26 Weekly Sync') === wikilinkKey('2026 06 26 weekly sync')
	);
	check('key: case-insensitive', wikilinkKey('Jane Doe') === wikilinkKey('jane doe'));
	check(
		'key: path segments survive',
		wikilinkKey('Meetings/Weekly Sync') === 'meetings/weekly-sync'
	);
	check('key: empty stays empty', wikilinkKey('   ') === '');
}

// ---------------------------------------------------------------- extraction
{
	const links = extractLinks(
		['A [[Real Page]] and `[[Not A Page]]`.', '', '~~~', '[[Also Not]]', '~~~', ''].join('\n')
	);
	check(
		'extractLinks skips code',
		links.length === 1 && links[0].target === 'Real Page',
		JSON.stringify(links)
	);
	const nested = extractLinks('```\n`[[A]]`\n```\ntail [[B]]');
	check(
		'extractLinks: fence wins over inline code',
		nested.length === 1 && nested[0].target === 'B',
		JSON.stringify(nested)
	);
}

// ---------------------------------------------------------------- OKF v0.3 link forms
{
	const targets = (md: string) =>
		extractLinks(md)
			.map((l) => l.target)
			.join(' | ');
	const FORMS: [name: string, md: string, want: string][] = [
		['inline', '[a](b.md)', 'b.md'],
		['inline with a title', '[a](b.md "B")', 'b.md'],
		['angle brackets', '[a](<my page.md>)', 'my page.md'],
		['reference definition', 'See [the page][p].\n\n[p]: ../b.md "B"', '../b.md'],
		['a footnote is not a definition', 'Claim.[^p]\n\n[^p]: handbook.md', ''],
		['prose after a label is not a definition', '[Note]: see the handbook', ''],
		['superseded_by', '---\nsuperseded_by: /wiki/new.md\n---\n\nOld.', '/wiki/new.md'],
		['superseded_by as a wikilink', '---\nsuperseded_by: "[[New]]"\n---\n\nOld.', 'New'],
		['any scheme is external', '[a](tel:123) [b](ftp://x/y.md) [c](//cdn/x.md)', '']
	];
	for (const [name, md, want] of FORMS) check(`form: ${name}`, targets(md) === want, targets(md));

	check(
		'resolve: percent-escapes',
		resolveRelative('wiki/a.md', 'my%20page.md') === 'wiki/my page.md'
	);
	check('resolve: a bare % is kept', resolveRelative('wiki/a.md', '100%.md') === 'wiki/100%.md');
	for (const path of ['wiki/my page (1).md', 'wiki/100%.md', 'wiki/a#b.md', 'wiki/é.md']) {
		const href = relativeHref('wiki/sub/x.md', path);
		check(`href: ${path} round-trips`, resolveRelative('wiki/sub/x.md', href) === path, href);
		check(`href: ${path} is one destination`, targets(`[x](${href})`) === href, href);
	}

	const page = [
		'---',
		'type: Metric',
		'superseded_by: new.md # moved',
		'---',
		'',
		'[old.md](old.md) [r][r] [s](</wiki/old.md#part>) [t](other.md)',
		'',
		'[r]: old.md "Old"'
	].join('\n');
	const moved = rewriteMdLinks(page, 'wiki/a.md', 'wiki/old.md', 'wiki/x/new home.md');
	check(
		'rewrite: every form, the label untouched, a root link kept root-relative',
		moved.changed === 3 &&
			moved.body.includes(
				'[old.md](x/new%20home.md) [r][r] [s](/wiki/x/new%20home.md#part) [t](other.md)'
			) &&
			moved.body.endsWith('[r]: x/new%20home.md "Old"'),
		moved.body
	);
	const field = rewriteMdLinks(page, 'wiki/a.md', 'wiki/new.md', 'wiki/x/newer.md');
	check(
		'rewrite: superseded_by follows its page',
		field.changed === 1 && field.body.includes('\nsuperseded_by: x/newer.md # moved\n'),
		field.body
	);
	const rebased = rebaseMdLinks(page, 'wiki/a.md', 'wiki/deep/a.md');
	check(
		'rebase: relative forms move, a root link does not',
		rebased.includes('superseded_by: ../new.md # moved') &&
			rebased.includes('[old.md](../old.md)') &&
			rebased.includes('(</wiki/old.md#part>)') &&
			rebased.endsWith('[r]: ../old.md "Old"'),
		rebased
	);
}

// ---------------------------------------------------------------- rewriting
{
	const body = 'See [[Weekly Sync]], [[weekly-sync|the sync]] and [[Weekly Sync#Notes]].';
	const out = rewriteWikiLinks(body, 'Weekly Sync', 'Sync Notes');
	check('rewrite: all spellings repointed', out.changed === 3, JSON.stringify(out));
	check('rewrite: alias preserved', out.body.includes('[[Sync Notes|the sync]]'), out.body);
	check('rewrite: anchor preserved', out.body.includes('[[Sync Notes#Notes]]'), out.body);
	const dollar = rewriteWikiLinks('[[A]]', 'A', 'B $& C');
	check('rewrite: $& in the new title is literal', dollar.body === '[[B $& C]]', dollar.body);
	const untouched = rewriteWikiLinks('[[Other]]', 'A', 'B');
	check(
		'rewrite: unrelated links untouched',
		untouched.changed === 0 && untouched.body === '[[Other]]'
	);
}

// ---------------------------------------------------------------- the report
{
	const pages = [
		{ path: 'wiki/People/Jane Doe.md', title: 'Jane Doe' },
		{ path: 'wiki/Meetings/2026-06-26 Weekly Sync.md', title: '2026 06 26 Weekly Sync' }
	];
	const broken: BrokenLink[] = [
		{ source: 'wiki/a.md', rawTarget: '../gone.md', kind: 'md', target: 'wiki/gone.md' },
		{ source: 'wiki/a.md', rawTarget: 'Jane Doe Jr', kind: 'wiki' },
		{ source: 'wiki/b.md', rawTarget: 'Project', kind: 'wiki' },
		{ source: 'wiki/c.md', rawTarget: 'Project', kind: 'wiki' }
	];
	const report = brokenLinkReport(broken, pages).join('\n');
	check(
		'report: markdown links get their own section',
		/markdown link\(s\) point at a file that isn't there/.test(report),
		report
	);
	check(
		'report: wikilinks get their own section',
		/wikilink\(s\) match no page/.test(report),
		report
	);
	check(
		'report: a repeated wikilink is one line naming both pages',
		/\[\[Project\]\][^\n]*wiki\/b\.md[^\n]*wiki\/c\.md/.test(report),
		report
	);
	check(
		'report: a near miss suggests the page it probably meant',
		/Jane Doe Jr[^\n]*Jane Doe/.test(report),
		report
	);
	check('report: nothing broken produces nothing', brokenLinkReport([], pages).length === 0);
}

// ---- what a MARKDOWN link means, as a pure rule ----
//
// classifyMdLink is the single authority: the content index calls it per stored
// link and the dev harness calls it while scanning fixtures, so a disagreement
// here is a preview that manufactures bugs prod does not have. It was only ever
// covered THROUGH loadResolvedGraph, which cannot reach the cases D1 never stores
// (an external href, an unresolvable target) — so the rule gets its own checks.
{
	console.log('\nmarkdown link classification');
	const cfg = DEFAULT_BRAIN_CONFIG;
	const src = 'wiki/vendors/acme.md';
	const known = (p: string) => p === 'wiki/index.md';
	const kindOf = (href: string) => classifyMdLink(src, href, cfg, known).kind;

	check('a link to a known page is an edge', kindOf('../index.md') === 'page');
	check('a link to a missing page is broken', kindOf('./nope.md') === 'broken');
	check('an image is a file reference', kindOf('./assets/logo.png') === 'file');
	// The widening: the app cannot preview a .csv, but the brain can still lose it.
	check('so is a non-media content file', kindOf('./data/pricing.csv') === 'file');
	check('source material is ignored, never broken', kindOf('../../raw/notes.md') === 'ignore');

	// Extraction already drops http/mailto/#, so these only arrive via a caller that
	// does its own scanning — which is exactly what the harness is. tel: and data:
	// are NOT filtered upstream, so this is the only thing standing between a
	// `data:` URI and resolveRelative.
	for (const href of ['https://example.com/a.md', 'mailto:a@example.com', '#section']) {
		check(`external href is ignored: ${href}`, kindOf(href) === 'ignore');
	}
	check('a tel: link is ignored', kindOf('tel:+15550100') === 'ignore');
	check('a data: URI is ignored', kindOf('data:text/plain;base64,AAAA') === 'ignore');

	// A hidden file is not content anyone links to on purpose, and treating
	// `.gitkeep` as a reference would make every scaffolded folder look load-bearing.
	check('a dotfile is not a file reference', kindOf('./.gitkeep') === 'ignore');

	// Issue #316: a link that climbs above the brain root reaches nothing in any viewer,
	// so it is broken, wherever it would land if the climb were clamped at the root.
	const outside = classifyMdLink(src, '../../../other-brain/decisions/x.md', cfg, known);
	check(
		'a link that leaves the brain is broken',
		outside.kind === 'broken',
		JSON.stringify(outside)
	);
	check('and says it leaves the brain', outside.outside === true, JSON.stringify(outside));
	check(
		'climbing above the root from a top-level page is broken too',
		classifyMdLink('index.md', '../wiki/index.md', cfg, known).kind === 'broken'
	);
	check('a rooted link that climbs out is broken', kindOf('/../wiki/index.md') === 'broken');
	check(
		'a link that climbs to the root and back down still resolves',
		kindOf('../../wiki/index.md') === 'page'
	);
	check(
		'a non-page file outside the brain is broken as well',
		kindOf('../../../other-brain/logo.png') === 'broken'
	);
}

// ---- links that leave the brain, through the index and validate (#316) ----
{
	console.log('\nlinks that leave the brain');
	const g = await indexAndResolve([
		page(
			'wiki/decisions/terms.md',
			'# Terms\n\nSee the [ownership structure](../../../brain-b/decisions/ownership.md).'
		),
		page('wiki/index.md', '# Index')
	]);
	const escaped = g.broken.filter((b) => b.outside);
	check(
		'validate counts a link out of the brain as broken',
		escaped.length === 1 && escaped[0].source === 'wiki/decisions/terms.md',
		JSON.stringify(g.broken)
	);
	const report = brokenLinkReport(g.broken, g.pages).join('\n');
	check(
		'the report says the link leaves the brain, not which page is missing',
		report.includes('../../../brain-b/decisions/ownership.md') &&
			report.includes('outside this brain') &&
			!report.includes('no page at'),
		report
	);
}

// ---- attachments in the link graph ----
//
// An image or other non-page file a page links to is a FILE edge: kept out of the
// page edge list, never reported broken, and found by backlinksTo, which is the call
// move_page and delete_page make before repointing or removing it.
//
// The .png is never added to the tree: the index has no inventory of assets, so the
// file edge comes from the link alone.
{
	console.log('\nattachments in the link graph');
	const g = await indexAndResolve([
		page(
			'wiki/vendors/acme.md',
			[
				'# Acme',
				'',
				'![The logo](./assets/logo.png)',
				'A [real page](../index.md) and a [missing one](./nope.md).',
				'A [source doc](../../raw/notes.txt) too.',
				'And a [spreadsheet](./data/pricing.csv) the app cannot render.'
			].join('\n')
		),
		page('wiki/index.md', '# Index\n\nAlso shows ![it](./vendors/assets/logo.png).')
	]);

	const asset = 'wiki/vendors/assets/logo.png';
	check(
		'image link is recorded as an asset edge',
		g.fileEdges.some((e) => e.source === 'wiki/vendors/acme.md' && e.target === asset),
		JSON.stringify(g.fileEdges)
	);
	check(
		'a second page referencing it is recorded too',
		g.fileEdges.filter((e) => e.target === asset).length === 2,
		JSON.stringify(g.fileEdges)
	);
	// The graph view builds nodes from `pages` and degree from `edges`; an asset in
	// that list would be a link to a node the renderer has no data for.
	check(
		'asset edges stay OUT of the page edge list',
		!g.edges.some((e) => e.target === asset),
		JSON.stringify(g.edges)
	);
	check(
		'page-to-page links still resolve',
		g.edges.some((e) => e.source === 'wiki/vendors/acme.md' && e.target === 'wiki/index.md')
	);
	// The index has no inventory of assets, so it cannot tell a typo from a file it
	// has not indexed.
	check(
		'a missing attachment is never reported broken',
		!g.broken.some((b) => b.target?.endsWith('.png')),
		JSON.stringify(g.broken)
	);
	check(
		'but a missing PAGE still is',
		g.broken.some((b) => b.target === 'wiki/vendors/nope.md'),
		JSON.stringify(g.broken)
	);
	// Source material is not indexed, so a link into raw/ is neither broken nor a file
	// edge.
	check(
		'a link into source material is neither broken nor a file edge',
		!g.broken.some((b) => b.target?.startsWith('raw/')) &&
			!g.fileEdges.some((e) => e.target.startsWith('raw/')),
		JSON.stringify({ broken: g.broken, fileEdges: g.fileEdges })
	);
	// A non-page file the app cannot render is still a file the brain can lose, so
	// deleting a linked .csv warns exactly as deleting a .png does.
	const csv = 'wiki/vendors/data/pricing.csv';
	check(
		'a link to a non-media content file is a file edge too',
		g.fileEdges.some((e) => e.target === csv),
		JSON.stringify(g.fileEdges)
	);
	check(
		'and backlinksTo finds it',
		backlinksTo(g, csv).some((r) => r.path === 'wiki/vendors/acme.md'),
		JSON.stringify(backlinksTo(g, csv))
	);
	check(
		'while staying out of the page edge list',
		!g.edges.some((e) => e.target === csv),
		JSON.stringify(g.edges)
	);

	const refs = backlinksTo(g, asset);
	check(
		'backlinksTo finds both referrers of an attachment',
		refs.length === 2,
		JSON.stringify(refs)
	);
	check(
		'and counts them, so "still referenced" can say how many',
		refs.every((r) => r.count === 1),
		JSON.stringify(refs)
	);
	const pageRefs = backlinksTo(g, 'wiki/index.md');
	check(
		'page backlinks still work and do not pick up assets',
		pageRefs.length === 1 && pageRefs[0].path === 'wiki/vendors/acme.md',
		JSON.stringify(pageRefs)
	);
}

// ---- backlinksTo aggregation ----
//
// One `count` per referring page, totalled across both link syntaxes.
{
	console.log('\nbacklinksTo aggregation');
	const graph: ResolvedGraph = {
		pages: [
			{ path: 'a.md', title: 'A' },
			{ path: 'b.md', title: 'B' }
		],
		edges: [
			{ source: 'a.md', target: 'b.md', kind: 'md', cnt: 2 },
			{ source: 'a.md', target: 'b.md', kind: 'wiki', cnt: 3 }
		],
		fileEdges: [],
		broken: []
	};
	const refs = backlinksTo(graph, 'b.md');
	check('backlinks: single source aggregated', refs.length === 1, JSON.stringify(refs));
	check('backlinks: count totals both syntaxes', refs[0]?.count === 5, JSON.stringify(refs[0]));
	check(
		'backlinks: split still available',
		refs[0]?.mdCount === 2 && refs[0]?.wikiCount === 3,
		JSON.stringify(refs[0])
	);
}

// ---- links between brains: a page's web address ----
{
	console.log('\nlinks between brains');
	const host = 'https://brain.example';
	const at = (path: string, slug = 'legal-a1b2c3') => host + webPathFor(slug, path);
	const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
	const terms = { handle: 'a1b2c3', path: 'wiki/terms.md' };

	check('a page address names a brain and a path', same(parseBrainLink(at(terms.path)), terms));
	check(
		'a renamed brain, another host, a fragment and a query do not change the target',
		same(parseBrainLink(at(terms.path, 'old-name-a1b2c3')), terms) &&
			same(parseBrainLink('http://localhost:8787/b/a1b2c3/wiki/terms.md#fees'), terms) &&
			same(parseBrainLink(`${at(terms.path)}?x=1`), terms)
	);
	const others = [
		`${host}/b/legal-a1b2c3`,
		`${host}/b/legal-a1b2c3?view=graph`,
		`${host}/b/legal/wiki/terms.md`,
		`${host}/docs/legal-a1b2c3/wiki/terms.md`,
		'https://github.com/example-org/legal/blob/main/wiki/terms.md',
		'../wiki/terms.md',
		'javascript:alert(1)'
	];
	check(
		'nothing else is one',
		others.every((href) => parseBrainLink(href) === null)
	);

	const odd = at('wiki/Fees (2026) & más.md');
	const text = [
		'---',
		`source: ${at('wiki/fm.md')}`,
		'---',
		`[Terms](${at(terms.path)}#fees "Terms"), again <${at(terms.path)}>, and [odd](${odd}).`,
		`Bare ${at('wiki/bare.md')}. A [ref][r] and \`${at('wiki/code.md')}\`.`,
		'',
		`[r]: ${at('wiki/ref.md')}`,
		'```',
		at('wiki/fence.md'),
		'```'
	].join('\n');
	check(
		'found once each in links, bare text, definitions and frontmatter, never in code',
		same(
			brainLinksIn(text)
				.map((href) => parseBrainLink(href)?.path)
				.sort(),
			['wiki/Fees (2026) & más.md', 'wiki/bare.md', 'wiki/fm.md', 'wiki/ref.md', 'wiki/terms.md']
		),
		JSON.stringify(brainLinksIn(text))
	);

	const brains = new Map([['a1b2c3', { label: 'Legal', paths: new Set([terms.path]) }]]);
	const links = (...hrefs: string[]) => hrefs.map((href) => ({ source: 'wiki/a.md', href }));
	const found = checkBrainLinks(links(at(terms.path), at('wiki/gone.md')), brains);
	check(
		'only the missing page is broken, and the report names its brain',
		found.broken.length === 1 &&
			found.unchecked === 0 &&
			brokenLinkReport(found.broken, []).join().includes('no page at wiki/gone.md in "Legal"'),
		JSON.stringify(found)
	);
	const hidden = checkBrainLinks(links(at('wiki/gone.md', 'secret-ffffff')), brains);
	check(
		'a brain the caller cannot open is counted, and neither named nor called broken',
		hidden.broken.length === 0 &&
			hidden.unchecked === 1 &&
			!/secret|ffffff|gone/.test(uncheckedLinksNote(hidden.unchecked)) &&
			uncheckedLinksNote(0) === ''
	);
	check(
		'a folder the other index holds nothing of is unchecked, not broken',
		checkBrainLinks(links(at('raw/call.md'), at('AGENTS.md')), brains).unchecked === 2
	);

	await indexAndResolve([
		page('wiki/a.md', `See [Terms](${at(terms.path)}).`),
		page('wiki/b.md', 'No links. /b/ is only text.'),
		page('wiki/c.md', `Also ${at(terms.path)} and ${at('wiki/gone.md')}`)
	]);
	const index = d1Index(db)(brainId);
	const stored = await index.brainLinks();
	check(
		'the index lists every link between brains with its page',
		same(
			stored.map((l) => `${l.source} ${parseBrainLink(l.href)?.path}`),
			['wiki/a.md wiki/terms.md', 'wiki/c.md wiki/terms.md', 'wiki/c.md wiki/gone.md']
		),
		JSON.stringify(stored)
	);
	const many = Array.from({ length: 205 }, (_, i) =>
		page(`wiki/p${String(i).padStart(3, '0')}.md`, at(terms.path))
	);
	await indexAndResolve(many);
	check(
		'past one batch, none is dropped',
		(await d1Index(db)(brainId).brainLinks()).length === 205
	);
}

done();
