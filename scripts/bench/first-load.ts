// What a phone and the projector download the first time they open a room: real browser, empty cache, compressed.
// Runs on the phones machine, with a talk uploaded and started.    node scripts/bench/first-load.ts <room code>
import { chromium } from '@playwright/test';

const code = process.argv[2];
const SITE = process.env.BENCH_SITE ?? 'https://volley.bench';
const kindOf = (path: string) => (path.endsWith('.js') ? 'code' : path.endsWith('.css') ? 'styles' : /\.woff2?$/.test(path) ? 'fonts' : path.includes('/api/') ? 'room data' : /^\/(j|run)\//.test(path) ? 'page' : 'pictures and other');
const browser = await chromium.launch();
const rows: Record<string, object> = {};
for (const [name, path, viewport] of [['phone', `/j/${code}`, { width: 390, height: 844 }], ['projector', `/run/${code}`, { width: 1920, height: 1080 }]] as const) {
	const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
	const page = await context.newPage();
	const network = await context.newCDPSession(page);
	await network.send('Network.enable');
	const paths = new Map<string, string>();
	const kilobytes: Record<string, number> = {};
	let requests = 0;
	let total = 0;
	network.on('Network.responseReceived', (event) => paths.set(event.requestId, new URL(event.response.url).pathname));
	network.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
		const kind = kindOf(paths.get(requestId) ?? '');
		kilobytes[kind] = +((kilobytes[kind] ?? 0) + encodedDataLength / 1000).toFixed(1);
		total += encodedDataLength / 1000;
		requests++;
	});
	await page.goto(`${SITE}${path}`, { waitUntil: 'load' });
	await page.waitForTimeout(2000); // fonts and the first room data; less than a phone's 3 s between checks
	rows[name] = { requests, 'total KB': +total.toFixed(1), ...kilobytes };
	await context.close();
}
await browser.close();
console.table(rows);
