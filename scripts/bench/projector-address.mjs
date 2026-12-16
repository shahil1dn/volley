// Compares the shared room address with the projector's own (ADR-025) behind the stand-in for Vercel's saved copies
// and a tiny fake app: how long a projector takes to hear of a press in a room of 15 phones, and how many requests
// reach the app as more people open the public big-screen page. No database and no browser, about four minutes.
//   node scripts/bench/projector-address.mjs
import { spawn } from 'node:child_process';
import { Agent, createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { projectorStateUrl } from '../../src/lib/room-client.ts';

const ROOMS = 40, PRESSES = 12, PHONES = 15, APP_MS = 4;
const versions = new Map();
let reachedApp = 0;
const app = createServer((incoming, outgoing) => {
	reachedApp++;
	const body = JSON.stringify({ version: versions.get(incoming.url.split('/')[3]) ?? 0 });
	setTimeout(() => outgoing.writeHead(200, { 'content-type': 'application/json', 'cdn-cache-control': 'public, s-maxage=1, stale-while-revalidate=60' }).end(body), APP_MS);
}).listen(3000, '127.0.0.1');
const cache = spawn(process.execPath, [fileURLToPath(new URL('./cache.mjs', import.meta.url)), '22'], { stdio: 'ignore' });

const agent = new Agent({ keepAlive: true, maxSockets: 500 });
const versionAt = (path) => new Promise((resolve, reject) => {
	request({ host: '127.0.0.1', port: 2999, path, agent }, async (response) => {
		let text = '';
		for await (const part of response) text += part;
		resolve(JSON.parse(text).version);
	}).on('error', reject).end();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const addresses = { shared: (code) => `/api/r/${code}/state`, projector: projectorStateUrl };

async function delays(name) {
	const waits = [];
	await Promise.all(Array.from({ length: ROOMS }, async (_, index) => {
		const code = `${name}${index}`;
		const timers = [];
		const poll = async (check, everyMs) => {
			await sleep(Math.random() * everyMs);
			timers.push(setInterval(check, everyMs));
		};
		let pressed = 0, pressedAt = 0, heard = () => {};
		for (let phone = 0; phone < PHONES; phone++) poll(() => versionAt(addresses.shared(code)), 3000);
		poll(async () => (await versionAt(addresses[name](code, Date.now()))) === pressed && heard(), 1000);
		await sleep(5000);
		while (pressed < PRESSES) {
			await sleep(1000 + Math.random() * 2000);
			versions.set(code, ++pressed);
			pressedAt = performance.now();
			await new Promise((resolve) => (heard = resolve));
			waits.push(performance.now() - pressedAt);
		}
		timers.forEach(clearInterval);
	}));
	waits.sort((a, b) => a - b);
	const at = (share) => Math.round(waits[Math.ceil(waits.length * share) - 1]);
	return { presses: waits.length, 'typical ms': at(0.5), '1 in 20 at least': at(0.95), worst: at(1) };
}

async function requestsASecond(name, viewers) {
	const timers = [];
	for (let viewer = 0; viewer < viewers; viewer++) {
		const clockError = (Math.random() - 0.5) * 200;
		setTimeout(() => timers.push(setInterval(() => versionAt(addresses[name](`${name}${viewers}viewers`, Date.now() + clockError)), 1000)), Math.random() * 1000);
	}
	await sleep(4000);
	const before = reachedApp;
	await sleep(15_000);
	timers.forEach(clearInterval);
	const each = (reachedApp - before) / 15;
	await sleep(300);
	return +each.toFixed(1);
}

await sleep(1000);
console.log('From a press to the projector hearing of it (drawing not included)');
console.table({ shared: await delays('shared'), projector: await delays('projector') });
const reaching = {};
for (const viewers of [1, 10, 50, 200, 500]) reaching[viewers] = { shared: await requestsASecond('shared', viewers), projector: await requestsASecond('projector', viewers), 'no saved copies': viewers };
console.log('Big screens open, and requests reaching the app each second');
console.table(reaching);
cache.kill();
app.close();
process.exit();
