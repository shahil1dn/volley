// A room full of phones, using the same simulated phones as the 200-phone load test (scripts/lib/load-sim.ts),
// without that script's 500-phone limit or its Vercel checks: it only ever talks to the benchmark server.
//   node scripts/bench/crowd.ts --phones 200 [--minutes 4] [--seed 1]
// Prints what the phones saw and what the server spent.
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkStoredCounts, parseResultsCsv, percentile, summariseRoutes } from '../lib/load-report.ts';
import { DEFAULTS, runLoad } from '../lib/load-sim.ts';

const SITE = process.env.BENCH_SITE ?? 'https://volley.bench';
const { values } = parseArgs({ options: { phones: { type: 'string', default: '200' }, minutes: { type: 'string', default: '4' }, seed: { type: 'string', default: '1' }, out: { type: 'string' } } });
const phones = Number(values.phones);
const server = (path: string) => fetch(`${SITE.replace('https:', 'http:')}:3001${path}`).then((r) => r.json());

await server('/reset');
const cpuBefore = process.cpuUsage();
const began = performance.now();
const result = await runLoad({ ...DEFAULTS, base: new URL(SITE), login: { email: 'host@volley.bench', password: 'benchmark-only' }, phones, minutes: Number(values.minutes), seed: Number(values.seed), log: console.log });
const own = process.cpuUsage(cpuBefore);
const seconds = (performance.now() - began) / 1000;
const spent = await server('/');
type Row = [route: string, at: number, ms: number, connectionMs: number, databaseMs: number, status: number, bytes: number];
const inWindow = (spent.records as Row[]).filter(([, at]) => at >= result.window.startMs && at <= result.window.endMs);
const windowSeconds = (result.window.endMs - result.window.startMs) / 1000;

const routes: Record<string, object> = {};
for (const route of new Set(inWindow.map(([name]) => name))) {
	const rows = inWindow.filter(([name]) => name === route);
	const spread = (column: 2 | 3 | 4) => {
		const sorted = rows.map((row) => row[column]).sort((a, b) => a - b);
		return `${percentile(sorted, 50)!.toFixed(1)} / ${percentile(sorted, 95)!.toFixed(1)} / ${sorted.at(-1)!.toFixed(1)}`;
	};
	routes[route] = { calls: rows.length, 'a second': +(rows.length / windowSeconds).toFixed(2), 'whole ms': spread(2), 'waiting for a connection ms': spread(3), 'database ms': spread(4), errors: rows.filter((row) => row[5] >= 500).length };
}
const outcomes: Record<string, number> = {};
for (const submit of result.submits) outcomes[submit.outcome] = (outcomes[submit.outcome] ?? 0) + 1;
const slowedDown = result.submits.reduce((sum, submit) => sum + submit.rateLimited, 0);
const stateReplies = result.samples.filter((sample) => sample.route === 'state' && sample.at >= result.window.startMs - result.startedAtMs && sample.at <= result.window.endMs - result.startedAtMs);
const cache: Record<string, number> = {};
for (const sample of stateReplies) cache[sample.cache ?? '(none)'] = (cache[sample.cache ?? '(none)'] ?? 0) + 1;
const stored = result.csv === null ? null : checkStoredCounts(parseResultsCsv(result.csv), result.acked);

const report = {
	phones, minutes: Number(values.minutes), at: new Date(result.startedAtMs).toISOString(), windowSeconds, seen: summariseRoutes(result.samples), outcomes, slowedDown, cache,
	stateRequestsASecond: stateReplies.length / windowSeconds, stored, routes, notes: result.notes,
	serverCpuPercent: (100 * spent.cpuMs) / spent.wallMs, serverPeakMb: spent.peakRssMb, serverLagP99Ms: spent.lagP99Ms,
	phonesMachine: { cpuPercent: (100 * (own.user + own.system)) / 1e6 / seconds, lagP99Ms: result.eventLoop.p99Ms, lagMaxMs: result.eventLoop.maxMs },
};
const out = values.out ?? `bench-results/crowd-${phones}-${report.at.replace(/[:.]/g, '-')}.json`;
mkdirSync(out.replace(/\/[^/]*$/, ''), { recursive: true });
writeFileSync(out, JSON.stringify(report));
console.log(`\n${phones} phones for ${values.minutes} minutes. ${out}\nWhat the phones saw (ms):`);
console.table(Object.fromEntries(Object.entries(report.seen).map(([route, row]) => [route, { requests: row.count, p50: row.p50?.toFixed(0), p95: row.p95?.toFixed(0), worst: row.max?.toFixed(0), statuses: JSON.stringify(row.statuses) }])));
console.log('What reached the server (typical / 95% / worst):');
console.table(routes);
console.log(JSON.stringify({ outcomes, slowedDown, cache, stateRequestsASecond: report.stateRequestsASecond, stored, serverCpuPercent: report.serverCpuPercent, serverPeakMb: report.serverPeakMb, serverLagP99Ms: report.serverLagP99Ms, phonesMachine: report.phonesMachine, notes: result.notes }, null, 1));
