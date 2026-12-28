import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { connect, newFolder, server } from './place.ts';

test.skipIf(!server)('a 26 MB file goes up in pieces and comes back, new and replaced', async () => {
  if (!server) return;
  const folder = newFolder();
  const [storage, other] = [connect(server, folder), connect(server, folder)];
  const [first, second] = [new Uint8Array(randomBytes(26_000_000)), new Uint8Array(randomBytes(26_000_000))];
  const mtime = 1_700_000_000_000;

  const written = await storage.write('dir/big & odd #1.bin', first, { mtime, ifMatch: null });
  expect(written).toMatchObject({ size: 26_000_000, mtime });
  expect(written.etag).not.toBe('');
  expect((await other.list())?.entries).toEqual([written]);

  await expect(storage.write('dir/big & odd #1.bin', second, { mtime, ifMatch: null })).rejects.toMatchObject({ code: 'changed' });
  const replaced = await storage.write('dir/big & odd #1.bin', second, { mtime, ifMatch: written.etag });
  expect(replaced.etag).not.toBe('');
  expect(replaced.etag).not.toBe(written.etag);
  await expect(storage.write('dir/big & odd #1.bin', first, { mtime, ifMatch: written.etag })).rejects.toMatchObject({ code: 'changed' });

  const back = await other.read('dir/big & odd #1.bin');
  expect(back.entry).toEqual(replaced);
  expect(Buffer.compare(back.bytes, second)).toBe(0);
});
