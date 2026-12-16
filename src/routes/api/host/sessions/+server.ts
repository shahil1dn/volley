import { error, json } from '@sveltejs/kit';
import { HOST_SESSION_SECRET } from '$env/static/private';
import { makePairToken } from '$lib/server/control-pass';
import { dbCall } from '$lib/server/db';
import { sessionIssuedAt } from '$lib/server/host-session';
import { parseSessionJson } from '$lib/server/session-json';
import type { RequestHandler } from './$types';

// Starts a session sent whole as JSON, slides included: what the laptop tool
// (scripts/talk/volley.ts) calls. Guarded by hooks.server.ts like every /api/host
// path: only a signed-in host reaches here, as locals.host. A cross-site page can't
// send this: a JSON body needs a CORS preflight, and this route allows none.
export const POST: RequestHandler = async ({ locals, request, url, setHeaders }) => {
	// A paired phone's pass never reaches here (hooks.server.ts); checked again so that stays true.
	if (!locals.host || locals.paired) error(403, 'Not a host');
	setHeaders({ 'cache-control': 'no-store' });
	if (!request.headers.get('content-type')?.startsWith('application/json')) {
		return json({ status: 'invalid', message: 'Send JSON.' }, { status: 415 });
	}
	const parsed = parseSessionJson(await request.json().catch(() => null));
	if (!parsed.ok) return json({ status: 'invalid', message: parsed.message }, { status: 400 });

	const result = await dbCall<{ status: string; code?: string }>('start_session', [locals.host.userId, JSON.stringify(parsed.items)]);
	if (!result) error(500, 'Could not start the session');
	if (result.status === 'not_host') error(403, 'Not a host');
	if (result.status !== 'ok' || !result.code) {
		return json({ status: 'invalid', message: 'The database refused the session. Check each item.' }, { status: 400 });
	}
	const issuedAt = sessionIssuedAt(Math.floor(Date.now() / 1000), locals.host.sessionsValidAfter);
	const pairToken = makePairToken(HOST_SESSION_SECRET, locals.host.userId, result.code, issuedAt);
	return json({
		status: 'ok',
		code: result.code,
		screen: `${url.origin}/run/${result.code}`,
		control: `${url.origin}/run/${result.code}/control`,
		join: `${url.origin}/j/${result.code}`,
		// For the host's phone, shown on the laptop only: opens the controls with no password (control-pass.ts).
		pair: `${url.origin}/run/${result.code}/pair?t=${encodeURIComponent(pairToken)}`,
	});
};
