import { createHmac, timingSafeEqual } from 'node:crypto';
import { UUID_PATTERN } from './host-session.ts';

// The phone remote (ADR-019): a signed-in host's laptop shows a QR code of
// a pairing link; the phone that opens it gets a control pass for that one session,
// with no password typed on the phone.
//
// * The pairing link (`/run/<code>/pair?t=<pair token>`) works for PAIR_SECONDS only,
//   so a link seen over a shoulder soon stops working. It is never put on the projector.
// * The control pass, an httpOnly cookie, opens that session's control page and host
//   API and nothing else: no other session, no deck list, no host admin. It runs out
//   after CONTROL_SECONDS, and like a host session it ends when the host's password is
//   reset (`issuedAt` is checked against sessionsValidAfter) or the host is removed.
//
// Both are `<user id>.<code>.<expiry>.<signature>`, signed with the host-session secret
// under their own labels, so neither can pass for the other or for a host session.

export const PAIR_SECONDS = 10 * 60;
export const CONTROL_SECONDS = 12 * 60 * 60;
const CODE = /^[A-Z0-9]{5}$/;

type Kind = 'pair' | 'control';
const sign = (secret: string, kind: Kind, userId: string, code: string, expires: number) =>
	createHmac('sha256', secret).update(`${kind}:${userId}:${code}:${expires}`).digest();

function make(secret: string, kind: Kind, userId: string, code: string, expires: number): string {
	return `${userId}.${code}.${expires}.${sign(secret, kind, userId, code, expires).toString('base64url')}`;
}

function read(secret: string, kind: Kind, token: string | null | undefined, nowSeconds: number) {
	const [userId, code, expiresText, signature, ...rest] = (token ?? '').split('.');
	if (rest.length > 0 || !UUID_PATTERN.test(userId ?? '') || !CODE.test(code ?? '') || !/^\d{1,12}$/.test(expiresText ?? '') || !signature) return null;
	const expires = Number(expiresText);
	if (expires <= nowSeconds) return null;
	const expected = sign(secret, kind, userId, code, expires);
	const given = Buffer.from(signature, 'base64url');
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
	return { userId, code, expires };
}

// `issuedAt` as for a host session: callers pass sessionIssuedAt(...), so a link made in the second of a
// password reset counts from after it, like a sign-in in that second.
export const makePairToken = (secret: string, userId: string, code: string, issuedAt: number) =>
	make(secret, 'pair', userId, code, issuedAt + PAIR_SECONDS);

/** The host a pairing link is for, with when it was made, or null if it's expired, forged or for another session. */
export function readPairToken(secret: string, token: string | null | undefined, code: string, nowSeconds: number) {
	const found = read(secret, 'pair', token, nowSeconds);
	return found && found.code === code ? { userId: found.userId, issuedAt: found.expires - PAIR_SECONDS } : null;
}

export const makeControlPass = (secret: string, userId: string, code: string, issuedAt: number) =>
	make(secret, 'control', userId, code, issuedAt + CONTROL_SECONDS);

/** The host a control pass speaks for, if it is valid for this session; with when it was issued. */
export function readControlPass(secret: string, token: string | null | undefined, code: string, nowSeconds: number) {
	const found = read(secret, 'control', token, nowSeconds);
	return found && found.code === code ? { userId: found.userId, issuedAt: found.expires - CONTROL_SECONDS } : null;
}

/** The session a host path belongs to, for the paths a control pass may open: the
 *  control page and the session's host API. Null for every other path. */
export function controlPathCode(pathname: string): string | null {
	return (
		pathname.match(/^\/run\/([A-Z0-9]{5})\/control\/?$/)?.[1] ??
		pathname.match(/^\/api\/r\/([A-Z0-9]{5})\/host(?:\/export)?\/?$/)?.[1] ??
		null
	);
}
