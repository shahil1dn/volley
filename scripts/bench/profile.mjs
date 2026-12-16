// Adds up a processor profile (deploy.sh run with PROFILE=1, then stop the server) by whose code was running.
//   node scripts/bench/profile.mjs ~/profiles/<file>.cpuprofile
import { readFileSync } from 'node:fs';

const profile = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const spent = new Map();
profile.samples.forEach((id, index) => spent.set(id, (spent.get(id) ?? 0) + profile.timeDeltas[index]));
function ownerOf({ functionName, url }) {
	if (functionName === '(garbage collector)') return 'clearing memory';
	if (url.includes('bench/serve.mjs')) return 'the benchmark itself';
	const packageName = /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(url)?.[1];
	if (packageName) return `package ${packageName}`;
	return url === '' || url.startsWith('node:') ? 'Node itself' : 'Volley and SvelteKit, built together';
}
const add = (totals, name, micros) => (totals[name] = (totals[name] ?? 0) + micros);
const owners = {};
const functions = {};
for (const { id, callFrame } of profile.nodes) {
	if (callFrame.functionName === '(idle)') continue;
	const micros = spent.get(id) ?? 0;
	add(owners, ownerOf(callFrame), micros);
	add(functions, `${callFrame.functionName || '(unnamed)'} ${callFrame.url.split('/').slice(-2).join('/')}:${callFrame.lineNumber}`, micros);
}
const busy = Object.values(owners).reduce((a, b) => a + b, 0);
const show = (totals) => Object.entries(totals).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, micros]) => `${((100 * micros) / busy).toFixed(1)}%  ${name}`).join('\n');
console.log(`Busy for ${(busy / 1e6).toFixed(1)} s\n\nWhose code\n${show(owners)}\n\nBusiest functions\n${show(functions)}`);
