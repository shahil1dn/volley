// Slides (migration 0021): a session holds a whole talk. A slide's page and the host's
// notes stay out of the public state; the projector fetches the page through
// get_slide, which never serves a slide the room hasn't reached. Every test is rolled back.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { connectAsOwner } from '../scripts/pg-connect.ts';
import { inRolledBackTransaction, makeRun, skipWithoutDatabase as skip, submit } from './db-helpers.ts';

let db: pg.Client;
before(async () => {
	if (!skip) db = await connectAsOwner();
});
after(async () => {
	await db?.end();
});

async function start(hostId: string, items: object[]) {
	return (await db.query('select public.start_session($1, $2) as result', [hostId, JSON.stringify(items)])).rows[0].result;
}
async function act(hostId: string, code: string, action: string) {
	return (await db.query('select public.host_action($1, $2, $3, null) as result', [hostId, code, action])).rows[0].result;
}
async function state(code: string) {
	return (await db.query('select public.get_state($1) as s', [code])).rows[0].s;
}
async function hostView(hostId: string, code: string) {
	return (await db.query('select public.host_view($1, $2) as v', [hostId, code])).rows[0].v;
}
async function slide(code: string, position: number): Promise<string | null> {
	return (await db.query('select public.get_slide($1, $2) as html', [code, position])).rows[0].html;
}

const cover = { type: 'slide', prompt: 'Cover', html: '<section><h1>Cover</h1></section>', notes: 'Say hello.' };
const answer = { type: 'slide', prompt: 'The answer', html: '<section><p>140</p></section>', notes: 'Reveal it.' };
const poll = { type: 'poll', prompt: 'How many?', options: ['15', '140'] };

test('a talk can start on a slide; Start goes live, Next and Back walk it, and answers never open on a slide', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const { status, code } = await start(host.userId, [cover, poll, answer]);
		assert.equal(status, 'ok');
		assert.equal((await act(host.userId, code, 'open')).status, 'illegal');
		assert.equal((await act(host.userId, code, 'start')).status, 'ok');
		assert.equal((await act(host.userId, code, 'open')).status, 'illegal');
		assert.equal((await submit(db, code, crypto.randomUUID(), crypto.randomUUID(), '1')).status, 'closed');
		assert.equal((await act(host.userId, code, 'next')).status, 'ok');
		assert.equal((await act(host.userId, code, 'open')).status, 'ok');
		assert.equal((await submit(db, code, crypto.randomUUID(), crypto.randomUUID(), '1')).status, 'ok');
		assert.equal((await act(host.userId, code, 'next')).status, 'ok');
		assert.equal((await act(host.userId, code, 'back')).status, 'ok');
		assert.equal((await state(code)).currentPosition, 1);
	});
});

test('the shared state carries a slide title only: never its page or its notes', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const { code } = await start(host.userId, [cover, poll]);
		await act(host.userId, code, 'start');
		const s = await state(code);
		assert.deepEqual(s.item, { type: 'slide', settings: { prompt: 'Cover' } });
		assert.doesNotMatch(JSON.stringify(s), /Say hello|<section/);
	});
});

test('the host view has the notes and what comes next, but not the page', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const { code } = await start(host.userId, [cover, poll]);
		const view = await hostView(host.userId, code);
		assert.deepEqual(view.item, { type: 'slide', settings: { prompt: 'Cover', notes: 'Say hello.' } });
		assert.deepEqual(view.next, { type: 'poll', prompt: 'How many?' });
		await act(host.userId, code, 'start');
		await act(host.userId, code, 'next');
		assert.equal((await hostView(host.userId, code)).next, null);
	});
});

test('get_slide serves a slide the room has reached, and nothing ahead, so nobody reads a quiz answer early', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const { code } = await start(host.userId, [cover, poll, answer]);
		assert.equal(await slide(code, 0), cover.html);
		assert.equal(await slide(code, 1), null, 'a poll is not a slide');
		assert.equal(await slide(code, 2), null, 'not reached yet');
		await act(host.userId, code, 'start');
		await act(host.userId, code, 'next');
		await act(host.userId, code, 'next');
		assert.equal(await slide(code, 2), answer.html);
		assert.equal(await slide(code, 0), cover.html, 'going back is fine');
		assert.equal(await slide('ZZZZZZ', 0), null);
		assert.equal(await slide(code, -1), null);
	});
});

test('start_session refuses a slide with no page, a page over 64 KiB, notes that are not text or over 8,000 characters, or no title', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const bad = [
			{ type: 'slide', prompt: 'No page' },
			{ type: 'slide', prompt: 'Empty page', html: '' },
			{ type: 'slide', prompt: 'Not text', html: 5 },
			{ type: 'slide', prompt: 'Too big', html: 'x'.repeat(65537) },
			{ type: 'slide', prompt: 'Notes', html: '<p>', notes: 5 },
			{ type: 'slide', prompt: 'Notes', html: '<p>', notes: 'x'.repeat(8001) },
			{ type: 'slide', prompt: '', html: '<p>' },
		];
		for (const item of bad) assert.equal((await start(host.userId, [poll, item])).status, 'invalid', JSON.stringify(item).slice(0, 60));
		const edge = await start(host.userId, [{ type: 'slide', prompt: 'Edge', html: 'x'.repeat(65536), notes: 'y'.repeat(8000) }]);
		assert.equal(edge.status, 'ok');
		const noNotes = await start(host.userId, [{ type: 'slide', prompt: 'Plain', html: '<p>' }]);
		assert.equal((await hostView(host.userId, noNotes.code)).item.settings.notes, '');
	});
});

test('the results export leaves slides out', { skip }, async () => {
	await inRolledBackTransaction(db, async () => {
		const host = await makeRun(db);
		const { code } = await start(host.userId, [cover, poll, answer]);
		const exported = (await db.query('select public.host_export($1, $2) as e', [host.userId, code])).rows[0].e;
		assert.deepEqual(exported.items.map((i: { type: string }) => i.type), ['poll']);
	});
});
