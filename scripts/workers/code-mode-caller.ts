// A stand-in for the MCP Worker in pnpm test:code-mode. It runs scripts through the real
// runScript over a real Worker Loader binding, against a `brain` over pages the test
// posts, so what crosses into the sandbox and back is what crosses in production.
//
//   POST /run { code, pages, scope?, maxCalls?, wallMs?, settleMs? } -> ScriptResult

import { runScript, type BrainApi, type ScriptLoader } from '../../src/lib/code-mode.ts';

interface Env {
	LOADER: ScriptLoader;
}

type Page = { path: string; title: string; fields: Record<string, unknown> | null; body: string };

function pagesApi(pages: Page[]): BrainApi {
	return {
		async search(query, opts) {
			const hits = [];
			for (const p of pages) {
				if (opts?.prefix && !p.path.startsWith(opts.prefix)) continue;
				const lines = p.body.split('\n');
				for (let i = 0; i < lines.length; i++) {
					if (lines[i].toLowerCase().includes(query.toLowerCase())) {
						hits.push({ path: p.path, line: i + 1, text: lines[i] });
					}
				}
			}
			return hits.slice(0, opts?.limit ?? 50);
		},
		async read(path) {
			return pages.find((p) => p.path === path) ?? null;
		},
		async list(prefix) {
			return pages
				.filter((p) => !prefix || p.path.startsWith(prefix))
				.map((p) => ({
					path: p.path,
					title: p.title,
					fields: Object.fromEntries(
						Object.entries(p.fields ?? {}).map(([k, v]) => [k, [String(v)]])
					)
				}));
		},
		async inbound(path) {
			const name = path.split('/').pop()!.replace(/\.md$/, '');
			return pages.filter((p) => p.body.includes(`[[${name}]]`)).map((p) => p.path);
		},
		async open() {
			return {
				items: pages
					.filter((p) => p.fields?.due)
					.map((p) => ({
						kind: 'due',
						summary: p.title,
						path: p.path,
						owner: String(p.fields!.owner),
						date: String(p.fields!.due)
					})),
				questions: [],
				warnings: ['Partial page index.']
			};
		},
		// A write takes `content` milliseconds when that is a number, so a test can end a run
		// while one is under way.
		async write(page) {
			const path = String(page.path);
			if (path.startsWith('source/')) throw new Error('That path is not editable.');
			await new Promise((r) => setTimeout(r, Number(page.content) || 0));
			pages.push({ path, title: path, fields: null, body: '' });
			return `Created ${path}.\n\nBrain: test.`;
		},
		async move(path, newPath) {
			pages.find((p) => p.path === path)!.path = newPath;
			return `Moved to ${newPath}.`;
		},
		async delete(path) {
			pages.splice(
				pages.findIndex((p) => p.path === path),
				1
			);
			return `Deleted ${path}.`;
		}
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== 'POST') return new Response('ok');
		const { code, pages, scope, maxCalls, wallMs, settleMs } = (await request.json()) as {
			code: string;
			scope?: string;
			pages: Page[];
			maxCalls?: number;
			wallMs?: number;
			settleMs?: number;
		};
		return Response.json(
			await runScript(env.LOADER, code, pagesApi(pages), {
				scope: scope ?? 'test',
				maxCalls,
				wallMs,
				settleMs
			})
		);
	}
};
