// The laptop tool's saved sign-in and launch page (scripts/lib/volley-client.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'volley-home-'));
process.env.VOLLEY_HOME = home;
const { cookieExpiry, forgetSession, HOST_FILE, launchPage, loadSession, saveSession } = await import('../scripts/lib/volley-client.ts');

const USER = '2f1c9a52-8a8e-4c1e-9d3b-6c1f0e7a4b21';
const cookie = (expires: number) => `volley_host=${USER}.${expires}.c2lnbmF0dXJl; Path=/; HttpOnly; SameSite=Lax`;

test('the sign-in is saved outside the repo, private to this user, without the cookie flags', () => {
	assert.equal(HOST_FILE, join(home, 'host-session.json'));
	const saved = saveSession('https://volley.example', cookie(2_000_000_000));
	assert.deepEqual(saved, { site: 'https://volley.example', cookie: `volley_host=${USER}.2000000000.c2lnbmF0dXJl`, expires: 2_000_000_000 });
	assert.equal(statSync(HOST_FILE).mode & 0o777, 0o600);
	assert.equal(statSync(home).mode & 0o077, 0, 'the folder is private too');
	assert.deepEqual(loadSession(1_900_000_000), { ok: true, saved });
});

test('a sign-in about to run out, run out, damaged or missing is refused with a reason', () => {
	saveSession('https://volley.example', cookie(1_000_000));
	assert.equal(loadSession(1_000_000 - 30).ok, false, 'within the minute margin');
	assert.match((loadSession(1_000_000 + 1) as { reason: string }).reason, /run out/);
	writeFileSync(HOST_FILE, '{not json');
	assert.match((loadSession(0) as { reason: string }).reason, /damaged/);
	forgetSession();
	assert.match((loadSession(0) as { reason: string }).reason, /Not signed in/);
	assert.throws(() => saveSession('https://volley.example', 'volley_host=garbage'));
});

test('the expiry is read from the host session cookie', () => {
	assert.equal(cookieExpiry(cookie(1_790_000_000)), 1_790_000_000);
	assert.equal(cookieExpiry('volley_host=nope'), null);
});

test('the launch page escapes what it shows and warns to keep it off the projector', () => {
	const html = launchPage({ code: 'AB<1C', screen: 'https://v.example/run/AB1C?x="y"', join: 'https://v.example/j/AB1C', pairSvg: '<svg></svg>', items: 60, madeAt: new Date('2026-12-08T15:00:00Z') });
	assert.match(html, /AB&lt;1C/);
	assert.match(html, /x=&quot;y&quot;/);
	assert.match(html, /off the projector/);
	assert.match(html, /<svg><\/svg>/);
	assert.match(html, /60 items/);
});
