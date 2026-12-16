// Read existing notes without promoting their action items to records.
import { Lexer, type Tokens } from 'marked';
import { parseFrontmatter } from './wiki.ts';
import { datePart } from './view-directives.ts';
import { declared, readShard, shard, type RecordRow } from './record-shards.ts';

type Candidate = { kind: 'decision' | 'action'; path: string; date: string; text: string };
export type WeeklyItem = RecordRow | Candidate;

export function weekStart(end: string) {
	const start = new Date(end + 'T00:00:00Z');
	start.setUTCDate(start.getUTCDate() - 6);
	return start.toISOString().slice(0, 10);
}

function meetingDate(path: string) {
	if (shard.test(path)) return;
	if (/(?:^|\/)transcripts?\//i.test(path)) return;
	return /(?:^|\/)meetings\/(?:[^/]+\/)*(\d{4}-\d\d-\d\d)(?!\d)[^/]*\.md$/i.exec(path)?.[1];
}

// Select from indexed paths before fetching any bodies.
export function weeklySources(paths: string[], end: string): string[] {
	const start = weekStart(end);
	const known = new Set(paths);
	const selected = new Set<string>();
	for (const path of paths) {
		const match = shard.exec(path);
		if (match) {
			const declaration = match[1] + '.md';
			if (known.has(declaration) && [start.slice(0, 7), end.slice(0, 7)].includes(match[2])) {
				selected.add(declaration);
				selected.add(path);
			}
			continue;
		}
		const date = meetingDate(path);
		if (date && date >= start && date <= end && datePart(date)) selected.add(path);
	}
	return [...selected];
}

function meetingCandidates(path: string, date: string, markdown: string) {
	const items: Candidate[] = [];
	let kind: Candidate['kind'] | undefined;
	for (const token of Lexer.lex(parseFrontmatter(markdown).body)) {
		if (token.type === 'heading' && token.depth <= 2) {
			const label = token.depth === 2 ? token.text.trim().toLowerCase() : '';
			kind =
				label === 'decisions'
					? 'decision'
					: ['action items', 'next steps'].includes(label)
						? 'action'
						: undefined;
		}
		if (kind && token.type === 'list') {
			for (const item of token.items as Tokens.ListItem[]) {
				if (item.checked) continue;
				const text = item.text.replace(/^\[ \]\s+/, '').trim();
				if (text) items.push({ kind, date, path, text });
			}
		}
	}
	return items;
}

export function weeklyItems(files: Map<string, string>, end: string) {
	const start = weekStart(end);
	const items: WeeklyItem[] = [];
	const unique = new Map<string, RecordRow | null>();
	let skipped = 0;
	for (const path of weeklySources([...files.keys()], end)) {
		const content = files.get(path)!;
		const date = meetingDate(path);
		if (date) {
			items.push(...meetingCandidates(path, date, content));
			continue;
		}
		const match = shard.exec(path);
		if (!match || !declared(files.get(match[1] + '.md')!)) continue;
		const { rows, invalid } = readShard(path, content);
		skipped += invalid;
		for (const row of rows) {
			const id = JSON.stringify([row.table, row.key]);
			if (unique.has(id)) {
				skipped += unique.get(id) ? 2 : 1;
				unique.set(id, null);
			} else unique.set(id, row);
		}
	}
	for (const row of unique.values())
		if (row && row.date >= start && row.date <= end) items.push(row);
	return {
		items: items.sort((a, b) => b.date.localeCompare(a.date) || a.path.localeCompare(b.path)),
		skipped
	};
}
