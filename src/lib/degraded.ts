// What to call when a step fails and the caller answers without it. It logs the step's name
// and where the error came from, then hands back the value to go on with:
//
//   const brains = await listBrains().catch((e) => degraded('brain_list', e, []));
//
// Logging is half of the job. When the missing part changes what the answer means (an empty
// list that reads as "nothing is open"), the reply has to say so as well.
//
// `step` is a fixed name, never a path, an id or a message. `pnpm test:catches` fails on a
// catch that drops its error without calling this or saying why that is safe.
//
// Worker-safe: no node:* imports.

import { failureReason } from './failure-reason.ts';
import { crashOf, type Crash } from './request-log.ts';

export interface DegradedLine {
	event: 'degraded';
	step: string;
	/** Set when the step was refused on purpose (`tagFailure`). */
	reason?: string;
	crash?: Crash;
}

export function degraded(step: string, err: unknown): void;
export function degraded<T>(step: string, err: unknown, fallback: T): T;
export function degraded<T>(step: string, err: unknown, fallback?: T): T | undefined {
	try {
		const reason = failureReason(err, true);
		// A refusal is an answer, not a fault, so it stays out of Workers Issues.
		if (reason !== 'thrown')
			console.log({ event: 'degraded', step, reason } satisfies DegradedLine);
		else console.error({ event: 'degraded', step, crash: crashOf(err) } satisfies DegradedLine);
	} catch {
		// A log that throws must not cost the caller their answer.
	}
	return fallback;
}
