// Golden test for the change record (src/lib/change-record.ts): what a write says
// about itself. The changelog bullet lands in `wiki/log.md` inside the brain's own
// repository, the commit message and PR text land in its history, and the two
// replies are what the caller reads. Also who a commit is attributed to
// (src/lib/brain-repo.ts). Pure, no store.
//
// e2e-librarian counts commits; this battery pins what they say. Two rules matter
// most:
//
//   - A PROPOSED change never claims to be logged. A pull request is not on the
//     branch yet, so "the change was logged" in that reply would be false, and it is
//     the reply a caller acts on.
//   - The "still linked" note is CAPPED. A deleted hub page can have hundreds of
//     linkers, and the reply is read inside a conversation.
//
//   pnpm test:record

import {
	commitOpts,
	changelogWrite,
	truncationNote,
	touchesToolsArea,
	toolRosterNote,
	refNote,
	activityText,
	MAX_REFS_LISTED,
	describeChange,
	type Change
} from '../src/lib/change-record.ts';
import { weeklyReview } from '../src/lib/weekly-review.ts';
import { readShard } from '../src/lib/record-shards.ts';
import { weeklyCandidates, weeklySources } from '../src/lib/weekly-records.ts';
import { parsePaths } from '../src/lib/brain-config.ts';
import type { BrainConfig } from '../src/lib/brain-policy.ts';
import {
	MAX_SCAN_PAGES,
	commitAuthorFor,
	githubNoreplyAuthor,
	validCommitAuthor
} from '../src/lib/brain-repo.ts';

import { checker } from './check.ts';

const { check, done } = checker('change-record checks');

const config = {
	paths: parsePaths({}),
	writeMode: 'pull-request',
	defaultBranch: 'trunk',
	autoMerge: false,
	mergeMethod: 'SQUASH',
	indexedFields: null,
	sourceOfTruth: 'app'
} as unknown as BrainConfig;
const author = { name: 'Ada', email: 'ada@example.com' };

// ---------------------------------------------------------------------------
console.log('\nThe commit-options preamble and the changelog write');
// ---------------------------------------------------------------------------
check(
	'commitOpts: the five fields, from the config and the author',
	JSON.stringify(commitOpts(config, author)) ===
		'{"writeMode":"pull-request","defaultBranch":"trunk","author":{"name":"Ada","email":"ada@example.com"},"autoMerge":false,"mergeMethod":"SQUASH"}'
);
check(
	'commitOpts: no author stays absent (App-authored)',
	commitOpts(config, undefined).author === undefined
);
check('changelogWrite: no log, no write', changelogWrite(config, null, '2026-09-22', 'x') === null);
const entry = changelogWrite(
	config,
	{ content: '# Log\n\n<!-- newest first -->\n' },
	'2026-09-22',
	'Created "A" (`wiki/a.md`).'
);
check('changelogWrite: lands at the configured log path', entry?.path === 'wiki/log.md');
check(
	'changelogWrite: the bullet under a dated heading',
	entry?.content.includes('## 2026-09-22\n\n- Created "A" (`wiki/a.md`).') === true,
	entry?.content
);

// ---------------------------------------------------------------------------
console.log('\nThe notes');
// ---------------------------------------------------------------------------
check('truncationNote: nothing when nothing was cut', truncationNote(false) === '');
check('truncationNote: names the cap', truncationNote(true).includes(`first ${MAX_SCAN_PAGES}`));
check(
	'touchesToolsArea: a folder note under tools/ is not a tool',
	!touchesToolsArea('wiki/tools/index.md')
);
check('touchesToolsArea: the tools folder itself', touchesToolsArea('wiki/tools'));
check('touchesToolsArea: a folder with tools in the middle', touchesToolsArea('wiki/tools/legacy'));
check('touchesToolsArea: a folder merely named like it', !touchesToolsArea('wiki/toolshed'));
check('toolRosterNote: empty for ordinary paths', toolRosterNote('wiki/a.md', 'wiki/b.md') === '');
check(
	'toolRosterNote: fires if ANY path touches tools/',
	toolRosterNote('wiki/a.md', 'wiki/tools/x.md').includes('Reconnect')
);

const refs = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ path: `wiki/p${i}.md`, count: i + 1 }));
check('refNote: nothing when nothing links', refNote([]) === '');
check(
	'refNote: lists each linker with its count and says what to do',
	refNote(refs(2)) ===
		'\n\nHeads up: 2 page(s) still link to it:\n- wiki/p0.md (1 link(s))\n- wiki/p1.md (2 link(s))\nUpdate those pages to remove or repoint the links.'
);
check(
	'refNote: the folder wording',
	refNote(refs(1), { into: true }).includes('elsewhere still link into it')
);
{
	const note = refNote(refs(MAX_REFS_LISTED + 5));
	check(
		'refNote: CAPPED, with the remainder counted',
		note.includes(`…and 5 more.`) && !note.includes(`wiki/p${MAX_REFS_LISTED}.md`)
	);
	check('refNote: the headline counts them all', note.includes(`${MAX_REFS_LISTED + 5} page(s)`));
}

// ---------------------------------------------------------------------------
console.log('\nThe record, one entry per operation');
// ---------------------------------------------------------------------------
const create = describeChange({
	kind: 'create',
	path: 'wiki/a.md',
	title: 'A',
	status: 'draft',
	description: 'About A'
});
check('create: bullet', create.bullet === 'Created "A" (`wiki/a.md`).');
check(
	'create: commit message names the status and description',
	create.commit.message ===
		'Add A (wiki/a.md)\n\nNew page with status draft: About A. Logged in the same change.'
);
check(
	'create: PR',
	create.commit.prTitle === 'Add A' &&
		create.commit.prBody ===
			'Create `wiki/a.md`: About A. Proposed via the Isomorphic brain tools.' &&
		create.commit.branchPrefix === 'isomorphic/create'
);
check(
	'create: done',
	create.done === 'Created "A" at wiki/a.md with status draft. The change was logged.'
);
check(
	'create: proposed',
	create.proposed === 'Proposed a new page "A" at wiki/a.md with status draft.'
);
check(
	'create: a tool page carries the reconnect nudge in both replies',
	(() => {
		const r = describeChange({ kind: 'create', path: 'wiki/tools/t.md', title: 'T' });
		return r.done.includes('Reconnect') && r.proposed.includes('Reconnect');
	})()
);

const update = describeChange({
	kind: 'update',
	path: 'wiki/a.md',
	label: 'A2',
	statusChanged: 'stable',
	retitledFrom: 'A',
	notes: ['replaced the whole body (was 3 lines, now 5)']
});
check(
	'update: bullet names the status change',
	update.bullet === 'Updated "A2" (`wiki/a.md`), status: stable.'
);
check(
	'update: commit message records the retitle',
	update.commit.message ===
		'Update A2 (wiki/a.md)\n\nRetitled from "A"; inbound wikilinks repointed.'
);
check(
	'update: done carries the notes',
	update.done === 'Saved "A2". replaced the whole body (was 3 lines, now 5). The change was logged.'
);
check(
	'update: proposed carries the notes',
	update.proposed === 'Proposed an update to "A2". replaced the whole body (was 3 lines, now 5). '
);
{
	const plain = describeChange({ kind: 'update', path: 'wiki/a.md', label: 'A', notes: [] });
	check('update: plain bullet', plain.bullet === 'Updated "A" (`wiki/a.md`).');
	check('update: plain commit message', plain.commit.message === 'Update A (wiki/a.md)');
	check('update: no notes, no gap', plain.done === 'Saved "A". The change was logged.');
}

const movePage = describeChange({
	kind: 'move-page',
	path: 'wiki/a.md',
	newPath: 'wiki/b.md',
	oldTitle: 'A',
	newTitle: 'B',
	repointed: 3,
	truncated: false
});
check(
	'move-page: bullet names the new title',
	movePage.bullet === 'Moved "A" to `wiki/b.md` (now "B").'
);
check(
	'move-page: done',
	movePage.done ===
		'Moved "A" to wiki/b.md and renamed it "B". Links in 3 page(s) were repointed; the change was logged.'
);
check(
	'move-page: proposed',
	movePage.proposed ===
		'Proposed moving "A" to wiki/b.md (renamed "B"); links in 3 page(s) repointed.'
);
check(
	'move-page: PR title uses the arrow',
	movePage.commit.prTitle === 'Move wiki/a.md → wiki/b.md'
);
{
	const same = describeChange({
		kind: 'move-page',
		path: 'wiki/a.md',
		newPath: 'wiki/x/a.md',
		oldTitle: 'A',
		newTitle: 'A',
		repointed: 0,
		truncated: true
	});
	check(
		'move-page: same title, no rename clause',
		same.bullet === 'Moved "A" to `wiki/x/a.md`.' && !same.done.includes('renamed')
	);
	check(
		'move-page: truncation rides both replies',
		same.done.includes('only the first') && same.proposed.includes('only the first')
	);
}

const moveFolder = describeChange({
	kind: 'move-folder',
	folder: 'wiki/P',
	newFolder: 'wiki/Q',
	repointed: 2,
	truncated: false,
	keptMarkers: ['wiki/Q/.gitkeep', 'wiki/Q/index.md']
});
check('move-folder: bullet', moveFolder.bullet === 'Moved folder `wiki/P` to `wiki/Q`.');
check(
	'move-folder: a merge names what the destination kept',
	moveFolder.done ===
		'Moved folder "wiki/P" to wiki/Q. Merged into the existing "wiki/Q", which keeps its own .gitkeep, index.md. Links in 2 page(s) were repointed; the change was logged.'
);
check(
	'move-folder: no merge, no merge note',
	!describeChange({
		kind: 'move-folder',
		folder: 'a',
		newFolder: 'b',
		repointed: 0,
		truncated: false,
		keptMarkers: []
	}).done.includes('Merged')
);

const moveFile = describeChange({
	kind: 'move-file',
	path: 'wiki/img/a.png',
	newPath: 'wiki/img/b.png',
	repointed: 1,
	truncated: false
});
check('move-file: bullet', moveFile.bullet === 'Moved `wiki/img/a.png` to `wiki/img/b.png`.');
check(
	'move-file: done',
	moveFile.done ===
		'Moved "wiki/img/a.png" to wiki/img/b.png. Links in 1 page(s) were repointed; the change was logged.'
);

const delPage = describeChange({
	kind: 'delete-page',
	path: 'wiki/a.md',
	title: 'A',
	refs: refs(1),
	truncated: false
});
check('delete-page: bullet', delPage.bullet === 'Deleted "A" (`wiki/a.md`).');
check(
	'delete-page: done carries the still-linked note',
	delPage.done.startsWith(
		'Deleted "A" (wiki/a.md). The change was logged.\n\nHeads up: 1 page(s) still link to it:'
	)
);
check(
	'delete-page: PR',
	delPage.commit.prTitle === 'Delete A' && delPage.commit.branchPrefix === 'isomorphic/delete'
);

const delFolder = describeChange({
	kind: 'delete-folder',
	folder: 'wiki/P',
	pageCount: 1,
	refs: [],
	truncated: false
});
check(
	'delete-folder: singular page count',
	delFolder.bullet === 'Deleted folder `wiki/P` (1 page).'
);
check(
	'delete-folder: plural page count',
	describeChange({
		kind: 'delete-folder',
		folder: 'wiki/P',
		pageCount: 3,
		refs: [],
		truncated: false
	}).commit.message === 'Delete folder wiki/P (3 pages)\n\nDeletion logged.'
);
check(
	'delete-folder: the folder wording for linkers',
	describeChange({
		kind: 'delete-folder',
		folder: 'wiki/P',
		pageCount: 3,
		refs: refs(1),
		truncated: false
	}).done.includes('elsewhere still link into it')
);

const delFile = describeChange({
	kind: 'delete-file',
	path: 'wiki/img/a.png',
	refs: [],
	truncated: false
});
check('delete-file: bullet', delFile.bullet === 'Deleted `wiki/img/a.png`.');
check('delete-file: done', delFile.done === 'Deleted "wiki/img/a.png". The deletion was logged.');

// ---------------------------------------------------------------------------
console.log('\nInvariants across every operation');
// ---------------------------------------------------------------------------
const EVERY: Change[] = [
	{ kind: 'create', path: 'wiki/tools/a.md', title: 'A' },
	{ kind: 'update', path: 'wiki/a.md', label: 'A', notes: ['n'] },
	{
		kind: 'move-page',
		path: 'wiki/a.md',
		newPath: 'wiki/b.md',
		oldTitle: 'A',
		newTitle: 'A',
		repointed: 1,
		truncated: true
	},
	{
		kind: 'move-folder',
		folder: 'wiki/P',
		newFolder: 'wiki/Q',
		repointed: 1,
		truncated: true,
		keptMarkers: []
	},
	{ kind: 'move-file', path: 'a.png', newPath: 'b.png', repointed: 0, truncated: false },
	{ kind: 'delete-page', path: 'wiki/a.md', title: 'A', refs: refs(2), truncated: true },
	{ kind: 'delete-folder', folder: 'wiki/tools', pageCount: 2, refs: refs(2), truncated: false },
	{ kind: 'delete-file', path: 'a.png', refs: refs(1), truncated: false }
];
for (const c of EVERY) {
	const r = describeChange(c);
	check(
		`${c.kind}: a PROPOSED change never claims to be logged`,
		!/logged/i.test(r.proposed),
		r.proposed
	);
	check(`${c.kind}: a landed change says it was logged`, /logged/i.test(r.done), r.done);
	check(
		`${c.kind}: the bullet is one sentence ending in a period`,
		r.bullet.endsWith('.') && !r.bullet.includes('\n'),
		r.bullet
	);
	check(
		`${c.kind}: the PR body says who proposed it`,
		r.commit.prBody?.endsWith('Proposed via the Isomorphic brain tools.') === true
	);
	check(
		`${c.kind}: the branch prefix is namespaced`,
		r.commit.branchPrefix?.startsWith('isomorphic/') === true
	);
	check(
		`${c.kind}: no em-dash in what a person reads`,
		![r.bullet, r.done, r.proposed, r.commit.message].some((s) => s.includes('—'))
	);
}

// ===========================================================================
// Commit attribution (src/lib/brain-repo.ts): whose name a write carries in the
// brain's history.
// ===========================================================================

console.log('\ncommitAuthorFor: how a human edit is attributed in git history');
// It decides what `git blame` shows for every write a person makes.
check(
	'the app_users row wins, since its address is the verified one',
	commitAuthorFor({ name: 'Ada', email: 'ada@example.com' }, 'token@example.com')?.email ===
		'ada@example.com'
);
check(
	'the token email is the fallback when there is no row yet',
	commitAuthorFor(null, 'token@example.com')?.email === 'token@example.com'
);
check(
	'...and when the row carries no address',
	commitAuthorFor({ name: 'Ada', email: null }, 'token@example.com')?.email === 'token@example.com'
);
check(
	'no address anywhere means no attribution, so the App authors instead',
	commitAuthorFor(null, '') === undefined
);
check(
	'whitespace is trimmed rather than written into history',
	commitAuthorFor({ name: '  Ada  ', email: '  ada@example.com  ' }, '')?.name === 'Ada'
);
check(
	'a whitespace-only address counts as none',
	commitAuthorFor({ name: 'Ada', email: '   ' }, '   ') === undefined
);

console.log('\ngithubNoreplyAuthor: the GitHub-identity attribution rule');
// The rule for a path with no app_users row to read. The format is GitHub's
// canonical noreply form, and getting it wrong is silent: the commit still lands, it
// just attributes to nobody, on every write that identity makes.
check('the name is the login', githubNoreplyAuthor(1234, 'ada')?.name === 'ada');
check(
	'no login means no attribution, so the App authors instead',
	githubNoreplyAuthor(1234, null) === undefined
);
check('...and an empty login too', githubNoreplyAuthor(1234, '') === undefined);
check(
	'a whitespace-only login counts as none, never as a blank address',
	githubNoreplyAuthor(1234, '   ') === undefined
);
check(
	'a padded login is trimmed on both sides of the address',
	githubNoreplyAuthor(7, '  ada  ')?.email === '7+ada@users.noreply.github.com'
);

console.log('\nvalidCommitAuthor: WHETHER a computed attribution is usable');
// The guard the other two rules feed into. It decides whether a commit carries a
// human at all: createCommit rejects a garbage email, and a bad value is worse than
// falling back to the App author.
check(
	'a well-formed author is kept',
	validCommitAuthor({ name: 'Ada', email: 'ada@example.com' })?.email === 'ada@example.com'
);
check('no author at all is undefined, not a throw', validCommitAuthor(undefined) === undefined);
check(
	'a blank name is refused: git blame on an empty string helps nobody',
	validCommitAuthor({ name: '   ', email: 'ada@example.com' }) === undefined
);
check(
	'an address with no @ is refused rather than sent to createCommit',
	validCommitAuthor({ name: 'Ada', email: 'not-an-email' }) === undefined
);
check(
	'...and one with no dot in the domain',
	validCommitAuthor({ name: 'Ada', email: 'ada@localhost' }) === undefined
);
check(
	'...and one carrying whitespace inside it',
	validCommitAuthor({ name: 'Ada', email: 'ada @example.com' }) === undefined
);
{
	const a = validCommitAuthor({ name: '  Ada  ', email: '  ada@example.com  ' });
	check(
		'both sides are trimmed, so padding never reaches history',
		a?.name === 'Ada' && a?.email === 'ada@example.com'
	);
}

// The three rules COMPOSE: the two that decide WHO both hand their answer to this
// one, so a tightening here silently unattributes an entire identity path.
check(
	'what commitAuthorFor produces survives the guard',
	validCommitAuthor(commitAuthorFor({ name: 'Ada', email: 'ada@example.com' }, ''))?.name === 'Ada'
);
check(
	'a person with no name is attributed under their address, not dropped',
	validCommitAuthor(commitAuthorFor({ name: null, email: 'ada@example.com' }, ''))?.name ===
		'ada@example.com'
);
check(
	'the GitHub noreply address survives the guard, + and all',
	validCommitAuthor(githubNoreplyAuthor(1234, 'ada'))?.email ===
		'1234+ada@users.noreply.github.com',
	'a stricter email pattern here would silently unattribute every GitHub-identity commit'
);

{
	const entry = {
		date: '2026-01-02T03:04:05Z',
		authorName: 'Ada',
		message: 'Edit X',
		shortSha: 'abc1234'
	};
	const base = { scope: 'the brain', logPath: 'wiki/log.md' };
	const none = activityText({ ...base, entries: [], history: false });
	check(
		'activity: a store without history says so and points at the log',
		/keeps no change history/.test(none) &&
			none.includes('wiki/log.md') &&
			!/No recorded/.test(none),
		none
	);
	check(
		'activity: a store with history and no changes says none are recorded',
		activityText({ ...base, entries: [], history: true }) ===
			'No recorded changes for the brain yet.'
	);
	check(
		'activity: changes are listed by day and author',
		activityText({ ...base, entries: [entry], history: true }).includes(
			'- 2026-01-02 — Ada: Edit X (abc1234)'
		)
	);
}

// Weekly activity is dated by occurrence, never the last edit.
{
	const end = '2026-03-03';
	const table = 'wiki/records/interactions';
	const row = (key: string, date: string) =>
		`## ${key}\n\n- occurred_at: ${date}\n- subject: [[Ada]], [[Jay]]\n- gist: Two people, one call\n\nNotes span\nlines.\n\n`;
	const meeting = 'wiki/Meetings/2026-02-25 Planning.md';
	const files = new Map([
		[
			table + '.md',
			'---\ntype: Record Table\n---\n# Schema\n```okf-table\nfield: occurred_at (date, required)\n```'
		],
		[
			table + '/2026-02.md',
			row('old', '2026-02-24') + row('mail:123', '2026-02-25') + row('bad', '2026-02-29')
		],
		[
			table + '/2026-03.md',
			row('mail:123', '2026-03-01') +
				row('future', '2026-03-04') +
				row('meeting:9', end) +
				'```md\n' +
				row('example', end) +
				'```'
		],
		[
			meeting,
			'---\nupdated: 2026-05-02\n---\n## Decisions\n### Pricing\n1. Keep pricing.\n\n## Action items\n- [x] Closed\n- [ ] Ask for evidence.\n\n## Next steps\n- [Owner] Review.\n## Details\n- Unrelated'
		],
		['meetings/transcripts/2026-03-02.md', '## Decisions\n- Duplicate'],
		['people/2026-03-02.md', '## Decisions\n- Not a meeting']
	]);
	const paths = weeklySources([...files.keys()], end);
	check(
		'weekly body reads exclude record files and transcripts',
		paths.length === 1 && paths.includes(meeting)
	);
	const items = weeklyCandidates(files, end);
	const march = table + '/2026-03.md';
	const { rows } = readShard(march, files.get(march)!);
	check(
		'multi-party links and prose survive and fenced headings are inert',
		rows.length === 3 &&
			rows[2].key === 'meeting:9' &&
			rows[2].prose.startsWith('Notes span\nlines.') &&
			rows[2].fields.subject.includes('[[Jay]]')
	);
	check(
		'meeting candidates keep decisions and open next steps only',
		items.map((i) => i.text).join('|') === 'Keep pricing.|Ask for evidence.|[Owner] Review.',
		JSON.stringify(items)
	);
}
{
	const recordWindow = async () => ({ total: 0, skipped: 0, rows: [] });
	const paths = Array.from({ length: 4998 }, (_, i) => `people/${i}.md`);
	paths.push('meetings/2026-05-01-a.md', 'meetings/2026-05-01-b.md');
	const listPages = async () => paths.map((path) => ({ path, title: path }));
	let loaded = 0;
	const report = await weeklyReview(
		{
			listPages,
			recordWindow,
			pageContents: async (selected, maxBytes) => {
				loaded += selected.length;
				check('weekly body reads set a storage-side byte limit', maxBytes === 128 * 1024);
				return new Map([
					[selected[0], '## Decisions\n' + '- First meeting\n'.repeat(25)],
					[selected[1], '## Action items\n- Second meeting']
				]);
			}
		},
		'2026-05-01'
	);
	check(
		'weekly review explains table capture',
		report.includes('sync_records') && report.includes('review: true')
	);
	check(
		'a large brain loads only relevant bodies and shares the preview between sources',
		loaded === 2 &&
			report.includes('Second meeting') &&
			report.includes('Showing 20 of 26') &&
			report.split('First meeting').length === 20
	);
	const missing = await weeklyReview(
		{ listPages, recordWindow, pageContents: async () => new Map() },
		'2026-05-01'
	);
	check(
		'an oversized or missing body never produces a false empty week',
		missing.includes('incomplete') && missing.includes('2026-05-01-a.md')
	);
	paths.push(...Array.from({ length: 51 }, (_, i) => `meetings/2026-05-01-${i}.md`));
	const overflow = await weeklyReview(
		{
			listPages,
			recordWindow,
			pageContents: async () => {
				throw new Error('too many bodies');
			}
		},
		'2026-05-01'
	);
	check(
		'a week over budget is reported before loading any bodies',
		overflow.includes('incomplete')
	);
}

done();
