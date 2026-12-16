// Suppression is durable but never stores the proposed fields or raw source key.
import { writeFingerprint } from './write-dedupe.ts';
import { readShard } from './record-shards.ts';
import type { RecordFields } from './record-schema.ts';
export type Proposal = { key: string; fields: RecordFields; path?: string; body?: string };
export const suppressionId = (table: string, key: string) =>
	writeFingerprint('record', 'suppress', { table, key });

export function suppressions(text: string) {
	const entries = new Map<string, string>();
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const m = /^([0-9a-f]{64}) (declined|excluded)$/.exec(line);
		if (!m) return;
		entries.set(m[1], m[2]);
	}
	return entries;
}

// Round-trip the entire updated shard. Malformed Markdown (such as an open
// fence) must never absorb an accepted row, nor can a value inject a new row.
export function appendRows(path: string, current: string, records: Proposal[]) {
	const before = readShard(path, current);
	if (before.invalid) return;
	const fields = records.map((r) =>
		Object.fromEntries(
			Object.entries(r.fields).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])
		)
	);
	const blocks = records.map(
		(r, i) =>
			'## ' +
			r.key +
			'\n\n' +
			Object.entries(fields[i])
				.map(([k, v]) => '- ' + k + ': ' + v)
				.join('\n')
	);
	const content = current + (current ? '\n\n' : '') + blocks.join('\n\n') + '\n';
	const after = readShard(path, content);
	if (after.invalid || after.rows.length !== before.rows.length + records.length) return;
	if (
		!records.every((r, i) => {
			const row = after.rows[before.rows.length + i];
			return row.key === r.key && JSON.stringify(fields[i]) === JSON.stringify(row.fields);
		})
	)
		return;
	return content;
}
