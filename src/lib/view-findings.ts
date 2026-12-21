// The findings `validate` reports about a folder note's own views (`okf-view`): a view that
// cannot run, a filter value that reads like a wildcard, and pages whose value no view on
// the note lists. An empty or short section reads as fact, so each names what is missing.
//
// The queries are the ones the renderer runs (`resolveRows`), so the two cannot disagree
// about what a view shows.

import { type Finding, findingKey } from './findings.ts';
import {
	type ViewContext,
	type ViewSpec,
	inUse,
	matchesCondition,
	matchesFilter,
	plainTextPatterns,
	resolveArgPath,
	resolveRows,
	segmentViews,
	unindexedKeys,
	viewToday
} from './views.ts';

const MAX_PATHS_NAMED = 3;

type Rows = Awaited<ReturnType<typeof resolveRows>>;
type Resolved = Rows & { spec: ViewSpec };

// Values come from pages and end up inside a `[key]`.
const keyPart = (v: string) =>
	v
		.trim()
		.toLowerCase()
		.replace(/[\s[\]`|]+/g, '-')
		.slice(0, 60);

export async function viewFindings(
	notes: ReadonlyMap<string, string>,
	ctx: ViewContext
): Promise<Finding[]> {
	const out = new Map<string, Finding>();
	const add = (kind: string, identity: string, weight: number, headline: string) => {
		const key = findingKey(kind, identity);
		if (!out.has(key)) out.set(key, { key, weight, headline: `- ${headline}` });
	};
	for (const [path, content] of notes) {
		// Views over the same pages, by where they look.
		const sources = new Map<string, Resolved[]>();
		for (const segment of segmentViews(content)) {
			if (segment.type !== 'view') continue;
			const { spec, error } = segment.view;
			if (!spec) {
				add('view-error', path, 2.5, `A view on ${path} cannot run: ${error}.`);
				continue;
			}
			const unindexed = unindexedKeys(spec, ctx);
			if (unindexed.length) {
				add(
					'view-error',
					path,
					2.5,
					`A view on ${path} cannot run: it filters on \`${unindexed[0]}\`, which this brain does not index.`
				);
				continue;
			}
			const rows = await resolveRows(spec, path, ctx);
			for (const { key, value } of plainTextPatterns(spec, rows.pool)) {
				add(
					'view-filter',
					`${path}#${key}`,
					2.5,
					`A view on ${path} filters on \`${key}: ${value}\`, which is compared as plain text and matches no page. Use "*" for any value or "!= *" for no value.`
				);
			}
			if (spec.kind === 'backlinks') continue;
			const under = spec.under && resolveArgPath(path, spec.under).replace(/\/*$/, '/');
			const source = `${spec.kind}|${under ?? ''}`;
			sources.set(source, [...(sources.get(source) ?? []), { ...rows, spec }]);
		}
		for (const views of sources.values()) {
			for (const gap of unshownValues(views, viewToday(ctx))) {
				const named = gap.paths.slice(0, MAX_PATHS_NAMED).join(', ');
				const more = gap.paths.length - MAX_PATHS_NAMED;
				add(
					'view-gap',
					`${path}#${gap.key}=${keyPart(gap.value)}`,
					2,
					`${gap.paths.length} page(s) have \`${gap.key}: ${gap.value}\`, which no view on ${path} shows: ${named}${more > 0 ? ` and ${more} more` : ''}. Its views list ${inUse(gap.listed)}. Correct the value on the page(s), or add it to a view.`
				);
			}
		}
	}
	return [...out.values()];
}

interface Gap {
	key: string;
	value: string;
	paths: string[];
	listed: string[];
}

// Two or more views that split the same pages by one field, and the values of that field no
// view asks for. A page some view shows is never reported, and neither is one that fails a
// filter all of those views share (`type: Project`), or whose value is listed but which
// another filter leaves out: the author chose that.
function unshownValues(views: readonly Resolved[], today: string): Gap[] {
	const shown = new Set(views.flatMap((v) => v.rows.map((r) => r.path)));
	const gaps: Gap[] = [];
	for (const key of new Set(views.flatMap((v) => Object.keys(v.spec.filter)))) {
		const split = views.filter((v) => v.spec.filter[key]);
		const lists = new Set(split.map((v) => v.spec.filter[key].join('\0').toLowerCase()));
		if (lists.size < 2) continue;
		const shared = sharedFilter(split.map((v) => v.spec));
		const listed = [...new Set(split.flatMap((v) => v.spec.filter[key]))];
		const asked = new Set(listed.map((v) => v.toLowerCase()));
		const compared = views.flatMap((v) => v.spec.conditions.filter((c) => c.key === key));
		const byValue = new Map<string, Gap>();
		for (const page of views[0].pool) {
			if (!page.path || shown.has(page.path)) continue;
			const values = (page.fields.get(key) ?? []).filter((v) => v.trim());
			if (!values.length || !matchesFilter(page.fields, shared, today)) continue;
			if (values.some((v) => asked.has(v.toLowerCase()))) continue;
			if (compared.some((c) => matchesCondition(values, c, today))) continue;
			for (const value of values) {
				const gap = byValue.get(value.toLowerCase()) ?? { key, value, paths: [], listed };
				gap.paths.push(page.path);
				byValue.set(value.toLowerCase(), gap);
			}
		}
		gaps.push(...byValue.values());
	}
	return gaps;
}

function sharedFilter(specs: readonly ViewSpec[]): Pick<ViewSpec, 'filter' | 'conditions'> {
	const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
	const [first, ...rest] = specs;
	return {
		filter: Object.fromEntries(
			Object.entries(first.filter).filter(([k, v]) => rest.every((s) => same(s.filter[k], v)))
		),
		conditions: first.conditions.filter((c) =>
			rest.every((s) => s.conditions.some((o) => same(o, c)))
		)
	};
}
