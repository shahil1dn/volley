// Migration 0022's merge of word-cloud tallies already stored, run as written in the file but against
// throwaway copies of the two tables, in a transaction that is always rolled back: 0022 itself is
// already on the shared test database and must not run there again. The merge must check its own
// result, so a migration that would lose a count, a word or a word's key stops and changes nothing.
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { connectAsOwner } from '../scripts/pg-connect.ts';
import { inRolledBackTransaction, skipWithoutDatabase as skip } from './db-helpers.ts';

let db: pg.Client;
before(async () => {
	if (!skip) db = await connectAsOwner();
});
after(async () => {
	await db?.end();
});

const MIGRATION = readFileSync(new URL('../db/migrations/0022_word_fold.sql', import.meta.url), 'utf8');
const MERGE = MIGRATION.slice(
	MIGRATION.indexOf('create temporary table refolded_words'),
	MIGRATION.indexOf("-- How submit_answer finds a word's tally."),
);
// The rows the merge writes back, as the file has them; the tests below break this line on purpose.
const WRITE_BACK = 'select run_id, item_id, public.shown_word(spellings), word_key, count, hidden, spellings\nfrom refolded_words';

const CLOUD = '00000000-0000-0000-0000-00000000000c';
const POLL = '00000000-0000-0000-0000-00000000000f';
const RUN = '00000000-0000-0000-0000-0000000000a1';

// The two tables the merge reads and writes, in a schema of their own, holding words stored before 0022
// (under 0002's key: capitals and runs of space folded, nothing else) and a poll's option.
async function throwawayTables() {
	await db.query(`
		create schema merge_check;
		create table merge_check.deck_items (id uuid primary key, type text not null);
		create table merge_check.tallies (
			run_id uuid not null, item_id uuid not null, key text not null, word_key text,
			count int not null, hidden boolean not null default false, spellings jsonb not null default '{}'
		);
	`);
	await db.query(`insert into merge_check.deck_items values ($1, 'word_cloud'), ($2, 'poll')`, [CLOUD, POLL]);
	await db.query(
		`insert into merge_check.tallies (run_id, item_id, key, count, hidden) values
			($1, $2, 'ai', 2, false), ($1, $2, 'a.i.', 1, false), ($1, $2, 'chat gpt', 1, false), ($1, $2, 'chatgpt', 3, true),
			($1, $3, 'Tea', 4, false)`,
		[RUN, CLOUD, POLL],
	);
}

async function runMerge(merge: string) {
	await db.query(merge.replaceAll('public.tallies', 'merge_check.tallies').replaceAll('public.deck_items', 'merge_check.deck_items'));
}

test("0022's merge joins stored words under their new key and loses nothing", { skip }, async () => {
	assert.ok(MERGE.includes(WRITE_BACK), 'the merge block is where these tests expect it');
	await inRolledBackTransaction(db, async () => {
		await throwawayTables();
		await runMerge(MERGE);
		const { rows } = await db.query(
			`select key, word_key, count, hidden, spellings from merge_check.tallies where item_id = $1 order by word_key`,
			[CLOUD],
		);
		assert.deepEqual(rows, [
			{ key: 'ai', word_key: 'ai', count: 3, hidden: false, spellings: { ai: 2, 'a.i.': 1 } },
			{ key: 'chatgpt', word_key: 'chatgpt', count: 4, hidden: true, spellings: { chatgpt: 3, 'chat gpt': 1 } },
		]);
		const poll = await db.query('select key, word_key, count from merge_check.tallies where item_id = $1', [POLL]);
		assert.deepEqual(poll.rows, [{ key: 'Tea', word_key: null, count: 4 }], 'a poll option is left alone');
	});
});

for (const [broken, as, refusal] of [
	['a count is lost', WRITE_BACK.replace(', count,', ', count - 1,'), /total/],
	['a word is lost', `${WRITE_BACK}\nlimit 1`, /total/],
	['a word loses its key', WRITE_BACK.replace(', word_key,', ', null,'), /word key/],
	[
		'words are made up',
		`${WRITE_BACK}\nunion all select run_id, item_id, 'made up ' || n, 'madeup' || n, 0, false, '{}'::jsonb from refolded_words, generate_series(1, 3) n`,
		/more tallies/,
	],
] as const) {
	test(`0022's merge stops and changes nothing if ${broken}`, { skip }, async () => {
		await inRolledBackTransaction(db, async () => {
			await throwawayTables();
			await assert.rejects(runMerge(MERGE.replace(WRITE_BACK, as)), refusal);
		});
	});
}
