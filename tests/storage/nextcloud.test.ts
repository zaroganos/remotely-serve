import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Storage } from '../../src/core/types.ts';
import { HttpClient } from '../../src/http/client.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage } from '../../src/nextcloud/storage.ts';
import { FakeDevice } from '../sim/fake-device.ts';
import { describeStorage } from './contract.ts';
import './dom.ts';
import { nodeSend } from './node-send.ts';
import { PretendNextcloud } from './pretend-nextcloud.ts';

const connect = (cloud: PretendNextcloud): NextcloudStorage =>
  new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: nodeSend, sleep: async () => {} }) });

describeStorage('nextcloud storage on a pretend server', async () => {
  const cloud = await PretendNextcloud.start();
  return { storage: connect(cloud), other: connect(cloud), close: () => cloud.stop() };
});

describeStorage('nextcloud storage in a folder of a folder', async () => {
  const cloud = await PretendNextcloud.start(undefined, 'my notes/vault & co');
  return { storage: connect(cloud), other: connect(cloud), close: () => cloud.stop() };
});

describe('nextcloud storage', () => {
  let cloud: PretendNextcloud;
  let storage: Storage;
  let other: Storage;
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
  const put = (key: string, text: string, ifMatch: string | null = null, by = storage) => by.write(key, bytes(text), { mtime: 1_800_000_000_000, ifMatch });

  beforeEach(async () => {
    cloud = await PretendNextcloud.start();
    storage = connect(cloud);
    other = connect(cloud);
  });
  afterEach(() => cloud.stop());

  test('a write in an existing folder is one request, with everything the server needs', async () => {
    await put('dir/first.md', 'one');
    cloud.log.length = 0;
    const first = await put('dir/n.md', 'one');
    await put('dir/n.md', 'two', first.etag);
    expect(cloud.log).toEqual(['PUT vault/dir/n.md', 'PUT vault/dir/n.md']);
    const listed = (await storage.list())?.entries.find((e) => e.key === 'dir/n.md');
    expect(listed?.mtime).toBe(1_800_000_001_000);
  });

  test('a time Nextcloud would refuse becomes one it takes', async () => {
    const written = await storage.write('n.md', bytes('x'), { mtime: 0, ifMatch: null });
    expect(written.mtime).toBe(86_401_000);
    expect((await storage.list())?.entries).toEqual([written]);
  });

  test('a write whose reply is lost is not repeated blindly, and the next round settles it', async () => {
    const device = new FakeDevice('Laptop');
    await put('other.md', 'x');
    await device.sync(storage);
    device.create('n.md', 'one');
    cloud.log.length = 0;
    cloud.fault = ({ method }) => {
      if (method !== 'PUT') return undefined;
      cloud.fault = undefined;
      return 'reply-lost';
    };
    const report = await device.sync(storage);
    expect(report).toMatchObject({ outcome: 'done', clashes: [] });
    expect(cloud.log.filter((l) => l === 'PUT vault/n.md')).toHaveLength(2);
    expect(cloud.files.contents()).toEqual(new Map([['n.md', 'one'], ['other.md', 'x']]));
    expect((await device.sync(storage)).outcome).toBe('nothing-changed');
  });

  test('a reply without an ETag is only made up for if the server still has our version', async () => {
    const strip = new NextcloudStorage({
      url: cloud.url,
      user: cloud.user,
      password: cloud.password,
      folder: cloud.folder,
      folders: new MemoryFolders(),
      http: new HttpClient({
        sleep: async () => {},
        send: async (request) => {
          const { status, bytes: body, headers } = await nodeSend(request);
          const { etag: _, 'oc-etag': __, ...rest } = headers;
          return { status, bytes: body, headers: request.method === 'PUT' ? rest : headers };
        },
      }),
    });
    const known = await put('n.md', 'one', null, strip);
    expect(known.etag).toBe((await other.list())?.entries[0]?.etag);

    cloud.fault = async ({ method, path }) => {
      if (method === 'PROPFIND' && path.endsWith('n.md')) {
        cloud.fault = undefined;
        await put('n.md', 'theirs', (await other.list())?.entries[0]?.etag ?? null, other);
      }
      return undefined;
    };
    const unsure = await put('n.md', 'two', known.etag, strip);
    expect(unsure).toMatchObject({ key: 'n.md', etag: '' });
    await expect(put('n.md', 'three', unsure.etag, strip)).rejects.toMatchObject({ code: 'changed' });
    expect(cloud.files.contents().get('n.md')).toBe('theirs');
  });

  test('no folder is asked for more often than needed', async () => {
    await Promise.all([1, 2, 3, 4].map((n) => put(`a/b/${n}.md`, 'x')));
    expect(cloud.log.filter((l) => l === 'MKCOL vault/a/b').length).toBeLessThanOrEqual(1);
    expect(cloud.log.filter((l) => l.startsWith('MKCOL')).length).toBeLessThanOrEqual(3);
  });

  test('a name the server refuses is reported, and the other files still sync', async () => {
    const device = new FakeDevice('Laptop');
    device.create('a?.md', 'x');
    device.create('b.md', 'y');
    const report = await device.sync(storage);
    expect(report).toMatchObject({ outcome: 'partial', errors: [{ code: 'refused', key: 'a?.md', message: 'Could not upload a?.md: "?" is not allowed inside a file or folder name.' }] });
    expect([...cloud.files.contents().keys()]).toEqual(['b.md']);
  });

  test('a file replaced between listing and reading comes with its own ETag and id', async () => {
    const mine = await put('n.md', 'one');
    await storage.list();
    await other.delete('n.md', { ifMatch: mine.etag });
    const theirs = await put('n.md', 'two', null, other);
    expect(await storage.read('n.md')).toEqual({ bytes: bytes('two'), entry: theirs });
  });

  test('files that do not take part are not listed', async () => {
    await put('n.md', 'x');
    await put('_skip/n.md', 'x');
    const picky = new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: nodeSend }), takesPart: (key) => !key.startsWith('_') });
    expect((await picky.list())?.entries.map((e) => e.key)).toEqual(['n.md']);
  });

  test('a listing that is cut off is not used', async () => {
    await put('n.md', 'x');
    cloud.fault = ({ method }) => (method === 'PROPFIND' ? 'cut-off' : undefined);
    await expect(storage.list()).rejects.toMatchObject({ code: 'offline' });
  });

  test('a wrong password is a sign-in error, asked once', async () => {
    const wrong = new NextcloudStorage({ url: cloud.url, user: cloud.user, password: 'wrong', folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: nodeSend }) });
    await expect(wrong.changeToken()).rejects.toMatchObject({ code: 'sign-in' });
    await expect(wrong.list()).rejects.toMatchObject({ code: 'sign-in' });
    expect(cloud.log).toHaveLength(1);
  });
});
