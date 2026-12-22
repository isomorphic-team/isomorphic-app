// Which other brains one call may reach, always from the caller's own brain list. These
// decide whose content can appear in an answer.

import { ownersAsked, type OwnershipState } from '../lib/ownership.ts';
import { withFallback } from '../lib/mcp-preamble.ts';
import { checkBrainLinks, parseBrainLink, type LinkedBrain } from '../lib/brain-links.ts';
import { handleOfSlug } from '../lib/brain-slug.ts';
import type { ReachableBrain } from '../lib/review-queue.ts';
import { brainLabel, type AccessibleBrain } from '../lib/orgs.ts';
import type { OrgChecksNow } from '../lib/review-checks.ts';
import type { BrainContext } from './brain-context.ts';
import { degraded } from '../lib/degraded.ts';

// Optional wiring, supplied only where there is more than one brain to search.
// `listBrains` is the caller's whole accessible set, which one BrainContext cannot
// express. Absent in the local runtime and in single-tenant mode, where `scope: "all"` is
// the same search as the default.
export interface LibrarianDeps {
	readOwnership?: (brain: AccessibleBrain) => Promise<OwnershipState>;
	listBrains?: () => Promise<AccessibleBrain[]>;
	// Runs a step of an organization's checks now. Absent without a model key.
	orgChecksNow?: OrgChecksNow;
}

export interface SearchTarget {
	key: string;
	handle: string;
	label: string;
}

// Which brains a search runs over, the active one first. `within: 'org'` keeps to
// the organization of the brain the call resolved to, and to that brain alone when its
// organization is not known. `key` is the content-index key (`brain_id`); `handle` is what
// a hit reports as its brain, the handle a follow-up read_page passes back.
//
// Exported only so `pnpm test:search` can call it. This is the function that DECIDES
// which brains a fan-out reaches, and therefore whose content can appear in one answer;
// leaving it private would have put that decision somewhere no test could reach.
export async function searchTargets(
	ctx: BrainContext,
	deps: LibrarianDeps | undefined,
	within: 'org' | 'all' = 'all'
): Promise<{ targets: SearchTarget[]; unlisted: boolean }> {
	const here = {
		key: ctx.brainId,
		handle: ctx.activeBrain.id,
		label: ctx.activeBrain.label || ctx.activeBrain.id
	};
	if (!deps?.listBrains) return { targets: [here], unlisted: false };
	try {
		const rest = (await deps.listBrains())
			.filter((b) => b.brain_id !== here.key)
			.filter((b) => within === 'all' || (!!ctx.orgId && b.org_id === ctx.orgId))
			.map((b) => ({ key: b.brain_id, handle: b.id, label: brainLabel(b) }));
		return { targets: [here, ...rest], unlisted: false };
	} catch (e) {
		// A search that can still answer for the brain you are IN must not fail because
		// the wider set could not be resolved. `unlisted` makes the reply say so.
		return degraded('brains_to_search', e, { targets: [here], unlisted: true });
	}
}

// How many brains' declarations one search reads, best-matching brains first, and how long
// it waits for each: a label is worth less than an answer.
const MAX_OWNERSHIP_READS = 8;
const OWNERSHIP_READ_MS = 1500;

// What the brains with results declare about the subjects of a query, by index key, with
// only the declarations the query asks about. `unread` counts the brains that could not be
// asked.
export async function askedOwners(
	ctx: Pick<BrainContext, 'brainId' | 'config'>,
	deps: LibrarianDeps | undefined,
	query: string,
	keys: string[]
): Promise<{ byBrain: Map<string, OwnershipState>; unread: number }> {
	const byBrain = new Map<string, OwnershipState>();
	const read = deps?.readOwnership;
	if (!read) return { byBrain, unread: 0 };
	const unreadable: OwnershipState = { problem: 'Could not be read.' };
	const listed = new Map(
		((await deps.listBrains?.().catch((e) => degraded('owners_list_brains', e, null))) ?? []).map(
			(b) => [b.brain_id, b]
		)
	);
	const asked = keys.slice(0, MAX_OWNERSHIP_READS);
	const states = await Promise.all(
		asked.map(async (key) => {
			if (key === ctx.brainId) return ctx.config.ownership;
			const brain = listed.get(key);
			if (!brain) return unreadable;
			return withFallback((async () => read(brain))(), OWNERSHIP_READ_MS, unreadable, (e) =>
				degraded('owners_read', e)
			);
		})
	);
	let unread = keys.length - asked.length;
	states.forEach((state, i) => {
		if (!state || 'problem' in state) unread++;
		else byBrain.set(asked[i], { owns: ownersAsked(state, query), watches: [] });
	});
	return { byBrain, unread };
}

// The other brains a brain's findings quote, as far as this caller can open them. This
// decides whose pages a report may quote: a brain missing from the result hides every
// finding that has a page in it. Without the caller's brain list (the local runtime, a
// single-user deployment) or on any failure, none is reachable.
export async function reachableBrains(
	brainIds: readonly string[],
	deps: LibrarianDeps | undefined,
	openIndex: BrainContext['openIndex']
): Promise<Map<string, ReachableBrain>> {
	const out = new Map<string, ReachableBrain>();
	if (!brainIds.length || !deps?.listBrains) return out;
	try {
		const wanted = new Set(brainIds);
		const brains = (await deps.listBrains()).filter((b) => wanted.has(b.brain_id));
		const read = deps.readOwnership;
		const [shas, ownership] = await Promise.all([
			Promise.all(brains.map((b) => openIndex(b.brain_id).pageShas())),
			// Declarations that cannot be read cost the line about them, never the finding.
			Promise.all(
				brains.map(async (b) =>
					read
						? await read(b).catch((e) =>
								degraded('reachable_ownership', e, { problem: 'Unavailable.' })
							)
						: undefined
				)
			)
		]);
		brains.forEach((b, i) =>
			out.set(b.brain_id, {
				label: brainLabel(b),
				handle: b.id,
				shas: shas[i],
				contents: (paths) => openIndex(b.brain_id).pageContents(paths),
				ownership: ownership[i]
			})
		);
	} catch (e) {
		// Logged and not told to the caller: saying that a finding was hidden would reveal
		// that it quotes a brain they may not be able to open.
		return degraded('reachable_brains', e, new Map());
	}
	return out;
}

// The links from this brain to pages by web address, checked against the brains this caller
// can open, as last indexed. `failed` says a read went wrong, so a link to a brain the
// caller can open may be missing from `broken`.
export async function linksBetweenBrains(
	ctx: Pick<BrainContext, 'index' | 'openIndex' | 'activeBrain'>,
	here: { path: string }[],
	deps: LibrarianDeps | undefined
): Promise<ReturnType<typeof checkBrainLinks> & { failed: boolean }> {
	let failed = false;
	const missing = (step: string) => (e: unknown) => {
		failed = true;
		return degraded(step, e, null);
	};
	try {
		const links = await ctx.index.brainLinks();
		const wanted = new Set(links.map((l) => parseBrainLink(l.href)?.handle));
		const brains = new Map<string, LinkedBrain>();
		const own = handleOfSlug(ctx.activeBrain.id);
		if (own)
			brains.set(own, {
				label: ctx.activeBrain.label || ctx.activeBrain.id,
				paths: new Set(here.map((p) => p.path))
			});
		const listed = links.length
			? await deps?.listBrains?.().catch(missing('links_list_brains'))
			: [];
		await Promise.all(
			(listed ?? [])
				.filter((b) => wanted.has(b.handle) && b.handle !== own)
				.map(async (b) => {
					const shas = await ctx
						.openIndex(b.brain_id)
						.pageShas()
						.catch(missing('links_read_brain'));
					if (shas) brains.set(b.handle, { label: brainLabel(b), paths: new Set(shas.keys()) });
				})
		);
		return { ...checkBrainLinks(links, brains), failed };
	} catch (e) {
		return degraded('links_between_brains', e, { broken: [], unchecked: 0, failed: true });
	}
}
