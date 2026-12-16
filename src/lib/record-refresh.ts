import type { D1Database } from '@cloudflare/workers-types';
import type { FileEntry, BrainStore, BrainLocator } from './brain-repo.ts';
import { shard, declared } from './record-shards.ts';
import { replaceShard, removeShard } from './record-index.ts';

// Compare declaration versions against the same pinned tree as the page diff.
// An ordinary folder with month-shaped filenames must stay searchable.
export async function partitionRecords(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brain: string,
	entries: FileEntry[]
) {
	const candidates = new Map<string, string>();
	for (const entry of entries) {
		const match = shard.exec(entry.path);
		if (match) candidates.set(entry.path, match[1] + '.md');
	}
	const required = new Set(candidates.values());
	const declarations = entries.filter((e) => required.has(e.path));
	if (!declarations.length) return { pages: entries, records: [] };
	const active = new Set<string>();
	const cached = await db
		.prepare(
			`SELECT path,blob_sha,content FROM brain_pages WHERE brain_id=?1 AND '/' || path GLOB '*/records/*.md' AND '/' || path NOT GLOB '*/records/*/*.md'`
		)
		.bind(brain)
		.all<{ path: string; blob_sha: string; content: string }>();
	const versions = new Map(cached.results.map((r) => [r.path, r]));
	const changed = declarations.filter((e) => {
		const prior = versions.get(e.path);
		if (!prior || prior.blob_sha !== e.version) return true;
		if (declared(prior.content)) active.add(e.path);
		return false;
	});
	if (changed.length) {
		const result = await store.fetchPages(repo, changed);
		if (result.truncated || result.pages.length !== changed.length)
			throw new Error('Could not read all record declarations.');
		for (const p of result.pages) if (declared(p.content)) active.add(p.path);
	}
	const pages: FileEntry[] = [],
		records: FileEntry[] = [];
	for (const entry of entries) {
		const declaration = candidates.get(entry.path);
		if (declaration && active.has(declaration)) records.push(entry);
		else pages.push(entry);
	}
	return { pages, records };
}

// A separate per-pass budget. The manifest advances atomically with each
// replacement, so interrupted passes resume by diffing versions again.
export const SHARD_BUDGET = 8;
export async function refreshRecords(
	db: D1Database,
	store: BrainStore,
	repo: BrainLocator,
	brain: string,
	entries: FileEntry[]
) {
	const old = await db
		.prepare('SELECT path,blob_sha FROM brain_record_shards WHERE brain_id=?1')
		.bind(brain)
		.all<{ path: string; blob_sha: string }>();
	const versions = new Map(old.results.map((r) => [r.path, r.blob_sha]));
	const changed = entries.filter((e) => versions.get(e.path) !== e.version);
	for (const e of entries) versions.delete(e.path);
	const deleted = [...versions.keys()].slice(0, SHARD_BUDGET);
	if (deleted.length) await db.batch(deleted.flatMap((path) => removeShard(db, brain, path)));
	const take = changed.slice(0, SHARD_BUDGET - deleted.length);
	if (take.length) {
		const { pages } = await store.fetchPages(repo, take);
		const byPath = new Map(pages.map((p) => [p.path, p.content]));
		for (const e of take) {
			const content = byPath.get(e.path);
			if (content === undefined) return false;
			await replaceShard(db, brain, e.path, e.version, content);
		}
	}
	return changed.length + versions.size <= SHARD_BUDGET;
}
