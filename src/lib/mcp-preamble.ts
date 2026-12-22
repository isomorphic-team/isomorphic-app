// What a POST /mcp is actually asking for, decided before the MCP SDK sees it.
//
// Full brain resolution is expensive: `loadCustomTools` resolves a tenant (D1 rows
// plus an installation-token mint, a GitHub round trip), calls `ensureFresh`
// (another GitHub round trip, sometimes an incremental reindex), and fetches a
// blob per `tools/` page. `initialize` needs none of it (it is answered from the
// static tool surface), and `initialize` is the connect, the one request a user
// cannot retry past, so the handshake is the path that most needs to be cheap.
//
// Pure and Worker-safe: no `node:*`, no bindings, no I/O. The Worker peeks the
// body once, asks the two functions below, and hands the same bytes to the
// transport.

export interface JsonRpcPeek {
	/** Every method named in the payload. A batch names several; a response names none. */
	methods: string[];
	/** The first request id present, so a failure can still answer the caller. */
	id: string | number | null;
	/** False when the body was not JSON-RPC we recognise — callers stay conservative. */
	parsed: boolean;
	/**
	 * The top-level key NAMES of each message, sorted. Names only, never values, so
	 * a log line can say what SHAPE a client sent without carrying any of its content.
	 * Exists because the SDK's request schema is `.strict()`: a client one protocol
	 * version ahead of the SDK sends a field it has never heard of, the transport
	 * answers 400 "Invalid JSON-RPC message", and nothing said which field.
	 */
	shapes: string[][];
	/** The tool each `tools/call` names. Client-supplied, so check it before logging it. */
	tools: string[];
}

const UNPARSED: JsonRpcPeek = { methods: [], id: null, parsed: false, shapes: [], tools: [] };

// Methods answered entirely from the static tool surface, needing no brain.
// `server/discover` is the 2026-07-28 revision's `initialize`. These are the
// whole set on purpose: `tools/list` DOES need the brain, because a brain's own
// `tools/` pages are part of the list it returns, and every `tools/call`
// obviously does.
const BRAIN_FREE_METHODS = new Set(['initialize', 'server/discover', 'ping']);

// Notifications carry no id and expect no reply; none of ours reads a brain.
function isNotification(method: string): boolean {
	return method.startsWith('notifications/');
}

/**
 * Read the methods and the first id out of a JSON-RPC body without consuming
 * the request. Never throws: an unreadable body reports `parsed: false`, which
 * every caller treats as "assume it needs everything".
 */
export function peekJsonRpc(body: string): JsonRpcPeek {
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return UNPARSED;
	}
	const items = Array.isArray(payload) ? payload : [payload];
	const methods: string[] = [];
	const shapes: string[][] = [];
	const tools: string[] = [];
	let id: string | number | null = null;
	let sawMessage = false;
	for (const item of items) {
		if (!item || typeof item !== 'object') continue;
		const msg = item as { method?: unknown; id?: unknown; params?: { name?: unknown } | null };
		sawMessage = true;
		if (typeof msg.method === 'string') methods.push(msg.method);
		if (msg.method === 'tools/call' && typeof msg.params?.name === 'string') {
			tools.push(msg.params.name);
		}
		if (id === null && (typeof msg.id === 'string' || typeof msg.id === 'number')) id = msg.id;
		shapes.push(Object.keys(msg).sort());
	}
	if (!sawMessage && !Array.isArray(payload)) return UNPARSED;
	return { methods, id, parsed: true, shapes, tools };
}

/**
 * One line describing a request for the Worker's log, from the peek and the
 * outcome: the methods, the message shapes (key names only), the status and how
 * long it took. Pure, so `pnpm test:preamble` can pin that no value from the body
 * ever reaches it.
 */
export function describeRequest(
	peek: JsonRpcPeek,
	outcome: { status: number; ms: number; era?: string; error?: string }
): string {
	const shape = peek.shapes.map((keys) => keys.join('+')).join(' ');
	const method = peek.methods.length
		? peek.methods.join(',')
		: peek.parsed
			? '(no method)'
			: '(unparsed)';
	return `mcp ${outcome.status} ${Math.round(outcome.ms)}ms${
		outcome.era ? ` ${outcome.era}` : ''
	} ${method} [${shape}]${outcome.error ? ` ${outcome.error}` : ''}`;
}

/**
 * Does serving this request require resolving the caller's brain (and with it
 * the custom-tool roster)? True unless every method in the payload is answered
 * from the static surface. Conservative in both unknown directions: an
 * unparsed body and an unrecognised method both mean yes.
 */
export function needsBrainPreamble(peek: JsonRpcPeek): boolean {
	if (!peek.parsed) return true;
	return !peek.methods.every((m) => BRAIN_FREE_METHODS.has(m) || isNotification(m));
}

/**
 * Whether this request is a handshake: `initialize`, or `server/discover` on the
 * 2026-07-28 revision. Its result carries the server instructions, so it is the one
 * request that builds the caller's section of them (composeInstructions). An unparsed
 * body is not one: it gets the static text.
 */
export function isHandshake(peek: JsonRpcPeek): boolean {
	return peek.methods.some((m) => m === 'initialize' || m === 'server/discover');
}

/**
 * A JSON-RPC error object for a request that failed before the SDK could
 * answer it. `data.ray` carries Cloudflare's ray id so a user's report can be
 * matched to a log line; an exception thrown out of the handler would otherwise
 * leave no reply at all.
 */
export function jsonRpcError(
	id: string | number | null,
	message: string,
	ray?: string | null
): string {
	return JSON.stringify({
		jsonrpc: '2.0',
		id,
		error: {
			code: -32603,
			message,
			...(ray ? { data: { ray } } : {})
		}
	});
}

/**
 * `work`'s result, or `fallback` when it rejects or takes longer than `ms`. For lookups a
 * request can answer without: a late result is dropped, and a late rejection is caught
 * here rather than surfacing as an unhandled one.
 */
export async function withFallback<T>(
	work: Promise<T>,
	ms: number,
	fallback: T,
	onError?: (err: unknown) => void
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = work.catch((err) => {
		onError?.(err);
		return fallback;
	});
	const late = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
	});
	try {
		return await Promise.race([settled, late]);
	} finally {
		clearTimeout(timer);
	}
}
