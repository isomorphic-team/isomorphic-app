// Golden test for the app's pure DECISIONS, and the wire contract they read from the
// Worker. No network, no DOM: it imports app/core/{store,util,nav,menu-placement,phone-layout}.ts
// directly, which reach only types and pure src/lib code.
//
//   - PATH POLICY on `list_pages`. That tool is the app's own navigation channel (a
//     brain switch re-fetches with it, and the self-boot opens the tree with it), so
//     its result never passes through handleToolResult and is often the only thing
//     the app has to go on. A tree rendered under another brain's policy hides every
//     folder of a whole-repo brain and locks every root page.
//   - BRAIN IDENTITY on the same payload, so a self-booted tree can name its brain.
//   - Which brain the widget SHOWS when a result and the active-brain pointer disagree
//     (`pickShownBrain`, issue #26).
//   - What the page viewer may say about its render: the age it reports and what a
//     refresh may claim (issue #29).
//   - Whether browse_brain's tree fits inline in a tool result (src/lib/browse.ts).
//   - The nav's destinations (app/core/nav.ts): which exist for a deployment, and which
//     view counts as standing on one.
//   - Where a floating panel opens (app/core/menu-placement.ts).
//   - When the phone layout applies, and whether its card is cut off (app/core/phone-layout.ts).
//   - The write tools' shared path rules (src/lib/write-target.ts).
//   - Where the back button lands (`recordStep`): what enters the stack, and that the
//     editor never does.
//
//   pnpm test:policy

import { parsePaths } from '../src/lib/brain-config.ts';
import { pathPolicyOf, isContentPath, isHiddenName } from '../src/lib/brain-policy.ts';
import { browseSummary, treeFitsInline, MAX_INLINE_TREE_CHARS } from '../src/lib/browse.ts';
import {
	normPagePath,
	normFolderPath,
	writeRefusal,
	folderWriteRefusal,
	nonPageKind,
	resolveMoveTarget,
	type MoveTarget
} from '../src/lib/write-target.ts';
import {
	applyPolicy,
	resetPolicy,
	isEditablePath,
	applyBrainContext,
	activeBrain,
	browseCache,
	setBrowseCache,
	setActiveBrain,
	pickShownBrain,
	setBrainClosed,
	recordStep,
	HISTORY_LIMIT,
	show,
	startLoad,
	chromeView,
	goBack
} from '../app/core/store.ts';
import type { View } from '../app/core/types.ts';
import { renderAge, refreshOutcome } from '../app/core/util.ts';
import {
	DEST_META,
	destinationsIn,
	activeDestination,
	isMorePlace,
	inRail
} from '../app/core/nav.ts';
import { panelPlacement, GAP } from '../app/core/menu-placement.ts';
import { phoneLayout, cardFold } from '../app/core/phone-layout.ts';

import { checker } from './check.ts';

const { check, done } = checker('app-policy checks');

// A whole-repo brain, exactly as a live .isomorphic.json declares it.
const wholeRepo = { paths: parsePaths({ contentRoots: ['.'], sourceRoots: [], logPath: '' }) };
// A conventional brain, the shape the app defaults to.
const wikiStyle = { paths: parsePaths({}) };

// What actually crosses the wire: pathPolicyOf(config) serialized in
// structuredContent, then handed to applyPolicy on the other side.
function deliver(policy: { paths: Record<string, string> }) {
	return JSON.parse(JSON.stringify({ config: pathPolicyOf(policy as never) }));
}

// The app's tree rule (Browse.tsx buildTree): a FOLDER is hidden when no content
// page could live under it; a FILE shows a lock when it is not editable.
const pages = [
	'CHANGELOG.md',
	'CLAUDE.md',
	'GAPS.md',
	'README.md',
	'_template.md',
	'decisions/README.md',
	'guides/bitwarden.md',
	'incidents/README.md',
	'policies/README.md',
	'references/README.md',
	'runbooks/README.md',
	'meta/README.md'
];
function render() {
	const folders = new Set<string>();
	for (const p of pages) {
		const d = p.split('/').slice(0, -1).join('/');
		if (d) folders.add(d);
	}
	const visibleFolders = [...folders].filter(
		(f) => !(isHiddenName(f) || !isEditablePath(`${f}/x.md`))
	);
	const rootFiles = pages.filter((p) => !p.includes('/'));
	return {
		folders: `${visibleFolders.length}/${folders.size}`,
		locked: `${rootFiles.filter((p) => !isEditablePath(p)).length}/${rootFiles.length}`
	};
}

console.log('\nWorker→app wire contract\n');

console.log('parse');
check('contentRoots ["."] means the whole repo is content', wholeRepo.paths['.'] === 'content');
check('an absent config keeps the wiki/ default', wikiStyle.paths['wiki/'] === 'content');

console.log('\nwire round-trip');
{
	const wire = deliver(wholeRepo);
	check(
		'pathPolicyOf survives JSON',
		JSON.stringify(wire.config.paths) === JSON.stringify(wholeRepo.paths)
	);
	check(
		'what the Worker sends is what applyPolicy consumes',
		(() => {
			resetPolicy();
			applyPolicy(wire);
			return isEditablePath('README.md');
		})()
	);
}

console.log('\nthe reported bug: a whole-repo brain under the wiki/ default');
{
	resetPolicy(); // the app's starting state, and what a brain switch now restores
	const before = render();
	check('folders all vanish', before.folders === '0/7', before.folders);
	check('every root page is locked', before.locked === '5/5', before.locked);

	applyPolicy(deliver(wholeRepo));
	const after = render();
	check('policy delivered → folders come back', after.folders === '7/7', after.folders);
	check('policy delivered → no page is locked', after.locked === '0/5', after.locked);
}

console.log('\nbrain switch must not inherit the previous brain’s policy');
{
	applyPolicy(deliver(wholeRepo)); // browsing the whole-repo brain
	check('whole-repo brain: README.md editable', isEditablePath('README.md'));

	// Switch to a conventional brain. Before the fix nothing cleared this, so the
	// new brain rendered under the old brain's roles.
	resetPolicy();
	check(
		'after switch: falls back to the documented default, not brain A',
		!isEditablePath('README.md')
	);
	check('after switch: wiki/ pages editable', isEditablePath('wiki/note.md'));

	applyPolicy(deliver(wikiStyle));
	check('brain B policy applied', isEditablePath('wiki/note.md') && !isEditablePath('README.md'));

	// ...and back the other way, which is the direction that produced the screenshot.
	resetPolicy();
	applyPolicy(deliver(wholeRepo));
	check('switching back re-widens correctly', isEditablePath('README.md'));
}

console.log('\nmalformed / missing payloads never widen access');
{
	applyPolicy(deliver(wikiStyle));
	applyPolicy({}); // a result with no config at all (brains, members, switch_brain)
	check('a config-less result leaves the policy alone', !isEditablePath('README.md'));

	applyPolicy({ config: { paths: { '.': 'not-a-role' } } });
	check('an unknown role is dropped, not trusted', !isEditablePath('README.md'));

	applyPolicy({ config: { paths: [] } });
	check('a non-object paths is ignored', !isEditablePath('README.md'));
}

console.log('\nthe app and the Worker agree');
{
	// isEditablePath IS isContentPath against the delivered policy — the whole point
	// of bundling brain-policy.ts into both. Assert they cannot drift.
	applyPolicy(deliver(wholeRepo));
	const probes = ['README.md', 'wiki/a.md', 'deep/nested/page.md', '.isomorphic.json'];
	const agree = probes.every((p) => isEditablePath(p) === isContentPath(p, wholeRepo as never));
	check('app verdict matches the Worker predicate on every probe', agree);
	check('the config file itself is never editable', !isEditablePath('.isomorphic.json'));
}

console.log('\nbrain identity rides the same payload');
{
	// list_pages builds its payload `satisfies ListPagesWire`, so typecheck pins that it
	// sends the brain. This is what the app does with it, and what it refuses to do
	// without it.
	applyBrainContext({ activeBrain: { id: 'acme/brain-acme', label: 'Acme' } });
	check('the app adopts a delivered brain', activeBrain?.label === 'Acme');

	applyBrainContext({}); // a payload with no brain at all (search_pages, read_page)
	check('a brain-less result leaves the crumb alone', activeBrain?.label === 'Acme');

	applyBrainContext({ activeBrain: { id: 'x' } }); // half a brain — id, no label
	check('a malformed brain is ignored, not half-adopted', activeBrain?.label === 'Acme');

	applyBrainContext({ activeBrain: { id: 'northwind/brain-nw', label: 'Northwind' } });
	check('a switch is adopted in full', activeBrain?.id === 'northwind/brain-nw');
}

// ---------------------------------------------------------------------------
// Which brain the widget is SHOWING (issue #26).
//
// The model can aim any view tool at a named brain (`view_page(brain: X)`). A view
// never moves the connection's active-brain pointer, and the app re-reads that pointer
// through `brains` on every open, so the two disagree whenever a result names another
// brain. The crumb, the file tree and the brains list's tick must follow the RESULT,
// or the tool reports one brain while the user is looking at another.
// ---------------------------------------------------------------------------

const A = { id: 'acme/brain-acme', label: 'Acme' };
const B = { id: 'northwind/brain-nw', label: 'Northwind' };
const rows = [
	{ id: A.id, label: A.label, active: true },
	{ id: B.id, label: B.label, active: false }
];
const someTree = {
	paths: ['wiki/a.md'],
	titleByPath: {},
	assets: [],
	hidden: [],
	needsConfig: false
};

console.log('\nopening a named brain retargets the whole widget');
{
	setActiveBrain(A);
	setBrowseCache(someTree);
	applyPolicy(deliver(wholeRepo)); // brain A is a whole-repo brain

	// A view_page/browse_brain the MODEL aimed at another brain. Nothing about this
	// path goes near switchBrain, which is where the invalidation used to live.
	applyBrainContext({ activeBrain: B });
	check('the widget follows the brain the result names', activeBrain?.id === B.id);
	check('brain A’s file tree is dropped', browseCache === null);
	check('…and so is its path policy', !isEditablePath('README.md'));

	// Same brain again: nothing to invalidate, and re-fetching the tree on every
	// result would undo the cache's whole purpose.
	setBrowseCache(someTree);
	applyBrainContext({ activeBrain: B });
	check('a result for the SAME brain keeps the cached tree', browseCache !== null);
}

console.log('\nthe connection’s pointer never overrides the brain on screen');
{
	setActiveBrain(B); // the widget was opened on Northwind by name

	// The brain list the app fetches on every open. `active` is the pointer, written
	// fire-and-forget by the request that opened us and read back here — this is the
	// stale answer that used to retarget the widget.
	const picked = pickShownBrain(rows, A.id, false);
	check('a plain brains list does not move the widget', picked?.id === B.id);
	check('…and refreshes the label from the list row', picked?.label === 'Northwind');

	// A deliberate change of brain (switch_brain / create_brain, which set `switched`)
	// IS the answer to this question, and must win.
	const switched = pickShownBrain(rows, A.id, true);
	check('a switch_brain result moves the widget', switched?.id === A.id);

	// The self-boot: no result has named a brain, so the pointer is all there is.
	setActiveBrain(null);
	check(
		'with nothing on screen yet, the pointer wins',
		pickShownBrain(rows, A.id, false)?.id === A.id
	);

	// A brain we can no longer see (unshared, disconnected) is not a destination.
	setActiveBrain(B);
	check(
		'a shown brain missing from the list falls back to the pointer',
		pickShownBrain([rows[0]], A.id, false)?.id === A.id
	);
	check('a list naming neither leaves the widget alone', pickShownBrain([], A.id, false) === null);

	// A private brain the caller stewards but cannot open is never in the list. Its
	// sharing panel said so (setBrainClosed), so the list must not swap it out for the
	// pointer's brain: the crumb would name one brain over another's sharing list.
	const C = { id: 'acme-research', label: 'Acme research' };
	setActiveBrain(C);
	setBrainClosed(C.id, true);
	check(
		'a stewarded brain on screen survives a list that does not name it',
		pickShownBrain(rows, A.id, false)?.id === C.id
	);
	check('…but a deliberate switch still leaves it', pickShownBrain(rows, A.id, true)?.id === A.id);
	setBrainClosed(C.id, false);
	check(
		'once opened (a self-grant), it is an ordinary brain again',
		pickShownBrain(rows, A.id, false)?.id === A.id
	);
	setActiveBrain(null);
}

// ---------------------------------------------------------------------------
// What the page viewer is allowed to say about its own render (issue #29).
//
// A render is a snapshot of a page that keeps moving. Both rules below decide what
// the reader is TOLD, which is the part that can be wrong in a way no type catches: a
// control that reports an age reports a false one just as readily as a true one, and
// a refresh that claims "no change" on a page that did change is worse than silence.
// ---------------------------------------------------------------------------

console.log('\nhow old a render says it is');
{
	const now = Date.parse('2026-08-17T12:00:00Z');
	const ago = (ms: number) => now - ms;

	check('a render with no fetch time claims no age', renderAge(undefined, now) === null);
	check('nor does one stamped zero', renderAge(0, now) === null);
	// Under the threshold the honest answer is silence, not "0m": a control that
	// announces an age on a one-second-old render teaches the reader to ignore it.
	check('a fresh render says nothing', renderAge(ago(1_000), now) === null);
	check('…still nothing at 59s', renderAge(ago(59_000), now) === null);
	check('one minute is where it starts speaking', renderAge(ago(60_000), now) === '1m');
	check('minutes below the hour', renderAge(ago(45 * 60_000), now) === '45m');
	check(
		'…and 59m does not round up to an hour',
		renderAge(ago(59 * 60_000 + 59_000), now) === '59m'
	);
	check('hours below the day', renderAge(ago(3 * 3600_000), now) === '3h');
	check('…and 23h stays hours', renderAge(ago(23 * 3600_000 + 59 * 60_000), now) === '23h');
	check('a day and beyond', renderAge(ago(50 * 3600_000), now) === '2d');
	// A clock that moved backwards under us would otherwise produce a negative age
	// and, once floored, a confident "0m" on a render from the future.
	check('a backwards clock claims nothing', renderAge(now + 60_000, now) === null);
}

console.log('\nwhat a finished refresh may claim');
{
	check('the same blob means nothing moved', refreshOutcome('abc', 'abc') === 'current');
	check('a different blob means it did', refreshOutcome('abc', 'def') === 'updated');
	// Either side missing is a real case (a Worker that predates the sha), and the
	// answer is to withhold the claim rather than guess one. Guessing 'updated' cries
	// wolf on every refresh; guessing 'current' hides the edit the reader came for.
	check('no sha before means no claim', refreshOutcome(undefined, 'def') === 'unknown');
	check('no sha after means no claim', refreshOutcome('abc', undefined) === 'unknown');
	check('neither side means no claim', refreshOutcome(undefined, undefined) === 'unknown');
	check('an empty sha is missing, not equal', refreshOutcome('', '') === 'unknown');
}

// ---------------------------------------------------------------------------
// What browse_brain carries (the same issue's second half).
//
// The tree rides along only while it is small (a whole tree with a title per page can
// exceed the host's tool-result limit); over budget the app fetches it with
// list_pages, which is the `else openBrowse()` branch of handleToolResult.
// ---------------------------------------------------------------------------

function fakeBrain(n: number) {
	const folders = ['people', 'projects', 'customers', 'meetings'];
	const paths = Array.from(
		{ length: n },
		(_, i) => `wiki/${folders[i % folders.length]}/page-${i}-with-a-realistic-name.md`
	);
	return {
		paths,
		pages: paths.map((path, i) => ({ path, title: `Page ${i} With A Realistic Title` })),
		assets: [],
		hidden: []
	};
}

console.log('\nbrowse_brain fits in a tool result');
{
	const big = fakeBrain(556); // the reported brain
	check('a few hundred pages no longer ride inline', !treeFitsInline(big));
	check('a small brain still does', treeFitsInline(fakeBrain(20)));
	check(
		'the budget is the serialized payload, not a page count',
		JSON.stringify(fakeBrain(20)).length <= MAX_INLINE_TREE_CHARS &&
			JSON.stringify(big).length > MAX_INLINE_TREE_CHARS
	);

	const summary = browseSummary('Acme', big);
	check('the summary names the brain', summary.includes('Acme'));
	check('…and how many pages it has', summary.includes('556'));
	check('…and tallies the folders below the shared root', /people \(139\)/.test(summary));
	check('…not the one root they all share', !/\bwiki \(/.test(summary));
	check('…and says where the full list lives', summary.includes('list_pages'));
	check(
		'the summary is a fraction of the payload it replaces',
		summary.length < JSON.stringify(big).length / 10
	);

	// Every path directly under the root: there is no folder to tally, and "(top level)"
	// is not a folder anyone can open, so it is counted apart.
	const flat = { paths: ['a.md', 'b.md'], pages: [], assets: [], hidden: [] };
	check(
		'a flat brain counts its pages, not a folder',
		/\(top level\) \(2\)/.test(browseSummary('Flat', flat))
	);
	check(
		'an empty brain says so plainly',
		browseSummary('Fresh', { paths: [], pages: [], assets: [], hidden: [] }) ===
			'Fresh has no pages yet.'
	);
}

// ---------- the nav's destinations ----------
//
// Every rendering of the destinations reads ONE list, app/core/nav.ts. What is pinned
// here is the pair of decisions the renderings make no judgement about: which
// destinations a given deployment actually has, and which view counts as standing on
// one. A destination offered where its tool is not registered comes back
// "unknown tool" on click, and one that lights up on the wrong view tells the user they
// are somewhere they are not.
console.log('\nnav destinations');
{
	const full = {
		analytics: true,
		canManageBrains: true,
		people: true,
		brainOpen: true
	};
	const bare = {
		analytics: false,
		canManageBrains: false,
		people: true,
		brainOpen: true
	};
	// A single-user deployment: nobody else signs in, so none of the people, sharing
	// or brain-management tools exist, whatever the caller's role. Its operator owns
	// every brain, so Review stays.
	const solo = {
		analytics: true,
		canManageBrains: true,
		people: false,
		brainOpen: true
	};

	check(
		'the brain scope is its six views, in order',
		destinationsIn('brain', full).join() === 'files,graph,search,activity,sharing,review'
	);
	check(
		'the rail holds five of them: Review lives in More, so the rail is the same for every role',
		destinationsIn('brain', full).filter(inRail).join() === 'files,graph,search,activity,sharing'
	);
	check(
		'More lights on Review, and not on a rail view',
		isMorePlace('review') && !isMorePlace('activity')
	);
	check(
		'…and Review is offered to every role: it lists what is open, and only its policy block is for admins',
		destinationsIn('brain', bare).join() === 'files,graph,search,activity,sharing,review'
	);
	check(
		'a stewarded brain the caller cannot open offers Sharing and nothing else',
		destinationsIn('brain', { ...full, brainOpen: false }).join() === 'sharing'
	);
	check(
		'a single-user deployment offers no Sharing, Members, Analytics or Manage brains',
		destinationsIn('brain', solo).join() === 'files,graph,search,activity,review' &&
			destinationsIn('org', solo).join() === '' &&
			destinationsIn('account', solo).join() === 'settings'
	);
	check(
		'a deployment with USAGE_ANALYTICS off never offers Analytics',
		destinationsIn('org', bare).join() === 'members' &&
			destinationsIn('org', full).join() === 'members,analytics'
	);
	check(
		'Manage brains appears only for an admin of some org',
		destinationsIn('account', bare).join() === 'settings' &&
			destinationsIn('account', full).join() === 'brains,settings'
	);
	// Every destination is filed under exactly one scope, so the three lists partition
	// the set: a destination missing from all three is unreachable, and one in two of
	// them appears twice in the same menu.
	const partitioned = (['brain', 'org', 'account'] as const).flatMap((s) =>
		destinationsIn(s, full)
	);
	check(
		'the three scopes partition the whole destination list',
		partitioned.length === Object.keys(DEST_META).length &&
			new Set(partitioned).size === partitioned.length
	);
	check(
		'every destination has a scope the cluster or the menu will render',
		(Object.keys(DEST_META) as (keyof typeof DEST_META)[]).every((k) =>
			['brain', 'org', 'account'].includes(DEST_META[k].scope)
		)
	);

	check('a view that IS a destination marks it', activeDestination('browse') === 'files');
	check('…Review too', activeDestination('review') === 'review');
	check('…including the org ones', activeDestination('members') === 'members');
	// A pushed flow has not left the destination it was opened from, so the control that
	// got you there stays lit rather than going dark mid-flow.
	check(
		'a flow step counts as its parent destination',
		activeDestination('invite-member') === 'members'
	);
	check('…the sharing one too', activeDestination('share-brain') === 'sharing');
	// Marking Files while reading a page would claim you are looking at the tree.
	check('a page is not a destination', activeDestination('page') === null);
	check('nor is the editor', activeDestination('edit') === null);
	// Search is a PLACE now (its own page, its own field), so it marks itself. It was
	// briefly a control in the chrome that swapped the trail for an input, and null here
	// is what that version asserted.
	check('search is a destination and marks itself', activeDestination('search') === 'search');
	// The cluster only ever lights a destination that is IN it. An unknown kind (a view
	// added later without a mapping) must read as "nowhere", never as the previous view.
	check('an unmapped view marks nothing', activeDestination('brand-new-view') === null);

	// THE ⋯ RAIL ITEM stays lit past its own page. More is an index of the org and
	// account destinations, so arriving at one of them by way of it has not left it —
	// without this the rail goes dark two steps in and stops answering "where am I".
	check('More marks itself', isMorePlace('more'));
	check('…and everything it leads to', isMorePlace('members') && isMorePlace('settings'));
	check('…including a flow pushed off one of those', isMorePlace('invite-member'));
	// The rail shows the brain's own five itself, so they light their own icon, never ⋯.
	check(
		'a brain destination is never the ⋯',
		!isMorePlace('browse') && !isMorePlace('search') && !isMorePlace('graph')
	);
	check(
		'nor is a page, an editor, or an unknown view',
		!isMorePlace('page') && !isMorePlace('edit') && !isMorePlace('brand-new-view')
	);

	// A blurb is what the More page puts under each row. Required on every destination
	// (see DEST_META) so a new one cannot land as a bare word with a gap beneath it.
	check(
		'every destination carries a non-empty blurb',
		(Object.keys(DEST_META) as (keyof typeof DEST_META)[]).every(
			(k) => typeof DEST_META[k].blurb === 'string' && DEST_META[k].blurb.trim().length > 0
		)
	);
}

console.log('\nmenu placement');
{
	// The rule two popovers share: ui/Menu's panel and the file tree's per-row ⋯. A
	// panel taller than the room on its side does not clip, it makes the CARD scroll,
	// which drags the chrome out of sight and reads as a clipped rail.
	const H = 500;

	const top = panelPlacement({ top: 20, bottom: 40 }, H);
	check('a trigger in the top bar opens downward', !top.up);
	check('…taking the room beneath it, less the gap', top.maxH === H - 40 - GAP);

	const low = panelPlacement({ top: 470, bottom: 490 }, H);
	check('a trigger at the bottom of a short card flips up', low.up);
	check('…taking the room above it instead', low.maxH === 470 - GAP);

	// The flip is not "whichever side is bigger". Down is preferred while down is
	// usable, or a menu with plenty of room beneath it would jump above the trigger the
	// moment the card grew a little taller than the panel.
	// 172px below is less than the 292px above, and still comfortable.
	const roomy = panelPlacement({ top: 300, bottom: 320 }, H);
	check('a smaller side does not flip while it is still comfortable', !roomy.up);
	const both = panelPlacement({ top: 200, bottom: 220 }, 1000);
	check('plenty of room below wins even with more above', !both.up);

	// A panel is never given a negative budget: a trigger past the bottom edge (a row
	// scrolled out of view) would otherwise produce maxHeight: -30px.
	check(
		'an off-screen trigger yields no negative cap',
		panelPlacement({ top: 900, bottom: 950 }, 500).maxH >= 0
	);
	check(
		'…and a trigger above the top edge does too',
		panelPlacement({ top: -80, bottom: -60 }, 500).maxH >= 0
	);
}

console.log('\nphone layout');
{
	const phone = { platform: 'mobile' as const };
	check('desktop and web keep the scrolling card', !phoneLayout({ platform: 'desktop' }, 'inline'));
	check('…and so does a host that says nothing', !phoneLayout({}, 'inline'));
	check(
		'a touchscreen laptop is not a phone',
		!phoneLayout({ deviceCapabilities: { touch: true, hover: true } }, 'inline') &&
			!phoneLayout({ platform: 'web', deviceCapabilities: { touch: true, hover: false } }, 'inline')
	);
	check(
		'touch without hover is one when the platform is not named',
		phoneLayout({ deviceCapabilities: { touch: true, hover: false } }, 'inline')?.inline === true
	);
	check('a phone in fullscreen scrolls', phoneLayout(phone, 'fullscreen')?.inline === false);

	const insets = { top: 10, right: 0, bottom: 20, left: 0 };
	const capped = phoneLayout(
		{ ...phone, containerDimensions: { maxHeight: 500 }, safeAreaInsets: insets },
		'inline'
	)!;
	check('the card fits the cap with the insets outside it', capped.maxCard === 470);
	check(
		'a fullscreen container height is not a cap on the card',
		phoneLayout({ ...phone, containerDimensions: { height: 800 } }, 'fullscreen')!.maxCard === null
	);

	const free = phoneLayout(phone, 'inline')!;
	check('no cap named is no cap', free.maxCard === null);
	const box = { cardTop: 0, contentBottom: 900, windowH: 640 };
	check('content past the window is cut', cardFold(free, box).cut);
	check('content that fits is not', !cardFold(free, { ...box, contentBottom: 640 }).cut);
	const fold = cardFold(capped, { cardTop: 10, contentBottom: 900, windowH: 500 });
	check('the fold sits at the card edge, above the inset', fold.cut && fold.bottom === 20);
	check(
		'…and at the cap when the window is taller than the card',
		cardFold(capped, { cardTop: 10, contentBottom: 900, windowH: 700 }).bottom === 220
	);
}

// ---------------------------------------------------------------------------
console.log('\nWhere a write lands, and whether it may (src/lib/write-target.ts)');
// ---------------------------------------------------------------------------
// The write tools' path rules, shared by write_page, move_page and delete_page so the
// three cannot disagree about normalization, the editable-content check, or where a
// rename lands.
{
	check(
		'normPagePath: trims and strips leading slashes',
		normPagePath('  /wiki/a.md ') === 'wiki/a.md'
	);
	check(
		'normPagePath: keeps a trailing slash (a file path is used as typed)',
		normPagePath('wiki/a/') === 'wiki/a/'
	);
	check(
		'normFolderPath: strips both ends',
		normFolderPath(' /wiki/Projects/ ') === 'wiki/Projects'
	);
	check('normFolderPath: a bare slash is unspecified', normFolderPath('/') === '');

	// wikiStyle: wiki/ is content, raw/ is source, wiki/log.md is the changelog.
	check(
		'writeRefusal: source material, with the verb the caller passed',
		writeRefusal('raw/notes.md', wikiStyle, 'written') ===
			'"raw/notes.md" is source material, so it can\'t be written.'
	);
	check(
		'writeRefusal: the changelog is maintained automatically',
		writeRefusal('wiki/log.md', wikiStyle, 'deleted') ===
			'"wiki/log.md" is maintained automatically.'
	);
	check(
		'writeRefusal: outside editable content',
		writeRefusal('README.md', wikiStyle, 'moved') ===
			'"README.md" is outside this brain\'s editable content.'
	);
	check(
		'writeRefusal: content is admitted',
		writeRefusal('wiki/a.md', wikiStyle, 'moved') === null
	);
	check(
		'writeRefusal: content:false defers only the content question',
		writeRefusal('README.md', wikiStyle, 'written', { content: false }) === null &&
			writeRefusal('raw/x.md', wikiStyle, 'written', { content: false }) !== null
	);
	check(
		'writeRefusal: a whole-repo brain admits a root page',
		writeRefusal('README.md', wholeRepo, 'written') === null
	);

	check(
		'folderWriteRefusal: a clean folder',
		folderWriteRefusal(
			'wiki/p',
			[{ path: 'wiki/p/a.md' }, { path: 'wiki/p/b.md' }],
			wikiStyle,
			'moved'
		) === null
	);
	check(
		'folderWriteRefusal: a tool-maintained file inside refuses the FOLDER by name',
		folderWriteRefusal(
			'wiki',
			[{ path: 'wiki/a.md' }, { path: 'wiki/log.md' }],
			wikiStyle,
			'deleted'
		) === '"wiki" contains a tool-maintained file, so it can\'t be deleted.'
	);
	check(
		'folderWriteRefusal: source material inside',
		folderWriteRefusal('x', [{ path: 'raw/a.md' }], wikiStyle, 'moved') ===
			'"x" contains source material, so it can\'t be moved.'
	);

	const tree = [{ path: 'wiki/a.md' }, { path: 'wiki/img/logo.png' }, { path: 'wiki/notes/b.md' }];
	check('nonPageKind: a file', nonPageKind('wiki/img/logo.png', tree) === 'file');
	check('nonPageKind: a folder', nonPageKind('wiki/notes', tree) === 'folder');
	check(
		'nonPageKind: a prefix of a folder name is not that folder',
		nonPageKind('wiki/note', tree) === null
	);
	check('nonPageKind: nothing there', nonPageKind('nope', tree) === null);

	const t = (r: MoveTarget) => (r.ok ? r.target : `ERR:${r.error}`);
	check('move: neither argument is refused', !resolveMoveTarget('wiki/a.md', {}, 'page').ok);
	check(
		'move: whitespace-only arguments count as absent',
		!resolveMoveTarget('wiki/a.md', { new_path: ' ', new_name: ' ' }, 'page').ok
	);
	check(
		'page rename: slugified, under the same parent',
		t(resolveMoveTarget('wiki/notes/a.md', { new_name: 'Weekly Sync' }, 'page')) ===
			'wiki/notes/weekly-sync.md'
	);
	check(
		'page rename at the repo root stays at the root',
		t(resolveMoveTarget('a.md', { new_name: 'Weekly Sync' }, 'page')) === 'weekly-sync.md',
		'used to compute "a.m/weekly-sync.md" from lastIndexOf("/") being -1'
	);
	check(
		'page new_path: taken as given, normalized',
		t(resolveMoveTarget('wiki/a.md', { new_path: ' /wiki/b.md' }, 'page')) === 'wiki/b.md'
	);
	check(
		'page new_path must end in .md',
		t(resolveMoveTarget('wiki/a.md', { new_path: 'wiki/b' }, 'page')) ===
			'ERR:Target must end in .md.'
	);
	check(
		'new_path wins over new_name',
		t(resolveMoveTarget('wiki/a.md', { new_path: 'wiki/b.md', new_name: 'C' }, 'page')) ===
			'wiki/b.md'
	);
	check(
		'file rename: the name as typed, no slug',
		t(resolveMoveTarget('wiki/img/logo.png', { new_name: 'Logo 2.png' }, 'file')) ===
			'wiki/img/Logo 2.png'
	);
	check(
		'file rename at the root',
		t(resolveMoveTarget('logo.png', { new_name: 'x.png' }, 'file')) === 'x.png'
	);
	check(
		'file new_path: normalized',
		t(resolveMoveTarget('a.png', { new_path: '/b/c.png' }, 'file')) === 'b/c.png'
	);
	check(
		'file new_path that normalizes to nothing',
		t(resolveMoveTarget('a.png', { new_path: '/' }, 'file')) === 'ERR:The new path is empty.'
	);
	check(
		'folder rename: under the same parent',
		t(resolveMoveTarget('wiki/Projects', { new_name: 'Archive' }, 'folder')) === 'wiki/Archive'
	);
	check(
		'folder new_path: surrounding slashes dropped',
		t(resolveMoveTarget('wiki/Projects', { new_path: '/wiki/Old/' }, 'folder')) === 'wiki/Old'
	);
	check(
		'folder into itself is refused',
		t(resolveMoveTarget('wiki/Projects', { new_path: 'wiki/Projects/Sub' }, 'folder')) ===
			'ERR:Can\'t move "wiki/Projects" into itself.'
	);
	check(
		'folder onto itself passes (the caller answers "already there")',
		t(resolveMoveTarget('wiki/Projects', { new_path: 'wiki/Projects' }, 'folder')) ===
			'wiki/Projects'
	);
	check(
		'folder new_path that normalizes to nothing',
		t(resolveMoveTarget('wiki/Projects', { new_path: '/' }, 'folder')) ===
			'ERR:The new folder path is empty.'
	);
}

// ---------- the back stack (recordStep) ----------
//
// What the header's back button returns to. `show` runs this on every navigation; it is
// pure so the rule can be pinned without a DOM.
{
	const page = (path: string, markdown = 'x'): View => ({ kind: 'page', path, markdown });
	const edit = (path: string): View => ({ kind: 'edit', path, markdown: 'x', sha: 's' });
	const browse = { kind: 'browse', paths: [] } as unknown as View;
	const loading = { kind: 'loading', label: 'Loading…', task: 'page' } as unknown as View;
	const kinds = (s: View[]) => s.map((v) => ('path' in v ? `${v.kind}:${v.path}` : v.kind));

	let stack: View[] = [];
	recordStep(stack, page('a.md'), page('b.md'), true);
	check('a push records the screen being left', kinds(stack).join() === 'page:a.md');

	stack = [];
	recordStep(stack, page('a.md'), page('a.md', 'fresh'), false);
	check('a replace (refresh in place) records nothing', stack.length === 0);

	stack = [];
	recordStep(stack, loading, page('a.md'), true);
	check('a loading screen is never a place to go back to', stack.length === 0);

	stack = [];
	recordStep(stack, edit('a.md'), page('c.md'), true);
	check('the editor is never recorded, even when left by a push', stack.length === 0);

	// The whole scenario: open a page, edit it, save, press Back.
	stack = [];
	let at: View = browse;
	const go = (to: View, push: boolean) => {
		recordStep(stack, at, to, push);
		at = to;
	};
	go(page('a.md'), true); // open a page from the tree
	go(edit('a.md'), true); // open the editor
	go(page('a.md', 'saved'), false); // Save replaces the editor with the page
	check(
		'after a save, Back skips the editor AND the stale pre-edit page',
		kinds(stack).join() === 'browse'
	);

	stack = [browse, page('a.md')];
	recordStep(stack, edit('a.md'), page('b.md'), true);
	check(
		'leaving the editor for a DIFFERENT page keeps the page it was editing',
		kinds(stack).join() === 'browse,page:a.md'
	);

	stack = Array.from({ length: HISTORY_LIMIT }, (_, i) => page(`p${i}.md`));
	recordStep(stack, page('last.md'), page('next.md'), true);
	check(
		'the stack is bounded, dropping the oldest entry',
		stack.length === HISTORY_LIMIT && kinds(stack)[0] === 'page:p1.md'
	);
}

// ---------- a load, and what may land after it (startLoad / chromeView) ----------
//
// The UI battery holds loads open forever (`#loading`), so it can show the header
// holding still and Back leaving a load, but never a late result arriving. This is
// that half: the rule every loader asks after its await.
{
	const tree = { kind: 'browse', paths: [] } as unknown as View;
	const loadingPage = { kind: 'loading', label: 'Loading a.md…', task: 'page' } as View & {
		kind: 'loading';
	};

	show(tree);
	const live = startLoad(loadingPage);
	check('a load is live while it is on screen', live());
	check('the chrome shows the screen the load started from, not the load', chromeView() === tree);

	goBack();
	check('Back from a load returns to where it started', chromeView() === tree);
	check('and the load is no longer live, so its late result is dropped', !live());

	const again = startLoad({ ...loadingPage });
	show({ kind: 'more' } as View);
	check('a load overtaken by another navigation is not live either', !again());
	check('and the chrome follows the screen that replaced it', chromeView().kind === 'more');
}

done();
