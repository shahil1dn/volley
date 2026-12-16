// Reads a whole session sent as JSON by the laptop tool (scripts/talk/volley.ts): the
// same items and limits as the /decks form, plus slides (migration 0021). The database
// checks every item again and is the last word.
import { isScale } from '../feedback.ts';
import {
	ACTIVITY_TYPES,
	MAX_ACTIVITIES,
	MAX_FORM_QUESTION_CHARS,
	MAX_FORM_QUESTIONS,
	MAX_OPTION_CHARS,
	MAX_OPTIONS,
	MAX_PROMPT_CHARS,
	MAX_SLIDE_HTML_CHARS,
	MAX_SLIDE_NOTES_CHARS,
	MIN_FORM_QUESTIONS,
	MIN_OPTIONS,
} from '../session-limits.ts';

type JsonItem =
	| { type: 'word_cloud' | 'qna' | 'thanks'; prompt: string }
	| { type: 'poll'; prompt: string; options: string[] }
	| { type: 'feedback'; prompt: string; questions: { text: string; scale: string }[] }
	| { type: 'slide'; prompt: string; html: string; notes: string };

// The builder's types, and slides, which only this route takes.
const TYPES: ReadonlySet<string> = new Set([...ACTIVITY_TYPES.map(([value]) => value), 'slide']);
const chars = (value: string) => [...value].length;
const isText = (value: unknown, min: number, max: number): value is string =>
	typeof value === 'string' && chars(value.trim()) >= min && chars(value.trim()) <= max;

/** The items, or the first problem in plain words (with the item's number, from 1). */
export function parseSessionJson(body: unknown): { ok: true; items: JsonItem[] } | { ok: false; message: string } {
	const items = (body as { items?: unknown } | null)?.items;
	if (!Array.isArray(items) || items.length === 0) return { ok: false, message: 'Send at least one item.' };
	if (items.length > MAX_ACTIVITIES) return { ok: false, message: `A session holds at most ${MAX_ACTIVITIES} items; this has ${items.length}.` };
	const out: JsonItem[] = [];
	for (const [i, raw] of items.entries()) {
		const at = `Item ${i + 1}`;
		const item = raw as Record<string, unknown> | null;
		const type = item?.type;
		if (typeof type !== 'string' || !TYPES.has(type)) return { ok: false, message: `${at}: unknown type.` };
		if (!isText(item!.prompt, 1, MAX_PROMPT_CHARS)) return { ok: false, message: `${at}: needs a title or question of 1 to ${MAX_PROMPT_CHARS} characters.` };
		const prompt = (item!.prompt as string).trim();
		if (type === 'slide') {
			const { html, notes = '' } = item as { html?: unknown; notes?: unknown };
			if (typeof html !== 'string' || chars(html) < 1 || chars(html) > MAX_SLIDE_HTML_CHARS) {
				return { ok: false, message: `${at} ("${prompt}"): a slide's page must be 1 to ${MAX_SLIDE_HTML_CHARS} characters.` };
			}
			// The frame's sandbox and content policy don't stop a meta refresh from loading an outside
			// page onto the projector, and this API takes JSON from anywhere, so refuse it here.
			if (/<meta\b/i.test(html)) return { ok: false, message: `${at} ("${prompt}"): a slide can't contain a <meta> tag.` };
			if (typeof notes !== 'string' || chars(notes) > MAX_SLIDE_NOTES_CHARS) {
				return { ok: false, message: `${at} ("${prompt}"): notes must be text of at most ${MAX_SLIDE_NOTES_CHARS} characters.` };
			}
			out.push({ type, prompt, html, notes });
		} else if (type === 'poll') {
			const options = (item as { options?: unknown }).options;
			if (!Array.isArray(options) || options.length < MIN_OPTIONS || options.length > MAX_OPTIONS || !options.every((o) => isText(o, 1, MAX_OPTION_CHARS))) {
				return { ok: false, message: `${at}: a poll needs ${MIN_OPTIONS} to ${MAX_OPTIONS} options of 1 to ${MAX_OPTION_CHARS} characters.` };
			}
			const trimmed = (options as string[]).map((o) => o.trim());
			if (new Set(trimmed.map((o) => o.toLowerCase())).size !== trimmed.length) return { ok: false, message: `${at}: two options are the same.` };
			out.push({ type, prompt, options: trimmed });
		} else if (type === 'feedback') {
			const questions = (item as { questions?: unknown }).questions;
			if (
				!Array.isArray(questions) ||
				questions.length < MIN_FORM_QUESTIONS ||
				questions.length > MAX_FORM_QUESTIONS ||
				!questions.every((q) => isText(q?.text, 1, MAX_FORM_QUESTION_CHARS) && isScale(q?.scale))
			) {
				return { ok: false, message: `${at}: a feedback form needs ${MIN_FORM_QUESTIONS} to ${MAX_FORM_QUESTIONS} questions, each with a scale.` };
			}
			out.push({ type, prompt, questions: questions.map((q) => ({ text: q.text.trim(), scale: q.scale })) });
		} else {
			out.push({ type: type as 'word_cloud' | 'qna' | 'thanks', prompt });
		}
	}
	return { ok: true, items: out };
}
