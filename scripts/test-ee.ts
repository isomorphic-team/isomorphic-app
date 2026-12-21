// Golden test for the enterprise foundation: entitlements and the model gateway. No network:
// fetch is stubbed, and D1 runs the REAL migrations over node:sqlite.
//
//   pnpm test:ee
//
// What this exists to catch:
//
//   1. CONTENT REACHING A RETAINING ENDPOINT. Every request the gateway builds carries
//      `provider: { zdr: true, data_collection: 'deny' }`, and the request that reaches fetch
//      is that one, not a copy that lost it.
//   2. AN UNENTITLED ORG REACHING A MODEL. No key, no entitlement, an expired one, or a spent
//      cap each refuse, in that order, and a refused gateway never calls fetch.
//   3. THE CAP LEAKING. Spend is counted from the cost the provider reports, per org per UTC
//      month, re-checked before every call, and a cap set on the entitlement beats the default.
//   4. `pnpm entitle` WRITING SOMETHING ELSE. Its SQL grants and revokes one row, rejects an
//      unknown feature or a malformed org id, and escapes a note.
//   5. THE CORE CALLING INTO `ee/`. The entitlement read is in src/lib/ so core code can check
//      it; only the Worker's wiring may import from `ee/`.

import type { D1Database } from '@cloudflare/workers-types';
import { d1Index } from '../src/lib/brain-index.ts';
import { localD1 } from '../src/local/d1-sqlite.ts';
import { entitlementSql } from '../ee/entitlements.ts';
import {
	FEATURES,
	getEntitlement,
	hasFeature,
	isActive,
	listEntitledOrgs,
	type Entitlement
} from '../src/lib/entitlements.ts';
import {
	DEFAULT_MONTHLY_CAP_USD,
	GatewayRefused,
	ZDR_PROVIDER,
	chatRequest,
	decisionRequest,
	gatewayAccess,
	HAIKU_MODEL,
	JEV_MODEL,
	LUNA_MODEL,
	ModelUnavailable,
	haikuCostUsd,
	monthKey,
	openGateway,
	type Gateway
} from '../ee/review/gateway.ts';
import {
	JEV_CLAIM_PAGE_CHARS,
	JEV_CONFLICT_QUESTION,
	MISLEADING_QUESTION,
	STEP_TIME_MS,
	TRIAGE_SCHEMA,
	TRIAGE_SYSTEM,
	advanceConsolidation,
	blockShape,
	comparablePages,
	consolidationStepText,
	isDeprecated,
	isOtherPage,
	namePages,
	otherPage,
	otherPageId,
	pairQueues,
	acrossMemory,
	ACROSS_KIND,
	pagePath,
	passesScreen,
	planStep,
	readRun,
	relatedPages,
	runConsolidationStep,
	sendable,
	triageFindings,
	triagePrompt,
	type Claim,
	type PageText,
	type Proposal,
	type ConsolidationState
} from '../ee/review/consolidation.ts';
import {
	answerLinkedFindings,
	conflictKey,
	deleteFindings,
	readFindings,
	upsertFindings
} from '../src/lib/review-queue.ts';
import {
	LINKED_STATUS_RULE,
	lifecycleOf,
	linkedStatusPairs,
	pairId,
	pathMentions
} from '../ee/review/linked-status.ts';
import { AGAINST_ALL, type ComparedBrain } from '../src/lib/review-checks.ts';
import { ORG_PASS_EVERY_MS, ORG_PASS_NOW_STANDS_MS } from '../src/lib/org-pass.ts';
import { orgPassNowText, runOrgChecksNow, runOrgPass } from '../ee/review/org-pass.ts';
import type { QueueFinding } from '../src/lib/review-queue.ts';
import {
	continuePass,
	passItemKey,
	readPass,
	readPassItems,
	savePass,
	savePassItems,
	savePassStatement
} from '../src/lib/brain-pass.ts';
import { SNAPSHOT_BEGIN, SNAPSHOT_END } from '../src/lib/view-directives.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFolderAsBrain } from './local-brain.ts';

import { checker } from './check.ts';

const { check, done } = checker('ee checks');

const NOW = Date.UTC(2026, 8, 30, 12);
const DAY = 86_400_000;
const ent = (over: Partial<Entitlement> = {}): Entitlement => ({
	orgId: 'o1',
	feature: FEATURES.enterprise,
	source: 'manual',
	grantedAt: NOW - DAY,
	expiresAt: null,
	monthlyCapUsd: null,
	...over
});

console.log('\nrequests: zero data retention on every one (1)');
{
	const d = decisionRequest('state', { q: { type: 'noul', instructions: 'x' } });
	const c = chatRequest('sys', 'user', { type: 'object' });
	check(
		'the Jev request routes to ZDR only',
		JSON.stringify(d.provider) === JSON.stringify(ZDR_PROVIDER)
	);
	check(
		'the Luna request routes to ZDR only',
		JSON.stringify(c.provider) === JSON.stringify(ZDR_PROVIDER)
	);
	check(
		'ZDR is both zdr and data_collection deny',
		ZDR_PROVIDER.zdr === true && ZDR_PROVIDER.data_collection === 'deny'
	);
}

console.log('\naccess: refused in order (2)');
{
	const base = { hasKey: true, entitlement: ent() as Entitlement | null, spentUsd: 0, now: NOW };
	check('entitled, under cap: open', gatewayAccess(base).ok);
	const reason = (i: typeof base) => {
		const a = gatewayAccess(i);
		return a.ok ? 'ok' : a.reason;
	};
	check(
		'no key first, whatever else is true',
		reason({ ...base, hasKey: false, entitlement: null }) === 'no-key'
	);
	check('no entitlement', reason({ ...base, entitlement: null }) === 'not-entitled');
	check(
		'an expired entitlement',
		reason({ ...base, entitlement: ent({ expiresAt: NOW - 1 }) }) === 'not-entitled'
	);
	check('a future expiry is active', isActive(ent({ expiresAt: NOW + DAY }), NOW));
	check(
		'at the default cap',
		reason({ ...base, spentUsd: DEFAULT_MONTHLY_CAP_USD }) === 'over-cap'
	);
	check(
		"the entitlement's own cap beats the default (3)",
		reason({
			...base,
			entitlement: ent({ monthlyCapUsd: 100 }),
			spentUsd: DEFAULT_MONTHLY_CAP_USD
		}) === 'ok' &&
			reason({ ...base, entitlement: ent({ monthlyCapUsd: 1 }), spentUsd: 1 }) === 'over-cap'
	);
}

// A stubbed provider: records each request and answers with a fixed cost.
function stubFetch(cost: number) {
	const calls: { url: string; body: Record<string, unknown> }[] = [];
	const fn = (async (url: string, init: { body: string }) => {
		const body = JSON.parse(init.body) as Record<string, unknown>;
		calls.push({ url, body });
		const reply = String(url).endsWith('/alpha/decisions')
			? { answers: { q: { type: 'noul', noul: 0.9 } }, usage: { cost } }
			: { choices: [{ message: { content: '{"ok":true}' } }], usage: { cost } };
		return new Response(JSON.stringify(reply), { status: 200 });
	}) as unknown as typeof fetch;
	return { fn, calls };
}

console.log('\ngateway: entitlements, ZDR on the wire, spend (1, 2, 3)');
{
	const db = localD1(':memory:').db as unknown as D1Database;
	const now = () => NOW;

	const provider = stubFetch(0.5);
	const refused = await openGateway({ apiKey: 'k', db, orgId: 'o1', fetch: provider.fn, now });
	check('no entitlement row: refused', !refused.ok && refused.reason === 'not-entitled');
	const noKey = await openGateway({ apiKey: undefined, db, orgId: 'o1', fetch: provider.fn, now });
	check('no key: refused', !noKey.ok && noKey.reason === 'no-key');
	check('a refused gateway never called the provider', provider.calls.length === 0);

	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId: 'o1',
				feature: FEATURES.enterprise,
				source: 'manual',
				now: NOW,
				monthlyCapUsd: 1
			})
		)
		.run();
	check(
		'the granted row reads back',
		(await getEntitlement(db, 'o1', FEATURES.enterprise))?.monthlyCapUsd === 1
	);
	check('hasFeature sees it', await hasFeature(db, 'o1', FEATURES.enterprise, NOW));
	check('another org has nothing', !(await hasFeature(db, 'o2', FEATURES.enterprise, NOW)));

	const opened = await openGateway({ apiKey: 'k', db, orgId: 'o1', fetch: provider.fn, now });
	if (!opened.ok) throw new Error('expected an open gateway');
	const answers = await opened.gateway.decide!('state', { q: { type: 'noul', instructions: 'x' } });
	check('decide returns the answers', answers.value.q?.noul === 0.9);
	const reply = await opened.gateway.chatJson<{ ok: boolean }>('sys', 'user', { type: 'object' });
	check('chatJson parses the reply', reply.value.ok === true);
	check(
		'every request on the wire carried ZDR routing',
		provider.calls.length === 2 &&
			provider.calls.every((c) => JSON.stringify(c.body.provider) === JSON.stringify(ZDR_PROVIDER))
	);

	const row = await db
		.prepare('SELECT calls, cost_usd FROM model_usage_monthly WHERE org_id = ?1 AND month = ?2')
		.bind('o1', monthKey(NOW))
		.first<{ calls: number; cost_usd: number }>();
	check('spend is counted from the reported cost', row?.calls === 2 && row?.cost_usd === 1);

	let reason = '';
	try {
		await opened.gateway.decide!('state', {});
	} catch (e) {
		reason = e instanceof GatewayRefused ? e.reason : String(e);
	}
	check(
		'the cap is re-checked before each call',
		reason === 'over-cap' && provider.calls.length === 2
	);

	const nextMonth = await openGateway({
		apiKey: 'k',
		db,
		orgId: 'o1',
		fetch: provider.fn,
		now: () => NOW + 31 * DAY
	});
	check('a new UTC month starts from zero', nextMonth.ok);

	await db
		.prepare(entitlementSql({ kind: 'revoke', orgId: 'o1', feature: FEATURES.enterprise }))
		.run();
	check('revoke removes it', !(await hasFeature(db, 'o1', FEATURES.enterprise, NOW)));
}

console.log('\nThe core does not import from ee/ (5)');
{
	const root = new URL('../', import.meta.url);
	const importsEe = /from\s+'[^']*\/ee\/[^']*'/;
	const offenders = (readdirSync(new URL('src/', root), { recursive: true }) as string[])
		.filter((f) => f.endsWith('.ts') && f !== 'worker.ts')
		.filter((f) => importsEe.test(readFileSync(new URL('src/' + f, root), 'utf8')));
	check(
		`no file under src/ but worker.ts imports from ee/ (${offenders.join(', ')})`,
		!offenders.length
	);
	check(
		'the pattern sees the wiring in worker.ts',
		importsEe.test(readFileSync(new URL('src/worker.ts', root), 'utf8'))
	);
}

console.log('\npnpm entitle: the SQL (4)');
{
	const throws = (f: () => unknown) => {
		try {
			f();
			return false;
		} catch {
			return true;
		}
	};
	check(
		'an unknown feature is refused',
		throws(() => entitlementSql({ kind: 'revoke', orgId: 'o1', feature: 'everything' as never }))
	);
	check(
		'a malformed org id is refused',
		throws(() =>
			entitlementSql({ kind: 'revoke', orgId: "o1' OR 1=1 --", feature: FEATURES.enterprise })
		)
	);
	check(
		'a negative cap is refused',
		throws(() =>
			entitlementSql({
				kind: 'grant',
				orgId: 'o1',
				feature: FEATURES.enterprise,
				source: 'plan',
				now: NOW,
				monthlyCapUsd: -1
			})
		)
	);
	const db = localD1(':memory:').db as unknown as D1Database;
	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId: 'o1',
				feature: FEATURES.enterprise,
				source: 'trial',
				now: NOW,
				note: "Acme's trial"
			})
		)
		.run();
	const note = await db.prepare('SELECT note FROM org_entitlements').first<{ note: string }>();
	check('a note with a quote is escaped, not executed', note?.note === "Acme's trial");
	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId: 'o1',
				feature: FEATURES.enterprise,
				source: 'plan',
				now: NOW
			})
		)
		.run();
	const rows = (await db.prepare('SELECT source FROM org_entitlements').all<{ source: string }>())
		.results;
	check('granting again updates the one row', rows.length === 1 && rows[0].source === 'plan');
}

// A stubbed Anthropic API: answers each Messages request by `mode`, and records it.
function stubAnthropic(mode: () => 'ok' | 'refusal' | 429 | 402 | 529) {
	const calls: { url: string; body: Record<string, unknown>; key: string | null }[] = [];
	const fn = (async (url: string | URL | Request, init?: RequestInit) => {
		const href = String(url instanceof Request ? url.url : url);
		const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
		if (!href.startsWith('https://api.anthropic.com/')) {
			const reply = { choices: [{ message: { content: '{"ok":"luna"}' } }], usage: { cost: 0.01 } };
			calls.push({ url: href, body, key: null });
			return new Response(JSON.stringify(reply), { status: 200 });
		}
		const h = new Headers(init?.headers);
		const key = h.get('x-api-key') ?? h.get('authorization')?.replace(/^Bearer /, '') ?? null;
		calls.push({ url: href, body, key });
		const m = mode();
		const headers = { 'content-type': 'application/json', 'x-should-retry': 'false' };
		if (typeof m === 'number') {
			const type = { 429: 'rate_limit_error', 402: 'billing_error', 529: 'overloaded_error' }[m];
			return new Response(JSON.stringify({ type: 'error', error: { type, message: 'stub' } }), {
				status: m,
				headers
			});
		}
		const message = {
			id: 'msg_stub',
			type: 'message',
			role: 'assistant',
			model: HAIKU_MODEL,
			content: m === 'ok' ? [{ type: 'text', text: '{"ok":"haiku"}' }] : [],
			stop_reason: m === 'ok' ? 'end_turn' : 'refusal',
			stop_details: null,
			stop_sequence: null,
			usage: {
				input_tokens: 10_000,
				output_tokens: 2_000,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 0
			}
		};
		return new Response(JSON.stringify(message), { status: 200, headers });
	}) as unknown as typeof fetch;
	return { fn, calls };
}

async function entitled(db: D1Database, orgId = 'o1', cap?: number) {
	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId,
				feature: FEATURES.enterprise,
				source: 'manual',
				now: NOW,
				monthlyCapUsd: cap
			})
		)
		.run();
}

// Write one file under a fixture folder.
async function seed(dir: string, rel: string, text: string) {
	await mkdir(join(dir, rel, '..'), { recursive: true });
	await writeFile(join(dir, rel), text);
}

const spent = async (db: D1Database) =>
	(await db
		.prepare('SELECT calls, cost_usd FROM model_usage_monthly WHERE org_id = ?1')
		.bind('o1')
		.first<{ calls: number; cost_usd: number }>()) ?? { calls: 0, cost_usd: 0 };

const near = (a: number, b: number) => Math.abs(a - b) < 1e-12;

console.log('\ngateway: Haiku first, Luna as the fallback, cost from tokens (5)');
{
	check(
		'Haiku cost is list price on the short card',
		near(haikuCostUsd({ input_tokens: 10_000, output_tokens: 2_000 }), 0.002)
	);
	check(
		'a prompt past 100K tokens bills on the long card',
		near(haikuCostUsd({ input_tokens: 150_000, output_tokens: 1_000 }), 0.0775)
	);
	check(
		'cache reads and writes count toward the prompt and the cost',
		near(
			haikuCostUsd({
				input_tokens: 1_000,
				output_tokens: 0,
				cache_read_input_tokens: 10_000,
				cache_creation_input_tokens: 1_000
			}),
			(1_000 * 0.1 + 10_000 * 0.01 + 1_000 * 0.125) / 1e6
		)
	);

	const db = localD1(':memory:').db as unknown as D1Database;
	await entitled(db);
	let mode: 'ok' | 'refusal' | 429 | 402 | 529 = 'ok';
	const api = stubAnthropic(() => mode);
	const open = (keys: { apiKey?: string; anthropicKey?: string }) =>
		openGateway({ ...keys, apiKey: keys.apiKey, db, orgId: 'o1', fetch: api.fn, now: () => NOW });

	const haikuOnly = await open({ anthropicKey: 'ak' });
	check('an Anthropic key alone opens the gateway', haikuOnly.ok);
	if (!haikuOnly.ok) throw new Error('expected an open gateway');
	const served = await haikuOnly.gateway.chatJson<{ ok: string }>('sys', 'user', {
		type: 'object'
	});
	const sent = api.calls[0];
	check(
		'text goes to Haiku first, with the schema as the output format',
		served.model === HAIKU_MODEL &&
			served.value.ok === 'haiku' &&
			sent.url === 'https://api.anthropic.com/v1/messages' &&
			sent.key === 'ak' &&
			sent.body.model === HAIKU_MODEL &&
			sent.body.system === 'sys' &&
			JSON.stringify(sent.body.output_config) ===
				JSON.stringify({ format: { type: 'json_schema', schema: { type: 'object' } } })
	);
	check(
		'Haiku spend is recorded from its tokens',
		near(served.costUsd, 0.002) && near((await spent(db)).cost_usd, 0.002)
	);

	const reasonOf = async (p: Promise<unknown>) => {
		try {
			await p;
			return 'served';
		} catch (e) {
			return e instanceof ModelUnavailable ? e.reason : String(e);
		}
	};
	mode = 'refusal';
	check(
		'a refusal with no fallback key is reported, not parsed',
		(await reasonOf(haikuOnly.gateway.chatJson('s', 'u', {}))) === 'refusal'
	);
	check('a refusal still counts what it cost', (await spent(db)).calls === 2);
	mode = 402;
	check(
		'exhausted credits with no fallback key are reported',
		(await reasonOf(haikuOnly.gateway.chatJson('s', 'u', {}))) === 'credits'
	);
	check('a failed request records no spend', (await spent(db)).calls === 2);

	const both = await open({ apiKey: 'ork', anthropicKey: 'ak' });
	if (!both.ok) throw new Error('expected an open gateway');
	for (const m of ['refusal', 429, 402, 529] as const) {
		mode = m;
		const before = api.calls.length;
		const fell = await both.gateway.chatJson<{ ok: string }>('s', 'u', {});
		const tail = api.calls.slice(before);
		check(
			`${m} from Haiku falls back to Luna, with ZDR routing`,
			fell.model === LUNA_MODEL &&
				fell.value.ok === 'luna' &&
				tail.length === 2 &&
				tail[0].url.startsWith('https://api.anthropic.com/') &&
				JSON.stringify(tail[1].body.provider) === JSON.stringify(ZDR_PROVIDER)
		);
	}
	mode = 'ok';
	const lunaOnly = await open({ apiKey: 'ork' });
	if (!lunaOnly.ok) throw new Error('expected an open gateway');
	const before = api.calls.length;
	check(
		'with no Anthropic key, text goes straight to Luna',
		(await lunaOnly.gateway.chatJson('s', 'u', {})).model === LUNA_MODEL &&
			!api.calls.slice(before).some((c) => c.url.startsWith('https://api.anthropic.com/'))
	);

	const capped = localD1(':memory:').db as unknown as D1Database;
	await entitled(capped, 'o1', 0.002);
	const tight = await openGateway({
		apiKey: undefined,
		anthropicKey: 'ak',
		db: capped,
		orgId: 'o1',
		fetch: api.fn,
		now: () => NOW
	});
	if (!tight.ok) throw new Error('expected an open gateway');
	await tight.gateway.chatJson('s', 'u', {});
	let capReason = '';
	try {
		await tight.gateway.chatJson('s', 'u', {});
	} catch (e) {
		capReason = e instanceof GatewayRefused ? e.reason : String(e);
	}
	check('the cap counts Haiku spend and stops the next call', capReason === 'over-cap');

	const limited = localD1(':memory:').db as unknown as D1Database;
	await entitled(limited);
	const busy = (async () =>
		new Response('{"error":"slow down"}', { status: 429 })) as unknown as typeof fetch;
	const lunaBusy = await openGateway({
		apiKey: 'ork',
		db: limited,
		orgId: 'o1',
		fetch: busy,
		now: () => NOW
	});
	if (!lunaBusy.ok) throw new Error('expected an open gateway');
	let lunaReason = '';
	try {
		await lunaBusy.gateway.chatJson('s', 'u', {});
	} catch (e) {
		lunaReason = e instanceof ModelUnavailable ? e.reason : String(e);
	}
	check(
		'a rate limit from OpenRouter is a rate limit, as from Anthropic',
		lunaReason === 'rate-limit'
	);
}

console.log('\nconsolidation: candidates, pre-scan, claim filter, verify (6)');
{
	const page = (path: string, title: string, content: string): PageText => ({
		path,
		title,
		content
	});
	const pages = [
		page('a.md', 'Acme rates', 'Acme rates are listed here.'),
		page('b.md', 'Acme', 'Acme rates and terms.'),
		page('c.md', 'Garden', 'Tomatoes and basil.'),
		page('d.md', 'Basil', 'Garden basil notes.')
	];
	check(
		'related pages come from the title, never the page itself',
		JSON.stringify(relatedPages(pages[0], pages)) === JSON.stringify(['b.md'])
	);

	const all = new Set<string>();
	let cursor: string | null = null;
	let steps = 0;
	let repeats = 0;
	for (;;) {
		const plan = planStep(pages, new Map([['a.md', ['d.md']]]), cursor, 1);
		for (const { pair } of plan.pairs) {
			const k = pair.join('|');
			if (all.has(k)) repeats++;
			all.add(k);
		}
		cursor = plan.last;
		steps++;
		if (plan.done || steps > 10) break;
	}
	check(
		'a pass checks each pair once across steps, tension partners included',
		repeats === 0 && all.has('a.md|b.md') && all.has('a.md|d.md') && all.has('c.md|d.md')
	);
	check('the budget splits the pass into steps', steps > 1);
	check('a fresh plan with a big budget is one step', planStep(pages, new Map(), null, 100).done);
	check(
		'pairs that cost no check ride along without using the budget',
		planStep(pages, new Map([['a.md', ['d.md']]]), null, 1, () => false).done &&
			!planStep(pages, new Map([['a.md', ['d.md']]]), null, 1).done
	);

	check('a page with a private key is not sendable', !sendable('x\n-----BEGIN PRIVATE KEY-----\n'));
	check('a plain page is sendable', sendable('The day rate is $1,200.'));

	const a = page('people/a.md', 'Acme engagement', 'The day rate for Acme is $1,200 per day.\n');
	const b = page('clients/acme.md', 'Acme', 'As of 2026-01 the day rate is $1,500 per day.\n');
	const claim = (over: Partial<Claim> = {}): Claim => ({
		subject: 'Acme day rate',
		fact: 'day rate',
		quote_a: 'The day rate for Acme is $1,200 per day.',
		quote_b: 'As of 2026-01 the day rate is $1,500 per day.',
		value_a: '$1,200',
		value_b: '$1,500',
		explained: false,
		stands: 'b',
		action: 'patch',
		patch: { page: 'a', find: '$1,200', replace: '$1,500' },
		why: 'The dated record is later.',
		...over
	});
	const scored: string[] = [];
	const triage = (claims: Claim[], pair = { a, b }, misleading: number | null = 0.8) =>
		triageFindings({
			...pair,
			claims,
			model: HAIKU_MODEL,
			pageShas: { [a.path]: 's1', [b.path]: 's2' },
			runId: 'r1',
			misleading: async (c) => {
				scored.push(c.subject);
				return misleading ?? undefined;
			}
		});

	const kept = await triage([claim()]);
	const f = kept.findings[0];
	const proposal = f?.proposal as Proposal | undefined;
	check(
		'a real disagreement becomes one conflict finding, keyed on the pair and the values',
		kept.findings.length === 1 &&
			f.kind === 'conflict' &&
			f.key === (await conflictKey([a.path, b.path], ['$1,200', '$1,500'])) &&
			f.pageShas[a.path] === 's1' &&
			f.pageShas[b.path] === 's2' &&
			f.scores?.misleading === 0.8
	);
	check('the finding carries its fact label as its cluster', f.clusterId === 'day rate');
	check(
		'an explanation that says "page A" names the page by its path, as the quotes do',
		(await triage([claim({ why: 'Page A is dated earlier than page_b, so Page B stands.' })]))
			.findings[0]?.evidence[2] ===
			`${a.path} is dated earlier than ${b.path}, so ${b.path} stands.` &&
			namePages('Page A says. page b too; a page about pages.', 'this one', 'that one', true) ===
				'This one says. That one too; a page about pages.',
		JSON.stringify(f.evidence)
	);
	check(
		'the prompt lists the labels the brain already uses, and nothing when there are none',
		triagePrompt(a, b, ['pod size', 'day rate']).endsWith(
			'<known_facts>\npod size\nday rate\n</known_facts>'
		) && !triagePrompt(a, b).includes('known_facts')
	);
	check(
		'the schema asks for the fact label',
		(TRIAGE_SCHEMA.properties.claims.items.required as readonly string[]).includes('fact')
	);
	check(
		'its verified patch and the page that stands go in the proposal, for review',
		proposal?.tier === 'review' &&
			proposal.stands === b.path &&
			proposal.patch?.path === a.path &&
			proposal.patch.replace === '$1,500' &&
			proposal.patchRejected === undefined
	);
	const same = { a, b: { ...b, content: a.content } };
	const drops: [string, Claim, { a: PageText; b: PageText }][] = [
		['an explained claim', claim({ explained: true }), { a, b }],
		['a quote that is not on its page', claim({ quote_a: 'The day rate is $1,200.' }), { a, b }],
		['a value that is not inside its quote', claim({ value_a: '$1,100' }), { a, b }],
		['an empty value', claim({ value_b: ' ' }), { a, b }],
		[
			'the same value on both sides',
			claim({ value_b: '$1,200', quote_b: 'The day rate for Acme is $1,200 per day.' }),
			same
		]
	];
	scored.length = 0;
	for (const [label, c, pair] of drops) {
		const r = await triage([c], pair);
		check(`${label} is dropped`, r.findings.length === 0 && r.dropped === 1);
	}
	check('a claim the mechanical filters drop is never sent to be scored', scored.length === 0);
	const unmisleading = await triage([claim()], { a, b }, 0.39);
	check(
		'a claim Jev scores under 0.4 on misleading is dropped',
		unmisleading.findings.length === 0 && unmisleading.dropped === 1
	);
	const atGate = await triage([claim()], { a, b }, 0.4);
	check('a claim scored at 0.4 is kept', atGate.findings.length === 1);
	const unscored = await triage([claim()], { a, b }, null);
	check(
		'a claim with no score is kept, and carries no scores',
		unscored.findings.length === 1 && unscored.findings[0].scores === null
	);
	const twice = page(
		'people/a.md',
		'Acme engagement',
		'The day rate for Acme is $1,200 per day. Was $1,200.\n'
	);
	const rejected = await triage([claim()], { a: twice, b });
	const rp = rejected.findings[0]?.proposal as Proposal | undefined;
	check(
		'a patch whose text occurs more than once goes to a person without the patch',
		rejected.findings.length === 1 &&
			rp?.patch === null &&
			rp.tier === 'person' &&
			!!rp.patchRejected
	);
	const tabled = page(
		'people/a.md',
		'Acme engagement',
		'Rates:\n\n| Client | Rate |\n| --- | --- |\n| Acme | $1,200 |\n| Globex | $900 |\n'
	);
	const split = await triage(
		[
			claim({
				quote_a: '| Acme | $1,200 |',
				patch: {
					page: 'a',
					find: '| Acme | $1,200 |',
					replace: '| Acme | $1,500 |\n\nNote: rate changed in 2026.\n'
				}
			})
		],
		{ a: tabled, b }
	);
	const sp = split.findings[0]?.proposal as Proposal | undefined;
	check(
		'a patch that splits a table is rejected',
		sp?.patch === null && sp.tier === 'person' && /table/.test(sp.patchRejected ?? '')
	);
	const inTable = await triage(
		[
			claim({
				quote_a: '| Acme | $1,200 |',
				patch: { page: 'a', find: '| Acme | $1,200 |', replace: '| Acme | $1,500 |' }
			})
		],
		{ a: tabled, b }
	);
	const snapshotted = page(
		'people/a.md',
		'Acme engagement',
		`The day rate for Acme is $1,200 per day.\n\n${SNAPSHOT_BEGIN}\nRate: $1,200 (generated)\n${SNAPSHOT_END}\n`
	);
	const inSnapshot = await triage(
		[claim({ patch: { page: 'a', find: 'Rate: $1,200 (generated)', replace: 'Rate: $1,500' } })],
		{ a: snapshotted, b }
	);
	const isp = inSnapshot.findings[0]?.proposal as Proposal | undefined;
	check(
		"a patch inside a generated okf-view snapshot is rejected by the write path's own rule",
		isp?.patch === null && /snapshot/.test(isp.patchRejected ?? '')
	);
	check(
		'a tilde fence closes only on tildes, as the indexer reads it',
		blockShape('~~~\n```\n| x |\n~~~\n| y |') === 'FFT'
	);
	check(
		'a patch that edits a table cell in place passes',
		(inTable.findings[0]?.proposal as Proposal | undefined)?.patch !== null
	);
	check(
		'block shape sees fences, headings, and runs of table rows and list items',
		blockShape('# T\n\n- a\n- b\n\n| x |\n| y |\n\n```\n| not a table |\n```\n') === 'HLTFF' &&
			blockShape('| x |\nbreak\n| y |') === 'TT' &&
			blockShape('- a\n- b') === 'L'
	);
	const noted = await triage([claim({ action: 'note', patch: null })]);
	check(
		'a proposed note goes to a person',
		(noted.findings[0]?.proposal as Proposal | undefined)?.tier === 'person'
	);
	const person = await triage([claim({ action: 'person', patch: null, stands: 'neither' })]);
	const pp = person.findings[0]?.proposal as Proposal | undefined;
	check(
		'a claim the pages cannot settle goes to a person',
		pp?.tier === 'person' && pp.stands === null
	);
	const dup = await triage([claim(), claim({ subject: 'Reworded', why: 'Other words.' })]);
	check('the same disagreement twice is one finding', dup.findings.length === 1);
}

console.log('\nconsolidation: a pass over an indexed brain (7)');
{
	const src = await mkdtemp(join(tmpdir(), 'ee-brain-'));
	const write = (rel: string, text: string) => seed(src, rel, text);
	const staleView = [
		'```okf-view',
		'kind: pages',
		'```',
		'',
		SNAPSHOT_BEGIN,
		'| obsoletequartz |',
		SNAPSHOT_END
	].join('\n');
	const LOW = 'The day rate for Acme engagement is $1,200 per day.';
	const HIGH = 'As of 2026-01 the Acme engagement day rate is $1,500 per day.';
	await write('people/acme-engagement.md', `# Acme engagement\n\n${LOW}\n`);
	await write('clients/acme.md', `# Acme engagement terms\n\n${HIGH}\n${staleView}\n`);
	await write(
		'notes/acme-keys.md',
		'# Acme engagement keys\n\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n'
	);
	await write('misc/garden.md', '# Garden\n\nTomatoes and basil.\n');
	const brain = await openFolderAsBrain(src, 'wiki');
	const db = brain.db as unknown as D1Database;
	try {
		await entitled(db);
		const prompts: string[] = [];
		const systems = new Set<string>();
		let failOn = -1;
		const gateway: Pick<Gateway, 'chatJson'> = {
			async chatJson<T>(system: string, user: string) {
				const n = prompts.length;
				prompts.push(user);
				systems.add(system);
				if (n === failOn) throw new GatewayRefused('over-cap');
				const highFirst = user.indexOf('$1,500') < user.indexOf('$1,200');
				const claims =
					user.includes('$1,200') && user.includes('$1,500')
						? [
								{
									subject: 'Acme day rate',
									quote_a: highFirst ? HIGH : LOW,
									quote_b: highFirst ? LOW : HIGH,
									value_a: highFirst ? '$1,500' : '$1,200',
									value_b: highFirst ? '$1,200' : '$1,500',
									explained: false,
									misleading: 0.9,
									stands: 'neither',
									action: 'person',
									patch: null,
									why: 'The pages disagree.'
								}
							]
						: [];
				return { value: { claims } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		const target = {
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			actorUserId: 'u1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			gateway,
			newRunId: () => 'run-1'
		};

		const s = await advanceConsolidation(target, NOW);
		const rows = await readFindings(db, brain.brainId);
		check(
			'the pass finds the contradiction and queues it',
			s.status === 'done' &&
				rows.length === 1 &&
				rows[0].kind === 'conflict' &&
				rows[0].runId === 'run-1' &&
				JSON.stringify(rows[0].paths) ===
					JSON.stringify(['wiki/clients/acme.md', 'wiki/people/acme-engagement.md'])
		);
		check(
			'the triage instructions go as the system prompt',
			systems.size === 1 && systems.has(TRIAGE_SYSTEM)
		);
		check(
			'the page holding a private key never reached the model, and its pairs are skipped',
			prompts.length > 0 && !prompts.some((p) => p.includes('PRIVATE KEY')) && s.pairsSkipped >= 1
		);
		check(
			'the run records cost and who served it',
			near(s.costUsd, 0.001 * s.pairsChecked) && s.served[HAIKU_MODEL] === s.pairsChecked
		);
		check(
			'the step text says it finished',
			consolidationStepText(s).startsWith('Consolidation finished')
		);
		check(
			'review compares the authored agreement without the stale snapshot',
			prompts.some((p) => p.includes(HIGH)) && !prompts.some((p) => p.includes('obsoletequartz'))
		);
		const full = new Set(prompts);

		prompts.length = 0;
		failOn = 0;
		const stopped = await advanceConsolidation(
			{ ...target, newRunId: () => 'run-2', fresh: true },
			NOW
		);
		check(
			'a gateway refusal stops the pass and says why',
			stopped.status === 'stopped' &&
				stopped.stoppedReason === 'over-cap' &&
				consolidationStepText(stopped).includes('spend cap')
		);
		const refusedPrompt = prompts[0];
		const answered = new Set(prompts.slice(1));
		failOn = -1;
		prompts.length = 0;
		const resumed = await advanceConsolidation({ ...target, newRunId: () => 'run-3' }, NOW);
		check(
			'asking again resumes the stopped pass and asks again for the pair that was refused',
			resumed.status === 'done' && resumed.runId === 'run-2' && prompts.includes(refusedPrompt)
		);
		check(
			'between the two steps, every pair was answered',
			[...full].every((p) => answered.has(p) || prompts.includes(p))
		);
		check('the run row reads back', (await readRun(db, brain.brainId))?.status === 'done');

		await upsertFindings(db, brain.brainId, [
			{
				key: 'conflict:x|y:1',
				kind: 'conflict',
				paths: ['x', 'y'],
				headline: 'h',
				evidence: [],
				proposal: null,
				scores: null,
				pageShas: {},
				runId: 'earlier',
				clusterId: 'pod size',
				authorUserId: null
			}
		]);
		prompts.length = 0;
		await advanceConsolidation({ ...target, newRunId: () => 'run-labels', fresh: true }, NOW);
		check(
			'a pass hands triage the fact labels already in the queue',
			prompts.length > 0 && prompts.every((p) => p.includes('<known_facts>\npod size'))
		);

		{
			const queued = async () => (await readFindings(db, brain.brainId)).map((f) => f.key).sort();
			const real = rows[0];
			check(
				'a finished fresh pass removes a conflict of a pair it did not select, and keeps what it found',
				JSON.stringify(await queued()) === JSON.stringify([real.key]),
				JSON.stringify(await queued())
			);
			check(
				'a finding stores the passage it quotes from each page',
				JSON.stringify([...(real.quotes ?? [])].sort((x, y) => (x.path < y.path ? -1 : 1))) ===
					JSON.stringify([
						{ path: 'wiki/clients/acme.md', text: HIGH },
						{ path: 'wiki/people/acme-engagement.md', text: LOW }
					]),
				JSON.stringify(real.quotes)
			);
			const garden = 'wiki/misc/garden.md';
			const acme = 'wiki/clients/acme.md';
			const keys = 'wiki/notes/acme-keys.md';
			const at = async (paths: string[], text: string): Promise<QueueFinding> => ({
				...real,
				key: await conflictKey(paths, [text, 'x']),
				paths,
				pageShas: {},
				runId: 'earlier',
				quotes: [
					{ path: paths[0], text: paths[0] === acme ? HIGH : 'Tomatoes and basil.' },
					{ path: paths[1], text }
				]
			});
			const standing = await at([acme, garden], 'Tomatoes and basil.');
			const gone = await at([acme, garden], 'Cucumbers.');
			const skipped = await at([acme, keys], 'Not on the page.');
			const put = () => upsertFindings(db, brain.brainId, [standing, gone, skipped]);
			const item = `${acme}|${garden}`;
			const remember = () =>
				savePassItems(
					db,
					'consolidation',
					[{ brainId: brain.brainId, item, fingerprint: 'f' }],
					NOW
				);
			const remembers = async () =>
				(await readPassItems(db, brain.brainId, 'consolidation')).has(
					passItemKey(brain.brainId, item)
				);
			await put();
			await remember();
			const usual = await advanceConsolidation({ ...target, newRunId: () => 'run-usual' }, NOW);
			check(
				'a finished ordinary pass removes only the conflicts it did not select whose quotes are gone',
				usual.status === 'done' &&
					JSON.stringify(await queued()) ===
						JSON.stringify([real.key, standing.key, skipped.key].sort()),
				JSON.stringify(await queued())
			);
			check(
				'...and forgets that pair, so it is checked if it is selected again',
				!(await remembers())
			);
			await put();
			prompts.length = 0;
			failOn = 0;
			await advanceConsolidation({ ...target, newRunId: () => 'run-cut', fresh: true }, NOW);
			failOn = -1;
			check(
				'a fresh pass that stopped early has removed nothing it did not check',
				(await queued()).length === 4
			);
			await advanceConsolidation({ ...target, newRunId: () => 'run-x' }, NOW);
			check(
				'finishing it keeps the conflict of a pair it had to skip and removes the unselected ones',
				JSON.stringify(await queued()) === JSON.stringify([real.key, skipped.key].sort()),
				JSON.stringify(await queued())
			);
		}

		await target.index.reset();
		const fresh = await advanceConsolidation(
			{ ...target, newRunId: () => 'run-4', fresh: true },
			NOW
		);
		check(
			'the pass brings the index up to the branch head itself',
			fresh.status === 'done' && fresh.pairsChecked > 0
		);

		await db.prepare('DELETE FROM org_entitlements').run();
		const unentitled = await runConsolidationStep({
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			anthropicKey: 'ak',
			fetch: (() => {
				throw new Error('no fetch');
			}) as unknown as typeof fetch
		});
		check(
			'an org without the enterprise entitlement runs nothing',
			unentitled.text.includes('no enterprise entitlement')
		);
	} finally {
		await brain.cleanup();
		await rm(src, { recursive: true, force: true });
	}
}

console.log('\nconsolidation: the Jev screen (8)');
{
	check(
		'the gate is 0.3: below clears, at or above goes to triage, no answer goes to triage',
		!passesScreen(0.29) && passesScreen(0.3) && passesScreen(0.9) && passesScreen(undefined)
	);

	const db0 = localD1(':memory:').db as unknown as D1Database;
	await entitled(db0);
	const api = stubAnthropic(() => 'ok');
	const noOpenRouter = await openGateway({
		apiKey: undefined,
		anthropicKey: 'ak',
		db: db0,
		orgId: 'o1',
		fetch: api.fn,
		now: () => NOW
	});
	check(
		'without an OpenRouter key the gateway cannot decide',
		noOpenRouter.ok && !noOpenRouter.gateway.decide
	);
	const jevProvider = stubFetch(0.0002);
	const withJev = await openGateway({
		apiKey: 'ork',
		db: db0,
		orgId: 'o1',
		fetch: jevProvider.fn,
		now: () => NOW
	});
	if (!withJev.ok) throw new Error('expected an open gateway');
	const decided = await withJev.gateway.decide!(
		{ a: { path: 'a', text: 'x' } },
		JEV_CONFLICT_QUESTION
	);
	check(
		'decide reports Jev as the model and its cost, with the state sent as given',
		!!withJev.gateway.decide &&
			decided.model === JEV_MODEL &&
			near(decided.costUsd, 0.0002) &&
			JSON.stringify(jevProvider.calls[0].body.state) ===
				JSON.stringify({ a: { path: 'a', text: 'x' } })
	);

	const src = await mkdtemp(join(tmpdir(), 'ee-screen-'));
	const write = (rel: string, text: string) => seed(src, rel, text);
	const LOW = 'The day rate for Acme engagement is $1,200 per day.';
	const HIGH = 'As of 2026-01 the Acme engagement day rate is $1,500 per day.';
	await write('people/acme-engagement.md', `# Acme engagement\n\n${LOW}\n`);
	await write(
		'clients/acme.md',
		`# Acme engagement terms\n\n${HIGH}\n\n${'Terms. '.repeat(4_000)}\n`
	);
	await write('notes/acme-engagement-log.md', '# Acme engagement log\n\nKickoff went well.\n');
	await write(
		'notes/acme-engagement-archive.md',
		`# Acme engagement archive\n\n${'Old notes. '.repeat(4_000)}\n`
	);
	const brain = await openFolderAsBrain(src, 'wiki');
	const db = brain.db as unknown as D1Database;
	try {
		await entitled(db);
		const triaged: string[] = [];
		const screened: string[] = [];
		let screenFails: 'none' | 'error' | 'refused' = 'none';
		const gateway: Pick<Gateway, 'chatJson' | 'decide'> = {
			async decide(state) {
				const s = state as { a: { text: string }; b: { text: string } };
				const both = s.a.text + s.b.text;
				screened.push(both);
				if (screenFails === 'error') throw new Error('Model gateway 500');
				if (screenFails === 'refused') throw new GatewayRefused('over-cap');
				const conflict = both.includes('$1,200') && both.includes('$1,500') ? 0.9 : 0.1;
				return {
					value: { conflict: { type: 'noul', noul: conflict } },
					model: JEV_MODEL,
					costUsd: 0.0002
				};
			},
			async chatJson<T>(_system: string, user: string) {
				triaged.push(user);
				return { value: { claims: [] } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		const target = {
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			gateway,
			newRunId: () => 'screen-1'
		};
		const s = await advanceConsolidation(target, NOW);
		const archivePairs = triaged.filter((u) => u.includes('Old notes.')).length;
		check(
			'only the pair Jev flags, and pairs too long for Jev, reach triage',
			s.status === 'done' &&
				triaged.some((u) => u.includes('$1,200') && u.includes('$1,500')) &&
				triaged.length === 1 + archivePairs &&
				archivePairs > 0 &&
				!screened.some((x) => x.includes('Old notes.'))
		);
		check(
			'cleared pairs count as checked and screened, and Jev is recorded as a model',
			s.pairsScreened > 0 &&
				s.pairsChecked === s.pairsScreened + triaged.length &&
				s.served[JEV_MODEL] === screened.length &&
				near(s.costUsd, 0.0002 * screened.length + 0.001 * triaged.length)
		);
		check(
			'the step text says how many the screen cleared',
			consolidationStepText(s).includes(`(${s.pairsScreened} cleared by the screen)`)
		);
		check(
			'the screened count reads back',
			(await readRun(db, brain.brainId))?.pairsScreened === s.pairsScreened
		);

		triaged.length = 0;
		screenFails = 'error';
		const failed = await advanceConsolidation(
			{ ...target, newRunId: () => 'screen-2', fresh: true },
			NOW
		);
		check(
			'a screen that errors lets every pair through to triage',
			failed.status === 'done' &&
				failed.pairsScreened === 0 &&
				triaged.length === failed.pairsChecked
		);
		screenFails = 'none';
		const screenedBefore = screened.length;
		const unscreened = await advanceConsolidation(
			{
				...target,
				gateway: { ...gateway, decide: undefined },
				newRunId: () => 'screen-2b',
				fresh: true
			},
			NOW
		);
		check(
			'a gateway that cannot decide never calls the screen',
			unscreened.status === 'done' &&
				unscreened.pairsScreened === 0 &&
				screened.length === screenedBefore
		);
		screenFails = 'refused';
		const refused = await advanceConsolidation(
			{ ...target, newRunId: () => 'screen-3', fresh: true },
			NOW
		);
		check(
			'a refused gateway at the screen stops the pass',
			refused.status === 'stopped' && refused.stoppedReason === 'over-cap'
		);

		const claimStates: { claim?: { topic: string; says_a: string }; page_a?: { text: string } }[] =
			[];
		let claimScore = 0.2;
		let decideCalls = 0;
		const scoring: Pick<Gateway, 'chatJson' | 'decide'> = {
			async decide(state, questions): ReturnType<NonNullable<Gateway['decide']>> {
				decideCalls++;
				const st = state as (typeof claimStates)[number] & {
					a?: { text: string };
					b?: { text: string };
				};
				if (st.claim) {
					claimStates.push(st);
					check(
						'the claim question is the one the evals measured',
						questions === MISLEADING_QUESTION
					);
					return {
						value: { misleading: { type: 'noul', noul: claimScore } },
						model: JEV_MODEL,
						costUsd: 0.0003
					};
				}
				const both = (st.a?.text ?? '') + (st.b?.text ?? '');
				const conflict = both.includes('$1,200') && both.includes('$1,500') ? 0.9 : 0.1;
				return {
					value: { conflict: { type: 'noul', noul: conflict } },
					model: JEV_MODEL,
					costUsd: 0.0002
				};
			},
			async chatJson<T>(_system: string, user: string) {
				const hit = user.includes('$1,200') && user.includes('$1,500');
				const lowFirst = user.indexOf('$1,200') < user.indexOf('$1,500');
				const claims = hit
					? [
							{
								subject: 'Acme day rate',
								quote_a: lowFirst ? LOW : HIGH,
								quote_b: lowFirst ? HIGH : LOW,
								value_a: lowFirst ? '$1,200' : '$1,500',
								value_b: lowFirst ? '$1,500' : '$1,200',
								explained: false,
								stands: 'neither',
								action: 'person',
								patch: null,
								why: 'The pages disagree.'
							}
						]
					: [];
				return { value: { claims } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		await db.prepare('DELETE FROM review_findings').run();
		const low = await advanceConsolidation(
			{ ...target, gateway: scoring, newRunId: () => 'claim-1', fresh: true },
			NOW
		);
		check(
			'a claim Jev scores as not misleading is dropped inside the pass, and its cost counted',
			low.status === 'done' &&
				low.findings === 0 &&
				claimStates.length === 1 &&
				claimStates[0].claim?.topic === 'Acme day rate' &&
				[LOW, HIGH].includes(claimStates[0].claim?.says_a ?? '') &&
				(claimStates[0].page_a?.text.length ?? 0) <= JEV_CLAIM_PAGE_CHARS &&
				low.served[JEV_MODEL] === decideCalls
		);
		claimScore = 0.9;
		const high = await advanceConsolidation(
			{ ...target, gateway: scoring, newRunId: () => 'claim-2', fresh: true },
			NOW
		);
		const kept = await readFindings(db, brain.brainId);
		check(
			'a claim Jev scores as misleading is queued with its score',
			high.findings === 1 && kept.length === 1 && kept[0].scores?.misleading === 0.9
		);
		check(
			'the claim question reads each page cut to 24,000 characters, as measured',
			claimStates.length > 0 &&
				claimStates.every((st) => (st.page_a?.text.length ?? 0) <= JEV_CLAIM_PAGE_CHARS) &&
				claimStates.some((st) => (st.page_a?.text.length ?? 0) === JEV_CLAIM_PAGE_CHARS)
		);
		claimStates.length = 0;
		await db.prepare('DELETE FROM review_findings').run();
		const noJev = await advanceConsolidation(
			{
				...target,
				gateway: { ...scoring, decide: undefined },
				newRunId: () => 'claim-3',
				fresh: true
			},
			NOW
		);
		const unscoredRows = await readFindings(db, brain.brainId);
		check(
			'a gateway that cannot decide never scores claims, and keeps them unscored',
			noJev.findings === 1 && claimStates.length === 0 && unscoredRows[0]?.scores === null
		);
	} finally {
		await brain.cleanup();
		await rm(src, { recursive: true, force: true });
	}
}

console.log('\nconsolidation: each step is bounded by time (10)');
{
	const src = await mkdtemp(join(tmpdir(), 'ee-time-'));
	for (let n = 1; n <= 10; n++) {
		await seed(
			src,
			`notes/acme-${n}.md`,
			`# Acme topic ${n}\n\nAcme topic ${n} notes about Acme.\n`
		);
	}
	const brain = await openFolderAsBrain(src, 'wiki');
	const db = brain.db as unknown as D1Database;
	try {
		const prompts: string[] = [];
		const gateway: Pick<Gateway, 'chatJson'> = {
			async chatJson<T>(_system: string, user: string) {
				prompts.push(user);
				return { value: { claims: [] } as T, model: HAIKU_MODEL, costUsd: 0 };
			}
		};
		const base = {
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			gateway
		};

		// A clock that never moves: one step checks the whole plan.
		const whole = await advanceConsolidation(
			{ ...base, newRunId: () => 'whole', clock: () => 0 },
			NOW
		);
		const all = new Set(prompts);
		check(
			'with time to spare, one step checks more pairs than one batch',
			whole.status === 'done' && whole.pairsChecked > 6 && all.size === whole.pairsChecked
		);

		// A clock that jumps past the limit after the first batch: each step checks one batch.
		prompts.length = 0;
		let tick = 0;
		const slow = () => (tick++ === 0 ? 0 : STEP_TIME_MS);
		const first = await advanceConsolidation(
			{ ...base, newRunId: () => 'slow', fresh: true, clock: slow },
			NOW
		);
		check(
			'a step stops starting batches once the time is up, and the pass keeps running',
			first.status === 'running' && first.pairsChecked === 6 && prompts.length === 6
		);
		let steps = 1;
		let state = first;
		while (state.status === 'running' && steps < 20) {
			tick = 0;
			state = await advanceConsolidation({ ...base, clock: slow }, NOW);
			steps++;
		}
		check(
			'later steps finish the pass, and between them every pair is checked',
			state.status === 'done' && steps > 1 && [...all].every((p) => prompts.includes(p))
		);
		check(
			'the cut-off steps check exactly the pairs the single step did, no more',
			new Set(prompts).size === all.size && state.pairsChecked === prompts.length
		);
		check(
			"a pair is repeated only where the cut fell inside one page's pairs",
			prompts.length - all.size < 6 * (steps - 1)
		);
	} finally {
		await brain.cleanup();
		await rm(src, { recursive: true, force: true });
	}
}

console.log('\nconsolidation: how many pairs are left');
{
	const src = await mkdtemp(join(tmpdir(), 'ee-left-'));
	// One pair on its own, first, so a batch of six ends inside a page's three pairs.
	await writeFile(join(src, 'a1.md'), '# Harbor dinner\n\nThe harbor dinner is in May.\n');
	await writeFile(join(src, 'a2.md'), '# Harbor dinner\n\nThe harbor dinner is in June.\n');
	for (let n = 1; n <= 40; n++) {
		await writeFile(
			join(src, `p${String(n).padStart(2, '0')}.md`),
			`# Acme rate plan ${n}\n\nThe rate is ${n}.\n`
		);
	}
	const brain = await openFolderAsBrain(src, 'wiki');
	const db = brain.db as unknown as D1Database;
	try {
		// The pages of each pair sent to the model, in order.
		let asked: string[] = [];
		// The gateway refuses from this call on.
		let refuseAt = Infinity;
		const base = {
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			gateway: {
				async chatJson<T>(_system: string, user: string) {
					if (asked.length >= refuseAt) throw new GatewayRefused('over-cap');
					asked.push([...user.matchAll(/path="([^"]+)"/g)].map((m) => m[1]).join('|'));
					return { value: { claims: [] } as T, model: HAIKU_MODEL, costUsd: 0 };
				}
			}
		};
		// Runs a pass to its end and returns, for each step, the count it gave and how many
		// checks had been made by then.
		const runToEnd = async (label: string, fresh: boolean, oneBatch: boolean) => {
			asked = [];
			const steps: { left?: number; asked: number; text: string }[] = [];
			let status = 'running';
			while (status !== 'done' && steps.length < 100) {
				let tick = 0;
				const s = await advanceConsolidation(
					{
						...base,
						fresh: fresh && steps.length === 0,
						newRunId: () => label,
						clock: () => (oneBatch && tick++ > 0 ? STEP_TIME_MS : 0)
					},
					NOW
				);
				status = s.status;
				refuseAt = Infinity;
				steps.push({ left: s.pairsLeft, asked: asked.length, text: consolidationStepText(s) });
			}
			return steps;
		};
		// The count is the pairs the later steps check, a pair checked twice counted once.
		const exact = (steps: { left?: number; asked: number }[]) =>
			steps.length > 2 && steps.every((s) => s.left === new Set(asked.slice(s.asked)).size);

		refuseAt = 10;
		const first = await runToEnd('remembering', false, false);
		check(
			'every step says how many pairs the pass has yet to check, a refused one included',
			exact(first) && first[0].asked < 48,
			JSON.stringify(first.map(({ left, asked: n }) => [left, n]))
		);
		check(
			'the reply gives the count while pairs are left, and not once the pass is done',
			first[0].text.includes(` About ${first[0].left} pair(s) left.`) &&
				!first.at(-1)!.text.includes('left.'),
			first[0].text
		);
		const cut = await runToEnd('cut', true, true);
		check(
			"and so does a fresh pass cut inside a page's pairs, which checks some of them twice",
			exact(cut) && asked.length > new Set(asked).size,
			JSON.stringify(cut.map(({ left, asked: n }) => [left, n]))
		);
		// Every page changed: a pass that remembers, cut the same way.
		for (let n = 1; n <= 40; n++) {
			await brain.store.write(brain.locator, {
				message: 'edit',
				writes: [
					{
						path: `wiki/p${String(n).padStart(2, '0')}.md`,
						content: `# Acme rate plan ${n}\n\nThe rate is now ${n}.\n`
					}
				]
			} as never);
		}
		const edited = await runToEnd('edited', false, true);
		check(
			'and a pass cut there that remembers what it checked',
			exact(edited),
			JSON.stringify(edited.map(({ left, asked: n }) => [left, n]))
		);
	} finally {
		await brain.cleanup();
		await rm(src, { recursive: true, force: true });
	}
}

console.log('\nconsolidation: a pass remembers what it checked (11)');
{
	const pairOf = (prompt: string) =>
		[...prompt.matchAll(/path="([^"]+)"/g)]
			.map((m) => m[1])
			.sort()
			.join('|');
	const src = await mkdtemp(join(tmpdir(), 'ee-memory-'));
	for (let n = 1; n <= 6; n++) {
		await seed(
			src,
			`notes/acme-${n}.md`,
			`# Acme topic ${n}\n\nAcme topic ${n} notes about Acme.\n`
		);
	}
	const brain = await openFolderAsBrain(src, 'wiki');
	const db = brain.db as unknown as D1Database;
	try {
		const prompts: string[] = [];
		let claims: unknown[] = [];
		const gateway: Pick<Gateway, 'chatJson'> = {
			async chatJson<T>(_system: string, user: string) {
				prompts.push(user);
				return { value: { claims } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		const base = {
			db,
			index: d1Index(brain.indexDb as unknown as D1Database)(brain.brainId),
			brainId: brain.brainId,
			orgId: 'o1',
			config: brain.config,
			store: brain.store,
			repo: brain.locator,
			gateway
		};

		const first = await advanceConsolidation({ ...base, newRunId: () => 'm1' }, NOW);
		const remembered = await db
			.prepare("SELECT COUNT(*) AS n FROM brain_pass_items WHERE kind = 'consolidation'")
			.first<{ n: number }>();
		check(
			'a first pass checks every pair and remembers each one',
			first.status === 'done' &&
				first.pairsChecked > 0 &&
				first.pairsUnchanged === 0 &&
				remembered?.n === first.pairsChecked
		);
		const all = first.pairsChecked;
		const firstPairs = new Set(prompts.map(pairOf));

		prompts.length = 0;
		const again = await advanceConsolidation({ ...base, newRunId: () => 'm2' }, NOW);
		check(
			'a pass over an unchanged brain checks nothing, spends nothing, and finishes in one call',
			again.status === 'done' &&
				again.pairsChecked === 0 &&
				again.pairsUnchanged === all &&
				again.costUsd === 0 &&
				prompts.length === 0
		);
		check(
			'its reply says the unchanged pairs were not checked again',
			consolidationStepText(again).includes(`${all} unchanged since their last check`)
		);

		await brain.store.write(brain.locator, {
			message: 'Edit one page',
			writes: [
				{
					path: 'wiki/notes/acme-3.md',
					content: '# Acme topic 3\n\nAcme topic 3 notes about Acme.\n\n'
				}
			]
		});
		prompts.length = 0;
		const edited = await advanceConsolidation({ ...base, newRunId: () => 'm3' }, NOW);
		const withEdited = [...firstPairs].filter((x) => x.split('|').includes('wiki/notes/acme-3.md'));
		check(
			'after one page changes, exactly the pairs with that page are checked again, on either side',
			edited.status === 'done' &&
				withEdited.length > 0 &&
				JSON.stringify(prompts.map(pairOf).sort()) === JSON.stringify(withEdited.sort()) &&
				edited.pairsUnchanged === all - withEdited.length,
			JSON.stringify({ withEdited, rechecked: prompts.map(pairOf) })
		);
		prompts.length = 0;
		const forced = await advanceConsolidation({ ...base, newRunId: () => 'm4', fresh: true }, NOW);
		check(
			'fresh checks every pair again, ignoring what was remembered',
			forced.status === 'done' &&
				forced.fresh &&
				forced.pairsChecked === all &&
				forced.pairsUnchanged === 0 &&
				prompts.length === all
		);
		prompts.length = 0;
		const after = await advanceConsolidation({ ...base, newRunId: () => 'm5' }, NOW);
		check(
			'a pass after a fresh one is back to checking only what changed',
			after.pairsChecked === 0 && after.pairsUnchanged === all && !after.fresh
		);

		let tick = 0;
		const slow = () => (tick++ === 0 ? 0 : STEP_TIME_MS);
		const partial = await advanceConsolidation(
			{ ...base, newRunId: () => 'm-partial', fresh: true, clock: slow },
			NOW
		);
		tick = 0;
		const restarted = await advanceConsolidation(
			{ ...base, newRunId: () => 'm-restart', fresh: true },
			NOW
		);
		check(
			'fresh replaces a pass still in progress rather than resuming it',
			partial.status === 'running' &&
				restarted.runId === 'm-restart' &&
				restarted.pairsChecked === all
		);

		await db
			.prepare("UPDATE brain_pass_items SET fingerprint = 'old-version:' || fingerprint")
			.run();
		prompts.length = 0;
		const newVersion = await advanceConsolidation({ ...base, newRunId: () => 'm6' }, NOW);
		check(
			'a pair checked under a different prompt, gate or model is checked again',
			newVersion.pairsChecked === all && prompts.length === all
		);
	} finally {
		await brain.cleanup();
		await rm(src, { recursive: true, force: true });
	}
}

console.log('\nconsolidation: one brain against another (12)');
{
	const page = (path: string, title: string, content: string): PageText => ({
		path,
		title,
		content
	});
	// Both brains hold a page at the same path, and each brain holds a related pair of its own.
	const both = [
		page('rates.md', 'Acme rates', 'Acme rates are listed here.'),
		page('terms.md', 'Acme terms', 'Acme rates and terms.'),
		otherPage('brain-b', page('rates.md', 'Acme rates', 'Acme rates for partners.')),
		otherPage('brain-b', page('garden.md', 'Garden', 'Tomatoes and basil.'))
	];
	const across = planStep(both, new Map(), null, 48, () => true, true);
	check(
		'against another brain, a plan pairs a page only with pages of the other brain',
		across.pairs.length > 0 &&
			across.pairs.every(({ pair }) => isOtherPage(pair[0]) !== isOtherPage(pair[1])),
		JSON.stringify(across.pairs)
	);
	check(
		'two pages at the same path in the two brains are a pair, not one page',
		across.pairs.some(
			({ pair }) => pair.includes('rates.md') && pair.includes(otherPageId('brain-b', 'rates.md'))
		)
	);
	check(
		'without it, the same pages pair inside a brain too',
		planStep(both, new Map(), null).pairs.some(
			({ pair }) => !isOtherPage(pair[0]) && !isOtherPage(pair[1])
		)
	);
	// A long page of the other brain that shares one word with every title.
	const hub = [
		page('dinner.md', 'Harbor dinner format', 'The Harbor dinner is a curated format.'),
		page('acme.md', 'Acme agreement', 'The Acme agreement was signed.'),
		otherPage('brain-b', page('template.md', 'Agreement template', 'This agreement has a format.')),
		otherPage('brain-b', page('acme.md', 'Acme', 'The Acme agreement sets the rate.'))
	];
	const hubPairs = planStep(hub, new Map(), null, 48, () => true, true).pairs.map(({ pair }) =>
		[...pair].sort().join('|')
	);
	check(
		'between brains a page is a candidate only when it holds every word of the title',
		JSON.stringify(hubPairs.sort()) ===
			JSON.stringify([[otherPageId('brain-b', 'acme.md'), 'acme.md'].sort().join('|')]),
		JSON.stringify(hubPairs)
	);
	// Two brains with much to say about a title, and one that states it once, differently.
	const rate = page('rate.md', 'Day rate', 'The day rate is 1500.');
	const contract = otherPage('legal', page('msa.md', 'Acme contract', 'The day rate is 1800.'));
	const crowd = ['ops', 'sales'].flatMap((brain) =>
		[1, 2, 3, 4].map((i) =>
			otherPage(
				brain,
				page(`rate-${i}.md`, `Day rate history ${i}`, 'Day rate, day rate, day rate.')
			)
		)
	);
	const rateHits = (others: PageText[]) =>
		planStep([rate, ...others], new Map(), null, 48, () => true, true)
			.pairs.filter(({ pair }) => pair.includes(rate.path))
			.map(({ pair }) => pair.find((id) => id !== rate.path)!);
	const crowded = rateHits([contract, ...crowd]);
	check(
		'against several brains, every pair a check against one of them plans is planned',
		rateHits([contract]).join() === contract.path && crowded.includes(contract.path),
		JSON.stringify(crowded)
	);
	check(
		'and each brain still gives a page at most its three best hits',
		['ops', 'sales'].every(
			(brain) =>
				crowded.filter((id) => crowd.some((p) => p.path === id && p.other?.brainId === brain))
					.length === 3
		),
		JSON.stringify(crowded)
	);
	check(
		'inside a brain one shared word is still enough',
		relatedPages(hub[0], [hub[1], { ...hub[2], path: 't.md' }]).includes('t.md')
	);
	const elsewhere = otherPage('local/b', page('a/b.md', 'T', ''));
	check(
		"a page of another brain keeps its path there, under an id this brain's pages cannot have",
		pagePath(elsewhere) === 'a/b.md' &&
			elsewhere.other?.brainId === 'local/b' &&
			isOtherPage(elsewhere.path) &&
			elsewhere.path !== otherPage('local/c', page('a/b.md', 'T', '')).path &&
			pagePath(page('a/b.md', 'T', '')) === 'a/b.md' &&
			!isOtherPage('a/b.md')
	);

	const LOW = 'The day rate for Acme engagement is $1,200 per day.';
	const HIGH = 'As of 2026-01 the Acme engagement day rate is $1,500 per day.';
	const homeSrc = await mkdtemp(join(tmpdir(), 'ee-home-'));
	const otherSrc = await mkdtemp(join(tmpdir(), 'ee-other-'));
	// The home brain disagrees with itself (HIGH against LOW) and with the other brain's
	// page at the same path. Only the second is this pass's business.
	await seed(homeSrc, 'agreements/acme.md', `# Acme engagement terms\n\nHOME-TERMS ${HIGH}\n`);
	await seed(homeSrc, 'notes/acme.md', `# Acme engagement notes\n\nHOME-NOTES ${LOW}\n`);
	await seed(homeSrc, 'misc/garden.md', '# Garden\n\nHOME-GARDEN Tomatoes and basil.\n');
	await seed(otherSrc, 'agreements/acme.md', `# Acme engagement\n\nOTHER-RATES ${LOW}\n`);
	await seed(otherSrc, 'misc/garden.md', '# Garden\n\nOTHER-GARDEN Tomatoes and basil.\n');
	// An old copy that says so. It disagrees with everything current, by design.
	await seed(
		otherSrc,
		'archive/acme.md',
		'---\nstatus: deprecated\n---\n# Acme engagement terms\n\nOTHER-ARCHIVE The day rate for Acme engagement is $900 per day.\n'
	);
	const home = await openFolderAsBrain(homeSrc, 'wiki');
	const other = await openFolderAsBrain(otherSrc, 'wiki');
	const db = home.db as unknown as D1Database;
	try {
		const prompts: string[] = [];
		const gateway: Pick<Gateway, 'chatJson'> = {
			async chatJson<T>(_system: string, user: string) {
				prompts.push(user);
				const highFirst = user.indexOf('$1,500') < user.indexOf('$1,200');
				const claims =
					user.includes('$1,200') && user.includes('$1,500')
						? [
								{
									subject: 'Acme day rate',
									fact: 'acme day rate',
									quote_a: highFirst ? HIGH : LOW,
									quote_b: highFirst ? LOW : HIGH,
									value_a: highFirst ? '$1,500' : '$1,200',
									value_b: highFirst ? '$1,200' : '$1,500',
									explained: false,
									stands: 'a',
									// A patch that would pass every check inside one brain.
									action: 'patch',
									patch: { page: 'a', find: 'per day', replace: 'a day' },
									why: 'Page A and page B state different rates.'
								}
							]
						: [];
				return { value: { claims } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		const against = {
			brainId: other.brainId,
			handle: 'handbook-1a2b3c',
			index: d1Index(other.indexDb as unknown as D1Database)(other.brainId),
			store: other.store,
			repo: other.locator,
			config: other.config
		};
		const base = {
			db,
			index: d1Index(home.indexDb as unknown as D1Database)(home.brainId),
			brainId: home.brainId,
			orgId: 'o1',
			config: home.config,
			store: home.store,
			repo: home.locator,
			gateway,
			against: { all: false, brains: [against] }
		};

		const first = await advanceConsolidation({ ...base, newRunId: () => 'x1' }, NOW);
		const sides = (prompt: string) => ({
			home: (prompt.match(/HOME-[A-Z]+/g) ?? []).length,
			other: (prompt.match(/OTHER-[A-Z]+/g) ?? []).length
		});
		check(
			'the pass sends the model only pairs with one page from each brain',
			first.status === 'done' &&
				prompts.length > 0 &&
				prompts.every((p) => sides(p).home === 1 && sides(p).other === 1),
			JSON.stringify(prompts.map(sides))
		);
		check(
			'a page marked deprecated is left out of the pass, and the reply counts it',
			first.pagesDeprecated === 1 &&
				prompts.every((p) => !p.includes('OTHER-ARCHIVE')) &&
				consolidationStepText(first, 'x').includes('1 page(s) marked deprecated were left out.'),
			consolidationStepText(first, 'x')
		);
		check(
			'deprecated is read from the status field, whatever its case, and from nothing else',
			isDeprecated(new Map([['status', ['Deprecated ']]])) &&
				!isDeprecated(new Map([['status', ['stable']]])) &&
				!isDeprecated(new Map([['type', ['deprecated']]])) &&
				!isDeprecated(undefined)
		);
		check(
			'a prompt names each page by its path, without the marker for the other brain',
			prompts.every((p) => !p.includes('path="//'))
		);

		const rows = await readFindings(db, home.brainId);
		const row = rows[0];
		const copies = await readFindings(db, other.brainId);
		const copy = copies[0];
		check(
			"one check queues the disagreement in both brains' queues",
			rows.length === 1 && row.kind === 'conflict' && copies.length === 1,
			JSON.stringify({ rows, copies })
		);
		const otherShas = await against.index.pageShas();
		const homeShas = await base.index.pageShas();
		check(
			"the other brain's copy reads from its side: its page as the path, this brain's beside it",
			JSON.stringify(copy?.paths) === JSON.stringify(['wiki/agreements/acme.md']) &&
				copy?.other?.brainId === home.brainId &&
				copy?.other?.sha === homeShas.get('wiki/agreements/acme.md') &&
				copy?.pageShas['wiki/agreements/acme.md'] === otherShas.get('wiki/agreements/acme.md') &&
				copy?.evidence[0] === `wiki/agreements/acme.md: "${LOW}"` &&
				copy?.evidence[1] === `In the other brain, wiki/agreements/acme.md: "${HIGH}"`,
			JSON.stringify(copy)
		);
		check(
			'the explanation names each page as the quotes beside it do, from either brain',
			row?.evidence[2] === "The other brain's page and this brain's page state different rates." &&
				copy?.evidence[2] === "This brain's page and the other brain's page state different rates.",
			JSON.stringify([row?.evidence[2], copy?.evidence[2]])
		);
		check(
			'each copy carries the key of the other, and they differ',
			!!row?.linkedKey &&
				row.linkedKey === copy?.key &&
				copy.linkedKey === row.key &&
				row.key !== copy.key &&
				!copy.key.includes(home.brainId),
			JSON.stringify([row?.key, row?.linkedKey, copy?.key, copy?.linkedKey])
		);
		{
			const open = async () => [
				(await readFindings(db, home.brainId)).length,
				(await readFindings(db, other.brainId)).length
			];
			await answerLinkedFindings(db, home.brainId, [{ key: row.key, dismissed: true }], NOW);
			check(
				'dismissing it in one brain closes the copy in the other, and leaves its own row to the ledger',
				(await open()).join() === '1,0',
				(await open()).join()
			);
			await answerLinkedFindings(db, home.brainId, [{ key: row.key, dismissed: false }], NOW);
			check('restoring it there opens the copy again', (await open()).join() === '1,1');
			await answerLinkedFindings(db, other.brainId, [{ key: copy.key, dismissed: true }], NOW);
			check('it works from the other side too', (await open()).join() === '0,1');
			await answerLinkedFindings(db, home.brainId, [{ key: row.key, dismissed: false }], NOW);
			check(
				'a brain whose copy was closed from the other side can restore its own',
				(await open()).join() === '1,1'
			);
			await answerLinkedFindings(db, home.brainId, [{ key: 'conflict:none', dismissed: true }]);
			check('a key with no copy changes nothing', (await open()).join() === '1,1');
		}
		{
			const one = { brainId: 'b-legal', path: 'wiki/a.md', sha: 's1' };
			const two = { brainId: 'b-admin', path: 'wiki/b.md', sha: 's2' };
			const m = acrossMemory(one, two, 'v');
			check(
				'a pair of pages in two brains is remembered the same way from either brain',
				JSON.stringify(m) === JSON.stringify(acrossMemory(two, one, 'v')) &&
					m.brainId === 'b-admin' &&
					m.otherBrainId === 'b-legal' &&
					m.fingerprint === 'v:s2:s1' &&
					acrossMemory({ ...one, sha: 's9' }, two, 'v').fingerprint !== m.fingerprint,
				JSON.stringify(m)
			);
		}
		check(
			"it carries this brain's page as its path and the other brain's page beside it",
			JSON.stringify(row?.paths) === JSON.stringify(['wiki/agreements/acme.md']) &&
				row?.other?.brainId === other.brainId &&
				row?.other?.path === 'wiki/agreements/acme.md' &&
				row?.other?.sha === otherShas.get('wiki/agreements/acme.md') &&
				JSON.stringify(Object.keys(row?.pageShas ?? {})) ===
					JSON.stringify(['wiki/agreements/acme.md']),
			JSON.stringify(row)
		);
		check(
			'its evidence says which quote is from the other brain',
			row?.evidence[0] === `wiki/agreements/acme.md: "${HIGH}"` &&
				row?.evidence[1] === `In the other brain, wiki/agreements/acme.md: "${LOW}"`,
			JSON.stringify(row?.evidence)
		);
		check(
			'its key names the other page only by a digest',
			!!row &&
				row.key.startsWith('conflict:') &&
				row.key.includes('x:') &&
				!row.key.includes(other.brainId) &&
				row.key.split('wiki/agreements/acme.md').length === 2,
			row?.key
		);
		const proposal = row?.proposal as Proposal;
		check(
			'a finding between brains proposes no patch and waits for a person',
			proposal.patch === null &&
				proposal.tier === 'person' &&
				proposal.action === 'person' &&
				proposal.stands === null,
			JSON.stringify(proposal)
		);
		check(
			"it runs under its own pass, leaving the brain's own pass alone",
			(await readRun(db, home.brainId, other.brainId))?.status === 'done' &&
				(await readRun(db, home.brainId)) === null
		);
		check(
			'the reply says how to continue against the same brain',
			consolidationStepText({ ...first, status: 'running' }, against.handle).includes(
				'and against "handbook-1a2b3c"'
			) && consolidationStepText(first, against.handle).startsWith('The check against')
		);

		prompts.length = 0;
		const again = await advanceConsolidation({ ...base, newRunId: () => 'x2' }, NOW);
		check(
			'a second pass checks nothing while neither brain has changed',
			again.status === 'done' &&
				again.pairsChecked === 0 &&
				again.pairsUnchanged === first.pairsChecked &&
				prompts.length === 0
		);

		{
			// What an earlier check said about the same pair, under other values, in each
			// queue, and a finding about another pair.
			const [mine, theirs] = await pairQueues(
				otherPage(other.brainId, {
					path: 'wiki/agreements/acme.md',
					title: 'Acme engagement',
					content: ''
				}),
				{ path: 'wiki/agreements/acme.md', title: 'Acme engagement terms', content: '' },
				home.brainId
			);
			const old = '0123456789abcdef';
			const elsewhere = `conflict:wiki/misc/garden.md|x:${old}:${old}`;
			await upsertFindings(
				db,
				home.brainId,
				[
					{ ...row, key: mine.prefix + old, linkedKey: null },
					{ ...row, key: elsewhere, linkedKey: null }
				],
				NOW
			);
			await upsertFindings(db, other.brainId, [{ ...copy, key: theirs.prefix + old }], NOW);
			const keys = async (brainId: string) =>
				(await readFindings(db, brainId)).map((f) => f.key).sort();
			check(
				'the queues name the pair by the prefix its keys carry',
				row.key.startsWith(mine.prefix) &&
					copy.key.startsWith(theirs.prefix) &&
					theirs.brainId === other.brainId &&
					(await keys(home.brainId)).length === 3 &&
					(await keys(other.brainId)).length === 2
			);
			await advanceConsolidation({ ...base, fresh: true, newRunId: () => 'x2f' }, NOW);
			check(
				"a pair checked again keeps only what this check found, in both brains' queues",
				JSON.stringify(await keys(home.brainId)) === JSON.stringify([row.key, elsewhere].sort()) &&
					JSON.stringify(await keys(other.brainId)) === JSON.stringify([copy.key]),
				JSON.stringify([await keys(home.brainId), await keys(other.brainId)])
			);
			await deleteFindings(db, home.brainId, [elsewhere]);

			// A pair no pass selects, whose quote is gone from this brain's page.
			const far = 'wiki/misc/garden.md';
			await upsertFindings(
				db,
				home.brainId,
				[
					{
						...row,
						key: 'conflict:far-home',
						linkedKey: 'conflict:far-other',
						paths: [far],

						quotes: [{ path: far, text: 'no longer written here' }],
						runId: 'earlier'
					}
				],
				NOW
			);
			await upsertFindings(db, other.brainId, [{ ...copy, key: 'conflict:far-other' }], NOW);
			await advanceConsolidation({ ...base, newRunId: () => 'x2g' }, NOW);
			check(
				'a finished pass between brains removes a conflict whose quote is gone from both queues',
				JSON.stringify(await keys(home.brainId)) === JSON.stringify([row.key]) &&
					JSON.stringify(await keys(other.brainId)) === JSON.stringify([copy.key]),
				JSON.stringify([await keys(home.brainId), await keys(other.brainId)])
			);
		}

		await other.store.write(other.locator, {
			message: 'Edit the other brain',
			writes: [
				{
					path: 'wiki/agreements/acme.md',
					content: `# Acme engagement\n\nOTHER-RATES ${LOW}\n\nReviewed.\n`
				}
			]
		});
		prompts.length = 0;
		// Closed from the home side before the edit: a refreshed finding stays closed.
		await answerLinkedFindings(db, home.brainId, [{ key: row.key, dismissed: true }], NOW);
		const edited = await advanceConsolidation({ ...base, newRunId: () => 'x3' }, NOW);
		const refreshed = (await readFindings(db, home.brainId))[0];
		check(
			'checking the pair again does not reopen a copy that was dismissed from the other brain',
			(await readFindings(db, other.brainId)).length === 0
		);
		await answerLinkedFindings(db, home.brainId, [{ key: row.key, dismissed: false }], NOW);
		check(
			'and the copy is refreshed with the pair',
			(await readFindings(db, other.brainId))[0]?.runId === 'x3'
		);
		check(
			'an edit in the other brain sends its pairs back to the model and refreshes the finding',
			edited.pairsChecked > 0 &&
				prompts.length === edited.pairsChecked &&
				prompts.every((p) => p.includes('OTHER-RATES')) &&
				refreshed.key === row.key &&
				refreshed.other?.sha !== row.other?.sha &&
				refreshed.runId === 'x3',
			JSON.stringify({ edited, refreshed })
		);

		// A third brain, and one pass against both others.
		const thirdSrc = await mkdtemp(join(tmpdir(), 'ee-third-'));
		await seed(thirdSrc, 'rates/acme.md', `# Acme engagement\n\nTHIRD-RATES ${LOW}\n`);
		const third = await openFolderAsBrain(thirdSrc, 'wiki');
		try {
			const everyone = {
				all: true,
				brains: [
					against,
					{
						brainId: third.brainId,
						handle: 'ops-9f8e7d',
						index: d1Index(third.indexDb as unknown as D1Database)(third.brainId),
						store: third.store,
						repo: third.locator,
						config: third.config
					}
				]
			};
			prompts.length = 0;
			const all = await advanceConsolidation(
				{ ...base, against: everyone, newRunId: () => 'all1' },
				NOW
			);
			const marks = (prompt: string) => ({
				home: (prompt.match(/HOME-[A-Z]+/g) ?? []).length,
				away: (prompt.match(/(OTHER|THIRD)-[A-Z]+/g) ?? []).length
			});
			check(
				'against every other brain, a pair is one page of this brain and one of another, never two others',
				all.status === 'done' &&
					prompts.every((p) => marks(p).home === 1 && marks(p).away === 1) &&
					prompts.some((p) => p.includes('THIRD-RATES')),
				JSON.stringify(prompts.map(marks))
			);
			check(
				'and a pair already checked against one brain is not sent to the model again',
				prompts.every((p) => !p.includes('OTHER-')) && all.pairsUnchanged > 0,
				JSON.stringify(prompts.map(marks))
			);
			const found = await readFindings(db, home.brainId);
			check(
				'each finding names the brain its other page is in',
				found.length === 2 &&
					found.some((f) => f.other?.brainId === other.brainId) &&
					found.some(
						(f) => f.other?.brainId === third.brainId && f.other.path === 'wiki/rates/acme.md'
					) &&
					found[0].key !== found[1].key,
				JSON.stringify(found.map((f) => f.other))
			);
			check(
				'that pass has its own run state, apart from a pass against one brain',
				(await readRun(db, home.brainId, AGAINST_ALL))?.runId === 'all1' &&
					(await readRun(db, home.brainId, other.brainId))?.runId === 'x3'
			);
			const named = async (sql: string, ...binds: string[]) =>
				(
					await db
						.prepare(sql)
						.bind(home.brainId, ...binds)
						.all<{ other_brain_id: string | null }>()
				).results.map((r) => r.other_brain_id);
			const itemBrains = await named(
				`SELECT DISTINCT CASE WHEN brain_id = ?1 THEN other_brain_id ELSE brain_id END AS other_brain_id
				   FROM brain_pass_items
				  WHERE kind = '${ACROSS_KIND}' AND (brain_id = ?1 OR other_brain_id = ?1)`
			);
			check(
				'each pair it remembers names both brains, so it goes when either does',
				itemBrains.length === 2 &&
					itemBrains.includes(other.brainId) &&
					itemBrains.includes(third.brainId),
				JSON.stringify(itemBrains)
			);
			check(
				'a pass against one brain records that brain, and a pass against all records none',
				JSON.stringify(
					await named(
						'SELECT other_brain_id FROM brain_passes WHERE brain_id = ?1 AND kind = ?2',
						`consolidation:${other.brainId}`
					)
				) === JSON.stringify([other.brainId]) &&
					JSON.stringify(
						await named(
							"SELECT other_brain_id FROM brain_passes WHERE brain_id = ?1 AND kind = 'consolidation:all'"
						)
					) === JSON.stringify([null])
			);
			check(
				'its reply says how to continue it',
				consolidationStepText({ ...all, status: 'running' }, AGAINST_ALL).includes(
					'and against "all" again'
				) &&
					consolidationStepText(all, AGAINST_ALL).startsWith('The check against every other brain')
			);
			prompts.length = 0;
			const allAgain = await advanceConsolidation(
				{ ...base, against: everyone, newRunId: () => 'all2' },
				NOW
			);
			check(
				'and asking again checks nothing',
				allAgain.pairsChecked === 0 &&
					allAgain.pairsUnchanged === all.pairsChecked + all.pairsUnchanged &&
					!prompts.length
			);
			// Issue #312: an edit in one of the other brains reaches an incremental pass against all.
			await third.store.write(third.locator, {
				message: 'Edit the third brain',
				writes: [
					{ path: 'wiki/rates/acme.md', content: `# Acme engagement\n\nTHIRD-RATES ${HIGH}\n` }
				]
			});
			prompts.length = 0;
			const afterEdit = await advanceConsolidation(
				{ ...base, against: everyone, newRunId: () => 'all3' },
				NOW
			);
			check(
				'against all, an edit in another brain sends its pairs back to the model, and only those',
				afterEdit.pairsChecked > 0 &&
					prompts.length === afterEdit.pairsChecked &&
					prompts.every((p) => p.includes('THIRD-RATES')),
				JSON.stringify({ afterEdit, prompts: prompts.map(marks) })
			);
			// Put the page back and let the pass remember it, for the scheduled checks below.
			await third.store.write(third.locator, {
				message: 'Restore the third brain',
				writes: [
					{ path: 'wiki/rates/acme.md', content: `# Acme engagement\n\nTHIRD-RATES ${LOW}\n` }
				]
			});
			await advanceConsolidation({ ...base, against: everyone, newRunId: () => 'all4' }, NOW);

			// The scheduled organization pass over the same three brains, and two it cannot
			// use: one whose storage does not open, one that does not take part.
			const part = (b: ComparedBrain, on = true): ComparedBrain => ({
				...b,
				config: { ...b.config, orgChecks: on }
			});
			const legal = part({
				brainId: home.brainId,
				handle: 'legal-0a1b2c',
				index: base.index,
				store: home.store,
				repo: home.locator,
				config: home.config
			});
			const members: ComparedBrain[] = [legal, part(against), part(everyone.brains[1])];
			const stepped: { home: string; against: string[]; all: boolean }[] = [];
			const orgPass = (brains: ComparedBrain[], now: number, maxSteps?: number, stands?: number) =>
				runOrgPass({
					db,
					now,
					maxSteps,
					stands,
					orgs: ['o1'],
					listBrains: async () => [
						...brains.map((b) => ({ brain_id: b.brainId })),
						{ brain_id: 'gone' }
					],
					open: async (row) => {
						const found = brains.find((b) => b.brainId === row.brain_id);
						if (!found) throw new Error('storage unreachable');
						return found;
					},
					advance: (orgId, h, vs) => {
						stepped.push({
							home: h.brainId,
							against: vs.brains.map((b) => b.brainId),
							all: vs.all
						});
						return advanceConsolidation(
							{
								db,
								index: h.index,
								brainId: h.brainId,
								orgId,
								config: h.config,
								store: h.store,
								repo: h.repo,
								gateway,
								against: vs
							},
							now
						);
					}
				});

			prompts.length = 0;
			const lone = await orgPass(
				[legal, part(against, false), part(everyone.brains[1], false)],
				NOW
			);
			check(
				'scheduled: with one brain taking part nothing runs',
				lone.steps === 0 && lone.orgs[0].brains === 0 && !stepped.length && !prompts.length,
				JSON.stringify(lone)
			);

			const two = await orgPass([legal, part(against), part(everyone.brains[1], false)], NOW);
			check(
				'scheduled: a brain that does not take part is neither checked nor compared against',
				stepped.length === 1 &&
					stepped[0].home === other.brainId &&
					JSON.stringify(stepped[0].against) === JSON.stringify([home.brainId]) &&
					prompts.every((p) => !p.includes('THIRD-')),
				JSON.stringify(stepped)
			);
			check(
				'scheduled: a brain whose pass finished within the day is not started again',
				two.steps === 1 && two.orgs[0].steps.every((s) => s.brainId !== home.brainId)
			);
			check(
				'scheduled: a brain that does not open is reported and the rest run',
				JSON.stringify(two.orgs[0].unopened) === JSON.stringify(['gone']) &&
					two.orgs[0].brains === 2
			);
			check(
				'scheduled: a pair the first brain checked is not sent to the model from the second',
				!prompts.length && two.orgs[0].steps[0].pairsChecked === 0 && two.orgs[0].pending === 0,
				JSON.stringify(two)
			);
			const theirs = await readFindings(db, other.brainId);
			check(
				"scheduled: the second brain's queue has the finding all the same, naming the first brain's page",
				theirs.length === 1 &&
					theirs[0].other?.brainId === home.brainId &&
					JSON.stringify(theirs[0].paths) === JSON.stringify(['wiki/agreements/acme.md']),
				JSON.stringify(theirs)
			);
			const starter = await db
				.prepare(
					"SELECT started_by FROM brain_passes WHERE brain_id = ?1 AND kind = 'consolidation:all'"
				)
				.bind(other.brainId)
				.first<{ started_by: string | null }>();
			check('scheduled: the pass records no person as its actor', starter?.started_by === null);

			stepped.length = 0;
			prompts.length = 0;
			const three = await orgPass(members, NOW);
			check(
				'scheduled: a brain that joins sends only the pair nobody has checked, and already holds the finding another brain made about it',
				prompts.length === 1 &&
					prompts[0].includes('THIRD-RATES') &&
					prompts[0].includes('OTHER-RATES') &&
					(await readFindings(db, third.brainId)).length === 1,
				JSON.stringify(prompts.map(marks))
			);
			check(
				'scheduled: a brain that joins is checked against every other one taking part',
				three.steps === 1 &&
					stepped[0].home === third.brainId &&
					stepped[0].all &&
					JSON.stringify([...stepped[0].against].sort()) ===
						JSON.stringify([home.brainId, other.brainId].sort()),
				JSON.stringify(stepped)
			);

			stepped.length = 0;
			prompts.length = 0;
			const nextDay = await orgPass(members, NOW + ORG_PASS_EVERY_MS);
			check(
				'scheduled: a day later every brain is stepped again, and no unchanged pair goes to the model',
				nextDay.steps === 3 &&
					new Set(stepped.map((s) => s.home)).size === 3 &&
					nextDay.orgs[0].steps.every((s) => s.status === 'done' && s.pairsChecked === 0) &&
					prompts.length === 0,
				JSON.stringify(nextDay)
			);
			// Asked for by a person: a finished pass stands for minutes, not a day.
			const soon = NOW + ORG_PASS_EVERY_MS + ORG_PASS_NOW_STANDS_MS;
			const tooSoon = await orgPass(members, soon - 1, 1, ORG_PASS_NOW_STANDS_MS);
			check(
				'now: asked again within minutes of every pass finishing, nothing runs',
				tooSoon.steps === 0 &&
					tooSoon.orgs[0].pending === 0 &&
					/3 brains take part \(1 could not be opened\)\. Each one's check finished in the last 10 minutes, so nothing was run/.test(
						orgPassNowText(tooSoon.orgs[0])
					),
				orgPassNowText(tooSoon.orgs[0])
			);
			const nowRun = await orgPass(members, soon, 1, ORG_PASS_NOW_STANDS_MS);
			check(
				'now: after that it takes the one step it was given and says how many brains are left',
				nowRun.steps === 1 &&
					nowRun.orgs[0].pending === 2 &&
					/in progress, 2 brain\(s\) still to finish\..*against "organization" again to continue\.$/.test(
						orgPassNowText(nowRun.orgs[0])
					),
				orgPassNowText(nowRun.orgs[0])
			);
			await orgPass(members, soon, 1, ORG_PASS_NOW_STANDS_MS);
			const lastStep = await orgPass(members, soon, 1, ORG_PASS_NOW_STANDS_MS);
			check(
				'now: the call that steps the last brain says the checks finished',
				lastStep.orgs[0].pending === 0 &&
					/The organization's checks finished\./.test(orgPassNowText(lastStep.orgs[0])),
				orgPassNowText(lastStep.orgs[0])
			);
			stepped.length = 0;
			const capped = await orgPass(members, NOW + 3 * ORG_PASS_EVERY_MS, 2);
			check(
				'scheduled: one run takes no more steps than its budget',
				capped.steps === 2 && stepped.length === 2
			);
		} finally {
			await third.cleanup();
			await rm(thirdSrc, { recursive: true, force: true });
		}

		const own = await advanceConsolidation(
			{ ...base, against: undefined, newRunId: () => 'own' },
			NOW
		);
		check(
			'the brain checked on its own still finds its own disagreement',
			own.status === 'done' &&
				(await readFindings(db, home.brainId)).some((f) => !f.other && f.paths.length === 2)
		);
	} finally {
		await home.cleanup();
		await other.cleanup();
		await rm(homeSrc, { recursive: true, force: true });
		await rm(otherSrc, { recursive: true, force: true });
	}
}

console.log('\na folder opened as a brain for a report');
{
	const src = await mkdtemp(join(tmpdir(), 'ee-mount-'));
	await seed(src, 'wiki/a.md', '# A\n');
	await seed(src, 'raw/b.md', '# B\n');
	await seed(
		src,
		'.isomorphic.json',
		JSON.stringify({ paths: { 'wiki/': 'content', 'raw/': 'source' } })
	);
	const paths = async (rootName?: string) => {
		const b = await openFolderAsBrain(src, rootName);
		try {
			const listed = await comparablePages({
				index: d1Index(b.indexDb as unknown as D1Database)(b.brainId),
				store: b.store,
				repo: b.locator,
				config: b.config
			});
			return listed.pages.map((p) => p.path).join();
		} finally {
			await b.cleanup();
		}
	};
	check(
		"under '' its pages keep their paths and its own config decides",
		(await paths('')) === 'wiki/a.md'
	);
	check(
		'under a name every page goes in that folder',
		(await paths('x')) === 'x/raw/b.md,x/wiki/a.md'
	);
	await rm(src, { recursive: true, force: true });
}

console.log('\nconsolidation: status drift between linked pages');
{
	const page = (path: string, content: string, brain?: string): PageText => {
		const p = { path, title: path, content };
		return brain ? otherPage(brain, p) : p;
	};
	const stages = (byPath: Record<string, string>) => (p: PageText) =>
		byPath[p.path] ? [{ key: 'stage', value: byPath[p.path] }] : [];
	const client = 'wiki/clients/acme.md';
	const deal = 'wiki/agreements/acme-msa.md';
	const theirs = otherPageId('legal', deal);
	const differ = { [client]: 'negotiating', [theirs]: 'executed' };
	const pairsFor = (
		link: string,
		values: Record<string, string> = differ,
		extra: PageText[] = []
	) =>
		[
			...linkedStatusPairs(
				[page(client, link), page(deal, 'Signed 2026-01-05.', 'legal'), ...extra],
				stages(values)
			).keys()
		].join();
	const one = pairId([theirs, client]);
	check(
		'a page and one it names in another brain are a pair when their stages differ',
		pairsFor(`See ${deal}.`) === one,
		pairsFor(`See ${deal}.`)
	);
	check(
		'by a web address, a link that climbs out of the brain, or a link with encoded characters too',
		pairsFor(`[MSA](https://x.example/b/legal-1a2b3c/${deal})`) === one &&
			pairsFor(`[MSA](../../../legal/${deal}#terms)`) === one &&
			pairsFor(`[MSA](https://x.example/b/legal-1a2b3c/${deal.replaceAll('-', '%2D')})`) === one
	);
	check(
		'the pair is the same from the other side, and when the other page holds the link',
		[
			...linkedStatusPairs(
				[page(client, 'x'), page(deal, `For ${client}.`, 'legal')],
				stages(differ)
			).keys()
		].join() === one
	);
	check(
		'no pair for the same stage, a page with none, or no link',
		pairsFor(`See ${deal}.`, { [client]: 'Executed', [theirs]: 'executed' }) === '' &&
			pairsFor(`See ${deal}.`, { [client]: 'negotiating' }) === '' &&
			pairsFor(`See ${deal}.`, { [theirs]: 'executed' }) === '' &&
			pairsFor('No link, only acme-msa.md.') === ''
	);
	const mentions = (text: string) => pathMentions(text).map((m) => m.segments.join('/'));
	check(
		'a path ends at its .md, whatever follows it',
		mentions('See wiki/a.md. [b](wiki/b.md#x), wiki/c.mdx, wiki/d.md/e, .md').join() ===
			'wiki/a.md,wiki/b.md',
		mentions('See wiki/a.md. [b](wiki/b.md#x), wiki/c.mdx, wiki/d.md/e, .md').join()
	);
	const image = `![x](data:image/png;base64,${'aB3/+'.repeat(200_000)})`;
	const began = performance.now();
	const beside = mentions(`${image} ${deal}`).join();
	const took = performance.now() - began;
	check(
		'an embedded image does not slow the reading of a page down',
		beside === deal && took < 2_000,
		`${Math.round(took)}ms`
	);
	const same = [page(deal, 'Our own copy.')];
	check(
		"a path this brain also has names this brain's page, unless it is in a web address",
		pairsFor(`See ${deal}.`, differ, same) === '' &&
			pairsFor(`https://x.example/b/legal-1a2b3c/${deal}`, differ, same) === one
	);
	check(
		'two other brains are never paired',
		linkedStatusPairs(
			[page(client, `See ${deal}.`, 'sales'), page(deal, 'x', 'legal')],
			stages({ [otherPageId('sales', client)]: 'negotiating', [theirs]: 'executed' })
		).size === 0
	);
	check(
		'lifecycle values come from stage, state and status, never the status of the page itself',
		JSON.stringify(
			lifecycleOf(
				new Map([
					['stage', ['Negotiating ']],
					['status', ['stable', 'open']],
					['type', ['client']]
				])
			)
		) ===
			JSON.stringify([
				{ key: 'stage', value: 'Negotiating' },
				{ key: 'status', value: 'open' }
			]) && lifecycleOf(undefined).length === 0
	);

	const homeSrc = await mkdtemp(join(tmpdir(), 'ee-crm-'));
	const otherSrc = await mkdtemp(join(tmpdir(), 'ee-legal-'));
	await seed(
		homeSrc,
		'clients/acme.md',
		'---\ntype: client\nstage: negotiating\n---\n# Acme\n\nTerms: wiki/agreements/services-2026.md\n'
	);
	await seed(homeSrc, 'clients/zenith.md', '---\nstage: negotiating\n---\n# Zenith\n\nNo link.\n');
	await seed(
		otherSrc,
		'agreements/services-2026.md',
		'---\ntype: agreement\nstage: executed\nsigned: 2026-01-05\n---\n# Master services agreement 2026\n\nBetween us and the client.\n'
	);
	// An ordinary pair, matched by title, for comparison.
	await seed(otherSrc, 'clients/zenith.md', '# Zenith\n\nNo status.\n');
	const home = await openFolderAsBrain(homeSrc, 'wiki');
	const other = await openFolderAsBrain(otherSrc, 'wiki');
	const db = home.db as unknown as D1Database;
	try {
		const prompts: string[] = [];
		let screens = 0;
		const gateway: Pick<Gateway, 'chatJson' | 'decide'> = {
			// A screen that clears every pair, and finds every claim worth raising.
			async decide(_state, questions): ReturnType<NonNullable<Gateway['decide']>> {
				const [name] = Object.keys(questions);
				if (name === 'conflict') screens++;
				return {
					value: { [name]: { noul: name === 'conflict' ? 0 : 0.9 } },
					model: JEV_MODEL,
					costUsd: 0
				} as unknown as Awaited<ReturnType<NonNullable<Gateway['decide']>>>;
			},
			async chatJson<T>(_system: string, user: string) {
				prompts.push(user);
				const homeFirst = user.indexOf('stage: negotiating') < user.indexOf('stage: executed');
				const [a, b] = homeFirst ? ['negotiating', 'executed'] : ['executed', 'negotiating'];
				const claims = [
					{
						subject: 'Acme agreement stage',
						fact: 'agreement stage',
						quote_a: `stage: ${a}`,
						quote_b: `stage: ${b}`,
						value_a: a,
						value_b: b,
						explained: false,
						stands: homeFirst ? 'b' : 'a',
						action: 'person',
						patch: null,
						why: 'The agreement is signed.'
					}
				];
				return { value: { claims } as T, model: HAIKU_MODEL, costUsd: 0.001 };
			}
		};
		const side = (b: typeof home, handle: string) => ({
			brainId: b.brainId,
			handle,
			index: d1Index(b.indexDb as unknown as D1Database)(b.brainId),
			store: b.store,
			repo: b.locator,
			config: b.config
		});
		const run = (from: typeof home, to: typeof home, runId: string) =>
			advanceConsolidation(
				{
					...side(from, 'x'),
					db,
					orgId: 'o1',
					gateway,
					against: { all: false, brains: [side(to, 'legal-1a2b3c')] },
					newRunId: () => runId
				},
				NOW
			);
		const first = await run(home, other, 's1');
		const rows = await readFindings(db, home.brainId);
		check(
			'a client still negotiating beside its executed agreement is a finding in both brains',
			first.status === 'done' &&
				first.pairsChecked === 2 &&
				rows.length === 1 &&
				rows[0].paths.join() === 'wiki/clients/acme.md' &&
				rows[0].other?.path === 'wiki/agreements/services-2026.md' &&
				(await readFindings(db, other.brainId)).length === 1,
			JSON.stringify({ first, rows })
		);
		check(
			'the pair skips the screen an ordinary pair goes through, and its prompt gives both statuses and the rule',
			screens === 1 &&
				first.pairsScreened === 1 &&
				prompts.length === 1 &&
				/page_[ab]: stage: negotiating/.test(prompts[0]) &&
				/page_[ab]: stage: executed/.test(prompts[0]) &&
				prompts[0].includes(LINKED_STATUS_RULE)
		);
		check(
			'no other pair is told about statuses',
			!triagePrompt(page('a.md', 'x'), page('b.md', 'y')).includes('<statuses>')
		);
		await run(home, other, 's2');
		await run(other, home, 's3');
		check('checked once, from either brain, while neither page changes', prompts.length === 1);

		// As a pass remembered the pair before it was checked for status drift: under the
		// version an ordinary pair has.
		await db
			.prepare(
				`UPDATE brain_pass_items SET fingerprint =
					(SELECT substr(o.fingerprint, 1, instr(o.fingerprint, ':')) FROM brain_pass_items o WHERE o.item LIKE '%zenith%')
					|| substr(fingerprint, instr(fingerprint, ':') + 1)
				WHERE item LIKE '%services-2026%'`
			)
			.run();
		await run(home, other, 's4');
		check(
			'a pair checked before as an ordinary one is checked again, and the ordinary pair is not',
			prompts.length === 2 && screens === 1
		);
	} finally {
		await home.cleanup();
		await other.cleanup();
		await rm(homeSrc, { recursive: true, force: true });
		await rm(otherSrc, { recursive: true, force: true });
	}
}

console.log('\nthe scheduled organization pass: one run across organizations');
{
	const db = localD1(':memory:').db as unknown as D1Database;
	await entitled(db, 'o1');
	await entitled(db, 'o2');
	await db
		.prepare(
			entitlementSql({
				kind: 'grant',
				orgId: 'o-lapsed',
				feature: FEATURES.enterprise,
				source: 'trial',
				now: NOW - 10,
				expiresAt: NOW - 1
			})
		)
		.run();
	check(
		'it covers the organizations entitled now, and not one whose entitlement ran out',
		JSON.stringify(await listEntitledOrgs(db, FEATURES.enterprise, NOW)) ===
			JSON.stringify(['o1', 'o2']),
		JSON.stringify(await listEntitledOrgs(db, FEATURES.enterprise, NOW))
	);

	const fake = (brainId: string) =>
		({ brainId, handle: brainId, config: { orgChecks: true } }) as unknown as ComparedBrain;
	const orgBrains: Record<string, string[]> = { o1: ['a1', 'a2', 'a3'], o2: ['b1', 'b2'] };
	const state = (status: ConsolidationState['status'], stoppedReason: string | null = null) =>
		({ status, stoppedReason, pairsChecked: 0, findings: 0, costUsd: 0 }) as ConsolidationState;
	const run = (
		advance: (home: string, n: number) => ConsolidationState | { refused: string },
		opts: { now?: number; maxSteps?: number } = {}
	) => {
		const calls: string[] = [];
		return runOrgPass({
			db,
			orgs: ['o1', 'o2'],
			now: opts.now ?? 0,
			maxSteps: opts.maxSteps ?? 10,
			listBrains: async (orgId) => orgBrains[orgId].map((brain_id) => ({ brain_id })),
			open: async (row) => fake(row.brain_id),
			advance: async (_org, home) => {
				calls.push(home.brainId);
				return advance(home.brainId, calls.filter((c) => c === home.brainId).length);
			}
		}).then((report) => ({ report, calls }));
	};

	const all = await run(() => state('done'));
	check(
		'every brain taking part in every organization takes a step',
		all.calls.join() === 'a1,a2,a3,b1,b2' && all.report.steps === 5,
		all.calls.join()
	);
	const midway = await run((_home, n) => state(n < 3 ? 'running' : 'done'));
	check(
		'a pass still under way takes another step in the same run, after the other brains',
		midway.calls.join() === 'a1,a2,a3,a1,a2,a3,a1,a2,a3,b1',
		midway.calls.join()
	);
	const stopped = await run((home) => (home === 'a1' ? state('stopped', 'cap') : state('done')));
	check(
		"a stopped pass ends its organization's run and leaves the next organization alone",
		stopped.calls.join() === 'a1,b1,b2' && stopped.report.orgs[0].steps[0].stoppedReason === 'cap',
		stopped.calls.join()
	);
	const unrun = await run((home) =>
		home.startsWith('a') ? { refused: 'not-entitled' } : state('done')
	);
	check(
		'so does a step the gateway refused, which is reported as stopped with the reason',
		unrun.calls.join() === 'a1,b1,b2' &&
			unrun.report.orgs[0].steps[0].status === 'stopped' &&
			unrun.report.orgs[0].steps[0].stoppedReason === 'not-entitled',
		JSON.stringify(unrun.report.orgs[0].steps)
	);
	const broken = await run((home) => {
		if (home === 'a2') throw new Error('index unreachable');
		return state('done');
	});
	check(
		'a brain whose step throws is reported, and the others still run',
		broken.calls.join() === 'a1,a2,a3,b1,b2' &&
			broken.report.orgs[0].steps[1].status === 'failed' &&
			broken.report.orgs[0].steps[1].error === 'index unreachable'
	);
	check(
		'a stopped pass and one that could not run are still to finish',
		stopped.report.orgs[0].pending === 3 && unrun.report.orgs[0].pending === 3,
		JSON.stringify([stopped.report.orgs[0].pending, unrun.report.orgs[0].pending])
	);
	check(
		'now: a stopped pass is reported with its reason, and one that could not run with what is missing',
		/3 brains take part\. The organization's checks stopped: this month's model spend cap/.test(
			orgPassNowText({
				...stopped.report.orgs[0],
				steps: [{ brainId: 'a1', status: 'stopped', stoppedReason: 'over-cap' }]
			})
		) &&
			/checks stopped: the organization has no enterprise entitlement\./.test(
				orgPassNowText(unrun.report.orgs[0])
			),
		orgPassNowText(unrun.report.orgs[0])
	);
	{
		// One organization, asked for by a person. Its brains' passes finished long ago, so
		// a refused step must not read as finished from what their rows say.
		const asked: string[] = [];
		const now = (refuse: boolean) =>
			runOrgChecksNow(
				{
					db,
					listBrains: async (orgId) => orgBrains[orgId].map((brain_id) => ({ brain_id })),
					open: async (row) => fake(row.brain_id),
					advance: async (orgId, home) => {
						asked.push(`${orgId}:${home.brainId}`);
						return refuse ? { refused: 'not-entitled' } : state('done');
					}
				},
				'o2'
			);
		const refused = await now(true);
		check(
			'now: an organization without the feature is told so, never that its checks finished',
			/stopped: the organization has no enterprise entitlement/.test(refused.text) &&
				!/finished/.test(refused.text) &&
				refused.wire.organization.pending === 2,
			refused.text
		);
		const stepped = await now(false);
		check(
			'now: one call takes one step, in the organization asked for, and reports what is left',
			asked.join() === 'o2:b1,o2:b1' &&
				JSON.stringify(stepped.wire) ===
					JSON.stringify({
						organization: {
							brains: 2,
							pending: 1,
							steps: 1,
							pairsChecked: 0,
							findings: 0,
							costUsd: 0
						}
					}) &&
				/against "organization" again to continue\.$/.test(stepped.text),
			`${asked.join()} ${JSON.stringify(stepped)}`
		);
		// The other brain finished a moment ago, with counts of its own.
		await savePass(
			db,
			{ brainId: 'b2', kind: `consolidation:${AGAINST_ALL}`, orgId: 'o2' },
			{
				runId: 'r-b2',
				status: 'done',
				cursor: null,
				counters: { pairsChecked: 205, findings: 10, costUsd: 0.2034 },
				stoppedReason: null,
				startedAt: Date.now(),
				finishedAt: null
			},
			Date.now()
		);
		const last = await runOrgChecksNow(
			{
				db,
				listBrains: async (orgId) => orgBrains[orgId].map((brain_id) => ({ brain_id })),
				open: async (row) => fake(row.brain_id),
				advance: async () => ({
					...state('done'),
					pairsChecked: 60,
					findings: 5,
					costUsd: 0.032
				})
			},
			'o2'
		);
		check(
			"now: the reply counts every brain's pass in the round, not only the brain this call stepped",
			/checks finished\. Across the organization's brains: 265 page pair\(s\) checked, 15 conflict finding\(s\), \$0\.2354 spent\./.test(
				last.text
			) &&
				last.wire.organization.pairsChecked === 265 &&
				last.wire.organization.findings === 15 &&
				last.wire.organization.pending === 0,
			JSON.stringify(last)
		);
		await db.prepare("DELETE FROM brain_passes WHERE brain_id = 'b2'").run();
	}
	check(
		'now: with fewer than two brains taking part it says so, and names no brain',
		/Fewer than two brains/.test(orgPassNowText({ ...all.report.orgs[0], brains: 0 })) &&
			!/a1|a2|a3/.test(orgPassNowText(broken.report.orgs[0])) &&
			/1 brain\(s\) failed this time/.test(orgPassNowText(broken.report.orgs[0])),
		orgPassNowText(broken.report.orgs[0])
	);
	const later = await run(() => state('done'), { now: 60 * 60 * 1000, maxSteps: 2 });
	check(
		'an hour on, a run starts with the next organization, so a small budget is shared',
		later.calls.join() === 'b1,b2',
		later.calls.join()
	);
}

console.log('\nbrain passes: the shared run state (9)');
{
	const db = localD1(':memory:').db as unknown as D1Database;
	const defaults = { seen: 0, extra: 'none' };
	const scope = { brainId: 'b1', kind: 'probe', orgId: 'o1', actorUserId: 'u1' };
	const row = () =>
		db
			.prepare(
				'SELECT started_by, started_at, updated_at, finished_at, run_id FROM brain_passes WHERE brain_id = ?1 AND kind = ?2'
			)
			.bind('b1', 'probe')
			.first<{
				started_by: string;
				started_at: number;
				updated_at: number;
				finished_at: number | null;
				run_id: string;
			}>();

	const fresh = continuePass(null, defaults, () => 'r1', NOW);
	check(
		'no pass yet: a new running pass at the start',
		fresh.runId === 'r1' &&
			fresh.status === 'running' &&
			fresh.cursor === null &&
			fresh.counters.seen === 0
	);
	await savePass(db, scope, { ...fresh, cursor: 'a.md', counters: { seen: 3, extra: 'x' } }, NOW);
	const read = await readPass(db, 'b1', 'probe', defaults);
	check(
		'a saved step reads back',
		read?.runId === 'r1' &&
			read.cursor === 'a.md' &&
			read.counters.seen === 3 &&
			read.status === 'running'
	);
	if (!read) throw new Error('expected a pass');
	await savePass(
		db,
		{ ...scope, actorUserId: 'u2' },
		{ ...read, status: 'stopped', stoppedReason: 'over-cap' },
		NOW + 1000
	);
	const resumed = continuePass(
		await readPass(db, 'b1', 'probe', defaults),
		defaults,
		() => 'r2',
		NOW
	);
	check(
		'a stopped pass is resumed, not replaced',
		resumed.runId === 'r1' &&
			resumed.status === 'running' &&
			resumed.stoppedReason === null &&
			resumed.cursor === 'a.md'
	);
	const r1 = await row();
	check(
		'who started a run and when are kept across its steps',
		r1?.started_by === 'u1' &&
			r1.started_at === NOW &&
			r1.updated_at === NOW + 1000 &&
			r1.finished_at === null
	);
	await savePass(db, scope, { ...resumed, status: 'done' }, NOW + 2000);
	check('a finished pass records when', (await row())?.finished_at === NOW + 2000);
	const next = continuePass(await readPass(db, 'b1', 'probe', defaults), defaults, () => 'r2', NOW);
	check(
		'a finished pass is replaced by a new one',
		next.runId === 'r2' && next.cursor === null && next.counters.seen === 0
	);
	await savePass(db, { ...scope, actorUserId: 'u3' }, next, NOW + 3000);
	const r2 = await row();
	check(
		'a new run records its own starter and start',
		r2?.run_id === 'r2' &&
			r2.started_by === 'u3' &&
			r2.started_at === NOW + 3000 &&
			r2.finished_at === null
	);
	await db.prepare(`UPDATE brain_passes SET counters = '{"seen":7}' WHERE kind = 'probe'`).run();
	const older = await readPass(db, 'b1', 'probe', defaults);
	check(
		'a counter missing from an older row reads as its default',
		older?.counters.seen === 7 && older.counters.extra === 'none'
	);
	await db.prepare(`UPDATE brain_passes SET counters = 'not json' WHERE kind = 'probe'`).run();
	const broken = await readPass(db, 'b1', 'probe', defaults);
	check(
		'unreadable counters fall back to the defaults and keep the run',
		broken?.counters.seen === 0 && broken.runId === 'r2'
	);
	await db.batch([savePassStatement(db, { ...scope, kind: 'other' }, fresh, NOW)]);
	check(
		'kinds are separate rows, and a step can be saved inside a batch',
		(await readPass(db, 'b1', 'other', defaults))?.runId === 'r1' &&
			(await readPass(db, 'b1', 'probe', defaults))?.runId === 'r2'
	);
}

done();
