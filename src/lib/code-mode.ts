// Code mode: `run_script` runs a JavaScript function body the model writes against a
// typed `brain` API, in a Dynamic Worker (the Worker Loader binding) with no network.
// Intermediate results stay in the sandbox; only what the script logs or returns comes
// back to the model.
//
// The sandbox holds no credential and reaches nothing but the `brain` object it is
// handed: a plain object whose functions cross Workers RPC as stubs calling back into
// the MCP Worker, where the caller's brain context was already resolved and authorized.
//
// This module is pure and Worker-safe. The `brain` implementation over a BrainContext
// is `src/tools/code-mode.ts`; `pnpm test:code-mode` runs the sandbox in workerd.

import { INBOX_DAYS_AHEAD } from './dated-items.ts';

/** The methods a script may call on `brain`. The last three write. */
export const BRAIN_API_METHODS = [
	'search',
	'read',
	'list',
	'inbound',
	'open',
	'write',
	'move',
	'delete'
] as const;
export type BrainApiMethod = (typeof BRAIN_API_METHODS)[number];

export interface ScriptPage {
	path: string;
	title: string;
	/** Flat frontmatter, or null when the page has none. */
	fields: Record<string, unknown> | null;
	/** The page without its frontmatter. */
	body: string;
}

/** A page as `list` returns it, with the frontmatter the index holds. */
export interface ScriptListing {
	path: string;
	title: string;
	/** Every value is a list, since a key may hold several. */
	fields: Record<string, string[]>;
}

/** One thing that is open in the brain: a finding, or a follow-up date on a page. */
export interface OpenItem {
	/** `coming` for a date ahead, within INBOX_DAYS_AHEAD, else the inbox kind (due, conflict, structure, ...). */
	kind: string;
	summary: string;
	/** What `resolve` takes. Absent on a date, which is changed on its page. */
	key?: string;
	path?: string;
	title?: string;
	owner?: string;
	/** YYYY-MM-DD, when the item has a date. */
	date?: string;
	expected?: string;
}

export interface OpenList {
	items: OpenItem[];
	/** Unanswered questions, at most the number the inbox previews. */
	questions: string[];
	/** Why the list may be incomplete. */
	warnings: string[];
}

export interface BrainApi {
	search(
		query: string,
		opts?: { prefix?: string; limit?: number }
	): Promise<{ path: string; line: number; text: string }[]>;
	read(path: string): Promise<ScriptPage | null>;
	list(prefix?: string): Promise<ScriptListing[]>;
	inbound(path: string): Promise<string[]>;
	open(): Promise<OpenList>;
	/** `write_page`'s arguments, less `brain`. Resolves to its reply, rejects on a refusal. */
	write(page: Record<string, unknown>): Promise<string>;
	move(path: string, newPath: string): Promise<string>;
	delete(path: string): Promise<string>;
}

// What the model reads in the tool description. `pnpm test:code-mode` checks it names
// exactly BRAIN_API_METHODS.
export const BRAIN_API_DECLARATION = `declare const brain: {
  // Ranked line matches, best first. limit defaults to 50, at most 200.
  search(query: string, opts?: { prefix?: string; limit?: number }): Promise<{ path: string; line: number; text: string }[]>;
  // One page, or null if it does not exist. fields is its flat frontmatter.
  read(path: string): Promise<{ path: string; title: string; fields: Record<string, unknown> | null; body: string } | null>;
  // Every page, or those under a path prefix such as "wiki/people/". fields is its indexed
  // frontmatter, each value a list of strings: filter on it here instead of reading pages.
  list(prefix?: string): Promise<{ path: string; title: string; fields: Record<string, string[]> }[]>;
  // Paths of the pages that link to this one.
  inbound(path: string): Promise<string[]>;
  // What needs attention. kind is "due" (reached or missing a check date), "coming" (a date in
  // the next ${INBOX_DAYS_AHEAD} days, including fields such as a renewal), "conflict", "reconsider", "import", "policy", "stale" or "structure" (tidying).
  // Report any warnings: they say what the list leaves out.
  open(): Promise<{ items: { kind: string; summary: string; key?: string; path?: string; title?: string; owner?: string; date?: string; expected?: string }[]; questions: string[]; warnings: string[] }>;
  // The three below COMMIT AS THEY RUN, one commit each, and throw if refused. The rules are
  // write_page's: content replaces the whole body, edits and append change part of it, and
  // fields sets frontmatter keys (null removes one). sha refuses the write if the page changed.
  write(page: { path: string; content?: string; append?: string; edits?: { find: string; replace: string }[]; fields?: Record<string, unknown>; title?: string; type?: string; description?: string; status?: "draft" | "stable" | "deprecated"; sources?: string[]; mode?: "create" | "update" | "upsert"; sha?: string }): Promise<string>;
  // A page, folder or file. Links to it are repointed.
  move(path: string, newPath: string): Promise<string>;
  // A page, a file, or a folder with everything in it.
  delete(path: string): Promise<string>;
};`;

export const SCRIPT_MAX_CHARS = 20_000;
export const OUTPUT_MAX_CHARS = 24_000;
/** Calls on `brain` per run. Each one can read the index or a file. */
export const MAX_API_CALLS = 200;
/** Writes per run. Each one is a commit. */
export const MAX_WRITES = 50;
/** Wall-clock bound on a run, waiting on `brain` included. */
export const SCRIPT_WALL_MS = 45_000;
/** How long a run that has ended waits for the write already under way. */
export const WRITE_SETTLE_MS = 10_000;
/** CPU and subrequest limits inside the sandbox. `brain` calls run in the MCP Worker. */
export const SANDBOX_LIMITS = { cpuMs: 500, subRequests: 0 };
const COMPATIBILITY_DATE = '2026-04-26';

/** Why a script is refused before it runs, or null. */
export function scriptProblem(code: string): string | null {
	if (!code.trim()) return 'The script is empty.';
	if (code.length > SCRIPT_MAX_CHARS) {
		return `The script is ${code.length} characters; the limit is ${SCRIPT_MAX_CHARS}.`;
	}
	return null;
}

// The sandbox's two modules. The script becomes the body of an async function taking
// `brain` and a `console` that collects lines for this run alone, so two runs sharing a
// warm isolate never mix their output. The harness waits for every call the script started,
// so a write without an `await` still reaches the server and its reply.
const HARNESS = `import { WorkerEntrypoint } from 'cloudflare:workers';
import script from './script.js';

const METHODS = ${JSON.stringify(BRAIN_API_METHODS)};

const show = (v) => {
	if (typeof v === 'string') return v;
	try {
		const s = JSON.stringify(v, null, 2);
		return s === undefined ? String(v) : s;
	} catch {
		return String(v);
	}
};

export default class extends WorkerEntrypoint {
	async run(brain) {
		const logs = [];
		const started = [];
		const api = {};
		for (const name of METHODS) {
			api[name] = (...args) => {
				const call = brain[name](...args);
				started.push(call.then(() => {}, () => {}));
				return call;
			};
		}
		const line = (...args) => {
			logs.push(args.map(show).join(' '));
		};
		const console = { log: line, info: line, warn: line, error: line, debug: line };
		try {
			const value = await script(api, console);
			return { logs, value: value === undefined ? null : show(value) };
		} catch (err) {
			const message = err && err.message ? String(err.message) : String(err);
			return { logs, value: null, error: message };
		} finally {
			await Promise.all(started);
		}
	}
}
`;

export function sandboxModules(code: string): Record<string, string> {
	return {
		'harness.js': HARNESS,
		'script.js': `export default async function (brain, console) {\n${code}\n}\n`
	};
}

export interface ScriptResult {
	logs: string[];
	/** The function's return value, shown as text, or null. */
	value: string | null;
	error?: string;
	calls: number;
	/** Size of what the read methods returned to the script. */
	pulledChars: number;
	/** Every write attempted, in order, whatever the script did with its result. */
	writes: ScriptWrite[];
	/** The write still under way when the reply was sent. Its outcome is unknown. */
	unfinished?: string;
}

export interface ScriptWrite {
	/** The operation and its path, e.g. `write wiki/a.md`. */
	op: string;
	ok: boolean;
	/** The tool's reply, or why it was refused. */
	text: string;
}

/** `api` under the run's limits, with what the run did. */
export interface MeteredApi {
	api: BrainApi;
	calls(): number;
	pulledChars(): number;
	writes(): ScriptWrite[];
	/** Refuse every later call, and each write still waiting its turn. */
	close(): void;
	/** Resolves when no write is under way or waiting. */
	settled(): Promise<void>;
	/** The write under way now, if any. */
	current(): string | undefined;
}

/**
 * `api` with every method counted. Past `max` calls a method throws instead of running,
 * and arguments that are not the declared types are refused, since they come from
 * model-written code. Writes run one at a time, since two at once would plan against the
 * same revision and one would be refused.
 */
export function meteredApi(api: BrainApi, max = MAX_API_CALLS, maxWrites = MAX_WRITES): MeteredApi {
	let calls = 0;
	let closed = false;
	let writeCount = 0;
	let pulled = 0;
	const count = <T>(result: T): T => {
		pulled += JSON.stringify(result)?.length ?? 0;
		return result;
	};
	let current: string | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	const writes: ScriptWrite[] = [];
	const tick = (method: BrainApiMethod) => {
		calls++;
		if (closed) throw new Error(`brain.${method}: the run has ended.`);
		if (calls > max) throw new Error(`brain.${method}: more than ${max} calls in one run.`);
	};
	const str = (
		method: BrainApiMethod,
		name: string,
		v: unknown,
		optional = false
	): string | undefined => {
		if (v === undefined && optional) return undefined;
		if (typeof v !== 'string') throw new Error(`brain.${method}: ${name} must be a string.`);
		return v;
	};
	const enqueue = (
		method: 'write' | 'move' | 'delete',
		target: string,
		run: () => Promise<string>
	): Promise<string> => {
		if (++writeCount > maxWrites)
			throw new Error(`brain.${method}: more than ${maxWrites} writes in one run.`);
		const op = `${method} ${target}`;
		const done = queue.then(async () => {
			try {
				if (closed) throw new Error('Not run: the script had already ended.');
				current = op;
				const text = await run();
				writes.push({ op, ok: true, text });
				return text;
			} catch (err) {
				writes.push({ op, ok: false, text: (err as Error).message });
				throw err;
			} finally {
				current = undefined;
			}
		});
		// The caller gets the error from `done`; the queue only waits for it.
		queue = done.catch(() => {});
		return done;
	};
	return {
		calls: () => calls,
		pulledChars: () => pulled,
		writes: () => writes,
		close: () => {
			closed = true;
		},
		settled: async () => {
			await queue;
		},
		current: () => current,
		api: {
			search: async (query, opts) => {
				tick('search');
				const o = (opts ?? {}) as { prefix?: unknown; limit?: unknown };
				const limit = o.limit === undefined ? 50 : Number(o.limit);
				if (!Number.isFinite(limit) || limit < 1)
					throw new Error('brain.search: limit must be a positive number.');
				return count(
					await api.search(str('search', 'query', query)!, {
						prefix: str('search', 'prefix', o.prefix, true),
						limit: Math.min(Math.floor(limit), 200)
					})
				);
			},
			read: async (path) => {
				tick('read');
				return count(await api.read(str('read', 'path', path)!));
			},
			list: async (prefix) => {
				tick('list');
				return count(await api.list(str('list', 'prefix', prefix, true)));
			},
			inbound: async (path) => {
				tick('inbound');
				return count(await api.inbound(str('inbound', 'path', path)!));
			},
			open: async () => {
				tick('open');
				return count(await api.open());
			},
			write: async (page) => {
				tick('write');
				if (typeof page !== 'object' || page === null)
					throw new Error('brain.write: pass an object with a path.');
				const path = str('write', 'path', page.path)!;
				return enqueue('write', path, () => api.write(page));
			},
			move: async (path, newPath) => {
				tick('move');
				const from = str('move', 'path', path)!;
				const to = str('move', 'newPath', newPath)!;
				return enqueue('move', `${from} to ${to}`, () => api.move(from, to));
			},
			delete: async (path) => {
				tick('delete');
				const target = str('delete', 'path', path)!;
				return enqueue('delete', target, () => api.delete(target));
			}
		}
	};
}

/** The Worker Loader binding, structurally: what runScript uses of it. */
export interface ScriptLoader {
	get(
		id: string,
		code: () => Promise<{
			compatibilityDate: string;
			mainModule: string;
			modules: Record<string, string>;
			globalOutbound: null;
			limits: { cpuMs: number; subRequests: number };
		}>
	): { getEntrypoint(): unknown };
}

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Run a script in a Dynamic Worker. The worker id is a hash of its modules and `scope`, so the
 * same script reuses a warm isolate and counts once toward the daily Dynamic Worker total.
 * A warm isolate keeps its globals, so `scope` names the person and the brain: nothing a
 * script leaves behind can reach anyone else.
 */
export async function runScript(
	loader: ScriptLoader,
	code: string,
	api: BrainApi,
	opts: {
		scope: string;
		maxCalls?: number;
		maxWrites?: number;
		wallMs?: number;
		settleMs?: number;
	}
): Promise<ScriptResult> {
	const modules = sandboxModules(code);
	const id = 'run-script-' + (await sha256(JSON.stringify([opts.scope, modules])));
	const metered = meteredApi(api, opts.maxCalls, opts.maxWrites);
	const worker = loader.get(id, async () => ({
		compatibilityDate: COMPATIBILITY_DATE,
		mainModule: 'harness.js',
		modules,
		globalOutbound: null,
		limits: SANDBOX_LIMITS
	}));
	const entry = worker.getEntrypoint() as {
		run(brain: BrainApi): Promise<{ logs: string[]; value: string | null; error?: string }>;
	};
	const wallMs = opts.wallMs ?? SCRIPT_WALL_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`The script ran longer than ${wallMs / 1000}s.`)),
			wallMs
		);
	});
	let out: { logs: string[]; value: string | null; error?: string };
	try {
		out = await Promise.race([entry.run(metered.api), timeout]);
	} catch (err) {
		// A syntax error, the CPU limit, or the wall clock: the sandbox never answered.
		out = { logs: [], value: null, error: (err as Error).message };
	} finally {
		clearTimeout(timer);
	}
	// The wall clock can end a run with a write under way. Nothing new starts, and the reply waits for that one, so it can say whether it landed.
	metered.close();
	let settle: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		metered.settled(),
		new Promise<void>((resolve) => {
			settle = setTimeout(resolve, opts.settleMs ?? WRITE_SETTLE_MS);
		})
	]);
	clearTimeout(settle);
	const unfinished = metered.current();
	return {
		...out,
		calls: metered.calls(),
		pulledChars: metered.pulledChars(),
		writes: [...metered.writes()],
		...(unfinished ? { unfinished } : {})
	};
}

const WRITE_LINE_CHARS = 200;

// What the run changed, from the server's own record. The script's output cannot leave a
// write out of it, and it is added after the output is cut.
function writeReport(r: ScriptResult): string {
	const line = (w: ScriptWrite) => {
		const first = w.text.split('\n', 1)[0];
		return `- ${w.op}: ${first.length > WRITE_LINE_CHARS ? first.slice(0, WRITE_LINE_CHARS) + '…' : first}`;
	};
	const landed = r.writes.filter((w) => w.ok);
	const failed = r.writes.filter((w) => !w.ok);
	const parts: string[] = [];
	if (landed.length)
		parts.push(`Writes made (${landed.length}), to stay made:\n${landed.map(line).join('\n')}`);
	if (failed.length)
		parts.push(`Writes not made (${failed.length}):\n${failed.map(line).join('\n')}`);
	if (r.unfinished) parts.push(`Outcome unknown, read the page before retrying: ${r.unfinished}`);
	if (landed.length && r.error)
		parts.push('The script stopped partway. Continue from here; do not repeat the writes made.');
	return parts.join('\n\n');
}

/** The tool's reply text: the logs, then the return value, cut to OUTPUT_MAX_CHARS. */
export function formatScriptResult(r: ScriptResult): { text: string; isError: boolean } {
	const parts: string[] = [];
	if (r.logs.length) parts.push(r.logs.join('\n'));
	if (r.value !== null) parts.push(r.logs.length ? `Returned:\n${r.value}` : r.value);
	if (r.error) parts.push(`Error: ${r.error}`);
	if (parts.length === 0) parts.push('The script logged and returned nothing.');
	let text = parts.join('\n\n');
	if (text.length > OUTPUT_MAX_CHARS) {
		const cut = text.length - OUTPUT_MAX_CHARS;
		text = `${text.slice(0, OUTPUT_MAX_CHARS)}\n\n[${cut} more characters cut. Log less, or summarize in the script.]`;
	}
	const report = writeReport(r);
	if (report) text += `\n\n${report}`;
	text += `\n\n(${r.calls} brain call${r.calls === 1 ? '' : 's'})`;
	return { text, isError: Boolean(r.error) };
}

/**
 * Whether this caller is offered `run_script`. Anyone else who signs in to the deployment
 * needs naming in `allowed` (CODE_MODE_USERS: email addresses, or `*` for everyone), so
 * binding the Worker Loader alone offers it to nobody. In static mode the one caller is the
 * operator.
 */
export function mayRunScripts(
	multiUser: boolean,
	email: string | undefined,
	allowed: string | undefined
): boolean {
	if (!multiUser) return true;
	const names = (allowed ?? '')
		.split(/[\s,]+/)
		.filter(Boolean)
		.map((n) => n.toLowerCase());
	return names.includes('*') || (!!email && names.includes(email.trim().toLowerCase()));
}
