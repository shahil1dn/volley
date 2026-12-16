// Turns the raw results of compare.sh into the figures and pictures the before-and-after report uses.
//   node scripts/bench/compare-report.ts <folder holding old/ and new/> <folder for figures and pictures>
// Each version's three runs are pooled before any figure is taken, as in report.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { percentile } from '../lib/load-report.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error('Say where the results are and where the figures go');
const VERSIONS = ['old', 'new'] as const;
type Version = (typeof VERSIONS)[number];
const load = (version: Version, name: string) => JSON.parse(readFileSync(`${from}/${version}/${name}.json`, 'utf8'));
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const runs = [1, 2, 3];

type Timed = { slide?: boolean; shown: boolean; total: number; phoneSaysSent: number; oldCopyServed: number; waitForNextCheck: number };
const SETS: Record<string, string[]> = {
	'slides, 15 phones': runs.map((n) => `slides-room15-${n}`),
	'slides, 50 phones': ['slides-room50'],
	'slides, 200 phones': ['slides-room200'],
	'slides, 0 phones': ['slides-room0'],
	'slides, 15 phones, one saved copy': ['slides-one-copy'],
	'answers, 15 phones': runs.map((n) => `answers-room15-${n}`),
	'open, 15 phones': runs.map((n) => `open-room15-${n}`),
};
function spread(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	return { timed: sorted.length, typical: Math.round(percentile(sorted, 50)!), 'slowest 5% at least': Math.round(percentile(sorted, 95)!), worst: Math.round(sorted.at(-1)!), mean: Math.round(sum(sorted) / sorted.length) };
}
const everyDelay = ['version,set,run,total ms'];
const totals: Record<string, Record<Version, number[]>> = {};
const delays: Record<string, Record<Version, ReturnType<typeof spread> & { missed: number }>> = {};
const sent = {} as Record<Version, ReturnType<typeof spread>>;
const oldCopies = {} as Record<Version, number>;
for (const [set, files] of Object.entries(SETS)) {
	for (const version of VERSIONS) {
		const rows = files.flatMap((file) => (load(version, file).results as Timed[]).filter((row) => row.slide !== false).map((row) => ({ file, row })));
		const shown = rows.filter(({ row }) => row.shown);
		for (const { file, row } of shown) everyDelay.push(`${version},"${set}",${file},${Math.round(row.total)}`);
		(totals[set] ??= {} as Record<Version, number[]>)[version] = shown.map(({ row }) => row.total);
		(delays[set] ??= {} as (typeof delays)[string])[version] = { ...spread(totals[set][version]), missed: rows.length - shown.length };
		if (set === 'answers, 15 phones') sent[version] = spread(shown.map(({ row }) => row.phoneSaysSent));
		if (set === 'slides, 15 phones') oldCopies[version] = Math.round(sum(shown.map(({ row }) => row.oldCopyServed)) / shown.length);
	}
}

type Check = { name: string; found: number; expected: number };
const crowds = Object.fromEntries(VERSIONS.map((version) => {
	const three = runs.map((n) => load(version, `crowd-2000-${n}`));
	const count = (outcome: string) => sum(three.map((run) => run.outcomes[outcome] ?? 0));
	const tried = sum(three.flatMap((run) => Object.values(run.outcomes) as number[]));
	const toldNo = (kind: string) => sum(three.map((run) => sum((run.stored.checks as Check[]).filter((check) => check.name.startsWith(kind)).map((check) => check.found - check.expected))));
	return [version, {
		tried, refused: count('rate_limited'), 'refused %': +((100 * count('rate_limited')) / tried).toFixed(1),
		'refused %, each run': three.map((run) => ((100 * run.outcomes.rate_limited) / sum(Object.values(run.outcomes))).toFixed(1)).join(' / '),
		'saved but told no: words': toldNo('words'), votes: toldNo('votes'), questions: toldNo('questions'), upvotes: toldNo('upvotes'),
		'server CPU %, each run': three.map((run) => run.serverCpuPercent.toFixed(1)).join(' / '),
	}];
}));
const appChecks = Object.fromEntries([['15', 'slides-room15-1', 'slides-room15-2', 'slides-room15-3'], ['50', 'slides-room50'], ['200', 'slides-room200']].map(([phones, ...files]) => [`${phones} phones`, Object.fromEntries(VERSIONS.map((version) => {
	const servers = files.map((file) => load(version, file).server);
	return [version, +(sum(servers.map((server) => (server.records as [string][]).filter(([route]) => route === 'GET /api/r/CODE/state').length)) / (sum(servers.map((server) => server.wallMs)) / 1000)).toFixed(1)];
}))]));

const flat = Object.entries(delays).flatMap(([set, both]) => VERSIONS.map((version) => [`${set}: ${version}`, both[version]]));
console.log('Delays, milliseconds, repeated runs pooled');
console.table(Object.fromEntries(flat));
console.log('Phone says "Sent", milliseconds');
console.table(sent);
console.log('Average milliseconds of a slide\'s delay spent on an out-of-date saved copy, 15 phones');
console.table(oldCopies);
console.log('2,000 phones, three four-minute runs added together');
console.table(crowds);
console.log('Checks of the room that reached the app, a second');
console.table(appChecks);
writeFileSync(`${to}/figures.json`, JSON.stringify({ delays, sent, oldCopies, crowds, appChecks }, null, 1) + '\n');
writeFileSync(`${to}/delays.csv`, everyDelay.join('\n') + '\n');

// ---- pictures ----
const [BEFORE, AFTER] = ['#f47230', '#257de0'];
const colour: Record<Version, string> = { old: BEFORE, new: AFTER };
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const css = `*{box-sizing:border-box;margin:0}body{background:#fff;color:#191919;font:15px/1.4 system-ui,sans-serif;padding:32px 36px;width:960px}h1{font-size:21px;font-weight:650}p{color:#666;margin:4px 0 20px}
.key{display:flex;gap:20px;margin-bottom:14px;font-size:14px;color:#444}.key i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:7px;vertical-align:-1px}text{font:14px system-ui,sans-serif;fill:#191919}.quiet{fill:#666}.foot{margin:14px 0 0;font-size:13px}svg{display:block;overflow:visible}`;
const key = `<div class="key"><span><i style="background:${BEFORE}"></i>Before</span><span><i style="background:${AFTER}"></i>After</span></div>`;

const ROWS: [name: string, note: string, set: string][] = [
	['Next pressed → slide on projector', '15 phones', 'slides, 15 phones'],
	['The same, 50 phones', '', 'slides, 50 phones'],
	['The same, 200 phones', '', 'slides, 200 phones'],
	['Send pressed → answer on projector', '15 phones', 'answers, 15 phones'],
	['Question opened → on a phone', '15 phones, not changed yet', 'open, 15 phones'],
];
const left = 270, wide = 470, rowHeight = 68, most = 4500;
const x = (ms: number) => left + (ms / most) * wide;
const bottom = ROWS.length * rowHeight;
const typical = `<svg width="888" height="${bottom + 26}">${[0, 1000, 2000, 3000, 4000].map((tick) => `<line x1="${x(tick)}" x2="${x(tick)}" y1="0" y2="${bottom}" stroke="#e4e4e4"/><text class="quiet" x="${x(tick)}" y="${bottom + 20}" text-anchor="middle">${tick / 1000} s</text>`).join('')}
${ROWS.map(([name, note, set], index) => {
	const top = index * rowHeight + 12;
	return `<text x="0" y="${top + (note ? 18 : 26)}">${name}</text><text class="quiet" x="0" y="${top + 36}" style="font-size:13px">${note}</text>` + VERSIONS.map((version, line) => {
		const { typical: ms, 'slowest 5% at least': slow } = delays[set][version];
		const y = top + line * 23, length = x(ms) - left;
		return `<path fill="${colour[version]}" d="M${left} ${y}h${length - 4}q4 0 4 4v13q0 4 -4 4h${4 - length}z"/><text x="${x(ms) + 8}" y="${y + 15}">${seconds(ms)}<tspan class="quiet" style="font-size:13px" dx="8">1 in 20: ${seconds(slow)} or more</tspan></text>`;
	}).join('');
}).join('')}</svg>`;
const slides = delays['slides, 15 phones'];
const headline = `<h1>The projector now shows a slide in about ${seconds(slides.new.typical)}, down from ${seconds(slides.old.typical)}</h1><p>Typical wait. Controlled test: both versions took turns on the same two cloud machines, 16 December 2026. Not the live site.</p>${key}${typical}`;

const STEP = 250, LAST = 8000, columns = LAST / STEP, plotWidth = 840, plotHeight = 130;
const binned = Object.fromEntries(VERSIONS.map((version) => {
	const bins = new Array<number>(columns).fill(0);
	for (const ms of totals['slides, 15 phones'][version]) bins[Math.floor(ms / STEP)]++;
	return [version, bins];
}));
const tallest = Math.max(...VERSIONS.flatMap((version) => binned[version]));
const histogram = (version: Version) => {
	const column = plotWidth / columns;
	const marks = binned[version].map((count, bin) => count === 0 ? '' : `<rect x="${bin * column + 1}" width="${column - 2}" y="${plotHeight - (count / tallest) * plotHeight}" height="${(count / tallest) * plotHeight}" fill="${colour[version]}"/>`).join('');
	const ticks = Array.from({ length: 9 }, (_, second) => `<text class="quiet" x="${(second * 1000 / LAST) * plotWidth}" y="${plotHeight + 20}" text-anchor="middle">${second} s</text>`).join('');
	const { timed, worst } = slides[version];
	return `<svg width="888" height="${plotHeight + 46}" style="margin-left:12px"><line x1="0" x2="${plotWidth}" y1="${plotHeight}" y2="${plotHeight}" stroke="#bbb"/>${marks}${ticks}<text x="${plotWidth}" y="16" text-anchor="end" style="font-weight:600">${version === 'old' ? 'Before' : 'After'}</text><text class="quiet" x="${plotWidth}" y="36" text-anchor="end">${timed} slides, slowest ${seconds(worst)}</text></svg>`;
};
const everySlide = `<h1>Before, some slides took over 5 seconds. Now the slowest of ${slides.new.timed} took ${seconds(slides.new.worst)}</h1><p>How long each slide took to reach the projector, room of 15 phones. Taller means more slides took that long.</p>${histogram('old')}${histogram('new')}<p class="foot">Controlled test, not the live site. Each column is a quarter of a second; both charts use the same scales.</p>`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 960, height: 400 } });
for (const [name, body] of Object.entries({ 'before-and-after': headline, 'every-slide': everySlide })) {
	await page.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style>${body}`);
	await page.screenshot({ path: `${to}/${name}.png`, fullPage: true });
}
await browser.close();
