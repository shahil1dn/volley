// The projector's slides (ADR-019, SlideFrame.svelte) in a real browser. Each click of a reveal is its own
// page, so moving on loads a new page: it must not replace the one on screen until it has loaded, fonts
// included, or the room sees it for a moment with no text (rehearsal, 6 Dec). Going back shows a slide at
// rest, and the state check every second must not load the page again, or its motion replays. A page that
// never finishes loading is shown anyway after a few seconds.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { addHost, BASE, signIn } from './helpers.ts';

const admin = createClient(process.env.SUPABASE_URL ?? '', process.env.SUPABASE_SECRET_KEY ?? '', {
	auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;
const hostEmail = `volley-e2e-slide-frame-${randomUUID()}@example.com`;
const suiteStart = new Date();
let db: pg.Client;
let host: Page;
const AT_REST = 'animation-duration:0s!important';

test.beforeAll(async ({ browser }) => {
	db = await connectAsOwner();
	host = await (await browser.newContext({ baseURL: BASE })).newPage();
	await signIn(host, hostEmail, addHost(hostEmail).password);
	await host.waitForURL('**/decks');
});

test.afterAll(async () => {
	const { rows } = await db.query('select id from auth.users where email = $1', [hostEmail]);
	for (const { id } of rows) await admin.deleteUser(id);
	await db.query(
		`delete from public.rate_limits
		 where (key like 'signin-%' or key like 'ip:%' or key like 'run:%') and window_start >= $1::timestamptz - interval '15 minutes'`,
		[suiteStart],
	);
	await db.end();
});

// A slide whose text is in a brand font, so its page isn't ready until the font has arrived.
const slide = (text: string) => ({
	type: 'slide',
	prompt: text,
	html: `<style>@font-face{font-family:Brand;src:url('/fonts/brand.woff2') format('woff2')}p{font:64px Brand}</style><section><p>${text}</p></section>`,
});
const onScreen = (projector: Page) => projector.locator('iframe.slide-frame:not(.slide-frame--incoming)');

const note = (projector: Page) => projector.getByRole('status').filter({ hasText: "Can't load this slide" });

// A started room of slides, and its big screen open on the first one. `beforeLoad` sets up the screen's
// network before it opens.
async function startRoom(browser: Browser, texts: string[], beforeLoad = async (_projector: Page) => {}) {
	const made = await host.request.post('/api/host/sessions', { data: { items: texts.map(slide) } });
	expect(made.status()).toBe(200);
	const code: string = (await made.json()).code;
	const act = async (action: string) => expect((await host.request.post(`/api/r/${code}/host`, { data: { action } })).status(), action).toBe(200);
	await act('start');
	const projector = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
	await beforeLoad(projector);
	await projector.goto(`${BASE}/run/${code}`);
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', new RegExp(texts[0]));
	return { act, projector };
}

test('the next slide replaces the one on screen only once it has loaded; going back shows it at rest, and it stays loaded', async ({ browser }) => {
	const { act, projector } = await startRoom(browser, ['Step one', 'Step two']);

	// The font is held back: the old slide stays up while the new one waits for it.
	let releaseFont = () => {};
	const fontHeld = new Promise<void>((resolve) => (releaseFont = resolve));
	await projector.route('**/fonts/brand.woff2', async (route) => {
		await fontHeld;
		await route.continue();
	});
	await act('next');
	await expect(projector.locator('iframe.slide-frame--incoming'), 'the next page is loading underneath').toHaveAttribute('srcdoc', /Step two/);
	// A slide's page is untrusted: both frames, the one on screen and the one loading, have every permission taken away.
	await expect(projector.locator('iframe.slide-frame')).toHaveCount(2);
	for (const frame of await projector.locator('iframe.slide-frame').all()) await expect(frame).toHaveAttribute('sandbox', '');
	const loading = await projector.locator('iframe.slide-frame--incoming').elementHandle();
	await projector.waitForTimeout(1500);
	await expect(onScreen(projector), 'still the old slide while the font is on its way').toHaveAttribute('srcdoc', /Step one/);
	expect(await loading!.evaluate((frame) => frame.isConnected), 'the state check left the loading page to finish, not started it again').toBe(true);
	// A font that never arrives (a stalled request on the room's network) doesn't hold the old slide up for
	// good: after the few seconds the browser itself waits before drawing a fallback font, the new one shows.
	await expect(onScreen(projector), 'shown without the font').toHaveAttribute('srcdoc', /Step two/, { timeout: 4000 });
	releaseFont();
	await expect(projector.locator('iframe.slide-frame')).toHaveCount(1);
	await projector.unroute('**/fonts/brand.woff2');
	await expect(onScreen(projector), 'going forward plays its motion').not.toHaveAttribute('srcdoc', new RegExp(AT_REST));

	await act('back');
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', /Step one/);
	await expect(onScreen(projector), 'going back shows it at rest').toHaveAttribute('srcdoc', new RegExp(AT_REST));
	const shown = await onScreen(projector).elementHandle();
	// Three of the screen's state checks later, the same page is still up: not loaded again.
	await projector.waitForTimeout(3200);
	expect(await shown!.evaluate((frame) => frame.isConnected && !frame.classList.contains('slide-frame--incoming'))).toBe(true);
	await expect(projector.locator('iframe.slide-frame')).toHaveCount(1);
});

// Vercel keeps several saved copies of the room's state and can hand out one from before the host's press, again
// and again. Here the worst of that: whatever address is asked for, its first reply is saved and served for ever.
async function serveOldCopies(page: Page) {
	const copies = new Map<string, string>();
	await page.route('**/api/r/*/state*', async (route) => {
		const address = route.request().url();
		if (!copies.has(address)) copies.set(address, await (await route.fetch()).text());
		await route.fulfill({ contentType: 'application/json', body: copies.get(address) });
	});
}

test('the projector moves on at its next check, however old the saved copies of the room are', async ({ browser }) => {
	const { act, projector } = await startRoom(browser, ['Step one', 'Step two'], serveOldCopies);
	await projector.waitForTimeout(2500); // the first slide has been saved by now
	await act('next');
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', /Step two/, { timeout: 3000 });
});

test('every phone asks for the room at the one shared address, so saved copies answer most of them', async ({ browser }) => {
	const { projector } = await startRoom(browser, ['Step one']);
	const phone = await (await browser.newContext({ viewport: { width: 375, height: 812 } })).newPage();
	const asked: string[] = [];
	phone.on('request', (request) => /\/api\/r\/\w+\/state/.test(request.url()) && asked.push(request.url()));
	await phone.goto(projector.url().replace('/run/', '/j/'));
	await expect.poll(() => asked.length, { timeout: 10_000 }).toBeGreaterThan(2);
	expect([...new Set(asked)]).toEqual([projector.url().replace('/run/', '/api/r/') + '/state']);
});

test("a slide that can't be loaded leaves no note behind once the screen goes back to one that can", async ({ browser }) => {
	const { act, projector } = await startRoom(browser, ['Step one', 'Step two'], async (projector) => {
		await projector.route('**/api/r/*/slide/1', (route) => route.fulfill({ status: 500, body: '{}' }));
	});
	await act('next');
	await expect(note(projector), 'every try at the second slide failed').toBeVisible({ timeout: 10_000 });
	await act('back');
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', /Step one/);
	await expect(note(projector), 'the first slide is up and fine').toBeHidden({ timeout: 3000 });
});

test('a slide is fetched once, even when the one before it takes its place while it is on its way', async ({ browser }) => {
	const { act, projector } = await startRoom(browser, ['Step one', 'Step two', 'Step three']);
	// The second slide's font and the third slide's fetch are both held, so the second slide takes its place
	// on screen while the third is still on its way.
	let releaseFont = () => {};
	const fontHeld = new Promise<void>((resolve) => (releaseFont = resolve));
	await projector.route('**/fonts/brand.woff2', async (route) => {
		await fontHeld;
		await route.continue();
	});
	let releaseThird = () => {};
	const thirdHeld = new Promise<void>((resolve) => (releaseThird = resolve));
	let thirdAsked = 0;
	await projector.route('**/api/r/*/slide/2', async (route) => {
		thirdAsked++;
		await thirdHeld;
		await route.continue();
	});

	await act('next');
	await expect(projector.locator('iframe.slide-frame--incoming')).toHaveAttribute('srcdoc', /Step two/);
	await act('next');
	await expect.poll(() => thirdAsked, { message: 'the third slide was asked for' }).toBe(1);
	releaseFont();
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', /Step two/);
	// Two of the screen's state checks with the third slide still on its way.
	await projector.waitForTimeout(2200);
	releaseThird();
	await expect(onScreen(projector)).toHaveAttribute('srcdoc', /Step three/);
	await projector.waitForTimeout(1200);
	expect(thirdAsked, 'the third slide was asked for once').toBe(1);
	await expect(projector.locator('iframe.slide-frame')).toHaveCount(1);
});
