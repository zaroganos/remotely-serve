import { beforeEach, expect, test } from 'vitest';
import { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer } from '../sim/fake-server.ts';

let server: FakeServer;
let a: FakeDevice;
let b: FakeDevice;
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) for (const device of [a, b]) await device.sync(server.client());
};

beforeEach(async () => {
  server = new FakeServer();
  a = new FakeDevice('Laptop');
  b = new FakeDevice('Phone');
  for (const key of ['1.md', '2.md', '3.md', '4.md', '5.md']) a.create(key, `text of ${key}`);
  await settle();
});

test('a server restored from a backup does not undo newer work', async () => {
  const backup = server.backUp();
  a.type('1.md', (text) => `${text}\nwritten after the backup`);
  a.create('new.md', 'made after the backup');
  a.remove('2.md');
  await settle();
  server.restore(backup, 'restored');

  const { questions, clashes } = await a.sync(server.client());
  expect(questions).toEqual([{ ask: 'only-here', keys: ['new.md'] }]);
  expect(clashes).toEqual([]);
  await a.sync(server.client(), [{ to: 'only-here', choice: 'upload', keys: ['new.md'] }]);
  await settle();
  for (const side of [a, b, server]) {
    expect(side.contents().get('1.md')).toBe('text of 1.md\nwritten after the backup');
    expect(side.contents().get('new.md')).toBe('made after the backup');
    expect([...side.contents().keys()]).toEqual(['1.md', '2.md', '3.md', '4.md', '5.md', 'new.md']);
  }
});

test('the first mark a device ever sees means nothing', async () => {
  const c = new FakeDevice('Tablet');
  server.restoreMark = 'some earlier restore';
  await c.sync(server.client());
  c.remove('1.md');
  const report = await c.sync(server.client());
  expect(report.done).toMatchObject([{ do: 'delete-remote', key: '1.md' }]);
});

test('nor does a restore that is noticed while the folder is empty get forgotten', async () => {
  const backup = server.backUp();
  a.type('1.md', (text) => `${text}\nwritten after the backup`);
  await settle();
  server.restore(new Map(), 'restored');
  for (const device of [a, b]) expect((await device.sync(server.client())).questions).toEqual([{ ask: 'server-empty' }]);
  server.restore(backup, 'restored');
  await settle();
  for (const side of [a, b, server]) expect(side.contents().get('1.md')).toBe('text of 1.md\nwritten after the backup');
});

test('a new mark is dealt with once', async () => {
  server.restore(server.backUp(), 'restored');
  await settle();
  a.remove('1.md');
  expect((await a.sync(server.client())).done).toMatchObject([{ do: 'delete-remote', key: '1.md' }]);
});

test('even if the sync that notices it is interrupted', async () => {
  const backup = server.backUp();
  a.type('1.md', (text) => `${text}\nwritten after the backup`);
  a.type('5.md', (text) => `${text}\nwritten after the backup`);
  await settle();
  server.restore(backup, 'restored');
  for (let moment = 1; moment < 30; moment++) {
    b.onOperation = (n) => {
      if (n === moment) throw new Error('crash');
    };
    await b.sync(server.client()).catch(() => {});
  }
  b.onOperation = undefined;
  await settle();
  for (const side of [a, b, server]) for (const key of ['1.md', '5.md']) expect(side.contents().get(key)).toContain('written after the backup');
});
