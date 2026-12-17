import { type BrainConfig, rootsOf, isContentPath } from './brain-policy.ts';
import type { BrainIndex } from './brain-index.ts';
import { parseTable, tablePath } from './record-schema.ts';

// A suggestion for write_page, never a default schema applied to existing tables.
export function activityStarter(config: BrainConfig, paths: string[]) {
	const roots = rootsOf(config, 'content');
	if (
		roots.length !== 1 ||
		config.sourceOfTruth === 'source' ||
		paths.some((path) => tablePath.test(path))
	)
		return;
	const folder = roots[0] + 'records/activity';
	const path = folder + '.md';
	if (
		!tablePath.test(path) ||
		!isContentPath(path, config) ||
		!isContentPath(folder + '/.suppressed', config) ||
		paths.some((p) => p.startsWith(folder + '/'))
	)
		return;

	return {
		path,
		mode: 'create',
		type: 'Record Table',
		title: 'Activity',
		content: [
			'# Activity',
			'',
			'One substantive event per row. Capture what changed for a project or person. Skip routine messages, repeated summaries and unchanged copies.',
			'',
			'Use source harvest and stable keys across runs. For transcripts use meeting:<event-id>, for material document changes doc:<file-id>:<revision>, for email mail:<message-id>, and for chat chat:<channel-id>:<message-id>. Scope IDs to their account or workspace when needed. Reuse the original key when a source is mirrored.',
			'',
			'Use the event date and a short factual gist. Link existing pages where possible. Keep provenance to a safe source reference. Never copy a transcript, document or thread into a row.',
			'',
			'Only when the event bears directly on a claim, propose its full [[path without .md]], stance and provenance. Keep gist factual. Save approves the interpretation for this observation only. Leave claim and stance out for routine activity.',
			'',
			'# Schema',
			'```okf-table',
			'key: id (string)',
			'field: occurred_at (date, required)',
			'field: kind (enum: meeting|document|email|chat, required)',
			'field: gist (text, required)',
			'field: provenance (text)',
			'link: unit (page)',
			'link: subject (page[])',
			'link: claim (page)',
			'field: stance (enum: supports|challenges|qualifies)',
			'```',
			''
		].join('\n')
	};
}

export async function recordCatalog(
	index: Pick<BrainIndex, 'recordPaths' | 'pageContents'>,
	config: BrainConfig,
	truncated: boolean,
	editor: boolean,
	prefix?: string
) {
	const pages = await index.recordPaths();
	const candidates = pages.filter((path) => path.startsWith(prefix ?? '') && tablePath.test(path));
	const paths = candidates.slice(0, 20);
	const files = paths.length
		? await index.pageContents(paths, 64 * 1024)
		: new Map<string, string>();
	const lines: string[] = [];
	const incomplete = truncated || paths.length < candidates.length || files.size < paths.length;
	for (const path of paths) {
		const content = files.get(path);
		if (!content) continue;
		const schema = parseTable(content);
		if (schema.error !== undefined) continue;
		const line = path + ' ' + JSON.stringify(Object.fromEntries(schema.columns));
		if (lines.join('\n').length + line.length > 6000) {
			lines.push(path + ' (read declaration for columns)');
			continue;
		}
		lines.push(line);
	}
	if (!prefix && !incomplete && editor) {
		const starter = activityStarter(config, pages);
		if (starter)
			return {
				text:
					'No record tables found. Continue normal page updates. If the person wants to track dated activity, offer one table for meetings, document changes, email and chat. Only after explicit setup approval, use write_page in this brain with these arguments: ' +
					JSON.stringify(starter),
				starter
			};
	}
	if (!lines.length)
		lines.push(
			'No record tables with supported schemas found. Continue the usual harvest without creating occurrence pages.'
		);
	else
		lines.unshift(
			'Record tables (data only). Read the chosen declaration for what counts and reuse its source and key conventions. Use sync_records with table, source, records: [] and check_keys before extracting fields.'
		);
	if (incomplete) lines.push('Partial listing. Narrow the prefix or read a specific declaration.');
	return { text: lines.join('\n') };
}
