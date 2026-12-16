import { redirect } from '@sveltejs/kit';
import { HOST_SESSION_SECRET } from '$env/static/private';
import { readPairToken } from '$lib/server/control-pass';
import { dbCall } from '$lib/server/db';
import { startControlPass } from '$lib/server/host-guard';
import { CODE_PATTERN } from '$lib/server/host-token';
import { sessionIssuedAt } from '$lib/server/host-session';
import type { RequestHandler } from './$types';

// Where the phone remote's QR code leads (control-pass.ts): a valid pairing link gives
// this phone a control pass for the one session and opens its control page. Anything
// else goes to the ordinary sign-in, which also returns to the control page.
export const GET: RequestHandler = async ({ params, url, cookies, setHeaders }) => {
	setHeaders({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
	const code = params.code;
	const signIn = `/?next=${encodeURIComponent(`/run/${code}/control`)}`;
	if (!CODE_PATTERN.test(code)) redirect(303, '/');
	const now = Math.floor(Date.now() / 1000);
	const pair = readPairToken(HOST_SESSION_SECRET, url.searchParams.get('t'), code, now);
	if (!pair) redirect(303, signIn);
	// Still a host, and this is still their session (host_view checks both).
	const profile = await dbCall<{ sessionsValidAfter: number }>('host_profile', [pair.userId]);
	const view = profile ? await dbCall<{ status: string }>('host_view', [pair.userId, code]) : null;
	// A password reset must also stop links made before it, or a photographed QR code outlives the reset.
	if (!profile || pair.issuedAt < profile.sessionsValidAfter || !view || view.status === 'ended') redirect(303, signIn);
	startControlPass(cookies, pair.userId, code, sessionIssuedAt(now, profile.sessionsValidAfter));
	redirect(303, `/run/${code}/control`);
};
