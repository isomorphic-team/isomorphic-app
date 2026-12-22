// Local host harness for the Isomorphic Brain MCP App.
//
// Nothing here is a reimplementation of the app. It:
//   1. Loads the REAL generated app bytes (BRAIN_APP_HTML — the exact string the
//      Worker serves as the ui:// resource) into a sandboxed iframe.
//   2. Drives it with the REAL host-side bridge (AppBridge from
//      @modelcontextprotocol/ext-apps) over the REAL PostMessageTransport — the
//      same machinery claude.ai uses.
//   3. Answers the app's callback tool calls (read_page, list_pages, write_page,
//      move_page, brains, members, ...) from in-memory fixture brains seeded by
//      dev/seed.ts, running the real pure engines (views, the access rule, the
//      usage fold) where the server would.
//
// The only thing standing in for claude.ai is this file. The app can't tell the
// difference: it gets a spec-correct INITIALIZE handshake, a tool result, and
// answers to every tool call it makes.

import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { BRAIN_APP_HTML } from '../src/lib/app-bundle.generated.ts';
import { slugify, resolveRelative, parseFrontmatter } from '../src/lib/wiki.ts';
import { DEFAULT_BRAIN_CONFIG, isContentPath } from '../src/lib/brain-policy.ts';
import { classifyMdLink } from '../src/lib/links.ts';
import { openQuestions, QUESTIONS_PATH, withDecisionEvidence } from '../src/lib/open-questions.ts';
import { composeUpdate, planPageWrite } from '../src/lib/page-write.ts';
import { MAX_FIELD_KEYS_PER_PAGE } from '../src/lib/brain-index.ts';
import { noFileAt, uniqueAttachmentPath } from '../src/lib/media.ts';
import { renderViews, stripSnapshots, hasViews, type ViewContext } from '../src/lib/views.ts';
// The REAL per-brain access rule (pure, no D1) so the sharing preview resolves
// exactly like prod: org visibility + explicit grants, and org admins as stewards.
import {
	effectiveBrainRole,
	sharingAuthority,
	stewardsBrain,
	roleLabel,
	roleAtLeast,
	type Role
} from '../src/lib/orgs.ts';
import {
	dayKey,
	shiftDay,
	summarize,
	summaryText,
	FOOTNOTE,
	type UsageRow
} from '../src/lib/usage.ts';
import {
	personalPages,
	ACME_PAGES,
	NORTHWIND_PAGES,
	SAMPLE_PNG,
	PERSONAL_ASSET_PATH
} from './seed.ts';

// ---- the fixtures' clock ----
//
// `?now=<ISO>` freezes every date the fixtures produce: the analytics window and its
// day series, the activity feed's relative timestamps, and invite `invited_at`. Two
// things need this. Automated tests (`pnpm test:ui`) assert on rendered dates, and a
// visual baseline captured today has to still match tomorrow — with a live clock the
// analytics chart re-dates itself at every UTC midnight and every snapshot rots. And
// by hand it makes "open the analytics tab" reproducible rather than a moving target.
//
// Unset (the normal `pnpm app:dev` case) it stays live, so the preview still looks
// like today to a human poking at it.
const FROZEN_NOW = new URLSearchParams(location.search).get('now');
const FROZEN_MS = FROZEN_NOW ? Date.parse(FROZEN_NOW) : NaN;
if (FROZEN_NOW && Number.isNaN(FROZEN_MS))
	console.warn(`[harness] ignoring unparseable ?now=${FROZEN_NOW}`);
const nowMs = () => (Number.isNaN(FROZEN_MS) ? Date.now() : FROZEN_MS);
const nowDate = () => new Date(nowMs());
// Ids that must stay unique even when the clock does not move.
let seq = 0;

// Per-brain content. Previously a single shared `pages` map backed every brain, so
// switching brains (or a one-shot `brain:` arg) showed identical pages and you
// couldn't tell them apart. Now each brain has its OWN content: the Personal brain
// uses the rich shared fixtures; the team/client brains get small, obviously-distinct
// sets. Keyed by brain id (matches brainsFixture ids below).
// Shared with `pnpm web:dev`, which materializes the same pages onto disk for the
// local runtime. One seed, two hosts: see dev/seed.ts.
const PERSONAL_PAGES = personalPages();

// Mirror of the server's visible/hidden split (list_pages): visible = content
// pages; EVERYTHING else (system files, .gitkeep, source, the log) is hidden.
// The fixtures all use the default wiki/+raw/ layout, so the default config is
// the right policy here.
const isContentPage = (p: string) => p.endsWith('.md') && isContentPath(p, DEFAULT_BRAIN_CONFIG);
const brainContent: Record<string, Record<string, string>> = {
	'personal-wiki-0a1b2c': PERSONAL_PAGES,
	'acme-wiki-1b2c3d': ACME_PAGES,
	'northwind-wiki-3d4e5f': NORTHWIND_PAGES
};
// The content map for a brain (auto-vivify so a freshly connect_brain'd brain works).
function pagesFor(id: string): Record<string, string> {
	return (brainContent[id] ??= {});
}

// ---- attachments ----
//
// Stored per brain as base64, the same shape read_media returns, so the app's whole
// image path (hydrate -> data URI -> <img>) is exercised offline. Without this the
// preview could not show a picture at all: the iframe CSP allows no external origin,
// so there is nowhere else the bytes could come from.
//
// The bytes and the default brain's attachment path come from dev/seed.ts, so
// `pnpm web:dev` writes the same image to the same place on disk.
const brainAssets: Record<string, Record<string, { data: string; mimeType: string }>> = {
	// Referenced by the seeded links above. The default brain gets one so the preview
	// shows an image immediately; Acme gets one so switching brains proves attachments
	// are per-brain rather than global.
	'personal-wiki-0a1b2c': {
		[PERSONAL_ASSET_PATH]: { data: SAMPLE_PNG, mimeType: 'image/png' },
		// Not a parseable PDF: the harness never extracts text, it only lists and serves.
		'wiki/concepts/assets/brief.pdf': { data: btoa('%PDF-1.4 sample'), mimeType: 'application/pdf' }
	},
	'acme-wiki-1b2c3d': {
		'wiki/programs/assets/onboarding-flow.png': { data: SAMPLE_PNG, mimeType: 'image/png' }
	}
};
function assetsFor(id: string): Record<string, { data: string; mimeType: string }> {
	return (brainAssets[id] ??= {});
}
// Which brain a content call targets. The app now threads the DISPLAYED brain into
// every call (see brainArgs() in app/main.tsx), so honor an explicit `brain` arg
// (id or fuzzy label); otherwise fall back to the active brain — exactly the server's
// tenantContext precedence. This is what makes switching brains change the content.
function contentBrainId(args: Record<string, unknown>): string {
	const q = String(args?.brain ?? '')
		.trim()
		.toLowerCase();
	if (q) {
		const hit = brainsFixture.find(
			(b) => b.id.toLowerCase() === q || b.label.toLowerCase().includes(q)
		);
		if (hit) return hit.id;
	}
	return activeBrainId;
}

// Which page the "opening" tool (view_page) renders first. Change via the
// selector in the host chrome.
let openPath = 'wiki/concepts/vision.md';

// The Review screen's baseline scan: two steps, so a preview walks the resume loop.
let baselineFixture: 'none' | 'done' = 'none';
let baselineSteps = 0;

// In-memory org roster so `#members` previews the members view (list / invite /
// set role / remove) without a server. `ME` is the owner, so the preview shows the
// full admin control set. Roles are the DB tokens the real tools use.
type PreviewRole = 'viewer' | 'editor' | 'admin' | 'owner';
const ME = { user_id: 'u-me', role: 'owner' as PreviewRole };
let orgMembers: {
	user_id: string;
	email: string;
	name: string | null;
	github_login: string | null;
	role: PreviewRole;
	added_at: string;
}[] = [
	{
		user_id: 'u-me',
		email: 'owner@example.com',
		name: 'Ada Lovelace',
		github_login: 'octodev',
		role: 'owner',
		added_at: '2026-01-04T00:00:00Z'
	},
	{
		user_id: 'u-cael',
		email: 'cael@example.com',
		name: 'Grace Hopper',
		github_login: null,
		role: 'admin',
		added_at: '2026-03-11T00:00:00Z'
	},
	{
		user_id: 'u-mira',
		email: 'mira@example.com',
		name: 'Katherine Johnson',
		github_login: null,
		role: 'editor',
		added_at: '2026-05-02T00:00:00Z'
	},
	{
		user_id: 'u-devon',
		email: 'devon@example.com',
		name: null,
		github_login: null,
		role: 'viewer',
		added_at: '2026-06-20T00:00:00Z'
	}
];
// Usage fixtures for `#analytics`. Rows are synthesized here and folded by the REAL
// summarize() from src/lib/usage.ts, the same way the harness runs the real views
// engine — so the preview exercises the actual fold, not a hand-written payload.
//
// Shaped to make the states that matter visible at a glance: one heavy reader, one
// editor, one member who has never touched it (the actionable row), one departed
// user, a quiet weekend, and a second brain nobody opened.
function usageFixtureRows(days: number): UsageRow[] {
	const today = dayKey(nowDate());
	const rows: UsageRow[] = [];
	// The real brain ids, so the per-brain table joins its labels instead of falling
	// back to raw ids and showing every fixture brain at zero.
	const B1 = brainsFixture[0].id;
	const push = (day: string, user: string, brain: string, tool: string, calls: number) => {
		if (calls > 0) rows.push({ day, user_id: user, brain_id: brain, tool, calls, errors: 0 });
	};
	for (let i = 0; i < days; i++) {
		const day = shiftDay(today, -i);
		const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
		const weekend = dow === 0 || dow === 6;
		// Deterministic pseudo-variation: no Math.random, so reloads are stable.
		const jitter = (n: number) => ((i * 7 + n * 13) % 9) - 4;
		push(day, 'u-me', B1, 'read_page', weekend ? 0 : Math.max(0, 14 + jitter(1)));
		push(day, 'u-me', B1, 'search_pages', weekend ? 0 : Math.max(0, 5 + jitter(2)));
		push(day, 'u-me', B1, 'write_page', weekend || i % 3 ? 0 : 2 + (i % 2));
		push(day, 'u-cael', B1, 'read_page', weekend ? 0 : Math.max(0, 6 + jitter(3)));
		push(day, 'u-cael', B1, 'write_page', i % 4 ? 0 : 1);
		if (i % 6 === 0) push(day, 'u-mira', B1, 'view_page', 3);
		if (i === 2) push(day, 'u-me', '', 'invite_member', 1);
		// Someone who has since left the org: their calls still count toward totals.
		if (i > days - 8 && i % 2 === 0) push(day, 'u-gone', B1, 'read_page', 4);
	}
	return rows;
}

function analyticsResult(days: number): CallToolResult {
	const to = dayKey(nowDate());
	const from = shiftDay(to, -(days - 1));
	const summary = summarize({
		rows: usageFixtureRows(days),
		roster: orgMembers.map((m) => ({
			user_id: m.user_id,
			name: m.name,
			email: m.email,
			role: m.role
		})),
		brains: brainsFixture.map((b) => ({ brain_id: b.id, label: b.label })),
		from,
		to
	});
	return {
		content: [{ type: 'text', text: summaryText(summary, 'Example Org') }],
		structuredContent: {
			view: 'analytics',
			orgName: 'Example Org',
			window: summary.window,
			totals: summary.totals,
			series: summary.series,
			brains: summary.brains,
			people: summary.people,
			// ME is the owner, so the preview shows the admin view. Flip to false to
			// preview the withheld state a viewer/editor sees.
			canSeePeople: true,
			truncated: false,
			footnote: FOOTNOTE,
			activeBrain: brainMeta(activeBrainId)
		}
	};
}

let orgInvites: {
	invite_id: string;
	email: string;
	role: PreviewRole;
	invited_at: string;
	expires_at: string;
}[] = [
	{
		invite_id: 'inv-1',
		email: 'newhire@example.com',
		role: 'editor',
		invited_at: new Date(nowMs() - 2 * 86400e3).toISOString(),
		expires_at: ''
	}
];
function rosterResult(msg: string): CallToolResult {
	return {
		content: [{ type: 'text', text: msg }],
		structuredContent: { view: 'members', members: orgMembers, invites: orgInvites, me: ME }
	};
}

// In-memory linked-identities set so `#connected` (and the Your-settings → Connected
// accounts row) preview the linking UX without a server: two emails (gmail = this
// sign-in).
let connectedAccounts: {
	kind: 'email';
	is_self: boolean;
	user_id?: string;
	email?: string;
	name?: string | null;
}[] = [
	{
		kind: 'email',
		is_self: true,
		user_id: 'u-me',
		email: 'owner@example.com',
		name: 'Ada Lovelace'
	},
	{
		kind: 'email',
		is_self: false,
		user_id: 'u-alt',
		email: 'owner.alt@example.com',
		name: null
	}
];
// Data shape (unlink_identity): just the fresh accounts array.
function connectedResult(msg: string): CallToolResult {
	return {
		content: [{ type: 'text', text: msg }],
		structuredContent: { accounts: connectedAccounts }
	};
}
// Widget shape (connected_accounts): the combined Your-settings payload, the identity
// card fields plus the connected accounts folded in.
function connectedSettingsResult(msg: string): CallToolResult {
	return {
		content: [{ type: 'text', text: msg }],
		structuredContent: {
			view: 'settings',
			email: 'owner@example.com',
			role: 'owner',
			org: 'your-org',
			activeBrain: { id: activeBrainId, label: 'Personal' },
			accounts: connectedAccounts
		}
	};
}

// In-memory multi-brain set so `#brains` (and the crumb's brain picker) previews the
// brain-selection UX without a server. Personal / team / client, mirroring the real
// motivating case — plus a SECOND brain in the Acme org, because one-brain-per-org is
// the case that hides the interesting behaviour: labels are repo-derived rather than
// the org's name once an org holds several, and the picker groups under an org heading
// instead of prepending "Acme — " to every row. With one brain each, nothing shows.
let brainsFixture = [
	{
		id: 'personal-wiki-0a1b2c',
		label: 'Personal',
		role: 'Owner',
		orgId: 'org-personal',
		orgLabel: 'Personal',
		orgRole: 'owner' as PreviewRole,
		visibility: 'private'
	},
	{
		id: 'acme-wiki-1b2c3d',
		label: 'Acme wiki',
		role: 'Admin',
		orgId: 'org-acme',
		orgLabel: 'Acme',
		orgRole: 'admin' as PreviewRole,
		visibility: 'org'
	},
	{
		id: 'acme-handbook-2c3d4e',
		label: 'Acme handbook',
		role: 'Editor',
		orgId: 'org-acme',
		orgLabel: 'Acme',
		// Org-visible like its sibling. It cannot preview as Editor: role is DERIVED,
		// and org visibility gives an org admin their org role on it, so an admin
		// holding editor here is not a state the rule can produce.
		orgRole: 'admin' as PreviewRole,
		visibility: 'org'
	},
	{
		id: 'northwind-wiki-3d4e5f',
		label: 'Northwind',
		role: 'Viewer',
		orgId: 'org-northwind',
		orgLabel: 'Northwind',
		orgRole: 'viewer' as PreviewRole,
		visibility: 'private'
	}
];
// Private brains in an org I administer that nobody shared with me (the server's
// listStewardedBrains). Not in `brainsFixture`: they are not brains I can open, so
// `brains` names them only in its text, and only brain_access and share_brain reach
// them (`#access-steward`). Sharing one with myself moves it into `brainsFixture`.
let stewardedFixture: (typeof brainsFixture)[number][] = [
	{
		id: 'acme-research-4e5f6a',
		label: 'Acme research',
		role: '',
		orgId: 'org-acme',
		orgLabel: 'Acme',
		orgRole: 'admin' as PreviewRole,
		visibility: 'private'
	}
];
// brains.created_by, for `self_granted`.
const brainCreators: Record<string, string> = {
	'personal-wiki-0a1b2c': 'u-me',
	'acme-research-4e5f6a': 'u-cael'
};
// Explicit per-brain grants (`brain_memberships`), keyed brain id -> user id.
// The brains together cover every path through effectiveBrainRole:
//   Personal   private, mine. Katherine (an org EDITOR) is shared in read-only,
//              which is the case per-brain roles exist for; Grace, an org admin,
//              shared it with herself, and the panel says so; Devon cannot see it.
//   Acme       org-visible, so every member is in at their own org role.
//   Northwind  a client brain someone shared with ME read-only: the Share control
//              disappears, because sharing needs admin ON THE BRAIN and my org
//              role there is only viewer.
let brainGrants: Record<string, Record<string, PreviewRole>> = {
	'personal-wiki-0a1b2c': {
		'u-me': 'admin',
		'u-mira': 'viewer',
		'u-tomas': 'editor',
		'u-cael': 'viewer'
	},
	'acme-wiki-1b2c3d': {},
	'northwind-wiki-3d4e5f': { 'u-me': 'viewer' },
	// Grace's own research brain, shared with Katherine. I steward it as Acme's admin.
	'acme-research-4e5f6a': { 'u-cael': 'admin', 'u-mira': 'editor' }
};
// Who wrote each grant (brain_memberships.granted_by), where it matters: a grant its
// holder wrote on a brain someone else created is `self_granted` (listBrainAccess).
const grantedBy: Record<string, Record<string, string>> = {
	'personal-wiki-0a1b2c': { 'u-cael': 'u-cael' }
};
// Accounts that belong to NO org here. A grant to one of them is a GUEST of that
// brain (docs/design/guest-access.md): Tomás is a client's person shown my wiki.
const guestAccounts: { user_id: string; email: string; name: string | null }[] = [
	{ user_id: 'u-tomas', email: 'tomas@client.example', name: 'Tomás Rivera' }
];
// Brain invites: shares to addresses with no account, per brain. What the panel
// shows under "Invited" until they sign in (the server's listPendingBrainInvites).
const brainInvites: Record<
	string,
	{ invite_id: string; email: string; role: PreviewRole; invited_at: string; expires_at: string }[]
> = {};
// The orgs I belong to, which is NOT the same list as the orgs my brains are in.
// `org-empty` holds no brain at all, and that is the point: it cannot be derived from
// brainsFixture, so it is the case that proves the picker reads the server's org list
// (the `orgs` field on the brains payload) rather than deriving one. It is also the
// only org where "connect the first repo" can be exercised end to end. Mirrors
// listAccessibleOrgs on the server.
let orgsFixture = [
	{
		orgId: 'org-personal',
		orgLabel: 'Personal',
		owner: 'your-org',
		orgRole: 'owner' as PreviewRole
	},
	{ orgId: 'org-acme', orgLabel: 'Acme', owner: 'acme-co', orgRole: 'admin' as PreviewRole },
	{
		orgId: 'org-northwind',
		orgLabel: 'Northwind',
		owner: 'northwind',
		orgRole: 'viewer' as PreviewRole
	},
	{
		orgId: 'org-empty',
		orgLabel: 'Contoso Group',
		owner: 'contoso-io',
		orgRole: 'admin' as PreviewRole
	}
];

// Repos the "installation" can see that aren't brains yet — the connect_brain picker.
let connectableRepos = [
	{ id: 'acme-co/content-dist', owner: 'acme-co', repo: 'content-dist' },
	// Under the personal org, so the picker's step 1 (choose an org) has two live
	// branches rather than one that dead-ends in the empty state.
	{ id: 'your-org/notes-archive', owner: 'your-org', repo: 'notes-archive' },
	// Under the BRAINLESS org, so connecting a first repo into one is reachable here.
	{ id: 'contoso-io/field-guide', owner: 'contoso-io', repo: 'field-guide' }
];
let activeBrainId = brainsFixture[0].id;
// The active brain's content — used by the host chrome (initial render + page selector),
// which always shows the active brain. Inside handleTool use the per-call `pg` instead.
const activePages = () => pagesFor(activeBrainId);
// Preview: the Acme brain is "connected but not configured"; clicking Set up opens a
// (simulated, protected-repo) configure PR, flipping the row to "Review PR".
const pendingConfigPr = new Map<string, string>();
// My effective role on one brain, through the real rule.
function myBrainRole(b: (typeof brainsFixture)[number]): Role | null {
	return effectiveBrainRole({
		visibility: b.visibility,
		orgRole: b.orgRole,
		grant: brainGrants[b.id]?.[ME.user_id] ?? null
	});
}
function brainRows() {
	return brainsFixture.map((b) => {
		const role = myBrainRole(b) ?? 'viewer';
		return {
			...b,
			role: roleLabel(role),
			active: b.id === activeBrainId,
			// Org scope disconnects; brain scope shares. Deliberately different tests.
			canManage: b.orgRole === 'owner' || b.orgRole === 'admin',
			canShare: roleAtLeast(sharingAuthority({ role, orgRole: b.orgRole }) ?? 'viewer', 'admin'),
			// One row, not the whole Acme group — this previews the not-configured state,
			// and every row wearing it would read as an org-level problem.
			needsConfig: b.id === 'acme-wiki-1b2c3d',
			configPrUrl: pendingConfigPr.get(b.id)
		};
	});
}

// The sharing panel's payload for one brain: every org member the rule admits,
// labelled with HOW they got in. Mirrors listBrainAccess in src/lib/orgs.ts.
function accessResult(brainId: string, msg: string): CallToolResult {
	const b = findBrain(brainId) ?? brainsFixture[0];
	const grants = brainGrants[b.id] ?? {};
	const access = orgMembers
		.map((m) => {
			const grant = grants[m.user_id] ?? null;
			const role = effectiveBrainRole({ visibility: b.visibility, orgRole: m.role, grant });
			if (!role) return null;
			return {
				user_id: m.user_id,
				email: m.email,
				name: m.name,
				role,
				via: grant ? 'grant' : 'org',
				granted_at: grant ? '2026-06-01T00:00:00Z' : undefined,
				...(grant && grantedBy[b.id]?.[m.user_id] === m.user_id && brainCreators[b.id] !== m.user_id
					? { self_granted: true }
					: {})
			};
		})
		.filter(Boolean);
	// The second leg of listBrainAccess: grant holders outside the org, after members.
	for (const g of guestAccounts) {
		const grant = grants[g.user_id] ?? null;
		const role = effectiveBrainRole({ visibility: b.visibility, orgRole: null, grant });
		if (!role) continue;
		access.push({ ...g, role, via: 'guest', granted_at: '2026-06-01T00:00:00Z' });
	}
	return {
		content: [{ type: 'text', text: msg }],
		structuredContent: {
			view: 'brain-access',
			access,
			invites: brainInvites[b.id] ?? [],
			visibility: b.visibility,
			activeBrain: brainMeta(b.id),
			me: {
				user_id: ME.user_id,
				role: myBrainRole(b),
				orgRole: b.orgRole,
				canShare: roleAtLeast(
					sharingAuthority({ role: myBrainRole(b), orgRole: b.orgRole }) ?? 'viewer',
					'admin'
				)
			}
		}
	};
}
// Resolve a `brain` arg the way the server's matchBrain does (id, then label
// substring), so the Share control can target a non-active brain from the list.
// Over open AND stewarded brains, like the Worker's accessContext: only the two
// sharing tools call it.
function resolveBrainArg(arg: unknown): string | undefined {
	const q = String(arg ?? '')
		.trim()
		.toLowerCase();
	if (!q) return undefined;
	return [...brainsFixture, ...stewardedFixture].find(
		(b) => b.id.toLowerCase() === q || b.label.toLowerCase().includes(q)
	)?.id;
}
const findBrain = (id: string) => [...brainsFixture, ...stewardedFixture].find((x) => x.id === id);
// After a share: a stewarded brain I now hold a grant on becomes a brain I can open,
// and one I just revoked myself from goes back. Mirrors listStewardedBrains' rule.
function settleStewarded() {
	const all = [...brainsFixture, ...stewardedFixture];
	const closed = (b: (typeof all)[number]) => !myBrainRole(b) && stewardsBrain(b.orgRole);
	brainsFixture = all.filter((b) => !closed(b));
	stewardedFixture = all.filter(closed);
}
// The closed section of `brains`' text, as src/tools/brains.ts writes it.
function closedText(): string {
	if (!stewardedFixture.length) return '';
	return `\n\nPrivate brains in organizations you administer, not shared with you (${stewardedFixture.length}). You can see who has access with brain_access; opening one means sharing it with yourself through share_brain, which everyone with access sees:\n${stewardedFixture.map((b) => `- ${b.label} (${b.orgLabel})`).join('\n')}`;
}
// `switched` marks a result that CHANGED the active brain, exactly as switch_brain and
// create_brain do server-side. The app treats the brain a result names as authoritative
// over the connection's pointer, and this flag is how it tells a deliberate move from a
// plain listing (see pickShownBrain in app/core/store.ts) — so a harness that omits it
// previews a switch that does not switch.
function brainsResult(msg: string, withView: boolean, switched = false): CallToolResult {
	const sc: Record<string, unknown> = {
		brains: brainRows(),
		active: activeBrainId,
		// The orgs a brain can be added to, admin+ only, exactly as the server sends
		// them. The add-a-brain picker reads this rather than deriving orgs from the
		// brains above, which is the only way an org holding no brains can be offered.
		orgs: orgsFixture
			.filter((o) => roleAtLeast(o.orgRole, 'admin'))
			.map((o) => ({ orgId: o.orgId, orgLabel: o.orgLabel })),
		// What the server registered. On here so the harness previews the nav with
		// the Analytics row present; a real deployment sends false unless
		// USAGE_ANALYTICS is "true" (the generated config's default).
		// `webBase` is what a deployment serving the web app sends (webBaseUrl in
		// src/lib/web-app.ts); it puts the "Open in browser" control in the header.
		features: { analytics: true, people: true, webBase: 'https://brain.example' }
	};
	if (withView) sc.view = 'brains';
	if (switched) sc.switched = true;
	return { content: [{ type: 'text', text: msg }], structuredContent: sc };
}
// {id,label} for a brain: the `activeBrain` shape every app-tool result carries so the
// app's trail and caches track the resolved brain.
function brainMeta(id: string): { id: string; label: string } {
	const b = findBrain(id);
	return { id, label: b?.label ?? id };
}

const text = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }] });
const errText = (t: string): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: t }]
});

function stripFrontmatter(md: string): string {
	const m = md.match(/^---\n[\s\S]*?\n---\n?/);
	return m ? md.slice(m[0].length) : md;
}

// A stand-in for the git blob sha the real store reports. Any function of the
// content will do, and being a function of the content is the whole property the
// viewer depends on: the same page reads back the same value, and a page that was
// written reads back a different one. Not a real hash and not trying to be.
function pageSha(md: string | undefined): string {
	if (md === undefined) return '';
	let h = 0;
	for (let i = 0; i < md.length; i++) h = (Math.imul(h, 31) + md.charCodeAt(i)) | 0;
	return `sha-${(h >>> 0).toString(16)}`;
}

// A page's display title (frontmatter title, else de-slugged filename) — a small
// stand-in for the server's titleOf, enough to preview the backlinks panel.
function titleOf(p: string, md: string): string {
	const fm = md.match(/^---\n([\s\S]*?)\n---/);
	const t = fm?.[1].match(/^title:\s*(.+)$/m)?.[1];
	if (t) return t.trim().replace(/^["']|["']$/g, '');
	return p.split('/').pop()!.replace(/\.md$/, '').replace(/-/g, ' ');
}

// Derived-views support: a ViewContext over a brain's in-memory pages — the same
// resolution the server builds from D1, computed from the fixtures instead. Lets
// the harness run the REAL views engine (renderViews) so okf-view pages (see
// wiki/orgs/acme-health.md in fixtures.json) render live, exactly like prod.
function viewCtxFor(pg: Record<string, string>): ViewContext {
	const pth = Object.keys(pg);
	const slugOf = (p: string) => p.split('/').pop()!.replace(/\.md$/, '');
	const bySlug = new Map(pth.map((p) => [slugOf(p), p]));
	const byTitle = new Map(pth.map((p) => [titleOf(p, pg[p]).toLowerCase(), p]));
	const edges: { source: string; target: string; kind: 'md' | 'wiki'; cnt: number }[] = [];
	// Links to non-page FILES (attachments), kept apart from `edges` exactly as the
	// index keeps them, so an image shows as referenced by the page that embeds it.
	const fileEdges: { source: string; target: string; kind: 'md' | 'wiki'; cnt: number }[] = [];
	for (const p of pth) {
		const body = stripFrontmatter(pg[p]);
		for (const m of body.matchAll(/\]\(([^)\s]+)\)/g)) {
			// classifyMdLink is the ONE rule (src/lib/links.ts). brain-index.ts's comment
			// says it lives there so the harness can resolve links exactly the way the
			// index does; this is the harness actually doing that, instead of carrying
			// the divergent copy that comment describes.
			const c = classifyMdLink(p, m[1], DEFAULT_BRAIN_CONFIG, (path) => pg[path] !== undefined);
			if (!c.target) continue;
			if (c.kind === 'page') edges.push({ source: p, target: c.target, kind: 'md', cnt: 1 });
			else if (c.kind === 'file')
				fileEdges.push({ source: p, target: c.target, kind: 'md', cnt: 1 });
		}
		for (const m of body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
			const t = bySlug.get(slugify(m[1].trim())) ?? byTitle.get(m[1].trim().toLowerCase());
			if (t) edges.push({ source: p, target: t, kind: 'wiki', cnt: 1 });
		}
	}
	return {
		resolved: {
			pages: pth.map((p) => ({ path: p, title: titleOf(p, pg[p]) })),
			edges,
			fileEdges,
			broken: []
		},
		fieldsFor: async (paths) => {
			const out = new Map<string, Map<string, string[]>>();
			for (const p of paths) {
				const { frontmatter } = parseFrontmatter(pg[p] ?? '');
				if (!frontmatter) continue;
				const fields = new Map<string, string[]>();
				for (const [k, v] of Object.entries(frontmatter)) {
					// Nested frontmatter is preserved verbatim but deliberately NOT indexed
					// on the server, so an okf-view filter cannot see inside it. Skipping
					// non-scalars here keeps the preview honest about that.
					if (typeof v === 'string') fields.set(k, [v]);
					else if (Array.isArray(v))
						fields.set(
							k,
							v.filter((x) => typeof x === 'string')
						);
				}
				out.set(p, fields);
			}
			return out;
		}
	};
}

// A page rendered for DISPLAY (view_page semantics): okf-view fences replaced by
// the live result computed from the fixtures. No-op for pages without views.
async function displayPage(pg: Record<string, string>, path: string): Promise<string> {
	const md = pg[path] ?? '';
	if (!hasViews(md)) return md;
	return (await renderViews(md, path, viewCtxFor(pg))).display;
}

// The app-initiated fetches `#loading` holds open. Each one is a screen that has a
// loading state of its own, which is the point: click a page, run a search, open the
// graph, and read the rotation each one draws.
const STALLED_IN_LOADING_MODE = new Set([
	'read_page',
	'read_media',
	'search_pages',
	'view_graph',
	'view_activity',
	'view_review',
	'members',
	'analytics',
	'brain_access'
]);

// ---- the host's answer to every callback the app makes ----
async function handleTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
	// `#loading`: the fetches the app starts on its own never answer, so the wait they
	// draw stays on screen. Only those, and only in this mode: list_pages and brains
	// still answer, because a loading line that names the brain, the page and the page
	// count is the thing worth looking at, and the app learns all three from them.
	if (loadingMode && STALLED_IN_LOADING_MODE.has(name))
		return new Promise<CallToolResult>(() => {});
	const path = String(args?.path ?? '');
	// Resolve WHICH brain's content this call touches (explicit `brain` arg, else the
	// active brain). pg is that brain's page map; pth its current paths. Mutations to
	// pg persist (it's the real brainContent object); pth is recomputed per call.
	const bid = contentBrainId(args);
	const pg = pagesFor(bid);
	const pth = Object.keys(pg);
	switch (name) {
		case 'read_page': {
			const md = pg[path];
			if (md === undefined) return errText(`"${path}" does not exist.`);
			// Mirror the server: agents (and the app's navigate path) get the fence
			// plus a freshly computed snapshot; the app unwraps it for display.
			// Both `markdown` and `sha` mirror the server response.
			const body = hasViews(md) ? (await renderViews(md, path, viewCtxFor(pg))).snapshotted : md;
			return {
				...text(body),
				structuredContent: { path, markdown: body, sha: pageSha(md) }
			};
		}
		case 'read_media': {
			const asset = assetsFor(bid)[path];
			if (!asset) return errText(noFileAt(path));
			const r = text(`${path} (${asset.mimeType})`);
			// The bytes are opt-in on the server (they are for the app, not the model),
			// so they are opt-in here. A harness that hands them over unasked would let
			// the app forget to ask and still work in dev.
			const includeData = args?.include_data === true;
			return {
				...r,
				structuredContent: {
					path,
					mimeType: asset.mimeType,
					size: Math.floor((asset.data.length * 3) / 4),
					...(includeData ? { dataUri: `data:${asset.mimeType};base64,${asset.data}` } : {}),
					// The server's signed link (src/lib/asset-link.ts), issued on every read.
					downloadUrl: `https://brain.example.com/files/token/${path.split('/').pop()}`
				}
			};
		}
		case 'attach_media': {
			// Two shapes, same as the server. `page` stores the file AND appends a link
			// (the conversational path). `path` stores it and nothing else — which is what
			// the editor uses, because it has already inserted the image node itself and
			// the save writes the page; appending here would duplicate the link.
			const pagePath = String(args?.page ?? '');
			const explicitPath = String(args?.path ?? '');
			const filename = String(args?.filename ?? 'attachment');
			const mimeType = String(args?.mime_type ?? '');
			const data = String(args?.data ?? '');
			if (!pagePath && !explicitPath) return errText('Give a `page` or a `path`.');

			let target = explicitPath;
			if (!target) {
				const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1) : 'bin';
				const slug =
					filename
						.slice(0, filename.length - ext.length - 1)
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, '-')
						.replace(/^-+|-+$/g, '') || 'attachment';
				const dir = pagePath.slice(0, pagePath.lastIndexOf('/'));
				target = `${dir}/assets/${slug}.${ext}`;
			}
			// Mirrors the server: never overwrite a file that is already there, number
			// the name instead, and report where it actually landed.
			const store = assetsFor(bid);
			target = uniqueAttachmentPath(target, (p) => p in store || pth.includes(p));
			if (!target) return errText('Every numbered variant of that name is taken.');
			store[target] = { data, mimeType };

			if (pagePath) {
				const md = pg[pagePath];
				if (md === undefined) return errText(`No page at "${pagePath}".`);
				const alt = String(args?.alt ?? filename);
				const rel = target.startsWith(`${pagePath.slice(0, pagePath.lastIndexOf('/'))}/`)
					? target.slice(pagePath.lastIndexOf('/') + 1)
					: target;
				pg[pagePath] = `${md.replace(/\n*$/, '')}\n\n![${alt}](${rel})\n`;
			}
			return {
				...text(`Stored ${target}. The change was logged.`),
				structuredContent: { path: target, mimeType }
			};
		}
		case 'list_pages': {
			const prefix = String(args?.prefix ?? '');
			const listed = pth.filter((p) => p.startsWith(prefix));
			// Visible content pages carry titles; everything else (system files,
			// .gitkeep, source, the log) comes back as `hidden` for the eye toggle.
			const visible = listed.filter(isContentPage);
			const hiddenPaths = listed.filter((p) => !isContentPage(p));
			// Attachments live in their own map here (they are bytes, not markdown), so
			// they have to be folded in explicitly — the server gets both from one tree
			// walk. Reported as `assets`, never as `hidden`: they are content.
			const assetPaths = Object.keys(assetsFor(bid))
				.filter((p) => p.startsWith(prefix))
				.sort();
			const r = text(visible.join('\n'));
			return {
				...r,
				structuredContent: {
					pages: visible.map((p) => ({ path: p, title: titleOf(p, pg[p]) })),
					assets: assetPaths,
					hidden: hiddenPaths,
					// Mirrors the server: this is the app's OWN navigation channel and the
					// only tool that draws the whole tree, so its payload says whose tree it
					// is. Without it the trail's root crumb cannot name the brain when
					// nothing else has (see #cold).
					activeBrain: brainMeta(bid)
				}
			};
		}
		case 'search_pages': {
			const q = String(args?.query ?? '').toLowerCase();
			// Mirrors the server: `scope: "all"` reaches every brain the caller can see and
			// every hit names its brain, with the brain the call resolved leading. The
			// default is that one brain, so an ordinary search stays where it was.
			const wide = args?.scope === 'all';
			const targets = wide
				? [bid, ...brainsFixture.map((b) => b.id).filter((id) => id !== bid)]
				: [bid];
			const hits: {
				path: string;
				line: number;
				text: string;
				brain: string;
				brainLabel: string;
				retired?: boolean;
				owns?: string[];
			}[] = [];
			for (const id of targets) {
				const label = brainsFixture.find((b) => b.id === id)?.label ?? id;
				const pages = pagesFor(id);
				for (const p of Object.keys(pages)) {
					stripFrontmatter(pages[p])
						.split('\n')
						.forEach((ln, i) => {
							if (q && ln.toLowerCase().includes(q))
								hits.push({
									path: p,
									line: i + 1,
									text: ln.trim(),
									brain: id,
									brainLabel: label,
									// Labels the server derives from `status` and from ownership declarations.
									...(q === 'primary site' ? { retired: true, owns: ['Sites'] } : {})
								});
						});
				}
			}
			const r = text(`${hits.length} match(es) for "${args?.query}".`);
			return {
				...r,
				structuredContent: { hits: hits.slice(0, 50), scope: wide ? 'all' : 'brain' }
			};
		}
		case 'edit_page': {
			const md = pg[path];
			if (md === undefined) return errText(`"${path}" does not exist.`);
			// Mirror the server: the editor gets fences but not snapshot regions.
			const editable = stripSnapshots(md);
			return {
				content: [{ type: 'text', text: `Opened ${path} in the editor.\n\n${editable}` }],
				structuredContent: {
					view: 'edit',
					path,
					markdown: editable,
					sha: 'preview-sha',
					activeBrain: brainMeta(bid)
				}
			};
		}
		case 'write_page': {
			// Create-or-update. Preview-only: mutates the in-memory copy so the round-trip
			// feels real; nothing touches a repo.
			const p = String(args?.path ?? 'wiki/untitled.md');
			const exists = pg[p] !== undefined;
			if (exists && args?.mode === 'create') return errText(`"${p}" already exists.`);
			const content = String(args?.content ?? '');
			if (exists) {
				// The server's own merge: the body from `content` (or kept), frontmatter
				// preserved, and title / type / description / status / `fields` applied.
				const plan = args.edits
					? planPageWrite(
							{ ...args, path: p },
							p,
							{ content: pg[p], version: 'preview-sha' },
							DEFAULT_BRAIN_CONFIG
						)
					: undefined;
				if (plan && !plan.ok) return errText(plan.error);
				const composed = composeUpdate(
					p,
					pg[p],
					{ ...args, rawBody: plan?.kind === 'update' ? plan.rawBody : undefined } as Parameters<
						typeof composeUpdate
					>[2],
					nowDate().toISOString().slice(0, 10),
					MAX_FIELD_KEYS_PER_PAGE
				);
				if (!composed.ok) return errText(composed.error);
				pg[p] = composed.content;
			} else {
				const title = String(args?.title ?? p.split('/').pop()!.replace(/\.md$/, ''));
				pg[p] = `---\ntitle: ${title}\n---\n\n${content}`;
			}
			// Mirror the server: snapshots regenerate as content lands in the file.
			if (hasViews(pg[p])) pg[p] = (await renderViews(pg[p], p, viewCtxFor(pg))).snapshotted;
			const r = text(`${exists ? 'Saved' : 'Created'} ${p} (preview only — no write to GitHub).`);
			return { ...r, structuredContent: { path: p, sha: 'preview-sha-2' } };
		}
		case 'move_page': {
			const src = path;
			const slugTitle = (s: string) =>
				s
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-|-$/g, '');
			const dest = args?.new_path
				? String(args.new_path)
				: `${src.slice(0, src.lastIndexOf('/'))}/${slugTitle(String(args?.new_title ?? ''))}.md`;
			pg[dest] = pg[src];
			delete pg[src];
			return { ...text(`Moved ${src} → ${dest}.`), structuredContent: { path: dest } };
		}
		case 'delete_page': {
			delete pg[path];
			return text(`Deleted ${path}.`);
		}
		case 'view_activity': {
			// Fixtures have no git history, so synthesize a plausible feed (whole brain,
			// or one page when `path` is given) to preview the activity/audit view.
			const now = nowMs();
			const scopePath = args?.path ? String(args.path) : undefined;
			const seed: { author: string; login?: string; msg: string; path?: string; agoMs: number }[] =
				[
					{
						author: 'Ada Lovelace',
						login: 'octodev',
						msg: 'Edit Brand Voice (wiki/playbooks/brand-voice.md)',
						path: 'wiki/playbooks/brand-voice.md',
						agoMs: 2 * 3600e3
					},
					{
						author: 'Grace Hopper',
						msg: 'Edit Vision (wiki/concepts/vision.md)',
						path: 'wiki/concepts/vision.md',
						agoMs: 26 * 3600e3
					},
					{
						author: 'Ada Lovelace',
						login: 'octodev',
						msg: 'Create Open Questions (wiki/open-questions.md)',
						path: 'wiki/open-questions.md',
						agoMs: 3 * 86400e3
					},
					{ author: 'isomorphic-mind[bot]', msg: 'Scaffold brain', agoMs: 12 * 86400e3 }
				];
			const filtered = scopePath ? seed.filter((s) => s.path === scopePath) : seed;
			const entries = filtered.map((s, i) => ({
				sha: `deadbeef${i}${'0'.repeat(32)}`.slice(0, 40),
				shortSha: `deadbe${i}`,
				message: s.msg,
				path: s.path,
				authorName: s.author,
				authorLogin: s.login,
				date: new Date(now - s.agoMs).toISOString(),
				url: 'https://github.com/example/brain/commit/deadbeef'
			}));
			const r = text(`${entries.length} recent change(s).`);
			return { ...r, structuredContent: { view: 'activity', scope: { path: scopePath }, entries } };
		}
		case 'view_review': {
			if (hashMode === 'review-unread')
				return {
					...text('0 open'),
					structuredContent: {
						view: 'review',
						open: {
							warnings: ['Stored checks unavailable.'],
							due: [],
							coming: [],
							findings: [],
							otherDates: [],
							offer: null
						}
					}
				};
			const commitment = 'wiki/decisions/0001-mcp-write-tools.md';
			if (pg[QUESTIONS_PATH]?.includes('_(none yet)_'))
				pg[QUESTIONS_PATH] = pg[QUESTIONS_PATH].replace(
					'_(none yet)_',
					hashMode === 'review-evidence'
						? '- [ ] Revisit this [decision](decisions/0001-mcp-write-tools.md)?'
						: '- Who owns renewals?'
				);
			// Fixtures record no writes, so the guard's report is synthesized: two
			// flagged pages, to preview the Review screen with rows in it.
			const pages = [
				{
					path: 'wiki/open-questions.md',
					count: 3,
					kinds: [
						{ kind: 'us-ssn', count: 2 },
						{ kind: 'date-of-birth', count: 1 }
					]
				},
				{
					path: 'wiki/playbooks/brand-voice.md',
					count: 1,
					kinds: [{ kind: 'api-token', count: 1 }]
				}
			];
			const scanned = baselineFixture === 'done';
			const r = text('4 detection(s) across 2 page(s).');
			return {
				...r,
				structuredContent: {
					view: 'review',
					open: {
						questions: await withDecisionEvidence(
							openQuestions(pg[QUESTIONS_PATH] ?? '', 'preview-sha'),
							async () => {
								const result = parseFrontmatter(pg[commitment] ?? '').frontmatter?.outcome;
								return new Map([
									[
										commitment,
										new Map([
											['expected', ['Fewer manual edits']],
											['outcome', [String(result ?? '')]]
										])
									]
								]);
							}
						),
						due:
							!pg[commitment] || parseFrontmatter(pg[commitment]).frontmatter?.outcome
								? []
								: [
										{
											key: 'prediction-due:wiki/decisions/0001-mcp-write-tools.md@2026-11-01',
											sourcePath: commitment,
											outcomeSha: 'preview-sha',
											expected: 'Fewer manual edits',
											headline: 'MCP write tools review, check date 2026-11-01'
										}
									],
						coming: [{ key: 'coming:0', headline: 'Vendor renewal is due 2026-12-01' }],
						findings: [
							{
								key: 'folder-note:wiki/playbooks',
								headline: 'wiki/playbooks has no index.md folder note'
							}
						],
						otherDates: [],
						offer: null
					},
					policy: {
						mode: 'shadow',
						total: 4,
						pages,
						coverage: {
							baseline: baselineFixture,
							text: `This covers writes made through Isomorphic since 2026-09-30. Changes pushed directly to the repository are not seen. ${
								scanned
									? 'Existing content was scanned on 2026-10-30: 12 file(s), 1 binary file(s) skipped.'
									: 'Content already in the brain has not been scanned.'
							}`
						}
					}
				}
			};
		}
		case 'view_graph': {
			// Build a real link graph from the fixtures, mirroring the server's view_graph
			// (markdown links via resolveRelative, [[wikilinks]] via slug/title).
			const slugOf = (p: string) => p.split('/').pop()!.replace(/\.md$/, '');
			const bySlug = new Map(pth.map((p) => [slugOf(p), p]));
			const byTitle = new Map(pth.map((p) => [titleOf(p, pg[p]).toLowerCase(), p]));
			const edgeKeys = new Set<string>();
			const edges: { source: string; target: string }[] = [];
			const degree = new Map<string, number>();
			const addEdge = (s: string, t: string) => {
				if (s === t) return;
				const key = s < t ? `${s} ${t}` : `${t} ${s}`;
				if (edgeKeys.has(key)) return;
				edgeKeys.add(key);
				edges.push({ source: s, target: t });
				degree.set(s, (degree.get(s) ?? 0) + 1);
				degree.set(t, (degree.get(t) ?? 0) + 1);
			};
			for (const p of pth) {
				const body = stripFrontmatter(pg[p]);
				for (const m of body.matchAll(/\]\(([^)\s]+)\)/g)) {
					const href = m[1].split('#')[0].trim();
					if (/^(https?:|mailto:)/i.test(href) || !href.endsWith('.md')) continue;
					const resolved = resolveRelative(p, href);
					if (pg[resolved] !== undefined) addEdge(p, resolved);
				}
				for (const m of body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
					const t = bySlug.get(slugify(m[1].trim())) ?? byTitle.get(m[1].trim().toLowerCase());
					if (t) addEdge(p, t);
				}
			}
			const nodes = pth.map((p) => ({
				id: p,
				title: titleOf(p, pg[p]),
				group: p.split('/').slice(0, -1).join('/'),
				degree: degree.get(p) ?? 0
			}));
			const focus = args?.path && pg[String(args.path)] ? String(args.path) : undefined;
			const r = text(`Brain graph: ${nodes.length} page(s), ${edges.length} link(s).`);
			return { ...r, structuredContent: { view: 'graph', nodes, edges, focus, truncated: false } };
		}
		case 'find_inbound_links': {
			// Two kinds of target. A PAGE is looked up in the page map and titled from its
			// content; an ATTACHMENT lives in the asset map and is titled by its filename.
			// Missing that split made the asset view report "no page shows this file" for
			// an image that was plainly on a page, because the lookup errored before any
			// scanning happened.
			const asset = assetsFor(bid)[path];
			const targetMd = pg[path];
			if (targetMd === undefined && !asset) return errText(`"${path}" does not exist.`);
			const targetTitle = asset ? (path.split('/').pop() ?? path) : titleOf(path, targetMd);
			const targetSlug = slugify(path.split('/').pop()!.replace(/\.md$/, ''));
			const refs: { path: string; title: string; mdCount: number; wikiCount: number }[] = [];
			for (const p of pth) {
				if (p === path) continue;
				const content = pg[p];
				let mdCount = 0;
				let wikiCount = 0;
				// The REAL classification rule, imported rather than approximated:
				// classifyMdLink is what the content index itself calls, so a file link
				// counts here exactly as it does in prod. The harness only supplies the
				// page set.
				for (const m of content.matchAll(/\]\(([^)]+)\)/g)) {
					const c = classifyMdLink(p, m[1], DEFAULT_BRAIN_CONFIG, (q) => q in pg);
					if ((c.kind === 'page' || c.kind === 'file') && c.target === path) mdCount++;
				}
				for (const m of content.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
					const t = m[1].trim();
					if (slugify(t) === targetSlug || t.toLowerCase() === targetTitle.toLowerCase())
						wikiCount++;
				}
				if (mdCount + wikiCount > 0)
					refs.push({ path: p, title: titleOf(p, content), mdCount, wikiCount });
			}
			const r = text(`${refs.length} page(s) link to "${targetTitle}".`);
			return {
				...r,
				structuredContent: { target: { path, title: targetTitle }, refs, truncated: false }
			};
		}
		case 'analytics':
			return analyticsResult(Number(args?.days ?? 30));
		case 'members':
			return rosterResult(
				`${orgMembers.length} member(s), ${orgInvites.length} pending invite(s).`
			);
		case 'connected_accounts':
			return connectedSettingsResult(`${connectedAccounts.length} connected account(s).`);
		case 'link_identity': {
			const email = String(args?.email ?? '').trim();
			const url = 'https://mcp.isomorphic.sh/link/start?state=demo';
			return {
				content: [{ type: 'text', text: `Open this link${email ? ` for ${email}` : ''}: ${url}` }],
				structuredContent: { link: { url, email } }
			};
		}
		case 'unlink_identity': {
			const email = String(args?.email ?? '')
				.trim()
				.toLowerCase();
			if (email)
				connectedAccounts = connectedAccounts.filter(
					(a) => (a.email ?? '').toLowerCase() !== email
				);
			return connectedResult('Unlinked.');
		}
		case 'invite_member': {
			const email = String(args?.email ?? '').trim();
			const role = String(args?.role ?? 'editor') as PreviewRole;
			if (orgMembers.some((m) => m.email.toLowerCase() === email.toLowerCase()))
				return errText(`${email} is already a member.`);
			orgInvites = [
				{
					// Seq, not the clock: a frozen `?now=` would collide two invites on one id.
					invite_id: `inv-${++seq}`,
					email,
					role,
					invited_at: nowDate().toISOString(),
					expires_at: ''
				},
				...orgInvites
			];
			return rosterResult(`Invited ${email} as ${role}.`);
		}
		case 'set_member_role': {
			const email = String(args?.email ?? '')
				.trim()
				.toLowerCase();
			const role = String(args?.role ?? '') as PreviewRole;
			orgMembers = orgMembers.map((m) => (m.email.toLowerCase() === email ? { ...m, role } : m));
			return rosterResult(`${args?.email} is now ${role}.`);
		}
		case 'remove_member': {
			const email = String(args?.email ?? '')
				.trim()
				.toLowerCase();
			const wasMember = orgMembers.some((m) => m.email.toLowerCase() === email);
			orgMembers = orgMembers.filter((m) => m.email.toLowerCase() !== email);
			orgInvites = orgInvites.filter((i) => i.email.toLowerCase() !== email);
			return rosterResult(
				wasMember ? `Removed ${args?.email}.` : `Revoked invite for ${args?.email}.`
			);
		}
		case 'brain_access': {
			const id = resolveBrainArg(args?.brain) ?? activeBrainId;
			const b = brainsFixture.find((x) => x.id === id);
			// STICKY, matching worker.ts: the sharing panel is a view OF a brain and the
			// trail lists it beside Files and Graph, so opening it for a named brain moves
			// the active brain with it. Without this the preview would show one brain's
			// audience under another brain's crumb.
			if (b && id !== activeBrainId) {
				activeBrainId = id;
				openPath = Object.keys(pagesFor(activeBrainId))[0] ?? openPath;
				rebuildSelector();
			}
			return accessResult(id, `Access for ${b?.label ?? id}.`);
		}
		case 'share_brain': {
			const id = resolveBrainArg(args?.brain) ?? activeBrainId;
			const b = findBrain(id);
			if (!b) return errText(`No brain matching "${args?.brain}".`);
			if (
				!roleAtLeast(
					sharingAuthority({ role: myBrainRole(b), orgRole: b.orgRole }) ?? 'viewer',
					'admin'
				)
			)
				return errText(`You need admin access on ${b.label} to change who can reach it.`);
			const notes: string[] = [];
			const visibility = args?.visibility ? String(args.visibility) : undefined;
			if (visibility && visibility !== b.visibility) {
				b.visibility = visibility;
				notes.push(
					visibility === 'org'
						? `"${b.label}" is now visible to everyone in the organization.`
						: `"${b.label}" is now private.`
				);
			}
			const email = args?.email ? String(args.email).trim() : '';
			if (email) {
				const m =
					orgMembers.find((x) => x.email.toLowerCase() === email.toLowerCase()) ??
					guestAccounts.find((x) => x.email.toLowerCase() === email.toLowerCase());
				const access = String(args?.access ?? 'editor');
				// No account: the server writes a brain invite. Nothing to show on the
				// panel until they sign in, so only the note changes.
				if (!m) {
					brainInvites[b.id] ??= [];
					const list = brainInvites[b.id];
					if (access === 'none') {
						const i = list.findIndex((x) => x.email.toLowerCase() === email.toLowerCase());
						if (i < 0) return errText(`${email} has no account and no pending invitation.`);
						list.splice(i, 1);
						notes.push(`Cancelled ${email}'s invitation to "${b.label}".`);
						return accessResult(b.id, notes.join(' '));
					}
					if (access === 'admin')
						return errText('Someone outside the organization can be a guest editor at most.');
					list.unshift({
						invite_id: `inv-${list.length + 1}`,
						email,
						role: access as PreviewRole,
						invited_at: nowDate().toISOString(),
						expires_at: new Date(nowMs() + 30 * 86_400_000).toISOString()
					});
					notes.push(`Invited ${email} to "${b.label}" as ${roleLabel(access as Role)}.`);
					return accessResult(b.id, notes.join(' '));
				}
				const guest = !('role' in m);
				brainGrants[b.id] ??= {};
				if (access === 'none') {
					if (m.user_id === ME.user_id && !stewardsBrain(b.orgRole))
						return errText("You can't revoke your own access.");
					delete brainGrants[b.id][m.user_id];
					delete grantedBy[b.id]?.[m.user_id];
					notes.push(`Removed ${m.email} from "${b.label}".`);
				} else {
					if (guest && access === 'admin')
						return errText('Someone outside the organization can be a guest editor at most.');
					const opening = m.user_id === ME.user_id && !myBrainRole(b);
					brainGrants[b.id][m.user_id] = access as PreviewRole;
					(grantedBy[b.id] ??= {})[m.user_id] ??= ME.user_id;
					notes.push(`${m.email} is now ${roleLabel(access as Role)} on "${b.label}".`);
					if (opening && b.visibility === 'private')
						notes.push('Everyone with access will see you added yourself.');
				}
				settleStewarded();
			}
			return accessResult(b.id, notes.join(' ') || 'Nothing changed.');
		}
		case 'brains':
			return brainsResult(`${brainsFixture.length} brains.${closedText()}`, true);
		case 'switch_brain': {
			const q = String(args?.brain ?? '').toLowerCase();
			const hit = brainsFixture.find(
				(b) => b.id.toLowerCase() === q || b.label.toLowerCase().includes(q)
			);
			if (!hit) return errText(`No brain matching "${args?.brain}".`);
			activeBrainId = hit.id;
			// Point the host chrome's page selector at the newly-active brain's pages.
			openPath = Object.keys(pagesFor(activeBrainId))[0] ?? openPath;
			rebuildSelector();
			return brainsResult(`Switched to ${hit.label}.`, true, true);
		}
		case 'create_brain': {
			// Scaffold a fresh (empty) named brain under the "personal" org and switch to it.
			const display = String(args?.name ?? '').trim() || 'New brain';
			const slug =
				display
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-+|-+$/g, '') || 'brain';
			let id = `your-org/${slug}`;
			for (let n = 2; brainsFixture.some((b) => b.id === id); n++) id = `your-org/${slug}-${n}`;
			brainsFixture = [
				...brainsFixture,
				{
					id,
					label: display,
					role: 'Owner',
					orgId: 'org-personal',
					orgLabel: 'Personal',
					orgRole: 'owner' as PreviewRole,
					// Private by default, with an admin grant for the creator (mirrors
					// create_brain in src/tools/brains.ts).
					visibility: 'private'
				}
			];
			brainGrants[id] = { [ME.user_id]: 'admin' };
			pagesFor(id); // empty content map for the new brain
			activeBrainId = id;
			openPath = '';
			rebuildSelector();
			return {
				content: [{ type: 'text', text: `Created "${display}" and switched to it.` }],
				structuredContent: {
					view: 'brains',
					brains: brainRows(),
					active: id,
					switched: true,
					createdId: id
				}
			};
		}
		case 'connect_brain': {
			// Targeted by ORG, never by a brain inside it: an org with no brains has none
			// to name, and that is exactly the org a first repo is being connected into.
			// Falls back to the active brain's org, matching orgContext's default.
			const q = String(args?.org ?? '').toLowerCase();
			const activeOrgId = brainsFixture.find((b) => b.id === activeBrainId)?.orgId;
			const org =
				orgsFixture.find((o) => o.orgId.toLowerCase() === q || o.orgLabel.toLowerCase() === q) ??
				orgsFixture.find((o) => o.orgId === activeOrgId) ??
				orgsFixture[0];
			// An org owns the repos under its GitHub owner, so the picker is scoped the
			// way the real installation would be.
			const owner = org.owner;
			const candidates = connectableRepos.filter((x) => x.owner === owner);
			// NO `repo` ARG → return the connectable candidates instead of adopting. This
			// branch was missing, so the add-a-brain picker's first call fell through to
			// the adopt path below with an empty repo id and created a junk brain.
			if (!args?.repo)
				return {
					content: [
						{
							type: 'text',
							text: `${candidates.length} connectable repo${candidates.length === 1 ? '' : 's'} in ${org.orgLabel}.`
						}
					],
					structuredContent: { repos: candidates }
				};
			const r = String(args.repo);
			const hit = connectableRepos.find((x) => x.id === r || x.repo === r);
			const id = hit?.id ?? r;
			const label = (hit?.repo ?? r).replace(/[-_]+/g, ' ');
			brainsFixture = [
				...brainsFixture,
				{
					id,
					label,
					role: 'Admin',
					orgId: org.orgId,
					orgLabel: org.orgLabel,
					// Matches connect_brain in src/tools/brains.ts: adopting a repo the org
					// already owns is an org-wide act, so the brain lands ORG-VISIBLE. This
					// is the opposite default from create_brain, which is private.
					orgRole: 'admin' as PreviewRole,
					visibility: 'org'
				}
			];
			connectableRepos = connectableRepos.filter((x) => x.id !== id);
			return {
				content: [{ type: 'text', text: `Connected ${id} as a brain.` }],
				structuredContent: {
					view: 'brains',
					brains: brainRows(),
					active: activeBrainId,
					connectedId: id,
					needsConfig: false
				}
			};
		}
		case 'review_brain': {
			if (args?.check === 'sensitive-data') {
				baselineSteps += 1;
				const done = baselineSteps % 2 === 0;
				if (done) baselineFixture = 'done';
				return {
					...text(done ? 'Baseline scan finished.' : 'Baseline scan in progress.'),
					structuredContent: {
						baseline: {
							status: done ? 'done' : 'running',
							filesScanned: done ? 12 : 6,
							filesSkipped: 1,
							detections: 0
						}
					}
				};
			}
			return { ...text('Contradictions check: not set up in the harness.'), isError: true };
		}
		case 'configure_brain': {
			const b = brainsFixture.find(
				(x) => x.id === String(args?.brain ?? activeBrainId) || x.orgId === 'org-acme'
			);
			const pr = 'https://github.com/acme-co/acme-handbook/pull/6';
			if (b) pendingConfigPr.set(b.id, pr);
			return {
				content: [{ type: 'text', text: `Setup proposed as a PR — review & merge: ${pr}` }],
				structuredContent: { prUrl: pr }
			};
		}
		case 'disconnect_brain': {
			const q = String(args?.brain ?? '').toLowerCase();
			const hit = brainsFixture.find(
				(b) => b.id.toLowerCase() === q || b.label.toLowerCase().includes(q)
			);
			if (!hit) return errText(`No brain matching "${args?.brain}".`);
			brainsFixture = brainsFixture.filter((b) => b.id !== hit.id);
			if (activeBrainId === hit.id) {
				activeBrainId = brainsFixture[0]?.id ?? '';
				openPath = Object.keys(pagesFor(activeBrainId))[0] ?? openPath;
				rebuildSelector();
			}
			return brainsResult(`Disconnected ${hit.label}.`, true);
		}
		case 'whoami':
			return {
				content: [
					{
						type: 'text',
						text: 'Authenticated as owner@example.com — owner of your-org/personal-wiki.'
					}
				],
				structuredContent: {
					email: 'owner@example.com',
					role: 'owner',
					org: 'your-org',
					activeBrain: { id: activeBrainId, label: 'Personal' }
				}
			};
		default:
			return errText(`This preview host doesn't implement "${name}".`);
	}
}

// ---- mount the real app in a sandboxed iframe ----
const iframe = document.createElement('iframe');
iframe.setAttribute('sandbox', 'allow-scripts'); // opaque origin, like a strict host sandbox
iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent';
document.getElementById('frame-slot')!.appendChild(iframe);

const currentTheme = () =>
	matchMedia('(prefers-color-scheme: dark)').matches ? ('dark' as const) : ('light' as const);

const bridge = new AppBridge(
	null,
	{ name: 'Local Preview Host', version: '0.1.0' },
	{ openLinks: {}, serverTools: {}, logging: {} }
);

bridge.oncalltool = async (params) => {
	// Every tool the app calls itself, in order, for tests that assert on what it did
	// NOT ask for (see `#pending-input`: an app waiting for a result it knows is coming
	// must not fetch the tree). Nothing in the preview reads this.
	((window as unknown as { __toolCalls?: string[] }).__toolCalls ??= []).push(params.name);
	// The same calls with their arguments, for tests that assert on WHAT a write sent.
	((window as unknown as { __toolArgs?: { name: string; args: unknown }[] }).__toolArgs ??=
		[]).push({ name: params.name, args: params.arguments ?? {} });
	// The slow-result routes need the app's OWN tree fetch to still be in flight when
	// the opening result lands — that overlap is the whole scenario, and an instant
	// answer here would close it (see slowResultMode).
	if ((slowResultMode || pendingInputMode) && params.name === 'list_pages')
		await new Promise((r) => setTimeout(r, SLOW_LIST_MS));
	// Tests break a tool by name: 'drop' gets no answer, any other text is the refusal.
	const broken = (window as unknown as { __breakTools?: Record<string, string> }).__breakTools?.[
		params.name
	];
	if (broken === 'drop') throw new Error('connection lost');
	if (broken) return errText(broken);
	return handleTool(params.name, (params.arguments ?? {}) as Record<string, unknown>);
};
// The model's side of the view's app tools: what a host lists from the open view and
// calls on the model's behalf. A host lists them only when the view declared the
// `tools` capability in its handshake, so this refuses the same way.
(
	window as unknown as {
		__viewTools: {
			list: () => Promise<unknown>;
			call: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
		};
	}
).__viewTools = {
	list: async () => {
		if (!bridge.getAppCapabilities()?.tools) throw new Error('the view declared no tools');
		return bridge.listTools({});
	},
	call: (name, args = {}) => bridge.callTool({ name, arguments: args })
};
// No tab opens here; the request is recorded where a test can read it, since which
// URL the app asked the host to open is the whole assertion for "Open in browser".
const openedLinks: string[] = [];
(window as unknown as { __openedLinks: string[] }).__openedLinks = openedLinks;
bridge.onopenlink = async (req) => {
	openedLinks.push(req.url);
	return {};
};
bridge.onloggingmessage = async () => ({});
// The app's autoResize reports content-height changes here; in inline mode we
// resize the card to fit (bounded), mirroring how claude.ai grows/shrinks an
// inline app. This makes `pnpm app:dev` a faithful preview of the inline behavior.
bridge.onsizechange = async ({ height }) => {
	applyContentHeight(height ?? undefined);
};

// Display-mode support: present the iframe the way a real host would. Inline = a
// bounded card in the message column; fullscreen = full-bleed below the host bar.
type DisplayMode = 'inline' | 'fullscreen' | 'pip';
const AVAILABLE: DisplayMode[] = ['inline', 'fullscreen', 'pip'];
// Mirror of the presented mode so onsizechange knows whether to content-fit.
let activeMode: DisplayMode = 'inline';
// A real host caps inline height and scrolls; mimic that so a huge tree can't make
// a runaway card. The .stage already has overflow:auto for the scroll fallback.
const INLINE_MAX_PX = 640;
// `?platform=mobile` presents the host as Claude's mobile app: the platform, the safe-area
// insets it draws over the view (`?insets=top,right,bottom,left`), and, with `?maxheight=`,
// the inline cap it enforces, told to the app as a real host may. Without `maxheight` the
// cap still applies and the app is not told.
const query = new URLSearchParams(location.search);
const phoneHost = query.get('platform') === 'mobile';
const toldMaxHeight = Number(query.get('maxheight')) || null;
function platformContext(mode: DisplayMode) {
	if (!phoneHost) return {};
	const [top, right, bottom, left] = (query.get('insets') ?? '0,0,0,0').split(',').map(Number);
	return {
		platform: 'mobile' as const,
		deviceCapabilities: { touch: true, hover: false },
		safeAreaInsets: { top, right, bottom, left },
		containerDimensions: mode === 'inline' && toldMaxHeight ? { maxHeight: toldMaxHeight } : {}
	};
}

// The app (autoResize) reports its content height; in inline mode we size the card
// to it (bounded), which is exactly how claude.ai grows/shrinks an inline app as
// its content changes. Fullscreen/pip keep their fixed window, so ignore it there.
function applyContentHeight(height?: number) {
	// ONLY inline is content-sized. fullscreen and pip own a fixed window that
	// presentMode already set, and presentMode clears `height` on every mode change,
	// so there is nothing for this function to clean up.
	// Clearing the height here instead would undo pip's 560px on the app's first
	// size-changed notification, and the floating window would grow off the top of the
	// viewport (the pip visual baseline pins it).
	if (activeMode !== 'inline') return;
	if (height == null || !Number.isFinite(height)) return;
	const slot = document.getElementById('frame-slot')!;
	slot.style.height = `${Math.min(Math.ceil(height), toldMaxHeight ?? INLINE_MAX_PX)}px`;
}
// `?mode=pip` (etc.) forces the host to present a given mode regardless of what the
// app requests — handy for screenshotting each mode.
const forcedMode = new URLSearchParams(location.search).get('mode') as DisplayMode | null;
function presentMode(mode: DisplayMode) {
	activeMode = mode;
	const slot = document.getElementById('frame-slot')!;
	const stage = document.querySelector('.stage') as HTMLElement;
	// Reset any prior overrides (empty string falls back to index.html styles).
	stage.style.padding = '';
	for (const p of [
		'position',
		'right',
		'bottom',
		'width',
		'height',
		'maxWidth',
		'border',
		'borderRadius',
		'boxShadow',
		'background',
		'zIndex'
	] as const) {
		slot.style[p] = '';
	}
	if (mode === 'inline') {
		// Inline: align the card to the top and let it size to content (height driven
		// by onsizechange below). The APP now draws its own border/rounding in inline,
		// so strip the harness frame chrome — otherwise the preview shows a double edge
		// and misrepresents what the real host renders.
		stage.style.alignItems = 'flex-start';
		slot.style.border = 'none';
		slot.style.borderRadius = '0';
		slot.style.boxShadow = 'none';
		slot.style.background = 'transparent';
	} else {
		stage.style.alignItems = '';
	}
	if (mode === 'fullscreen') {
		stage.style.padding = '0';
		slot.style.maxWidth = 'none';
		slot.style.border = 'none';
		slot.style.borderRadius = '0';
		slot.style.boxShadow = 'none';
	} else if (mode === 'pip') {
		// Floating window over the conversation.
		slot.style.position = 'fixed';
		slot.style.right = '20px';
		slot.style.bottom = '20px';
		slot.style.width = '420px';
		slot.style.height = '560px';
		slot.style.maxWidth = 'none';
		slot.style.zIndex = '50';
		slot.style.boxShadow = '0 12px 48px rgba(0,0,0,0.5)';
	}
	document.getElementById('status')!.textContent = `connected · ${mode}`;
}
bridge.onrequestdisplaymode = async ({ mode }) => {
	const m = (forcedMode ?? mode) as DisplayMode;
	presentMode(m);
	// Echo the actual mode back to the app via host context (fires onhostcontextchanged).
	bridge.setHostContext({
		theme: currentTheme(),
		displayMode: m,
		availableDisplayModes: AVAILABLE,
		...platformContext(m)
	});
	return { mode: m };
};

// Hash controls the test: `#edit` opens edit mode; `#edit=<path>` opens that page;
// `#browse` the file tree; `#activity` the change feed.
const [hashMode, hashPath] = location.hash.replace(/^#/, '').split('=');
const editMode = hashMode === 'edit';
// `#loading` opens the tree too (see loadingMode): the wait it exists to show is only
// worth looking at once the app knows where it is.
const browseMode = hashMode === 'browse' || hashMode === 'loading';
const activityMode = hashMode === 'activity';
const reviewMode = ['review', 'review-evidence', 'review-unread'].includes(hashMode);
const graphMode = hashMode === 'graph';
const membersMode = hashMode === 'members';
const analyticsMode = hashMode === 'analytics';
// `#brains` is a harness SHORTCUT, not a host path. No widget tool opens on the brains
// list (`brains` carries no `_meta.ui`); the app reaches it from the trail's brain glyph,
// which calls `brains` and renders the result. Delivering that same payload as the
// opening result lands on the same view without the click, which is what the specs that
// start from the list need. The glyph path itself is chrome.spec's.
const brainsMode = hashMode === 'brains';
const settingsMode = hashMode === 'settings';
const connectedMode = hashMode === 'connected';
// `#access` previews the per-brain sharing panel for the active brain.
const accessMode = hashMode === 'access';
// `#access-steward`: the sharing panel of a private brain I administer but cannot open.
const stewardMode = hashMode === 'access-steward';
const browseEmptyMode = hashMode === 'browse-empty';
// `#nobrains` previews the first-touch "create your first brain" state: start with an
// empty brain set so the brains lookup routes the app to the create form.
const noBrainsMode = hashMode === 'nobrains';
// `#cold` delivers NO opening tool result, so the app self-boots (connectToHost opens
// the tree itself after 1200ms). A real host does this whenever the result is slower
// than the handshake or never replayed at all, and it is the one path where the app
// draws a brain's tree without a single app-tool payload to learn the brain from —
// so it is where the trail's root crumb and its brain picker have to stand on their
// own. Everything after the handshake still answers normally.
const coldMode = hashMode === 'cold';
// `#other-brain` is issue #26: the MODEL opened a brain by name (browse_brain /
// view_page with `brain:`), so the opening result is about that brain while the
// connection's active-brain pointer, which the app re-reads through `brains` on every
// open, still names another one. A view never moves the pointer (only switch_brain,
// create_brain and disconnect_brain do), so the harness leaves its own pointer alone too.
const otherBrainMode = hashMode === 'other-brain';
// `#slow-result` and `#pending-input` are the opposite of #cold: a result IS coming, it
// is just slower than the app's self-boot deadline. A host announces a tool call when it
// STARTS and delivers the result when the tool FINISHES, and view_page on a large brain
// (cold Worker, index catch-up) routinely takes longer than 1200ms.
//
//   #slow-result    the host says nothing until the result lands, so the app self-boots
//                   into the tree and its list_pages is still in flight when the page
//                   arrives. The result names ANOTHER brain, the way a `brain:`-targeted
//                   view_page does, so the stale answer is about the wrong brain too.
//   #pending-input  the host announces the call first (sendToolInput), which is the
//                   app's signal that a result is coming and it should keep waiting.
const slowResultMode = hashMode === 'slow-result';
const pendingInputMode = hashMode === 'pending-input';
// `#loading` announces a call and never answers it, so the loading view stays up and can
// actually be read. It is the one view with no other way in: every other mode's stub
// answers in milliseconds, and the rotating status line it draws does not begin until
// 2.4s, so nothing else here shows more than its first frame. (`#pending-input` above is
// the closest and still resolves at 1.8s.) The app gives up on a promised result after
// 30s and opens the tree, which is the behavior under test at the far end of the wait.
const loadingMode = hashMode === 'loading';
// Past the app's 1200ms deadline, with the tree fetch that deadline kicks off answering
// after the page — so the page is on screen when the stale tree lands.
const SLOW_RESULT_MS = 1800;
const SLOW_LIST_MS = 1600;
// A brain that is NOT the active one, with content of its own to tell them apart.
const OTHER_BRAIN = 'northwind-wiki-3d4e5f';
// One of its pages, so `#slow-result`'s opening result is unmistakably about the brain
// the model named rather than the one the connection's pointer still holds.
const OTHER_BRAIN_PAGE = 'wiki/facilities/headquarters.md';
// `#stale` is issue #29's second case: somebody else edited the page after the widget
// rendered it. The opening result is sent from the content as it was, and the stored
// page is then changed, so the widget is holding a render the brain has moved past
// with nothing on screen saying so. Refreshing is the only way to find out, which is
// the whole point of the control.
//
// The edit lands AFTER the opening result rather than before, because the order is
// the scenario: a render that was correct when it was taken and is not any more.
const staleMode = hashMode === 'stale';
function editPageBehindTheWidget() {
	const pages = activePages();
	if (!Object.hasOwn(pages, openPath)) return;
	const md = pages[openPath];
	pages[openPath] = `${md}\n\nAdded by somebody else while you were reading.\n`;
}
if (noBrainsMode) {
	brainsFixture = [];
	activeBrainId = '';
}
if (hashPath && Object.hasOwn(activePages(), decodeURIComponent(hashPath)))
	openPath = decodeURIComponent(hashPath);
bridge.oninitialized = async () => {
	// Present inline (or the forced mode) up front so the card content-fits from the
	// first paint, matching a real host — onsizechange then tracks content changes.
	const initialMode = forcedMode ?? 'inline';
	presentMode(initialMode);
	bridge.setHostContext({
		theme: currentTheme(),
		displayMode: initialMode,
		availableDisplayModes: AVAILABLE,
		...platformContext(initialMode)
	});
	// No opening result at all: the app is on its own from here (see coldMode).
	if (coldMode) {
		document.getElementById('status')!.textContent = 'connected · cold (no tool result)';
		return;
	}
	// A result that is slower than the app's self-boot deadline (see slowResultMode).
	// `#pending-input` announces the call first; `#slow-result` says nothing at all,
	// which is the harder case and the one that used to lose the page.
	if (slowResultMode || pendingInputMode) {
		const brain = slowResultMode ? OTHER_BRAIN : activeBrainId;
		const path = slowResultMode ? OTHER_BRAIN_PAGE : openPath;
		if (pendingInputMode) bridge.sendToolInput({ arguments: { path } });
		document.getElementById('status')!.textContent = `connected · ${hashMode} (result pending)`;
		setTimeout(async () => {
			const markdown = await displayPage(pagesFor(brain), path);
			bridge.sendToolResult({
				content: [{ type: 'text', text: markdown }],
				structuredContent: {
					view: 'page',
					path,
					markdown,
					sha: pageSha(pagesFor(brain)[path]),
					activeBrain: brainMeta(brain)
				}
			});
			document.getElementById('status')!.textContent = `connected · ${hashMode}`;
		}, SLOW_RESULT_MS);
		return;
	}
	// announce the input, then deliver the result (sendToolInput once, then sendToolResult).
	const mode = brainsMode
		? 'brains'
		: accessMode || stewardMode
			? 'access'
			: analyticsMode
				? 'analytics'
				: membersMode
					? 'members'
					: graphMode
						? 'graph'
						: activityMode
							? 'activity'
							: reviewMode
								? 'review'
								: browseMode
									? 'browse'
									: editMode
										? 'edit'
										: 'page';
	bridge.sendToolInput({
		arguments:
			browseMode ||
			activityMode ||
			reviewMode ||
			graphMode ||
			membersMode ||
			analyticsMode ||
			brainsMode ||
			accessMode ||
			stewardMode ||
			settingsMode ||
			connectedMode ||
			browseEmptyMode ||
			noBrainsMode ||
			otherBrainMode
				? {}
				: { path: openPath }
	});
	if (otherBrainMode) {
		// browse_brain's payload for the NAMED brain, pointer left where it was.
		const other = pagesFor(OTHER_BRAIN);
		const paths = Object.keys(other).filter(isContentPage);
		bridge.sendToolResult({
			content: [{ type: 'text', text: `Opened Northwind in the viewer: ${paths.length} page(s).` }],
			structuredContent: {
				view: 'browse',
				paths,
				pages: paths.map((p) => ({ path: p, title: titleOf(p, other[p]) })),
				assets: [],
				hidden: [],
				activeBrain: brainMeta(OTHER_BRAIN)
			}
		});
	} else if (browseEmptyMode) {
		// Preview the "adopted repo, no content configured" empty state + auto-configure.
		bridge.sendToolResult({
			content: [{ type: 'text', text: 'No markdown pages found.' }],
			structuredContent: {
				view: 'browse',
				paths: [],
				pages: [],
				needsConfig: true,
				activeBrain: { id: activeBrainId, label: 'Personal' }
			}
		});
	} else if (settingsMode) {
		// Client-only surface in prod (openSettings → whoami); here we deliver the
		// identity straight through onToolResult's view:'settings' route to preview it.
		const who = await handleTool('whoami', {});
		bridge.sendToolResult({
			content: who.content,
			structuredContent: {
				view: 'settings',
				...(who.structuredContent ?? {}),
				accounts: connectedAccounts
			}
		});
	} else if (connectedMode) {
		bridge.sendToolResult(await handleTool('connected_accounts', {}));
	} else if (brainsMode || noBrainsMode) {
		bridge.sendToolResult(await handleTool('brains', {}));
	} else if (membersMode) {
		bridge.sendToolResult(await handleTool('members', {}));
	} else if (analyticsMode) {
		bridge.sendToolResult(await handleTool('analytics', { days: Number(hashPath) || 30 }));
	} else if (accessMode) {
		bridge.sendToolResult(await handleTool('brain_access', {}));
	} else if (stewardMode) {
		bridge.sendToolResult(await handleTool('brain_access', { brain: 'Acme research' }));
	} else if (graphMode) {
		bridge.sendToolResult(await handleTool('view_graph', {}));
	} else if (activityMode) {
		bridge.sendToolResult(await handleTool('view_activity', {}));
	} else if (reviewMode) {
		bridge.sendToolResult(await handleTool('view_review', {}));
	} else {
		const ap = activePages();
		const apth = Object.keys(ap);
		bridge.sendToolResult(
			browseMode
				? {
						content: [{ type: 'text', text: ap['wiki/index.md'] ?? '' }],
						structuredContent: {
							view: 'browse',
							paths: apth.filter(isContentPage),
							pages: apth.filter(isContentPage).map((p) => ({ path: p, title: titleOf(p, ap[p]) })),
							assets: Object.keys(assetsFor(activeBrainId)).sort(),
							hidden: apth.filter((p) => !isContentPage(p)),
							activeBrain: brainMeta(activeBrainId)
						}
					}
				: editMode
					? {
							content: [{ type: 'text', text: stripSnapshots(ap[openPath]) }],
							structuredContent: {
								view: 'edit',
								path: openPath,
								markdown: stripSnapshots(ap[openPath]),
								sha: 'preview-sha',
								activeBrain: brainMeta(activeBrainId)
							}
						}
					: {
							content: [{ type: 'text', text: await displayPage(ap, openPath) }],
							structuredContent: {
								view: 'page',
								path: openPath,
								markdown: await displayPage(ap, openPath),
								sha: pageSha(ap[openPath]),
								activeBrain: brainMeta(activeBrainId)
							}
						}
		);
	}
	if (staleMode) editPageBehindTheWidget();
	document.getElementById('status')!.textContent = `connected · ${mode}`;
};

// Start listening BEFORE the app can send its INITIALIZE. iframe.contentWindow
// is a WindowProxy that stays valid across the srcdoc navigation, so wiring the
// transport now (then loading the app) guarantees the host hears the handshake.
const transport = new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!);
bridge.connect(transport).then(
	() => {
		document.getElementById('status')!.textContent = 'transport connected · loading app…';
	},
	(e) => {
		document.getElementById('status')!.textContent = 'bridge error: ' + String(e);
	}
);
// Now load the real app bytes into the (already-listened-to) iframe.
iframe.srcdoc = BRAIN_APP_HTML;

// ---- host chrome: page selector + theme toggle (host-side, not the app) ----
const sel = document.getElementById('page-select') as HTMLSelectElement;
// Rebuild the selector from the ACTIVE brain's pages. Called on load and after a
// switch_brain (see handleTool) so the dev chrome's page list tracks the brain you're
// viewing instead of stranding you on the old brain's paths.
function rebuildSelector() {
	sel.replaceChildren();
	for (const p of Object.keys(activePages())) {
		const o = document.createElement('option');
		o.value = p;
		o.textContent = p.replace(/^wiki\//, '');
		if (p === openPath) o.selected = true;
		sel.appendChild(o);
	}
}
rebuildSelector();
sel.addEventListener('change', async () => {
	// Re-open the app cold at a new page, exactly as a host would on a new tool call.
	openPath = sel.value;
	const ap = activePages();
	const markdown = await displayPage(ap, openPath);
	bridge.sendToolInput({ arguments: { path: openPath } });
	bridge.sendToolResult({
		content: [{ type: 'text', text: markdown }],
		structuredContent: {
			view: 'page',
			path: openPath,
			markdown,
			sha: pageSha(activePages()[openPath]),
			activeBrain: brainMeta(activeBrainId)
		}
	});
});

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () =>
	bridge.setHostContext({ theme: currentTheme() })
);
