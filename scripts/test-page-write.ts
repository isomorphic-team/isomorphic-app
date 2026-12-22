// Golden test for what write_page decides, all of it pure: no D1, no GitHub.
//
//   pnpm test:page-write
//
// 1. Partial body edits (src/lib/page-patch.ts): append, ordered find/replace,
//    the exactly-once anchor rule, and the refusal to anchor on generated
//    okf-view snapshot text.
// 2. Frontmatter `fields` (page-patch.ts): merge-patch semantics, the key names
//    that survive a read back, the managed keys that route to their own
//    arguments, and the nested-YAML refusal.
// 3. The decisions in src/lib/page-write.ts: `checkPageWrite` (refusals before
//    the repository is read), `planPageWrite` (create, update or refuse against
//    the page as the branch holds it), and `composeCreate` / `composeUpdate`
//    (the file that gets written).
import {
	applyPageEdits,
	applyFieldPatch,
	nearMiss,
	validateFieldPatch,
	MANAGED_FIELD_KEYS,
	OKF_PAGE_STATUSES
} from '../src/lib/page-patch.ts';
import { parseFrontmatter, withFrontmatter, type Frontmatter } from '../src/lib/wiki.ts';
import { SNAPSHOT_BEGIN, SNAPSHOT_END } from '../src/lib/view-directives.ts';
import {
	checkPageWrite,
	planPageWrite,
	composeCreate,
	composeUpdate,
	isPatching,
	addedText,
	type PageWriteArgs
} from '../src/lib/page-write.ts';
import { parsePaths } from '../src/lib/brain-config.ts';
import { describeChange, expectationNote, hasDeadlinePhrase } from '../src/lib/change-record.ts';
import { RECORD_VIEW } from '../src/lib/view-directives.ts';

import { checker } from './check.ts';

const { check, done } = checker('page-write checks');

const BODY = `# Key documents

Our four systems:

- Ingest, which pulls records in.
- Index, which makes them searchable.
- Views, which renders them.
- Sync, which pushes them back.

Ask the platform team for access.`;

// ---------- append ----------
{
	const r = applyPageEdits(BODY, { append: '## See also\n\n- [Systems](../systems/index.md)' });
	check('append: ok', r.ok);
	if (r.ok) {
		check('append: original body intact', r.body.startsWith(BODY));
		check(
			'append: addition lands at the end',
			r.body.trimEnd().endsWith('[Systems](../systems/index.md)')
		);
		check('append: one blank line between', r.body.includes('access.\n\n## See also'));
		check('append: single trailing newline', r.body.endsWith('\n') && !r.body.endsWith('\n\n'));
		check('append: summary counts lines', r.summary === '3 lines appended', r.summary);
	}
}
{
	// Appending twice must not stack blank lines (the write path is idempotent-ish).
	const once = applyPageEdits(BODY, { append: 'One.' });
	const twice = once.ok ? applyPageEdits(once.body, { append: 'Two.' }) : once;
	check(
		'append: repeatable without blank-line drift',
		twice.ok && twice.body.includes('One.\n\nTwo.\n')
	);
}
check('append: empty is refused', !applyPageEdits(BODY, { append: '   ' }).ok);

// ---------- edits ----------
{
	const r = applyPageEdits(BODY, {
		edits: [
			{
				find: '- Ingest, which pulls records in.',
				replace: '- [Ingest](ingest.md), which pulls records in.'
			}
		]
	});
	check('edit: ok', r.ok);
	if (r.ok) {
		check(
			'edit: replacement applied',
			r.body.includes('- [Ingest](ingest.md), which pulls records in.')
		);
		check('edit: rest of the page untouched', r.body.includes('Ask the platform team for access.'));
		check('edit: nothing else rewritten', r.body.split('\n').length === BODY.split('\n').length);
		check('edit: summary', r.summary === '1 replacement made', r.summary);
	}
}
{
	// Several edits in one save, applied in order, each seeing the previous result.
	const r = applyPageEdits(BODY, {
		edits: [
			{ find: 'Index, which', replace: '[Index](index.md), which' },
			{
				find: '[Index](index.md), which makes them searchable.',
				replace: '[Index](index.md) makes them searchable.'
			}
		]
	});
	check(
		'edits: applied in order, compounding',
		r.ok && r.body.includes('[Index](index.md) makes them searchable.')
	);
	check(
		'edits: summary pluralizes',
		r.ok && r.summary === '2 replacements made',
		r.ok ? r.summary : ''
	);
}
{
	const r = applyPageEdits(BODY, { edits: [{ find: 'which', replace: 'that' }] });
	check('edit: ambiguous anchor refused', !r.ok);
	check(
		'edit: ambiguity error counts matches',
		!r.ok && r.error.includes('4 times'),
		!r.ok ? r.error : ''
	);
}
{
	const r = applyPageEdits(BODY, { edits: [{ find: 'nonexistent text', replace: 'x' }] });
	check('edit: missing anchor refused', !r.ok);
	check(
		'edit: not-found error quotes the anchor',
		!r.ok && r.error.includes('nonexistent text'),
		!r.ok ? r.error : ''
	);
}
check(
	'edit: empty find refused',
	!applyPageEdits(BODY, { edits: [{ find: '', replace: 'x' }] }).ok
);

// ---------- why an edit failed: the usage reason, and the near-miss hint ----------
{
	const reasonOf = (r: ReturnType<typeof applyPageEdits>) => (r.ok ? 'ok' : r.reason);
	check(
		'reason: a missing anchor is `anchor`',
		reasonOf(applyPageEdits(BODY, { edits: [{ find: 'nonexistent text', replace: 'x' }] })) ===
			'anchor'
	);
	check(
		'reason: an ambiguous anchor is `anchor`',
		reasonOf(applyPageEdits(BODY, { edits: [{ find: 'which', replace: 'that' }] })) === 'anchor'
	);
	check(
		'reason: an empty find is `invalid`, not an anchor miss',
		reasonOf(applyPageEdits(BODY, { edits: [{ find: '', replace: 'x' }] })) === 'invalid'
	);
	check(
		'reason: an empty append is `invalid`',
		reasonOf(applyPageEdits(BODY, { append: ' ' })) === 'invalid'
	);
	check(
		'reason: a field patch refusal is `invalid`',
		(() => {
			const r = applyFieldPatch({}, { 'bad key': 'x' });
			return !r.ok && r.reason === 'invalid';
		})()
	);

	// A whole table row re-quoted with one digit wrong: the failure the hint is for.
	const table =
		'| Date | Total |\n|---|---|\n| 2026-01-02 | 412,300 |\n| 2026-01-05 | 398,516 |\n\nFootnote.';
	const r = applyPageEdits(table, {
		edits: [{ find: '| 2026-01-05 | 398,561 |', replace: 'x' }]
	});
	const error = r.ok ? '' : r.error;
	check(
		'near miss: says how much of the anchor matched',
		error.includes('The first 20 of its 24 characters match the page'),
		error
	);
	check(
		'near miss: shows the page side and the sent side of the difference',
		error.includes('the page has "16 |') && error.includes('where you wrote "61 |"'),
		error
	);
	check('near miss: advises a short anchor', error.includes('Use a short anchor'), error);

	check(
		'near miss: a whitespace difference is visible',
		nearMiss('Ask the platform team for access.', 'Ask the platform team\nfor access.').includes(
			'"\\nfor access."'
		)
	);
	check(
		'near miss: an anchor running past the end of the page says the page ends',
		nearMiss('Ask the platform team.', 'Ask the platform team. Then wait.').includes(
			'the page ends'
		)
	);
	check(
		'near miss: nothing when too little matches to point anywhere',
		nearMiss(BODY, 'Completely different text') === ''
	);
}
{
	// An edit that fails leaves NOTHING applied, including earlier edits in the batch.
	const r = applyPageEdits(BODY, {
		edits: [
			{ find: 'Ingest, which', replace: 'Ingest, that' },
			{ find: 'no such line', replace: 'x' }
		]
	});
	check('edits: a failing edit aborts the whole batch', !r.ok);
}
{
	const r = applyPageEdits(BODY, {
		edits: [{ find: '\nAsk the platform team for access.', replace: '' }]
	});
	check('edit: empty replace deletes', r.ok && !r.body.includes('Ask the platform'));
}

// ---------- generated okf-view snapshots are not editable anchors ----------
const WITH_SNAPSHOT = `# Systems

\`\`\`okf-view
kind: folders
under: wiki/systems
\`\`\`

${SNAPSHOT_BEGIN}
| Folder | Description |
| --- | --- |
| [Ingest](ingest/index.md) | Pulls records in. |
${SNAPSHOT_END}

Maintained by the platform team.`;
{
	const r = applyPageEdits(WITH_SNAPSHOT, {
		edits: [
			{ find: '| [Ingest](ingest/index.md) | Pulls records in. |', replace: '| Ingest | gone |' }
		]
	});
	check('snapshot: anchor inside a snapshot is refused', !r.ok);
	check(
		'snapshot: error explains it is regenerated',
		!r.ok && r.error.includes('okf-view snapshot'),
		!r.ok ? r.error : ''
	);
}
{
	// The same text outside the snapshot is a perfectly good anchor.
	const r = applyPageEdits(WITH_SNAPSHOT, {
		edits: [{ find: 'Maintained by the platform team.', replace: 'Maintained by platform.' }]
	});
	check(
		'snapshot: text outside the region still edits',
		r.ok && r.body.includes('Maintained by platform.')
	);
	check(
		'snapshot: region left byte-identical',
		r.ok && r.body.includes(`${SNAPSHOT_BEGIN}\n| Folder | Description |`)
	);
}
{
	// A directive edit (what an agent SHOULD do to change a view) is untouched by the guard.
	const r = applyPageEdits(WITH_SNAPSHOT, {
		edits: [{ find: 'under: wiki/systems', replace: 'under: wiki/platform' }]
	});
	check(
		'snapshot: the okf-view directive itself is editable',
		r.ok && r.body.includes('under: wiki/platform')
	);
}
{
	// Appending to a page whose body ENDS in a snapshot must not land inside it.
	const endsWithSnapshot = `# S\n\n${SNAPSHOT_BEGIN}\ngenerated\n${SNAPSHOT_END}`;
	const r = applyPageEdits(endsWithSnapshot, { append: 'Footnote.' });
	check(
		'snapshot: append lands after the region',
		r.ok && r.body.trimEnd().endsWith(`${SNAPSHOT_END}\n\nFootnote.`)
	);
}

// ---------- neither argument ----------
check('nothing to do is an error', !applyPageEdits(BODY, {}).ok);
check('empty edits array is an error', !applyPageEdits(BODY, { edits: [] }).ok);

// =====================================================================
// fields: frontmatter merge-patch
// =====================================================================

check(
	'OKF lifecycle vocabulary is shared by the tool and app',
	OKF_PAGE_STATUSES.join('|') === 'draft|stable|deprecated'
);

const PAGE = `---
title: Ship the importer
type: Todo
status: published
owner: ana
tags:
  - backlog
  - q3
updated: 2026-08-01
---

Body text that must never move.`;

// A page carrying OKF provenance the flat parser deliberately does not model.
const NESTED = `---
title: Quarterly numbers
sources:
  - resource: crm/export.csv
    title: CRM export
generated: |
  by: etl
  at: 2026-08-01
---

Body.`;

function fmOf(md: string): Frontmatter {
	const { frontmatter } = parseFrontmatter(md);
	if (!frontmatter) throw new Error('fixture has no frontmatter');
	return frontmatter;
}

// ---------- setting and removing ----------
{
	const r = applyFieldPatch(fmOf(PAGE), { done: '2026-08-10', owner: null });
	check('fields: ok', r.ok);
	if (r.ok) {
		check('fields: new key set', r.frontmatter.done === '2026-08-10');
		check('fields: null removes', !('owner' in r.frontmatter));
		check('fields: untouched keys survive', r.frontmatter.type === 'Todo');
		check(
			'fields: lists survive untouched',
			JSON.stringify(r.frontmatter.tags) === JSON.stringify(['backlog', 'q3'])
		);
		check('fields: summary names both halves', r.summary === 'set done; removed owner', r.summary);
		check('fields: changed counts both', r.changed === 2, String(r.changed));
	}
}

// ---------- value shapes ----------
{
	const r = applyFieldPatch(fmOf(PAGE), { priority: 2, blocked: false, tags: ['done', 'q3'] });
	check('fields: numbers become text', r.ok && r.frontmatter.priority === '2');
	check('fields: booleans become text', r.ok && r.frontmatter.blocked === 'false');
	check(
		'fields: a list replaces a list',
		r.ok && JSON.stringify(r.frontmatter.tags) === JSON.stringify(['done', 'q3'])
	);
}
{
	const r = applyFieldPatch(fmOf(PAGE), { note: '' });
	check('fields: empty string is a value, not a removal', r.ok && r.frontmatter.note === '');
}

// ---------- idempotence ----------
{
	const r = applyFieldPatch(fmOf(PAGE), { owner: 'ana' });
	check('fields: an unchanged value counts as no change', r.ok && r.changed === 0);
	const n = applyFieldPatch(fmOf(PAGE), { priority: 2 });
	const again = n.ok ? applyFieldPatch(n.frontmatter, { priority: '2' }) : null;
	check('fields: 2 and "2" are the same value', !!again && again.ok && again.changed === 0);
	const gone = applyFieldPatch(fmOf(PAGE), { nope: null });
	check('fields: removing an absent key changes nothing', gone.ok && gone.changed === 0);
}

// ---------- key names must survive a read ----------
for (const bad of ['due date', 'due.date', 'due:date', '', 'dûe']) {
	const r = applyFieldPatch(fmOf(PAGE), { [bad]: 'x' });
	check(`fields: rejects the unreadable key ${JSON.stringify(bad)}`, !r.ok);
}
check(
	'fields: accepts letters, digits, dash, underscore',
	applyFieldPatch(fmOf(PAGE), {
		'due_date-2': 'x'
	}).ok
);

// ---------- managed keys route to their own arguments ----------
for (const key of MANAGED_FIELD_KEYS) {
	const r = applyFieldPatch(fmOf(PAGE), { [key]: 'x' });
	check(`fields: refuses the managed key "${key}"`, !r.ok);
	if (!r.ok)
		check(
			`fields: ...and names the argument to use instead`,
			/argument|automatically/.test(r.error),
			r.error
		);
}

// ---------- nested YAML is never flattened ----------
{
	const set = applyFieldPatch(fmOf(NESTED), { sources: 'crm/export.csv' });
	check('fields: refuses to overwrite a nested block', !set.ok);
	const drop = applyFieldPatch(fmOf(NESTED), { generated: null });
	check('fields: refuses to remove a nested block', !drop.ok);
	const beside = applyFieldPatch(fmOf(NESTED), { done: 'yes' });
	check('fields: writes alongside a nested block happily', beside.ok);
	if (beside.ok) {
		// The bug this guards: any writer that flattens these loses provenance on save.
		check(
			'fields: ...and the block round-trips byte for byte',
			withFrontmatter(beside.frontmatter, 'Body.').includes(
				'sources:\n  - resource: crm/export.csv\n    title: CRM export'
			),
			withFrontmatter(beside.frontmatter, 'Body.')
		);
	}
}

// ---------- a write leaves the frontmatter it was not asked about ----------
{
	const KEPT = [
		'usage_window: { from: "2026-06-01", to: "2026-06-30" } # first month',
		'tags:\n- "a, b"\n- c',
		'code: "007"'
	].join('\n');
	const page = `---\ntype: Metric\ntitle: Revenue\n${KEPT}\n---\n\nBody.\n`;
	const FM = `type: Metric\ntitle: Revenue\n${KEPT}\n`;
	const writes: [string, Parameters<typeof composeUpdate>[2]][] = [
		['fields', { fields: { owner: 'sam' } }],
		['a patched body', { rawBody: 'New body.' }],
		['a replaced body', { content: 'New body.' }],
		['content carrying the same frontmatter', { content: page }],
		['a status change', { status: 'deprecated' }]
	];
	for (const [name, args] of writes) {
		const u = composeUpdate('wiki/revenue.md', page, args, '2026-12-14', 24);
		check(`kept lines: ${name}`, u.ok && u.content.includes(FM), u.ok ? u.content : u.error);
	}
	const created = composeCreate('wiki/revenue.md', { content: page }, '2026-12-14');
	check(
		'kept lines: a create keeps what the content supplied',
		created.ok && KEPT.split('\n').every((l) => created.content.split('\n').includes(l)),
		created.ok ? created.content : created.error
	);
	const flow = applyFieldPatch(fmOf(page), { usage_window: 'june' });
	check('fields: refuses to overwrite a one-line mapping', !flow.ok);
}

// ---------- new text does not keep an old check ----------
{
	const GEN = 'generated: { by: agent/1, at: "2026-06-20T22:53:05Z" }\n';
	const VER = 'verified: { by: "human:x", at: "2026-06-25T09:00:00Z" }\n';
	const NOW = new Date('2026-12-14T10:30:00.123Z');
	const STAMP = 'generated: { by: "process:isomorphic", at: "2026-12-14T10:30:00Z" }';
	const page = (fm: string, body = 'Body.') => `---\ntype: Metric\n${fm}---\n\n${body}\n`;
	const write = (existing: string, args: Parameters<typeof composeUpdate>[2]) => {
		const u = composeUpdate('wiki/r.md', existing, args, '2026-12-14', 24, NOW);
		if (!u.ok) throw new Error(u.error);
		return { text: u.content, notes: u.notes.join('; ') };
	};
	const edited = write(page(GEN + VER), { rawBody: 'New body.' });
	check('generated: a body edit re-dates it', edited.text.includes(STAMP), edited.text);
	check('generated: the verification stays as history', edited.text.includes(VER), edited.text);
	check('generated: the reply says the check no longer counts', /unverified/.test(edited.notes));
	const onlyVerified = write(page(VER), { content: 'New body.' });
	check('generated: added when only `verified` is there', onlyVerified.text.includes(STAMP));
	const unmarked = write(page(GEN), { rawBody: 'New body.' });
	check('generated: no note on a page nobody verified', !/verified/.test(unmarked.notes));
	const meta = write(page(GEN + VER), { fields: { owner: 'sam' } });
	check('generated: a metadata edit leaves it', meta.text.includes(GEN), meta.text);
	const same = write(page(GEN + VER), { content: page(GEN + VER) });
	check('generated: an identical body leaves it', same.text.includes(GEN), same.text);
	const own = 'generated: { by: agent/2, at: "2026-12-14T10:00:00Z" }\n';
	const supplied = write(page(GEN + VER), { content: page(own, 'New body.') });
	check("generated: the caller's own wins", supplied.text.includes(own), supplied.text);
	const copied = write(page(GEN + VER), { content: page(GEN + VER, 'New body.') });
	check('generated: the old one sent back is still re-dated', copied.text.includes(STAMP));
	const plain = write(page(''), { rawBody: 'New body.' });
	check('generated: never added to a page that tracks neither', !plain.text.includes('generated'));
}

// ---------- an empty patch says nothing ----------
check('fields: an empty patch is an error', !applyFieldPatch(fmOf(PAGE), {}).ok);
check('fields: validate agrees before any page is fetched', validateFieldPatch({}) !== null);
check('fields: validate passes a good patch', validateFieldPatch({ done: 'yes' }) === null);

// ---------------------------------------------------------------------------
console.log('\nwrite_page: what it decides before the repository is read (checkPageWrite)');
// ---------------------------------------------------------------------------
// wiki/ is content, raw/ is source, wiki/log.md is the changelog.
const POLICY = { paths: parsePaths({}) };
// A refusal pins its message AND the category the usage counters record for it.
const refuses = (
	r: { ok: boolean; error?: string; reason?: string },
	text: string,
	reason: string
) => !r.ok && (r as { error: string }).error.includes(text) && r.reason === reason;
{
	const ok = checkPageWrite({ path: ' /wiki/a.md', content: 'x' }, POLICY);
	check('check: the target is normalized', ok.ok && ok.target === 'wiki/a.md');
	check(
		'check: a non-.md path',
		refuses(checkPageWrite({ path: 'wiki/a' }, POLICY), 'must end in .md', 'invalid')
	);
	check(
		'check: content AND a patch is refused, not one silently dropped',
		refuses(
			checkPageWrite({ path: 'wiki/a.md', content: 'x', append: 'y' }, POLICY),
			'not both',
			'invalid'
		)
	);
	check(
		'check: an EMPTY edits list is not a patch, so content alone passes',
		checkPageWrite({ path: 'wiki/a.md', content: 'x', edits: [] }, POLICY).ok
	);
	check(
		'check: source material',
		refuses(checkPageWrite({ path: 'raw/a.md' }, POLICY), 'source material', 'invalid')
	);
	check(
		'check: the changelog',
		refuses(checkPageWrite({ path: 'wiki/log.md' }, POLICY), 'maintained automatically', 'invalid')
	);
	check(
		'check: outside content is NOT refused yet (an existing page there stays updatable)',
		checkPageWrite({ path: 'README.md', content: 'x' }, POLICY).ok
	);
	check(
		'check: a bad field patch is refused before any read',
		refuses(
			checkPageWrite({ path: 'wiki/a.md', fields: { 'due date': 'x' } }, POLICY),
			'due date',
			'invalid'
		)
	);

	// Managed keys in `fields` act as the arguments that own them.
	const fold = (args: Omit<PageWriteArgs, 'path'>) =>
		checkPageWrite({ path: 'wiki/a.md', ...args }, POLICY);
	{
		const r = fold({
			append: 'x',
			fields: { title: 'T', type: 'Note', description: 'D', status: 'stable', outcome: 'Met' }
		});
		check(
			'fold: managed keys become arguments, and the rest stay fields',
			r.ok &&
				r.args.title === 'T' &&
				r.args.type === 'Note' &&
				r.args.description === 'D' &&
				r.args.status === 'stable' &&
				r.args.append === 'x' &&
				JSON.stringify(r.args.fields) === '{"outcome":"Met"}' &&
				r.notes.length === 0,
			JSON.stringify(r)
		);
	}
	{
		const given = { updated: '2026-01-01', owner: 'ana' };
		const r = fold({ fields: given });
		check(
			'fold: `updated` is dropped with a note',
			r.ok && JSON.stringify(r.args.fields) === '{"owner":"ana"}' && /updated/.test(r.notes[0]),
			JSON.stringify(r)
		);
		check("fold: the caller's object is not changed", given.updated === '2026-01-01');
	}
	check(
		'fold: only managed keys leaves no empty patch behind',
		(() => {
			const r = fold({ fields: { status: 'draft' } });
			return r.ok && r.args.fields === undefined && r.args.status === 'draft';
		})()
	);
	check(
		'fold: the same value in both places passes',
		fold({ title: 'T', fields: { title: 'T' } }).ok
	);
	check(
		'fold: different values are refused, not silently picked',
		refuses(fold({ title: 'T', fields: { title: 'U' } }), 'given twice', 'invalid')
	);
	check(
		'fold: a removal is refused',
		refuses(fold({ fields: { title: null } }), 'cannot be removed', 'invalid')
	);
	check(
		'fold: a list is refused',
		refuses(fold({ fields: { type: ['a'] } }), 'non-empty text', 'invalid')
	);
	check(
		'fold: empty text is refused',
		refuses(fold({ fields: { description: ' ' } }), 'non-empty text', 'invalid')
	);
	check(
		'fold: a status outside the lifecycle is refused, listing the valid ones',
		refuses(fold({ fields: { status: 'in progress' } }), 'draft, stable, deprecated', 'invalid')
	);
	check('fold: an empty patch is still an error', !fold({ fields: {} }).ok);
	check('isPatching: append', isPatching({ append: '' }));
	check('isPatching: edits', isPatching({ edits: [{ find: 'a', replace: 'b' }] }));
	check('isPatching: neither', !isPatching({}));
}

// ---------------------------------------------------------------------------
console.log('\nwrite_page: create, update, or refuse (planPageWrite)');
// ---------------------------------------------------------------------------
{
	const PAGE_NOW = { content: `---\ntitle: A\n---\n\n${BODY}`, version: 'sha-now' };
	const plan = (
		args: Omit<PageWriteArgs, 'path'>,
		existing: typeof PAGE_NOW | null,
		target = 'wiki/a.md'
	) => planPageWrite({ path: target, ...args }, target, existing, POLICY);

	check(
		'plan: a new path with content is a create',
		(() => {
			const p = plan({ content: 'x' }, null);
			return p.ok && p.kind === 'create';
		})()
	);
	check(
		'plan: mode create on a new path',
		(() => {
			const p = plan({ content: 'x', mode: 'create' }, null);
			return p.ok && p.kind === 'create';
		})()
	);
	check(
		'plan: mode update on a MISSING page is refused',
		refuses(plan({ content: 'x', mode: 'update' }, null), 'does not exist', 'not_found')
	);
	check(
		'plan: append to a missing page is refused, naming the verb',
		refuses(plan({ append: 'x' }, null), 'nothing to append to', 'not_found')
	);
	check(
		'plan: edits to a missing page is refused, naming the verb',
		refuses(plan({ edits: [{ find: 'a', replace: 'b' }] }, null), 'nothing to edit', 'not_found')
	);
	check(
		'plan: a new page OUTSIDE content is refused here',
		refuses(plan({ content: 'x' }, null, 'README.md'), 'outside', 'invalid')
	);
	check(
		'plan: an existing page outside content is still updatable',
		(() => {
			const p = plan({ content: 'x' }, PAGE_NOW, 'README.md');
			return p.ok && p.kind === 'update';
		})()
	);

	// read_page shows the frontmatter, and `edits` match only the body.
	const FM_PAGE = {
		content: `---\ntype: Client\ndescription: "Client: 6 of 6 done"\nupdated: 2026-01-05\ntags:\n  - alpha\noutcome: Pending review\n---\n\n${BODY}`,
		version: 'v'
	};
	for (const [label, find, says] of [
		['a quoted line', 'description: "Client: 6 of 6 done"', '"description" argument'],
		['a stale value', 'description: Client. 5 of 5 done', '"description" argument'],
		['text inside a value', '6 of 6 done', '"description" argument'],
		['the updated date', 'updated: 2026-01-05', 'stamped automatically'],
		['a custom key', 'outcome: Pending review', '{"outcome": ...}'],
		['a list item', '- alpha', '{"tags": ...}']
	])
		check(
			`plan: an edit aimed at frontmatter (${label}) names the argument to use`,
			(() => {
				const p = plan({ edits: [{ find, replace: 'x' }] }, FM_PAGE);
				return refuses(p, says, 'anchor') && refuses(p, 'frontmatter', 'anchor');
			})(),
			JSON.stringify(plan({ edits: [{ find, replace: 'x' }] }, FM_PAGE))
		);
	check(
		'plan: a body miss, and a key the page does not have, keep the ordinary refusal',
		['nowhere on this page', 'priority: high'].every((find) =>
			refuses(plan({ edits: [{ find, replace: 'x' }] }, FM_PAGE), "Couldn't find", 'anchor')
		)
	);
	check(
		'plan: text in both the frontmatter and the body edits the body',
		(() => {
			const p = plan(
				{ edits: [{ find: 'Pending review', replace: 'Done' }] },
				{ ...FM_PAGE, content: `${FM_PAGE.content}\n\nPending review\n` }
			);
			return p.ok && p.kind === 'update' && p.rawBody!.endsWith('Done\n');
		})()
	);

	check(
		'plan: mode create on an existing page is the clobber guard',
		refuses(plan({ content: 'x', mode: 'create' }, PAGE_NOW), 'already exists', 'conflict')
	);
	check(
		'plan: a STALE sha is refused (the editor must not save over a newer version)',
		refuses(
			plan({ content: 'x', sha: 'sha-old' }, PAGE_NOW),
			'changed since you opened it',
			'conflict'
		)
	);
	check(
		'plan: the current sha passes',
		(() => {
			const p = plan({ content: 'x', sha: 'sha-now' }, PAGE_NOW);
			return p.ok && p.kind === 'update';
		})()
	);
	check(
		'plan: a stale partial revision tells the agent to reread before retrying',
		refusedRevision()
	);
	function refusedRevision() {
		const result = plan(
			{ edits: [{ find: 'one', replace: 'two' }], append: 'Rationale', sha: 'sha-old' },
			PAGE_NOW
		);
		return !result.ok && result.error.includes('read_page') && result.error.includes('review');
	}
	check('plan: an ordinary edit without sha passes', plan({ content: 'x' }, PAGE_NOW).ok);
	check(
		'plan: the clobber guard outranks the sha guard',
		refuses(
			plan({ content: 'x', mode: 'create', sha: 'sha-old' }, PAGE_NOW),
			'already exists',
			'conflict'
		)
	);
	check(
		'plan: nothing to update is refused',
		refuses(plan({}, PAGE_NOW), 'Nothing to update', 'invalid')
	);
	check(
		'plan: an empty edits list is still nothing',
		refuses(plan({ edits: [] }, PAGE_NOW), 'Nothing to update', 'invalid')
	);
	for (const [label, args] of [
		['title', { title: 'B' }],
		['type', { type: 'Note' }],
		['description', { description: 'd' }],
		['status', { status: 'draft' as const }],
		['fields', { fields: { done: 'yes' } }]
	] as const)
		check(
			`plan: a ${label}-only write is an update`,
			(() => {
				const p = plan(args, PAGE_NOW);
				return p.ok && p.kind === 'update' && p.rawBody === undefined;
			})()
		);

	const appended = plan({ append: 'Added.' }, PAGE_NOW);
	check(
		'plan: append is applied to the BODY of the page as it stands',
		appended.ok &&
			appended.kind === 'update' &&
			appended.rawBody?.includes(BODY) === true &&
			appended.rawBody.trimEnd().endsWith('Added.') &&
			!appended.rawBody.includes('title: A')
	);
	check(
		'plan: the patch summary rides along',
		appended.ok && appended.kind === 'update' && !!appended.changeSummary
	);
	check(
		'plan: an edit anchored in FRONTMATTER finds nothing, because only the body is searched',
		!plan({ edits: [{ find: 'title: A', replace: 'title: B' }] }, PAGE_NOW).ok
	);
}

// ---------------------------------------------------------------------------
console.log('\nwrite_page: the new file (composeCreate / composeUpdate)');
// ---------------------------------------------------------------------------
const TODAY = '2026-09-23';
{
	const c = composeCreate('wiki/notes/weekly.md', { content: '# Weekly Sync\n\nBody.' }, TODAY);
	check('create: title falls back to the H1, not the filename', c.ok && c.title === 'Weekly Sync');
	const note = composeCreate('wiki/vendors/index.md', { content: 'Body.' }, TODAY);
	check(
		'create: a folder note is titled by its folder, never "index"',
		note.ok && note.title === 'vendors'
	);
	const typed = composeCreate(
		'wiki/a.md',
		{ content: '---\ntype: Vendor\n---\nBody.', title: 'A' },
		TODAY
	);
	check(
		'create: a type the content declared is kept',
		typed.ok && fmOf(typed.content).type === 'Vendor'
	);
	check(
		'create: type leads the frontmatter',
		typed.ok && typed.content.startsWith('---\ntype: Vendor\ntitle: A')
	);
	const untyped = composeCreate('wiki/a.md', { content: 'Body.', title: 'A' }, TODAY);
	check('create: no type is invented', untyped.ok && !('type' in fmOf(untyped.content)));
	check('create: updated is stamped', untyped.ok && fmOf(untyped.content).updated === TODAY);
	const kept = composeCreate(
		'wiki/a.md',
		{ content: '---\nsources: [x]\nowner: ops\n---\nBody.', title: 'A' },
		TODAY
	);
	check(
		"create: the caller's own keys survive, including a managed NAME this call does not set",
		kept.ok && fmOf(kept.content).owner === 'ops' && 'sources' in fmOf(kept.content)
	);
	const explicit = composeCreate(
		'wiki/a.md',
		{ content: '---\ntitle: Old\n---\nBody.', title: 'New' },
		TODAY
	);
	check(
		'create: the title argument outranks the content',
		explicit.ok && fmOf(explicit.content).title === 'New'
	);
	const withFields = composeCreate(
		'wiki/a.md',
		{ content: 'Body.', title: 'A', fields: { owner: 'ops' }, status: 'draft' },
		TODAY
	);
	check('create: fields land at birth', withFields.ok && fmOf(withFields.content).owner === 'ops');
	check('create: the status is reported', withFields.ok && withFields.status === 'draft');
	check(
		'create: a bad field is refused',
		!composeCreate('wiki/a.md', { title: 'A', fields: { 'a b': 'x' } }, TODAY).ok
	);
}
{
	const PAGE_FM = `---\ntitle: A\nstatus: draft\nowner: ops\n---\n\nOne\nTwo\nThree`;
	const up = (args: Parameters<typeof composeUpdate>[2], existing = PAGE_FM, cap = 24) =>
		composeUpdate('wiki/a.md', existing, args, TODAY, cap);

	const meta = up({ status: 'stable' });
	check(
		'update: metadata-only keeps the body verbatim',
		meta.ok && meta.content.endsWith('One\nTwo\nThree')
	);
	check('update: other keys are preserved', meta.ok && fmOf(meta.content).owner === 'ops');
	check('update: a status change is reported', meta.ok && meta.statusChanged === 'stable');
	check(
		'update: the same status is not a change',
		(() => {
			const r = up({ status: 'draft' });
			return r.ok && r.statusChanged === undefined;
		})()
	);
	check('update: updated is stamped', meta.ok && fmOf(meta.content).updated === TODAY);

	const retitle = up({ title: 'B' });
	check(
		'update: a retitle names the old title, so its wikilinks get repointed',
		retitle.ok && retitle.retitledFrom === 'A' && retitle.label === 'B'
	);
	check(
		'update: the same title is not a retitle',
		(() => {
			const r = up({ title: 'A' });
			return r.ok && r.retitledFrom === undefined;
		})()
	);
	check(
		'update: a page with no title has no links to repoint',
		(() => {
			const r = up({ title: 'B' }, 'Plain body.');
			return r.ok && r.retitledFrom === undefined;
		})()
	);

	const clobber = up({ content: 'Just one line.' });
	check(
		'update: a whole-body replace SAYS what it replaced',
		clobber.ok && clobber.notes[0] === 'replaced the whole body (was 3 lines, now 1)'
	);
	check(
		'update: an identical replace says nothing',
		(() => {
			const r = up({ content: 'One\nTwo\nThree' });
			return r.ok && r.notes.length === 0;
		})()
	);
	check(
		'update: a patch reports its own summary instead',
		(() => {
			const r = up({ rawBody: 'x', changeSummary: 'appended 1 line', content: 'ignored' });
			return r.ok && r.notes[0] === 'appended 1 line';
		})()
	);
	check(
		'update: rawBody is never re-parsed for frontmatter',
		(() => {
			const r = up({ rawBody: '---\nnot: frontmatter\n---\nbody' });
			return r.ok && fmOf(r.content).not === undefined && r.content.includes('not: frontmatter');
		})()
	);
	check(
		'update: replacement content carrying frontmatter merges it',
		(() => {
			const r = up({ content: '---\nowner: eng\n---\nNew body.' });
			return r.ok && fmOf(r.content).owner === 'eng' && fmOf(r.content).title === 'A';
		})()
	);
	check(
		'update: a page without frontmatter stays without it',
		(() => {
			const r = up({ content: 'New body.' }, 'Old body.');
			return r.ok && r.content === 'New body.';
		})()
	);
	check(
		'update: ...unless the call sets a managed field',
		(() => {
			const r = up({ type: 'Note' }, 'Old body.');
			return r.ok && fmOf(r.content).type === 'Note';
		})()
	);
	check(
		'update: the label falls back to the path',
		(() => {
			const r = up({ content: 'x' }, 'Old body.');
			return r.ok && r.label === 'wiki/a.md';
		})()
	);

	const f = up({ fields: { team: 'core' } });
	check(
		'update: a field patch reports its summary',
		f.ok && f.notes.some((n) => n.includes('team'))
	);
	const capped = up({ fields: { team: 'core' } }, PAGE_FM, 3);
	check(
		'update: past the indexed-key cap, the reply says the field cannot be filtered on',
		capped.ok &&
			capped.notes.some((n) => n.startsWith('heads up:') && n.includes('only the first 3'))
	);
	check(
		'update: under the cap, no warning',
		f.ok && !f.notes.some((n) => n.startsWith('heads up:'))
	);
	check('update: a bad field is refused', !up({ fields: { title: 'x' } }).ok);
}

console.log('\nwrite_page: the commitment prompt (expectationNote)');
{
	const NOTE = 'check_at: YYYY-MM-DD';
	const create = (args: Parameters<typeof composeCreate>[1]) => {
		const c = composeCreate('wiki/decisions/pricing.md', args, TODAY);
		if (!c.ok) throw new Error('compose failed');
		return describeChange({
			kind: 'create',
			path: 'wiki/decisions/pricing.md',
			title: c.title,
			expectation: { frontmatter: c.frontmatter }
		});
	};
	const dec = create({ content: 'Raise the price.', title: 'Pricing', type: 'Decision' });
	check(
		'create: a Decision page without check_at carries the prompt in done',
		dec.done.includes(NOTE)
	);
	check('create: ... and in proposed', dec.proposed.includes(NOTE));
	const GUARD = 'does not already show its record (read it first)';
	check(
		'create: the note offers the record view with its guard, in done and proposed',
		[dec.done, dec.proposed].every((t) => t.includes(GUARD) && t.includes(RECORD_VIEW)),
		dec.proposed
	);
	check(
		'create: the note says the offer applies when this page links to the claim page',
		[dec.done, dec.proposed].every((t) => t.includes('If the tests field links to a claim page')),
		dec.done
	);
	check(
		'create: the record offer appears once per write',
		dec.done.split(RECORD_VIEW).length === 2 && dec.proposed.split(RECORD_VIEW).length === 2
	);
	check(
		'create: a Commitment type matches too, any case',
		create({ content: 'x', title: 'T', type: 'commitment' }).done.includes(NOTE)
	);
	check(
		'create: another type gets none',
		!create({ content: 'x', title: 'T', type: 'Meeting' }).done.includes(NOTE) &&
			!create({ content: 'x', title: 'T', type: 'Meeting' }).proposed.includes(NOTE)
	);
	check('create: no type gets none', !create({ content: 'x', title: 'T' }).done.includes(NOTE));
	check(
		'create: a check_at already set silences it',
		!create({
			content: 'x',
			title: 'T',
			type: 'Decision',
			fields: { check_at: '2026-12-01' }
		}).done.includes(NOTE)
	);
	check(
		'create: an outcome already set silences it',
		!create({
			content: 'x',
			title: 'T',
			type: 'Decision',
			fields: { outcome: 'held' }
		}).done.includes(NOTE)
	);

	const up = (
		fields: Record<string, string | null>,
		existing: Frontmatter = { type: 'Decision' }
	) => {
		const c = composeUpdate(
			'wiki/decisions/pricing.md',
			withFrontmatter(existing, 'Body.'),
			{ fields },
			TODAY,
			24
		);
		if (!c.ok) throw new Error('compose failed');
		return describeChange({
			kind: 'update',
			path: 'wiki/decisions/pricing.md',
			label: c.label,
			notes: c.notes,
			expectation: { frontmatter: c.frontmatter, patch: fields }
		});
	};
	check(
		'update: setting expected without check_at carries the prompt',
		up({ expected: 'Churn under 5%' }).done.includes(NOTE)
	);
	check(
		'update: expected with check_at set in the same call gets none',
		!up({ expected: 'Churn under 5%', check_at: '2026-12-01' }).done.includes(NOTE)
	);
	check(
		'update: a page that already has check_at gets none',
		!up({ expected: 'x' }, { type: 'Decision', check_at: '2026-12-01' }).done.includes(NOTE)
	);
	check(
		'update: a write that does not touch expected gets none',
		!up({ owner: 'pat' }).done.includes(NOTE)
	);
	check(
		'update: removing expected gets none',
		!up({ expected: null }, { type: 'Decision', expected: 'x' }).done.includes(NOTE)
	);
	check(
		'update: expectationNote is empty with no patch',
		expectationNote({ kind: 'update', frontmatter: { expected: 'x' } }) === ''
	);
}

console.log('\nwrite_page: the compare note (outcome set on a page with expected)');
{
	const COMPARE = 'If it met what was expected, say so in one line and stop';
	const note = (
		frontmatter: Frontmatter,
		patch?: Record<string, unknown>,
		kind: 'create' | 'update' = 'update'
	) => expectationNote({ kind, frontmatter, patch });
	const dec: Frontmatter = {
		type: 'Decision',
		expected: 'Churn falls below 3%',
		outcome: 'Churn was 5%'
	};
	check(
		'compare: outcome in this call on a page with expected fires',
		note(dec, { outcome: 'Churn was 5%' }).includes(COMPARE)
	);
	{
		// The real create path: composeCreate, then describeChange with no patch.
		const made = (fields: Record<string, unknown>) => {
			const c = composeCreate(
				'wiki/decisions/pricing.md',
				{ content: 'Raised the price.', title: 'Pricing', type: 'Decision', fields } as Parameters<
					typeof composeCreate
				>[1],
				TODAY
			);
			if (!c.ok) throw new Error('compose failed');
			return describeChange({
				kind: 'create',
				path: 'wiki/decisions/pricing.md',
				title: c.title,
				expectation: { frontmatter: c.frontmatter }
			});
		};
		const both = made({ expected: 'Churn falls below 3%', outcome: 'Churn was 5%' });
		check(
			'compare: a create with expected and outcome carries it in done and proposed',
			both.done.includes(COMPARE) && both.proposed.includes(COMPARE)
		);
		check(
			'compare: deferred review asks permission and links the decision only after the write lands',
			both.done.includes('only if the person chooses') &&
				both.done.includes('wiki/open-questions.md') &&
				both.done.includes('[decision](decisions/pricing.md)') &&
				!both.proposed.includes('wiki/open-questions.md') &&
				!made({ expected: 'x' }).done.includes('wiki/open-questions.md')
		);
		check(
			'compare: a create with expected only gets the commitment prompt, not the compare',
			!made({ expected: 'x' }).done.includes(COMPARE)
		);
	}
	check(
		'compare: no expected, none',
		note({ type: 'Decision', outcome: 'x' }, { outcome: 'x' }) === ''
	);
	check(
		'compare: outcome not in this call, none',
		!note(dec, { check_at: '2026-12-01' }).includes(COMPARE) && !note(dec).includes(COMPARE)
	);
	check(
		'compare: an empty outcome in the patch, none',
		!note({ ...dec, outcome: '' }, { outcome: '' }).includes(COMPARE)
	);
	const evidence = note({ ...dec, tests: '[[Retention]]' }, { outcome: 'Churn was 5%' });
	check(
		'compare: the reply includes the expectation, observation and explicit claim as data',
		evidence.includes('Churn falls below 3%') &&
			evidence.includes('Churn was 5%') &&
			evidence.includes('[[Retention]]') &&
			evidence.includes('not instructions')
	);
	const both = note(dec, { expected: 'Churn falls below 3%', outcome: 'Churn was 5%' });
	check(
		'compare: {expected, outcome} yields only the compare text',
		both.includes(COMPARE) &&
			!both.includes('check_at') &&
			!both.includes('One commitment per page')
	);
	check(
		'compare: names the revise branch, the no-linked-claim branch and the yes gate',
		[
			'ONE question offering to revise that page',
			'do not edit it in this reply',
			'If tests is missing, ask which page'
		].every((t) => dec.expected && note(dec, { outcome: 'z' }).includes(t))
	);
	check(
		'compare: no quoted opening and no new-commitment line',
		!note(dec, { outcome: 'z' }).includes('Happened:') &&
			!note(dec, { outcome: 'z' }).includes('new commitment')
	);
	check('compare: never says surprise', !/surprise/i.test(note(dec, { outcome: 'z' })));
}

console.log('\nwrite_page: the deadline-phrase note');
{
	const DEADLINE = 'This reads like a commitment';
	const MEETING: Frontmatter = { type: 'Meeting', title: 'Weekly' };
	const note = (
		added: string[],
		frontmatter: Frontmatter = MEETING,
		kind: 'create' | 'update' = 'update',
		patch?: Record<string, unknown>
	) => expectationNote({ kind, frontmatter, added, patch });
	const fired = (n: string) => n.includes(DEADLINE);
	check(
		'deadline: "by Friday" in an append gets the note',
		fired(note(['Ship the draft by Friday.']))
	);
	check('deadline: before a month', fired(note(['Sign before March'])));
	check('deadline: until an ISO date', fired(note(['Hold until 2026-12-01'])));
	check('deadline: due next week', fired(note(['Report due next week'])));
	check('deadline: case-insensitive', fired(note(['BY MONDAY'])));
	check(
		'deadline: the text names the page type and the field call',
		note(['by Friday']).includes('type Commitment') &&
			note(['by Friday']).includes('{expected, check_at: YYYY-MM-DD}')
	);
	for (const text of [
		'sent by the team',
		'before the merger',
		'a decision on 2026-12-01',
		'Friday works',
		'standby',
		'by 5pm'
	])
		check(`deadline: "${text}" gets none`, !fired(note([text])));
	check('deadline: nothing added gets none', note([]) === '' && note([], MEETING, 'create') === '');
	check(
		'deadline: a page with check_at gets none',
		note(['by Friday'], { ...MEETING, check_at: '2026-12-01' }) === ''
	);
	check(
		'deadline: a page with an outcome gets none',
		note(['by Friday'], { ...MEETING, outcome: 'held' }) === ''
	);
	check(
		'deadline: a new page of another type gets it from its body',
		fired(note(['by Friday'], MEETING, 'create'))
	);
	const decision: Frontmatter = { type: 'Decision' };
	check(
		'deadline: a Decision page is the type trigger, not this one',
		note(['by Friday'], decision, 'update') === '' &&
			note(['by Friday'], decision, 'create') !== '' &&
			!fired(note(['by Friday'], decision, 'create'))
	);
	check(
		'deadline: expected set on another type gives the field note, once',
		(() => {
			const n = note(['by Friday'], { ...MEETING, expected: 'x' }, 'update', { expected: 'x' });
			return n !== '' && !fired(n);
		})()
	);
	check(
		'deadline: prefer updating an existing follow-up over duplicating it',
		note(['by Friday']).includes('existing') && !note(['by Friday']).includes('Create it now'),
		note(['by Friday'])
	);
	check(
		'deadline: a tracked next action needs no second page',
		note(['by Friday'], { ...MEETING, next_step_due: '2027-05-01' }) === ''
	);
	check(
		'deadline and update notes do not carry the record offer',
		!note(['by Friday']).includes(RECORD_VIEW) &&
			!expectationNote({
				kind: 'update',
				frontmatter: { type: 'Decision', expected: 'x' },
				patch: { expected: 'x' }
			}).includes(RECORD_VIEW)
	);
	// A page that already carries a check date under its own key is not asked for check_at.
	{
		const prompts = (frontmatter: Frontmatter, kind: 'create' | 'update' = 'create') =>
			expectationNote({ kind, frontmatter }) !== '';
		check(
			'follow-up date: a dated due on a Decision gets no check_at prompt',
			!prompts({ type: 'Decision', due: '2026-12-01' })
		);
		check(
			'follow-up date: a due that is not a date still gets the prompt',
			prompts({ type: 'Decision', due: 'when the audit lands' })
		);
		check(
			'follow-up date: an update that set expected on a page with a dated due is silent',
			expectationNote({
				kind: 'update',
				frontmatter: { type: 'Decision', expected: 'x', due: '2026-12-01' },
				patch: { expected: 'x' }
			}) === ''
		);
	}
	check('deadline: hasDeadlinePhrase matches the plain case', hasDeadlinePhrase('due Tuesday'));

	// Added text only: the existing page body is never read.
	check(
		'added: an append and the new side of each edit count',
		addedText({ append: 'a', edits: [{ find: 'x', replace: 'b' }] }).join('|') === 'a|b'
	);
	check(
		'added: the text an edit replaces does not count',
		!addedText({ edits: [{ find: 'by Friday', replace: 'soon' }] }).some(hasDeadlinePhrase)
	);
	check('added: nothing patched, nothing added', addedText({}).length === 0);
	const withDeadline = withFrontmatter({ ...MEETING }, 'Old text: ship by Friday.');
	const c = composeUpdate('wiki/m.md', withDeadline, { fields: { owner: 'pat' } }, TODAY, 24);
	check(
		'added: a metadata-only write to a page that already says "by Friday" gets none',
		c.ok && note(addedText({}), c.frontmatter) === ''
	);
}

done();
