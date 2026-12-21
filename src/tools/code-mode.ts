// run_script: code mode over the active brain. The script runs in a Dynamic Worker
// (src/lib/code-mode.ts) and reaches the brain only through `brainApi`, built here from
// the caller's resolved BrainContext. Registered only where the deployment binds a
// Worker Loader (`LOADER`).

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
	ALREADY_APPLIED,
	deletePage,
	loadInbox,
	movePage,
	writePage,
	writePageInput,
	type BrainContext,
	type LibrarianDeps
} from './librarian.ts';
import { inboxWarnings, itemOf, rankedItems, type BrainInbox } from './review-inbox.ts';
import type { TenantOpts } from '../lib/orgs.ts';
import { backlinksTo, type PageFields } from '../lib/brain-index.ts';
import { runStats, type RunStats } from '../lib/call-log.ts';
import { parseFrontmatter, todayIso } from '../lib/wiki.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import {
	BRAIN_API_DECLARATION,
	formatScriptResult,
	MAX_API_CALLS,
	OUTPUT_MAX_CHARS,
	MAX_WRITES,
	SCRIPT_WALL_MS,
	runScript,
	scriptProblem,
	type BrainApi,
	type OpenItem,
	type OpenList,
	type ScriptLoader
} from '../lib/code-mode.ts';

/**
 * A brain's inbox as data: the findings `validate` lists with `focus: "inbox"`, in the same
 * order, then the dates still ahead. Pure, so a script and the inbox cannot disagree on
 * what is open.
 */
export function openItems(
	inbox: BrainInbox,
	fields: ReadonlyMap<string, PageFields>,
	titles: ReadonlyMap<string, string>,
	today = todayIso()
): OpenList {
	const page = (path: string | undefined) => {
		if (!path) return {};
		const title = titles.get(path);
		const owner = fields
			.get(path)
			?.get('owner')
			?.find((v) => v.trim() !== '');
		return { path, ...(title ? { title } : {}), ...(owner ? { owner } : {}) };
	};
	const { ranked, reminders } = rankedItems(inbox.open);
	const items: OpenItem[] = ranked.map((f) => {
		const reminder = reminders.get(f.key);
		const { kind, summary } = itemOf(f, reminder);
		const date = reminder?.date ?? f.check?.date;
		return {
			kind,
			summary,
			...(reminder ? {} : { key: f.key }),
			...page(f.sourcePath),
			...(date ? { date } : {}),
			...(f.check?.expected ? { expected: f.check.expected } : {})
		};
	});
	const warnings = inboxWarnings(inbox.open, inbox);
	const text = (line: string) => line.replace(/^- /, '').replace(/\s+/g, ' ');
	const ahead = [
		...inbox.open.due.coming,
		...inbox.open.otherDates.filter((r) => !('date' in r) || r.date > today)
	];
	for (const row of ahead) {
		if ('date' in row)
			items.push({
				kind: 'coming',
				summary: text(row.headline),
				...page(row.sourcePath),
				date: row.date
			});
		// Past its cap a list of dates ends in a line counting the rest.
		else warnings.push(`Dates ahead: ${text(row.headline)}`);
	}
	const { questions } = inbox.open;
	if (questions && questions.total > questions.items.length)
		warnings.push(`${questions.total - questions.items.length} more questions not listed.`);
	return { items, questions: questions?.items ?? [], warnings };
}

type ToolReply = { isError?: boolean; content: { text: string }[] };

// `brain` picks the tool's target, and a script has one brain. Strict, so a misspelled
// argument is refused instead of dropped from a write.
const scriptWriteInput = writePageInput.omit({ brain: true }).strict();

/**
 * The `brain` a script sees: the content tools, as data. `editable` answers the context for
 * a write, gated at `editor`; it is asked at the first write, so a viewer's script can read.
 */
export function brainApi(
	ctx: BrainContext,
	deps?: LibrarianDeps,
	editable: () => Promise<BrainContext> = async () => {
		throw new Error('This run is read-only.');
	}
): BrainApi {
	const { index, store, locator, config } = ctx;
	let fresh: Promise<unknown> | undefined;
	// One freshness check per run, and one after each write.
	const ready = () => (fresh ??= index.ensureFresh(store, locator, config));
	let writer: Promise<BrainContext> | undefined;
	const write = async (perform: (ctx: BrainContext) => Promise<ToolReply>) => {
		const target = await (writer ??= editable());
		if (target.brainId !== ctx.brainId)
			throw new Error('The brain changed during the run. Run the script again.');
		try {
			const reply = await perform(target);
			const text = reply.content.map((c) => c.text).join('\n');
			if (reply.isError) throw new Error(text);
			return text.includes(ALREADY_APPLIED) ? `Already made a few minutes ago. ${text}` : text;
		} finally {
			fresh = undefined;
		}
	};
	return {
		async search(query, opts) {
			await ready();
			const { hits } = await index.search(query, opts?.prefix || undefined, opts?.limit ?? 50);
			return hits.map((h) => ({ path: h.path, line: h.line, text: h.text }));
		},
		async read(path) {
			const file = await store.readFile(locator, path);
			if (!file) return null;
			const { frontmatter, body } = parseFrontmatter(file.content);
			const title =
				typeof frontmatter?.title === 'string'
					? frontmatter.title
					: (/^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? path.split('/').pop()!.replace(/\.md$/, ''));
			return { path, title, fields: frontmatter ? { ...frontmatter } : null, body };
		},
		async list(prefix) {
			await ready();
			const [pages, fields] = await Promise.all([index.listPages(), index.allFields()]);
			return (prefix ? pages.filter((p) => p.path.startsWith(prefix)) : pages).map((p) => ({
				path: p.path,
				title: p.title,
				fields: Object.fromEntries(fields.get(p.path) ?? [])
			}));
		},
		async inbound(path) {
			await ready();
			return backlinksTo(await index.graph(config), path).map((r) => r.path);
		},
		async open() {
			const inbox = await loadInbox(ctx, deps);
			const [pages, fields] = await Promise.all([index.listPages(), index.allFields()]);
			return openItems(inbox, fields, new Map(pages.map((p) => [p.path, p.title])));
		},
		async write(page) {
			const args = scriptWriteInput.safeParse(page);
			if (!args.success) throw new Error(`brain.write: ${z.prettifyError(args.error)}`);
			return write((target) => writePage(target, args.data));
		},
		move: (path, newPath) => write((target) => movePage(target, { path, new_path: newPath })),
		delete: (path) => write((target) => deletePage(target, { path }))
	};
}

// The description carries the whole API: the model writes against it with no other
// reference. It is a full description on purpose, not a terse line.
const DESCRIPTION = `Run a JavaScript script that reads and changes the brain, and get back what it logs or returns plus a list of every write it made. Use it for work that would otherwise take many calls: scanning a folder, joining pages by their frontmatter, following links several hops, counting or grouping, or narrowing what is open to one owner or a span of dates, or the same change to many pages. Intermediate pages stay inside the script.

The code is the body of an async function. Call the API with await, print with console.log, or return a value (objects are shown as JSON). No network, no imports. Limits: ${MAX_API_CALLS} brain calls, ${MAX_WRITES} writes and ${SCRIPT_WALL_MS / 1000} seconds per run; output over ${OUTPUT_MAX_CHARS} characters is cut, so summarize in the script rather than printing whole pages.

Write only what the user asked for. Writes commit as the script runs and are not undone if it later fails, so for a change to many pages, first run a script that only returns what would change, then one that writes. On a protected brain a write waits in a pull request and brain.read still returns the old page.

${BRAIN_API_DECLARATION}

Example: stale pages under wiki/projects/ by owner
const byOwner = {};
for (const p of await brain.list("wiki/projects/")) {
  if (p.fields.state?.includes("stale")) (byOwner[p.fields.owner?.[0] ?? "none"] ??= []).push(p.path);
}
return byOwner;`;

export function registerCodeModeTools(
	server: McpServer,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>,
	loader: ScriptLoader,
	deps?: LibrarianDeps,
	/** Hears what each run did, as numbers, for the call log. */
	onRun?: (stats: RunStats) => void
) {
	server.registerTool(
		'run_script',
		{
			...toolAnnotations('Run a script over the brain', 'destructive'),
			description: DESCRIPTION,
			inputSchema: z.object({
				code: z
					.string()
					.describe(
						'The body of an async function, e.g. `const p = await brain.read("wiki/index.md"); return p?.fields;`'
					),
				brain: z
					.string()
					.optional()
					.describe('Which brain to target (name/handle). Defaults to the active brain.')
			})
		},
		async ({ code, brain }) => {
			const problem = scriptProblem(code);
			if (problem) return { isError: true, content: [{ type: 'text' as const, text: problem }] };
			const ctx = await getContext({ brain });
			const result = await runScript(
				loader,
				code,
				brainApi(ctx, deps, () =>
					getContext({ requires: 'editor', brain: ctx.activeBrain.id, exact: true })
				)
			);
			onRun?.(runStats(result));
			const { text, isError } = formatScriptResult(result);
			return { isError, content: [{ type: 'text' as const, text }] };
		}
	);
}
