// Status drift between linked pages of two brains: which pairs to check for it, and what the
// model is told about them. Licensed under ee/LICENSE. Pure.
//
// A tracking page and the record it points at (a client page and its agreement) seldom share
// a title, so ranking by title never pairs them. A pair is one page that names the other's
// path, both with a lifecycle field, and no value in common. Requiring all three keeps an
// index page that links a whole folder from adding a pair per page.

import { OKF_PAGE_STATUSES } from '../../src/lib/page-patch.ts';
import type { PageText } from './consolidation.ts';

// The keys that say how far the thing a page is about has got, as `checkDateOf` reads them.
export const LIFECYCLE_KEYS = ['stage', 'state', 'status'] as const;

export interface LifecycleValue {
	key: string;
	value: string;
}

// A page's lifecycle values. `status: draft | stable | deprecated` describes the page itself,
// not the thing it is about, so it does not count.
export function lifecycleOf(
	fields: ReadonlyMap<string, readonly string[]> | undefined
): LifecycleValue[] {
	return LIFECYCLE_KEYS.flatMap((key) =>
		(fields?.get(key) ?? [])
			.map((v) => v.trim().replace(/\s+/g, ' '))
			.filter(
				(value) =>
					value !== '' &&
					!(key === 'status' && (OKF_PAGE_STATUSES as readonly string[]).includes(norm(value)))
			)
			.map((value) => ({ key, value }))
	);
}
const norm = (value: string) => value.toLowerCase();

// The page paths a page names: markdown links, web addresses and bare paths, percent-encoding
// undone. `address` marks one inside a web app address (`/b/<brain>/<path>`), which names
// another brain even when this one holds a page at the same path.
export function pathMentions(content: string): { segments: string[]; address: boolean }[] {
	const out = new Map<string, { segments: string[]; address: boolean }>();
	for (const [word] of content.matchAll(/[^\s"'`<>()[\]|]+/g)) {
		// Split into words first: one pattern for the whole path takes quadratic time on a long
		// unbroken word, such as an embedded image.
		const end = [...word.matchAll(/\.md(?![\w/-])/g)].at(-1)?.index;
		if (!end) continue;
		const raw = word.slice(0, end + '.md'.length);
		let text = raw;
		try {
			text = decodeURI(raw);
		} catch {
			// Not percent-encoding: a path that holds a percent sign.
		}
		out.set(text, { segments: text.split('/'), address: /\/b\/[^/]+\//.test(text) });
	}
	return [...out.values()];
}

export interface LinkedStatus {
	pair: readonly [string, string];
	// The lifecycle values of each page, by the id the pass knows it by.
	values: ReadonlyMap<string, readonly LifecycleValue[]>;
}

export const pairId = (pair: readonly [string, string]) => pair.join('|');

// The pairs to check for status drift, by `pairId`: one page of this brain and one of
// another, where either names the other. The same pair comes out whichever brain is home.
export function linkedStatusPairs(
	pages: readonly PageText[],
	lifecycle: (page: PageText) => readonly LifecycleValue[]
): Map<string, LinkedStatus> {
	const brainOf = (p: PageText) => p.other?.brainId ?? '';
	const pathOf = (p: PageText) => p.other?.path ?? p.path;
	// Every page by its path in its own brain, then by brain.
	const at = new Map<string, Map<string, PageText>>();
	for (const p of pages) {
		const here = at.get(pathOf(p)) ?? new Map<string, PageText>();
		at.set(pathOf(p), here.set(brainOf(p), p));
	}
	const out = new Map<string, LinkedStatus>();
	for (const from of pages) {
		const mine = lifecycle(from);
		if (!mine.length) continue;
		for (const { segments, address } of pathMentions(from.content)) {
			// The longest tail that is a page's whole path. A bare file name names no one page.
			let found: Map<string, PageText> | undefined;
			for (let i = 0; i < segments.length - 1 && !found; i++) {
				found = at.get(segments.slice(i).join('/'));
			}
			if (!found || (found.has(brainOf(from)) && !address)) continue;
			for (const [brain, to] of found) {
				// One page here, one elsewhere: two other brains are never paired.
				if ((brain === '') === (brainOf(from) === '')) continue;
				const theirs = lifecycle(to);
				if (!theirs.length) continue;
				const values = new Set(mine.map((v) => norm(v.value)));
				if (theirs.some((v) => values.has(norm(v.value)))) continue;
				const pair = [from.path, to.path].sort() as unknown as readonly [string, string];
				out.set(pairId(pair), {
					pair,
					values: new Map([
						[from.path, mine],
						[to.path, theirs]
					])
				});
			}
		}
	}
	return out;
}

// Added to the prompt of such a pair only, so every other pair keeps the prompt it was
// checked with, and its remembered answer.
export const LINKED_STATUS_RULE = `One of these pages refers to the other, and their frontmatter records different statuses, listed above.
- If both statuses are about the same deal, project, agreement or decision, and one page still shows as pending what the other records as having happened, report it as a disagreement. Quote the two frontmatter lines, and use the status values as value_a and value_b.
- The record of the event (a signed agreement, a dated decision) stands over a page that tracks it.
- A page that was never updated is not explained by dates. Set explained to true only when the page that lags says so itself.
- If each status is about a different thing, or both can be true at once (an active client with an executed agreement), it is not a disagreement.`;

export function linkedStatusPrompt(a: PageText, b: PageText, linked: LinkedStatus): string {
	const line = (label: string, p: PageText) =>
		`page_${label}: ${(linked.values.get(p.path) ?? []).map((v) => `${v.key}: ${v.value}`).join(', ')}`;
	return `\n\n<statuses>\n${line('a', a)}\n${line('b', b)}\n</statuses>\n\n${LINKED_STATUS_RULE}`;
}
