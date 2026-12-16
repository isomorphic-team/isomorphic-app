import type { PageFields } from './brain-index.ts';
import { checkDateOf } from './advisories.ts';
import { resolveWikilink, type WikilinkIndex } from './wiki.ts';

// An ordinary backlink establishes context. Only a whole wikilink in tests
// identifies the claim the author means to test. Use the graph's resolution rules.
export function testsClaim(
	values: readonly string[] | undefined,
	index: WikilinkIndex,
	claim: string
): boolean {
	return !!values?.some((value) => {
		const match = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value.trim());
		return !!match && resolveWikilink(index, match[1]) === claim;
	});
}

export function historyDate(fields: PageFields) {
	const check = checkDateOf((key) => fields.get(key), 'history');
	if (check?.key !== 'check_at' && !fields.get('expected')?.some((v) => v.trim())) return;
	return check;
}

export function recentTests(rows: Map<string, PageFields>) {
	const tests = [];
	for (const [path, fields] of rows) {
		const date = historyDate(fields);
		if (!date) continue;
		const excerpt = (key: string) => {
			const text = fields
				.get(key)
				?.find((v) => v.trim())
				?.trim();
			return text && text.length > 240 ? text.slice(0, 239) + '…' : text;
		};
		tests.push({
			path,
			checkDate: date.date,
			expected: excerpt('expected'),
			outcome: excerpt('outcome') ?? null,
			lesson: excerpt('lesson')
		});
	}
	if (!tests.length) return;
	// Prioritize observations so future checks cannot displace past results.
	tests.sort(
		(a, b) =>
			Number(!!b.outcome) - Number(!!a.outcome) ||
			b.checkDate.localeCompare(a.checkDate) ||
			a.path.localeCompare(b.path)
	);
	return { total: tests.length, recent: tests.slice(0, 3) };
}
