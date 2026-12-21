// Open a folder of markdown as a real, indexed brain, offline. Shared by the
// consolidate and probe reports.
//
// The folder is COPIED into a temp git repo (only .md files) and indexed there, so
// the source is never written to and need not be a git repo itself. The content index
// runs on node:sqlite via the same shim the e2e batteries use, so ensureFresh /
// loadResolvedGraph / searchIndexFts behave exactly as they do in production.
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { ensureGitRepo, fsBrainStore } from '../src/local/brain-store-fs.ts';
import { INDEX_MIGRATIONS_DIR, localD1 } from '../src/local/d1-sqlite.ts';
import { loadBrainConfig } from '../src/lib/brain-config.ts';
import { ensureFresh } from '../src/lib/brain-index.ts';
import type { BrainLocator, BrainStore } from '../src/lib/brain-repo.ts';

export interface LocalBrain {
	// The platform database, and the content index's own (migrations-index/).
	db: ReturnType<typeof localD1>['db'];
	indexDb: ReturnType<typeof localD1>['db'];
	store: BrainStore;
	locator: BrainLocator;
	brainId: string;
	config: Awaited<ReturnType<typeof loadBrainConfig>>;
	cleanup: () => Promise<void>;
}

// A folder's own .isomorphic.json, or null when it has none.
export async function ownConfig(source: string): Promise<string | null> {
	return readFile(join(source, '.isomorphic.json'), 'utf8').catch(() => null);
}

async function markdownUnder(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
		out.push(relative(dir, join(entry.parentPath, entry.name)));
	}
	return out.sort();
}

// `rootName` is the folder the pages go under, the source's own name by default. '' keeps
// them at their own paths, under the source's own .isomorphic.json when it has one, as a
// deployment sees them: pages of two brains that name each other by path then resolve.
export async function openFolderAsBrain(source: string, rootName?: string): Promise<LocalBrain> {
	const root = rootName ?? basename(source);
	const dir = await mkdtemp(join(tmpdir(), 'brain-'));
	const cleanup = () => rm(dir, { recursive: true, force: true });
	try {
		const files = await markdownUnder(source);
		if (!files.length) throw new Error(`No markdown under ${source}`);
		for (const rel of files) {
			const dest = join(dir, root, rel);
			await mkdir(join(dest, '..'), { recursive: true });
			await cp(join(source, rel), dest);
		}
		// The content root is declared rather than defaulted to wiki/, so reported
		// paths match the brain's own layout.
		const own = root === '' ? await ownConfig(source) : null;
		await writeFile(
			join(dir, '.isomorphic.json'),
			own ?? JSON.stringify({ paths: { [root ? `${root}/` : '.']: 'content' } }, null, 2)
		);
		await ensureGitRepo(dir, { name: 'Report', email: 'report@localhost' });

		const store = fsBrainStore({ dir, author: { name: 'Report', email: 'report@localhost' } });
		const locator = { owner: 'local', repo: basename(source) };
		const brainId = `${locator.owner}/${locator.repo}`;
		const { db } = localD1();
		const { db: indexDb } = localD1(':memory:', INDEX_MIGRATIONS_DIR);
		const config = await loadBrainConfig(store, locator);
		// One read indexes at most REINDEX_PAGE_BUDGET pages and leaves the rest for the
		// next read. A report is a single pass, so read until a pass adds nothing.
		const count = async () =>
			(await indexDb
				.prepare('SELECT COUNT(*) AS n FROM brain_pages WHERE brain_id = ?1')
				.bind(brainId)
				.first<{ n: number }>())!.n;
		for (let before = -1, now = 0; now !== before;) {
			before = now;
			await ensureFresh(indexDb, store, locator, brainId, config);
			now = await count();
		}
		return { db, indexDb, store, locator, brainId, config, cleanup };
	} catch (err) {
		await cleanup();
		throw err;
	}
}
