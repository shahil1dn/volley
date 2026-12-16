// S7 / A8: a host runs a word cloud from the control view while phones answer
// and the projector follows. S8: the host downloads the results afterwards. Uses a real host account and committed rooms,
// all deleted in afterAll.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { makeRun, submit, type TestRun } from '../db-helpers.ts';
import { addHost, BASE, signIn, startSession, statusValue } from './helpers.ts';

const PHONE = { viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SCREENS = 'screenshots/s7';
const PROMPT = 'One word for AI?';
const admin = createClient(process.env.SUPABASE_URL ?? '', process.env.SUPABASE_SECRET_KEY ?? '', {
	auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;

// 40 base words of varied length, each in three forms: 120 distinct answers.
const BASE_WORDS = [
	'robots', 'ethics', 'python', 'data', 'bias', 'chatbots', 'automation', 'privacy', 'vision', 'agents',
	'creativity', 'jobs', 'safety', 'models', 'training', 'tokens', 'hype', 'future', 'research', 'startups',
	'art', 'music', 'code', 'health', 'climate', 'education', 'search', 'translation', 'speech', 'games',
	'maths', 'energy', 'chips', 'cloud', 'open source', 'regulation', 'trust', 'memory', 'reasoning', 'fun',
];
const WORDS_120 = BASE_WORDS.flatMap((word) => [word, `${word} tools`, `more ${word}`]);

let db: pg.Client;
const hostEmail = `volley-e2e-host-${randomUUID()}@example.com`;
let hostPassword = '';
const rooms: TestRun[] = [];
const suiteStart = new Date();

test.beforeAll(async () => {
	db = await connectAsOwner();
	hostPassword = addHost(hostEmail).password;
});

test.afterAll(async () => {
	const { rows } = await db.query('select id from auth.users where email = $1', [hostEmail]);
	for (const { id } of rows) await admin.deleteUser(id);
	for (const room of rooms) await db.query('delete from auth.users where id = $1', [room.userId]);
	// By time as well as by room: the A8 room is made by the host's own button,
	// so its id is never known here, and rate-limit rows outlive their room.
	await db.query(
		`delete from public.rate_limits
		 where key like 'signin-%' and window_start >= $1::timestamptz - interval '15 minutes'
		    or (key like 'ip:%' or key like 'run:%') and window_start >= $1::timestamptz - interval '10 seconds'`,
		[suiteStart],
	);
	await db.end();
});

async function newPhone(browser: Browser): Promise<Page> {
	return (await browser.newContext({ ...PHONE, baseURL: BASE })).newPage();
}

async function sendWord(page: Page, word: string) {
	await page.getByRole('textbox', { name: 'Your answer' }).fill(word);
	await page.getByRole('button', { name: 'Send' }).click();
	await expect(page.getByText(`Sent: ${word}.`)).toBeVisible();
}

test('A8: phones answer and the projector follows; hide, freeze and end reach every screen', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 720 } });
	const control = await laptop.newPage();
	await signIn(control, hostEmail, hostPassword);
	await control.waitForURL('**/decks');
	const code = await startSession(control, [{ type: 'Word cloud', question: PROMPT }]);
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Live');
	await expect(statusValue(control, 'Answers')).toHaveText('Open');

	const projector = await laptop.newPage();
	await projector.goto(`/run/${code}`);
	await expect(projector.getByRole('heading', { name: PROMPT })).toBeVisible();
	const cloud = projector.getByRole('list', { name: 'Word cloud' });

	const phones = await Promise.all([1, 2, 3].map(() => newPhone(browser)));
	const words = ['robots', 'ethics', 'python'];
	for (const [i, phone] of phones.entries()) {
		await phone.goto(`/j/${code}`);
		await sendWord(phone, words[i]);
	}
	// Within 3 seconds of the last answer, with no reload.
	for (const word of words) await expect(cloud.getByText(word, { exact: true })).toBeVisible({ timeout: 3000 });
	await expect(projector.getByText('3 answers')).toBeVisible({ timeout: 3000 });

	await control.getByRole('button', { name: 'Hide “robots”' }).click();
	await expect(cloud.getByText('robots', { exact: true })).toHaveCount(0, { timeout: 3000 });
	await expect(control.getByRole('button', { name: 'Unhide “robots”' })).toBeVisible();

	await control.getByRole('button', { name: 'Freeze input' }).click();
	// Phones poll every 3 seconds (SPEC 15).
	for (const phone of phones) await expect(phone.getByRole('heading', { name: 'Answers are paused' })).toBeVisible({ timeout: 5000 });
	await expect(projector.getByText('Answers paused')).toBeVisible({ timeout: 3000 });

	control.once('dialog', (dialog) => dialog.accept());
	await control.getByRole('button', { name: 'End session' }).click();
	for (const phone of phones) await expect(phone.getByRole('heading', { name: "That's a wrap" })).toBeVisible({ timeout: 5000 });
	await expect(projector.getByText('Session ended')).toBeVisible({ timeout: 3000 });
	await expect(cloud.getByText('ethics', { exact: true }), 'the results stay on screen').toBeVisible();
});

test('the projector fits a full cloud on screen at 1280×720 and 1024×768', async ({ browser }) => {
	const room = await makeRun(db, { settings: { prompt: 'What does AI mean to you?' } });
	rooms.push(room);
	// 40 phones, 3 different words each, all through submit_answer.
	for (let phone = 0; phone < 40; phone++) {
		const participant = randomUUID();
		for (const word of WORDS_120.slice(phone * 3, phone * 3 + 3)) {
			await db.query('select public.submit_answer($1, $2, $3, $4, $5)', [room.code, participant, randomUUID(), word, 'fit-test']);
		}
	}
	const { rows } = await db.query('select count(*)::int as n from public.tallies where run_id = $1', [room.runId]);
	expect(rows[0].n).toBe(120);

	for (const [width, height] of [[1280, 720], [1024, 768]]) {
		const page = await (await browser.newContext({ baseURL: BASE, viewport: { width, height } })).newPage();
		await page.goto(`/run/${room.code}`);
		const words = page.locator('.cloud__word');
		// The shared state sends the top 100 words (S4).
		await expect(words).toHaveCount(100);
		await page.waitForTimeout(600); // let the pop-in animation settle before measuring
		const fit = await page.evaluate(() => {
			const cloud = document.querySelector('.cloud') as HTMLElement;
			const box = cloud.getBoundingClientRect();
			const outside = [...cloud.querySelectorAll('.cloud__word')].filter((word) => {
				const r = word.getBoundingClientRect();
				return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5;
			}).length;
			return {
				outside,
				cloudOverflows: cloud.scrollHeight > cloud.clientHeight || cloud.scrollWidth > cloud.clientWidth,
				pageScrolls: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth,
				fit: Number(getComputedStyle(cloud).getPropertyValue('--fit')),
			};
		});
		expect(fit, `${width}×${height}`).toMatchObject({ outside: 0, cloudOverflows: false, pageScrolls: false });
		expect(fit.fit, 'words are shrunk only as far as needed, not to the floor').toBeGreaterThan(0.2);
		await page.screenshot({ path: `${SCREENS}/projector-${width}x${height}-100-words.png` });
	}
});

// The join address is as long as the site's own: a Vercel preview's runs to about 60 characters, more
// than twice a short one. It once took nine tenths of the header, squeezing the question into a column
// one word wide and the cloud into a strip at the bottom (rehearsal, 6 Dec). The join box now keeps to a
// little over half the header and a long address wraps inside it; a short one stays on one line, as
// before. Any name under .localhost reaches this dev server, so the address is as long as the name visited.
test('a long join address wraps in its box, and the question and answers keep their room', async ({ browser }) => {
	const room = await makeRun(db, { settings: { prompt: 'One word for how you feel about this?' } });
	rooms.push(room);
	const origins = { short: 'http://volley.localhost:5174', long: 'http://volley-abc123def-someone-example-1-projects.localhost:5174' };
	for (const [length, origin] of Object.entries(origins)) {
		for (const [width, height] of [[1920, 1080], [1280, 720]]) {
			const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
			await page.goto(`${origin}/run/${room.code}`);
			await expect(page.locator('.host__url')).toHaveText(`${new URL(origin).host}/j/${room.code}`);
			const layout = await page.evaluate(() => {
				const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
				const text = document.createRange();
				text.selectNodeContents(document.querySelector('.host__url')!);
				return {
					questionShare: box('.host__lead').width / box('.host__top').width,
					headerShare: box('.host__top').height / innerHeight,
					urlLines: new Set([...text.getClientRects()].map((line) => Math.round(line.top))).size,
					urlInside: box('.host__url').right <= box('.host__join').right + 0.5,
					pageScrolls: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth,
				};
			});
			const at = `${length} address at ${width}x${height}`;
			expect(layout.questionShare, `${at}: the question keeps its share of the header`).toBeGreaterThan(0.4);
			expect(layout.headerShare, `${at}: the header leaves most of the screen to the answers`).toBeLessThan(0.45);
			expect(layout.urlInside, `${at}: the address stays inside its box`).toBe(true);
			expect(layout.pageScrolls, at).toBe(false);
			if (length === 'short') expect(layout.urlLines, `${at}: a short address stays on one line`).toBe(1);
			else expect(layout.urlLines, `${at}: a long address wraps`).toBeGreaterThan(1);
			await page.context().close();
		}
	}
});

// A poll's options and "0 people have voted" once ran off the bottom of a 1920×1080 projector while people
// voted, because that screen never shrank to fit the way a feedback form's does. So every
// activity, waiting and with results, is measured on the two 16:9 screens a lecture room is likeliest to have: no
// words below or beside the screen, and no box cutting off what it holds.
test('every activity fits a 16:9 projector, while people answer and with results showing', async ({ browser }) => {
	const options = ['Writing the CV', 'Finding roles worth applying for', 'The online tests', 'A recorded video interview', 'The assessment centre', 'Hearing nothing back for weeks'];
	const questions = [
		{ text: 'How useful was today overall?', scale: 'stars' },
		{ text: 'How clear were the slides and the demos?', scale: 'words' },
		{ text: 'How likely are you to use the CV tailoring tonight?', scale: 'ten' },
		{ text: 'How confident do you feel about online tests now?', scale: 'stars' },
		{ text: 'How was the pace of the session?', scale: 'words' },
		{ text: 'How likely are you to recommend this to a friend?', scale: 'ten' },
	];
	const poll = (count: number) => ({ prompt: 'Which step worries you most?', options: options.slice(0, count) });
	const screens: { name: string; itemType: string; settings: object; itemState?: string; answers?: string[]; ready: string }[] = [
		{ name: 'word cloud, 120 words', itemType: 'word_cloud', settings: { prompt: PROMPT }, answers: WORDS_120, ready: '.cloud__word' },
		{ name: 'poll, 4 options, voting', itemType: 'poll', settings: poll(4), ready: '[aria-label="Poll"]' },
		{ name: 'poll, 6 options, voting', itemType: 'poll', settings: poll(6), ready: '[aria-label="Poll"]' },
		{ name: 'poll, 6 options, results', itemType: 'poll', settings: poll(6), itemState: 'revealed', answers: options.flatMap((_, i) => Array(i + 1).fill(String(i))), ready: '.poll__row' },
		{ name: 'feedback, 6 questions, answering', itemType: 'feedback', settings: { prompt: 'Feedback', questions }, ready: '[aria-label="Feedback form"]' },
		{ name: 'feedback, 6 questions, results', itemType: 'feedback', settings: { prompt: 'Feedback', questions }, itemState: 'revealed', ready: '.form-result' },
		{ name: 'Q&A, questions waiting', itemType: 'qna', settings: { prompt: 'Ask anything about applying' }, answers: ['How long should a CV be?', 'Do cover letters still matter?', 'What if I have no experience?'], ready: '.qna1__count' },
		{ name: 'thanks', itemType: 'thanks', settings: { prompt: 'Thank you for joining us' }, ready: '.thanks' },
	];
	for (const screen of screens) {
		const room = await makeRun(db, { itemType: screen.itemType, settings: screen.settings });
		rooms.push(room);
		for (const answer of screen.answers ?? []) {
			await db.query('select public.submit_answer($1, $2, $3, $4, $5)', [room.code, randomUUID(), randomUUID(), answer, 'fit-all']);
		}
		// Answers are taken only while open, so the results go up after the votes are in.
		if (screen.itemState) await db.query('update public.runs set item_state = $2 where id = $1', [room.runId, screen.itemState]);
		for (const [width, height] of [[1920, 1080], [1280, 720]]) {
			const page = await (await browser.newContext({ baseURL: BASE, viewport: { width, height } })).newPage();
			await page.goto(`/run/${room.code}`);
			await expect(page.locator(screen.ready).first()).toBeVisible();
			await page.waitForTimeout(600); // let pop-in animations and the shrink-to-fit settle
			const layout = await page.evaluate(() => {
				const problems: string[] = [];
				for (const element of document.querySelectorAll<HTMLElement>('.host *')) {
					if (element.closest('.visually-hidden')) continue;
					const label = `${element.className || element.tagName} "${(element.textContent ?? '').trim().slice(0, 40)}"`;
					const r = element.getBoundingClientRect();
					const ownText = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== '');
					if (ownText && r.height > 0 && (r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5)) problems.push(`off screen: ${label}`);
					const style = getComputedStyle(element);
					const clips = [style.overflowX, style.overflowY].some((value) => value !== 'visible');
					if (clips && (element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1)) problems.push(`cut off inside: ${label}`);
				}
				return { problems, pageScrolls: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth };
			});
			const at = `${screen.name} at ${width}×${height}`;
			expect.soft(layout.problems, at).toEqual([]);
			expect.soft(layout.pageScrolls, at).toBe(false);
			await page.screenshot({ path: `${SCREENS}/fit-${screen.name.replace(/[^a-z0-9]+/gi, '-')}-${width}x${height}.png` });
			await page.context().close();
		}
	}
});

// RFC 4180, enough to read the export back: quoted fields may hold commas,
// doubled quotes and line breaks.
function parseCsv(text: string): string[][] {
	const rows: string[][] = [[]];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === '"' && text[i + 1] === '"') field += text[i++];
			else if (char === '"') quoted = false;
			else field += char;
		} else if (char === '"') quoted = true;
		else if (char === ',') rows.at(-1)!.push(field), (field = '');
		else if (char === '\r' && text[i + 1] === '\n') rows.at(-1)!.push(field), (field = ''), rows.push([]), i++;
		else field += char;
	}
	return rows.slice(0, -1);
}

test('S8: after the session ends, the host downloads a CSV matching the tallies and the cloud as a PNG', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 720 }, acceptDownloads: true });
	const control = await laptop.newPage();
	await signIn(control, hostEmail, hostPassword);
	await control.waitForURL('**/decks');
	const code = await startSession(control, [{ type: 'Word cloud', question: 'Anything, even "odd", words?' }]);
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Live');
	await expect(statusValue(control, 'Answers')).toHaveText('Open');

	// Words that break a naive CSV, sent straight to submit_answer.
	for (const word of ['robots', 'robots', 'robots', 'a, b', 'say "hi"', '=1+1', 'café ☕']) {
		expect((await submit(db, code, randomUUID(), randomUUID(), word)).status).toBe('ok');
	}
	await control.getByRole('button', { name: 'Hide “a, b”' }).click();
	await expect(control.getByRole('button', { name: 'Unhide “a, b”' })).toBeVisible();
	control.once('dialog', (dialog) => dialog.accept());
	await control.getByRole('button', { name: 'End session' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Ended');
	await expect(statusValue(control, 'Answers'), 'an ended session never reads as open').toHaveText('Closed');
	await control.screenshot({ path: 'screenshots/s8/control-export.png', fullPage: true });

	const csvDownload = control.waitForEvent('download');
	await control.getByRole('link', { name: 'Download results (CSV)' }).click();
	const csvFile = await csvDownload;
	expect(csvFile.suggestedFilename()).toBe(`volley-${code}-results.csv`);
	const csv = await readFile(await csvFile.path(), 'utf8');
	expect(csv.startsWith('\uFEFF'), 'starts with the UTF-8 byte-order mark').toBe(true);
	const [header, ...rows] = parseCsv(csv.slice(1));
	expect(header).toEqual(['Activity', 'Type', 'Question', 'Answer', 'Count', 'Hidden', 'Answered']);

	const { rows: tallies } = await db.query(
		`select t.key, t.count, t.hidden from public.tallies t join public.runs r on r.id = t.run_id
		 where r.code = $1 order by t.count desc, t.key`,
		[code],
	);
	expect(tallies.length, 'the run has tallies to compare').toBe(5);
	expect(rows).toEqual(
		tallies.map((t) => [
			'1',
			'word_cloud',
			'Anything, even "odd", words?',
			// A leading = is exported as text, so a spreadsheet never runs it.
			t.key.startsWith('=') ? `'${t.key}` : t.key,
			String(t.count),
			t.hidden ? 'yes' : 'no',
			'',
		]),
	);

	const pngDownload = control.waitForEvent('download');
	await control.getByRole('button', { name: 'Download word cloud (PNG)' }).click();
	const pngFile = await pngDownload;
	expect(pngFile.suggestedFilename()).toBe(`volley-${code}-word-cloud.png`);
	const png = await readFile(await pngFile.path());
	expect([...png.subarray(0, 8)], 'PNG signature').toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	expect([png.readUInt32BE(16), png.readUInt32BE(20)], 'width and height').toEqual([1600, 900]);
	await pngFile.saveAs('screenshots/s8/word-cloud-export.png');
});

test('poll: phones vote once each, the bars wait for Show results and match the tallies, and hide, freeze, end and CSV work', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 720 }, acceptDownloads: true });
	const control = await laptop.newPage();
	await signIn(control, hostEmail, hostPassword);
	await control.waitForURL('**/decks');
	const code = await startSession(control, [{ type: 'Poll', question: 'Tea or coffee?', options: ['Tea', 'Coffee', 'Neither'] }]);
	await expect(control.getByRole('heading', { name: 'Votes' })).toBeVisible();
	await expect(control.getByRole('button', { name: /PNG/ }), 'the PNG export is word-cloud only').toHaveCount(0);
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Session')).toHaveText('Live');
	await expect(statusValue(control, 'Answers')).toHaveText('Open');

	const projector = await laptop.newPage();
	await projector.goto(`/run/${code}`);
	// While people vote the room sees the options and how many have voted, not the counts (0023).
	const voting = projector.getByRole('region', { name: 'Poll' });
	await expect(voting.getByRole('listitem')).toHaveText(['Tea', 'Coffee', 'Neither']);
	const results = projector.getByRole('list', { name: 'Poll results' });

	const phones = await Promise.all([1, 2, 3].map(() => newPhone(browser)));
	for (const [i, choice] of ['Coffee', 'Coffee', 'Tea'].entries()) {
		const phone = phones[i];
		await phone.goto(`/j/${code}`);
		if (i === 0) {
			await expect(phone.getByRole('radio')).toHaveCount(3);
			await phone.screenshot({ path: 'screenshots/poll/phone-before-voting.png' });
		}
		await phone.getByRole('radio', { name: choice }).check();
		await phone.getByRole('button', { name: 'Vote' }).click();
		await expect(phone.getByText(`You voted: ${choice}.`)).toBeVisible();
	}
	// A reload remembers the vote and offers no second one.
	await phones[0].reload();
	await expect(phones[0].getByText('You voted: Coffee.')).toBeVisible();
	await expect(phones[0].getByRole('button', { name: 'Vote' })).toHaveCount(0);
	await expect(voting.getByText('3 people have voted')).toBeVisible({ timeout: 3000 });
	await expect(results, 'no bars while people vote').toHaveCount(0);
	// Not just undrawn: the room's public state, which anyone can read, holds no counts yet (0023).
	const shared = await (await projector.request.get(`/api/r/${code}/state`)).json();
	expect(shared.tallies, 'no counts in the public state while people vote').toEqual([]);
	expect(shared.responses).toBe(3);
	await control.getByRole('button', { name: 'Show results' }).click();
	await expect(statusValue(control, 'Answers')).toHaveText('Shown');

	// Within 3 seconds, the bars read exactly what the tallies hold, in the host's order.
	const { rows: tallies } = await db.query(
		`select t.key, t.count from public.tallies t join public.runs r on r.id = t.run_id where r.code = $1`,
		[code],
	);
	expect(Object.fromEntries(tallies.map((t) => [t.key, t.count]))).toEqual({ Tea: 1, Coffee: 2, Neither: 0 });
	const expectedBars = ['Tea', 'Coffee', 'Neither'].map((label) => {
		const votes = tallies.find((t) => t.key === label).count;
		return `${label} ${votes} ${votes === 1 ? 'vote' : 'votes'}`;
	});
	await expect(results.getByRole('listitem')).toHaveText(expectedBars, { timeout: 3000 });
	await expect(projector.getByText('3 votes')).toBeVisible();
	// Bar lengths too, once the 400ms grow has settled: the most-voted option
	// fills its track and the rest are in proportion to it.
	await projector.waitForTimeout(600);
	const fill = await projector.locator('.poll__track').evaluateAll((tracks) =>
		tracks.map((track) => Math.round((track.firstElementChild!.getBoundingClientRect().width / track.getBoundingClientRect().width) * 100)),
	);
	expect(fill).toEqual([50, 100, 0]);
	await projector.screenshot({ path: 'screenshots/poll/projector-3-votes.png' });

	await control.getByRole('button', { name: 'Hide “Neither”' }).click();
	await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: 3000 });
	await expect(results.getByText('Neither')).toHaveCount(0);

	await control.getByRole('button', { name: 'Freeze input' }).click();
	for (const phone of phones) await expect(phone.getByRole('heading', { name: 'Answers are paused' })).toBeVisible({ timeout: 5000 });

	control.once('dialog', (dialog) => dialog.accept());
	await control.getByRole('button', { name: 'End session' }).click();
	for (const phone of phones) await expect(phone.getByRole('heading', { name: "That's a wrap" })).toBeVisible({ timeout: 5000 });
	await expect(projector.getByText('Session ended')).toBeVisible({ timeout: 3000 });

	const csvDownload = control.waitForEvent('download');
	await control.getByRole('link', { name: 'Download results (CSV)' }).click();
	const [, ...csvRows] = parseCsv((await readFile(await (await csvDownload).path(), 'utf8')).slice(1));
	expect(csvRows).toEqual([
		['1', 'poll', 'Tea or coffee?', 'Coffee', '2', 'no', ''],
		['1', 'poll', 'Tea or coffee?', 'Tea', '1', 'no', ''],
		['1', 'poll', 'Tea or coffee?', 'Neither', '0', 'yes', ''],
	]);
});

test('A21: the workshop flow: a word cloud, then Q&A with asks, upvotes, hide and answered', async ({ browser }) => {
	const laptop = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 720 }, acceptDownloads: true });
	const control = await laptop.newPage();
	await signIn(control, hostEmail, hostPassword);
	await control.waitForURL('**/decks');
	const code = await startSession(control, [
		{ type: 'Word cloud', question: 'One word for AI?' },
		{ type: 'Q&A', question: 'Ask us anything' },
	]);
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Step')).toHaveText('1 of 2');

	const projector = await laptop.newPage();
	await projector.goto(`/run/${code}`);
	const phones = await Promise.all([1, 2, 3].map(() => newPhone(browser)));
	for (const phone of phones) await phone.goto(`/j/${code}`);
	await sendWord(phones[0], 'robots');
	await expect(projector.getByRole('list', { name: 'Word cloud' }).getByText('robots')).toBeVisible({ timeout: 3000 });

	// Same room, same phones: the host moves on and the Q&A arrives on every screen.
	await control.getByRole('button', { name: 'Next', exact: true }).click();
	await control.getByRole('button', { name: 'Open answers' }).click();
	await expect(statusValue(control, 'Answers')).toHaveText('Open');
	await expect(statusValue(control, 'Step')).toHaveText('2 of 2');
	for (const phone of phones) await expect(phone.getByRole('heading', { name: 'Ask us anything' })).toBeVisible({ timeout: 5000 });

	async function ask(phone: Page, question: string) {
		await phone.getByLabel('Your question (anonymous)').fill(question);
		await phone.getByRole('button', { name: 'Ask' }).click();
	}
	await ask(phones[0], 'What is RAG?');
	await ask(phones[1], 'Is AI safe?');
	const upvote = (phone: Page, question: string) => phone.getByRole('button', { name: `Upvote “${question}”` });
	for (const phone of [phones[2], phones[0]]) {
		// Phones poll every 3s behind a 1s cache, so a new question can take a few seconds to reach them.
		await upvote(phone, 'Is AI safe?').click({ timeout: 10_000 });
		await expect(upvote(phone, 'Is AI safe?')).toHaveAttribute('aria-pressed', 'true');
	}

	// The projector shows no list, only how many wait, until the host puts one up.
	await expect(projector.getByText('2 questions waiting')).toBeVisible({ timeout: 3000 });
	await expect(projector.getByText('Is AI safe?'), 'nothing is on screen yet').toHaveCount(0);
	// Phones still see everything, most votes first.
	await expect(phones[1].locator('.question')).toHaveText([/^Is AI safe\?\s*2 votes/, /^What is RAG\?\s*0 votes/], { timeout: 5000 });

	// The host puts up the most-voted one: large, with its votes and what is left.
	await control.getByRole('button', { name: 'Next question' }).click();
	const onScreen = projector.getByRole('region', { name: 'Question on screen' });
	await expect(onScreen.getByText('Is AI safe?')).toBeVisible({ timeout: 3000 });
	await expect(onScreen.getByText('2 votes')).toBeVisible();
	await expect(onScreen.getByText('Question 1 of 2')).toBeVisible();
	await expect(projector.getByText('What is RAG?'), 'the others stay off the screen').toHaveCount(0);
	await expect(control.getByText('On screen: 1 of 2 · 1 waiting')).toBeVisible();
	await expect(phones[1].locator('.question', { hasText: 'Is AI safe?' })).toContainText('On screen now', { timeout: 5000 });
	await projector.screenshot({ path: 'screenshots/qna/projector.png' });
	await phones[1].screenshot({ path: 'screenshots/qna/phone.png' });

	// Undo, by the same button: the question on screen keeps its place and its count follows.
	await upvote(phones[0], 'Is AI safe?').click();
	await expect(upvote(phones[0], 'Is AI safe?')).toHaveAttribute('aria-pressed', 'false');
	await expect(onScreen.getByText('1 vote', { exact: true })).toBeVisible({ timeout: 3000 });

	// Hiding another question changes how many there are, not what is on screen.
	await control.getByRole('button', { name: 'Hide “What is RAG?”' }).click();
	await expect(onScreen.getByText('Question 1 of 1')).toBeVisible({ timeout: 3000 });
	await expect(phones[2].getByText('What is RAG?')).toHaveCount(0, { timeout: 5000 });
	await control.getByRole('button', { name: 'Next question' }).click();
	await expect(control.getByText('No more questions are waiting.')).toBeVisible();
	await expect(onScreen.getByText('Is AI safe?'), 'it stays up when nothing is left').toBeVisible();

	// Marking it answered takes it off the phones' list; the projector keeps it until the host moves.
	await control.getByRole('button', { name: 'Mark answered: “Is AI safe?”' }).click();
	await expect(phones[2].getByText('No questions yet. Ask the first one.')).toBeVisible({ timeout: 5000 });
	await expect(onScreen.getByText('Is AI safe?')).toBeVisible();
	await control.screenshot({ path: 'screenshots/qna/control.png', fullPage: true });

	const csvDownload = control.waitForEvent('download');
	await control.getByRole('link', { name: 'Download results (CSV)' }).click();
	const [, ...csvRows] = parseCsv((await readFile(await (await csvDownload).path(), 'utf8')).slice(1));
	expect(csvRows).toEqual([
		['1', 'word_cloud', 'One word for AI?', 'robots', '1', 'no', ''],
		['2', 'qna', 'Ask us anything', 'Is AI safe?', '1', 'no', 'yes'],
		['2', 'qna', 'Ask us anything', 'What is RAG?', '0', 'yes', 'no'],
	]);
});
