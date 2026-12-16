// A slide's page as the projector's sandboxed frame shows it (migration 0021).
// Slides are written for one fixed screen size and scaled to fit the projector.
export const SLIDE_WIDTH = 1920;
export const SLIDE_HEIGHT = 1080;

const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// Every animation jumps to its end and nothing transitions: a deck shows a slide you go back to as it
// was left. A slide's own !important rules that are more specific (a spinner that always spins) still win.
const AT_REST = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition:none!important}';

/** The whole document for the frame's srcdoc. The policy inside it allows pictures,
 *  fonts and styles from this site only, and nothing else: no scripts, no connections,
 *  no frames, no forms. The frame's own sandbox blocks scripts as well.
 *  `atRest`: shown with its motion already finished (reached by going back). */
export function slideDocument(html: string, origin: string, { atRest = false } = {}): string {
	const site = attribute(origin);
	const policy = `default-src 'none'; img-src ${site} data:; font-src ${site} data:; style-src 'unsafe-inline' ${site}; form-action 'none'; base-uri ${site}`;
	return (
		'<!doctype html><html><head><meta charset="utf-8">' +
		`<meta http-equiv="Content-Security-Policy" content="${policy}">` +
		`<base href="${site}/">` +
		`<style>html,body{margin:0;width:${SLIDE_WIDTH}px;height:${SLIDE_HEIGHT}px;overflow:hidden}${atRest ? AT_REST : ''}</style>` +
		`</head><body>${html}</body></html>`
	);
}
