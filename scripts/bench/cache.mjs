// Stands in for Vercel's CDN cache on the benchmark server, between nginx (HTTPS and built files) and the app.
// It follows CDN-Cache-Control: fresh for s-maxage seconds, then for stale-while-revalidate seconds more the
// old copy is still served while one request fetches a new one in the background.
// Vercel keeps several separate copies. With 200 phones (67.6 state requests a second) its logs showed 20.6%,
// 24.5% and 29% of replies out of date (12 Oct, 7 Dec and 6 Dec 2026: docs/load-test-results.md). If N copies
// each serve a random 1/N of requests, the out-of-date share is 1 / (1 + 67.6 / N): N = 18, 22 and 28.
//   node cache.mjs <copies>    22 matches those logs; 1 is the best a cache with these rules can do
import { Agent, createServer, request } from 'node:http';

const copies = Number(process.argv[2] ?? 1);
const agent = new Agent({ keepAlive: true, maxSockets: 512 });
const shelf = new Map();

function askApp(incoming, body) {
	return new Promise((resolve, reject) => {
		const asked = request({ host: '127.0.0.1', port: 3000, agent, method: incoming.method, path: incoming.url, headers: incoming.headers }, async (response) => {
			const parts = [];
			for await (const part of response) parts.push(part);
			const headers = { ...response.headers };
			const rule = headers['cdn-cache-control'] ?? '';
			const seconds = (name) => Number(new RegExp(`${name}=(\\d+)`).exec(rule)?.[1] ?? 0);
			delete headers['cdn-cache-control'];
			delete headers['transfer-encoding'];
			delete headers.connection;
			delete headers['keep-alive'];
			resolve({ status: response.statusCode, headers, body: Buffer.concat(parts), fresh: seconds('s-maxage') * 1000, stale: seconds('stale-while-revalidate') * 1000 });
		});
		asked.on('error', reject);
		asked.end(body);
	});
}

createServer(async (incoming, outgoing) => {
	const send = ({ status, headers, body }, label, age) => outgoing.writeHead(status, { ...headers, 'content-length': body.length, 'x-vercel-cache': label, ...(age === undefined ? {} : { age: String(Math.floor(age / 1000)) }) }).end(incoming.method === 'HEAD' ? undefined : body);
	try {
		const parts = [];
		for await (const part of incoming) parts.push(part);
		if (incoming.method !== 'GET') return send(await askApp(incoming, Buffer.concat(parts)), 'MISS');
		const key = `${Math.floor(Math.random() * copies)} ${incoming.url}`;
		const kept = shelf.get(key);
		const age = kept ? Date.now() - kept.at : Infinity;
		const fetchNew = async () => {
			const reply = await askApp(incoming);
			if (reply.status === 200 && reply.fresh > 0 && !reply.headers['set-cookie']) shelf.set(key, { reply, at: Date.now() });
			return reply;
		};
		if (kept && age < kept.reply.fresh) return send(kept.reply, 'HIT', age);
		if (kept && age < kept.reply.fresh + kept.reply.stale) {
			send(kept.reply, 'STALE', age);
			if (!kept.refreshing) {
				kept.refreshing = true;
				await fetchNew().catch(() => undefined).finally(() => (kept.refreshing = false));
			}
			return;
		}
		send(await fetchNew(), 'MISS');
	} catch (error) {
		console.error(incoming.url, error.message);
		if (!outgoing.headersSent) outgoing.writeHead(502).end();
	}
}).listen(2999, '127.0.0.1');
console.log(`cache with ${copies} copies`);
