import 'fake-indexeddb/auto';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RemoteEntry } from '../../src/core/types.ts';
import { HttpClient } from '../../src/http/client.ts';
import { MemoryFolders, type FolderMemory } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage, type NextcloudOptions } from '../../src/nextcloud/storage.ts';
import { openIdbFolders } from '../../src/records/idb.ts';
import '../storage/dom.ts';
import { nodeSend } from '../storage/node-send.ts';
import { PretendNextcloud } from '../storage/pretend-nextcloud.ts';

let cloud: PretendNextcloud;
let folders: FolderMemory;
let storage: NextcloudStorage;
let now: number;
const DAY = 24 * 3_600_000;

const connect = (options: Partial<NextcloudOptions> = {}): NextcloudStorage =>
  new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, http: new HttpClient({ send: nodeSend, sleep: async () => {} }), folders, now: () => now, ...options });
const put = async (key: string, text = key): Promise<void> => {
  const ifMatch = cloud.files.files.get(key)?.entry.etag ?? null;
  await cloud.files.client().write(key, new TextEncoder().encode(text), { mtime: 1.8e12, ifMatch });
};
const move = async (from: string, to: string): Promise<void> => {
  await cloud.files.client().move(from, to, { ifMatch: cloud.files.files.get(from)?.entry.etag ?? '' });
};
const remove = async (key: string): Promise<void> => {
  await cloud.files.client().delete(key, { ifMatch: cloud.files.files.get(key)?.entry.etag ?? '' });
};
const keys = async (from = storage): Promise<string[] | undefined> => (await from.list())?.entries.map((e) => e.key).sort();
const onServer = (): string[] => [...cloud.files.files.keys()].sort();
/** The requests something takes. */
const requests = async (work: () => Promise<unknown>): Promise<string[]> => {
  cloud.log.length = 0;
  await work();
  return [...cloud.log];
};
const check = async (): Promise<void> => {
  await storage.changeToken();
  await storage.list();
};

beforeEach(async () => {
  now = 1.8e12;
  cloud = await PretendNextcloud.start();
  folders = new MemoryFolders();
  storage = connect();
  for (const key of ['top.md', 'a/1.md', 'a/b/2.md', 'a/b/c/3.md', 'd/4.md', 'd/e/5.md']) await put(key);
  await check();
});
afterEach(() => cloud.stop());

describe('requests', () => {
  test('the first time, everything is listed at once', async () => {
    folders = new MemoryFolders();
    storage = connect();
    expect(await requests(check)).toEqual(['PROPFIND vault', 'PROPFIND vault', 'PROPFIND vault']);
    expect(await keys()).toEqual(onServer());
  });
  test('when nothing changed, one small one', async () => {
    expect(await requests(check)).toEqual(['PROPFIND vault']);
    expect(await keys()).toEqual(onServer());
  });
  test('when one note changed two folders down, only the way there is opened', async () => {
    await put('a/b/2.md', 'edited');
    const token = await storage.changeToken();
    expect(await requests(() => storage.list())).toEqual(['PROPFIND vault', 'PROPFIND vault/a', 'PROPFIND vault/a/b', 'PROPFIND vault']);
    expect((await storage.list())?.entries.find((e) => e.key === 'a/b/2.md')?.size).toBe(6);
    expect(await storage.changeToken()).toBe(token);
    expect(await requests(check)).toHaveLength(1);
  });
  test('a restart costs nothing, with either memory', async () => {
    storage = connect();
    expect(await requests(check)).toHaveLength(1);
    folders = await openIdbFolders('vault-1');
    storage = connect();
    await check();
    folders = await openIdbFolders('vault-1');
    storage = connect();
    expect(await requests(check)).toHaveLength(1);
    expect(await keys()).toEqual(onServer());
  });
  test('once a day, everything is listed again', async () => {
    now += DAY - 1;
    expect(await requests(check)).toHaveLength(1);
    now += 2;
    expect(await requests(check)).toHaveLength(3);
    expect(await requests(check)).toHaveLength(1);
  });
  test('folders that do not take part are never opened', async () => {
    await put('_old/x/1.md');
    storage = connect({ takesPart: (key) => !key.startsWith('_') });
    expect(await requests(check)).toEqual(['PROPFIND vault', 'PROPFIND vault', 'PROPFIND vault']);
    expect(await keys()).toEqual(onServer().filter((k) => !k.startsWith('_')));
    storage = connect();
    expect(await keys()).toEqual(onServer());
    expect(await requests(check)).toHaveLength(1);
  });
});

describe('the listing is right', () => {
  test('after folders were added, renamed and removed', async () => {
    await put('new/deep/er/6.md');
    for (const [from, to] of [['a/b/2.md', 'z/b/2.md'], ['a/b/c/3.md', 'z/b/c/3.md']] as const) await move(from, to);
    await remove('d/e/5.md');
    expect(await keys()).toEqual(onServer());
    expect((await folders.all()).map((f) => f.key)).not.toContain('a/b');
  });
  test('when the vault folder was removed, and made again', async () => {
    const files = cloud.files.files;
    cloud.files.files = new Map();
    cloud.files.exists = false;
    expect(await storage.list()).toBeNull();
    cloud.files.files = files;
    cloud.files.exists = true;
    expect(await keys()).toEqual(onServer());
  });
  test('when this device changed something between the token and the listing', async () => {
    await storage.changeToken();
    await storage.write('new.md', new Uint8Array(1), { mtime: 1.8e12, ifMatch: null });
    expect(await keys()).toEqual(onServer());
  });
  test('from a server that lists only one level at a time', async () => {
    cloud.accepts.depthInfinity = false;
    folders = new MemoryFolders();
    storage = connect();
    expect(await keys()).toEqual(onServer());
  });
  test('from a server that cannot list everything at once', async () => {
    cloud.fault = ({ depth }) => (depth === 'infinity' ? { status: 504 } : undefined);
    folders = new MemoryFolders();
    storage = connect();
    expect(await keys()).toEqual(onServer());
  });
  test('from a server that never finishes listing everything', async () => {
    const patient: number[] = [];
    const http = new HttpClient({
      send: (request) => (request.headers['depth'] === 'infinity' ? new Promise(() => {}) : nodeSend(request)),
      timer: (ms, ring) => (ms > 60_000 && (patient.push(ms), ring()), () => {}),
    });
    folders = new MemoryFolders();
    storage = connect({ http });
    expect(await keys()).toEqual(onServer());
    expect(patient).toHaveLength(1);
  });
  test('or there is none, when the reply is about another folder', async () => {
    folders = new MemoryFolders();
    storage = connect({ http: new HttpClient({ send: async (request) => {
      const reply = await nodeSend(request);
      return { ...reply, bytes: new TextEncoder().encode(new TextDecoder().decode(reply.bytes).replaceAll('/files/ada/', '/files/bob/')) };
    } }) });
    await expect(storage.list()).rejects.toMatchObject({ code: 'server' });
  });
  test('an empty folder is not taken for one that was left out, more than once', async () => {
    await put('empty/x.md');
    await storage.delete('empty/x.md', { ifMatch: (await storage.list())?.entries.find((e) => e.key === 'empty/x.md')?.etag ?? '' });
    now += DAY + 1;
    expect(await requests(check)).toEqual(['PROPFIND vault', 'PROPFIND vault', 'PROPFIND vault/empty', 'PROPFIND vault']);
    now += DAY + 1;
    expect(await requests(check)).toHaveLength(3);
  });
  test('after any changes, listing from memory equals listing everything', async () => {
    const name = fc.constantFrom('a.md', 'b.md', 'c.md');
    const folder = fc.constantFrom('', 'a/', 'a/b/', 'a/b/c/', 'd/', 'd/e/', 'f/');
    const key = fc.tuple(folder, name).map((p) => p.join(''));
    const change = fc.oneof(fc.record({ put: key, text: fc.string({ maxLength: 3 }) }), fc.record({ remove: key }), fc.record({ from: key, to: key }), fc.constant('list' as const));
    await fc.assert(
      fc.asyncProperty(fc.array(change, { maxLength: 25 }), async (changes) => {
        for (const c of changes) {
          const has = (k: string): boolean => cloud.files.files.has(k);
          if (c === 'list') await storage.list();
          else if ('put' in c) await put(c.put, c.text);
          else if ('remove' in c) has(c.remove) && (await remove(c.remove));
          else if (has(c.from) && !has(c.to)) await move(c.from, c.to);
        }
        const sorted = (l: RemoteEntry[] | undefined): RemoteEntry[] | undefined => l?.sort((x, y) => (x.key < y.key ? -1 : 1));
        const fresh = connect({ folders: new MemoryFolders() });
        expect(sorted((await storage.list())?.entries)).toEqual(sorted((await fresh.list())?.entries));
      }),
      { numRuns: 60 },
    );
  }, 60_000);
});

describe('while others are changing things', () => {
  test('a file being moved is never missed, whenever it happens', async () => {
    for (const full of [false, true]) {
      for (let moment = 1; moment <= 8; moment++) {
        if (full) folders = new MemoryFolders();
        storage = connect();
        if (!full) await check();
        await put('a/1.md', `edit ${full} ${moment}`);
        await put('d/4.md', `edit ${full} ${moment}`);
        const [from, to] = cloud.files.files.has('d/e/5.md') ? ['d/e/5.md', 'a/b/5.md'] : ['a/b/5.md', 'd/e/5.md'];
        let n = 0;
        cloud.fault = async ({ method }) => {
          if (method === 'PROPFIND' && ++n === moment) await move(from ?? '', to ?? '');
          return undefined;
        };
        const listed = await keys();
        cloud.fault = undefined;
        expect([from, to].filter((k) => listed?.includes(k ?? ''))).toHaveLength(1);
        expect(listed).toHaveLength(6);
      }
    }
  });
  test('a server that never stands still is "busy", and nothing is remembered', async () => {
    const before = await folders.all();
    await put('a/1.md', 'edit');
    let n = 0;
    cloud.fault = async () => {
      await put('a/1.md', `edit ${++n}`);
      return undefined;
    };
    await expect(storage.list()).rejects.toMatchObject({ code: 'busy' });
    cloud.fault = undefined;
    expect(await folders.all()).toEqual(before);
    expect(await keys()).toEqual(onServer());
  });
  test('when one folder fails, the listing ends only when all its requests have', async () => {
    for (let i = 0; i < 12; i++) await put(`many/${i}/n.md`);
    cloud.fault = ({ path }) => (path === 'vault/many/0' ? { status: 403 } : undefined);
    await expect(storage.list()).rejects.toMatchObject({ code: 'server' });
    const asked = cloud.log.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cloud.log).toHaveLength(asked);
  });
  test('if one folder cannot be read, there is no listing, and nothing is remembered', async () => {
    const before = await folders.all();
    await put('a/b/2.md', 'edit');
    cloud.fault = ({ path }) => (path === 'vault/a/b' ? { status: 500 } : undefined);
    await expect(storage.list()).rejects.toMatchObject({ code: 'server' });
    cloud.fault = undefined;
    expect(await folders.all()).toEqual(before);
    expect(await keys()).toEqual(onServer());
  });
});
