// Per-brain content-shape config: what makes an arbitrary repo a "brain".
//
// A brain is any repo owned by any org. This module LOADS, per brain, which
// paths are EDITABLE CONTENT, which are IMMUTABLE SOURCE, and where the
// tool-maintained changelog lives, so the write tools never hardcode "wiki/".
// The declaration is a `.isomorphic.json` file committed at the repo root; when
// it's ABSENT the defaults are the wiki/ + raw/ layout new brains are scaffolded
// with.
//
// Example for a whole-repo brain (e.g. an adopted external knowledge base with
// its own top-level layout):
//   { "paths": { ".": "content", ".github/": "system", "scripts/": "system",
//                ".isomorphic/log.md": "log" } }
// (The legacy contentRoots/sourceRoots/logPath/ignore shape is still accepted;
// see parsePaths.)
//
// The pure path predicates (isContentPath, isHiddenName, …) live in
// brain-policy.ts, a no-dependency module the app UI bundles too, so the tree's
// notion of editable/hidden can never drift from the Worker's. This module adds
// the repo-touching half (loads through the brain's BrainStore, so GitHub or a git
// repo on disk) and re-exports the policy for existing importers. Worker-safe (no
// node:*).

import { parseFollowUps } from './follow-ups.ts';
import { parseOwnership } from './ownership.ts';
import type { BrainLocator, BrainStore } from './brain-repo.ts';
import {
	type BrainConfig,
	type MergeMethod,
	type PathRole,
	type PolicyMode,
	type WriteMode,
	CONFIG_PATH,
	DEFAULT_BRAIN_CONFIG,
	PATH_ROLES,
	isAssetPath,
	isContentPath,
	normRoot
} from './brain-policy.ts';

export * from './brain-policy.ts';
import { degraded } from './degraded.ts';

// Everything in the repo that is NOT a content page, split into the two kinds the
// app treats differently.
//
// `assets` are attachments: real content, uploaded on purpose, just not markdown,
// so they are shown rather than filed beside `.gitkeep` markers behind "show hidden".
//
// `hidden` is everything else: system files, source material, the log, dotfiles.
//
// One tree walk for both, because the two call sites (list_pages and browse_brain)
// each need both lists and a second walk would double the cost of every file tree.
export async function listNonPagePaths(
	store: BrainStore,
	repo: BrainLocator,
	config: BrainConfig
): Promise<{ assets: string[]; hidden: string[] }> {
	const rev = await store.getRevision(repo, config.defaultBranch);
	const tree = await store.listTree(repo, rev, { extension: '*' });
	const assets: string[] = [];
	const hidden: string[] = [];
	for (const { path } of tree) {
		if (path.endsWith('.md') && isContentPath(path, config)) continue; // a page
		if (isAssetPath(path, config)) assets.push(path);
		else hidden.push(path);
	}
	return { assets: assets.sort(), hidden: hidden.sort() };
}

function stringList(v: unknown, fallback: string[]): string[] {
	if (!Array.isArray(v)) return fallback;
	return v.filter((s): s is string => typeof s === 'string');
}

// The legacy file shape (pre role-map, 2026-07): four separate mechanisms that
// the role map replaced. Still accepted indefinitely — live brains carry it.
interface LegacyConfigFile {
	contentRoots?: unknown;
	sourceRoots?: unknown;
	logPath?: unknown;
	ignore?: unknown;
	writeMode?: unknown;
	autoMerge?: unknown;
	indexedFields?: unknown;
}

interface ConfigFile extends LegacyConfigFile {
	paths?: unknown;
	sourceOfTruth?: unknown;
	writes?: { mode?: unknown; autoMerge?: unknown };
	index?: { fields?: unknown };
	review?: { policy?: { mode?: unknown }; followUps?: unknown; identityFields?: unknown };
	charter?: { orgChecks?: unknown; owns?: unknown; watches?: unknown };
}

// Parse the path→role map from either file shape. New shape: a `paths` record
// (unknown roles dropped). Legacy shape: contentRoots/sourceRoots/logPath/ignore
// synthesized into the equivalent map (ignore → system; longest-prefix already
// reproduces the old precedence order).
export function parsePaths(raw: ConfigFile): Record<string, PathRole> {
	if (raw.paths && typeof raw.paths === 'object' && !Array.isArray(raw.paths)) {
		const out: Record<string, PathRole> = {};
		for (const [k, v] of Object.entries(raw.paths as Record<string, unknown>)) {
			if (typeof v === 'string' && (PATH_ROLES as readonly string[]).includes(v))
				out[k] = v as PathRole;
		}
		return out;
	}
	// Legacy shape, with the old per-field fallbacks (a field the file omits gets
	// its default; a field it sets — even to empty — is honored).
	const out: Record<string, PathRole> = {};
	for (const r of stringList(raw.contentRoots, ['wiki/'])) out[normRoot(r) || '.'] = 'content';
	for (const r of stringList(raw.sourceRoots, ['raw/'])) out[normRoot(r) || '.'] = 'source';
	for (const r of stringList(raw.ignore, [])) out[normRoot(r) || '.'] = 'system';
	const log = typeof raw.logPath === 'string' ? raw.logPath.trim() : 'wiki/log.md';
	if (log) out[log] = 'log';
	return out;
}

// Resolve how writes should land. An explicit writeMode in .isomorphic.json wins;
// otherwise auto-detect from the default branch's protection (protected → PR).
// Any failure (permissions, network) falls back to direct — the pre-config
// behavior — so detection can never make a brain worse than it was.
async function resolveWritePolicy(
	store: BrainStore,
	repo: BrainLocator,
	rawMode: unknown
): Promise<{ writeMode: WriteMode; defaultBranch: string; mergeMethod: MergeMethod }> {
	const explicit: WriteMode | null =
		rawMode === 'direct' || rawMode === 'pull-request' ? rawMode : null;
	let defaultBranch = DEFAULT_BRAIN_CONFIG.defaultBranch;
	let mergeMethod: MergeMethod = DEFAULT_BRAIN_CONFIG.mergeMethod;
	try {
		const policy = await store.repoWritePolicy(repo);
		defaultBranch = policy.defaultBranch;
		mergeMethod = policy.mergeMethod;
		if (explicit) return { writeMode: explicit, defaultBranch, mergeMethod };
		return {
			writeMode: policy.branchProtected ? 'pull-request' : 'direct',
			defaultBranch,
			mergeMethod
		};
	} catch (e) {
		return degraded('branch_policy', e, {
			writeMode: explicit ?? 'direct',
			defaultBranch,
			mergeMethod
		});
	}
}

// Cross-brain discovery only needs the config file. Never probe branch
// protection or load any remote page bodies for an ownership lookup.
async function readConfigFile(store: BrainStore, repo: BrainLocator) {
	const file = await store.readFile(repo, CONFIG_PATH);
	let raw: ConfigFile = {};
	let malformed = false;
	if (file) {
		try {
			const data = JSON.parse(file.content);
			if (!data || typeof data !== 'object' || Array.isArray(data)) malformed = true;
			else raw = data;
		} catch {
			malformed = true;
		}
	}
	const paths = parsePaths(raw);
	const ownership = malformed
		? { problem: 'Invalid .isomorphic.json.' }
		: parseOwnership(raw.charter, { paths });
	return { raw, paths, ownership };
}

export async function loadOwnership(store: BrainStore, repo: BrainLocator) {
	return (await readConfigFile(store, repo)).ownership;
}

// Load a brain's config from its repo. Absent/malformed .isomorphic.json → the
// wiki/+raw/ defaults (never break a brain over a bad config commit). The write
// policy is always resolved from the live repo (protection detection), regardless
// of whether a config file exists.
export async function loadBrainConfig(store: BrainStore, repo: BrainLocator): Promise<BrainConfig> {
	const { raw, paths, ownership } = await readConfigFile(store, repo);
	// New shape nests the write overrides under `writes`; legacy kept them top-level.
	const rawMode = raw.writes?.mode ?? raw.writeMode;
	const rawAutoMerge = raw.writes?.autoMerge ?? raw.autoMerge;
	const rawFields = raw.index?.fields ?? raw.indexedFields;
	const indexedFields = Array.isArray(rawFields) ? stringList(rawFields, []) : null;
	const followUps = parseFollowUps(raw.review?.followUps, indexedFields);
	const { writeMode, defaultBranch, mergeMethod } = await resolveWritePolicy(store, repo, rawMode);
	return {
		paths,
		ownership,
		writeMode,
		defaultBranch,
		autoMerge: typeof rawAutoMerge === 'boolean' ? rawAutoMerge : DEFAULT_BRAIN_CONFIG.autoMerge,
		mergeMethod,
		// Distinguish "absent" (null → index all keys) from an explicit list.
		indexedFields,
		...('problem' in followUps
			? { followUpProblem: followUps.problem }
			: { followUps: followUps.fields }),
		sourceOfTruth: raw.sourceOfTruth === 'source' ? 'source' : 'app',
		policyMode: parsePolicyMode(raw),
		identityFields: parseIdentityFields(raw),
		orgChecks: parseOrgChecks(raw)
	};
}

// Only an explicit `true` opts a brain in: its pages go to a model alongside other
// brains', so a typo must not do it.
export function parseOrgChecks(raw: ConfigFile): boolean {
	return raw.charter?.orgChecks === true;
}

// The config file with `charter.orgChecks` set and everything else as it was, for a brain
// that has no file yet too. `unchanged` when it already says so; a file that is not a JSON
// object is left alone.
export function withOrgChecks(
	current: string | null,
	on: boolean
): { content: string } | { unchanged: true } | { problem: string } {
	let raw: unknown = {};
	if (current !== null) {
		try {
			raw = JSON.parse(current);
		} catch {
			raw = null;
		}
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { problem: `${CONFIG_PATH} is not a JSON object, so nothing was written.` };
	}
	const file = raw as ConfigFile;
	if (parseOrgChecks(file) === on) return { unchanged: true };
	const charter =
		file.charter && typeof file.charter === 'object' && !Array.isArray(file.charter)
			? file.charter
			: {};
	return {
		content: JSON.stringify({ ...file, charter: { ...charter, orgChecks: on } }, null, 2) + '\n'
	};
}

// `email` always counts; a brain's declared keys add to it, and anything that is not a
// non-empty string is ignored.
export function parseIdentityFields(raw: ConfigFile): string[] {
	const declared = stringList(raw.review?.identityFields, [])
		.map((f) => f.trim())
		.filter(Boolean);
	return [...new Set([...DEFAULT_BRAIN_CONFIG.identityFields, ...declared])];
}

// Only an explicit "off" turns the guard off. Anything else, including a typo, keeps the
// default: it never blocks, so leaving it on costs a writer nothing.
export function parsePolicyMode(raw: ConfigFile): PolicyMode {
	return raw.review?.policy?.mode === 'off' ? 'off' : 'shadow';
}

// Reload only the settings that shape the derived content index, pinned to the
// exact commit whose tree will be indexed. The caller already resolved branch
// protection and merge policy, so this does not repeat those two GitHub calls on
// every stale read. A missing config at this revision means the
// defaults, while a failed read keeps the caller's known-good config.
export async function loadIndexConfig(
	store: BrainStore,
	repo: BrainLocator,
	ref: string,
	fallback: BrainConfig
): Promise<BrainConfig> {
	let file: Awaited<ReturnType<BrainStore['readFile']>>;
	try {
		file = await store.readFile(repo, CONFIG_PATH, ref);
	} catch (e) {
		return degraded('index_config', e, fallback);
	}
	let raw: ConfigFile = {};
	if (file) {
		try {
			raw = JSON.parse(file.content) as ConfigFile;
		} catch {
			raw = {};
		}
	}
	const rawFields = raw.index?.fields ?? raw.indexedFields;
	return {
		...fallback,
		paths: parsePaths(raw),
		indexedFields: Array.isArray(rawFields) ? stringList(rawFields, []) : null,
		sourceOfTruth: raw.sourceOfTruth === 'source' ? 'source' : 'app'
	};
}
