// A failure must not pass for a good answer.
//
//   pnpm test:catches
//
// What it exists to catch:
//   1. A NEW SILENT CATCH in src/, ee/ or app/. scripts/silent-catches.ts has the rules: an
//      ignored error is logged with `degraded`, told to the caller, or explained in a comment.
//      app/ has no log, so there it is shown or explained.
//   2. A SCANNER THAT STOPPED SEEING. Each rule is checked on a catch it must flag and one it
//      must not, so an empty result means the code is clean and not that nothing was read.
//   3. A LOG LINE THAT LEAKS, or that reports a deliberate refusal as a crash.
//   4. A REPLY THAT HIDES WHAT IS MISSING. `validate` and `search_pages` run over a real index
//      with one part broken at a time, and each has to say which part it could not read.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { loadBrainConfig } from '../src/lib/brain-config.ts';
import { d1Index } from '../src/lib/brain-index.ts';
import { degraded, type DegradedLine } from '../src/lib/degraded.ts';
import { tagFailure } from '../src/lib/failure-reason.ts';
import { INDEX_MIGRATIONS_DIR, localD1 } from '../src/local/d1-sqlite.ts';
import type { BrainContext } from '../src/tools/brain-context.ts';
import type { LibrarianDeps } from '../src/tools/brain-reach.ts';
import { registerLibrarianTools } from '../src/tools/librarian.ts';
import { checker } from './check.ts';
import { connect, scratchBrain } from './e2e-harness.ts';
import { catchScanner } from './silent-catches.ts';

const { check, done } = checker('catch checks');

// ---------- the scanner ----------

{
	const scanner = catchScanner();
	const inAsync = (body: string) => `async function f() {\n${body}\n}`;
	const flagged: [string, string][] = [
		['an empty catch around an await', 'try { await g(); } catch {}'],
		['a fallback value', 'try { return await g(); } catch { return []; }'],
		['an error named and never used', 'try { await g(); } catch (e) { return []; }'],
		['a .catch with a fallback', 'const x = await g().catch(() => []);'],
		['a .catch written as a function', 'await g().catch(function () { return null; });'],
		['a comment on a different statement', '// about h\nh();\nawait g().catch(() => null);'],
		['a console line that leaves the error out', "await g().catch(() => console.error('failed'));"]
	];
	for (const [label, body] of flagged)
		check(`flags ${label}`, scanner.scan(inAsync(body)).length === 1, body);
	const allowed: [string, string][] = [
		['a logged step', "await g().catch((e) => degraded('g', e, []));"],
		['an error that is used', 'try { await g(); } catch (e) { h(e); }'],
		['a throw', "try { await g(); } catch { throw new Error('no'); }"],
		['an error result', "try { await g(); } catch { return fail('no'); }"],
		['a named gap', 'try { await g(); } catch { unopened.push(1); }'],
		['a reason inside the catch', 'try { await g(); } catch {\n// safe: g is a cache\n}'],
		['a reason above the statement', '// safe: g is a cache\nawait g().catch(() => {});'],
		['parsing, which awaits nothing', 'try { return JSON.parse(s); } catch { return null; }'],
		['a body that is not JSON', 'const b = await res.json().catch(() => null);']
	];
	for (const [label, body] of allowed)
		check(`allows ${label}`, scanner.scan(inAsync(body)).length === 0, body);

	const root = fileURLToPath(new URL('../', import.meta.url));
	const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'src', 'ee', 'app'], {
		cwd: root,
		encoding: 'utf8'
	})
		.split('\n')
		.filter((f) => /\.tsx?$/.test(f) && !f.includes('.generated.'));
	const found = files.flatMap((f) =>
		scanner
			.scan(readFileSync(root + f, 'utf8'), f.endsWith('.tsx'))
			.map((c) => `${f}:${c.line} ${c.text}`)
	);
	// Read as plain TypeScript, the apostrophe would hide the rest of the line.
	const jsx =
		"const v = <p>don't <a onClick={async () => { try { await g(); } catch {} }}>go</a></p>;";
	check('sees a catch inside JSX', scanner.scan(jsx, true).length === 1);
	scanner.close();
	const under = (dir: string) => files.filter((f) => f.startsWith(dir)).length;
	check(
		`src/, ee/ and app/ are scanned (${files.length} files)`,
		under('src/') > 100 && under('ee/') > 0 && under('app/') > 40
	);
	check(
		'no catch there drops its error unsaid (use `degraded`, or say why it is safe)',
		found.length === 0,
		'\n    ' + found.join('\n    ')
	);
}

// ---------- the log line ----------

// Runs `work` with the console captured, so the lines it logs can be read.
async function captured<T>(work: () => T | Promise<T>) {
	const errors: DegradedLine[] = [];
	const logs: DegradedLine[] = [];
	const { error, log } = console;
	const keep =
		(into: DegradedLine[], pass: typeof log) =>
		(line: unknown, ...rest: unknown[]) => {
			if ((line as DegradedLine)?.event === 'degraded') into.push(line as DegradedLine);
			else pass(line, ...rest);
		};
	console.error = keep(errors, error);
	console.log = keep(logs, log);
	try {
		return { result: await work(), errors, logs };
	} finally {
		Object.assign(console, { error, log });
	}
}

{
	const fault = await captured(() => degraded('a_step', new TypeError('SECRET page text'), [7]));
	check('the fallback comes back', fault.result[0] === 7);
	check(
		'a fault is logged at error level with its step, type and location',
		fault.errors.length === 1 &&
			fault.errors[0].step === 'a_step' &&
			fault.errors[0].crash?.type === 'TypeError' &&
			!!fault.errors[0].crash.at.length
	);
	check('and never its message', !JSON.stringify(fault.errors).includes('SECRET'));
	const refusal = await captured(() =>
		degraded('a_step', tagFailure(new Error('SECRET'), 'permission'), null)
	);
	check(
		'a deliberate refusal is not logged as an error',
		refusal.errors.length === 0 &&
			refusal.logs[0]?.reason === 'permission' &&
			!JSON.stringify(refusal.logs).includes('SECRET')
	);
}

// ---------- the replies ----------

// What a reply says when part of it is missing.
const GAP = /unavailable|Repeat the call|could not be (read|counted)/i;
const broken = () => Promise.reject(new Error('SECRET backend detail'));
// `target` with some of its methods failing.
const failing = <T extends object>(target: T, ...names: (keyof T)[]): T =>
	new Proxy(target, {
		get(t, name) {
			if (names.includes(name as keyof T)) return broken;
			const v = Reflect.get(t, name, t) as unknown;
			return typeof v === 'function' ? v.bind(t) : v;
		}
	});

const brain = await scratchBrain('brain-catches', 'Failure replies');
try {
	const other = 'https://brain.example/b/other-a1b2c3/wiki/gone.md';
	await brain.store.write(brain.locator, {
		message: 'Pages',
		writes: [
			{ path: 'wiki/fees.md', content: `---\ntype: Note\n---\n\n# Fees\n\n[Other](${other})\n` },
			{ path: 'tools/hello.md', content: '# Not a tool\n' }
		]
	});
	const { db } = localD1();
	const { db: indexDb } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
	const openIndex = d1Index(indexDb);
	const base: BrainContext = {
		store: brain.store,
		locator: brain.locator,
		role: 'admin',
		orgRole: 'admin',
		orgId: 'org-1',
		actorUserId: 'user-1',
		policySecret: 'test',
		config: await loadBrainConfig(brain.store, brain.locator),
		db,
		brainId: brain.brainId,
		index: openIndex(brain.brainId),
		openIndex,
		activeBrain: { id: 'home-d4e5f6', label: 'Home' }
	};
	const here = {
		brain_id: brain.brainId,
		org_id: 'org-1',
		id: 'home-d4e5f6',
		handle: 'd4e5f6'
	};
	const working = { listBrains: async () => [here] } as unknown as LibrarianDeps;
	const noList = { listBrains: broken } as unknown as LibrarianDeps;

	const ask = async (
		tool: string,
		args: Record<string, unknown>,
		over: Partial<BrainContext> = {},
		deps = working
	) => {
		const server = new McpServer({ name: 'catches', version: '1' });
		registerLibrarianTools(server, async () => ({ ...base, ...over }), deps);
		const { call, close } = await connect(server);
		const { result, errors } = await captured(() => call(tool, args));
		await close();
		return { ...result, steps: errors.map((e) => e.step) };
	};
	const says = (label: string, r: Awaited<ReturnType<typeof ask>>, step: string, text: RegExp) =>
		check(
			label,
			!r.isError && text.test(r.text) && r.steps.includes(step) && !r.text.includes('SECRET'),
			`${r.steps.join()} ${r.text}`
		);

	const clean = await ask('validate', {});
	check(
		'with everything working, validate reports nothing missing',
		!clean.isError && !clean.steps.length && !GAP.test(clean.text),
		`${clean.steps.join()} ${clean.text}`
	);
	const inbox = { focus: 'inbox' };
	const cleanInbox = await ask('validate', inbox);
	check(
		'nor does the inbox',
		!cleanInbox.steps.length && !GAP.test(cleanInbox.text),
		`${cleanInbox.steps.join()} ${cleanInbox.text}`
	);

	const noFields = { index: failing(base.index, 'allFields') };
	says(
		'findings that cannot be read are not reported as none',
		await ask('validate', {}, noFields),
		'open_findings',
		/Findings, due dates and open questions could not be read/
	);
	const lostInbox = await ask('validate', inbox, noFields);
	check(
		'the inbox refuses instead, and the cause is logged',
		lostInbox.isError && lostInbox.steps.includes('inbox_findings'),
		lostInbox.text
	);

	// As D1 fails: preparing works, and running the statement rejects.
	const statement = { bind: () => statement, all: broken, first: broken, run: broken };
	const noDb = { db: { prepare: () => statement, batch: broken } as unknown as typeof db };
	const lostDb = await ask('validate', {}, noDb);
	says('the full report names an unread queue', lostDb, 'stored_checks', /Stored checks unavail/);
	says('and an unread coverage table', lostDb, 'policy_coverage', /Check coverage could not be/);
	says('and uncounted drafts', lostDb, 'draft_count', /drafts could not be counted/);
	const viewer = await ask('validate', {}, { ...noDb, role: 'viewer' });
	check('a viewer is not told about coverage', !/coverage/i.test(viewer.text), viewer.text);

	const noLinks = { index: failing(base.index, 'brainLinks') };
	says(
		'links that cannot be read',
		await ask('validate', {}, noLinks),
		'links_between_brains',
		/Links to other brains could not all/
	);
	says(
		'a brain list that cannot be read',
		await ask('validate', {}, {}, noList),
		'links_list_brains',
		/Links to other brains could not all/
	);
	says(
		'the inbox says it too',
		await ask('validate', inbox, noLinks),
		'links_between_brains',
		/Links to other brains could not all/
	);

	const noLedgers = { store: failing(brain.store, 'listTree') };
	says(
		'import decisions',
		await ask('validate', {}, noLedgers),
		'import_ledgers',
		/Pending import decisions unavailable/
	);
	says(
		'in the inbox as well',
		await ask('validate', inbox, noLedgers),
		'import_ledgers',
		/Pending import decisions unavailable/
	);

	const search = { query: 'fees' };
	const all = { ...search, scope: 'all' };
	const told = /only this one was searched/;
	says(
		'a search of every brain that reached one',
		await ask('search_pages', all, {}, noList),
		'brains_to_search',
		told
	);
	says(
		'also when it found nothing',
		await ask('search_pages', { ...all, query: 'zebra' }, {}, noList),
		'brains_to_search',
		told
	);
	check(
		'a search that reached them all does not',
		!told.test((await ask('search_pages', all)).text)
	);
	check(
		'nor does a search of one brain',
		!told.test((await ask('search_pages', search, {}, noList)).text)
	);
} finally {
	await brain.cleanup();
}

done();
