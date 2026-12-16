// Turns one version's raw results (run-all.sh) into the figures and pictures the report uses.
//   node scripts/bench/report.ts <results folder> <folder for figures and pictures>
// Repeated runs are pooled before any figure is taken: one run of 225 can differ from the next by 10% by chance.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { percentile } from '../lib/load-report.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error('Say where the results are and where the figures go');
const load = (name: string) => JSON.parse(readFileSync(`${from}/${name}.json`, 'utf8'));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const runs = [1, 2, 3];

type Timed = Record<string, number> & { slide?: boolean; shown: boolean };
const STEPS = ['hostRequest', 'waitForNextCheck', 'oldCopyServed', 'stateRequest', 'slideRequest', 'drawing'];
const delaySets: Record<string, string[]> = {
	'slides, 15 phones': runs.map((n) => `slides-room15-${n}`),
	'slides, 0 phones': ['slides-room0'],
	'slides, 50 phones': ['slides-room50'],
	'slides, 200 phones': ['slides-room200'],
	'slides, 15 phones, one saved copy': ['slides-one-copy'],
	'slides, 15 phones, good Wi-Fi': ['slides-good-wifi'],
	'slides, 15 phones, poor Wi-Fi': ['slides-poor-wifi'],
	'answers, 15 phones': runs.map((n) => `answers-room15-${n}`),
	'open, 15 phones': runs.map((n) => `open-room15-${n}`),
};
function spread(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	return { timed: sorted.length, typical: Math.round(percentile(sorted, 50)!), 'slowest 5% at least': Math.round(percentile(sorted, 95)!), worst: Math.round(sorted.at(-1)!), mean: Math.round(mean(sorted)) };
}
const everyDelay = ['set,run,total ms'];
const delays: Record<string, ReturnType<typeof spread> & { missed: number; steps?: Record<string, number> }> = {};
for (const [set, files] of Object.entries(delaySets)) {
	const rows = files.flatMap((file) => (load(file).results as Timed[]).filter((row) => row.slide !== false).map((row) => ({ file, row })));
	const shown = rows.filter(({ row }) => row.shown);
	for (const { file, row } of shown) everyDelay.push(`"${set}",${file},${Math.round(row.total)}`);
	delays[set] = { ...spread(shown.map(({ row }) => row.total)), missed: rows.length - shown.length };
	if (set.startsWith('slides')) delays[set].steps = Object.fromEntries(STEPS.map((step) => [step, Math.round(mean(shown.map(({ row }) => row[step])))]));
	if (set.startsWith('answers')) delays['phone says Sent'] = { ...spread(shown.map(({ row }) => row.phoneSaysSent)), missed: 0 };
}

const crowds = Object.fromEntries([200, 500, 1000, 2000].map((phones) => {
	const three = runs.map((n) => load(`crowd-${phones}-${n}`));
	const count = (outcome: string) => three.reduce((sum, run) => sum + (run.outcomes[outcome] ?? 0), 0);
	const tried = three.flatMap((run) => Object.values(run.outcomes) as number[]).reduce((a, b) => a + b, 0);
	return [phones, {
		tried, saved: count('ok'), refused: count('rate_limited'), tooLate: count('closed'), 'refused %': +((100 * count('rate_limited')) / tried).toFixed(1),
		'answer request ms, typical': middle(three.map((run) => Math.round(run.seen.answer.p50))), '95%': middle(three.map((run) => Math.round(run.seen.answer.p95))), worst: Math.max(...three.map((run) => Math.round(run.seen.answer.max))),
		'server CPU %': +middle(three.map((run) => run.serverCpuPercent)).toFixed(1), 'memory MB': Math.round(middle(three.map((run) => run.serverPeakMb))),
		'state a second from phones': Math.round(middle(three.map((run) => run.stateRequestsASecond))), 'reaching the app': middle(three.map((run) => run.routes['GET /api/r/CODE/state']['a second'])),
		'saved but phone told no': three.reduce((sum, run) => sum + run.stored.checks.reduce((extra: number, check: { found: number; expected: number }) => extra + check.found - check.expected, 0), 0),
	}];
}));

const costs = runs.map((n) => load(`cost-${n}`).rows as Record<string, Record<string, number>>);
const cost = Object.fromEntries(Object.keys(costs[0]).map((action) => [action, Object.fromEntries(Object.keys(costs[0][action]).map((column) => [column, middle(costs.map((run) => run[action][column]))]))]));
const ceiling: Record<string, Record<string, number>> = {};
const tries = readFileSync(`${from}/ceiling.csv`, 'utf8').trim().split('\n').slice(1).map((line) => line.split(','));
for (const [name, atOnce] of tries) (ceiling[name] ??= {})[`${atOnce} at once`] = Math.round(middle(tries.filter((row) => row[0] === name && row[1] === atOnce).map((row) => Number(row[3]))));

console.log('Delays, milliseconds, repeated runs pooled');
console.table(Object.fromEntries(Object.entries(delays).map(([set, { steps: _, ...figures }]) => [set, figures])));
console.log('Where a slide\'s delay goes, average milliseconds');
console.table(Object.fromEntries(Object.entries(delays).filter(([, set]) => set.steps).map(([set, { steps }]) => [set, steps])));
console.log('Crowds: three four-minute runs each, added together or the middle run');
console.table(crowds);
console.log('Cost of one action, middle of three runs of 300');
console.table(cost);
console.log('Answers a second the database takes, middle of three runs');
console.table(ceiling);
writeFileSync(`${to}/figures.json`, JSON.stringify({ delays, crowds, cost, ceiling }, null, 1) + '\n');
writeFileSync(`${to}/delays.csv`, everyDelay.join('\n') + '\n');

// ---- pictures ----
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const css = `*{box-sizing:border-box;margin:0}body{background:#fff;color:#191919;font:15px/1.4 system-ui,sans-serif;padding:32px 36px;width:960px}
h1{font-size:21px;font-weight:650}p{color:#666;margin:4px 0 20px}table{border-collapse:collapse;width:100%}th{font-weight:500;color:#666;text-align:right;vertical-align:bottom;padding:0 0 8px 20px;font-size:14px}
td{border-top:1px solid #e4e4e4;padding:11px 0 11px 20px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}th:first-child,td:first-child{text-align:left;padding-left:0;white-space:normal}td small{display:block;color:#666;font-size:13px}
.key{display:flex;gap:20px;margin-bottom:14px;font-size:14px;color:#444}.key i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:7px;vertical-align:-1px}text{font:14px system-ui,sans-serif;fill:#191919}.quiet{fill:#666}.foot{margin:16px 0 0;font-size:13px}`;
const key = (names: [string, string][]) => `<div class="key">${names.map(([name, colour]) => `<span><i style="background:${colour}"></i>${name}</span>`).join('')}</div>`;

type Bar = { name: string; note: string; parts: [value: number, colour: string][]; end: string };
function bars(rows: Bar[], max: number, ticks: number[], unit: (tick: number) => string): string {
	const left = 250, width = 560, row = 52, x = (value: number) => left + (value / max) * width, bottom = rows.length * row;
	const grid = ticks.map((tick) => `<line x1="${x(tick)}" x2="${x(tick)}" y1="0" y2="${bottom}" stroke="#e4e4e4"/><text class="quiet" x="${x(tick)}" y="${bottom + 20}" text-anchor="middle">${unit(tick)}</text>`).join('');
	const drawn = rows.map(({ name, note, parts, end }, index) => {
		const y = index * row + 14;
		let at = 0;
		const blocks = parts.map(([value, colour], part) => {
			const start = x(at), stop = x((at += value));
			const wide = Math.max(stop - start - (part < parts.length - 1 ? 2 : 0), 1);
			const round = part === parts.length - 1 ? Math.min(4, wide) : 0;
			return `<path fill="${colour}" d="M${start} ${y}h${wide - round}q${round} 0 ${round} ${round}v${22 - 2 * round}q0 ${round} ${-round} ${round}h${round - wide}z"/>`;
		}).join('');
		return `<text x="0" y="${y + 9}">${name}</text><text class="quiet" x="0" y="${y + 26}" style="font-size:13px">${note}</text>${blocks}<text x="${x(at) + 8}" y="${y + 16}">${end}</text>`;
	}).join('');
	return `<svg width="888" height="${bottom + 26}" style="overflow:visible">${grid}${drawn}</svg>`;
}

const slide15 = delays['slides, 15 phones'], slide200 = delays['slides, 200 phones'], answers = delays['answers, 15 phones'], open = delays['open, 15 phones'], sent = delays['phone says Sent'];
const delayRow = (name: string, note: string, figures: typeof slide15) => `<tr><td>${name}<small>${note}</small></td><td>${seconds(figures.typical)}</td><td>${seconds(figures['slowest 5% at least'])}</td><td>${seconds(figures.worst)}</td><td>${figures.timed}</td></tr>`;
const headline = `<h1>Volley before any changes: how long people wait</h1><p>Controlled test on two cloud machines, 15–16 December 2026. Not the live site.</p>
<table><tr><th></th><th>Typical</th><th>1 in 20 takes<br>at least</th><th>Worst</th><th>Times<br>measured</th></tr>
${delayRow('Next pressed → slide on the projector', 'room of 15 phones', slide15)}${delayRow('The same, in a bigger room', '200 phones', slide200)}
${delayRow('Send pressed → answer on the projector', 'room of 15 phones', answers)}${delayRow('Question opened → question on a phone', 'room of 15 phones', open)}
<tr><td>Send pressed → phone says “Sent”<small>room of 15 phones</small></td><td>${sent.typical / 1000} s</td><td>${sent['slowest 5% at least'] / 1000} s</td><td>${sent.worst / 1000} s</td><td>${sent.timed}</td></tr></table>`;

const [BLUE, ORANGE, AQUA, YELLOW] = ['#257de0', '#f47230', '#00b894', '#f2a600'];
const stepBar = (set: string, name: string, note: string): Bar => {
	const steps = delays[set].steps!;
	return { name, note, end: seconds(delays[set].mean), parts: [[steps.oldCopyServed, BLUE], [steps.waitForNextCheck, ORANGE], [steps.hostRequest + steps.stateRequest + steps.slideRequest, AQUA], [steps.drawing, YELLOW]] };
};
const where = `<h1>Out-of-date saved copies cause most of the slide delay</h1><p>Average time from pressing Next to the slide showing, split into steps</p>
${key([['Being handed an old saved copy', BLUE], ['Waiting for the next check', ORANGE], ['Requests travelling', AQUA], ['Drawing the slide', YELLOW]])}
${bars([stepBar('slides, 15 phones', '15 phones', 'as Volley is today'), stepBar('slides, 15 phones, poor Wi-Fi', '15 phones, poor Wi-Fi', 'simulated Wi-Fi'), stepBar('slides, 50 phones', '50 phones', 'as Volley is today'), stepBar('slides, 200 phones', '200 phones', 'as Volley is today'), stepBar('slides, 15 phones, one saved copy', '15 phones, one saved copy', 'what if, instead of 22 copies')], 4000, [0, 1000, 2000, 3000, 4000], (tick) => `${tick / 1000} s`)}`;

const outcomeBar = (phones: number): Bar => {
	const { tried, saved, refused, tooLate } = crowds[phones];
	const share = (count: number) => (100 * count) / tried;
	return { name: `${phones.toLocaleString('en-GB')} phones`, note: `${tried.toLocaleString('en-GB')} answers tried`, end: refused === 0 ? 'none refused' : `${share(refused).toFixed(0)}% refused`, parts: refused === 0 ? [[share(saved + tooLate), BLUE]] : [[share(saved + tooLate), BLUE], [share(refused), ORANGE]] };
};
const crowd = `<h1>Volley’s own speed limit starts refusing answers between 500 and 1,000 phones</h1><p>Share of answers, each person pressing Send up to three times. Three four-minute runs at each size, one room</p>
${key([['Dealt with (saved, or the question had closed)', BLUE], ['Refused three times: “Wait a few seconds”', ORANGE]])}
${bars([200, 500, 1000, 2000].map(outcomeBar), 100, [0, 25, 50, 75, 100], (tick) => `${tick}%`)}
<p class="foot">The limit is 60 answers a second in one room. At 2,000 phones the app used about ${Math.round(crowds[2000]['server CPU %'])}% of one processor core.</p>`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 960, height: 400 } });
for (const [name, body] of Object.entries({ headline, 'where-the-delay-goes': where, 'crowd-size': crowd })) {
	await page.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style>${body}`);
	await page.screenshot({ path: `${to}/${name}.png`, fullPage: true });
}
await browser.close();
