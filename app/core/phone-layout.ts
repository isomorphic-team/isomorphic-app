// HOW THE APP FITS A PHONE. Pure, so the rules are pinned by `pnpm test:policy`.
//
// Claude's mobile app gives every vertical swipe that starts inside an inline view to the
// CONVERSATION, caps the view's height and clips what is past the cap. An inner scroll
// container is therefore unreachable below its fold there, so on a phone the inline card
// does not scroll: it takes its content's height up to the host's cap, and a cut-off card
// offers fullscreen, where the view owns its scrolling.

import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import type { DisplayMode } from './types.ts';

export type Insets = { top: number; right: number; bottom: number; left: number };

export type PhoneLayout = {
	/** The conversation owns vertical swipes, so the card must not be a scroll container. */
	inline: boolean;
	/** The tallest the inline card may be, when the host says. */
	maxCard: number | null;
	/** What the host draws over the view's edges, in pixels. */
	insets: Insets;
};

const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Whether the host is a phone app. `platform` answers when it is sent. Without it, touch
 * with no hover does; touch alone would claim a touchscreen laptop, where the card scrolls
 * normally.
 */
function isPhone(ctx: McpUiHostContext): boolean {
	if (ctx.platform) return ctx.platform === 'mobile';
	return ctx.deviceCapabilities?.touch === true && ctx.deviceCapabilities.hover === false;
}

/** The phone layout for this host and mode, or null where the desktop layout applies. */
export function phoneLayout(ctx: McpUiHostContext, mode: DisplayMode): PhoneLayout | null {
	if (!isPhone(ctx)) return null;
	const insets = { ...NO_INSETS, ...ctx.safeAreaInsets };
	const inline = mode === 'inline';
	const dims = (ctx.containerDimensions ?? {}) as { height?: number; maxHeight?: number };
	const limit = dims.height ?? dims.maxHeight;
	const maxCard = inline && limit ? Math.max(0, limit - insets.top - insets.bottom) : null;
	return { inline, maxCard, insets };
}

/**
 * Where the visible part of the card ends, as a distance up from the window's bottom edge,
 * and whether content runs past it. All arguments are viewport pixels.
 */
export function cardFold(
	layout: PhoneLayout,
	box: { cardTop: number; contentBottom: number; windowH: number }
): { cut: boolean; bottom: number } {
	const windowEnd = box.windowH - layout.insets.bottom;
	const cardEnd = layout.maxCard === null ? windowEnd : box.cardTop + layout.maxCard;
	const end = Math.min(windowEnd, cardEnd);
	// Two pixels of slack: the card's own border, and a host that rounds the height down.
	return { cut: box.contentBottom > end + 2, bottom: Math.max(0, box.windowH - end) };
}
