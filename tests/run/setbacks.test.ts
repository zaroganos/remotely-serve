import { beforeEach, describe, expect, test } from 'vitest';
import { SyncError, type SyncErrorCode } from '../../src/core/errors.ts';
import type { Storage } from '../../src/core/types.ts';
import { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer } from '../sim/fake-server.ts';

const HOUR = 3_600_000;
let server: FakeServer;
let device: FakeDevice;
let tries: string[];
let fails: SyncErrorCode | null;

/** A server with something against files called `bad`. */
const storage = (): Storage => {
  const client = server.client();
  const attempt = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    if (!key.startsWith('bad')) return work();
    tries.push(key);
    return fails ? Promise.reject(new SyncError(fails, `Could not do ${key}`, key)) : work();
  };
  return {
    ...client,
    read: (key) => attempt(key, () => client.read(key)),
    write: (key, bytes, options) => attempt(key, () => client.write(key, bytes, options)),
    move: (from, to, options) => attempt(to, () => client.move(from, to, options)),
  };
};

beforeEach(async () => {
  server = new FakeServer();
  device = new FakeDevice('Laptop');
  tries = [];
  fails = 'refused';
  device.create('good.md', 'one');
  await device.sync(server.client());
});

describe('a file the server will not take', () => {
  test.each([['refused', 24], ['no-space', 1], ['too-slow', 1]] as const)('(%s) is not sent again at every sync, but stays reported', async (code, hours) => {
    fails = code;
    device.create('bad.md', 'x');
    for (let i = 0; i < 3; i++) {
      expect(await device.sync(storage())).toMatchObject({ outcome: 'partial', errors: [{ code, key: 'bad.md', message: 'Could not do bad.md' }] });
    }
    expect(tries).toEqual(['bad.md']);
    device.clock += hours * HOUR + 1;
    await device.sync(storage());
    expect(tries).toHaveLength(2);
  });
  test('is tried again when it has changed', async () => {
    device.create('bad.md', 'x');
    await device.sync(storage());
    device.type('bad.md', () => 'shorter');
    fails = null;
    expect(await device.sync(storage())).toMatchObject({ outcome: 'done', errors: [] });
    expect(server.contents().get('bad.md')).toBe('shorter');
    expect(await device.records.setbacks()).toEqual([]);
  });
  test('is tried again when the person asks for a sync', async () => {
    device.create('bad.md', 'x');
    await device.sync(storage());
    fails = null;
    expect((await device.sync(storage(), [], { insist: true })).outcome).toBe('done');
    expect(tries).toHaveLength(2);
  });
  test('does not hold up the others', async () => {
    device.create('bad.md', 'x');
    device.create('fine.md', 'y');
    await device.sync(storage());
    device.type('good.md', () => 'two');
    await device.sync(storage());
    expect(server.contents()).toEqual(new Map([['fine.md', 'y'], ['good.md', 'two']]));
  });
  test('is also remembered under a new name', async () => {
    await device.rename('good.md', 'bad.md');
    for (let i = 0; i < 3; i++) await device.sync(storage());
    expect(tries).toEqual(['bad.md']);
    expect(server.contents()).toEqual(new Map([['good.md', 'one']]));
    fails = null;
    await device.sync(storage(), [], { insist: true });
    expect(server.contents()).toEqual(new Map([['bad.md', 'one']]));
  });
});

test('a download that is too slow is tried again when the server has another version', async () => {
  fails = 'too-slow';
  const first = await server.client().write('bad.bin', new Uint8Array(9), { mtime: 1.8e12, ifMatch: null });
  for (let i = 0; i < 3; i++) await device.sync(storage());
  expect(tries).toHaveLength(1);
  await server.client().write('bad.bin', new Uint8Array(1), { mtime: 1.8e12, ifMatch: first.etag });
  fails = null;
  expect((await device.sync(storage())).outcome).toBe('done');
  expect(device.files.get('bad.bin')?.bytes).toHaveLength(1);
});

test('maintenance stops a sync, instead of being asked about for every file', async () => {
  fails = 'maintenance';
  for (let i = 0; i < 9; i++) device.create(`bad${i}.md`, 'x');
  const report = await device.sync(storage());
  expect(report.errors).toMatchObject([{ code: 'maintenance' }]);
  expect(tries.length).toBeLessThanOrEqual(4);
});
