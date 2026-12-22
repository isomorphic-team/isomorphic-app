// Brain MCP App tools: the in-client UI surface (MCP Apps / SEP-1865).
//
// Design principle: viewers experience the brain almost entirely INSIDE the
// MCP client. The Worker serves one self-contained ui:// HTML resource (the
// viewer/editor app, codegen'd from app/ into app-bundle.generated.ts), and
// these tools link to it via _meta.ui.resourceUri. UI-capable hosts
// (claude.ai, Claude Desktop) render the app in a sandboxed iframe and feed
// it the tool result; the app then navigates by calling the ordinary read
// tools back through the host, riding the same OAuth token. The same bundle is
// also served as a web page at /b/ (src/lib/web-app.ts), where it calls the same
// tools with a session cookie instead.
//
// Non-UI hosts (Claude Code terminal, Inspector) degrade gracefully: every
// tool also returns a plain text block, so the same call still works as chat.
//
// Write policy matches the librarian exactly (shared predicates): source paths
// are immutable, the changelog is tool-maintained.
// These tools are read-only; the
// in-client editor opens via edit_page and saves through the librarian's
// write_page, passing the blob sha from edit_page for optimistic concurrency.

import { webUrlFor } from '../lib/web-app.ts';
import { ResourceTemplate } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import {
	registerAppResource,
	registerAppTool,
	RESOURCE_MIME_TYPE
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { activityText } from '../lib/change-record.ts';
import { logPathOf } from '../lib/brain-policy.ts';
import { BRAIN_APP_HTML } from '../lib/app-bundle.generated.ts';
import { MAX_SCAN_PAGES, type BrainLocator, type BrainStore } from '../lib/brain-repo.ts';
import { detectNeedsConfig, type BrainIndex } from '../lib/brain-index.ts';
import { tryRenderViews, stripSnapshots } from '../lib/views.ts';
import { browseSummary, treeFitsInline } from '../lib/browse.ts';
import type { BrainContext } from './brain-context.ts';
import { reachableBrains, type LibrarianDeps } from './brain-reach.ts';
import {
	type BrainConfig,
	isContentPath,
	isSourcePath,
	isToolMaintained,
	listNonPagePaths,
	pathPolicyOf
} from '../lib/brain-config.ts';
import { roleAtLeast, type TenantOpts } from '../lib/orgs.ts';
import { groupDetections, reviewSummary } from '../lib/policy-guard.ts';
import { readCoverage } from '../lib/policy-store.ts';
import { policyCounts, readReconciledFindings } from '../lib/review-queue.ts';
import { draftSummary } from '../lib/pending-records.ts';
import { openFindings, openListRows, openListSummary } from '../lib/open-findings.ts';
import { brainArgFor, fail } from './shared.ts';
import type {
	PageViewWire,
	BrowseViewWire,
	ActivityViewWire,
	ReviewViewWire,
	GraphViewWire,
	EditViewWire,
	GraphNode,
	GraphLink
} from '../lib/tool-payloads.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import { degraded } from '../lib/degraded.ts';

// The editability policy the in-client app needs to gate its own UI. Lives in
// brain-policy.ts (pathPolicyOf) so the tools OUTSIDE this file that also feed
// the file tree — list_pages, which is what the widget re-fetches after a brain
// switch — ship the identical shape.
const editPolicy = pathPolicyOf;

// Shared optional `brain` arg for the in-client view/edit tools. One-shot, like the
// data tools' `brain`: the widget follows the brain each result names and passes it
// back on its own calls, so opening another brain here never moves the active brain.
// Use switch_brain for that.
const brainArg = brainArgFor(
	'Which brain to open (name/handle). Defaults to the active brain. Opening another brain here is one-shot and does not change the default.'
);

// A stable content fingerprint of the app bundle (FNV-1a 32-bit → base36). Not
// cryptographic — just enough to change when the bytes change and stay identical
// when they don't. Computed once at module load (per isolate), negligible cost.
function bundleFingerprint(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

// Version the ui:// resource URI by that fingerprint. MCP hosts (claude.ai) cache
// the ui:// resource by its URI, so a FIXED URI meant a redeployed UI could keep
// serving the old cached bytes (the "I shipped it but still see the old app"
// problem). Folding the bundle hash into the URI makes every real UI change land at
// a NEW URI — the host fetches fresh bytes — while an unchanged bundle keeps the
// same URI (so we don't bust the cache needlessly). The resource registration and
// every tool's _meta.ui.resourceUri both read this one constant, so they can't drift.
export const BRAIN_APP_URI = `ui://isomorphic-mind/brain-app.${bundleFingerprint(BRAIN_APP_HTML)}.html`;

// A catch-all template matching EVERY versioned URI we've ever minted
// (brain-app.<anyhash>.html). Registered alongside the concrete current-hash
// resource so that a read for an OLD hash still resolves. This is the deploy-
// safety net: a live host session caches the tools list with the hash that was
// current when it connected; after we ship a new bundle the concrete URI changes,
// so that session's next widget render would `resources/read` a hash we no longer
// register — a hard "problem displaying content" failure on EVERY deploy. The
// template serves the CURRENT bytes for any hash, so stale sessions render fine
// (with the new UI, even) instead of 404ing. Fresh sessions still get the new
// hash in _meta and hit the exact resource, so the byte-cache bust is preserved
// (exact match wins over templates — see McpServer read dispatch).
const BRAIN_APP_URI_TEMPLATE = 'ui://isomorphic-mind/brain-app.{v}.html';

// Whether the HOST draws a card (border + background + padding) around the app.
// Declared explicitly because the default is per-platform, not per-host: Claude
// renders an unspecified app borderless on web and BORDERED on mobile. The app
// draws its own bordered card in inline mode (see Root in app/main.tsx), so on
// mobile that default produced a border inside a border. `false` makes our card
// the only one on every platform.
//
// The cost of borderless is that the host contributes no padding, which is what
// otherwise absorbs hostContext.safeAreaInsets. The app does not read those yet,
// so on mobile the composer can overlay content flush to the bottom edge. That is
// a real gap, and it is the reason to revisit this: honoring the insets in the app
// keeps `false`, while handing the chrome to the host means `true` here AND
// dropping the app's own border, since the two must never both draw one.
const APP_UI_META = { ui: { prefersBorder: false } } as const;

// Marks a tool as a GLOBAL ENTRY POINT: a host that reads it lists the app where
// people open it without asking the model (Claude: the Artifacts page and the
// sidebar). The key is the OpenAI MCP extension's; Claude reads the same one and
// also needs `ui.resourceUri` beside it. Only browse_brain carries it, because
// the host lists one app per marked tool and opens it with `{}` arguments, which
// browse_brain answers with the active brain's tree.
export const GLOBAL_ENTRY_POINT = { 'openai/ui': { entrypoints: [{ type: 'global' }] } } as const;

// One node per content page; one edge per link between two pages (GraphNode and
// GraphLink, the wire types the app's graph view reads). A node's `id` is its repo
// path, `group` its parent folder (the app colors by area), and `degree` its
// connection count (the app sizes hubs by it).

// Build the brain's link graph from the content index. loadResolvedGraph resolves
// markdown links via resolveRelative and [[wikilinks]] by path/filename/title — the SAME
// resolution the backlinks panel uses, so the graph can't disagree with it. Edges
// are undirected-deduped (A-B once, regardless of link direction/kind); nodes carry
// a degree so the renderer can size hubs. ensureFresh reconciles the index with the
// repo HEAD first, so the graph reflects the current brain, unbounded by page count.
async function buildGraph(
	index: BrainIndex,
	store: BrainStore,
	locator: BrainLocator,
	config: BrainConfig
) {
	const { truncated } = await index.ensureFresh(store, locator, config);
	const resolved = await index.graph(config);
	// Dedupe the resolved directed edges into undirected connections and count each
	// node's degree so the renderer can size hubs.
	const edges: GraphLink[] = [];
	const edgeKeys = new Set<string>();
	const degree = new Map<string, number>();
	for (const e of resolved.edges) {
		if (e.source === e.target) continue;
		const key = e.source < e.target ? `${e.source} ${e.target}` : `${e.target} ${e.source}`;
		if (edgeKeys.has(key)) continue;
		edgeKeys.add(key);
		edges.push({ source: e.source, target: e.target });
		degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
		degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
	}

	const nodes: GraphNode[] = resolved.pages.map((p) => ({
		id: p.path,
		title: p.title,
		group: p.path.split('/').slice(0, -1).join('/'),
		degree: degree.get(p.path) ?? 0
	}));

	return { nodes, edges, truncated };
}

export function registerBrainApp(
	server: McpServer,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>,
	opts: { webBaseUrl?: string; deps?: LibrarianDeps } = {}
) {
	// THE LINK IN THE CHAT. Each widget result carries the page's web URL when this
	// deployment serves the web app, so the model can hand the user a link ("here's
	// the page: …") and "send me that" has an answer. The URL comes from the same
	// table the app's address bar reads (webUrlFor), so the link in the chat and the
	// URL in the tab cannot disagree.
	//
	// It rides BOTH the text block and structuredContent (`webUrl`), because they
	// reach different readers: a host that receives structuredContent hands the
	// model THAT and drops the text. The widget builds its own from
	// `features.webBase`; read_page (the model's reading channel) carries one
	// only when the call names a brain, for a link from another brain.
	const linkFor = (tool: string, brain: string, path?: string): string | undefined =>
		webUrlFor(opts.webBaseUrl, tool, brain, path);
	const withLink = (text: string, tool: string, brain: string, path?: string): string => {
		const url = linkFor(tool, brain, path);
		return url ? `${text}\n\nOpen in browser: ${url}` : text;
	};
	const webUrl = (tool: string, brain: string, path?: string): { webUrl?: string } => {
		const url = linkFor(tool, brain, path);
		return url ? { webUrl: url } : {};
	};
	// ---------- the ui:// resource ----------
	// One read body, served at two registrations: the concrete current-hash URI
	// (for resources/list discovery + fresh sessions) and the version catch-all
	// template (so stale post-deploy sessions still resolve). Both echo the CURRENT
	// bytes; the template ignores the requested hash. `reqUri` is what the host
	// asked for, echoed back so the contents uri matches the request.
	const readAppBundle = (reqUri: string) => {
		// Observability for host-rendering gaps (ext-apps#671): this log firing
		// proves the host fetched the app; whether an iframe appears is then
		// entirely host-side. Logging the requested URI surfaces stale-hash reads
		// (a hash != BRAIN_APP_URI means a live session survived a deploy).
		console.log(`[brain-app] ui resource read (${BRAIN_APP_HTML.length} chars) uri=${reqUri}`);
		return {
			contents: [
				{ uri: reqUri, mimeType: RESOURCE_MIME_TYPE, text: BRAIN_APP_HTML, _meta: APP_UI_META }
			]
		};
	};

	registerAppResource(
		server,
		'brain-app',
		BRAIN_APP_URI,
		{ mimeType: RESOURCE_MIME_TYPE, _meta: APP_UI_META },
		async () => readAppBundle(BRAIN_APP_URI)
	);

	// Deploy safety net (see BRAIN_APP_URI_TEMPLATE): serve current bytes for any
	// previously-minted hash. `list: undefined` keeps it out of resources/list so
	// only the concrete resource is advertised for discovery.
	server.registerResource(
		'brain-app-versioned',
		new ResourceTemplate(BRAIN_APP_URI_TEMPLATE, { list: undefined }),
		{ mimeType: RESOURCE_MIME_TYPE, _meta: APP_UI_META },
		async (uri) => readAppBundle(uri.toString())
	);

	// ---------- view_page ----------
	registerAppTool(
		server,
		'view_page',
		{
			...toolAnnotations('Open a brain page', 'read'),
			// Deliberately does NOT name read_page (see read_page in src/tools/core.ts).
			// The read-vs-view steering lives in the server instructions.
			description:
				'Open a brain page in the interactive Isomorphic viewer: rendered markdown, clickable links, browse and search, shown inside the conversation. Use this whenever the user wants to LOOK AT or explore a page, AND whenever you cite or reference a specific brain page in an answer: call it on the referenced path so the user can open that page in Isomorphic instead of only reading pasted text. This is for showing a page to the USER; to fetch a page as text for your own reasoning, read it instead. When the deployment serves the web app, the result also carries `webUrl`: the page in a browser tab, which anyone with access to the brain can open after signing in with their email. Give that URL when the user wants to share, send or bookmark a page.',
			inputSchema: {
				path: z.string().describe('Page path, e.g. "wiki/customers/acme.md".'),
				brain: brainArg
			},
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ path, brain }) => {
			const { index, store, locator, config, activeBrain } = await getContext({ brain });
			const file = await store.readFile(locator, path);
			if (!file) return fail(`"${path}" does not exist.`);
			// Derived views: replace each okf-view fence (and its cached snapshot)
			// with the live rendering computed from the content index, so the user
			// always sees current data. Falls back to the raw file if computing fails.
			const views = await tryRenderViews(file.content, path, {
				index,
				store,
				locator,
				config
			});
			const markdown = views?.display ?? file.content;
			return {
				content: [
					{ type: 'text' as const, text: withLink(markdown, 'view_page', activeBrain.id, path) }
				],
				structuredContent: {
					view: 'page',
					path,
					markdown,
					...webUrl('view_page', activeBrain.id, path),
					// The blob sha of what this render is OF, so the viewer can tell a
					// current render from one the branch has moved past. readFile already
					// returns it, so it costs nothing extra to send.
					sha: file.version,
					config: editPolicy(config),
					activeBrain
				} satisfies PageViewWire
			};
		}
	);

	// ---------- browse_brain ----------
	registerAppTool(
		server,
		'browse_brain',
		{
			...toolAnnotations('Browse the brain', 'read'),
			description:
				'Open the brain in the interactive Isomorphic viewer, shown inside the conversation, so the user can browse its pages, follow links, and search. Use when the user wants to explore or "see" their brain as a whole rather than ask one specific question, or when your answer points them at several pages at once.',
			inputSchema: { brain: brainArg },
			_meta: { ui: { resourceUri: BRAIN_APP_URI }, ...GLOBAL_ENTRY_POINT }
		},
		async ({ brain }) => {
			const { index, store, locator, config, activeBrain } = await getContext({ brain });
			// Serve the page list from the content index (ensureFresh reconciles it with
			// HEAD first) — so it's instant and carries each page's display title, letting
			// the file tree label files by title instead of filename. The index already
			// holds exactly the brain's content pages (isContentPath), so no extra filter.
			await index.ensureFresh(store, locator, config);
			const pages = await index.listPages();
			const paths = pages.map((p) => p.path);
			// Attachments listed apart from hidden files — see listNonPagePaths.
			const { assets, hidden } = await listNonPagePaths(store, locator, config);
			// Empty could be a fresh brain or an adopted repo whose content isn't under the
			// configured roots; flag the latter so the app can offer to auto-configure.
			// Only content-AREA files count as "something to show": the hidden list
			// includes system files that exist in any repo.
			const needsConfig =
				paths.length === 0 &&
				!hidden.some((p) => isContentPath(p, config)) &&
				(await detectNeedsConfig(store, locator, config));
			// The tree rides along only while it is small (see src/lib/browse.ts). Over
			// budget it is left out entirely and the app fetches it with list_pages, which
			// is a widget-initiated call and costs the conversation nothing (the
			// `else openBrowse()` branch of handleToolResult).
			const tree = { paths, pages, assets, hidden };
			const inline = treeFitsInline(tree);
			return {
				content: [
					{
						type: 'text' as const,
						text: withLink(browseSummary(activeBrain.label, tree), 'browse_brain', activeBrain.id)
					}
				],
				structuredContent: {
					view: 'browse',
					...webUrl('browse_brain', activeBrain.id),
					...(inline ? tree : {}),
					config: editPolicy(config),
					activeBrain,
					needsConfig
				} satisfies BrowseViewWire
			};
		}
	);

	// ---------- view_activity ----------
	registerAppTool(
		server,
		'view_activity',
		{
			...toolAnnotations('View recent changes', 'read'),
			description:
				"Open the brain's activity log in Isomorphic — recent changes with who made each one and when (an audit trail). Pass a `path` to see one page's history instead of the whole brain. It includes edits made directly in the repository, outside Isomorphic. Use when the user asks what changed, who edited something, or wants to review recent activity.",
			inputSchema: {
				path: z
					.string()
					.optional()
					.describe(
						'Optional page path to show history for just that page, e.g. "wiki/concepts/vision.md".'
					),
				limit: z.number().optional().describe('How many changes to return (default 20, max 50).'),
				brain: brainArg
			},
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ path, limit, brain }) => {
			const { store, locator, config, activeBrain } = await getContext({ brain });
			const per_page = Math.min(Math.max(1, limit ?? 20), 50);
			// One call, no per-blob fanout; `path` scopes it to one page's history.
			const commits = await store.listCommits(locator, { limit: per_page, path });
			const entries = commits.map((c) => {
				const message = c.message.split('\n')[0];
				// Our write tools embed the target path in the message, e.g.
				// "Edit Brand Voice (wiki/playbooks/brand-voice.md)" — surface it so the
				// app can link the entry straight to the page.
				const m = message.match(/\(([^()]+\.md)\)/);
				const touched = m && isContentPath(m[1], config) ? m[1] : undefined;
				return {
					sha: c.sha,
					shortSha: c.sha.slice(0, 7),
					message,
					path: touched,
					authorName: c.authorName,
					authorLogin: c.authorLogin,
					date: c.date,
					url: c.url
				};
			});
			const text = activityText({
				entries,
				scope: path ? `"${path}"` : 'the brain',
				history: store.capabilities.history,
				logPath: logPathOf(config)
			});
			return {
				content: [
					{ type: 'text' as const, text: withLink(text, 'view_activity', activeBrain.id, path) }
				],
				structuredContent: {
					view: 'activity',
					...webUrl('view_activity', activeBrain.id, path),
					scope: { path },
					entries,
					config: editPolicy(config),
					activeBrain
				} satisfies ActivityViewWire
			};
		}
	);

	// ---------- view_review ----------
	// A tool of its own rather than a mode of `validate`: validate is the agent's whole-brain
	// check and its reply is text, while this answers the Review screen with the same open
	// list (`openFindings`) as rows. Any reader gets the list; only a brain admin gets the
	// data-policy block, since a path and a kind say where sensitive data sits.
	registerAppTool(
		server,
		'view_review',
		{
			...toolAnnotations('Open the review screen', 'read'),
			description:
				'view_review: show the person what is open in the brain, including your pending harvests. If MCP forms are unavailable, open its browser link to decide on drafts. Includes unanswered questions from wiki/open-questions.md, what is due, what needs attention (findings validate would list, pending import decisions, undated commitments), other dates, and a feature the brain does not use. Use when the person asked to see or review what is open. Brain admins also get what the data-policy guard recorded: which pages hold sensitive data (API tokens, connection strings, private keys, card numbers, Social Security numbers, medical record numbers, dates of birth) and how many of each kind, from writes and from the latest baseline scan of existing content, leaving out what has been fixed or dismissed, and what the checks have and have not covered. Values are never shown or stored.',
			inputSchema: { brain: brainArg },
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ brain }) => {
			const ctx = await getContext({ brain });
			const { config, db, brainId, role, activeBrain, store, locator, policySecret, index } = ctx;
			const { recordsPending } = await index.ensureFresh(store, locator, config);
			const resolved = await index.graph(config);
			let list;
			try {
				const reviewVersions = roleAtLeast(role, 'editor') ? await index.pageShas() : undefined;
				list = openListRows(
					await openFindings({
						recordsPending,
						reviewVersions,
						store,
						locator,
						config,
						db,
						brainId,
						index,
						graph: resolved,
						role,
						actorUserId: ctx.actorUserId,
						orgId: ctx.orgId,
						orgRole: ctx.orgRole,
						policySecret,
						reachable: (ids) => reachableBrains(ids, opts.deps, ctx.openIndex)
					}),
					reviewVersions
				);
			} catch (e) {
				degraded('review_findings', e);
				return fail('Could not read what is open in this brain. Try again.');
			}
			const isAdmin = roleAtLeast(role, 'admin');
			let policy: ReviewViewWire['policy'];
			let text = openListSummary(list);
			const batches = roleAtLeast(role, 'editor') ? await draftSummary(ctx) : [];
			if (batches.length)
				text =
					'You have ' +
					batches.reduce((n, b) => n + b.n, 0) +
					' pending harvest drafts. Review these in the browser or use validate with focus pending.\n\n' +
					text;
			if (isAdmin) {
				const rows = await readReconciledFindings({
					db,
					store,
					repo: locator,
					defaultBranch: config.defaultBranch,
					brainId,
					secret: policySecret
				});
				const grouped = groupDetections(policyCounts(rows));
				const coverage = await readCoverage(db, brainId, config.policyMode);
				text += `\n\n${reviewSummary(config.policyMode, grouped, coverage)}`;
				policy = {
					mode: config.policyMode,
					total: grouped.total,
					pages: grouped.pages,
					coverage: { baseline: coverage.baseline, text: coverage.text }
				};
			}
			return {
				content: [
					{
						type: 'text' as const,
						text: withLink(text, 'view_review', activeBrain.id)
					}
				],
				structuredContent: {
					view: 'review',
					...webUrl('view_review', activeBrain.id),
					open: list,
					...(batches.length ? { batches } : {}),
					...(policy ? { policy } : {}),
					config: editPolicy(config),
					activeBrain
				} satisfies ReviewViewWire
			};
		}
	);

	// ---------- view_graph ----------
	registerAppTool(
		server,
		'view_graph',
		{
			...toolAnnotations('Open the brain graph', 'read'),
			description:
				"Open the brain as an interactive graph in Isomorphic — every page is a node and every link (markdown link or [[wikilink]]) is an edge, laid out force-directed like Obsidian's graph view. Use when the user wants to SEE how their brain is connected, explore its structure, or find hubs and orphans, rather than read one page. Best viewed fullscreen. Pass a `path` to center and highlight one page and its neighbors.",
			inputSchema: {
				path: z
					.string()
					.optional()
					.describe('Optional page to center and highlight, e.g. "wiki/concepts/vision.md".'),
				brain: brainArg
			},
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ path, brain }) => {
			const { store, locator, config, index, activeBrain } = await getContext({ brain });
			const { nodes, edges, truncated } = await buildGraph(index, store, locator, config);
			const focus = path && nodes.some((n) => n.id === path) ? path : undefined;
			const text =
				`Brain graph: ${nodes.length} page(s), ${edges.length} link(s).` +
				(truncated ? ` Only the first ${MAX_SCAN_PAGES} pages were scanned.` : '');
			return {
				content: [
					{ type: 'text' as const, text: withLink(text, 'view_graph', activeBrain.id, focus) }
				],
				structuredContent: {
					view: 'graph',
					...webUrl('view_graph', activeBrain.id, focus),
					nodes,
					edges,
					focus,
					truncated,
					config: editPolicy(config),
					activeBrain
				} satisfies GraphViewWire
			};
		}
	);

	// ---------- edit_page ----------
	registerAppTool(
		server,
		'edit_page',
		{
			...toolAnnotations('Edit a brain page in the editor', 'read'),
			description:
				'Open a brain page in the in-client editor so the USER can edit its body directly; edit_page itself changes nothing. Metadata stays managed automatically.',
			inputSchema: {
				path: z.string().describe('Page path, e.g. "wiki/concepts/vision.md".'),
				brain: brainArg
			},
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ path, brain }) => {
			const { store, locator, config, activeBrain } = await getContext({ brain });
			if (isSourcePath(path, config))
				return fail(`"${path}" is source material — it can't be edited.`);
			if (isToolMaintained(path, config)) return fail(`"${path}" is maintained automatically.`);
			if (!path.endsWith('.md')) return fail('Only markdown pages can be edited.');
			if (!isContentPath(path, config))
				return fail(`"${path}" is outside this brain's editable content.`);
			// Opened where write_page will save it (BrainStore.writeBase): with an open
			// pull request, the page as that pull request holds it, so the sha guard
			// matches and the save keeps the changes already waiting there.
			const base = await store.writeBase(locator, config);
			const file = await store.readFile(locator, path, base.id);
			if (!file) return fail(`"${path}" does not exist.`);
			// Derived views: the editor gets the okf-view fences but NOT the generated
			// snapshot regions — generated content must never round-trip through
			// ProseMirror (it would be editable and could be mangled). Snapshots are
			// recomputed on save. The sha is the file's real sha; stripping only
			// changes what the editor displays.
			const editable = stripSnapshots(file.content);
			return {
				content: [
					{
						type: 'text' as const,
						text: `Opened ${path} in the editor. Current contents:\n\n${editable}`
					}
				],
				structuredContent: {
					view: 'edit',
					path,
					markdown: editable,
					sha: file.version,
					config: editPolicy(config),
					activeBrain
				} satisfies EditViewWire
			};
		}
	);
}
