import type { PageFields, ResolvedGraph } from './brain-index.ts';
import { checkDateOf } from './advisories.ts';
import { buildWikilinkIndex, resolveWikilink, type WikilinkIndex } from './wiki.ts';

// An ordinary backlink establishes context. Only a whole wikilink in tests
// identifies the claim the author means to test. Use the graph's resolution rules.
function claimPath(value: string, index: WikilinkIndex) {
	const match = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value.trim());
	return match ? resolveWikilink(index, match[1]) : undefined;
}

export function testsClaim(
	values: readonly string[] | undefined,
	index: WikilinkIndex,
	claim: string
): boolean {
	return !!values?.some((value) => claimPath(value, index) === claim);
}

export function excerpt(text: string | undefined) {
	return text && text.length > 240 ? text.slice(0, 239) + '…' : text;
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
		const field = (key: string) =>
			excerpt(
				fields
					.get(key)
					?.find((v) => v.trim())
					?.trim()
			);
		tests.push({
			path,
			checkDate: date.date,
			expected: field('expected'),
			outcome: field('outcome') ?? null,
			lesson: field('lesson')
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

// A result belongs to the decision, even when it tests several claims. Look up
// shared links once and confirm the relationship from each candidate's fields.
export async function relatedResults(
	path: string,
	tests: string[],
	graph: ResolvedGraph,
	fieldsFor: (paths: string[]) => Promise<Map<string, PageFields>>
) {
	const names = buildWikilinkIndex(graph.pages);
	const targets = new Set(
		tests.map((value) => claimPath(value, names)).filter((p): p is string => !!p && p !== path)
	);
	const candidates = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.kind === 'wiki' && targets.has(edge.target) && edge.source !== path)
			candidates.add(edge.source);
	}
	if (!candidates.size || candidates.size > 100) return [];
	const rows = await fieldsFor([...candidates]);
	const shared = new Map<string, string[]>();
	for (const [source, fields] of rows) {
		const claims = [...targets].filter(
			(claim) => source !== claim && testsClaim(fields.get('tests'), names, claim)
		);
		if (claims.length) shared.set(source, claims);
	}
	const summary = recentTests(new Map([...rows].filter(([source]) => shared.has(source))));
	return (
		summary?.recent
			.filter((row) => row.outcome)
			.map((row) => ({ ...row, claims: shared.get(row.path) })) ?? []
	);
}

// The person decides whether a claim changes. The same workflow applies at
// outcome time and when returning to a deferred question.
export const REVISION_NOTE =
	'Only after explicit approval to revise, read_page the decision and the claim it tests. Use one write_page on the claim with its current sha, edits for the agreed change and append for a dated note preserving the previous wording, the person’s reason and links to the supporting decisions. Use claimTests citations or the record’s links. If the page changed, reread and review the difference first.';
