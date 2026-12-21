// FTS5 search: the pure half.
//
// SQLite's BM25 leads: a rare term counts for more than a common one, and stemming (porter)
// makes `fees` find `fee`. The share of the query's terms a page holds raises its score and
// does not decide alone, because in a long question most of the terms are filler, and pages
// holding the filler would bury the page about the subject. The IO half is
// src/lib/search-fts-index.ts; docs/design/brain-index-storage.md has the comparison.

/**
 * Terms one search matches on. Each is one more statement in the search's first batch.
 * Real queries run to twenty words, and the subject is often past the sixth.
 */
export const MAX_SEARCH_TERMS = 12;

/** Opens and closes a matched token in `highlight()` output. Control characters, never in text. */
export const HL_OPEN = '\u0002';
export const HL_CLOSE = '\u0003';

/** A term FTS5 can match: it has a letter or digit once the tokenizer drops punctuation. */
export const ftsUsable = (term: string) => /[\p{L}\p{N}]/u.test(term);

/** A term as an FTS5 string literal, so query text is never read as FTS5 syntax. */
export const ftsQuote = (term: string) => `"${term.replace(/"/g, '""')}"`;

export interface FtsSignal {
	path: string;
	title: string | null;
	/** How many of the query's terms the page holds (stemmed, any indexed column). */
	covered: number;
	/** Whether the page holds the query's words as one phrase. */
	phrase: boolean;
	/** SQLite's bm25(): lower is better. */
	bm25: number;
}

/**
 * Best first: the whole phrase, then BM25 raised by up to double for the share of the
 * query's `terms` the page holds, then path (stable across reads). Two words usually name
 * one thing, so for them a page holding both comes before any page holding one.
 */
export function rankFtsPages(signals: FtsSignal[], terms: number): FtsSignal[] {
	const both = (s: FtsSignal) => Number(terms === 2 && s.covered === 2);
	const score = (s: FtsSignal) => -s.bm25 * (1 + s.covered / terms);
	return signals
		.slice()
		.sort(
			(a, b) =>
				Number(b.phrase) - Number(a.phrase) ||
				both(b) - both(a) ||
				score(b) - score(a) ||
				(a.path < b.path ? -1 : 1)
		);
}

// A frontmatter key alone on its line, in `highlight()` output: a match inside it carries the markers.
const BARE_KEY = new RegExp(`^\\s*(?:- )?[\\w${HL_OPEN}${HL_CLOSE} -]+:\\s*$`);

export interface FtsLine {
	line: number;
	text: string;
	/** Distinct matched words on the line, as the tokenizer marked them. */
	matched: number;
}

/**
 * The matching lines of a page, from `highlight()` output over its content: best first
 * (more distinct matched words, then earlier). Matching is the tokenizer's own, so a line
 * is found when FTS5 would match it, stemming included. The exception is a frontmatter key
 * with no value on its line (`sources:`), which says nothing. A key with a value counts:
 * `owner: Dana` answers a search for "owner".
 */
export function linesFromHighlight(highlighted: string): FtsLine[] {
	const out: FtsLine[] = [];
	const marked = new RegExp(`${HL_OPEN}([^${HL_CLOSE}]*)${HL_CLOSE}`, 'g');
	const strip = new RegExp(`[${HL_OPEN}${HL_CLOSE}]`, 'g');
	const rows = highlighted.split('\n');
	const frontmatterEnd = rows[0].trim() === '---' ? rows.indexOf('---', 1) : -1;
	rows.forEach((raw, i) => {
		if (i < frontmatterEnd && BARE_KEY.test(raw)) return;
		const words = new Set([...raw.matchAll(marked)].map((m) => m[1].toLowerCase()));
		if (words.size === 0) return;
		out.push({
			line: i + 1,
			text: raw.replace(strip, '').trim().slice(0, 200),
			matched: words.size
		});
	});
	return out.sort((a, b) => b.matched - a.matched || a.line - b.line);
}
