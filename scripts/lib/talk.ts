// Turns a talk folder (slides written as HTML, plus the live activities that sit between
// them) into the items of one Volley session (migration 0021). Runs on the host's laptop
// before upload; the server and the database check every item again.
//
// A talk folder holds:
//   deck.json        { order: [slide id, ...] }  (the claude.ai deck format; other keys ignored)
//   deck.css         the shared look, put inside every slide
//   slides/<id>.html one <section> each; its <aside> is the speaker notes
//   activities.json  [{ after: <slide id>, type, prompt, options?, questions? }, ...]
//                    `after` may be <slide id>#<n>: after the slide's n-th screen (1 = before any click), so a quiz
//                    poll can sit between its question and the click that reveals the answer.
//   assets/          pictures the slides use, named as the slides refer to them (optional)
//
// Slides are written for 1920x1080. A slide's `.fragment` parts appear one click at a time
// in the deck; here each click becomes its own slide, so Next reveals the next part. The part
// that click reveals is also `current-fragment`, so it alone fades in as the new slide loads.
import { brand } from '../../src/lib/brand.ts';
import { MAX_PROMPT_CHARS, MAX_SLIDE_HTML_CHARS, MAX_SLIDE_NOTES_CHARS } from '../../src/lib/session-limits.ts';
import { fontCss, palette, themeCss } from '../../src/lib/theme.ts';

type SlideItem = { type: 'slide'; prompt: string; html: string; notes: string };
type ActivityItem = { type: string; prompt: string; options?: string[]; questions?: { text: string; scale: string }[] };
export type Activity = ActivityItem & { after: string };
type TalkItem = SlideItem | ActivityItem;

// A talk follows the copy's brand: every slide carries the colours and fonts of src/lib/brand.ts, under the
// same names the app's own stylesheet uses (--paper, --ink, --accent, --font-display…), for deck.css to use.
// A slide can load only from this site (the frame's content policy), so a font from anywhere else falls back
// to the next one in its list.
const BRAND_CSS = themeCss(palette(brand.colours)) + fontCss(brand.fonts);

const chars = (value: string) => [...value].length;

function decodeEntities(text: string): string {
	return text
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

const plainText = (html: string) => decodeEntities(html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** The slide's title for the host's list: its first heading, else its id. */
export function slideTitle(id: string, html: string): string {
	// A slide may name itself; else its first heading.
	const named = html.match(/<section\b[^>]*\bdata-title="([^"]*)"/i)?.[1];
	if (named) return slideTitle(id, `<h1>${named}</h1>`);
	const heading = html.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
	const title = heading ? plainText(heading[1]) : '';
	const chosen = title || id;
	return chars(chosen) > MAX_PROMPT_CHARS ? [...chosen].slice(0, MAX_PROMPT_CHARS - 1).join('') + '…' : chosen;
}

/** Splits off the speaker notes (every <aside>) from what goes on screen. */
export function splitNotes(html: string): { body: string; notes: string } {
	const notes: string[] = [];
	const body = html.replace(/<aside\b[^>]*>([\s\S]*?)<\/aside>/gi, (_, inner: string) => {
		notes.push(decodeEntities(inner.replace(/<[^>]*>/g, '')).trim());
		return '';
	});
	return { body: body.trim(), notes: notes.filter(Boolean).join('\n\n') };
}

/** A slide may ask for an extra stylesheet of the talk's by name (`<link rel="stylesheet" href="extra.css">`):
 *  it is put into the slide itself, since a slide can't load one. */
function inlineStyles(html: string, styles: Map<string, string>, problems: string[], id: string): string {
	return html.replace(/<link\b[^>]*\brel=["']?stylesheet["']?[^>]*>/gi, (tag) => {
		const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] ?? '';
		const css = styles.get(href.split('/').pop() ?? '');
		if (css === undefined) {
			problems.push(`Slide "${id}" asks for a stylesheet "${href}" that the talk doesn't have.`);
			return '';
		}
		return `<style>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
	});
}

/** Anything that could run or reach out. The frame blocks all of it anyway; removing it
 *  here as well keeps a stored slide inert wherever it is shown. */
export function stripActive(html: string): string {
	return html
		.replace(/<script\b[\s\S]*?<\/script>/gi, '')
		.replace(/<(iframe|object|embed|form|link|meta|base)\b[^>]*>(?:[\s\S]*?<\/\1>)?/gi, '')
		.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
		.replace(/javascript:/gi, '');
}

/** One slide per click: step k shows the first k `.fragment` parts, the k-th as the current one. */
export function fragmentSteps(html: string): string[] {
	const count = (html.match(/class="[^"]*\bfragment\b[^"]*"/g) ?? []).length;
	if (count === 0) return [html];
	return Array.from({ length: count + 1 }, (_, shown) => {
		let seen = 0;
		return html.replace(/class="([^"]*\bfragment\b[^"]*)"/g, (whole, classes: string) => {
			seen++;
			if (seen > shown) return whole;
			return seen === shown ? `class="${classes} visible current-fragment"` : `class="${classes} visible"`;
		});
	});
}

/** Points the deck's picture addresses at this site's copies, and reports any it hasn't got.
 *  `assets` maps a picture's name in the slides (such as /_blob/7c1a…) to its address here. */
export function mapAssets(html: string, assets: Map<string, string>, missing: Set<string>): string {
	return html.replace(/(<img\b[^>]*\bsrc=")([^"]+)("[^>]*>)/gi, (whole, before: string, src: string, after: string) => {
		if (src.startsWith('data:') || assets.has(src)) return assets.has(src) ? before + assets.get(src) + after : whole;
		missing.add(src);
		// A missing picture is left out rather than shown broken.
		return '';
	});
}

// Like the deck's own viewer: no default margins inside a slide. That viewer also draws
// <x-shape> arrows with a script; here plain CSS draws them.
function slidePage(css: string, body: string): string {
	return `<style>${BRAND_CSS}\n${css}\nsection{width:1920px;height:1080px;box-sizing:border-box;position:relative;overflow:hidden}section *{margin:0}@starting-style{.fragment.visible.current-fragment{opacity:0}}x-shape{display:block}x-shape[kind="arrow-right"]{clip-path:polygon(0 35%,60% 35%,60% 0,100% 50%,60% 100%,60% 65%,0 65%)}</style>${body}`;
}

export type BuiltTalk = { items: TalkItem[]; missingAssets: string[]; problems: string[] };

export function buildTalk(input: {
	order: string[];
	slides: Map<string, string>;
	css: string;
	activities: Activity[];
	assets: Map<string, string>;
	/** Extra stylesheets a slide may ask for, by file name. */
	styles?: Map<string, string>;
}): BuiltTalk {
	const problems: string[] = [];
	const missing = new Set<string>();
	const after = new Map<string, ActivityItem[]>();
	for (const { after: where, ...activity } of input.activities) {
		const id = where.split('#')[0];
		if (!input.order.includes(id)) problems.push(`Activity "${activity.prompt}" follows "${where}", which isn't a slide in the deck.`);
		after.set(where, [...(after.get(where) ?? []), activity]);
	}
	const placed = new Set<string>();
	const items: TalkItem[] = [];
	for (const id of input.order) {
		const raw = input.slides.get(id);
		if (raw === undefined) {
			problems.push(`Slide "${id}" is in the deck's order but has no file.`);
			continue;
		}
		const { body, notes } = splitNotes(raw);
		const clean = mapAssets(stripActive(inlineStyles(body, input.styles ?? new Map(), problems, id)), input.assets, missing);
		const steps = fragmentSteps(clean);
		const title = slideTitle(id, clean);
		for (const [n, step] of steps.entries()) {
			const html = slidePage(input.css, step);
			const prompt = steps.length > 1 ? `${[...title].slice(0, MAX_PROMPT_CHARS - 8).join('')} (${n + 1}/${steps.length})` : title;
			if (chars(html) > MAX_SLIDE_HTML_CHARS) problems.push(`Slide "${id}" is ${chars(html)} characters; the most is ${MAX_SLIDE_HTML_CHARS}.`);
			// Notes on the first step only: they're read once, as the slide comes up.
			const stepNotes = n === 0 ? notes : '';
			if (chars(stepNotes) > MAX_SLIDE_NOTES_CHARS) problems.push(`Slide "${id}" has notes over ${MAX_SLIDE_NOTES_CHARS} characters.`);
			items.push({ type: 'slide', prompt, html, notes: stepNotes });
			const here = `${id}#${n + 1}`;
			if (n < steps.length - 1 && after.has(here)) {
				items.push(...after.get(here)!);
				placed.add(here);
			}
		}
		items.push(...(after.get(id) ?? []));
		placed.add(id);
	}
	for (const where of after.keys()) {
		if (!placed.has(where) && input.order.includes(where.split('#')[0])) problems.push(`"${where}" isn't a click on that slide, so its activity has nowhere to go.`);
	}
	return { items, missingAssets: [...missing], problems };
}
