import { answerEdit } from '../../src/lib/review-edits.ts';
import { createContext } from 'preact';
import { useContext, useState } from 'preact/hooks';
import type { OpenListWire, OpenRowWire, ReviewPolicy, ReviewPolicyPage } from '../core/types.ts';
import type { HarvestBatch } from '../../src/lib/tool-payloads.ts';
import { isWeb, openLink } from '../core/host.ts';
import { currentView, webLinkFor } from '../core/store.ts';
import { loadHarvest, navigateTo, runBaselineScan, saveReviewEdit } from '../core/actions.ts';
import { defineView } from '../core/view-registry.ts';
import { DETECTION_LABELS, type DetectionKind } from '../../src/lib/policy-detectors.ts';
import { Button, Input, submitOnEnter, List, ListRow, listRowTitle } from '../ui/index.ts';
import { eyebrow, viewTitle } from '../ui/typography.ts';

function kindsLine(p: ReviewPolicyPage): string {
	return p.kinds
		.map((k) => {
			const label = DETECTION_LABELS[k.kind as DetectionKind] ?? k.kind;
			return k.count > 1 ? `${label} ×${k.count}` : label;
		})
		.join(' · ');
}

// Saving refreshes the whole list, so only one row can hold a draft at a time.
const Editing = createContext({ active: false, setActive: (_active: boolean) => {} });
function ReviewAction({
	label,
	saveLabel,
	placeholder,
	onSave
}: {
	label: string;
	saveLabel: string;
	placeholder: string;
	onSave: (value: string) => Promise<void>;
}) {
	const { active, setActive } = useContext(Editing);
	const [value, setValue] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	if (value === null)
		return (
			<Button
				variant="link"
				disabled={active}
				onClick={() => {
					setActive(true);
					setValue('');
				}}
			>
				{label}
			</Button>
		);
	const save = async () => {
		if (busy || !value.trim()) return;
		setBusy(true);
		setError('');
		try {
			await onSave(value.trim());
			setValue(null);
			setActive(false);
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div class="mt-2 space-y-2">
			<Input
				onKeyDown={submitOnEnter(save)}
				autoFocus
				class="w-full"
				aria-label={label}
				placeholder={placeholder}
				value={value}
				disabled={busy}
				onInput={(e) => setValue(e.currentTarget.value)}
			/>
			{error && (
				<div role="alert" class="whitespace-pre-wrap text-sm text-fg">
					{error}
				</div>
			)}
			<div class="flex flex-wrap gap-2">
				<Button onClick={save} variant="primary" disabled={busy || !value.trim()}>
					{busy ? 'Saving…' : saveLabel}
				</Button>
				<Button
					variant="ghost"
					disabled={busy}
					onClick={() => {
						setError('');
						setValue(null);
						setActive(false);
					}}
				>
					Cancel
				</Button>
			</div>
		</div>
	);
}

// The open list: what is due, what needs attention, other dates and the one feature offer,
// the same assembly `validate` prints. Page answers are separate from finding dismissals.
const OPEN_SECTIONS: {
	key: keyof Omit<OpenListWire, 'offer' | 'questions' | 'warnings'>;
	label: string;
}[] = [
	{ key: 'due', label: 'Due' },
	{ key: 'coming', label: 'Coming due' },
	{ key: 'findings', label: 'Needs attention' },
	{ key: 'otherDates', label: 'Other dates' }
];

function OpenRows({ label, rows }: { label: string; rows: OpenRowWire[] }) {
	if (rows.length === 0) return null;
	return (
		<div class="mb-4">
			<div class={`mb-1 ${eyebrow}`}>{label}</div>
			<List>
				{rows.map(({ key, headline, sourcePath, expected, outcomeSha }) => (
					<ListRow key={key}>
						<div class="min-w-0 flex-1 whitespace-pre-line break-words text-sm text-fg [&>button]:mr-3">
							<div>{headline}</div>
							{expected ? <div class="mt-1 text-muted">Expected: {expected}</div> : null}
							{sourcePath && outcomeSha ? (
								<ReviewAction
									key={outcomeSha}
									label="Record outcome"
									saveLabel="Save outcome"
									placeholder="What happened?"
									onSave={(outcome) =>
										saveReviewEdit(sourcePath, outcomeSha, { fields: { outcome } })
									}
								/>
							) : null}
							{sourcePath ? (
								<Button
									variant="link"
									aria-label={`Open page ${sourcePath}`}
									onClick={() => navigateTo(sourcePath)}
								>
									Open page
								</Button>
							) : null}
						</div>
					</ListRow>
				))}
			</List>
		</div>
	);
}

function OpenList({ open }: { open: OpenListWire }) {
	const [active, setActive] = useState(false);
	const { questions, warnings = [] } = open;
	const empty = !questions && OPEN_SECTIONS.every((s) => open[s.key].length === 0) && !open.offer;
	return (
		<Editing.Provider value={{ active, setActive }}>
			<div class="mb-6">
				<h2 class={`mb-3 ${viewTitle}`}>What validate found</h2>
				{warnings.length ? (
					<div class="mb-3 text-sm text-muted" role="status">
						{warnings.map((w) => (
							<div key={w}>{w}</div>
						))}
						<div>This list may be incomplete. Reopen Review to try again.</div>
					</div>
				) : null}
				{empty && !warnings.length ? <div class="text-sm text-muted">Nothing is open.</div> : null}
				{OPEN_SECTIONS.map((s) => (
					<OpenRows key={s.key} label={s.label} rows={open[s.key]} />
				))}
				{questions ? (
					<div class="mb-4">
						<div class={`mb-1 ${eyebrow}`}>Open questions ({questions.total})</div>
						<List>
							{questions.items.map((text, i) => {
								const evidence = questions.evidence?.[i];
								const line = questions.edit?.lines[i];
								const sha = questions.edit?.sha;
								return (
									<ListRow key={JSON.stringify([sha, i, text])}>
										<div class="min-w-0 flex-1 break-words text-sm text-fg">
											<div>{text}</div>
											{evidence ? (
												<div class="mt-1 text-muted">
													<div>Expected: {evidence.expected}</div>
													<div>Outcome: {evidence.outcome}</div>
													{evidence.lesson ? <div>Lesson: {evidence.lesson}</div> : null}
													<Button variant="link" onClick={() => navigateTo(evidence.path)}>
														Open decision
													</Button>
												</div>
											) : null}
											{line && sha ? (
												<ReviewAction
													label="Answer"
													saveLabel="Save answer"
													placeholder="Answer or link to the decision"
													onSave={async (value) => {
														const edit = answerEdit(line, value);
														if (!edit) throw new Error('Open the page to answer this question.');
														await saveReviewEdit(questions.sourcePath, sha, { edits: [edit] });
													}}
												/>
											) : null}
										</div>
									</ListRow>
								);
							})}
						</List>
						{questions.total > questions.items.length ? (
							<div class="text-sm text-muted">
								{questions.total - questions.items.length} more on the page
							</div>
						) : null}
						<Button variant="link" onClick={() => navigateTo(questions.sourcePath)}>
							Open questions page
						</Button>
					</div>
				) : null}
				{open.offer ? <OpenRows label="Suggestion" rows={[open.offer]} /> : null}
			</div>
		</Editing.Provider>
	);
}

// The data-policy guard's record for this brain. Brain admins only: a path and a kind
// already say where sensitive data sits.
const SCAN_LABEL = {
	none: 'Scan existing content',
	running: 'Continue scan',
	done: 'Scan again'
};

function PolicyBlock({ policy }: { policy: ReviewPolicy }) {
	const [progress, setProgress] = useState<string | null>(null);
	const { baseline, text } = policy.coverage;
	const scan = async () => {
		setProgress('Scanning…');
		try {
			await runBaselineScan((files) => setProgress(`Scanning… ${files} files so far`));
		} catch (e) {
			setProgress(`The scan stopped: ${String(e)}`);
		}
	};
	const scanning = progress?.startsWith('Scanning') ?? false;
	return (
		<div>
			<h2 class={`mb-3 ${viewTitle}`}>Sensitive data</h2>
			{policy.mode === 'off' ? (
				<div class="mb-3 text-sm text-muted">Checks are off for this brain</div>
			) : null}
			<div class="mb-3 text-sm text-muted">{text}</div>
			{policy.mode === 'off' ? null : (
				<div class="mb-4 flex items-center gap-3">
					<Button disabled={scanning} onClick={scan}>
						{SCAN_LABEL[baseline]}
					</Button>
					{progress ? <span class="text-sm text-muted">{progress}</span> : null}
				</div>
			)}
			{policy.pages.length === 0 ? (
				<div class="mt-16 text-center text-muted">Nothing open.</div>
			) : (
				<List>
					{policy.pages.map((p) => (
						<ListRow key={p.path}>
							<div class="min-w-0 flex-1">
								{/* A baseline scan also reports files that are not pages, which have no view. */}
								{p.path.endsWith('.md') ? (
									<button
										type="button"
										onClick={() => navigateTo(p.path)}
										title={p.path}
										class={`block max-w-full border-none bg-transparent p-0 text-left ${listRowTitle}`}
									>
										{p.path}
									</button>
								) : (
									<div title={p.path} class={`max-w-full ${listRowTitle}`}>
										{p.path}
									</div>
								)}
								<div class="mt-0.5 truncate text-xs text-muted">{kindsLine(p)}</div>
							</div>
						</ListRow>
					))}
				</List>
			)}
		</div>
	);
}

function HarvestReview({ batches }: { batches: HarvestBatch[] }) {
	const [form, setForm] = useState<Awaited<ReturnType<typeof loadHarvest>> | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [choices, setChoices] = useState<Record<string, string>>({});
	async function run(batch?: HarvestBatch) {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			if (batch) {
				const prompt = await loadHarvest(batch);
				setChoices(Object.fromEntries(prompt.items.map((item) => [item.name, 'Skip'])));
				setForm(prompt);
			} else await form?.submit(choices);
		} catch (e) {
			setError(String(e));
			setForm(null);
		} finally {
			setBusy(false);
		}
	}
	const url = webLinkFor(currentView);
	return (
		<section class="mb-6 space-y-3">
			<h2 class={viewTitle}>Pending harvests</h2>
			{!isWeb() ? (
				<div class="text-sm text-muted">
					{batches.length} pending {batches.length === 1 ? 'batch' : 'batches'}.{' '}
					{url ? (
						<Button variant="link" onClick={() => openLink(url)}>
							Review in browser
						</Button>
					) : (
						'Use an MCP client with forms to decide.'
					)}
				</div>
			) : form ? (
				<div class="space-y-3">
					<p class="text-sm text-muted">{form.message}</p>
					{form.items.map((item) => (
						<label key={item.name} class="block space-y-1 border-t border-border pt-3">
							<span class="block break-words text-sm font-medium">{item.title}</span>
							<span class="block break-words text-sm text-muted">{item.description}</span>
							<select
								class="w-full rounded-md border border-border bg-bg p-2 text-sm text-fg"
								disabled={busy}
								value={choices[item.name]}
								onChange={(e) => setChoices({ ...choices, [item.name]: e.currentTarget.value })}
							>
								{item.options.map((option) => (
									<option key={option} value={option}>
										{option}
									</option>
								))}
							</select>
						</label>
					))}
					<div class="flex gap-2">
						<Button
							variant="primary"
							disabled={busy || Object.values(choices).every((x) => x === 'Skip')}
							onClick={() => run()}
						>
							{busy ? 'Saving…' : 'Apply decisions'}
						</Button>
						<Button variant="ghost" disabled={busy} onClick={() => setForm(null)}>
							Cancel
						</Button>
					</div>
				</div>
			) : (
				<List>
					{batches.map((batch) => (
						<ListRow key={batch.pending_batch}>
							<div class="min-w-0 flex-1 break-words text-sm">
								<div class="font-medium">
									{batch.source} · {batch.first_day}
									{batch.last_day !== batch.first_day ? ' – ' + batch.last_day : ''}
								</div>
								<div class="text-muted">{batch.table}</div>
							</div>
							<Button variant="link" disabled={busy} onClick={() => run(batch)}>
								Review {batch.n} {batch.n === 1 ? 'draft' : 'drafts'}
							</Button>
						</ListRow>
					))}
				</List>
			)}
			{error && (
				<p role="alert" class="text-sm text-fg">
					{error}
				</p>
			)}
		</section>
	);
}

function ReviewView({
	open,
	policy,
	batches
}: {
	batches?: HarvestBatch[];
	open: OpenListWire;
	policy?: ReviewPolicy;
}) {
	return (
		<div>
			{batches?.length ? (
				<HarvestReview key={batches.map((b) => b.pending_batch + b.n).join()} batches={batches} />
			) : null}
			<OpenList open={open} />
			{policy ? <PolicyBlock policy={policy} /> : null}
		</div>
	);
}

export { ReviewView };

declare module '../core/view-registry.ts' {
	interface ViewProps {
		review: { batches?: HarvestBatch[]; open: OpenListWire; policy?: ReviewPolicy };
	}
}

export default defineView('review', (v) => (
	<ReviewView batches={v.batches} open={v.open} policy={v.policy} />
));
