import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASKED_CAP, askedCount, connectionLost, isNewer, keepOwnCount, LOST_AFTER, missedMessage, newSubmitId, OWN_COUNT_MAX_MS, projectorStateUrl, serverClockOffset, stateMadeAt, WAITING_CAP, waitingCount, type RoomState } from '../src/lib/room-client.ts';

const state = (version: number) => ({ version }) as RoomState;

test('an older cached state is ignored; the same or newer is shown', () => {
	assert.equal(isNewer(null, state(0)), true);
	assert.equal(isNewer(state(5), state(4)), false);
	assert.equal(isNewer(state(5), state(5)), true);
	assert.equal(isNewer(state(5), state(6)), true);
});

test("the projector's address for the room is new every second, and the same for every screen asking in that second", () => {
	assert.equal(projectorStateUrl('ABCDE', 5_000), projectorStateUrl('ABCDE', 5_999));
	assert.notEqual(projectorStateUrl('ABCDE', 5_999), projectorStateUrl('ABCDE', 6_000));
	assert.notEqual(projectorStateUrl('ABCDE', 5_000), projectorStateUrl('FGHJK', 5_000));
});

test('the clock offset adds the cache age to the server time', () => {
	assert.equal(serverClockOffset(10_000, null, 9_000), 1_000);
	assert.equal(serverClockOffset(10_000, '2', 9_000), 3_000);
	assert.equal(serverClockOffset(10_000, 'nonsense', 9_000), 1_000);
	assert.equal(serverClockOffset(10_000, '-3', 9_000), 1_000);
});

test('submit ids are version-4 UUIDs, including the fallback without randomUUID', () => {
	const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
	assert.match(newSubmitId(), v4);
	const original = crypto.randomUUID;
	try {
		Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
		const ids = new Set(Array.from({ length: 200 }, newSubmitId));
		assert.equal(ids.size, 200);
		for (const id of ids) assert.match(id, v4);
	} finally {
		Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
	}
});

test('a cached state was made Age seconds before it arrived; an uncached one after its request was sent', () => {
	assert.equal(stateMadeAt(1_000, 5_000, '2'), 3_000);
	assert.equal(stateMadeAt(1_000, 5_000, null), 1_000);
	assert.equal(stateMadeAt(1_000, 5_000, '0'), 1_000);
	assert.equal(stateMadeAt(1_000, 5_000, '-3'), 1_000);
	assert.equal(stateMadeAt(1_000, 5_000, 'nonsense'), 1_000);
});

test('the count from the vote reply stands until a state made after it arrives, and never longer than the limit', () => {
	const own = { votes: 4, at: 10_000 };
	// Made before the reply: a request already in flight, or a copy from the edge cache.
	assert.equal(keepOwnCount(own, 9_999, 10_500), true);
	// Made at or after the reply: it includes the vote, so it can be trusted.
	assert.equal(keepOwnCount(own, 10_000, 10_500), false);
	assert.equal(keepOwnCount(own, 12_000, 12_500), false);
	// A missing Age header can't pin the number for good.
	assert.equal(keepOwnCount(own, 9_000, 10_000 + OWN_COUNT_MAX_MS - 1), true);
	assert.equal(keepOwnCount(own, 9_000, 10_000 + OWN_COUNT_MAX_MS), false);
});

test('the waiting count reads 100 at exactly 100 and 100+ only above it', () => {
	assert.equal(WAITING_CAP, 100);
	for (const [waiting, shown] of [[0, '0'], [1, '1'], [99, '99'], [100, '100'], [101, '100+'], [5000, '100+']] as const) {
		assert.equal(waitingCount(waiting), shown, String(waiting));
	}
});

test('the count of questions asked is exact up to 1,000, then says there are more', () => {
	assert.equal(ASKED_CAP, 1000);
	for (const [asked, shown] of [[0, '0'], [5, '5'], [1000, '1000'], [1001, '1000+'], [5000, '1000+']] as const) {
		assert.equal(askedCount(asked), shown, String(asked));
	}
});

test('a connection counts as lost only after two failed polls in a row', () => {
	assert.equal(connectionLost(0), false);
	assert.equal(connectionLost(LOST_AFTER - 1), false);
	assert.equal(connectionLost(LOST_AFTER), true);
});

test('what the phone says about an answer that wasn\'t taken: certain only when every try was refused', () => {
	assert.equal(missedMessage('moved', true), "The host moved on before your answer arrived, so it wasn't counted.");
	assert.equal(missedMessage('moved', false), 'The host moved on before your answer was confirmed, so it may not have been counted.');
	assert.equal(missedMessage('closed', true), "Answers closed before yours arrived, so it wasn't counted.");
	assert.equal(missedMessage('closed', false), 'Answers closed before yours was confirmed, so it may not have been counted.');
	assert.equal(missedMessage('frozen', true), "Answers were paused when yours arrived, so it wasn't counted. Send it again when they open.");
	assert.equal(missedMessage('frozen', false), 'Answers were paused before yours was confirmed, so it may not have been counted.');
	// A Q&A takes questions, which are added rather than counted.
	assert.equal(missedMessage('moved', true, true), "The host moved on before your question arrived, so it wasn't added.");
	assert.equal(missedMessage('closed', false, true), 'Questions closed before yours was confirmed, so it may not have been added.');
	assert.equal(missedMessage('frozen', true, true), "Questions were paused when yours arrived, so it wasn't added. Send it again when they open.");
});
