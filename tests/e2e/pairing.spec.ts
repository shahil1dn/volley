// The phone remote (ADR-019, control-pass.ts) in a real browser: a phone that opens a pairing link
// gets a pass for that one session's controls and nothing else, and a link made before its session
// ended gives a new phone nothing. Checked by hand in a
// rehearsal first, and kept here so they are checked on every run.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { addHost, BASE, signIn } from './helpers.ts';

const admin = createClient(process.env.SUPABASE_URL ?? '', process.env.SUPABASE_SECRET_KEY ?? '', {
	auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;
const hostEmail = `volley-e2e-pairing-${randomUUID()}@example.com`;
const suiteStart = new Date();
let db: pg.Client;
let hostPassword = '';

test.beforeAll(async () => {
	db = await connectAsOwner();
	hostPassword = addHost(hostEmail).password;
});

test.afterAll(async () => {
	const { rows } = await db.query('select id from auth.users where email = $1', [hostEmail]);
	for (const { id } of rows) await admin.deleteUser(id);
	await db.query(
		`delete from public.rate_limits where key like 'signin-%' and window_start >= $1::timestamptz - interval '15 minutes'`,
		[suiteStart],
	);
	await db.end();
});

async function signedInLaptop(browser: Browser): Promise<Page> {
	const laptop = await (await browser.newContext()).newPage();
	await signIn(laptop, hostEmail, hostPassword);
	await laptop.waitForURL('**/decks');
	return laptop;
}

async function uploadSession(laptop: Page): Promise<string> {
	const made = await laptop.request.post('/api/host/sessions', { data: { items: [{ type: 'slide', prompt: 'A', html: '<p>A</p>' }] } });
	expect(made.status()).toBe(200);
	return (await made.json()).code;
}

// A link or pass is stamped no earlier than the host's last reset (the account's creation counts as one),
// so a reset in that same second can't end it. Waiting past that stamp, plus a second for the database's
// clock and this machine's to differ, means what is made next carries its own time and a reset falls after it.
async function pastResetStamp() {
	const { rows } = await db.query(
		'select floor(extract(epoch from sessions_valid_after))::bigint + 1 as stamp from public.hosts where email = $1',
		[hostEmail],
	);
	const wait = (Number(rows[0].stamp) + 1) * 1000 - Date.now();
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

async function pairingLink(laptop: Page, code: string): Promise<string> {
	const pair = await laptop.request.post('/api/host/pair', { data: { code } });
	expect(pair.status()).toBe(200);
	return (await pair.json()).link;
}

test('a paired phone controls its own session and reaches nothing else', async ({ browser }) => {
	const laptop = await signedInLaptop(browser);
	const own = await uploadSession(laptop);
	const other = await uploadSession(laptop);
	const link = await pairingLink(laptop, own);

	const phoneContext = await browser.newContext();
	const phone = await phoneContext.newPage();
	await phone.goto(link);
	await expect(phone, 'the pass opens its own control page').toHaveURL(`${BASE}/run/${own}/control`);
	const cookieNames = (await phoneContext.cookies(BASE)).map((cookie) => cookie.name);
	expect(cookieNames, 'a control pass, never a host sign-in').toContain('volley_control');
	expect(cookieNames).not.toContain('volley_host');
	expect((await phone.request.get(`/api/r/${own}/host`)).status()).toBe(200);

	for (const path of ['/decks', '/hosts', `/run/${other}/control`]) {
		await phone.goto(path);
		await expect(phone.getByRole('heading', { name: 'Host sign-in' }), `${path} asks for a sign-in`).toBeVisible();
	}
	expect((await phone.request.get(`/api/r/${other}/host`)).status(), "another session's host API").toBe(401);
	expect((await phone.request.post('/api/host/pair', { data: { code: own } })).status(), 'no further pairing links').toBe(401);
});

test('a pairing link made before its session ended gives a new phone nothing', async ({ browser }) => {
	const laptop = await signedInLaptop(browser);
	const code = await uploadSession(laptop);
	const link = await pairingLink(laptop, code);
	for (const action of ['start', 'end']) {
		expect((await laptop.request.post(`/api/r/${code}/host`, { data: { action } })).status(), action).toBe(200);
	}

	const phoneContext = await browser.newContext();
	const phone = await phoneContext.newPage();
	await phone.goto(link);
	await expect(phone.getByRole('heading', { name: 'Host sign-in' })).toBeVisible();
	expect((await phoneContext.cookies(BASE)).map((cookie) => cookie.name)).not.toContain('volley_control');
});

// A password reset ends sessions from the next whole second (0016), so it must end a pairing link made
// before it, or a photographed QR code outlives the reset.
test('a password reset ends a pairing link made before it', async ({ browser }) => {
	const laptop = await signedInLaptop(browser);
	const code = await uploadSession(laptop);
	await pastResetStamp();
	const link = await pairingLink(laptop, code);
	await db.query('update public.hosts set sessions_valid_after = now() where email = $1', [hostEmail]);

	const phoneContext = await browser.newContext();
	const phone = await phoneContext.newPage();
	await phone.goto(link);
	await expect(phone.getByRole('heading', { name: 'Host sign-in' })).toBeVisible();
	expect((await phoneContext.cookies(BASE)).map((cookie) => cookie.name)).not.toContain('volley_control');
});

// A reset also cuts off a phone already paired before it: its pass stops working on the next request.
test('a password reset cuts off a phone already paired', async ({ browser }) => {
	const laptop = await signedInLaptop(browser);
	const code = await uploadSession(laptop);
	await pastResetStamp();
	const phone = await (await browser.newContext()).newPage();
	await phone.goto(await pairingLink(laptop, code));
	await expect(phone).toHaveURL(`${BASE}/run/${code}/control`);
	expect((await phone.request.get(`/api/r/${code}/host`)).status(), 'paired').toBe(200);

	await db.query('update public.hosts set sessions_valid_after = now() where email = $1', [hostEmail]);
	expect((await phone.request.get(`/api/r/${code}/host`)).status(), 'after the reset').toBe(401);
	await phone.goto(`/run/${code}/control`);
	await expect(phone.getByRole('heading', { name: 'Host sign-in' })).toBeVisible();
});

// The other side of that line: a link made after the reset, while sessions still count from the next
// second, must work, from the upload and from the control page's button alike. The reset's second is
// widened to ten here so the whole test lands inside it every run. Runs last: it leaves the host's
// reset stamp in the future.
test("pairing links made in a password reset's own second open the controls", async ({ browser }) => {
	await db.query(`update public.hosts set sessions_valid_after = now() + interval '10 seconds' where email = $1`, [hostEmail]);
	const laptop = await signedInLaptop(browser);
	const made = await laptop.request.post('/api/host/sessions', { data: { items: [{ type: 'slide', prompt: 'A', html: '<p>A</p>' }] } });
	expect(made.status()).toBe(200);
	const { code, pair: uploadLink } = await made.json();
	const links = { "the upload's link": uploadLink, 'a link from the control page': await pairingLink(laptop, code) };

	for (const [which, link] of Object.entries(links)) {
		const phone = await (await browser.newContext()).newPage();
		await phone.goto(link);
		await expect(phone, which).toHaveURL(`${BASE}/run/${code}/control`);
	}
});
