import { expect, test } from 'vitest';
import { mergeWords } from '../../src/merge/words.ts';

test('different words merge', () => {
  expect(mergeWords('the red fox runs', 'the blue fox runs', 'the red fox sleeps')).toBe('the blue fox sleeps');
});
test('ticking a task and rewording it merge', () => {
  expect(mergeWords('- [ ] call bank', '- [x] call bank', '- [ ] call the bank')).toBe('- [x] call the bank');
});
test('the same word changed both ways is refused', () => expect(mergeWords('a b', 'a c', 'a d')).toBeNull());
test('words from any language are whole words', () => {
  expect(mergeWords('кот спит дома', 'пёс спит дома', 'кот спит там')).toBe('пёс спит там');
});
