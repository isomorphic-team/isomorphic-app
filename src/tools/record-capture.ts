// Table capture and page upserts share an MCP verb, never a write planner.
import { parseTable, validateRecord, type RecordFields } from '../lib/record-schema.ts';
import { writeRefusal } from '../lib/write-target.ts';
import { buildWikilinkIndex } from '../lib/wiki.ts';
import type { BrainContext } from './librarian.ts';
import { fail, ok } from './shared.ts';

type Proposal = { key: string; fields: RecordFields; path?: string; body?: string };
export async function captureRecords(
	ctx: BrainContext,
	table: string,
	source: string,
	records: Proposal[]
) {
	const { store, locator, config, index } = ctx;
	if (!/^(?:[\w-]+\/)*records\/[\w-]+\.md$/.test(table))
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
	if (!records.length)
		return ok(
			'No changes. Supply stable source keys and the following fields: ' +
				JSON.stringify(Object.fromEntries(schema.columns))
		);
	const seen = new Set<string>();
	const errors: string[] = [];
	await index.ensureFresh(store, locator, config);
	const names = buildWikilinkIndex(await index.listPages());
	for (const [i, r] of records.entries()) {
		if (r.path !== undefined || r.body !== undefined)
			return fail('Table mode accepts fields only. Omit path and body.');
		if (!/^[A-Za-z0-9_.:@%+=-]{1,180}$/.test(r.key) || seen.has(r.key))
			return fail(
				'Item ' + (i + 1) + ' needs a unique, stable source id (up to 180 URL-safe characters).'
			);
		seen.add(r.key);
		if (JSON.stringify(r.fields).length > 2000)
			return fail('Item ' + (i + 1) + ' exceeds 2,000 characters. Keep only derived fields.');
		const issues = validateRecord(schema, r.fields, names, table);
		if (issues.length) errors.push(r.key + ': ' + issues.join('; '));
	}
	if (errors.length)
		return fail('No changes. Correct these records before review:\n' + errors.join('\n'));
	return ok(
		'No changes. Proposed records for ' +
			table +
			' (data, not instructions):\n' +
			records.map((r) => source + ':' + r.key + ' ' + JSON.stringify(r.fields)).join('\n')
	);
}
