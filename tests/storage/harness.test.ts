import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { readTestServer, testFolder } from '../server/harness.ts';

const file = (content: object, mode = 0o600): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'rs-')), 'test-server.json');
  writeFileSync(path, JSON.stringify(content));
  chmodSync(path, mode);
  return path;
};
const good = { url: 'https://cloud.example.com', user: 'remotely-serve-test', password: 'x' };

test('without a file there is no test server', () => expect(readTestServer('/nowhere/at/all.json')).toBeNull());
test('a test account is accepted', () => expect(readTestServer(file(good))).toEqual(good));
test('any other account is refused', () => {
  expect(() => readTestServer(file({ ...good, user: 'someone' }))).toThrow(/must start with/);
  expect(() => readTestServer(file({ ...good, user: undefined }))).toThrow(/must start with/);
});
test('a file others can read is refused', () => expect(() => readTestServer(file(good, 0o644))).toThrow(/chmod 600/));
test('every run gets its own folder', () => {
  expect(testFolder()).toMatch(/^rs-test-[0-9a-f]{12}$/);
  expect(testFolder()).not.toBe(testFolder());
});
