import { expect, test } from 'vitest';
import { conflictName, isMergeable, normalizeKey } from '../../src/core/keys.ts';
import { sha256 } from '../../src/core/hash.ts';

test('keys are NFC with no leading slash', () => {
  expect(normalizeKey('/Cafe\u0301/a.md')).toBe('Caf\u00e9/a.md');
});

test('only notes and text files are mergeable', () => {
  expect(['a.md', 'b.TXT', 'c.canvas', 'd.base', 'e.png'].map(isMergeable)).toEqual([true, true, false, false, false]);
});

test('conflict names are legal on every system', () => {
  const t = new Date(2026, 11, 26, 14, 39).getTime();
  expect(conflictName('Maps/plan.canvas', t)).toBe('Maps/plan (conflict 2026-12-26 14.39).canvas');
  expect(conflictName('v1.2/LICENSE', t)).toBe('v1.2/LICENSE (conflict 2026-12-26 14.39)');
});

test('hashes are lowercase hex SHA-256', async () => {
  expect(await sha256(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
