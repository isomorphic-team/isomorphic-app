// Links between brains: a page's web address, `https://<host>/b/<name>-<handle>/<path>.md`.
//
// An ordinary markdown link, so it works on any markdown reader and needs no OKF change.
// The brain is identified by its handle alone. The name goes stale on a rename, the host
// on a domain change, and neither says where the brain is stored.
//
// Pure and Worker-safe, and imported by the app, so the viewer opens exactly the links
// `validate` checks.

import { handleOfSlug } from './brain-slug.ts';
import { parseWebPath } from './web-app.ts';
import { maskCode } from './wiki.ts';
import type { BrokenLink } from './brain-index.ts';

export interface BrainLink {
	handle: string;
	path: string;
}

// The page a URL names in some brain, or null when it is not a page's web address.
export function parseBrainLink(href: string): BrainLink | null {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
	const target = parseWebPath(url.pathname);
	const handle = target && handleOfSlug(target.brain);
	return handle && target.path.endsWith('.md') ? { handle, path: target.path } : null;
}

// Runs to the first `.md` that ends a name, so parentheses inside a path are kept and the
// one closing a markdown link is not.
const PAGE_URL_RE = /https?:\/\/[^\s<>"/]+\/b\/[^\s<>"/]+\/[^\s<>"]*?\.md(?![\w%/-]|\.\w)/gi;

// Every such address in a page, once each: in a link, bare, or in the frontmatter.
// Addresses inside code are examples.
export function brainLinksIn(content: string): string[] {
	const found = [...maskCode(content).matchAll(PAGE_URL_RE)].map((m) => m[0]);
	return [...new Set(found)].filter((href) => parseBrainLink(href));
}

export interface LinkedBrain {
	label: string;
	paths: ReadonlySet<string>;
}

// Which links between brains lead nowhere. `brains` holds, by handle, the brains this
// caller can open. A link to any other brain is `unchecked`, with the same answer whether
// the brain is private or absent. So is a link into a folder the brain's index holds no
// page of (source material, system files), where a missing row proves nothing.
export function checkBrainLinks(
	links: readonly { source: string; href: string }[],
	brains: ReadonlyMap<string, LinkedBrain>
): { broken: BrokenLink[]; unchecked: number } {
	const broken: BrokenLink[] = [];
	let unchecked = 0;
	for (const { source, href } of links) {
		const link = parseBrainLink(href);
		if (!link) continue;
		const brain = brains.get(link.handle);
		if (brain?.paths.has(link.path)) continue;
		const folder = link.path.slice(0, link.path.indexOf('/') + 1);
		if (!brain || !folder || ![...brain.paths].some((p) => p.startsWith(folder))) unchecked++;
		else
			broken.push({ source, rawTarget: href, kind: 'md', target: link.path, brain: brain.label });
	}
	return { broken, unchecked };
}

export const LINKS_NOT_READ =
	'Links to other brains could not all be checked, so broken ones may be missing. Repeat the call.';

export function uncheckedLinksNote(count: number, failed = false): string {
	if (failed) return `\n\n${LINKS_NOT_READ}`;
	return count
		? `\n\n${count} link(s) to other brains could not be checked: the brain is not one you can open here, or its index does not hold that folder.`
		: '';
}
