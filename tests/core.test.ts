import { test } from 'node:test';
import assert from 'node:assert/strict';
import { centreOut, countWords, normaliseWord, wordSizeVw } from '../src/lib/words.ts';
import { FOLDED_MARKS } from './folded-marks.ts';
import { CODE_PATTERN, hashHostToken, hostTokenMatches, makeHostToken, makeJoinCode } from '../src/lib/server/host-token.ts';

test('normaliseWord rejects empty and overlong, measuring the spelling as typed', () => {
  assert.equal(normaliseWord('   '), null);
  assert.equal(normaliseWord('abcde'.repeat(5)), 'abcde'.repeat(5));
  assert.equal(normaliseWord('abcde'.repeat(5) + 'f'), null);
  // 25 characters on screen with its spaces, though its key is shorter.
  assert.equal(normaliseWord('a b c d e f g h i j k l m'), 'abcdefghijklm');
  assert.equal(normaliseWord('a b c d e f g h i j k l m n'), null);
  // Emoji count as one character each, as in the database's check.
  assert.equal(normaliseWord('😀'.repeat(25)), '😀'.repeat(25));
  assert.equal(normaliseWord('😀'.repeat(26)), null);
});

test('normaliseWord folds capitals, punctuation, spaces, accents and a held-down letter', () => {
  const folds = (key: string, typed: string[]) => {
    for (const word of typed) assert.equal(normaliseWord(word), key, JSON.stringify(word));
  };
  folds('ai', ['AI', 'ai', 'A.I.', 'a-i', ' A I ', '\u201cAI\u201d', 'AI!']);
  folds('chatgpt', ['chat gpt', 'ChatGPT', 'Chat-GPT', 'chat_gpt']);
  folds('machinelearning', ['  Machine   Learning ', 'machine-learning']);
  // é as one character, and as e followed by an accent mark.
  folds('cafe', ['café', 'CAFÉ', 'cafe\u0301', 'cafe']);
  folds('naive', ['naïve', 'Naive']);
  folds('cool', ['cool', 'coool', 'cooool', 'COOOOOOL']);
  for (const mark of FOLDED_MARKS) {
    assert.equal(normaliseWord(`a${mark}b`), 'ab', `U+${mark.codePointAt(0)?.toString(16)}`);
  }
});

test('normaliseWord keeps different words apart', () => {
  // No typo matching (deferred): it would join real words in front of the room.
  assert.notEqual(normaliseWord('rain'), normaliseWord('train'));
  assert.notEqual(normaliseWord('chatgtp'), normaliseWord('chatgpt'));
  // Two of a letter is a real spelling; only three or more in a row fold.
  assert.notEqual(normaliseWord('cool'), normaliseWord('col'));
  // Digits stay as typed.
  assert.notEqual(normaliseWord('1000'), normaliseWord('100'));
  // Symbols that make a different word are kept.
  assert.deepEqual(['C', 'C++', 'C#', 'R&D', 'RD'].map(normaliseWord), ['c', 'c++', 'c#', 'r&d', 'rd']);
  // Other alphabets keep their letters, and Hangul comes back whole.
  assert.equal(normaliseWord('한국'), '한국');
  assert.equal(normaliseWord('Привет'), 'привет');
  // A word made only of marks still counts, as itself.
  assert.equal(normaliseWord('?'), '?');
  assert.equal(normaliseWord(' ... '), '...');
  assert.notEqual(normaliseWord('?'), normaliseWord('!'));
});

test('countWords counts repeats and orders biggest first, ties alphabetical', () => {
  // deliberately out of order, so an unsorted result cannot pass
  assert.deepEqual(countWords(['zebra', 'ai', 'bots', 'ai', 'zebra', 'ai']), [
    { text: 'ai', count: 3 },
    { text: 'zebra', count: 2 },
    { text: 'bots', count: 1 },
  ]);
  assert.deepEqual(countWords(['b', 'a']), [{ text: 'a', count: 1 }, { text: 'b', count: 1 }]);
});

test('centreOut puts the biggest word in the middle', () => {
  assert.deepEqual(centreOut([1, 2, 3, 4, 5]), [4, 2, 1, 3, 5]);
});

// Words said less often should be drawn smaller. A size follows the share of the top word's
// count, not its square root, so a word said once beside one said three times is clearly minor.
test('a word said less often is drawn smaller, in step with how often it was said', () => {
	const [once, twice, top] = [1, 2, 3].map((count) => wordSizeVw(count, 3, 10));
	assert.ok(once < twice && twice < top);
	assert.ok(once <= top / 2, `once is ${(once / top).toFixed(2)} of the top word, at most half`);
	assert.ok(twice <= (top * 3) / 4, `twice is ${(twice / top).toFixed(2)} of the top word, at most three quarters`);
	assert.equal(wordSizeVw(3, 3, 10), wordSizeVw(10, 10, 10), 'the top word is the same size whatever its count');
	assert.ok(wordSizeVw(1, 40, 10) >= 1.4, 'never below the smallest readable size');
});

test('join codes are 5 unambiguous characters', () => {
  for (let i = 0; i < 500; i++) {
    const code = makeJoinCode();
    assert.match(code, CODE_PATTERN);
    assert.doesNotMatch(code, /[01IO]/);
  }
});

test('host key: only the right token matches the stored hash', () => {
  const token = makeHostToken();
  const stored = hashHostToken(token);
  assert.equal(hostTokenMatches(token, stored), true);
  assert.equal(hostTokenMatches(makeHostToken(), stored), false);
  assert.equal(hostTokenMatches(token, 'abc'), false);
  assert.notEqual(stored, token);
});
