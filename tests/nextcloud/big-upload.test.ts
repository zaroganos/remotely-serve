import { afterEach, beforeEach, expect, test } from 'vitest';
import { HttpClient } from '../../src/http/client.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage } from '../../src/nextcloud/storage.ts';
import '../storage/dom.ts';
import { nodeSend } from '../storage/node-send.ts';
import { PretendNextcloud } from '../storage/pretend-nextcloud.ts';

let cloud: PretendNextcloud;
let storage: NextcloudStorage;
const connect = (): NextcloudStorage =>
  new NextcloudStorage({ url: cloud.url, user: cloud.user, password: cloud.password, folder: cloud.folder, folders: new MemoryFolders(), http: new HttpClient({ send: nodeSend, sleep: async () => {} }), pieceSize: 10 });
const bytes = (length: number, start = 0): Uint8Array => Uint8Array.from({ length }, (_, i) => (start + i) % 251);
const put = (key: string, content: Uint8Array, ifMatch: string | null = null, by = storage) => by.write(key, content, { mtime: 1.8e12, ifMatch });
const inPieces = (): string[] => cloud.log.filter((l) => l.includes('uploads/')).map((l) => l.replace(/[0-9a-f]{16,}/, 'ID'));
const onServer = (key: string): Uint8Array | undefined => cloud.files.files.get(key)?.bytes;

beforeEach(async () => {
  cloud = await PretendNextcloud.start();
  storage = connect();
});
afterEach(() => cloud.stop());

test('up to the size of a piece, a file goes as a whole', async () => {
  await put('n.pdf', bytes(10));
  expect(inPieces()).toEqual([]);
});

test('a bigger one goes in pieces, and is then a file like any other', async () => {
  const written = await put('new/folder/n.pdf', bytes(25));
  const id = 'uploads/remotely-serve-ID';
  expect(inPieces()).toEqual([`MKCOL ${id}`, `PUT ${id}/00001`, `PUT ${id}/00001`, `PUT ${id}/00002`, `PUT ${id}/00003`, `MOVE ${id}/.file`]);
  expect(new Uint8Array(onServer('new/folder/n.pdf') ?? [])).toEqual(bytes(25));
  expect(written).toMatchObject({ key: 'new/folder/n.pdf', size: 25, mtime: 1.8e12 });
  expect((await storage.list())?.entries).toEqual([written]);
  expect(cloud.uploads.size).toBe(0);
});

test('replacing keeps the id and gives a new version, even of the same size and time', async () => {
  const first = await put('n.pdf', bytes(25));
  const second = await put('n.pdf', bytes(25, 7), first.etag);
  expect(second.fileId).toBe(first.fileId);
  expect(second.etag).not.toBe(first.etag);
  expect((await connect().read('n.pdf')).bytes).toEqual(bytes(25, 7));
});

test('only the known version is replaced', async () => {
  const first = await put('n.pdf', bytes(25));
  await put('n.pdf', bytes(5), first.etag, connect());
  await expect(put('n.pdf', bytes(30), first.etag)).rejects.toMatchObject({ code: 'changed' });
  await expect(put('n.pdf', bytes(30))).rejects.toMatchObject({ code: 'changed' });
  expect(onServer('n.pdf')).toHaveLength(5);
  expect(cloud.uploads.size).toBe(0);
});

test('a version that changes while the pieces are going up is not replaced', async () => {
  const first = await put('n.pdf', bytes(25));
  cloud.fault = async ({ path }) => {
    if (!path.endsWith('/00003')) return undefined;
    cloud.fault = undefined;
    await put('n.pdf', bytes(5), first.etag, connect());
    return undefined;
  };
  await expect(put('n.pdf', bytes(30), first.etag)).rejects.toMatchObject({ code: 'changed' });
  expect(onServer('n.pdf')).toHaveLength(5);
});

test('a piece that fails for good leaves nothing behind, and says why', async () => {
  cloud.fault = ({ path }) => (path.endsWith('/00002') ? { status: 507 } : undefined);
  await expect(put('n.pdf', bytes(25))).rejects.toMatchObject({ code: 'no-space', key: 'n.pdf' });
  expect(cloud.uploads.size).toBe(0);
  expect(cloud.files.contents().size).toBe(0);
});

test('a lost reply to a piece only repeats that piece', async () => {
  let lost = false;
  cloud.fault = ({ path }) => (path.endsWith('/00002') && !lost ? ((lost = true), 'reply-lost') : undefined);
  await put('n.pdf', bytes(25));
  expect(['/00002', '/00003'].map((piece) => inPieces().filter((l) => l.endsWith(piece)).length)).toEqual([2, 1]);
  expect(new Uint8Array(onServer('n.pdf') ?? [])).toEqual(bytes(25));
});

test('a lost reply to the very first step does no harm', async () => {
  cloud.fault = ({ method, path }) => {
    if (method !== 'MKCOL' || !path.startsWith('remotely-serve-')) return undefined;
    cloud.fault = undefined;
    return 'reply-lost';
  };
  await put('n.pdf', bytes(25));
  expect(new Uint8Array(onServer('n.pdf') ?? [])).toEqual(bytes(25));
});

test('an edit by another device right after is not taken for ours', async () => {
  cloud.fault = async ({ method, path }) => {
    if (method !== 'PROPFIND' || !path.endsWith('n.pdf') || !cloud.log.some((l) => l.endsWith('.file'))) return undefined;
    cloud.fault = undefined;
    const other = connect();
    await put('n.pdf', bytes(25, 9), (await other.list())?.entries[0]?.etag, other);
    return undefined;
  };
  expect(await put('n.pdf', bytes(25))).toMatchObject({ etag: '' });
});
