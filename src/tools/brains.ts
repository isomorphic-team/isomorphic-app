// Brain selection tools: the multi-brain surface.
//
// One connection can reach several brains (your personal brain, team brains, a
// client brain). `brains` returns the list as data: text the model reasons over, and
// the `structuredContent` the app's nav switcher reads on every open. It opens no
// widget, because the model's usual reason to call it is "which brains exist?" and a
// widget would put a brain list in the chat that nobody asked to see. The
// interactive list lives inside the app (the nav switcher and the Manage brains
// destination), reached through any view tool. `switch_brain` makes one active, so
// the user can just tell Claude "switch to my Acme brain."
//
// Targeting model (see tenantContext in worker.ts): a bare tool call acts on the
// caller's ACTIVE brain; any tool may also take a `brain` arg to one-shot a different
// one. Only switch_brain / create_brain / disconnect_brain move the active brain.

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Octokit } from 'octokit';
import type { BrainContext } from './brain-context.ts';
import {
	type TenantOpts,
	type AccessibleBrain,
	type StewardedBrain,
	sharingAuthority,
	type AccessibleOrg,
	type OrgScope,
	type Role,
	brainLabel,
	brainLabelQualified,
	orgDisplay,
	orgLabel,
	matchBrain,
	isActiveBrain,
	roleLabel,
	roleAtLeast,
	createBrain,
	brainNameTaken,
	setBrainGrant,
	setBrainName,
	getBrainByRepo,
	brainIdFor,
	getOrgById,
	activeAfterDisconnect
} from '../lib/orgs.ts';
import { createAndScaffoldBrain, ensureRepository, scaffoldInto } from '../lib/scaffold-core.ts';
import { forgetBrain } from '../lib/brain-forget.ts';
import {
	PLATFORM_FILES_CONNECTION_ID,
	bindingStatement,
	chooseBrainStorage,
	githubConnectionForAccount,
	platformFilesConnectionStatement,
	storageOf,
	platformFilesBinding,
	platformHoldsFiles,
	getConnection,
	type StorageConnection,
	orgAdministersConnection
} from '../lib/storage-connections.ts';
import {
	MoveRefused,
	moveProblem,
	relocateBrain,
	type CopyStep,
	type MoveTarget
} from '../lib/brain-relocate.ts';
import {
	DRIVE_CAPABILITIES,
	DRIVE_HOME_FOLDER,
	createBrainFolder,
	type DriveApi
} from '../lib/brain-store-drive.ts';
import { DriveReconnectError, driveConnectionFor } from '../lib/drive-connection.ts';
import type { BrainStore, StoreCapabilities } from '../lib/brain-repo.ts';
import {
	countPendingBrainInvites,
	describeMove,
	loadMovePeople,
	moveBrain,
	planBrainMove
} from '../lib/brain-move.ts';
import { GITHUB_CAPABILITIES, githubStore } from '../lib/brain-store-github.ts';
import { detectNeedsConfig, type OpenIndex } from '../lib/brain-index.ts';
import {
	CONFIG_PATH,
	DEFAULT_BRAIN_CONFIG,
	withOrgChecks,
	parsePaths
} from '../lib/brain-config.ts';
import { orgChecksStatusText, type OrgChecksStatus } from '../lib/org-pass.ts';
import { fail, ok } from './shared.ts';
import { followUpFields, parseFollowUps } from '../lib/follow-ups.ts';
import { isFolderSource, ownershipPatch, parseOwnership } from '../lib/ownership.ts';
import { commitOpts } from '../lib/change-record.ts';
import type { BrainsWire } from '../lib/tool-payloads.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import { degraded } from '../lib/degraded.ts';

// The GitHub client, for the three operations in this file that are GitHub as a
// platform rather than a brain as storage: create a repository, list the repos an
// installation can reach, check a repo exists before connecting it. None touches a
// brain's content, so none belongs on BrainStore.
//
// Every caller resolves through orgContext, which refuses any connection without the
// org model (AUTH_MODE other than oauth) and otherwise always carries a client. These
// tools are still registered on single-tenant deployments (the app's nav needs
// `brains`), so the throw below is a backstop, not the gate.
function githubClient(ctx: { octokit?: Octokit }): Octokit {
	if (!ctx.octokit) {
		throw new Error('This action needs a GitHub-backed deployment (no GitHub client configured).');
	}
	return ctx.octokit;
}

// One row per brain for the UI / text: stable id, human label (disambiguated when an
// org has several brains), the caller's role in it, and whether it's active.
interface BrainRow {
	id: string;
	label: string;
	role: string;
	active: boolean;
	canManage: boolean; // caller is admin+ in this brain's ORG (can disconnect it)
	canShare: boolean; // caller is admin+ ON THIS BRAIN (can change who reaches it)
	visibility: string; // 'org' | 'private': drives the shared/private badge
	orgId: string; // so the UI can group brains by org and target adds per-org
	orgLabel: string;
	// Readable, never writable, by anyone including the admins of the org holding it.
	readOnly?: boolean;
	needsConfig?: boolean; // adopted repo with no content under its roots — offer "Set up"
	configPrUrl?: string; // a "configure" PR is open (protected repo) — show pending
}
// A friendly org name — platform (personal) orgs are email-named, so show "Personal".
function brainRows(brains: AccessibleBrain[], activeId: string | undefined): BrainRow[] {
	return brains.map((b) => ({
		id: b.id,
		label: brainLabel(b),
		role: roleLabel(b.role),
		active: b.id === activeId,
		// Two different powers, two different scopes: disconnecting a brain removes
		// it from the ORG (org admin), sharing it changes who reaches its content
		// (brain admin). Someone can hold either without the other.
		canManage: !!b.org_role && roleAtLeast(b.org_role, 'admin'),
		canShare: roleAtLeast(
			sharingAuthority({ role: b.role, orgRole: b.org_role }) ?? 'viewer',
			'admin'
		),
		visibility: b.visibility,
		orgId: b.org_id,
		orgLabel: orgDisplay(b),
		...(b.read_only ? { readOnly: true } : {})
	}));
}

// The list as the model reads it: each brain's name, the handle to pass as `brain`, the
// organization it belongs to, and the caller's role.
export function rowsText(rows: BrainRow[]): string {
	if (rows.length === 0) return 'No brains available.';
	return `Your brains (${rows.length}):\n${rows
		.map(
			(r) =>
				`- ${r.label} (brain: "${r.id}"${r.orgLabel ? `; ${r.orgLabel}` : ''}) — ${r.role}${r.active ? ' (active)' : ''}`
		)
		.join('\n')}`;
}

// The private brains an org admin administers but cannot open, as a section after the
// list, or nothing when there are none.
function closedText(closed: StewardedBrain[]): string {
	if (closed.length === 0) return '';
	return `\n\nPrivate brains in organizations you administer, not shared with you (${closed.length}). You can see who has access with brain_access; opening one means sharing it with yourself through share_brain, which everyone with access sees:\n${closed
		.map((b) => `- ${brainLabel(b)} (${orgDisplay(b)})`)
		.join('\n')}`;
}

// Whether one brain is "connected but not configured" — empty of content and adopted
// with no .isomorphic.json. Best-effort (never throws).
//
// A CONFIGURED BRAIN MUST COST NOTHING HERE. This runs for every brain the caller
// manages, on every `brains` call, and the widget makes that call on every open.
// Resolving each brain's context and running `ensureFresh` first costs a token mint,
// a config read and a `getRevision` per brain; with several brains that passes the
// host edge's ~15s limit, which reports a bare 502 and leaves the app without its
// brain list and `features`. So one indexed row answers it, with no context, no
// token and no network. Only a brain with an EMPTY index pays for freshness and the
// tree scan, because that is the one case where "no pages" might mean "not indexed
// yet".
async function detectRowSetup(
	openIndex: OpenIndex,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>,
	b: AccessibleBrain
): Promise<{ needsConfig: boolean; configPrUrl?: string }> {
	try {
		// The index is keyed by the primary key; the handle only addresses the brain.
		if (await openIndex(b.brain_id).hasPages()) return { needsConfig: false };
		const c = await getContext({ requires: 'admin', brain: b.id });
		await c.index.ensureFresh(c.store, c.locator, c.config);
		const pages = await c.index.listPages();
		if (pages.length > 0) return { needsConfig: false };
		if (!(await detectNeedsConfig(c.store, c.locator, c.config))) return { needsConfig: false };
		// Misconfigured — is a "configure" PR already open (protected repo)?
		const configPrUrl = await c.store.findOpenConfigPr(c.locator);
		return { needsConfig: true, configPrUrl };
	} catch (e) {
		return degraded('brain_row_setup', e, { needsConfig: false });
	}
}

// What create_brain needs to put a brain in a Google Drive.
export interface DriveTools {
	// The Drive API as one connection's account.
	api(connectionId: string): DriveApi;
	store(brainId: string, api: DriveApi, folderId: string): BrainStore;
	// A link that connects this person's Drive for this org.
	connectLink(pending: { userId: string; orgId: string }): Promise<string>;
}

export function registerBrainTools(
	server: McpServer,
	deps: {
		// Whether anyone besides the operator can sign in (worker.ts buildServer). The
		// tools that add, move, remove or switch between brains are registered only
		// when it is true: a single-user deployment has one brain and nowhere else for
		// one to be. `brains` and `configure_brain` are registered either way.
		multiUser: boolean;
		getContext: (opts?: TenantOpts) => Promise<BrainContext>;
		orgContext: (opts?: { requires?: Role; org?: string }) => Promise<OrgScope>;
		// Every org the caller belongs to, brainless ones included. Separate from
		// listBrains because that cannot represent an org with nothing in it yet.
		listOrgs: () => Promise<AccessibleOrg[]>;
		listBrains: () => Promise<AccessibleBrain[]>;
		// Private brains the caller stewards as an org admin and cannot open
		// (listStewardedBrains). Named in `brains`' text so their existence is never
		// hidden from the people who administer the org; absent on a single-user
		// deployment, which has no one else's brains.
		listStewarded?: () => Promise<StewardedBrain[]>;
		// The caller's active-brain pointer, a `brain_id` (see isActiveBrain).
		activeBrainId: () => string | undefined;
		// Awaited: the pointer is read back by the caller's NEXT request (the app fetches
		// its brain list the moment a widget opens), so a write still in flight answers
		// with the previous brain. See setActiveBrain in worker.ts.
		setActiveBrain: (brainId: string) => Promise<void>;
		invalidateConfig: (owner: string, repo: string) => void;
		// Whether this deployment registered the org `analytics` tool (USAGE_ANALYTICS).
		// Rides on this payload because the app fetches the brain list on every open
		// (ensureBrainList) and has no other way to ask what the server registered: a
		// widget cannot list tools. The nav gates its Analytics row on this, so a
		// deployment with usage recording off never shows a destination whose click
		// would come back "unknown tool".
		analyticsEnabled: boolean;
		// Opens any brain's index, for the one read `brains` makes per brain without
		// resolving that brain's context: whether its index holds any page.
		openIndex: OpenIndex;
		// The origin the WEB APP is served from (`webBaseUrl` in src/lib/web-app.ts),
		// or undefined when this deployment has none. Same vehicle and same reason as
		// `analyticsEnabled`: the widget cannot ask the server what it serves, and a
		// control that offers a link into a route that is not mounted is worse than
		// no control. The widget builds the page's own URL from this with
		// `webPathFor`, so the grammar stays in one place.
		webBaseUrl?: string;
		// The store for a brain the platform holds itself, by brain_id. Absent when the
		// deployment binds no files objects, where no brain can move onto them.
		platformFiles?: (brainId: string) => BrainStore;
		// A GitHub client holding a connection's credential, for moving a brain back
		// into a repository under that connection's account.
		githubFor?: (conn: StorageConnection) => Promise<Octokit>;
		// Reaching a Google Drive. Absent when the deployment has no Google OAuth client.
		drive?: DriveTools;
		// Whether an organization's scheduled checks run, counting `self` as given. Absent
		// where there is no organization to run them for.
		orgChecksStatus?: (
			orgId: string,
			self: { brainId: string; on: boolean }
		) => Promise<Omit<OrgChecksStatus, 'orgLabel'>>;
	}
) {
	const {
		multiUser,
		getContext,
		orgContext,
		listBrains,
		listStewarded,
		listOrgs,
		activeBrainId,
		setActiveBrain,
		invalidateConfig,
		analyticsEnabled,
		openIndex,
		webBaseUrl,
		platformFiles,
		githubFor,
		drive,
		orgChecksStatus
	} = deps;
	// `people`: whether this deployment has anyone to share with, invite, or count.
	// The nav offers Sharing, Members, Analytics and brain management only when it
	// does, since their tools are not registered otherwise (NavCaps in app/core/nav.ts).
	// The handle of the caller's active brain within `list`, which is what payloads
	// report. The pointer itself holds a `brain_id`.
	const activeHandle = (list: AccessibleBrain[]): string | undefined =>
		list.find((b) => isActiveBrain(b, activeBrainId()))?.id;

	const features = {
		analytics: analyticsEnabled,
		people: multiUser,
		...(webBaseUrl ? { webBase: webBaseUrl } : {})
	};

	// The orgs the app's "add a brain" flow may target: the ones the caller can
	// actually adopt into (connect_brain is admin+). Sent with the brains list because
	// the widget cannot derive it. A brainless org has no brain row to derive it from,
	// and that is the only org where the answer matters.
	const manageableOrgs = async () =>
		(await listOrgs())
			.filter((o) => roleAtLeast(o.role, 'admin'))
			.map((o) => ({ orgId: o.org.org_id, orgLabel: orgLabel(o.org) }));

	// GitHub returns 422 when a repo with that name already exists on the org — used to
	// pick the next free `name-N` slug when creating a brain.
	const isAlreadyExists = (err: unknown): boolean =>
		typeof err === 'object' && err !== null && (err as { status?: number }).status === 422;
	// Slug a display name into a repo-safe base (lowercase, dashed).
	const slugName = (s: string): string =>
		s
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '');

	// ---------- switch_brain (action) ----------
	if (multiUser)
		server.registerTool(
			'switch_brain',
			{
				...toolAnnotations('Switch the active brain', 'additive'),
				description:
					"Make a brain the active one, so subsequent tool calls act on it by default. Accepts a name/handle (fuzzy-matched against your brains, e.g. 'acme', 'team wiki', or an owner/repo id). Use when the user wants to work in a different brain for a while; for a one-off, pass `brain` to a single tool instead.",
				inputSchema: z.object({
					brain: z.string().describe('Which brain to activate — a name/label or owner/repo id.')
				})
			},
			async ({ brain }) => {
				await getContext(); // ensure the caller is resolved/authorized
				const brains = await listBrains();
				if (brains.length === 0) return fail('You have no brains to switch between.');
				const m = matchBrain(brains, brain);
				if (!m.brain) {
					const names = (m.candidates ?? brains).map(brainLabelQualified);
					return fail(
						m.candidates
							? `"${brain}" matches multiple brains: ${names.join(', ')}. Be more specific.`
							: `No brain matching "${brain}". You have access to: ${names.join(', ')}.`
					);
				}
				await setActiveBrain(m.brain.brain_id);
				const rows = brainRows(brains, m.brain.id);
				const label = rows.find((r) => r.id === m.brain!.id)?.label ?? m.brain.id;
				return {
					content: [
						{ type: 'text' as const, text: `Switched to ${label}. Tools now act on it by default.` }
					],
					structuredContent: {
						view: 'brains',
						brains: rows,
						active: m.brain.id,
						switched: true,
						features
					} satisfies BrainsWire
				};
			}
		);

	// ---------- brains (the list, as data) ----------
	// Text for the model and structuredContent for the app's switcher, which calls it
	// on every open.
	//
	// Deliberately NOT a widget tool (no `_meta.ui`): see the header. The app still
	// calls it from inside the widget, where a plain tool result is exactly what the
	// switcher needs.
	server.registerTool(
		'brains',
		{
			...toolAnnotations('Your brains', 'read'),
			description:
				"The knowledge bases (brains) this user can access (personal, team, and client), each with the handle to pass as `brain`, the organization it belongs to and the user's role, and the active one marked. Returns the list as text; opens nothing in the chat. Call brains to answer 'what brains do I have?' or when YOU need the list before targeting one.",
			inputSchema: z.object({})
		},
		async () => {
			// Org-scope: works with zero brains (renders the empty "create your first
			// brain" state in the app), so it never resolves a BRAIN. It resolves the ORG
			// first so a first-touch user is provisioned their personal org, which is what
			// that empty state creates into. Errors are swallowed for single-tenant /
			// non-product connections.
			try {
				await orgContext();
			} catch (e) {
				// Single-tenant path, suspended, or not yet provisionable: just list.
				degraded('brains_org', e);
			}
			const brains = await listBrains();
			const active = activeHandle(brains);
			const rows = brainRows(brains, active);
			// Flag misconfigured brains so the list can offer "Set up" without the user
			// switching into each one. Only the ones they manage (others can't configure).
			await Promise.all(
				rows.map(async (r, i) => {
					if (!r.canManage) return;
					const s = await detectRowSetup(openIndex, getContext, brains[i]);
					r.needsConfig = s.needsConfig;
					r.configPrUrl = s.configPrUrl;
				})
			);
			const closed =
				(await listStewarded?.().catch((e) => degraded('stewarded_brains', e, []))) ?? [];
			return {
				content: [{ type: 'text' as const, text: rowsText(rows) + closedText(closed) }],
				structuredContent: {
					view: 'brains',
					brains: rows,
					active,
					features,
					// A failed lookup is left OUT, not sent as []. An empty list is a real
					// answer ("nowhere to add a brain") and suppresses the app's fallback,
					// which derives the orgs from the brains it can manage.
					orgs: await manageableOrgs().catch((e) => degraded('manageable_orgs', e, undefined))
				} satisfies BrainsWire
			};
		}
	);

	// The reply that sends the caller to connect their Drive. Nothing was done.
	const connectDriveReply = async (
		pending: { userId: string; orgId: string },
		o: { why?: string; nothing: string; again: string }
	) => {
		const url = await drive!.connectLink(pending);
		return {
			content: [
				{
					type: 'text' as const,
					text:
						`${o.why ? `${o.why} ` : ''}${o.nothing} Open this link, sign in to Isomorphic if asked, and allow access to Google Drive:\n\n${url}\n\n` +
						`Isomorphic can reach only the files it creates in that Drive. When you're back, ${o.again}.\n\n(The link works once, for you only, and expires in 1 hour.)`
				}
			]
		};
	};
	const connectForNewBrain = (ctx: OrgScope, why?: string) =>
		connectDriveReply(
			{ userId: ctx.actorUserId, orgId: ctx.org.org_id },
			{ why, nothing: 'No brain was created yet.', again: 'ask for the brain again' }
		);

	// ---------- create_brain (editor+) ----------
	// Stand up a NEW, empty brain (scaffolds a fresh repo), distinct from connect_brain,
	// which adopts an EXISTING repo. Org-scope: works even when the caller has no brain
	// yet (the "create your first brain" path). Any editor+ in the org can create one.
	if (multiUser)
		server.registerTool(
			'create_brain',
			{
				...toolAnnotations('Create a new brain', 'additive'),
				description:
					'Create a NEW, empty knowledge base ("brain") with a name the user chooses, and switch to it. Call create_brain whenever the user wants to START a new brain / knowledge base / wiki, including their very first one. This SCAFFOLDS a fresh brain; it does not adopt an existing repository. Any editor can create a brain. The new brain is PRIVATE to its creator until it is shared.',
				inputSchema: z.object({
					name: z
						.string()
						.describe('A name for the new brain, e.g. "Personal", "Project Atlas", "Team Wiki".'),
					// Needed for a person in several orgs, and the only way to name an org that
					// holds no brain yet, since every other handle is a brain.
					org: z
						.string()
						.optional()
						.describe(
							'Which organization to create it in, by name or GitHub owner. Defaults to the organization of the brain you are in.'
						),
					storage: z
						.enum(['isomorphic', 'github', 'google-drive'])
						.optional()
						.describe(
							'Where the brain’s files are kept. "isomorphic": held by Isomorphic itself. "github": a new private repository under the organization’s GitHub account. "google-drive": a new folder in the caller’s own Google Drive; the first time, the reply is a link to connect that Drive, and nothing is created until create_brain is called again afterwards. Leave unset for the deployment’s default.'
						)
				})
			},
			async ({ name, org, storage }) => {
				// Org-scope + role gate. Rejects single-tenant connections ("product
				// accounts only") and callers below `editor`.
				let ctx: OrgScope;
				try {
					ctx = await orgContext({ requires: 'editor', org });
				} catch (err) {
					return fail(err instanceof Error ? err.message : String(err));
				}
				const display = name.trim();
				if (!display) return fail('Please give the brain a name.');

				const chosen = chooseBrainStorage({
					requested: storage,
					platformOwned: ctx.storage.owner_org_id === null,
					canHold: !!platformFiles,
					canDrive: !!drive
				});
				if ('problem' in chosen) return fail(chosen.problem);

				// A Drive brain goes in a Drive the caller connected themselves. Without one,
				// the reply is the link that connects it, and nothing is created.
				let driveConn: StorageConnection | null = null;
				if (chosen.storage === 'google-drive') {
					driveConn = await driveConnectionFor(ctx.db, ctx.org.org_id, ctx.actorUserId);
					if (!driveConn) return connectForNewBrain(ctx);
				}

				const owner = ctx.storage.account;
				const base = slugName(display) || 'brain';
				// On a name collision try the next `base-N` slug. repo_name is the immutable
				// slug; `display` is the name.
				let repo = base;
				let created: { owner: string; name: string };
				let connectionId = ctx.storage.connection_id;
				let storageRoot: string | undefined;
				for (let attempt = 1; ; attempt++) {
					// A name a brain already holds is taken even when GitHub has no such
					// repository: creating it would hand this caller that brain.
					if (attempt < 25 && (await brainNameTaken(ctx.db, owner, repo))) {
						repo = `${base}-${attempt + 1}`;
						continue;
					}
					if (driveConn) {
						// No repository: a new folder in the connected Drive, under one
						// "Isomorphic" folder. The owner and name stay on the row as its locator.
						try {
							const api = drive!.api(driveConn.connection_id);
							storageRoot = await createBrainFolder(api, display);
							await scaffoldInto(
								drive!.store(brainIdFor(owner, repo), api, storageRoot),
								{ owner, repo },
								ctx.author
							);
						} catch (err) {
							if (err instanceof DriveReconnectError) {
								return connectForNewBrain(ctx, err.message);
							}
							return fail(
								`Couldn't create the brain in Google Drive: ${err instanceof Error ? err.message : String(err)}`
							);
						}
						connectionId = driveConn.connection_id;
						created = { owner, name: repo };
						break;
					}
					if (chosen.storage === 'isomorphic') {
						// No repository: the files go in the brain's own object, named by the
						// id the brain is about to get. The owner and name stay on the row as
						// its locator and as where a later move to GitHub would put it.
						const files = platformFiles!(brainIdFor(owner, repo));
						const locator = { owner, repo };
						try {
							const held = await files.listTree(locator, await files.getRevision(locator), {
								extension: '*'
							});
							// Files with no brain row: an earlier attempt's. Leave them be.
							if (held.length > 0 && attempt < 25) {
								repo = `${base}-${attempt + 1}`;
								continue;
							}
							await scaffoldInto(files, locator, ctx.author);
						} catch (err) {
							return fail(
								`Couldn't create the brain: ${err instanceof Error ? err.message : String(err)}`
							);
						}
						await platformFilesConnectionStatement(ctx.db).run();
						connectionId = PLATFORM_FILES_CONNECTION_ID;
						created = { owner, name: repo };
						break;
					}
					try {
						created = await createAndScaffoldBrain(githubClient(ctx), {
							org: owner,
							name: repo,
							description: `${display} — Isomorphic brain`
						});
						break;
					} catch (err) {
						if (isAlreadyExists(err) && attempt < 25) {
							repo = `${base}-${attempt + 1}`;
							continue;
						}
						return fail(
							`Couldn't create the brain repo under ${owner}: ${err instanceof Error ? err.message : String(err)}`
						);
					}
				}

				// PRIVATE BY DEFAULT. A brain you just made is yours until you share it; in a
				// shared org, an org-visible default would publish everyone's drafts to the
				// whole team the moment they were created. The creator gets an explicit
				// admin grant in the same breath: on a private brain a grant is the only way
				// in, for org admins as well.
				const newBrainId = brainIdFor(created.owner, created.name);
				// An earlier brain under this id may have left index rows (see brain-forget.ts).
				await openIndex(newBrainId).reset();
				const inserted = await createBrain(ctx.db, {
					brain_id: newBrainId,
					org_id: ctx.org.org_id,
					repo_owner: created.owner,
					repo_name: created.name,
					name: display,
					created_by: ctx.actorUserId,
					visibility: 'private',
					storage_connection_id: connectionId,
					storage_root: storageRoot
				});
				// Never grant on a row this call did not write: it is another brain's.
				if (!inserted) {
					return fail(
						`Another brain already holds ${created.owner}/${created.name}, so no brain was created. Try again with a different name.`
					);
				}
				if (ctx.actorUserId) {
					await setBrainGrant(ctx.db, {
						brain_id: newBrainId,
						user_id: ctx.actorUserId,
						role: 'admin',
						granted_by: ctx.actorUserId
					});
				}

				await setActiveBrain(newBrainId); // land the caller in the new brain
				const listed = await listBrains();
				const id =
					listed.find((b) => b.brain_id === newBrainId)?.id ?? `${created.owner}/${created.name}`;
				const rows = brainRows(listed, id);
				return {
					content: [
						{
							type: 'text' as const,
							text: `Created "${display}" and switched to it.${driveConn ? ` Its files are in the Google Drive of ${driveConn.account}, in the folder ${DRIVE_HOME_FOLDER}/${display}. Change its pages through Isomorphic: Google's own editor rewrites a page's markdown when it saves.` : ''} It's private to you: share it with share_brain, or make it visible to your whole organization.`
						}
					],
					structuredContent: {
						view: 'brains',
						brains: rows,
						active: id,
						switched: true,
						createdId: id
					} satisfies BrainsWire
				};
			}
		);

	// ---------- connect_brain (org admin) ----------
	// Put a brain in an organization. Three shapes, one question ("which brain goes in
	// which org"), one gate family (org admin):
	//   - no `repo`: list the repos the org's installation can reach that are not
	//     brains yet, the picker the app shows before adopting;
	//   - a repo that is not a brain yet: ADOPT it;
	//   - a brain the caller can see in ANOTHER org: MOVE it there. A move touches no
	//     storage (the brain keeps its binding, docs/design/storage-and-tenancy.md),
	//     so it previews until `confirm: true`.
	// The description says "move" in its own words, so a model hunting for a way to
	// move a brain finds this tool.
	if (multiUser)
		server.registerTool(
			'connect_brain',
			{
				...toolAnnotations(
					'Connect a brain to an organization: adopt a repo, or move a brain',
					'destructive'
				),
				description:
					"Put a brain in an organization you admin. Two uses. ADOPT: pass a GitHub repository that is not a brain yet (it must be under the org's GitHub owner and covered by the org's Isomorphic App installation); call with no `repo` to list the repos that can become brains. MOVE: pass an existing brain (by name or owner/repo) and the `org` to move it to; this changes which organization owns the brain, and so who reaches it through org membership, but never where it is stored, and grants, links and history come with it. A move is two calls: without `confirm: true` it changes nothing and returns a preview naming everyone whose access changes. Adding needs organization admin in the destination; moving also needs it in the brain's current organization. An adopted brain is PRIVATE to whoever connected it until it is shared.",
				inputSchema: z.object({
					repo: z
						.string()
						.optional()
						.describe(
							'The repo to adopt ("owner/name", or just "name" under the org’s GitHub owner), or an existing brain to move (its name or owner/repo). Omit to list the repos that can become brains.'
						),
					name: z
						.string()
						.optional()
						.describe(
							'What to call the brain in the switcher, e.g. "Editorial". Defaults to the repo name for an adopted repo; a moved brain keeps its name unless this is given.'
						),
					// An org handle rather than a brain in it, so an org holding no brains yet
					// (a freshly connected GitHub org waiting for its first repo) is reachable.
					org: z
						.string()
						.optional()
						.describe(
							'Which organization to put it in, by name or GitHub owner. Defaults to the organization of the brain you are in.'
						),
					confirm: z
						.boolean()
						.optional()
						.describe(
							'Required to actually MOVE an existing brain. Without it a move only returns the preview, and nothing is written. Not needed to adopt a repo.'
						)
				})
			},
			async ({ repo, org, name: displayName, confirm }) => {
				// ORG-scope: putting a brain in an organization gates on the org role and
				// resolves through orgContext. Gating on the brain role would let someone
				// merely shared a brain as admin add to, or take from, the whole org.
				let ctx: OrgScope;
				try {
					ctx = await orgContext({ requires: 'admin', org });
				} catch (err) {
					return fail(err instanceof Error ? err.message : String(err));
				}

				// An existing brain the caller can see, named EXACTLY (id, repo name, or its
				// name). Exact rather than matchBrain's substring fallback: a substring hit
				// would turn "adopt the repo called wiki" into "move client-wiki".
				if (repo !== undefined) {
					const q = repo.trim().toLowerCase();
					const hits = (await listBrains()).filter(
						(b) =>
							b.id.toLowerCase() === q ||
							`${b.repo_owner}/${b.repo_name}`.toLowerCase() === q ||
							b.repo_name.toLowerCase() === q ||
							brainLabel(b).toLowerCase() === q
					);
					if (hits.length > 1) {
						return fail(
							`"${repo}" names several brains: ${hits.map(brainLabelQualified).join(', ')}. Pass its owner/repo id.`
						);
					}
					if (hits.length === 1) {
						const target = hits[0];
						if (target.org_id === ctx.org.org_id) {
							return fail(
								`${brainLabel(target)} is already a brain in ${orgLabel(ctx.org)}. To rename it, use configure_brain.`
							);
						}
						return await moveInto(ctx, target, { confirm: !!confirm, name: displayName });
					}
				}

				// Everything below ADOPTS, which lists or reads repositories through the
				// org's connection: only the org that administers it may. A personal or
				// hosted org's connection is the platform's shared account, where every
				// other org's brains live, so adopting through it would let any admin claim
				// a repository some other org's brain left behind. (Moving a brain INTO a
				// hosted org, above, reads nothing through its connection.)
				if (!orgAdministersConnection(ctx.org, ctx.storage)) {
					return fail(
						`${orgLabel(ctx.org)} stores its brains on Isomorphic's hosted storage, which has no repositories of its own to adopt. Use create_brain to start a new brain here, move an existing brain in by naming it, or use create_org with github: true to connect your own GitHub organization.`
					);
				}
				const orgId = ctx.org.org_id;

				// No repo → list the connectable candidates (repos the org's installation can
				// reach that aren't brains yet). This is the picker for the connect flow.
				if (repo === undefined) {
					const brains = await listBrains();
					const taken = new Set(brains.map((b) => `${b.repo_owner}/${b.repo_name}`.toLowerCase()));
					const res = await githubClient(ctx).rest.apps.listReposAccessibleToInstallation({
						per_page: 100
					});
					const repos = (res.data.repositories ?? [])
						.map((r) => ({ owner: r.owner.login, repo: r.name, id: `${r.owner.login}/${r.name}` }))
						.filter((r) => !taken.has(r.id.toLowerCase()));
					const text = repos.length
						? `Connectable repos:\n${repos.map((r) => `- ${r.id}`).join('\n')}`
						: 'No unconnected repos in this org’s installation.';
					return { content: [{ type: 'text' as const, text }], structuredContent: { repos } };
				}

				const parts = repo.includes('/') ? repo.split('/') : [ctx.storage.account, repo];
				const owner = parts[0].trim();
				const name = (parts[1] ?? '').trim();
				if (!owner || !name) return fail(`"${repo}" is not a valid repository.`);

				// The org's installation must actually reach the repo, or we'd write a dead row.
				try {
					await githubClient(ctx).rest.repos.get({ owner, repo: name });
				} catch (e) {
					const status = (e as { status?: number })?.status;
					if (status === 404 || status === 403) {
						return fail(
							`The organization's Isomorphic App installation can't access ${owner}/${name}. Add the repo to the installation on GitHub (org Settings → GitHub Apps → Isomorphic → Configure), then try again.`
						);
					}
					throw e;
				}

				// A brain the caller cannot see. Moving it would need admin in the org that
				// holds it, which they evidently are not, so this stays a refusal.
				const existing = await getBrainByRepo(ctx.db, owner, name);
				if (existing) {
					return fail(
						existing.org_id === orgId
							? `${owner}/${name} is already a brain here.`
							: `${owner}/${name} is already connected to another organization.`
					);
				}
				// The same repository under another spelling, or a different one whose name
				// derives the same brain id: adopting it would grant on that other brain.
				if (await brainNameTaken(ctx.db, owner, name)) {
					return fail(`${owner}/${name} collides with a brain that already exists.`);
				}

				// PRIVATE BY DEFAULT, the same as create_brain. Not org-wide, though adopting
				// is an admin act on a repo the org owns: the adopted repo is often a private
				// GitHub repo, and widening on request costs a share_brain call while widening
				// silently is a disclosure. The adopter gets the same explicit admin grant the
				// creator does, which on a private brain is the only way in.
				const newBrainId = brainIdFor(owner, name);
				// An earlier brain under this id may have left index rows (see brain-forget.ts).
				await openIndex(newBrainId).reset();
				await createBrain(ctx.db, {
					brain_id: newBrainId,
					org_id: orgId,
					repo_owner: owner,
					repo_name: name,
					name: displayName?.trim() || null,
					created_by: ctx.actorUserId,
					visibility: 'private',
					storage_connection_id: ctx.storage.connection_id
				});
				if (ctx.actorUserId) {
					await setBrainGrant(ctx.db, {
						brain_id: newBrainId,
						user_id: ctx.actorUserId,
						role: 'admin',
						granted_by: ctx.actorUserId
					});
				}

				// Guard: an adopted repo whose content isn't under the default layout would
				// connect but show no pages. Detect it now so the app can offer to configure.
				// The store is built from the org's installation client rather than taken off
				// the context: org scope resolves no brain, so it carries no store of its own.
				const repoPath = `${owner}/${name}`;
				const needsConfig = await detectNeedsConfig(
					githubStore(githubClient(ctx)),
					{ owner, repo: name },
					DEFAULT_BRAIN_CONFIG
				).catch((e) => degraded('new_brain_setup', e, false));

				const listed = await listBrains();
				const rows = brainRows(listed, activeHandle(listed));
				// The new brain's handle, which the app switches to.
				const connectedId = listed.find((b) => b.brain_id === newBrainId)?.id ?? repoPath;
				// Visibility is said in the sentence, not left as one field in the brains
				// array: that field is the one a reader skims past, and the consequence of
				// missing it is who can read the repo.
				const visibilityNote =
					'It is private to you: share it with share_brain, or make it visible to your whole organization.';
				const text = needsConfig
					? `Connected ${repoPath}, but its content isn't under the default layout, so no pages show yet. Open it and choose Auto-configure (or run configure_brain) to index it. ${visibilityNote}`
					: `Connected ${repoPath} as a brain. ${visibilityNote}`;
				return {
					content: [{ type: 'text' as const, text }],
					structuredContent: {
						view: 'brains',
						brains: rows,
						active: activeHandle(listed),
						connectedId,
						needsConfig
					} satisfies BrainsWire
				};
			}
		);

	// connect_brain's MOVE: an existing brain into `dest`, which the caller already
	// holds admin in (orgContext checked it). Taking a brain out of its current org is
	// that org's admin's call, like disconnect_brain, so it needs admin there too.
	// The caller keeps access afterwards: their grant moves with the brain, and an
	// org-visible brain admits them as a member of the destination.
	async function moveInto(
		dest: OrgScope,
		target: AccessibleBrain,
		opts: { confirm: boolean; name?: string }
	) {
		const label = brainLabel(target);
		if (!target.org_role || !roleAtLeast(target.org_role, 'admin')) {
			return fail(`You need organization admin access to move ${label} out of its organization.`);
		}
		const newName = opts.name?.trim() || undefined;
		const source = await getOrgById(dest.db, target.org_id);
		if (!source) return fail('The brain’s current organization could not be found.');
		const from = orgLabel(source);
		const to = orgLabel(dest.org);

		// The connection the brain is read through, which a move does not change.
		const conn = await getConnection(dest.db, target.storage_connection_id);
		const storageAccount =
			conn && conn.owner_org_id === null
				? 'Isomorphic hosted storage'
				: `${target.storage_account} on GitHub`;

		if (!opts.confirm) {
			const changes = planBrainMove({
				visibility: target.visibility,
				readOnly: !!target.read_only,
				people: await loadMovePeople(dest.db, {
					brainId: target.brain_id,
					fromOrgId: target.org_id,
					toOrgId: dest.org.org_id
				})
			});
			const text = describeMove({
				brain: newName ?? label,
				from,
				to,
				storageAccount,
				changes,
				pendingInvites: await countPendingBrainInvites(dest.db, target.brain_id)
			});
			return {
				content: [{ type: 'text' as const, text }],
				structuredContent: { moved: false, from, to, changes }
			};
		}

		await moveBrain(dest.db, { brainId: target.brain_id, toOrgId: dest.org.org_id });
		if (newName) await setBrainName(dest.db, target.brain_id, newName);
		const listed = await listBrains();
		const rows = brainRows(listed, activeHandle(listed));
		return {
			content: [
				{
					type: 'text' as const,
					text: `Moved ${newName ?? label} from ${from} to ${to}. It is still stored in ${storageAccount}.`
				}
			],
			structuredContent: {
				view: 'brains',
				brains: rows,
				active: activeHandle(listed),
				moved: true,
				from,
				to
			} satisfies BrainsWire
		};
	}

	// ---------- configure_brain (brain admin) ----------
	// A brain's own settings: its NAME, and the .isomorphic.json that says where its
	// content lives. Both are brain-scope and gated at brain admin, which is why rename
	// lives here rather than beside the org-scope move in connect_brain. A call with
	// only `name` renames and never touches the repository.
	//
	// The config half is the fix for the "connected but no pages" case: defaults to
	// contentRoots ["."] (whole repo), which also means new folders are picked up
	// automatically as the repo grows.
	server.registerTool(
		'configure_brain',
		{
			...toolAnnotations(
				'Configure a brain: rename it, set its layout or move its storage',
				'destructive'
			),
			description:
				"A brain's own settings. Use follow_ups for custom reminder fields on existing pages. Use ownership to declare which subjects this brain owns or watches. RENAME: pass `name` alone to change what the brain is called; nothing in its repository changes. STORAGE: pass `storage: \"isomorphic\"` to move a brain out of its GitHub repository into storage Isomorphic holds itself, or `storage: \"github\"` to move such a brain back into a GitHub repository; the reply is a preview until `confirm: true`, a large brain takes several calls with the same arguments, and it also needs admin in the brain's organization. CONTENT LAYOUT: set up an adopted repo so its pages appear, by writing a .isomorphic.json describing where its content lives; use when a connected brain shows no pages because its markdown isn't under the default 'wiki/' layout. Defaults to indexing the whole repo. If the repo already has a .isomorphic.json, this refuses and shows the current one; pass `overwrite: true` to replace it deliberately. ORGANIZATION CHECKS: pass `org_checks: true` alone to have the brain take part in the checks its organization runs across its brains on a schedule, or `false` to leave them; only that setting in .isomorphic.json changes. Needs admin on the brain. configure_brain never moves a brain between organizations.",
			inputSchema: z.object({
				brain: z
					.string()
					.optional()
					.describe('Which brain to configure. Defaults to the active brain.'),
				name: z
					.string()
					.optional()
					.describe('A new display name for the brain, e.g. "Wholesale Desk".'),
				content_roots: z
					.array(z.string())
					.optional()
					.describe('Folders that hold content, e.g. ["docs/"]. Default ["."] = the whole repo.'),
				overwrite: z
					.boolean()
					.optional()
					.describe(
						'Replace an existing .isomorphic.json. Without this, a repo that already has one is left alone and its current config is shown.'
					),
				storage: z
					.enum(['isomorphic', 'github', 'google-drive'])
					.optional()
					.describe(
						'Move the brain’s files to this storage, from whichever one holds them now. "isomorphic": held by Isomorphic itself. "github": a GitHub repository under the organization’s account. "google-drive": a new folder in the caller’s own Google Drive; if that Drive is not connected yet, the reply is a link that connects it.'
					),
				confirm: z
					.boolean()
					.optional()
					.describe('With `storage`: carry out the move. Without it the reply only describes it.'),
				follow_ups: z
					.object({ fields: followUpFields.optional() })
					.strict()
					.optional()
					.describe(
						'Use {} to inspect or {fields:[{date:"callback_on",action:"call_plan"}]} to replace custom reminder mappings. Action is optional. Use {fields:[]} to clear. Standard deadlines still work. Call separately.'
					),
				ownership: ownershipPatch
					.optional()
					.describe(
						'Declare subjects this brain owns with an existing page path, or a folder path ending in a slash to cover every page under it, or watches by name. When a page here disagrees with one in another brain, validate says which side owns the subject. Use a separate call. Each supplied list replaces that list. Pass [] to clear it or {} to inspect both. Does not grant access or enable checks.'
					),
				org_checks: z
					.boolean()
					.optional()
					.describe(
						'Whether this brain takes part in its organization’s scheduled checks. When it does, its pages are compared by a model with the pages of the organization’s other brains that take part, and a conflict is shown only to people who can open both pages. Off unless set. Pass it in a call of its own.'
					),
				// Retired: the review passes have their own tool. Still accepted so a call from an
				// older conversation gets a pointer, instead of being stripped by the schema and
				// read as a layout write with no arguments.
				baseline_scan: z.boolean().optional().describe('No longer used. Leave unset.'),
				consolidate: z.boolean().optional().describe('No longer used. Leave unset.')
			})
		},
		async ({
			brain,
			name,
			content_roots,
			overwrite,
			storage,
			confirm,
			follow_ups,
			ownership,
			org_checks,
			baseline_scan,
			consolidate
		}) => {
			// Where an org's brains are stored is the org's decision as well as the brain's.
			const ctx = await getContext({
				requires: 'admin',
				requiresOrg: storage === undefined ? undefined : 'admin',
				brain
			});

			if (ownership !== undefined || follow_ups !== undefined) {
				if (
					[
						name,
						content_roots,
						overwrite,
						storage,
						confirm,
						org_checks,
						baseline_scan,
						consolidate
					].some((x) => x !== undefined) ||
					(ownership && follow_ups)
				)
					return fail('Set ownership or follow_ups in a call of its own. Nothing was changed.');
				const { store, locator, config } = ctx;
				const base = await store.getRevision(locator, config.defaultBranch);
				const file = await store.readFile(locator, CONFIG_PATH, base.id);
				let raw;
				try {
					raw = file ? JSON.parse(file.content) : {};
				} catch {
					return fail('Repair .isomorphic.json before editing settings.');
				}
				if (
					!raw ||
					typeof raw !== 'object' ||
					Array.isArray(raw) ||
					(raw.charter !== undefined &&
						(!raw.charter || typeof raw.charter !== 'object' || Array.isArray(raw.charter)))
				)
					return fail(
						'Expected a configuration object with an optional charter object. Nothing was changed.'
					);
				const setting = follow_ups ? 'follow_ups' : 'ownership';
				const label = follow_ups ? 'follow-up fields' : 'ownership';
				let updated;
				let next;
				if (follow_ups) {
					if (
						raw.review !== undefined &&
						(!raw.review || typeof raw.review !== 'object' || Array.isArray(raw.review))
					)
						return fail('Repair review in .isomorphic.json before editing follow-ups.');
					const fields = follow_ups.fields ?? raw.review?.followUps;
					const parsed = parseFollowUps(fields, config.indexedFields);
					if ('problem' in parsed) return fail(parsed.problem);
					next = parsed;
					if (
						!follow_ups.fields ||
						JSON.stringify(parsed.fields) === JSON.stringify(raw.review?.followUps ?? [])
					)
						return ok('Current follow-up fields. ' + JSON.stringify(parsed), {
							follow_ups: parsed,
							changed: false
						});
					updated = { ...raw, review: { ...raw.review, followUps: parsed.fields } };
				} else {
					const charter = { ...raw.charter, ...ownership };
					next = parseOwnership(charter, { paths: parsePaths(raw) });
					if ('problem' in next) return fail(next.problem);
					const summary = JSON.stringify(next);
					if (JSON.stringify(raw.charter ?? {}) === JSON.stringify(charter))
						return ok('Current ownership. ' + summary, { ownership: next, changed: false });
					if (ownership?.owns?.length) {
						const pages = new Set((await store.listTree(locator, base)).map((e) => e.path));
						const missing = ownership.owns.find((o) =>
							isFolderSource(o.path)
								? ![...pages].some((p) => p.startsWith(o.path))
								: !pages.has(o.path)
						);
						if (missing)
							return fail('No such source page or folder in this brain: ' + missing.path);
					}
					updated = { ...raw, charter };
				}
				const title = follow_ups ? 'Update follow-up fields' : 'Update subject ownership';
				const open = await store.findOpenConfigPr(locator);
				if (open) return fail('Review the pending config change first: ' + open);
				const outcome = await store.commitOrPR(locator, {
					...commitOpts(config, ctx.author),
					base,
					message: title,
					branchPrefix: 'isomorphic/configure',
					prTitle: title,
					prBody: title + ' in .isomorphic.json.',
					writes: [{ path: CONFIG_PATH, content: JSON.stringify(updated, null, 2) + '\n' }]
				});
				if (outcome.prUrl && !outcome.merged)
					return ok('Proposed ' + label + '. Effective after merge: ' + outcome.prUrl, {
						prUrl: outcome.prUrl,
						changed: false,
						proposed: next
					});
				invalidateConfig(locator.owner, locator.repo);
				return ok('Updated ' + label + '. ' + JSON.stringify(next), {
					[setting]: next,
					changed: true
				});
			}
			if (storage !== undefined) {
				if (
					name !== undefined ||
					content_roots !== undefined ||
					overwrite !== undefined ||
					org_checks !== undefined
				) {
					return fail('Move a brain’s storage in a call of its own. Nothing was changed.');
				}
				const target = (await listBrains()).find((b) => b.brain_id === ctx.brainId);
				if (!target) return fail('That brain could not be resolved.');
				const label = brainLabel(target);
				const repository = `${target.repo_owner}/${target.repo_name}`;
				const from = storageOf(target);
				const refuse = (destination: StoreCapabilities | undefined) =>
					moveProblem({
						from,
						to: storage,
						destination,
						writeMode: ctx.config.writeMode,
						label
					});

				// The destination: where the files would be, how it is made ready, and what a
				// failure there should reply with. Everything after this is the same for every
				// pair of storages.
				let plan: {
					// "the current files are copied into ..."
					into: string;
					note?: string;
					history: boolean;
					target: MoveTarget;
					recover?: (err: unknown) => ReturnType<typeof connectDriveReply> | undefined;
				};
				if (storage === 'isomorphic') {
					// A single-user deployment's binding follows its config, so nothing can move.
					const destination = multiUser ? platformFiles?.(ctx.brainId) : undefined;
					const problem = refuse(destination?.capabilities);
					if (problem || !destination) return fail(problem ?? 'Nothing was changed.');
					plan = {
						into: 'storage Isomorphic holds itself',
						history: destination.capabilities.history,
						target: {
							key: 'isomorphic',
							open: async () => ({
								end: { store: destination, locator: ctx.locator },
								binding: platformFilesBinding(ctx.db, ctx.brainId)
							})
						}
					};
				} else if (storage === 'github') {
					const problem = refuse(GITHUB_CAPABILITIES);
					if (problem) return fail(problem);
					// The connection that reaches the account the brain's repository is under.
					const conn = multiUser
						? await githubConnectionForAccount(ctx.db, target.repo_owner)
						: null;
					if (!conn || !githubFor) {
						return fail(
							`No GitHub connection on this deployment reaches ${target.repo_owner}, so ${label} cannot move there. Nothing was changed.`
						);
					}
					plan = {
						into: `the GitHub repository ${repository}`,
						note: 'If the repository does not exist it is created, private. Files in the repository that the brain does not have are removed from it, as new commits on top of its history.',
						history: GITHUB_CAPABILITIES.history,
						target: {
							key: conn.connection_id,
							open: async (token, brain) => {
								const octokit = await githubFor(conn);
								// Only the first step asks: a later one finds the repository this
								// move made.
								if (token === null) {
									const { created } = await ensureRepository(octokit, {
										owner: target.repo_owner,
										name: target.repo_name,
										description: `${label} — Isomorphic brain`
									});
									// A brain that never lived in a repository has none of its own,
									// so one that exists under its name is somebody else's, and the
									// copy would remove its files.
									if (!created && !brain.leftRepository) {
										throw new MoveRefused(
											`A repository named ${repository} already exists and ${label} did not come from it, so nothing was written there. Rename or remove that repository and try again.`
										);
									}
								}
								return {
									end: { store: githubStore(octokit), locator: ctx.locator },
									binding: [bindingStatement(ctx.db, ctx.brainId, conn.connection_id)],
									token: 'ready'
								};
							}
						}
					};
				} else {
					const reach =
						multiUser && drive && ctx.orgId && ctx.actorUserId
							? { drive, pending: { userId: ctx.actorUserId, orgId: ctx.orgId } }
							: undefined;
					const problem = refuse(reach && DRIVE_CAPABILITIES);
					if (problem || !reach) return fail(problem ?? 'Nothing was changed.');
					const connect = (why?: string) =>
						connectDriveReply(reach.pending, {
							why,
							nothing: `${label} has not moved.`,
							again: 'ask for the move again'
						});
					// A Drive brain goes in a Drive the caller connected themselves.
					const conn = await driveConnectionFor(ctx.db, reach.pending.orgId, reach.pending.userId);
					if (!conn) return connect();
					const api = reach.drive.api(conn.connection_id);
					plan = {
						into: `a new folder in your own Google Drive (${conn.account}), ${DRIVE_HOME_FOLDER}/${label}`,
						note: 'Everyone the brain is shared with keeps reaching it through Isomorphic, for as long as that Drive stays connected.',
						history: DRIVE_CAPABILITIES.history,
						target: {
							key: conn.connection_id,
							open: async (token) => {
								const folderId = token ?? (await createBrainFolder(api, label));
								return {
									end: {
										store: reach.drive.store(ctx.brainId, api, folderId),
										locator: ctx.locator
									},
									binding: [bindingStatement(ctx.db, ctx.brainId, conn.connection_id, folderId)],
									token: folderId
								};
							}
						},
						recover: (err) =>
							err instanceof DriveReconnectError ? connect(err.message) : undefined
					};
				}

				// What stays behind, by where the brain is now.
				const left = {
					github: `The GitHub repository ${repository} is left exactly as it is, with its history, and is no longer read or written: anything pushed to it afterwards will not appear in the brain.`,
					isomorphic: 'The files Isomorphic holds are left as they are and no longer used.',
					'google-drive':
						'The folder in Google Drive is left as it is and no longer used: a file changed there afterwards will not appear in the brain.'
				}[from];
				if (!confirm) {
					const unlisted = plan.history
						? ''
						: ' That storage keeps no history of changes, so the brain’s activity will have nothing to list.';
					return {
						content: [
							{
								type: 'text' as const,
								text: `Nothing has changed yet. This would copy the current files of ${label} into ${plan.into}, and serve the brain from there once the copy is complete. Its pages, links, sharing and address stay the same.${plan.note ? ` ${plan.note}` : ''}${unlisted} ${left} The brain's activity before the move is not carried over. configure_brain with storage: "${from}" moves it back. Call configure_brain again with confirm: true to go ahead.`
							}
						]
					};
				}
				let step: CopyStep;
				try {
					step = await relocateBrain(
						ctx.db,
						{ brainId: ctx.brainId, orgId: ctx.orgId, actorUserId: ctx.actorUserId },
						{ store: ctx.store, locator: ctx.locator },
						plan.target,
						{
							branch: ctx.config.defaultBranch,
							author: ctx.author,
							fromRepository: from === 'github'
						}
					);
				} catch (err) {
					if (err instanceof MoveRefused) return fail(err.message);
					const reply = await plan.recover?.(err);
					if (reply) return reply;
					throw err;
				}
				const moved = `its ${step.total} files are in ${plan.into}, and the brain is served from there. ${left}`;

				if (!step.done) {
					return {
						content: [
							{
								type: 'text' as const,
								text: `${step.restarted ? 'The brain changed while it was being copied, so the copy began again. ' : ''}Copied ${step.copied} of ${step.total} files. ${label} is still served from where it was. Call configure_brain again with the same arguments to continue.`
							}
						],
						structuredContent: { moved: false, copied: step.copied, total: step.total }
					};
				}
				// Version tags and the revision are the new store's from here on.
				invalidateConfig(ctx.locator.owner, ctx.locator.repo);
				await ctx.index.reset();
				return {
					content: [{ type: 'text' as const, text: `Moved ${label}: ${moved}` }],
					structuredContent: { moved: true, copied: step.copied, total: step.total }
				};
			}

			if (baseline_scan || consolidate) {
				return fail(
					`Review passes moved out of configure_brain: call review_brain with check "${baseline_scan ? 'sensitive-data' : 'contradictions'}". Nothing was changed.`
				);
			}

			if (org_checks !== undefined) {
				if (name !== undefined || content_roots !== undefined || overwrite !== undefined) {
					return fail('Set org_checks in a call of its own. Nothing was changed.');
				}
				const file = await ctx.store.readFile(ctx.locator, CONFIG_PATH);
				const next = withOrgChecks(file?.content ?? null, org_checks);
				if ('problem' in next) return fail(`This brain’s ${next.problem}`);
				const state = org_checks
					? 'takes part in its organization’s scheduled checks'
					: 'is left out of its organization’s scheduled checks';
				// Whether the checks run for this brain's organization, or nothing when that
				// cannot be said: the setting was still written.
				const status = async (): Promise<{ text: string; org?: OrgChecksStatus }> => {
					if (!org_checks || !orgChecksStatus || !ctx.orgId) return { text: '' };
					try {
						const org = await getOrgById(ctx.db, ctx.orgId);
						if (!org) return { text: '' };
						const s: OrgChecksStatus = {
							orgLabel: orgLabel(org),
							...(await orgChecksStatus(ctx.orgId, { brainId: ctx.brainId, on: true }))
						};
						return { text: ` ${orgChecksStatusText(s)}`, org: s };
					} catch (e) {
						return degraded('org_checks_status', e, { text: '' });
					}
				};
				if ('unchanged' in next) {
					const s = await status();
					return {
						content: [{ type: 'text' as const, text: `This brain already ${state}.${s.text}` }],
						structuredContent: {
							orgChecks: org_checks,
							changed: false,
							...(s.org ? { organization: s.org } : {})
						}
					};
				}
				const open = await ctx.store.findOpenConfigPr(ctx.locator);
				if (open) {
					return fail(
						`A change to this brain’s ${CONFIG_PATH} is already proposed, so nothing was written. Review and merge it first: ${open}`
					);
				}
				const outcome = await ctx.store.commitOrPR(ctx.locator, {
					writeMode: ctx.config.writeMode,
					defaultBranch: ctx.config.defaultBranch,
					author: ctx.author,
					autoMerge: ctx.config.autoMerge,
					mergeMethod: ctx.config.mergeMethod,
					message: `${org_checks ? 'Take part in' : 'Leave'} organization checks (${CONFIG_PATH})`,
					writes: [{ path: CONFIG_PATH, content: next.content }],
					base: await ctx.store.getRevision(ctx.locator, ctx.config.defaultBranch),
					branchPrefix: 'isomorphic/configure',
					prTitle: `${org_checks ? 'Take part in' : 'Leave'} organization checks`,
					prBody: `Sets charter.orgChecks to ${org_checks} in ${CONFIG_PATH}.`
				});
				if (outcome.prUrl && !outcome.merged) {
					return {
						content: [
							{
								type: 'text' as const,
								text: `This brain’s default branch is protected, so the change is proposed as a PR and takes effect when it merges: ${outcome.prUrl}`
							}
						],
						structuredContent: { prUrl: outcome.prUrl }
					};
				}
				invalidateConfig(ctx.locator.owner, ctx.locator.repo);
				const s = await status();
				const more = org_checks
					? ` Its pages are compared with those of the organization’s other brains that take part, and validate lists a conflict only for people who can open both pages.${s.text || ' Nothing runs until a second brain takes part and the organization has the contradictions check.'}`
					: '';
				return {
					content: [{ type: 'text' as const, text: `This brain now ${state}.${more}` }],
					structuredContent: {
						orgChecks: org_checks,
						changed: true,
						...(s.org ? { organization: s.org } : {})
					}
				};
			}

			let renamed = '';
			if (name !== undefined) {
				const newName = name.trim();
				if (!newName) return fail('A brain’s name cannot be empty.');
				const target = (await listBrains()).find((b) => b.brain_id === ctx.brainId);
				if (!target) return fail('That brain could not be resolved.');
				await setBrainName(ctx.db, target.brain_id, newName);
				renamed = `Renamed ${brainLabel(target)} to "${newName}".`;
				// A rename alone is the whole call: the layout is only written when asked for.
				if (content_roots === undefined && overwrite === undefined) {
					const listed = await listBrains();
					const rows = brainRows(listed, activeHandle(listed));
					return {
						content: [{ type: 'text' as const, text: renamed }],
						structuredContent: {
							view: 'brains',
							brains: rows,
							active: activeHandle(listed)
						} satisfies BrainsWire
					};
				}
			}

			// A config that exists is a decision somebody made. This call is the one the
			// "needs setup" flag recommends, so without the guard a wrong flag would
			// replace it with a whole-repo index. Show what is there and require the
			// replacement to be asked for by name.
			const current = await ctx.store.readFile(ctx.locator, CONFIG_PATH);
			if (current && !overwrite) {
				return fail(
					`${renamed ? `${renamed} ` : ''}This brain already has a ${CONFIG_PATH}, so nothing was written. Its current contents:\n\n${current.content.trim()}\n\nPass overwrite: true to replace it.`
				);
			}

			// Don't open a second PR if a configure PR is already pending (protected repo).
			const pending = await ctx.store.findOpenConfigPr(ctx.locator);
			if (pending) {
				return {
					content: [
						{
							type: 'text' as const,
							text: `Setup is already proposed for this brain — review and merge it: ${pending}`
						}
					],
					structuredContent: { prUrl: pending }
				};
			}

			const roots = content_roots?.length ? content_roots : ['.'];
			const body =
				JSON.stringify({ paths: Object.fromEntries(roots.map((r) => [r, 'content'])) }, null, 2) +
				'\n';
			const rev = await ctx.store.getRevision(ctx.locator, ctx.config.defaultBranch);
			const outcome = await ctx.store.commitOrPR(ctx.locator, {
				writeMode: ctx.config.writeMode,
				defaultBranch: ctx.config.defaultBranch,
				author: ctx.author,
				autoMerge: ctx.config.autoMerge,
				mergeMethod: ctx.config.mergeMethod,
				message: 'Configure Isomorphic brain (.isomorphic.json)',
				writes: [{ path: CONFIG_PATH, content: body }],
				base: rev,
				branchPrefix: 'isomorphic/configure',
				prTitle: 'Configure Isomorphic brain',
				prBody: 'Adds .isomorphic.json so Isomorphic indexes this repo’s content.'
			});

			// If the change didn't land on the default branch yet (PR mode), the config
			// isn't live — don't disturb the cache/index; it takes effect on merge.
			if (outcome.prUrl && !outcome.merged) {
				return {
					content: [
						{
							type: 'text' as const,
							text: `This brain’s default branch is protected, so setup is proposed as a PR — review and merge it and the pages appear automatically: ${outcome.prUrl}`
						}
					],
					structuredContent: { prUrl: outcome.prUrl }
				};
			}

			// Live now → drop the cached (default) config and rebuild the index against the
			// new roots (a config change needs a FULL rebuild — content blobs are unchanged,
			// so an incremental reindex wouldn't pick up the newly in-scope pages).
			invalidateConfig(ctx.locator.owner, ctx.locator.repo);
			await ctx.index.reset();
			return {
				content: [
					{
						type: 'text' as const,
						text: `${renamed ? `${renamed} ` : ''}Configured — now indexing ${roots.join(', ')}. The brain’s pages will appear.`
					}
				],
				structuredContent: { configured: true }
			};
		}
	);

	// ---------- disconnect_brain (admin+) ----------
	if (multiUser)
		server.registerTool(
			'disconnect_brain',
			{
				...toolAnnotations('Disconnect a brain', 'destructive'),
				description:
					'Remove a brain from its organization: it stops appearing in the switcher, and nobody reaches it through Isomorphic any more. Isomorphic deletes its own copy of the brain (the page index, review findings and policy records); the repository itself is untouched. If it was the active brain, another of your brains becomes active. Organization admin only; you can’t remove an org’s only brain.',
				inputSchema: z.object({
					brain: z.string().describe('Which brain to disconnect (name/handle or owner/repo id).')
				})
			},
			async ({ brain }) => {
				const ctx = await getContext();
				const all = await listBrains();
				const m = matchBrain(all, brain);
				if (!m.brain) {
					const names = (m.candidates ?? all).map(brainLabelQualified);
					return fail(
						m.candidates
							? `"${brain}" matches multiple brains: ${names.join(', ')}. Be more specific.`
							: `No brain matching "${brain}".`
					);
				}
				const target = m.brain;
				// ORG-scope, like connect_brain: removing a brain from the org is an org
				// admin's call, not something brain-admin-by-share confers.
				if (!target.org_role || !roleAtLeast(target.org_role, 'admin')) {
					return fail(`You need organization admin access to disconnect ${brainLabel(target)}.`);
				}
				if (all.filter((b) => b.org_id === target.org_id).length <= 1) {
					return fail(`Can’t disconnect the organization’s only brain.`);
				}
				// Its files are in no repository, so disconnecting would leave them where
				// nothing can reach them.
				if (platformHoldsFiles(target)) {
					return fail(
						`${brainLabel(target)} is held by Isomorphic itself, with no repository behind it, so disconnecting it would strand its files. Move it to GitHub first with configure_brain (storage: "github").`
					);
				}
				// The brain, its grants and every derived row in one batch. A row left behind
				// would re-attach if the same repo is adopted again, since the id is derived
				// from the repo name.
				// The index first, while the brain still exists: it may sit in its own
				// database, outside the batch below, and an index without a brain is the
				// residue to avoid. If the batch then fails, the brain rebuilds its index.
				await openIndex(target.brain_id).reset();
				await forgetBrain(ctx.db, target.brain_id);
				// If we removed the active brain, fall the active pointer back to a survivor,
				// and report THAT as active. Reporting ctx.activeBrain here named the brain
				// just deleted, so the refreshed list marked no row active.
				const active = activeAfterDisconnect(
					ctx.activeBrain.id,
					target.id,
					all.map((b) => b.id)
				);
				const survivor = all.find((b) => b.id === active);
				if (active !== ctx.activeBrain.id && survivor) await setActiveBrain(survivor.brain_id);
				const rows = brainRows(await listBrains(), active);
				return {
					content: [{ type: 'text' as const, text: `Disconnected ${brainLabel(target)}.` }],
					structuredContent: { view: 'brains', brains: rows, active } satisfies BrainsWire
				};
			}
		);
}
