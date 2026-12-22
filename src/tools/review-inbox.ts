// A page of live, individually actionable findings. Only accept keys from
// the caller's freshly filtered report, including when expanding one item.
import { daysBetween, ownerMatches, type DatedItem } from '../lib/dated-items.ts';
import { isCommitmentKey, isImportKey, type Finding } from '../lib/findings.ts';
import type { OpenFindings } from '../lib/open-findings.ts';
import { isPolicyKey } from '../lib/review-queue.ts';
import { settleCalls, settleLines, type Since } from '../lib/since-due.ts';
import { todayIso } from '../lib/wiki.ts';
import { fail, ok } from './shared.ts';
import { degraded } from '../lib/degraded.ts';

export const inboxKinds = [
	'due',
	'conflict',
	'reconsider',
	'import',
	'policy',
	'stale',
	'structure'
] as const;
export type Kind = (typeof inboxKinds)[number];

function kindOf(key: string): Kind {
	if (key.startsWith('follow-up:') || isCommitmentKey(key)) return 'due';
	if (isImportKey(key)) return 'import';
	if (isPolicyKey(key)) return 'policy';
	if (key.startsWith('conflict:')) return 'conflict';
	if (key.startsWith('reconsider:')) return 'reconsider';
	if (key.startsWith('stale:') || key.startsWith('stale-date:')) return 'stale';
	return 'structure';
}

const SUMMARY_CHARS = 200;

function summary(f: Finding) {
	const label = f.summary ?? f.headline;
	const first = label
		.split('\n', 1)[0]
		.replace(/^\s*-\s*/, '')
		.replace(/\s+/g, ' ')
		.trim();
	return first.length > SUMMARY_CHARS ? first.slice(0, SUMMARY_CHARS - 1) + '…' : first;
}

/** What a brain's inbox counts beside its findings, and how complete the read was. */
export interface InboxCounts {
	pending: number;
	broken: number;
	truncated: boolean;
	recordsPending?: boolean;
}

type Reminder = { sourcePath: string; field: string; date: string };

// The order a person acts in. Dated work leads; a decision about pages waits, and tidying is last.
const SECTIONS = ['overdue', 'week', 'later', 'decide', 'tidy'] as const;
type Section = (typeof SECTIONS)[number];
const WEEK = 7;

export interface Entry {
	f: Finding;
	kind: Kind;
	section: Section;
	date?: string;
	owners: string[];
	/** Entries with one group are one item: a page's dates, and the decisions about it. */
	group: string;
	/** The date behind the entry, when it is one. */
	item?: DatedItem;
	/** Set on a date that is not a finding: its key opens it and is never for `resolve`. */
	reminder?: Reminder;
}

/** Who and how far ahead an inbox is asked about. */
export interface InboxFilter {
	kind?: Kind;
	/** What the caller asked for, repeated in the arguments of the next page. */
	owner?: string;
	/** The names and addresses `owner` stands for. */
	ownerNames?: readonly string[];
	days: number;
}

const when = (days: number) =>
	days === 0
		? 'today'
		: days > 0
			? `in ${days} day${days === 1 ? '' : 's'}`
			: `${-days} day${days === -1 ? '' : 's'} ago`;

// A brain's open items in inbox order.
export function rankedItems(open: OpenFindings): Entry[] {
	const today = todayIso();
	const findings = new Map(
		[...open.due.commitments, ...open.findings.list].map((f) => [f.key, f] as const)
	);
	const entries: Entry[] = [];
	for (const item of open.dated ?? []) {
		// A check whose date has come is a finding. One that is not listed was dismissed.
		if (item.key && !findings.has(item.key)) continue;
		const { path: sourcePath, field, date } = item;
		const days = daysBetween(today, date);
		const summary = [
			item.label,
			item.action ?? field,
			`${date} (${when(days)})${item.action ? ` in ${field}` : ''}`,
			item.expected && `Expected: ${item.expected}`
		]
			.filter(Boolean)
			.join(' · ');
		const f = item.key
			? { ...findings.get(item.key)!, summary }
			: {
					key: `follow-up:${sourcePath}@${date}#${field}`,
					sourcePath,
					weight: 3,
					headline: summary,
					summary
				};
		findings.delete(f.key);
		entries.push({
			f,
			kind: 'due',
			section: days < 0 ? 'overdue' : days <= WEEK ? 'week' : 'later',
			date,
			item,
			owners: item.owners,
			group: 'page:' + (item.under ?? sourcePath),
			...(item.key ? {} : { reminder: { sourcePath, field, date } })
		});
	}
	for (const f of findings.values()) {
		const kind = kindOf(f.key);
		entries.push({
			f,
			kind,
			section: kind === 'structure' ? 'tidy' : 'decide',
			owners: f.owners ?? [],
			group: f.key
		});
	}
	return entries.sort((a, b) => byUrgency(a, b) || byKey(a, b));
}

// The longest overdue come last in their section: a date months past is a question about the
// page, not the next thing to do.
function byUrgency(a: Entry, b: Entry): number {
	const dates = (a.date ?? '').localeCompare(b.date ?? '');
	return (
		SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) ||
		(a.section === 'overdue' ? -dates : dates) ||
		b.f.weight - a.f.weight
	);
}
const byKey = (a: Entry, b: Entry) => (a.f.key < b.f.key ? -1 : a.f.key > b.f.key ? 1 : 0);

// The entries a filter keeps, and how many dated ones it dropped for naming no owner.
function filtered<E extends Entry>(entries: readonly E[], filter: InboxFilter) {
	const ofKind = entries.filter((e) => !filter.kind || e.kind === filter.kind);
	const names = filter.ownerNames;
	if (!names) return { kept: ofKind, unowned: 0 };
	return {
		kept: ofKind.filter((e) => e.owners.some((o) => ownerMatches(o, names))),
		unowned: ofKind.filter((e) => e.kind === 'due' && !e.owners.length).length
	};
}

// Tidying is counted, and listed only when asked for.
const isListed = (kind: Kind | undefined) => (e: Entry) =>
	kind === 'structure' || e.section !== 'tidy';
const TIDYING_NOTE =
	'Structure items are tidying, counted but not listed. Use kind structure to list them.';

// One item per group, placed where its most urgent entry is.
function grouped<E extends Entry>(entries: readonly E[], groupOf = (e: E) => e.group): E[][] {
	const groups = new Map<string, E[]>();
	for (const e of entries) {
		const id = groupOf(e);
		groups.set(id, [...(groups.get(id) ?? []), e]);
	}
	return [...groups.values()];
}

const sectionCounts = (entries: readonly Entry[]) => {
	const counts = { overdue: 0, week: 0, later: 0 };
	for (const { section } of entries) if (section in counts) counts[section as 'week']++;
	return counts;
};

const HEADINGS = (days: number): Record<Section, string> => ({
	overdue: 'Overdue:',
	week: `Next ${WEEK} days:`,
	later: `Later, within ${days} days:`,
	decide: 'To decide:',
	tidy: 'Tidying:'
});

// The lines of a page of items, under a heading wherever the section changes.
function sectionLines<E extends Entry>(
	page: readonly E[][],
	days: number,
	line: (e: E) => string
): string[] {
	let last: Section | undefined;
	return page.flatMap(([lead, ...rest]) => {
		const heading = lead.section === last ? [] : [HEADINGS(days)[lead.section]];
		last = lead.section;
		return [...heading, line(lead), ...rest.map((e) => '  with ' + line(e))];
	});
}

const datesText = (entries: readonly Entry[], days: number) => {
	const { overdue, week, later } = sectionCounts(entries);
	return `${overdue} overdue · ${week} in the next ${WEEK} days · ${later} later, within ${days} days`;
};
const unownedText = (n: number) =>
	n > 0 && `${n} dated item(s) name no owner and are left out. Repeat without owner to see them.`;

export const inboxWarnings = (open: OpenFindings, args: InboxCounts) =>
	[
		...(open.warnings ?? []),
		args.truncated && 'Partial page index.',
		args.recordsPending && 'Record indexing incomplete. Reconsiderations omitted.'
	].filter((s): s is string => !!s);

const tally = (entries: readonly Entry[]) => {
	const counts: Partial<Record<Kind, number>> = {};
	for (const { kind } of entries) counts[kind] = (counts[kind] ?? 0) + 1;
	return counts;
};
const countsText = (counts: Partial<Record<Kind, number>>) =>
	Object.entries(counts)
		.map(([k, n]) => n + ' ' + k)
		.join(' · ');

export const itemOf = ({ f, kind, date, section, reminder }: Entry) => ({
	kind,
	summary: summary(f),
	...(date ? { date, when: section } : {}),
	...(reminder ? { followUp: { ...reminder, open: f.key } } : { key: f.key })
});
const groupItem = ([lead, ...rest]: readonly Entry[]) => ({
	...itemOf(lead),
	...(rest.length ? { with: rest.map(itemOf) } : {})
});

const OPEN_NOTE =
	'Before asking about an overdue item, expand it by key: it shows what linked pages record since, and how to write the answer.';
const isOverdue = (e: Entry) => e.section === 'overdue';

/** The dated item an inbox key opens, if it is one. */
export const datedItemOf = (open: OpenFindings, key: string): DatedItem | undefined =>
	rankedItems(open).find((e) => e.f.key === key)?.item;

export function reviewInbox(
	inbox: InboxCounts & { open: OpenFindings },
	args: InboxFilter & {
		brain: string;
		limit?: number;
		after?: string;
		finding?: string;
		/** What linked pages record since the date of the `finding` being opened. */
		since?: Since;
	}
) {
	const { brain, kind, owner, days, limit = 8, after, finding, since } = args;
	const { open } = inbox;
	const ranked = rankedItems(open);
	const warnings = inboxWarnings(open, inbox);
	if (finding) {
		const entry = ranked.find((e) => e.f.key === finding);
		const item = entry?.f;
		if (!item) return fail('This finding is no longer open or visible. Refresh the inbox.');
		const dated = entry.item;
		const lines = dated
			? [item.summary ?? item.headline, ...settleLines(dated, brain, since)]
			: [item.headline];
		return ok([`[${item.key}] ${brain}`, ...lines, ...warnings].join('\n'), {
			brain,
			key: item.key,
			kind: kindOf(item.key),
			headline: item.headline,
			sourcePath: item.sourcePath,
			check: item.check,
			...(dated ? { since, answers: settleCalls(dated, brain) } : {}),
			warnings
		});
	}
	const counts = tally(ranked);
	const { kept, unowned } = filtered(ranked.filter(isListed(kind)), args);
	const matches = grouped(kept);
	const start = after ? matches.findIndex(([lead]) => lead.f.key === after) + 1 : 0;
	if (after && !start)
		return fail('This position is no longer in the inbox. Restart without after.');
	const page = matches.slice(start, start + limit);
	const items = page.map(groupItem);
	const end = start + items.length;
	const next =
		end < matches.length
			? {
					brain,
					focus: 'inbox',
					...(kind ? { kind } : {}),
					...(owner ? { owner } : {}),
					days,
					limit,
					after: page[page.length - 1][0].f.key
				}
			: undefined;
	const questions = open.questions?.total ?? 0;
	const related = [
		questions && `${questions} questions (focus questions)`,
		inbox.pending && `${inbox.pending} drafts (focus pending)`,
		inbox.broken && `${inbox.broken} broken links (full report)`
	].filter(Boolean);
	const lines = [
		`${brain} · ${kind ?? 'Inbox'} · ${items.length ? start + 1 + '–' + end + ' of ' : ''}${matches.length} items`,
		(!kind || kind === 'due') && datesText(kept, days),
		!kind && !owner && countsText(counts),
		...sectionLines(page, days, (e) =>
			e.reminder
				? `${isOverdue(e) ? `[${e.f.key}] ` : ''}Follow-up · ${summary(e.f)}`
				: `[${e.f.key}] ${kind ? '' : e.kind + ' · '}${summary(e.f)}`
		),
		next && 'Next: ' + JSON.stringify(next),
		page.flat().some(isOverdue) && OPEN_NOTE,
		unownedText(unowned),
		!kind && !after && related.join(' · '),
		!kind && !after && !!counts.structure && TIDYING_NOTE,
		...warnings
	];
	return ok(lines.filter(Boolean).join('\n'), {
		brain,
		total: matches.length,
		dates: sectionCounts(kept),
		counts,
		items,
		next,
		questions,
		pending: inbox.pending,
		broken: inbox.broken,
		warnings
	});
}

// ---------- one organization ----------

/** A brain of the list: the key its findings name it by, and the handle a tool takes. */
export interface InboxBrain {
	brainId: string;
	handle: string;
}

export interface BrainInbox extends InboxBrain, InboxCounts {
	open: OpenFindings;
}

// Brains one call reads at once. Each may hold every page body of its brain in memory.
const INBOXES_AT_ONCE = 3;
// A host gives up on a tool call that runs much longer. A brain that is not read by then is
// named in the reply, so the list never passes for a complete one.
export const ORG_INBOX_MS = 20_000;

/** Every brain's inbox, in the order given, and the brains that failed or ran out of time. */
export async function readInboxes<B extends InboxBrain>(
	brains: readonly B[],
	read: (brain: B) => Promise<BrainInbox>,
	budgetMs = ORG_INBOX_MS
): Promise<{ inboxes: BrainInbox[]; unread: string[] }> {
	const found = new Map<string, BrainInbox>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let late = false;
	const deadline = new Promise<void>((done) => {
		timer = setTimeout(() => {
			late = true;
			done();
		}, budgetMs);
	});
	const queue = [...brains];
	const worker = async () => {
		for (let b = queue.shift(); b && !late; b = queue.shift()) {
			const inbox = await read(b).catch((e) => degraded('org_inbox_brain', e, null));
			if (inbox && !late) found.set(b.brainId, inbox);
		}
	};
	await Promise.race([
		Promise.all(Array.from({ length: INBOXES_AT_ONCE }, () => worker())),
		deadline
	]);
	clearTimeout(timer);
	return {
		inboxes: brains.flatMap((b) => found.get(b.brainId) ?? []),
		unread: brains.filter((b) => !found.has(b.brainId)).map((b) => b.handle)
	};
}

/**
 * One list of what is open over the brains of an organization that the caller can open.
 * Dated work comes first, by date whichever brain it is in. Tidying is counted, and listed
 * only when asked for by kind. A finding between two of the
 * brains sits in both queues and is listed once: under the brain holding the copy to fix
 * when ownership says which, otherwise under the first of the two. Undated items of
 * equal weight take turns between brains, so a brain with many does not push the others off
 * the page.
 */
export function organizationInbox(
	inboxes: readonly BrainInbox[],
	args: InboxFilter & {
		/** The brain the call named, which says which organization. */
		brain: string;
		unread: readonly string[];
		/** The caller's other brains could not be listed, so only this one was read. */
		unlisted?: boolean;
		limit?: number;
		after?: string;
	}
) {
	const { kind, owner, days, limit = 8, after, unread } = args;
	const handles = new Map(inboxes.map((b) => [b.brainId, b.handle]));
	const id = (brainId: string, key: string) => JSON.stringify([brainId, key]);
	const read = inboxes.map((inbox) => ({
		inbox,
		ranked: rankedItems(inbox.open)
	}));
	const listed = new Map(
		read.flatMap((r) => r.ranked.map(({ f }) => [id(r.inbox.brainId, f.key), f] as const))
	);
	const order = [...handles.keys()];
	// Decided from the pair, not from one copy, so that exactly one of the two is always kept.
	const isSecondCopy = (f: Finding, brainId: string) => {
		if (!f.across?.key) return false;
		const twin = listed.get(id(f.across.brainId, f.across.key));
		if (twin?.across?.brainId !== brainId || twin.across.key !== f.key) return false;
		const leads = order.indexOf(brainId) < order.indexOf(f.across.brainId);
		const [first, second] = leads
			? [f.across.fix, twin.across.fix]
			: [twin.across.fix, f.across.fix];
		const keepFirst = first ? first === 'here' : second !== 'here';
		return leads !== keepFirst;
	};
	const brains = read.map(({ inbox, ranked }) => {
		const turns = new Map<string, number>();
		const mine = ranked
			.filter(({ f }) => !isSecondCopy(f, inbox.brainId))
			.map((entry) => {
				const rank = `${entry.section}:${entry.f.weight}`;
				const turn = entry.date ? 0 : (turns.get(rank) ?? 0);
				turns.set(rank, turn + 1);
				return { ...entry, turn, inbox };
			});
		return {
			mine,
			brain: inbox.handle,
			counts: tally(mine),
			questions: inbox.open.questions?.total ?? 0,
			pending: inbox.pending,
			broken: inbox.broken,
			warnings: inboxWarnings(inbox.open, inbox)
		};
	});
	const { kept, unowned } = filtered(
		brains
			.flatMap((b) => b.mine)
			.filter(isListed(kind))
			// Stable: brains keep the order they came in within a turn.
			.sort((a, b) => byUrgency(a, b) || a.turn - b.turn),
		args
	);
	const matches = grouped(kept, (e) => id(e.inbox.brainId, e.group));
	const cursor = ([m]: (typeof matches)[number]) => `${m.inbox.handle} ${m.f.key}`;
	const start = after ? matches.findIndex((m) => cursor(m) === after) + 1 : 0;
	if (after && !start)
		return fail('This position is no longer in the inbox. Restart without after.');
	const page = matches.slice(start, start + limit);
	const between = ({ f, inbox }: (typeof kept)[number]) => {
		const other = f.across && handles.get(f.across.brainId);
		const holder =
			other && f.across?.fix ? (f.across.fix === 'here' ? other : inbox.handle) : undefined;
		return { ...(other ? { otherBrain: other } : {}), ...(holder ? { owner: holder } : {}) };
	};
	const items = page.map((group) => ({
		brain: group[0].inbox.handle,
		...groupItem(group),
		...between(group[0])
	}));
	const end = start + items.length;
	const next =
		end < matches.length
			? {
					brain: args.brain,
					focus: 'inbox',
					scope: 'org',
					...(kind ? { kind } : {}),
					...(owner ? { owner } : {}),
					days,
					limit,
					after: cursor(page[page.length - 1])
				}
			: undefined;
	const summaries = brains.map(({ mine: _, ...b }) => b);
	const warnings = summaries.flatMap((b) => b.warnings.map((w) => `${b.brain}: ${w}`));
	const perBrain = summaries.map((b) => {
		const parts = [
			countsText(b.counts),
			b.questions &&
				`${b.questions} questions (list them with ${JSON.stringify({ brain: b.brain, focus: 'questions' })})`,
			b.pending && `${b.pending} drafts`,
			b.broken && `${b.broken} broken links`
		].filter(Boolean);
		return `- ${b.brain}: ${parts.join(' · ') || 'nothing open'}`;
	});
	const lines = [
		`Organization · ${kind ?? 'Inbox'} · ${items.length ? start + 1 + '–' + end + ' of ' : ''}${matches.length} items in ${inboxes.length} brain(s) you can open`,
		(!kind || kind === 'due') && datesText(kept, days),
		...sectionLines(page, days, (e) => {
			const { otherBrain, owner: holder } = between(e);
			const tail = [
				otherBrain && `also in ${otherBrain}`,
				holder && `${holder} declares it owns the subject of its page`
			].filter(Boolean);
			return (
				(e.reminder && !isOverdue(e) ? 'Follow-up' : `[${e.f.key}]`) +
				` ${e.inbox.handle} · ${kind ? '' : e.kind + ' · '}${summary(e.f)}` +
				(tail.length ? ` (${tail.join('; ')})` : '')
			);
		}),
		unownedText(unowned),
		next && 'Next: ' + JSON.stringify(next),
		args.unlisted &&
			'Your other brains could not be listed, so this list is incomplete. Repeat the call.',
		unread.length > 0 &&
			`Not read this time, so this list is incomplete: ${unread.join(', ')}. Repeat the call to include them.`,
		...(after ? [] : ['By brain:', ...perBrain]),
		!after && page.flat().some(isOverdue) && OPEN_NOTE,
		!after &&
			items.length > 0 &&
			'To expand or resolve an item, pass its brain and key, without scope.',
		!after && !kind && brains.some((b) => b.counts.structure) && TIDYING_NOTE,
		...warnings
	];
	return ok(lines.filter(Boolean).join('\n'), {
		scope: 'org',
		total: matches.length,
		dates: sectionCounts(kept),
		items,
		next,
		brains: summaries,
		unread,
		...(args.unlisted ? { unlisted: true } : {}),
		warnings
	});
}
