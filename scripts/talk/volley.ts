// The laptop tool: build a talk, look at it, upload it as one Volley session, start it,
// and hand the host the big-screen link and the phone QR code. Made so a coding agent on the
// host's laptop can run every step except signing in, which the host does once:
//
//   node scripts/talk/volley.ts login --site https://<volley address>   (the host, in their terminal)
//   node scripts/talk/volley.ts whoami                     is there a usable sign-in, and until when
//   node scripts/talk/volley.ts check   <talk folder>      build it and list any problem
//   node scripts/talk/volley.ts preview <talk folder>      a picture of every slide, to look at before uploading
//   node scripts/talk/volley.ts upload  <talk folder>      upload as one session; opens the launch page
//   node scripts/talk/volley.ts phone   <code>             a fresh launch page with a new phone QR code
//   node scripts/talk/volley.ts status  <code>             where the session is: started?, which step
//   node scripts/talk/volley.ts start   <code>             start it (the same as Start session on the phone)
//   node scripts/talk/volley.ts logout                     forget the saved sign-in
//
// Options: --assets <folder> (a talk's pictures, default static/talks/<talk folder name>),
// --json (one JSON object on stdout, for an agent), --no-open (don't open the launch page).
//
// The password is typed by the host and never stored. The saved sign-in is the site's own
// 12-hour host session, in ~/.volley/host-session.json (private to this user, outside the
// repo). The launch page and the phone QR code are for the laptop only, never the projector.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import QRCode from 'qrcode';
import { buildTalk, type Activity, type BuiltTalk } from '../lib/talk.ts';
import { escapeHtml, forgetSession, hostCall, HOST_FILE, launchPage, loadSession, saveSession, signIn, STATE_DIR } from '../lib/volley-client.ts';
import { brand } from '../../src/lib/brand.ts';
import { palette } from '../../src/lib/theme.ts';
import { slideDocument, SLIDE_HEIGHT, SLIDE_WIDTH } from '../../src/lib/slide.ts';
import { parseSessionJson } from '../../src/lib/server/session-json.ts';

const args = process.argv.slice(2);
const [command, ...rest] = args;
const flag = (name: string) => rest.includes(name);
const option = (name: string) => {
	const at = rest.indexOf(name);
	return at === -1 ? undefined : rest[at + 1];
};
const positional = rest.find((arg, i) => !arg.startsWith('--') && !(rest[i - 1]?.startsWith('--') && !['--json', '--no-open'].includes(rest[i - 1])));
const asJson = flag('--json');
const now = () => Math.floor(Date.now() / 1000);

function done(result: Record<string, unknown>, text: string): never {
	console.log(asJson ? JSON.stringify(result, null, 2) : text);
	process.exit(0);
}
function fail(message: string, extra: Record<string, unknown> = {}): never {
	if (asJson) console.log(JSON.stringify({ ok: false, message, ...extra }, null, 2));
	else console.error(message);
	process.exit(1);
}

function ask(question: string, hidden = false): Promise<string> {
	return new Promise((resolvePromise) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
		if (hidden) {
			(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
				if (s.startsWith(question)) process.stdout.write(question);
			};
		}
		rl.question(question, (answer) => {
			rl.close();
			if (hidden) process.stdout.write('\n');
			resolvePromise(answer.trim());
		});
	});
}

function signedIn() {
	const session = loadSession(now());
	if (!session.ok) {
		fail(`${session.reason} Ask the host to run this in their own terminal, then try again:\n  node scripts/talk/volley.ts login --site https://<volley address>`, { needsLogin: true });
	}
	return session.saved;
}

function build(folder: string): BuiltTalk {
	if (!folder || !existsSync(folder)) fail(`No talk folder at ${folder ?? '(none given)'}.`);
	const deckDir = existsSync(join(folder, 'deck')) ? join(folder, 'deck') : folder;
	const deck = JSON.parse(readFileSync(join(deckDir, 'deck.json'), 'utf8')) as { order: string[] };
	const css = existsSync(join(deckDir, 'deck.css')) ? readFileSync(join(deckDir, 'deck.css'), 'utf8') : '';
	const slides = new Map<string, string>();
	const slidesDir = join(deckDir, 'slides');
	for (const file of existsSync(slidesDir) ? readdirSync(slidesDir) : []) {
		if (file.endsWith('.html')) slides.set(basename(file, '.html'), readFileSync(join(slidesDir, file), 'utf8'));
	}
	// Stylesheets a slide may ask for by name.
	const styles = new Map<string, string>();
	for (const file of readdirSync(deckDir)) {
		if (file.endsWith('.css')) styles.set(file, readFileSync(join(deckDir, file), 'utf8'));
	}
	const activitiesFile = join(folder, 'activities.json');
	const activities: Activity[] = existsSync(activitiesFile) ? JSON.parse(readFileSync(activitiesFile, 'utf8')) : [];
	const assets = new Map<string, string>();
	const assetDir = option('--assets') ?? join('static', 'talks', basename(resolve(folder)).replace(/-\d{4}-\d{2}-\d{2}$/, ''));
	const url = '/' + assetDir.replace(/^\.?\/?static\//, '').replace(/\/$/, '');
	for (const file of existsSync(assetDir) ? readdirSync(assetDir) : []) {
		if (file.startsWith('.')) continue;
		const stem = basename(file, extname(file));
		assets.set(`/_blob/${stem}`, `${url}/${file}`);
		assets.set(stem, `${url}/${file}`);
		assets.set(`assets/${file}`, `${url}/${file}`);
	}
	const built = buildTalk({ order: deck.order, slides, css, activities, assets, styles });
	// The same checks the upload runs, so a talk that passes check isn't refused at upload.
	const server = parseSessionJson({ items: built.items });
	if (!server.ok) built.problems.push(server.message);
	return built;
}

function summary(built: BuiltTalk) {
	const slides = built.items.filter((item) => item.type === 'slide').length;
	return { items: built.items.length, slides, activities: built.items.length - slides, missingPictures: built.missingAssets, problems: built.problems };
}

function openFile(path: string) {
	if (flag('--no-open')) return;
	const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
	try {
		spawn(opener, [path], { detached: true, stdio: 'ignore' }).unref();
	} catch {
		// No opener: the path is printed anyway.
	}
}

async function writeLaunch(code: string, screen: string, join_: string, pair: string, items: number | null) {
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	const file = `${STATE_DIR}/launch-${code}.html`;
	const pairSvg = await QRCode.toString(pair, { type: 'svg', margin: 1 });
	writeFileSync(file, launchPage({ code, screen, join: join_, pairSvg, items, madeAt: new Date() }), { mode: 0o600 });
	openFile(file);
	return file;
}

// Serves the repo's static/ folder, so a slide's fonts and pictures load as they will on the site.
async function staticServer(): Promise<{ origin: string; close: () => void }> {
	const root = resolve('static');
	const types: Record<string, string> = { '.woff2': 'font/woff2', '.otf': 'font/otf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.gif': 'image/gif' };
	const server = createServer((req, res) => {
		const path = resolve(root, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
		if (!path.startsWith(root + '/') || !existsSync(path)) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream', 'access-control-allow-origin': '*' }).end(readFileSync(path));
	});
	await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
	const { port } = server.address() as { port: number };
	return { origin: `http://127.0.0.1:${port}`, close: () => server.close() };
}

switch (command) {
	case 'login': {
		const site = option('--site')?.replace(/\/$/, '');
		if (!site || !/^https?:\/\//.test(site)) fail('Usage: node scripts/talk/volley.ts login --site https://<volley address>');
		// The password goes in this request, so only a local test server may use plain http.
		if (!/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)/.test(site)) fail('Sign in over https only (plain http is for a local test server).');
		if (!process.stdin.isTTY) fail('Sign in from your own terminal: this asks for your password, which is never stored.');
		const email = process.env.VOLLEY_EMAIL || (await ask('Host email: '));
		const password = await ask('Password: ', true);
		try {
			const saved = saveSession(site, await signIn(site, email, password));
			done({ ok: true, site, until: new Date(saved.expires * 1000).toISOString() }, `Signed in to ${site} until ${new Date(saved.expires * 1000).toLocaleString('en-GB')}. This computer can now upload and start sessions.`);
		} catch (error) {
			fail((error as Error).message);
		}
	}
	case 'logout': {
		forgetSession();
		done({ ok: true }, 'Signed out on this computer.');
	}
	case 'whoami': {
		const session = loadSession(now());
		if (!session.ok) fail(session.reason, { needsLogin: true });
		const until = new Date(session.saved.expires * 1000);
		done({ ok: true, site: session.saved.site, until: until.toISOString(), file: HOST_FILE }, `Signed in to ${session.saved.site} until ${until.toLocaleString('en-GB')}.`);
	}
	case 'check': {
		const built = build(positional!);
		const result = summary(built);
		const lines = [`${result.items} items: ${result.slides} slides and ${result.activities} activities.`];
		for (const src of result.missingPictures) lines.push(`Missing picture (left out): ${src}`);
		for (const problem of result.problems) lines.push(`Problem: ${problem}`);
		if (result.problems.length > 0) fail(lines.join('\n'), result);
		done({ ok: true, ...result }, lines.join('\n'));
	}
	case 'preview': {
		const built = build(positional!);
		const out = resolve(option('--out') ?? join(STATE_DIR, 'preview', basename(resolve(positional!))));
		mkdirSync(out, { recursive: true });
		const server = await staticServer();
		const { chromium } = await import('@playwright/test').catch(() => fail('Preview needs Playwright: run npm install, then npx playwright install chromium.'));
		const browser = await chromium.launch();
		const page = await browser.newPage({ viewport: { width: SLIDE_WIDTH, height: SLIDE_HEIGHT } });
		const overflowing: string[] = [];
		const cards: string[] = [];
		for (const [i, item] of built.items.entries()) {
			const n = String(i + 1).padStart(3, '0');
			if (item.type !== 'slide') {
				cards.push(`<figure class="act"><div>${escapeHtml(String(item.type).replace('_', ' '))}<br><b>${escapeHtml(item.prompt)}</b></div><figcaption>${n}</figcaption></figure>`);
				continue;
			}
			await page.setContent(slideDocument(item.html, server.origin), { waitUntil: 'networkidle' });
			const size = await page.evaluate(() => {
				const s = document.querySelector('section');
				return s ? [s.scrollWidth, s.scrollHeight] : [0, 0];
			});
			if (size[0] > SLIDE_WIDTH || size[1] > SLIDE_HEIGHT) overflowing.push(`${n} ${item.prompt}`);
			await page.screenshot({ path: join(out, `${n}.png`) });
			cards.push(`<figure><img src="${n}.png" alt=""><figcaption>${n} · ${escapeHtml(item.prompt)}</figcaption></figure>`);
		}
		await browser.close();
		server.close();
		const { accent, onAccent } = palette(brand.colours);
		writeFileSync(
			join(out, 'index.html'),
			`<!doctype html><meta charset="utf-8"><title>Preview</title><style>body{font:14px system-ui;background:#222;color:#eee;margin:16px}main{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}figure{margin:0}img{width:100%;display:block}.act div{aspect-ratio:16/9;display:grid;place-items:center;text-align:center;background:${accent};color:${onAccent};padding:8px}</style><main>${cards.join('')}</main>`,
		);
		const result = { ok: true, ...summary(built), folder: out, overflowing };
		openFile(join(out, 'index.html'));
		done(result, [`Pictures of every slide are in ${out} (open index.html).`, ...overflowing.map((s) => `Doesn't fit the screen: ${s}`)].join('\n'));
	}
	case 'upload': {
		const saved = signedIn();
		const built = build(positional!);
		if (built.problems.length > 0) fail(`Not uploaded. Fix these first:\n${built.problems.join('\n')}`, summary(built));
		const { status, data } = await hostCall<{ status?: string; message?: string; code?: string; screen?: string; control?: string; join?: string; pair?: string }>(saved, '/api/host/sessions', { items: built.items });
		if (status !== 200 || data.status !== 'ok' || !data.code) fail(`Upload refused (${status}): ${data.message ?? data.status ?? 'no reason given'}`);
		const launch = await writeLaunch(data.code, data.screen!, data.join!, data.pair!, built.items.length);
		done(
			{ ok: true, code: data.code, screen: data.screen, join: data.join, control: data.control, launchPage: launch, ...summary(built) },
			`Session ${data.code} is uploaded (${built.items.length} items) and waiting on its first item.\nBig screen: ${data.screen}\nThe launch page with the phone QR code is open on this laptop: ${launch}`,
		);
	}
	case 'phone': {
		const saved = signedIn();
		const code = (positional ?? '').toUpperCase();
		const { status, data } = await hostCall<{ status?: string; link?: string }>(saved, '/api/host/pair', { code });
		if (status !== 200 || !data.link) fail(data.status === 'not_found' ? `${code} isn't one of your sessions.` : data.status === 'ended' ? `${code} has ended.` : `No phone link (${status}).`);
		const launch = await writeLaunch(code, `${saved.site}/run/${code}`, `${saved.site}/j/${code}`, data.link, null);
		done({ ok: true, code, launchPage: launch }, `A fresh phone QR code for ${code} is open on this laptop: ${launch}`);
	}
	case 'status': {
		const saved = signedIn();
		const code = (positional ?? '').toUpperCase();
		const { status, data } = await hostCall<{ status?: string; currentPosition?: number; itemCount?: number; itemState?: string; item?: { type: string; settings: { prompt?: string } } }>(saved, `/api/r/${code}/host`);
		if (status !== 200) fail(`${code} isn't one of your sessions.`);
		const where = `${(data.currentPosition ?? 0) + 1} of ${data.itemCount}`;
		done({ ok: true, code, ...data }, `${code}: ${data.status}, step ${where}: ${data.item?.type} "${data.item?.settings.prompt ?? ''}"`);
	}
	case 'start': {
		const saved = signedIn();
		const code = (positional ?? '').toUpperCase();
		const { status, data } = await hostCall<{ status?: string }>(saved, `/api/r/${code}/host`, { action: 'start' });
		if (status === 409) fail(`${code} has already started.`);
		if (status !== 200) fail(`Couldn't start ${code} (${data.status ?? status}).`);
		done({ ok: true, code }, `${code} is live. Use the phone to move through it.`);
	}
	default:
		fail(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 20).filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
}
