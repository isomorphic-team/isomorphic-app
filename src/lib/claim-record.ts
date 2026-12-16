// An ordinary backlink establishes context. Only a whole wikilink in tests
// identifies the claim the author means to test. Use the graph's resolution rules.
import { resolveWikilink, type WikilinkIndex } from './wiki.ts';

export function testsClaim(
	values: readonly string[] | undefined,
	index: WikilinkIndex,
	claim: string
): boolean {
	return !!values?.some((value) => {
		const match = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value.trim());
		return !!match && resolveWikilink(index, match[1]) === claim;
	});
}
