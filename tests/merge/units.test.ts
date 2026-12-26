import { expect, test } from 'vitest';
import { CLASH_END, CLASH_START, isBlock, joinNote, splitNote } from '../../src/merge/units.ts';

test.each([
  'a\nb\n',
  'a\n\n\nb',
  '',
  '\n',
  '---\ntags:\n  - x\ndate: 2026\n---\nbody',
  '---\ndate: 2026\n---',
  '---\n---\nbody',
  '---\nnot properties\n---\n',
  '---\nnever closed\nbody',
  'x\n```js\ncode\n```\ny',
  '```\nnever closed\nz',
  '| a | b |\n|---|---|\n| 1 | 2 |\nend',
  '$$\nx^2\n$$',
  '$$ never closed\nz',
])('split then join gives back the same text: %j', (text) => {
  expect(joinNote(splitNote(text))).toBe(text);
});

test('a table and a code block are one unit each', () => {
  expect(splitNote('| a |\n|---|\n| 1 |\ntext\n```\nx\ny\n```').body).toEqual(['| a |\n|---|\n| 1 |', 'text', '```\nx\ny\n```']);
});

test('a longer fence is not closed by a shorter one inside it', () => {
  expect(splitNote('````\n```\n````\nafter').body).toEqual(['````\n```\n````', 'after']);
});

test('properties keep their list items', () => {
  expect(splitNote('---\ntags:\n  - x\ndate: 2026\n---\n').properties).toEqual([
    { name: 'tags', text: 'tags:\n  - x' },
    { name: 'date', text: 'date: 2026' },
  ]);
});

test('properties that cannot be told apart stay in one piece', () => {
  expect(splitNote('---\nloose line\na: 1\n---\n').properties).toEqual([{ name: '', text: 'loose line\na: 1' }]);
  expect(splitNote('---\na: 1\na: 2\n---\n').properties).toEqual([{ name: '', text: 'a: 1\na: 2' }]);
});

test('a clash block is one unit, unless its end is missing', () => {
  const block = `${CLASH_START}\n==⚠ On A, T:==\nx\n${CLASH_END}`;
  expect(splitNote(`a\n${block}\nb`).body).toEqual(['a', block, 'b']);
  expect(splitNote(`${CLASH_START}\nx`).body).toEqual([CLASH_START, 'x']);
});

test('blocks are recognised', () => {
  expect(['text', '- item', '| a |', '```\nx\n```', '$$\nx\n$$'].map(isBlock)).toEqual([false, false, true, true, true]);
});
