// Brain viewer/editor: the MCP App that runs inside the host's sandboxed iframe, and
// the same bundle as a web page (`/b/...`). Preact + Tailwind. Framework-agnostic
// plumbing stays module-level; Preact renders the views. The host seam is
// app/core/host.ts: inside an MCP host the opening tool result arrives via
// ontoolresult and in-app calls go back over AppBridge; on the web host they go to
// `/mcp` directly (app/core/host-web.ts).
//
// This entry file holds the app chrome (the rail, the header with its trail, page
// actions and window controls) + the connect/render bootstrap. Everything else lives
// in layered modules: app/core/* (types < store < toast < host < actions < icons/util)
// and one file per view under app/views/*. Adding a view = one file there; `pnpm
// gen:app` writes it into views/registry.generated.ts, which Body dispatches through.

import { render } from 'preact';
import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import type { View } from './core/types.ts';
import type { ViewAction } from './core/view-registry.ts';
import {
	subscribeStore,
	version,
	currentView,
	chromeView,
	show,
	setActiveBrain,
	webLinkFor
} from './core/store.ts';
import { activeDestination, inRail, isMorePlace } from './core/nav.ts';
import { destinations } from './components/Destinations.tsx';
import {
	connectHost,
	registerHostEvents,
	serveViewTools,
	isWeb,
	displayMode,
	setDisplayMode,
	openLink,
	MODE_ICON,
	MODE_LABEL,
	availableModeList,
	currentPhoneLayout
} from './core/host.ts';
import { cardFold, type PhoneLayout } from './core/phone-layout.ts';
import { parseWebPath, registerWebNavigation, brainLabelFor } from './core/host-web.ts';
import {
	handleToolResult,
	ensureBrainList,
	openWebTarget,
	openBrowse,
	openGraph,
	openMore,
	guardNav
} from './core/actions.ts';
import { listViewTools, callViewTool } from './core/view-tools.ts';
import { toast, Toast, ConfirmDialog } from './core/toast.tsx';
import { MoreIcon } from './core/icons.tsx';
import { Button, Menu, MenuRow } from './ui/index.ts';
import { BackButton, Breadcrumb } from './components/Breadcrumb.tsx';
// The Body dispatch table is codegenned from app/views/*.tsx (see scripts/gen-app.ts).
import { renderView, viewActions, viewMode } from './views/registry.generated.ts';
// Chrome still binds the editor's save/cancel + toolbar directly.

// ---------- host wiring ----------

// The host pushes results and errors at us. On the web none of this fires: a tab
// has no conversation attached, so the app opens the page its URL names instead
// (see connectToHost below).

// A RESULT IS COMING. The host announces the tool call that opened this widget when the
// call STARTS and delivers its result when the tool FINISHES, so silence at the
// self-boot deadline below means "the tool is still running", not "nothing is coming" —
// and view_page on a large brain (a cold Worker, an index catch-up) is routinely slower
// than the deadline. Self-booting into the file tree there is what made the app flash
// the right page and then replace it with the tree: the tree fetch went out FIRST and
// answered LAST, so it landed on top of the page that had arrived meanwhile.
//
// These are one-shot events, so the handlers are registered here at module scope, before
// connect() — the host may send them the moment the handshake completes.
let resultPending = false;
serveViewTools(listViewTools, callViewTool);
registerHostEvents({
	onToolResult: (r) => handleToolResult(r as Parameters<typeof handleToolResult>[0]),
	onError: (message) => toast(message, true),
	onResultComing: () => {
		resultPending = true;
	},
	// Cancelled means the result is NOT coming after all, so stop holding the
	// screen for it.
	onResultCancelled: () => {
		resultPending = false;
	}
});

// ---------- chrome ----------

// WHICH WINDOW THIS IS, at the right end of the top bar.
//
// Not a destination: it changes how the app is presented, not what you are looking at,
// and it must stay reachable without navigating (going fullscreen to read something has
// to leave you on the thing you were reading). So it sits among no places.
//
// Right end of the bar rather than in the rail. The rail is destinations only, and the
// bottom of the rail (the other candidate) collides with the destination group on a
// short card, which is why that column is top-anchored. The honest wrinkle: this end of
// the bar is otherwise the current VIEW's actions, and display mode belongs to the app.
// The gap before it is what separates the two.
// THE WINDOW GROUP: the controls about where the app is showing, as opposed to what
// it is showing (the view's own actions, to the left). Two of them, behind one rule:
//
//   Open in browser  the same page, same brain, in a full browser tab. The door from
//                    the card in the chat to the web app, and the one control that
//                    is in front of you every time you are reading. The URL is built
//                    by the widget from the base the server sent on `features`
//                    (webLinkFor), so it exists only where the deployment serves the
//                    web app, never on the web host itself, and never for the editor.
//                    Where the tab opens (Claude's own browser or the system one) is
//                    the host's decision, made in `openLink`.
//   Display          inline / fullscreen / pip, where the host offers a choice. On a phone's
//                    inline card it is one plain fullscreen button: a menu there can be
//                    clipped by the card, and fullscreen is the only choice worth making.
//
// Nothing here on the web host: a tab is already the window.
function WindowControls({ view }: { view: View }) {
	const link = webLinkFor(view);
	const modes = availableModeList();
	if (!link && modes.length < 2) return null;
	const direct = currentPhoneLayout()?.inline && modes.includes('fullscreen');
	return (
		<span class="ml-1 flex items-center gap-0.5 border-l border-border pl-1.5">
			{link && (
				<Button
					variant="ghost"
					size="icon"
					title="Open in browser"
					aria-label="Open in browser"
					onClick={() => openLink(link)}
				>
					↗
				</Button>
			)}
			{direct ? (
				<Button
					variant="ghost"
					size="icon"
					title="Open full screen"
					aria-label="Open full screen"
					onClick={() => setDisplayMode('fullscreen')}
				>
					{MODE_ICON.fullscreen}
				</Button>
			) : (
				modes.length >= 2 && <DisplayMenu />
			)}
		</span>
	);
}

function DisplayMenu() {
	const modes = availableModeList();
	return (
		<Menu
			label="Display"
			align="end"
			trigger={({ props }) => (
				<Button
					variant="ghost"
					size="icon"
					title={`Display: ${MODE_LABEL[displayMode]}`}
					aria-label={`Display: ${MODE_LABEL[displayMode]}`}
					{...props}
				>
					{MODE_ICON[displayMode]}
				</Button>
			)}
		>
			{(close) =>
				modes.map((m) => (
					<MenuRow
						key={m}
						onClick={() => {
							close();
							setDisplayMode(m);
						}}
						class={m === displayMode ? 'text-accent' : 'text-fg'}
					>
						<span class="w-4 text-center">{MODE_ICON[m]}</span>
						<span class="flex-1">{MODE_LABEL[m]}</span>
						{m === displayMode && <span>✓</span>}
					</MenuRow>
				))
			}
		</Menu>
	);
}

// One entry in the header's action slot. Views declare these (see ViewAction in
// core/view-registry.ts); the header does not know which view it is rendering for.
//
// Icon-only vs text is the view's call, and the two are not interchangeable: a bare
// glyph works for the tree's frequent, conventional actions and does not work for
// "invite a person to your organization". Icon actions therefore REQUIRE a title,
// which doubles as the accessible name.
function HeaderAction({ action }: { action: ViewAction }) {
	if (action.icon)
		return (
			// An icon action MAY also carry a label, and then wears both: the page's
			// refresh control reports the render's age beside its glyph, which is a
			// property of the action rather than a second control, and splitting them
			// into two header slots would read as two things to press. `xs` rather than
			// the default size so a labelled icon button stays the same height as the
			// bare glyphs beside it. `aria-label` stays the title either way, since the
			// visible text is a value ("4m") and not the name of what the button does.
			<Button
				variant="ghost"
				size={action.label ? 'xs' : 'icon'}
				data-action={action.key}
				title={action.title}
				aria-label={action.title}
				disabled={action.disabled}
				onClick={action.onClick}
				aria-pressed={action.active === undefined ? undefined : action.active}
				class={action.active ? 'text-accent' : undefined}
			>
				{action.icon}
				{action.label && <span class="tabular-nums">{action.label}</span>}
			</Button>
		);
	// A LABELLED action lights up exactly like an icon one, so a labelled toggle group
	// (the analytics window: 7d / 30d / 90d) shows which one is selected. Same accent
	// the icon branch uses, plus aria-pressed, since three buttons where one is selected
	// is a toggle group and not three separate commands.
	return (
		<Button
			variant={action.primary ? 'subtle' : 'ghost'}
			size="sm"
			data-action={action.key}
			title={action.title}
			disabled={action.disabled}
			onClick={action.onClick}
			aria-pressed={action.active === undefined ? undefined : action.active}
			class={action.active ? 'text-accent' : undefined}
		>
			{action.label}
		</Button>
	);
}

// THE RAIL — where else you can go. The app's three questions, one zone each:
//
//   ▤   🧠 Team brain / wiki / people / Ada Lovelace       🔍   ⟳ 4m   Edit
//   ⁙   ───────────────────────────────────────────────────────────────────
//   ⏱   # Ada Lovelace
//   ⇗
//   ⋯
//
// Left rail = WHERE ELSE YOU COULD BE. Top left = WHERE YOU ARE. Top right = WHAT YOU
// CAN DO HERE. Nothing answers two of those, which is the failure every previous
// arrangement of this bar had in some form: destinations pushed into the breadcrumb's
// chevrons (a trail claiming to know about views), then destinations and page actions
// sharing one run of buttons at the right end (Edit beside Graph, indistinguishable).
//
// A rail is also where "you are here" reads best. Lit-among-four in a horizontal run of
// nine controls is a weak signal; a vertical stack of four with one in accent is not.
//
// It costs ~40px of width, which is free in fullscreen and real in an inline chat card.
// The trade is deliberate: the trail truncates and the content column is centred with
// margin to spare, so the rail eats margin rather than text almost everywhere.
//
// `aria-current` rather than `aria-pressed`: these are navigation, and a nav control is
// current or it is not — it is never a toggle that happens to be down.
// One slot in the rail. The active marker is an EDGE, not a fill: a filled square in a
// 40px column is a heavy mark to carry permanently, and the edge is what every
// rail-shaped nav uses, so it reads as "current" without being read as "selected item
// in a list".
function RailItem({ current, children }: { current: boolean; children: ComponentChildren }) {
	return (
		<div class="relative flex w-full justify-center">
			{current && (
				<span class="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-r bg-accent" />
			)}
			{children}
		</div>
	);
}

function Rail({ view }: { view: View }) {
	const here = activeDestination(view.kind);
	return (
		// STICKY, BECAUSE STRETCHING IS THE WHOLE COLUMN IN ONLY TWO OF THE THREE MODES.
		// The aside is a flex item, so `align-items: stretch` sizes it to the flex LINE,
		// which is the container's own height rather than the height of what scrolls
		// inside it. In fullscreen and pip the root does not scroll (the document does),
		// so it grows to the content and stretching gives the rail the whole column.
		// Inline the root IS the scrollport: it stays 560px however long the page is, so
		// the rail was 560px of border and icons anchored at scroll-top, and by the bottom
		// of a long page both had scrolled away entirely. The edge between nav and content
		// stopping partway down is the visible half of that (#47).
		//
		// Sticky needs no second layout to fix it. A direct child of a scroll container is
		// constrained to that container's padding box, which IS the scrollport, so the rail
		// holds the visible column for the whole scroll. In fullscreen and pip the aside
		// already fills its containing block and sticky has no room to move, so the one
		// class covers all three modes rather than branching on the mode.
		//
		// NO EXPLICIT HEIGHT. `align-items: stretch` is what sizes this, and an `h-full`
		// would replace it with a percentage resolved against a container whose own height
		// is content-derived, so the rail would collapse to its icons.
		//
		// z-30 IS THE CHROME LAYER, and it has to be stated rather than left to auto. It
		// sits HERE rather than on the nav below because sticky creates a stacking context:
		// a z-index inside this aside is scoped to it and cannot lift anything over <main>,
		// a later sibling (a menu opened from the rail would render under the analytics
		// chart's bars). On the aside itself, which is positioned, it also keeps the rail
		// above any `relative` wrapper in main. Content-layer
		// overlays run up to z-20 (the analytics tooltip at 10, ProseMirror's column-resize
		// handle at 20), so chrome sits above them at 30. Header carries the same value.
		<aside class="sticky top-0 z-30 w-10 shrink-0 border-r border-border" aria-label="Places">
			{/* The icons stick to the top of the RAIL, which is a separate job from the rail
			    sticking to the scrollport: in fullscreen and pip the aside is as tall as the
			    whole document, so without this the controls would sit at the top of the page
			    rather than the top of the window. A bottom-anchored group would collide with
			    this one in a short inline card, where the whole app may be 200px tall. */}
			<nav class="sticky top-0 flex flex-col items-center gap-0.5 pt-[calc(var(--inset-top,0px)+6px)] pb-1.5">
				{/* THE RAIL DOES NOT GO AWAY WHILE YOU EDIT. Every destination abandons an
				    in-progress edit, so `guardNav` asks before discarding (actions.ts)
				    rather than the rail hiding itself. */}
				{destinations('brain')
					.filter((d) => inRail(d.key))
					.map((d) => {
						// GRAPH IS THE ONE CONTEXTUAL CONTROL. From a page it passes that page's
						// path, and view_graph with a path returns the subgraph around it, so the
						// button means "this page's neighbours" there and "the whole brain"
						// everywhere else. A control whose meaning changes with context has to
						// say so, which is what the title does.
						const onPage = d.key === 'graph' && view.kind === 'page';
						const title = onPage ? 'Show this page in the graph' : d.label;
						const current = d.key === here;
						return (
							<RailItem key={d.key} current={current}>
								<Button
									variant="ghost"
									size="icon"
									title={title}
									aria-label={title}
									aria-current={current ? 'page' : undefined}
									onClick={guardNav(onPage ? () => openGraph(view.path) : d.open)}
									class={current ? 'text-accent' : undefined}
								>
									{d.icon}
								</Button>
							</RailItem>
						);
					})}
				<span class="my-0.5 h-px w-4 bg-border" />
				{/* ⋯ IS A DESTINATION LIKE THE REST OF THE RAIL, not a menu. It opens the More
				    page, which carries the org and account scopes: one press further in than
				    the brain's own views because they are rarer, and separate because sitting
				    open in the rail beside them would read as "these belong to this brain",
				    the containment claim the scope split exists to prevent.
				    It lights while you are on More AND while you are on anything More led you
				    to, so the rail keeps answering "where am I" two steps in (isMorePlace). */}
				{(() => {
					const current = isMorePlace(view.kind);
					return (
						<RailItem current={current}>
							<Button
								variant="ghost"
								size="icon"
								title="More"
								aria-label="More"
								aria-current={current ? 'page' : undefined}
								onClick={guardNav(openMore)}
								class={current ? 'text-accent' : undefined}
							>
								<MoreIcon />
							</Button>
						</RailItem>
					);
				})()}
			</nav>
		</aside>
	);
}

// ONE ROW: where you are, and what you can do to it. Where else you could be is the
// rail (above), which is what lets this row stay one row.
//
// A SECOND ROW IS A MODE, NOT A FIXTURE. It appears when a view enters a mode (the
// editor's formatting toolbar, the tree's "Moving x: choose a folder"), and that is
// the whole of its job: the appearing is the signal, and a row that is always there
// cannot tell you anything by being there. The view supplies it (`mode` in
// defineView), and while it shows, the view's actions are the ones that leave it.
// The actions the header last drew for a finished screen. While a load is on screen
// the header still shows that screen (chromeView), but some of its actions exist only
// while their view is MOUNTED (the tree's, behind `treeCtl.bound`), and the body is the
// loading view now. So the last set is held and drawn disabled: the same shapes in the
// same places, none of them able to reach into a view that is no longer there. Without
// it the tree's seven controls fell to two for the length of every load and came back.
let heldActions: ViewAction[] = [];

function Header({ view }: { view: View }) {
	const loading = currentView.kind === 'loading';
	const actions = loading
		? heldActions.map((a) => ({ ...a, disabled: true }))
		: (heldActions = viewActions(view));
	const mode = loading ? null : viewMode(view);
	return (
		<header class="sticky top-0 z-30 bg-bg/90 pt-[var(--inset-top,0px)] backdrop-blur">
			{/* Fixed row height (not padding-driven) so toggling the search icon ↔ input —
			    which have slightly different intrinsic heights — can't nudge the header up/down. */}
			<div class="flex h-9 items-center gap-1.5 px-2.5 text-sm">
				{/* Back first, then the trail, whole, starting at the BRAIN (see
				    components/Breadcrumb). Back sits OUTSIDE the trail rather than in it: it is
				    where you were, not where you are. Nothing may sit between the brain and the
				    rest of the path, or the trail stops reading as one. */}
				<BackButton />
				<Breadcrumb view={view} />
				<span class="ml-auto flex shrink-0 items-center gap-0.5">
					{/* "What you can do HERE": supplied by the current view (viewActions),
					    not switched on here. Destinations are the rail's, so this end of the
					    bar belongs to the view. */}
					{actions.map((a) => (
						<HeaderAction key={a.key} action={a} />
					))}
					{/* Then the window itself, after a rule. Not one of the view's actions, and
					    the separator is what says so. */}
					<WindowControls view={view} />
				</span>
			</div>
			{/* The mode row slides in / out as you enter / leave a mode — grid-rows
			    0fr↔1fr animates to the exact content height. `data-row` rides on the
			    collapsing element rather than the content inside it, so a collapsed row
			    measures zero and a test can assert its absence the way a user sees it. */}
			<div
				data-row="mode"
				class={`grid overflow-hidden transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${
					mode ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
				}`}
			>
				<div class="min-h-0 overflow-hidden">
					<div class="flex items-center border-b border-border px-2 pb-1.5 pt-0.5">{mode}</div>
				</div>
			</div>
		</header>
	);
}

// THE WAY PAST THE FOLD ON A PHONE. Drawn only while the inline card is cut off (cardFold),
// pinned to the bottom of the part that shows. It overlays the card rather than taking a row
// in it, so showing it cannot change the height that decides whether it shows.
//
// The wait before it appears covers the host's resize: the window is briefly shorter than
// content that has just landed, on every load.
const FOLD_SETTLE_MS = 250;

function PhoneFold({
	layout,
	view,
	card
}: {
	layout: PhoneLayout;
	view: View;
	card: RefObject<HTMLDivElement | null>;
}) {
	const [fold, setFold] = useState<{ cut: boolean; bottom: number }>({ cut: false, bottom: 0 });
	const { maxCard, insets } = layout;
	useLayoutEffect(() => {
		const root = card.current;
		const main = root?.querySelector('main');
		if (!root || !main) return;
		let timer = 0;
		const measure = () => {
			clearTimeout(timer);
			timer = window.setTimeout(() => {
				setFold(
					cardFold(layout, {
						cardTop: root.getBoundingClientRect().top,
						contentBottom: main.getBoundingClientRect().bottom,
						windowH: window.innerHeight
					})
				);
			}, FOLD_SETTLE_MS);
		};
		measure();
		const seen = new ResizeObserver(measure);
		seen.observe(main);
		seen.observe(root);
		window.addEventListener('resize', measure);
		return () => {
			clearTimeout(timer);
			seen.disconnect();
			window.removeEventListener('resize', measure);
		};
	}, [maxCard, insets.top, insets.bottom]);
	if (!fold.cut) return null;
	const full = availableModeList().includes('fullscreen');
	const link = webLinkFor(view);
	if (!full && !link) return null;
	return (
		<div
			data-row="fold"
			class="fixed z-30 rounded-b-xl border border-border bg-bg p-1.5"
			style={{ bottom: `${fold.bottom}px`, left: `${insets.left}px`, right: `${insets.right}px` }}
		>
			{/* 44px, the smallest target a thumb hits reliably. */}
			<Button
				variant="outline"
				class="min-h-11 w-full"
				onClick={() => (full ? setDisplayMode('fullscreen') : openLink(link!))}
			>
				{!full ? 'Open in browser' : view.kind === 'page' ? 'Open full page' : 'Open full screen'}
			</Button>
		</div>
	);
}

function Body({ view }: { view: View }) {
	return renderView(view);
}

function phoneStyle({ inline, maxCard, insets }: PhoneLayout) {
	const edges = [insets.top, insets.right, insets.bottom, insets.left].map((n) => `${n}px`);
	if (inline)
		return { margin: edges.join(' '), maxHeight: maxCard === null ? undefined : `${maxCard}px` };
	return {
		'--inset-top': edges[0],
		paddingRight: edges[1],
		paddingBottom: edges[2],
		paddingLeft: edges[3]
	};
}

function Root() {
	useSyncExternalStore(subscribeStore, () => version);
	const view = currentView;
	// The rail and header draw the last FINISHED screen while one loads (chromeView in
	// the store), so a load changes the body and nothing else.
	const chrome = chromeView();
	// Fullscreen gives the app the whole conversation area — use the extra room.
	const wide = displayMode === 'fullscreen';
	const inline = displayMode === 'inline';
	const phone = currentPhoneLayout();
	const card = useRef<HTMLDivElement>(null);
	// INLINE = a bounded card in the chat column:
	//  - sizes to content up to a CAP (max-h), then scrolls WITHIN itself, so a long
	//    page/tree never pushes the conversation down. autoResize reports the capped
	//    height, so the host frames it tightly.
	//  - a border makes the card's edge visible in the chat, since the host doesn't
	//    always draw one. The scroll container is this root, so the sticky Header
	//    stays pinned while the body scrolls under it.
	// Fullscreen/pip own their own window → fill it (min-h-screen), no cap, no border.
	// A PHONE'S INLINE CARD DOES NOT SCROLL (core/phone-layout.ts): it takes its content's
	// height, clipped at the host's cap when the host names one, and PhoneFold offers the rest.
	// `overflow-clip`, not hidden, which would still be a scroll container.
	// The insets go outside the bordered card inline. In fullscreen the sides and bottom pad the
	// root, and the top pads the sticky header and rail, so scrolled content stays behind them.
	return (
		// A ROW at the top level now: the rail, then everything else in a column beside
		// it. The rail is a sibling of the header rather than something inside it, because
		// it spans the whole card — the header scrolls its content under a sticky bar, and
		// the rail is not part of that.
		// THE RAIL IS THE HEIGHT FLOOR: the window is never shorter than the list of
		// places you can go. That already fell out of flex sizing, since the aside's nav
		// has intrinsic height and nothing caps it, and it is stated here so it survives
		// a later `overflow-hidden` on main or an absolutely positioned rail. A stale
		// value is harmless in one direction only: too low and flex still gives the rail
		// what it needs, too high and short views grow dead space. Inline only, because
		// min-h-screen already clears it and two min-h utilities on one element would
		// resolve by stylesheet order rather than by the order they are written here.
		<div
			ref={card}
			class={`flex bg-bg text-fg ${
				!inline
					? 'min-h-screen'
					: phone
						? 'min-h-[168px] overflow-clip rounded-xl border border-border'
						: 'min-h-[168px] max-h-[560px] overflow-y-auto rounded-xl border border-border'
			}`}
			style={phone ? phoneStyle(phone) : undefined}
		>
			<Rail view={chrome} />
			{/* min-w-0 so the trail's truncation still works: without it the flex child
			    takes its content's intrinsic width and a long path pushes the card wider
			    than the chat column instead of ellipsing. */}
			<div class="flex min-w-0 flex-1 flex-col">
				<Header view={chrome} />
				{/* One padding source for every view (page / browse / search / edit / activity
				    / graph / members) so they read identically. Kept tight — the app usually
				    renders inline in the chat column, where big margins waste width. */}
				{/* `data-view` names the view currently rendered. It rides on the <main> that
				    was already here rather than a wrapper, so it adds no element and cannot
				    change layout, and it sits at the ONE render site rather than in each view
				    file, so a view added later carries it for free. `pnpm test:ui` selects on
				    it: [data-view="page"], [data-view="browse"], and so on. */}
				<main
					data-view={view.kind}
					class={`mx-auto w-full flex-1 px-3.5 pt-3 pb-5 ${wide ? 'max-w-[1100px]' : 'max-w-[860px]'}`}
				>
					<Body view={view} />
				</main>
			</div>
			{phone?.inline && <PhoneFold layout={phone} view={view} card={card} />}
			<Toast />
			<ConfirmDialog />
		</div>
	);
}

// ---------- connect ----------

// How long the app waits for an opening tool result before drawing something itself.
// The short one is the ordinary case (no call announced); the long one bounds the wait
// when the host HAS announced a call, so a tool that never returns still ends with a
// usable app rather than a permanent spinner.
const SELF_BOOT_MS = 1200;
const SELF_BOOT_MAX_MS = 30_000;

function connectToHost() {
	show({ kind: 'loading', label: 'Connecting…', task: 'connect' }, { push: false });
	const timeout = setTimeout(() => {
		if (currentView.kind === 'loading') {
			show(
				{
					kind: 'error',
					headline: "Couldn't connect to the host.",
					detail:
						"The app never completed its handshake with the chat client. This usually means the host doesn't fully support MCP Apps yet.",
					retry: connectToHost
				},
				{ push: false }
			);
		}
	}, 5000);
	connectHost()
		.then(() => {
			clearTimeout(timeout);
			// THE WEB HAS NO OPENING TOOL RESULT. There is no conversation behind a
			// tab, so none of the self-boot timing below applies: the URL already
			// says what to show, and waiting on a result that cannot arrive would
			// spend the whole deadline before drawing anything.
			if (isWeb()) {
				const target = parseWebPath(location.pathname, location.search);
				// THE URL NAMES THE BRAIN, AND IT HAS TO WIN. This runs BEFORE
				// `ensureBrainList`, and before anything fetches, because every
				// widget call passes `brainArgs()` — so with no brain set, the
				// first `read_page` carries none and the server answers from the
				// connection's active-brain pointer instead. A link to one brain
				// then rendered a DIFFERENT brain's page at the same path, silently
				// whenever that path existed in both (`wiki/index.md` exists in
				// most). Issue #26 in reverse: there the pointer overrode the brain
				// a RESULT named, here it overrode the brain the URL named.
				//
				// Trusting the URL grants nothing: `tenantContext` resolves a
				// `brain` argument against `listAccessibleBrains` and then
				// `effectiveBrainRole`, so a link naming a brain you cannot reach is
				// refused by the code that already refuses it.
				//
				// The label is provisional — the repo name — because only the brain
				// list knows the real one. `ensureBrainList` corrects it, and
				// `pickShownBrain` checks the shown brain FIRST, so setting it here
				// is also what stops the list from retargeting us.
				if (target) setActiveBrain({ id: target.brain, label: brainLabelFor(target.brain) });
				void ensureBrainList();
				// Boot and Back/Forward go through the SAME dispatcher, so the two
				// cannot answer one URL differently. store.ts's syncAddressBar is
				// the half that puts the entries there.
				registerWebNavigation(openWebTarget);
				if (target) openWebTarget(target);
				else openBrowse();
				return;
			}
			// SELF-BOOT: no tool result arrived, so open the tree ourselves — and fetch the
			// nav's own data too, which handleToolResult would otherwise have been the only
			// thing to ask for. Without this the app came up with no brain list: no brain
			// picker, and the Analytics row silently absent because `features` rides on that
			// same payload.
			//
			// Two deadlines, because "nothing yet" means two different things. If the host
			// never announced a call, none is coming (a widget reopened from history, a host
			// that does not replay) and the tree is the right thing to draw. If it DID
			// announce one, the result is what belongs on screen and the app waits for it —
			// but not forever: a hung tool must still leave something usable behind.
			let waited = 0;
			const selfBoot = () => {
				if (currentView.kind !== 'loading') return; // a result landed, or we moved on
				waited += SELF_BOOT_MS;
				if (resultPending && waited < SELF_BOOT_MAX_MS) {
					setTimeout(selfBoot, SELF_BOOT_MS);
					return;
				}
				void ensureBrainList();
				openBrowse();
			};
			setTimeout(selfBoot, SELF_BOOT_MS);
		})
		.catch((e) => {
			clearTimeout(timeout);
			show(
				{
					kind: 'error',
					headline: "Couldn't connect to the host.",
					detail: String(e),
					retry: connectToHost
				},
				{ push: false }
			);
		});
}

render(<Root />, document.getElementById('root')!);
connectToHost();
