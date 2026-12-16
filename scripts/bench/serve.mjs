// Runs Volley's production build (the same function Vercel runs) on the benchmark server, and times it.
// Vercel hands that function a web Request and takes a web Response; this does the same from a plain
// Node server. One process stands for one function instance.
//   node serve.mjs <app dir>
// Timings for every request are kept in memory and read (or cleared) at http://10.0.0.4:3001.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';

const bundle = join(process.argv[2], '.vercel/output/functions/![-]/catchall.func');
const requestTimes = new AsyncLocalStorage();

// The app's own copy of the database driver, timed from outside: how long a request waits for one of the
// app's few connections, and how long the database then takes to answer.
const pg = createRequire(join(bundle, 'package.json'))('pg');
const connect = pg.Pool.prototype.connect;
pg.Pool.prototype.connect = function (callback) {
	const times = requestTimes.getStore();
	const asked = performance.now();
	const note = () => times && (times.connection += performance.now() - asked);
	if (!callback) return connect.call(this).finally(note);
	return connect.call(this, (...result) => {
		note();
		callback(...result);
	});
};
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (text, values, callback) {
	const times = requestTimes.getStore();
	const asked = performance.now();
	const note = () => times && (times.database += performance.now() - asked);
	if (typeof callback === 'function') {
		return query.call(this, text, values, (...result) => {
			note();
			callback(...result);
		});
	}
	const sent = query.call(this, text, values, callback);
	if (typeof sent?.then === 'function') sent.then(note, note);
	return sent;
};

const { default: app } = await import(join(bundle, '.svelte-kit/vercel-tmp/index.js'));

let records = [];
let cpuFrom = process.cpuUsage();
let since = performance.now();
let peakRss = 0;
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage.rss())), 250).unref();

const routeOf = (method, path) => `${method} ${path.replace(/^\/(api\/r|run|j)\/[A-Z0-9]{5}/, '/$1/CODE').replace(/\/slide\/\d+$/, '/slide/N')}`;

createServer(async (incoming, outgoing) => {
	const started = performance.now();
	const times = { connection: 0, database: 0 };
	const path = incoming.url.split('?')[0];
	const request = new Request(`https://${incoming.headers.host}${incoming.url}`, {
		method: incoming.method,
		headers: Object.entries(incoming.headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map((one) => [name, one]) : [[name, value]])),
		...(incoming.method === 'GET' || incoming.method === 'HEAD' ? {} : { body: Readable.toWeb(incoming), duplex: 'half' }),
	});
	let status = 500;
	let bytes = 0;
	try {
		const response = await requestTimes.run(times, () => app.fetch(request));
		status = response.status;
		const body = Buffer.from(await response.arrayBuffer());
		bytes = body.length;
		const headers = {};
		for (const [name, value] of response.headers) if (name !== 'set-cookie') headers[name] = value;
		const cookies = response.headers.getSetCookie();
		if (cookies.length > 0) headers['set-cookie'] = cookies;
		outgoing.writeHead(status, headers).end(body);
	} catch (error) {
		console.error(path, error.message);
		outgoing.writeHead(500).end();
	}
	records.push([routeOf(incoming.method, path), performance.timeOrigin + started, performance.now() - started, times.connection, times.database, status, bytes]);
}).listen(3000, '127.0.0.1');

createServer((incoming, outgoing) => {
	const cpu = process.cpuUsage(cpuFrom);
	const body = JSON.stringify({
		columns: ['route', 'at', 'ms', 'connectionMs', 'databaseMs', 'status', 'bytes'], records,
		cpuMs: (cpu.user + cpu.system) / 1000, wallMs: performance.now() - since, peakRssMb: peakRss / 1e6,
		lagP99Ms: lag.percentile(99) / 1e6, lagMaxMs: lag.max / 1e6,
	});
	if (incoming.url === '/reset') {
		records = [];
		cpuFrom = process.cpuUsage();
		since = performance.now();
		peakRss = 0;
		lag.reset();
	}
	outgoing.writeHead(200, { 'content-type': 'application/json' }).end(body);
}).listen(3001, '0.0.0.0');
console.log('Volley is up');
process.on('SIGTERM', () => process.exit(0)); // lets --cpu-prof write its file
