// What one of each action costs: processor time, database time, rows and bytes. Runs ON the benchmark server,
// one request at a time, straight to the app (no cache), so the counts are exact and the times are undisturbed.
//   cd ~/versions/<label> && node --env-file=.env scripts/bench/cost.ts [--times 300] [--code ROOM]
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { signIn } from '../lib/volley-client.ts';
import { connectAsOwner } from '../pg-connect.ts';

const { values } = parseArgs({ options: { times: { type: 'string', default: '300' }, out: { type: 'string', default: '/tmp/cost.json' }, code: { type: 'string' } } });
const times = Number(values.times);
const APP = 'http://127.0.0.1:3000';
const base = { host: 'volley.bench', origin: 'https://volley.bench', 'x-forwarded-for': '10.0.0.5' };
const db = await connectAsOwner();
const cookie = (await signIn('https://volley.bench', 'host@volley.bench', 'benchmark-only')).split(';')[0];

type Init = { method?: string; body?: object; cookie?: string };
async function call(path: string, { method = 'GET', body, cookie: sent }: Init = {}) {
	const response = await fetch(`${APP}${path}`, { method, headers: { ...base, ...(body ? { 'content-type': 'application/json' } : {}), ...(sent ? { cookie: sent } : {}) }, body: body && JSON.stringify(body) });
	const text = await response.text();
	if (response.status >= 400) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
	return { text, bytes: Buffer.byteLength(text), cookies: response.headers.getSetCookie() };
}
const start = async (items: object[]) => JSON.parse((await call('/api/host/sessions', { method: 'POST', body: { items }, cookie })).text).code as string;
const act = (code: string, action: string, key?: string) => call(`/api/r/${code}/host`, { method: 'POST', body: { action, key }, cookie });
const join = async (code: string) => (await call(`/api/r/${code}/answer`)).cookies[0].split(';')[0];
const answer = (code: string, who: string, value: string) => call(`/api/r/${code}/answer`, { method: 'POST', body: { submitId: randomUUID(), value, position: 0 }, cookie: who });
// Below Volley's own limit of 600 answers a room in 10 seconds.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = () => sleep(18);
// Postgres counts rows per connection and hands the counts over when one closes: the app's close after 5 idle seconds.
const ROWS_COUNTED_MS = 6000;

const words = await start([{ type: 'word_cloud', prompt: 'One word' }]);
const poll = await start([{ type: 'poll', prompt: 'Pick one', options: ['Red', 'Green', 'Blue', 'Yellow', 'Not sure yet'] }]);
const qna = await start([{ type: 'qna', prompt: 'Ask anything' }]);
for (const code of [words, poll, qna]) await act(code, 'open');
for (let i = 0; i < 120; i++) await answer(words, await join(words), `word${i}`).then(pause);
for (let i = 0; i < 60; i++) await answer(qna, await join(qna), `Question number ${i}, of about the length people type?`).then(pause);
const { rows: questions } = await db.query('select q.id from public.questions q join public.runs r on r.id = q.run_id where r.code = $1', [qna]);

const people: Record<string, string[]> = {};
for (const code of [words, poll, qna]) people[code] = await Promise.all(Array.from({ length: times }, () => join(code)));
const talk = values.code; // a room holding a whole talk, uploaded beforehand and started (86 steps in docs/benchmarks)
// The step the talk is on, which Next and Back name. Every run of them below is an even number, so it ends where it began.
const step = talk ? JSON.parse((await call(`/api/r/${talk}/state`)).text).currentPosition : 0;
const asked: [name: string, run: (i: number) => Promise<{ bytes: number }>, waits?: boolean][] = [
	['Phone opens the room page', () => call(`/j/${words}`)],
	['Phone joins', () => call(`/api/r/${words}/answer`)],
	['State: word cloud, 120 words', () => call(`/api/r/${words}/state`)],
	['State: poll', () => call(`/api/r/${poll}/state`)],
	['State: Q&A, 60 questions', () => call(`/api/r/${qna}/state`)],
	['Answer: a new word', (i) => answer(words, people[words][i], `new${i}`), true],
	['Answer: the same word', (i) => answer(words, people[words][i], 'excited'), true],
	['Answer: a poll vote', (i) => answer(poll, people[poll][i], String(i % 5)), true],
	['Answer: a question', (i) => answer(qna, people[qna][i], `Another question, number ${i}?`), true],
	['Upvote a question', (i) => call(`/api/r/${qna}/answer`, { method: 'POST', body: { questionId: Number(questions[i % questions.length].id), up: true }, cookie: people[qna][i] }), true],
	...(talk
		? ([
				['State: a slide', () => call(`/api/r/${talk}/state`)],
				['Projector fetches a slide', () => call(`/api/r/${talk}/slide/0`)],
				['Host presses Next or Back', (i) => (i % 2 === 0 ? act(talk, 'next', String(step)) : act(talk, 'back', String(step + 1)))],
				['Control page refresh, 86-step talk', () => call(`/api/r/${talk}/host`, { cookie })],
			] as typeof asked)
		: []),
	['Control page refresh, one activity', () => call(`/api/r/${words}/host`, { cookie })],
	['Projector opens the big-screen page', () => call(`/run/${words}`)],
];

const rows: Record<string, object> = {};
const statements: Record<string, object[]> = {};
for (const [name, run, waits] of asked) {
	for (let i = 0; i < 20 && !waits; i++) await run(i); // warm up
	await sleep(ROWS_COUNTED_MS);
	await db.query('select pg_stat_statements_reset(), pg_stat_reset()');
	await fetch('http://127.0.0.1:3001/reset');
	let bytes = 0;
	for (let i = 0; i < times; i++) {
		bytes += (await run(i)).bytes;
		if (waits) await pause();
	}
	const server = await (await fetch('http://127.0.0.1:3001/')).json();
	const middle = (column: number) => server.records.map((row: number[]) => row[column]).sort((a: number, b: number) => a - b)[Math.floor(server.records.length / 2)];
	const { rows: spent } = await db.query(`select toplevel, calls, total_exec_time as ms, rows, shared_blks_hit + shared_blks_read as pages, shared_blks_dirtied as dirtied, wal_bytes::float8 as wal, regexp_replace(query, '\\s+', ' ', 'g') as query
		from pg_stat_statements where query not like '%pg_stat%' order by total_exec_time desc`);
	const top = spent.filter((row) => row.toplevel && /public\.|runs where code/.test(row.query));
	const sum = (key: string) => top.reduce((total, row) => total + Number(row[key]), 0) / times;
	await sleep(ROWS_COUNTED_MS);
	const { rows: [tables] } = await db.query(`select coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::int as written, coalesce(sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)), 0)::int as read from pg_stat_user_tables`);
	rows[name] = {
		'app CPU ms': +(server.cpuMs / times).toFixed(2), 'whole ms': +middle(2).toFixed(2), 'database ms': +sum('ms').toFixed(3), 'database calls': +(top.reduce((n, row) => n + Number(row.calls), 0) / times).toFixed(2),
		'rows read': +(tables.read / times).toFixed(1), 'rows written': +(tables.written / times).toFixed(1), pages: Math.round(sum('pages')), 'log bytes': Math.round(sum('wal')), 'reply bytes': Math.round(bytes / times),
	};
	// Where the database's time goes inside its functions.
	statements[name] = spent.filter((row) => !row.toplevel).slice(0, 8).map((row) => ({ msEach: +(Number(row.ms) / times).toFixed(4), callsEach: +(Number(row.calls) / times).toFixed(2), pagesEach: +(Number(row.pages) / times).toFixed(1), query: row.query.slice(0, 150) }));
}
console.log(`Each figure is per action, over ${times} of each.`);
console.table(rows);
for (const name of Object.keys(statements)) if (statements[name].length > 0) {
	console.log(name);
	console.table(statements[name]);
}
writeFileSync(values.out, JSON.stringify({ times, rows, statements }));
await db.end();
