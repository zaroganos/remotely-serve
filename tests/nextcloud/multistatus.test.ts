import { expect, test } from 'vitest';
import { SyncError } from '../../src/core/errors.ts';
import { PROPFIND_BODY, parseMultistatus } from '../../src/nextcloud/multistatus.ts';
import '../storage/dom.ts';

const file = (name: string): string =>
  `<d:response><d:href>/dav/files/ada/${name}</d:href><d:propstat><d:prop><d:getetag>&quot;5f3a&quot;</d:getetag><d:getlastmodified>Fri, 15 Jan 2027 08:00:00 GMT</d:getlastmodified><d:getcontentlength>12</d:getcontentlength><d:resourcetype/><oc:id>00000012ocabc</oc:id><oc:checksums><oc:checksum>SHA256:aa</oc:checksum></oc:checksums></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><oc:data-fingerprint/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;
const folder = `<d:response><d:href>/dav/files/ada/dir/</d:href><d:propstat><d:prop><d:getetag>&quot;77&quot;</d:getetag><d:getlastmodified>Fri, 15 Jan 2027 08:00:01 GMT</d:getlastmodified><d:resourcetype><d:collection/></d:resourcetype><oc:id>00000011ocabc</oc:id><oc:data-fingerprint>f1</oc:data-fingerprint></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getcontentlength/><oc:checksums/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;
const all = (inside: string): string => `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${inside}</d:multistatus>\n`;

test('files and folders', () => {
  expect(parseMultistatus(all(folder + file('dir/a%26b.md')))).toEqual([
    { href: '/dav/files/ada/dir/', folder: true, etag: '"77"', id: '00000011ocabc', size: 0, mtime: 1_800_000_001_000, checksum: '', restoreMark: 'f1' },
    { href: '/dav/files/ada/dir/a%26b.md', folder: false, etag: '"5f3a"', id: '00000012ocabc', size: 12, mtime: 1_800_000_000_000, checksum: 'SHA256:aa', restoreMark: '' },
  ]);
});
test('an address with an ampersand, and an empty reply', () => {
  expect(parseMultistatus(all(file('a&amp;b.md')))[0]?.href).toBe('/dav/files/ada/a&b.md');
  expect(parseMultistatus(all(''))).toEqual([]);
});
test('other prefixes for the same namespaces', () => {
  const renamed = all(file('n.md')).replaceAll('xmlns:d=', 'xmlns:X=').replaceAll('xmlns:oc=', 'xmlns:y=').replace(/(<\/?)d:/g, '$1X:').replace(/(<\/?)oc:/g, '$1y:');
  expect(parseMultistatus(renamed)).toEqual(parseMultistatus(all(file('n.md'))));
});
test('a reply cut off anywhere is refused', () => {
  const whole = all(folder + file('a.md')).trimEnd();
  const accepted: number[] = [];
  for (let length = 0; length < whole.length; length++) {
    try {
      parseMultistatus(whole.slice(0, length));
      accepted.push(length);
    } catch (error) {
      if (!(error instanceof SyncError) || error.code !== 'server') throw error;
    }
  }
  expect(accepted).toEqual([]);
});
test.each(['', 'OK', '<!DOCTYPE html><html><head><title>Login</title></head><body><p>Hello</body></html>', '{"ocs":{}}', all(file('n.md').replace('<d:getetag>&quot;5f3a&quot;</d:getetag>', ''))])('something else is refused: %j', (text) => {
  expect(() => parseMultistatus(text)).toThrow(expect.objectContaining({ code: 'server' }));
});
test('the request asks for what is read', () => {
  for (const name of ['getetag', 'getlastmodified', 'getcontentlength', 'resourcetype', 'oc:id', 'oc:checksums', 'oc:data-fingerprint']) expect(PROPFIND_BODY).toContain(name);
});
