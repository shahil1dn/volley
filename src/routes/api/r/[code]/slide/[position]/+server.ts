import { error, json } from '@sveltejs/kit';
import { dbCall } from '$lib/server/db';
import { CODE_PATTERN } from '$lib/server/host-token';
import type { RequestHandler } from './$types';

// A slide's page, for the projector (migration 0021). The database serves only a
// slide the room has reached, so once a page is served it stays servable and the
// CDN may keep it. It is sent as JSON, never as a page of our own: opened directly,
// slide HTML must not run on this site. The projector shows it in a sandboxed frame.
export const GET: RequestHandler = async ({ params, setHeaders }) => {
	if (!CODE_PATTERN.test(params.code) || !/^\d{1,3}$/.test(params.position)) error(404, 'No such slide');

	const html = await dbCall<string>('get_slide', [params.code, Number(params.position)]);
	if (html === null) {
		// Not reached yet (or no such slide): never cached, so it can appear a moment later.
		return json({ status: 'not_found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
	}
	setHeaders({
		'cdn-cache-control': 'public, s-maxage=3600',
		'cache-control': 'public, max-age=300',
		'content-security-policy': "sandbox; default-src 'none'",
		'x-content-type-options': 'nosniff',
	});
	return json({ html });
};
