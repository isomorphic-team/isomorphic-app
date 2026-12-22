// review_brain: the deep, slow passes that feed validate's report, one budgeted step per
// call. Deciding what may run lives in src/lib/review-checks.ts.

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { brainArg, fail, ok } from './shared.ts';
import type { BaselineStepWire } from '../lib/tool-payloads.ts';
import { advanceBaseline, baselineStepText } from '../lib/policy-baseline.ts';
import {
	REVIEW_CHECKS,
	resolveComparison,
	againstIs,
	orgChecksRefusal,
	AGAINST_ORGANIZATION,
	unopenedNote,
	type Comparison,
	reviewCheckRefusal
} from '../lib/review-checks.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import type { LibrarianDeps } from './brain-reach.ts';
import type { GetContext } from './brain-context.ts';

export function registerReviewBrainTool(
	server: McpServer,
	getContext: GetContext,
	deps?: LibrarianDeps
) {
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
				return ok(step.text, { ...step.wire });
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
				return ok(step.text + unopenedNote(compared?.unopened ?? []), { ...step.wire });
			}
			const baseline = await advanceBaseline({
				db: ctx.db,
				store: ctx.store,
				repo: ctx.locator,
				config: ctx.config,
				scope: { brainId: ctx.brainId, orgId: ctx.orgId, actorUserId: ctx.actorUserId }
			});
			const { status, filesScanned, filesSkipped, detections } = baseline;
			return ok(baselineStepText(baseline), {
				baseline: { status, filesScanned, filesSkipped, detections }
			} satisfies BaselineStepWire);
		}
	);
}
