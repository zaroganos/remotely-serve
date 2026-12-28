import { beforeEach, describe, expect, test } from 'vitest';
import { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer } from '../sim/fake-server.ts';

let server: FakeServer;
let a: FakeDevice;
let b: FakeDevice;

/** Both devices sync until nothing is left to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) for (const device of [a, b]) await device.sync(server.client());
}
/** A note both devices have, in step. */
async function share(key: string, text: string): Promise<void> {
  a.create(key, text);
  await settle();
}
function expectSame(expected: Record<string, string>): void {
  const map = new Map(Object.entries(expected));
  expect(a.contents()).toEqual(map);
  expect(b.contents()).toEqual(map);
  expect(server.contents()).toEqual(map);
}

beforeEach(() => {
  server = new FakeServer();
  a = new FakeDevice('Laptop');
  b = new FakeDevice('Phone');
});

describe('everyday syncing', () => {
  test('new, edited, renamed and deleted notes reach the other device', async () => {
    await share('n.md', 'one');
    a.create('dir/new.md', 'new');
    b.type('n.md', () => 'two');
    await settle();
    expectSame({ 'n.md': 'two', 'dir/new.md': 'new' });
    await a.rename('n.md', 'dir/m.md');
    b.remove('dir/new.md');
    await settle();
    expectSame({ 'dir/m.md': 'two' });
  });

  test('a rename is sent as a move', async () => {
    await share('n.md', 'one');
    const id = server.files.get('n.md')?.entry.fileId;
    await a.rename('n.md', 'm.md');
    a.type('m.md', (t) => `${t}\nmore`);
    await settle();
    expectSame({ 'm.md': 'one\nmore' });
    expect(server.files.get('m.md')?.entry.fileId).toBe(id);
    expect(await a.records.renames()).toEqual([]);
  });

  test('nothing changed costs one request', async () => {
    await share('n.md', 'one');
    const before = server.requests;
    expect((await a.sync(server.client())).outcome).toBe('nothing-changed');
    expect(server.requests - before).toBe(1);
  });

  test('one edited note costs at most 5 requests', async () => {
    await share('n.md', 'one');
    a.type('n.md', () => 'two');
    const before = server.requests;
    expect((await a.sync(server.client())).outcome).toBe('done');
    expect(server.requests - before).toBeLessThanOrEqual(5);
    const middle = server.requests;
    await b.sync(server.client());
    expect(b.text('n.md')).toBe('two');
    expect(server.requests - middle).toBeLessThanOrEqual(5);
  });

  test('a clash is reported, labelled, and ends the same everywhere', async () => {
    await share('n.md', 'x\nold\ny');
    a.type('n.md', () => 'x\nmine\ny');
    b.type('n.md', () => 'x\nyours\ny');
    await a.sync(server.client());
    expect((await b.sync(server.client())).clashes).toEqual(['n.md']);
    await settle();
    expect(a.text('n.md')).toMatch(/==⚠ On Phone, 2027-.*:==\nyours\n==⚠ On another device, 2027-.*:==\nmine\n==⚠ End/);
    expect(a.contents()).toEqual(b.contents());
  });

  test('a daily note opened fresh on a second device takes the filled-in text', async () => {
    await share('other.md', 'x');
    a.create('day.md', 'my new template', true);
    a.type('day.md', () => 'written on the laptop');
    await a.sync(server.client());
    b.create('day.md', 'my new template', true);
    expect((await b.sync(server.client())).clashes).toEqual([]);
    await settle();
    expectSame({ 'day.md': 'written on the laptop', 'other.md': 'x' });
  });
});

describe('trouble', () => {
  test('an upload whose reply is lost is recognised next time', async () => {
    await share('n.md', 'one');
    a.type('n.md', () => 'two');
    const report = await a.sync(server.client({ loseReplyAfter: (_n, what) => what === 'write' }));
    expect(report.outcome).toBe('partial');
    expect(report.errors.map((e) => e.code)).toEqual(['offline']);
    expect((await a.sync(server.client())).clashes).toEqual([]);
    await settle();
    expectSame({ 'n.md': 'two' });
  });

  test('a move whose reply is lost is recognised next time', async () => {
    await share('n.md', 'one');
    await a.rename('n.md', 'm.md');
    await a.sync(server.client({ loseReplyAfter: (_n, what) => what === 'move' }));
    await settle();
    expectSame({ 'm.md': 'one' });
  });

  test('typing during a sync survives, whenever it happens', async () => {
    for (let moment = 1; moment <= 24; moment++) {
      server = new FakeServer();
      a = new FakeDevice('Laptop');
      b = new FakeDevice('Phone');
      await share('n.md', 'top\nmiddle\nbottom');
      b.type('n.md', (t) => t.replace('top', 'top from phone'));
      await b.sync(server.client());
      a.type('n.md', (t) => t.replace('bottom', 'bottom from laptop'));
      a.onOperation = (n) => {
        if (n === moment) a.type('n.md', (t) => t.replace('middle', 'middle typed late'));
      };
      await a.sync(server.client());
      a.onOperation = undefined;
      if (!a.text('n.md').includes('late')) a.type('n.md', (t) => t.replace('middle', 'middle typed late'));
      await settle();
      expectSame({ 'n.md': 'top from phone\nmiddle typed late\nbottom from laptop' });
    }
  });

  test('a rename of a file that was never synced is not applied to a later file of that name', async () => {
    for (let moment = 1; moment <= 14; moment++) {
      server = new FakeServer();
      a = new FakeDevice('Laptop');
      b = new FakeDevice('Phone');
      await share('other.md', 'x');
      b.create('n.md', 'from the phone');
      await b.sync(server.client());
      const id = server.files.get('n.md')?.entry.fileId;
      a.create('n.md', 'from the laptop');
      await a.rename('n.md', 'z.md');
      a.onOperation = (n) => {
        if (n === moment) throw new Error('crash');
      };
      await a.sync(server.client()).catch(() => {});
      a.onOperation = undefined;
      await settle();
      expectSame({ 'z.md': 'from the laptop', 'n.md': 'from the phone', 'other.md': 'x' });
      expect(server.files.get('n.md')?.entry.fileId).toBe(id);
    }
  });

  test('when a move fails, nothing that relied on it goes ahead', async () => {
    for (let moment = 1; moment <= 14; moment++) {
      server = new FakeServer();
      a = new FakeDevice('Laptop');
      b = new FakeDevice('Phone');
      await share('n.md', 'one');
      await b.rename('n.md', 'm.md');
      await b.sync(server.client());
      a.type('n.md', () => 'edited on the laptop');
      a.onOperation = (n) => {
        if (n === moment && !a.files.has('m.md')) a.create('m.md', 'something else');
      };
      await a.sync(server.client());
      a.onOperation = undefined;
      await settle();
      const everything = [...server.contents().values()].join('\n');
      expect(everything).toContain('edited on the laptop');
      if (everything.includes('something else')) expect(everything).toContain('one');
      expect(a.contents()).toEqual(b.contents());
    }
  });

  test('a note being typed in is left for later', async () => {
    await share('n.md', 'one');
    a.type('n.md', () => 'two');
    a.typing.add('n.md');
    expect((await a.sync(server.client())).outcome).toBe('partial');
    expect(server.contents().get('n.md')).toBe('one');
    a.typing.clear();
    await settle();
    expectSame({ 'n.md': 'two' });
  });

  test('a note someone starts typing in during the sync is left alone from then on', async () => {
    for (const key of ['1.md', '2.md']) await share(key, 'one');
    for (const key of ['1.md', '2.md']) b.type(key, () => 'two');
    await b.sync(server.client());
    a.atOnce = 1;
    a.onOperation = (n) => {
      if (n === 3) a.typing.add('2.md');
    };
    expect((await a.sync(server.client())).outcome).toBe('partial');
    a.onOperation = undefined;
    expect([a.text('1.md'), a.text('2.md')]).toEqual(['two', 'one']);
    a.typing.clear();
    await settle();
    expectSame({ '1.md': 'two', '2.md': 'two' });
  });

  test('a file renamed over another of the same size and time is noticed', async () => {
    const mtime = 1_800_000_000_000;
    for (const [key, text] of [['a.md', 'milk'], ['b.md', 'eggs']] as const) {
      a.files.set(key, { bytes: new TextEncoder().encode(text), mtime, untouched: false });
    }
    await settle();
    b.remove('a.md');
    await b.rename('b.md', 'a.md');
    await b.sync(server.client({ failBefore: (_n, what) => what === 'write' }));
    await settle();
    expectSame({ 'a.md': 'eggs' });
  });

  test('a new file renamed over another of the same size and time is noticed, even after a failed sync', async () => {
    const mtime = 1_800_000_000_000;
    const put = (key: string, text: string) => a.files.set(key, { bytes: new TextEncoder().encode(text), mtime, untouched: false });
    put('a.md', 'milk');
    await settle();
    put('new.md', 'eggs');
    a.remove('a.md');
    await a.rename('new.md', 'a.md');
    await a.sync(server.client({ failBefore: (_n, what) => what === 'write' }));
    await settle();
    expectSame({ 'a.md': 'eggs' });
  });

  test('a note that cannot be merged does not stop the others', async () => {
    await share('bad.md', 'one');
    await share('z.md', 'one');
    a.type('bad.md', () => 'two');
    await a.sync(server.client());
    b.type('bad.md', () => 'three');
    b.type('z.md', () => 'edited');
    Object.defineProperty(b, 'templates', { get: () => { throw new RangeError('too much'); } });
    const report = await b.sync(server.client());
    expect(report).toMatchObject({ outcome: 'partial', errors: [{ code: 'unknown', key: 'bad.md' }] });
    expect(server.contents().get('z.md')).toBe('edited');
    expect(b.text('bad.md')).toBe('three');
  });

  test('a file that keeps changing is reported', async () => {
    await share('n.md', 'one');
    a.type('n.md', () => 'two');
    const client = server.client();
    const refusing = { ...client, write: async (key: string) => { throw new (await import('../../src/core/errors.ts')).SyncError('changed', 'always', key); } };
    expect(await a.sync(refusing)).toMatchObject({ outcome: 'partial', errors: [{ code: 'changed', key: 'n.md' }] });
  });

  test('a conflict copy avoids a name that differs only in case', async () => {
    const { conflictName } = await import('../../src/core/keys.ts');
    await share('Plan.canvas', 'old');
    a.type('Plan.canvas', () => 'from the laptop');
    b.type('Plan.canvas', () => 'from the phone');
    const { mtime } = a.files.get('Plan.canvas')!;
    await b.sync(server.client());
    const taken = conflictName('plan.canvas', mtime);
    a.create(taken, 'something else');
    await a.sync(server.client());
    expect(a.text(taken)).toBe('something else');
    const names = [...a.contents().keys()].map((key) => key.toLowerCase());
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
  });

  test('files are synced several at once, and removed only after everything else', async () => {
    const keys = Array.from({ length: 10 }, (_, i) => `${i}.md`);
    for (const key of [...keys, 'gone1.md', 'gone2.md']) await share(key, 'one');
    for (const key of keys) b.type(key, () => 'two');
    for (const key of ['gone1.md', 'gone2.md']) b.remove(key);
    await b.sync(server.client());

    const client = server.client();
    let underWay = 0;
    let most = 0;
    const removedWhileReading: number[] = [];
    const slow = { ...client, read: async (key: string) => {
      most = Math.max(most, ++underWay);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const result = await client.read(key);
      underWay--;
      return result;
    } };
    const trash = a.trash.bind(a);
    a.trash = async (key, options) => {
      removedWhileReading.push(underWay);
      return trash(key, options);
    };
    expect((await a.sync(slow)).outcome).toBe('done');
    expect(most).toBe(4);
    expect(removedWhileReading).toEqual([0, 0]);
    expect(a.contents()).toEqual(server.contents());
  });

  test('a renamed note being typed in is not deleted on the server', async () => {
    await share('n.md', 'one');
    await a.rename('n.md', 'm.md');
    a.typing.add('m.md');
    await a.sync(server.client());
    expect(server.contents()).toEqual(new Map([['n.md', 'one']]));
    a.typing.clear();
    await settle();
    expectSame({ 'm.md': 'one' });
  });

  test('a failed delete is retried and never comes back as a new file', async () => {
    await share('n.md', 'one');
    await share('m.md', 'one');
    a.remove('n.md');
    const report = await a.sync(server.client({ failBefore: (_n, what) => what === 'delete', as: 'server' }));
    expect(report.errors).toHaveLength(1);
    a.clock += 3_600_000; // it is left alone for a few minutes
    await settle();
    expectSame({ 'm.md': 'one' });
  });

  test('a file that no longer matches its record, but has the same size and time, does not block the sync', async () => {
    await share('n.md', '- [ ] x');
    b.type('n.md', () => '- [x] x');
    await b.sync(server.client());
    const before = a.files.get('n.md');
    a.files.set('n.md', { bytes: new TextEncoder().encode('- [x] x'), mtime: before?.mtime ?? 0, untouched: false });
    expect(await a.sync(server.client())).toMatchObject({ outcome: 'done', clashes: [] });
    expectSame({ 'n.md': '- [x] x' });
  });

  test('one failing file does not stop the others', async () => {
    for (const key of ['1.md', '2.md', '3.md']) a.create(key, key);
    let writes = 0;
    const report = await a.sync(server.client({ failBefore: (_n, what) => what === 'write' && ++writes === 1, as: 'server' }));
    expect(report.outcome).toBe('partial');
    expect([...server.contents().keys()]).toEqual(['2.md', '3.md']);
    a.clock += 3_600_000; // it is left alone for a few minutes
    await settle();
    expectSame({ '1.md': '1.md', '2.md': '2.md', '3.md': '3.md' });
  });

  test('a file that cannot be read here is not treated as deleted', async () => {
    await share('n.md', 'one');
    const read = a.read.bind(a);
    const { SyncError } = await import('../../src/core/errors.ts');
    a.type('n.md', () => 'two');
    a.read = async () => {
      throw new SyncError('unknown', 'locked', 'n.md');
    };
    const report = await a.sync(server.client());
    expect(report.errors.map((e) => e.key)).toEqual(['n.md']);
    expect(server.contents().get('n.md')).toBe('one');
    a.read = read;
    await settle();
    expectSame({ 'n.md': 'two' });
  });

  test('a failed listing changes nothing', async () => {
    await share('n.md', 'one');
    a.type('n.md', () => 'two');
    b.remove('n.md');
    for (const device of [a, b]) {
      const report = await device.sync(server.client({ failBefore: (_n, what) => what === 'list' }));
      expect(report).toMatchObject({ outcome: 'partial', done: [] });
    }
    expect(server.contents()).toEqual(new Map([['n.md', 'one']]));
  });

  test('a refused sign-in stops the run and is reported', async () => {
    a.create('1.md', 'x');
    a.create('2.md', 'x');
    const before = server.requests;
    const report = await a.sync(server.client({ failBefore: (_n, what) => what === 'write', as: 'sign-in' }));
    expect(report.errors.map((e) => e.code)).toEqual(['sign-in']);
    expect(server.requests - before).toBe(4);
  });

  test('an overwritten version is kept first', async () => {
    await share('n.md', 'one');
    b.type('n.md', () => 'two');
    await b.sync(server.client());
    await a.sync(server.client());
    expect(a.kept).toEqual([{ key: 'n.md', text: 'one' }]);
  });

  test('a version replaced by a merge or by another canvas is kept first', async () => {
    await share('n.md', 'top\n\nend');
    await share('c.canvas', 'old');
    a.type('n.md', (t) => t.replace('top', 'mine'));
    a.type('c.canvas', () => 'mine');
    b.type('n.md', (t) => t.replace('end', 'yours'));
    b.type('c.canvas', () => 'yours');
    await b.sync(server.client());
    await a.sync(server.client());
    expect(new Set(a.kept)).toEqual(new Set([{ key: 'c.canvas', text: 'mine' }, { key: 'n.md', text: 'mine\n\nend' }]));
  });

  test('a file that failed to list here is not treated as deleted', async () => {
    const { SyncError } = await import('../../src/core/errors.ts');
    await share('n.md', 'one');
    a.list = async () => {
      throw new SyncError('unknown', 'disk trouble');
    };
    expect(await a.sync(server.client())).toMatchObject({ outcome: 'partial', done: [], errors: [{ code: 'unknown' }] });
    expect(server.contents().size).toBe(1);
  });

  test('a server that gives moved files a new ETag causes no extra work', async () => {
    server.movesChangeEtag = true;
    await share('n.md', 'one');
    await a.rename('n.md', 'm.md');
    a.type('m.md', () => 'two');
    const report = await a.sync(server.client());
    expect(report).toMatchObject({ outcome: 'done', clashes: [] });
    expect(report.done.map((x) => x.do)).toEqual(['move-remote', 'upload']);
    await settle();
    expectSame({ 'm.md': 'two' });
  });
});

describe('files that cannot be merged', () => {
  test('two edited canvas files give one file and one conflict copy on both devices', async () => {
    await share('c.canvas', 'old');
    a.type('c.canvas', () => 'mine');
    b.type('c.canvas', () => 'yours, later');
    await a.sync(server.client());
    await b.sync(server.client());
    await settle();
    const [copy, main] = [...a.contents()];
    expect(main).toEqual(['c.canvas', 'yours, later']);
    expect(copy?.[0]).toMatch(/^c \(conflict 2027-.*\)\.canvas$/);
    expect(copy?.[1]).toBe('mine');
    expect(b.contents()).toEqual(a.contents());
    expect(server.contents()).toEqual(a.contents());
  });

  test('a note that is not valid UTF-8 is never rewritten', async () => {
    await share('n.md', 'old');
    const odd = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    a.files.set('n.md', { bytes: odd, mtime: a.now(), untouched: false });
    b.type('n.md', () => 'text');
    await settle();
    const versions = [...server.files.values()].map((f) => [...f.bytes].join());
    expect(versions).toHaveLength(2);
    expect(versions).toContain([...odd].join());
  });
});

describe('questions', () => {
  test('files found only here on a device without records wait for an answer, also later', async () => {
    await share('n.md', 'one');
    b.records = new (b.records.constructor as new () => typeof b.records)();
    b.create('left-over.md', 'deleted elsewhere?');
    for (let i = 0; i < 3; i++) {
      expect((await b.sync(server.client())).questions).toEqual([{ ask: 'only-here', keys: ['left-over.md'] }]);
    }
    expect([...server.contents().keys()]).toEqual(['n.md']);
    await b.sync(server.client(), [{ to: 'only-here', choice: 'trash', keys: ['left-over.md'] }]);
    await settle();
    expectSame({ 'n.md': 'one' });
  });

  test('files waiting for that answer are still waiting after the server folder was briefly empty', async () => {
    await share('n.md', 'one');
    b.records = new (b.records.constructor as new () => typeof b.records)();
    b.create('left-over.md', 'deleted elsewhere?');
    await b.sync(server.client());
    const files = server.files;
    server.files = new Map();
    expect((await b.sync(server.client())).questions).toEqual([{ ask: 'server-empty' }]);
    server.files = files;
    expect((await b.sync(server.client())).questions).toEqual([{ ask: 'only-here', keys: ['left-over.md'] }]);
    expect([...server.contents().keys()]).toEqual(['n.md']);
  });

  test('files held because their names clash keep being reported', async () => {
    await share('Note.md', 'one');
    server.client().write('note.md', new Uint8Array(), { mtime: 1, ifMatch: null });
    const mac = new FakeDevice('Mac');
    Object.assign(mac, { caseInsensitive: true });
    for (let i = 0; i < 3; i++) {
      const report = await mac.sync(server.client());
      expect(report.outcome).toBe('partial');
      expect(report.notices.map((n) => n.key)).toEqual(['Note.md', 'note.md']);
    }
  });

  test('a file that came back is reported, even if the sync needed another round', async () => {
    await share('n.md', 'one');
    await share('c.canvas', 'old');
    a.type('n.md', () => 'edited');
    a.type('c.canvas', () => 'mine');
    await a.sync(server.client());
    b.remove('n.md');
    b.type('c.canvas', () => 'yours');
    expect((await b.sync(server.client())).notices).toEqual([{ key: 'n.md', about: 'edit-beat-delete' }]);
  });

  test('a server folder that vanished stops the sync until answered', async () => {
    await share('n.md', 'one');
    server.files.clear();
    server.exists = false;
    a.type('n.md', () => 'one\ntwo');
    expect(await a.sync(server.client())).toMatchObject({ done: [], questions: [{ ask: 'server-empty' }] });
    await a.sync(server.client(), [{ to: 'server-empty', choice: 'upload-vault' }]);
    await settle();
    expect(a.contents()).toEqual(new Map([['n.md', 'one\ntwo']]));
    expect(server.contents()).toEqual(a.contents());
  });
});
