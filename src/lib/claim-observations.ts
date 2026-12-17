import type { ViewDeps } from './views.ts';
import { excerpt } from './claim-record.ts';
import { evidenceTable, parseTable } from './record-schema.ts';
import type { ReadPageWire } from './tool-payloads.ts';

// Keep quiet reads cheap. Only an explicit request or an indexed candidate
// pays for a freshness check. Never return the pre-refresh snapshot.
export async function tryObservations(
	path: string,
	{ index, store, locator, config }: ViewDeps,
	refresh = false
) {
	if (!path.endsWith('.md')) return;
	const target = path.slice(0, -3);
	try {
		if (!refresh && !(await index.hasObservation(target))) return;
		const state = await index.ensureFresh(store, locator, config);
		if (state.recordsPending) return;
		const rows = await index.observationRows(target);
		if (!rows.length) return;
		const tables = await index.pageContents([...new Set(rows.map((r) => r.tablePath))], 64 * 1024);
		const eligible = new Set<string>();
		for (const [table, content] of tables)
			if (evidenceTable(parseTable(content))) eligible.add(table);
		const recent: NonNullable<ReadPageWire['claimObservations']> = [];
		for (const row of rows) {
			if (!eligible.has(row.tablePath)) continue;
			const { gist, stance, provenance } = JSON.parse(row.fields) as Record<string, string>;
			if (
				!gist?.trim() ||
				!provenance?.trim() ||
				!['supports', 'challenges', 'qualifies'].includes(stance)
			)
				continue;
			recent.push({
				table: row.tablePath,
				path: row.path,
				key: row.recordKey,
				date: row.date,
				stance,
				gist: excerpt(gist)!,
				provenance: excerpt(provenance)!
			});
			if (recent.length === 3) break;
		}
		return recent.length ? recent : undefined;
	} catch (err) {
		// An optional index lookup must never prevent reading the file.
		console.warn('[claim observations] failed to compute context', err);
	}
}
