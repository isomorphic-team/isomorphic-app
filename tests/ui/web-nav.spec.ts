// The app AS A WEB PAGE: the same bundle, served at `/b/<brain>/<path>`, talking to
// `/mcp` over fetch instead of to a host over AppBridge.
//
// This is the only battery that drives that host. Every other spec here mounts the
// bundle in the harness's iframe as an MCP App, and `pnpm test:web` covers the
// Worker's rules as pure functions, so neither boots the web half of the app.
//
// What these assertions guard: navigation writes the address bar. Clicking a link
// that changed the page and left the URL naming the one you arrived on breaks three
// things at once: Back leaves the app, Forward cannot return, and the URL you copy to
// send someone is not the page you were reading. Sharing a link to a page is the
// reason the web app exists.
//
// Assert on the PAIR (url, heading) every time, never on one alone. That failure is a
// heading that moves while the URL stands still; a spec watching either by itself
// stays green through it.

import { test, expect, type Page } from '@playwright/test';
import { WEB_TEST_PORT, WEB_TEST_BRAIN } from '../../playwright.config.ts';

const BASE = `http://localhost:${WEB_TEST_PORT}`;
// Derived from the config's one constant, so the seed directory and the URLs the
// specs address cannot drift apart.
const BRAIN = WEB_TEST_BRAIN;
// The sibling brains web-dev seeds alongside it, named after the root for the same
// reason. Same three brains `pnpm app:dev` shows, from the same dev/seed.ts.
const ACME = `${BRAIN}-acme`;
const NORTHWIND = `${BRAIN}-northwind`;
const INDEX = `/b/${BRAIN}/wiki/index.md`;

// The app renders the page body into `.prose`; the heading is what the reader sees
// and the URL is what they would copy, so every assertion reads both.
async function at(page: Page): Promise<{ url: string; heading: string }> {
	return {
		url: page.url().replace(BASE, ''),
		heading: await page.locator('h1').first().innerText()
	};
}

// The app fetches the page after the document loads, so "the heading is present"
// is the readiness signal rather than any fixed wait.
async function settled(page: Page, heading?: string) {
	const h1 = page.locator('h1').first();
	await expect(h1).toBeVisible({ timeout: 15_000 });
	if (heading) await expect(h1).toHaveText(heading, { timeout: 15_000 });
}

test.describe('the app in a browser tab', () => {
	test('it boots from the URL, with no conversation behind it', async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));

		await page.goto(`${BASE}${INDEX}`);
		await settled(page);

		// The flag the shell stamps is what selects the web transport. If this is
		// false the app is talking to a host that is not there.
		expect(await page.evaluate(() => (window as { __ISO_WEB__?: boolean }).__ISO_WEB__)).toBe(true);
		expect(await at(page)).toEqual({ url: INDEX, heading: 'Index' });
		// A page that boots with a thrown error can still look right; the widget
		// simply stops responding later.
		expect(errors).toEqual([]);
	});

	test('a tab is a window, not a card', async ({ page }) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page, 'Index');

		// The root fills the viewport with no height cap and no card border. In the MCP
		// App's inline mode the same bundle draws the chat-column card: a rounded 560px
		// box scrolling within itself. The MCP App keeps that card; the web host must not.
		const root = page
			.locator('main[data-view="page"]')
			.locator('xpath=ancestor::div[contains(@class, "bg-bg")]')
			.first();
		const cls = (await root.getAttribute('class')) ?? '';
		expect(cls).toContain('min-h-screen');
		expect(cls).not.toContain('max-h-');
		expect(cls).not.toContain('border');

		// The document's own background is the app's, so overscroll and the instant
		// before mount do not flash the browser default (a different dark in dark mode).
		const html = await page.evaluate(
			() => getComputedStyle(document.documentElement).backgroundColor
		);
		expect(html).not.toBe('rgba(0, 0, 0, 0)');

		// A tab is already the window, so the door INTO a tab is not offered here.
		await expect(page.getByRole('button', { name: 'Open in browser' })).toHaveCount(0);

		// The tab is named after what it shows, and which brain: a tab strip and a
		// history menu are read by their titles, and "Brain" twelve times is no help.
		await expect(page).toHaveTitle(/^Index · /);
		await page.getByRole('link', { name: 'Organizations' }).first().click();
		await settled(page, 'Organizations');
		await expect(page).toHaveTitle(/^Organizations · /);
	});

	test('back and forward move between pages instead of leaving the app', async ({ page }) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);
		const first = await at(page);

		const link = page.locator('.prose a').first();
		const name = await link.innerText();
		await link.click();
		await settled(page, name);
		const second = await at(page);

		// Back. A click that put no entry in the browser's history would leave for
		// about:blank here.
		await page.goBack();
		await settled(page, first.heading);
		expect(await at(page)).toEqual(first);

		await page.goForward();
		await settled(page, second.heading);
		expect(await at(page)).toEqual(second);
	});

	// The header's own back button, in a tab, IS the browser's Back. If it popped the
	// app's stack instead it would replaceState over the current entry, so the page
	// would come back while the browser's Forward silently stopped working: the
	// goForward below is the assertion that tells the two apart.
	test("the header's back button is the browser's Back, so Forward still works", async ({
		page
	}) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);
		const first = await at(page);
		const back = page.getByRole('button', { name: 'Back', exact: true });
		// A tab that arrived cold has nothing IN THE APP behind it. Back would leave for
		// whatever site came before, which is the browser's button's job.
		await expect(back).toBeDisabled();

		const link = page.locator('.prose a').first();
		const name = await link.innerText();
		await link.click();
		await settled(page, name);
		const second = await at(page);
		await expect(back).toBeEnabled();

		await back.click();
		await settled(page, first.heading);
		expect(await at(page)).toEqual(first);
		await expect(back).toBeDisabled();

		await page.goForward();
		await settled(page, second.heading);
		expect(await at(page)).toEqual(second);
	});

	test('following a link moves the address bar, and the URL you copy opens that page', async ({
		page,
		context
	}) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);

		const link = page.locator('.prose a').first();
		const name = await link.innerText();
		await link.click();
		await settled(page, name);
		const shared = await at(page);
		// The URL has to have MOVED, and it has to name a page rather than merely differ.
		expect(shared.url).not.toBe(INDEX);
		expect(shared.url.startsWith(`/b/${BRAIN}/`)).toBe(true);
		expect(shared.url.endsWith('.md')).toBe(true);

		// A FRESH tab, which is the whole point: no in-memory state, nothing but the
		// URL. This is what a colleague receiving the link actually does.
		const other = await context.newPage();
		await other.goto(`${BASE}${shared.url}`);
		await settled(other, shared.heading);
		expect(await at(other)).toEqual(shared);
		await other.close();
	});

	// The destinations that are not a page. They ride the query string because the
	// path after the brain is a repo path, so `/b/<brain>/graph` is a page called
	// `graph`.
	test('a search is a URL, and reopens cold', async ({ page, context }) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);

		// Through the app's own control, not by typing a URL: the point is that
		// searching WRITES the address bar, not merely that the app can read one.
		await page.getByRole('button', { name: 'Search', exact: true }).click();
		const field = page.locator('main[data-view="search"] input[type="search"]');
		await field.fill('vision');
		await field.press('Enter');
		await expect(page.locator('main[data-view="search"]')).toBeVisible();
		await expect
			.poll(() => new URL(page.url()).searchParams.get('q'), { timeout: 15_000 })
			.toBe('vision');

		// Cold, in a fresh tab: the query has to survive as the thing that rebuilds
		// the view, since the hits themselves are derived and were never in the URL.
		const other = await context.newPage();
		await other.goto(page.url());
		await expect(other.locator('main[data-view="search"] input[type="search"]')).toHaveValue(
			'vision',
			{ timeout: 15_000 }
		);
		await other.close();
	});

	test('the graph is a URL, and Back leaves it for the page you came from', async ({ page }) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);

		await page.goto(`${BASE}/b/${BRAIN}?view=graph`);
		// The graph builds from a tool call, so wait for the view rather than a tick.
		await expect(page.locator('main[data-view="graph"] canvas')).toBeVisible({
			timeout: 20_000
		});
		expect(new URL(page.url()).searchParams.get('view')).toBe('graph');

		await page.goBack();
		await settled(page, 'Index');
		expect(await at(page)).toEqual({ url: INDEX, heading: 'Index' });
	});

	// `?view=activity` is reachable by URL.
	//
	// `?view=access` is NOT covered here and cannot be: `brain_access` is org-model
	// machinery that the local runtime deliberately does not register (no orgs, no
	// memberships), so this host serves no such tool. Its round trip is pinned in
	// `pnpm test:web`; the app actually opening it is uncovered, like every other
	// org-scope screen.
	test('activity is reachable by URL', async ({ page }) => {
		// Asserted on the RAIL's `aria-current`, not on body text: "Edit" is a button in
		// the chrome of every page, so a body-text match passes whatever view is open.
		await page.goto(`${BASE}/b/${BRAIN}?view=activity`);
		await expect(page.getByRole('button', { name: 'Recent changes' })).toHaveAttribute(
			'aria-current',
			'page',
			{ timeout: 20_000 }
		);
		// The URL has to SURVIVE the load: a view that opens and then rewrites the bar
		// back to the tree would look right on screen and break every link.
		expect(new URL(page.url()).searchParams.get('view')).toBe('activity');
	});

	// Back between two destinations that differ ONLY in the query string.
	//
	// The pathname is identical for every non-page destination, so the whole difference
	// between them is `location.search`. A popstate handler that parses only the
	// pathname returns from `?view=graph` to the file tree instead of to `?view=search`.
	// Every other Back test moves between a page and something else, where the paths
	// differ, so none of them can see it.
	//
	// NAVIGATE IN-APP, never with a second `goto`. Two `goto`s and a `goBack` is a
	// document LOAD, which re-boots the app from the URL and reads the query correctly,
	// so it passes with that defect present. Only a pushState navigation makes Back
	// fire `popstate`, which is the code under test.
	test('back between two query-only destinations keeps the query', async ({ page }) => {
		await page.goto(`${BASE}${INDEX}`);
		await settled(page);

		await page.getByRole('button', { name: 'Search' }).click();
		const field = page.locator('input').first();
		await field.fill('vision');
		await field.press('Enter');
		await expect
			.poll(() => new URL(page.url()).searchParams.get('q'), { timeout: 15_000 })
			.toBe('vision');

		await page.getByRole('button', { name: 'Graph' }).click();
		await expect
			.poll(() => new URL(page.url()).searchParams.get('view'), { timeout: 20_000 })
			.toBe('graph');

		await page.goBack();
		await expect
			.poll(() => new URL(page.url()).searchParams.get('view'), { timeout: 15_000 })
			.toBe('search');
		// And the VIEW, not just the bar: the address bar can be right while the file
		// tree is on screen, because the query is the whole difference between these
		// two destinations.
		await expect
			.poll(() => page.locator('input').first().inputValue(), { timeout: 15_000 })
			.toBe('vision');
	});

	// THE URL NAMES THE BRAIN, AND THE CALLS HAVE TO GO THERE.
	//
	// Why the seed serves three brains: with one, a URL naming any brain renders that
	// one, so being wrong looks exactly like being right. The failure this guards is a
	// call that carries no `brain` and is answered from the connection's active-brain
	// pointer, so a link to one brain shows another's page whenever the path exists in
	// both, which `wiki/index.md` does.
	//
	// Asserted on BOTH halves. The heading alone would pass if the app rendered the
	// right brain for the wrong reason; the request argument alone would pass if the
	// argument were sent and ignored.
	test('a URL opens the brain it names, not the active one', async ({ context }) => {
		for (const [brain, heading] of [
			[BRAIN, 'Index'],
			[ACME, 'Acme'],
			[NORTHWIND, 'Northwind']
		] as const) {
			const page = await context.newPage();
			const sent: string[] = [];
			await page.route('**/mcp', async (route) => {
				try {
					const body = JSON.parse(route.request().postData() ?? '{}');
					if (body.method === 'tools/call' && body.params?.name === 'read_page') {
						sent.push(body.params?.arguments?.brain ?? '(none)');
					}
				} catch {
					// Not a JSON-RPC body we care about; the request still goes through.
				}
				await route.continue();
			});

			await page.goto(`${BASE}/b/${brain}/wiki/index.md`);
			await settled(page, heading);
			expect(sent[0], `read_page for ${brain}`).toBe(brain);
			await page.close();
		}
	});

	test('a cross-origin tool call is refused by the real gate', async ({ request }) => {
		// Same gate the Worker runs. `pnpm test:web` asserts the rules directly; this
		// asserts they are actually MOUNTED in front of the endpoint, which is the
		// half a pure test cannot reach.
		//
		// A cross-origin JSON POST, from outside the browser so the `Origin` can be
		// set. Only the gate answers this with 403: without it the transport would
		// accept the request, since it is otherwise well-formed. (A non-JSON body is
		// NOT a discriminating probe: the transport refuses that with 415 on its own,
		// so such a test stays green with the gate unmounted.)
		const res = await request.post(`${BASE}/mcp`, {
			headers: {
				origin: 'https://evil.example',
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream'
			},
			data: {
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'list_pages', arguments: {} }
			}
		});
		expect(res.status()).toBe(403);
	});
});

test('a client without forms can hand a staged batch to browser Review', async ({
	page,
	request
}) => {
	let id = 0;
	const call = async (name: string, args: Record<string, unknown>) => {
		const response = await request.post(BASE + '/mcp', {
			headers: { accept: 'application/json, text/event-stream' },
			data: {
				jsonrpc: '2.0',
				id: ++id,
				method: 'tools/call',
				params: { name, arguments: { brain: ACME, ...args } }
			}
		});
		const { result } = await response.json();
		expect(result?.isError, JSON.stringify(result)).toBeFalsy();
		return result.content[0].text as string;
	};
	const table = 'wiki/records/updates.md';
	await call('write_page', {
		path: table,
		type: 'Record Table',
		content:
			'# Schema\n\n```okf-table\nfield: occurred_at (date, required)\nfield: gist (text, required)\n```'
	});
	await call('sync_records', {
		table,
		source: 'mail',
		stage: true,
		records: ['Signed pilot', 'Private reply'].map((gist, i) => ({
			key: 'mail-' + i,
			fields: { occurred_at: '2026-05-01', gist }
		}))
	});
	await page.goto(BASE + '/b/' + ACME + '?view=review');
	const open = page.getByRole('button', { name: 'Review 2 drafts' });
	await open.click({ timeout: 8000 });
	await expect(page.getByText('Signed pilot', { exact: false }).first()).toBeVisible();
	await expect(page.getByRole('combobox').first()).toHaveValue('Skip');
	await expect(page.getByRole('button', { name: 'Apply decisions' })).toBeDisabled();
	await page.getByRole('button', { name: 'Cancel', exact: true }).click();
	await open.click();
	await page.getByRole('combobox').nth(0).selectOption('Save');
	// A real edit between the prompt and the response must invalidate the form.
	await call('write_page', { path: 'wiki/harvest-edit.md', content: 'Concurrent change' });
	await page.getByRole('button', { name: 'Apply decisions' }).click();
	await expect(page.getByText(/proposals or brain changed/)).toBeVisible();
	await open.click();
	await expect(page.getByRole('combobox').first()).toHaveValue('Skip');
	await page.getByRole('combobox').nth(0).selectOption('Save');
	await page.getByRole('combobox').nth(1).selectOption('Exclude');
	await page.getByRole('button', { name: 'Apply decisions' }).click();
	await expect(page.getByRole('heading', { name: 'Pending harvests' })).toHaveCount(0);
	await expect.poll(() => call('validate', { focus: 'pending' })).toContain('No pending');
	const week = await call('validate', { focus: 'week', weekEnding: '2026-05-02' });
	expect(week).toContain('Signed pilot');
	expect(week).not.toContain('Private reply');
});
