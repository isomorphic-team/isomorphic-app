// End-to-end battery for the bulk importer (sync_records / resolve).
//
// Drives the REAL tool handlers through an in-memory MCP client. By default the brain
// is the fs + git BrainStore in a temp directory: offline, no credentials, and in CI.
// `--github` runs the identical assertions against a real scratch repo, by hand, when
// the GitHub adapter's side of the import path changes:
//
//   pnpm test:e2e-import                              (local, offline, in CI)
//   pnpm exec tsx scripts/e2e-import.ts --github      (real GitHub, by hand)
//
// The scratch brain, the client and the GitHub-only waits come from e2e-harness.ts.
// In both modes the content index runs on a real SQLite database via node:sqlite,
// shimmed to the D1 surface brain-index uses, so ensureFresh / key discovery run for
// real.
import {
	draftSummary,
	readBatch,
	stageBatch,
	expireDrafts,
	draftKeys
} from '../src/lib/pending-records.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serveMcp, serverOptions } from '../src/lib/mcp-serve.ts';
import { McpServer } from '@modelcontextprotocol/server';
import { d1Index, indexRefs } from '../src/lib/brain-index.ts';
import { registerBrainApp } from '../src/tools/apps.ts';
import { todayIso } from '../src/lib/wiki.ts';
import { registerCoreTools } from '../src/tools/core.ts';
import { registerImportTools } from '../src/tools/importer.ts';
import { importKey } from '../src/lib/findings.ts';
import { registerLibrarianTools } from '../src/tools/librarian.ts';
import { loadBrainConfig } from '../src/lib/brain-config.ts';
import { INDEX_MIGRATIONS_DIR, localD1 } from '../src/local/d1-sqlite.ts';
import { ledgerPath } from '../src/lib/brain-import.ts';
import { checker } from './check.ts';
import { connect, replicationLag, scratchBrain } from './e2e-harness.ts';

const { db } = localD1();
const brain = await scratchBrain('brain-import-e2e', 'Importer E2E test, safe to delete');
const { store, locator, brainId, name, headSha } = brain;

const server = new McpServer({ name: 'import-e2e', version: '0.0.0' });
let actorUserId = 'editor-one';
const refs = indexRefs(d1Index(localD1(':memory:', INDEX_MIGRATIONS_DIR).db), brainId);
const getContext = async () => ({
	actorUserId,
	store,
	locator,
	role: 'owner' as const,
	orgRole: 'owner' as const,
	config: await loadBrainConfig(store, locator),
	author: undefined,
	db,
	brainId,
	...refs,
	activeBrain: { id: brainId, label: name }
});
registerCoreTools(server, getContext);
registerBrainApp(server, getContext);
registerImportTools(server, getContext);
registerLibrarianTools(server, getContext); // for validate (pending-decision surfacing)
const { call } = await connect(server);

const { check, done } = checker('import E2E checks');

// A human curator editing the brain OUTSIDE our tools. Expressed through the store
// so it works against either backend, and so these edits look exactly like the ones
// the importer's no-resurrection rule has to respect.
async function readPage(path: string): Promise<{ content: string; version: string } | null> {
	return store.readFile(locator, path);
}
async function humanWrite(path: string, content: string, message: string) {
	await store.write(locator, { message, writes: [{ path, content }] });
}
async function humanDelete(path: string, message: string) {
	if (!(await readPage(path))) throw new Error(`cannot delete missing ${path}`);
	await store.write(locator, { message, deletes: [path] });
}

const SOURCE = 'e2e-feed';
const OWNED = ['title', 'type', 'email', 'sector'];
const ada = {
	key: 'ada@e2e.example',
	path: 'wiki/people/ada-lovelace.md',
	fields: { title: 'Ada Lovelace', type: 'Contact', email: 'ada@e2e.example' },
	body: 'Seeded bio for Ada.'
};
const grace = {
	key: 'grace@e2e.example',
	path: 'wiki/people/grace-hopper.md',
	fields: { title: 'Grace Hopper', type: 'Contact', email: 'grace@e2e.example' }
};
const acme = {
	key: 'org-acme',
	path: 'wiki/orgs/acme.md',
	fields: { title: 'Acme Health', type: 'Health System', sector: 'Providers' }
};
const dupe = {
	key: 'org-acme-dupe',
	path: 'wiki/orgs/acme-dupe.md',
	fields: { title: 'ACME Health (dupe)', type: 'Health System', sector: 'Providers' }
};
const allKeys = [ada.key, grace.key, acme.key, dupe.key];

try {
	// 1. Initial import: four creates.
	console.log('\ninitial import:');
	let r = await call('sync_records', {
		source: SOURCE,
		records: [ada, grace, acme, dupe],
		source_owned: OWNED,
		manifest: allKeys
	});
	check('first sync succeeds', !r.isError, r.text);
	check(
		'4 created',
		Array.isArray(r.sc.created) && (r.sc.created as unknown[]).length === 4,
		r.text
	);
	await replicationLag();
	const adaFile = await readPage(ada.path);
	check(
		'page exists with source_key + body',
		!!adaFile?.content.includes('source_key: ada@e2e.example') &&
			!!adaFile?.content.includes('Seeded bio for Ada.')
	);
	const ledger1 = await readPage(ledgerPath(SOURCE));
	check(
		'ledger committed with all keys',
		!!ledger1 && allKeys.every((k) => ledger1.content.includes(k))
	);

	// 2. Idempotency: same call again → no commit.
	console.log('idempotency:');
	const shaBefore = await headSha();
	r = await call('sync_records', {
		source: SOURCE,
		records: [ada, grace, acme, dupe],
		source_owned: OWNED,
		manifest: allKeys
	});
	check('re-sync reports in-sync', !r.isError && r.text.includes('already in sync'), r.text);
	check('no commit happened', (await headSha()) === shaBefore);

	// 3. Human curation survives a field update.
	console.log('human edits survive:');
	const curated = adaFile!.content
		.replace('---\n\n', '---\n\n> Curator note: verified 2026-07.\n\n')
		.replace('type: Contact', 'type: Contact\nnotes: prefers morning meetings');
	await humanWrite(ada.path, curated, 'Human curation');
	await replicationLag();
	r = await call('sync_records', {
		source: SOURCE,
		records: [{ ...ada, fields: { ...ada.fields, email: 'ada.lovelace@e2e.example' } }],
		source_owned: OWNED
	});
	check(
		'changed email updates',
		!r.isError &&
			(r.sc.updated as { changedFields: string[] }[])?.[0]?.changedFields.join() === 'email',
		r.text
	);
	await replicationLag();
	const adaAfter = await readPage(ada.path);
	check('human field survives', !!adaAfter?.content.includes('notes: prefers morning meetings'));
	check('human prose survives', !!adaAfter?.content.includes('Curator note: verified 2026-07.'));
	check(
		'source-owned field updated',
		!!adaAfter?.content.includes('email: ada.lovelace@e2e.example')
	);

	// 4. Consolidation: human deletes the dupe page → no resurrection.
	console.log('no resurrection:');
	await humanDelete(dupe.path, 'Consolidate duplicate org');
	await replicationLag();
	r = await call('sync_records', {
		source: SOURCE,
		records: [dupe],
		source_owned: OWNED,
		manifest: allKeys
	});
	check(
		'deleted page → needsDecision, not recreate',
		!r.isError && (r.sc.needsDecision as { key: string }[])?.some((d) => d.key === dupe.key),
		r.text
	);
	await replicationLag();
	check('dupe page still gone', (await readPage(dupe.path)) === null);
	const ledgerPending = await readPage(ledgerPath(SOURCE));
	check(
		'question persisted in the ledger',
		!!ledgerPending?.content.includes('"pending"') && !!ledgerPending?.content.includes(dupe.key)
	);
	r = await call('validate', {});
	check(
		'validate surfaces the pending decision',
		!r.isError && r.text.includes('decision(s) pending') && r.text.includes(dupe.key),
		r.text
	);

	// 5. Suppress the dupe key → re-sync goes quiet.
	console.log('suppress:');
	r = await call('resolve', {
		decisions: [{ finding: importKey(SOURCE, dupe.key), action: 'suppress' }]
	});
	check('suppress applied', !r.isError, r.text);
	await replicationLag();
	r = await call('validate', {});
	check('answered question leaves validate', !r.isError && !r.text.includes(dupe.key), r.text);
	r = await call('sync_records', { source: SOURCE, records: [dupe], source_owned: OWNED });
	check(
		'suppressed key skipped on re-sync',
		!r.isError &&
			(r.sc.suppressed as string[])?.includes(dupe.key) &&
			(r.sc.needsDecision as unknown[])?.length === 0,
		r.text
	);

	// 6. Alias: a human-authored page adopts a source key.
	console.log('alias adoption:');
	await humanWrite(
		'wiki/people/helen-keller.md',
		'---\ntitle: Helen Keller\ntype: Contact\n---\n\nHand-written page, made in the app.\n',
		'Human-created page'
	);
	await replicationLag();
	r = await call('resolve', {
		decisions: [
			{
				finding: importKey(SOURCE, 'helen@e2e.example'),
				action: 'alias',
				alias_to: 'wiki/people/helen-keller.md'
			}
		]
	});
	check('alias applied', !r.isError, r.text);
	await replicationLag();
	const helen = await readPage('wiki/people/helen-keller.md');
	check('page claims the key via source_keys', !!helen?.content.includes('helen@e2e.example'));
	r = await call('sync_records', {
		source: SOURCE,
		records: [
			{
				key: 'helen@e2e.example',
				fields: { title: 'Helen Keller', type: 'Contact', email: 'helen@e2e.example' }
			}
		],
		source_owned: OWNED
	});
	check(
		'record now UPDATES the adopted page (no create)',
		!r.isError &&
			(r.sc.created as unknown[])?.length === 0 &&
			(r.sc.updated as { path: string }[])?.some((u) => u.path === 'wiki/people/helen-keller.md'),
		r.text
	);
	await replicationLag();
	const helenAfter = await readPage('wiki/people/helen-keller.md');
	check(
		'adopted page keeps prose, gains email',
		!!helenAfter?.content.includes('Hand-written page') &&
			!!helenAfter?.content.includes('email: helen@e2e.example')
	);

	// 7. Deletion proposal + delete decision.
	console.log('proposed deletion:');
	const manifestWithoutGrace = [ada.key, acme.key, dupe.key, 'helen@e2e.example'];
	r = await call('sync_records', {
		source: SOURCE,
		records: [],
		source_owned: OWNED,
		manifest: manifestWithoutGrace
	});
	check(
		'absent key → proposed, page untouched',
		!r.isError && (r.sc.proposedDeletions as { key: string }[])?.some((d) => d.key === grace.key),
		r.text
	);
	check('grace page still exists', (await readPage(grace.path)) !== null);
	r = await call('resolve', {
		decisions: [{ finding: importKey(SOURCE, grace.key), action: 'delete' }]
	});
	check('delete decision applied', !r.isError, r.text);
	await replicationLag();
	check('grace page removed', (await readPage(grace.path)) === null);
	const ledgerFinal = await readPage(ledgerPath(SOURCE));
	const pendingFinal = ledgerFinal
		? (JSON.parse(ledgerFinal.content).pending as { key: string }[])
		: [];
	check(
		'delete decision cleared its pending entry',
		!!ledgerFinal && !pendingFinal.some((q) => q.key === grace.key)
	);

	// 8. Adoption: bind an existing hand-made page (the adopt-an-ETL-seeded-brain path).
	console.log('adoption:');
	await humanWrite(
		'wiki/people/ivan-petrov.md',
		'---\ntitle: Ivan Petrov\ntype: Contact\nnotes: met at HIMSS\n---\n\nHand-written, predates import keys.\n',
		'Human-created page (pre-key era)'
	);
	await replicationLag();
	const ivan = {
		key: 'ivan@e2e.example',
		path: 'wiki/people/ivan-petrov.md',
		fields: { title: 'Ivan Petrov', type: 'Contact', email: 'ivan@e2e.example' }
	};
	r = await call('sync_records', { source: SOURCE, records: [ivan], source_owned: OWNED });
	check(
		'clobber guard refuses without adopt_existing',
		!r.isError &&
			(r.sc.errors as { error: string }[])?.some((e) => e.error.includes('adopt_existing')),
		r.text
	);
	r = await call('sync_records', {
		source: SOURCE,
		records: [ivan],
		source_owned: OWNED,
		adopt_existing: true
	});
	check(
		'adopt_existing binds the page',
		!r.isError && (r.sc.adopted as unknown[])?.length === 1,
		r.text
	);
	await replicationLag();
	const ivanAfter = await readPage(ivan.path);
	check(
		'adopted page carries its source_key',
		!!ivanAfter?.content.includes('source_key: ivan@e2e.example'),
		ivanAfter?.content
	);
	r = await call('sync_records', { source: SOURCE, records: [ivan], source_owned: OWNED });
	check(
		'post-adoption re-sync is a clean no-op',
		!r.isError && r.text.includes('already in sync'),
		r.text
	);

	// 9. dry_run never writes.
	console.log('dry run:');
	const shaDry = await headSha();
	r = await call('sync_records', {
		source: SOURCE,
		records: [
			{ key: 'new@e2e.example', path: 'wiki/people/new.md', fields: { title: 'New Person' } }
		],
		source_owned: OWNED,
		dry_run: true
	});
	check('dry run plans a create', !r.isError && (r.sc.created as unknown[])?.length === 1, r.text);
	check('dry run writes nothing', (await headSha()) === shaDry);

	const beforeOffer = await headSha();
	const offer = await call('list_pages', { tables: true });
	const starter = offer.sc.starter as Record<string, unknown> | undefined;
	check(
		'first harvest offers an optional create-only activity table without writing',
		starter?.path === 'wiki/records/activity.md' &&
			starter.mode === 'create' &&
			offer.text.includes('write_page') &&
			beforeOffer === (await headSha()),
		offer.text
	);
	const table = 'wiki/records/calls.md';
	await humanWrite(
		table,
		[
			'---',
			'type: Record Table',
			'---',
			'# Schema',
			'```okf-table',
			'key: id (string)',
			'field: occurred_at (date, required)',
			'field: gist (text, required)',
			'link: subject (page[], under: orgs/)',
			'```'
		].join('\n'),
		'Declare calls'
	);
	const previewHead = await headSha();
	const catalog = await call('list_pages', { tables: true });
	check(
		'table discovery gives the schema without unrelated pages',
		!catalog.sc.starter &&
			catalog.text.includes(table) &&
			catalog.text.includes('occurred_at') &&
			catalog.text.includes('orgs/') &&
			!catalog.text.includes(ada.path),
		catalog.text
	);
	const none = await call('list_pages', { tables: true, prefix: 'wiki/people/' });
	check(
		'table discovery respects prefix',
		!none.sc.starter && !none.text.includes(table) && none.text.includes('No record tables'),
		none.text
	);
	const input = {
		table,
		source: 'calendar',
		records: [{ key: 'first', fields: { occurred_at: '2026-04-01', gist: 'Pilot finished' } }]
	};
	const preview = await call('sync_records', input);
	check(
		'table mode previews without creating a page or saving a row',
		!preview.isError &&
			preview.text.includes('Pilot finished') &&
			preview.text.includes('No changes') &&
			(await headSha()) === previewHead,
		preview.text
	);
	const bad = await call('sync_records', {
		...input,
		records: [{ key: 'bad', fields: { occurred_at: '2026-02-30', subject: '[[Missing]]' } }]
	});
	check(
		'schema errors identify the row and fields together',
		bad.isError &&
			['bad', 'occurred_at', 'gist', 'subject'].every((v) => bad.text.includes(v)) &&
			(await headSha()) === previewHead,
		bad.text
	);
	// Exercise a real stateless MCP form round trip. A tool argument alone
	// must never authorize capture.
	const batch = {
		...input,
		review: true,
		records: [
			...input.records,
			...['ignored', 'private', 'later'].map((key) => ({
				key,
				fields: { occurred_at: '2026-04-02', gist: 'Payload ' + key }
			}))
		]
	};
	const unsupported = await call('sync_records', batch);
	check(
		'a client without forms can only preview',
		unsupported.text.includes('form') && (await headSha()) === previewHead,
		unsupported.text
	);
	const reviewer = new Client(
		{ name: 'reviewer', version: '1' },
		{
			versionNegotiation: { mode: { pin: '2026-07-28' } },
			capabilities: { elicitation: { form: {} } }
		}
	);
	let prompts = 0;
	let next:
		| 'mixed'
		| 'cancel'
		| 'stale'
		| 'harvest'
		| 'discard'
		| 'correct'
		| 'staleCorrection'
		| 'move'
		| 'invalidCorrection' = 'mixed';
	reviewer.setRequestHandler('elicitation/create', async (request) => {
		prompts++;
		if (next === 'mixed')
			check(
				'the person sees each source key and observation before choosing',
				JSON.stringify(request.params).includes(':first') &&
					JSON.stringify(request.params).includes('Pilot finished')
			);
		if (next === 'invalidCorrection')
			return { action: 'accept' as const, content: { item1: 'Exclude' } as Record<string, string> };
		if (next === 'correct' || next === 'staleCorrection') {
			const form = JSON.stringify(request.params);
			check(
				'correction form compares old and new without suppression choices',
				form.includes('Pilot scoped') &&
					form.includes('Pilot discussed') &&
					!form.includes('Exclude') &&
					form.includes('qualifies'),
				form
			);
			if (next === 'staleCorrection')
				await humanWrite('wiki/edit.md', 'Another concurrent change', 'Invalidate correction');
			return {
				action: 'accept' as const,
				content: { item1: 'Save', item2: 'Skip' } as Record<string, string>
			};
		}
		if (next === 'harvest')
			return {
				action: 'accept' as const,
				content: { item1: 'Save', item2: 'Save', item3: 'Save', item4: 'Save' } as Record<
					string,
					string
				>
			};
		if (next === 'discard')
			return {
				action: 'accept' as const,
				content: { item1: 'Discard draft' } as Record<string, string>
			};
		if (next === 'cancel') return { action: 'cancel' as const };
		if (next === 'stale')
			await humanWrite('wiki/edit.md', 'A concurrent change', 'Change the review base');
		return {
			action: 'accept' as const,
			content: (next === 'mixed'
				? { item1: 'Save', item2: 'Not a record', item3: 'Exclude', item4: 'Skip' }
				: { item1: 'Save' }) as Record<string, string>
		};
	});
	await reviewer.connect(
		new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
			fetch: async (url, init) => {
				const s = new McpServer({ name: 'test', version: '1' }, serverOptions(''));
				registerImportTools(s, getContext);
				return (await serveMcp(new Request(url, init), s)).response;
			}
		})
	);
	const review = async (args: Record<string, unknown>) =>
		reviewer.callTool({ name: 'sync_records', arguments: args });
	await review({ ...batch, dry_run: true });
	check('dry run never opens a form', !prompts && (await headSha()) === previewHead);
	const result = await review(batch);
	await replicationLag();
	const week = await call('validate', { focus: 'week', weekEnding: '2026-04-04' });
	check(
		'weekly review only shows admitted rows',
		week.text.includes('Pilot finished') && !week.text.includes('Payload'),
		week.text
	);
	const month = 'wiki/records/calls/2026-04.md';
	const content = (await readPage(month))?.content ?? '';
	const ledger = (await readPage('wiki/records/calls/.suppressed'))?.content ?? '';
	check(
		'only explicitly admitted rows land and declines retain no payload',
		prompts === 1 &&
			content.includes('## calendar:first') &&
			!content.includes('Payload') &&
			ledger.includes('excluded') &&
			!ledger.includes('private') &&
			!ledger.includes('Payload'),
		JSON.stringify(result).slice(0, 400)
	);
	const afterCapture = await headSha();
	const repeat = await call('sync_records', { ...batch, review: false });
	check(
		'a repeated preview keeps only the skipped item',
		repeat.text.includes('Payload later') &&
			!repeat.text.includes('Pilot finished') &&
			!repeat.text.includes('Payload private') &&
			!repeat.text.includes('Payload ignored'),
		repeat.text
	);
	const probe = {
		table,
		source: input.source,
		records: [],
		check_keys: ['ignored', 'private', 'first', 'later', 'new']
	};
	const checked = await call('sync_records', probe);
	check(
		'preflight distinguishes admitted keys without disclosing declined identifiers',
		checked.sc.canReview === false &&
			checked.text.includes('Preview only') &&
			JSON.stringify(checked.sc.needed) === '["later","new"]' &&
			!checked.text.includes('private') &&
			checked.text.includes('first') &&
			JSON.stringify(checked.sc.recorded) === '["first"]' &&
			checked.sc.suppressedCount === 2 &&
			!JSON.stringify(checked.sc).includes('private') &&
			checked.text.includes('gist') &&
			(await headSha()) === afterCapture,
		checked.text
	);
	const interactive = await review(probe);
	check(
		'a supported client can plan review without prompting',
		(interactive.structuredContent as Record<string, unknown>)?.canReview === true && prompts === 1
	);
	for (const args of [
		{ ...probe, review: true },
		{ ...probe, records: input.records },
		{ ...probe, check_keys: ['bad key'] },
		{ ...probe, check_keys: ['new', 'new'] },
		{ source: input.source, source_owned: OWNED, records: [], check_keys: ['new'] }
	]) {
		const invalid = await call('sync_records', args);
		check(
			'invalid key checks cannot trigger imports or review',
			invalid.isError && (await headSha()) === afterCapture,
			invalid.text
		);
	}
	next = 'cancel';
	await review(batch);
	check('cancelling changes nothing', (await headSha()) === afterCapture && prompts === 2);
	next = 'stale';
	const staleResult = await review(batch);
	check(
		'a changed base invalidates the earlier approval',
		!!staleResult.isError && (await readPage(month))?.content === content,
		JSON.stringify(staleResult).slice(0, 200)
	);
	if (starter) {
		await replicationLag();
		const setup = await call('write_page', starter);
		check('write_page can create the offered table', !setup.isError, setup.text);
		await replicationLag();
		const tables = await call('list_pages', { tables: true });
		check(
			'new table discoverable for the next harvest',
			tables.text.includes(String(starter.path)) && tables.text.includes('provenance'),
			tables.text
		);
		await humanWrite(
			'wiki/pilot-thesis.md',
			'---\ntitle: Pilot thesis\n---\nPilots require a sponsor.',
			'Add a working claim'
		);
		await replicationLag();
		const harvest = {
			table: starter.path,
			source: 'harvest',
			records: [
				['meeting', 'meeting:abc', 'Pilot scoped'],
				['document', 'doc:abc:v2', 'Scope published'],
				['email', 'mail:abc', 'Sponsor replied'],
				['chat', 'chat:team:abc', 'Rollout confirmed']
			].map(([kind, key, gist]) => ({
				key,
				fields: {
					kind,
					occurred_at: '2026-05-01',
					gist,
					unit: '[[Acme Health]]',
					...(kind === 'meeting' ? { claim: '[[wiki/pilot-thesis]]', stance: 'qualifies' } : {}),
					provenance: 'ref-' + key
				}
			}))
		};
		for (const extra of [
			{ stance: 'supports' },
			{ claim: '[[Acme Health]]', stance: 'supports' },
			{ claim: '[[wiki/pilot-thesis]]' },
			{ claim: '[[wiki/pilot-thesis]]', stance: 'supports', provenance: ' ' }
		]) {
			const invalid = await call('sync_records', {
				...harvest,
				records: [{ key: 'mail:bad', fields: { ...harvest.records[1].fields, ...extra } }],
				stage: true
			});
			check(
				'incomplete or ambiguous evidence never reaches staging',
				invalid.isError && invalid.text.includes('evidence'),
				invalid.text
			);
		}
		const probeClaim = await call('sync_records', {
			...harvest,
			records: [],
			check_keys: ['meeting:abc']
		});
		check(
			'preflight guides discovery before proposing evidence',
			probeClaim.text.includes('search_pages') && probeClaim.text.includes('evidence: true'),
			probeClaim.text
		);
		const queued = await call('sync_records', {
			...harvest,
			stage: true,
			records: [{ ...harvest.records[0], key: 'meeting:private' }]
		});
		const beforeDecision = await call('read_page', {
			path: 'wiki/pilot-thesis.md',
			evidence: true
		});
		check(
			'pending interpretations are absent from the claim',
			beforeDecision.text.includes('No evidence returned') &&
				!beforeDecision.text.includes('Pilot scoped') &&
				!!queued.sc.pending_batch &&
				!beforeDecision.isError &&
				!beforeDecision.sc.claimObservations,
			queued.text
		);
		next = 'harvest';
		const admission = await review({ ...harvest, review: true });
		check(
			'one form reviews four client-derived sources',
			!admission.isError && prompts === 4,
			JSON.stringify(admission).slice(0, 300)
		);
		await replicationLag();
		next = 'discard';
		await review({ ...harvest, records: [], pending_batch: queued.sc.pending_batch, review: true });
		const fresh = await call('read_page', { path: 'wiki/pilot-thesis.md', evidence: true });
		check(
			'requesting evidence refreshes a newly saved observation',
			['2026-05-01', 'qualifies', 'Pilot scoped', 'harvest:meeting:abc', 'ref-meeting:abc'].every(
				(part) => fresh.text.includes(part)
			) &&
				Array.isArray(fresh.sc.claimObservations) &&
				fresh.sc.claimObservations.length === 1,
			JSON.stringify(fresh.sc)
		);
		const report = await call('validate', { focus: 'week', weekEnding: '2026-05-05' });
		check(
			'weekly review keeps each source reference and project',
			harvest.records.every(
				(r) => report.text.includes(r.fields.provenance) && report.text.includes(r.fields.gist)
			) && report.text.includes('[[Acme Health]]'),
			report.text
		);
		const window = { table: starter.path, from: '2026-05-01', through: '2026-05-01' };
		const evidence = await call('search_pages', {
			records: { ...window, where: { claim: '[[wiki/pilot-thesis]]' } }
		});
		check(
			'only explicit evidence matches and retains stance and source',
			evidence.sc.total === 1 &&
				evidence.text.includes('qualifies') &&
				evidence.text.includes('ref-meeting:abc'),
			evidence.text
		);
		const claimRead = await call('read_page', { path: 'wiki/pilot-thesis.md' });
		const observations = claimRead.sc.claimObservations as Record<string, unknown>[] | undefined;
		check(
			'ordinary claim read carries cited observations separately from the claim',
			observations?.length === 1 &&
				observations[0].stance === 'qualifies' &&
				observations[0].gist === 'Pilot scoped' &&
				observations[0].key === 'harvest:meeting:abc' &&
				observations[0].provenance === 'ref-meeting:abc' &&
				observations[0].table === starter.path &&
				observations[0].date === '2026-05-01' &&
				!claimRead.text.includes('Pilot scoped'),
			JSON.stringify(claimRead.sc)
		);
		const mentioned = await call('read_page', { path: acme.path });
		check(
			'routine mentions do not establish evidence',
			!mentioned.isError && !mentioned.sc.claimObservations,
			mentioned.text
		);
		const countOnly = await call('search_pages', { records: { ...window, count_only: true } });
		check(
			'a count requires no individual evidence payloads',
			countOnly.sc.total === 4 &&
				!('rows' in countOnly.sc) &&
				!countOnly.text.includes('Pilot scoped'),
			countOnly.text
		);
		const grouped = await call('search_pages', { records: { ...window, group_by: 'unit' } });
		check(
			'record counts group by project with no page query',
			!grouped.isError &&
				grouped.sc.total === 4 &&
				grouped.text.includes('[[Acme Health]]') &&
				!grouped.text.includes('Scope published'),
			grouped.text
		);
		const drill = await call('search_pages', {
			records: { ...window, where: { unit: '[[Acme Health]]', kind: 'document' } }
		});
		check(
			'drill into filtered records with source keys and provenance',
			drill.sc.total === 1 &&
				drill.text.includes('harvest:doc:abc:v2') &&
				drill.text.includes('ref-doc:abc:v2') &&
				!drill.text.includes('Sponsor replied'),
			drill.text
		);
		const partial = await call('search_pages', { records: { ...window, limit: 2 } });
		const rest = await call('search_pages', { records: { ...window, limit: 2, offset: 2 } });
		check(
			'row pages retain total and are disjoint',
			partial.sc.total === 4 &&
				partial.sc.next_offset === 2 &&
				rest.sc.next_offset === undefined &&
				harvest.records.every(
					(r) => partial.text.includes(r.fields.gist) !== rest.text.includes(r.fields.gist)
				),
			partial.text
		);
		for (const args of [
			{ records: { ...window, group_by: 'unit', count_only: true } },
			{ records: window, scope: 'all' },
			{ records: window, query: 'Pilot' },
			{ records: { ...window, where: { bogus: 'x' } } },
			{ records: { ...window, group_by: 'kind; DROP' } },
			{ records: { ...window, from: '2026-05-02' } },
			{ records: { ...window, table: 'wiki/people/ada.md' } },
			{ records: { ...window, filters: { unknown: 1 } } }
		]) {
			const invalid = await call('search_pages', args);
			check('refuse ambiguous or invalid record searches', invalid.isError, invalid.text);
		}
		const again = await call('sync_records', {
			...harvest,
			records: [],
			check_keys: harvest.records.map((r) => r.key)
		});
		check(
			'replaying a mixed harvest needs no extraction',
			JSON.stringify(again.sc.needed) === '[]' &&
				again.text.includes('meeting:abc') &&
				!again.text.includes('Pilot scoped'),
			again.text
		);
		const copy = 'wiki/records/activity/2026-06.md';
		await humanWrite(
			copy,
			'## harvest:meeting:abc\n- occurred_at: 2026-06-01\n- gist: Conflicting key\n',
			'Duplicate an identity'
		);
		await replicationLag();
		const stale = await call('read_page', { path: 'wiki/pilot-thesis.md' });
		check(
			'a new identity conflict invalidates cached observations',
			!stale.isError && !stale.sc.claimObservations,
			JSON.stringify(stale.sc)
		);
		const ambiguous = await call('sync_records', {
			table: starter.path,
			source: 'harvest',
			records: [],
			check_keys: ['meeting:abc']
		});
		check(
			'duplicate identities across months are neither new nor safe to update',
			JSON.stringify(ambiguous.sc.conflicts) === '["meeting:abc"]' &&
				JSON.stringify(ambiguous.sc.needed) === '[]' &&
				ambiguous.text.includes('Duplicate'),
			ambiguous.text
		);
		const correction = {
			source: 'harvest',
			table: starter.path,
			correct: true,
			records: [
				{ key: 'meeting:abc', fields: { gist: 'Pilot discussed', stance: 'supports' } },
				{ key: 'mail:abc', fields: { gist: 'Ignore this change' } }
			]
		};
		const ambiguousEdit = await call('sync_records', correction);
		check(
			'ambiguous identity blocks the entire correction',
			ambiguousEdit.isError,
			ambiguousEdit.text
		);
		await humanDelete(copy, 'Remove conflict');
		await replicationLag();
		const baseline = await headSha();
		const preview = await call('sync_records', { ...correction, review: true });
		check(
			'text only correction previews before and after and never saves',
			!preview.isError &&
				preview.text.includes('Pilot scoped') &&
				preview.text.includes('Pilot discussed') &&
				preview.text.includes('form') &&
				(await headSha()) === baseline,
			preview.text
		);
		const replay = await call('sync_records', { ...correction, correct: undefined });
		check(
			'ordinary replay points to correction without modifying the row',
			replay.text.includes('correct: true') && (await headSha()) === baseline,
			replay.text
		);
		for (const invalid of [
			{ stage: true },
			{ records: [{ key: 'unknown', fields: { gist: 'New' } }] },
			{ records: [{ key: 'meeting:abc', fields: { stance: 'typo' } }] },
			{ records: [{ key: 'meeting:abc', fields: { gist: [] } }] }
		]) {
			const denied = await call('sync_records', { ...correction, ...invalid });
			check(
				'invalid corrections cannot insert or stage rows',
				denied.isError && (await headSha()) === baseline,
				denied.text
			);
		}
		next = 'cancel';
		await review({ ...correction, review: true });
		check('cancel correction leaves Git unchanged', (await headSha()) === baseline);
		next = 'staleCorrection';
		const expired = await review({ ...correction, review: true });
		check('an approval expires on a changed revision', !!expired.isError, JSON.stringify(expired));
		await replicationLag();
		next = 'correct';
		const saved = await review({ ...correction, review: true });
		await replicationLag();
		const corrected = await call('search_pages', { records: window });
		const observed = await call('read_page', { path: 'wiki/pilot-thesis.md', evidence: true });
		const recap = await call('validate', { focus: 'week', weekEnding: '2026-05-05' });
		check(
			'journey: save one correction, skip another, then query, recall evidence and review the week',
			!saved.isError &&
				corrected.sc.total === 4 &&
				corrected.text.includes('Sponsor replied') &&
				!corrected.text.includes('Ignore this change') &&
				observed.text.includes('supports') &&
				[observed, recap, corrected].every(
					(out) =>
						out.text.includes('Pilot discussed') &&
						!out.text.includes('Pilot scoped') &&
						out.text.includes('ref-meeting:abc')
				),
			JSON.stringify(saved).slice(0, 300) + observed.text
		);
		const replayHead = await headSha();
		const noChange = await call('sync_records', {
			...correction,
			records: correction.records.slice(0, 1)
		});
		check(
			'corrected fields replay without another write',
			noChange.text.includes('already match') && (await headSha()) === replayHead,
			noChange.text
		);
		const move = {
			...correction,
			review: true,
			records: [
				{ key: 'meeting:abc', fields: { occurred_at: '2026-06-02', claim: [], stance: [] } }
			]
		};
		next = 'invalidCorrection';
		const forbidden = await review(move);
		check(
			'a correction cannot be turned into suppression',
			!!forbidden.isError && (await headSha()) === replayHead,
			JSON.stringify(forbidden)
		);
		next = 'move';
		const moved = await review(move);
		await replicationLag();
		const previous = await call('search_pages', { records: window });
		const newMonth = await call('search_pages', {
			records: { ...window, from: '2026-06-01', through: '2026-06-30' }
		});
		const detached = await call('read_page', { path: 'wiki/pilot-thesis.md', evidence: true });
		check(
			'date correction moves the key once and clearing optional links retires the observation',
			!moved.isError &&
				previous.sc.total === 3 &&
				newMonth.sc.total === 1 &&
				newMonth.text.includes('Pilot discussed') &&
				!detached.isError &&
				!detached.sc.claimObservations,
			JSON.stringify(moved) + newMonth.text
		);
		check(
			'a search result teaches the correction path',
			newMonth.text.includes('correct: true') && newMonth.text.includes('sync_records'),
			newMonth.text
		);
		const today = todayIso();
		const path = 'wiki/records/activity/' + today.slice(0, 7) + '.md';
		await replicationLag();
		const prior = (await readPage(path))?.content ?? '';
		const challenge = (id: string, ref: string, stance = 'challenges') =>
			'\n\n## harvest:' +
			id +
			'\n- occurred_at: ' +
			today +
			'\n- kind: meeting\n- gist: Pilot ' +
			id +
			' launched without a sponsor\n- provenance: ' +
			ref +
			'\n- claim: [[wiki/pilot-thesis]]\n- stance: ' +
			stance +
			'\n';
		const first =
			prior +
			challenge('one', 'ref-one') +
			challenge('mirror', 'ref-one') +
			challenge('context', 'ref-context', 'qualifies');
		const revisit = () => call('validate', { focus: 'reconsider' });
		await humanWrite(path, first, 'Record a challenge and a mirror');
		await replicationLag();
		const single = await revisit();
		check(
			'mirrors and qualifications do not trigger reconsideration',
			!single.isError && JSON.stringify(single.sc.items) === '[]',
			single.text
		);
		const pair = first + challenge('two', 'ref-two');
		await humanWrite(path, pair, 'Record a second challenge');
		await replicationLag();
		const result = await revisit();
		const key = (result.sc.items as { key: string }[] | undefined)?.[0]?.key;
		check(
			'two distinct challenges reach focused validation with source references',
			!!key?.startsWith('reconsider:') &&
				result.text.includes('ref-one') &&
				result.text.includes('ref-two') &&
				result.text.includes('wiki/pilot-thesis.md'),
			result.text
		);
		if (key) {
			const search = (result.sc.items as { searches: Record<string, unknown>[] }[])[0].searches[0];
			const context = await call('search_pages', search);
			check(
				'suggested search also finds qualifying context',
				context.text.includes('ref-context') && context.text.includes('ref-two'),
				context.text
			);
			const reviewList = async () => JSON.stringify((await call('view_review', {})).sc.open) ?? '';
			const list = await reviewList();
			check(
				'Review and full validation share the finding and claim path',
				list.includes(key) &&
					list.includes('wiki/pilot-thesis.md') &&
					(await call('validate', {})).text.includes(key),
				list.slice(0, 400)
			);
			const resolved = await call('resolve', {
				decisions: [{ finding: key, action: 'dismiss', why: 'These pilots were exceptions.' }]
			});
			await replicationLag();
			check(
				'a considered pair disappears from both surfaces',
				!resolved.isError &&
					JSON.stringify((await revisit()).sc.items) === '[]' &&
					!(await reviewList()).includes(key),
				resolved.text
			);
			await humanWrite(
				path,
				pair.replace('Pilot two launched', 'Second pilot launched') +
					challenge('support', 'ref-support', 'supports'),
				'Clarify wording and add support'
			);
			await replicationLag();
			check(
				'an edited gist and supporting evidence do not resurrect the same pair',
				JSON.stringify((await revisit()).sc.items) === '[]'
			);
			const reason = 'These pilots were exceptions.';
			const recalled = await call('read_page', { path: 'wiki/pilot-thesis.md' });
			check(
				'claim reads recall the prior judgment with its sources outside editable Markdown',
				JSON.stringify(recalled.sc.claimJudgments ?? []).includes(reason) &&
					JSON.stringify(recalled.sc.claimJudgments).includes('ref-one') &&
					!recalled.text.includes(reason),
				JSON.stringify(recalled.sc)
			);
			await humanWrite(
				'wiki/pilot-plan.md',
				'---\ntitle: Pilot plan\ntype: Decision\ntests: "[[Pilot thesis]]"\n---\nRequire a sponsor.',
				'Decision explicitly testing the thesis'
			);
			await replicationLag();
			const affected = await call('read_page', { path: 'wiki/pilot-thesis.md', evidence: true });
			check(
				'text-only journey: revisit a claim after review and discover the decision testing it',
				affected.text.includes(reason) &&
					affected.text.includes('ref-one') &&
					affected.text.includes('wiki/pilot-plan.md') &&
					affected.text.includes('challenges') &&
					affected.sc.markdown === recalled.text &&
					JSON.stringify(affected.sc.testingPages ?? []).includes('wiki/pilot-plan.md'),
				JSON.stringify(affected.sc)
			);
			await humanWrite(path, pair + challenge('zzz', 'ref-three'), 'Record another challenge');
			await replicationLag();
			const newer = await revisit();
			check(
				'a new pair brings the earlier reason into the conversation',
				newer.text.includes(reason) && JSON.stringify(newer.sc.items).includes(reason),
				newer.text
			);
			check(
				'new evidence reopens without erasing the earlier decision',
				newer.text.includes('ref-three') &&
					!newer.text.includes(key) &&
					!!(await readPage('.isomorphic/review.json'))?.content.includes(
						'These pilots were exceptions.'
					),
				newer.text
			);
			await call('resolve', { decisions: [{ finding: key, action: 'undismiss' }] });
			await replicationLag();
			const restored = await call('read_page', { path: 'wiki/pilot-thesis.md', evidence: true });
			check(
				'restoring a dismissal retires its reason',
				!restored.isError && !restored.sc.claimJudgments,
				JSON.stringify(restored.sc)
			);
			const staleReason = await call('resolve', {
				decisions: [{ finding: key, action: 'dismiss', why: 'Superseded pair' }]
			});
			check(
				'an obsolete pair cannot attach a reason to the current claim',
				staleReason.isError && staleReason.text.includes('no longer current'),
				staleReason.text
			);
		}
	}
	// A scheduled, form-less client can hand off to another connection.
	const beforeStage = await headSha();
	const scheduled = { ...batch, source: 'scheduled', review: undefined, stage: true };
	await call('sync_records', { ...scheduled, dry_run: true });
	const empty = await call('validate', { focus: 'pending' });
	check('dry runs leave no draft', empty.text.includes('No pending'), empty.text);
	const staged = await call('sync_records', scheduled);
	const pending_batch = staged.sc.pending_batch;
	check(
		'staging creates a private batch without writing the brain',
		typeof pending_batch === 'string' &&
			staged.sc.staged === 4 &&
			!staged.text.includes('Pilot finished') &&
			(await headSha()) === beforeStage,
		staged.text
	);
	if (typeof pending_batch === 'string') {
		const resume = { table, source: 'scheduled', records: [], pending_batch };
		const scheduledCheck = {
			...resume,
			pending_batch: undefined,
			check_keys: ['first', 'later', 'unseen']
		};
		const skipped = await call('sync_records', scheduledCheck);
		check(
			'preflight avoids repeat extraction of queued keys',
			JSON.stringify(skipped.sc.needed) === '["unseen"]' &&
				JSON.stringify(skipped.sc.queued) === '["first","later"]' &&
				skipped.text.includes('focus pending'),
			skipped.text
		);
		const replay = await call('sync_records', {
			...scheduled,
			records: [{ key: 'first', fields: { occurred_at: '2026-04-01', gist: 'Changed draft' } }]
		});
		check(
			'a rerun cannot replace pending data',
			!replay.isError && replay.sc.staged === 0,
			replay.text
		);
		const inbox = await call('validate', { focus: 'pending' });
		const onlyAdmitted = await call('search_pages', {
			records: { table, from: '2026-04-01', through: '2026-04-04' }
		});
		check(
			'pending drafts never enter record query results',
			onlyAdmitted.sc.total === 1 && !onlyAdmitted.text.includes('scheduled:'),
			onlyAdmitted.text
		);
		const queuedWeek = await call('validate', { focus: 'week', weekEnding: '2026-04-04' });
		check(
			'pending work discoverable separately from weekly evidence',
			inbox.text.includes('2026-04-01') &&
				inbox.text.includes('2026-04-02') &&
				!inbox.text.includes('Pilot finished') &&
				inbox.text.includes(pending_batch) &&
				inbox.text.includes('scheduled') &&
				queuedWeek.text.includes('pending') &&
				!queuedWeek.text.includes('Payload later'),
			inbox.text
		);
		actorUserId = 'editor-two';
		const hidden = await call('validate', { focus: 'pending' });
		const stolen = await call('sync_records', resume);
		check(
			'another editor cannot read or resume the batch',
			!hidden.text.includes(pending_batch) &&
				stolen.isError &&
				!stolen.text.includes('Pilot finished'),
			stolen.text
		);
		actorUserId = 'editor-one';
		const readback = await call('sync_records', resume);
		check(
			'form-less clients can inspect without saving',
			readback.text.includes('Pilot finished') &&
				!readback.text.includes('Changed draft') &&
				(await headSha()) === beforeStage,
			readback.text
		);
		for (const args of [
			{ ...scheduled, review: true },
			{ ...scheduled, check_keys: ['first'] },
			{ ...resume, records: input.records },
			{ ...resume, source: 'elsewhere' },
			{ ...scheduled, table: undefined, source_owned: OWNED }
		]) {
			const refused = await call('sync_records', args);
			check(
				'reject conflicting or misrouted queue arguments',
				refused.isError && (await headSha()) === beforeStage,
				refused.text
			);
		}
		next = 'cancel';
		await review({ ...resume, review: true });
		check(
			'cancel retains the whole batch',
			(await call('sync_records', resume)).text.includes('Payload ignored') &&
				(await headSha()) === beforeStage
		);
		next = 'mixed';
		const approved = await review({ ...resume, review: true });
		await replicationLag();
		const remainder = await call('sync_records', resume);
		check(
			'only skipped drafts remain after approval',
			!approved.isError &&
				remainder.text.includes('Payload later') &&
				!remainder.text.includes('Payload ignored') &&
				!remainder.text.includes('Payload private') &&
				!remainder.text.includes('Pilot finished') &&
				!!(await readPage(month))?.content.includes('scheduled:first'),
			remainder.text
		);
		const prior = (await readPage(table))!.content;
		await humanWrite(table, prior.replace('gist (text', 'summary (text'), 'Change required column');
		await replicationLag();
		const staleDraft = await call('sync_records', resume);
		check(
			'schema drift prevents stale draft admission',
			staleDraft.text.includes('Unavailable for saving') && staleDraft.text.includes('summary'),
			staleDraft.text
		);
		await humanDelete(table, 'Remove table before clearing the stale draft');
		await replicationLag();
		const beforeDiscard = await headSha();
		next = 'discard';
		const discard = await review({ ...resume, review: true });
		const cleared = await call('validate', { focus: 'pending' });
		const untouched = (await headSha()) === beforeDiscard;
		await humanWrite(table, prior, 'Restore declaration');
		await replicationLag();
		const recheck = await call('sync_records', scheduledCheck);
		check(
			'discard after table removal leaves Git untouched and permits future reuse',
			!discard.isError &&
				cleared.text.includes('No pending') &&
				JSON.stringify(recheck.sc.needed) === '["later","unseen"]' &&
				untouched,
			JSON.stringify(discard).slice(0, 180)
		);
	}
	await reviewer.close();
	// D1 scope, quota, concurrent retries, and expiry independent of the source store.
	const owner = { db, brainId, actorUserId };
	const [a, b] = await Promise.all([
		stageBatch(owner, table, 'race', input.records),
		stageBatch(owner, table, 'race', input.records)
	]);
	check('simultaneous staging has a single winner', (a?.staged ?? 0) + (b?.staged ?? 0) === 1);
	const id = a?.pending_batch ?? b?.pending_batch ?? '';
	check(
		'a batch cannot cross brains',
		!(await readBatch({ ...owner, brainId: 'another' }, table, 'race', id)).length
	);
	const fill = Array.from({ length: 98 }, (_, i) => ({ ...input.records[0], key: String(i) }));
	await stageBatch(owner, table, 'fill', fill);
	check(
		'a batch exceeding quota is never partially staged',
		!(await stageBatch(owner, table, 'overflow', batch.records)) &&
			!(await draftKeys(owner, table, 'overflow')).size
	);
	await db.prepare('UPDATE pending_records SET expires_at=0 WHERE brain_id=?1').bind(brainId).run();
	check(
		'expired drafts are invisible before cleanup',
		!(await draftSummary(owner)).length && !(await readBatch(owner, table, 'race', id)).length
	);
	await expireDrafts(db);
	check(
		'expiration removes the payloads',
		(await db.prepare('SELECT count(*) AS n FROM pending_records').first<{ n: number }>())?.n === 0
	);

	// Inside the try on purpose: `done()` sets process.exitCode rather than exiting,
	// so the finally below still deletes the scratch brain.
	done();
} finally {
	await brain.cleanup();
}
