import { z } from 'zod';

// Explicit mappings extend the default deadline conventions. Fields with
// lifecycle, history or import semantics cannot double as reminder dates.
const field = z
	.string()
	.max(100)
	.regex(/^[a-zA-Z_][\w-]*$/);
const reserved = new Set([
	'due',
	'check_at',
	'expected',
	'outcome',
	'tests',
	'lesson',
	'stale_after',
	'raised',
	'updated',
	'created',
	'source_key',
	'source_keys',
	'type',
	'status',
	'stage',
	'state',
	'__proto__',
	'constructor',
	'prototype'
]);
export const followUpFields = z
	.array(z.object({ date: field, action: field.optional() }).strict())
	.max(20);
export type FollowUpField = z.infer<typeof followUpFields>[number];

export function parseFollowUps(
	value: unknown,
	indexed: string[] | null
): { fields: FollowUpField[] } | { problem: string } {
	const parsed = followUpFields.safeParse(value === undefined ? [] : value);
	if (!parsed.success)
		return {
			problem: 'Check review.followUps. Supply up to 20 date and optional action field names.'
		};
	const dates = new Set<string>();
	for (const { date, action } of parsed.data) {
		if (reserved.has(date.toLowerCase()) || date === action || dates.has(date))
			return {
				problem:
					'Use a unique follow-up date field distinct from the action and reserved fields: ' + date
			};
		if (indexed && (!indexed.includes(date) || (action && !indexed.includes(action))))
			return { problem: 'Follow-up fields must be included in index.fields: ' + date };
		dates.add(date);
	}
	return { fields: parsed.data };
}
