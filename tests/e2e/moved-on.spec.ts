// An answer counts for the question it was given to, and for no other (ADR-024). A phone can be several
// seconds behind the room, or miss a reply, so each test here puts the host's next poll between a person's
// tap and the database. Every room is committed, because the dev server reads it, and deleted in afterAll.
import { expect, test, type Browser, type Page } from '@playwright/test';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { MESSAGES, missedMessage } from '../../src/lib/room-client.ts';
import { makeRun, type TestRun } from '../db-helpers.ts';
import { BASE } from './helpers.ts';

const PHONE = { viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SCREENS = 'screenshots/moved-on';
const FIRST = 'Which topic first?';
const SECOND = 'Which day suits you?';

let db: pg.Client;
const rooms: TestRun[] = [];
const suiteStart = new Date();

test.beforeAll(async () => {
	db = await connectAsOwner();
});

test.afterAll(async () => {
	for (const room of rooms) await db.query('delete from auth.users where id = $1', [room.userId]);
	await db.query(
		`delete from public.rate_limits
		 where key = any($1) or (key like 'ip:%' and window_start >= $2::timestamptz - interval '10 seconds')`,
		[rooms.map((room) => `run:${room.runId}`), suiteStart],
	);
	await db.end();
});

// A live room with two polls, the first one open.
async function twoPolls() {
	const room = await makeRun(db, { itemType: 'poll', settings: { prompt: FIRST, options: ['Agents', 'Prompts', 'Safety'] } });
	rooms.push(room);
	const { rows } = await db.query(
		`insert into public.deck_items (deck_id, position, type, settings) values ($1, 1, 'poll', $2) returning id`,
		[room.deckId, { prompt: SECOND, options: ['Monday', 'Tuesday', 'Friday'] }],
	);
	return { ...room, secondItemId: rows[0].id as string };
}

async function hostMovesOn(room: TestRun, itemState = 'open') {
	await db.query('update public.runs set current_position = 1, item_state = $2, version = version + 1 where id = $1', [room.runId, itemState]);
}

async function votes(itemId: string) {
	const { rows } = await db.query('select key, count from public.tallies where item_id = $1 order by key', [itemId]);
	return rows.map(({ key, count }) => [key, count]);
}

async function openPhone(browser: Browser, code: string): Promise<Page> {
	const page = await (await browser.newContext({ ...PHONE, baseURL: BASE })).newPage();
	await page.goto(`/j/${code}`);
	return page;
}

const heading = (page: Page, name: string) => page.getByRole('heading', { name });
const voteReply = (page: Page) => page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/answer'));

// The phone goes on being told the room is where it was, as an old saved copy of the room does.
async function holdRoom(page: Page, code: string) {
	const url = `**/api/r/${code}/state`;
	const old = await (await page.request.get(`/api/r/${code}/state`)).text();
	await page.route(url, (route) => route.fulfill({ contentType: 'application/json', body: old }));
	return () => page.unroute(url);
}

test('a vote from a phone that is behind is not counted in the next poll, and the person is told', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await expect(heading(page, FIRST)).toBeVisible();
	const release = await holdRoom(page, room.code);
	await hostMovesOn(room);

	await page.getByLabel('Prompts').check();
	const replied = voteReply(page);
	await page.getByRole('button', { name: 'Vote' }).click();
	await replied;
	expect(await votes(room.secondItemId), 'votes counted in the poll this person never saw').toEqual([]);
	expect(await votes(room.itemId)).toEqual([]);

	const told = page.getByRole('alert').filter({ hasText: missedMessage('moved', true) });
	await expect(told).toBeVisible();
	await page.screenshot({ path: `${SCREENS}/1-told-while-behind.png` });

	// Still told once the phone catches up, and the new poll is a fresh start.
	await release();
	await expect(heading(page, SECOND)).toBeVisible({ timeout: 10_000 });
	await expect(told).toBeVisible();
	await page.screenshot({ path: `${SCREENS}/2-told-on-the-next-poll.png` });
	await page.getByLabel('Friday').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await expect(page.getByText('You voted: Friday.')).toBeVisible();
	await expect(told, 'gone once the person answers again').toHaveCount(0);
	expect(await votes(room.secondItemId)).toEqual([['Friday', 1]]);
});

test('the person is told on the waiting screen too, when the next question is not open yet', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await expect(heading(page, FIRST)).toBeVisible();
	const release = await holdRoom(page, room.code);
	await hostMovesOn(room, 'closed');
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await release();
	await expect(heading(page, 'Waiting for the next question')).toBeVisible({ timeout: 10_000 });
	await expect(page.getByRole('alert').filter({ hasText: missedMessage('moved', true) })).toBeVisible();
	await page.screenshot({ path: `${SCREENS}/3-told-while-waiting.png` });
});

test('the phone does not claim a vote was not counted when an earlier try went unanswered', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await expect(heading(page, FIRST)).toBeVisible();
	await holdRoom(page, room.code);
	// The first try gets no answer, so the phone can't know whether it was stored; the second is refused.
	let tries = 0;
	await page.route(`**/api/r/${room.code}/answer`, async (route) => {
		if (route.request().method() !== 'POST' || tries++ > 0) return route.continue();
		await hostMovesOn(room);
		return route.abort('connectionreset');
	});
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await expect(page.getByRole('alert').filter({ hasText: missedMessage('moved', false) })).toBeVisible({ timeout: 10_000 });
	expect(tries).toBe(2);
});

test('after a lost reply, the same option on the next poll is a new vote and is stored', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	// The server stores the vote; no reply ever reaches the phone.
	const url = `**/api/r/${room.code}/answer`;
	await page.route(url, async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		await route.fetch();
		return route.abort('connectionreset');
	});
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await expect(page.getByText(MESSAGES.network)).toBeVisible({ timeout: 15_000 });
	expect(await votes(room.itemId)).toEqual([['Prompts', 1]]);
	await page.unroute(url);

	await hostMovesOn(room);
	await expect(heading(page, SECOND)).toBeVisible({ timeout: 10_000 });
	await expect(page.getByRole('alert').filter({ hasText: missedMessage('moved', false) }), 'the kept answer has no form any more').toBeVisible();
	await page.getByLabel('Tuesday').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await expect(page.getByText('You voted: Tuesday.')).toBeVisible();
	expect(await votes(room.secondItemId), 'the phone says it voted, so the vote is stored').toEqual([['Tuesday', 1]]);
	expect(await votes(room.itemId), 'and the first vote still counts once').toEqual([['Prompts', 1]]);
});

test('an option picked but not sent is not already picked on the next poll', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await page.getByLabel('Prompts').check();
	await hostMovesOn(room);
	await expect(heading(page, SECOND)).toBeVisible({ timeout: 10_000 });
	await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Vote' })).toBeDisabled();
});

test('a vote accepted as the host moves on is remembered for its own poll, not the next one', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	// The vote is stored at once, but its reply reaches the phone after the next poll does.
	let deliverReply = () => {};
	const nextPollShown = new Promise<void>((resolve) => (deliverReply = resolve));
	let stored = () => {};
	const voteStored = new Promise<void>((resolve) => (stored = resolve));
	await page.route(`**/api/r/${room.code}/answer`, async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		const response = await route.fetch();
		stored();
		await nextPollShown;
		return route.fulfill({ response });
	});
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await voteStored;
	await hostMovesOn(room);
	await expect(heading(page, SECOND)).toBeVisible({ timeout: 10_000 });
	const replied = voteReply(page);
	deliverReply();
	await replied;
	await page.waitForTimeout(300);
	await expect(page.getByRole('radio', { name: 'Monday' }), 'this person can still vote in the second poll').toBeVisible();
	await expect(page.getByText(/You voted/)).toHaveCount(0);
});

// Close, Show results and End take the form away, and the refusal must not go with it. The wording is written
// out here, not imported, because it is what the person reads.
async function hostDoes(room: TestRun, ...actions: string[]) {
	for (const action of actions) {
		const { rows } = await db.query('select public.host_action($1, $2, $3) as r', [room.userId, room.code, action]);
		expect(rows[0].r.status, action).toBe('ok');
	}
}

const ACTIVITIES: { type: string; settings: object; answer: (page: Page) => Promise<void>; told: string }[] = [
	{
		type: 'poll',
		settings: { prompt: FIRST, options: ['Agents', 'Prompts', 'Safety'] },
		answer: async (page) => {
			await page.getByLabel('Prompts').check();
			await page.getByRole('button', { name: 'Vote' }).click();
		},
		told: "Answers closed before yours arrived, so it wasn't counted.",
	},
	{
		type: 'word_cloud',
		settings: { prompt: FIRST },
		answer: async (page) => {
			await page.getByRole('textbox', { name: 'Your answer' }).fill('robots');
			await page.getByRole('button', { name: 'Send' }).click();
		},
		told: "Answers closed before yours arrived, so it wasn't counted.",
	},
	{
		type: 'qna',
		settings: { prompt: FIRST },
		answer: async (page) => {
			await page.getByLabel('Your question (anonymous)').fill('Is it safe?');
			await page.getByRole('button', { name: 'Ask' }).click();
		},
		told: "Questions closed before yours arrived, so it wasn't added.",
	},
	{
		type: 'feedback',
		settings: { prompt: FIRST, questions: ['The talk', 'The room', 'The pace'].map((text) => ({ text, scale: 'stars' })) },
		answer: async (page) => {
			for (const question of await page.getByRole('group').all()) await question.getByRole('radio').nth(3).check({ force: true });
			await page.getByRole('button', { name: 'Send' }).click();
		},
		told: "Answers closed before yours arrived, so it wasn't counted.",
	},
];

async function oneActivity({ type, settings }: { type: string; settings: object }) {
	const room = await makeRun(db, { itemType: type, settings });
	rooms.push(room);
	await db.query(`insert into public.deck_items (deck_id, position, type, settings) values ($1, 1, 'poll', $2)`, [room.deckId, { prompt: SECOND, options: ['Monday', 'Friday'] }]);
	return room;
}

const stored = async (room: TestRun) => Number((await db.query('select count(*) from public.responses where run_id = $1', [room.runId])).rows[0].count);

for (const activity of ACTIVITIES) {
	test(`${activity.type}: an answer refused because the host closed it is said above the page, and stays`, async ({ browser }) => {
		for (const [pressed, actions, next] of [
			['Close', ['close'], 'Waiting for the next question'],
			['Show results', ['close', 'reveal'], 'Waiting for the next question'],
			['End', ['end'], "That's a wrap"],
		] as const) {
			const room = await oneActivity(activity);
			const page = await openPhone(browser, room.code);
			await expect(heading(page, FIRST)).toBeVisible();
			const release = await holdRoom(page, room.code);
			await hostDoes(room, ...actions);
			await activity.answer(page);
			const told = page.getByRole('alert').filter({ hasText: activity.told });
			await expect(told, `${pressed}: said at once`).toBeInViewport();
			await release();
			await expect(heading(page, next), pressed).toBeVisible({ timeout: 10_000 });
			await expect(told, `${pressed}: still said once the form has gone`).toBeInViewport();
			expect(await stored(room), pressed).toBe(0);
			await page.screenshot({ path: `${SCREENS}/closed-${activity.type}-${pressed.toLowerCase().replace(' ', '-')}.png` });
			if (pressed === 'Close') {
				// The next question doesn't wipe it either: it goes when the person answers, or at the one after.
				await hostMovesOn(room);
				await expect(heading(page, SECOND)).toBeVisible({ timeout: 10_000 });
				await expect(told).toBeVisible();
			}
			await page.context().close();
		}
	});
}

test('an answer refused because the room is paused is said above the page, and can be sent after', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await expect(heading(page, FIRST)).toBeVisible();
	const release = await holdRoom(page, room.code);
	await hostDoes(room, 'freeze');
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await release();
	await expect(heading(page, 'Answers are paused')).toBeVisible({ timeout: 10_000 });
	const told = page.getByRole('alert').filter({ hasText: "Answers were paused when yours arrived, so it wasn't counted. Send it again when they open." });
	await expect(told).toBeVisible();
	await page.screenshot({ path: `${SCREENS}/paused.png` });
	await hostDoes(room, 'unfreeze');
	await page.getByRole('button', { name: 'Vote' }).click({ timeout: 10_000 });
	await expect(page.getByText('You voted: Prompts.')).toBeVisible();
	await expect(told).toHaveCount(0);
	expect(await votes(room.itemId)).toEqual([['Prompts', 1]]);
});

test('closed after an earlier try went unanswered: the phone says only that it may not have been counted', async ({ browser }) => {
	const room = await twoPolls();
	const page = await openPhone(browser, room.code);
	await expect(heading(page, FIRST)).toBeVisible();
	await holdRoom(page, room.code);
	let tries = 0;
	await page.route(`**/api/r/${room.code}/answer`, async (route) => {
		if (route.request().method() !== 'POST' || tries++ > 0) return route.continue();
		await hostDoes(room, 'reveal');
		return route.abort('connectionreset');
	});
	await page.getByLabel('Prompts').check();
	await page.getByRole('button', { name: 'Vote' }).click();
	await expect(page.getByRole('alert').filter({ hasText: 'Answers closed before yours was confirmed, so it may not have been counted.' })).toBeVisible({ timeout: 10_000 });
	expect(tries).toBe(2);
});

for (const [action, next] of [['close', 'Waiting for the next question'], ['end', "That's a wrap"]] as const) {
	test(`an answer that never got a reply is still mentioned when the form goes (${action})`, async ({ browser }) => {
		const room = await twoPolls();
		const page = await openPhone(browser, room.code);
		await page.route(`**/api/r/${room.code}/answer`, (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
		await page.getByLabel('Prompts').check();
		await page.getByRole('button', { name: 'Vote' }).click();
		await expect(page.getByText(MESSAGES.network)).toBeVisible({ timeout: 15_000 });
		await hostDoes(room, action);
		await expect(heading(page, next)).toBeVisible({ timeout: 10_000 });
		await expect(page.getByRole('alert').filter({ hasText: 'Answers closed before yours was confirmed, so it may not have been counted.' })).toBeVisible();
	});
}
