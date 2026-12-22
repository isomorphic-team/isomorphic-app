// Every dated thing waiting in a brain, as data: checks, next steps and dates that are simply
// coming up. The inbox orders and groups these; it reads no page itself. Pure.
import {
	COMMITMENT_TYPE_RE,
	inlineDates,
	mirroredDue,
	openCheck,
	hasClosedValue,
	pageLabel
} from './advisories.ts';
import type { PageFields } from './brain-index.ts';
import { findingKey } from './findings.ts';
import type { FollowUpField } from './follow-ups.ts';
import { SOURCE_KEY_FIELD, SOURCE_KEYS_FIELD } from './brain-import.ts';
import { datePart } from './view-directives.ts';

/** How many days ahead the inbox looks when the caller does not say. */
export const INBOX_DAYS_AHEAD = 30;

export interface DatedItem {
	path: string;
	/** The page as a line names it: title, path and owner. */
	label: string;
	/** The page's `owner` values, as written. */
	owners: string[];
	/** The frontmatter key the date is in. */
	field: string;
	/** YYYY-MM-DD. */
	date: string;
	/** What is to be done, when the page says. */
	action?: string;
	expected?: string;
	/** Another field holding the same deadline, written together with this one. */
	mirror?: string;
	/** The `prediction-due` key `resolve` takes, on a check whose date has come. */
	key?: string;
	/** The dated page this commitment belongs to, when it links to exactly one. */
	under?: string;
}

const DAY_MS = 86_400_000;
export const daysBetween = (from: string, to: string): number =>
	Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

// Dates about the page rather than about its subject.
const PAGE_DATE_KEYS = new Set([
	'created',
	'updated',
	'timestamp',
	'generated',
	'verified',
	'stale_after'
]);

/**
 * The dates open on concept pages up to `ahead` days after `today`, unordered:
 * - a check (`check_at`, else `due`) with no `outcome`, past or ahead;
 * - a deadline-named or configured follow-up field, past or ahead, also beside an `outcome`;
 * - any other field holding a date still ahead (`renewal`, `option_ends`, `meeting`). Such a
 *   field is read forward only: once its date has passed it is history, not something owed.
 *   A `won` page keeps these, since a signed customer still renews.
 */
export function datedItems(
	pages: readonly { path: string; title?: string }[],
	fieldsByPath: ReadonlyMap<string, PageFields>,
	links: readonly { source: string; target: string }[],
	today: string,
	ahead: number,
	rules?: FollowUpField[]
): DatedItem[] {
	const out: DatedItem[] = [];
	const commitments = new Set<string>();
	for (const p of pages) {
		const fields = fieldsByPath.get(p.path);
		if (!fields) continue;
		const get = (k: string) => fields.get(k);
		const has = (k: string) => (get(k) ?? []).some((v) => v.trim() !== '');
		const before = out.length;
		const add = (
			item: Pick<DatedItem, 'field' | 'date' | 'action' | 'expected' | 'mirror' | 'key'>
		) => {
			if (daysBetween(today, item.date) > ahead) return;
			out.push({
				path: p.path,
				label: pageLabel(p, fields),
				owners: (get('owner') ?? []).map((v) => v.trim()).filter(Boolean),
				...item
			});
		};
		const check = openCheck(fields);
		if (check)
			add({
				field: check.key,
				date: check.date,
				expected: check.shown,
				...(check.date <= today
					? { key: findingKey('prediction-due', `${p.path}@${check.date}`) }
					: {})
			});
		if (has(SOURCE_KEY_FIELD) || has(SOURCE_KEYS_FIELD)) continue;
		const steps = inlineDates(fields, rules);
		if (!hasClosedValue(get)) {
			const mirror = mirroredDue(fields);
			for (const { key, date, action } of steps)
				add({
					field: key,
					date,
					...(mirror === key
						? { action: `${action} (also in \`due\`)`, mirror: 'due' }
						: { action })
				});
		}
		if (!hasClosedValue(get, ['won'])) {
			const read = new Set(['check_at', 'due', ...steps.map((s) => s.key)]);
			for (const field of fields.keys()) {
				if (read.has(field) || PAGE_DATE_KEYS.has(field)) continue;
				const date = get(field)
					?.map(datePart)
					.find((d) => d !== undefined && d > today);
				if (date) add({ field, date });
			}
		}
		if (out.length > before && COMMITMENT_TYPE_RE.test(get('type')?.[0] ?? ''))
			commitments.add(p.path);
	}
	// A decision and the customer or project it is about read as one piece of work. Only with
	// one candidate: a decision linking to two dated pages belongs to neither.
	const dated = new Set(out.map((i) => i.path));
	const subjects = new Map<string, Set<string>>();
	for (const { source, target } of links)
		for (const [from, to] of [
			[source, target],
			[target, source]
		])
			if (commitments.has(from) && dated.has(to) && !commitments.has(to))
				subjects.set(from, (subjects.get(from) ?? new Set()).add(to));
	for (const item of out) {
		const about = subjects.get(item.path);
		if (about?.size === 1) item.under = [...about][0];
	}
	return out;
}

const words = (text: string): string[] =>
	text
		.normalize('NFC')
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);

/**
 * Whether an `owner` value names a person asked for by `names`. A first name matches a full
 * one and the reverse; two different full names do not. A wikilink is read by its label, or
 * by the last part of its path.
 */
export function ownerMatches(owner: string, names: readonly string[]): boolean {
	const plain = owner
		.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
		.replace(/\[\[(?:[^\]]*\/)?([^\]]*)\]\]/g, '$1');
	const held = words(plain);
	if (!held.length) return false;
	return names.some((name) => {
		const asked = words(name);
		return (
			asked.length > 0 &&
			(asked.every((w) => held.includes(w)) || held.every((w) => asked.includes(w)))
		);
	});
}
