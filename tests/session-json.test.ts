// The laptop tool's upload (POST /api/host/sessions): the same limits as the /decks
// form, plus slides. The database checks again (tests/db-slides.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSessionJson } from '../src/lib/server/session-json.ts';
import { MAX_ACTIVITIES, MAX_SLIDE_HTML_CHARS, MAX_SLIDE_NOTES_CHARS } from '../src/lib/session-limits.ts';

const slide = { type: 'slide', prompt: 'Cover', html: '<section></section>', notes: 'Hi' };

test('a talk of slides and activities is read, trimmed, with only the fields each type keeps', () => {
	const parsed = parseSessionJson({
		items: [
			{ ...slide, extra: 1 },
			{ type: 'poll', prompt: ' Q? ', options: [' a ', 'b'], html: 'no' },
			{ type: 'feedback', prompt: 'Form', questions: [{ text: 'Q', scale: 'stars' }] },
			{ type: 'qna', prompt: 'Ask' },
		],
	});
	assert.deepEqual(parsed, {
		ok: true,
		items: [
			slide,
			{ type: 'poll', prompt: 'Q?', options: ['a', 'b'] },
			{ type: 'feedback', prompt: 'Form', questions: [{ text: 'Q', scale: 'stars' }] },
			{ type: 'qna', prompt: 'Ask' },
		],
	});
});

test('a slide without notes gets empty notes', () => {
	const parsed = parseSessionJson({ items: [{ type: 'slide', prompt: 'A', html: '<p>' }] });
	assert.ok(parsed.ok && parsed.items[0].type === 'slide' && parsed.items[0].notes === '');
});

test('refused: nothing, too many, unknown type, no title, a slide too big, with long notes or a meta tag, a bad poll or form', () => {
	const refused = [
		null,
		{},
		{ items: [] },
		{ items: Array.from({ length: MAX_ACTIVITIES + 1 }, () => slide) },
		{ items: [{ type: 'quiz', prompt: 'x' }] },
		{ items: [{ ...slide, prompt: '  ' }] },
		{ items: [{ ...slide, html: '' }] },
		{ items: [{ ...slide, html: 'x'.repeat(MAX_SLIDE_HTML_CHARS + 1) }] },
		{ items: [{ ...slide, notes: 'x'.repeat(MAX_SLIDE_NOTES_CHARS + 1) }] },
		{ items: [{ ...slide, notes: 3 }] },
		{ items: [{ ...slide, html: '<section><META http-equiv="refresh" content="0;url=https://x"></section>' }] },
		{ items: [{ type: 'poll', prompt: 'Q', options: ['a'] }] },
		{ items: [{ type: 'poll', prompt: 'Q', options: ['a', 'A'] }] },
		{ items: [{ type: 'feedback', prompt: 'F', questions: [{ text: 'Q', scale: 'nope' }] }] },
	];
	for (const body of refused) assert.equal(parseSessionJson(body).ok, false, JSON.stringify(body)?.slice(0, 80));
	assert.equal(parseSessionJson({ items: Array.from({ length: MAX_ACTIVITIES }, () => slide) }).ok, true);
});
