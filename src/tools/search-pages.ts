// Finding pages: full-text search over one brain or many, and what links to a page.

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { pageTitle } from '../lib/wiki.ts';
import { isAssetPath } from '../lib/brain-config.ts';
import { backlinksTo, searchBrains } from '../lib/brain-index.ts';
import { recordSearch, recordsRefusal, searchRecords } from './record-search.ts';
import { ownedSubjects, type OwnershipState } from '../lib/ownership.ts';
import { describeProbe } from '../lib/advisories.ts';
import { scoreProbe } from '../lib/probe.ts';
import { elisionNote } from '../lib/search.ts';
import { brainArg, fail, ok } from './shared.ts';
import { truncationNote } from '../lib/change-record.ts';
import type { SearchWire } from '../lib/tool-payloads.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';
import { type LibrarianDeps, searchTargets, askedOwners } from './brain-reach.ts';
import type { GetContext } from './brain-context.ts';

export function registerInboundLinksTool(server: McpServer, getContext: GetContext) {
	// ---------- find_inbound_links ----------
	server.registerTool(
		'find_inbound_links',
		{
			...toolAnnotations('Find pages linking to a page', 'read'),
			description:
				'List everything that links to the given page or attachment — via markdown links, image embeds, or [[wikilinks]]. Useful before restructuring, before deleting an image (to see which pages would lose it), or to gauge how connected a page is.',
			inputSchema: z.object({
				brain: brainArg,
				path: z
					.string()
					.describe(
						'Target page or attachment path, e.g. "wiki/customers/acme.md" or "wiki/customers/assets/logo.png".'
					)
			})
		},
		async ({ path, brain }) => {
			const { store, locator, config, index } = await getContext({ brain });
			// An attachment takes a different existence check. readFile decodes the blob as
			// UTF-8, which on a PNG does not fail but returns mojibake, so pageTitle() would
			// run over binary garbage. An attachment's title is its filename.
			let title: string;
			if (isAssetPath(path, config)) {
				const file = await store.readBinary(locator, path);
				if (!file) return fail(`"${path}" does not exist.`);
				title = path.split('/').pop() ?? path;
			} else {
				// readFile confirms the target exists and gives its authoritative current
				// title; the backlinks themselves come from the content index.
				const existing = await store.readFile(locator, path);
				if (!existing) return fail(`"${path}" does not exist.`);
				title = pageTitle(path, existing.content);
			}

			const { truncated, recordsPending } = await index.ensureFresh(store, locator, config);
			if (recordsPending)
				return fail('Record links are still indexing. Retry to get complete references.');
			const resolved = await index.graph(config);
			const refs = backlinksTo(resolved, path);

			// Structured payload for the in-client app's "Linked references" panel.
			// backlinksTo already carries each backlink's display title + md/wiki counts.
			const structuredContent = { target: { path, title }, refs, truncated };
			const note = truncationNote(truncated);
			if (refs.length === 0)
				return ok(`No pages link to "${title}" (${path}).${note}`, structuredContent);
			const lines = refs.map((r) => {
				const parts = [];
				if (r.mdCount) parts.push(`${r.mdCount} link(s)`);
				if (r.wikiCount) parts.push(`${r.wikiCount} wikilink(s)`);
				return `- ${r.path} — ${parts.join(', ')}`;
			});
			return ok(
				`${refs.length} page(s) link to "${title}" (${path}):\n${lines.join('\n')}${note}`,
				structuredContent
			);
		}
	);
}

export function registerSearchTool(
	server: McpServer,
	getContext: GetContext,
	deps?: LibrarianDeps
) {
	// ---------- search_pages ----------
	// Names ITSELF in its own description, and says when to reach for it: a tool an
	// agent hunts for by name mid-task must be findable by that name (see read_page in
	// src/tools/core.ts).
	server.registerTool(
		'search_pages',
		{
			...toolAnnotations('Search brain pages', 'read'),
			// It also states that a question works, since a model tends to arrive
			// assuming search takes keywords only.
			description:
				'search_pages: for counts, groups or evidence from dated records use records with table, from and through. Omit query. Discover tables via list_pages with tables: true. For pages use full-text search across a brain\'s wiki pages, case-insensitive. Takes a phrase, a question, or a single term: the query is split into words and pages are ranked by how many of them they carry, rare words counting most, so "who owns the referral program" works as well as "referral". Returns the best matching lines, best page first, each with its page path and line number; a page whose status says it is deprecated or archived ranks lower and is marked "no longer current". By default it searches the brain you are in. When you are not sure which brain holds something, pass scope: "org" to search every brain you can reach in this brain\'s organization, or scope: "all" to search across all your organizations; the best pages come first whichever brain they are in, every result names its brain, and a page its brain declares as the source for a subject in the query is marked with it. For the full list of declared sources use validate with focus "ownership". Pass a structuredContent.references entry unchanged to read_page for an exact, access-checked read. Results from other brains are served from the search index and can lag a very recent edit there; read_page on any hit always returns the authoritative page.',
			inputSchema: z.object({
				brain: brainArg,
				records: recordSearch
					.optional()
					.describe(
						'Query one record table instead of pages. Use inclusive dates, exact field filters and optional grouping.'
					),
				query: z.string().min(2).optional().describe('Required for page search. Omit for records.'),
				prefix: z
					.string()
					.optional()
					.describe(
						'Restrict to a path prefix, e.g. "internal/frameworks/". Defaults to all content.'
					),
				scope: z
					.enum(['brain', 'org', 'all'])
					.optional()
					.describe(
						'"brain" (default) searches one brain: the one named by `brain`, else the active one. "org" searches the brains you can reach in that brain\'s organization. "all" searches every brain you can reach, in any organization. With "org" and "all" each result names its brain. Prefer "org" when the work belongs to one organization: it keeps other organizations\' pages out of the results.'
					),
				expect: z
					.string()
					.optional()
					.describe(
						'Path of the page that SHOULD answer this query. Adds a line saying where it ranked and what beat it, without changing the results. Use it to check that a page is findable by the questions it owns, and to see whether a retitle helped. Measured against the brain you are in.'
					)
			})
		},
		async ({ query, prefix, brain, scope, expect, records }) => {
			const ctx = await getContext({ brain });
			const across = scope === 'org' || scope === 'all' ? scope : undefined;
			if (records) {
				const refusal = recordsRefusal({ query, prefix, expect, scope });
				if (refusal) return fail(refusal);
				return searchRecords(ctx, records);
			}
			if (!query) return fail('Supply query for pages or records for dated occurrences.');
			const { store, locator, config, brainId, index } = ctx;
			// FRESHNESS IS PER BRAIN, and only the brain you are in keeps it. ensureFresh
			// costs one branchRevision per brain, plus a full reindex for any whose HEAD
			// moved since it was last touched, which for a rarely-opened brain is the
			// common case rather than the rare one. Fanning that out would spend N
			// subrequests and an unbounded reindex before answering. So the other brains
			// are served from whatever is indexed, and the result says so. A read_page on
			// any hit resolves the authoritative blob anyway, and slightly stale discovery
			// followed by a fresh read is correct behaviour for a search.
			const { truncated } = await index.ensureFresh(store, locator, config);

			const { targets, unlisted } = await searchTargets(ctx, across && deps, across);
			const wide = targets.length > 1;
			const unlistedNote = unlisted
				? '\nYour other brains could not be listed, so only this one was searched. Repeat the call to include them.'
				: '';
			const byKey = new Map(targets.map((t) => [t.key, t]));

			// The per-page cap is what keeps breadth: without it one page with a common
			// term takes the whole budget and every other page is invisible, which on a
			// large brain is the difference between a search and a lucky sort order.
			const opts = { max: 50, perPage: 3 };
			// A per-brain budget only when there is more than one brain; with one, the two
			// limits collapse and the result is identical to the single-brain search.
			const perBrain = wide ? 15 : opts.max;
			const found = await searchBrains(
				targets.map((t) => ctx.openIndex(t.key)),
				query,
				prefix,
				{ perBrain, total: opts.max, perPage: opts.perPage }
			);
			const { terms } = found;
			const owners = across
				? await askedOwners(ctx, deps, query, [...new Set(found.hits.map((h) => h.brainId))])
				: { byBrain: new Map<string, OwnershipState>(), unread: 0 };
			const ownsAt = (h: { brainId: string; path: string }) => {
				const owns = ownedSubjects(owners.byBrain.get(h.brainId), h.path);
				return owns.length ? { owns } : {};
			};
			// Structured hits ride along for UI consumers (the brain MCP App); the text
			// block stays the source of truth for chat/agent consumers. Both carry the
			// brain, because a result set that does not say where each line came from is
			// how one client's material gets quoted into another client's conversation.
			const hits = found.hits.map((h) => ({
				path: h.path,
				line: h.line,
				text: h.text,
				...(h.retired ? { retired: true } : {}),
				...ownsAt(h),
				brain: byKey.get(h.brainId)?.handle ?? h.brainId,
				brainLabel: byKey.get(h.brainId)?.label ?? h.brainId
			}));

			// Naming the terms is the difference between "the brain does not say" and
			// "I asked the wrong question". A model that gets a bare no-match rephrases
			// blindly; one that can see the query was reduced to two words can tell
			// which two missed.
			const searched = terms.join(', ');
			const note =
				searched && searched !== query.trim().toLowerCase() ? ` Searched: ${searched}.` : '';

			// `expect` measures the retrieval path rather than changing it: the results
			// are identical with and without it. It answers the one question a rewrite
			// otherwise cannot check — did the page that owns this question come back,
			// and did it come back first. A path names a page in ONE brain, so under
			// fan-out the probe reads the active brain's own ranking rather than the
			// merged list, where another brain's hits would count as things that beat it.
			const here = found.perBrain.get(brainId);
			const probe = expect && here ? scoreProbe(query, expect, here.hits, perBrain) : null;
			const probeNote = probe ? `\n\n${describeProbe(probe)}` : '';

			const where = wide
				? ` across ${targets.length} brains${across === 'org' ? ' in this organization' : ''}`
				: '';
			if (hits.length === 0) {
				return {
					...ok(
						`No matches for "${query}"${where}.${note}${unlistedNote}${probeNote}${truncationNote(truncated)}`
					),
					structuredContent: {
						hits: [],
						...(across ? { references: [] } : {}),
						terms,
						pagesMatched: 0,
						probe,
						scope: wide && across ? across : 'brain'
					} satisfies SearchWire
				};
			}
			const capped = found.budgetHit ? ` (the top ${opts.max})` : '';
			// Keep attribution on every hit of a cross-brain search, including when only one brain is available.
			const lines = hits
				.map(
					(h) =>
						(across ? `${h.brainLabel} [${h.brain}] · ` : '') +
						(h.owns
							? `declared source for ${h.owns.map((s) => JSON.stringify(s)).join(', ')} · `
							: '') +
						(h.retired ? 'no longer current · ' : '') +
						`${h.path}:${h.line}: ${h.text}`
				)
				.join('\n');
			const references = across
				? [
						...new Map(
							hits.map(({ brain, path }) => [
								brain + '\0' + path,
								{ brain, path, exact: true as const }
							])
						).values()
					]
				: undefined;
			// A declared page that did not make the results is still the place to look.
			const missing = [...owners.byBrain].flatMap(([key, state]) =>
				'problem' in state
					? []
					: state.owns
							.filter(
								(o) =>
									!found.hits.some((h) => h.brainId === key && ownsAt(h).owns?.includes(o.subject))
							)
							.map(
								(o) =>
									`\n${byKey.get(key)?.label ?? key} [${byKey.get(key)?.handle ?? key}] declares ${o.path} as the source for ${JSON.stringify(o.subject)}; it is not among these results.`
							)
			);
			const declared =
				missing.join('') +
				(owners.unread
					? `\nWhich pages are declared sources could not be read for ${owners.unread} brain(s).`
					: '');
			const pagesShown = references?.length ?? here?.pagesShown ?? 0;
			const elision = wide
				? `\nOther brains are searched from the index. Use read_page with the bracketed brain, path and exact: true for the live source.`
				: here
					? elisionNote(here, opts)
					: '';
			return {
				...ok(
					`${hits.length} match(es)${capped} for "${query}"${where} across ${pagesShown} page(s), best first${wide ? ', whichever brain they are in' : ''}.${note}${declared}\n${lines}` +
						`${unlistedNote}${elision}${probeNote}${truncationNote(truncated)}`
				),
				structuredContent: {
					hits,
					...(references ? { references } : {}),
					terms,
					pagesMatched: found.pagesMatched,
					probe,
					scope: wide && across ? across : 'brain'
				} satisfies SearchWire
			};
		}
	);
}
