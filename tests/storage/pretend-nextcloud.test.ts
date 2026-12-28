import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parseMultistatus, PROPFIND_BODY, type Item } from '../../src/nextcloud/multistatus.ts';
import type { HttpResponse } from '../../src/http/types.ts';
import './dom.ts';
import { nodeSend } from './node-send.ts';
import { PretendNextcloud } from './pretend-nextcloud.ts';

let cloud: PretendNextcloud;
beforeEach(async () => {
  cloud = await PretendNextcloud.start();
});
afterEach(() => cloud.stop());

const sign = (password = cloud.password): string => `Basic ${btoa(`${cloud.user}:${password}`)}`;
const at = (path: string, area = 'files'): string => `${cloud.url}/remote.php/dav/${area}/${cloud.user}/${path}`;
const send = (method: string, path: string, headers: Record<string, string> = {}, body?: string, area?: string): Promise<HttpResponse> =>
  nodeSend({ method, url: at(path, area), headers: { authorization: sign(), ...headers }, ...(body === undefined ? {} : { body }) });
const list = async (path: string, depth: string): Promise<Item[]> => parseMultistatus(new TextDecoder().decode((await send('PROPFIND', path, { depth }, PROPFIND_BODY)).bytes));
const names = (items: Item[]): string[] => items.map((i) => decodeURIComponent(i.href).replace(`/remote.php/dav/files/${cloud.user}/`, ''));
const create = (path: string, body = 'one', headers: Record<string, string> = {}): Promise<HttpResponse> => send('PUT', path, { 'if-none-match': '*', ...headers }, body);
const etagOf = (r: HttpResponse): string => r.headers['oc-etag'] ?? '';
const says = (r: HttpResponse): string => new TextDecoder().decode(r.bytes);

test('a wrong password is refused', async () => {
  expect((await nodeSend({ method: 'PROPFIND', url: at(''), headers: { authorization: sign('wrong') } })).status).toBe(401);
});

describe('folders', () => {
  test('are made one at a time, from the top', async () => {
    expect((await send('MKCOL', 'vault/a')).status).toBe(409);
    expect((await send('MKCOL', 'vault')).status).toBe(201);
    expect((await send('MKCOL', 'vault/a')).status).toBe(201);
    expect((await send('MKCOL', 'vault/a')).status).toBe(405);
    expect(names(await list('vault', '1'))).toEqual(['vault/', 'vault/a/']);
  });
  test('must exist before a file goes in', async () => {
    expect((await create('vault/n.md')).status).toBe(404);
    await send('MKCOL', 'vault');
    expect((await create('vault/n.md')).status).toBe(201);
    expect((await create('vault/a/n.md')).status).toBe(404);
  });
  test('that are missing are not found', async () => {
    expect((await send('PROPFIND', 'vault', { depth: '0' }, PROPFIND_BODY)).status).toBe(404);
  });
});

describe('with a file two folders down', () => {
  let put: HttpResponse;
  beforeEach(async () => {
    for (const folder of ['vault', 'vault/a', 'vault/a/b', 'vault/c']) await send('MKCOL', folder);
    put = await create('vault/a/b/n.md', 'one', { 'x-oc-mtime': '1800000000', 'oc-checksum': 'SHA256:aa' });
  });

  test('the reply to a write tells the ETag, the id and that the time was taken', async () => {
    expect(put.status).toBe(201);
    expect(put.headers).toMatchObject({ 'x-oc-mtime': 'accepted', 'oc-etag': expect.stringMatching(/^".+"$/), 'oc-fileid': expect.stringMatching(/^\d{8,}oc/) });
    const [item] = await list('vault/a/b/n.md', '0');
    expect(item).toMatchObject({ etag: etagOf(put), id: put.headers['oc-fileid'], size: 3, mtime: 1_800_000_000_000, checksum: 'SHA256:aa', folder: false });
  });
  test('depth decides what is listed', async () => {
    expect(names(await list('vault', '0'))).toEqual(['vault/']);
    expect(names(await list('vault', '1'))).toEqual(['vault/', 'vault/a/', 'vault/c/']);
    expect(names(await list('vault', 'infinity'))).toEqual(['vault/', 'vault/a/', 'vault/a/b/', 'vault/a/b/n.md', 'vault/c/']);
    cloud.accepts.depthInfinity = false;
    expect(names(await list('vault', 'infinity'))).toEqual(['vault/', 'vault/a/', 'vault/c/']);
  });
  test('a change shows in the ETag of every folder above it, and in no other', async () => {
    const etags = async (): Promise<Map<string, string>> => new Map((await list('vault', 'infinity')).map((i) => [names([i])[0] ?? '', i.etag]));
    const before = await etags();
    await send('PUT', 'vault/a/b/n.md', { 'if-match': etagOf(put) }, 'two');
    const after = await etags();
    expect([...after.keys()].filter((k) => after.get(k) !== before.get(k))).toEqual(['vault/', 'vault/a/', 'vault/a/b/', 'vault/a/b/n.md']);
  });
  test('a folder never gets an old ETag back, even if its content is as before', async () => {
    const etag = async (): Promise<string | undefined> => (await list('vault', '0'))[0]?.etag;
    const before = await etag();
    expect(await etag()).toBe(before);
    const extra = await create('vault/c/x.md');
    await etag();
    await send('DELETE', 'vault/c/x.md', { 'if-match': etagOf(extra) });
    expect(await etag()).not.toBe(before);
  });
  test('conditions are checked', async () => {
    expect((await create('vault/a/b/n.md')).status).toBe(412);
    for (const method of ['PUT', 'DELETE']) {
      expect((await send(method, 'vault/a/b/n.md', { 'if-match': '"old"' })).status).toBe(412);
      expect((await send(method, 'vault/a/b/missing.md', { 'if-match': etagOf(put) })).status).toBe(412);
    }
    expect((await send('DELETE', 'vault/a/b/n.md', { 'if-match': etagOf(put) })).status).toBe(204);
    expect((await send('GET', 'vault/a/b/n.md')).status).toBe(404);
  });
  test('changing something without a condition is a mistake in the plugin', async () => {
    expect((await send('PUT', 'vault/a/b/n.md', {}, 'x')).status).toBe(400);
    expect((await send('DELETE', 'vault/a/b/n.md')).status).toBe(400);
    expect((await send('DELETE', 'vault/a')).status).toBe(400);
  });
  test('a new text of the same size and time keeps the old ETag', async () => {
    const again = await send('PUT', 'vault/a/b/n.md', { 'if-match': etagOf(put), 'x-oc-mtime': '1800000000' }, 'two');
    expect(etagOf(again)).toBe(etagOf(put));
    const later = await send('PUT', 'vault/a/b/n.md', { 'if-match': etagOf(put), 'x-oc-mtime': '1800000001' }, 'two');
    expect(etagOf(later)).not.toBe(etagOf(put));
  });
  test('writing without a checksum clears the old one', async () => {
    await send('PUT', 'vault/a/b/n.md', { 'if-match': etagOf(put) }, 'two');
    expect((await list('vault/a/b/n.md', '0'))[0]?.checksum).toBe('');
  });
  test('a move keeps id and ETag, and tells only the id', async () => {
    const to = (path: string): Record<string, string> => ({ destination: at(path), overwrite: 'F', 'if-match': etagOf(put) });
    expect((await send('MOVE', 'vault/a/b/n.md', to('vault/new/m.md'))).status).toBe(409);
    const moved = await send('MOVE', 'vault/a/b/n.md', to('vault/c/50%25.md'));
    expect(moved.status).toBe(201);
    expect(moved.headers['oc-fileid']).toBe(put.headers['oc-fileid']);
    expect(moved.headers['oc-etag'] ?? moved.headers['etag']).toBeUndefined();
    expect((await list('vault/c/50%25.md', '0'))[0]).toMatchObject({ etag: etagOf(put), id: put.headers['oc-fileid'] });
    await create('vault/c/other.md');
    expect((await send('MOVE', 'vault/c/50%25.md', to('vault/c/other.md'))).status).toBe(412);
  });
  test.each(['a?b.md', 'a:b.md', 'end.', 'end .md '])('the name %j is refused, with a reason', async (name) => {
    const refused = await create(`vault/${encodeURIComponent(name)}`);
    expect(refused.status).toBe(403);
    expect(says(refused)).toMatch(/<s:message>.+<\/s:message>/);
  });
  test('a file is read with its ETag and time', async () => {
    const got = await send('GET', 'vault/a/b/n.md');
    expect(says(got)).toBe('one');
    expect(got.headers).toMatchObject({ 'oc-etag': etagOf(put), 'last-modified': new Date(1_800_000_000_000).toUTCString() });
  });
  test('the restore mark is in every listing', async () => {
    cloud.files.restoreMark = 'mark';
    expect((await list('vault', '0'))[0]?.restoreMark).toBe('mark');
  });

  describe('an upload in pieces', () => {
    const upload = async (target: string): Promise<void> => {
      const destination = at(target);
      expect((await send('MKCOL', 'up1', { destination }, undefined, 'uploads')).status).toBe(201);
      await send('PUT', 'up1/00002', { destination }, 'lo', 'uploads');
      await send('PUT', 'up1/00001', { destination }, 'hel', 'uploads');
    };
    const finish = (target: string, headers: Record<string, string>): Promise<HttpResponse> =>
      send('MOVE', 'up1/.file', { destination: at(target), 'oc-total-length': '5', ...headers }, undefined, 'uploads');

    test('is put together in order of name, and replaces only the version it names', async () => {
      await upload('vault/a/b/n.md');
      expect((await finish('vault/a/b/n.md', { overwrite: 'F' })).status).toBe(412);
      expect((await finish('vault/a/b/n.md', { if: `<${at('vault/a/b/n.md')}> (["old"])` })).status).toBe(412);
      expect((await finish('vault/a/b/n.md', { 'oc-total-length': '6', if: `<${at('vault/a/b/n.md')}> ([${etagOf(put)}])` })).status).toBe(400);
      const done = await finish('vault/a/b/n.md', { if: `<${at('vault/a/b/n.md')}> ([${etagOf(put)}])`, 'oc-checksum': 'SHA256:bb', 'x-oc-mtime': '1800000009' });
      expect(done.status).toBe(204);
      expect(done.headers['oc-etag']).toBeUndefined();
      expect((await list('vault/a/b/n.md', '0'))[0]).toMatchObject({ size: 5, checksum: 'SHA256:bb', mtime: 1_800_000_009_000, id: put.headers['oc-fileid'] });
      expect(says(await send('GET', 'vault/a/b/n.md'))).toBe('hello');
      expect(cloud.uploads.size).toBe(0);
    });
    test('takes pieces only if the target folder exists', async () => {
      const destination = at('vault/missing/n.md');
      expect((await send('MKCOL', 'up2', { destination }, undefined, 'uploads')).status).toBe(201);
      expect((await send('PUT', 'up2/00001', { destination }, 'x', 'uploads')).status).toBe(404);
    });
    test('can make a new file, or be dropped', async () => {
      await upload('vault/new.md');
      expect((await finish('vault/new.md', { overwrite: 'F' })).status).toBe(201);
      await upload('vault/other.md');
      expect((await send('DELETE', 'up1', {}, undefined, 'uploads')).status).toBe(204);
      expect(cloud.uploads.size).toBe(0);
    });
  });
});

describe('faults', () => {
  beforeEach(() => send('MKCOL', 'vault'));
  test('a status of choice', async () => {
    cloud.fault = ({ method }) => (method === 'PUT' ? { status: 429, headers: { 'retry-after': '3' } } : undefined);
    expect(await create('vault/n.md')).toMatchObject({ status: 429, headers: { 'retry-after': '3' } });
    expect(cloud.files.contents().size).toBe(0);
  });
  test('no reply, before or after the work is done', async () => {
    cloud.fault = () => 'no-reply';
    await expect(create('vault/n.md')).rejects.toThrow();
    expect(cloud.files.contents().size).toBe(0);
    cloud.fault = () => 'reply-lost';
    await expect(create('vault/n.md')).rejects.toThrow();
    expect(cloud.files.contents().size).toBe(1);
  });
  test('a reply cut off half way', async () => {
    cloud.fault = () => 'cut-off';
    await expect(send('PROPFIND', 'vault', { depth: '1' }, PROPFIND_BODY)).rejects.toThrow();
  });
  test('every request is logged', async () => {
    cloud.log.length = 0;
    await create('vault/50%25.md');
    expect(cloud.log).toEqual(['PUT vault/50%.md']);
  });
});
