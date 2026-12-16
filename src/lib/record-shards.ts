// A record is a keyed occurrence within a table. A shard is its storage
// location, never its identity. Keep the reader independent of D1 and MCP.
import { Lexer, type Token, type Tokens } from 'marked';
import { parseFrontmatter } from './wiki.ts';
import { datePart } from './view-directives.ts';

export interface RecordRow {
	kind: 'record';
	table: string;
	key: string;
	path: string;
	date: string;
	fields: Record<string, string>;
	prose: string;
}

export const shard = /^((?:.*\/)?records\/[^/]+)\/(\d{4}-\d{2})\.md$/;
export function tableFences(markdown: string): string[] {
	const { frontmatter, body } = parseFrontmatter(markdown);
	if (frontmatter?.type !== 'Record Table') return [];
	const fences: string[] = [];
	let schema = false;
	for (const token of Lexer.lex(body)) {
		if (token.type === 'heading') schema = token.depth === 1 && token.text === 'Schema';
		if (schema && token.type === 'code' && token.lang === 'okf-table') fences.push(token.text);
	}
	return fences;
}
export function declared(markdown: string) {
	return tableFences(markdown).length > 0;
}

// Parse top-level blocks so headings in code samples never become records.
// Keep arbitrary scalar fields, including multi-party links, and multiline prose.
export function readShard(path: string, markdown: string) {
	const match = shard.exec(path);
	if (!match) throw new Error('Expected a monthly records path');
	const [, table, month] = match;
	const rows: RecordRow[] = [];
	let invalid = 0;
	let key: string | undefined;
	let blocks: Token[] = [];
	function finish() {
		if (key === undefined) return;
		const [list, ...rest] = blocks;
		if (!key || list?.type !== 'list' || list.ordered) {
			invalid++;
			return;
		}
		const fields: Record<string, string> = Object.create(null);
		for (const item of list.items as Tokens.ListItem[]) {
			const field = /^([a-zA-Z_][\w-]*):[ \t]*(.*)$/.exec(item.text.trim());
			if (!field || field[1] in fields) {
				invalid++;
				return;
			}
			fields[field[1]] = field[2];
		}
		const date = fields.occurred_at;
		if (!date || datePart(date) !== date || date.slice(0, 7) !== month) {
			invalid++;
			return;
		}
		rows.push({
			kind: 'record',
			table,
			path,
			key,
			date,
			fields,
			prose: rest
				.map((t) => t.raw)
				.join('')
				.trim()
		});
	}
	for (const token of Lexer.lex(parseFrontmatter(markdown).body)) {
		if (token.type === 'heading' && token.depth <= 2) {
			finish();
			key = token.depth === 2 ? token.text.trim() : undefined;
			blocks = [];
		} else if (key !== undefined && (blocks.length || token.type !== 'space')) blocks.push(token);
	}
	finish();
	return { rows, invalid };
}
