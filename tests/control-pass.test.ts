// The phone remote's pairing link and control pass (src/lib/server/control-pass.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	CONTROL_SECONDS,
	controlPathCode,
	makeControlPass,
	makePairToken,
	PAIR_SECONDS,
	readControlPass,
	readPairToken,
} from '../src/lib/server/control-pass.ts';
import { makeHostSession } from '../src/lib/server/host-session.ts';

const SECRET = 'host-secret-that-is-long-enough-for-hmac';
const USER = '2f1c9a52-8a8e-4c1e-9d3b-6c1f0e7a4b21';
const NOW = 1_790_000_000;

test('a pairing link works for its own session for 10 minutes, and not after', () => {
	const token = makePairToken(SECRET, USER, 'AB12C', NOW);
	// issuedAt lets the pairing route refuse a link made before a password reset.
	assert.deepEqual(readPairToken(SECRET, token, 'AB12C', NOW + PAIR_SECONDS - 1), { userId: USER, issuedAt: NOW });
	assert.equal(readPairToken(SECRET, token, 'AB12C', NOW + PAIR_SECONDS), null);
	assert.equal(readPairToken(SECRET, token, 'ZZ99Z', NOW), null, 'another session');
	assert.equal(readPairToken('another-secret-that-is-long-enough-xx', token, 'AB12C', NOW), null);
});

test('a tampered, truncated or relabelled token is refused', () => {
	const token = makePairToken(SECRET, USER, 'AB12C', NOW);
	const [u, c, e, sig] = token.split('.');
	for (const bad of [
		`${u}.${c}.${Number(e) + 1000}.${sig}`,
		`${u}.ZZ99Z.${e}.${sig}`,
		`${u}.${c}.${e}`,
		`${token}.x`,
		'',
		null,
		undefined,
		// A control pass has the same shape, so only its label keeps it from working as a pairing link.
		makeControlPass(SECRET, USER, 'AB12C', NOW),
		// A host session has a different shape altogether.
		makeHostSession(SECRET, USER, NOW),
	]) {
		assert.equal(readPairToken(SECRET, bad, 'AB12C', NOW), null, String(bad));
	}
	assert.equal(readControlPass(SECRET, token, 'AB12C', NOW), null);
});

test('a control pass opens its own session for 12 hours and says when it was issued', () => {
	const pass = makeControlPass(SECRET, USER, 'AB12C', NOW);
	assert.deepEqual(readControlPass(SECRET, pass, 'AB12C', NOW + 60), { userId: USER, issuedAt: NOW });
	assert.equal(readControlPass(SECRET, pass, 'AB12C', NOW + CONTROL_SECONDS), null);
	assert.equal(readControlPass(SECRET, pass, 'ZZ99Z', NOW), null);
});

test('a control pass may open only its session control page and host API', () => {
	assert.equal(controlPathCode('/run/AB12C/control'), 'AB12C');
	assert.equal(controlPathCode('/api/r/AB12C/host'), 'AB12C');
	assert.equal(controlPathCode('/api/r/AB12C/host/export'), 'AB12C');
	for (const other of ['/decks', '/hosts', '/api/host/pair', '/api/host/sessions', '/run/AB12C/control/x', '/api/r/AB12C/host/other', '/run/ab12c/control']) {
		assert.equal(controlPathCode(other), null, other);
	}
});
