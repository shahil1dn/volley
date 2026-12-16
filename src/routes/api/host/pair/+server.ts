import { error, json } from '@sveltejs/kit';
import { HOST_SESSION_SECRET } from '$env/static/private';
import { makePairToken, PAIR_SECONDS } from '$lib/server/control-pass';
import { dbCall } from '$lib/server/db';
import { sessionIssuedAt } from '$lib/server/host-session';
import { CODE_PATTERN } from '$lib/server/host-token';
import type { RequestHandler } from './$types';

// A fresh pairing link for the phone remote, for one of this host's sessions. Guarded by
// hooks.server.ts (an /api/host path): a full host sign-in only, never a phone's pass.
export const POST: RequestHandler = async ({ locals, request, url, setHeaders }) => {
	// A paired phone's pass never reaches here (hooks.server.ts); checked again so that stays true.
	if (!locals.host || locals.paired) error(403, 'Not a host');
	setHeaders({ 'cache-control': 'no-store' });
	const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
	const code = typeof body?.code === 'string' ? body.code : '';
	if (!CODE_PATTERN.test(code)) return json({ status: 'invalid' }, { status: 400 });
	const view = await dbCall<{ status: string }>('host_view', [locals.host.userId, code]);
	if (!view) return json({ status: 'not_found' }, { status: 404 });
	if (view.status === 'ended') return json({ status: 'ended' }, { status: 409 });
	const token = makePairToken(
		HOST_SESSION_SECRET,
		locals.host.userId,
		code,
		sessionIssuedAt(Math.floor(Date.now() / 1000), locals.host.sessionsValidAfter),
	);
	return json({ status: 'ok', link: `${url.origin}/run/${code}/pair?t=${encodeURIComponent(token)}`, seconds: PAIR_SECONDS });
};
