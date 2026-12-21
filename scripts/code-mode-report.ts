// Whether work with run_script takes fewer calls and less context than work without it.
//
//   pnpm code-mode:report <rows.json>
//
// Offline: it reads an export of the `tool_calls` table (src/lib/call-log.ts), saved by a
// maintainer from Wrangler's D1 query command with its JSON output on.

import { readFileSync } from 'node:fs';
import { comparisonText, type CallRow } from '../src/lib/call-log.ts';

const file = process.argv[2];
if (!file) {
	console.error('usage: pnpm code-mode:report <rows.json>');
	process.exit(2);
}
const sets = JSON.parse(readFileSync(file, 'utf8')) as { results: CallRow[] }[];
console.log(comparisonText(sets.flatMap((s) => s.results)) ?? 'No calls logged.');
