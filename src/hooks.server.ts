import type { Handle } from '@sveltejs/kit';
import { controlPathCode } from '$lib/server/control-pass';
import { clearedHostCookie, currentControlHost, currentHost } from '$lib/server/host-guard';
import { afterSignIn, hostArea } from '$lib/server/host-session';

const signInFor = (path: string) => (afterSignIn(path) === path ? `/?next=${encodeURIComponent(path)}` : '/');

// The one place hosts are checked (A6). Runs before routing, so a host path is
// guarded even before its route exists.
export const handle: Handle = async ({ event, resolve }) => {
	const area = hostArea(event.url.pathname);
	if (!area) return resolve(event);

	const host = await currentHost(event.cookies);
	// Not signed in here, but a phone paired from the host's laptop: it may open that one
	// session's control page and host API, and nothing else (control-pass.ts).
	const code = host === 'signed_out' ? controlPathCode(event.url.pathname) : null;
	const paired = code ? await currentControlHost(event.cookies, code) : null;
	if (paired) {
		event.locals.host = paired;
		event.locals.paired = true;
		return resolve(event);
	}
	// A form posted by the page's script (use:enhance) can't follow a redirect to the
	// sign-in page or read a text reply: it would show either as an error page. Say what
	// happened in the shape it reads (see guardReply).
	const enhancedPost = area === 'page' && event.request.method === 'POST' && event.request.headers.get('x-sveltekit-action') === 'true';
	if (host === 'signed_out') {
		const clear = { 'set-cookie': clearedHostCookie(event.cookies) };
		if (enhancedPost) return Response.json({ type: 'error', error: { message: 'signed_out' } }, { status: 401, headers: clear });
		return area === 'api'
			? Response.json({ status: 'signed_out' }, { status: 401, headers: clear })
			// A page asks to come back here after signing in, so a phone that scans the
			// control page's QR code lands on the control page, not the deck list.
			: new Response(null, { status: 303, headers: { location: signInFor(event.url.pathname), ...clear } });
	}
	if (host === 'not_host') {
		if (enhancedPost) return Response.json({ type: 'error', error: { message: 'not_host' } }, { status: 403 });
		return area === 'api'
			? Response.json({ status: 'not_host' }, { status: 403 })
			: new Response("This account isn't a host on this Volley.", { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
	}
	event.locals.host = host;
	return resolve(event);
};
