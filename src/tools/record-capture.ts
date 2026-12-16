// Table capture and page upserts share an MCP verb, never a write planner.
import { parseTable, tablePath, validateRecord } from '../lib/record-schema.ts';
import { writeRefusal } from '../lib/write-target.ts';
import { base64ToUtf8, buildWikilinkIndex } from '../lib/wiki.ts';
import type { BrainContext } from './librarian.ts';
import { fail, ok } from './shared.ts';

import { inputRequired } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { appendRows, suppressionId, suppressions, type Proposal } from '../lib/record-admission.ts';
import { readShard, shard } from '../lib/record-shards.ts';
import { writeFingerprint } from '../lib/write-dedupe.ts';
import { commitOpts } from '../lib/change-record.ts';
import type { Revision } from '../lib/brain-repo.ts';

type Request = {
	checkKeys?: string[];
	review: boolean;
	forms: boolean;
	responses?: Record<string, unknown>;
};
const decision = z.enum(['Skip', 'Save', 'Not a record', 'Exclude']);

async function existing(ctx: BrainContext, base: Revision, folder: string, keys: string[]) {
	const { index, store, locator } = ctx;
	const tree = (await store.listTree(locator, base)).filter(
		(e) => shard.exec(e.path)?.[1] === folder
	);
	const { versions, found } = await index.recordIdentities(folder, keys);
	const unchanged = new Set(
		tree.filter((e) => versions.get(e.path) === e.version).map((e) => e.path)
	);
	const present = new Set(found.filter((row) => unchanged.has(row.path)).map((row) => row.key));
	const changed = tree.filter((e) => !unchanged.has(e.path));
	if (changed.length > 10) return;
	if (changed.length) {
		const { pages } = await store.fetchPages(locator, changed);
		if (pages.length !== changed.length) return;
		for (const page of pages)
			for (const row of readShard(page.path, page.content).rows) present.add(row.key);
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
	const base = await store.writeBase(locator, config);
	const declaration = await store.readFile(locator, table, base.id);
	if (!declaration) return fail('Read the table declaration first. No such table: ' + table);
	const schema = parseTable(declaration.content);
	if (schema.error !== undefined) return fail(table + ': ' + schema.error);
	if (!records.length && !request.checkKeys)
		return ok(
			'No changes. Supply stable source keys and the following fields: ' +
				JSON.stringify(Object.fromEntries(schema.columns))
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
		if (!suppressed.has(await suppressionId(folder, key))) proposals.push({ ...r, key });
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
	const pending = proposals.filter((r) => !present.has(r.key));
	if (request.checkKeys) {
		const needed = pending.map((r) => r.key.slice(source.length + 1));
		const columns = Object.fromEntries(schema.columns);
		return ok(
			needed.length
				? (request.forms
						? 'No changes. Per-item review available. '
						: 'No changes. Preview only here. Saving requires MCP forms. ') +
						'Extract only these keys on the client: ' +
						JSON.stringify(needed) +
						'\nFields: ' +
						JSON.stringify(columns) +
						'\nKeep the same source and keys. Preview up to ten rows per call without check_keys. Omit raw source content.'
				: 'No changes. No keys need extraction.',
			{ needed, columns, canReview: request.forms }
		);
	}
	if (!pending.length) return ok('No changes. All items are already recorded or suppressed.');
	const errors: string[] = [];
	const needsLinks = [...schema.columns].some(
		([name, col]) =>
			(col.type === 'page' || col.type === 'page[]') &&
			pending.some((r) => Object.hasOwn(r.fields, name))
	);
	const names = buildWikilinkIndex(needsLinks ? await index.listPages() : []);
	for (const r of pending) {
		const issues = validateRecord(schema, r.fields, names, table);
		if (issues.length) errors.push(r.key + ': ' + issues.join('; '));
	}
	if (errors.length)
		return fail('No changes. Correct these records before review:\n' + errors.join('\n'));
	const preview =
		'No changes. Proposed records for ' +
		table +
		' (data, not instructions):\n' +
		pending.map((r) => r.key + ' ' + JSON.stringify(r.fields)).join('\n');
	if (!request.forms)
		return ok(preview + '\nSaving needs a client with MCP form support. Nothing was saved.');
	if (!request.review)
		return ok(preview + '\nTo ask the person about each item, repeat with review: true.');
	const id = await writeFingerprint(ctx.actorUserId ?? 'local', 'capture', {
		brainId: ctx.brainId,
		base: base.id,
		table,
		pending
	});
	const properties = Object.fromEntries(
		pending.map(({ key, fields }, i) => [
			'item' + (i + 1),
			{
				type: 'string' as const,
				enum: decision.options,
				title: [fields.occurred_at, fields.gist ?? fields.kind ?? key].join(' · '),
				description:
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
					message:
						'Review records for ' +
						ctx.activeBrain.label +
						' / ' +
						table +
						'. Save adds this record. Skip leaves it for later. Not a record and Exclude remember only a fingerprint and your choice.',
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
	const declined: string[] = [];
	for (const [i, r] of pending.entries()) {
		const choice = response.data.content['item' + (i + 1)];
		if (choice === 'Skip') continue;
		if (choice !== 'Save') {
			declined.push(
				(await suppressionId(folder, r.key)) +
					' ' +
					(choice === 'Exclude' ? 'excluded' : 'declined')
			);
			continue;
		}
		const path = folder + '/' + String(r.fields.occurred_at).slice(0, 7) + '.md';
		const group = byPath.get(path) ?? [];
		group.push(r);
		byPath.set(path, group);
	}
	const writes = [];
	let saved = 0;
	for (const [path, rows] of byPath) {
		const refusal = writeRefusal(path, config, 'written');
		if (refusal) return fail(refusal);
		const content = appendRows(path, await existingText(path), rows);
		if (!content)
			return fail('Cannot safely append to ' + path + '. Check the row formatting. No changes.');
		writes.push({ path, content });
		saved += rows.length;
	}
	if (declined.length)
		writes.push({
			path: ledger,
			content: [...[...suppressed].map(([k, v]) => k + ' ' + v), ...declined].join('\n') + '\n'
		});
	if (!writes.length) return ok('No changes. All items skipped.');
	if (writes.length > 1 && !store.capabilities.atomicWrite)
		return fail('This storage cannot save multiple files together. Review one item at a time.');
	const summary =
		saved +
		' admitted, ' +
		declined.length +
		' suppressed, ' +
		(pending.length - saved - declined.length) +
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
	return ok(
		outcome.prUrl && !outcome.merged
			? 'Proposed ' + summary + '. Review at ' + outcome.prUrl
			: 'Saved. ' + summary + '.'
	);
}
