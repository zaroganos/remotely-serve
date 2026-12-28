import { beforeEach, describe, expect, test } from 'vitest';
import { SyncError } from '../../src/core/errors.ts';
import { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer } from '../sim/fake-server.ts';

let server: FakeServer;
let a: FakeDevice;
let b: FakeDevice;

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) for (const device of [a, b]) await device.sync(server.client());
}
const uploadWithoutReply = () => a.sync(server.client({ loseReplyAfter: (_n, what) => what === 'write' }));
function expectEverywhere(expected: Record<string, string>): void {
  for (const side of [a, b, server]) expect(side.contents()).toEqual(new Map(Object.entries(expected)));
}

beforeEach(() => {
  server = new FakeServer();
  a = new FakeDevice('Laptop');
  b = new FakeDevice('Phone');
});

/** The upload arrived, but this device never heard so. Whatever is done next must build on it. */
describe('after an upload whose reply was lost', () => {
  test('an undo stays undone', async () => {
    a.create('n.md', 'intro\nprecious paragraph');
    await settle();
    a.type('n.md', () => 'intro');
    await uploadWithoutReply();
    a.type('n.md', () => 'intro\nprecious paragraph');
    await settle();
    expectEverywhere({ 'n.md': 'intro\nprecious paragraph' });
  });
  test('typing on leaves no half-typed copy', async () => {
    a.create('n.md', '# List');
    await settle();
    a.type('n.md', () => '# List\n- buy mil');
    await uploadWithoutReply();
    a.type('n.md', () => '# List\n- buy milk');
    await settle();
    expectEverywhere({ 'n.md': '# List\n- buy milk' });
  });
  test('a device does not clash with itself', async () => {
    a.create('n.md', 'The quick');
    await uploadWithoutReply();
    a.type('n.md', () => 'The quicker fox');
    expect((await a.sync(server.client())).clashes).toEqual([]);
    await settle();
    expectEverywhere({ 'n.md': 'The quicker fox' });
  });
  test('a second upload that never arrived does not make it forget the first', async () => {
    a.create('n.md', 'The quick');
    await uploadWithoutReply();
    a.type('n.md', () => 'A slow');
    await a.sync(server.client({ failBefore: (_n, what) => what === 'write' }));
    a.type('n.md', () => 'A lazy');
    await settle();
    expectEverywhere({ 'n.md': 'A lazy' });
  });
  test('uploads that arrive late are all recognised, not only the last', async () => {
    a.create('n.md', 'milk');
    await settle();
    let late = (): Promise<unknown> => Promise.resolve();
    const client = server.client();
    const slow = (keep: boolean) => ({ ...client, write: async (...args: Parameters<typeof client.write>) => {
      if (keep) late = () => server.client().write(...args);
      throw new SyncError('offline', 'no reply');
    }, changeToken: async () => { throw new SyncError('offline', 'no reply'); } });
    const listing = (storage: ReturnType<typeof slow>) => {
      let first = true;
      return { ...storage, changeToken: () => (first ? ((first = false), client.changeToken()) : storage.changeToken()) };
    };
    a.type('n.md', () => 'milk\nand br');
    await a.sync(listing(slow(true)));
    a.type('n.md', () => 'milk\nand bread');
    await a.sync(listing(slow(false)));
    await late();
    a.type('n.md', () => 'milk\nand bread rolls');
    expect((await a.sync(server.client())).clashes).toEqual([]);
    await settle();
    expectEverywhere({ 'n.md': 'milk\nand bread rolls' });
  });
  test('an edited canvas makes no conflict copy', async () => {
    a.create('c.canvas', 'one');
    await settle();
    a.type('c.canvas', () => 'two');
    await uploadWithoutReply();
    a.type('c.canvas', () => 'three');
    await settle();
    expectEverywhere({ 'c.canvas': 'three' });
  });
  test.each([['new', false], ['known', true]])('a %s note deleted here stays deleted', async (_name, known) => {
    a.create('other.md', 'x');
    if (known) a.create('n.md', 'one');
    await settle();
    if (known) a.type('n.md', () => 'two');
    else a.create('n.md', 'two');
    await uploadWithoutReply();
    a.remove('n.md');
    expect((await a.sync(server.client())).notices).toEqual([]);
    await settle();
    expectEverywhere({ 'other.md': 'x' });
  });
  test('a rename still counts', async () => {
    a.create('n.md', 'one');
    await settle();
    a.type('n.md', () => 'one\ntw');
    await uploadWithoutReply();
    await a.rename('n.md', 'm.md');
    a.type('m.md', () => 'one\ntwo');
    await settle();
    expectEverywhere({ 'm.md': 'one\ntwo' });
  });
  test('an edit from another device since then is kept as well', async () => {
    a.create('n.md', 'one\n\nend');
    await settle();
    a.type('n.md', () => 'one\ntwo\n\nend');
    await uploadWithoutReply();
    await b.sync(server.client());
    b.type('n.md', (t) => t.replace('end', 'end from phone'));
    await b.sync(server.client());
    a.remove('n.md');
    await settle();
    expectEverywhere({ 'n.md': 'one\ntwo\n\nend from phone' });
  });
});

test('a crash while following a rename does not turn it back into the old name', async () => {
  for (let moment = 1; moment <= 10; moment++) {
    server = new FakeServer();
    a = new FakeDevice('Laptop');
    b = new FakeDevice('Phone');
    b.create('one.md', 'text');
    b.create('other.md', 'x');
    await settle();
    await b.rename('one.md', 'two.md');
    await b.sync(server.client());
    a.type('one.md', () => 'text, edited here');
    a.onOperation = (n) => {
      if (n === moment) throw new Error('crash');
    };
    await a.sync(server.client()).catch(() => {});
    a.onOperation = undefined;
    await b.rename('two.md', 'three.md');
    await b.sync(server.client());
    await settle();
    expectEverywhere({ 'three.md': 'text, edited here', 'other.md': 'x' });
  }
});

describe('after a delete that was interrupted', () => {
  beforeEach(async () => {
    for (const key of ['n.md', 'other.md']) a.create(key, key);
    await settle();
    a.remove('n.md');
  });
  test.each([['done', { loseReplyAfter: (_n: number, what: string) => what === 'delete' }], ['not done', { failBefore: (_n: number, what: string) => what === 'delete' }]])(
    'and was %s, a note made again with the same text stays',
    async (_name, faults) => {
      await a.sync(server.client(faults));
      a.create('n.md', 'n.md');
      await settle();
      expectEverywhere({ 'n.md': 'n.md', 'other.md': 'other.md' });
    },
  );
  test.each([['done', { loseReplyAfter: (_n: number, what: string) => what === 'delete' }], ['not done', { failBefore: (_n: number, what: string) => what === 'delete' }]])(
    'and was %s, the note is gone in the end',
    async (_name, faults) => {
      await a.sync(server.client(faults));
      await settle();
      expectEverywhere({ 'other.md': 'other.md' });
    },
  );
});

describe('a new ETag without a new text', () => {
  /** Servers do this, for example when they rescan a folder. */
  const touch = (key: string): void => {
    const file = server.files.get(key);
    if (file) file.entry = { ...file.entry, etag: `touched-${key}` };
  };
  test('is not an edit that beats a delete', async () => {
    for (const key of ['n.md', 'other.md']) a.create(key, key);
    await settle();
    a.remove('n.md');
    touch('n.md');
    expect((await a.sync(server.client())).notices).toEqual([]);
    await settle();
    expectEverywhere({ 'other.md': 'other.md' });
  });
  test('is an edit after all when the file was deleted and made again', async () => {
    for (const key of ['n.md', 'other.md']) a.create(key, key);
    await settle();
    b.remove('n.md');
    await b.sync(server.client());
    b.create('n.md', 'n.md');
    await b.sync(server.client());
    a.remove('n.md');
    await settle();
    expectEverywhere({ 'n.md': 'n.md', 'other.md': 'other.md' });
  });
  test('makes no conflict copy of an edited canvas', async () => {
    a.create('c.canvas', 'one');
    await settle();
    a.type('c.canvas', () => 'two');
    touch('c.canvas');
    await settle();
    expectEverywhere({ 'c.canvas': 'two' });
  });
  test('does not stop "bring back" from bringing files back', async () => {
    const keys = ['1.md', '2.md', '3.md', '4.md', '5.md'];
    for (const key of keys) a.create(key, key);
    await settle();
    for (const key of keys.slice(1)) a.remove(key);
    const { questions } = await a.sync(server.client());
    expect(questions).toEqual([{ ask: 'large-delete', side: 'remote', keys: keys.slice(1) }]);
    await a.sync(server.client(), [{ to: 'large-delete', choice: 'bring-back', keys: keys.slice(1) }]);
    await settle();
    expectEverywhere(Object.fromEntries(keys.map((key) => [key, key])));
  });
});

test('typing while a merge is being saved leaves no half-typed copy', async () => {
  for (let moment = 1; moment <= 20; moment++) {
    server = new FakeServer();
    a = new FakeDevice('Laptop');
    b = new FakeDevice('Phone');
    a.create('n.md', 'top\n\nend');
    await settle();
    b.type('n.md', (t) => t.replace('top', 'top from phone'));
    await b.sync(server.client());
    a.type('n.md', (t) => `${t}\n- buy mil`);
    a.onOperation = (n) => {
      if (n === moment) a.type('n.md', (t) => `${t}k`);
    };
    await a.sync(server.client());
    const typed = a.text('n.md').includes('milk');
    a.onOperation = undefined;
    await settle();
    expectEverywhere({ 'n.md': `top from phone\n\nend\n- buy mil${typed ? 'k' : ''}` });
  }
});

/** Whenever the app is killed while something arrives, the next sync carries on as if nothing happened. */
describe('after a crash while a change arrives', () => {
  test.each<[string, () => Promise<void> | void]>([
    ['a new note', () => b.create('new.md', 'one')],
    ['an edited note', () => b.type('n.md', () => 'two')],
    ['a renamed note', () => b.rename('n.md', 'm.md')],
    ['a renamed and edited note', async () => { await b.rename('n.md', 'm.md'); b.type('m.md', () => 'two'); }],
    ['a deleted note', () => b.remove('n.md')],
  ])('%s, edited again elsewhere, makes no clash', async (_name, change) => {
    for (let moment = 1; moment <= 16; moment++) {
      server = new FakeServer();
      a = new FakeDevice('Laptop');
      b = new FakeDevice('Phone');
      b.create('n.md', 'one');
      b.create('other.md', 'x');
      await settle();
      await change();
      await b.sync(server.client());
      a.onOperation = (n) => {
        if (n === moment) throw new Error('crash');
      };
      await a.sync(server.client()).catch(() => {});
      a.onOperation = undefined;
      for (const key of b.files.keys()) b.type(key, (t) => `${t}, then more`);
      const expected = Object.fromEntries(b.contents());
      await b.sync(server.client());
      await settle();
      expectEverywhere(expected);
    }
  });
});
