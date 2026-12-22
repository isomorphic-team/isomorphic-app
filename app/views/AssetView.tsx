import {
	formatBytes,
	isEmbeddable,
	isModelViewable,
	isTextExtractable
} from '../../src/lib/media.ts';
import { InboundLinks } from '../components/InboundLinks.tsx';
import { openLink } from '../core/host.ts';
import { defineView } from '../core/view-registry.ts';

// One attachment, on its own.
//
// This view exists because assets became browsable in the file tree, and a row you
// can click has to land somewhere. What it answers, in the order someone actually
// asks: what does it look like, what is it, and which pages depend on it — that last
// one being the question you need answered BEFORE deleting anything.
//
// Deliberately read-only for now. Move and delete already work through move_page and
// delete_page, and putting a destructive button next to a picture whose references
// are still loading is how someone removes an image from five pages by accident.

function AssetView({
	path,
	mimeType,
	size,
	dataUri,
	downloadUrl
}: {
	path: string;
	mimeType: string;
	size: number;
	dataUri: string;
	downloadUrl: string;
}) {
	const name = path.split('/').pop() ?? path;
	const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
	const embeddable = isEmbeddable(path) && !!dataUri;

	return (
		<div>
			<h1 class="mb-0.5 text-lg font-semibold break-words text-fg">{name}</h1>
			<p class="mb-4 text-xs break-all text-muted">{path}</p>

			{embeddable ? (
				// Checkered backing rather than a flat panel: a transparent PNG on a solid
				// background reads as an opaque white rectangle, and "is this transparent?"
				// is one of the few things you open an image on its own to find out.
				<div class="asset-canvas flex items-center justify-center rounded-lg border border-border p-4">
					<img src={dataUri} alt={name} class="max-h-[60vh] max-w-full object-contain" />
				</div>
			) : (
				<div class="rounded-lg border border-dashed border-border px-4 py-6 text-center">
					<p class="text-sm text-fg">{mimeType || 'Unknown type'}</p>
					<p class="mt-1 text-xs text-muted">
						{downloadUrl
							? 'Opens in a new tab: PDFs in the browser’s viewer, other files as a download.'
							: 'Stored in the brain. This type can’t be previewed here.'}
					</p>
					{downloadUrl && (
						<button
							type="button"
							onClick={() => openLink(downloadUrl)}
							class="mt-3 cursor-pointer rounded-md border border-border bg-chip px-3 py-1.5 text-sm text-fg hover:bg-border"
						>
							Open {name}
						</button>
					)}
				</div>
			)}

			<dl class="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
				<dt class="text-muted">Type</dt>
				<dd class="text-fg">{mimeType || '—'}</dd>
				<dt class="text-muted">Size</dt>
				<dd class="tabular-nums text-fg">{size ? formatBytes(size) : '—'}</dd>
				{folder && (
					<>
						<dt class="text-muted">Folder</dt>
						<dd class="truncate text-fg">{folder}</dd>
					</>
				)}
				<dt class="text-muted">Your AI assistant can read it</dt>
				{/* Not trivia. It is the difference between "ask Claude what this diagram
				    says" working and quietly doing nothing, and the answer is not guessable
				    from the file — a PDF and an SVG both look like documents here. */}
				<dd class="text-fg">
					{isModelViewable(mimeType)
						? 'Yes'
						: isTextExtractable(mimeType)
							? 'Its text, by page or slide'
							: 'No: stored and shown, but your AI assistant cannot read it'}
				</dd>
			</dl>

			{/* No count in the heading: each row already carries its own. The empty text says
			    what an unreferenced file costs, because nothing else in the app shows it. */}
			<InboundLinks
				path={path}
				heading={() => 'Used on'}
				empty="No page shows this file. It stays in the brain until someone deletes it."
			/>
		</div>
	);
}

export { AssetView };

declare module '../core/view-registry.ts' {
	interface ViewProps {
		asset: { path: string; mimeType: string; size: number; dataUri: string; downloadUrl: string };
	}
}

export default defineView('asset', (v) => (
	<AssetView
		path={v.path}
		mimeType={v.mimeType}
		size={v.size}
		dataUri={v.dataUri}
		downloadUrl={v.downloadUrl}
	/>
));
