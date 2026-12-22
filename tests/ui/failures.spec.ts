// A failed call must not look like an empty answer, and must not leave a control stuck.
// `__breakTools` (dev/harness.ts) breaks one tool: 'drop' gets no answer, any other text
// is what the server refuses with.
import { test, expect, type Page } from '@playwright/test';
import { appFrame, openApp } from './harness.ts';

type Broken = Record<string, string>;
const breakTools = (page: Page, broken: Broken) =>
	page.addInitScript((b) => {
		(window as unknown as { __breakTools: Broken }).__breakTools = b;
	}, broken);
const repair = (page: Page) =>
	page.evaluate(() => {
		(window as unknown as { __breakTools: Broken }).__breakTools = {};
	});

test('a page says when its links could not be checked, and Try again checks them', async ({
	page
}) => {
	await breakTools(page, { find_inbound_links: 'Record links are still indexing.' });
	const app = await openApp(page, '');
	await expect(app.getByText('Couldn’t check which pages link here.')).toBeVisible();
	await expect(app.getByText('Record links are still indexing.')).toBeVisible();
	await expect(app.getByText('No other page links here yet.')).toHaveCount(0);
	await repair(page);
	await app.getByRole('button', { name: 'Try again' }).click();
	await expect(app.getByText('Couldn’t check which pages link here.')).toHaveCount(0);
	await expect(app.getByRole('heading', { name: /Linked references/ })).toBeVisible();
});

test('an attachment is not called unused when the lookup got no answer', async ({ page }) => {
	await breakTools(page, { find_inbound_links: 'drop' });
	const app = await openApp(page, 'browse');
	await app.getByRole('button', { name: 'Expand all' }).click();
	await app.getByRole('button', { name: 'brief.pdf' }).first().click();
	await expect(app.getByText('Couldn’t check which pages link here.')).toBeVisible();
	await expect(app.getByText(/No page shows this file/)).toHaveCount(0);
});

test('an image that failed to load is not called missing', async ({ page }) => {
	await breakTools(page, { read_media: 'drop' });
	const app = await openApp(page, '');
	await expect(app.getByText(/Couldn’t load attachment:/).first()).toBeVisible();
	await expect(app.getByText(/Missing attachment:/)).toHaveCount(0);
});

// PERSONAL_ASSET_PATH in dev/seed.ts, which Playwright cannot import (it loads JSON).
const SKETCH = 'wiki/concepts/assets/vision-sketch.png';
test('an image the brain does not have is called missing', async ({ page }) => {
	await breakTools(page, { read_media: `No file at "${SKETCH}".` });
	const app = await openApp(page, '');
	await expect(app.getByText(`Missing attachment: ${SKETCH}`)).toBeVisible();
});

test('settings says when connected accounts could not be loaded', async ({ page }) => {
	await breakTools(page, { connected_accounts: 'drop' });
	await openApp(page, 'browse');
	const app = appFrame(page);
	await app
		.locator('aside[aria-label="Places"]')
		.getByRole('button', { name: 'More', exact: true })
		.click();
	await app.getByRole('button', { name: /Your settings/ }).click();
	await expect(app.getByText('Couldn’t load your connected accounts.')).toBeVisible();
	await repair(page);
	await app.getByRole('button', { name: 'Try again' }).click();
	await expect(app.getByText('Couldn’t load your connected accounts.')).toHaveCount(0);
});

test('an invite that got no answer says so and can be sent again', async ({ page }) => {
	await breakTools(page, { invite_member: 'drop' });
	const app = await openApp(page, 'members');
	await app
		.getByRole('button', { name: /invite/i })
		.first()
		.click();
	await app.getByRole('textbox').first().fill('new@example.com');
	const send = app.getByRole('button', { name: 'Send invite' });
	await send.click();
	await expect(app.getByText(/No answer from Isomorphic:.*connection lost/)).toBeVisible();
	await expect(send).toBeEnabled();
});
