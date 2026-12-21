// A page of live, individually actionable findings. Only accept keys from
// the caller's freshly filtered report, including when expanding one item.
import { isCommitmentKey, isImportKey, type Finding } from '../lib/findings.ts';
import type { OpenFindings } from '../lib/open-findings.ts';
import { isPolicyKey } from '../lib/review-queue.ts';
import { todayIso } from '../lib/wiki.ts';
import { fail, ok } from './shared.ts';

export const inboxKinds = [
	'due',
	'conflict',
	'reconsider',
	'import',
	'policy',
	'stale',
	'structure'
] as const;
type Kind = (typeof inboxKinds)[number];

function kindOf(key: string): Kind {
	if (key.startsWith('follow-up:') || isCommitmentKey(key)) return 'due';
	if (isImportKey(key)) return 'import';
	if (isPolicyKey(key)) return 'policy';
	if (key.startsWith('conflict:')) return 'conflict';
	if (key.startsWith('reconsider:')) return 'reconsider';
	if (key.startsWith('stale:') || key.startsWith('stale-date:')) return 'stale';
	return 'structure';
}

function summary(f: Finding) {
	const label = f.check
		? [f.check.label, f.check.date, f.check.expected].filter(Boolean).join(' · ')
		: (f.summary ?? f.headline);
	const first = label
		.split('\n', 1)[0]
		.replace(/^\s*-\s*/, '')
		.replace(/\s+/g, ' ')
		.trim();
	return first.length > 140 ? first.slice(0, 139) + '…' : first;
}

/** What a brain's inbox counts beside its findings, and how complete the read was. */
export interface InboxCounts {
	pending: number;
	broken: number;
	truncated: boolean;
	recordsPending?: boolean;
}

// A maintenance suggestion can outweigh a due commitment in the audit.
// Keep decisions and policy ahead of cleanup in the conversational list.
const maintenance = (f: Finding) => Number(kindOf(f.key) === 'structure');

type Reminder = { sourcePath: string; field: string; date: string };

// A brain's open items in inbox order. A dated line that is not a finding gets a cursor key,
// and is in `reminders` under it.
function rankedItems(open: OpenFindings) {
	const unique = new Map([...open.due.commitments, ...open.findings.list].map((f) => [f.key, f]));
	// The cursor for an inline date is navigation only. Do not hand it
	// to the client as a finding key for resolve.
	const today = todayIso();
	const reminders = new Map<string, Reminder>();
	for (const row of open.otherDates) {
		if (!('sourcePath' in row) || row.date > today) continue;
		const { sourcePath, field, date } = row;
		const key = 'follow-up:' + JSON.stringify([date, sourcePath, field]);
		reminders.set(key, { sourcePath, field, date });
		unique.set(key, { key, sourcePath, weight: 3, headline: row.headline });
	}
	const ranked = [...unique.values()].sort(
		(a, b) =>
			maintenance(a) - maintenance(b) ||
			b.weight - a.weight ||
			(a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
	);
	return { ranked, reminders };
}

const inboxWarnings = (open: OpenFindings, args: InboxCounts) =>
	[
		...(open.warnings ?? []),
		args.truncated && 'Partial page index.',
		args.recordsPending && 'Record indexing incomplete. Reconsiderations omitted.',
		open.findings.staleCount > 0 && `${open.findings.staleCount} outdated checks withheld.`
	].filter((s): s is string => !!s);

const tally = (findings: readonly Finding[]) => {
	const counts: Partial<Record<Kind, number>> = {};
	for (const f of findings) {
		const k = kindOf(f.key);
		counts[k] = (counts[k] ?? 0) + 1;
	}
	return counts;
};
const countsText = (counts: Partial<Record<Kind, number>>) =>
	Object.entries(counts)
		.map(([k, n]) => n + ' ' + k)
		.join(' · ');

const itemOf = (f: Finding, reminder: Reminder | undefined) => ({
	kind: kindOf(f.key),
	summary: reminder ? f.headline.replace(/^- /, '').replace(/\s+/g, ' ') : summary(f),
	...(reminder ? { followUp: reminder } : { key: f.key })
});

export function reviewInbox(
	inbox: InboxCounts & { open: OpenFindings },
	args: {
		brain: string;
		kind?: Kind;
		limit?: number;
		after?: string;
		finding?: string;
	}
) {
	const { brain, kind, limit = 8, after, finding } = args;
	const { open } = inbox;
	const { ranked, reminders } = rankedItems(open);
	const warnings = inboxWarnings(open, inbox);
	if (finding) {
		const item = ranked.find((f) => f.key === finding);
		if (!item || reminders.has(finding))
			return fail('This finding is no longer open or visible. Refresh the inbox.');
		return ok([`[${item.key}] ${brain}`, item.headline, ...warnings].join('\n'), {
			brain,
			key: item.key,
			kind: kindOf(item.key),
			headline: item.headline,
			sourcePath: item.sourcePath,
			check: item.check,
			warnings
		});
	}
	const counts = tally(ranked);
	const matches = kind ? ranked.filter((f) => kindOf(f.key) === kind) : ranked;
	const start = after ? matches.findIndex((f) => f.key === after) + 1 : 0;
	if (after && !start)
		return fail('This position is no longer in the inbox. Restart without after.');
	const page = matches.slice(start, start + limit);
	const items = page.map((f) => itemOf(f, reminders.get(f.key)));
	const end = start + items.length;
	const next =
		end < matches.length
			? {
					brain,
					focus: 'inbox',
					...(kind ? { kind } : {}),
					limit,
					after: page[page.length - 1].key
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
		!kind && countsText(counts),
		...items.map((i) =>
			'followUp' in i
				? 'Follow-up · ' + i.summary
				: `[${i.key}] ${kind ? '' : i.kind + ' · '}${i.summary}`
		),
		next && 'Next: ' + JSON.stringify(next),
		!kind && !after && related.join(' · '),
		...warnings
	];
	return ok(lines.filter(Boolean).join('\n'), {
		brain,
		total: matches.length,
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
			const inbox = await read(b).catch(() => null);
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
 * Tidying is counted, and listed only when asked for by kind. A finding between two of the
 * brains sits in both queues and is listed once: under the brain holding the copy to fix
 * when ownership says which, otherwise under the first of the two. Items of equal weight
 * take turns between brains, so a brain with many does not push the others off the page.
 */
export function organizationInbox(
	inboxes: readonly BrainInbox[],
	args: {
		/** The brain the call named, which says which organization. */
		brain: string;
		unread: readonly string[];
		/** The caller's other brains could not be listed, so only this one was read. */
		unlisted?: boolean;
		kind?: Kind;
		limit?: number;
		after?: string;
	}
) {
	const { kind, limit = 8, after, unread } = args;
	const handles = new Map(inboxes.map((b) => [b.brainId, b.handle]));
	const id = (brainId: string, key: string) => JSON.stringify([brainId, key]);
	const read = inboxes.map((inbox) => ({ inbox, ...rankedItems(inbox.open) }));
	const listed = new Map(
		read.flatMap((r) => r.ranked.map((f) => [id(r.inbox.brainId, f.key), f] as const))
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
	const brains = read.map(({ inbox, ranked, reminders }) => {
		const turns = new Map<string, number>();
		const mine = ranked
			.filter((f) => !isSecondCopy(f, inbox.brainId))
			.map((f) => {
				const rank = `${maintenance(f)}:${f.weight}`;
				const turn = turns.get(rank) ?? 0;
				turns.set(rank, turn + 1);
				return { f, turn, inbox, reminder: reminders.get(f.key) };
			});
		return {
			mine,
			brain: inbox.handle,
			counts: tally(mine.map((m) => m.f)),
			questions: inbox.open.questions?.total ?? 0,
			pending: inbox.pending,
			broken: inbox.broken,
			warnings: inboxWarnings(inbox.open, inbox)
		};
	});
	const matches = brains
		.flatMap((b) => b.mine)
		.filter(({ f }) => (kind ? kindOf(f.key) === kind : !maintenance(f)))
		// Stable: brains keep the order they came in within a turn.
		.sort((a, b) => b.f.weight - a.f.weight || a.turn - b.turn);
	const cursor = (m: (typeof matches)[number]) => `${m.inbox.handle} ${m.f.key}`;
	const start = after ? matches.findIndex((m) => cursor(m) === after) + 1 : 0;
	if (after && !start)
		return fail('This position is no longer in the inbox. Restart without after.');
	const page = matches.slice(start, start + limit);
	const items = page.map(({ f, inbox, reminder }) => {
		const other = f.across && handles.get(f.across.brainId);
		const owner =
			other && f.across?.fix ? (f.across.fix === 'here' ? other : inbox.handle) : undefined;
		return {
			brain: inbox.handle,
			...itemOf(f, reminder),
			...(other ? { otherBrain: other } : {}),
			...(owner ? { owner } : {})
		};
	});
	const end = start + items.length;
	const next =
		end < matches.length
			? {
					brain: args.brain,
					focus: 'inbox',
					scope: 'org',
					...(kind ? { kind } : {}),
					limit,
					after: cursor(page[page.length - 1])
				}
			: undefined;
	const summaries = brains.map(({ mine: _, ...b }) => b);
	const warnings = summaries.flatMap((b) => b.warnings.map((w) => `${b.brain}: ${w}`));
	const perBrain = summaries.map((b) => {
		const parts = [
			countsText(b.counts),
			b.questions && `${b.questions} questions`,
			b.pending && `${b.pending} drafts`,
			b.broken && `${b.broken} broken links`
		].filter(Boolean);
		return `- ${b.brain}: ${parts.join(' · ') || 'nothing open'}`;
	});
	const lines = [
		`Organization · ${kind ?? 'Inbox'} · ${items.length ? start + 1 + '–' + end + ' of ' : ''}${matches.length} items in ${inboxes.length} brain(s) you can open`,
		...items.map((i) => {
			const tail = [
				i.otherBrain && `also in ${i.otherBrain}`,
				i.owner && `${i.owner} declares it owns the subject of its page`
			].filter(Boolean);
			return (
				('followUp' in i ? 'Follow-up' : `[${i.key}]`) +
				` ${i.brain} · ${kind ? '' : i.kind + ' · '}${i.summary}` +
				(tail.length ? ` (${tail.join('; ')})` : '')
			);
		}),
		next && 'Next: ' + JSON.stringify(next),
		args.unlisted &&
			'Your other brains could not be listed, so this list is incomplete. Repeat the call.',
		unread.length > 0 &&
			`Not read this time, so this list is incomplete: ${unread.join(', ')}. Repeat the call to include them.`,
		...(after ? [] : ['By brain:', ...perBrain]),
		!after &&
			items.length > 0 &&
			'To expand or resolve an item, pass its brain and key, without scope.',
		!after &&
			!kind &&
			brains.some((b) => b.counts.structure) &&
			'Structure items are tidying, counted but not listed. Use kind structure to list them.',
		...warnings
	];
	return ok(lines.filter(Boolean).join('\n'), {
		scope: 'org',
		total: matches.length,
		items,
		next,
		brains: summaries,
		unread,
		...(args.unlisted ? { unlisted: true } : {}),
		warnings
	});
}
