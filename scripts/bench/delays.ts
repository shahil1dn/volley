// What people in the room wait for, timed in real browsers, with each wait split into its steps.
//   node scripts/bench/delays.ts slides   [--crowd 15] [--rooms 3]    Next pressed -> the new slide is on the projector
//   node scripts/bench/delays.ts answers  [--crowd 15] [--rooms 3]    Send pressed -> the word is on the projector, and "Sent" on the phone
//   node scripts/bench/delays.ts open     [--crowd 15] [--rooms 3]   Open pressed -> the question is on people's phones
// Runs on the phones machine against scripts/bench/deploy.sh. Everything is timed on this one machine's clock.
// --crowd adds that many more phones to each room that only poll, as phones in the room do. Rooms run side by side.
// --out names the JSON file.
// --old-too (slides only) adds as many rooms again whose projector asks at the address phones share, as it did before
// ADR-025, at the same time. For a Vercel preview, see scripts/bench/preview-pass.mjs.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs, promisify } from 'node:util';
import { chromium, type Browser, type Page } from '@playwright/test';
import { readHostFile } from '../lib/load-guard.ts';
import { percentile } from '../lib/load-report.ts';
import { saveSession, signIn, STATE_DIR } from '../lib/volley-client.ts';

const SITE = process.env.BENCH_SITE ?? 'https://volley.bench';
// The figures in docs/benchmarks were taken with a talk of 86 steps; the template has 11, so it gives fewer presses a run.
const TALK = process.env.BENCH_TALK ?? 'talks/template';
// This signs in and uploads to whatever site it is given. preview-pass.mjs sets BENCH_CHECKED once it knows the site is a private preview.
if (new URL(SITE).hostname !== 'volley.bench' && !process.env.BENCH_CHECKED) throw new Error('BENCH_SITE is not the benchmark server: load scripts/bench/preview-pass.mjs to time a Vercel preview.');
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { crowd: { type: 'string', default: '15' }, rooms: { type: 'string', default: '3' }, out: { type: 'string' }, steps: { type: 'string' }, 'old-too': { type: 'boolean', default: false } },
});
const mode = positionals[0];
const crowd = Number(values.crowd);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const between = (low: number, high: number) => low + Math.random() * (high - low);
const now = () => performance.timeOrigin + performance.now();

// Recorded inside the page: when each state and slide request left and came back, and every change of what is shown.
type PageEvent = { kind: 'state' | 'slide' | 'answer' | 'shown'; sent?: number; at: number; position?: number; version?: number; made?: number; type?: string; text?: string };
function recorder(sharedAddress: boolean) {
	const clock = () => performance.timeOrigin + performance.now();
	const events: PageEvent[] = ((window as any).benchEvents = []);
	const realFetch = window.fetch;
	window.fetch = async (...args) => {
		if (sharedAddress) args[0] = String(args[0]).replace(/\?second=\d+$/, '');
		const url = String(args[0] instanceof Request ? args[0].url : args[0]);
		const kind = /\/state(\?|$)/.test(url) ? 'state' : /\/slide\/\d+$/.test(url) ? 'slide' : /\/answer$/.test(url) ? 'answer' : null;
		const sent = clock();
		const response = await realFetch(...args);
		if (!kind) return response;
		const text = await response.clone().text();
		const at = clock();
		if (kind === 'state') {
			const state = JSON.parse(text);
			events.push({ kind, sent, at, position: state.currentPosition, version: state.version, made: state.serverNow, type: state.item?.type });
		} else events.push({ kind, sent, at, position: Number(url.split('/').at(-1)) });
		return response;
	};
	// What is on screen now: the slide frame in front, or the words, or the phone's heading and form.
	const visible = () => {
		const frame = document.querySelector('iframe.slide-frame:not(.slide-frame--incoming)');
		if (frame) return `slide ${(frame as any).benchId ?? ((frame as any).benchId = Math.random())}`;
		const words = [...document.querySelectorAll('.cloud__word')].map((word) => word.textContent!.trim());
		if (words.length > 0) return `words ${words.join(' ')}`;
		return `page ${document.querySelector('h1')?.textContent ?? ''} | ${document.querySelector('.sent')?.textContent ?? ''} | ${document.querySelector('form') ? 'form' : ''}`;
	};
	let last = '';
	const look = () => {
		const text = visible();
		if (text === last) return;
		last = text;
		// After the next frame, so the time is when it could be seen, not when it was decided.
		requestAnimationFrame(() => setTimeout(() => events.push({ kind: 'shown', at: clock(), text }), 0));
	};
	new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
}

async function openPage(browser: Browser, path: string, size: { width: number; height: number }, sharedAddress = false): Promise<Page> {
	const context = await browser.newContext({ viewport: size, ignoreHTTPSErrors: true });
	if (previewCookie) await context.addCookies([previewCookie]);
	const page = await context.newPage();
	await page.addInitScript(recorder, sharedAddress);
	await page.goto(`${SITE}${path}`);
	return page;
}
const eventsSince = (page: Page, from: number) => page.evaluate((since) => ((window as any).benchEvents as PageEvent[]).filter((event) => event.at >= since), from);

async function waitFor(page: Page, from: number, found: (event: PageEvent) => boolean, timeoutMs = 15_000): Promise<PageEvent | null> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		const hit = (await eventsSince(page, from)).find(found);
		if (hit) return hit;
		await sleep(25);
	}
	return null;
}

// A private preview lets a browser in with a cookie, so its pass is never sent to any other site a slide loads from.
async function previewAccess() {
	const response = await fetch(`${SITE}/`, { redirect: 'manual', headers: { 'x-vercel-set-bypass-cookie': 'true' } });
	const pair = response.headers.getSetCookie().find((c) => c.startsWith('_vercel_jwt='))?.split(';')[0];
	if (!pair) throw new Error(`The preview gave no way in for a browser (HTTP ${response.status}).`);
	return { name: '_vercel_jwt', value: pair.slice('_vercel_jwt='.length), url: SITE };
}
const previewCookie = new URL(SITE).hostname.endsWith('.vercel.app') ? await previewAccess() : null;

const login = process.env.BENCH_HOST_FILE ? readHostFile(process.env.BENCH_HOST_FILE) : { email: 'host@volley.bench', password: 'benchmark-only' };
const cookie = (await signIn(SITE, login.email, login.password)).split(';')[0];
saveSession(SITE, cookie);
const hostHeaders = { cookie, origin: SITE, 'content-type': 'application/json' };
async function press(code: string, action: string, key?: string): Promise<{ from: number; replied: number }> {
	const from = now();
	const response = await fetch(`${SITE}/api/r/${code}/host`, { method: 'POST', headers: hostHeaders, body: JSON.stringify({ action, key }) });
	const body = await response.text();
	if (!response.ok) throw new Error(`${action}: HTTP ${response.status} ${body}`);
	return { from, replied: now() };
}
async function startSession(items: object[]): Promise<string> {
	const response = await fetch(`${SITE}/api/host/sessions`, { method: 'POST', headers: hostHeaders, body: JSON.stringify({ items }) });
	const body = (await response.json()) as { code?: string; message?: string };
	if (!body.code) throw new Error(`Starting a session: HTTP ${response.status} ${body.message}`);
	return body.code;
}

// Phones that only poll, in their own process so they don't hold up the timing here.
const crowdCode = `
const [site, code, count] = process.argv.slice(1);
const poll = () => fetch(site + '/api/r/' + code + '/state').then((r) => r.text()).catch(() => {});
for (let i = 0; i < Number(count); i++) setTimeout(() => { poll(); setInterval(poll, 3000); }, Math.random() * 3000);`;
function addCrowd(code: string) {
	if (crowd === 0) return () => undefined;
	const child = spawn(process.execPath, ['-e', crowdCode, SITE, code, String(crowd)], { stdio: 'ignore' });
	return () => child.kill();
}

const browser = await chromium.launch();
const results: Record<string, number | string | boolean | null>[] = [];
const PROJECTOR = { width: 1920, height: 1080 };
const PHONE = { width: 390, height: 844 };

async function slidesRoom(room: number) {
	// A whole talk, through the same tool that uploads one.
	const { stdout } = await promisify(execFile)(process.execPath, ['scripts/talk/volley.ts', 'upload', TALK, '--json', '--no-open'], { env: { ...process.env, VOLLEY_HOME: STATE_DIR } });
	const { code } = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { code: string };
	const leave = addCrowd(code);
	const sharedAddress = values['old-too'] && room % 2 === 1;
	const projector = await openPage(browser, `/run/${code}`, PROJECTOR, sharedAddress);
	await press(code, 'start');
	await sleep(between(4000, 6000));
	let position = (await eventsSince(projector, 0)).filter((event) => event.kind === 'state').at(-1)!.position!;
	for (let step = 0; step < Number(values.steps ?? 200); step++) {
		await sleep(between(1000, 3000));
		let pressed;
		try {
			pressed = await press(code, 'next', String(position));
		} catch {
			break; // the last item
		}
		position++;
		const told = await waitFor(projector, pressed.from, (event) => event.kind === 'state' && event.position === position, 60_000);
		const isSlide = told?.type === 'slide';
		// An activity's text changes before a slide behind it is drawn, so a slide counts only once its frame is in front.
		const shown = told && (await waitFor(projector, told.at, (event) => event.kind === 'shown' && event.text!.startsWith('slide ') === isSlide));
		const events = await eventsSince(projector, pressed.from);
		const row: (typeof results)[number] = { room, position, slide: isSlide, shown: Boolean(shown), address: sharedAddress ? 'shared' : 'own' };
		if (told && shown) {
			const askedAt = Math.min(...events.filter((event) => event.kind === 'state' && event.sent! >= pressed.replied).map((event) => event.sent!), told.sent!);
			const slide = events.find((event) => event.kind === 'slide' && event.position === position);
			Object.assign(row, {
				total: shown.at - pressed.from,
				hostRequest: pressed.replied - pressed.from,
				waitForNextCheck: Math.max(0, askedAt - pressed.replied),
				oldCopyServed: told.sent! - askedAt,
				stateRequest: told.at - told.sent!,
				slideRequest: slide ? slide.at - slide.sent! : 0,
				drawing: shown.at - (slide ? slide.at : told.at),
				outOfDateReplies: events.filter((event) => event.kind === 'state' && event.sent! >= pressed.replied && event.position! < position && event.at <= told.at).length,
			});
		}
		results.push(row);
	}
	leave();
	await projector.context().close();
}

const randomWord = () => Array.from({ length: 7 }, () => 'bcdfghjklmnpqrstvwxz'[Math.floor(Math.random() * 20)]).join('');
async function answersRoom(room: number) {
	const code = await startSession([{ type: 'word_cloud', prompt: 'One word for how you feel' }]);
	const leave = addCrowd(code);
	const projector = await openPage(browser, `/run/${code}`, PROJECTOR);
	await press(code, 'open');
	await sleep(8000); // every copy of the room in the cache says the question is open
	for (let sent = 0; sent < Number(values.steps ?? 60); ) {
		const phone = await openPage(browser, `/j/${code}`, PHONE);
		for (let mine = 0; mine < 3; mine++, sent++) {
			const value = randomWord();
			await phone.fill('input[aria-label="Your answer"]', value);
			await sleep(between(300, 1500));
			const from = await phone.evaluate(() => {
				const at = performance.timeOrigin + performance.now();
				(document.querySelector('form button') as HTMLButtonElement).click();
				return at;
			});
			const told = await waitFor(phone, from, (event) => event.kind === 'shown' && event.text!.includes(value));
			const seen = await waitFor(projector, from, (event) => event.kind === 'shown' && event.text!.includes(value), 60_000);
			const saved = (await eventsSince(phone, from)).find((event) => event.kind === 'answer');
			const state = (await eventsSince(projector, from)).filter((event) => event.kind === 'state' && event.at <= (seen?.at ?? 0)).at(-1);
			results.push({
				room, words: sent + 1, shown: seen !== null, total: seen ? seen.at - from : null, phoneSaysSent: told ? told.at - from : null,
				answerRequest: saved ? saved.at - saved.sent! : null, drawing: seen && state ? seen.at - state.at : null,
			});
		}
		await phone.context().close();
	}
	leave();
	await projector.context().close();
}

async function openRoom(room: number) {
	const code = await startSession([{ type: 'word_cloud', prompt: 'One word for how you feel' }]);
	const leave = addCrowd(code);
	const phones: Page[] = [];
	for (let i = 0; i < 5; i++) {
		phones.push(await openPage(browser, `/j/${code}`, PHONE));
		await sleep(between(100, 900)); // people don't join in step
	}
	for (let round = 0; round < Number(values.steps ?? 12); round++) {
		if (round > 0) await press(code, 'close');
		await sleep(between(12_000, 15_000)); // until every phone shows it as closed
		const { from } = await press(code, 'open');
		const seen = await Promise.all(phones.map((page) => waitFor(page, from, (event) => event.kind === 'shown' && event.text!.endsWith('form'), 60_000)));
		for (const [phone, event] of seen.entries()) results.push({ room, round, phone, shown: event !== null, total: event ? event.at - from : null });
	}
	leave();
	for (const page of phones) await page.context().close();
}

const roomOf = { slides: slidesRoom, answers: answersRoom, open: openRoom }[mode ?? ''];
if (!roomOf) throw new Error('Say which: slides, answers or open');
if (values['old-too'] && mode !== 'slides') throw new Error('--old-too is for slides only');
await Promise.all(Array.from({ length: Number(values.rooms) * (values['old-too'] ? 2 : 1) }, (_, room) => sleep(room * 700).then(() => roomOf(room))));
await browser.close();

const counted = mode === 'slides' ? results.filter((row) => row.slide) : results;
function summarise(rows: typeof results) {
	const summary: Record<string, object> = {};
	for (const key of Object.keys(rows.find((row) => row.shown) ?? {})) {
		const numbers = rows.map((row) => row[key]).filter((value): value is number => typeof value === 'number').sort((a, b) => a - b);
		if (numbers.length === 0 || ['room', 'position', 'words', 'round', 'phone'].includes(key)) continue;
		const round = (value: number) => Math.round(value);
		summary[key] = { n: numbers.length, median: round(percentile(numbers, 50)!), p95: round(percentile(numbers, 95)!), worst: round(numbers.at(-1)!), mean: round(numbers.reduce((a, b) => a + b, 0) / numbers.length) };
	}
	return summary;
}
const summary = summarise(counted.filter((row) => row.address !== 'shared'));
const oldSummary = values['old-too'] ? summarise(counted.filter((row) => row.address === 'shared')) : undefined;
const missed = results.filter((row) => !row.shown).length;
const server = previewCookie ? null : await fetch(`${SITE.replace('https:', 'http:')}:3001/`).then((r) => r.json()).catch(() => null);
const out = values.out ?? `bench-results/${mode}-crowd${crowd}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
mkdirSync(out.replace(/\/[^/]*$/, ''), { recursive: true });
writeFileSync(out, JSON.stringify({ mode, crowd, at: new Date().toISOString(), missed, summary, oldSummary, results, server }));
console.log(`${mode}, ${crowd} other phones: ${counted.length} timed, ${missed} never appeared. Milliseconds. ${out}`);
console.table(summary);
if (oldSummary) {
	console.log('The same, with the projector at the shared address:');
	console.table(oldSummary);
}
