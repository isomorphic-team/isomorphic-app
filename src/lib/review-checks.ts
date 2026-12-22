// The deep review passes behind `review_brain`, and what `validate` says about them.
//
// `validate` is the fast, free report anyone with access can read. `review_brain` runs
// the slow passes that feed it, one budgeted step per call, for brain admins:
//
//   - sensitive-data: the baseline scan (policy-baseline.ts), deterministic, no model.
//   - contradictions: the model consolidation pass, an enterprise feature the Worker
//     wires in (ee/review/consolidation.ts) and the core only calls through the context.
//
// Pure, except readContradictionPass, which reads the pass's row from D1 `brain_passes`.
// Worker-safe: no node:* imports.

import type { D1Database } from '@cloudflare/workers-types';
import type { BrainIndex } from './brain-index.ts';
import type { PassStatus } from './brain-pass.ts';
import type { BrainConfig, PolicyMode } from './brain-policy.ts';
import type { BrainLocator, BrainStore } from './brain-repo.ts';
import { roleAtLeast, type Role } from './orgs.ts';
import type { ConsolidationStepWire, OrgChecksWire } from './tool-payloads.ts';
import { degraded } from './degraded.ts';

export const REVIEW_CHECKS = ['sensitive-data', 'contradictions'] as const;
export type ReviewCheck = (typeof REVIEW_CHECKS)[number];

// Why a check cannot run on this brain, or null when it can.
export function reviewCheckRefusal(
	check: ReviewCheck,
	brain: { policyMode: PolicyMode; contradictionsAvailable: boolean }
): string | null {
	if (check === 'sensitive-data' && brain.policyMode === 'off') {
		return 'Sensitive-data checks are turned off for this brain, so nothing was scanned.';
	}
	if (check === 'contradictions' && !brain.contradictionsAvailable) {
		return 'The contradictions check is an enterprise feature this deployment has not set up: it needs a model key.';
	}
	return null;
}

// Another brain the contradictions check compares this one against, as the caller reaches
// it: its id, the handle a tool takes, and how to read its pages.
export interface ComparedBrain {
	brainId: string;
	handle: string;
	index: BrainIndex;
	store: BrainStore;
	repo: BrainLocator;
	config: BrainConfig;
}

// What `against` takes to mean every other brain of the organization the caller can open.
export const AGAINST_ALL = 'all';

// Brains one pass compares against at most. Each is opened on every call.
export const MAX_COMPARED_BRAINS = 20;

// What a contradictions pass compares a brain against: one named brain, or with `all`
// every other brain of its organization the caller can open.
export interface Comparison {
	all: boolean;
	brains: ComparedBrain[];
}

// What `against` is for the organization's own checks: every brain that takes part
// (`BrainConfig.orgChecks`), each against the others, run as the organization.
export const AGAINST_ORGANIZATION = 'organization';

// Whether `against` is one of the words that name no brain, however it is cased.
export const againstIs = (against: string | undefined, word: string) =>
	against?.trim().toLowerCase() === word;

const AGAINST_OTHER_CHECK = '`against` only applies to check "contradictions".';

// Why the organization's checks cannot be run now by this call, or null when they can.
export function orgChecksRefusal(
	check: ReviewCheck,
	fresh: boolean | undefined,
	available: boolean
): string | null {
	if (check !== 'contradictions') return AGAINST_OTHER_CHECK;
	if (fresh) return "`fresh` does not apply to the organization's checks. Nothing was run.";
	return reviewCheckRefusal(check, { policyMode: 'off', contradictionsAvailable: available });
}

/** One step of an organization's checks, asked for by a person, as the Worker wires it. */
export type OrgChecksNow = (orgId: string) => Promise<{ text: string; wire: OrgChecksWire }>;

/** One step of the consolidation pass, as the Worker wires it into a brain's context. */
export type ConsolidationStep = (opts?: {
	// Start a new pass that checks every pair, ignoring what earlier passes checked.
	fresh?: boolean;
	// Compare this brain against others instead of against itself.
	against?: Comparison;
}) => Promise<{ text: string; wire: ConsolidationStepWire }>;

type InOrg = { brainId: string; orgId?: string };

// Why this brain cannot be checked against `other`, or null when it can. The caller has
// already opened both, so reading the other brain is settled before this is asked. The
// same organization is required because the other brain's pages go to the model under
// this brain's organization's entitlement and spend, and are quoted in its queue.
export function againstRefusal(home: InOrg, other: InOrg): string | null {
	if (home.brainId === other.brainId) {
		return 'A brain is not compared against itself: leave `against` out to check it on its own.';
	}
	if (!home.orgId || home.orgId !== other.orgId) {
		return 'Two brains can be compared only when they belong to the same organization.';
	}
	return null;
}

// The handles `against: "all"` covers for a brain: the brains the caller can open that it
// may be compared against, in a stable order. Or why there is nothing to run.
export function brainsToCompare(
	home: InOrg,
	reachable: readonly { brain_id: string; org_id: string; id: string }[] | undefined
): { handles: string[] } | { refusal: string } {
	const handles = (reachable ?? [])
		.filter((b) => againstRefusal(home, { brainId: b.brain_id, orgId: b.org_id }) === null)
		.sort((a, b) => (a.brain_id < b.brain_id ? -1 : a.brain_id > b.brain_id ? 1 : 0))
		.map((b) => b.id);
	if (!handles.length) {
		return {
			refusal:
				'There is no other brain in this organization that you can open, so there is nothing to compare against.'
		};
	}
	if (handles.length > MAX_COMPARED_BRAINS) {
		return {
			refusal: `You can open ${handles.length} other brains in this organization, and one pass compares against at most ${MAX_COMPARED_BRAINS}. Name one brain in \`against\` instead.`
		};
	}
	return { handles };
}

const quoted = (names: readonly string[]) => names.map((n) => `"${n}"`).join(', ');

// What a `review_brain` call compares its brain against, from what the caller passed as
// `against`. `open` resolves a handle to a brain the caller can read, and throws when it
// cannot. A named brain that does not open is the caller's error. Under "all", a brain
// that does not open is left out and reported in `unopened`, since one unreachable brain
// would otherwise block the pass for good.
export async function resolveComparison(
	check: ReviewCheck,
	home: InOrg,
	against: string,
	deps: {
		listBrains?: () => Promise<readonly { brain_id: string; org_id: string; id: string }[]>;
		open: (handle: string) => Promise<ComparedBrain & { orgId?: string }>;
	}
): Promise<{ comparison: Comparison; unopened: string[] } | { refusal: string }> {
	if (check !== 'contradictions') return { refusal: AGAINST_OTHER_CHECK };
	if (!againstIs(against, AGAINST_ALL)) {
		const other = await deps.open(against);
		const refusal = againstRefusal(home, other);
		return refusal ? { refusal } : { comparison: { all: false, brains: [other] }, unopened: [] };
	}
	const wanted = brainsToCompare(
		home,
		await deps.listBrains?.().catch((e) => degraded('compare_list_brains', e, undefined))
	);
	if ('refusal' in wanted) return wanted;
	const brains: ComparedBrain[] = [];
	const unopened: string[] = [];
	for (const handle of wanted.handles) {
		try {
			const other = await deps.open(handle);
			if (againstRefusal(home, other) === null) brains.push(other);
		} catch (e) {
			degraded('compare_open_brain', e);
			unopened.push(handle);
		}
	}
	if (!brains.length) {
		return {
			refusal: `None of the other brains could be opened (${quoted(unopened)}), so nothing was compared.`
		};
	}
	return { comparison: { all: true, brains }, unopened };
}

// What the reply adds about brains an "all" pass could not open.
export const unopenedNote = (unopened: readonly string[]) =>
	unopened.length ? ` Left out, could not be opened: ${quoted(unopened)}.` : '';

// What `validate` needs from the contradictions pass's row.
export interface ContradictionPass {
	status: PassStatus;
	finishedAt: number | null;
	pairsChecked: number;
	// Pairs the pass left alone because neither page changed since an earlier check.
	pairsUnchanged?: number;
	findings: number;
	// For a pass against other brains: every other brain, or one named brain.
	against?: 'all' | 'one';
}

// The pass kinds the consolidation pass saves under (ee/review/consolidation.ts): the
// brain's own pages, and the brain against other brains of its organization, under
// `consolidation:all` or `consolidation:<other brain id>`.
const CONTRADICTIONS_KIND = 'consolidation';
const CONTRADICTIONS_ALL_KIND = `${CONTRADICTIONS_KIND}:${AGAINST_ALL}`;

interface ContradictionRow {
	kind: string;
	status: PassStatus;
	finished_at: number | null;
	counters: string;
}

function contradictionPass(r: ContradictionRow | null): ContradictionPass | null {
	if (!r) return null;
	let counters: { pairsChecked?: number; pairsUnchanged?: number; findings?: number } = {};
	try {
		counters = JSON.parse(r.counters);
	} catch {
		// Unreadable counters read as zero.
	}
	return {
		status: r.status,
		finishedAt: r.finished_at,
		pairsChecked: counters.pairsChecked ?? 0,
		pairsUnchanged: counters.pairsUnchanged ?? 0,
		findings: counters.findings ?? 0,
		...(r.kind === CONTRADICTIONS_KIND
			? {}
			: { against: r.kind === CONTRADICTIONS_ALL_KIND ? 'all' : 'one' })
	};
}

const CONTRADICTION_COLUMNS = 'kind, status, finished_at, counters';

export const readContradictionPass = async (db: D1Database, brainId: string) =>
	contradictionPass(
		await db
			.prepare(
				`SELECT ${CONTRADICTION_COLUMNS} FROM brain_passes WHERE brain_id = ?1 AND kind = ?2`
			)
			.bind(brainId, CONTRADICTIONS_KIND)
			.first<ContradictionRow>()
	);

// The latest pass between this brain and others: its own against all or one brain, or
// another brain's pass against this one, whose pairs and findings it shares.
export const readContradictionPassAcross = async (db: D1Database, brainId: string) =>
	contradictionPass(
		await db
			.prepare(
				`SELECT ${CONTRADICTION_COLUMNS} FROM brain_passes
				 WHERE kind LIKE ?2 AND (brain_id = ?1 OR other_brain_id = ?1)
				 ORDER BY updated_at DESC LIMIT 1`
			)
			.bind(brainId, `${CONTRADICTIONS_KIND}:%`)
			.first<ContradictionRow>()
	);

// The line `validate` adds about the contradictions pass: only for brain admins, and only
// where the check can run, since anyone else could not act on it.
// `across` is the pass against the organization's other brains, run by `against: "all"`
// and by the organization's checks.
export function contradictionCoverage(
	viewer: Role,
	contradictionsAvailable: boolean,
	pass: ContradictionPass | null,
	across: ContradictionPass | null = null
): string {
	if (!contradictionsAvailable || !roleAtLeast(viewer, 'admin')) return '';
	const run = 'review_brain with check "contradictions"';
	const day = (p: ContradictionPass) =>
		p.finishedAt ? new Date(p.finishedAt).toISOString().slice(0, 10) : 'earlier';
	// What a finished pass covered: the pairs it checked and those it left unchanged.
	const over = (p: ContradictionPass) => {
		const unchanged = p.pairsUnchanged ?? 0;
		const left = unchanged ? `, ${unchanged} unchanged since an earlier check` : '';
		return `over ${p.pairsChecked + unchanged} page pair(s)${left}, ${p.findings} finding(s) raised`;
	};
	const scope =
		across?.against === 'one'
			? 'Against another brain of the organization'
			: "Against the organization's other brains";
	const other = !across
		? ''
		: across.status !== 'done'
			? ` ${scope}: in progress, ${across.pairsChecked} page pair(s) checked so far.`
			: ` ${scope}: last finished ${day(across)} ${over(across)}.`;
	if (!pass) {
		const own = across ? "not run on this brain's own pages yet" : 'not run on this brain yet';
		return `\n\nContradiction check: ${own}. ${run} has a model compare related pages (an enterprise feature that spends model credits).${other}`;
	}
	if (pass.status !== 'done') {
		return `\n\nContradiction check: in progress, ${pass.pairsChecked} page pair(s) checked so far. ${run} continues it.${other}`;
	}
	return `\n\nContradiction check: last finished ${day(pass)} ${over(pass)}. ${run} checks pages edited since, and only those.${other}`;
}
