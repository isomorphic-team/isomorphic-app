// sync_records — the non-destructive bulk importer (FR-3, derived-views PRD
// Phase 3). The planner (src/lib/brain-import.ts) holds the semantics; this
// tool gathers its inputs and lands the plan through the standard write path:
//
//   ensureFresh → discover claimed pages via the frontmatter index → fetch
//   those pages' AUTHORITATIVE blobs → plan → one commitOrPR bundle
//   (pages + ledger + changelog), PR/auto-merge per the brain's writeMode.
//
// Chunking contract: records arrive in batches of ≤ MAX_RECORDS_PER_CALL; any
// call MAY carry the source's complete key `manifest`, which is what enables
// deletion PROPOSALS (never deletes). Typical run: N chunk calls, the last one
// carrying the manifest. Every call is independently safe and idempotent.

import type { McpServer } from '@modelcontextprotocol/server';
import {
	canDecideFinding,
	deletePolicyDismissals,
	dismissPolicyFinding,
	isPolicyKey,
	expandClusterDecisions,
	answerLinkedFindings,
	linkedAnswers,
	readFindings
} from '../lib/review-queue.ts';
import { reconsiderations } from '../lib/reconsider.ts';
import type { JudgmentContext } from '../lib/findings.ts';
import { z } from 'zod';
import {
	plan,
	planDecisions,
	parseLedger,
	serializeLedger,
	ledgerPath,
	SOURCE_KEY_FIELD,
	SOURCE_KEYS_FIELD,
	type ClaimedPage,
	type ImportDecision,
	type ImportRecord
} from '../lib/brain-import.ts';

import { commitOpts } from '../lib/change-record.ts';
import { hasViews, renderViews, buildViewContext } from '../lib/views.ts';
import { insertLogEntry, todayIso } from '../lib/wiki.ts';
import { isContentPath, logPathOf } from '../lib/brain-config.ts';
import {
	isImportKey,
	parseImportKey,
	parseReviewLedger,
	serializeReviewLedger,
	dismissFinding,
	undismissFinding,
	REVIEW_LEDGER_PATH
} from '../lib/findings.ts';
import type { BrainContext } from './brain-context.ts';
import type { TenantOpts } from '../lib/orgs.ts';
import { brainArg, fail, ok } from './shared.ts';
import { captureRecords } from './record-capture.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import { degraded } from '../lib/degraded.ts';

const MAX_RECORDS_PER_CALL = 200;

// Keys the importer itself owns — a source may never write them via `fields`.
const RESERVED_FIELDS = new Set([SOURCE_KEY_FIELD, SOURCE_KEYS_FIELD, 'updated']);

export function registerImportTools(
	server: McpServer,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>
) {
	server.registerTool(
		'sync_records',
		{
			...toolAnnotations('Sync records from an external source', 'destructive'),
			description:
				'For dated occurrences, read the Record Table declaration and pass its path as table, a stable source id and up to ten records with key and fields. For unattended harvests use stage: true to hold drafts privately. Find them via validate focus pending. Preview first. Pass review: true for per-item confirmation in a supported MCP form. To correct admitted rows, reuse table, source and original keys with correct: true and changed fields only. Never turn a skipped or declined item into a page. Omit source_owned. For page imports, non-destructively upsert a batch of keyed records from an external source (spreadsheet, CRM…) into the brain. Creates new pages, updates ONLY the declared source-owned frontmatter on existing pages (found by source_key, wherever they moved), and never touches human-written prose, human-added fields, or pages. Deletions are only ever PROPOSED (pass the full key manifest to detect them). Send large imports in batches; include `manifest` on the final call. Re-running with unchanged data is a no-op.',
			inputSchema: z.object({
				brain: brainArg,
				table: z
					.string()
					.optional()
					.describe(
						'Record Table declaration path, e.g. wiki/records/calls.md. Omit for page imports.'
					),
				source: z
					.string()
					.regex(/^[a-z0-9][a-z0-9_-]*$/)
					.describe('Stable id of the source feed, e.g. "contacts-spreadsheet".'),
				records: z
					.array(
						z.object({
							key: z.string().describe('Stable identity from the source (email, row id…).'),
							path: z
								.string()
								.optional()
								.describe('Where to create the page on FIRST import (ignored for updates).'),
							fields: z
								// zod 4 wants the key schema named; without it the value widens to
								// unknown and stops matching ImportRecord's fields.
								.record(z.string(), z.union([z.string(), z.array(z.string())]))
								.describe(
									'Table fields include occurred_at (YYYY-MM-DD). Use strings and arrays of wikilinks. Send records: [] to inspect columns. Page imports write source-owned frontmatter only.'
								),
							body: z.string().optional().describe('Initial body markdown (create only).')
						})
					)
					.max(MAX_RECORDS_PER_CALL)
					.describe(`This batch of records (max ${MAX_RECORDS_PER_CALL} per call).`),
				check_keys: z
					.array(z.string())
					.min(1)
					.max(100)
					.optional()
					.describe(
						'Read-only harvest check. Pass table, source, records: [] and up to 100 stable keys. Extract only needed keys. Recorded, queued and duplicate keys need no extraction. Suppressed keys are counted only.'
					),
				source_owned: z
					.array(z.string())
					.min(1)
					.optional()
					.describe(
						'Required for page imports. Frontmatter keys the source owns and may update, e.g. ["title","email"].'
					),
				manifest: z
					.array(z.string())
					.optional()
					.describe(
						"The source's COMPLETE key set. When present, keys previously imported but now absent are reported as proposed deletions (never deleted)."
					),
				adopt_existing: z
					.boolean()
					.optional()
					.describe(
						'Bind records to EXISTING unclaimed pages at their paths (merge source-owned fields, add the key, keep the body) instead of erroring. For adopting a brain that predates import keys. Default false.'
					),
				correct: z
					.boolean()
					.optional()
					.describe(
						'Patch existing table rows only. Keep omitted fields. Clear an optional field with []. Preview before review: true. No staging or insertion.'
					),
				stage: z
					.boolean()
					.optional()
					.describe(
						'Unattended table harvest only. Keep derived fields for your review for 30 days without admitting rows. Omit review.'
					),
				pending_batch: z
					.string()
					.uuid()
					.optional()
					.describe(
						'Resume your batch from validate focus pending. Repeat table and source, send records: [], add review: true to decide in a form.'
					),
				review: z
					.boolean()
					.optional()
					.describe(
						'Table mode only. Ask the person to save, skip or suppress each proposed row. Default preview only.'
					),
				dry_run: z.boolean().optional().describe('Plan and report only — no write. Default false.')
			})
		},
		async (
			{
				table,
				source,
				records,
				correct,
				stage,
				pending_batch,
				check_keys,
				source_owned,
				manifest,
				adopt_existing,
				dry_run,
				brain,
				review
			},
			{ mcpReq }
		) => {
			const ctx = await getContext({ requires: 'editor', brain });
			const { index, store, locator, config, author } = ctx;

			if (config.sourceOfTruth === 'source') {
				return fail(
					'This brain declares sourceOfTruth: "source", which is not supported yet — the importer only implements app-authored semantics (curation wins). Remove the declaration to import.'
				);
			}
			if (correct && (!table || !records.length || stage || pending_batch || check_keys))
				return fail(
					'Correct existing table rows separately. Supply table, source and keyed field patches only.'
				);
			if ((stage !== undefined || pending_batch) && !table)
				return fail('Drafts require a record table.');
			if (stage && (pending_batch || review || check_keys || !records.length))
				return fail('Stage nonempty proposals separately from review or key checks.');
			if (pending_batch && (records.length || check_keys))
				return fail('Resume with records: [] and no check_keys.');
			if (check_keys && (!table || records.length || review))
				return fail('Use check_keys with table and records: [] only. Omit review.');
			if (table !== undefined) {
				if (source_owned !== undefined || manifest !== undefined || adopt_existing !== undefined)
					return fail('Do not combine table capture with page import options.');
				const envelope = mcpReq.envelope as Record<string, unknown> | undefined;
				const caps = envelope?.['io.modelcontextprotocol/clientCapabilities'] as
					{ elicitation?: { form?: unknown } } | undefined;
				return captureRecords(ctx, table, source, records, {
					correct: !!correct,
					stage: !!stage && !dry_run,
					batch: pending_batch,
					checkKeys: check_keys,
					review: !!review && !dry_run,
					forms: !!caps?.elicitation?.form,
					responses: mcpReq.inputResponses
				});
			}
			if (review !== undefined) return fail('Only use review with a table declaration.');
			if (!source_owned)
				return fail('Page imports require source_owned. For dated records supply table instead.');
			const reserved = source_owned.filter((k) => RESERVED_FIELDS.has(k));
			if (reserved.length) {
				return fail(`source_owned may not include importer-managed keys: ${reserved.join(', ')}.`);
			}
			// Strip reserved keys from record fields — a source can't claim keys or
			// forge bindings through the fields bag.
			const cleanRecords: ImportRecord[] = records.map((r) => ({
				...r,
				fields: Object.fromEntries(
					Object.entries(r.fields).filter(([k]) => !RESERVED_FIELDS.has(k))
				)
			}));
			const badPath = cleanRecords.find(
				(r) => r.path && !isContentPath(r.path.trim().replace(/^\/+/, ''), config)
			);
			if (badPath) {
				return fail(
					`Record "${badPath.key}" targets "${badPath.path}", which is outside this brain's editable content.`
				);
			}

			// Freshness first — key discovery and diffs must reflect repo HEAD.
			await index.ensureFresh(store, locator, config);

			// Which pages claim which keys (source_key / source_keys frontmatter,
			// straight from the index — discovery only, never the diff basis).
			const allFields = await index.allFields();
			const claimsByPath = new Map<string, string[]>();
			for (const [path, fields] of allFields) {
				const keys = [
					...(fields.get(SOURCE_KEY_FIELD) ?? []),
					...(fields.get(SOURCE_KEYS_FIELD) ?? [])
				];
				if (keys.length) claimsByPath.set(path, keys);
			}

			// Authoritative blobs for pages matched by THIS batch's records (the ones
			// we may diff/rewrite), plus — in adopt mode — existing unclaimed pages
			// at record paths. Deletion detection needs only paths+keys.
			const recordKeys = new Set(cleanRecords.map((r) => r.key.trim()));
			const matchedPaths = new Set(
				[...claimsByPath].filter(([, keys]) => keys.some((k) => recordKeys.has(k))).map(([p]) => p)
			);
			const base = await store.writeBase(locator, config);
			const tree = await store.listTree(locator, base);
			const treePaths = new Set(tree.map((e) => e.path));
			const existingPaths = new Set([...treePaths].filter((p) => isContentPath(p, config)));
			const adoptPaths = new Set<string>();
			if (adopt_existing) {
				for (const r of cleanRecords) {
					const p = r.path?.trim().replace(/^\/+/, '');
					if (p && existingPaths.has(p) && !claimsByPath.has(p)) adoptPaths.add(p);
				}
			}
			const { pages: matchedPages } = await store.fetchPages(
				locator,
				tree.filter((e) => matchedPaths.has(e.path) || adoptPaths.has(e.path))
			);
			const contentByPath = new Map(matchedPages.map((p) => [p.path, p.content]));
			const claimed: ClaimedPage[] = [...claimsByPath].map(([path, keys]) => ({
				path,
				keys,
				content: contentByPath.get(path) ?? '' // deletion-only pages need no content
			}));
			const adoptable = adopt_existing
				? new Map([...adoptPaths].map((p) => [p, contentByPath.get(p) ?? '']))
				: undefined;

			// The source's ledger — importer-owned state in the repo.
			const ledgerFile = await store.readFile(locator, ledgerPath(source), base.id);
			let ledger;
			try {
				ledger = parseLedger(ledgerFile?.content ?? null);
			} catch {
				return fail(
					`The import ledger (${ledgerPath(source)}) is corrupt. Fix or delete it before importing — proceeding without it could resurrect pages your team deliberately removed.`
				);
			}

			const p = plan({
				records: cleanRecords,
				manifest,
				sourceOwned: source_owned,
				claimed,
				ledger,
				existingPaths,
				adoptable
			});

			const adoptedCount = p.writes.filter((w) => w.kind === 'adopt').length;
			const summary = [
				`${p.writes.filter((w) => w.kind === 'create').length} created`,
				`${p.writes.filter((w) => w.kind === 'update').length} updated`,
				...(adoptedCount ? [`${adoptedCount} adopted`] : []),
				`${p.unchanged.length} unchanged`,
				...(p.suppressed.length ? [`${p.suppressed.length} suppressed`] : []),
				...(p.errors.length ? [`${p.errors.length} error(s)`] : [])
			].join(', ');
			const decisions = [
				...p.needsDecision.map((d) => `- "${d.key}": ${d.reason}`),
				...p.proposedDeletions.map(
					(d) =>
						`- "${d.key}" (${d.path}) is no longer in the source — delete it, or keep it and suppress the key`
				)
			];
			const decisionText = decisions.length
				? `\n\nNeeds a human decision (nothing was changed for these):\n${decisions.join('\n')}`
				: '';
			const structured = {
				source,
				created: p.writes
					.filter((w) => w.kind === 'create')
					.map((w) => ({ key: w.key, path: w.path })),
				updated: p.writes
					.filter((w) => w.kind === 'update')
					.map((w) => ({ key: w.key, path: w.path, changedFields: w.changedFields })),
				adopted: p.writes
					.filter((w) => w.kind === 'adopt')
					.map((w) => ({ key: w.key, path: w.path, changedFields: w.changedFields })),
				unchanged: p.unchanged.length,
				suppressed: p.suppressed,
				needsDecision: p.needsDecision,
				proposedDeletions: p.proposedDeletions,
				errors: p.errors
			};

			const ledgerChanged = serializeLedger(p.ledgerAfter) !== serializeLedger(ledger);
			if (dry_run || (p.writes.length === 0 && !ledgerChanged)) {
				const label = dry_run
					? 'Dry run — nothing written.'
					: 'Everything is already in sync — nothing to write.';
				return ok(`${label} ${summary}.${decisionText}`, { ...structured, dryRun: !!dry_run });
			}

			// Regenerate view snapshots on the way through, like every write path.
			let writes = p.writes.map((w) => ({ path: w.path, content: w.content }));
			if (writes.some((w) => hasViews(w.content))) {
				try {
					const viewCtx = await buildViewContext(index, config);
					writes = await Promise.all(
						writes.map(async (w) =>
							hasViews(w.content)
								? { ...w, content: (await renderViews(w.content, w.path, viewCtx)).snapshotted }
								: w
						)
					);
				} catch (e) {
					// fail-open: unsnapshotted content is still correct content
					degraded('import_view_snapshots', e);
				}
			}
			if (ledgerChanged) {
				writes.push({ path: ledgerPath(source), content: serializeLedger(p.ledgerAfter) });
			}
			const log = await store.readFile(locator, logPathOf(config), base.id);
			if (log && p.writes.length) {
				writes.push({
					path: logPathOf(config),
					content: insertLogEntry(log.content, todayIso(), `Imported from "${source}": ${summary}.`)
				});
			}

			const outcome = await store.commitOrPR(locator, {
				...commitOpts(config, author),
				message: `Import from ${source}: ${summary}\n\nNon-destructive sync — source-owned fields only; deletions proposed, not applied.`,
				writes,
				base,
				branchPrefix: 'isomorphic/import',
				prTitle: `Import from ${source}`,
				prBody: `Upsert ${p.writes.length} page(s) from source \`${source}\` (${summary}). Human content untouched; deletions only proposed. Via the Isomorphic brain tools.`
			});

			const landed =
				outcome.prUrl && !outcome.merged
					? outcome.autoMergeEnabled
						? ` It will merge automatically once checks pass: ${outcome.prUrl}`
						: ` Review and merge it here: ${outcome.prUrl}`
					: '';
			return ok(`Imported from "${source}": ${summary}.${landed}${decisionText}`, {
				...structured,
				prUrl: outcome.prUrl
			});
		}
	);

	server.registerTool(
		'resolve',
		{
			...toolAnnotations('Record a decision about a finding', 'destructive'),
			description:
				'`resolve` answers the findings `validate` reports, durably, so they stop being re-raised. Every finding validate prints carries a `[key]`; pass that key here with what you decided. For a CONSOLIDATION or STRUCTURE finding (a page nothing links to, a mixed folder-note convention, wikilink portability, a missing `type:`): "dismiss" records that the shape is deliberate and validate stops reporting it, and "undismiss" reverses that. For an IMPORT finding (a key a sync_records run could not decide alone): "delete" removes the page a proposed deletion pointed at, "alias" binds the key onto a surviving page (how a consolidation claims a duplicate\'s identity), "suppress" never imports the key again, and "recreate" forgets it so the next sync makes its page fresh. For a POLICY finding (sensitive data detected in a file): an admin can "dismiss" a false positive, which covers the values in the file now, so a new or changed value raises it again; removing the data closes it without a decision. Dismissing is not a fix and never edits a page — it records that a human looked and chose this. Broken links have no key and cannot be resolved; fix them instead.',
			inputSchema: z.object({
				brain: brainArg,
				decisions: z
					.array(
						z.object({
							finding: z
								.string()
								.describe('The `[key]` validate printed for this finding, copied exactly.'),
							action: z.enum(['dismiss', 'undismiss', 'delete', 'alias', 'suppress', 'recreate']),
							why: z
								.string()
								.optional()
								.describe(
									'For "dismiss": give the person’s reason. For challenged claims this is recalled on later reads. Never infer a reason. Recorded in the brain so the next reader knows it was a decision rather than an oversight.'
								),
							seen_detections: z
								.number()
								.int()
								.optional()
								.describe(
									'For dismissing a policy finding: the detection count validate showed. The dismissal is refused if the file has changed since, so it cannot cover a value nobody reviewed.'
								),
							alias_to: z
								.string()
								.optional()
								.describe('For "alias": path of the surviving page that claims the key.')
						})
					)
					.min(1)
					.max(100)
			})
		},
		async ({ decisions: requested, brain }) => {
			const ctx = await getContext({ requires: 'editor', brain });
			const { index, store, locator, config, author, db, brainId } = ctx;

			// A cluster key answers every conflict finding in the cluster, one ledger entry
			// per finding, so each dismissal still covers exactly its own disagreement.
			const expanded = await expandClusterDecisions(requested, () => readFindings(db, brainId));
			if (typeof expanded === 'string') return fail(expanded);
			const allDecisions = expanded;
			if (allDecisions.some((d) => d.finding.startsWith('follow-up:')))
				return fail(
					'A follow-up is a date on its page, not a finding. Change or clear that field with write_page.'
				);

			const importDecisions = allDecisions.filter((d) => isImportKey(d.finding));
			const reviewDecisions = allDecisions.filter((d) => !isImportKey(d.finding));

			const policyDecision = allDecisions.find((d) => !canDecideFinding(d.finding, ctx.role));
			if (policyDecision)
				return fail(
					`"${policyDecision.finding}" reports sensitive data, so a brain admin answers it. Remove the data from the file, which closes the finding, or ask an admin.`
				);

			const misrouted = reviewDecisions.find(
				(d) => d.action !== 'dismiss' && d.action !== 'undismiss'
			);
			if (misrouted)
				return fail(
					`"${misrouted.action}" only applies to an import finding. "${misrouted.finding}" is a structure or consolidation finding, which takes "dismiss" or "undismiss".`
				);
			const importMisrouted = importDecisions.find(
				(d) => d.action === 'dismiss' || d.action === 'undismiss'
			);
			if (importMisrouted)
				return fail(
					`"${importMisrouted.finding}" is an import finding: answer it with delete / alias / suppress / recreate rather than dismissing it, so the next sync knows what to do.`
				);

			// Policy decisions live in D1, not in a ledger: see migration 0021.
			const policyDecisions = allDecisions.filter((d) => isPolicyKey(d.finding));
			if (policyDecisions.length) {
				if (policyDecisions.length < allDecisions.length)
					return fail('Policy findings are recorded separately. Send them as their own call.');
				const target = {
					db,
					store,
					repo: locator,
					defaultBranch: config.defaultBranch,
					brainId,
					secret: ctx.policySecret
				};
				for (const d of policyDecisions) {
					if (d.action === 'undismiss') {
						await deletePolicyDismissals(db, brainId, [d.finding]);
						continue;
					}
					const refused = await dismissPolicyFinding(target, d.finding, {
						why: d.why?.trim() ?? '',
						by: ctx.actorUserId,
						seen: d.seen_detections
					});
					if (refused) return fail(refused);
				}
				return ok(
					`Recorded ${policyDecisions.length} policy decision(s). A dismissal covers the values in the file now: a new or changed value raises the finding again.`
				);
			}

			// One ledger per call. Import decisions land in the importer's per-source
			// ledger and dismissals in the review ledger, which are different files and
			// therefore different commits; rather than write two, ask for two calls.
			if (importDecisions.length && reviewDecisions.length)
				return fail(
					'Import findings and structure findings are recorded in different ledgers. Send them as two calls.'
				);

			if (reviewDecisions.length) {
				const base = await store.writeBase(locator, config);
				const raw = await store.readFile(locator, REVIEW_LEDGER_PATH, base.id);
				let ledger: ReturnType<typeof parseReviewLedger>;
				try {
					ledger = parseReviewLedger(raw?.content ?? null);
				} catch {
					return fail(
						`The review ledger (${REVIEW_LEDGER_PATH}) is corrupt. Fix or delete it before recording decisions.`
					);
				}
				const at = todayIso();
				// Reconstruct the association from the actual pair. Never accept
				// an agent-supplied claim path or attach a reason to a newer pair.
				const judgments = new Map<string, JudgmentContext>();
				const pairs = reviewDecisions.filter(
					(d) =>
						d.action === 'dismiss' &&
						d.finding.startsWith('reconsider:') &&
						!ledger.dismissed.some((row) => row.key === d.finding)
				);
				if (pairs.length) {
					const state = await index.ensureFresh(store, locator, config);
					if (state.recordsPending)
						return fail('Records are still indexing. Retry before recording this decision.');
					const report = await reconsiderations(index, at);
					for (const d of pairs) {
						const item = report.items.find((i) => i.key === d.finding);
						if (!item)
							return fail(
								'That challenge pair is no longer current. Run validate with focus "reconsider" and review the sources again.'
							);
						judgments.set(d.finding, {
							claim: item.sourcePath,
							references: item.evidence.map((e) => e.provenance)
						});
					}
				}
				for (const d of reviewDecisions) {
					ledger =
						d.action === 'dismiss'
							? dismissFinding(ledger, d.finding, d.why?.trim() ?? '', at, judgments.get(d.finding))
							: undismissFinding(ledger, d.finding);
				}
				const dismissed = reviewDecisions.filter((d) => d.action === 'dismiss').length;
				const restored = reviewDecisions.length - dismissed;
				const summary = [
					dismissed ? `${dismissed} dismissed` : '',
					restored ? `${restored} restored` : ''
				]
					.filter(Boolean)
					.join(', ');
				const outcome = await store.commitOrPR(locator, {
					...commitOpts(config, author),
					message: `Record validate decisions: ${summary}`,
					writes: [{ path: REVIEW_LEDGER_PATH, content: serializeReviewLedger(ledger) }],
					base,
					branchPrefix: 'isomorphic/resolve',
					prTitle: 'Record validate decisions',
					prBody: `${summary}. No page content changed — this records that a human decided, so validate stops re-reporting it.`
				});
				// A finding between two brains has a copy in the other brain's queue.
				await answerLinkedFindings(db, brainId, linkedAnswers(reviewDecisions, outcome));
				const pending =
					outcome.prUrl && !outcome.merged
						? ` The decision is proposed as a pull request and takes effect when it merges: ${outcome.prUrl}. A finding shared with another brain stays open there until it is answered in that brain.`
						: '';
				return ok(
					`Recorded: ${summary}. validate will not raise ${dismissed === 1 ? 'it' : 'them'} again unless undismissed.${pending}`
				);
			}

			// Every import decision in one call must name the same source, because the
			// ledger it writes is per-source and one commit writes one ledger.
			const sources = [...new Set(importDecisions.map((d) => parseImportKey(d.finding)!.source))];
			if (sources.length > 1)
				return fail(
					`These findings span ${sources.length} import sources (${sources.join(', ')}). Send one call per source.`
				);
			const source = sources[0];
			const decisions = importDecisions.map((d) => ({
				key: parseImportKey(d.finding)!.recordKey,
				action: d.action as 'delete' | 'alias' | 'suppress' | 'recreate',
				alias_to: d.alias_to
			}));

			const badAlias = decisions.find((d) => d.action === 'alias' && !d.alias_to?.trim());
			if (badAlias) return fail(`Decision for "${badAlias.key}": alias needs "alias_to".`);

			await index.ensureFresh(store, locator, config);
			const allFields = await index.allFields();

			// Pages the decisions touch: claimants of decided keys + alias targets.
			const decidedKeys = new Set(decisions.map((d) => d.key.trim()));
			const aliasTargets = new Set(
				decisions
					.filter((d) => d.action === 'alias')
					.map((d) => d.alias_to!.trim().replace(/^\/+/, ''))
			);
			const relevant = new Set<string>();
			const keysOf = (fields: Map<string, string[]>) => [
				...(fields.get(SOURCE_KEY_FIELD) ?? []),
				...(fields.get(SOURCE_KEYS_FIELD) ?? [])
			];
			for (const [path, fields] of allFields) {
				if (aliasTargets.has(path) || keysOf(fields).some((k) => decidedKeys.has(k))) {
					relevant.add(path);
				}
			}
			// Alias targets may carry no key claims yet — include them regardless.
			for (const t of aliasTargets) relevant.add(t);

			const base = await store.writeBase(locator, config);
			const tree = await store.listTree(locator, base);
			const { pages } = await store.fetchPages(
				locator,
				tree.filter((e) => relevant.has(e.path))
			);
			const claimed: ClaimedPage[] = pages.map((p) => ({
				path: p.path,
				keys: keysOf(allFields.get(p.path) ?? new Map()),
				content: p.content
			}));

			const ledgerFile = await store.readFile(locator, ledgerPath(source), base.id);
			let ledger;
			try {
				ledger = parseLedger(ledgerFile?.content ?? null);
			} catch {
				return fail(`The import ledger (${ledgerPath(source)}) is corrupt — fix it first.`);
			}

			const p = planDecisions({
				decisions: decisions as ImportDecision[],
				claimed,
				ledger
			});

			const summary = p.applied.map((a) => `${a.action} "${a.key}" (${a.detail})`).join('; ');
			const errText = p.errors.length
				? `\n\nNot applied:\n${p.errors.map((e) => `- "${e.key}": ${e.error}`).join('\n')}`
				: '';
			const structured = { source, applied: p.applied, errors: p.errors };
			if (!p.writes.length && !p.deletes.length && !p.applied.length) {
				return fail(`No decisions could be applied.${errText}`);
			}

			const writes = [...p.writes];
			if (serializeLedger(p.ledgerAfter) !== serializeLedger(ledger)) {
				writes.push({ path: ledgerPath(source), content: serializeLedger(p.ledgerAfter) });
			}
			const log = await store.readFile(locator, logPathOf(config), base.id);
			if (log) {
				writes.push({
					path: logPathOf(config),
					content: insertLogEntry(
						log.content,
						todayIso(),
						`Resolved import decisions for "${source}": ${p.applied.length} applied.`
					)
				});
			}

			const outcome = await store.commitOrPR(locator, {
				...commitOpts(config, author),
				message: `Resolve import decisions (${source}): ${p.applied.length} applied`,
				writes,
				deletes: p.deletes,
				base,
				branchPrefix: 'isomorphic/import',
				prTitle: `Resolve import decisions (${source})`,
				prBody: `Apply ${p.applied.length} reconciliation decision(s) for source \`${source}\`. Via the Isomorphic brain tools.`
			});

			const landed =
				outcome.prUrl && !outcome.merged
					? outcome.autoMergeEnabled
						? ` It will merge automatically once checks pass: ${outcome.prUrl}`
						: ` Review and merge it here: ${outcome.prUrl}`
					: '';
			return ok(`Applied: ${summary}.${landed}${errText}`, { ...structured, prUrl: outcome.prUrl });
		}
	);
}
