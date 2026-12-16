// The control page's layout (status, grouped controls, a separate End session),
// the one disabled look, and the upvote's tick on a phone. Real host account;
// its rooms go with it in afterAll.
import { randomUUID } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { addHost, BASE, signIn, startSession, statusValue, themeColour } from './helpers.ts';

const admin = createClient(process.env.SUPABASE_URL ?? '', process.env.SUPABASE_SECRET_KEY ?? '', {
	auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;

let db: pg.Client;
const hostEmail = `volley-e2e-control-${randomUUID()}@example.com`;
let hostPassword = '';
const suiteStart = new Date();

test.beforeAll(async () => {
	db = await connectAsOwner();
	hostPassword = addHost(hostEmail).password;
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

async function startAsHost(page: Page, activities: Parameters<typeof startSession>[1]) {
	await signIn(page, hostEmail, hostPassword);
	await page.waitForURL('**/decks');
	return startSession(page, activities);
}

const paint = (page: Page, name: string) =>
	page.getByRole('button', { name, exact: true }).evaluate((el) => {
		const style = getComputedStyle(el);
		return { colour: style.color, fill: style.backgroundColor, opacity: style.opacity };
	});

test('the status is labelled, the controls are grouped, and End session stands apart in red', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 800 } });
	const control = await laptop.newPage();
	await startAsHost(control, [{ type: 'Word cloud', question: 'One word for AI?' }, { type: 'Q&A', question: 'Ask us anything' }]);

	await expect(statusValue(control, 'Session')).toHaveText('Not started');
	await expect(statusValue(control, 'Answers')).toHaveText('Closed');
	await expect(statusValue(control, 'Step')).toHaveText('1 of 2');

	// The main action (Open answers here) lives in the pinned bar with the status, not in a group below.
	const main = control.getByRole('group', { name: 'Status and main action', exact: true });
	await expect(control.getByRole('group', { name: 'Answers', exact: true }), 'only Q&A has an Answers group').toHaveCount(0);
	const activity = control.getByRole('group', { name: 'Step', exact: true });
	const input = control.getByRole('group', { name: 'Input', exact: true });
	await expect(main.getByRole('button')).toHaveText(['Open answers']);
	await expect(activity.getByRole('button')).toHaveText(['Previous', 'Next']);
	await expect(input.getByRole('button')).toHaveText(['Freeze input']);

	// End session is in none of the groups, sits below all of them, and is the only red control.
	const end = control.getByRole('button', { name: 'End session' });
	await expect(control.getByRole('group').getByRole('button', { name: 'End session' })).toHaveCount(0);
	const endTop = (await end.boundingBox())!.y;
	for (const group of [activity, input]) {
		const box = (await group.boundingBox())!;
		expect(endTop, 'below every group').toBeGreaterThanOrEqual(box.y + box.height);
	}
	const error = await themeColour(control, 'error');
	expect((await paint(control, 'End session')).colour).toBe(error);
	for (const name of ['Open answers', 'Previous', 'Next', 'Freeze input']) {
		expect((await paint(control, name)).colour, `${name} is not styled as destructive`).not.toBe(error);
	}

	// The one filled button is the next step on the answers: Open, then Close.
	const accent = await themeColour(control, 'accent');
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Live');
	await expect(statusValue(control, 'Answers')).toHaveText('Open');
	for (const name of ['Close answers', 'Previous', 'Next', 'Freeze input', 'End session']) {
		const { fill } = await paint(control, name);
		expect(fill === accent, `${name} filled with the accent`).toBe(name === 'Close answers');
	}
	await control.getByRole('button', { name: 'Freeze input' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Frozen');
	await expect(statusValue(control, 'Answers'), 'freezing leaves the answers as they were').toHaveText('Open');

	// Disabled is one look: Previous (on the first activity) and, after the end, everything.
	const muted = await themeColour(control, 'muted');
	const surface = await themeColour(control, 'surface');
	expect(await paint(control, 'Previous')).toEqual({ colour: muted, fill: surface, opacity: '1' });
	control.once('dialog', (dialog) => dialog.accept());
	await end.click();
	await expect(statusValue(control, 'Session')).toHaveText('Ended');
	await expect(statusValue(control, 'Answers')).toHaveText('Closed');
	for (const name of ['End session', 'Close answers', 'Open answers']) {
		if ((await control.getByRole('button', { name, exact: true }).count()) === 0) continue;
		expect(await paint(control, name), `${name}, disabled`).toEqual({ colour: muted, fill: surface, opacity: '1' });
	}
});

test('an upvote shows a tick as well as the fill, and loses both when undone', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 800 } });
	const control = await laptop.newPage();
	const code = await startAsHost(control, [{ type: 'Q&A', question: 'Ask us anything' }]);
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Answers')).toHaveText('Open');

	const phone = await (await browser.newContext({ baseURL: BASE, viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true })).newPage();
	await phone.goto(`/j/${code}`);
	await phone.getByLabel('Your question (anonymous)').fill('Is AI safe?');
	await phone.getByRole('button', { name: 'Ask' }).click();
	const upvote = phone.getByRole('button', { name: 'Upvote “Is AI safe?”' });
	await upvote.click({ timeout: 10_000 });
	await expect(upvote).toHaveAttribute('aria-pressed', 'true');
	await expect(upvote.locator('svg.btn__tick'), 'a tick, not only a colour').toBeVisible();
	await upvote.click();
	await expect(upvote).toHaveAttribute('aria-pressed', 'false');
	await expect(upvote.locator('svg.btn__tick')).toHaveCount(0);
});

// The phone remote on a talk (ADR-019): on a slide, moving on is the only thing to do, so there is one
// Previous and one Next, pinned at the top. Every other item keeps its Step bar as before.
test('on a slide the phone has one Previous and one Next, pinned at the top', async ({ browser }) => {
	const phoneContext = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 } });
	const control = await phoneContext.newPage();
	await signIn(control, hostEmail, hostPassword);
	await control.waitForURL('**/decks');
	const slide = (prompt: string) => ({ type: 'slide', prompt, html: `<p>${prompt}</p>` });
	const made = await control.request.post('/api/host/sessions', {
		data: { items: [slide('Cover'), slide('Point'), { type: 'word_cloud', prompt: 'One word for AI?' }, slide('Close')] },
	});
	expect(made.status()).toBe(200);
	await control.goto(`/run/${(await made.json()).code}/control`);
	const main = control.getByRole('group', { name: 'Status and main action', exact: true });
	await main.getByRole('button', { name: 'Start session' }).click();
	const previous = main.getByRole('button', { name: 'Previous', exact: true });
	const next = main.getByRole('button', { name: 'Next', exact: true });

	const onePair = async (step: string) => {
		await expect(statusValue(control, 'Step')).toHaveText(step);
		await expect(main.getByRole('button')).toHaveText(['Previous', 'Next']);
		await expect(control.getByRole('button', { name: 'Next', exact: true }), `one Next on slide ${step}`).toHaveCount(1);
		await expect(control.getByRole('button', { name: 'Previous', exact: true })).toHaveCount(1);
	};

	await onePair('1 of 4');
	await expect(previous, 'nothing before the first step').toBeDisabled();
	await next.click();
	await onePair('2 of 4');
	await previous.click();
	await expect(statusValue(control, 'Step'), 'Previous goes back a step').toHaveText('1 of 4');
	await next.click();
	await expect(statusValue(control, 'Step')).toHaveText('2 of 4');
	await next.click();

	await expect(statusValue(control, 'Step')).toHaveText('3 of 4');
	await expect(main.getByRole('button'), 'a word cloud keeps its own main action').toHaveText(['Open answers']);
	const stepBar = control.getByRole('group', { name: 'Step', exact: true });
	await expect(stepBar.getByRole('button')).toHaveText(['Previous', 'Next']);
	await stepBar.getByRole('button', { name: 'Next', exact: true }).click();

	await expect(statusValue(control, 'Step')).toHaveText('4 of 4');
	await expect(next, 'nothing after the last step').toBeDisabled();
	await expect(previous).toBeEnabled();
});

// Two devices on one session, or a press whose reply was lost, must never skip a step (ADR-024).
async function startedSlides(page: Page) {
	await signIn(page, hostEmail, hostPassword);
	await page.waitForURL('**/decks');
	const slide = (prompt: string) => ({ type: 'slide', prompt, html: `<p>${prompt}</p>` });
	const made = await page.request.post('/api/host/sessions', { data: { items: ['One', 'Two', 'Three', 'Four'].map(slide) } });
	const code: string = (await made.json()).code;
	expect((await page.request.post(`/api/r/${code}/host`, { data: { action: 'start' } })).status()).toBe(200);
	await page.goto(`/run/${code}/control`);
	await expect(statusValue(page, 'Step')).toHaveText('1 of 4');
	return code;
}

const stepOf = async (code: string) => (await db.query('select current_position + 1 as step from public.runs where code = $1', [code])).rows[0].step;

test('Next on a second device that is a step behind moves nothing, and says so', async ({ browser }) => {
	const devices = await browser.newContext({ baseURL: BASE, viewport: { width: 375, height: 812 } });
	const first = await devices.newPage();
	const code = await startedSlides(first);
	const second = await devices.newPage();
	await second.goto(first.url());
	await expect(statusValue(second, 'Step')).toHaveText('1 of 4');
	// The second device hasn't refreshed yet: it goes on being told the session is on step 1.
	const old = await (await second.request.get(`/api/r/${code}/host`)).text();
	await second.route('**/api/r/*/host', (route) => (route.request().method() === 'GET' ? route.fulfill({ contentType: 'application/json', body: old }) : route.continue()));

	await first.getByRole('button', { name: 'Next', exact: true }).click();
	await expect(statusValue(first, 'Step')).toHaveText('2 of 4');
	const replied = second.waitForResponse((response) => response.request().method() === 'POST');
	await second.getByRole('button', { name: 'Next', exact: true }).click();
	await replied;
	expect(await stepOf(code), 'the slide after the one both devices pressed Next on').toBe(2);
	await second.unroute('**/api/r/*/host');
	await expect(statusValue(second, 'Step')).toHaveText('2 of 4', { timeout: 5000 });
	await expect(second.getByText('The projector had already moved.')).toBeVisible();
	await second.screenshot({ path: 'screenshots/moved-on/4-control-already-moved.png', fullPage: true });
	await second.getByRole('button', { name: 'Next', exact: true }).click();
	await expect(statusValue(second, 'Step')).toHaveText('3 of 4');
});

test('a Next that worked but whose reply was lost does not ask the host to press it again', async ({ browser }) => {
	const control = await (await browser.newContext({ baseURL: BASE, viewport: { width: 375, height: 812 } })).newPage();
	const code = await startedSlides(control);
	await control.route('**/api/r/*/host', async (route) => {
		if (route.request().method() === 'GET') return route.continue();
		await route.fetch();
		return route.abort('connectionreset');
	});
	await control.getByRole('button', { name: 'Next', exact: true }).click();
	await expect(statusValue(control, 'Step')).toHaveText('2 of 4');
	await expect(control.getByRole('button', { name: 'Next', exact: true })).toBeEnabled();
	await expect(control.getByText('No connection. Try again.'), 'trying again would skip a slide').toHaveCount(0);
	expect(await stepOf(code)).toBe(2);
});

// What Next or Previous did is said beside the button, and the pinned bar doesn't move to make room (ADR-024).
const bar = (page: Page) => page.getByRole('group', { name: 'Status and main action', exact: true });
const stepBar = (page: Page) => page.getByRole('group', { name: 'Step', exact: true });
const ALREADY = 'The projector had already moved.';

// Where the pinned bar and its buttons are, to the pixel, so any shift shows.
async function barPlaces(page: Page) {
	const boxes = [await bar(page).boundingBox(), ...(await Promise.all((await bar(page).getByRole('button').all()).map((button) => button.boundingBox())))];
	return boxes.map((box) => [Math.round(box!.y), Math.round(box!.height)]);
}

// One sign-in for all of these: an account gets 10 in 15 minutes.
let hostCookies: Awaited<ReturnType<BrowserContext['cookies']>> = [];
async function sessionAt(page: Page, items: object[], at: number) {
	if (hostCookies.length === 0) {
		await signIn(page, hostEmail, hostPassword);
		await page.waitForURL('**/decks');
		hostCookies = await page.context().cookies();
	}
	await page.context().addCookies(hostCookies);
	const made = await page.request.post('/api/host/sessions', { data: { items } });
	expect(made.status()).toBe(200);
	const code: string = (await made.json()).code;
	await db.query(`update public.runs set status = 'live', current_position = $2 where code = $1`, [code, at]);
	await page.goto(`/run/${code}/control`);
	await expect(statusValue(page, 'Step')).toHaveText(`${at + 1} of ${items.length}`);
	return code;
}

// Presses a button on a page that still shows the step before, as a second device does.
async function pressOneBehind(page: Page, code: string, press: () => Promise<void>) {
	const old = await (await page.request.get(`/api/r/${code}/host`)).text();
	await page.route('**/api/r/*/host', (route) => (route.request().method() === 'GET' ? route.fulfill({ contentType: 'application/json', body: old }) : route.continue()));
	await db.query('update public.runs set current_position = current_position + 1, version = version + 1 where code = $1', [code]);
	const replied = page.waitForResponse((response) => response.request().method() === 'POST');
	await press();
	await replied;
	await page.unroute('**/api/r/*/host');
}

const slides = (count: number) => Array.from({ length: count }, (_, n) => ({ type: 'slide', prompt: `Slide ${n + 1}`, html: `<p>${n + 1}</p>`, notes: 'What to say here.' }));

for (const [width, height] of [[360, 740], [390, 844], [700, 900], [1440, 900]] as const) {
	test(`on a slide, "already moved" is in the pinned bar and nothing in the bar shifts (${width}px)`, async ({ browser }) => {
		const control = await (await browser.newContext({ baseURL: BASE, viewport: { width, height } })).newPage();
		// The longest step count a real talk has had.
		const code = await sessionAt(control, slides(86), 83);
		const before = await barPlaces(control);
		await pressOneBehind(control, code, () => bar(control).getByRole('button', { name: 'Next', exact: true }).click());
		await expect(statusValue(control, 'Step')).toHaveText('85 of 86', { timeout: 5000 });
		const said = bar(control).getByRole('alert');
		await expect(said).toHaveText(ALREADY);
		await expect(control.getByText(ALREADY), 'said once').toHaveCount(1);
		await control.screenshot({ path: `screenshots/moved-on/control-slide-${width}.png` });
		const after = await barPlaces(control);
		expect(after.slice(1), 'the buttons stay where they were').toEqual(before.slice(1));
		if (width !== 700) expect(after[0], 'the bar stays the same height').toEqual(before[0]);
		expect(await control.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'no sideways scroll').toBeLessThanOrEqual(0);
		// Still in view with the page scrolled, because the bar is.
		await control.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
		await expect(said).toBeInViewport();
	});

	test(`on other steps, "already moved" is beside Next in the Step group (${width}px)`, async ({ browser }) => {
		const control = await (await browser.newContext({ baseURL: BASE, viewport: { width, height } })).newPage();
		const clouds = ['One?', 'Two?', 'Three?'].map((prompt) => ({ type: 'word_cloud', prompt }));
		const code = await sessionAt(control, clouds, 0);
		const next = stepBar(control).getByRole('button', { name: 'Next', exact: true });
		const [barBefore, nextBefore] = [await barPlaces(control), await next.boundingBox()];
		await pressOneBehind(control, code, () => next.click());
		await expect(statusValue(control, 'Step')).toHaveText('2 of 3', { timeout: 5000 });
		const said = stepBar(control).getByRole('alert');
		await expect(said).toHaveText(ALREADY);
		await expect(control.getByText(ALREADY), 'said once').toHaveCount(1);
		await expect(said).toBeInViewport();
		await control.screenshot({ path: `screenshots/moved-on/control-step-${width}.png` });
		expect(await barPlaces(control)).toEqual(barBefore);
		expect(await next.boundingBox(), 'Next stays under the finger').toEqual(nextBefore);
	});
}

test('the message follows the Next button when the step it lands on is another kind', async ({ browser }) => {
	const control = await (await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } })).newPage();
	const [one, two] = slides(2);
	const form = { type: 'feedback', prompt: 'How was it?', questions: [{ text: 'The talk', scale: 'stars' }] };
	// From a slide to a feedback form, whose bar is the fullest: said in the bar the host pressed, under its buttons.
	const code = await sessionAt(control, [one, form, two], 0);
	await pressOneBehind(control, code, () => bar(control).getByRole('button', { name: 'Next', exact: true }).click());
	await expect(statusValue(control, 'Step')).toHaveText('2 of 3', { timeout: 5000 });
	await expect(bar(control).getByRole('alert')).toHaveText(ALREADY);
	await control.screenshot({ path: 'screenshots/moved-on/control-onto-a-form.png' });
	const withMessage = await barPlaces(control);
	await bar(control).getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Answers')).toHaveText('Open');
	expect((await barPlaces(control)).slice(1), 'the buttons do not move when it goes').toEqual(withMessage.slice(1));
	// From the form to a slide, which has no Step group: the bar again.
	await pressOneBehind(control, code, () => stepBar(control).getByRole('button', { name: 'Next', exact: true }).click());
	await expect(statusValue(control, 'Step')).toHaveText('3 of 3', { timeout: 5000 });
	await expect(bar(control).getByRole('alert')).toHaveText(ALREADY);
});

test('a lost connection on Next is said beside it too, and a Q&A\'s Next question answers in the bar', async ({ browser }) => {
	for (const [width, height] of [[360, 740], [1440, 900]]) {
		const control = await (await browser.newContext({ baseURL: BASE, viewport: { width, height } })).newPage();
		await sessionAt(control, [...slides(1), { type: 'qna', prompt: 'Ask us anything' }], 0);
		const before = await barPlaces(control);
		await control.route('**/api/r/*/host', (route) => (route.request().method() === 'POST' ? route.abort() : route.continue()));
		await bar(control).getByRole('button', { name: 'Next', exact: true }).click();
		await expect(bar(control).getByRole('alert')).toHaveText('No connection. Try again.');
		expect(await barPlaces(control)).toEqual(before);
		await control.unroute('**/api/r/*/host');

		await bar(control).getByRole('button', { name: 'Next', exact: true }).click();
		await expect(statusValue(control, 'Step')).toHaveText('2 of 2');
		const onQna = await barPlaces(control);
		for (const [name, says] of [['Next question', 'No more questions are waiting.'], ['Previous question', 'That is the first question shown.']]) {
			await bar(control).getByRole('button', { name }).click();
			await expect(bar(control).getByRole('alert')).toHaveText(says);
			expect(await barPlaces(control), `${name} at ${width}px`).toEqual(onQna);
		}
		await control.screenshot({ path: `screenshots/moved-on/control-qna-${width}.png` });
	}
});
