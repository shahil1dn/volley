export const MAX_WORD_LENGTH = 25;
export const WORDS_PER_PERSON = 3;

// Marks that never change which word was meant: "A.I." is "AI". Symbols that
// can (C, C++ and C#; R&D) are left out on purpose. tests/folded-marks.ts holds
// the same list, and the database tests check normalise_word drops it too.
const FOLDED_MARKS = /[.,\-_'"!?:;()[\]{}/\\*`~^|\u00a1\u00ab\u00b7\u00bb\u00bf\u2010-\u2015\u2018-\u201f\u2022\u2026\u2039\u203a]/g;

// The key a word-cloud answer is counted under, or null if it can't be sent.
// Answers that differ only in how they were typed grow one word: capitals,
// accents (é is e), the marks above, spaces ("chat gpt" is "chatgpt") and a
// letter held down ("cooool" is "cool"). Never typo matching: that would join
// "rain" and "train". The database's normalise_word is the rule that counts;
// this mirrors it so the phone refuses exactly what the server would.
export function normaliseWord(raw: string): string | null {
  // What the room sees: ends trimmed, runs of space made one, case kept.
  const spelling = raw.trim().replace(/\s+/g, ' ');
  // Counted in characters, as the database counts them: .length would count
  // an emoji as two and refuse words the server accepts.
  const characters = [...spelling].length;
  if (characters === 0 || characters > MAX_WORD_LENGTH) return null;
  const folded = spelling
    .normalize('NFD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(FOLDED_MARKS, '')
    .replace(/\s/g, '')
    // Two of a letter is a real spelling ("cool"), so three or more become two.
    .replace(/([a-z])\1{2,}/g, '$1$1')
    .normalize('NFC');
  // A word made only of marks ("?") still counts, as itself.
  return folded || spelling;
}

export type WordCount = { text: string; count: number };

// Biggest first, then alphabetical so words with equal counts do not
// shuffle around the screen every time a new one arrives.
export function countWords(texts: string[]): WordCount[] {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return [...counts]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

// A word's size in vw, ported from the prototype (measured to fit at 1280×720
// and 1024×768). Many distinct words need smaller type to fit one screen. The
// projector and the PNG export both size words with this. Size grows in step
// with the share of the top word's count (it was the square root, which drew
// a word said once two thirds as big as one said three times).
export function wordSizeVw(count: number, biggest: number, distinct: number): number {
  const smallest = 1.4;
  const largest = Math.max(3.5, 8 - distinct * 0.08);
  return smallest + (largest - smallest) * (count / biggest);
}

// Places the biggest word in the middle and alternates the rest outwards, so
// the cloud has a centre instead of reading like a sorted list.
export function centreOut<T>(sorted: T[]): T[] {
  const arranged: T[] = [];
  sorted.forEach((item, i) => (i % 2 === 0 ? arranged.push(item) : arranged.unshift(item)));
  return arranged;
}
