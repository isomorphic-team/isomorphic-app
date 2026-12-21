// Golden test for the deploy-time smoke check (scripts/smoke.ts).
//
// This battery exists because the smoke check is the thing that DECIDES whether a
// merge stays in production. Both of its failure directions are expensive and neither
// is visible from a green pipeline:
//
//   too strict -> every healthy deploy is rolled back, and `main` stops shipping
//   too loose  -> a broken version passes and the rollback never fires
//
// So the cases below are mostly BAD origins, asserting that each one is caught and
// named. Everything runs against a stub fetch: no network, no credentials, and no
// dependence on production being up while a contributor runs `pnpm test`.
//
// The second half checks the WIRING in .github/workflows/deploy.yml. The assertions
// themselves being right is only half of a working safety valve; the other half is the
// step conditions that decide when they run and what happens after one fails, and those
// are read rather than executed until a deploy actually goes wrong. A single `always()`
// added to the promote step would silently promote a version that had just failed its
// pre-promotion check, and nothing else in this repo would notice.
//
//   pnpm test:smoke

import { readFileSync } from 'node:fs';
import { register } from 'node:module';

import {
	smokeOrigin,
	waitForOrigin,
	allPassed,
	parseArgs,
	SETTLE,
	type Check,
	type WaitOptions
} from './smoke.ts';

const ORIGIN = 'https://example.workers.dev';

import { checker } from './check.ts';
import { parseJsonc } from './preview.ts';
import { onlyAccount, schedulesRequest } from './schedules.ts';

const { check, done } = checker('smoke checks');

/** A response shaped like the one the named route really returns (verified against prod). */
type Routes = Record<string, () => Response>;

function healthyRoutes(origin = ORIGIN): Routes {
	return {
		'GET /health': () => new Response('ok', { status: 200 }),
		'POST /mcp': () =>
			new Response(JSON.stringify({ error: 'invalid_token' }), {
				status: 401,
				headers: {
					'www-authenticate': `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`
				}
			}),
		'GET /.well-known/oauth-protected-resource/mcp': () =>
			new Response(
				JSON.stringify({
					resource: `${origin}/mcp`,
					authorization_servers: [origin],
					bearer_methods_supported: ['header']
				}),
				{ status: 200 }
			),
		'GET /b/example/brain': () =>
			new Response(null, {
				status: 302,
				headers: { location: `${origin}/auth/signin?callbackUrl=%2Fb%2Fexample%2Fbrain` }
			}),
		'GET /.well-known/oauth-authorization-server': () =>
			new Response(
				JSON.stringify({
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					registration_endpoint: `${origin}/register`
				}),
				{ status: 200 }
			)
	};
}

/** Build a fetch that serves `routes`, with any override replacing one route. */
function stubFetch(routes: Routes) {
	return async (url: string, init?: RequestInit) => {
		const key = `${init?.method ?? 'GET'} ${new URL(url).pathname}`;
		const route = routes[key];
		if (!route) throw new Error(`unstubbed route ${key}`);
		return route();
	};
}

function withRoute(over: Routes, origin = ORIGIN): Routes {
	return { ...healthyRoutes(origin), ...over };
}

async function run(routes: Routes) {
	return smokeOrigin(ORIGIN, stubFetch(routes));
}

function named(checks: Check[], fragment: string): Check {
	const found = checks.find((c) => c.name.includes(fragment));
	if (!found) throw new Error(`no check named like ${fragment}`);
	return found;
}

console.log('\na healthy origin passes every assertion');
{
	const checks = await run(healthyRoutes());
	check('five checks ran', checks.length === 5, `got ${checks.length}`);
	check('all passed', allPassed(checks), JSON.stringify(checks.filter((c) => !c.ok)));
}

console.log('\nthe Worker did not boot');
{
	const checks = await run(
		withRoute({ 'GET /health': () => new Response('error', { status: 500 }) })
	);
	check('a 500 on /health fails', !named(checks, '/health').ok);
	check('the other four are still evaluated', checks.length === 5);
	check('the failure names the status', named(checks, '/health').detail?.includes('500') === true);
}
{
	const checks = await run(
		withRoute({ 'GET /health': () => new Response('<!doctype html>', { status: 200 }) })
	);
	check('a 200 with the wrong body fails', !named(checks, '/health').ok);
}

console.log('\nthe OAuth surface is the assertion that matters most');
{
	// The regression this catches: an unauthenticated caller reaching the tools.
	// The challenge header is deliberately VALID here so that the status assertion is
	// the only thing that can catch it. With the header missing too, this case passes
	// even when the status check is deleted, and the assertion is untested.
	const checks = await run(
		withRoute({
			'POST /mcp': () =>
				new Response('{}', { status: 200, headers: { 'www-authenticate': 'Bearer realm="OAuth"' } })
		})
	);
	check('an unauthenticated 200 on /mcp FAILS', !named(checks, 'POST /mcp').ok);
	check(
		'and says it expected a 401',
		named(checks, 'POST /mcp').detail?.includes('expected 401') === true
	);
}
{
	const checks = await run(withRoute({ 'POST /mcp': () => new Response('{}', { status: 401 }) }));
	check('a 401 with no WWW-Authenticate fails', !named(checks, 'POST /mcp').ok);
	check(
		'and says which half was missing',
		named(checks, 'POST /mcp').detail?.includes('WWW-Authenticate') === true
	);
}
{
	const checks = await run(
		withRoute({
			'POST /mcp': () =>
				new Response('{}', { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } })
		})
	);
	check('a non-Bearer challenge fails', !named(checks, 'POST /mcp').ok);
}
{
	const checks = await run(withRoute({ 'POST /mcp': () => new Response('', { status: 500 }) }));
	check('a 500 on /mcp fails', !named(checks, 'POST /mcp').ok);
}

console.log('\nmetadata must point back at the origin that served it');
{
	// A version serving another deployment's metadata: the shape is valid, the
	// identity is wrong, and a host following it would authenticate elsewhere.
	// The two fields are wrong SEPARATELY, one case each. Making both foreign at once
	// lets either assertion cover for the other's deletion.
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-protected-resource/mcp': () =>
				new Response(
					JSON.stringify({
						resource: 'https://other.example/mcp',
						authorization_servers: [ORIGIN]
					}),
					{ status: 200 }
				)
		})
	);
	check('a foreign resource url fails on its own', !named(checks, 'protected-resource').ok);
	check(
		'and names the resource',
		named(checks, 'protected-resource').detail?.includes('other.example') === true
	);
}
{
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-protected-resource/mcp': () =>
				new Response(
					JSON.stringify({
						resource: `${ORIGIN}/mcp`,
						authorization_servers: ['https://other.example']
					}),
					{ status: 200 }
				)
		})
	);
	check('a foreign authorization server fails on its own', !named(checks, 'protected-resource').ok);
}
{
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-protected-resource/mcp': () =>
				new Response(JSON.stringify({ resource: `${ORIGIN}/mcp` }), { status: 200 })
		})
	);
	check('a missing authorization_servers list fails', !named(checks, 'protected-resource').ok);
}
{
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-authorization-server': () =>
				new Response(
					JSON.stringify({
						issuer: ORIGIN,
						authorization_endpoint: `${ORIGIN}/authorize`,
						token_endpoint: 'https://other.example/token',
						registration_endpoint: `${ORIGIN}/register`
					}),
					{ status: 200 }
				)
		})
	);
	check('one foreign endpoint among three fails', !named(checks, 'authorization-server').ok);
	check(
		'and names the offending key',
		named(checks, 'authorization-server').detail?.includes('token_endpoint') === true
	);
}
{
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-authorization-server': () =>
				new Response(
					JSON.stringify({ issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/authorize` }),
					{
						status: 200
					}
				)
		})
	);
	check('a missing endpoint fails', !named(checks, 'authorization-server').ok);
}
{
	// Issuer wrong, all three endpoints right: only the issuer assertion can catch it.
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-authorization-server': () =>
				new Response(
					JSON.stringify({
						issuer: 'https://other.example',
						authorization_endpoint: `${ORIGIN}/authorize`,
						token_endpoint: `${ORIGIN}/token`,
						registration_endpoint: `${ORIGIN}/register`
					}),
					{ status: 200 }
				)
		})
	);
	check('a foreign issuer fails on its own', !named(checks, 'authorization-server').ok);
	check(
		'and names the issuer',
		named(checks, 'authorization-server').detail?.includes('issuer') === true
	);
}

console.log('\nthe web app hands its shell to a stranger');
{
	const shell = () => new Response('<!doctype html><html>', { status: 200 });
	const checks = await run(withRoute({ 'GET /b/example/brain': shell }));
	check('a 200 on /b/ fails', !named(checks, '/b/').ok);
	check('the failure names the status', named(checks, '/b/').detail?.includes('200') === true);
}
{
	// A redirect somewhere other than sign-in, or to another origin, is not a
	// session check: the first is a route that lost its way, the second an open
	// redirect.
	const checks = await run(
		withRoute({
			'GET /b/example/brain': () =>
				new Response(null, { status: 302, headers: { location: `${ORIGIN}/health` } })
		})
	);
	check('a redirect that is not to sign-in fails', !named(checks, '/b/').ok);
	const off = await run(
		withRoute({
			'GET /b/example/brain': () =>
				new Response(null, {
					status: 302,
					headers: { location: 'https://elsewhere.example/auth/signin' }
				})
		})
	);
	check('an off-origin redirect fails', !named(off, '/b/').ok);
	check('and says so', named(off, '/b/').detail?.includes('off-origin') === true);
}
{
	// Not mounted at all. Static mode has no browser session, so the route does not
	// exist there, and this script gates those deploys too.
	const checks = await run(
		withRoute({ 'GET /b/example/brain': () => new Response('not found', { status: 404 }) })
	);
	check('a 404 passes: the route is optional, serving the shell is not', named(checks, '/b/').ok);
	const err = await run(
		withRoute({ 'GET /b/example/brain': () => new Response('boom', { status: 500 }) })
	);
	check('a 500 fails', !named(err, '/b/').ok);
}

console.log('\na broken response is a failed check, never a thrown error');
{
	// Cloudflare's own error pages are HTML. Parsing one must not crash the run,
	// because a crashed run reports nothing and rolls back nothing.
	const checks = await run(
		withRoute({
			'GET /.well-known/oauth-protected-resource/mcp': () =>
				new Response('<html>1101 Worker threw exception</html>', { status: 200 })
		})
	);
	check('unparseable JSON fails without throwing', !named(checks, 'protected-resource').ok);
	check(
		'and quotes what came back',
		named(checks, 'protected-resource').detail?.includes('not JSON') === true
	);
}
{
	const throwing = async () => {
		throw new Error('ECONNREFUSED');
	};
	const checks = await smokeOrigin(ORIGIN, throwing);
	check(
		'a connection error fails all five without throwing',
		checks.length === 5 && checks.every((c) => !c.ok)
	);
}

console.log('\nallPassed does not call an empty run a success');
check('no checks is not a pass', !allPassed([]));
check(
	'one failure sinks the set',
	!allPassed([
		{ name: 'a', ok: true },
		{ name: 'b', ok: false }
	])
);

console.log('\nwaitForOrigin gives a cold start time to answer');
{
	let calls = 0;
	const flaky = async () => {
		calls++;
		if (calls < 3) throw new Error('DNS not ready');
		return new Response('ok', { status: 200 });
	};
	const up = await waitForOrigin(ORIGIN, {
		attempts: 5,
		delayMs: 0,
		fetchImpl: flaky,
		sleep: async () => {}
	});
	check('it retries past a cold start', up && calls === 3, `up=${up} calls=${calls}`);
}
{
	let calls = 0;
	const dead = async () => {
		calls++;
		return new Response('', { status: 503 });
	};
	const up = await waitForOrigin(ORIGIN, {
		attempts: 4,
		delayMs: 0,
		fetchImpl: dead,
		sleep: async () => {}
	});
	check('it gives up rather than hanging', !up, `up=${up}`);
	check('it used every attempt and no more', calls === 4, `calls=${calls}`);
}

console.log('\na new version that is only intermittently available has to settle');
{
	/** Wait on an origin whose nth request gets `answer(n, elapsed ms)`, on a fake clock. */
	const waitOn = async (
		answer: (call: number, elapsedMs: number) => number,
		opts: WaitOptions,
		requestMs = 0
	) => {
		let calls = 0;
		let clock = 0;
		const up = await waitForOrigin(ORIGIN, {
			...opts,
			now: () => clock,
			sleep: async (ms) => void (clock += ms),
			fetchImpl: async () => {
				calls++;
				clock += requestMs;
				const status = answer(calls, clock);
				if (status === 0) throw new Error('connection reset');
				return new Response('', { status });
			}
		});
		return { up, calls, clock, seen: `up=${up} calls=${calls} clock=${clock}` };
	};
	const MINUTE = 60_000;

	const flapping = await waitOn((n) => (n % 12 === 0 ? 200 : 500), SETTLE);
	check('one 200 in twelve never counts as settled', !flapping.up, flapping.seen);
	const mostlyUp = await waitOn((n) => (n % SETTLE.consecutive === 0 ? 500 : 200), SETTLE);
	check('nor do 200s that a 500 keeps interrupting', !mostlyUp.up, mostlyUp.seen);
	const dropping = await waitOn((n) => (n % SETTLE.consecutive === 0 ? 0 : 200), SETTLE);
	check('nor ones a dropped connection interrupts', !dropping.up, dropping.seen);

	const settles = await waitOn((n, ms) => (ms >= 17 * MINUTE || n % 12 === 0 ? 200 : 500), SETTLE);
	check(
		'a version that settles 17 minutes after its upload passes',
		settles.up && settles.clock >= 17 * MINUTE,
		settles.seen
	);
	const healthy = await waitOn(() => 200, SETTLE);
	check(
		'a healthy one passes on exactly the required streak, within 30 seconds',
		healthy.up && healthy.calls === SETTLE.consecutive && healthy.clock <= 30_000,
		healthy.seen
	);

	const broken = await waitOn(() => 500, SETTLE);
	check(
		'a broken one fails at the bound, and not before it',
		!broken.up && broken.clock <= SETTLE.timeoutMs && broken.clock > SETTLE.timeoutMs - MINUTE,
		broken.seen
	);
	// Every request running to its own timeout must not stretch the wait: the bound is time.
	const hanging = await waitOn(() => 0, SETTLE, 10_000);
	check(
		'requests that hang do not stretch the bound',
		!hanging.up && hanging.clock <= SETTLE.timeoutMs + 10_000,
		hanging.seen
	);

	// The production smoke, whose failure is what triggers the rollback.
	const production = await waitOn(() => 500, {});
	check(
		'the default wait still gives up within 30 seconds',
		!production.up && production.calls === 10 && production.clock <= 30_000,
		production.seen
	);
	const first = await waitOn((n) => (n === 2 ? 200 : 500), {});
	check('and still accepts the first 200', first.up && first.calls === 2, first.seen);
}
{
	const plain = parseArgs([ORIGIN]);
	check(
		'without a flag the CLI uses the default wait',
		plain?.baseUrl === ORIGIN && Object.keys(plain.wait).length === 0
	);
	const settle = parseArgs(['--settle', ORIGIN]);
	check('--settle selects the longer one', settle?.baseUrl === ORIGIN && settle.wait === SETTLE);
	check(
		'anything else is refused, so a misspelled flag fails the step',
		[[], ['--settle'], ['--setle', ORIGIN], [ORIGIN, '--settle']].every((a) => !parseArgs(a))
	);
}

// ---------------------------------------------------------------------------
// The real OAuth provider, built the way the Worker builds it.
// ---------------------------------------------------------------------------
//
// The stubs above pin what the checks assert; this pins that the provider the Worker
// ships answers them. The package binds tokens to one resource fixed at construction,
// and the pre-promotion smoke runs on a version preview URL, so a provider tied to one
// hostname fails there and every deploy rolls back.

console.log('\nthe real OAuth provider passes on any serving origin');
{
	// The package imports `cloudflare:workers`, which only the Workers runtime resolves.
	register(
		'data:text/javascript,' +
			encodeURIComponent(
				`export async function resolve(specifier, context, next) {
					if (specifier === 'cloudflare:workers')
						return { url: 'data:text/javascript,export class WorkerEntrypoint {}', shortCircuit: true };
					return next(specifier, context);
				}`
			)
	);
	const { oauthProviderForOrigin } = await import('../src/lib/oauth-provider.ts');
	const providerFor = oauthProviderForOrigin<Record<string, unknown>>({
		apiHandler: { fetch: async () => new Response('reached the tools', { status: 200 }) },
		defaultHandler: {
			fetch: async (request: Request) => {
				const url = new URL(request.url);
				if (url.pathname === '/health') return new Response('ok');
				return new Response(null, {
					status: 302,
					headers: { location: `${url.origin}/auth/signin` }
				});
			}
		},
		authorizeEndpoint: '/authorize',
		tokenEndpoint: '/token',
		clientRegistrationEndpoint: '/register'
	});
	const kv = new Map<string, string>();
	const env = {
		OAUTH_KV: {
			get: async (key: string, type?: string) => {
				const value = kv.get(key) ?? null;
				return value !== null && type === 'json' ? JSON.parse(value) : value;
			},
			put: async (key: string, value: string) => void kv.set(key, value),
			delete: async (key: string) => void kv.delete(key),
			list: async () => ({ keys: [], list_complete: true })
		}
	};
	const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} };
	for (const origin of [
		'https://brain.example.com',
		'https://0123abcd-example-brain.example.workers.dev',
		'http://localhost:8787'
	]) {
		let checks: Check[] = [];
		try {
			checks = await smokeOrigin(origin, (url, init) =>
				providerFor(new URL(url).origin).fetch(new Request(url, init), env, ctx as never)
			);
		} catch (err) {
			checks = [{ name: 'provider construction', ok: false, detail: String(err) }];
		}
		check(
			`${origin} passes every check`,
			checks.length === 5 && allPassed(checks),
			JSON.stringify(checks.filter((c) => !c.ok))
		);
	}
	check(
		'one provider per origin, reused',
		providerFor('https://brain.example.com') === providerFor('https://brain.example.com')
	);
}

// ---------------------------------------------------------------------------
// The deploy workflow's wiring.
// ---------------------------------------------------------------------------

type Step = { name: string; id?: string; if?: string; continueOnError: boolean; body: string };

/**
 * Split a workflow job into steps. Deliberately a small parser over the raw file rather
 * than a YAML dependency added for one test: the file is ours, its shape is stable, and
 * the alternative is a package in the tree to read four fields.
 */
function parseSteps(yaml: string): Step[] {
	const lines = yaml.split('\n');
	const steps: Step[] = [];
	let current: string[] | null = null;
	for (const line of lines) {
		if (/^\s{6}- name:/.test(line)) {
			if (current) steps.push(toStep(current));
			current = [line];
		} else if (current) {
			// A new list item at the step indent ends the current step.
			if (/^\s{0,6}\S/.test(line) && !/^\s{7,}/.test(line) && line.trim() !== '') {
				steps.push(toStep(current));
				current = null;
			} else current.push(line);
		}
	}
	if (current) steps.push(toStep(current));
	return steps;
}

function toStep(lines: string[]): Step {
	const body = lines.join('\n');
	const field = (key: string) => body.match(new RegExp(`^\\s+${key}:\\s*(.+)$`, 'm'))?.[1]?.trim();
	return {
		name: field('name') ?? '',
		id: field('id'),
		if: field('if'),
		continueOnError: field('continue-on-error') === 'true',
		body
	};
}

const deployYml = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const steps = parseSteps(deployYml);
const byId = (id: string) => steps.find((s) => s.id === id);

console.log('\nthe deploy workflow is wired so the valve can fire');
check('the workflow parsed into steps', steps.length > 5, `got ${steps.length}`);

{
	// The premise of the whole change: `wrangler deploy` uploads and shifts traffic in one
	// step, which leaves nothing to roll back to.
	//
	// Comment lines are stripped first. The header of that workflow explains at length why
	// it no longer calls `wrangler deploy`, and matching prose that says a thing is not
	// done is how a wiring test ends up asserting the opposite of what it means. Note the
	// word boundary too: `wrangler deployments status` is a read and must not trip this.
	//
	// The objects Worker is the one exception: Durable Object migrations apply only through
	// `wrangler deploy`. So every `wrangler deploy` must target its config, by `-c`.
	const commands = deployYml
		.split('\n')
		.filter((line) => !/^\s*#/.test(line))
		.join('\n');
	const deploys = [...commands.matchAll(/wrangler deploy\b([^\n&;|]*)/g)].map((m) => m[1]);
	check(
		'every `wrangler deploy` targets the objects Worker, never the MCP Worker',
		deploys.length > 0 &&
			deploys.every((args) => /(^|\s)-c wrangler\.objects\.jsonc(\s|$)/.test(args)) &&
			!/pnpm worker:deploy/.test(commands),
		JSON.stringify(deploys)
	);
	check('it uploads a version', /wrangler versions upload/.test(deployYml));
	check('it promotes explicitly', /wrangler versions deploy/.test(deployYml));
	check('it can roll back', /wrangler rollback/.test(deployYml));
}

{
	const live = byId('live');
	const upload = byId('upload');
	check('the rollback target is recorded', live !== undefined);
	check('and recorded BEFORE the upload', steps.indexOf(live!) < steps.indexOf(upload!));
}

{
	// The objects Worker implements the classes the uploaded version binds, so it is live
	// first, and its rollback target is read before it changes.
	const live = byId('live');
	const objects = byId('objects');
	const upload = byId('upload');
	check(
		'the objects Worker deploys before the version that binds it is uploaded',
		objects !== undefined && steps.indexOf(objects) < steps.indexOf(upload!)
	);
	check(
		'with its own config',
		/wrangler deploy -c wrangler\.objects\.jsonc/.test(objects?.body ?? ''),
		objects?.body
	);
	check(
		'after its live version is recorded',
		live !== undefined &&
			/objects_previous=/.test(live.body) &&
			steps.indexOf(live) < steps.indexOf(objects!)
	);
	const back = byId('objects_rollback');
	check(
		'any failure after it deployed rolls it back, a failed production smoke included',
		/failure\(\)/.test(back?.if ?? '') &&
			/steps\.smoke\.outcome\s*==\s*'failure'/.test(back?.if ?? '') &&
			/steps\.objects\.outcome\s*==\s*'success'/.test(back?.if ?? '') &&
			/steps\.live\.outputs\.objects_previous\s*!=\s*''/.test(back?.if ?? ''),
		back?.if
	);
	// Cloudflare refuses a rollback across a Durable Object class change. A step that
	// failed there without continue-on-error would skip the verify step after it.
	check(
		'a refused objects rollback does not skip the verification',
		back?.continueOnError === true
	);
	check(
		'and says the objects Worker was not rolled back',
		/if ! pnpm exec wrangler rollback[\s\S]*NOT rolled back[\s\S]*exit 1/.test(back?.body ?? ''),
		back?.body
	);
	check(
		'to its recorded version, before the rollback is verified',
		/steps\.live\.outputs\.objects_previous.*-c wrangler\.objects\.jsonc/.test(back?.body ?? '') &&
			steps.indexOf(back!) < steps.findIndex((s) => /steps\.rollback\.outcome/.test(s.if ?? '')),
		back?.body
	);
}

{
	const promote = byId('promote');
	check('there is a promote step', promote !== undefined);
	// This is the assertion that protects the pre-promotion check. A status function in
	// this condition would run the promote even after the pre-check failed, which is the
	// exact failure the check exists to prevent.
	const forced = /always\(|failure\(|cancelled\(/.test(promote?.if ?? '');
	check('promote does not force itself past a failed pre-check', !forced, promote?.if);
}

{
	const smoke = byId('smoke');
	check('there is a production smoke step', smoke !== undefined);
	// Without continue-on-error the job stops here and the rollback below never runs,
	// leaving the bad version serving traffic. This one line is the valve.
	check('the production smoke does not end the job', smoke?.continueOnError === true);
	check('it checks the configured public origin', /PUBLIC_BASE_URL/.test(smoke?.body ?? ''));
	check('it runs the tested script', /scripts\/smoke\.ts/.test(smoke?.body ?? ''));
}

{
	const presmoke = byId('presmoke');
	check(
		'the pre-promotion smoke waits for the version to settle',
		/scripts\/smoke\.ts --settle "\$\{\{ steps\.upload\.outputs\.preview \}\}"/.test(
			presmoke?.body ?? ''
		),
		presmoke?.body
	);
	check(
		'and its failure stops the job before the promote',
		presmoke?.continueOnError === false && steps.indexOf(presmoke) < steps.indexOf(byId('promote')!)
	);
	// A longer wait on production is a longer outage before the rollback.
	const settling = steps.filter((s) => /^\s*(run:.*|if .*|pnpm .*)--settle/m.test(s.body));
	check(
		'no other step takes the longer wait',
		settling.length === 1 && settling[0] === presmoke,
		settling.map((s) => s.name).join(', ')
	);
	// A timed-out job is cancelled, and the rollback steps do not run in a cancelled job.
	const jobMinutes = Number(deployYml.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
	check(
		'the job timeout leaves 10 minutes around that wait',
		jobMinutes * 60_000 - SETTLE.timeoutMs >= 10 * 60_000,
		`timeout-minutes ${jobMinutes}`
	);
}

{
	const rollback = byId('rollback');
	check('there is a rollback step', rollback !== undefined);
	// `outcome` is the pre-continue-on-error result; `conclusion` would be 'success' on a
	// step that failed under continue-on-error, so a rollback keyed on it never fires.
	check(
		'the rollback keys on the smoke step OUTCOME',
		/steps\.smoke\.outcome\s*==\s*'failure'/.test(rollback?.if ?? ''),
		rollback?.if
	);
	check(
		'and does not attempt a rollback with no recorded target',
		/steps\.live\.outputs\.previous\s*!=\s*''/.test(rollback?.if ?? ''),
		rollback?.if
	);
	check(
		'it rolls back to the recorded version',
		/steps\.live\.outputs\.previous/.test(rollback?.body ?? '')
	);
}

{
	// A rolled-back deploy that reports green is the worst outcome available: production
	// is on old code and the pipeline says everything is fine.
	const failing = steps.filter(
		(s) => /steps\.smoke\.outcome\s*==\s*'failure'/.test(s.if ?? '') && /exit 1/.test(s.body)
	);
	check('a failed smoke check turns the run red', failing.length > 0);
}

console.log('\nthe cron schedule is set from the config, after the deploy is known good');
{
	const template = parseJsonc(
		readFileSync(new URL('../wrangler.template.jsonc', import.meta.url), 'utf8')
	) as { triggers?: { crons?: string[] } };
	const ACCOUNT = '0123456789abcdef0123456789abcdef';
	const req = schedulesRequest({ ...template, name: 'acme-mcp' }, ACCOUNT);
	check(
		'the request names the Worker and carries the schedules the template declares',
		req.url ===
			`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/acme-mcp/schedules` &&
			req.body.length > 0 &&
			JSON.stringify(req.body) ===
				JSON.stringify(template.triggers?.crons?.map((cron) => ({ cron }))),
		JSON.stringify(req)
	);
	const refuses = (config: unknown, account: string | undefined) => {
		try {
			schedulesRequest(config, account);
			return false;
		} catch {
			return true;
		}
	};
	check(
		'nothing is sent without a Worker name, an account, or a list of schedules',
		refuses({ triggers: { crons: ['* * * * *'] } }, ACCOUNT) &&
			refuses({ name: 'w', triggers: { crons: ['* * * * *'] } }, undefined) &&
			refuses({ name: 'w' }, ACCOUNT) &&
			refuses({ name: 'w', triggers: { crons: 'hourly' } }, ACCOUNT)
	);
	check(
		'nor with a name or a schedule that is not one',
		refuses({ name: 'w/../other', triggers: { crons: ['* * * * *'] } }, ACCOUNT) &&
			refuses({ name: 'w', triggers: { crons: ['* * * * *"}, {"x": "y'] } }, ACCOUNT) &&
			refuses({ name: 'w', triggers: { crons: [''] } }, ACCOUNT)
	);
	check(
		'an empty list is a request that clears the schedules',
		schedulesRequest({ name: 'w', triggers: { crons: [] } }, ACCOUNT).body.length === 0
	);
	const throwsOn = (listing: unknown) => {
		try {
			onlyAccount(listing);
			return false;
		} catch {
			return true;
		}
	};
	check(
		'with no account named, the one account the token reaches is used',
		onlyAccount({ result: [{ id: ACCOUNT, name: 'Acme' }] }) === ACCOUNT
	);
	check(
		'and with none, several, or no listing, nothing is guessed',
		throwsOn({ result: [] }) &&
			throwsOn({ result: [{ id: ACCOUNT }, { id: 'f'.repeat(32) }] }) &&
			throwsOn({}) &&
			throwsOn(null)
	);
	check(
		'an account id that is not one never reaches the request',
		refuses({ name: 'w', triggers: { crons: ['* * * * *'] } }, 'acct/../x')
	);

	const schedules = byId('schedules');
	const smoke = byId('smoke');
	const promote = byId('promote');
	check(
		'the workflow sets the schedule only after production passed its smoke check',
		schedules !== undefined &&
			/scripts\/schedules\.ts/.test(schedules.body) &&
			/steps\.smoke\.outcome\s*==\s*'success'/.test(schedules.if ?? '') &&
			steps.indexOf(schedules) > steps.indexOf(smoke!) &&
			steps.indexOf(schedules) > steps.indexOf(promote!),
		schedules?.if
	);
	check(
		'and a schedule that could not be set leaves the deploy standing',
		schedules?.continueOnError === true
	);
	const commands = deployYml
		.split('\n')
		.filter((line) => !/^\s*#/.test(line))
		.join('\n');
	check(
		'it never runs `wrangler triggers deploy`, which also sets workers.dev and preview URLs',
		!/wrangler triggers deploy/.test(commands)
	);
}

{
	const verify = steps.find((s) => /steps\.rollback\.outcome/.test(s.if ?? ''));
	check('the rollback is verified rather than assumed', verify !== undefined);
	check('and re-runs the checks against production', /scripts\/smoke\.ts/.test(verify?.body ?? ''));
}

done();
