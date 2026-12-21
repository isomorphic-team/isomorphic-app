// Corrections use the original source identity. A patch must never become
// an insert if a row has moved, disappeared or is waiting for admission.
import { appendRows, type Proposal } from './record-admission.ts';
import { readShard, type RecordRow } from './record-shards.ts';
import type { parseTable, RecordFields } from './record-schema.ts';

export function patchFields(
	row: RecordRow,
	patch: RecordFields,
	schema: ReturnType<typeof parseTable>
) {
	const fields: RecordFields = Object.create(null);
	for (const [k, v] of Object.entries(row.fields))
		fields[k] = schema.columns?.get(k)?.type === 'page[]' ? v.split(/(?<=\]\]),\s*(?=\[\[)/) : v;
	for (const [k, v] of Object.entries(patch)) {
		if (Array.isArray(v) && !v.length && schema.columns?.has(k)) delete fields[k];
		else fields[k] = v;
	}
	return fields;
}

function stored(fields: RecordFields) {
	return Object.fromEntries(
		Object.entries(fields).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])
	);
}

// Show each changed value exactly once. Retain the source and any
// unchanged claim context so the reviewer can assess a changed gist.
export function describeCorrection(row: RecordRow, proposal: Proposal) {
	const after = stored(proposal.fields);
	const labels = new Set([...Object.keys(row.fields), ...Object.keys(after)]);
	const lines: string[] = [];
	for (const name of labels) {
		const previous = row.fields[name];
		const next = Object.hasOwn(after, name) ? after[name] : undefined;
		if (previous !== next)
			lines.push(
				name +
					': ' +
					(JSON.stringify(previous) ?? '(unset)') +
					' → ' +
					(JSON.stringify(next) ?? '(clear)')
			);
		else if (['gist', 'claim', 'stance', 'provenance'].includes(name))
			lines.push(name + ': ' + JSON.stringify(next));
	}
	return lines.join('\n');
}

export function unchanged(row: RecordRow, proposal: Proposal) {
	return JSON.stringify(row.fields) === JSON.stringify(stored(proposal.fields));
}

// Replace only a uniquely located field block, keeping unrelated bytes
// (including annotations after the list) intact. Moving a dated row across
// months is a removal here and an append in the same atomic commit.
export function correctRows(path: string, original: string, edits: Proposal[]) {
	const parsed = readShard(path, original);
	if (parsed.invalid) return;
	let content = original;
	const expected = parsed.rows.slice();
	for (const edit of edits) {
		const index = expected.findIndex((r) => r.key === edit.key);
		const row = expected[index];
		if (!row || expected.some((r, i) => i !== index && r.key === edit.key)) return;
		const prefix = '## ' + row.key + '\n';
		const body = Object.entries(row.fields)
			.map(([k, v]) => '- ' + k + ': ' + v)
			.join('\n');
		const block = [prefix + '\n' + body, prefix + body].find((b) => content.includes(b));
		if (!block) return;
		const at = content.indexOf(block);
		const end = at + block.length;
		if (
			at !== content.lastIndexOf(block) ||
			(at && content[at - 1] !== '\n') ||
			(end < content.length && content[end] !== '\n')
		)
			return;
		const fields = stored(edit.fields);
		const date = fields.occurred_at;
		let replacement = '';
		if (path === row.table + '/' + date.slice(0, 7) + '.md') {
			const serialized = appendRows(path, '', [edit]);
			if (!serialized) return;
			replacement = serialized.slice(0, -1);
			expected[index] = { ...row, fields, date };
		} else {
			if (row.prose) return;
			expected.splice(index, 1);
		}
		content = content.slice(0, at) + replacement + content.slice(end);
	}
	const after = readShard(path, content);
	if (after.invalid || JSON.stringify(after.rows) !== JSON.stringify(expected)) return;
	return content;
}
