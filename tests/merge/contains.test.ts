import { expect, test } from 'vitest';
import { contains } from '../../src/merge/contains.ts';

const has = (fuller: string, other: string, mode: 'exact' | 'fillable' = 'fillable') =>
  contains(fuller.split('\n'), other.split('\n'), mode);

test('a filled checkbox contains the empty one', () => {
  expect(has('# Day\n- [x] call bank', '# Day\n- [ ] ')).toBe(true);
  expect(has('# Day\n- [ ] call bank', '# Day\n- [ ]')).toBe(true);
});

test('a filled bullet, number and heading contain the empty ones', () => {
  expect(has('- milk\n1. first\n## Plans', '- \n1. \n## ')).toBe(true);
});

test('an empty bullet is not "filled in" by a divider', () => expect(has('---', '-')).toBe(false));

test('a ticked task contains the unticked one, not the reverse', () => {
  expect(has('- [x] call bank', '- [ ] call bank')).toBe(true);
  expect(has('- [ ] call bank', '- [x] call bank')).toBe(false);
});

test('a longer line does not swallow a short typed one', () => expect(has('call bank', 'call')).toBe(false));

test('order matters', () => expect(has('b\na', 'a\nb')).toBe(false));

test('blank lines carry no text, so a missing one does not matter', () => {
  expect(has('a\nb', 'a\n\nb')).toBe(true);
  expect(has('a\nb', 'a\n\nb', 'exact')).toBe(false);
});

test('exact mode does not fill or tick', () => {
  expect(has('- [ ] x', '- [ ] ', 'exact')).toBe(false);
  expect(has('- [x] x', '- [ ] x', 'exact')).toBe(false);
  expect(has('a\nb', 'b', 'exact')).toBe(true);
});
