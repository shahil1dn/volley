// ESTIMATE, not a measurement: what an hour of Volley uses of the free plans, worked out from the measured figures.
//   node scripts/bench/projection.ts docs/benchmarks/baseline-2026-12/figures.json
import { readFileSync } from 'node:fs';

const { cost } = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { cost: Record<string, Record<string, number>> };
// Assumed: every phone stays open for the hour, and each person sends 6 answers (as in the crowd test).
const ANSWERS = 6, SLIDES = 76, COPIES = 22, HOUR = 3600;
// Measured once with curl and first-load.ts: bytes sent for one room-state reply with its headers, and first downloads.
const STATE_WIRE = 461, PHONE_FIRST = 119_500, PROJECTOR_FIRST = 1_292_700, PHONE_FILES = 21, PROJECTOR_FILES = 34, SLIDE_WIRE = 3638;
// Measured in the benchmark database: bytes kept per answer or upvote, and per copy of the 86-step talk.
const ANSWER_STORED = 475, TALK_STORED = 650_000;
// https://vercel.com/docs/plans/hobby and https://supabase.com/pricing, read 16 Dec 2026.
const FREE = { 'web requests': 1_000_000, 'app runs': 1_000_000, 'app processor hours': 4, 'sent to visitors GB': 100, 'database to app GB': 5, 'database size MB': 500 };

function room(people: number): Record<keyof typeof FREE, number> {
	const checksASecond = people / 3 + 1;
	const reachApp = (COPIES * checksASecond) / (COPIES + checksASecond); // the rest are answered by saved copies
	const stateRuns = reachApp * HOUR;
	const control = HOUR / 2;
	const answers = people * ANSWERS;
	const appRuns = stateRuns + control + answers + people * 2 + SLIDES * 2;
	const state = cost['State: poll'], answer = cost['Answer: a poll vote'], refresh = cost['Control page refresh, 86-step talk'];
	return {
		'web requests': checksASecond * HOUR + control + answers + people * PHONE_FILES + PROJECTOR_FILES + SLIDES * 2,
		'app runs': appRuns,
		'app processor hours': (stateRuns * state['app CPU ms'] + control * refresh['app CPU ms'] + answers * answer['app CPU ms']) / 1000 / HOUR,
		'sent to visitors GB': (checksASecond * HOUR * STATE_WIRE + people * PHONE_FIRST + PROJECTOR_FIRST + SLIDES * SLIDE_WIRE) / 1e9,
		// Twice the poll's reply, since word clouds and Q&A are four to seven times a poll's size.
		'database to app GB': (stateRuns * state['reply bytes'] * 2 + control * refresh['reply bytes']) / 1e9,
		'database size MB': (answers * ANSWER_STORED + TALK_STORED) / 1e6,
	};
}
const limits = Object.keys(FREE) as (keyof typeof FREE)[];
for (const size of [30, 200]) {
	const one = room(size);
	console.log(`Rooms of ${size}, one hour each (estimated)`);
	console.table(Object.fromEntries(limits.map((name) => [name, {
		'one person': +(one[name] / size).toPrecision(2), '1,000 people': +((one[name] / size) * 1000).toPrecision(3), '10,000 people': +((one[name] / size) * 10_000).toPrecision(3),
		'free a month': FREE[name], 'people before it runs out': Math.floor((FREE[name] / (one[name] / size)) / 10) * 10,
	}])));
}
