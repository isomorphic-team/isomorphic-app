// FTS5 search: the IO half. Every search is answered here
// (docs/design/brain-index-storage.md).
//
// The table, its source view and the triggers that keep it current are the index
// database's schema (migrations-index/0002_pages_fts.sql). They exist only there, so
// these functions must be handed that database: a virtual table blocks `d1 export` for
// the database it sits in, and the platform database has to stay exportable.

import type { D1Database } from '@cloudflare/workers-types';
import {
	DEFAULT_SEARCH_OPTIONS,
	tokenizeQuery,
	type SearchHit,
	type SearchResult
} from './search.ts';
import {
	HL_CLOSE,
	HL_OPEN,
	MAX_SEARCH_TERMS,
	RETIRED_STATUSES,
	ftsQuote,
	ftsUsable,
	linesFromHighlight,
	rankFtsPages,
	type FtsSignal
} from './search-fts.ts';

export const FTS_TABLE = 'brain_pages_fts';

// Pages whose lines are extracted.
const MAX_FTS_CANDIDATES = 25;
// Column weights for bm25(), in table order: path_text, title, content.
const BM25_WEIGHTS = '2.0, 4.0, 1.0';
// highlight()'s column index for content.
const CONTENT_COLUMN = 2;

/** Rebuild the whole FTS index from brain_pages. */
export async function rebuildFtsIndex(db: D1Database): Promise<void> {
	await db.prepare(`INSERT INTO ${FTS_TABLE} (${FTS_TABLE}) VALUES ('rebuild')`).run();
}

/**
 * Throws when the FTS index disagrees with brain_pages: a row missing, left behind, or
 * indexed with other text than it now holds.
 */
export async function checkFtsIndex(db: D1Database): Promise<void> {
	await db
		.prepare(`INSERT INTO ${FTS_TABLE} (${FTS_TABLE}, rank) VALUES ('integrity-check', 1)`)
		.run();
}

const PAGES = `${FTS_TABLE} JOIN brain_pages p ON p.id = ${FTS_TABLE}.rowid`;

/** Search one brain's pages with FTS5. */
export async function searchIndexFts(
	db: D1Database,
	brainId: string,
	query: string,
	prefix: string | undefined,
	max: number,
	perPage: number = DEFAULT_SEARCH_OPTIONS.perPage
): Promise<SearchResult> {
	const q = tokenizeQuery(query, MAX_SEARCH_TERMS);
	const terms = q.terms.filter(ftsUsable);
	const empty: SearchResult = {
		hits: [],
		ranked: [],
		terms: q.terms,
		pagesMatched: 0,
		pagesShown: 0,
		linesElided: 0,
		budgetHit: false
	};
	if (terms.length === 0) return empty;

	const words = q.phrase.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	type Scored = { id: number; path: string; title: string | null; score: number };
	const scoredBy = (match: string) =>
		db
			.prepare(
				`SELECT p.id, p.path, p.title, bm25(${FTS_TABLE}, ${BM25_WEIGHTS}) AS score
				 FROM ${PAGES} WHERE ${FTS_TABLE} MATCH ?1 AND p.brain_id = ?2`
			)
			.bind(match, brainId);
	const ids = (match: string) =>
		db
			.prepare(`SELECT p.id FROM ${PAGES} WHERE ${FTS_TABLE} MATCH ?1 AND p.brain_id = ?2`)
			.bind(match, brainId);
	const idSet = (r: { results: { id: number }[] }) => new Set(r.results.map((row) => row.id));

	// One batch, so one round trip to the database: the pages holding any term with
	// their bm25, then, for coverage, the pages holding each term (at most MAX_SEARCH_TERMS), then the
	// pages holding the whole phrase, and the pages marked as no longer current. Sent one by
	// one, each would be a round trip.
	const matches = terms.map(ftsQuote);
	const retiredPages = db
		.prepare(
			`SELECT p.id FROM brain_page_fields f
			 JOIN brain_pages p ON p.brain_id = f.brain_id AND p.path = f.path
			 WHERE f.brain_id = ?1 AND f.key = 'status'
			 AND f.value IN (${RETIRED_STATUSES.map((_, i) => `?${i + 2}`).join(', ')})`
		)
		.bind(brainId, ...RETIRED_STATUSES);
	const [first, marked, ...sets] = await db.batch<Scored>([
		scoredBy(matches.join(' OR ')),
		retiredPages,
		...matches.map(ids),
		...(words.length > 1 ? [ids(ftsQuote(words.join(' ')))] : [])
	]);
	let scored = first.results;
	const wholeWords = scored.length > 0;
	const retired = idSet(marked);
	const perTerm = sets.slice(0, terms.length).map(idSet);
	const phrase = sets[terms.length] ? idSet(sets[terms.length]) : new Set<number>();

	// When no page holds any term as a word, the terms are retried as the starts of words,
	// so `config` alone still finds "configuration", as it did under LIKE. Only then: it is
	// one more round trip, and on a search that already has results a prefix adds pages
	// that hold `feedback` for `fee` without moving the right one up (measured on probes).
	if (scored.length === 0) {
		matches.forEach((m, i) => (matches[i] = `${m}*`));
		const [rescored, ...prefixed] = await db.batch<Scored>([
			scoredBy(matches.join(' OR ')),
			...matches.map(ids)
		]);
		scored = rescored.results;
		prefixed.forEach((r, i) => (perTerm[i] = idSet(r)));
	}
	const any = matches.join(' OR ');
	const inScope = scored.filter((r) => !prefix || r.path.startsWith(prefix));
	if (inScope.length === 0) return empty;

	const signals: FtsSignal[] = inScope.map((r) => ({
		path: r.path,
		title: r.title,
		covered: perTerm.filter((s) => s.has(r.id)).length,
		phrase: phrase.has(r.id),
		bm25: Number(r.score),
		wholeWords,
		retired: retired.has(r.id)
	}));
	const ranked = rankFtsPages(signals, terms.length);
	const candidates = ranked.slice(0, MAX_FTS_CANDIDATES);
	const chosen = candidates.map((s) => s.path);

	const lit = await db
		.prepare(
			`SELECT p.path, highlight(${FTS_TABLE}, ${CONTENT_COLUMN}, ?1, ?2) AS h FROM ${PAGES}
			 WHERE ${FTS_TABLE} MATCH ?3 AND p.brain_id = ?4
			 AND p.path IN (${chosen.map((_, i) => `?${i + 5}`).join(', ')})`
		)
		.bind(HL_OPEN, HL_CLOSE, any, brainId, ...chosen)
		.all<{ path: string; h: string }>();
	const highlighted = new Map(lit.results.map((r) => [r.path, r.h]));

	const hits: SearchHit[] = [];
	let linesElided = 0;
	let pagesShown = 0;
	let budgetHit = false;
	for (const { path, title, retired } of candidates) {
		if (hits.length >= max) {
			budgetHit = true;
			break;
		}
		// A page can match on its title or path alone, with no line in the body.
		const lines = linesFromHighlight(highlighted.get(path) ?? '');
		const room = Math.min(perPage, max - hits.length);
		const taken = lines.length
			? lines.slice(0, room).sort((a, b) => a.line - b.line)
			: [{ line: 1, text: title ?? path, matched: 0 }];
		linesElided += Math.max(0, lines.length - taken.length);
		for (const t of taken)
			hits.push({ path, line: t.line, text: t.text, ...(retired ? { retired } : {}) });
		pagesShown++;
	}
	return {
		hits,
		ranked: candidates.slice(0, pagesShown),
		terms,
		pagesMatched: signals.length,
		pagesShown,
		linesElided,
		budgetHit
	};
}
