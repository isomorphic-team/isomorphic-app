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

export function reviewInbox(
	open: OpenFindings,
	args: {
		brain: string;
		kind?: Kind;
		limit?: number;
		after?: string;
		finding?: string;
		pending: number;
		broken: number;
		truncated: boolean;
		recordsPending?: boolean;
	}
) {
	const { brain, kind, limit = 8, after, finding } = args;
	// A maintenance suggestion can outweigh a due commitment in the audit.
	// Keep decisions and policy ahead of cleanup in the conversational list.
	const maintenance = (f: Finding) => Number(kindOf(f.key) === 'structure');
	const unique = new Map([...open.due.commitments, ...open.findings.list].map((f) => [f.key, f]));
	// The cursor for an inline date is navigation only. Do not hand it
	// to the client as a finding key for resolve.
	const today = todayIso();
	const reminders = new Map<string, { sourcePath: string; field: string; date: string }>();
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
	const warnings = [
		...(open.warnings ?? []),
		args.truncated && 'Partial page index.',
		args.recordsPending && 'Record indexing incomplete. Reconsiderations omitted.',
		open.findings.staleCount > 0 && `${open.findings.staleCount} outdated checks withheld.`
	].filter((s): s is string => !!s);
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
	const counts: Partial<Record<Kind, number>> = {};
	for (const f of ranked) {
		const k = kindOf(f.key);
		counts[k] = (counts[k] ?? 0) + 1;
	}
	const matches = kind ? ranked.filter((f) => kindOf(f.key) === kind) : ranked;
	const start = after ? matches.findIndex((f) => f.key === after) + 1 : 0;
	if (after && !start)
		return fail('This position is no longer in the inbox. Restart without after.');
	const page = matches.slice(start, start + limit);
	const items = page.map((f) => {
		const reminder = reminders.get(f.key);
		return {
			kind: kindOf(f.key),
			summary: reminder ? f.headline.replace(/^- /, '').replace(/\s+/g, ' ') : summary(f),
			...(reminder ? { followUp: reminder } : { key: f.key })
		};
	});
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
		args.pending && `${args.pending} drafts (focus pending)`,
		args.broken && `${args.broken} broken links (full report)`
	].filter(Boolean);
	const lines = [
		`${brain} · ${kind ?? 'Inbox'} · ${items.length ? start + 1 + '–' + end + ' of ' : ''}${matches.length} items`,
		!kind &&
			Object.entries(counts)
				.map(([k, n]) => n + ' ' + k)
				.join(' · '),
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
		pending: args.pending,
		broken: args.broken,
		warnings
	});
}
