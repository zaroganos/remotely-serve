import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { Paths } from '../../src/nextcloud/paths.ts';
import { ODD_NAMES } from '../storage/contract.ts';

const paths = new Paths({ url: 'https://cloud.example.com', user: 'ada', folder: 'my notes' });

test('a key becomes an address', () => {
  expect(paths.url('')).toBe('https://cloud.example.com/remote.php/dav/files/ada/my%20notes');
  expect(paths.url('dir/50% #1?.md')).toBe('https://cloud.example.com/remote.php/dav/files/ada/my%20notes/dir/50%25%20%231%3F.md');
  expect(paths.uploads('up-1')).toBe('https://cloud.example.com/remote.php/dav/uploads/ada/up-1');
  expect(paths.uploads('up-1', '.file')).toBe('https://cloud.example.com/remote.php/dav/uploads/ada/up-1/.file');
});

describe('an address becomes a key', () => {
  test('with or without the host, and without the slash that marks a folder', () => {
    expect(paths.key('/remote.php/dav/files/ada/my%20notes/dir/n.md')).toBe('dir/n.md');
    expect(paths.key('https://cloud.example.com/remote.php/dav/files/ada/my%20notes/dir/')).toBe('dir');
    expect(paths.key('/remote.php/dav/files/ada/my%20notes/')).toBe('');
  });
  test('however the server chose to encode it', () => {
    expect(paths.key('/remote.php/dav/files/ada/my%20notes/it%27s%20%28new%29.md')).toBe("it's (new).md");
    expect(paths.key("/remote.php/dav/files/ada/my%20notes/it's%20(new).md")).toBe("it's (new).md");
  });
  test('not if it is outside the folder, or makes no sense', () => {
    for (const href of ['/remote.php/dav/files/ada/my%20notes2/n.md', '/remote.php/dav/files/ada/', '/login', '/remote.php/dav/files/bob/my%20notes/n.md', '/remote.php/dav/files/ada/my%20notes/%E0%A4%A', '']) {
      expect(paths.key(href)).toBeNull();
    }
  });
  test('in one spelling of accents', () => {
    expect(paths.key(`/remote.php/dav/files/ada/my%20notes/${encodeURIComponent('é'.normalize('NFD'))}.md`)).toBe('é.md'.normalize('NFC'));
  });
});

test('names survive the way there and back', () => {
  for (const name of ODD_NAMES) expect(paths.key(paths.url(`dir/${name}`))).toBe(`dir/${name}`);
  const segment = fc.string({ unit: 'grapheme', minLength: 1 }).filter((s) => !s.includes('/') && s !== '.' && s !== '..').map((s) => s.normalize('NFC'));
  fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), (parts) => {
    const key = parts.join('/');
    expect(paths.key(paths.url(key))).toBe(key);
    expect(paths.key(new URL(paths.url(key)).pathname)).toBe(key);
  }));
});

test('the folders above a file, from the top, including those of the vault folder', () => {
  const deep = new Paths({ url: 'https://example.com', user: 'ada', folder: 'my notes/vault' });
  const files = 'https://example.com/remote.php/dav/files/ada';
  expect(deep.foldersAbove('a/b/n.md')).toEqual([`${files}/my%20notes`, `${files}/my%20notes/vault`, `${files}/my%20notes/vault/a`, `${files}/my%20notes/vault/a/b`]);
  expect(deep.foldersAbove('n.md')).toEqual([`${files}/my%20notes`, `${files}/my%20notes/vault`]);
});

test('names that would leave the folder are refused', () => {
  for (const key of ['../n.md', 'a/../../n.md', './n.md', 'a//n.md']) expect(() => paths.url(key)).toThrow(/name/);
});

test('servers in a subfolder, addresses with a slash, folders written with slashes', () => {
  const other = new Paths({ url: 'https://example.com/nextcloud/', user: 'ada@example.com', folder: '/a/b/' });
  expect(other.url('n.md')).toBe('https://example.com/nextcloud/remote.php/dav/files/ada%40example.com/a/b/n.md');
  expect(other.key('/nextcloud/remote.php/dav/files/ada@example.com/a/b/n.md')).toBe('n.md');
});
