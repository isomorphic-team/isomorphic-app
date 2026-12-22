// validate: what is wrong with a brain and what is open in it. One function per focus; the
// checks themselves are pure and live in src/lib/.

import {
	datedItemOf,
	inboxKinds,
	organizationInbox,
	readInboxes,
	reviewInbox,
	type BrainInbox
} from './review-inbox.ts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { todayIso } from '../lib/wiki.ts';
import { isContentPath } from '../lib/brain-config.ts';
import { draftCount, draftSummary } from '../lib/pending-records.ts';
import { INBOX_DAYS_AHEAD } from '../lib/dated-items.ts';
import { sinceDue } from '../lib/since-due.ts';
import { reconsiderations, reconsiderReport } from '../lib/reconsider.ts';
import { ownershipReport } from './ownership-report.ts';
import { subject as ownershipSubject } from '../lib/ownership.ts';
import { weeklyReview } from '../lib/weekly-review.ts';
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
import { brokenLinkReport } from '../lib/advisories.ts';
import { LINKS_NOT_READ, uncheckedLinksNote } from '../lib/brain-links.ts';
import { detectionSection } from '../lib/policy-guard.ts';
import { roleAtLeast } from '../lib/orgs.ts';
import { readCoverage } from '../lib/policy-store.ts';
import { brainArg, fail, ok } from './shared.ts';
import { truncationNote } from '../lib/change-record.ts';
import {
	contradictionCoverage,
	readContradictionPass,
	readContradictionPassAcross
} from '../lib/review-checks.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import type { BrainContext, GetContext } from './brain-context.ts';
import {
	type LibrarianDeps,
	searchTargets,
	reachableBrains,
	linksBetweenBrains
} from './brain-reach.ts';
import { degraded } from '../lib/degraded.ts';

// The last line of every `validate` reply: the way to show the same open list as a screen.
const VIEW_REVIEW_HINT = '\n\nIf the person asked to see or review what is open, call view_review.';

interface InboxArgs {
	kind?: (typeof inboxKinds)[number];
	limit?: number;
	after?: string;
	owner?: string;
	days: number;
}

const MAX_DAYS_AHEAD = 366;
const NO_CALLER =
	'This connection does not say who is asking. Pass owner with the name the pages use.';

const asksForCaller = (owner?: string) => owner?.toLowerCase() === 'me';

// Whose items to list. "me" is the signed-in person's name, or the part of their address
// that names them.
function ownerNames(owner: string | undefined, { author }: BrainContext) {
	if (!owner) return {};
	return {
		owner,
		ownerNames: asksForCaller(owner)
			? [author?.name, author?.email?.split('@')[0]].filter((n): n is string => !!n)
			: [owner]
	};
}

// This caller's own unreviewed harvest drafts. A temporary queue failure must not block an
// unrelated validation, so it counts as null and the reply says so.
async function pendingDrafts({
	role,
	db,
	brainId,
	actorUserId
}: BrainContext): Promise<number | null> {
	return role === 'viewer'
		? 0
		: draftCount({ db, brainId, actorUserId }).catch((e) => degraded('draft_count', e, null));
}

// The brain's open findings, as this caller may see them.
function loadOpen(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	input: Pick<
		Parameters<typeof openFindings>[0],
		'graph' | 'recordsPending' | 'imports' | 'inboxDays'
	>
) {
	return openFindings({
		store: ctx.store,
		locator: ctx.locator,
		config: ctx.config,
		db: ctx.db,
		brainId: ctx.brainId,
		index: ctx.index,
		role: ctx.role,
		actorUserId: ctx.actorUserId,
		orgId: ctx.orgId,
		orgRole: ctx.orgRole,
		policySecret: ctx.policySecret,
		reachable: (ids) => reachableBrains(ids, deps, ctx.openIndex),
		...input
	});
}

// Everything a brain's inbox lists, read from its live revision with this caller's role on it.
export async function loadInbox(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	days: number
): Promise<BrainInbox> {
	const { store, locator, config, index } = ctx;
	const pending = await pendingDrafts(ctx);
	const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
	const graph = await index.graph(config);
	const across = await linksBetweenBrains(ctx, graph.pages, deps);
	const open = await loadOpen(ctx, deps, {
		graph,
		recordsPending,
		inboxDays: days
	}).catch((e) => {
		degraded('inbox_findings', e);
		throw new Error('Could not load the Review inbox. Retry before drawing conclusions.');
	});
	const unread = [across.failed && LINKS_NOT_READ, pending === null && DRAFTS_NOT_READ].filter(
		(s): s is string => !!s
	);
	return {
		brainId: ctx.brainId,
		handle: ctx.activeBrain.id,
		open: { ...open, warnings: [...(open.warnings ?? []), ...unread] },
		pending: pending ?? 0,
		broken: graph.broken.length + across.broken.length,
		truncated,
		recordsPending
	};
}

// The caller's own harvest batches awaiting review.
async function pendingReport({ db, brainId, actorUserId, role }: BrainContext) {
	const batches = role === 'viewer' ? [] : await draftSummary({ db, brainId, actorUserId });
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

// The unanswered bullets of the questions page.
async function questionsReport({ store, locator, config, index }: BrainContext) {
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
		questions ? questionBlock(questions).trimStart() : `No open questions in ${QUESTIONS_PATH}.`
	);
}

// Claims that recent tests keep challenging.
async function reconsiderClaims({ store, locator, config, index }: BrainContext) {
	const state = await index.ensureFresh(store, locator, config);
	if (state.recordsPending)
		return fail('Records are still indexing. Retry before drawing conclusions.');
	const report = await reconsiderations(index, todayIso());
	const ledger = await readDismissals(store, locator);
	const result = reconsiderReport(report, ledger);
	return ok(result.text + truncationNote(state.truncated), result.data);
}

// Commitments and dates due, without the maintenance checks.
async function dueReport({ store, locator, config, index }: BrainContext) {
	const { truncated } = await index.ensureFresh(store, locator, config);
	return ok((await focusedDue({ store, locator, config, index })) + truncationNote(truncated));
}

const DRAFTS_NOT_READ = 'Your pending harvest drafts could not be counted. Repeat the call.';

// The line saying this caller has drafts no total counts, or ''.
async function draftNote(ctx: BrainContext): Promise<string> {
	const count = await pendingDrafts(ctx);
	if (count === null) return `\n\n${DRAFTS_NOT_READ}`;
	return count
		? '\n\nYou have ' +
				count +
				(count === 1 ? ' pending harvest draft' : ' pending harvest drafts') +
				' across all dates. Excluded from totals. Use validate with focus: "pending" to review.'
		: '';
}

// Seven days of records and meeting candidates.
async function weekReport(ctx: BrainContext, weekEnding = todayIso()) {
	const { store, locator, config, index } = ctx;
	const draftHint = await draftNote(ctx);
	const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
	if (recordsPending)
		return ok(
			'Weekly review incomplete. Records are still indexing. Run the same review again to continue. No totals reported.' +
				draftHint
		);
	return ok((await weeklyReview(index, weekEnding)) + truncationNote(truncated) + draftHint);
}

// One brain's inbox, or the evidence behind one of its findings.
async function inboxReport(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	{ kind, limit, after, owner, days, finding }: InboxArgs & { finding?: string }
) {
	if (asksForCaller(owner) && !ctx.author) return fail(NO_CALLER);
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
		...ownerNames(owner, ctx),
		limit,
		after,
		finding,
		since: since && { ...since, partial: since.partial || !!inbox.recordsPending }
	});
}

// The inbox of every brain the caller can open in one brain's organization, as one list.
async function organizationReport(
	getContext: GetContext,
	deps: LibrarianDeps | undefined,
	{ brain, kind, limit, after, owner, days }: InboxArgs & { brain?: string }
) {
	const home = await getContext({ brain, exact: !!after });
	if (asksForCaller(owner) && !home.author) return fail(NO_CALLER);
	// One read of the caller's brain list serves every brain's report.
	const list = await deps?.listBrains?.().catch((e) => degraded('inbox_list_brains', e, null));
	const shared = { ...deps, listBrains: list ? async () => list : undefined };
	const targets = (await searchTargets(home, shared, 'org')).targets.map((t) => ({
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
		...ownerNames(owner, home),
		limit,
		after
	});
}

// The tool pages (under tools/) that can't register (a malformed ```tool block, an unknown
// op, a duplicate name), so an author sees why a tool is missing from the list.
async function toolPageProblems(
	{ store, locator }: BrainContext,
	indexed: { path: string }[]
): Promise<string> {
	let toolNotes: string[] = [];
	try {
		const toolPaths = indexed.filter((p) => isToolPagePath(p.path)).map((p) => p.path);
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
	} catch (e) {
		// Malformed-tool reporting never blocks link validation.
		return degraded(
			'tool_page_problems',
			e,
			'\n\nCustom tool pages could not be checked. Repeat the call.'
		);
	}
	return toolNotes.length
		? `\n\n${toolNotes.length} custom tool page(s) won't register — fix them, then reconnect:\n${toolNotes.join('\n')}`
		: '';
}

// Data-policy detections and check coverage, for brain admins. An unreadable table costs
// the caller this section, not the report.
async function policyCoverage(
	{ db, brainId, config, role, consolidate }: BrainContext,
	openPolicy: number | null
): Promise<string> {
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
	} catch (e) {
		// Link validation stands alone. Only an admin sees this section, so only they are told.
		degraded('policy_coverage', e);
		if (roleAtLeast(role, 'admin'))
			policyText += '\n\nCheck coverage could not be read. Repeat the call.';
	}
	return policyText;
}

const FINDINGS_NOT_READ =
	'Findings, due dates and open questions could not be read, so this report covers links only. Repeat the call before concluding that nothing is open.';

// The report with no focus: broken links, then everything advisory.
async function fullReport(ctx: BrainContext, deps: LibrarianDeps | undefined) {
	const { store, locator, config, index } = ctx;
	const draftHint = await draftNote(ctx);
	const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
	const resolved = await index.graph(config);
	const across = await linksBetweenBrains(ctx, resolved.pages, deps);
	const broken = [...resolved.broken, ...across.broken];

	// Read apart from the findings: it catches its own errors, so a failure there cannot
	// drop its lines.
	const imports = await readImportLedgers(store, locator, config);
	const pendingText = imports.notes.length ? `\n\n${imports.notes.join('\n\n')}` : '';
	// Every link that resolved to no page (see loadResolvedGraph), reported in
	// two sections: files that aren't there, and names that match no page.
	const problemSections = brokenLinkReport(broken, resolved.pages);
	const problemCount = broken.length;
	const pageCount = resolved.pages.length;

	const toolText = await toolPageProblems(ctx, resolved.pages);

	// A failure here never takes link validation with it, but the report says what is missing:
	// without that line a brain whose findings could not be read looks like a clean one.
	let incomplete = '';
	let findingsText = '';
	let comingDueText = '';
	let openPolicy: number | null = null;
	try {
		const open = await loadOpen(ctx, deps, { graph: resolved, recordsPending, imports });
		({ findingsText, comingDueText } = renderOpenFindings(open));
		openPolicy = open.openPolicy;
		if (open.warnings?.length) incomplete = `\n\n${open.warnings.join('\n')}`;
	} catch (e) {
		degraded('open_findings', e);
		incomplete = `\n\n${FINDINGS_NOT_READ}`;
	}

	const policyText = await policyCoverage(ctx, openPolicy);
	const extras = `${incomplete}${uncheckedLinksNote(across.unchecked, across.failed)}${truncationNote(truncated)}${comingDueText}${draftHint}${pendingText}${toolText}${findingsText}${policyText}${VIEW_REVIEW_HINT}`;
	if (problemCount === 0) {
		return ok(`Checked ${pageCount} page(s) — no broken links.${extras}`);
	}
	return ok(
		`Checked ${pageCount} page(s) — ${problemCount} broken link(s):\n\n${problemSections.join('\n\n')}${extras}`
	);
}

export function registerValidateTool(
	server: McpServer,
	getContext: GetContext,
	deps?: LibrarianDeps
) {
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
			if (scope === 'org')
				return organizationReport(getContext, deps, { brain, kind, limit, after, owner, days });

			const ctx = await getContext({ brain, exact: !!after });
			switch (focus) {
				case 'inbox':
					return inboxReport(ctx, deps, { kind, limit, after, owner, days, finding });
				case 'pending':
					return pendingReport(ctx);
				case 'questions':
					return questionsReport(ctx);
				case 'reconsider':
					return reconsiderClaims(ctx);
				case 'week':
					return weekReport(ctx, weekEnding);
				case 'due':
					return dueReport(ctx);
				case undefined:
					return fullReport(ctx, deps);
			}
		}
	);
}
