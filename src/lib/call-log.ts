// The per-call log behind `pnpm code-mode:report`, kept only for the people offered
// run_script. Sizes, times and counts, never content (migration 0034).
//
// Worker-safe: no node:* imports.

import type { D1Database } from '@cloudflare/workers-types';
import type { ScriptResult } from './code-mode.ts';

/** What one run_script call did, as numbers. */
export interface RunStats {
	brainCalls: number;
	pulledChars: number;
	writes: number;
	failedWrites: number;
}

export const runStats = (r: ScriptResult): RunStats => ({
	brainCalls: r.calls,
	pulledChars: r.pulledChars,
	writes: r.writes.filter((w) => w.ok).length,
	failedWrites: r.writes.filter((w) => !w.ok).length
});

/** Characters in a tool result's text blocks: what the model reads. */
export function replyChars(result: unknown): number {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return 0;
	return content.reduce(
		(n: number, c: { text?: unknown }) => n + (typeof c?.text === 'string' ? c.text.length : 0),
		0
	);
}

export interface CallEntry {
	at: number;
	orgId: string;
	brainId: string;
	userId: string;
	tool: string;
	ok: boolean;
	ms: number;
	inChars: number;
	outChars: number;
	run?: RunStats;
}

export async function recordToolCall(db: D1Database, e: CallEntry): Promise<void> {
	await db
		.prepare(
			`INSERT INTO tool_calls (at, org_id, brain_id, user_id, tool, ok, ms, in_chars, out_chars,
			                         brain_calls, pulled_chars, writes, failed_writes)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
		)
		.bind(
			e.at,
			e.orgId,
			e.brainId,
			e.userId,
			e.tool,
			e.ok ? 1 : 0,
			e.ms,
			e.inChars,
			e.outChars,
			e.run?.brainCalls ?? null,
			e.run?.pulledChars ?? null,
			e.run?.writes ?? null,
			e.run?.failedWrites ?? null
		)
		.run();
}

/** A `tool_calls` row as D1 returns it. */
export interface CallRow {
	at: number;
	user_id: string;
	tool: string;
	ok: number;
	ms: number;
	in_chars: number;
	out_chars: number;
	brain_calls: number | null;
	pulled_chars: number | null;
	writes: number | null;
	failed_writes: number | null;
}

/** Calls by one person with no longer gap than this count as one piece of work. */
export const BURST_GAP_MS = 5 * 60_000;
/** A burst without run_script is comparable only when it took several steps. */
export const MULTI_STEP_CALLS = 5;

export interface BurstGroup {
	bursts: number;
	/** Medians per burst. */
	calls: number;
	outChars: number;
	inChars: number;
	toolMs: number;
	/** Share of calls that failed, over the whole group. */
	errorRate: number;
}

export interface CallComparison {
	withScript: BurstGroup;
	withoutMultiStep: BurstGroup;
	withoutAll: BurstGroup;
	scripts: {
		runs: number;
		failed: number;
		brainCalls: number;
		pulledChars: number;
		outChars: number;
		writes: number;
		failedWrites: number;
	};
}

const median = (values: number[]) => {
	if (!values.length) return 0;
	const s = [...values].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Bursts of calls with run_script beside bursts without. The protocol carries no session id,
 * so a burst stands in for one: a person's calls until a gap of BURST_GAP_MS.
 */
export function compareCalls(rows: readonly CallRow[]): CallComparison {
	const bursts: CallRow[][] = [];
	const open = new Map<string, CallRow[]>();
	for (const r of [...rows].sort((a, b) => a.at - b.at)) {
		const last = open.get(r.user_id);
		const prev = last?.at(-1);
		if (last && prev && r.at - (prev.at + prev.ms) <= BURST_GAP_MS) last.push(r);
		else {
			const burst = [r];
			bursts.push(burst);
			open.set(r.user_id, burst);
		}
	}
	const sum = (b: readonly CallRow[], f: (r: CallRow) => number | null) =>
		b.reduce((n, r) => n + (f(r) ?? 0), 0);
	const group = (list: CallRow[][]): BurstGroup => {
		const calls = list.flat();
		return {
			bursts: list.length,
			calls: median(list.map((b) => b.length)),
			outChars: median(list.map((b) => sum(b, (r) => r.out_chars))),
			inChars: median(list.map((b) => sum(b, (r) => r.in_chars))),
			toolMs: median(list.map((b) => sum(b, (r) => r.ms))),
			errorRate: calls.length ? calls.filter((r) => !r.ok).length / calls.length : 0
		};
	};
	const scripted = (b: CallRow[]) => b.some((r) => r.tool === 'run_script');
	const without = bursts.filter((b) => !scripted(b));
	const runs = rows.filter((r) => r.tool === 'run_script');
	return {
		withScript: group(bursts.filter(scripted)),
		withoutMultiStep: group(without.filter((b) => b.length >= MULTI_STEP_CALLS)),
		withoutAll: group(without),
		scripts: {
			runs: runs.length,
			failed: runs.filter((r) => !r.ok).length,
			brainCalls: sum(runs, (r) => r.brain_calls),
			pulledChars: sum(runs, (r) => r.pulled_chars),
			outChars: sum(runs, (r) => r.out_chars),
			writes: sum(runs, (r) => r.writes),
			failedWrites: sum(runs, (r) => r.failed_writes)
		}
	};
}

/** The comparison as text for the model, or null when nothing was logged. */
export function comparisonText(rows: readonly CallRow[]): string | null {
	if (!rows.length) return null;
	const c = compareCalls(rows);
	const n = (v: number) => Math.round(v).toLocaleString('en-US');
	const line = (label: string, g: BurstGroup) =>
		g.bursts
			? `- ${label}: ${n(g.bursts)} bursts; median ${n(g.calls)} calls, ${n(g.outChars)} characters read by the model, ${n(g.inChars)} written, ${(g.toolMs / 1000).toFixed(1)} s in tools; ${(g.errorRate * 100).toFixed(1)}% of calls failed`
			: `- ${label}: none`;
	const s = c.scripts;
	return [
		'Work with run_script and without:',
		line('With run_script', c.withScript),
		line(`Without, ${MULTI_STEP_CALLS} or more calls`, c.withoutMultiStep),
		line('Without, all', c.withoutAll),
		`- Scripts: ${n(s.runs)} runs, ${n(s.failed)} failed, ${n(s.brainCalls)} brain calls inside; they read ${n(s.pulledChars)} characters and passed ${n(s.outChars)} to the model; ${n(s.writes)} writes made, ${n(s.failedWrites)} not made`,
		`A burst is calls with no gap over ${BURST_GAP_MS / 60_000} minutes, not a session. The groups are different tasks, and this does not show whether an answer was right.`
	].join('\n');
}
