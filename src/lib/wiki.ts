// Wiki-shape helpers — pure functions over brain markdown.
//
// Everything here is runtime-portable (no node:*, no I/O): frontmatter
// parse/serialize, slugs, link extraction, and the changelog editing that keeps
// the brain's log path in sync with page writes. The MCP Worker composes these
// into atomic multi-file commits (see brain-repo.ts); keeping them pure makes
// them unit-testable without GitHub.
//
// Frontmatter is a deliberate YAML *subset*: flat `key: value` scalars and
// flat string lists. That is what the brain schema (AGENTS.md) asks agents to
// write, and a real YAML parser would be a dependency for shapes we don't author.
//
// We are not the only writer: pages also arrive from OKF bundles, ETL scripts and
// humans editing on github.com. Two rules keep their YAML intact. A value outside the
// subset (OKF's `generated: { by, at }`, `sources:` as a list of mappings) is held
// verbatim as an opaque block, never interpreted, indexed or merged. And a writer that
// passes `onto` to withFrontmatter re-emits the original lines of every key whose value
// it did not change, so quoting, comments and folding survive an unrelated edit.

import { isFolderNoteName } from './view-directives.ts';

// ---------- page types ----------

// A page's bare filename: last path segment, `.md` dropped. This is the form
// wikilink resolution and link rewriting key on, so brain-index.ts and
// page-writes.ts both need exactly it.
export function slugOf(path: string): string {
	return path.split('/').pop()!.replace(/\.md$/, '');
}

export function slugify(text: string, fallback = 'untitled'): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 60)
		.replace(/-+$/, '');
	return slug || fallback;
}

export function todayIso(): string {
	return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

// ---------- frontmatter ----------

// A nested YAML value we deliberately do NOT model — held as the verbatim lines
// that followed its `key:` so it can be written back unchanged. Opaque by design:
// nothing reads inside it, so nothing can silently reinterpret it.
export interface FrontmatterBlock {
	// What followed the key on its own line, when anything did: `|`, or a flow
	// mapping such as `{ by: agent/1, at: "2026-06-20" }`.
	readonly indicator?: string;
	// The lines beneath the key, exactly as written.
	readonly raw: string[];
}
export type FrontmatterValue = string | string[] | FrontmatterBlock;
export type Frontmatter = Record<string, FrontmatterValue>;

export function isFrontmatterBlock(v: FrontmatterValue | undefined): v is FrontmatterBlock {
	return typeof v === 'object' && v !== null && !Array.isArray(v) && Array.isArray(v.raw);
}

// The list projection: a list returns itself, a scalar a single-element list, an
// opaque block an empty list.
export function listOf(v: FrontmatterValue | undefined): string[] {
	if (Array.isArray(v)) return v;
	if (typeof v === 'string') return v === '' ? [] : [v];
	return [];
}

const FM_KEY_RE = /^([A-Za-z0-9_-]+):\s*(.*)$/;
// A list item we CAN model: `- value` holding no mapping, nested list or block scalar.
const SIMPLE_ITEM_RE = /^\s*-\s+(?![A-Za-z0-9_-]+:(?:\s|$)|[{|>]|-\s)/;
const FILLER_RE = /^\s*(#.*)?$/; // a blank line or a whole-line comment
const NULL_RE = /^(?:null|~)$/i;

function stripQuotes(v: string): string {
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/\\(["\\])/g, '$1');
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
		return t.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
	}
	return t;
}

// The index just past the quoted run opening at `i`, or -1 when it never closes.
function quotedEnd(s: string, i: number): number {
	const q = s[i];
	for (let j = i + 1; j < s.length; j++) {
		if (q === '"' && s[j] === '\\') j++;
		else if (s[j] === q) {
			if (q === "'" && s[j + 1] === "'") j++;
			else return j + 1;
		}
	}
	return -1;
}

// One scalar's text: quotes removed, a trailing ` # comment` dropped (never from inside
// quotes), and a YAML null read as empty, which OKF treats as an absent key.
function scalarText(raw: string): string {
	const t = raw.trim();
	if (t.startsWith('"') || t.startsWith("'")) {
		const end = quotedEnd(t, 0);
		if (end > 0 && /^\s*(#.*)?$/.test(t.slice(end))) return stripQuotes(t.slice(0, end));
	}
	const plain = t.replace(/\s#\s.*$/, '').trimEnd();
	return NULL_RE.test(plain) ? '' : stripQuotes(plain);
}

// The items of a one-line `[a, "b, c"]` list, or null when the text is not exactly one
// balanced list or an item is a mapping. A nested list stays one item, as its own text.
function flowItems(text: string): string[] | null {
	const items: string[] = [];
	let depth = 0;
	let start = 1;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const opensToken = /[[{,\s]/.test(text[i - 1] ?? '[');
		if ((c === '"' || c === "'") && opensToken) {
			const end = quotedEnd(text, i);
			if (end < 0) return null;
			i = end - 1;
		} else if (c === '[' || c === '{') depth++;
		else if (c === ',' && depth === 1) {
			items.push(text.slice(start, i));
			start = i + 1;
		} else if (c === ']' || c === '}') {
			if (--depth > 0) continue;
			if (!/^\s*(#.*)?$/.test(text.slice(i + 1))) return null;
			items.push(text.slice(start, i));
			break;
		}
	}
	if (depth !== 0) return null;
	const trimmed = items.map((t) => t.trim());
	if (trimmed.at(-1) === '') trimmed.pop(); // `[]`, or a trailing comma
	if (trimmed.some((t) => t.startsWith('{') || /^[A-Za-z0-9_-]+:\s/.test(t))) return null;
	return trimmed.map(scalarText);
}

// One top-level entry of a frontmatter block: the key's line and everything under it.
// A line no key owns (a comment, a key this parser cannot read) has no `key`.
interface FrontmatterEntry {
	key?: string;
	lines: string[];
}

function frontmatterEntries(block: string): FrontmatterEntry[] {
	const lines = block.split('\n');
	const entries: FrontmatterEntry[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(FM_KEY_RE);
		const rest = m ? m[2].trim() : '';
		// YAML lets a list sit at its key's own indent, and a flow value close there.
		const atMargin = !m
			? null
			: rest === '' || rest.startsWith('#')
				? /^-(\s|$)/
				: /^[[{]/.test(rest)
					? /^[\]}]/
					: null;
		const entry: FrontmatterEntry = { ...(m ? { key: m[1] } : {}), lines: [lines[i]] };
		if (m || !FILLER_RE.test(lines[i])) {
			for (let j = i + 1; j < lines.length; j++) {
				if (/^\s+\S/.test(lines[j]) || atMargin?.test(lines[j])) {
					// Blank lines and comments between two owned lines belong to the value.
					entry.lines.push(...lines.slice(i + 1, j + 1));
					i = j;
				} else if (!FILLER_RE.test(lines[j])) break;
			}
		}
		entries.push(entry);
	}
	return entries;
}

function entryValue(entry: FrontmatterEntry): FrontmatterValue {
	const rest = entry.lines[0].match(FM_KEY_RE)![2].trim();
	const run = entry.lines.slice(1);
	if (rest === '' || rest.startsWith('#')) {
		const items = run.filter((l) => !FILLER_RE.test(l));
		if (items.length === 0) return '';
		if (items.every((l) => SIMPLE_ITEM_RE.test(l))) {
			return items.map((l) => scalarText(l.replace(/^\s*-\s/, '')));
		}
		return rest ? { indicator: rest, raw: run } : { raw: run };
	}
	// `|` keeps its line breaks, which a flat value cannot hold. `>` folds them away.
	if (/^\|[-+\d]*(\s+#.*)?$/.test(rest)) return { indicator: rest, raw: run };
	if (/^>[-+\d]*(\s+#.*)?$/.test(rest)) {
		return run
			.map((l) => l.trim())
			.filter(Boolean)
			.join(' ');
	}
	const folded = [rest, ...run.map((l) => l.trim())].filter(Boolean).join(' ');
	if (folded.startsWith('{')) return { indicator: rest, raw: run };
	if (folded.startsWith('[')) return flowItems(folded) ?? { indicator: rest, raw: run };
	return scalarText(folded);
}

// The text between the fences, and the body after them. Null when there is no block.
function splitFrontmatter(md: string): { block: string; body: string } | null {
	if (!md.startsWith('---\n')) return null;
	const close = /\n---[ \t]*(?:\n|$)/.exec(md.slice(3));
	if (!close) return null;
	const end = 3 + close.index;
	return {
		block: md.slice(4, end),
		body: md.slice(end + close[0].length).replace(/^\n/, '')
	};
}

/** The text between the frontmatter fences, exactly as written; '' when there is none. */
export function frontmatterText(md: string): string {
	return splitFrontmatter(md)?.block ?? '';
}

// Parse a leading `---` frontmatter block. Returns null frontmatter when the
// document has none. Tolerant: unparseable lines are skipped, not fatal —
// validate() reports on shape, readers shouldn't crash on it.
export function parseFrontmatter(md: string): { frontmatter: Frontmatter | null; body: string } {
	const split = splitFrontmatter(md);
	if (!split) return { frontmatter: null, body: md };
	const fm: Frontmatter = {};
	for (const entry of frontmatterEntries(split.block)) {
		if (entry.key !== undefined) fm[entry.key] = entryValue(entry);
	}
	return { frontmatter: fm, body: split.body };
}

function needsQuoting(v: string): boolean {
	return (
		v === '' ||
		NULL_RE.test(v) ||
		/^[\s'"\-?:[\]{}#&*!|>%@`]/.test(v) ||
		v.includes(': ') ||
		v.endsWith(':') ||
		v.includes(' #') ||
		/\s$/.test(v)
	);
}

function scalar(v: string): string {
	const flat = v.replace(/\r?\n/g, ' ').trim();
	// Backslash first: YAML reads `\` inside double quotes as an escape.
	return needsQuoting(flat) ? `"${flat.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : flat;
}

function serializeEntry(key: string, value: FrontmatterValue): string[] {
	if (isFrontmatterBlock(value)) {
		// Nesting we don't model — replay the original lines byte-for-byte.
		return [value.indicator ? `${key}: ${value.indicator}` : `${key}:`, ...value.raw];
	}
	if (!Array.isArray(value)) return [`${key}: ${scalar(value)}`];
	// Empty arrays inline — `key:` with no items would round-trip as ''.
	if (value.length === 0) return [`${key}: []`];
	return [`${key}:`, ...value.map((item) => `  - ${scalar(item)}`)];
}

// The documents a page's frontmatter came from, so values it did not change keep the
// exact lines they were written in.
export interface FrontmatterOrigin {
	// The page being changed. Its order, comments and unreadable lines are kept too.
	onto?: string;
	// New content the caller supplied, which wins where both hold the same value.
	from?: string;
}

const entriesOf = (md: string | undefined): FrontmatterEntry[] => {
	const split = md === undefined ? null : splitFrontmatter(md);
	return split ? frontmatterEntries(split.block) : [];
};

export function serializeFrontmatter(fm: Frontmatter, origin: FrontmatterOrigin = {}): string {
	const onto = entriesOf(origin.onto);
	const from = entriesOf(origin.from);
	const written = new Map<string, string[]>();
	for (const entry of [...onto, ...from]) {
		if (entry.key === undefined || !(entry.key in fm)) continue;
		// Keyed by name, so a repeated key is written once, with the value that was read.
		if (JSON.stringify(entryValue(entry)) === JSON.stringify(fm[entry.key])) {
			written.set(entry.key, entry.lines);
		}
	}
	const lines: string[] = ['---'];
	const done = new Set<string>();
	const emit = (key: string) => {
		if (done.has(key) || !(key in fm)) return;
		done.add(key);
		lines.push(...(written.get(key) ?? serializeEntry(key, fm[key])));
	};
	for (const entry of onto) {
		if (entry.key === undefined) lines.push(...entry.lines);
		else emit(entry.key);
	}
	for (const key of Object.keys(fm)) emit(key);
	// Supplied lines this parser cannot read (`x-acme.owner: z`) still belong to the page.
	for (const entry of from) {
		if (entry.key !== undefined || FILLER_RE.test(entry.lines[0])) continue;
		if (!lines.includes(entry.lines[0])) lines.push(...entry.lines);
	}
	lines.push('---');
	return lines.join('\n');
}

// Pass `origin` whenever the frontmatter came from a file or from supplied content.
export function withFrontmatter(fm: Frontmatter, body: string, origin?: FrontmatterOrigin): string {
	return `${serializeFrontmatter(fm, origin)}\n\n${body.replace(/^\n+/, '')}`;
}

// ---------- page title (ONE resolver — see below) ----------
//
// A page can state its name three ways: `title:` frontmatter, a body `# H1`, and
// its filename. Only two were ever consulted, by two separate copies of the same
// fallback (brain-index.ts and page-writes.ts), and the H1 — the name a reader
// actually sees — was ignored entirely. So a page could display as one thing,
// be listed as another, and be linkable by a third. Worse, every folder note
// without frontmatter was titled "index", because that is its filename.
//
// This is the single resolver. Order: explicit `title:` wins (an author said so),
// then the body's first H1 (what the page calls itself on screen), then the
// filename — or, for a folder note, the FOLDER's name, since "index" names nothing.
// Wikilinks resolve by title, so widening this also widens what `[[Foo]]` finds.

// Strip inline markup so a heading like `# **[[Acme]]**` yields "Acme".
function plainHeading(text: string): string {
	return text
		.replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1') // [[wiki|alias]] → wiki
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](href) → text
		.replace(/[*_`~]/g, '')
		.replace(/\s*#+\s*$/, '') // closing ATX hashes
		.trim();
}

// The first level-1 heading in a body, ignoring fenced code (a `# comment` inside
// a shell block is not a title). Returns '' when there is none.
export function firstHeading(body: string): string {
	const plain = body.replace(/^```[\s\S]*?^```/gm, '');
	for (const line of plain.split('\n')) {
		const m = line.match(/^#\s+(.+?)\s*$/);
		if (m) {
			const t = plainHeading(m[1]);
			if (t) return t;
		}
	}
	return '';
}

export function pageTitle(path: string, content: string): string {
	const { frontmatter, body } = parseFrontmatter(content);
	const declared = frontmatter?.title;
	if (typeof declared === 'string' && declared.trim()) return declared.trim();

	const heading = firstHeading(frontmatter ? body : content);
	if (heading) return heading;

	const name = path.split('/').pop() ?? path;
	// A folder note IS its folder, so its filename ("index") is never its name.
	if (isFolderNoteName(name)) {
		const parent = path.slice(0, path.lastIndexOf('/'));
		const folder = parent.split('/').pop();
		if (folder) return folder.replace(/-/g, ' ');
	}
	return name.replace(/\.md$/, '').replace(/-/g, ' ');
}

// ---------- links ----------

export interface PageLink {
	kind: 'md' | 'wiki';
	// md: the raw href as written; wiki: the page title.
	target: string;
	// The full matched text, for rewrites.
	raw: string;
}

// A link destination: bare, or in angle brackets when it holds a space.
const DEST = String.raw`<[^<>\n]*>|[^)\s<][^)\s]*`;
const MD_LINK_RE = new RegExp(String.raw`(!?\[[^\]]*\]\()(${DEST})((?:\s+"[^"]*")?\))`, 'g');
// A reference link's definition, `[label]: target "title"`. A footnote (`[^id]:`) is not one.
const LINK_DEF_RE =
	/^( {0,3}\[(?!\^)[^\]\n]+\]:[ \t]+)(<[^<>\n]*>|[^\s<]\S*)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$/gm;
// The frontmatter fields whose value is a path to another page (OKF §6.2).
const PATH_FIELDS = ['superseded_by'];
const WIKI_LINK_RE = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
const FENCE_RE = /^[ \t]*(```+|~~~+)/;
const INLINE_CODE_RE = /(`+)(?:(?!\1)[\s\S])*?\1/g;

// Blank out fenced blocks and code spans, keeping every other character (and every
// newline) where it was. Link syntax inside code is a code sample — `[[Name]]` on a
// conventions page teaching the syntax is not a link to a page called "Name", and
// reporting it as broken is noise no one can ever clear.
//
// Fences are scanned line by line rather than matched by one regex: an unterminated
// fence has to swallow the rest of the document, and expressing that as a regex
// alternation on `$` silently ends the block at the first line break under /m.
// Blank out fenced and inline code, preserving every character offset, so a
// caller can scan for links in the result and splice back into the original.
// Exported because the renderer needs the same answer: a `[[Name]]` inside a
// fence is a syntax example on a conventions page, not a link.
export function maskCode(md: string): string {
	const blank = (s: string) => s.replace(/[^\n]/g, ' ');
	let fence: string | null = null;
	const lines = md.split('\n').map((line) => {
		const inFence = fence !== null || FENCE_RE.test(line);
		fence = nextFence(line, fence);
		return inFence ? blank(line) : line;
	});
	return lines.join('\n').replace(INLINE_CODE_RE, blank);
}

// The open fence marker after `line`, or null outside a fence. A closing fence is the
// same character, at least as long as the opener.
export function nextFence(line: string, fence: string | null): string | null {
	const m = line.match(FENCE_RE);
	if (fence === null) return m ? m[1] : null;
	return m && m[1][0] === fence[0] && m[1].length >= fence.length ? null : fence;
}

// Is this href a URL, or an anchor on the same page, rather than a path in the brain?
export function isExternalHref(href: string): boolean {
	return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href.trim());
}

const unbracket = (dest: string) => (dest.startsWith('<') ? dest.slice(1, -1).trim() : dest);

// Every link in a page or a body: inline links, reference definitions, [[wikilinks]], and,
// when the text has frontmatter, its path fields.
export function extractLinks(content: string): PageLink[] {
	const scannable = maskCode(content);
	const links: PageLink[] = [];
	for (const re of [MD_LINK_RE, LINK_DEF_RE]) {
		for (const m of scannable.matchAll(re)) {
			const href = unbracket(m[2]);
			if (href === '' || isExternalHref(href)) continue;
			links.push({ kind: 'md', target: href, raw: m[0] });
		}
	}
	const { frontmatter } = parseFrontmatter(content);
	for (const key of PATH_FIELDS) {
		const value = frontmatter?.[key];
		// A value written as a link was found above.
		if (typeof value !== 'string' || value === '' || value.includes('](')) continue;
		if (value.startsWith('[[') || isExternalHref(value)) continue;
		links.push({ kind: 'md', target: value, raw: value });
	}
	for (const m of scannable.matchAll(WIKI_LINK_RE)) {
		links.push({ kind: 'wiki', target: m[1].trim(), raw: m[0] });
	}
	return links;
}

// ---------- wikilink resolution ----------
//
// A [[wikilink]] is written from memory, so its text is whatever the author calls
// the page: its title, its filename, either one in a different case, hyphens where
// the other has spaces, sometimes a folder path or a #heading. One key covers all
// of those, and BOTH SIDES of every comparison go through it. That symmetry is the
// point: a table keyed by raw filenames and queried with slugified link text never
// finds a page whose filename is not slug-shaped ("2026-06-26 Weekly Sync.md").

// The comparable form of one link target or page name. Empty when there is nothing
// left to match on (an anchor-only link, punctuation).
export function wikilinkKey(text: string): string {
	return text
		.split('/')
		.map((seg) => slugify(seg, ''))
		.filter(Boolean)
		.join('/');
}

// The name part of a raw wikilink target: no #heading or #^block anchor, no ./
// prefix, no .md extension.
export function wikilinkTargetName(rawTarget: string): string {
	return rawTarget.split('#')[0].trim().replace(/^\.\//, '').replace(/\.md$/i, '').trim();
}

export interface WikilinkIndex {
	byPath: Map<string, string>;
	byName: Map<string, string>;
	byTitle: Map<string, string>;
}

// Build the three lookup lanes, most specific first: path, filename, title. Pages
// are walked in path order and the FIRST claim on a key wins, so two pages sharing
// a name resolve the same way on every read (validate's ambiguousTitleSuggestions
// is what tells the author about the collision).
//
// The path lane holds every multi-segment SUFFIX of a page's path, not just the
// whole thing: a path-form link is written from wherever the author thinks the
// content root is, so [[Meetings/Weekly Sync]] has to reach
// wiki/Meetings/Weekly Sync.md without knowing about the wiki/ prefix.
export function buildWikilinkIndex(pages: { path: string; title: string }[]): WikilinkIndex {
	const byPath = new Map<string, string>();
	const byName = new Map<string, string>();
	const byTitle = new Map<string, string>();
	const claim = (map: Map<string, string>, key: string, path: string) => {
		if (key && !map.has(key)) map.set(key, path);
	};
	for (const p of [...pages].sort((a, b) => a.path.localeCompare(b.path))) {
		const noExt = p.path.replace(/\.md$/i, '');
		const segs = noExt.split('/');
		const file = segs[segs.length - 1];
		// A folder note IS its folder: [[Atlas]] and [[Projects/Atlas]] mean this page.
		// Its literal filename ("index") is a key every folder in the brain would
		// claim, so it never becomes one — but its literal path still resolves.
		const isNote = isFolderNoteName(`${file}.md`);
		if (isNote) claim(byPath, wikilinkKey(noExt), p.path);
		const own = isNote ? segs.slice(0, -1) : segs;
		for (let i = 0; i < own.length - 1; i++)
			claim(byPath, wikilinkKey(own.slice(i).join('/')), p.path);
		if (own.length) claim(byName, wikilinkKey(own[own.length - 1]), p.path);
		claim(byTitle, wikilinkKey(p.title), p.path);
	}
	return { byPath, byName, byTitle };
}

// The page a [[wikilink]] points at, or undefined when nothing matches.
export function resolveWikilink(index: WikilinkIndex, rawTarget: string): string | undefined {
	const key = wikilinkKey(wikilinkTargetName(rawTarget));
	if (!key) return undefined; // [[#Section]] — an anchor on this page, not a link out
	return index.byPath.get(key) ?? index.byName.get(key) ?? index.byTitle.get(key);
}

function decodePath(path: string): string {
	try {
		return decodeURIComponent(path);
	} catch {
		return path; // a bare `%` in a file name, not an escape
	}
}

// The characters that would end or change a markdown destination.
const encodePath = (path: string) =>
	path.replace(
		/[\s%()<>#?"\\]/g,
		(c) => encodeURIComponent(c).replace(/[()]/, (p) => '%' + p.charCodeAt(0).toString(16)) // encodeURIComponent leaves parentheses
	);

// Resolve a relative href written in `fromPath` to a repo-root path.
// Strips #fragments and decodes percent-escapes. A leading "/" means repo root.
export function resolveRelative(fromPath: string, href: string): string {
	const clean = decodePath(href.split('#')[0].split('?')[0]);
	if (clean === '') return fromPath;
	const parts = clean.startsWith('/')
		? clean.slice(1).split('/')
		: [...fromPath.split('/').slice(0, -1), ...clean.split('/')];
	const out: string[] = [];
	for (const part of parts) {
		if (part === '' || part === '.') continue;
		if (part === '..') out.pop();
		else out.push(part);
	}
	return out.join('/');
}

// Whether a link climbs above the brain root on its way to its target.
// `resolveRelative` clamps such a climb at the root, so its result alone cannot tell.
export function climbsAboveRoot(fromPath: string, href: string): boolean {
	const clean = decodePath(href.split('#')[0].split('?')[0]);
	const parts = clean.startsWith('/')
		? clean.slice(1).split('/')
		: [...fromPath.split('/').slice(0, -1), ...clean.split('/')];
	let depth = 0;
	for (const part of parts) {
		if (part === '' || part === '.') continue;
		if (part !== '..') depth++;
		else if (--depth < 0) return true;
	}
	return false;
}

// The relative path from one repo path to another, as plain text.
export function relativePath(fromPath: string, toPath: string): string {
	const from = fromPath.split('/').slice(0, -1);
	const to = toPath.split('/');
	let common = 0;
	while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
	const ups = from.length - common;
	return [...Array(ups).fill('..'), ...to.slice(common)].join('/');
}

// The same path as a link destination: percent-encoded, so it needs no brackets.
export function relativeHref(fromPath: string, toPath: string): string {
	return encodePath(relativePath(fromPath, toPath));
}

// Rewrite every in-brain destination in a page or a body: inline links, reference
// definitions and, when the text has frontmatter, path fields. `to` returns the new href,
// or null to leave the link exactly as it is.
function mapHrefs(text: string, to: (href: string) => string | null): string {
	const site = (raw: string, before: string, dest: string, after: string) => {
		const href = unbracket(dest);
		const next = href === '' || isExternalHref(href) ? null : to(href);
		return next === null ? raw : before + next + after;
	};
	const out = text.replace(MD_LINK_RE, site).replace(LINK_DEF_RE, site);
	const split = splitFrontmatter(out);
	if (!split) return out;
	const block = split.block
		.split('\n')
		.map((line) => {
			const key = PATH_FIELDS.find((k) => line.startsWith(`${k}: `));
			if (!key) return line;
			const value = line.slice(key.length + 2).trim();
			const comment = value.match(/\s#\s.*$/)?.[0] ?? '';
			const href = scalarText(value);
			if (href === '' || isExternalHref(href) || /^[[{|>]/.test(href)) return line;
			const next = to(href);
			return next === null ? line : `${key}: ${scalar(next)}${comment}`;
		})
		.join('\n');
	return block === split.block ? out : `---\n${block}${out.slice(4 + split.block.length)}`;
}

const fragmentOf = (href: string) => (href.includes('#') ? href.slice(href.indexOf('#')) : '');

// Rewrite every markdown link in `content` (the page at `fromPath`, or its body) that
// resolves to `oldTarget` so it points at `newTarget` instead, keeping a root-relative
// link root-relative. Returns the new text and how many links changed.
export function rewriteMdLinks(
	content: string,
	fromPath: string,
	oldTarget: string,
	newTarget: string
): { body: string; changed: number } {
	let changed = 0;
	const body = mapHrefs(content, (href) => {
		if (resolveRelative(fromPath, href) !== oldTarget) return null;
		changed++;
		const path = href.startsWith('/')
			? `/${encodePath(newTarget)}`
			: relativeHref(fromPath, newTarget);
		return path + fragmentOf(href);
	});
	return { body, changed };
}

// Rewrite a moved page's own outbound relative links so they still resolve
// from its new location (targets are unchanged; only the relative form is).
export function rebaseMdLinks(content: string, oldPath: string, newPath: string): string {
	return mapHrefs(content, (href) => {
		// A root-relative link does not depend on where the page is.
		if (href.startsWith('/')) return null;
		const target = resolveRelative(oldPath, href);
		// Already the right path, whichever way it is escaped.
		if (decodePath(href.split('#')[0]) === relativePath(newPath, target)) return null;
		return relativeHref(newPath, target) + fragmentOf(href);
	});
}

// Repoint every wikilink that referred to `oldTarget` at `newTarget`, whatever
// spelling it was written in. Matching goes through wikilinkKey, so it covers the
// same forms resolution does — a rename that only repointed the exact old title
// would leave the filename-spelled links behind, pointing at nothing.
// #anchors and |aliases are preserved; the replacement is a function so a `$&` in
// the new name stays literal (see docs/references.md).
export function rewriteWikiLinks(
	body: string,
	oldTarget: string,
	newTarget: string
): { body: string; changed: number } {
	const oldKey = wikilinkKey(wikilinkTargetName(oldTarget));
	if (!oldKey) return { body, changed: 0 };
	const replacement = newTarget.trim();
	let changed = 0;
	const out = body.replace(WIKI_LINK_RE, (raw, target: string) => {
		const [name, ...anchor] = target.split('#');
		if (wikilinkKey(wikilinkTargetName(name)) !== oldKey) return raw;
		changed++;
		return raw.replace(target, () => [replacement, ...anchor].join('#'));
	});
	return { body: out, changed };
}

// ---------- wiki/log.md editing ----------

// Prepend a fresh `## YYYY-MM-DD` block above the first existing date heading.
// Doesn't try to merge same-day entries — keeps the logic obvious.
export function insertLogEntry(currentLog: string, dateIso: string, bullet: string): string {
	const block = `## ${dateIso}\n\n- ${bullet}\n\n`;
	const firstHeadingIdx = currentLog.search(/\n## /);
	if (firstHeadingIdx > 0) {
		return currentLog.slice(0, firstHeadingIdx + 1) + block + currentLog.slice(firstHeadingIdx + 1);
	}
	// No prior date headings — insert before the HTML comment placeholder, or
	// just append before any trailing newlines.
	const commentIdx = currentLog.indexOf('<!--');
	if (commentIdx >= 0) {
		return currentLog.slice(0, commentIdx) + block + currentLog.slice(commentIdx);
	}
	return currentLog.replace(/\s*$/, '\n\n') + block;
}

// ---------- base64 (Worker-safe, UTF-8 correct) ----------

// `btoa`/`atob` only handle single-byte strings; markdown contains Unicode.
export function base64ToUtf8(b64: string): string {
	const binary = atob(b64.replace(/\n/g, ''));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return new TextDecoder().decode(bytes);
}
