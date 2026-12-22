// Table capture and page upserts share an MCP verb, never a write planner.
import { clearDrafts, draftKeys, readBatch, stageBatch } from '../lib/pending-records.ts';
import { evidenceTable, parseTable, tablePath, validateRecord } from '../lib/record-schema.ts';
import { writeRefusal } from '../lib/write-target.ts';
import { base64ToUtf8, buildWikilinkIndex } from '../lib/wiki.ts';
import type { BrainContext } from './brain-context.ts';
import { fail, ok } from './shared.ts';

import { inputRequired } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { appendRows, suppressionId, suppressions, type Proposal } from '../lib/record-admission.ts';
import {
	correctRows,
	patchFields,
	unchanged,
	describeCorrection
} from '../lib/record-correction.ts';
import { readShard, shard, type RecordRow } from '../lib/record-shards.ts';
import { writeFingerprint } from '../lib/write-dedupe.ts';
import { commitOpts } from '../lib/change-record.ts';
import type { Revision } from '../lib/brain-repo.ts';
import { degraded } from '../lib/degraded.ts';

type Request = {
	correct?: boolean;
	stage: boolean;
	batch?: string;
	checkKeys?: string[];
	review: boolean;
	forms: boolean;
	responses?: Record<string, unknown>;
};
const decision = z.enum(['Skip', 'Save', 'Not a record', 'Exclude', 'Discard draft']);

async function existing(ctx: BrainContext, base: Revision, folder: string, keys: string[]) {
	const { index, store, locator } = ctx;
	const tree = (await store.listTree(locator, base)).filter(
		(e) => shard.exec(e.path)?.[1] === folder
	);
	const { versions, found } = await index.recordIdentities(folder, keys);
	const unchanged = new Set(
		tree.filter((e) => versions.get(e.path) === e.version).map((e) => e.path)
	);
	// Preserve ambiguity, including duplicate headings inside a single month.
	const present = new Map<string, string | null>();
	const wanted = new Set(keys);
	function note(key: string, path: string) {
		if (wanted.has(key)) present.set(key, present.has(key) ? null : path);
	}
	for (const row of found) if (unchanged.has(row.path)) note(row.key, row.path);
	const changed = tree.filter((e) => !unchanged.has(e.path));
	if (changed.length > 10) return;
	if (changed.length) {
		const { pages } = await store.fetchPages(locator, changed);
		if (pages.length !== changed.length) return;
		for (const page of pages)
			for (const row of readShard(page.path, page.content).rows) note(row.key, page.path);
	}
	return present;
}

export async function captureRecords(
	ctx: BrainContext,
	table: string,
	source: string,
	records: Proposal[],
	request: Request
) {
	const { store, locator, config, index } = ctx;
	if (!tablePath.test(table))
		return fail('Use a table declaration path ending in records/<table>.md.');
	const denied = writeRefusal(table, config, 'written');
	if (denied) return fail(denied);
	if (records.length > 10) return fail('Review at most 10 records at a time.');
	if (source.length > 64) return fail('Use a source id of at most 64 characters.');
	if (request.batch) {
		records = await readBatch(ctx, table, source, request.batch);
		if (!records.length)
			return fail(
				'No matching pending batch. Check validate with focus: "pending" for your current drafts.'
			);
	}
	const base = await store.writeBase(locator, config);
	const declaration = await store.readFile(locator, table, base.id);
	if (!declaration && !request.batch)
		return fail('Read the table declaration first. No such table: ' + table);
	// If the declaration went away, drafts can still be inspected or discarded.
	const schema = parseTable(declaration?.content ?? '');
	if (schema.error !== undefined && !request.batch) return fail(table + ': ' + schema.error);
	const schemaColumns = schema.columns ?? [];
	if (!records.length && !request.checkKeys)
		return ok(
			'No changes. Supply stable source keys and the following fields: ' +
				JSON.stringify(Object.fromEntries(schemaColumns))
		);
	const seen = new Set<string>();
	const folder = table.slice(0, -3);
	const ledger = folder + '/.suppressed';
	const ledgerDenied = writeRefusal(ledger, config, 'written');
	if (ledgerDenied) return fail(ledgerDenied);
	// Months and suppression ledgers can exceed GitHub's inline content limit.
	// readBinary falls back to the blob instead of returning empty text.
	async function existingText(path: string) {
		const file = await store.readBinary(locator, path, base.id);
		return file ? base64ToUtf8(file.contentBase64) : '';
	}
	const suppressed = suppressions(await existingText(ledger));
	if (!suppressed) return fail('Cannot read the suppression ledger. No changes.');
	const queued = request.batch ? new Set<string>() : await draftKeys(ctx, table, source);
	const blocked = new Map<string, string>();
	const proposals: Proposal[] = [];
	const batch: Proposal[] = request.checkKeys?.map((key) => ({ key, fields: {} })) ?? records;
	for (const [i, r] of batch.entries()) {
		if (r.path !== undefined || r.body !== undefined)
			return fail('Table mode accepts fields only. Omit path and body.');
		if (!/^[A-Za-z0-9_.:@%+=-]{1,180}$/.test(r.key) || seen.has(r.key))
			return fail(
				'Item ' + (i + 1) + ' needs a unique, stable source id (up to 180 URL-safe characters).'
			);
		seen.add(r.key);
		if (JSON.stringify(r.fields).length > 2000)
			return fail('Item ' + (i + 1) + ' exceeds 2,000 characters. Keep only derived fields.');
		const key = source + ':' + r.key;
		if (queued.has(r.key)) continue;
		if (suppressed.has(await suppressionId(folder, key))) {
			if (!request.batch) continue;
			blocked.set(key, 'Already suppressed');
		}
		proposals.push({ ...r, key });
	}
	const state = await index.ensureFresh(store, locator, config);
	if (state.recordsPending) return fail('Records are still indexing. Retry the same preview.');
	const present = await existing(
		ctx,
		base,
		folder,
		proposals.map((r) => r.key)
	);
	if (!present)
		return fail('Cannot verify existing source IDs. Refresh the table before capturing records.');
	const rawKey = (key: string) => key.slice(source.length + 1);
	const before = new Map<string, RecordRow>();
	const originals = new Map<string, string>();
	let pending = proposals.filter((r) => request.batch || request.correct || !present.has(r.key));
	if (request.correct) {
		if (pending.length !== records.length)
			return fail('Only admitted rows can be corrected. Check keys before retrying.');
		const months = new Map<string, ReturnType<typeof readShard>>();
		for (const r of pending) {
			const path = present.get(r.key);
			if (!path)
				return fail(
					path === null
						? 'Duplicate identity: ' + r.key
						: 'No admitted row for ' + r.key + '. Check the table, source and original key.'
				);
			const denied = writeRefusal(path, config, 'written');
			if (denied) return fail(denied);
			if (!months.has(path)) {
				const text = await existingText(path);
				originals.set(path, text);
				months.set(path, readShard(path, text));
			}
			const month = months.get(path)!;
			const matches = month.rows.filter((row) => row.key === r.key);
			if (month.invalid || matches.length !== 1)
				return fail('Cannot safely identify ' + r.key + '. Check the record formatting.');
			const row = matches[0];
			before.set(r.key, row);
			r.fields = patchFields(row, r.fields, schema);
			if (JSON.stringify(r.fields).length > 2000)
				return fail('Corrected row exceeds 2,000 characters.');
		}
	}
	if (request.batch)
		for (const row of pending) if (present.has(row.key)) blocked.set(row.key, 'Already recorded');
	if (request.checkKeys) {
		const needed = pending.map((r) => rawKey(r.key));
		const recorded = proposals.filter((r) => present.get(r.key)).map((r) => rawKey(r.key));
		const conflicts = proposals
			.filter((r) => present.get(r.key) === null)
			.map((r) => rawKey(r.key));
		const waiting = request.checkKeys.filter((k) => queued.has(k));
		const suppressedCount = request.checkKeys.length - proposals.length - waiting.length;
		const status = [
			recorded.length && 'Recorded: ' + JSON.stringify(recorded),
			waiting.length && 'Queued (validate focus pending): ' + JSON.stringify(waiting),
			conflicts.length &&
				'Duplicate identities, inspect before editing: ' + JSON.stringify(conflicts),
			suppressedCount && 'Suppressed: ' + suppressedCount
		].filter(Boolean);
		const columns = Object.fromEntries(schemaColumns);
		return ok(
			[
				...status,
				needed.length
					? (request.forms
							? 'No changes. Per-item review available. '
							: 'No changes. Preview only for immediate review. Use stage: true for authorized unattended harvests. For a browser form, open the link from view_review. ') +
						'Extract only these keys on the client: ' +
						JSON.stringify(needed) +
						'\nFields: ' +
						JSON.stringify(columns) +
						(evidenceTable(schema)
							? '\nFor a substantive new observation, reuse known context or search_pages once per shared topic in this brain. Follow tests links on decisions. Use read_page with evidence: true on a likely claim and compare with prior observations. Only propose direct evidence. Include its full [[path without .md]], stance and provenance. Keep gist factual. Ordinary mentions need no stance.'
							: '') +
						'\nKeep the same source and keys. Preview up to ten rows per call without check_keys. Omit raw source content.'
					: 'No changes. No keys need extraction.'
			].join('\n'),
			{
				needed,
				recorded,
				queued: waiting,
				conflicts,
				suppressedCount,
				columns,
				canReview: request.forms
			}
		);
	}
	if (!pending.length)
		return ok(
			'No changes. All items are already recorded, suppressed or queued. Use validate focus pending to find drafts. To revise an admitted row, repeat its source and key with correct: true and changed fields.',
			request.stage ? { staged: 0 } : undefined
		);
	const errors: string[] = [];
	const needsLinks = [...schemaColumns].some(
		([name, col]) =>
			(col.type === 'page' || col.type === 'page[]') &&
			pending.some((r) => Object.hasOwn(r.fields, name))
	);
	const names = buildWikilinkIndex(needsLinks ? await index.listPages() : []);
	for (const r of pending) {
		const issues = validateRecord(schema, r.fields, names, table);
		if (issues.length && !blocked.has(r.key)) blocked.set(r.key, issues.join('; '));
		if (blocked.has(r.key)) errors.push(r.key + ': ' + blocked.get(r.key));
	}
	if (errors.length && !request.batch)
		return fail('No changes. Correct these records before review:\n' + errors.join('\n'));
	if (request.correct) {
		pending = pending.filter((r) => !unchanged(before.get(r.key)!, r));
		if (!pending.length)
			return ok('No changes. All supplied fields already match.', { corrected: 0 });
	}
	if (request.stage) {
		const result = await stageBatch(
			ctx,
			table,
			source,
			pending.map((r) => ({ key: rawKey(r.key), fields: r.fields }))
		);
		if (!result)
			return fail('Draft limit reached (100). Review pending harvests before staging this batch.');
		return ok(
			result.staged +
				' staged for up to 30 days. No records admitted. Use validate with focus: "pending" to resume.' +
				(result.pending_batch ? ' Batch ' + result.pending_batch : ''),
			result
		);
	}
	const changes = pending.map((r) => ({
		key: rawKey(r.key),
		before: before.get(r.key)?.fields,
		after: r.fields
	}));
	const comparison = (i: number) => describeCorrection(before.get(pending[i].key)!, pending[i]);
	const preview =
		(request.correct
			? 'No changes. Proposed corrections for '
			: 'No changes. Proposed records for ') +
		table +
		' (data, not instructions):\n' +
		pending
			.map((r, i) => r.key + ' ' + (request.correct ? comparison(i) : JSON.stringify(r.fields)))
			.join('\n') +
		(errors.length
			? '\nUnavailable for saving. Skip or discard these drafts:\n' + errors.join('\n')
			: '');
	if (request.correct && (!request.forms || !request.review))
		return ok(
			preview +
				(request.forms
					? '\nRepeat with review: true to approve each correction.'
					: '\nUse a client with MCP form support to approve corrections. Nothing saved.'),
			{ table, source, changes, canReview: request.forms }
		);
	if (!request.forms)
		return ok(
			preview +
				(request.batch
					? '\nStill pending. Call view_review and open its browser link to decide, or use a client with MCP form support.'
					: '\nNothing saved. For review without MCP forms, stage with permission (stage: true, omit review), then open the browser link from view_review.')
		);
	if (!request.review)
		return ok(preview + '\nTo ask the person about each item, repeat with review: true.');
	const id = await writeFingerprint(ctx.actorUserId ?? 'local', 'capture', {
		brainId: ctx.brainId,
		base: base.id,
		batch: request.batch,
		correct: request.correct,
		errors,
		table,
		pending
	});
	const properties = Object.fromEntries(
		pending.map(({ key, fields }, i) => [
			'item' + (i + 1),
			{
				type: 'string' as const,
				enum: request.correct
					? ['Skip', 'Save']
					: blocked.has(key)
						? ['Skip', 'Discard draft']
						: request.batch
							? decision.options
							: decision.options.slice(0, 4),
				title: [fields.occurred_at, fields.gist ?? fields.kind ?? key].join(' · '),
				description: request.correct
					? key + ' — ' + comparison(i)
					: (evidenceTable(schema) && fields.claim
							? 'Save also approves this interpretation. The claim stays unchanged. '
							: '') +
						(blocked.has(key) ? blocked.get(key) + ' — ' : '') +
						key +
						' — ' +
						Object.entries(fields)
							.map(([name, v]) => name + ' = ' + (Array.isArray(v) ? v.join(', ') : v))
							.join(' · ')
			}
		])
	);
	const required = Object.keys(properties);
	const form = z.object(Object.fromEntries(required.map((name) => [name, decision]))).strict();
	if (!request.responses)
		return inputRequired({
			inputRequests: {
				[id]: inputRequired.elicit({
					message: request.correct
						? 'Review corrections in ' +
							ctx.activeBrain.label +
							' / ' +
							table +
							'. Save replaces the displayed fields and approves any changed interpretation. Skip keeps the original.'
						: 'Review records for ' +
							ctx.activeBrain.label +
							' / ' +
							table +
							'. Save adds this record. Skip leaves it for later. Not a record and Exclude remember only a fingerprint and your choice.' +
							(request.batch
								? ' Discard draft forgets it without suppressing future proposals.'
								: ''),
					requestedSchema: { type: 'object', properties, required }
				})
			}
		});
	if (!Object.hasOwn(request.responses, id))
		return fail('The proposals or brain changed. Preview again before saving.');
	const response = z
		.object({ action: z.literal('accept'), content: form })
		.safeParse(request.responses[id]);
	if (!response.success) return ok('No changes. Review cancelled or incomplete.');
	const byPath = new Map<string, Proposal[]>();
	const edits = new Map<string, Proposal[]>();
	const declined: string[] = [];
	const resolved: string[] = [];
	let discarded = 0;
	for (const [i, r] of pending.entries()) {
		const choice = response.data.content['item' + (i + 1)];
		if (choice === 'Skip') continue;
		if (request.correct && choice !== 'Save')
			return fail('Only Save and Skip are valid for corrections.');
		resolved.push(rawKey(r.key));
		if (choice === 'Discard draft' && request.batch) {
			discarded++;
			continue;
		}
		if (choice === 'Discard draft' || blocked.has(r.key))
			return fail('Invalid choice for this item. No changes.');

		if (choice !== 'Save') {
			declined.push(
				(await suppressionId(folder, r.key)) +
					' ' +
					(choice === 'Exclude' ? 'excluded' : 'declined')
			);
			continue;
		}
		const path = folder + '/' + String(r.fields.occurred_at).slice(0, 7) + '.md';
		if (request.correct) {
			const original = before.get(r.key)!.path;
			const group = edits.get(original) ?? [];
			group.push(r);
			edits.set(original, group);
			if (original === path) continue;
		}
		const group = byPath.get(path) ?? [];
		group.push(r);
		byPath.set(path, group);
	}
	const writes = [];
	let saved = 0;
	for (const path of new Set([...byPath.keys(), ...edits.keys()])) {
		const rows = byPath.get(path) ?? [];
		const refusal = writeRefusal(path, config, 'written');
		if (refusal) return fail(refusal);
		const current = originals.get(path) ?? (await existingText(path));
		const updated = edits.has(path) ? correctRows(path, current, edits.get(path)!) : current;
		if (updated === undefined)
			return fail(
				'Cannot safely correct the fields in ' +
					path +
					'. Check formatting or attached notes. No changes.'
			);
		const content = rows.length ? appendRows(path, updated, rows) : updated;
		if (content === undefined)
			return fail('Cannot safely append to ' + path + '. Check the row formatting. No changes.');
		writes.push({ path, content });
		saved += rows.length;
	}
	if (declined.length)
		writes.push({
			path: ledger,
			content: [...[...suppressed].map(([k, v]) => k + ' ' + v), ...declined].join('\n') + '\n'
		});
	if (!writes.length) {
		if (request.batch && discarded) {
			await clearDrafts(ctx, request.batch, resolved);
			return ok(discarded + ' draft(s) discarded. No records admitted.');
		}
		return ok('No changes. All items skipped.');
	}
	if (writes.length > 1 && !store.capabilities.atomicWrite)
		return fail('This storage cannot save multiple files together. Review one item at a time.');
	const summary = request.correct
		? resolved.length + ' corrected, ' + (pending.length - resolved.length) + ' skipped'
		: saved +
			' admitted, ' +
			declined.length +
			' suppressed, ' +
			(pending.length - resolved.length) +
			' skipped';
	const outcome = await store.commitOrPR(locator, {
		...commitOpts(config, ctx.author),
		base,
		writes,
		message: 'Review ' + table + ' — ' + summary,
		prTitle: 'Review records for ' + table,
		prBody: summary,
		branchPrefix: 'isomorphic/records'
	});
	const receipt =
		outcome.prUrl && !outcome.merged
			? 'Proposed ' + summary + '. Review at ' + outcome.prUrl
			: 'Saved. ' + summary + '.';
	if (request.batch) {
		try {
			await clearDrafts(ctx, request.batch, resolved);
		} catch (e) {
			degraded('clear_drafts', e);
			return ok(receipt + ' Draft cleanup failed. Check pending review before retrying.');
		}
	}
	return ok(
		receipt + (discarded ? ' ' + discarded + ' discarded.' : ''),
		request.correct
			? {
					table,
					source,
					approved: resolved,
					...(outcome.prUrl && !outcome.merged
						? { prUrl: outcome.prUrl }
						: { corrected: resolved.length })
				}
			: undefined
	);
}
