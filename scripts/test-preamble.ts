// Golden test for the /mcp REQUEST PREAMBLE. Pure, no network, no bindings.
//
// Two things in front of the MCP SDK decide how a request fares before any tool
// handler runs, and issue #50 is what both of them cost when they are wrong.
//
//   WHAT A REQUEST NEEDS. Every POST used to resolve a brain first: a KV read, a
//   tenant lookup, an installation-token mint (a GitHub round trip) and an index
//   freshness check, all to discover the brain's own `tools/` pages. `initialize`
//   is answered from the static tool surface and needs none of it, and it is the
//   connect, the one request a user cannot retry past. The reported session failed
//   to connect at all. So the skip has to be exactly right in both directions:
//   skipping `tools/list` would hide a brain's own tools, and NOT skipping
//   `initialize` puts four I/O hops in the handshake.
//
//   WHAT A FAILURE SAYS. Nothing in that preamble sits inside a tool handler, so
//   the SDK's error mapping never sees it and workers-oauth-provider does not
//   catch it either: a throw left the Worker with no reply, which upstream reads
//   as an invalid response and reports as a bare gateway error. The report
//   carried four ray ids and nothing to join them against.
//
//   WHAT A HANDSHAKE BUILDS. The handshake is also the one request that looks up the
//   caller's brains, to list them in the server instructions. isHandshake decides
//   which requests pay for that, and withFallback bounds it: a slow or failed lookup
//   answers with the static instructions instead of holding the connection open.
//
//   WHAT IS LOGGED. RequestLog writes one line per tool call, driven here through a real
//   dispatch, and one for a request that died before a tool could answer. Neither may
//   carry an argument, page text or an error's message.
//
//   pnpm test:preamble

import {
	peekJsonRpc,
	needsBrainPreamble,
	jsonRpcError,
	describeRequest,
	isHandshake,
	withFallback
} from '../src/lib/mcp-preamble.ts';

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { crashOf, RequestLog, type LogLine, type ToolLine } from '../src/lib/request-log.ts';
import { serveMcp, serverOptions } from '../src/lib/mcp-serve.ts';
import { registeredTools, wrapToolHandler } from '../src/lib/registered-tools.ts';
import { countedCall } from '../src/lib/usage.ts';
import { chooseBrain } from '../src/lib/orgs.ts';
import { replyChars } from '../src/lib/call-log.ts';
import { checker } from './check.ts';

const { check, done } = checker('preamble checks');

const req = (method: string, id: number | string = 1) =>
	JSON.stringify({ jsonrpc: '2.0', id, method, params: {} });
const note = (method: string) => JSON.stringify({ jsonrpc: '2.0', method });

// ---------------------------------------------------------------------------
// peekJsonRpc: read the payload without consuming it
// ---------------------------------------------------------------------------
console.log('\npeekJsonRpc');
{
	const one = peekJsonRpc(req('tools/call', 7));
	check(
		'a single request yields its method and id',
		one.methods[0] === 'tools/call' && one.id === 7
	);
	check('…and reports itself parsed', one.parsed);

	const batch = peekJsonRpc(`[${req('initialize', 1)},${note('notifications/initialized')}]`);
	check('a batch yields every method', batch.methods.length === 2, batch.methods.join(','));
	check('…and the FIRST id present', batch.id === 1);

	const notif = peekJsonRpc(note('notifications/initialized'));
	check('a notification has no id', notif.id === null && notif.parsed);

	// The id is what lets a failure answer the caller at all, so a string id must
	// survive as a string: JSON-RPC allows either, and coercing one to a number
	// would address the reply to a request that does not exist.
	check('a string id stays a string', peekJsonRpc(req('ping', 'abc')).id === 'abc');

	// Anything unreadable must report itself unparsed rather than guess, because
	// every caller below treats "unparsed" as "assume the request needs everything".
	check('malformed JSON is unparsed', !peekJsonRpc('{not json').parsed);
	check('a bare scalar is unparsed', !peekJsonRpc('42').parsed);
	check('an empty body is unparsed', !peekJsonRpc('').parsed);
	check('null is unparsed', !peekJsonRpc('null').parsed);

	// A response-shaped body names no method. It must not throw, and must not
	// invent one.
	const resp = peekJsonRpc(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }));
	check('a response names no method', resp.parsed && resp.methods.length === 0);
}

// ---------------------------------------------------------------------------
// describeRequest: what the Worker logs about a refused or slow request
// ---------------------------------------------------------------------------
// The SDK's request schema is strict, so a client one protocol version ahead is
// answered 400 for a field the SDK has never seen, and the only way to learn WHICH
// field is a log line naming the message's shape. Names only: the body may carry a
// page's content or a token, and none of it may reach the log.
console.log('\ndescribeRequest');
{
	const secret = 'ghp_SECRETVALUE';
	const body = `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"x","arguments":{"t":"${secret}"}},"novel":"${secret}"}`;
	const peek = peekJsonRpc(body);
	check(
		"the peek records each message's top-level key names, sorted",
		JSON.stringify(peek.shapes) ===
			JSON.stringify([['id', 'jsonrpc', 'method', 'novel', 'params']]),
		JSON.stringify(peek.shapes)
	);
	const line = describeRequest(peek, {
		status: 400,
		ms: 1424.6,
		error: 'Parse error: Invalid JSON-RPC message'
	});
	check(
		'the line names the method, status, timing and shape',
		line ===
			'mcp 400 1425ms tools/call [id+jsonrpc+method+novel+params] Parse error: Invalid JSON-RPC message',
		line
	);
	check('and carries no value from the body', !line.includes(secret));
	check(
		'an unparsed body says so rather than crashing the log',
		describeRequest(peekJsonRpc('not json'), { status: 400, ms: 1 }) === 'mcp 400 1ms (unparsed) []'
	);
	check(
		'a batch lists every shape',
		peekJsonRpc(
			'[{"jsonrpc":"2.0","id":1,"method":"a"},{"jsonrpc":"2.0","method":"notifications/b"}]'
		).shapes.length === 2
	);
}

// ---------------------------------------------------------------------------
// needsBrainPreamble: the skip, in both directions
// ---------------------------------------------------------------------------
console.log('\nneedsBrainPreamble');
{
	const needs = (body: string) => needsBrainPreamble(peekJsonRpc(body));

	check('initialize skips it', !needs(req('initialize')));
	check('server/discover (the 2026-07-28 handshake) skips it', !needs(req('server/discover')));
	check('ping skips it', !needs(req('ping')));
	check('notifications/initialized skips it', !needs(note('notifications/initialized')));
	check(
		'a batch of only skippable methods skips it',
		!needs(`[${req('initialize')},${note('notifications/x')}]`)
	);

	// The other direction is the one that would silently break a feature rather
	// than slow one down: a brain's own tools/ pages are part of the list.
	check('tools/list NEEDS it', needs(req('tools/list')));
	check('tools/call NEEDS it', needs(req('tools/call')));
	check('resources/read NEEDS it', needs(req('resources/read')));
	check('prompts/list NEEDS it', needs(req('prompts/list')));

	// Conservative on both unknowns.
	check('an unrecognised method NEEDS it', needs(req('tools/something-new')));
	check('an unparsed body NEEDS it', needs('{not json'));
	check(
		'a batch mixing skippable and not NEEDS it',
		needs(`[${req('initialize')},${req('tools/list', 2)}]`)
	);
}

// ---------------------------------------------------------------------------
// jsonRpcError: the reply a preamble failure makes instead of nothing
// ---------------------------------------------------------------------------
console.log('\njsonRpcError');
{
	const parsed = JSON.parse(jsonRpcError(5, 'boom', 'a31bdcabeceabd1f'));
	check('is a JSON-RPC 2.0 envelope', parsed.jsonrpc === '2.0');
	check('answers the request it failed', parsed.id === 5);
	check('reports an internal error', parsed.error.code === -32603);
	check('carries the message', parsed.error.message === 'boom');
	// The ray id is the entire point: the report that opened issue #50 listed four
	// of them and there was no way to join them to anything we had logged.
	check('carries the ray id', parsed.error.data.ray === 'a31bdcabeceabd1f');

	const noRay = JSON.parse(jsonRpcError(null, 'boom'));
	check('omits data when there is no ray', noRay.error.data === undefined);
	check('a null id stays null', noRay.id === null);
}

// ---------------------------------------------------------------------------
// isHandshake and withFallback: the handshake's one lookup, bounded
// ---------------------------------------------------------------------------
console.log('\nisHandshake');
{
	const hs = (body: string) => isHandshake(peekJsonRpc(body));
	check('initialize is one', hs(req('initialize')));
	check('server/discover is one', hs(req('server/discover')));
	check(
		'a batch carrying initialize is one',
		hs(`[${req('initialize')},${note('notifications/x')}]`)
	);
	check('tools/list is not', !hs(req('tools/list')));
	check('ping is not', !hs(req('ping')));
	check('an unparsed body is not', !hs('{not json'));
}

console.log('\nwithFallback');
{
	const never = new Promise<string>(() => {});
	check(
		'a prompt result wins',
		(await withFallback(Promise.resolve('fresh'), 50, 'static')) === 'fresh'
	);
	const t0 = Date.now();
	check(
		'a result that never comes falls back',
		(await withFallback(never, 30, 'static')) === 'static'
	);
	check('...within the bound', Date.now() - t0 < 500, `${Date.now() - t0}ms`);
	let seen: unknown;
	const failed = await withFallback(Promise.reject(new Error('d1 down')), 50, 'static', (e) => {
		seen = e;
	});
	check('a rejection falls back', failed === 'static');
	check('...and is reported', seen instanceof Error && seen.message === 'd1 down');
	// A rejection after the bound must not escape as an unhandled one.
	let unhandled = false;
	const onUnhandled = () => {
		unhandled = true;
	};
	process.on('unhandledRejection', onUnhandled);
	const lateFail = new Promise<string>((_, rej) => setTimeout(() => rej(new Error('late')), 30));
	check('a late rejection falls back', (await withFallback(lateFail, 5, 'static')) === 'static');
	await new Promise((r) => setTimeout(r, 60));
	process.off('unhandledRejection', onUnhandled);
	check('...without an unhandled rejection', !unhandled);
}

// ---------------------------------------------------------------------------
// crashOf: an error without its message
// ---------------------------------------------------------------------------
console.log('\ncrashOf');
{
	const SECRET = 'PAGE-TEXT-SECRET';
	const plain = crashOf(new TypeError(`cannot read ${SECRET}`));
	check('names the type', plain.type === 'TypeError');
	check(
		'says where in the code it happened',
		plain.at.length > 0 && plain.at.some((f) => f.includes('test-preamble')),
		plain.at.join(' | ')
	);
	check('leaves the message out', !JSON.stringify(plain).includes(SECRET));

	const shaped = crashOf(new Error(`x\n    at ${SECRET} (wiki/a.md:1:2)\n    at ${SECRET}:3:4`));
	check('a message shaped like stack frames stays out', !JSON.stringify(shaped).includes(SECRET));
	check('...and the real frames are kept', shaped.at.length > 0);

	const edited = new Error('second');
	edited.stack = `Error: first\n    at ${SECRET} (a.js:1:2)`;
	check('a stack that disagrees with its message gives no frames', crashOf(edited).at.length === 0);

	const named = new Error('x');
	named.name = `${SECRET} spaced`;
	check('a name that is not an identifier is not logged', crashOf(named).type === 'Error');
	check(
		'a thrown string is only its type',
		JSON.stringify(crashOf(SECRET)) === '{"type":"string","at":[]}'
	);
}

// ---------------------------------------------------------------------------
// RequestLog: over a real dispatch, wrapped the way worker.ts wraps it
// ---------------------------------------------------------------------------
console.log('\nRequestLog');
{
	const SECRET = 'PAGE-TEXT-SECRET';
	let clock = 1000;
	const lines: { line: LogLine; level: string }[] = [];
	const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

	async function send(calls: { name: string; arguments: unknown }[]): Promise<ToolLine[]> {
		lines.length = 0;
		const body = JSON.stringify(
			calls.map((params, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params }))
		);
		const log = new RequestLog(
			(line, level) => void lines.push({ line, level }),
			() => clock
		);
		clock += 700; // resolving the brain
		const server = new McpServer({ name: 'log-probe', version: '0' }, serverOptions(''));
		const word = z.object({ word: z.string() });
		server.registerTool('read_it', { inputSchema: word }, async ({ word }) => text(`${word}!`));
		server.registerTool('tool_acme', { inputSchema: word }, async () => text('ok'));
		server.registerTool('crash', { inputSchema: word }, async ({ word }) => {
			throw new TypeError(word);
		});
		server.registerTool('lost', { inputSchema: word }, async ({ word }) => {
			chooseBrain([], { brain: word });
			return text('unreachable');
		});
		const registered = registeredTools(server);
		for (const [name, tool] of Object.entries(registered)) {
			wrapToolHandler(tool, (handler) =>
				countedCall(handler, {
					after: (ok, reason, result, error) =>
						log.tool(name, {
							brain: 'b1',
							ok,
							reason,
							ms: 5,
							outChars: replyChars(result),
							error
						})
				})
			);
		}
		log.ready();
		const request = new Request('http://log.test/mcp', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream'
			},
			body
		});
		const { response } = await serveMcp(request, server);
		check('  answered', response.status === 200, `${response.status} ${await response.text()}`);
		log.answered(peekJsonRpc(body), (name) => Object.hasOwn(registered, name));
		return lines.map((l) => l.line as ToolLine);
	}

	const [ok, ...extra] = await send([{ name: 'read_it', arguments: { word: SECRET } }]);
	check(
		'a call is one line: tool, brain, outcome, times and size',
		extra.length === 0 &&
			JSON.stringify(ok) ===
				JSON.stringify({
					event: 'tool',
					tool: 'read_it',
					brain: 'b1',
					ok: true,
					prepMs: 700,
					ms: 5,
					outChars: SECRET.length + 1
				}),
		JSON.stringify(ok)
	);

	const [crash] = await send([{ name: 'crash', arguments: { word: SECRET } }]);
	check(
		'a crash carries its type and place',
		crash.crash?.type === 'TypeError' && !!crash.crash.at[0]
	);
	check('...at error level, which Workers Issues groups', lines[0].level === 'error');
	check('...and never its message', !JSON.stringify(crash).includes(SECRET));

	const [lost] = await send([{ name: 'lost', arguments: { word: SECRET } }]);
	check(
		'naming no reachable brain is a refusal, not a crash',
		lost.reason === 'not_found' && !lost.crash && lines[0].level === 'log',
		JSON.stringify(lost)
	);

	const [bad, ...more] = await send([{ name: 'read_it', arguments: { nope: SECRET } }]);
	check(
		'arguments the SDK refuses before the handler are still logged',
		more.length === 0 && bad?.tool === 'read_it' && !bad.ok && bad.reason === 'invalid',
		JSON.stringify(bad)
	);
	check('...without them', !JSON.stringify(bad).includes(SECRET));

	const [unknown] = await send([{ name: SECRET, arguments: {} }]);
	check('a tool name nothing registered is not repeated', unknown?.tool === 'unknown');

	const [custom] = await send([{ name: 'tool_acme', arguments: { word: 'x' } }]);
	check("a brain's own tool is logged without its name", custom.tool === 'custom');

	const both = await send([
		{ name: 'read_it', arguments: { word: 'x' } },
		{ name: 'read_it', arguments: {} }
	]);
	check(
		'a batch logs each call once, answered and refused',
		both.length === 2 && both.filter((l) => l.ok).length === 1,
		JSON.stringify(both)
	);

	lines.length = 0;
	const dying = new RequestLog(
		(line, level) => void lines.push({ line, level }),
		() => clock
	);
	clock += 40;
	dying.failed(peekJsonRpc(req('tools/call')), new Error(SECRET), 'ray1');
	const died = lines[0].line;
	check(
		'a request that fails outside every tool is logged, with its ray id',
		died.event === 'request_failed' && died.ray === 'ray1' && died.ms === 40
	);
	check(
		'...at error level, without the message',
		lines[0].level === 'error' && !JSON.stringify(died).includes(SECRET)
	);

	let threw = false;
	try {
		new RequestLog(() => {
			throw new Error('sink');
		}).tool('x', { ok: true, ms: 0, outChars: 0 });
	} catch {
		threw = true;
	}
	check('a log that throws never reaches the caller', !threw);
}

done();
