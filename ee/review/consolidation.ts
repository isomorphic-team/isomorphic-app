// Model-powered consolidation: pairs of pages that disagree about the same fact, as
// `conflict` findings in the unified queue. Licensed under ee/LICENSE.
// Design: docs/design/consistency-checks.md, Part 2 (C4).
//
// A pass is budgeted and resumable. Each call plans up to PAIRS_PER_STEP page pairs from
// its cursor (D1 `brain_passes`, kind 'consolidation' or, against other brains, one kind
// per scope, through src/lib/brain-pass.ts),
// through the gateway, and writes what survives the filters to review_findings. Nothing is written to the brain: every finding waits for a person
// (the auto tier is off).
//
// Stages per pair:
//   1. Candidates: each page's RELATED_PER_PAGE best search hits on its title, in each
//      brain it is compared with, plus the near-duplicate and same-identifier tensions.
//      Between brains, also a page and one it links whose status fields differ
//      (linked-status.ts).
//      A page marked `status: deprecated` is no candidate and has none.
//   2. Pre-scan: a page with a high-severity detection never reaches the gateway.
//   3. Screen, when the gateway has Jev: a pair Jev scores under JEV_GATE for contradiction
//      goes no further. A pair with a page over JEV_MAX_PAGE_CHARS skips the screen rather
//      than being cut, and a screen that errors lets the pair through. A linked-status pair
//      skips it too: the screen asks about contradicting facts, and a page that lags reads as
//      true for its date.
//   4. Triage in one Haiku request: the model lists each disagreement, quoting both
//      sides, says whether dates or scope explain it, which version stands, and proposes
//      one action.
//   5. Claim filter: explained claims and claims whose quotes or values do not appear word
//      for word on their page are dropped. With Jev, so is a claim it scores under
//      MIN_MISLEADING on whether a reader would be misled. The triaging model's own score is
//      not used: in the evals a model's confidence in its own claims carried no signal.
//   6. Verify, mechanically: a proposed patch must match its page exactly once and leave its
//      markdown structure as it was (no table, list or fence split).
//   7. Tier: `review` for a patch that passed, `person` for everything else. Proposed notes go
//      to a person too: in the evals most were judged unnecessary or misplaced.
//
// With `against`, the same pass runs between this brain and one or more others: every
// brain's pages in one list, a page of this brain paired only with pages of the others and
// the reverse, and findings that carry no patch.
//
// Worker-safe: no node:* imports.

import { withoutGeneratedRows } from '../../src/lib/view-directives.ts';
import type { D1Database } from '@cloudflare/workers-types';
import type { BrainConfig } from '../../src/lib/brain-policy.ts';
import { isContentPath, isToolMaintained } from '../../src/lib/brain-policy.ts';
import type { BrainIndex } from '../../src/lib/brain-index.ts';
import type { BrainStore, BrainLocator } from '../../src/lib/brain-repo.ts';
import {
	continuePass,
	deletePassItems,
	readPass,
	readPassItems,
	passItemKey,
	type PassItem,
	savePass,
	savePassItems,
	type PassScope,
	type PassState,
	type PassStatus
} from '../../src/lib/brain-pass.ts';
import { computeTensions, MAX_DUP_PAGES } from '../../src/lib/consolidate.ts';
import { applyPageEdits } from '../../src/lib/page-patch.ts';
import { detectSensitive } from '../../src/lib/policy-detectors.ts';
import {
	carryFindings,
	conflictKey,
	conflictPairPrefix,
	conflictStanding,
	deleteFindings,
	isDeprecatedValue,
	isStale,
	normalizeDisputedValue,
	normalizeFactLabel,
	otherPageRef,
	readFactLabels,
	readFindings,
	replacePairFindings,
	upsertFindings,
	valuesOnPages,
	type QueueFinding
} from '../../src/lib/review-queue.ts';
import { AGAINST_ALL, type ComparedBrain, type Comparison } from '../../src/lib/review-checks.ts';
import { rankPages, signalsFromContent, tokenizeQuery } from '../../src/lib/search.ts';
import type { ConsolidationStepWire } from '../../src/lib/tool-payloads.ts';
import { nextFence } from '../../src/lib/wiki.ts';
import {
	GatewayRefused,
	HAIKU_MODEL,
	JEV_MODEL,
	ModelUnavailable,
	openGateway,
	type Gateway,
	type Question
} from './gateway.ts';
import {
	LINKED_STATUS_RULE,
	lifecycleOf,
	linkedStatusPairs,
	linkedStatusPrompt,
	pairId,
	type LinkedStatus
} from './linked-status.ts';

// Pairs one call plans. The clock decides how many it checks: a step starts no new batch
// once STEP_TIME_MS have passed, so a call ends inside a host's tool timeout however slow
// the models are, and the pairs it did not reach are the next call's. The first batch
// always runs, so every call makes progress.
export const PAIRS_PER_STEP = 48;
export const STEP_TIME_MS = 15_000;

// Pairs checked at once. Each holds one model request open.
const CONCURRENCY = 6;

// Search hits paired with each page.
export const RELATED_PER_PAGE = 3;

// A pair longer than this is skipped and counted, never cut: a cut page could hide the
// line that settles the disagreement. About 50K tokens, inside Haiku's short rate card.
export const MAX_PAIR_CHARS = 200_000;

// Claims Jev scores under this on MISLEADING_QUESTION are dropped (brain-evals: precision
// 71-79% at 0.4, against 70-74% unfiltered).
export const MIN_MISLEADING = 0.4;

// The per-claim question the evals measured, word for word. Pages are cut to
// JEV_CLAIM_PAGE_CHARS as there: the claim names what to look at.
export const MISLEADING_QUESTION = {
	misleading: {
		type: 'noul',
		instructions:
			'Reading `page_a` and `page_b` as they stand today, would a reader take something outdated or wrong about `claim.topic` as current? Answer no if the difference is explained by dates, scope, or a note already on the page.'
	}
} as const;
export const JEV_CLAIM_PAGE_CHARS = 24_000;

// Jev's contradiction score below which a pair is cleared without triage. 0.3 kept 81% of
// the conflicts a reference model found and sent on a fifth of all pairs (brain-evals,
// 2026-09-24).
export const JEV_GATE = 0.3;

// Jev reads 32K tokens. A pair with a longer page skips the screen and goes to triage.
export const JEV_MAX_PAGE_CHARS = 40_000;

// The question the gate was measured on, word for word.
export const JEV_CONFLICT_QUESTION = {
	conflict: {
		type: 'noul',
		instructions: 'Do `a` and `b` state facts about the same thing that contradict each other?'
	}
} as const;

// Whether a pair goes on to triage, from Jev's conflict score. No score sends it on.
export function passesScreen(conflict: number | undefined): boolean {
	return conflict === undefined || !(conflict < JEV_GATE);
}

export interface PageText {
	// What the pass knows the page by: its path, or for a page of another brain an id made
	// from the brain and the path (otherPageId).
	path: string;
	title: string;
	content: string;
	// Set for a page of another brain: that brain, and the page's path there.
	other?: { brainId: string; path: string };
}

export type Pair = readonly [string, string];

// A pass against other brains runs over every brain's pages at once. A page of another
// brain gets an id no content path can equal (none starts with a slash), so pages at the
// same path in different brains stay apart. The id is a key: nothing reads it back apart.
const OTHER = '//';
export const otherPageId = (brainId: string, path: string) => `${OTHER}${brainId}${OTHER}${path}`;
export const isOtherPage = (id: string) => id.startsWith(OTHER);
export const otherPage = (
	brainId: string,
	page: { path: string; title: string; content: string }
): PageText => ({
	path: otherPageId(brainId, page.path),
	title: page.title,
	content: page.content,
	other: { brainId, path: page.path }
});
// The path a page has in its own brain.
export const pagePath = (page: PageText) => page.other?.path ?? page.path;

// ---------- candidates ----------

// The pages most like `page` by its title, best first, never itself. With `everyTerm`, a
// page counts only when it holds every word of the title, not just one of them.
export function relatedPages(
	page: PageText,
	pages: readonly PageText[],
	k = RELATED_PER_PAGE,
	everyTerm = false
) {
	const q = tokenizeQuery(page.title);
	if (!q.terms.length) return [];
	const others = pages.filter((p) => p.path !== page.path);
	const signals = others.map((p) => signalsFromContent(p, q));
	return rankPages(signals, q.terms, q.bigrams)
		.filter((s) => (everyTerm ? s.has.every(Boolean) : s.has.some(Boolean)))
		.slice(0, k)
		.map((s) => s.path);
}

export interface StepPlan {
	// Each pair once, with the source page that owns it.
	pairs: { source: string; pair: Pair }[];
	// The last source page this plan covers; the cursor when it completes.
	last: string | null;
	done: boolean;
}

// The next window of pairs after `cursor`. A pair belongs to the earlier page in path
// order when that page names it, otherwise to the later one, so a resumed pass checks
// each pair once without remembering which it has done.
export function planStep(
	pages: readonly PageText[],
	partners: ReadonlyMap<string, readonly string[]>,
	cursor: string | null,
	budget = PAIRS_PER_STEP,
	// Whether a pair costs a check. One that does not (unchanged since its last check)
	// rides along without using the budget, so a brain that has not changed is one call.
	costs: (pair: Pair) => boolean = () => true,
	// A pass against other brains: a page of this brain is paired only with their pages,
	// and a page of theirs only with this brain's.
	acrossOnly = false
): StepPlan {
	const sorted = [...pages].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	// Lowered once: ranking lowercases every body it scores, and a step ranks many times.
	const lowered = sorted.map((p) => ({ ...p, content: p.content.toLowerCase() }));
	const byPath = new Map(lowered.map((p) => [p.path, p]));
	// The groups of pages a page takes its RELATED_PER_PAGE hits from, each on its own. Every
	// other brain is a group: taken together, the brains that say most about a title would hide
	// the one that disagrees, and the reply would count it as nothing left to check.
	const byBrain = new Map<string | undefined, PageText[]>();
	for (const p of acrossOnly ? lowered : []) {
		const group = byBrain.get(p.other?.brainId);
		if (group) group.push(p);
		else byBrain.set(p.other?.brainId, [p]);
	}
	const home = byBrain.get(undefined) ?? [];
	byBrain.delete(undefined);
	const away = [...byBrain.values()];
	const candidates = (page: PageText) => (!acrossOnly ? [lowered] : page.other ? [home] : away);
	const related = new Map<string, Set<string>>();
	const partnersOf = (path: string) => {
		let set = related.get(path);
		if (!set) {
			const page = byPath.get(path);
			set = new Set([
				// Between brains the other brain is not about the same things, so one shared word
				// pairs a long page with everything: the title's every word is required there.
				...(page
					? candidates(page).flatMap((g) => relatedPages(page, g, RELATED_PER_PAGE, acrossOnly))
					: []),
				...(partners.get(path) ?? [])
			]);
			related.set(path, set);
		}
		return set;
	};

	const pairs: StepPlan['pairs'] = [];
	let last = cursor;
	const remaining = sorted.filter((p) => cursor === null || p.path > cursor);
	for (const [i, page] of remaining.entries()) {
		const own = [...partnersOf(page.path)]
			.filter((other) => other !== page.path)
			.filter((other) => other > page.path || !partnersOf(other).has(page.path))
			.sort()
			.map((other) => ({ source: page.path, pair: [page.path, other].sort() as unknown as Pair }));
		const spent = pairs.filter((p) => costs(p.pair)).length;
		if (spent && spent + own.filter((p) => costs(p.pair)).length > budget) {
			return { pairs, last, done: false };
		}
		pairs.push(...own);
		last = page.path;
		if (i === remaining.length - 1) return { pairs, last, done: true };
	}
	return { pairs, last, done: true };
}

// Whether a page says it is no longer current (OKF `status: deprecated`). Such a page is
// expected to disagree with what replaced it, so the pass leaves it out.
export const isDeprecated = (fields: ReadonlyMap<string, readonly string[]> | undefined) =>
	isDeprecatedValue(fields?.get('status'));

// Whether a page may be sent: a high-severity detection keeps it in the deployment.
export const sendable = (content: string) =>
	!detectSensitive(content).some((d) => d.severity === 'high');

// ---------- triage ----------

export interface Claim {
	subject: string;
	fact: string;
	quote_a: string;
	quote_b: string;
	value_a: string;
	value_b: string;
	explained: boolean;
	stands: 'a' | 'b' | 'neither';
	action: 'patch' | 'note' | 'person';
	patch: { page: 'a' | 'b'; find: string; replace: string } | null;
	why: string;
}

export const TRIAGE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['claims'],
	properties: {
		claims: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: [
					'subject',
					'fact',
					'quote_a',
					'quote_b',
					'value_a',
					'value_b',
					'explained',
					'stands',
					'action',
					'patch',
					'why'
				],
				properties: {
					subject: { type: 'string' },
					fact: { type: 'string' },
					quote_a: { type: 'string' },
					quote_b: { type: 'string' },
					value_a: { type: 'string' },
					value_b: { type: 'string' },
					explained: { type: 'boolean' },
					stands: { type: 'string', enum: ['a', 'b', 'neither'] },
					action: { type: 'string', enum: ['patch', 'note', 'person'] },
					patch: {
						anyOf: [
							{ type: 'null' },
							{
								type: 'object',
								additionalProperties: false,
								required: ['page', 'find', 'replace'],
								properties: {
									page: { type: 'string', enum: ['a', 'b'] },
									find: { type: 'string' },
									replace: { type: 'string' }
								}
							}
						]
					},
					why: { type: 'string' }
				}
			}
		}
	}
} as const;

export const TRIAGE_SYSTEM = `You compare two pages from a team's knowledge base and list every point where they disagree about the same fact.

For each disagreement:
- subject: the fact in a few words.
- fact: two to five lowercase words naming WHAT is disputed, never either value, worded the same whichever pages state it (e.g. "engagement length", "advisor hourly rate"). If it is the same fact as one listed in known_facts, copy that label exactly.
- quote_a / quote_b: the line from each page that states it, copied exactly.
- value_a / value_b: the disputed value as each page writes it, copied exactly from inside the quote (a number, a date, a name, a status).
- explained: true when dates, scope or an existing note on either page account for the difference, so a careful reader would not be misled.
- stands: which version is right by these rules.
  - Primary records outrank derived pages. Primary: dated meeting notes, contracts, threads, source documents, data exports. Derived: index and overview pages, rollups, summaries, profiles.
  - Where facts changed over time, the later dated record wins.
  - A dated record that was accurate on its date is not wrong. Never rewrite it to match later events: correct the living summary page instead.
  - Use "neither" when the pages cannot settle it.
- action: "patch" to correct the wrong page's line, "note" to add a dated note, or "person" when someone has to decide. If the page that would change says a script, sync or generator produces it, use "person" and name the generator in why.
- patch: for "patch", the page to change, a span of its text to find (copied exactly, long enough to occur once) and its replacement. Otherwise null.
- why: one sentence.

Report only real disagreements about the same thing. Different facts about different things are not disagreements. Return an empty list when the pages agree.`;

// The pair, plus the fact labels the brain already uses, so the same fact gets the same
// label whichever pair raises it.
// `linked` adds the statuses of a pair that is checked for status drift.
export function triagePrompt(
	a: PageText,
	b: PageText,
	knownFacts: readonly string[] = [],
	linked?: LinkedStatus
): string {
	const page = (label: string, p: PageText) =>
		`<page_${label} path="${pagePath(p)}" title="${p.title.replace(/"/g, "'")}">\n${p.content}\n</page_${label}>`;
	const facts = knownFacts.length
		? `\n\n<known_facts>\n${knownFacts.join('\n')}\n</known_facts>`
		: '';
	const statuses = linked ? linkedStatusPrompt(a, b, linked) : '';
	return `${page('a', a)}\n\n${page('b', b)}${facts}${statuses}`;
}

// A page's block structure: fences, headings, and each run of table rows or list items.
// A patch that changes it has split or broken something a reader relies on.
export function blockShape(markdown: string): string {
	const out: string[] = [];
	let fence: string | null = null;
	let prev = '';
	for (const line of markdown.split('\n')) {
		const was: string | null = fence;
		fence = nextFence(line, fence);
		if (was !== fence) {
			out.push('F');
			prev = 'F';
		}
		if (was !== null || fence !== null) continue;
		const t = line.trim();
		const kind = /^#{1,6}\s/.test(t)
			? 'H'
			: t.startsWith('|')
				? 'T'
				: /^([-*+]|\d+[.)])\s/.test(t)
					? 'L'
					: t === ''
						? ''
						: 'P';
		if (kind === 'H' || ((kind === 'T' || kind === 'L') && kind !== prev)) out.push(kind);
		prev = kind;
	}
	return out.join('');
}

// The model's sentence about a claim calls the pages "page A" and "page B", an order the
// quotes beside it do not keep. Each is renamed to what the quotes call that page. A name
// that is a phrase, not a path, takes a capital where it starts a sentence.
export function namePages(why: string, a: string, b: string, phrase = false): string {
	return why.replace(/\bpage[ _]([ab])\b/gi, (_, letter: string, at: number) => {
		const name = letter.toLowerCase() === 'a' ? a : b;
		const opens = phrase && /(^|[.!?]\s+)$/.test(why.slice(0, at));
		return opens ? name.charAt(0).toUpperCase() + name.slice(1) : name;
	});
}

// The queues that hold a pair's findings, with what every key of the pair starts with in
// each: this brain's (null), and for a pair between two brains the other brain's.
export async function pairQueues(
	a: PageText,
	b: PageText,
	homeBrainId?: string
): Promise<{ brainId: string | null; prefix: string }[]> {
	const [here, there] = a.other ? [b, a] : [a, b];
	if (!there.other) return [{ brainId: null, prefix: conflictPairPrefix([a.path, b.path]) }];
	const { brainId, path } = there.other;
	return [
		{ brainId: null, prefix: conflictPairPrefix([here.path, await otherPageRef(brainId, path)]) },
		...(homeBrainId
			? [
					{
						brainId,
						prefix: conflictPairPrefix([path, await otherPageRef(homeBrainId, here.path)])
					}
				]
			: [])
	];
}

export interface Proposal {
	// `review` for a patch that passed the checks, `person` for everything else.
	tier: 'review' | 'person';
	action: Claim['action'];
	// The page whose version stands, or null when the pages cannot say.
	stands: string | null;
	patch: { path: string; find: string; replace: string } | null;
	// Set when the model proposed a patch the checks rejected.
	patchRejected?: string;
	model: string;
}

// The claims worth a person's time, each with its key, its verified proposal and why the
// rest were dropped. `misleading` scores a claim that passed the mechanical filters, or
// says nothing (undefined), which keeps it.
export async function triageFindings(input: {
	a: PageText;
	b: PageText;
	claims: readonly Claim[];
	model: string;
	pageShas: Readonly<Record<string, string>>;
	runId: string;
	misleading?: (claim: Claim) => Promise<number | undefined>;
	// The brain the pass runs from. With it, a finding between two brains comes with its
	// copy for the other brain's queue.
	homeBrainId?: string;
}): Promise<{ findings: QueueFinding[]; copies: FindingCopy[]; dropped: number }> {
	const { a, b } = input;
	// This brain's page first, when one of the two is another brain's. The finding then
	// carries this brain's page in `paths`, the other in `other`, and no patch: a finding
	// between brains always waits for a person.
	const [here, there] = a.other ? [b, a] : [a, b];
	const across = !!there.other;
	// The pages of this brain the finding cites.
	const cited = across ? [here] : [a, b];
	// Two brains can hold a page at the same path, so the other brain's line says so.
	const cite = (p: PageText) => (p.other ? `In the other brain, ${p.other.path}` : p.path);
	// What the explanation calls a page, as the brain holding `mine` reads it.
	const called = (p: PageText, mine: PageText) =>
		!across ? p.path : p === mine ? "this brain's page" : "the other brain's page";
	const why = (c: Claim, mine: PageText) =>
		namePages(c.why, called(a, mine), called(b, mine), across);
	const contents = new Map([
		[a.path, a.content],
		[b.path, b.content]
	]);
	const passed = input.claims.filter((c) => {
		const quoted = valuesOnPages(
			[
				{ path: a.path, value: c.quote_a },
				{ path: b.path, value: c.quote_b }
			],
			contents
		);
		const valued =
			c.value_a.trim() !== '' &&
			c.value_b.trim() !== '' &&
			c.quote_a.includes(c.value_a) &&
			c.quote_b.includes(c.value_b);
		const differs = normalizeDisputedValue(c.value_a) !== normalizeDisputedValue(c.value_b);
		return !c.explained && quoted && valued && differs;
	});
	const scores = await Promise.all(passed.map((c) => input.misleading?.(c)));
	const out = new Map<string, QueueFinding>();
	const copies = new Map<string, FindingCopy>();
	let dropped = input.claims.length - passed.length;
	for (const [i, c] of passed.entries()) {
		const misleading = scores[i];
		if (misleading !== undefined && misleading < MIN_MISLEADING) {
			dropped++;
			continue;
		}

		let patch: Proposal['patch'] = null;
		let patchRejected: string | undefined;
		if (c.action === 'patch' && !across) {
			const target = c.patch?.page === 'b' ? b : a;
			// The write path's own rule for an edit: matches exactly once, outside any
			// generated okf-view snapshot.
			const applied = c.patch && applyPageEdits(target.content, { edits: [c.patch] });
			if (!c.patch || !applied) patchRejected = 'No patch was given.';
			else if (c.patch.find === c.patch.replace) patchRejected = 'The patch changes nothing.';
			else if (!applied.ok) patchRejected = applied.error;
			else if (blockShape(target.content) !== blockShape(applied.body))
				patchRejected = 'The patch would split a table, list or code block.';
			else patch = { path: target.path, find: c.patch.find, replace: c.patch.replace };
		}

		const key = await conflictKey(
			there.other
				? [here.path, await otherPageRef(there.other.brainId, there.other.path)]
				: [a.path, b.path],
			[c.value_a, c.value_b]
		);
		const standing = c.stands === 'a' ? a : c.stands === 'b' ? b : null;
		const quote = (p: PageText) => (p === a ? c.quote_a : c.quote_b);
		// The key the other brain's own pass would give the same disagreement.
		const linkedKey =
			there.other && input.homeBrainId
				? await conflictKey(
						[there.other.path, await otherPageRef(input.homeBrainId, here.path)],
						[c.value_a, c.value_b]
					)
				: null;
		const finding: QueueFinding = {
			key,
			kind: 'conflict',
			paths: cited.map((p) => p.path).sort(),
			headline: `${c.subject}: "${a.title}" says ${c.value_a}, "${b.title}" says ${c.value_b}.`,
			evidence: [...[here, there].map((p) => `${cite(p)}: "${quote(p)}"`), why(c, here)],
			proposal: {
				tier: patch ? 'review' : 'person',
				action: across ? 'person' : c.action,
				// Between brains a path does not say which brain, so none is named.
				stands: across ? null : (standing?.path ?? null),
				patch,
				...(patchRejected ? { patchRejected } : {}),
				model: input.model
			} satisfies Proposal,
			scores: misleading === undefined ? null : { misleading },
			pageShas: Object.fromEntries(cited.map((p) => [p.path, input.pageShas[p.path] ?? ''])),
			runId: input.runId,
			clusterId: normalizeFactLabel(c.fact ?? '') || null,
			authorUserId: null,
			other: there.other ? { ...there.other, sha: input.pageShas[there.path] ?? '' } : null,
			linkedKey,
			quotes: [here, there].map((p) => ({
				path: p.other?.path ?? p.path,
				text: quote(p),
				...(p.other ? { other: true as const } : {})
			}))
		};
		out.set(key, finding);
		if (there.other && input.homeBrainId && linkedKey) {
			// The same finding as the other brain reads it: its page is the one here, and
			// this brain's page is the one elsewhere.
			copies.set(key, {
				brainId: there.other.brainId,
				finding: {
					...finding,
					key: linkedKey,
					linkedKey: key,
					paths: [there.other.path],
					evidence: [
						`${there.other.path}: "${quote(there)}"`,
						`In the other brain, ${here.path}: "${quote(here)}"`,
						why(c, there)
					],
					pageShas: { [there.other.path]: input.pageShas[there.path] ?? '' },
					other: {
						brainId: input.homeBrainId,
						path: here.path,
						sha: input.pageShas[here.path] ?? ''
					},
					quotes: [
						{ path: there.other.path, text: quote(there) },
						{ path: here.path, text: quote(here), other: true }
					]
				}
			});
		}
	}
	return { findings: [...out.values()], copies: [...copies.values()], dropped };
}

// A finding as it goes into another brain's queue.
export interface FindingCopy {
	brainId: string;
	finding: QueueFinding;
}

// How a pair of pages in two brains is remembered, whichever of the two the pass runs
// from: under the brain whose id sorts first, naming the second. One check of the pair
// then stands for both brains, and for a pass against one brain as for one against all.
export const ACROSS_KIND = 'consolidation:pairs';
export function acrossMemory(
	one: { brainId: string; path: string; sha: string },
	two: { brainId: string; path: string; sha: string },
	version: string
): PassItem & { otherBrainId: string } {
	const [first, second] = one.brainId < two.brainId ? [one, two] : [two, one];
	return {
		brainId: first.brainId,
		otherBrainId: second.brainId,
		item: `${first.path}|${otherPageId(second.brainId, second.path)}`,
		fingerprint: pairFingerprint(version, first.sha, second.sha)
	};
}
// What decides whether a pair is checked again: the check's version and both pages'.
const pairFingerprint = (version: string, shaA: string, shaB: string) =>
	`${version}:${shaA}:${shaB}`;

// ---------- what earlier passes checked ----------

// A digest of everything that decides a pair's answer: the prompts, the schema, the gates
// and the models. Part of every pair's fingerprint, so changing any of it makes every pair
// worth checking again.
// A linked-status pair has its own, which adds LINKED_STATUS_RULE, so a pair checked before
// it became one is checked again and no other pair is.
let versionMemo: Promise<{ pair: string; linked: string }> | null = null;
function checkVersions(): Promise<{ pair: string; linked: string }> {
	const digest = async (parts: readonly unknown[]) =>
		[
			...new Uint8Array(
				await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))
			)
		]
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('')
			.slice(0, 16);
	const parts = [
		TRIAGE_SYSTEM,
		TRIAGE_SCHEMA,
		JEV_CONFLICT_QUESTION,
		MISLEADING_QUESTION,
		JEV_GATE,
		MIN_MISLEADING,
		JEV_MAX_PAGE_CHARS,
		JEV_CLAIM_PAGE_CHARS,
		HAIKU_MODEL,
		JEV_MODEL
	];
	versionMemo ??= Promise.all([digest(parts), digest([...parts, LINKED_STATUS_RULE])]).then(
		([pair, linked]) => ({ pair, linked })
	);
	return versionMemo;
}

// ---------- run state ----------

const KIND = 'consolidation';

// A pass against other brains keeps its own cursor per scope: one other brain's id, or
// AGAINST_ALL. What it has checked is remembered once for all of them (ACROSS_KIND).
const passKind = (scope?: string) => (scope ? `${KIND}:${scope}` : KIND);
const scopeOf = (c?: Comparison) => c && (c.all ? AGAINST_ALL : c.brains[0].brainId);
// What the caller passed as `against`, for a reply that says how to continue.
const labelOf = (c?: Comparison) => c && (c.all ? AGAINST_ALL : c.brains[0].handle);

type Readable = Pick<ComparedBrain, 'index' | 'store' | 'repo' | 'config'>;

// The pages of a brain the pass compares, with the index brought up to date first: content
// pages that are not tool-maintained and not marked deprecated.
export async function comparablePages(b: Readable) {
	await b.index.ensureFresh(b.store, b.repo, b.config);
	const fields = await b.index.allFields();
	const content = (await b.index.listPages()).filter(
		(p) => isContentPath(p.path, b.config) && !isToolMaintained(p.path, b.config)
	);
	const pages = content.filter((p) => !isDeprecated(fields.get(p.path)));
	return { pages, fields, deprecated: content.length - pages.length };
}

// Those pages with their text, as pages of another brain when `brainId` is given.
export async function pageTexts(
	b: Readable,
	listed: readonly { path: string; title: string }[],
	brainId?: string
): Promise<PageText[]> {
	const contents = await b.index.pageContents(listed.map((p) => p.path));
	return listed.map((p) => {
		const page = {
			path: p.path,
			title: p.title,
			content: withoutGeneratedRows(contents.get(p.path) ?? '')
		};
		return brainId ? otherPage(brainId, page) : page;
	});
}

// The pairs between brains to check for status drift. `listings` and `texts` are each brain's
// pages from `comparablePages` and `pageTexts`, in the same order.
export function linkedStatusesOf(
	listings: readonly { fields: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> }[],
	texts: readonly (readonly PageText[])[]
): Map<string, LinkedStatus> {
	const values = new Map(
		texts.flatMap((pages, i) =>
			pages.map((p) => [p.path, lifecycleOf(listings[i].fields.get(pagePath(p)))] as const)
		)
	);
	return linkedStatusPairs(texts.flat(), (p) => values.get(p.path) ?? []);
}

// Adds each of those pairs to the partners `planStep` takes.
export function addPartners(
	partners: Map<string, string[]>,
	linked: ReadonlyMap<string, LinkedStatus>
) {
	for (const { pair } of linked.values()) {
		partners.set(pair[0], [...(partners.get(pair[0]) ?? []), pair[1]]);
	}
}

export interface ConsolidationState {
	runId: string;
	startedAt: number;
	finishedAt: number | null;
	status: PassStatus;
	cursor: string | null;
	pairsChecked: number;
	pairsSkipped: number;
	// Checked pairs Jev cleared, so triage never saw them.
	pairsScreened: number;
	// Pairs skipped because neither page, nor the check itself, changed since they were
	// last checked. Their findings stand as they were.
	pairsUnchanged: number;
	// About how many pairs the pass has yet to check: counted once, when it starts, and taken
	// down by each step, so an edit made while it runs is not in it. Absent until counted.
	pairsLeft?: number;
	// Pages left out of this step because they are marked deprecated, both brains counted.
	pagesDeprecated: number;
	// A pass that ignores what earlier passes checked, set when it starts.
	fresh: boolean;
	findings: number;
	costUsd: number;
	served: Record<string, number>;
	stoppedReason: string | null;
}

type Counters = Pick<
	ConsolidationState,
	| 'pairsChecked'
	| 'pairsSkipped'
	| 'pairsScreened'
	| 'pairsUnchanged'
	| 'pairsLeft'
	| 'pagesDeprecated'
	| 'fresh'
	| 'findings'
	| 'costUsd'
	| 'served'
>;

const noCounts = (): Counters => ({
	pairsChecked: 0,
	pairsSkipped: 0,
	pairsScreened: 0,
	pairsUnchanged: 0,
	pagesDeprecated: 0,
	fresh: false,
	findings: 0,
	costUsd: 0,
	served: {}
});

const flatten = ({ counters, ...p }: PassState<Counters>): ConsolidationState => ({
	...p,
	...counters
});

export async function readRun(
	db: D1Database,
	brainId: string,
	scope?: string
): Promise<ConsolidationState | null> {
	const pass = await readPass(db, brainId, passKind(scope), noCounts());
	return pass && flatten(pass);
}

async function saveRun(
	db: D1Database,
	scope: PassScope & { orgId: string },
	{ runId, status, cursor, stoppedReason, startedAt, finishedAt, ...counters }: ConsolidationState,
	now: number
) {
	await savePass(
		db,
		scope,
		{ runId, status, cursor, stoppedReason, startedAt, finishedAt, counters },
		now
	);
}

// ---------- one step ----------

export interface ConsolidationTarget {
	db: D1Database;
	index: BrainIndex;
	brainId: string;
	orgId: string;
	actorUserId?: string;
	config: BrainConfig;
	// The pass reads the content index, so it brings the index up to the branch head first.
	store: BrainStore;
	repo: BrainLocator;
	gateway: Pick<Gateway, 'chatJson' | 'decide'>;
	newRunId?: () => string;
	// Start a new pass that checks every pair, ignoring what earlier passes checked.
	fresh?: boolean;
	// The brains to compare this one against. Only pairs with one page in this brain
	// are checked, and each finding lands in this brain's queue and the other's.
	against?: Comparison;
	// The step's clock, for STEP_TIME_MS. Date.now unless a test drives it.
	clock?: () => number;
}

// Why a pass stopped, for the run row and the reply.
function stopReason(err: unknown): string | null {
	if (err instanceof GatewayRefused) return err.reason;
	if (err instanceof ModelUnavailable && err.reason !== 'refusal') return err.reason;
	return null;
}

// One call's worth of the pass. Starts a pass when none is running or stopped, so the same
// call begins and resumes, and a finished pass is replaced by asking again.
export async function advanceConsolidation(
	t: ConsolidationTarget,
	now = Date.now()
): Promise<ConsolidationState> {
	const kind = passKind(scopeOf(t.against));
	const others = t.against?.brains ?? [];
	const scope = {
		brainId: t.brainId,
		orgId: t.orgId,
		actorUserId: t.actorUserId,
		kind,
		// A pass against one brain goes when that brain does (brain-forget.ts).
		otherBrainId: t.against && !t.against.all ? t.against.brains[0].brainId : undefined
	};
	const state = flatten(
		continuePass(
			t.fresh ? null : await readPass(t.db, t.brainId, kind, noCounts()),
			{ ...noCounts(), fresh: !!t.fresh },
			t.newRunId ?? (() => crypto.randomUUID()),
			now
		)
	);

	const listings = await Promise.all([t, ...others].map(comparablePages));
	state.pagesDeprecated = listings.reduce((n, l) => n + l.deprecated, 0);
	if (listings.reduce((n, l) => n + l.pages.length, 0) > MAX_DUP_PAGES) {
		const stopped = {
			...state,
			status: 'stopped' as const,
			stoppedReason: t.against ? 'too-many-pages-together' : 'too-many-pages'
		};
		await saveRun(t.db, scope, stopped, now);
		return stopped;
	}
	const [home, ...theirs] = listings;
	const [homePages, ...otherPages] = await Promise.all([
		pageTexts(t, home.pages),
		...others.map((b, i) => pageTexts(b, theirs[i].pages, b.brainId))
	]);
	const pages = [...homePages, ...otherPages.flat()];
	const byPath = new Map(pages.map((p) => [p.path, p]));

	// Near-duplicates and shared identifiers are found inside one brain only.
	const partners = new Map<string, string[]>();
	const tensions = t.against
		? []
		: computeTensions({
				pages: home.pages,
				edges: [],
				contents: new Map(homePages.map((p) => [p.path, p.content])),
				fields: home.fields,
				identityFields: t.config.identityFields,
				isContent: (p) => isContentPath(p, t.config)
			});
	for (const tension of tensions) {
		if (tension.kind !== 'near-duplicate' && tension.kind !== 'same-identifier') continue;
		const [first, ...rest] = [...tension.paths].sort();
		for (const other of rest) {
			partners.set(first, [...(partners.get(first) ?? []), other]);
		}
	}
	const linkedStatuses = t.against
		? linkedStatusesOf(listings, [homePages, ...otherPages])
		: new Map<string, LinkedStatus>();
	addPartners(partners, linkedStatuses);

	const [homeShas, ...otherShas] = await Promise.all([t, ...others].map((b) => b.index.pageShas()));
	const shas: Record<string, string> = Object.fromEntries(homeShas);
	const shasOf = new Map(others.map((b, i) => [b.brainId, otherShas[i]]));
	others.forEach((brain, i) => {
		for (const [path, sha] of otherShas[i]) shas[otherPageId(brain.brainId, path)] = sha;
	});
	// What earlier passes checked: a pair whose fingerprint still matches costs nothing.
	const versions = await checkVersions();
	const itemsKind = t.against ? ACROSS_KIND : kind;
	const lastChecked = state.fresh
		? new Map<string, string>()
		: await readPassItems(
				t.db,
				t.brainId,
				itemsKind,
				// A pass against one brain needs only what is remembered between the two.
				t.against && !t.against.all ? t.against.brains[0].brainId : undefined
			);
	// What a pair is remembered by, or null when a page has no version to remember. Planning
	// asks about a pair many times, so each is worked out once.
	const memories = new Map<string, PassItem | null>();
	const memory = (pair: Pair): PassItem | null => {
		const id = pair.join('|');
		if (!memories.has(id)) memories.set(id, remembered(pair));
		return memories.get(id) ?? null;
	};
	const remembered = ([a, b]: Pair): PassItem | null => {
		if (!shas[a] || !shas[b]) return null;
		const version = linkedStatuses.has(pairId([a, b])) ? versions.linked : versions.pair;
		if (!t.against) {
			return {
				brainId: t.brainId,
				item: `${a}|${b}`,
				fingerprint: pairFingerprint(version, shas[a], shas[b])
			};
		}
		const [here, there] = byPath.get(a)?.other ? [b, a] : [a, b];
		const other = byPath.get(there)?.other;
		return other
			? acrossMemory(
					{ brainId: t.brainId, path: here, sha: shas[here] },
					{ ...other, sha: shas[there] },
					version
				)
			: null;
	};
	const unchanged = (pair: Pair) => {
		const m = memory(pair);
		return m !== null && lastChecked.get(passItemKey(m.brainId, m.item)) === m.fingerprint;
	};
	const checked: PassItem[] = [];
	const remember = (pair: Pair) => {
		const m = memory(pair);
		if (m) checked.push(m);
	};
	const plan = planStep(
		pages,
		partners,
		state.cursor,
		PAIRS_PER_STEP,
		(pair) => !unchanged(pair),
		!!t.against
	);
	// How many pairs the pass has left to check. Planning them all reads every page against
	// every other, so it is done once a pass, and each step then takes off what it settled.
	const costly = (pairs: StepPlan['pairs']) => pairs.filter((p) => !unchanged(p.pair)).length;
	const leftBefore = plan.done
		? costly(plan.pairs)
		: (state.pairsLeft ??
			costly(plan.pairs) +
				costly(planStep(pages, partners, plan.last, Infinity, undefined, !!t.against).pairs));
	const knownFacts = await readFactLabels(t.db, t.brainId);
	const found: QueueFinding[] = [];
	// The copies of findings between two brains, by the brain whose queue each goes into.
	const copies = new Map<string, QueueFinding[]>();
	// The pairs this step checked, by the brain whose queue holds their findings (null is
	// this one), each with the keys the check gave. They replace what the queue held for
	// the pair.
	const rechecked = new Map<string | null, { prefix: string; keep: string[] }[]>();
	const settle = async (a: PageText, b: PageText, keys: ReadonlyMap<string | null, string[]>) => {
		for (const q of await pairQueues(a, b, t.brainId)) {
			rechecked.set(q.brainId, [
				...(rechecked.get(q.brainId) ?? []),
				{ prefix: q.prefix, keep: keys.get(q.brainId) ?? [] }
			]);
		}
	};
	// The conflicts this pass answers for: within the brain, or between it and the brains
	// compared. The ones of a pair the pass leaves as it is are carried into this run, so
	// when it finishes, any other row is about a pair it no longer selects.
	const compared = new Set(others.map((b) => b.brainId));
	const inScope = (f: QueueFinding) =>
		f.kind === 'conflict' && (t.against ? !!f.other && compared.has(f.other.brainId) : !f.other);
	const queued = (await readFindings(t.db, t.brainId)).filter(inScope);
	const carried = new Set<string>();
	const carry = async (pair: Pair) => {
		const [a, b] = pair.map((p) => byPath.get(p));
		if (!queued.length || !a || !b) return;
		const [{ prefix }] = await pairQueues(a, b);
		for (const f of queued) if (f.key.startsWith(prefix)) carried.add(f.key);
	};
	// The first pair a refused gateway stopped. Pairs after it may have run in the same
	// batch; the cursor stays before it, so the next step checks them again.
	let firstStopped = Infinity;
	let stoppedReason: string | null = null;

	// Jev's answer to one question, or undefined when it cannot say. A refused gateway stops
	// the pass as anywhere else; any other failure answers nothing, so a broken Jev costs
	// money, not findings.
	async function jevScore(
		state: unknown,
		question: Record<string, Question>,
		count: (model: string, costUsd: number) => void
	): Promise<number | undefined> {
		if (!t.gateway.decide) return undefined;
		try {
			const served = await t.gateway.decide(state, question);
			count(served.model, served.costUsd);
			return served.value[Object.keys(question)[0]]?.noul;
		} catch (err) {
			if (err instanceof GatewayRefused) throw err;
			return undefined;
		}
	}

	async function check(index: number) {
		const pair = plan.pairs[index].pair;
		if (unchanged(pair)) {
			state.pairsUnchanged++;
			await carry(pair);
			return;
		}
		const [pa, pb] = pair;
		const a = byPath.get(pa);
		const b = byPath.get(pb);
		if (
			!a ||
			!b ||
			!sendable(a.content) ||
			!sendable(b.content) ||
			a.content.length + b.content.length > MAX_PAIR_CHARS
		) {
			state.pairsSkipped++;
			await carry(pair);
			return;
		}
		const count = (model: string, costUsd: number) => {
			state.costUsd += costUsd;
			state.served[model] = (state.served[model] ?? 0) + 1;
		};
		const cut = (p: PageText, max: number) => ({ path: p.path, text: p.content.slice(0, max) });
		try {
			const linked = linkedStatuses.get(pairId(pair));
			// A page too long for Jev skips the screen rather than being cut.
			const screenable =
				!linked && a.content.length <= JEV_MAX_PAGE_CHARS && b.content.length <= JEV_MAX_PAGE_CHARS;
			const conflict = screenable
				? await jevScore(
						{ a: cut(a, JEV_MAX_PAGE_CHARS), b: cut(b, JEV_MAX_PAGE_CHARS) },
						JEV_CONFLICT_QUESTION,
						count
					)
				: undefined;
			if (!passesScreen(conflict)) {
				state.pairsChecked++;
				state.pairsScreened++;
				await settle(a, b, new Map());
				remember(pair);
				return;
			}
			const served = await t.gateway.chatJson<{ claims: Claim[] }>(
				TRIAGE_SYSTEM,
				triagePrompt(a, b, knownFacts, linked),
				TRIAGE_SCHEMA as unknown as Record<string, unknown>
			);
			count(served.model, served.costUsd);
			const triaged = await triageFindings({
				homeBrainId: t.brainId,
				a,
				b,
				claims: served.value.claims ?? [],
				model: served.model,
				pageShas: shas,
				runId: state.runId,
				misleading: (claim) =>
					jevScore(
						{
							page_a: cut(a, JEV_CLAIM_PAGE_CHARS),
							page_b: cut(b, JEV_CLAIM_PAGE_CHARS),
							claim: { topic: claim.subject, says_a: claim.quote_a, says_b: claim.quote_b }
						},
						MISLEADING_QUESTION,
						count
					)
			});
			found.push(...triaged.findings);
			const keys = new Map<string | null, string[]>([[null, triaged.findings.map((f) => f.key)]]);
			for (const c of triaged.copies) {
				copies.set(c.brainId, [...(copies.get(c.brainId) ?? []), c.finding]);
				keys.set(c.brainId, [...(keys.get(c.brainId) ?? []), c.finding.key]);
			}
			await settle(a, b, keys);
			state.pairsChecked++;
			remember(pair);
		} catch (err) {
			const reason = stopReason(err);
			if (reason) {
				stoppedReason ??= reason;
				firstStopped = Math.min(firstStopped, index);
				return;
			}
			if (!(err instanceof ModelUnavailable)) throw err;
			state.pairsSkipped++;
			await carry(pair);
		}
	}

	const clock = t.clock ?? Date.now;
	const started = clock();
	// The first pair this step did not start, when the clock ran out first.
	let firstUnstarted = Infinity;
	for (let i = 0; i < plan.pairs.length && !stoppedReason; i += CONCURRENCY) {
		if (i > 0 && clock() - started >= STEP_TIME_MS) {
			firstUnstarted = i;
			break;
		}
		const batch = plan.pairs.slice(i, i + CONCURRENCY).map((_, j) => check(i + j));
		await Promise.all(batch);
	}

	for (const [brainId, pairs] of rechecked) {
		await replacePairFindings(t.db, brainId ?? t.brainId, pairs);
	}
	await upsertFindings(t.db, t.brainId, found, now);
	// Each finding between two brains goes into the other brain's queue as well. One batch
	// at a time: the local database runs a batch as a transaction and cannot nest them.
	for (const [brainId, list] of copies) await upsertFindings(t.db, brainId, list, now);
	await carryFindings(t.db, t.brainId, [...carried], state.runId);
	await savePassItems(t.db, itemsKind, checked, now);
	state.findings += found.length;

	const firstOpen = Math.min(firstStopped, firstUnstarted);
	if (firstOpen !== Infinity) {
		// The cursor moves past every source that ends before the first pair left open.
		const openSource = plan.pairs[firstOpen].source;
		const before = plan.pairs.slice(0, firstOpen).filter((p) => p.source !== openSource);
		state.cursor = before.at(-1)?.source ?? state.cursor;
		state.status = stoppedReason ? 'stopped' : 'running';
		state.stoppedReason = stoppedReason;
		// The next step plans the pairs after the cursor again. It checks those this step
		// remembered only in a pass that ignores what is remembered.
		const settled = new Set(state.fresh ? [] : checked);
		const again = plan.pairs.slice(before.length).filter((p) => {
			const m = memory(p.pair);
			return !m || !settled.has(m);
		});
		state.pairsLeft = Math.max(0, leftBefore - costly(plan.pairs) + costly(again));
	} else {
		state.cursor = plan.last;
		state.status = plan.done ? 'done' : 'running';
		state.pairsLeft = plan.done ? 0 : Math.max(0, leftBefore - costly(plan.pairs));
	}
	if (state.status === 'done') await removeUnselected();
	await saveRun(t.db, scope, state, now);
	return state;

	// A finished pass speaks for every pair it selected. What is left from earlier runs goes
	// when its quotes no longer stand, and a fresh pass inside one brain removes the rest too.
	// Between brains a standing one is kept: the other brain's own pass may be what selects
	// its pair. The memory of each pair goes with it, so a later pass that selects the pair
	// checks it. One closed from the other brain is not in `readFindings`, and stays closed.
	async function removeUnselected() {
		const left = (await readFindings(t.db, t.brainId)).filter(
			(f) => inScope(f) && f.runId !== state.runId
		);
		const text = (p: PageText) => [p.other?.path ?? p.path, p.content] as const;
		const here = new Map(homePages.map(text));
		const there = new Map(others.map((b, i) => [b.brainId, new Map(otherPages[i].map(text))]));
		const gone = left.filter(
			(f) =>
				(state.fresh && !t.against) ||
				// Stored before quotes were: its pages' versions are all there is to go by.
				(f.quotes || isStale(f, homeShas, f.other ? shasOf.get(f.other.brainId) : undefined)
					? conflictStanding(f, here, f.other ? there.get(f.other.brainId) : undefined) !== 'stands'
					: false)
		);
		if (!gone.length) return;
		await deleteFindings(
			t.db,
			t.brainId,
			gone.map((f) => f.key)
		);
		for (const f of gone) {
			if (f.other && f.linkedKey) await deleteFindings(t.db, f.other.brainId, [f.linkedKey]);
		}
		const items = gone.map((f) =>
			f.other
				? acrossMemory(
						{ brainId: t.brainId, path: f.paths[0], sha: '' },
						{ ...f.other, sha: '' },
						''
					)
				: { brainId: t.brainId, item: [...f.paths].sort().join('|') }
		);
		await deletePassItems(t.db, itemsKind, items);
	}
}

const STOP_TEXT: Record<string, string> = {
	'over-cap': "this month's model spend cap for the organization is used up",
	'not-entitled': 'the organization has no enterprise entitlement',
	'no-key': 'this deployment has no model key',
	'rate-limit': 'the model provider is rate limiting requests',
	credits: 'the model account is out of credits',
	overloaded: 'the model provider is overloaded',
	'too-many-pages': `the brain has more than ${MAX_DUP_PAGES} pages`,
	'too-many-pages-together': `the brains together have more than ${MAX_DUP_PAGES} pages`
};

// Why a pass stopped, in words.
export const stopText = (reason: string | null | undefined) =>
	STOP_TEXT[reason ?? ''] ?? reason ?? 'unknown';
// The call that starts or continues a pass, as a reply names it.
export const reviewCall = (against?: string) =>
	`Call review_brain with check "contradictions"${against ? ` and against "${against}"` : ''}`;

// What the tool says about a step, for the model and for an admin reading the reply.
// `against` is what the caller passed to compare against: a brain's handle, or AGAINST_ALL.
export function consolidationStepText(s: ConsolidationState, against?: string): string {
	const name = !against
		? 'Consolidation'
		: against === AGAINST_ALL
			? 'The check against every other brain'
			: `The check against "${against}"`;
	const call = reviewCall(against);
	const cost = `$${s.costUsd.toFixed(4)}`;
	const screened = s.pairsScreened ? ` (${s.pairsScreened} cleared by the screen)` : '';
	const unchanged = s.pairsUnchanged
		? ` ${s.pairsUnchanged} unchanged since their last check, not checked again.`
		: '';
	const deprecated = s.pagesDeprecated
		? ` ${s.pagesDeprecated} page(s) marked deprecated were left out.`
		: '';
	// Nothing is said when the count is not known, or when edits since it was taken used it up.
	const left = s.status !== 'done' && s.pairsLeft ? ` About ${s.pairsLeft} pair(s) left.` : '';
	const counts = `${s.pairsChecked} page pair(s) checked${screened}, ${s.pairsSkipped} skipped, ${s.findings} conflict finding(s), ${cost} spent.${left}${unchanged}${deprecated}`;
	if (s.status === 'done') return `${name} finished: ${counts} validate lists the findings.`;
	if (s.status === 'stopped') {
		return `${name} stopped: ${stopText(s.stoppedReason)}. ${counts} ${call} to resume once that changes.`;
	}
	return `${name} in progress: ${counts} ${call} again to continue.`;
}

// ---------- the step a tool runs ----------

// The state as review_brain returns it.
export function consolidationWire(s: ConsolidationState): ConsolidationStepWire['consolidation'] {
	return {
		status: s.status,
		pairsChecked: s.pairsChecked,
		pairsSkipped: s.pairsSkipped,
		pairsScreened: s.pairsScreened,
		pairsUnchanged: s.pairsUnchanged,
		...(s.pairsLeft === undefined ? {} : { pairsLeft: s.pairsLeft }),
		findings: s.findings,
		costUsd: s.costUsd
	};
}

export interface ConsolidationStepReply {
	text: string;
	state: ConsolidationState | null;
	// Set when the step did not run: why the gateway would not open. `state` is then the
	// pass as it stood.
	refused?: string;
}

// Open the gateway for the brain's org and advance its pass one step. The one entry point
// the Worker and `pnpm consolidate:report --models` share.
export async function runConsolidationStep(opts: {
	db: D1Database;
	index: BrainIndex;
	brainId: string;
	orgId: string;
	actorUserId?: string;
	config: BrainConfig;
	store: BrainStore;
	repo: BrainLocator;
	openRouterKey?: string;
	anthropicKey?: string;
	fetch?: typeof fetch;
	fresh?: boolean;
	against?: Comparison;
}): Promise<ConsolidationStepReply> {
	const opened = await openGateway({
		apiKey: opts.openRouterKey,
		anthropicKey: opts.anthropicKey,
		db: opts.db,
		orgId: opts.orgId,
		fetch: opts.fetch
	});
	if (!opened.ok) {
		return {
			text: `Consolidation did not run: ${stopText(opened.reason)}.`,
			state: await readRun(opts.db, opts.brainId, scopeOf(opts.against)),
			refused: opened.reason
		};
	}
	const state = await advanceConsolidation({ ...opts, gateway: opened.gateway });
	return { text: consolidationStepText(state, labelOf(opts.against)), state };
}
