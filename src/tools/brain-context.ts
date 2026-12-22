// What a tool call resolves to before it does anything: one brain, the caller's roles on
// it, and the store and index to reach it through. Every tool suite takes a BrainContext.

import type { D1Database } from '@cloudflare/workers-types';
import type { Octokit } from 'octokit';
import type { BrainLocator, WriteOutcome, CommitAuthor, BrainStore } from '../lib/brain-repo.ts';
import type { BrainConfig } from '../lib/brain-config.ts';
import type { BrainIndex, OpenIndex } from '../lib/brain-index.ts';
import type { TenantOpts, Role } from '../lib/orgs.ts';
import { ok } from './shared.ts';
import type { ConsolidationStep } from '../lib/review-checks.ts';

export interface BrainContext {
	// Where this brain's content lives, and the only way the content tools reach it.
	// See src/lib/brain-repo.ts.
	store: BrainStore;
	// The raw GitHub client, for operations that are GitHub as a platform rather than
	// a brain as storage: creating a repository, listing an installation's
	// repositories, checking a repo exists before connecting it. Optional because a
	// non-GitHub backend (the local runtime) has no such client; all of those operations
	// are org-scope tools, which refuse a connection without the org model. Anything a
	// brain's content needs goes on `store`.
	octokit?: Octokit;
	locator: BrainLocator;
	// The caller's role ON THIS BRAIN (viewer < editor < admin), resolved by
	// effectiveBrainRole from an explicit share or the brain's org visibility. Read
	// tools ignore it; write/configure/share tools gate on it.
	// The single-tenant paths (github identity, static) report 'owner'.
	role: Role;
	// The caller's role in this brain's ORG (viewer < editor < admin < owner).
	// Separate from `role` on purpose: org membership governs managing people and
	// adding/removing brains, brain access governs the content. The
	// member-management tools authorize roster changes on THIS one: gating them on
	// `role` would let someone who was merely shared a brain as admin edit the org
	// roster. Single-tenant paths report 'owner'.
	orgRole: Role | null;
	// The resolved org's id + the acting user's id, present only on the product-native
	// (authjs) path. The member-management tools need these to scope roster queries and
	// enforce self-guards; they're undefined on the single-tenant paths, which have no
	// org table row (those tools error with a clear "org accounts only" message).
	orgId?: string;
	actorUserId?: string;
	// Keys policy dismissals: the secret this auth mode already requires.
	policySecret?: string;
	// One step of the model consolidation pass, when the Worker wires the enterprise
	// feature in. Absent on a deployment with no model key.
	consolidate?: ConsolidationStep;
	// The brain's content-shape config — which paths are editable content,
	// immutable source, or the tool-maintained changelog. Read from .isomorphic.json
	// (or defaults). Every write-policy decision below reads from it.
	config: BrainConfig;
	// The acting human, for commit attribution. Undefined in static mode (no
	// signed-in user): writes are attributed to the App or the token's owner.
	author?: CommitAuthor;
	// Platform D1 + this brain's index key ("owner/repo"), for the content index
	// that backs the read tools (src/lib/brain-index.ts).
	db: D1Database;
	brainId: string;
	// This brain's content index, and the opener for another brain's (cross-brain
	// search). The only way a tool reaches the index: `db` is the platform database.
	index: BrainIndex;
	openIndex: OpenIndex;
	// Which brain this call resolved to (id + display label), so app tools can echo the
	// active brain to the nav switcher.
	activeBrain: { id: string; label: string };
}

// Resolves a call to its brain, enforcing the role it asks for.
export type GetContext = (opts?: TenantOpts) => Promise<BrainContext>;

// Shape a write response to match how the change actually landed:
//   - direct commit               → the normal "done" message
//   - PR, auto-merged immediately → "done" (it's already live on the branch)
//   - PR, auto-merge armed        → "proposed", will merge itself once checks pass
//   - PR, no auto-merge           → "proposed", needs a human to merge
// A PR reply says when the change joined the brain's already-open pull request.
// The single composer for every write's user-facing message, which is why the brain is
// named here rather than in eight call sites.
//
// WHY NAME IT AT ALL: a write takes an optional `brain` handle resolved by fuzzy match.
// Ambiguity is refused outright, so the dangerous case is not ambiguity but
// confident-and-wrong: a unique substring match on the wrong brain puts a real page in
// a real client's repository, and nothing in the response would have said so. Naming
// the brain the write LANDED in makes that mistake visible in the same turn instead of
// a week later. It is one short line on an operation that is both rare and hard to
// undo.
export function landed(ctx: BrainContext, outcome: WriteOutcome, done: string, proposed: string) {
	const where = `\n\nBrain: ${ctx.activeBrain.label || ctx.activeBrain.id}.`;
	if (!outcome.prUrl) return ok(`${done}${where}`);
	if (outcome.merged) return ok(`${done} (via PR ${outcome.prUrl})${where}`);
	const joined = outcome.appended
		? 'It joined the changes already waiting in the open pull request. '
		: '';
	const tail = outcome.autoMergeEnabled
		? `It will merge automatically once checks pass: ${outcome.prUrl}`
		: `Review and merge it here: ${outcome.prUrl}`;
	return ok(`${proposed} ${joined}${tail}${where}`);
}
