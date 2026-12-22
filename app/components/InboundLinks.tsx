import { useEffect, useState } from 'preact/hooks';
import { callTool } from '../core/host.ts';
import { brainArgs } from '../core/store.ts';
import { navigateTo } from '../core/actions.ts';
import { parseInboundLinks, type Backref } from '../../src/lib/tool-payloads.ts';
import { eyebrow } from '../ui/typography.ts';
import { LoadFailed } from './LoadFailed.tsx';

type State =
	| { status: 'loading' }
	| { status: 'failed'; reason: string }
	| { status: 'ready'; refs: Backref[]; truncated: boolean };

// The pages that link to one page or attachment, fetched after the view is on screen.
// `find_inbound_links` answers for both, because the link graph holds attachments too.
// A lookup that failed says so: "nothing links here" is what people check before deleting.
export function InboundLinks({
	path,
	heading,
	empty
}: {
	path: string;
	heading: (count: number) => string;
	empty: string;
}) {
	const [state, setState] = useState<State>({ status: 'loading' });
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let cancelled = false;
		setState({ status: 'loading' });
		callTool('find_inbound_links', { path, ...brainArgs() })
			.then((result): State => ({ status: 'ready', ...parseInboundLinks(result) }))
			.catch((e): State => ({
				status: 'failed',
				reason: e instanceof Error ? e.message : String(e)
			}))
			.then((next) => {
				if (!cancelled) setState(next);
			});
		return () => {
			cancelled = true;
		};
	}, [path, attempt]);

	// While loading, stay invisible rather than flashing an empty shell.
	if (state.status === 'loading') return null;
	const refs = state.status === 'ready' ? state.refs : [];

	return (
		<section class="mt-8 border-t border-border pt-4">
			<h2 class={`mb-2.5 ${eyebrow}`}>{heading(refs.length)}</h2>
			{state.status === 'failed' ? (
				<LoadFailed
					what="Couldn’t check which pages link here."
					reason={state.reason}
					retry={() => setAttempt((n) => n + 1)}
				/>
			) : refs.length === 0 ? (
				!state.truncated && <p class="text-sm text-muted">{empty}</p>
			) : (
				<ul class="flex flex-col gap-0.5">
					{refs.map((r) => (
						<li key={r.path}>
							<button
								type="button"
								onClick={() => navigateTo(r.path)}
								class="flex w-full cursor-pointer items-baseline justify-between gap-3 rounded-md border-none bg-transparent px-2 py-1 text-left text-sm text-fg hover:bg-chip"
							>
								<span class="truncate">{r.title}</span>
								<span class="shrink-0 tabular-nums text-xs text-muted">
									{r.mdCount + r.wikiCount}
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
			{state.status === 'ready' && state.truncated && (
				<p class="mt-2 text-xs text-muted">
					This brain is large; only part of it was scanned, so some references may be missing.
				</p>
			)}
		</section>
	);
}
