// What is open in a brain: the one assembly of the advisory findings, the stored queue, the due
// area, the open questions, the other-dates block and the feature offer. `validate` formats it with `renderOpenFindings`;
// the structured fields are for any other surface that lists what is open.
// Reads the index, the store and D1 through the arguments, never a tool context.
import type { D1Database } from '@cloudflare/workers-types';
import {
	ambiguousTitleSuggestions,
	type DateLine,
	comingDueLines,
	dueSummary,
	dueBlock,
	folderNoteSuggestions,
	inlinedConceptSuggestions,
	MAX_FINDINGS_SHOWN,
	otherDueBlock,
	otherDueLines,
	predictionDueFindings,
	staleFindings,
	statusVocabularyNote,
	supersededFindings,
	typeFieldSuggestions,
	undatedCommitmentFindings,
	wikilinkPortabilityNote
} from './advisories.ts';
import type { BrainStore, BrainLocator } from './brain-repo.ts';
import { isContentPath, isToolMaintained, type BrainConfig } from './brain-config.ts';
import type { BrainIndex, PageFields, ResolvedGraph } from './brain-index.ts';
import { parseLedger } from './brain-import.ts';
import { computeTensions, MAX_DUP_PAGES, tensionFindings } from './consolidate.ts';
import { datedItems, type DatedItem } from './dated-items.ts';
import { FEATURES, hasFeature } from './entitlements.ts';
import { offerContext, pickOffer } from './feature-offers.ts';
import {
	filterDismissed,
	importFindings,
	parseReviewLedger,
	renderFindings,
	renderValidateFindings,
	isDueKey,
	partitionCommitments,
	REVIEW_LEDGER_PATH,
	type Finding,
	type ReviewLedger
} from './findings.ts';
import {
	openQuestions,
	withDecisionEvidence,
	questionBlock,
	QUESTIONS_PATH,
	type OpenQuestions
} from './open-questions.ts';
import type { Role } from './orgs.ts';
import {
	clusterFindings,
	isPolicyKey,
	otherBrainIds,
	queueReport,
	readReconciledFindings,
	staleConflicts,
	type ReachableBrain
} from './review-queue.ts';
import { isFolderNoteName } from './view-directives.ts';
import { viewFindings } from './view-findings.ts';
import { overdueLine } from './server-instructions.ts';
import type { OpenListWire, OpenRowWire } from './tool-payloads.ts';
import { reconsiderations } from './reconsider.ts';
import { todayIso } from './wiki.ts';
import { degraded } from './degraded.ts';

/** Pending import findings and the lines `validate` prints about them. */
export interface ImportLedgers {
	findings: Finding[];
	notes: string[];
	/** The ledgers could not be read, so neither list is complete. */
	failed?: boolean;
}

export interface OpenFindingsInput {
	/**
	 * Set for the inbox: each conflict keeps its own resolve key, and `dated` holds the dates up
	 * to this many days ahead.
	 */
	inboxDays?: number;
	recordsPending?: boolean;
	/** Only editor Review requests need versioned actions. */
	reviewVersions?: Map<string, string>;
	store: BrainStore;
	locator: BrainLocator;
	config: BrainConfig;
	db: D1Database;
	brainId: string;
	index: BrainIndex;
	graph: ResolvedGraph;
	role: Role;
	actorUserId: string | undefined;
	orgId: string | undefined;
	orgRole: Role | null | undefined;
	policySecret: string | undefined;
	/** The other brains the stored queue quotes, as far as the caller can open them. */
	/** The caller's own `readImportLedgers`, when it needs the notes even if this throws. */
	imports?: ImportLedgers;
	reachable: (brainIds: readonly string[]) => Promise<Map<string, ReachableBrain>>;
}

export interface OpenFindings {
	warnings?: string[];
	questions?: OpenQuestions;
	/** The due area: commitment findings (prediction-due, undated-commitment), then the unkeyed coming-due lines. */
	due: { commitments: Finding[]; coming: DateLine[] };
	/** The kept findings validate lists, clustered, apart from the commitments above. */
	findings: { list: Finding[]; silenced: number };
	/** Dates under other deadline-named keys, nearest first, at most `MAX_OTHER_DUE_LINES`. */
	otherDates: DateLine[];
	/** Every open date in the inbox's window (`datedItems`). Only with `inboxDays`. */
	dated?: DatedItem[];
	/** The one feature offer, or null. */
	offer: Finding | null;
	/** Open policy findings, for the admin section. */
	openPolicy: number;
}

/** The two texts `validate` prints for an `OpenFindings`; the one place it is formatted. */
export function renderOpenFindings(open: OpenFindings): {
	findingsText: string;
	comingDueText: string;
} {
	const rendered = renderValidateFindings(
		[...open.due.commitments, ...open.findings.list],
		open.findings.silenced,
		MAX_FINDINGS_SHOWN
	);
	return {
		findingsText: rendered.list + questionBlock(open.questions),
		comingDueText:
			dueBlock(
				rendered.due,
				open.due.coming.map((r) => r.headline),
				open.otherDates.length > 0
			) +
			(open.offer ? `\n\n${renderFindings([open.offer], 1).text}` : '') +
			otherDueBlock(open.otherDates.map((r) => r.headline))
	};
}

/**
 * The rows a screen lists for an `OpenFindings`, by bucket. Policy findings are dropped: an
 * admin's `openFindings` includes the queued ones, and the Review screen's own policy block
 * lists them from `groupDetections`. Date rows have display keys only, never dismissal keys.
 */
export function openListRows(
	open: OpenFindings,
	versions?: ReadonlyMap<string, string>
): OpenListWire {
	const rows = (fs: Finding[]): OpenRowWire[] =>
		fs
			.filter((f) => !isPolicyKey(f.key))
			.map(({ key, headline, sourcePath, check }) =>
				check && sourcePath
					? {
							key,
							sourcePath,
							headline: `${check.label} · Due ${check.date}`,
							expected: check.expected,
							outcomeSha: versions?.get(sourcePath)
						}
					: { key, headline, sourcePath }
			);
	const lines = (prefix: string, ls: DateLine[]): OpenRowWire[] =>
		ls.map((row) =>
			'sourcePath' in row
				? {
						key: `${prefix}:${JSON.stringify([row.sourcePath, row.field, row.date])}`,
						headline: row.headline,
						sourcePath: row.sourcePath
					}
				: { key: `${prefix}:overflow`, headline: row.headline }
		);

	const due = rows(open.due.commitments);
	const findings = rows(open.findings.list);
	// validate groups both kinds of commitment together. Only a reached date counts as due.
	return {
		...(open.warnings?.length ? { warnings: open.warnings } : {}),
		due: due.filter((row) => isDueKey(row.key)),
		coming: lines('coming', open.due.coming),
		findings: [...due.filter((row) => !isDueKey(row.key)), ...findings],
		otherDates: lines('other-date', open.otherDates),
		questions: open.questions,
		offer: open.offer ? { key: open.offer.key, headline: open.offer.headline } : null
	};
}

/** The line the Review tool replies with: items awaiting action (due, findings and questions), how many are due, and what could not be read. */
export function openListSummary(list: OpenListWire): string {
	return `${list.due.length + list.findings.length + (list.questions?.total ?? 0)} open, ${list.due.length} due; shown on the Review screen.${(list.warnings ?? []).map((w) => `\n${w}`).join('')}`;
}

/**
 * Pending import decisions: each source's unanswered questions, persisted in its ledger
 * (`.isomorphic/imports/<source>.json`) until someone answers them with `resolve`. Best-effort:
 * a failed read costs this part only.
 */
export async function readImportLedgers(
	store: BrainStore,
	locator: BrainLocator,
	config: BrainConfig
): Promise<ImportLedgers> {
	const findings: Finding[] = [];
	const notes: string[] = [];
	try {
		const rev = await store.getRevision(locator, config.defaultBranch);
		// listTree defaults to .md; ledgers are .json.
		const tree = await store.listTree(locator, rev, { extension: '.json' });
		const ledgers = tree.filter((e) => /^\.isomorphic\/imports\/[^/]+\.json$/.test(e.path));
		for (const entry of ledgers) {
			const source = entry.path
				.split('/')
				.pop()!
				.replace(/\.json$/, '');
			const file = await store.readFile(locator, entry.path);
			let ledger;
			try {
				ledger = parseLedger(file?.content ?? null);
			} catch {
				notes.push(
					`Import ledger for "${source}" is corrupt (${entry.path}) — fix it before the next sync.`
				);
				continue;
			}
			if (!ledger.pending.length) continue;
			findings.push(...importFindings(source, ledger.pending));
			notes.push(`${ledger.pending.length} import decision(s) pending for "${source}".`);
		}
	} catch (e) {
		// `openFindings` turns this into a warning; link validation stands alone.
		return degraded('import_ledgers', e, { findings, notes, failed: true });
	}
	return { findings, notes };
}

/** A page `validate` reads as a concept: not a folder note or a `log.md`, not tool-maintained. */
export function isConceptPage(path: string, config: BrainConfig): boolean {
	const name = path.slice(path.lastIndexOf('/') + 1);
	// OKF reserves both names at every level of the tree.
	return !isFolderNoteName(name) && name !== 'log.md' && !isToolMaintained(path, config);
}

/**
 * The handshake's past-due line for a brain: empty unless its index is current for the
 * branch tip (never reindexes) and a concept page has reached its check date with no outcome
 * and no dismissal. An unreadable review ledger filters nothing, as in `openFindings`.
 */
export async function pastDueLine(input: {
	store: BrainStore;
	locator: BrainLocator;
	config: BrainConfig;
	index: BrainIndex;
	today: string;
}): Promise<string> {
	const { store, locator, config, index, today } = input;
	const dated = await index.datedPages(store, locator, config);
	if (!dated) return '';
	const concept = dated.filter((p) => isConceptPage(p.path, config));
	let ledger: ReviewLedger | undefined;
	try {
		ledger = parseReviewLedger(
			(await store.readFile(locator, REVIEW_LEDGER_PATH))?.content ?? null
		);
	} catch (e) {
		ledger = degraded('past_due_dismissals', e, undefined);
	}
	return overdueLine(
		dueSummary(concept, new Map(concept.map((p) => [p.path, p.fields])), today, ledger)
	);
}

// The focused read and the full report share eligibility, date windows and dismissal keys.
function datesFor(
	pages: ResolvedGraph['pages'],
	fields: Map<string, PageFields>,
	today: string,
	rules: BrainConfig['followUps']
) {
	return {
		commitments: [
			...predictionDueFindings(pages, fields, today),
			...undatedCommitmentFindings(pages, fields, rules)
		],
		coming: comingDueLines(pages, fields, today),
		otherDates: otherDueLines(pages, fields, today, undefined, rules)
	};
}

export async function readDismissals(store: BrainStore, locator: BrainLocator) {
	try {
		const raw = await store.readFile(locator, REVIEW_LEDGER_PATH);
		return parseReviewLedger(raw?.content ?? null);
	} catch (e) {
		// An unreadable ledger filters nothing.
		return degraded('dismissals', e, null);
	}
}

/** After ensureFresh. No graph, import ledgers, model findings or feature offers. */
export async function focusedDue({
	index,
	store,
	locator,
	config
}: Pick<OpenFindingsInput, 'index' | 'store' | 'locator' | 'config'>): Promise<string> {
	const pages = (await index.listPages()).filter((p) => isConceptPage(p.path, config));
	const { commitments, coming, otherDates } = datesFor(
		pages,
		await index.allFields(),
		todayIso(),
		config.followUps
	);
	const ledger = await readDismissals(store, locator);
	const kept = ledger ? filterDismissed(commitments, ledger) : commitments;
	const due = kept.filter((f) => f.check);
	const undated = kept.filter((f) => !f.check);
	const sections: string[] = config.followUpProblem ? [config.followUpProblem] : [];
	if (due.length) {
		const lines = due
			.slice(0, MAX_FINDINGS_SHOWN)
			.map(
				({ check, key }) =>
					`- ${check!.date} · ${check!.label}${check!.expected ? ' · Expected: ' + check!.expected : ''} [${key}]`
			);
		if (due.length > lines.length) lines.push(`...and ${due.length - lines.length} more.`);
		sections.push(
			`Due now or overdue (${due.length}). Ask what happened. With permission, record it using write_page fields {outcome: ...} and compare it with what was expected.\n${lines.join('\n')}`
		);
	}
	if (coming.length)
		sections.push('Coming due in the next week\n' + coming.map((r) => r.headline).join('\n'));
	if (!sections.length && !otherDates.length)
		sections.push('No dated commitments due or coming up in the next week.');
	if (undated.length)
		sections.push('Missing a check date\n' + renderFindings(undated, MAX_FINDINGS_SHOWN).text);
	return (
		sections.join('\n\n') +
		otherDueBlock(otherDates.map((r) => r.headline)) +
		'\nOnly tracked commitment and deadline fields are included.'
	);
}

export async function openFindings(input: OpenFindingsInput): Promise<OpenFindings> {
	const { store, locator, config, index, graph: resolved } = input;
	const imports = input.imports ?? (await readImportLedgers(store, locator, config));
	const notePaths = resolved.pages
		.filter((p) => isFolderNoteName(p.path.slice(p.path.lastIndexOf('/') + 1)))
		.map((p) => p.path);
	const noteContents = await index.pageContents(notePaths);
	const fieldsByPath = await index.allFields();
	const conceptPages = resolved.pages.filter((p) => isConceptPage(p.path, config));

	// Tension detection needs page bodies only for near-duplicates, and loading a whole brain's
	// content is the expensive step, so above the cap that check is skipped.
	const contents =
		resolved.pages.length <= MAX_DUP_PAGES
			? await index.pageContents(resolved.pages.map((p) => p.path))
			: undefined;

	// Large brains skip duplicate detection. Read just the template page in that case.
	let questions: OpenQuestions | undefined;
	if (
		isContentPath(QUESTIONS_PATH, config) &&
		resolved.pages.some((p) => p.path === QUESTIONS_PATH)
	) {
		const pages = contents ?? (await index.pageContents([QUESTIONS_PATH]));
		questions = await withDecisionEvidence(
			openQuestions(pages.get(QUESTIONS_PATH) ?? '', input.reviewVersions?.get(QUESTIONS_PATH)),
			async () => fieldsByPath
		);
	}

	const warnings: string[] = config.followUpProblem ? [config.followUpProblem] : [];
	if (imports.failed) warnings.push('Pending import decisions unavailable.');
	// An unreadable queue costs this block, not the report.
	let queued: Finding[] = [];
	const rows = await readReconciledFindings({
		db: input.db,
		store,
		repo: locator,
		defaultBranch: config.defaultBranch,
		brainId: input.brainId,
		secret: input.policySecret
	}).catch((e) => {
		warnings.push('Stored checks unavailable.');
		return degraded('stored_checks', e, []);
	});
	if (rows.length) {
		const shas = input.reviewVersions ?? (await index.pageShas());
		const others = await input.reachable(otherBrainIds(rows));
		queued = queueReport(
			rows,
			shas,
			{ role: input.role, userId: input.actorUserId },
			others,
			config.ownership,
			await staleConflicts(rows, shas, (paths) => index.pageContents(paths), others)
		);
	}

	const dates = datesFor(conceptPages, fieldsByPath, todayIso(), config.followUps);
	const forInbox = input.inboxDays !== undefined;
	const challenges = input.recordsPending
		? []
		: await reconsiderations(index, todayIso())
				.then((report) => {
					if (report.partial) warnings.push('Partial record coverage.');
					return report.items;
				})
				.catch((e) => {
					warnings.push('Claim checks unavailable.');
					return degraded('claim_checks', e, []);
				});
	const views = await viewFindings(noteContents, {
		resolved,
		fieldsFor: async () => fieldsByPath,
		indexedFields: config.indexedFields
	}).catch((e) => {
		warnings.push('View checks unavailable.');
		return degraded('snapshot_checks', e, []);
	});
	const all: Finding[] = [
		...challenges,
		...imports.findings,
		...queued,
		...inlinedConceptSuggestions(
			[...noteContents].map(([path, content]) => ({ path, content })),
			resolved.pages
		),
		...typeFieldSuggestions(conceptPages, fieldsByPath),
		...dates.commitments,
		...staleFindings(conceptPages, fieldsByPath, new Date()),
		...supersededFindings(conceptPages, fieldsByPath, resolved.edges),
		...statusVocabularyNote(conceptPages, fieldsByPath),
		...ambiguousTitleSuggestions(resolved.pages),
		...wikilinkPortabilityNote(resolved.edges),
		...folderNoteSuggestions(resolved.pages),
		...views,
		...tensionFindings(
			computeTensions({
				pages: resolved.pages,
				edges: resolved.edges,
				contents,
				toolMaintained: (p) => isToolMaintained(p, config),
				fields: fieldsByPath,
				identityFields: config.identityFields,
				isContent: (p) => isContentPath(p, config)
			})
		)
	];

	// Everything already decided about is dropped. A corrupt or unreadable ledger filters
	// nothing rather than costing the caller the report.
	const ledger = await readDismissals(store, locator);
	if (!ledger) warnings.push('Dismissals unavailable. Previously resolved findings may appear.');
	const kept = ledger ? filterDismissed(all, ledger) : all;
	const { commitments, rest } = partitionCommitments(forInbox ? kept : clusterFindings(kept));
	// One offer for a feature the brain does not use, right after the due area. It is not in
	// `all`, so it never counts in the findings intro or the cap.
	const offer = forInbox
		? null
		: await pickOffer(
				offerContext({
					pages: conceptPages,
					fields: fieldsByPath,
					indexedFields: config.indexedFields,
					followUps: config.followUps,
					role: input.role,
					orgRole: input.orgRole,
					orgId: input.orgId,
					keptKeys: kept.map((f) => f.key),
					lacksEnterprise: async () =>
						!(input.orgId && (await hasFeature(input.db, input.orgId, FEATURES.enterprise)))
				}),
				(offers) => (ledger ? filterDismissed(offers, ledger) : offers)
			);
	return {
		warnings,
		questions,
		due: { commitments, coming: dates.coming },
		findings: { list: rest, silenced: all.length - kept.length },
		otherDates: dates.otherDates,
		dated:
			input.inboxDays === undefined
				? undefined
				: datedItems(
						conceptPages,
						fieldsByPath,
						resolved.edges,
						todayIso(),
						input.inboxDays,
						config.followUps
					),
		offer,
		openPolicy: kept.filter((f) => isPolicyKey(f.key)).length
	};
}
