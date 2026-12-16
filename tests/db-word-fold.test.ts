// Word-cloud answers that differ only in how they were typed count as one word, in
// the database's counts as well as on the phone (0022). Every test is rolled back.
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { connectAsOwner } from '../scripts/pg-connect.ts';
import { inRolledBackTransaction, makeRun, skipWithoutDatabase as skip, submit, type TestRun } from './db-helpers.ts';

let db: pg.Client;
before(async () => {
	if (!skip) db = await connectAsOwner();
});
after(async () => {
	await db?.end();
});

// Each answer from a different phone, so no one's limit gets in the way.
async function sendAll(run: TestRun, answers: string[]) {
	for (const answer of answers) assert.equal((await submit(db, run.code, randomUUID(), randomUUID(), answer)).status, 'ok', answer);
}

async function cloud(run: TestRun) {
	return (await db.query('select public.get_state($1) as s', [run.code])).rows[0].s.tallies;
}

async function act(run: TestRun, action: string, key: string) {
	return (await db.query('select public.host_action($1, $2, $3, $4) as r', [run.userId, run.code, action, key])).rows[0].r;
}

test('the same word typed differently is one word, shown in the tidiest spelling on a tie', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		await sendAll(run, ['AI', 'ai', 'A.I.', 'chat gpt', 'ChatGPT', 'cooool', 'cool']);
		// Every tie here is one each: the shortest spelling wins, then capitals first.
		assert.deepEqual(await cloud(run), [['AI', 3], ['ChatGPT', 2], ['cool', 2]]);
	});
});

test('the spelling most people typed is shown, whatever order the answers came in', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		// More people typed "Data." than "data", so it wins though it's longer. "ai"
		// arrives first, but a tie of equal length goes to capitals.
		await sendAll(run, ['data', 'Data.', 'Data.', 'ai', 'Ai', 'AI']);
		assert.deepEqual(await cloud(run), [['AI', 3], ['Data.', 3]]);
	});
});

test('the host sees the same spelling, and the results file lists it', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		await sendAll(run, ['Café', 'cafe', 'CAFÉ', 'Café']);
		const view = (await db.query('select public.host_view($1, $2) as v', [run.userId, run.code])).rows[0].v;
		assert.deepEqual(view.tallies, [['Café', 4, false]]);
		const file = (await db.query('select public.host_export($1, $2) as e', [run.userId, run.code])).rows[0].e;
		assert.deepEqual(file.items[0].tallies, [['Café', 4, false]]);
	});
});

test('hiding the word shown hides every spelling of it, and a new spelling stays hidden', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		await sendAll(run, ['AI', 'ai', 'robots']);
		assert.equal((await act(run, 'hide', 'AI')).status, 'ok');
		assert.deepEqual(await cloud(run), [['robots', 1]]);
		// Someone types it another way: it's counted, and stays off the projector.
		await sendAll(run, ['A.I.']);
		assert.deepEqual(await cloud(run), [['robots', 1]]);
		const view = (await db.query('select public.host_view($1, $2) as v', [run.userId, run.code])).rows[0].v;
		assert.deepEqual(view.tallies, [['AI', 3, true], ['robots', 1, false]]);
		assert.equal((await act(run, 'unhide', 'AI')).status, 'ok');
		assert.deepEqual(await cloud(run), [['AI', 3], ['robots', 1]]);
		// A spelling the word keeps names it too, as the one shown can change under the host's
		// finger (0025); one nobody sent names nothing, and is never matched to some other word.
		assert.equal((await act(run, 'hide', 'ai')).status, 'ok');
		assert.deepEqual(await cloud(run), [['robots', 1]]);
		assert.deepEqual(await act(run, 'hide', 'never sent'), { status: 'invalid' });
	});
});

test('a word made only of marks still counts, as itself', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		await sendAll(run, ['?', ' ? ', '!']);
		assert.deepEqual(await cloud(run), [['?', 2], ['!', 1]]);
	});
});

test('a poll option is counted and hidden by its exact text, not folded like a word', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db, { itemType: 'poll', settings: { prompt: 'Which?', options: ['C', 'C#', 'Yes!'] } });
		await sendAll(run, ['0', '1', '2']);
		assert.equal((await act(run, 'hide', 'Yes!')).status, 'ok');
		assert.deepEqual(await act(run, 'hide', 'yes'), { status: 'invalid' });
		// The host's view: a poll's bars stay off the projector until shown (0023).
		const view = (await db.query('select public.host_view($1, $2) as v', [run.userId, run.code])).rows[0].v;
		assert.deepEqual(view.tallies, [['C', 1, false], ['C#', 1, false], ['Yes!', 1, true]]);
	});
});

// Each new way of typing a word is kept with its count, up to 16 (0025). Past that a new spelling still
// counts but isn't kept: one phone sending thousands of variants of a word can't make every answer slower.
test('a word keeps at most 16 spellings, and every answer still counts', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		const variants = Array.from({ length: 17 }, (_, n) => [...'hello'].map((letter, i) => ((n >> i) & 1 ? letter.toUpperCase() : letter)).join(''));
		assert.equal(new Set(variants).size, 17);
		await sendAll(run, variants);
		const { rows } = await db.query(
			`select count, (select count(*) from jsonb_object_keys(spellings))::int as kept from public.tallies where run_id = $1 and word_key = 'hello'`,
			[run.runId],
		);
		assert.deepEqual(rows, [{ count: 17, kept: 16 }]);
	});
});

// The spelling a word is shown in changes as answers arrive, so the host's Hide can name one that is no
// longer shown (0025): someone switching between two spellings of a rude word mustn't dodge it.
test('hiding by a spelling no longer shown still hides the word, and it stays hidden', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const run = await makeRun(db);
		await sendAll(run, ['rude']);
		await sendAll(run, ['RUDE', 'RUDE']);
		assert.deepEqual(await cloud(run), [['RUDE', 3]], 'now shown in the other spelling');
		assert.equal((await act(run, 'hide', 'rude')).status, 'ok');
		assert.deepEqual(await cloud(run), [], 'hidden');
		await sendAll(run, ['Rude', 'Rude', 'Rude', 'rude']);
		assert.deepEqual(await cloud(run), [], 'still hidden as the shown spelling changes again');
		assert.equal((await act(run, 'unhide', 'RUDE')).status, 'ok');
		assert.deepEqual(await cloud(run), [['Rude', 7]]);
	});
});
