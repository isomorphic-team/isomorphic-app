import type { D1Database } from '@cloudflare/workers-types';
import type { Proposal } from './record-admission.ts';

type Owner = { db: D1Database; brainId: string; actorUserId?: string };
const ttl = 30 * 86400000;
const scope = (ctx: Owner) => [ctx.brainId, ctx.actorUserId ?? 'local'];
const live = 'brain_id=?1 AND actor=?2 AND expires_at>?3';

// Also run on local queue access where there is no scheduled Worker.
export async function expireDrafts(db: D1Database, now = Date.now()) {
	await db
		.prepare(
			'DELETE FROM pending_records WHERE rowid IN (SELECT rowid FROM pending_records WHERE expires_at<=?1 LIMIT 1000)'
		)
		.bind(now)
		.run();
}

export async function draftCount(ctx: Owner) {
	const row = await ctx.db
		.prepare(`SELECT count(*) AS n FROM pending_records WHERE ${live}`)
		.bind(...scope(ctx), Date.now())
		.first<{ n: number }>();
	return row?.n ?? 0;
}

export async function draftSummary(ctx: Owner) {
	if (!ctx.actorUserId) await expireDrafts(ctx.db);
	const { results } = await ctx.db
		.prepare(
			`SELECT table_path AS "table", source,batch_id AS pending_batch,count(*) AS n,expires_at,
 min(json_extract(fields,'$.occurred_at')) AS first_day,
 max(json_extract(fields,'$.occurred_at')) AS last_day
 FROM pending_records WHERE ${live} GROUP BY table_path,source,batch_id,expires_at ORDER BY expires_at,batch_id`
		)
		.bind(...scope(ctx), Date.now())
		.all<{
			table: string;
			source: string;
			pending_batch: string;
			n: number;
			expires_at: number;
			first_day: string;
			last_day: string;
		}>();
	return results;
}

export async function draftKeys(ctx: Owner, table: string, source: string) {
	const { results } = await ctx.db
		.prepare(`SELECT record_key FROM pending_records WHERE ${live} AND table_path=?4 AND source=?5`)
		.bind(...scope(ctx), Date.now(), table, source)
		.all<{ record_key: string }>();
	return new Set(results.map((r) => r.record_key));
}

export async function readBatch(
	ctx: Owner,
	table: string,
	source: string,
	batch: string
): Promise<Proposal[]> {
	const { results } = await ctx.db
		.prepare(
			`SELECT record_key,fields FROM pending_records WHERE ${live} AND table_path=?4 AND source=?5 AND batch_id=?6 ORDER BY ordinal`
		)
		.bind(...scope(ctx), Date.now(), table, source, batch)
		.all<{ record_key: string; fields: string }>();
	return results.map((row) => ({ key: row.record_key, fields: JSON.parse(row.fields) }));
}

// Keep the first version. The quota and inserts share one transaction, including
// overlapping runs from multiple clients. Never split a batch to fit the limit.
export async function stageBatch(ctx: Owner, table: string, source: string, rows: Proposal[]) {
	const id = crypto.randomUUID();
	const now = Date.now();
	const [brain, actor] = scope(ctx);
	const [, insert, listed] = await ctx.db.batch<{ record_key: string }>([
		ctx.db
			.prepare('DELETE FROM pending_records WHERE brain_id=?1 AND actor=?2 AND expires_at<=?3')
			.bind(brain, actor, now),
		ctx.db
			.prepare(
				`WITH fresh AS MATERIALIZED (
 SELECT j.key AS pos,json_extract(j.value,'$.key') AS k,json_extract(j.value,'$.fields') AS payload FROM json_each(?7) j
 WHERE NOT EXISTS(SELECT 1 FROM pending_records p WHERE p.brain_id=?1 AND p.actor=?2 AND p.table_path=?3 AND p.source=?4 AND p.record_key=json_extract(j.value,'$.key')))
 INSERT INTO pending_records(brain_id,actor,table_path,source,batch_id,expires_at,ordinal,record_key,fields)
 SELECT ?1,?2,?3,?4,?5,?6,pos,k,payload FROM fresh
 WHERE (SELECT count(*) FROM pending_records WHERE brain_id=?1 AND actor=?2)+(SELECT count(*) FROM fresh)<=100`
			)
			.bind(brain, actor, table, source, id, now + ttl, JSON.stringify(rows)),
		ctx.db
			.prepare(
				'SELECT record_key FROM pending_records WHERE brain_id=?1 AND actor=?2 AND table_path=?3 AND source=?4'
			)
			.bind(brain, actor, table, source)
	]);
	const known = new Set(listed.results.map((r) => r.record_key));
	if (rows.some((r) => !known.has(r.key))) return;
	const staged = insert.meta.changes;
	return { staged, ...(staged ? { pending_batch: id } : {}) };
}

// Use the exact batch and keys seen at review so retries cannot delete a new draft.
export async function clearDrafts(ctx: Owner, batch: string, keys: string[]) {
	if (!keys.length) return;
	await ctx.db
		.prepare(
			'DELETE FROM pending_records WHERE brain_id=?1 AND actor=?2 AND batch_id=?3 AND record_key IN (SELECT value FROM json_each(?4))'
		)
		.bind(...scope(ctx), batch, JSON.stringify(keys))
		.run();
}
