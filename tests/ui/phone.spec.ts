// THE APP IN CLAUDE'S MOBILE APP (app/core/phone-layout.ts).
//
// There a vertical swipe inside an inline view scrolls the conversation, and the host clips
// the view at its own cap. The harness enforces the cap but cannot reproduce the swipe, so
// what is asserted is what the swipe makes necessary: inline, nothing in the app scrolls;
// a cut-off card says so and leads to fullscreen; and fullscreen reaches the end.
import { test, expect } from '@playwright/test';
import { openApp, expectView, settle, type Route } from './harness.ts';

const LONG: Route = 'page=wiki/playbooks/brand-voice.md';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

type App = Awaited<ReturnType<typeof openApp>>;

const fold = (app: App) => app.locator('[data-row="fold"]');

/** Elements that would hold a vertical swipe: scrollable overflow of their own. */
const scrollers = (app: App) =>
	app.locator('main[data-view]').evaluate(() =>
		[...document.querySelectorAll('body *')]
			.filter((el) => {
				const o = getComputedStyle(el).overflowY;
				return (o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight + 1;
			})
			.map((el) => `${el.tagName}.${el.className}`)
	);

// The app behaves the same whether or not the host names its cap.
for (const maxHeight of [undefined, 500]) {
	const told = maxHeight ? 'a named cap' : 'a cap the app is not told';

	test(`a long page offers the rest in fullscreen, under ${told}`, async ({ page }) => {
		const app = await openApp(page, LONG, { phone: { maxHeight } });
		await expectView(app, 'page');
		const open = fold(app).getByRole('button', { name: 'Open full page' });
		await expect(open).toBeInViewport({ ratio: 1 });
		expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
		expect(await scrollers(app)).toEqual([]);

		await open.click();
		await expect(page.locator('#status')).toContainText('fullscreen');
		await expect(fold(app)).toHaveCount(0);
		const end = await app.locator('main[data-view="page"]').evaluate((main) => {
			const doc = document.scrollingElement as HTMLElement;
			doc.scrollTop = doc.scrollHeight;
			return {
				scrolled: doc.scrollTop,
				past: main.getBoundingClientRect().bottom - window.innerHeight
			};
		});
		expect(end.scrolled).toBeGreaterThan(100);
		expect(end.past).toBeLessThanOrEqual(1);
	});
}

test('a card that fits offers nothing to open', async ({ page }) => {
	const app = await openApp(page, 'browse', { phone: {} });
	await expectView(app, 'browse');
	// Longer than the wait before the fold is drawn.
	await page.waitForTimeout(800);
	await expect(fold(app)).toHaveCount(0);
	// The header still leads to fullscreen, in one tap.
	await app.getByRole('button', { name: 'Open full screen' }).click();
	await expect(page.locator('#status')).toContainText('fullscreen');
});

test('desktop keeps the card that scrolls within itself', async ({ page }) => {
	const app = await openApp(page, LONG, { mode: 'inline' });
	await settle(page);
	expect(await scrollers(app)).toHaveLength(1);
	await expect(fold(app)).toHaveCount(0);
});

test('keeps clear of what the host draws over the edges', async ({ page }) => {
	const insets: [number, number, number, number] = [50, 12, 80, 12];
	const measure = (app: App) =>
		app.locator('main[data-view]').evaluate(() => {
			const doc = document.scrollingElement as HTMLElement;
			doc.scrollTop = doc.scrollHeight;
			const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
			return {
				control: box('header button').top,
				rail: box('aside button').top,
				left: box('aside button').left,
				right: window.innerWidth - box('main').right,
				bottom: window.innerHeight - box('main').bottom
			};
		});
	const app = await openApp(page, LONG, { mode: 'fullscreen', phone: { insets } });
	await settle(page);
	const m = await measure(app);
	// Measured at the END of the page: the header and rail are sticky, so at rest they would
	// clear the top inset even if scrolling slid them under it.
	expect(m.control).toBeGreaterThanOrEqual(50);
	expect(m.rail).toBeGreaterThanOrEqual(50);
	expect(m.left).toBeGreaterThanOrEqual(12);
	expect(m.right).toBeGreaterThanOrEqual(12);
	expect(m.bottom).toBeGreaterThanOrEqual(79);

	const inline = await openApp(page, LONG, { phone: { insets } });
	const box = await fold(inline).evaluate((el) => {
		const r = el.getBoundingClientRect();
		return { left: r.left, bottom: window.innerHeight - r.bottom };
	});
	expect(box.left).toBeGreaterThanOrEqual(12);
	expect(box.bottom).toBeGreaterThanOrEqual(80);
});
