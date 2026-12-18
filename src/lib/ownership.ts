import { z } from 'zod';
import { isContentPath, type PathPolicy } from './brain-policy.ts';

// A subject is a shared name, never a free-text match or an instruction.
export const subjectKey = (text: string) =>
	text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
export const subject = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(/^[^\x00-\x1f\x7f]+$/);
const page = z
	.string()
	.min(4)
	.max(512)
	.refine(
		(path) =>
			path === path.trim() &&
			path.endsWith('.md') &&
			!/[\\\x00-\x1f\x7f]/.test(path) &&
			path.split('/').every((part) => part && !part.startsWith('.')),
		'Use a complete content page path, e.g. wiki/terms.md.'
	);
export const ownershipPatch = z
	.object({
		owns: z
			.array(z.object({ subject, path: page }).strict())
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
				'Check charter.owns (subject and page path) and charter.watches (subject names). Use at most 20 entries each.'
		};
	const { owns = [], watches = [] } = result.data;
	const names = owns
		.map((entry) => entry.subject)
		.concat(watches)
		.map(subjectKey);
	if (new Set(names).size !== names.length)
		return { problem: 'Declare each subject once, either owned or watched.' };
	if (owns.some((entry) => !isContentPath(entry.path, policy)))
		return { problem: 'Each owned subject needs a page inside this brain’s content.' };
	return { owns, watches };
}
