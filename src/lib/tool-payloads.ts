// The wire contract between the Worker's tools and the widget, read from the widget's
// side. Every tool result the app renders passes through one of these parsers, so the
// answer to "what does the app do with a field the server did not send" is in one
// place and pinned by `pnpm test:payloads`.
//
// Pure and SDK-free. The result type is structural (`ToolResultLike`) rather than the
// SDK's `CallToolResult`, so the parsers can be tested without a client and the app
// bundle does not pull the SDK's types into `src/lib/`.
//
// Two rules every parser follows:
//   - A missing or malformed field degrades to an empty value (an empty list, an empty
//     string, `undefined`), never to a throw: a payload that is mostly right still
//     renders. The element types are trusted as sent; only the envelope is checked.
//   - An `isError` result is refused before any field is read (`payloadOf`). A failed
//     call comes back as a RESULT carrying `isError`, not as a rejection, and parsing
//     its empty payload reads as a successful empty answer: "zero brains", "no pages",
//     "no matches". `fetchPaths` did exactly that and cached an empty tree for a failed
//     list_pages.

import type { OpenQuestions } from './open-questions.ts';
import type { PathPolicy } from './brain-policy.ts';

// ---------- payload element types ----------
// Mirrors of what the tools put in structuredContent. `app/core/types.ts` re-exports
// them, so the app imports one vocabulary.

/** The signed-in user, as reported by the whoami tool. All optional: static-bearer mode has no identity. */
export interface Identity {
	email?: string;
	login?: string;
	role?: string;
	org?: string;
	activeBrainLabel?: string;
}

export interface Hit {
	path: string;
	line: number;
	text: string;
	// The brain the hit is in. Opening a hit from a brain other than the active one has
	// to switch first, because navigateTo resolves its path against the ACTIVE brain.
	brain?: string;
	brainLabel?: string;
	/** The page's own `status` says it is no longer current. */
	retired?: boolean;
	/** Subjects in the query that the hit's brain declares this page the source for. */
	owns?: string[];
}

/** The file-tree payload (one list_pages call, or an inline browse_brain result). */
export interface BrowseData {
	paths: string[];
	titleByPath: Record<string, string>;
	// Attachments (images, PDFs). Listed apart from `hidden` because they are content
	// someone deliberately added, not repo plumbing.
	assets: string[];
	hidden: string[];
	needsConfig: boolean;
}

/** One change in the activity feed (view_activity in src/tools/apps.ts). */
export interface ActivityEntry {
	sha: string;
	shortSha: string;
	message: string;
	path?: string;
	authorName: string;
	authorLogin?: string;
	date: string;
	/** Absent for a brain with no web host, such as the local runtime's folder. */
	url?: string;
}

/** Graph view payload (view_graph in src/tools/apps.ts). Nodes are pages; links are deduped undirected references. */
export interface GraphNode {
	id: string;
	title: string;
	group: string;
	degree: number;
}
export interface GraphLink {
	source: string;
	target: string;
}

/** Org roster payload (src/tools/members.ts). Roles are the DB tokens. */
export type MemberRole = 'viewer' | 'editor' | 'admin' | 'owner';
export interface Member {
	user_id: string;
	email: string;
	name: string | null;
	github_login: string | null;
	role: MemberRole;
	added_at: string;
}
export interface Invite {
	invite_id: string;
	email: string;
	role: MemberRole;
	invited_at: string;
	expires_at: string;
}
export interface MemberSelf {
	user_id: string;
	role: MemberRole;
}

// Usage analytics (the `analytics` tool). Produced by summarize() in src/lib/usage.ts.
export interface UsageWindow {
	from: string;
	to: string;
	days: number;
}
export interface UsageTotals {
	activeUsers: number;
	members: number;
	reads: number;
	writes: number;
	admin: number;
	calls: number;
	errors: number;
}
export interface UsagePoint {
	day: string;
	reads: number;
	writes: number;
}
export interface UsagePerson {
	user_id: string;
	name: string | null;
	email: string | null;
	role: string | null;
	reads: number;
	writes: number;
	admin: number;
	lastActive: string | null;
	/** Activity from someone no longer on the roster. */
	former: boolean;
}
export interface UsageBrain {
	brain_id: string;
	label: string;
	reads: number;
	writes: number;
	people: number;
	lastActive: string | null;
}

/** A brain the user can reach (src/tools/brains.ts). Drives the nav switcher. */
export interface BrainRow {
	id: string;
	label: string;
	role: string;
	active: boolean;
	canManage?: boolean; // caller is admin+ in this brain's ORG (can disconnect it)
	canShare?: boolean; // caller is admin+ ON THIS BRAIN (can change who reaches it)
	visibility?: string; // 'org' | 'private': drives the Private badge
	orgId?: string; // so the UI can target adds per-org, independent of the active brain
	orgLabel?: string;
	needsConfig?: boolean; // adopted repo with no content under its roots: offer "Set up"
	configPrUrl?: string; // a configure PR is pending (protected repo): show "Review PR"
	// Readable, never writable, by anyone including the org's admins. The role the row
	// carries is already capped to viewer; this is the flag the cap came from.
	readOnly?: boolean;
}

/** An org the caller can add a brain to, identified by its own id: the org waiting for its FIRST repo holds no brain to name it with. */
export interface OrgTarget {
	orgId: string;
	orgLabel: string;
}

/** Per-brain access payload (src/tools/brain-access.ts). `role` is the caller's role ON THIS BRAIN; `via` says how they got it. */
export interface BrainAccessEntry {
	user_id: string;
	email: string;
	name: string | null;
	role: MemberRole;
	// 'guest' is a grant held by someone outside the organization.
	via: 'grant' | 'org' | 'guest';
	granted_at?: string;
	// An organization admin shared a brain they did not create with themselves.
	self_granted?: boolean;
}
/** The caller in both scopes at once. `role` is null for an organization admin who stewards a private brain without opening it; `orgRole` is null for a guest. `canShare` is sharingAuthority's answer. */
export interface BrainAccessSelf {
	user_id: string;
	role: MemberRole | null;
	orgRole: MemberRole | null;
	canShare: boolean;
}

/** One entry in the "Connected accounts" roster (src/tools/connected-accounts.ts). */
export interface ConnectedAccount {
	kind: 'email';
	is_self: boolean;
	user_id?: string;
	email?: string;
	name?: string | null;
}

/** Which optional server surfaces exist. Rides the `brains` payload because that is the call the app always makes on open. */
export interface ServerFeatures {
	analytics?: boolean;
	/** Anyone besides the operator can sign in, so the people and sharing tools exist. */
	people?: boolean;
	webBase?: string;
}

// ---------- the wire: what each tool sends ----------
// One interface per payload the app reads. The server builds each
// `structuredContent` literal `satisfies` its interface, and each parser below reads
// through `Partial<>` of the same one, so renaming a field on either side fails
// typecheck on the other instead of blanking a screen at runtime. Partial on the
// read side because the parsers still tolerate a payload from an older or newer
// Worker: the type ties the NAMES together, the parser decides what a missing field
// becomes.

/** The brain a result is about. Every app tool carries it so the widget can name the brain it is drawing. */
export interface ActiveBrainRef {
	id: string;
	label: string;
}

interface InBrain {
	config: PathPolicy;
	activeBrain: ActiveBrainRef;
}

export interface ListPagesWire extends InBrain {
	pages: { path: string; title: string }[];
	assets: string[];
	hidden: string[];
	needsConfig: boolean;
}

export type PageReference = { brain: string; path: string; exact: true };
export interface ReadPageWire {
	/** read_page: only when the call named a brain, for a link from another one. */
	webUrl?: string;
	claimJudgments?: { at: string; why: string; references: string[] }[];
	testingPages?: string[];
	claimObservations?: {
		table: string;
		path: string;
		key: string;
		date: string;
		gist: string;
		stance: string;
		provenance: string;
	}[];
	claimTests?: {
		total: number;
		recent: {
			path: string;
			checkDate: string;
			citation?: string;
			expected?: string;
			outcome: string | null;
			lesson?: string;
		}[];
	};
	path: string;
	markdown: string;
	sha: string;
	reference?: PageReference;
	ownedSubjects?: string[];
}

export interface PageViewWire extends InBrain, ReadPageWire {
	view: 'page';
}

export interface EditViewWire extends InBrain, ReadPageWire {
	view: 'edit';
}

/** The tree rides along only while it is small (MAX_INLINE_TREE_CHARS); otherwise the app fetches it with list_pages. */
export interface BrowseViewWire extends InBrain {
	view: 'browse';
	webUrl?: string;
	needsConfig: boolean;
	paths?: string[];
	pages?: { path: string; title: string }[];
	assets?: string[];
	hidden?: string[];
}

export interface ActivityViewWire extends InBrain {
	view: 'activity';
	webUrl?: string;
	scope: { path?: string };
	entries: ActivityEntry[];
}

/** One page the data-policy guard flagged, as the Review screen lists it. */
export interface ReviewPolicyPage {
	path: string;
	count: number;
	kinds: { kind: string; count: number }[];
}

/** One open item as the Review screen lists it: a finding's key and headline, or a due-area line. */
export interface OpenRowWire {
	expected?: string;
	outcomeSha?: string;
	/** Page to open in this brain when the item has a single source. */
	sourcePath?: string;
	key: string;
	headline: string;
}

/** What is open in a brain, by bucket (`openListRows`, src/lib/open-findings.ts). */
export interface OpenListWire {
	/** What could not be read, so an empty list does not pass for nothing open. */
	warnings?: string[];
	questions?: OpenQuestions;
	due: OpenRowWire[];
	coming: OpenRowWire[];
	findings: OpenRowWire[];
	otherDates: OpenRowWire[];
	offer: OpenRowWire | null;
}

export interface HarvestBatch {
	table: string;
	source: string;
	pending_batch: string;
	n: number;
	first_day: string;
	last_day: string;
}

/** The Review screen (view_review in src/tools/apps.ts): what is open for any reader, plus the data-policy block for brain admins. */
export interface ReviewViewWire extends InBrain {
	view: 'review';
	batches?: HarvestBatch[];
	webUrl?: string;
	open: OpenListWire;
	policy?: {
		mode: 'off' | 'shadow';
		total: number;
		pages: ReviewPolicyPage[];
		coverage: { baseline: 'none' | 'running' | 'done'; text: string };
	};
}

/** One step of the baseline scan (review_brain, check "sensitive-data"). */
export interface BaselineStepWire {
	baseline: {
		status: 'running' | 'done';
		filesScanned: number;
		filesSkipped: number;
		detections: number;
	};
}

/** One step of an organization's checks (review_brain, against "organization"). */
export interface OrgChecksWire {
	organization: {
		brains: number;
		pending: number;
		steps: number;
		// Across every brain's current pass, not only the brain this call stepped.
		pairsChecked: number;
		findings: number;
		costUsd: number;
	};
}

/** One step of the model consolidation pass (review_brain, check "contradictions"). */
export interface ConsolidationStepWire {
	consolidation: {
		status: 'running' | 'stopped' | 'done';
		pairsChecked: number;
		pairsSkipped: number;
		pairsScreened: number;
		pairsUnchanged: number;
		// About how many pairs the pass has yet to check. Absent when it was not counted.
		pairsLeft?: number;
		findings: number;
		costUsd: number;
	} | null;
}

export interface GraphViewWire extends InBrain {
	view: 'graph';
	webUrl?: string;
	nodes: GraphNode[];
	edges: GraphLink[];
	focus?: string;
	truncated: boolean;
}

/**
 * brains, switch_brain, create_brain, connect_brain, configure_brain and
 * disconnect_brain. Only `brains` carries `orgs` and `features`; an ABSENT `orgs`
 * means "not known", so a failed lookup must be left out rather than sent as [].
 */
export interface BrainsWire {
	view: 'brains';
	brains: BrainRow[];
	active?: string;
	switched?: boolean;
	features?: ServerFeatures;
	orgs?: OrgTarget[];
	createdId?: string;
	connectedId?: string;
	needsConfig?: boolean;
	moved?: boolean;
	from?: string;
	to?: string;
}

export interface MembersWire {
	view: 'members';
	members: Member[];
	invites: Invite[];
	me: MemberSelf;
	activeBrain?: ActiveBrainRef;
}

export interface BrainAccessWire {
	view: 'brain-access';
	access: BrainAccessEntry[];
	invites: Invite[];
	visibility: string;
	activeBrain: ActiveBrainRef;
	me: BrainAccessSelf;
}

/** One org the caller is a member of, as whoami reports it. */
export interface OrgMembershipWire {
	orgId: string;
	orgLabel: string;
	role: string;
}

/** whoami. Every field is optional: static-bearer mode has no identity at all. */
export interface IdentityWire {
	email?: string;
	login?: string;
	role?: string;
	org?: string;
	activeBrain?: ActiveBrainRef;
	// Every org the caller is a MEMBER of, at their org role. Guest grants add none.
	// Absent when the lookup failed, so a client never reads a failure as "no orgs".
	orgs?: OrgMembershipWire[];
}

/** connected_accounts' own view, and the `{accounts}` every unlink returns. */
export interface AccountsWire {
	accounts: ConnectedAccount[];
}

export interface SettingsWire extends IdentityWire, AccountsWire {
	view: 'settings';
}

export interface AnalyticsWire {
	view: 'analytics';
	orgName: string;
	window: UsageWindow;
	totals: UsageTotals;
	series: UsagePoint[];
	brains: UsageBrain[];
	people: UsagePerson[];
	canSeePeople: boolean;
	truncated: boolean;
	footnote: string;
	activeBrain?: ActiveBrainRef;
}

export interface SearchWire {
	references?: PageReference[];
	hits: Hit[];
	terms: string[];
	pagesMatched: number;
	probe: unknown;
	scope: 'all' | 'org' | 'brain';
}

export interface ReadMediaWire {
	path: string;
	mimeType: string;
	size: number;
	/** Only when the call asked for the bytes (include_data). */
	dataUri?: string;
	/** A signed link to the file, when the deployment can issue one (src/lib/asset-link.ts). */
	downloadUrl?: string;
	/** ISO time the link stops working. */
	expiresAt?: string;
}

// ---------- the result envelope ----------

/** The part of an MCP tool result the app reads. Structurally compatible with the SDK's CallToolResult. */
export interface ToolResultLike {
	isError?: boolean;
	content?: ReadonlyArray<{ type: string; text?: unknown }>;
	structuredContent?: unknown;
}

export type Payload = Record<string, unknown>;

export function firstText(result: ToolResultLike): string {
	const block = (result.content ?? []).find((b) => b.type === 'text');
	return block && 'text' in block ? String(block.text) : '';
}

/** The structured payload, or an empty one. Never throws: the caller has already decided what an error means. */
export function structuredOf(result: ToolResultLike): Payload {
	const sc = result.structuredContent;
	return sc && typeof sc === 'object' && !Array.isArray(sc) ? (sc as Payload) : {};
}

/** The structured payload of a SUCCESSFUL result. An `isError` result throws its text. */
export function payloadOf(result: ToolResultLike): Payload {
	if (result.isError) throw new Error(firstText(result));
	return structuredOf(result);
}

/** Does an error message signal the "no brain yet" state? Brain-scope tools throw NoBrainError server-side for a caller with an org but no brain. */
export function isNoBrain(s: string): boolean {
	return /don.?t have a brain yet/i.test(s);
}

/**
 * A payload narrowed to one wire type's field NAMES, with every value still
 * `unknown`. Reading `w.edges` compiles only while GraphViewWire has an `edges`
 * field, which is what ties a parser to the server literal that satisfies the same
 * type; the value is still checked at runtime, because a payload from another
 * Worker version may not match.
 */
type Wire<W> = { readonly [K in keyof W]?: unknown };
function wire<W>(sc: Payload): Wire<W> {
	return sc as Wire<W>;
}

function str(v: unknown): string | undefined {
	return typeof v === 'string' ? v : undefined;
}
function list<T>(v: unknown): T[] {
	return Array.isArray(v) ? (v as T[]) : [];
}
function obj(v: unknown): Payload {
	return v && typeof v === 'object' && !Array.isArray(v) ? (v as Payload) : {};
}

// ---------- the tree ----------

/** path -> title from a `pages` field. Tolerant of a missing or malformed field so the tree still renders under filenames. */
export function pagesToTitleMap(pages: unknown): Record<string, string> {
	const map: Record<string, string> = {};
	for (const p of list<Payload>(pages)) {
		if (p && typeof p.path === 'string' && typeof p.title === 'string') map[p.path] = p.title;
	}
	return map;
}

/**
 * The tree carried by a payload, or null when it carries none.
 *
 * list_pages sends `pages` (path + title per page) and no `paths`; browse_brain sends
 * `paths` and `pages` while the tree fits in the result, and neither when it does
 * not, which is when the app fetches the tree itself. `paths` wins where both exist,
 * else it is derived from `pages` in order.
 */
export function parseTree(sc: Payload): BrowseData | null {
	const w = wire<BrowseViewWire>(sc);
	const pages = list<Payload>(w.pages);
	const paths = Array.isArray(w.paths)
		? list<string>(w.paths)
		: Array.isArray(w.pages)
			? pages.map((p) => str(p?.path)).filter((p): p is string => p !== undefined)
			: null;
	if (paths === null) return null;
	return {
		paths,
		titleByPath: pagesToTitleMap(w.pages),
		assets: list<string>(w.assets),
		hidden: list<string>(w.hidden),
		needsConfig: !!w.needsConfig
	};
}

/** A list_pages result as the tree. Throws on an error result, and on a result with no page list, rather than answering "empty brain". */
export function parseListPages(result: ToolResultLike): BrowseData {
	const tree = parseTree(payloadOf(result));
	if (!tree) throw new Error('list_pages: no page list in the result');
	return tree;
}

/**
 * Is this payload still an answer to the question the widget asked?
 *
 * A self-boot fetch goes out with no brain named, so it answers about the
 * connection's brain, and an opening result can land while it is in flight and name
 * a different one. Adopting the stale answer would rename the crumb, reset the path
 * policy, and cache another brain's page list behind the page on screen. A payload
 * that names no brain, or a widget that has none yet, is always accepted.
 */
export function answersFor(sc: Payload, activeBrainId: string | undefined): boolean {
	const w = wire<ListPagesWire>(sc);
	const answered = str(obj(w.activeBrain).id);
	return !activeBrainId || !answered || answered === activeBrainId;
}

// ---------- pages ----------

export interface PageContent {
	path: string;
	markdown: string;
	/** The blob sha the markdown is a render of. Absent when the server sent none. */
	sha?: string;
}

export function parsePage(sc: Payload): PageContent {
	const w = wire<PageViewWire>(sc);
	return { path: str(w.path) ?? '', markdown: str(w.markdown) ?? '', sha: str(w.sha) };
}

/** The editor's payload. The editor needs a sha to save against, so a missing one is '' rather than absent, and the path the caller asked for stands in when the server names none. */
export function parseEdit(sc: Payload, fallbackPath = ''): Required<PageContent> {
	const page = parsePage(sc);
	return { path: page.path || fallbackPath, markdown: page.markdown, sha: page.sha ?? '' };
}

/** read_page: the page is the text block; the sha rides in structuredContent. */
export function parseReadPage(result: ToolResultLike): { markdown: string; sha: string } {
	const w = wire<ReadPageWire>(payloadOf(result));
	return { markdown: firstText(result), sha: str(w.sha) ?? '' };
}

export function parseAsset(sc: Payload): {
	mimeType: string;
	size: number;
	dataUri: string;
	downloadUrl: string;
} {
	const w = wire<ReadMediaWire>(sc);
	return {
		mimeType: str(w.mimeType) ?? '',
		size: typeof w.size === 'number' ? w.size : 0,
		dataUri: str(w.dataUri) ?? '',
		downloadUrl: str(w.downloadUrl) ?? ''
	};
}

export function parseSearchHits(sc: Payload): Hit[] {
	const w = wire<SearchWire>(sc);
	return list<Hit>(w.hits);
}

// ---------- views ----------

export function parseActivity(sc: Payload): { entries: ActivityEntry[]; scopePath?: string } {
	const w = wire<ActivityViewWire>(sc);
	return { entries: list<ActivityEntry>(w.entries), scopePath: str(obj(w.scope).path) };
}

export interface ReviewPolicy {
	mode: 'off' | 'shadow';
	total: number;
	pages: ReviewPolicyPage[];
	coverage: { baseline: 'none' | 'running' | 'done'; text: string };
}

const EMPTY_OPEN: OpenListWire = { due: [], coming: [], findings: [], otherDates: [], offer: null };

function parseRows(v: unknown): OpenRowWire[] {
	return list<OpenRowWire>(v)
		.filter((r) => typeof r?.key === 'string' && typeof r?.headline === 'string')
		.map((r) => ({
			key: r.key,
			headline: r.headline,
			expected: typeof r.expected === 'string' ? r.expected : undefined,
			outcomeSha:
				r.key.startsWith('prediction-due:') && typeof r.outcomeSha === 'string'
					? r.outcomeSha
					: undefined,
			sourcePath:
				typeof r.sourcePath === 'string' && r.sourcePath.endsWith('.md') ? r.sourcePath : undefined
		}));
}

function parseQuestions(v: unknown): OpenQuestions | undefined {
	const q = obj(v);
	const items = list<unknown>(q.items).filter(
		(i): i is string => typeof i === 'string' && i.trim().length > 0
	);
	if (typeof q.sourcePath !== 'string' || !q.sourcePath.endsWith('.md') || !items.length)
		return undefined;
	const total =
		typeof q.total === 'number' && Number.isSafeInteger(q.total) && q.total >= items.length
			? q.total
			: items.length;
	const e = obj(q.edit);
	const lines = list<unknown>(e.lines);
	const edit =
		typeof e.sha === 'string' &&
		e.sha &&
		lines.length === items.length &&
		list(q.items).length === items.length
			? {
					sha: e.sha,
					lines: lines.map((l) =>
						typeof l === 'string' && /^[*+-][ \t]+[^\r\n]+$/.test(l) ? l : null
					)
				}
			: undefined;
	const rows = list<unknown>(q.evidence);
	const evidence =
		rows.length === items.length && list(q.items).length === items.length
			? rows.map((value) => {
					const r = obj(value);
					return typeof r.path === 'string' &&
						r.path.endsWith('.md') &&
						typeof r.expected === 'string' &&
						typeof r.outcome === 'string'
						? {
								path: r.path,
								expected: r.expected,
								outcome: r.outcome,
								lesson: typeof r.lesson === 'string' ? r.lesson : undefined
							}
						: null;
				})
			: undefined;
	return { sourcePath: q.sourcePath, total, items, edit, evidence };
}

/** The open list and, for brain admins, the policy block. A result without `open` (an older server) reads as nothing open. */
// The only elicitation rendered by browser Review is the per-row decision
// schema issued by sync_records. Reject incomplete or unfamiliar prompts.
export function parseHarvestForm(value: unknown) {
	const error = new Error('Could not load the harvest form. Refresh Review.');
	const result = obj(value);
	const requests = Object.entries(obj(result.inputRequests));
	if (result.resultType !== 'input_required' || requests.length !== 1) throw error;
	const [id, raw] = requests[0];
	const request = obj(raw);
	const params = obj(request.params);
	const schema = obj(params.requestedSchema);
	const names = list<string>(schema.required);
	if (
		!/^[a-f0-9]{64}$/.test(id) ||
		request.method !== 'elicitation/create' ||
		schema.type !== 'object' ||
		!names.length ||
		names.length > 10
	)
		throw error;
	const items = names.map((name, i) => {
		if (name !== 'item' + (i + 1)) throw error;
		const field = obj(obj(schema.properties)[name]);
		const options = list<string>(field.enum);
		if (
			field.type !== 'string' ||
			options[0] !== 'Skip' ||
			options.some(
				(x) => !['Skip', 'Save', 'Not a record', 'Exclude', 'Discard draft'].includes(x)
			) ||
			!str(field.title) ||
			!str(field.description)
		)
			throw error;
		return { name, title: String(field.title), description: String(field.description), options };
	});
	return { id, items, message: str(params.message) ?? '' };
}

export function parseReview(sc: Payload): {
	batches?: HarvestBatch[];
	open: OpenListWire;
	policy?: ReviewPolicy;
} {
	const w = wire<ReviewViewWire>(sc);
	const o = obj(w.open);
	const open: OpenListWire = w.open
		? {
				warnings: list<string>(o.warnings).filter((x) => typeof x === 'string'),
				questions: parseQuestions(o.questions),
				due: parseRows(o.due),
				coming: parseRows(o.coming),
				findings: parseRows(o.findings),
				otherDates: parseRows(o.otherDates),
				offer: parseRows(o.offer ? [o.offer] : [])[0] ?? null
			}
		: EMPTY_OPEN;
	const batches = list<HarvestBatch>(w.batches).filter(
		(b) =>
			typeof b?.pending_batch === 'string' &&
			typeof b.table === 'string' &&
			typeof b.source === 'string' &&
			typeof b.first_day === 'string' &&
			typeof b.last_day === 'string' &&
			Number.isInteger(b.n) &&
			b.n > 0
	);
	const basic = batches.length ? { open, batches } : { open };
	if (!w.policy) return basic;
	const p = obj(w.policy);
	const pages = list<ReviewPolicyPage>(p.pages).filter((x) => typeof x?.path === 'string');
	const cov = obj(p.coverage);
	return {
		...basic,
		policy: {
			mode: p.mode === 'off' ? 'off' : 'shadow',
			total: typeof p.total === 'number' ? p.total : 0,
			pages: pages.map((x) => ({
				path: x.path,
				count: typeof x.count === 'number' ? x.count : 0,
				kinds: list<{ kind: string; count: number }>(x.kinds)
			})),
			coverage: {
				baseline: cov.baseline === 'running' || cov.baseline === 'done' ? cov.baseline : 'none',
				text: str(cov.text) ?? ''
			}
		}
	};
}

// A step whose payload carries no status reads as unfinished, so a caller looping on
// `done` stops at the failure instead of reporting a finished scan.
export function parseBaselineStep(sc: Payload): { done: boolean; filesScanned: number } {
	const b = obj(wire<BaselineStepWire>(sc).baseline);
	return {
		done: b.status === 'done',
		filesScanned: typeof b.filesScanned === 'number' ? b.filesScanned : 0
	};
}

export function parseGraph(sc: Payload): {
	nodes: GraphNode[];
	links: GraphLink[];
	focus?: string;
	truncated: boolean;
} {
	const w = wire<GraphViewWire>(sc);
	return {
		nodes: list<GraphNode>(w.nodes),
		links: list<GraphLink>(w.edges),
		focus: str(w.focus),
		truncated: !!w.truncated
	};
}

export function parseMembers(sc: Payload): {
	members: Member[];
	invites: Invite[];
	me: MemberSelf;
} {
	const w = wire<MembersWire>(sc);
	const me = obj(w.me);
	return {
		members: list<Member>(w.members),
		invites: list<Invite>(w.invites),
		me: { user_id: str(me.user_id) ?? '', role: (str(me.role) as MemberRole) ?? 'viewer' }
	};
}

export function parseBrainAccess(sc: Payload): {
	access: BrainAccessEntry[];
	invites: Invite[];
	visibility: string;
	brainId: string;
	brainLabel: string;
	me: BrainAccessSelf;
} {
	const w = wire<BrainAccessWire>(sc);
	const me = obj(w.me);
	const active = obj(w.activeBrain);
	return {
		access: list<BrainAccessEntry>(w.access),
		invites: list<Invite>(w.invites),
		visibility: str(w.visibility) ?? 'org',
		// Carried so the panel and its share flow keep acting on the brain the user
		// opened, not on whatever happens to be active: the Share control in the brains
		// list can target a brain that is not the current one.
		brainId: str(active.id) ?? '',
		brainLabel: str(active.label) ?? 'this brain',
		me: {
			user_id: str(me.user_id) ?? '',
			// Null for a steward who has not opened the brain, as orgRole is for a guest.
			role: me.role ? (str(me.role) as MemberRole) : null,
			orgRole: me.orgRole ? (str(me.orgRole) as MemberRole) : null,
			canShare: me.canShare === true
		}
	};
}

const EMPTY_WINDOW: UsageWindow = { from: '', to: '', days: 0 };
const EMPTY_TOTALS: UsageTotals = {
	activeUsers: 0,
	members: 0,
	reads: 0,
	writes: 0,
	admin: 0,
	calls: 0,
	errors: 0
};

/** The analytics payload. `people` arrives empty for non-admins (the server withholds it), and `canSeePeople` says whether that means "withheld" or "nobody here". */
export function parseAnalytics(sc: Payload): {
	orgName: string;
	window: UsageWindow;
	totals: UsageTotals;
	series: UsagePoint[];
	people: UsagePerson[];
	brains: UsageBrain[];
	canSeePeople: boolean;
	truncated: boolean;
	footnote: string;
} {
	const w = wire<AnalyticsWire>(sc);
	return {
		orgName: str(w.orgName) ?? 'your organization',
		window: w.window && typeof w.window === 'object' ? (w.window as UsageWindow) : EMPTY_WINDOW,
		totals: w.totals && typeof w.totals === 'object' ? (w.totals as UsageTotals) : EMPTY_TOTALS,
		series: list<UsagePoint>(w.series),
		people: list<UsagePerson>(w.people),
		brains: list<UsageBrain>(w.brains),
		canSeePeople: !!w.canSeePeople,
		truncated: !!w.truncated,
		footnote: str(w.footnote) ?? ''
	};
}

/** One page that links to another, from find_inbound_links. */
export interface Backref {
	path: string;
	title: string;
	mdCount: number;
	wikiCount: number;
}

/** Who links to a page. Throws without a list, so a bad reply cannot read as "nothing links here". */
export function parseInboundLinks(result: ToolResultLike): {
	refs: Backref[];
	truncated: boolean;
} {
	const sc = payloadOf(result);
	if (!Array.isArray(sc.refs)) throw new Error('No list of links in the reply.');
	return { refs: sc.refs as Backref[], truncated: sc.truncated === true };
}

export function parseAccounts(sc: Payload): ConnectedAccount[] {
	const w = wire<AccountsWire>(sc);
	return list<ConnectedAccount>(w.accounts);
}

export function parseIdentity(sc: Payload): Identity {
	const w = wire<IdentityWire>(sc);
	return {
		email: str(w.email),
		login: str(w.login),
		role: str(w.role),
		org: str(w.org),
		activeBrainLabel: str(obj(w.activeBrain).label)
	};
}

// ---------- brains ----------

export interface BrainsPayload {
	brains: BrainRow[];
	active?: string;
	/** The result moved the caller into a brain (switch_brain, create_brain). A plain list and connect_brain do not. */
	switched: boolean;
	/** The orgs a brain can be added to. `undefined` when the server sent none (an older Worker), `[]` when it answered "none". */
	orgs?: OrgTarget[];
	features?: ServerFeatures;
}

/** The `orgs` field. Absent and empty are different answers: the app falls back to a derivation only for absent. */
export function parseOrgs(sc: Payload): OrgTarget[] | undefined {
	const w = wire<BrainsWire>(sc);
	if (!Array.isArray(w.orgs)) return undefined;
	return list<Payload>(w.orgs)
		.filter((o) => o && typeof o.orgId === 'string')
		.map((o) => ({ orgId: String(o.orgId), orgLabel: String(o.orgLabel ?? o.orgId) }));
}

export function parseBrains(sc: Payload): BrainsPayload {
	const w = wire<BrainsWire>(sc);
	const features =
		w.features && typeof w.features === 'object' ? (w.features as ServerFeatures) : undefined;
	return {
		brains: list<BrainRow>(w.brains),
		active: w.active ? String(w.active) : undefined,
		switched: !!w.switched,
		orgs: parseOrgs(sc),
		features
	};
}

/**
 * The orgs a caller can add a brain to, derived from the brains they can manage.
 *
 * The fallback for a server that predates the `orgs` field. It cannot see an org
 * holding no brain yet, which is precisely the org someone is trying to connect a
 * first repo into; that is why the server now sends the list.
 */
export function derivedOrgTargets(brains: BrainRow[]): OrgTarget[] {
	const out: OrgTarget[] = [];
	const seen = new Set<string>();
	for (const b of brains) {
		if (!b.canManage || !b.orgId || seen.has(b.orgId)) continue;
		seen.add(b.orgId);
		out.push({ orgId: b.orgId, orgLabel: b.orgLabel ?? b.label });
	}
	return out;
}

// ---------- the router ----------

/** What an opening tool result asks the widget to show, keyed on the payload's `view` token. */
export type ToolView =
	| { kind: 'browse'; tree: BrowseData | null }
	| ({ kind: 'edit' } & Required<PageContent>)
	| ({ kind: 'activity' } & ReturnType<typeof parseActivity>)
	| ({ kind: 'graph' } & ReturnType<typeof parseGraph>)
	| ({ kind: 'review' } & ReturnType<typeof parseReview>)
	| ({ kind: 'members' } & ReturnType<typeof parseMembers>)
	| ({ kind: 'analytics' } & ReturnType<typeof parseAnalytics>)
	| ({ kind: 'brain-access' } & ReturnType<typeof parseBrainAccess>)
	| ({ kind: 'brains' } & BrainsPayload)
	| { kind: 'settings'; identity: Identity; accounts: ConnectedAccount[] }
	| ({ kind: 'page' } & PageContent);

/**
 * Route a successful opening result to a screen. A payload with no `view`, or one
 * this bundle does not know, is a page: every content tool's result carries a page,
 * and a newer server's unknown view degrades to showing its content rather than an
 * error.
 */
export function parseToolView(sc: Payload): ToolView {
	switch (str(sc.view) ?? 'page') {
		case 'browse':
			return { kind: 'browse', tree: parseTree(sc) };
		case 'edit':
			return { kind: 'edit', ...parseEdit(sc) };
		case 'activity':
			return { kind: 'activity', ...parseActivity(sc) };
		case 'graph':
			return { kind: 'graph', ...parseGraph(sc) };
		case 'review':
			return { kind: 'review', ...parseReview(sc) };
		case 'members':
			return { kind: 'members', ...parseMembers(sc) };
		case 'analytics':
			return { kind: 'analytics', ...parseAnalytics(sc) };
		case 'brain-access':
			return { kind: 'brain-access', ...parseBrainAccess(sc) };
		case 'brains':
			return { kind: 'brains', ...parseBrains(sc) };
		// Settings and the connected-accounts widget resolve to the SAME screen: the
		// identity card with connected accounts folded in beneath it.
		case 'settings':
		case 'connected_accounts':
			return { kind: 'settings', identity: parseIdentity(sc), accounts: parseAccounts(sc) };
		default:
			return { kind: 'page', ...parsePage(sc) };
	}
}
