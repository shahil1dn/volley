// The laptop tool (scripts/talk/volley.ts) signs in from Node, not a browser, through the site's own
// sign-in form. What SvelteKit sends back depends on what the caller asks for, so this runs against the
// real dev server: in a rehearsal the tool reported every correct sign-in as failed ("the site
// answered 200"), and no test had ever sent it a real reply.
import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { connectAsOwner } from '../../scripts/pg-connect.ts';
import { hostCall, signIn } from '../../scripts/lib/volley-client.ts';
import { addHost, BASE } from './helpers.ts';

const admin = createClient(process.env.SUPABASE_URL ?? '', process.env.SUPABASE_SECRET_KEY ?? '', {
	auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;
const hostEmail = `volley-e2e-tool-${randomUUID()}@example.com`;
// A real account with a working password that isn't a host on this Volley.
const nonHostEmail = `volley-e2e-tool-guest-${randomUUID()}@example.com`;
const nonHostPassword = randomBytes(18).toString('base64url');
const suiteStart = new Date();
let db: pg.Client;
let hostPassword = '';

const clearSignInCounters = (since: Date) =>
	db.query(`delete from public.rate_limits where key like 'signin-%' and window_start >= $1::timestamptz - interval '15 minutes'`, [since]);

test.beforeAll(async () => {
	db = await connectAsOwner();
	// Every browser test signs in from the same address, so start this file with a fresh budget.
	await clearSignInCounters(suiteStart);
	hostPassword = addHost(hostEmail).password;
	const { error } = await admin.createUser({ email: nonHostEmail, password: nonHostPassword, email_confirm: true });
	if (error) throw error;
});

test.afterAll(async () => {
	const { rows } = await db.query('select id from auth.users where email = any($1)', [[hostEmail, nonHostEmail]]);
	for (const { id } of rows) await admin.deleteUser(id);
	await clearSignInCounters(suiteStart);
	await db.end();
});

test('the laptop tool signs in with the right password, and its sign-in gets past the host guard', async () => {
	const cookie = await signIn(BASE, hostEmail, hostPassword);
	expect(cookie).toMatch(/^volley_host=/);
	const { status } = await hostCall({ site: BASE, cookie: cookie.split(';')[0], expires: 0 }, '/api/r/ABCDE/host');
	expect(status, 'signed in as the host: no such room, rather than signed out').toBe(404);
});

test('the laptop tool says why a wrong password failed', async () => {
	await expect(signIn(BASE, hostEmail, 'not-the-password')).rejects.toThrow('Sign-in failed: Email or password is incorrect.');
});

test("the laptop tool says when an account isn't a host", async () => {
	await expect(signIn(BASE, nonHostEmail, nonHostPassword)).rejects.toThrow("Sign-in failed: That account isn't a host on this Volley.");
});

// The exact limit (10 an email per 15 minutes) is pinned in tests/db-sign-in-limits.test.ts. Here the
// point is the tool's message, so it keeps trying past a window that might turn over mid-test.
test('the laptop tool says when there have been too many attempts', async () => {
	const email = `volley-e2e-tool-guess-${randomUUID()}@example.com`;
	const messages: string[] = [];
	for (let attempt = 1; attempt <= 21; attempt++) {
		const message = await signIn(BASE, email, 'a-guess').then(() => 'signed in', (error: Error) => error.message);
		messages.push(message);
		if (message.includes('Too many attempts')) break;
	}
	expect(messages.at(-1)).toBe('Sign-in failed: Too many attempts. Wait 15 minutes, then try again.');
	expect(new Set(messages.slice(0, -1))).toEqual(new Set(['Sign-in failed: Email or password is incorrect.']));
});
