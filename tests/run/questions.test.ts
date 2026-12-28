import { beforeEach, describe, expect, test } from 'vitest';
import type { Answer, Question } from '../../src/plan/brakes.ts';
import { MemoryRecords } from '../../src/records/memory.ts';
import { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer, type Faults } from '../sim/fake-server.ts';

let server: FakeServer;
let a: FakeDevice;
let b: FakeDevice;

const NOTES = ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md'];
const keysOn = (side: FakeDevice | FakeServer): string[] => [...side.contents().keys()];
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) for (const device of [a, b]) await device.sync(server.client());
};
/** Interrupts a sync at its nth request of a kind. */
const failAt = (nth: number, kind: string, as: Faults['as'] = 'offline'): Faults => {
  let seen = 0;
  return { failBefore: (_n, what) => what === kind && ++seen === nth, as };
};
const deletes = (question: Question | undefined, choice: 'delete' | 'bring-back'): Answer => {
  if (question?.ask !== 'large-delete') throw new Error('expected to be asked about deletes');
  return { to: 'large-delete', choice, keys: question.keys };
};
/** The laptop deletes some notes and confirms it, so the phone is the one to be asked. */
async function deleteOnLaptop(keys: string[]): Promise<Question | undefined> {
  for (const key of keys) a.remove(key);
  await a.sync(server.client(), [deletes((await a.sync(server.client())).questions[0], 'delete')]);
  return (await b.sync(server.client())).questions[0];
}

beforeEach(async () => {
  server = new FakeServer();
  a = new FakeDevice('Laptop');
  b = new FakeDevice('Phone');
  a.atOnce = b.atOnce = 1; // so an interruption falls between two files
  for (const key of NOTES) a.create(key, `text of ${key}`);
  await settle();
});

describe('"upload this vault"', () => {
  test.each(['server', 'offline'] as const)('interrupted (%s), trashes nothing', async (as) => {
    server.files.clear();
    await a.sync(server.client());
    await a.sync(server.client(failAt(3, 'write', as)), [{ to: 'server-empty', choice: 'upload-vault' }]);
    expect((await a.sync(server.client(), [], { insist: true })).questions).toEqual([]);
    for (const side of [a, server]) expect(keysOn(side)).toEqual(NOTES);
  });
  test('leaves out a note being typed in, and uploads it later', async () => {
    server.files.clear();
    a.typing.add('2.md');
    await a.sync(server.client(), [{ to: 'server-empty', choice: 'upload-vault' }]);
    a.typing.clear();
    await a.sync(server.client());
    for (const side of [a, server]) expect(keysOn(side)).toEqual(NOTES);
  });
  test('from a device that was behind does not undo newer work on another', async () => {
    b.type('1.md', (text) => `${text}\nadded on the phone`);
    b.create('fresh.md', 'new on the phone');
    await b.sync(server.client());
    server.files.clear();
    server.exists = false;
    await a.sync(server.client(), [{ to: 'server-empty', choice: 'upload-vault' }]);

    const { questions, clashes } = await b.sync(server.client());
    expect(questions).toEqual([{ ask: 'only-here', keys: ['fresh.md'] }]);
    expect(clashes).toEqual([]);
    await b.sync(server.client(), [{ to: 'only-here', choice: 'upload', keys: ['fresh.md'] }]);
    await settle();
    for (const side of [a, b, server]) {
      expect(keysOn(side)).toEqual([...NOTES, 'fresh.md']);
      expect(side.contents().get('1.md')).toBe('text of 1.md\nadded on the phone');
    }
  });
});

describe('a large delete', () => {
  const four = NOTES.slice(0, 4);

  test('that was held stays held when fewer files are left', async () => {
    expect(await deleteOnLaptop(four)).toEqual({ ask: 'large-delete', side: 'local', keys: four });
    b.type('1.md', (text) => `${text}, edited`);
    expect((await b.sync(server.client())).questions).toEqual([{ ask: 'large-delete', side: 'local', keys: four.slice(1) }]);
    expect(keysOn(b)).toEqual(NOTES);
  });
  test('stays held when it is this device that deleted them', async () => {
    for (const key of four) a.remove(key);
    await a.sync(server.client());
    b.type('1.md', (text) => `${text}, edited`);
    await b.sync(server.client());
    expect((await a.sync(server.client())).questions).toEqual([{ ask: 'large-delete', side: 'remote', keys: four.slice(1) }]);
    expect(keysOn(server)).toEqual(NOTES);
  });
  test('a new small delete goes through meanwhile', async () => {
    const question = await deleteOnLaptop(four);
    b.type('1.md', (text) => `${text}, edited`);
    b.type('2.md', (text) => `${text}, edited`);
    await b.sync(server.client());
    b.remove('5.md');
    const report = await b.sync(server.client());
    expect(question).toBeDefined();
    expect(report.done).toMatchObject([{ do: 'delete-remote', key: '5.md' }]);
    expect(report.questions).toEqual([{ ask: 'large-delete', side: 'local', keys: ['3.md', '4.md'] }]);
  });
  test.each(['bring-back', 'delete'] as const)('"%s", interrupted, is asked about again for the rest', async (choice) => {
    const question = await deleteOnLaptop(four);
    if (choice === 'bring-back') await b.sync(server.client(failAt(3, 'write')), [deletes(question, choice)]);
    else {
      b.onOperation = (n) => {
        if (b.files.size === 4 && n > 0) throw new Error('crash');
      };
      await b.sync(server.client(), [deletes(question, choice)]).catch(() => {});
      b.onOperation = undefined;
    }
    const again = (await b.sync(server.client())).questions[0];
    expect(again).toEqual({ ask: 'large-delete', side: 'local', keys: four.slice(2) });
    await b.sync(server.client(), [deletes(again, choice)]);
    await settle();
    for (const side of [a, b, server]) expect(keysOn(side)).toEqual(choice === 'bring-back' ? NOTES : NOTES.slice(4));
  });
  test('is no longer a question once the files are back on both sides', async () => {
    for (const key of four) a.remove(key);
    await a.sync(server.client());
    for (const key of four) a.create(key, `text of ${key}`);
    expect(await a.sync(server.client())).toMatchObject({ outcome: 'done', questions: [] });
    expect(await a.records.undecided()).toEqual([]);
  });
});

describe('a file that is only here', () => {
  beforeEach(() => {
    b.create('old.md', 'deleted elsewhere?');
    b.records = new MemoryRecords();
  });
  const upTo = async (answer?: Answer, faults: Faults = {}) => (await b.sync(server.client(faults), answer ? [answer] : [])).questions;

  test.each(['trash', 'upload'] as const)('"%s", interrupted, is asked about again', async (choice) => {
    const question = { ask: 'only-here', keys: ['old.md'] };
    expect(await upTo()).toEqual([question]);
    a.type('1.md', () => 'edited');
    await a.sync(server.client());
    await upTo({ to: 'only-here', choice, keys: ['old.md'] }, failAt(1, 'read'));
    expect(await upTo()).toEqual([question]);
    expect(keysOn(server)).toEqual(NOTES);
    expect(await upTo({ to: 'only-here', choice, keys: ['old.md'] })).toEqual([]);
    expect(await b.records.undecided()).toEqual([]);
    expect(keysOn(b).includes('old.md')).toBe(choice === 'upload');
    expect(keysOn(server).includes('old.md')).toBe(choice === 'upload');
  });
  test('and is held by a name clash at first, is asked about afterwards', async () => {
    a.create('old.md/inside.md', 'a folder of that name');
    await a.sync(server.client());
    await upTo();
    a.remove('old.md/inside.md');
    await a.sync(server.client());
    expect(await upTo()).toEqual([{ ask: 'only-here', keys: ['old.md'] }]);
    expect(keysOn(server)).toEqual(NOTES);
  });
});
