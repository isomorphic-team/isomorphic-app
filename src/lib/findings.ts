// Findings: the things `validate` reports that a human may need to DECIDE about, and
// the ledger that remembers what they decided.
//
// The workflow has two halves and one tool each. `validate` SURFACES findings;
// `resolve` RECORDS a decision so they stop coming back. That split follows the
// gating (surfacing is viewer, deciding is editor) and it is the same shape the
// importer already had: sync_records raises questions, validate lists them, and a
// resolve verb answers them durably. This generalises that verb to every finding
// rather than only the import ones.
//
// A DEFECT IS NOT A FINDING. A broken link has one right answer and dismissing it
// would be wrong, so it is reported outside this system and carries no key. What gets
// a key is everything advisory: structure notes, consolidation tensions, and the
// import questions. That line is the reason a dismissal mechanism is safe to have at
// all — nothing provable can be silenced with it.
//
// KEYS ARE AN INTERFACE. Once someone dismisses a key it has to keep meaning the same
// thing, so a key derives from the finding's IDENTITY (kind plus the paths involved)
// and never from the wording of its headline. Rewording a message must not resurrect
// every dismissal of it, and retitling a page must not either.

export interface Finding {
	/** Short label for a scan when the headline contains editing instructions. */
	summary?: string;
	/** Page to open in this brain when the item has a single source. */
	sourcePath?: string;
	/** The `owner` values of the source page, on a commitment. */
	owners?: string[];
	/** Present only on a commitment whose check date has arrived. */
	check?: { label: string; date: string; expected?: string };
	/** Namespaced and stable: `<kind>:<identity>`. Never derived from the headline. */
	key: string;
	/** The line (or lines) shown to a reader. Free to be reworded at any time. */
	headline: string;
	/** Ordering within the report; higher first. */
	weight: number;
	/** Findings about one fact share this label, so a report can show them as one item. */
	cluster?: string;
	/**
	 * On a finding between two brains: the other brain (`brains.brain_id`, never shown), the
	 * key of the same finding in its queue, and the side ownership says holds the copy to fix.
	 */
	across?: { brainId: string; key?: string; fix?: 'here' | 'there' };
}

export interface JudgmentContext {
	claim: string;
	references: string[];
}

export interface ReviewLedger {
	version: number;
	dismissed: { key: string; why: string; at: string; judgment?: JudgmentContext }[];
}

export const REVIEW_LEDGER_PATH = '.isomorphic/review.json';
const LEDGER_VERSION = 1;

/** Import findings route to the importer's own per-source ledger, not this one. */
export const IMPORT_PREFIX = 'import:';

export const isImportKey = (key: string) => key.startsWith(IMPORT_PREFIX);

/**
 * `import:<source>:<record key>`. The source is needed to find the right ledger, and
 * a record key may itself contain `:`, so only the first two segments are structural.
 */
export function parseImportKey(key: string): { source: string; recordKey: string } | null {
	if (!isImportKey(key)) return null;
	const rest = key.slice(IMPORT_PREFIX.length);
	const cut = rest.indexOf(':');
	if (cut <= 0 || cut === rest.length - 1) return null;
	return { source: rest.slice(0, cut), recordKey: rest.slice(cut + 1) };
}

export const importKey = (source: string, recordKey: string) =>
	`${IMPORT_PREFIX}${source}:${recordKey}`;

/**
 * A source's unanswered import questions, as findings. They carry the same
 * namespaced key as every other finding and are answered by the same verb, and
 * they outweigh the structure advisories: a sync is waiting on each one.
 */
export function importFindings(
	source: string,
	pending: {
		key: string;
		kind: 'needs-decision' | 'proposed-deletion';
		path?: string;
		reason: string;
	}[]
): Finding[] {
	return pending.map((q) => ({
		key: importKey(source, q.key),
		weight: 4,
		headline:
			q.kind === 'proposed-deletion'
				? `- "${q.key}" (${q.path}): ${q.reason}. Delete it, or keep it and suppress the key.`
				: `- "${q.key}": ${q.reason}`
	}));
}

/** `<kind>:<paths, sorted and joined>` — stable across reads and across rewording. */
export function findingKey(kind: string, identity: string | string[]): string {
	const parts = Array.isArray(identity) ? [...identity].sort() : [identity];
	return `${kind}:${parts.join('|')}`;
}

/**
 * About the whole brain, not a set of pages: a key naming every folder note would change,
 * and lose its dismissal, whenever one is added.
 */
export const FOLDER_NOTE_CONVENTION_KEY = findingKey('folder-note-convention', 'brain');

/** The key a decision is stored under now, for one that may name the folder notes instead. */
const currentKey = (key: string): string =>
	key.startsWith('folder-note-convention:') ? FOLDER_NOTE_CONVENTION_KEY : key;

export const isDueKey = (key: string): boolean => key.startsWith('prediction-due:');

/** Whether a finding key is a commitment: a check date has come, or a decision has none. */
export const isCommitmentKey = (key: string): boolean =>
	isDueKey(key) || key.startsWith('undated-commitment:');

/**
 * The line that opens the findings list. `count` is the findings that need a decision, `silenced` the
 * dismissed ones withheld; the dismissed count prints whenever it is above zero, including
 * when nothing else is listed.
 */
export function findingsIntro(count: number, silenced: number): string {
	const note = silenced > 0 ? ` ${silenced} previously dismissed and not shown.` : '';
	if (count === 0) return silenced > 0 ? `\n\n${note.trim()}` : '';
	return (
		`\n\n${count} finding(s) need a decision — advisory, nothing here is broken,` +
		` and each can be answered or silenced with resolve.${note}\n`
	);
}

/** Splits findings into commitment findings and the rest, each in its original order. */
export function partitionCommitments(findings: readonly Finding[]): {
	commitments: Finding[];
	rest: Finding[];
} {
	const commitments: Finding[] = [];
	const rest: Finding[] = [];
	for (const f of findings) (isCommitmentKey(f.key) ? commitments : rest).push(f);
	return { commitments, rest };
}

/**
 * The two texts `validate` builds from its kept findings: `due`, the commitment findings
 * rendered for the due area (empty when there are none), and `list`, the intro and the other
 * findings. Each is capped at `limit` on its own, and no finding is in both.
 */
export function renderValidateFindings(
	findings: readonly Finding[],
	silenced: number,
	limit: number
): { due: string; list: string } {
	const { commitments, rest } = partitionCommitments(findings);
	return {
		due: commitments.length ? renderFindings(commitments, limit).text : '',
		list:
			findingsIntro(rest.length, silenced) + (rest.length ? renderFindings(rest, limit).text : '')
	};
}

// ---------- the ledger ----------

export function parseReviewLedger(raw: string | null): ReviewLedger {
	if (!raw || !raw.trim()) return { version: LEDGER_VERSION, dismissed: [] };
	const parsed = JSON.parse(raw) as unknown;
	if (!parsed || typeof parsed !== 'object') throw new Error('review ledger is not an object');
	const obj = parsed as Partial<ReviewLedger>;
	const dismissed = Array.isArray(obj.dismissed) ? obj.dismissed : [];
	return {
		version: typeof obj.version === 'number' ? obj.version : LEDGER_VERSION,
		dismissed: dismissed
			.filter((d): d is ReviewLedger['dismissed'][number] => !!d && typeof d.key === 'string')
			.map((d) => ({
				key: currentKey(d.key),
				why: String(d.why ?? ''),
				at: String(d.at ?? ''),
				...(d.key.startsWith('reconsider:') &&
				typeof d.judgment?.claim === 'string' &&
				Array.isArray(d.judgment.references) &&
				d.judgment.references.length === 2 &&
				d.judgment.references.every((ref) => typeof ref === 'string')
					? { judgment: d.judgment }
					: {})
			}))
	};
}

export function serializeReviewLedger(ledger: ReviewLedger): string {
	return `${JSON.stringify({ version: LEDGER_VERSION, dismissed: ledger.dismissed }, null, 2)}\n`;
}

/**
 * Record a decision. Idempotent on the key: dismissing twice is not an error and does
 * not duplicate the row, because a caller re-answering a finding they already
 * answered is a normal thing to do and should not be punished.
 */
export function dismissFinding(
	ledger: ReviewLedger,
	raisedKey: string,
	why: string,
	at: string,
	judgment?: JudgmentContext
): ReviewLedger {
	const key = currentKey(raisedKey);
	if (ledger.dismissed.some((d) => d.key === key)) return ledger;
	return {
		...ledger,
		dismissed: [...ledger.dismissed, { key, why, at, ...(judgment ? { judgment } : {}) }]
	};
}

/** Forget a decision, so the finding is raised again if it still holds. */
export function undismissFinding(ledger: ReviewLedger, key: string): ReviewLedger {
	return { ...ledger, dismissed: ledger.dismissed.filter((d) => d.key !== currentKey(key)) };
}

/**
 * Drop the findings someone has already decided about. This is what keeps a report
 * worth reading: an advisory nobody can silence decays into noise, and a brain that
 * is deliberately Obsidian-first, or deliberately uses `overview.md`, currently gets
 * the same note on every run forever with no way to say "considered, deliberate".
 */
export function filterDismissed(findings: Finding[], ledger: ReviewLedger): Finding[] {
	const dropped = new Set(ledger.dismissed.map((d) => d.key));
	return findings.filter((f) => !dropped.has(f.key));
}

/**
 * Render a capped report. The cap exists because `validate` is read in a conversation
 * where every line costs context, and a hundred advisories is not more useful than
 * ten plus a count — but the count must be stated, since a silently truncated list
 * reads as "that is all of them".
 */
export function renderFindings(
	findings: Finding[],
	limit: number
): { text: string; shown: number; hidden: number } {
	const ranked = [...findings].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
	const shown = ranked.slice(0, limit);
	const hidden = ranked.length - shown.length;
	const lines = shown.map((f) => `${f.headline}\n  [${f.key}]`);
	const more =
		hidden > 0
			? `\n\n…and ${hidden} more, lower priority. Use validate with focus "inbox" to page through them, adding kind "structure" for tidying.`
			: '';
	return { text: `${lines.join('\n')}${more}`, shown: shown.length, hidden };
}
