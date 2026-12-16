// Read existing notes without promoting their action items to records.
import { Lexer, type Tokens } from 'marked';
import { parseFrontmatter } from './wiki.ts';
import { datePart } from './view-directives.ts';
import { shard, type RecordRow } from './record-shards.ts';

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
	return paths.filter((path) => {
		const date = meetingDate(path);
		return !!date && date >= start && date <= end && !!datePart(date);
	});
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

export function weeklyCandidates(files: Map<string, string>, end: string) {
	return weeklySources([...files.keys()], end).flatMap((path) =>
		meetingCandidates(path, meetingDate(path)!, files.get(path)!)
	);
}
