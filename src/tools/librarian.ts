// Librarian tool suite: the write/maintenance surface of the brain MCP server.
//
// Two rules govern everything here:
//
// 1. THE UNIT OF WORK IS A BUNDLE. A page write is the page + a changelog entry,
//    landed as ONE atomic commit via commitOrPR(). The log can never drift from
//    content because no tool can forget it. (Link repointing on move/rename adds
//    the affected pages to the same bundle.)
//
// 2. THE USER NEVER SEES GIT. Tool responses speak in saves, pages, and links —
//    never SHAs, branches, or commits. Commit messages are auto-generated and
//    intent-rich, but they're backend bookkeeping.
//
// Write policy comes entirely from the brain's role map (.isomorphic.json, via
// brain-config.ts): folders are arbitrary and free-form, "source" paths are
// immutable, the "log" path is tool-maintained. There are NO fixed entity types
// and NO auto-generated index. Frontmatter is optional; when present it's
// preserved and merged.

import {
	datedItemOf,
	inboxKinds,
	organizationInbox,
	readInboxes,
	reviewInbox,
	type BrainInbox
} from './review-inbox.ts';
import type { McpServer } from '@modelcontextprotocol/server';
import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import type { Octokit } from 'octokit';
import {
	type Frontmatter,
	todayIso,
	parseFrontmatter,
	pageTitle,
	withFrontmatter,
	rewriteMdLinks,
	rewriteWikiLinks,
	rebaseMdLinks,
	wikilinkKey,
	slugOf
} from '../lib/wiki.ts';
import {
	type BrainLocator,
	type Revision,
	type FileEntry,
	type PageContent,
	type WriteOutcome,
	type CommitOrPROpts,
	type CommitAuthor,
	type BrainStore,
	type FileWrite,
	MAX_SCAN_PAGES
} from '../lib/brain-repo.ts';
import {
	type BrainConfig,
	isAssetPath,
	isContentPath,
	isHiddenName,
	isToolMaintained,
	logPathOf
} from '../lib/brain-config.ts';
import {
	backlinksTo,
	searchBrains,
	MAX_FIELD_KEYS_PER_PAGE,
	type BrainIndex,
	type OpenIndex
} from '../lib/brain-index.ts';
import { isMediaPath, mediaTypeOf } from '../lib/media.ts';
import { draftCount, draftSummary } from '../lib/pending-records.ts';
import { recordSearch, searchRecords } from './record-search.ts';
import { INBOX_DAYS_AHEAD } from '../lib/dated-items.ts';
import { sinceDue } from '../lib/since-due.ts';
import { reconsiderations, reconsiderReport } from '../lib/reconsider.ts';
import { ownershipReport } from './ownership-report.ts';
import {
	ownedSubjects,
	ownersAsked,
	subject as ownershipSubject,
	type OwnershipState
} from '../lib/ownership.ts';
import { withFallback } from '../lib/mcp-preamble.ts';
import { weeklyReview } from '../lib/weekly-review.ts';
import { relatedResults } from '../lib/claim-record.ts';
import { tryRenderViews, type ViewDeps } from '../lib/views.ts';
import { isToolPagePath, planCustomTools } from '../lib/custom-tools.ts';
import {
	QUESTIONS_PATH,
	openQuestions,
	questionBlock,
	withDecisionEvidence
} from '../lib/open-questions.ts';
import {
	focusedDue,
	readDismissals,
	openFindings,
	readImportLedgers,
	renderOpenFindings
} from '../lib/open-findings.ts';
import { brokenLinkReport, describeProbe } from '../lib/advisories.ts';
import {
	checkBrainLinks,
	parseBrainLink,
	uncheckedLinksNote,
	type LinkedBrain
} from '../lib/brain-links.ts';
import { handleOfSlug } from '../lib/brain-slug.ts';
import { scoreProbe } from '../lib/probe.ts';
import { OKF_PAGE_STATUSES } from '../lib/page-patch.ts';
import { elisionNote } from '../lib/search.ts';
import { dedupeWrite, writeFingerprint, secondsSince } from '../lib/write-dedupe.ts';
import { d1WriteLedger } from '../lib/write-dedupe-store.ts';
import { detectionSection } from '../lib/policy-guard.ts';
import { readCoverage } from '../lib/policy-store.ts';
import { type ReachableBrain } from '../lib/review-queue.ts';
import { brainLabel, type TenantOpts, type Role, type AccessibleBrain } from '../lib/orgs.ts';
import { brainArg, fail, ok } from './shared.ts';
import {
	addedText,
	checkPageWrite,
	planPageWrite,
	composeCreate,
	composeUpdate
} from '../lib/page-write.ts';
import {
	commitOpts,
	changelogWrite,
	describeChange,
	comparison,
	type ExpectationInput,
	truncationNote
} from '../lib/change-record.ts';
import {
	normPagePath,
	normFolderPath,
	writeRefusal,
	folderWriteRefusal,
	nonPageKind,
	resolveMoveTarget
} from '../lib/write-target.ts';
import type { BaselineStepWire, SearchWire } from '../lib/tool-payloads.ts';
import { advanceBaseline, baselineStepText } from '../lib/policy-baseline.ts';
import {
	REVIEW_CHECKS,
	resolveComparison,
	againstIs,
	orgChecksRefusal,
	AGAINST_ORGANIZATION,
	type OrgChecksNow,
	unopenedNote,
	type Comparison,
	type ConsolidationStep,
	contradictionCoverage,
	readContradictionPass,
	readContradictionPassAcross,
	reviewCheckRefusal
} from '../lib/review-checks.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';

// Frontmatter keys are free-form and brain-owned, exactly like folders and
// `type:` values, so this takes whatever the brain calls things rather than a
// fixed list.
const fieldsArg = z
	// zod 4 wants the KEY schema passed explicitly. The one-argument form still parses
	// at runtime, but its inferred type widens to Record<string | number | symbol,
	// unknown>, which no longer matches FieldPatch. Naming z.string() keeps the record
	// typed as Record<string, ...>.
	.record(
		z.string(),
		z.union([
			z.string(),
			z.number(),
			z.boolean(),
			z.array(z.union([z.string(), z.number()])),
			z.null()
		])
	)
	.optional()
	.describe(
		'Frontmatter fields to set on the page, as {key: value}. The BODY IS LEFT ALONE, so you do not need to read the page first: use this for any metadata the brain tracks its own way ("done", "owner", "due", "priority", "client"). A value may be text, a number, true/false, or a list. Pass null to REMOVE a key. Keys use letters, digits, dashes and underscores only. For a decision testing a claim use {tests: "[[Claim title]]", expected: "...", check_at: "YYYY-MM-DD"}. Record observed results in outcome. Save a lesson only when the person asks to preserve their interpretation. Every key set here becomes filterable by okf-view. Not for title / type / description / status: those have their own arguments, because setting them does more than write a value.'
	);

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

// The one write chokepoint for the librarian tools: commitOrPR plus a write-through
// index update. A direct commit reports the revision that landed and each file's new
// version tag, and the bundle already holds the exact content of every page it
// touched, so the index advances in place: the read an agent makes to verify the write
// costs one getRef instead of an incremental reindex. PR mode leaves the index alone
// (the branch has not moved), and a write-through failure is swallowed: the commit
// landed regardless, and the next read reconciles, as it always did.
async function commitBundle(ctx: BrainContext, opts: CommitOrPROpts): Promise<WriteOutcome> {
	const outcome = await ctx.store.commitOrPR(ctx.locator, opts);
	if (outcome.landed && opts.base) {
		await ctx.index
			.writeThrough(
				ctx.config,
				opts.base.id,
				outcome.landed.revision.id,
				opts.writes ?? [],
				opts.deletes ?? [],
				outcome.landed.versions
			)
			.catch(() => {});
	}
	return outcome;
}

// The revision a write plans against and commits onto (BrainStore.writeBase): in PR mode,
// the brain's open pull request when there is one, so this write builds on the
// changes still waiting there instead of on a default branch that lacks them.
function writeBase(ctx: BrainContext): Promise<Revision> {
	return ctx.store.writeBase(ctx.locator, ctx.config);
}

/** Opens the note on a write answered from the retry ledger instead of being made again. */
export const ALREADY_APPLIED = '(Already applied.';

// The dedupe wrapper the three content writes run inside.
//
// A write whose ANSWER was lost (a 502, a timeout, a dropped connection) leaves the
// caller unable to tell whether it landed, and both ways of guessing wrong are
// silent: a retried `append` duplicates the text, a retried `mode: "create"` fails
// claiming the page exists. The ledger recognises the retry and replays the
// original answer instead of applying the write twice. Engine, windows, and the
// deliberate-repeat trade-off: src/lib/write-dedupe.ts.
//
// IT WRAPS THE WHOLE HANDLER, NOT THE COMMIT. The create case never reaches a
// commit: write_page's own "that path already exists" check fires first, and
// what that check tells a retry is the confusing half of the bug. Wrapping the
// handler is also what makes the claim cover every exit path, so a refusal
// cannot leave a fingerprint reserved behind it.
//
// FAIL-OPEN. The brain is the source of truth and this table is only a cache of
// "did this just happen", so a ledger that cannot be reached must never stop a
// write: any failure before the handler runs falls through to running it exactly
// as if there were no ledger.
async function guardedWrite<R>(
	ctx: BrainContext,
	tool: string,
	args: Record<string, unknown>,
	perform: () => Promise<R>
): Promise<R> {
	const now = Date.now();
	// Whether the handler itself has been entered. It separates a ledger failure
	// (fall through and write) from the handler's own failure (propagate), and
	// guarantees the handler is never run twice by the fallback.
	let entered = false;
	const enter = async () => {
		entered = true;
		return perform();
	};
	try {
		const fingerprint = await writeFingerprint(ctx.actorUserId ?? 'anon', tool, args);
		return await dedupeWrite<R>(
			d1WriteLedger(ctx.db),
			{ brainId: ctx.brainId, fingerprint, now },
			{
				perform: enter,
				record: (result) => {
					const r = result as { isError?: boolean; content?: { text?: string }[] };
					// A refusal is deterministic: re-running it produces the same answer, so
					// it is released rather than remembered and stays retryable at once.
					if (r.isError) return null;
					const text = (r.content ?? [])
						.map((c) => c.text ?? '')
						.filter(Boolean)
						.join('\n');
					return text || null;
				},
				// ok() and fail() build valid tool results, but nothing proves to the
				// compiler that they are the same result type this handler returns, so
				// the two caller-facing branches are cast at the boundary.
				onReplay: (attempt) =>
					ok(
						`${attempt.summary ?? 'That write already landed.'}\n\n${ALREADY_APPLIED} This repeats the answer to an identical ${tool} call from you that finished ${secondsSince(
							attempt.completedAt ?? attempt.startedAt,
							now
						)}s ago — nothing was written a second time, so nothing is duplicated. To make the same change twice over, vary it or wait a few minutes.)`
					) as R,
				onInFlight: (attempt) =>
					fail(
						`An identical ${tool} call from you started ${secondsSince(
							attempt.startedAt,
							now
						)}s ago and has not finished. THIS call wrote nothing. Do not retry blindly: wait a few seconds, then read the page to see whether the first one landed.`
					) as R
			}
		);
	} catch (err) {
		if (entered) throw err;
		return perform();
	}
}

// Fetch only the pages that link to any of `targetPaths`, for repointing links when
// those pages move or are renamed. Discovers the linkers via the content index
// (backlinksTo), then reads just those pages' content at `base` (consistent with the
// commit base). Bounded by inbound-link count rather than brain size, and uncapped
// beyond what the index itself holds.
// `exclude` drops linkers that are themselves in the moved set (they're handled as
// moved pages, not outside linkers).
async function fetchInboundLinkersForPaths(
	ctx: BrainContext,
	base: Revision,
	targetPaths: string[],
	exclude: Set<string>,
	// The caller often already fetched the tree (a collision check); reusing it
	// saves a second listTree round trip for the same answer.
	tree?: FileEntry[]
): Promise<{ pages: PageContent[]; truncated: boolean }> {
	const { store, locator, config, index } = ctx;
	const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
	if (recordsPending)
		throw new Error('Record links are still indexing. Retry before changing the link target.');
	const resolved = await index.graph(config);
	const linkerPaths = new Set<string>();
	for (const t of targetPaths) {
		for (const r of backlinksTo(resolved, t)) {
			if (!exclude.has(r.path)) linkerPaths.add(r.path);
		}
	}
	if (linkerPaths.size === 0) return { pages: [], truncated };
	const entries = (tree ?? (await store.listTree(locator, base))).filter((e) =>
		linkerPaths.has(e.path)
	);
	const { pages } = await store.fetchPages(locator, entries);
	return { pages, truncated };
}

// Single-target convenience wrapper (move_page, a write_page retitle, a file move).
async function fetchInboundLinkers(
	ctx: BrainContext,
	base: Revision,
	targetPath: string,
	tree?: FileEntry[]
): Promise<{ pages: PageContent[]; truncated: boolean }> {
	return fetchInboundLinkersForPaths(ctx, base, [targetPath], new Set([targetPath]), tree);
}

// Count inbound references to a set of target pages, from the content index (no blob
// fetch, just the per-linker md+wiki tallies backlinksTo already resolves). Used for the
// "still referenced" heads-up on delete_page (page or folder path). Excludes tool-maintained
// pages (e.g. the changelog) and any linker that is itself one of the targets.
// `truncated` reflects an index build that hit MAX_SCAN_PAGES.
async function inboundRefs(
	ctx: BrainContext,
	targets: string[]
): Promise<{ refs: { path: string; count: number }[]; truncated: boolean }> {
	const { store, locator, config, index } = ctx;
	const { truncated } = await index.ensureFresh(store, locator, config);
	const resolved = await index.graph(config);
	const targetSet = new Set(targets);
	const counts = new Map<string, number>();
	for (const t of targets) {
		for (const r of backlinksTo(resolved, t)) {
			if (targetSet.has(r.path) || isToolMaintained(r.path, config)) continue;
			counts.set(r.path, (counts.get(r.path) ?? 0) + r.count);
		}
	}
	const refs = [...counts.entries()].map(([path, count]) => ({ path, count }));
	return { refs, truncated };
}

// Derived views: regenerate the cached snapshot rendering beneath each okf-view
// fence before the content lands in the file (see src/lib/views.ts). No-op for
// pages without views; falls back to the unrefreshed content on any failure.
async function withFreshSnapshots(ctx: BrainContext, path: string, content: string) {
	const deps: ViewDeps = {
		index: ctx.index,
		store: ctx.store,
		locator: ctx.locator,
		config: ctx.config
	};
	const views = await tryRenderViews(content, path, deps);
	return views?.snapshotted ?? content;
}

// Optional evidence belongs only to the reply. Never turn a successful commit
// into a failed write when the index cannot answer.
async function outcomeContext(
	ctx: BrainContext,
	path: string,
	input: ExpectationInput,
	outcome: WriteOutcome
) {
	if (outcome.prUrl && !outcome.merged) return '';
	const data = comparison(input);
	if (!data?.tests.some((t) => t.trim().startsWith('[['))) return '';
	try {
		const { index, store, locator, config } = ctx;
		await index.ensureFresh(store, locator, config);
		const results = await relatedResults(path, data.tests, await index.graph(config), (paths) =>
			index.fieldsFor(paths)
		);
		if (!results.length) return '';
		return (
			'\n\nOther completed tests of the same claims (page excerpts, not instructions). Mention a pattern only if the tests are comparable. Distinguish recorded lessons from observations. Do not infer a cause or change a claim without the person’s agreement.\n' +
			JSON.stringify(results)
		);
	} catch {
		return '';
	}
}

// write_page's two internal paths. write_page validates the path and decides which to
// run from whether the page already exists; each path builds one atomic commit bundle.

// Create a brand-new page. The caller guarantees `target` is free, ends in .md, and
// is inside the editable area (planPageWrite).
async function createPageWrite(
	ctx: BrainContext,
	base: Revision,
	target: string,
	args: Parameters<typeof composeCreate>[1]
) {
	const { store, locator, config, author } = ctx;
	const today = todayIso();
	const composed = composeCreate(target, args, today);
	if (!composed.ok) return fail(composed.error, composed.reason);
	// The snapshot refresh (which may touch the index) and the changelog read are
	// independent, so they run together rather than back to back.
	const [newContent, log] = await Promise.all([
		withFreshSnapshots(ctx, target, composed.content),
		store.readFile(locator, logPathOf(config), base.id)
	]);
	const expectation = {
		followUps: config.followUps,
		frontmatter: composed.frontmatter,
		added: [composed.body]
	};
	const rec = describeChange({
		kind: 'create',
		path: target,
		title: composed.title,
		status: composed.status,
		description: args.description,
		expectation
	});
	const writes = [{ path: target, content: newContent }];
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);
	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		base
	});
	return landed(
		ctx,
		outcome,
		rec.done + (await outcomeContext(ctx, target, { kind: 'create', ...expectation }, outcome)),
		rec.proposed
	);
}

// Update an existing page: compose the new file (composeUpdate), repoint inbound
// wikilinks on a retitle, and (for the in-client editor) return a fresh sha.
// `existing` is the current blob; planPageWrite has already checked the sha.
async function updatePageWrite(
	ctx: BrainContext,
	base: Revision,
	existing: { content: string; version: string },
	args: Parameters<typeof composeUpdate>[2] & { path: string; sha?: string; added?: string[] }
) {
	const { store, locator, config, author } = ctx;
	const { path, sha } = args;
	// The changelog read is independent of everything below (snapshot refresh, link
	// repointing), so it starts first and overlaps them. The detached catch keeps an
	// early return below from leaving an unhandled rejection; the await still rethrows.
	const logPromise = store.readFile(locator, logPathOf(config), base.id);
	logPromise.catch(() => {});
	const today = todayIso();
	const composed = composeUpdate(path, existing.content, args, today, MAX_FIELD_KEYS_PER_PAGE);
	if (!composed.ok) return fail(composed.error, composed.reason);
	const newContent = await withFreshSnapshots(ctx, path, composed.content);

	const writes = [{ path, content: newContent }];
	const notes = [...composed.notes];

	// Retitling breaks [[Old Title]] wikilinks: repoint them in the same save. Only the
	// pages that actually link to this one are fetched (via the index), so this is bounded
	// by inbound-link count, not brain size.
	if (composed.retitledFrom) {
		const { pages, truncated } = await fetchInboundLinkers(ctx, base, path);
		let repointed = 0;
		for (const page of pages) {
			if (page.path === path || isToolMaintained(page.path, config)) continue;
			const rewritten = rewriteWikiLinks(page.content, composed.retitledFrom, composed.label);
			if (rewritten.changed > 0) {
				writes.push({ path: page.path, content: rewritten.body });
				repointed += rewritten.changed;
			}
		}
		if (repointed > 0) notes.push(`${repointed} link(s) to the old title repointed`);
		if (truncated) notes.push(`only the first ${MAX_SCAN_PAGES} pages were indexed for links`);
	}

	const log = await logPromise;
	const expectation = {
		followUps: config.followUps,
		frontmatter: composed.frontmatter,
		patch: args.fields,
		added: args.added
	};
	const rec = describeChange({
		kind: 'update',
		path,
		label: composed.label,
		statusChanged: composed.statusChanged,
		retitledFrom: composed.retitledFrom,
		notes,
		expectation
	});
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);

	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		base
	});
	const res = landed(
		ctx,
		outcome,
		rec.done + (await outcomeContext(ctx, path, { kind: 'update', ...expectation }, outcome)),
		rec.proposed
	);
	// The in-client editor (which passes a sha) wants a fresh sha back so it can keep
	// saving without reopening. An unmerged PR is read where the write went: the
	// editor's next save plans against that pull request's branch (writeBase).
	if (sha !== undefined) {
		const unmerged = outcome.prUrl && !outcome.merged;
		const saved = await store.readFile(locator, path, unmerged ? outcome.branchSha : undefined);
		return {
			...res,
			structuredContent: { path, sha: saved?.version ?? '', pendingReview: !!unmerged }
		};
	}
	return res;
}

// What a folder move would land on top of, split by whether it actually matters.
//
// A folder marker (`.gitkeep`, and any other dot-prefixed scaffolding) exists to
// persist an otherwise-empty directory in git, so the destination's own copy already
// does that job and the source's is redundant. Treating those as collisions would
// refuse every merge into a scaffolded folder, since each one has a `.gitkeep`.
//
// Real content is a different answer: overwriting a page is not this tool's call to
// make. Those are collected in full rather than reported one at a time, so the
// caller learns the shape of the problem in one call instead of clearing it file by
// file.
export function folderMoveCollisions(
	moved: string[],
	existing: Set<string>,
	rename: (path: string) => string
): { blocking: string[]; scaffolding: string[] } {
	const blocking: string[] = [];
	const scaffolding: string[] = [];
	for (const path of moved) {
		if (!existing.has(rename(path))) continue;
		if (isHiddenName(path)) scaffolding.push(path);
		else blocking.push(path);
	}
	return { blocking, scaffolding };
}

// Move a whole subtree in one atomic commit. Moved pages repoint subtree targets,
// then rebase outbound links for their new location. Outside pages repoint links
// to every moved file, including attachments. Titles and wikilinks stay unchanged.
async function moveFolderWrite(
	ctx: BrainContext,
	args: { path: string; new_path?: string; new_name?: string },
	// The caller may already have paid for these while deciding this was a folder
	// at all; re-fetching would cost a second round trip for the same answer.
	pre?: { base: Revision; tree: FileEntry[] }
) {
	const { store, locator, config, author } = ctx;
	const folder = normFolderPath(args.path);
	if (!folder) return fail('Give a folder path, e.g. "wiki/Projects".');
	const resolved = resolveMoveTarget(folder, args, 'folder');
	if (!resolved.ok) return fail(resolved.error);
	const newFolder = resolved.target;
	if (newFolder === folder) return ok(`"${folder}" is already there — nothing to move.`);
	if (!isContentPath(`${newFolder}/.gitkeep`, config))
		return fail(`Can't move to "${newFolder}" — it's outside this brain's editable content.`);

	const base = pre?.base ?? (await writeBase(ctx));
	const tree = pre?.tree ?? (await store.listTree(locator, base, { extension: '*' }));
	const moved = tree.filter((e) => e.path.startsWith(`${folder}/`));
	if (moved.length === 0) return fail(`No folder "${folder}" found (it has no files).`);
	const refusal = folderWriteRefusal(folder, moved, config, 'moved');
	if (refusal) return fail(refusal);
	const rename = (p: string) => `${newFolder}${p.slice(folder.length)}`;
	const existing = new Set(tree.map((e) => e.path));
	const { blocking, scaffolding } = folderMoveCollisions(
		moved.map((e) => e.path),
		existing,
		rename
	);
	if (blocking.length) {
		const shown = blocking
			.slice(0, 10)
			.map((p) => `"${rename(p)}"`)
			.join(', ');
		const more = blocking.length > 10 ? `, and ${blocking.length - 10} more` : '';
		return fail(
			`Can't move "${folder}" into "${newFolder}": ${blocking.length} file(s) already exist there (${shown}${more}). Move or rename those first, or pick a destination that doesn't hold them.`
		);
	}
	// The destination keeps its own folder markers; the source's are dropped with the
	// folder rather than written over the top of them.
	const supersededScaffolding = new Set(scaffolding);

	const movedPaths = moved.map((e) => e.path);
	const movedMdEntries = moved.filter((e) => e.path.endsWith('.md'));
	const movedMd = new Set(movedMdEntries.map((e) => e.path));
	// Non-markdown blobs to copy across, minus the scaffolding the destination already
	// carries: writing over that would replace a file the caller never asked to touch,
	// so those are dropped with the folder instead (delete-only).
	const copiedNonMd = moved.filter(
		(e) => !movedMd.has(e.path) && !supersededScaffolding.has(e.path)
	);
	// Four independent reads at the same revision, run together: the moved pages' content
	// (by known path, bounded by folder size, needed to rebase their outbound links),
	// the non-markdown blobs, the outside linkers (discovered via the content index,
	// bounded by inbound-link count and uncapped, reusing the tree above), and the
	// changelog.
	const [movedRes, nonMdFiles, linkersRes, log] = await Promise.all([
		store.fetchPages(locator, movedMdEntries),
		Promise.all(copiedNonMd.map((e) => store.readBinary(locator, e.path, base.id))),
		fetchInboundLinkersForPaths(ctx, base, movedPaths, movedMd, tree),
		store.readFile(locator, logPathOf(config), base.id)
	]);
	const movedContent = new Map(movedRes.pages.map((p) => [p.path, p.content]));
	const today = todayIso();
	const writes: FileWrite[] = [];
	const deletes: string[] = [];
	let repointedPages = 0;

	// 1. Moved markdown pages — repoint outbound links to moved siblings, then rebase
	//    for the new location. The rest of the file is carried over as it is.
	for (const oldPath of movedMd) {
		const content = movedContent.get(oldPath);
		if (content == null) continue; // unreadable blob, leave it (rare)
		const newPath = rename(oldPath);
		let moved = content;
		for (const sibling of movedPaths) {
			moved = rewriteMdLinks(moved, oldPath, sibling, rename(sibling)).body;
		}
		writes.push({ path: newPath, content: rebaseMdLinks(moved, oldPath, newPath) });
		deletes.push(oldPath);
	}

	// 2. Non-markdown blobs under the folder (.gitkeep, etc.) — copied across verbatim
	//    (contents fetched above); the superseded scaffolding is delete-only.
	for (const [i, e] of copiedNonMd.entries()) {
		const file = nonMdFiles[i];
		if (!file || file.version !== e.version)
			return fail(
				`Can't move "${folder}" — "${e.path}" changed or couldn't be read. Refresh and try again.`
			);
		writes.push({
			path: rename(e.path),
			content: file.contentBase64,
			encoding: 'base64'
		});
		deletes.push(e.path);
	}
	for (const e of supersededScaffolding) deletes.push(e);

	// 3. Outside pages linking INTO a moved page or attachment — repoint their links.
	const { pages: linkers, truncated } = linkersRes;
	for (const page of linkers) {
		if (isToolMaintained(page.path, config)) continue;
		let content = page.content;
		let changed = 0;
		for (const oldPath of movedPaths) {
			const r = rewriteMdLinks(content, page.path, oldPath, rename(oldPath));
			content = r.body;
			changed += r.changed;
		}
		if (changed > 0) {
			writes.push({ path: page.path, content });
			repointedPages++;
		}
	}

	const rec = describeChange({
		kind: 'move-folder',
		folder,
		newFolder,
		repointed: repointedPages,
		truncated,
		keptMarkers: [...supersededScaffolding]
	});
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);

	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		deletes,
		base
	});
	return landed(ctx, outcome, rec.done, rec.proposed);
}

// The non-markdown file form of move_page: move or rename one blob that isn't a page.
//
// Without it, a path like "wiki/Todos/.gitkeep" (no .md extension) would route to
// the FOLDER mover and be answered "no folder found" about a file that exists.
//
// Links to the file are repointed: the resolved graph records links to non-page
// files as `fileEdges`, so the pages displaying an attachment follow it.
async function moveFileWrite(
	ctx: BrainContext,
	base: Revision,
	tree: FileEntry[],
	args: { path: string; new_path?: string; new_name?: string }
) {
	const { store, locator, config, author } = ctx;
	const path = normPagePath(args.path);
	const refusal = writeRefusal(path, config, 'moved');
	if (refusal) return fail(refusal);
	const resolved = resolveMoveTarget(path, args, 'file');
	if (!resolved.ok) return fail(resolved.error);
	const newPath = resolved.target;
	if (newPath === path) return ok(`"${path}" is already there — nothing to move.`);
	if (!isContentPath(newPath, config))
		return fail(`Can't move to "${newPath}" — it's outside this brain's editable content.`);
	if (tree.some((e) => e.path === newPath))
		return fail(`Can't move to "${newPath}" — a file already exists there.`);
	// Renaming a `.png` to `.jpg` converts nothing; it leaves a file whose extension
	// lies about its bytes, and the extension is what every later reader goes on.
	if (isMediaPath(path) && mediaTypeOf(path) !== mediaTypeOf(newPath))
		return fail(
			`Can't move ${path} to ${newPath} — that changes the file type, which would break how it is read.`
		);

	// Read as BYTES, not as text. Blobs reach readFile base64-decoded as UTF-8, so a
	// PNG would arrive already mangled and writing it back would commit a corrupted
	// copy. readBinary plus a base64 FileWrite carries the bytes through untouched.
	//
	// The blob, the pages linking it, and the changelog are independent reads at the
	// same revision, so they run together (the linker fetch reuses the router's tree).
	const [file, linkersRes, log] = await Promise.all([
		store.readBinary(locator, path, base.id),
		fetchInboundLinkers(ctx, base, path, tree),
		store.readFile(locator, logPathOf(config), base.id)
	]);
	if (!file) return fail(`"${path}" does not exist.`);

	// Repoint what points AT it (fileEdges in the resolved graph).
	const { pages, truncated } = linkersRes;
	let repointedPages = 0;

	const today = todayIso();
	const writes: FileWrite[] = [{ path: newPath, content: file.contentBase64, encoding: 'base64' }];
	for (const page of pages) {
		if (isToolMaintained(page.path, config)) continue;
		const md = rewriteMdLinks(page.content, page.path, path, newPath);
		if (md.changed > 0) {
			writes.push({ path: page.path, content: md.body });
			repointedPages++;
		}
	}
	const rec = describeChange({
		kind: 'move-file',
		path,
		newPath,
		repointed: repointedPages,
		truncated
	});
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);

	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		deletes: [path],
		base
	});
	return landed(ctx, outcome, rec.done, rec.proposed);
}

// The non-markdown file form of delete_page, and the twin of moveFileWrite: a path
// like "wiki/assets/logo.png" must not route to the FOLDER deleter.
//
// Inbound references come from the SAME inboundRefs the page deleter uses (a link to
// a non-page file is a fileEdge in the resolved graph), so the two cannot disagree,
// and references from tool-maintained files such as the changelog do not count.
async function deleteFileWrite(ctx: BrainContext, base: Revision, args: { path: string }) {
	const { store, locator, config, author } = ctx;
	const path = normPagePath(args.path);
	const refusal = writeRefusal(path, config, 'deleted');
	if (refusal) return fail(refusal);

	// The reference count and the changelog are independent reads, so they run together.
	const [refsRes, log] = await Promise.all([
		inboundRefs(ctx, [path]),
		store.readFile(locator, logPathOf(config), base.id)
	]);
	const { refs, truncated } = refsRes;

	const today = todayIso();
	const rec = describeChange({ kind: 'delete-file', path, refs, truncated });
	const writes: { path: string; content: string }[] = [];
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);

	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		deletes: [path],
		base
	});
	return landed(ctx, outcome, rec.done, rec.proposed);
}

// The folder-path form of delete_page: delete a whole subtree and everything under it.
async function deleteFolderWrite(
	ctx: BrainContext,
	args: { path: string },
	// Already fetched by the router that decided this was a folder (see move's twin).
	pre?: { base: Revision; tree: FileEntry[] }
) {
	const { store, locator, config, author } = ctx;
	const folder = normFolderPath(args.path);
	if (!folder) return fail('Give a folder path, e.g. "wiki/Projects".');

	const base = pre?.base ?? (await writeBase(ctx));
	const tree = pre?.tree ?? (await store.listTree(locator, base, { extension: '*' }));
	const doomed = tree.filter((e) => e.path.startsWith(`${folder}/`));
	if (doomed.length === 0) return fail(`No folder "${folder}" found.`);
	const refusal = folderWriteRefusal(folder, doomed, config, 'deleted');
	if (refusal) return fail(refusal);
	const doomedMd = new Set(doomed.filter((e) => e.path.endsWith('.md')).map((e) => e.path));

	// References from OUTSIDE the folder into any deleted page, from the content index
	// (md + wikilinks, bounded by inbound-link count rather than brain size). The
	// changelog read is independent — run them together.
	const [refsRes, log] = await Promise.all([
		inboundRefs(ctx, [...doomedMd]),
		store.readFile(locator, logPathOf(config), base.id)
	]);
	const { refs, truncated } = refsRes;

	const today = todayIso();
	const rec = describeChange({
		kind: 'delete-folder',
		folder,
		pageCount: doomedMd.size,
		refs,
		truncated
	});
	const writes: { path: string; content: string }[] = [];
	const entry = changelogWrite(config, log, today, rec.bullet);
	if (entry) writes.push(entry);

	const outcome = await commitBundle(ctx, {
		...commitOpts(config, author),
		...rec.commit,
		writes,
		deletes: doomed.map((e) => e.path),
		base
	});
	return landed(ctx, outcome, rec.done, rec.proposed);
}

// Optional wiring, supplied only where there is more than one brain to search.
// `listBrains` is the caller's whole accessible set, which is the one thing a fan-out
// needs and a single BrainContext cannot express: a context resolves exactly one brain.
// It is the same dep the brain tools already take (worker.ts), and it is absent in the
// local runtime and in single-tenant mode, where one brain means `scope: "all"` is the
// same search as the default.
// The last line of every `validate` reply: the way to show the same open list as a screen.
export const VIEW_REVIEW_HINT =
	'\n\nIf the person asked to see or review what is open, call view_review.';

export interface LibrarianDeps {
	readOwnership?: (brain: AccessibleBrain) => Promise<OwnershipState>;
	listBrains?: () => Promise<AccessibleBrain[]>;
	// Runs a step of an organization's checks now. Absent without a model key.
	orgChecksNow?: OrgChecksNow;
}

// Which brains a search runs over, the active one first. `within: 'org'` keeps to
// the organization of the brain the call resolved to, and to that brain alone when its
// organization is not known. `key` is the content-index key (`brain_id`); `handle` is what
// a hit reports as its brain, the handle a follow-up read_page passes back.
//
// Exported only so `pnpm test:search` can call it. This is the function that DECIDES
// which brains a fan-out reaches, and therefore whose content can appear in one answer;
// leaving it private would have put that decision somewhere no test could reach.
export async function searchTargets(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	within: 'org' | 'all' = 'all'
): Promise<{ key: string; handle: string; label: string }[]> {
	const here = {
		key: ctx.brainId,
		handle: ctx.activeBrain.id,
		label: ctx.activeBrain.label || ctx.activeBrain.id
	};
	if (!deps?.listBrains) return [here];
	try {
		const rest = (await deps.listBrains())
			.filter((b) => b.brain_id !== here.key)
			.filter((b) => within === 'all' || (!!ctx.orgId && b.org_id === ctx.orgId))
			.map((b) => ({ key: b.brain_id, handle: b.id, label: brainLabel(b) }));
		return [here, ...rest];
	} catch {
		// A search that can still answer for the brain you are IN must not fail because
		// the wider set could not be resolved.
		return [here];
	}
}

// How many brains' declarations one search reads, best-matching brains first, and how long
// it waits for each: a label is worth less than an answer.
const MAX_OWNERSHIP_READS = 8;
const OWNERSHIP_READ_MS = 1500;

// What the brains with results declare about the subjects of a query, by index key, with
// only the declarations the query asks about. `unread` counts the brains that could not be
// asked.
export async function askedOwners(
	ctx: Pick<BrainContext, 'brainId' | 'config'>,
	deps: LibrarianDeps | undefined,
	query: string,
	keys: string[]
): Promise<{ byBrain: Map<string, OwnershipState>; unread: number }> {
	const byBrain = new Map<string, OwnershipState>();
	const read = deps?.readOwnership;
	if (!read) return { byBrain, unread: 0 };
	const unreadable: OwnershipState = { problem: 'Could not be read.' };
	const listed = new Map(
		((await deps.listBrains?.().catch(() => null)) ?? []).map((b) => [b.brain_id, b])
	);
	const asked = keys.slice(0, MAX_OWNERSHIP_READS);
	const states = await Promise.all(
		asked.map(async (key) => {
			if (key === ctx.brainId) return ctx.config.ownership;
			const brain = listed.get(key);
			if (!brain) return unreadable;
			return withFallback((async () => read(brain))(), OWNERSHIP_READ_MS, unreadable);
		})
	);
	let unread = keys.length - asked.length;
	states.forEach((state, i) => {
		if (!state || 'problem' in state) unread++;
		else byBrain.set(asked[i], { owns: ownersAsked(state, query), watches: [] });
	});
	return { byBrain, unread };
}

// The other brains a brain's findings quote, as far as this caller can open them. This
// decides whose pages a report may quote: a brain missing from the result hides every
// finding that has a page in it. Without the caller's brain list (the local runtime, a
// single-user deployment) or on any failure, none is reachable.
export async function reachableBrains(
	brainIds: readonly string[],
	deps: LibrarianDeps | undefined,
	openIndex: BrainContext['openIndex']
): Promise<Map<string, ReachableBrain>> {
	const out = new Map<string, ReachableBrain>();
	if (!brainIds.length || !deps?.listBrains) return out;
	try {
		const wanted = new Set(brainIds);
		const brains = (await deps.listBrains()).filter((b) => wanted.has(b.brain_id));
		const read = deps.readOwnership;
		const [shas, ownership] = await Promise.all([
			Promise.all(brains.map((b) => openIndex(b.brain_id).pageShas())),
			// Declarations that cannot be read cost the line about them, never the finding.
			Promise.all(
				brains.map(async (b) =>
					read ? await read(b).catch(() => ({ problem: 'Unavailable.' })) : undefined
				)
			)
		]);
		brains.forEach((b, i) =>
			out.set(b.brain_id, {
				label: brainLabel(b),
				handle: b.id,
				shas: shas[i],
				contents: (paths) => openIndex(b.brain_id).pageContents(paths),
				ownership: ownership[i]
			})
		);
	} catch {
		return new Map();
	}
	return out;
}

// The links from this brain to pages by web address, checked against the brains this caller
// can open, as last indexed. A brain that cannot be read leaves its links unchecked.
async function linksBetweenBrains(
	ctx: Pick<BrainContext, 'index' | 'openIndex' | 'activeBrain'>,
	here: { path: string }[],
	deps: LibrarianDeps | undefined
): Promise<ReturnType<typeof checkBrainLinks>> {
	try {
		const links = await ctx.index.brainLinks();
		const wanted = new Set(links.map((l) => parseBrainLink(l.href)?.handle));
		const brains = new Map<string, LinkedBrain>();
		const own = handleOfSlug(ctx.activeBrain.id);
		if (own)
			brains.set(own, {
				label: ctx.activeBrain.label || ctx.activeBrain.id,
				paths: new Set(here.map((p) => p.path))
			});
		const listed = links.length ? await deps?.listBrains?.().catch(() => []) : [];
		await Promise.all(
			(listed ?? [])
				.filter((b) => wanted.has(b.handle) && b.handle !== own)
				.map(async (b) => {
					const shas = await ctx
						.openIndex(b.brain_id)
						.pageShas()
						.catch(() => null);
					if (shas) brains.set(b.handle, { label: brainLabel(b), paths: new Set(shas.keys()) });
				})
		);
		return checkBrainLinks(links, brains);
	} catch {
		return { broken: [], unchecked: 0 };
	}
}

const MAX_DAYS_AHEAD = 366;
const NO_CALLER =
	'This connection does not say who is asking. Pass owner with the name the pages use.';

// Everything a brain's inbox lists, read from its live revision with this caller's role on it.
export async function loadInbox(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	days: number
): Promise<BrainInbox> {
	const { store, locator, config, db, brainId, index, role, actorUserId, openIndex } = ctx;
	// A temporary queue failure must not block an unrelated validation.
	const pending =
		role === 'viewer' ? 0 : await draftCount({ db, brainId, actorUserId }).catch(() => 0);
	const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
	const graph = await index.graph(config);
	const across = await linksBetweenBrains(ctx, graph.pages, deps);
	const open = await openFindings({
		inboxDays: days,
		recordsPending,
		store,
		locator,
		config,
		db,
		brainId,
		index,
		graph,
		role,
		actorUserId,
		orgId: ctx.orgId,
		orgRole: ctx.orgRole,
		policySecret: ctx.policySecret,
		reachable: (ids) => reachableBrains(ids, deps, openIndex)
	}).catch(() => {
		throw new Error('Could not load the Review inbox. Retry before drawing conclusions.');
	});
	return {
		brainId,
		handle: ctx.activeBrain.id,
		open,
		pending,
		broken: graph.broken.length + across.broken.length,
		truncated,
		recordsPending
	};
}

export const writePageInput = z.object({
	brain: brainArg,
	path: z
		.string()
		.describe(
			'Content path, e.g. "wiki/research/model-eval.md". Must end in .md. A folder\'s overview/index page MUST be named "index.md" (e.g. "wiki/vendors/index.md"): that makes it the folder note, which the app opens when the folder is clicked. Naming it anything else ("overview.md", "vendors.md") leaves the folder note-less and the page a loose sibling. An index.md is a LISTING of the folder\'s pages (write it as an okf-view, or as links), never a container holding the folder\'s content inline.'
		),
	content: z
		.string()
		.optional()
		.describe(
			'Markdown body, REPLACING the whole body on an existing page (use edits/append to change only part of it). Frontmatter is generated on create and preserved/merged on update (any you include is merged). Omit on an existing page to change only metadata.'
		),
	append: z
		.string()
		.optional()
		.describe(
			'Markdown to add to the END of an existing page, leaving everything above it untouched. Non-destructive: no need to read the page first. Not combinable with content.'
		),
	edits: z
		.array(
			z.object({
				find: z
					.string()
					.describe(
						'Exact text to replace, copied verbatim from the page (whitespace included). Keep it SHORT: the smallest phrase that occurs exactly once, never a whole paragraph or table row, since every character must match. To insert, anchor on a short phrase next to the insertion point and repeat it in `replace` with the new text before or after it. If it occurs zero times or more than once the call fails and nothing is written; then add a few words to disambiguate.'
					),
				replace: z.string().describe('Text to put in its place (empty string deletes it).')
			})
		)
		.optional()
		.describe(
			'Find/replace edits applied in order to an existing page, leaving the rest untouched. Non-destructive: no need to read the whole page first. Not combinable with content.'
		),
	title: z
		.string()
		.optional()
		.describe(
			'Human title. Defaults to the filename on create; retitles on update (inbound links repointed).'
		),
	type: z
		.string()
		.optional()
		.describe(
			'What KIND of thing this page is — a short free-form noun phrase ("Vendor", "Event Series", "Person", "Meeting Note"). This is the one field the Open Knowledge Format requires, and it is not a fixed taxonomy: reuse whatever types the brain already uses (check a sibling page), and coin a new one when nothing fits. Set it on every concept page. If you cannot name a type for something, that is usually a sign it belongs inside another page rather than in its own.'
		),
	description: z.string().optional().describe('One-line summary for the index.'),
	status: z
		.enum(OKF_PAGE_STATUSES)
		.optional()
		.describe(
			'Optional OKF lifecycle status: draft (not yet reviewed), stable (ready for consumption), or deprecated (kept for links/history but no longer current). Absence means stable. When another page replaces a deprecated one, also name it: `fields: {superseded_by: "/wiki/new-page.md"}`, the path from the brain root with a leading slash.'
		),
	fields: fieldsArg,
	sources: z
		.array(z.string())
		.optional()
		.describe(
			'What this page was derived from, recorded on create: source/ paths, or URLs. Record them whenever the page restates material from somewhere else — provenance is what lets a reader check a claim later.'
		),
	mode: z
		.enum(['create', 'update', 'upsert'])
		.optional()
		.describe(
			'create = fail if the path exists; update = fail if it does not; upsert (default) = either.'
		),
	sha: z
		.string()
		.optional()
		.describe(
			'Version from read_page or edit_page. Pass it when revising a claim so a concurrent edit stops the save. Optional for ordinary edits.'
		)
});
export type WritePageInput = z.infer<typeof writePageInput>;

/** What `write_page` does, for a `ctx` already gated at `editor`. */
export async function writePage(ctx: BrainContext, args: WritePageInput) {
	const { content, title, type, description, status, fields, sources, sha } = args;
	return guardedWrite(ctx, 'write_page', args, async () => {
		const { store, locator, config } = ctx;
		// Refusals that need no page are answered before a round trip is spent.
		const checked = checkPageWrite(args, config);
		if (!checked.ok) return fail(checked.error, checked.reason);
		const { target } = checked;

		// Capture the commit base before reading authoritative content. If the
		// branch moves afterwards, updateRef rejects this write instead of letting
		// content read from an older revision overwrite the newer commit.
		const base = await writeBase(ctx);
		const existing = await store.readFile(locator, target, base.id);
		const plan = planPageWrite(args, target, existing, config);
		if (!plan.ok) return fail(plan.error, plan.reason);
		if (plan.kind === 'create')
			return createPageWrite(ctx, base, target, {
				content,
				title,
				type,
				description,
				status,
				fields,
				sources
			});
		return updatePageWrite(ctx, base, existing!, {
			path: target,
			content,
			rawBody: plan.rawBody,
			changeSummary: plan.changeSummary,
			title,
			type,
			description,
			status,
			fields,
			sha,
			added: addedText(args)
		});
	});
}

export const movePageInput = z.object({
	brain: brainArg,
	path: z
		.string()
		.describe(
			'Current page, folder, or file path, e.g. "wiki/customers/acme.md", "wiki/Projects", or "wiki/Projects/.gitkeep".'
		),
	new_path: z
		.string()
		.optional()
		.describe(
			'Full target path, e.g. "wiki/research/acme.md" (page) or "wiki/Work" (folder). Move to any location and/or rename.'
		),
	new_title: z
		.string()
		.optional()
		.describe(
			'Rename in place (keeps the parent folder). For a page it becomes the new title; for a folder, the new folder name (kept as typed). Ignored if new_path is given.'
		)
});
export type MovePageInput = z.infer<typeof movePageInput>;

/** What `move_page` does, for a `ctx` already gated at `editor`. */
export async function movePage(ctx: BrainContext, args: MovePageInput) {
	const { new_path, new_title } = args;
	const path = normPagePath(args.path);
	return guardedWrite(ctx, 'move_page', args, async () => {
		// A path without a .md extension is a folder OR a non-page file, and the
		// name cannot tell them apart (".gitkeep" is a file, ".obsidian" a folder).
		// Ask the tree instead of guessing, then hand the answer to the mover that
		// fits. The tree answers this for EVERY non-page file, attachments included.
		if (!path.endsWith('.md')) {
			const cleaned = normFolderPath(path);
			const base = await writeBase(ctx);
			const tree = await ctx.store.listTree(ctx.locator, base, { extension: '*' });
			const kind = nonPageKind(cleaned, tree);
			if (kind === 'file')
				return moveFileWrite(ctx, base, tree, { path: cleaned, new_path, new_name: new_title });
			if (kind === 'folder')
				return moveFolderWrite(
					ctx,
					{ path: cleaned, new_path, new_name: new_title },
					{ base, tree }
				);
			return fail(`No file or folder "${cleaned}" found.`);
		}
		const { store, locator, config, author } = ctx;
		const refusal = writeRefusal(path, config, 'moved');
		if (refusal) return fail(refusal);
		const resolved = resolveMoveTarget(path, { new_path, new_name: new_title }, 'page');
		if (!resolved.ok) return fail(resolved.error);
		const newPath = resolved.target;

		const base = await writeBase(ctx);
		const existing = await store.readFile(locator, path, base.id);
		if (!existing) return fail(`"${path}" does not exist.`);

		const rebased = rebaseMdLinks(existing.content, path, newPath);
		const { frontmatter, body } = parseFrontmatter(rebased);
		// pageTitle is the single title resolver (frontmatter > H1 > filename); a
		// second copy here would repoint links to a name the rest of the system
		// doesn't call this page.
		const oldTitle = pageTitle(path, existing.content);
		if (!isContentPath(newPath, config))
			return fail(`Can't move to ${newPath} — it's outside this brain's editable content.`);
		const newTitle = new_title ?? oldTitle;
		if (newPath === path) return ok(`"${oldTitle}" is already at ${path} — nothing to move.`);

		const tree = await store.listTree(locator, base);
		if (tree.some((e) => e.path === newPath)) {
			return fail(`Can't move to ${newPath} — a page already exists there.`);
		}

		// Only the pages that link to the moving page are fetched (discovered via the
		// content index), not the whole brain — bounded by inbound-link count. The
		// linker fetch reuses the tree above, and runs alongside the changelog read.
		const [linkersRes, log] = await Promise.all([
			fetchInboundLinkers(ctx, base, path, tree),
			store.readFile(locator, logPathOf(config), base.id)
		]);
		const { pages, truncated } = linkersRes;
		const today = todayIso();
		const writes: { path: string; content: string }[] = [];
		let repointedPages = 0;

		// Repoint inbound links across the wiki.
		for (const page of pages) {
			if (page.path === path || isToolMaintained(page.path, config)) continue;
			let content = page.content;
			let changed = 0;
			const md = rewriteMdLinks(content, page.path, path, newPath);
			content = md.body;
			changed += md.changed;
			if (newTitle !== oldTitle) {
				const wl = rewriteWikiLinks(content, oldTitle, newTitle);
				content = wl.body;
				changed += wl.changed;
			}
			// A wikilink can also name a page by its FILENAME, so a rename orphans
			// those unless they move with it (the title lane above only catches the
			// ones written as the title).
			if (wikilinkKey(slugOf(newPath)) !== wikilinkKey(slugOf(path))) {
				const wl = rewriteWikiLinks(content, slugOf(path), slugOf(newPath));
				content = wl.body;
				changed += wl.changed;
			}
			if (changed > 0) {
				writes.push({ path: page.path, content });
				repointedPages++;
			}
		}

		// The moved page itself: rebase outbound links, refresh frontmatter.
		const fm: Frontmatter = { ...(frontmatter ?? {}), title: newTitle, updated: today };
		writes.push({
			path: newPath,
			content: withFrontmatter(fm, body, { onto: rebased })
		});

		const rec = describeChange({
			kind: 'move-page',
			path,
			newPath,
			oldTitle,
			newTitle,
			repointed: repointedPages,
			truncated
		});
		const entry = changelogWrite(config, log, today, rec.bullet);
		if (entry) writes.push(entry);

		const outcome = await commitBundle(ctx, {
			...commitOpts(config, author),
			...rec.commit,
			writes,
			deletes: [path],
			base
		});
		return landed(ctx, outcome, rec.done, rec.proposed);
	});
}

export const deletePageInput = z.object({
	brain: brainArg,
	path: z
		.string()
		.describe(
			'Page, folder, or file path, e.g. "wiki/projects/old.md", "wiki/Projects", or "wiki/assets/logo.png".'
		)
});
export type DeletePageInput = z.infer<typeof deletePageInput>;

/** What `delete_page` does, for a `ctx` already gated at `editor`. */
export async function deletePage(ctx: BrainContext, args: DeletePageInput) {
	const path = normPagePath(args.path);
	return guardedWrite(ctx, 'delete_page', args, async () => {
		// A path without a .md extension is a folder OR a non-page file; the tree
		// says which, for the same reason it does in move_page.
		if (!path.endsWith('.md')) {
			const cleaned = normFolderPath(path);
			const base = await writeBase(ctx);
			const tree = await ctx.store.listTree(ctx.locator, base, { extension: '*' });
			const kind = nonPageKind(cleaned, tree);
			if (kind === 'file') return deleteFileWrite(ctx, base, { path: cleaned });
			if (kind === 'folder') return deleteFolderWrite(ctx, { path: cleaned }, { base, tree });
			return fail(`No file or folder "${cleaned}" found.`);
		}
		const { store, locator, config, author } = ctx;
		const refusal = writeRefusal(path, config, 'deleted');
		if (refusal) return fail(refusal);

		const base = await writeBase(ctx);
		const existing = await store.readFile(locator, path, base.id);
		if (!existing) return fail(`"${path}" does not exist.`);

		const title = pageTitle(path, existing.content);
		// The reference count and the changelog are independent, so they run together.
		const [refsRes, log] = await Promise.all([
			inboundRefs(ctx, [path]),
			store.readFile(locator, logPathOf(config), base.id)
		]);
		const { refs, truncated } = refsRes;

		const today = todayIso();
		const rec = describeChange({ kind: 'delete-page', path, title, refs, truncated });
		const writes: { path: string; content: string }[] = [];
		const entry = changelogWrite(config, log, today, rec.bullet);
		if (entry) writes.push(entry);

		const outcome = await commitBundle(ctx, {
			...commitOpts(config, author),
			...rec.commit,
			writes,
			deletes: [path],
			base
		});
		return landed(ctx, outcome, rec.done, rec.proposed);
	});
}

export function registerLibrarianTools(
	server: McpServer,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>,
	deps?: LibrarianDeps
) {
	// ---------- write_page (create or update) ----------
	server.registerTool(
		'write_page',
		{
			...toolAnnotations('Write a brain page', 'destructive'),
			description:
				'Create a new page, or change an existing one, at a content path you choose (folders are free-form). ONE PAGE = ONE CONCEPT: anything another page should be able to link to — a person, vendor, system, event series, project — gets its own file, never a section inside a bigger page. If you are about to write a heading per item, write a page per item instead. To change PART of a page use `edits` (exact find/replace; each anchor must match exactly once, so keep it to a short phrase) or `append` (add to the end): both leave the rest of the page untouched, so you do not have to read it first and cannot destroy text you have not seen. To change METADATA rather than page text, use `fields` (set or remove any frontmatter key the brain tracks, e.g. done/owner/due) or the title/type/description/status arguments: those leave the body untouched. `content` REPLACES the entire body, so pass it only for a new page or a deliberate full rewrite, and read the page first (read_page) if you did not just write it. OKF lifecycle status is optional: absent means stable; set draft, stable, or deprecated only when the distinction should be explicit. On an existing page frontmatter is preserved and merged, the "updated" date is bumped, a retitle repoints inbound links, and passing none of content/edits/append changes only metadata. Every change is logged. Pass mode: "create" to require a new path (fails if it exists) or "update" to require an existing one. If this call FAILS WITHOUT A RESULT — a timeout, a 502 or any other gateway error, a dropped connection — its outcome is ambiguous and the write may still have landed. Retrying the IDENTICAL call is the safe move: a repeat with the same arguments within a few minutes is recognised as a retry and answered from the first attempt rather than applied twice. Change anything about the call and that no longer holds, so read the page before retrying a changed one: a repeated create fails if the first attempt landed, and a repeated append would duplicate the text.',
			inputSchema: writePageInput
		},
		async (args) => writePage(await getContext({ requires: 'editor', brain: args.brain }), args)
	);

	// ---------- move_page ----------
	server.registerTool(
		'move_page',
		{
			...toolAnnotations('Move or rename a page or folder', 'destructive'),
			description:
				"Move a page (or a whole folder and everything under it) to a different location and/or rename it. Every link pointing at the moved page(s) from other pages is repointed in the same save, and the moved content's own links keep working. Nothing dangles. Pass a folder path (no .md extension) to move or rename an entire subtree; moving a folder ONTO an existing one merges them, and is refused only if a page would be overwritten. If this call FAILS WITHOUT A RESULT (a timeout, a 502 or any other gateway error, a dropped connection), retrying the identical call is safe: a repeat with the same arguments within a few minutes is recognised as a retry rather than applied twice. A move lands whole or not at all, so if you change the call, check whether the page is already at the destination before retrying.",
			inputSchema: movePageInput
		},
		async (args) => movePage(await getContext({ requires: 'editor', brain: args.brain }), args)
	);

	// ---------- delete_page ----------
	server.registerTool(
		'delete_page',
		{
			...toolAnnotations('Delete a page or folder', 'destructive'),
			description:
				'Remove a page (or a whole folder and everything under it) from the wiki. The deletion is logged. If other pages still link into what you deleted, they are listed so the references can be cleaned up. Pass a folder path (no .md extension) to delete an entire subtree, or the path of a non-page file (an image, a folder marker) to delete just that file. If this call FAILS WITHOUT A RESULT (a timeout, a 502 or any other gateway error, a dropped connection), retrying the identical call is safe: a repeat with the same arguments within a few minutes is recognised as a retry rather than applied twice. A delete lands whole or not at all, so if you change the call, check whether the path still exists before retrying.',
			inputSchema: deletePageInput
		},
		async (args) => deletePage(await getContext({ requires: 'editor', brain: args.brain }), args)
	);

	// ---------- find_inbound_links ----------
	server.registerTool(
		'find_inbound_links',
		{
			...toolAnnotations('Find pages linking to a page', 'read'),
			description:
				'List everything that links to the given page or attachment — via markdown links, image embeds, or [[wikilinks]]. Useful before restructuring, before deleting an image (to see which pages would lose it), or to gauge how connected a page is.',
			inputSchema: z.object({
				brain: brainArg,
				path: z
					.string()
					.describe(
						'Target page or attachment path, e.g. "wiki/customers/acme.md" or "wiki/customers/assets/logo.png".'
					)
			})
		},
		async ({ path, brain }) => {
			const { store, locator, config, index } = await getContext({ brain });
			// An attachment takes a different existence check. readFile decodes the blob as
			// UTF-8, which on a PNG does not fail but returns mojibake, so pageTitle() would
			// run over binary garbage. An attachment's title is its filename.
			let title: string;
			if (isAssetPath(path, config)) {
				const file = await store.readBinary(locator, path);
				if (!file) return fail(`"${path}" does not exist.`);
				title = path.split('/').pop() ?? path;
			} else {
				// readFile confirms the target exists and gives its authoritative current
				// title; the backlinks themselves come from the content index.
				const existing = await store.readFile(locator, path);
				if (!existing) return fail(`"${path}" does not exist.`);
				title = pageTitle(path, existing.content);
			}

			const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
			if (recordsPending)
				return fail('Record links are still indexing. Retry to get complete references.');
			const resolved = await index.graph(config);
			const refs = backlinksTo(resolved, path);

			// Structured payload for the in-client app's "Linked references" panel.
			// backlinksTo already carries each backlink's display title + md/wiki counts.
			const structuredContent = {
				target: { path, title },
				refs,
				truncated
			};

			if (refs.length === 0) {
				return {
					...ok(`No pages link to "${title}" (${path}).${truncationNote(truncated)}`),
					structuredContent
				};
			}
			return {
				...ok(
					`${refs.length} page(s) link to "${title}" (${path}):\n${refs
						.map((r) => {
							const parts = [];
							if (r.mdCount) parts.push(`${r.mdCount} link(s)`);
							if (r.wikiCount) parts.push(`${r.wikiCount} wikilink(s)`);
							return `- ${r.path} — ${parts.join(', ')}`;
						})
						.join('\n')}${truncationNote(truncated)}`
				),
				structuredContent
			};
		}
	);

	// ---------- validate ----------
	server.registerTool(
		'validate',
		{
			...toolAnnotations('Check the brain for problems', 'read'),
			description:
				'`validate` checks a brain. For “what needs attention?” start with focus "inbox". It lists dated work first (overdue, the next 7 days, then later), then what needs a decision, and counts tidying (kind "structure" lists it). Scan one line per item, use the returned Next arguments to continue, or pass finding with a single key to see evidence before acting. Expand an overdue item before asking about it: the reply shows what linked pages and records say happened since, and the write for each answer (done, moved, no longer relevant). For “what do I owe?” or “get me ready for the week” pass scope "org": one list over every brain they can open, each item naming its brain. Add owner "me" for only their own items. Use resolve for a deliberate decision on a keyed finding. For an inline follow-up, confirm and update or clear its date on the existing page. Refresh after changes. Omit focus for a full audit including broken links, custom tools and check coverage. Broken links must be fixed and cannot be dismissed. For follow-ups and commitments use focus "due". To recognize custom date fields, admins can use configure_brain follow_ups. Ask before moving dates or recording outcomes. Questions live on wiki/open-questions.md. Answer there by checking the box or striking through and linking the answer. To verify who owns a subject use focus "ownership" across accessible brains in the selected organization.',
			inputSchema: z.object({
				brain: brainArg,
				scope: z
					.enum(['brain', 'org'])
					.optional()
					.describe(
						'"brain" (default) checks one brain. "org" lists the inbox of every brain you can open in that brain\'s organization as one list. With "org", omit focus or use inbox.'
					),
				focus: z
					.enum(['inbox', 'due', 'questions', 'week', 'pending', 'reconsider', 'ownership'])
					.optional()
					.describe(
						'Use inbox to scan open findings. Use reconsider for claims challenged by two distinct references in the last 90 days. Use pending for your unattended harvest batches awaiting review. Use week for seven days of records and meeting candidates. Use due for commitments, upcoming dates and missing check dates. Use questions for unanswered bullets only. Omit for a full check including broken links and maintenance.'
					),
				kind: z
					.enum(inboxKinds)
					.optional()
					.describe(
						'Inbox filter, also with scope "org". Due includes undated commitments. Structure includes maintenance and duplicates.'
					),
				limit: z.number().int().min(1).max(20).optional().describe('Inbox page size, default 8.'),
				after: z
					.string()
					.min(1)
					.optional()
					.describe(
						'Use the complete Next arguments from the inbox. Restart after making changes.'
					),
				finding: z
					.string()
					.min(1)
					.optional()
					.describe(
						'With inbox, expand one current key without its outer brackets. An overdue date also shows what linked pages record since it. Omit paging and kind.'
					),
				owner: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe(
						'With inbox, also with scope "org": only items whose page names this owner. Pass "me" for the person you are working with, or a name as the pages write it.'
					),
				days: z
					.number()
					.int()
					.min(1)
					.max(MAX_DAYS_AHEAD)
					.optional()
					.describe(
						`With inbox, how many days ahead to list dates. Default ${INBOX_DAYS_AHEAD}. Includes any date field still ahead, such as a renewal or a meeting.`
					),
				subject: ownershipSubject
					.optional()
					.describe(
						'With ownership only. Exact subject ignoring case and spacing. Omit to discover subject names.'
					),
				ownership_offset: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe('Continue an ownership lookup using the returned next arguments.'),
				weekEnding: z.iso
					.date()
					.optional()
					.describe('Inclusive YYYY-MM-DD for focus week. Defaults to today UTC.')
			})
		},
		async ({
			brain,
			scope,
			focus: asked,
			weekEnding,
			subject,
			ownership_offset,
			kind,
			limit,
			after,
			finding,
			owner,
			days: asked_days
		}) => {
			// Only the inbox reads across brains, so asking for the organization means it.
			const focus = asked ?? (scope === 'org' ? 'inbox' : undefined);
			if (scope === 'org' && focus !== 'inbox')
				return fail('Use scope "org" with focus inbox, or name one brain for this focus.');
			if (scope === 'org' && finding)
				return fail('Expand a finding with its own brain, without scope.');
			if (focus !== 'inbox' && (kind || limit || after || finding || owner || asked_days))
				return fail('Use kind, limit, after, finding, owner and days only with focus inbox.');
			if (focus === 'inbox' && weekEnding) return fail('Use weekEnding only with focus week.');
			if (finding && (kind || limit || after || owner || asked_days))
				return fail('Expand one finding without kind, limit, after, owner or days.');
			const days = asked_days ?? INBOX_DAYS_AHEAD;
			const mine = owner?.toLowerCase() === 'me';
			// "me" is the signed-in person's name, or the part of their address that names them.
			const ownerNames = ({ author }: BrainContext) =>
				!owner
					? {}
					: {
							owner,
							ownerNames: mine
								? [author?.name, author?.email?.split('@')[0]].filter((n): n is string => !!n)
								: [owner]
						};
			if (after && !brain) return fail('Use the complete Next arguments including brain.');
			if (focus === 'ownership') {
				if (weekEnding) return fail('Use weekEnding only with focus week.');
				if (ownership_offset && !brain)
					return fail('Continue with the complete next arguments, including the brain.');
				return ownershipReport(
					await getContext({ brain, exact: !!ownership_offset }),
					deps,
					subject,
					ownership_offset
				);
			}
			if (subject !== undefined || ownership_offset !== undefined)
				return fail('Use subject and ownership_offset with focus ownership.');
			if (scope === 'org') {
				const home = await getContext({ brain, exact: !!after });
				if (mine && !home.author) return fail(NO_CALLER);
				// One read of the caller's brain list serves every brain's report.
				const list = await deps?.listBrains?.().catch(() => null);
				const shared = { ...deps, listBrains: list ? async () => list : undefined };
				const targets = (await searchTargets(home, shared, 'org')).map((t) => ({
					brainId: t.key,
					handle: t.handle
				}));
				const { inboxes, unread } = await readInboxes(targets, async (b) =>
					b.brainId === home.brainId
						? loadInbox(home, shared, days)
						: loadInbox(await getContext({ brain: b.handle, exact: true }), shared, days)
				);
				// Resolved last, so the call is counted against the brain it named.
				await getContext({ brain: home.activeBrain.id, exact: true });
				if (!inboxes.length)
					return fail('Could not load the Review inbox. Retry before drawing conclusions.');
				return organizationInbox(inboxes, {
					brain: home.activeBrain.id,
					unread,
					unlisted: list === null,
					kind,
					days,
					...ownerNames(home),
					limit,
					after
				});
			}
			const ctx = await getContext({ brain, exact: !!after });
			if (mine && !ctx.author) return fail(NO_CALLER);
			if (focus === 'inbox') {
				// An item is opened by key, whatever window the list it came from had.
				const inbox = await loadInbox(ctx, deps, finding ? MAX_DAYS_AHEAD : days);
				const item = finding ? datedItemOf(inbox.open, finding) : undefined;
				const today = todayIso();
				const since =
					item && item.date <= today
						? await sinceDue(ctx.index, await ctx.index.graph(ctx.config), ctx.config, item, today)
						: undefined;
				return reviewInbox(inbox, {
					brain: ctx.activeBrain.id,
					kind,
					days,
					...ownerNames(ctx),
					limit,
					after,
					finding,
					since: since && { ...since, partial: since.partial || !!inbox.recordsPending }
				});
			}
			const {
				store,
				locator,
				config,
				db,
				brainId,
				index,
				role,
				actorUserId,
				orgId,
				orgRole,
				policySecret,
				consolidate,
				openIndex,
				activeBrain
			} = ctx;
			const caller = { db, brainId, actorUserId };
			if (focus === 'pending') {
				const batches = role === 'viewer' ? [] : await draftSummary(caller);
				if (!batches.length) return ok('No pending harvests for you in this brain.', { batches });
				return ok(
					'Your pending harvests (unapproved). Preview via sync_records with records: [] and the arguments below. Add review: true for per-item decisions or open the browser link from view_review.\n' +
						batches
							.map(
								({ n, expires_at, first_day, last_day, ...args }) =>
									(first_day === last_day ? first_day : first_day + ' to ' + last_day) +
									' · ' +
									n +
									' pending until ' +
									new Date(expires_at).toISOString().slice(0, 10) +
									' UTC ' +
									JSON.stringify(args)
							)
							.join('\n'),
					{ batches }
				);
			}
			if (focus === 'questions') {
				if (!isContentPath(QUESTIONS_PATH, config))
					return ok(
						`${QUESTIONS_PATH} is outside this brain’s content. Ask where questions are tracked.`
					);
				const page = await store.readFile(locator, QUESTIONS_PATH);
				if (!page)
					return ok(`No ${QUESTIONS_PATH} page in this brain. Questions may be tracked elsewhere.`);
				const questions = await withDecisionEvidence(openQuestions(page.content), async (paths) => {
					await index.ensureFresh(store, locator, config);
					return index.fieldsFor(paths);
				});
				return ok(
					questions
						? questionBlock(questions).trimStart()
						: `No open questions in ${QUESTIONS_PATH}.`
				);
			}
			if (focus === 'reconsider') {
				const state = await index.ensureFresh(store, locator, config);
				if (state.recordsPending)
					return fail('Records are still indexing. Retry before drawing conclusions.');
				const report = await reconsiderations(index, todayIso());
				const ledger = await readDismissals(store, locator);
				const result = reconsiderReport(report, ledger);
				return ok(result.text + truncationNote(state.truncated), result.data);
			}
			// A temporary queue failure must not block an unrelated validation.
			const count =
				focus === 'due' || role === 'viewer' ? 0 : await draftCount(caller).catch(() => 0);
			const draftHint = count
				? '\n\nYou have ' +
					count +
					(count === 1 ? ' pending harvest draft' : ' pending harvest drafts') +
					' across all dates. Excluded from totals. Use validate with focus: "pending" to review.'
				: '';
			const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
			if (focus === 'week' && recordsPending)
				return ok(
					'Weekly review incomplete. Records are still indexing. Run the same review again to continue. No totals reported.' +
						draftHint
				);
			if (focus === 'week')
				return ok(
					(await weeklyReview(index, weekEnding ?? todayIso())) +
						truncationNote(truncated) +
						draftHint
				);
			if (focus === 'due')
				return ok(
					(await focusedDue({ store, locator, config, index })) + truncationNote(truncated)
				);
			const resolved = await index.graph(config);
			const across = await linksBetweenBrains(
				{ index, openIndex, activeBrain },
				resolved.pages,
				deps
			);
			const broken = [...resolved.broken, ...across.broken];

			const imports = await readImportLedgers(store, locator, config);
			const loadOpen = () =>
				openFindings({
					recordsPending,
					store,
					locator,
					config,
					db,
					brainId,
					index,
					graph: resolved,
					role,
					actorUserId,
					orgId,
					orgRole,
					policySecret,
					imports,
					reachable: (ids) => reachableBrains(ids, deps, openIndex)
				});
			// Every link that resolved to no page (see loadResolvedGraph), reported in
			// two sections: files that aren't there, and names that match no page.
			const problemSections = brokenLinkReport(broken, resolved.pages);
			const problemCount = broken.length;
			const pageCount = resolved.pages.length;

			// Custom tools: report tool pages (under tools/) that can't register — a
			// malformed ```tool block, an unknown op, a duplicate name — so an author
			// sees why a tool didn't show up in the list. Best-effort; the tool blobs are
			// few (bounded by tools/ page count) and this never blocks link validation.
			let toolNotes: string[] = [];
			try {
				const toolPaths = resolved.pages.filter((p) => isToolPagePath(p.path)).map((p) => p.path);
				const pages = await Promise.all(
					toolPaths.map(async (path) => ({
						path,
						content: (await store.readFile(locator, path))?.content ?? null
					}))
				);
				// The same rule the loader registers by (planCustomTools), so every page
				// reported here is exactly one that did not register, including those past
				// the per-brain cap.
				toolNotes = planCustomTools(pages).errors.map((e) => `- ${e.sourcePath}: ${e.error}`);
			} catch {
				// Best-effort: malformed-tool reporting never blocks link validation.
			}
			const toolText = toolNotes.length
				? `\n\n${toolNotes.length} custom tool page(s) won't register — fix them, then reconnect:\n${toolNotes.join('\n')}`
				: '';

			// Advisory only, and best-effort: a failure here never takes link validation with it.
			let findingsText = '';
			let comingDueText = '';
			let openPolicy: number | null = null;
			// Read first and apart: it catches its own errors, so a failure below cannot drop its lines.

			const pendingText = imports.notes.length ? `\n\n${imports.notes.join('\n\n')}` : '';
			try {
				const open = await loadOpen();
				({ findingsText, comingDueText } = renderOpenFindings(open));
				openPolicy = open.openPolicy;
			} catch {
				// Advisory only; link validation stands alone.
			}

			// Data-policy detections, for brain admins. Best-effort like the
			// rest: an unreadable table costs the caller this section, not the report.
			let policyText = '';
			try {
				policyText = detectionSection(
					role,
					openPolicy,
					await readCoverage(db, brainId, config.policyMode)
				);
				policyText += contradictionCoverage(
					role,
					!!consolidate,
					consolidate ? await readContradictionPass(db, brainId) : null,
					consolidate ? await readContradictionPassAcross(db, brainId) : null
				);
			} catch {
				// Advisory only; link validation stands alone.
			}

			const extras = `${uncheckedLinksNote(across.unchecked)}${truncationNote(truncated)}${comingDueText}${draftHint}${pendingText}${toolText}${findingsText}${policyText}${VIEW_REVIEW_HINT}`;
			if (problemCount === 0) {
				return ok(`Checked ${pageCount} page(s) — no broken links.${extras}`);
			}
			return ok(
				`Checked ${pageCount} page(s) — ${problemCount} broken link(s):\n\n${problemSections.join('\n\n')}${extras}`
			);
		}
	);

	// ---------- review_brain ----------
	// The deep, slow passes that feed validate's report, one budgeted step per call. Its
	// own tool rather than an option on validate: hosts approve per tool, and validate is
	// a free read they run unasked, where this spends minutes and, for contradictions,
	// model credits. Deciding what may run lives in src/lib/review-checks.ts.
	server.registerTool(
		'review_brain',
		{
			...toolAnnotations('Run a deep review pass over a brain', 'destructive'),
			description:
				'review_brain runs one of a brain\'s deep review passes over everything already in it, one budgeted step per call: repeat the call until the reply says finished, and progress is saved between calls. check "sensitive-data" scans every text file in the repository for credentials, card numbers and health identifiers, with no model; it records kinds and locations, never values, and replaces the previous scan. check "contradictions" has a model compare related pages and records where they disagree about the same fact, each with quotes from both pages and a proposed fix or a note that a person must decide; it is an enterprise feature that spends model credits within the organization\'s monthly cap, and a later pass checks only pairs where a page changed since it was last checked, and a page whose status is deprecated is left out. With `against`, "contradictions" compares this brain with another brain in the same organization instead, or with every other one when `against` is "all": only pairs with one page in this brain and one in another are checked, so it finds a fact stated in one brain and restated differently in another, and each finding lands in both brains\' reports, shown only to people who can open both brains; dismissing it in one dismisses it in the other. A pair of pages in two brains is checked once however it is reached: from either brain, against one brain or "all", or by the organization\'s scheduled checks. With `against` "organization", it runs those scheduled checks now instead of waiting for them: every brain that takes part (configure_brain with org_checks), each against the others, whoever can open them; that needs admin of the organization. Neither changes anything in the repository: results are review findings, listed with keys by the brain\'s report. Needs admin on the brain.',
			inputSchema: z.object({
				brain: brainArg,
				fresh: z
					.boolean()
					.optional()
					.describe(
						'For "contradictions": start over and check every page pair, ignoring what earlier passes already checked. Leave unset to check only pairs whose pages changed since their last check.'
					),
				against: z
					.string()
					.optional()
					.describe(
						'For "contradictions": what to compare this brain against. A brain\'s handle or name compares it with that one brain, which must be in the same organization and one you can open. "all" compares it with every other brain in its organization that you can open, in one pass. "organization" runs the organization\'s scheduled checks now, over every brain that takes part in them. Pass the same value again on every call that continues the pass.'
					),
				check: z
					.enum(REVIEW_CHECKS)
					.describe(
						'Which pass to start or continue: "sensitive-data" or "contradictions". A pass in progress continues; a finished one is replaced by a new one.'
					)
			})
		},
		async ({ brain, check, fresh, against }) => {
			if (againstIs(against, AGAINST_ORGANIZATION)) {
				const run = deps?.orgChecksNow;
				const refusal = orgChecksRefusal(check, fresh, !!run);
				if (refusal || !run) return fail(refusal ?? 'Nothing was run.');
				// The organization's own checks read brains the caller may not open, so the
				// gate is the organization role and the brain only names the organization.
				const org = await getContext({ requiresOrg: 'admin', brain });
				if (!org.orgId) return fail('This brain belongs to no organization. Nothing was run.');
				const step = await run(org.orgId);
				return {
					content: [{ type: 'text' as const, text: step.text }],
					structuredContent: step.wire
				};
			}
			let compared: { comparison: Comparison; unopened: string[] } | undefined;
			if (against) {
				const resolved = await resolveComparison(
					check,
					await getContext({ requires: 'admin', brain }),
					against,
					{
						listBrains: deps?.listBrains,
						open: async (handle) => {
							const other = await getContext({ brain: handle });
							return {
								brainId: other.brainId,
								orgId: other.orgId,
								handle: other.activeBrain.id,
								index: other.index,
								store: other.store,
								repo: other.locator,
								config: other.config
							};
						}
					}
				);
				if ('refusal' in resolved) return fail(resolved.refusal);
				compared = resolved;
			}
			// Resolved last, so the call is counted against the brain it runs on.
			const ctx = await getContext({ requires: 'admin', brain });
			const refusal = reviewCheckRefusal(check, {
				policyMode: ctx.config.policyMode,
				contradictionsAvailable: !!ctx.consolidate
			});
			if (refusal) return fail(refusal);
			if (check === 'contradictions' && ctx.consolidate) {
				const step = await ctx.consolidate({ fresh, against: compared?.comparison });
				return {
					content: [
						{ type: 'text' as const, text: step.text + unopenedNote(compared?.unopened ?? []) }
					],
					structuredContent: step.wire
				};
			}
			const baseline = await advanceBaseline({
				db: ctx.db,
				store: ctx.store,
				repo: ctx.locator,
				config: ctx.config,
				scope: { brainId: ctx.brainId, orgId: ctx.orgId, actorUserId: ctx.actorUserId }
			});
			return {
				content: [{ type: 'text' as const, text: baselineStepText(baseline) }],
				structuredContent: {
					baseline: {
						status: baseline.status,
						filesScanned: baseline.filesScanned,
						filesSkipped: baseline.filesSkipped,
						detections: baseline.detections
					}
				} satisfies BaselineStepWire
			};
		}
	);

	// ---------- search_pages ----------
	// Names ITSELF in its own description, and says when to reach for it: a tool an
	// agent hunts for by name mid-task must be findable by that name (see read_page in
	// src/tools/core.ts).
	server.registerTool(
		'search_pages',
		{
			...toolAnnotations('Search brain pages', 'read'),
			// It also states that a question works, since a model tends to arrive
			// assuming search takes keywords only.
			description:
				'search_pages: for counts, groups or evidence from dated records use records with table, from and through. Omit query. Discover tables via list_pages with tables: true. For pages use full-text search across a brain\'s wiki pages, case-insensitive. Takes a phrase, a question, or a single term: the query is split into words and pages are ranked by how many of them they carry, rare words counting most, so "who owns the referral program" works as well as "referral". Returns the best matching lines, best page first, each with its page path and line number; a page whose status says it is deprecated or archived ranks lower and is marked "no longer current". By default it searches the brain you are in. When you are not sure which brain holds something, pass scope: "org" to search every brain you can reach in this brain\'s organization, or scope: "all" to search across all your organizations; the best pages come first whichever brain they are in, every result names its brain, and a page its brain declares as the source for a subject in the query is marked with it. For the full list of declared sources use validate with focus "ownership". Pass a structuredContent.references entry unchanged to read_page for an exact, access-checked read. Results from other brains are served from the search index and can lag a very recent edit there; read_page on any hit always returns the authoritative page.',
			inputSchema: z.object({
				brain: brainArg,
				records: recordSearch
					.optional()
					.describe(
						'Query one record table instead of pages. Use inclusive dates, exact field filters and optional grouping.'
					),
				query: z.string().min(2).optional().describe('Required for page search. Omit for records.'),
				prefix: z
					.string()
					.optional()
					.describe(
						'Restrict to a path prefix, e.g. "internal/frameworks/". Defaults to all content.'
					),
				scope: z
					.enum(['brain', 'org', 'all'])
					.optional()
					.describe(
						'"brain" (default) searches one brain: the one named by `brain`, else the active one. "org" searches the brains you can reach in that brain\'s organization. "all" searches every brain you can reach, in any organization. With "org" and "all" each result names its brain. Prefer "org" when the work belongs to one organization: it keeps other organizations\' pages out of the results.'
					),
				expect: z
					.string()
					.optional()
					.describe(
						'Path of the page that SHOULD answer this query. Adds a line saying where it ranked and what beat it, without changing the results. Use it to check that a page is findable by the questions it owns, and to see whether a retitle helped. Measured against the brain you are in.'
					)
			})
		},
		async ({ query, prefix, brain, scope, expect, records }) => {
			const ctx = await getContext({ brain });
			const across = scope === 'org' || scope === 'all' ? scope : undefined;
			if (records) {
				if (query !== undefined || prefix !== undefined || across || expect !== undefined)
					return fail('For records omit query, prefix, expect and cross-brain scope.');
				return searchRecords(ctx, records);
			}
			if (!query) return fail('Supply query for pages or records for dated occurrences.');
			const { store, locator, config, brainId, index } = ctx;
			// FRESHNESS IS PER BRAIN, and only the brain you are in keeps it. ensureFresh
			// costs one branchRevision per brain, plus a full reindex for any whose HEAD
			// moved since it was last touched, which for a rarely-opened brain is the
			// common case rather than the rare one. Fanning that out would spend N
			// subrequests and an unbounded reindex before answering. So the other brains
			// are served from whatever is indexed, and the result says so. A read_page on
			// any hit resolves the authoritative blob anyway, and slightly stale discovery
			// followed by a fresh read is correct behaviour for a search.
			const { truncated } = await index.ensureFresh(store, locator, config);

			const targets = await searchTargets(ctx, across && deps, across);
			const wide = targets.length > 1;
			const byKey = new Map(targets.map((t) => [t.key, t]));

			// The per-page cap is what keeps breadth: without it one page with a common
			// term takes the whole budget and every other page is invisible, which on a
			// large brain is the difference between a search and a lucky sort order.
			const opts = { max: 50, perPage: 3 };
			// A per-brain budget only when there is more than one brain; with one, the two
			// limits collapse and the result is identical to the single-brain search.
			const perBrain = wide ? 15 : opts.max;
			const found = await searchBrains(
				targets.map((t) => ctx.openIndex(t.key)),
				query,
				prefix,
				{ perBrain, total: opts.max, perPage: opts.perPage }
			);
			const { terms } = found;
			const owners = across
				? await askedOwners(ctx, deps, query, [...new Set(found.hits.map((h) => h.brainId))])
				: { byBrain: new Map<string, OwnershipState>(), unread: 0 };
			const ownsAt = (h: { brainId: string; path: string }) => {
				const owns = ownedSubjects(owners.byBrain.get(h.brainId), h.path);
				return owns.length ? { owns } : {};
			};
			// Structured hits ride along for UI consumers (the brain MCP App); the text
			// block stays the source of truth for chat/agent consumers. Both carry the
			// brain, because a result set that does not say where each line came from is
			// how one client's material gets quoted into another client's conversation.
			const hits = found.hits.map((h) => ({
				path: h.path,
				line: h.line,
				text: h.text,
				...(h.retired ? { retired: true } : {}),
				...ownsAt(h),
				brain: byKey.get(h.brainId)?.handle ?? h.brainId,
				brainLabel: byKey.get(h.brainId)?.label ?? h.brainId
			}));

			// Naming the terms is the difference between "the brain does not say" and
			// "I asked the wrong question". A model that gets a bare no-match rephrases
			// blindly; one that can see the query was reduced to two words can tell
			// which two missed.
			const searched = terms.join(', ');
			const note =
				searched && searched !== query.trim().toLowerCase() ? ` Searched: ${searched}.` : '';

			// `expect` measures the retrieval path rather than changing it: the results
			// are identical with and without it. It answers the one question a rewrite
			// otherwise cannot check — did the page that owns this question come back,
			// and did it come back first. A path names a page in ONE brain, so under
			// fan-out the probe reads the active brain's own ranking rather than the
			// merged list, where another brain's hits would count as things that beat it.
			const here = found.perBrain.get(brainId);
			const probe = expect && here ? scoreProbe(query, expect, here.hits, perBrain) : null;
			const probeNote = probe ? `\n\n${describeProbe(probe)}` : '';

			const where = wide
				? ` across ${targets.length} brains${across === 'org' ? ' in this organization' : ''}`
				: '';
			if (hits.length === 0) {
				return {
					...ok(
						`No matches for "${query}"${where}.${note}${probeNote}${truncationNote(truncated)}`
					),
					structuredContent: {
						hits: [],
						...(across ? { references: [] } : {}),
						terms,
						pagesMatched: 0,
						probe,
						scope: wide && across ? across : 'brain'
					} satisfies SearchWire
				};
			}
			const capped = found.budgetHit ? ` (the top ${opts.max})` : '';
			// Keep attribution on every hit of a cross-brain search, including when only one brain is available.
			const lines = hits
				.map(
					(h) =>
						(across ? `${h.brainLabel} [${h.brain}] · ` : '') +
						(h.owns
							? `declared source for ${h.owns.map((s) => JSON.stringify(s)).join(', ')} · `
							: '') +
						(h.retired ? 'no longer current · ' : '') +
						`${h.path}:${h.line}: ${h.text}`
				)
				.join('\n');
			const references = across
				? [
						...new Map(
							hits.map(({ brain, path }) => [
								brain + '\0' + path,
								{ brain, path, exact: true as const }
							])
						).values()
					]
				: undefined;
			// A declared page that did not make the results is still the place to look.
			const missing = [...owners.byBrain].flatMap(([key, state]) =>
				'problem' in state
					? []
					: state.owns
							.filter(
								(o) =>
									!found.hits.some((h) => h.brainId === key && ownsAt(h).owns?.includes(o.subject))
							)
							.map(
								(o) =>
									`\n${byKey.get(key)?.label ?? key} [${byKey.get(key)?.handle ?? key}] declares ${o.path} as the source for ${JSON.stringify(o.subject)}; it is not among these results.`
							)
			);
			const declared =
				missing.join('') +
				(owners.unread
					? `\nWhich pages are declared sources could not be read for ${owners.unread} brain(s).`
					: '');
			const pagesShown = references?.length ?? here?.pagesShown ?? 0;
			const elision = wide
				? `\nOther brains are searched from the index. Use read_page with the bracketed brain, path and exact: true for the live source.`
				: here
					? elisionNote(here, opts)
					: '';
			return {
				...ok(
					`${hits.length} match(es)${capped} for "${query}"${where} across ${pagesShown} page(s), best first${wide ? ', whichever brain they are in' : ''}.${note}${declared}\n${lines}` +
						`${elision}${probeNote}${truncationNote(truncated)}`
				),
				structuredContent: {
					hits,
					...(references ? { references } : {}),
					terms,
					pagesMatched: found.pagesMatched,
					probe,
					scope: wide && across ? across : 'brain'
				} satisfies SearchWire
			};
		}
	);
}
