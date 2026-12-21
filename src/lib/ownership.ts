import { z } from 'zod';
import { isContentPath, type PathPolicy } from './brain-policy.ts';
import { tokenizeQuery } from './search.ts';

// A subject is a shared name, never a free-text match or an instruction.
export const subjectKey = (text: string) =>
	text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
export const subject = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(/^[^\x00-\x1f\x7f]+$/);
// A page, or a folder with its trailing slash, which covers every page under it.
const source = z
	.string()
	.min(2)
	.max(512)
	.refine(
		(path) =>
			path === path.trim() &&
			/(\.md|\/)$/.test(path) &&
			!/[\\\x00-\x1f\x7f]/.test(path) &&
			path
				.replace(/\/$/, '')
				.split('/')
				.every((part) => part && !part.startsWith('.')),
		'Use a complete content page path, e.g. wiki/terms.md, or a folder ending in a slash, e.g. wiki/agreements/.'
	);
export const ownershipPatch = z
	.object({
		owns: z
			.array(z.object({ subject, path: source }).strict())
			.max(20)
			.optional(),
		watches: z.array(subject).max(20).optional()
	})
	.strict();
export type Ownership = Required<z.infer<typeof ownershipPatch>>;
export type OwnershipState = Ownership | { problem: string };

export function parseOwnership(charter: unknown, policy: PathPolicy): OwnershipState {
	if (charter === undefined) return { owns: [], watches: [] };
	if (!charter || typeof charter !== 'object' || Array.isArray(charter))
		return { problem: 'Expected a charter object.' };
	const result = ownershipPatch.safeParse({
		owns: 'owns' in charter ? charter.owns : undefined,
		watches: 'watches' in charter ? charter.watches : undefined
	});
	if (!result.success)
		return {
			problem:
				'Check charter.owns (subject and page or folder path) and charter.watches (subject names). Use at most 20 entries each.'
		};
	const { owns = [], watches = [] } = result.data;
	const names = owns
		.map((entry) => entry.subject)
		.concat(watches)
		.map(subjectKey);
	if (new Set(names).size !== names.length)
		return { problem: 'Declare each subject once, either owned or watched.' };
	if (owns.some((entry) => !isContentPath(entry.path, policy)))
		return { problem: 'Each owned subject needs a page or folder inside this brain’s content.' };
	return { owns, watches };
}

export const isFolderSource = (path: string) => path.endsWith('/');

// The subjects declared at a page, or at a folder above it.
export function ownedSubjects(state: OwnershipState | undefined, path: string): string[] {
	if (!state || 'problem' in state) return [];
	return state.owns
		.filter((o) => (isFolderSource(o.path) ? path.startsWith(o.path) : o.path === path))
		.map((o) => o.subject);
}

// `invoices`, `invoice` and `invoicing` are one word here.
const wordStem = (word: string) =>
	word.length > 4 ? word.replace(/(?:ing|es|ed|s|e)$/, '') : word;
const stems = (text: string) => tokenizeQuery(text, Infinity).terms.map(wordStem);

// The declared subjects a search asks about: every word of the subject is in the query.
export function ownersAsked(state: OwnershipState, query: string): Ownership['owns'] {
	if ('problem' in state) return [];
	const asked = new Set(stems(query));
	return state.owns.filter((o) => stems(o.subject).every((word) => asked.has(word)));
}

// Which side holds the copy to fix, when exactly one of the two declares a subject at its
// page: the other one. Undefined when neither or both do, or when either cannot be read.
export function copySide(
	here: { state: OwnershipState; path: string },
	there: { state: OwnershipState; path: string }
): 'here' | 'there' | undefined {
	if ('problem' in here.state || 'problem' in there.state) return undefined;
	const mine = ownedSubjects(here.state, here.path).length > 0;
	const theirs = ownedSubjects(there.state, there.path).length > 0;
	return mine === theirs ? undefined : mine ? 'there' : 'here';
}

// What the declarations say about a disagreement between a page here and one in another
// brain. A declaration names a subject, not a value, so the line is conditional on the
// disagreement being about that subject, and a person confirms the fix.
export function ownershipNote(
	here: { state: OwnershipState; path: string },
	there: { state: OwnershipState; path: string; label: string }
): string | null {
	const other = `"${there.label}"`;
	const unread = ['problem' in here.state && 'This brain', 'problem' in there.state && other]
		.filter(Boolean)
		.join(' and ');
	if (unread)
		return `Ownership: the declarations of ${unread} could not be read, so neither side is preferred.`;
	const mine = ownedSubjects(here.state, here.path);
	const theirs = ownedSubjects(there.state, there.path);
	const names = (subjects: string[]) => subjects.map((s) => JSON.stringify(s)).join(', ');
	if (mine.length && theirs.length)
		return `Ownership: Both brains declare a subject at these pages (this brain ${names(mine)}, ${other} ${names(theirs)}), so neither side is preferred. Ask which one covers this fact.`;
	if (!mine.length && !theirs.length) return null;
	const [owner, subjects, copy] = mine.length
		? ['This brain', mine, `${there.path} in ${other}`]
		: [other, theirs, `${here.path} in this brain`];
	return `Ownership: ${owner} declares it owns ${names(subjects)} at its page. If the disagreement is about that, its version stands and the page to fix is ${copy}: correct it, or replace the restated fact with a mention of the owner's page. Confirm with the person first.`;
}
