// The key lives in the section heading. Only declared fields can become row data.
import { tableFences } from './record-shards.ts';
import { datePart } from './view-directives.ts';
import { resolveWikilink, type WikilinkIndex } from './wiki.ts';

export const tablePath = /^(?:[\w-]+\/)*records\/[\w-]+\.md$/;

type Column = { type: string; required: boolean; choices?: string[]; under?: string };
type Schema =
	{ columns: Map<string, Column>; error?: undefined } | { error: string; columns?: undefined };
export type RecordFields = Record<string, string | string[]>;

export function parseTable(markdown: string): Schema {
	const fences = tableFences(markdown);
	if (fences.length !== 1)
		return { error: 'Expected one okf-table block under # Schema on a Record Table page.' };
	const columns = new Map<string, Column>();
	let key: string | undefined;
	for (const line of fences[0].split('\n')) {
		if (!line.trim()) continue;
		const match = /^\s*(key|field|link):\s*([A-Za-z_][\w-]*)\s*\(([^()]+)\)(?:\s+.*)?$/.exec(line);
		if (!match) return { error: 'Invalid schema line: ' + line.slice(0, 120) };
		const [, kind, name, spec] = match;
		if (
			columns.has(name) ||
			key === name ||
			['__proto__', 'constructor', 'prototype'].includes(name)
		)
			return { error: 'Duplicate or reserved column ' + name };
		const [type, ...options] = spec.split(',').map((s) => s.trim());
		if (kind === 'key') {
			if (key || type !== 'string' || options.length)
				return { error: 'Declare at most one string key.' };
			key = name;
			continue;
		}
		const col: Column = { type, required: false };
		if (kind === 'link') {
			if (!['page', 'page[]'].includes(type))
				return { error: 'Expected page or page[] for ' + name };
		} else if (type.startsWith('enum:')) {
			col.choices = type
				.slice(5)
				.split('|')
				.map((s) => s.trim());
			if (col.choices.some((v) => !v) || new Set(col.choices).size !== col.choices.length)
				return { error: 'Invalid enum for ' + name };
		} else if (!['text', 'string', 'number', 'boolean', 'date'].includes(type))
			return { error: 'Unsupported field type for ' + name };
		for (const option of options) {
			if (option === 'required' && !col.required) col.required = true;
			else if (kind === 'link' && !col.under && /^under:\s*(?:[\w-]+\/)+$/.test(option))
				col.under = option.slice(6).trim();
			else return { error: 'Invalid option for ' + name + ': ' + option };
		}
		columns.set(name, col);
	}
	const date = columns.get('occurred_at');
	if (date?.type !== 'date' || !date.required)
		return { error: 'Declare field: occurred_at (date, required).' };
	return { columns };
}

// The complete convention opts a table in. A column named claim alone has no special meaning.
export function evidenceTable(schema: Schema) {
	const cols = schema.columns;
	return (
		cols?.get('claim')?.type === 'page' &&
		cols.get('stance')?.choices?.join('|') === 'supports|challenges|qualifies' &&
		cols.get('gist')?.type === 'text' &&
		cols.get('provenance')?.type === 'text'
	);
}

export function validateRecord(
	schema: Schema,
	fields: RecordFields,
	names: WikilinkIndex,
	table: string
) {
	if (schema.error !== undefined) return [schema.error];
	const errors: string[] = [];
	if (evidenceTable(schema) && (fields.claim !== undefined || fields.stance !== undefined)) {
		const target = typeof fields.claim === 'string' && /^\[\[([^\[\]|#]+)\]\]$/.exec(fields.claim);
		if (
			!target ||
			resolveWikilink(names, target[1]) !== target[1] + '.md' ||
			!['stance', 'gist', 'provenance'].every(
				(k) => typeof fields[k] === 'string' && fields[k].trim()
			)
		)
			errors.push(
				'For evidence supply claim as the full [[path without .md]], stance, factual gist and provenance. Otherwise omit claim and stance.'
			);
	}
	const root = table.slice(0, table.lastIndexOf('records/'));
	for (const name of Object.keys(fields))
		if (!schema.columns.has(name)) errors.push(name + ' is undeclared');
	for (const [name, col] of schema.columns) {
		const raw = Object.hasOwn(fields, name) ? fields[name] : undefined;
		const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
		if (!values.length) {
			if (col.required || raw !== undefined) errors.push(name + ' is required');
			continue;
		}
		if (col.type !== 'page[]' && Array.isArray(raw)) {
			errors.push(name + ' must be one value');
			continue;
		}
		for (const v of values) {
			if (!v.trim() || v.trim() !== v || /[\u0000-\u001f\u007f]/.test(v)) {
				errors.push(name + ' must be nonempty single-line text');
				continue;
			}
			if (col.choices && !col.choices.includes(v))
				errors.push(name + ' must be one of ' + col.choices.join(', '));
			if (col.type === 'date' && datePart(v) !== v)
				errors.push(name + ' must be a real YYYY-MM-DD date');
			if (col.type === 'number' && (!/^-?\d+(?:\.\d+)?$/.test(v) || !Number.isFinite(Number(v))))
				errors.push(name + ' must be a number');
			if (col.type === 'boolean' && !['true', 'false'].includes(v))
				errors.push(name + ' must be true or false');
			if (col.type === 'page' || col.type === 'page[]') {
				const match = /^\[\[([^\[\]|#]+)\]\]$/.exec(v);
				const path = match && resolveWikilink(names, match[1]);
				if (!path || (col.under && !path.startsWith(root + col.under)))
					errors.push(
						name + ' needs a resolving [[page]]' + (col.under ? ' under ' + root + col.under : '')
					);
			}
		}
	}
	return errors;
}
