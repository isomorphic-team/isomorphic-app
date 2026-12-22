// A shard is the replacement unit. Index rows by source position so duplicates
// never silently overwrite each other. Only (table, key) identifies an occurrence.
import type { D1Database } from '@cloudflare/workers-types';
import { readShard, shard, type RecordRow } from './record-shards.ts';
import { extractLinks } from './wiki.ts';
import { RECORD_INDEX_TABLES } from './brain-forget.ts';

export function removeShard(db: D1Database, brain: string, path: string) {
	return RECORD_INDEX_TABLES.map((t) =>
		db.prepare(`DELETE FROM ${t} WHERE brain_id=?1 AND path=?2`).bind(brain, path)
	);
}

// Pack rows in JSON rather than issuing a statement per occurrence or link.
// Each chunk is a separate binding, but all participate in one atomic batch.
function chunks(values: unknown[]) {
	const out: string[] = [];
	let chunk: string[] = [];
	let size = 0;
	for (const value of values) {
		const json = JSON.stringify(value);
		if (chunk.length && size + json.length > 128 * 1024) {
			out.push('[' + chunk.join(',') + ']');
			chunk = [];
			size = 0;
		}
		chunk.push(json);
		size += json.length;
	}
	if (chunk.length) out.push('[' + chunk.join(',') + ']');
	return out;
}

export async function replaceShard(
	db: D1Database,
	brain: string,
	path: string,
	sha: string,
	content: string
) {
	const { rows, invalid } = readShard(path, content);
	const statements = removeShard(db, brain, path);
	const packed = rows.map(({ table, key, date, fields, prose }, i) => [
		i,
		table,
		key,
		date,
		fields,
		prose
	]);
	for (const chunk of chunks(packed)) {
		statements.push(
			db
				.prepare(
					`INSERT INTO brain_records (brain_id,path,ordinal,table_path,record_key,occurred_at,fields,prose)
SELECT ?1,?2,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),
json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]') FROM json_each(?3)`
				)
				.bind(brain, path, chunk)
		);
	}
	const links = rows.flatMap((row, i) =>
		extractLinks([...Object.values(row.fields), row.prose].join('\n')).map((l) => [
			i,
			l.kind,
			l.target
		])
	);
	for (const chunk of chunks(links)) {
		statements.push(
			db
				.prepare(
					`INSERT INTO brain_record_links (brain_id,path,ordinal,kind,raw_target,cnt)
SELECT ?1,?2,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),count(*)
FROM json_each(?3) GROUP BY value
ON CONFLICT (brain_id,path,ordinal,kind,raw_target) DO UPDATE SET cnt=cnt+excluded.cnt`
				)
				.bind(brain, path, chunk)
		);
	}
	statements.push(
		db
			.prepare(
				`INSERT INTO brain_record_shards (brain_id,path,period,blob_sha,invalid) VALUES (?1,?2,?3,?4,?5)`
			)
			.bind(brain, path, shard.exec(path)![2], sha, invalid)
	);
	await db.batch(statements);
}

// Check identity across all months, but only for keys inside the date window.
// Rank before loading payloads so one busy source cannot monopolize the preview.
const dateRange = 'r.brain_id=?1 AND r.occurred_at BETWEEN ?2 AND ?3';
const eligible = 'FROM brain_records r WHERE ' + dateRange;
const conflict = `EXISTS (SELECT 1 FROM brain_records other WHERE other.brain_id=r.brain_id
AND other.table_path=r.table_path AND other.record_key=r.record_key AND other.rowid<>r.rowid)`;

// Start from the exact target index. Ordinary wikilinks in gist or other
// fields never establish a stance. Bound payloads even for hand-edited shards.
const observationTarget = `FROM brain_record_links l JOIN brain_records r
        ON r.brain_id=l.brain_id AND r.path=l.path AND r.ordinal=l.ordinal
        WHERE l.brain_id=?1 AND l.kind='wiki' AND l.raw_target=?2
        AND json_extract(r.fields,'$.claim')='[[' || ?2 || ']]'`;

export async function hasObservation(db: D1Database, brain: string, target: string) {
	return !!(await db.prepare(`SELECT 1 ${observationTarget} LIMIT 1`).bind(brain, target).first());
}

export async function observationRows(db: D1Database, brain: string, target: string) {
	const rows = await db
		.prepare(
			`SELECT r.table_path || '.md' AS tablePath, r.path, r.record_key AS recordKey,
        r.occurred_at AS date, r.fields
        ${observationTarget}
        AND length(r.fields)<=4096 AND length(r.record_key)<=512 AND NOT ${conflict}
        ORDER BY r.occurred_at DESC, r.table_path, r.record_key LIMIT 12`
		)
		.bind(brain, target)
		.all<{ tablePath: string; path: string; recordKey: string; date: string; fields: string }>();
	return rows.results;
}

// The dated rows of the given monthly files, newest first, each with the links in it.
const MAX_LINKED_RECORDS = 200;
export async function linkedRecords(
	db: D1Database,
	brain: string,
	paths: string[],
	start: string,
	end: string
) {
	if (!paths.length) return { rows: [], partial: false };
	const { results } = await db
		.prepare(
			`SELECT r.path, r.record_key AS key, r.occurred_at AS date, r.fields, substr(r.prose,1,320) prose,
        (SELECT json_group_array(json_object('kind',l.kind,'target',l.raw_target))
         FROM brain_record_links l
         WHERE l.brain_id=r.brain_id AND l.path=r.path AND l.ordinal=r.ordinal) links
        ${eligible} AND r.path IN (SELECT value FROM json_each(?4))
        AND length(r.fields)<=4096 AND NOT ${conflict}
        ORDER BY r.occurred_at DESC, r.path, r.ordinal LIMIT ${MAX_LINKED_RECORDS + 1}`
		)
		.bind(brain, start, end, JSON.stringify(paths))
		.all<{
			path: string;
			key: string;
			date: string;
			fields: string;
			prose: string;
			links: string;
		}>();
	return {
		rows: results.slice(0, MAX_LINKED_RECORDS).map((r) => ({
			...r,
			fields: JSON.parse(r.fields) as Record<string, string>,
			links: JSON.parse(r.links) as { kind: 'md' | 'wiki'; target: string }[]
		})),
		partial: results.length > MAX_LINKED_RECORDS
	};
}

// Bound the scan by the date index and the payload by candidate count. The
// exact path join excludes deleted targets and links by title or alias.
export async function challengeRows(db: D1Database, brain: string, start: string, end: string) {
	const rows = await db
		.prepare(
			`SELECT p.path AS claim, r.table_path || '.md' AS tablePath,
        r.record_key AS recordKey, r.occurred_at AS date, r.fields
        FROM brain_records r JOIN brain_pages p ON p.brain_id=r.brain_id
            AND p.path=substr(json_extract(r.fields,'$.claim'),3,length(json_extract(r.fields,'$.claim'))-4) || '.md'
        WHERE ${dateRange}
            AND json_extract(r.fields,'$.stance')='challenges'
            AND json_extract(r.fields,'$.claim')='[[' || substr(p.path,1,length(p.path)-3) || ']]'
            AND length(r.fields)<=4096 AND length(r.record_key)<=512 AND NOT ${conflict}
        ORDER BY r.occurred_at DESC,r.path,r.ordinal DESC LIMIT 201`
		)
		.bind(brain, start, end)
		.all<{ claim: string; tablePath: string; recordKey: string; date: string; fields: string }>();
	return { rows: rows.results.slice(0, 200), partial: rows.results.length > 200 };
}

export async function recordWindow(
	db: D1Database,
	brain: string,
	start: string,
	end: string,
	limit: number
) {
	const [counts, preview] = await db.batch([
		db
			.prepare(
				`SELECT count(*) n, coalesce(sum(${conflict}),0) conflicts,
(SELECT coalesce(sum(invalid),0) FROM brain_record_shards WHERE brain_id=?1
AND period BETWEEN substr(?2,1,7) AND substr(?3,1,7)) invalid ${eligible}`
			)
			.bind(brain, start, end),
		db
			.prepare(
				`WITH chosen AS (SELECT r.rowid id, r.path, r.occurred_at,
row_number() OVER (PARTITION BY r.path ORDER BY r.occurred_at DESC,r.ordinal) turn
${eligible} AND NOT ${conflict} ORDER BY turn,r.occurred_at DESC,r.path LIMIT ?4)
SELECT r.path,r.table_path,r.record_key,r.occurred_at,r.fields,substr(r.prose,1,320) prose
FROM chosen c JOIN brain_records r ON r.rowid=c.id ORDER BY c.turn,c.occurred_at DESC,c.path`
			)
			.bind(brain, start, end, Math.max(0, Math.min(50, limit)))
	]);
	const { n, conflicts, invalid } = counts.results[0] as {
		n: number;
		conflicts: number;
		invalid: number;
	};
	const rows: RecordRow[] = preview.results.map((value) => {
		const r = value as Record<string, string>;
		return {
			kind: 'record',
			path: r.path,
			table: r.table_path,
			key: r.record_key,
			date: r.occurred_at,
			fields: JSON.parse(r.fields),
			prose: r.prose
		};
	});
	return { total: n - conflicts, skipped: conflicts + invalid, rows };
}

// Capture checks only requested identities. The manifest lets the caller
// overlay changed months on an open PR without scanning historical bodies.
export async function recordIdentities(
	db: D1Database,
	brain: string,
	table: string,
	keys: string[]
) {
	const [manifest, found] = await db.batch<Record<string, string>>([
		db
			.prepare(
				'SELECT path,blob_sha FROM brain_record_shards WHERE brain_id=?1 AND path>=?2 AND path<?3'
			)
			.bind(brain, table + '/', table + '0'),
		db
			.prepare(
				'SELECT path,record_key FROM brain_records WHERE brain_id=?1 AND table_path=?2 AND record_key IN (SELECT value FROM json_each(?3))'
			)
			.bind(brain, table, JSON.stringify(keys))
	]);
	return {
		versions: new Map(manifest.results.map((r) => [String(r.path), String(r.blob_sha)])),
		found: found.results.map((r) => ({ path: String(r.path), key: String(r.record_key) }))
	};
}

// An indexed query is deliberately independent of MCP and the page search
// planner. Fields and values are parameters, including JSON paths.
export interface RecordQuery {
	table: string;
	from: string;
	through: string;
	where?: Record<string, string | null>;
	group_by?: string;
	count_only?: boolean;
	limit?: number;
	offset?: number;
}

// The shard writer serializes page[] as "[[A]], [[B]]". Split only between
// complete links so a comma inside a page title stays in that title.
// json_array escapes quotes and preserves a missing field as one null bucket.
function valuesFor(field: string, multiple: boolean) {
	return multiple
		? `replace(replace(json_array(${field}),']], [[',']]","[['),']],[[',']]","[[')`
		: `json_array(${field})`;
}

export async function queryRecords(
	db: D1Database,
	brain: string,
	query: RecordQuery,
	multi: ReadonlySet<string>
) {
	const { from, through, group_by, offset = 0, limit = 10 } = query;
	const table = query.table.slice(0, -3);
	const args: (string | number | null)[] = [brain, from, through, table];
	function param(value: string | number | null) {
		args.push(value);
		return '?' + args.length;
	}
	function field(name: string) {
		return `json_extract(r.fields,${param('$."' + name + '"')})`;
	}
	const filters = Object.entries(query.where ?? {}).map(([name, value]) => {
		const column = field(name);
		if (multi.has(name))
			return `EXISTS(SELECT 1 FROM json_each(${valuesFor(column, true)}) member WHERE member.value IS ${param(value)})`;
		return `${column} IS ${param(value)}`;
	});
	const base = dateRange + ' AND r.table_path=?4' + filters.map((f) => ' AND ' + f).join('');
	// Diagnostics apply to malformed rows in these months and conflicting
	// matches in the window. Never choose one side of a duplicate identity.
	const stats = db
		.prepare(
			`SELECT count(*) AS matched,coalesce(sum(${conflict}),0) AS conflicts,
 (SELECT coalesce(sum(invalid),0) FROM brain_record_shards WHERE brain_id=?1
 AND path>=?4||'/' AND path<?4||'0' AND period BETWEEN substr(?2,1,7) AND substr(?3,1,7)) AS invalid
 FROM brain_records r WHERE ${base}`
		)
		.bind(...args);
	const valid = base + ' AND NOT ' + conflict;
	const sql = group_by
		? `SELECT bucket.value AS value,count(DISTINCT r.rowid) AS n,max(r.occurred_at) AS latest
 FROM brain_records r JOIN json_each(${valuesFor(field(group_by), multi.has(group_by))}) bucket
 WHERE ${valid}
 GROUP BY bucket.value ORDER BY n DESC,bucket.value`
		: `SELECT r.path,r.record_key AS key,r.occurred_at AS date,
 CASE WHEN length(r.fields)<=4096 THEN r.fields END AS fields,substr(r.prose,1,320) AS excerpt
 FROM brain_records r WHERE ${valid} ORDER BY r.occurred_at DESC,r.record_key`;
	const page = db.prepare(sql + ` LIMIT ${param(limit + 1)} OFFSET ${param(offset)}`).bind(...args);
	const [counts, items] = await db.batch(query.count_only ? [stats] : [stats, page]);
	const { matched, conflicts, invalid } = counts.results[0] as {
		matched: number;
		conflicts: number;
		invalid: number;
	};
	const more = !query.count_only && items.results.length > limit;
	const common = {
		table: query.table,
		from,
		through,
		total: matched - conflicts,
		conflicts,
		invalid,
		...(more ? { next_offset: offset + limit } : {})
	};
	if (query.count_only) return { ...common, count_only: true };
	const results = items.results.slice(0, limit);
	if (group_by)
		return {
			...common,
			group_by,
			groups: results.map((item) => {
				const row = item as { value: string | null; n: number; latest: string };
				return { value: row.value, count: row.n, latest: row.latest };
			})
		};
	return {
		...common,
		rows: results.map((item) => {
			const row = item as {
				path: string;
				key: string;
				date: string;
				fields: string | null;
				excerpt: string;
			};
			return {
				path: row.path,
				key: row.key,
				date: row.date,
				...(row.fields
					? { fields: JSON.parse(row.fields) as Record<string, string> }
					: { fields_omitted: true }),
				...(row.excerpt ? { excerpt: row.excerpt } : {})
			};
		})
	};
}
