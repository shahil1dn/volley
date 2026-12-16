// What the laptop tool (scripts/talk/volley.ts) needs to talk to a Volley site as a host,
// kept apart from the command line so it can be tested.
//
// The host signs in once, in their own terminal; the tool keeps the 12-hour host session
// it gets back in a private file outside the repo (HOST_FILE), never the password. After
// that, anyone at that terminal (the host, or a coding agent working for them) can upload and
// start sessions until it runs out, then the host signs in again.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { brand } from '../../src/lib/brand.ts';
import { palette, themeCss } from '../../src/lib/theme.ts';
import { writePrivate } from './private-file.ts';

export const STATE_DIR = process.env.VOLLEY_HOME || join(homedir(), '.volley');
export const HOST_FILE = join(STATE_DIR, 'host-session.json');

type SavedSession = { site: string; cookie: string; expires: number };

/** When a host session cookie (`volley_host=<user>.<expiry>.<sig>`) runs out, in unix seconds; null if unreadable. */
export function cookieExpiry(cookie: string): number | null {
	const value = cookie.replace(/^volley_host=/, '').split(';')[0];
	const expires = value.split('.')[1];
	return expires && /^\d{1,12}$/.test(expires) ? Number(expires) : null;
}

export function saveSession(site: string, cookie: string): SavedSession {
	const expires = cookieExpiry(cookie);
	if (expires === null) throw new Error('The site sent a sign-in this tool cannot read.');
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	const saved = { site, cookie: cookie.split(';')[0], expires };
	writePrivate(HOST_FILE, JSON.stringify(saved) + '\n');
	return saved;
}

/** The saved sign-in, or why there isn't a usable one. */
export function loadSession(nowSeconds: number): { ok: true; saved: SavedSession } | { ok: false; reason: string } {
	if (!existsSync(HOST_FILE)) return { ok: false, reason: 'Not signed in.' };
	try {
		const saved = JSON.parse(readFileSync(HOST_FILE, 'utf8')) as SavedSession;
		if (typeof saved.site !== 'string' || typeof saved.cookie !== 'string' || typeof saved.expires !== 'number') {
			return { ok: false, reason: 'The saved sign-in is damaged.' };
		}
		// A minute's margin, so an upload doesn't start on a sign-in about to run out.
		if (saved.expires - 60 <= nowSeconds) return { ok: false, reason: 'The sign-in has run out (it lasts 12 hours).' };
		return { ok: true, saved };
	} catch {
		return { ok: false, reason: 'The saved sign-in is damaged.' };
	}
}

export function forgetSession() {
	rmSync(HOST_FILE, { force: true });
}

// The sign-in page's messages, found in the page it sends back, so they must match
// src/routes/+page.server.ts word for word.
const SIGN_IN_MESSAGES = [
	'Email or password is incorrect.',
	'Too many attempts. Wait 15 minutes, then try again.',
	'Sign-in is unavailable. Try again shortly.',
	"That account isn't a host on this Volley.",
	'Enter your email and password.',
];

/** Signs in through the site's own sign-in form. Returns the host session cookie. */
export async function signIn(site: string, email: string, password: string): Promise<string> {
	const response = await fetch(`${site}/`, {
		method: 'POST',
		redirect: 'manual',
		// SvelteKit refuses a form posted from another site; this one says it's from the site itself.
		// It also answers a form as data (HTTP 200 even on success) unless the caller asks for a page,
		// and Node's fetch asks for anything: asking for a page gets the real 303 and its cookie.
		headers: { 'content-type': 'application/x-www-form-urlencoded', origin: site, accept: 'text/html' },
		body: new URLSearchParams({ email, password }),
	});
	const cookie = response.headers.getSetCookie().find((c) => c.startsWith('volley_host='));
	if (response.status === 303 && cookie) return cookie;
	const text = await response.text();
	const message = SIGN_IN_MESSAGES.find((m) => text.includes(m));
	throw new Error(`Sign-in failed: ${message ?? `the site answered ${response.status}`}`);
}

/** One call to the site as the signed-in host. A sign-in that has stopped working is said plainly. */
export async function hostCall<T>(saved: SavedSession, path: string, body?: unknown): Promise<{ status: number; data: T }> {
	const response = await fetch(`${saved.site}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		redirect: 'manual',
		headers: { cookie: saved.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (response.status === 401 || response.status === 303) {
		throw new Error('The saved sign-in no longer works (signed out, or the password was reset). Sign in again.');
	}
	return { status: response.status, data: (await response.json().catch(() => ({}))) as T };
}

export const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The launch page, a file opened on the host's laptop: the big-screen link and room code, and the
 *  phone QR code. It is never meant for the projector, and says so. */
export function launchPage(input: { code: string; screen: string; join: string; pairSvg: string; items: number | null; madeAt: Date }): string {
	const until = new Date(input.madeAt.getTime() + 10 * 60 * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Volley ${escapeHtml(input.code)}: launch</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${themeCss(palette(brand.colours))}
body{margin:0;font:18px/1.5 system-ui,sans-serif;background:var(--paper);color:var(--ink)}
main{max-width:980px;margin:0 auto;padding:40px 24px;display:grid;gap:24px;grid-template-columns:1fr 1fr}
h1{grid-column:1/-1;margin:0;font-size:28px}
section{background:var(--surface);border-radius:16px;padding:24px}
h2{margin:0 0 8px;font-size:20px;color:var(--accent)}
.code{font-size:56px;font-weight:700;letter-spacing:.08em;margin:8px 0}
.link{font-size:20px;word-break:break-all}
.qr{background:#fff;border-radius:12px;padding:12px;width:260px}
.qr svg{display:block;width:100%;height:auto}
.warn{grid-column:1/-1;margin:0;padding:12px 16px;border:2px solid var(--accent);border-radius:12px}
</style></head><body><main>
<h1>Session ${escapeHtml(input.code)} is ready${input.items === null ? '' : `: ${input.items} items`}</h1>
<section><h2>The big screen</h2>
<p>Open this on the computer the projector shows, full screen (F11 on Windows, Ctrl+Cmd+F on a Mac). No sign-in, nothing to type.</p>
<p class="link">${escapeHtml(input.screen)}</p>
<p>Room code</p><p class="code">${escapeHtml(input.code)}</p>
<p>The audience joins at ${escapeHtml(input.join)} or scans the code on the big screen.</p></section>
<section><h2>Your phone (the remote)</h2>
<div class="qr" role="img" aria-label="QR code to control this session">${input.pairSvg}</div>
<p>Scan it: your phone opens the controls, no password. Works until ${until}. Then ask for a fresh one.</p>
<p>Press <b>Start session</b> on your phone when you begin.</p></section>
<p class="warn">Keep this window off the projector: whoever scans that QR code drives the room.</p>
</main></body></html>
`;
}
