import { Button } from '../ui/index.ts';

// One part of a screen that could not be loaded, where the rest of the screen is fine.
// A whole view that failed is ErrorView.
export function LoadFailed({
	what,
	reason,
	retry
}: {
	what: string;
	reason?: string;
	retry: () => void;
}) {
	return (
		<div class="text-sm text-muted" role="status">
			<span>{what}</span> {reason && <span>{reason}</span>}{' '}
			<Button variant="link" size="sm" onClick={retry}>
				Try again
			</Button>
		</div>
	);
}
