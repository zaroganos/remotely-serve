import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Storage } from '../../src/core/types.ts';
import type { Send } from '../../src/http/types.ts';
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

  test('a body that is shorter than the file is not taken for the file', async () => {
    await put('n.md', 'a long note');
    let short = 1;
    const through = (send: Send): NextcloudStorage =>
      new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send, sleep: async () => {} }) });
    const cutting = through(async (request) => {
      const reply = await nodeSend(request);
      return request.method === 'GET' && short-- > 0 ? { ...reply, bytes: reply.bytes.slice(0, 4) } : reply;
    });
    expect((await cutting.read('n.md')).bytes).toEqual(bytes('a long note'));
    short = 100;
    await expect(cutting.read('n.md')).rejects.toMatchObject({ code: 'server', key: 'n.md', message: expect.stringMatching(/incomplete/) });
  });

  test('big files go one at a time, and small ones are not held up by them', async () => {
    const big = new Uint8Array(1_500_000);
    for (const key of ['1.bin', '2.bin', '3.bin']) await other.write(key, big, { mtime: 1.8e12, ifMatch: null });
    for (const key of ['1.md', '2.md']) await put(key, 'x');
    let [now, most] = [0, 0];
    const order: string[] = [];
    const watching = new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: async (request) => {
      const isBig = request.url.endsWith('.bin') && request.method !== 'PROPFIND';
      if (isBig) most = Math.max(most, ++now);
      const reply = await nodeSend(request);
      if (isBig) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        now--;
      }
      if (request.method === 'GET') order.push(request.url.slice(-5));
      return reply;
    } }) });
    await watching.list();
    await Promise.all(['1.bin', '2.bin', '3.bin', '1.md', '2.md'].map((key) => watching.read(key)));
    await Promise.all(['4.bin', '5.bin'].map((key) => watching.write(key, big, { mtime: 1.8e12, ifMatch: null })));
    expect(most).toBe(1);
    expect(order.slice(0, 2).sort()).toEqual(['/1.md', '/2.md']);
  });

  describe('an "OK" that does not come from Nextcloud', () => {
    const page = (status: number) => ({ status, headers: { 'content-type': 'text/html', etag: '"page"' }, bytes: status === 204 ? new Uint8Array() : bytes('<html>Please sign in to this network</html>') });
    /** Answers the nth request of a kind by itself, without telling the server. */
    const portal = (method: string, status: number, nth = 1): NextcloudStorage => {
      let n = 0;
      const http = new HttpClient({ sleep: async () => {}, send: (request) => (request.method === method && ++n === nth ? Promise.resolve(page(status)) : nodeSend(request)) });
      return new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http });
    };
    test.each([200, 201, 204])('(%i) to an upload does not count as one', async (status) => {
      const device = new FakeDevice('Laptop');
      await put('old.md', 'old');
      await device.sync(storage);
      device.create('new.md', 'typed here');
      const { errors } = await device.sync(portal('PUT', status));
      expect(errors).toMatchObject([{ code: 'server', key: 'new.md' }]);
      const old = (await other.list())?.entries[0];
      await put('old.md', 'changed', old?.etag, other);
      await device.sync(storage, [], { insist: true });
      expect(device.contents()).toEqual(new Map([['new.md', 'typed here'], ['old.md', 'changed']]));
      expect(cloud.files.contents()).toEqual(device.contents());
    });
    test.each([200, 201, 204])('(%i) to a replacement does not count as one', async (status) => {
      const { etag } = await put('n.md', 'one');
      const through = portal('PUT', status);
      await through.list();
      await expect(put('n.md', 'two', etag, through)).rejects.toMatchObject({ code: 'server' });
    });
    test.each([200, 201, 204])('(%i) to a move or a delete does not count as one', async (status) => {
      const { etag } = await put('n.md', 'one');
      await expect(portal('MOVE', status).move('n.md', 'm.md', { ifMatch: etag })).rejects.toMatchObject({ code: 'server' });
      if (status !== 204) await expect(portal('DELETE', status).delete('n.md', { ifMatch: etag })).rejects.toMatchObject({ code: 'server' });
    });
  });

  test('without any ETag a file cannot be synced, and is not fetched over and over', async () => {
    await put('n.md', 'one');
    const without = new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: async (request) => {
      const { status, headers: { etag: _, 'oc-etag': __, ...headers }, bytes: body } = await nodeSend(request);
      return { status, headers, bytes: body };
    } }) });
    cloud.log.length = 0;
    await expect(without.read('n.md')).rejects.toMatchObject({ code: 'server' });
    expect(cloud.log.filter((l) => l.startsWith('GET'))).toHaveLength(1);
  });

  test('two saves by another client in the same second are both noticed', async () => {
    const editor = (text: string): Promise<unknown> => {
      const old = cloud.files.files.get('n.md')?.entry.etag ?? null;
      return cloud.files.client().write('n.md', bytes(text), { mtime: Math.floor(Date.now() / 1000) * 1000, ifMatch: old });
    };
    const device = new FakeDevice('Laptop');
    while (Date.now() % 1000 > 500) await new Promise((resolve) => setTimeout(resolve, 20));
    await editor('call Ann');
    await device.sync(storage);
    expect(device.text('n.md')).toBe('call Ann');
    await editor('call Bob');
    await device.sync(storage);
    expect(device.text('n.md')).toBe('call Bob');
  });

  test('a name that cannot be written as an address is one file\'s problem', async () => {
    await expect(put('broken \ud83d.md', 'x')).rejects.toMatchObject({ code: 'refused' });
  });

  test('a wrong password is a sign-in error, asked once', async () => {
    const wrong = new NextcloudStorage({ url: cloud.url, user: cloud.user, password: 'wrong', folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: nodeSend }) });
    await expect(wrong.changeToken()).rejects.toMatchObject({ code: 'sign-in' });
    await expect(wrong.list()).rejects.toMatchObject({ code: 'sign-in' });
    expect(cloud.log).toHaveLength(1);
  });
});
