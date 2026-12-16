// The talk builder (scripts/lib/talk.ts): a deck of HTML slides and its activities
// become one session's items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTalk, fragmentSteps, mapAssets, slideTitle, splitNotes, stripActive } from '../scripts/lib/talk.ts';
import { brand } from '../src/lib/brand.ts';
import { slideDocument } from '../src/lib/slide.ts';

test('notes come out of the <aside>, and never stay on the slide', () => {
	const { body, notes } = splitNotes('<section><h2>Hi</h2><aside>Say &ldquo;hi&rdquo;.\n\nThen go.</aside></section>');
	assert.equal(body, '<section><h2>Hi</h2></section>');
	assert.match(notes, /^Say .*\n\nThen go\.$/);
});

test('a slide is titled by its first heading, else its id', () => {
	assert.equal(slideTitle('x', '<h1>How to start<br>a project</h1>'), 'How to start a project');
	assert.equal(slideTitle('cover', '<p>no heading</p>'), 'cover');
	assert.equal([...slideTitle('x', `<h2>${'a'.repeat(300)}</h2>`)].length, 140);
});

test('anything that could run is taken out', () => {
	const out = stripActive('<p onclick="x()">a</p><img src="a" onerror="x()"><svg onload=x()></svg><script>alert(1)</script><iframe src="x"></iframe><a href="javascript:x">b</a><form><input></form><meta http-equiv="refresh" content="0;url=https://x">');
	assert.doesNotMatch(out, /script|onclick|onerror|onload|iframe|javascript:|<form|<meta/i);
});

test('each click on a slide becomes its own step, and only the part it reveals is current', () => {
	const steps = fragmentSteps('<div class="a fragment">1</div><p class="fragment">2</p>');
	assert.equal(steps.length, 3);
	assert.doesNotMatch(steps[0], /visible|current/);
	assert.match(steps[1], /class="a fragment visible current-fragment">1/);
	assert.match(steps[1], /class="fragment">2/);
	// An earlier part stays shown but is no longer current, so it doesn't fade in again.
	assert.match(steps[2], /class="a fragment visible">1/);
	assert.match(steps[2], /class="fragment visible current-fragment">2/);
	assert.deepEqual(fragmentSteps('<p>plain</p>'), ['<p>plain</p>']);
});

test('pictures point at this site, and a missing one is left out and reported', () => {
	const missing = new Set<string>();
	const out = mapAssets('<img src="/_blob/a" alt=""><img src="/_blob/b" alt="">', new Map([['/_blob/a', '/talks/t/a.png']]), missing);
	assert.equal(out, '<img src="/talks/t/a.png" alt="">');
	assert.deepEqual([...missing], ['/_blob/b']);
});

test('activities go after their slide, or after a given click on it', () => {
	const slides = new Map([
		['one', '<section><h2>One</h2><div class="fragment">answer</div><aside>n</aside></section>'],
		['two', '<section><h2>Two</h2></section>'],
	]);
	const built = buildTalk({
		order: ['one', 'two'],
		slides,
		css: '',
		assets: new Map(),
		activities: [
			{ after: 'one#1', type: 'poll', prompt: 'Guess?', options: ['a', 'b'] },
			{ after: 'two', type: 'qna', prompt: 'Questions?' },
			{ after: 'nowhere', type: 'qna', prompt: 'Lost' },
		],
	});
	assert.deepEqual(built.items.map((i) => i.prompt), ['One (1/2)', 'Guess?', 'One (2/2)', 'Two', 'Questions?']);
	assert.equal((built.items[0] as { notes: string }).notes, 'n');
	assert.equal((built.items[2] as { notes: string }).notes, '');
	assert.equal(built.problems.length, 1);
});

test("the projector's frame document allows only this site's pictures, fonts and styles", () => {
	const doc = slideDocument('<p>hi</p>', 'https://volley.example');
	assert.match(doc, /default-src 'none'; img-src https:\/\/volley\.example data:; font-src https:\/\/volley\.example data:; style-src 'unsafe-inline' https:\/\/volley\.example/);
	assert.doesNotMatch(doc, /script-src/);
	assert.ok(doc.endsWith('<body><p>hi</p></body></html>'));
});

test('a slide reached by going back is shown at rest: its motion ends at once', () => {
	const still = /animation-duration:0s!important;animation-delay:0s!important;transition:none!important/;
	assert.doesNotMatch(slideDocument('<p>hi</p>', 'https://volley.example'), still);
	assert.match(slideDocument('<p>hi</p>', 'https://volley.example', { atRest: true }), still);
});

test('a slide that asks for a stylesheet by name gets it inside the slide; an unknown one is a problem', () => {
	const built = buildTalk({
		order: ['demo', 'odd'],
		slides: new Map([
			['demo', '<link rel="stylesheet" href="extra.css">\n<section data-title="A named slide"><div class="fragment">r</div></section>'],
			['odd', '<link rel="stylesheet" href="nope.css"><section><h2>Odd</h2></section>'],
		]),
		css: '',
		assets: new Map(),
		activities: [],
		styles: new Map([['extra.css', '.cdf{color:red}']]),
	});
	const first = built.items[0] as { prompt: string; html: string };
	assert.equal(first.prompt, 'A named slide (1/2)');
	assert.match(first.html, /<style>\.cdf\{color:red\}<\/style>/);
	assert.doesNotMatch(first.html, /<link/);
	assert.doesNotMatch((built.items[2] as { html: string }).html, /<link|nope/);
	assert.deepEqual(built.problems, ['Slide "odd" asks for a stylesheet "nope.css" that the talk doesn\'t have.']);
});

test("every slide carries the copy's own colours and fonts, ahead of the deck's stylesheet", () => {
	const built = buildTalk({ order: ['a'], slides: new Map([['a', '<section><h2>A</h2></section>']]), css: 'h2{color:var(--accent)}', assets: new Map(), activities: [] });
	const { html } = built.items[0] as { html: string };
	assert.ok(html.includes(`--accent:${brand.colours.accent}`));
	assert.ok(html.includes(`--font-display:${brand.fonts.display}`));
	assert.ok(html.indexOf('--accent:') < html.indexOf('h2{color:var(--accent)}'));
});
