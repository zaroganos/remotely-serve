import * as fc from 'fast-check';
import type { Answer, Question } from '../../src/plan/brakes.ts';
import { MemoryRecords } from '../../src/records/memory.ts';
import { FakeDevice } from './fake-device.ts';
import { FakeServer, type Faults } from './fake-server.ts';

const NAMES = ['a.md', 'b.md', 'dir/a.md', 'dir/c.md', 'day.md', 'x.md', 'draw.canvas', 'dir/draw.canvas'];
const TEMPLATE = '# Day\n#### Morning\n- [ ] \n#### Evening\n- [ ] \n';
const DAY = 86_400_000;

const EDITS = ['add-line', 'change-word', 'extend-line', 'replace-line', 'remove-line', 'tick'] as const;
type Edit = { how: (typeof EDITS)[number]; at: number };

/** Something a person does on a device. `file` and `at` pick from whatever is there at that moment. */
export type Act =
  | { do: 'edit'; file: number; edit: Edit }
  | { do: 'create'; name: number; lines: number }
  | { do: 'open-daily-note' }
  | { do: 'delete'; file: number }
  | { do: 'rename'; file: number; name: number };

export type Trouble =
  | { kind: 'fails' | 'reply-lost'; request: number }
  | { kind: 'crash'; operation: number }
  | { kind: 'person'; operation: number; act: Act };

export type Step =
  | { device: number; act: Act }
  | { device: number; sync: Trouble | null }
  | { device: number; lose: 'records' };

export interface Outcome {
  settled: boolean;
  /** Words somebody typed and nobody who could see them removed. */
  owed: string[];
  devices: FakeDevice[];
  server: FakeServer;
}

class Crash extends Error {}

const wordsIn = (text: string): Set<string> => new Set(text.match(/\bw\d+\b/g) ?? []);
const count = (text: string, word: string): number => text.match(new RegExp(`\\b${word}\\b`, 'g'))?.length ?? 0;

/** Plays a history on three devices, then lets everything sync in peace, unless told to stop there. */
export async function runHistory(steps: Step[], stopThere = false): Promise<Outcome> {
  const server = new FakeServer();
  const devices = [new FakeDevice('Laptop'), new FakeDevice('Phone', -DAY), new FakeDevice('Tablet', DAY)];
  for (const device of devices.slice(0, 2)) device.templates = [TEMPLATE];
  const owed = new Set<string>();
  let words = 0;
  const word = (): string => {
    const w = `w${++words}`;
    owed.add(w);
    return w;
  };

  const change = (device: FakeDevice, key: string, edit: (text: string) => string): void => {
    const before = device.text(key);
    device.type(key, edit);
    const after = device.text(key);
    // A clash can hold a word twice. Two people may each remove one copy, so removing any copy counts.
    for (const w of wordsIn(before)) if (count(after, w) < count(before, w)) owed.delete(w);
  };

  const act = async (device: FakeDevice, what: Act): Promise<void> => {
    const keys = [...device.files.keys()].sort();
    const pick = 'file' in what ? keys[what.file % keys.length] : undefined;
    switch (what.do) {
      case 'create': {
        const name = NAMES[what.name % NAMES.length] ?? '';
        if (!device.files.has(name)) device.create(name, Array.from({ length: what.lines }, () => `${word()} ${word()}`).join('\n'));
        return;
      }
      case 'open-daily-note':
        if (!device.files.has('day.md')) device.create('day.md', TEMPLATE, true);
        return;
      case 'edit':
        if (pick !== undefined) change(device, pick, (text) => applyEdit(text, what.edit, word));
        return;
      case 'delete':
        if (pick === undefined) return;
        for (const w of wordsIn(device.text(pick))) owed.delete(w);
        device.remove(pick);
        return;
      case 'rename': {
        if (pick === undefined) return;
        const target = NAMES[what.name % NAMES.length] ?? '';
        const sameKind = target.endsWith('.md') === pick.endsWith('.md');
        if (sameKind && !device.files.has(target)) await device.rename(pick, target);
      }
    }
  };

  const sync = async (device: FakeDevice, trouble: Trouble | null): Promise<void> => {
    const faults: Faults = {};
    if (trouble?.kind === 'fails') faults.failBefore = (n) => n === trouble.request;
    if (trouble?.kind === 'reply-lost') faults.loseReplyAfter = (n) => n === trouble.request;
    device.onOperation = (n) => {
      if (trouble?.kind === 'crash' && n === trouble.operation) throw new Crash();
      if (trouble?.kind === 'person' && n === trouble.operation) void act(device, trouble.act);
    };
    try {
      await device.sync(server.client(faults));
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
    } finally {
      device.onOperation = undefined;
    }
  };

  for (const step of steps) {
    const device = devices[step.device % devices.length] as FakeDevice;
    if ('act' in step) await act(device, step.act);
    else if ('sync' in step) await sync(device, step.sync);
    else device.records = new MemoryRecords();
  }

  let settled = false;
  for (let i = 0; i < 12 && !settled && !stopThere; i++) {
    settled = true;
    for (const device of devices) {
      let report = await device.sync(server.client());
      if (report.questions.length) report = await device.sync(server.client(), report.questions.map(answer));
      if (report.outcome !== 'nothing-changed') settled = false;
    }
  }
  return { settled, owed: [...owed], devices, server };
}

function answer(question: Question): Answer {
  switch (question.ask) {
    case 'large-delete':
      return { to: 'large-delete', choice: 'delete', keys: question.keys };
    case 'server-empty':
      return { to: 'server-empty', choice: 'upload-vault' };
    case 'only-here':
      return { to: 'only-here', choice: 'upload', keys: question.keys };
  }
}

function applyEdit(text: string, { how, at }: Edit, word: () => string): string {
  const lines = text.split('\n');
  const i = at % lines.length;
  const line = lines[i] ?? '';
  switch (how) {
    case 'add-line':
      lines.splice(at % (lines.length + 1), 0, at % 2 ? `- [ ] ${word()}` : word());
      break;
    case 'change-word': {
      const found = line.match(/\bw\d+\b/g) ?? [];
      const old = found[at % Math.max(1, found.length)];
      lines[i] = old === undefined ? `${line} ${word()}` : line.replace(new RegExp(`\\b${old}\\b`), word());
      break;
    }
    case 'extend-line':
      lines[i] = `${line} ${word()}`;
      break;
    case 'replace-line':
      lines[i] = `${word()} ${word()}`;
      break;
    case 'remove-line':
      lines.splice(i, 1);
      break;
    case 'tick':
      lines[i] = line.replace('[ ]', '[x]');
  }
  return lines.join('\n');
}

const small = fc.nat({ max: 11 });
const editArbitrary: fc.Arbitrary<Act> = fc.record({
  do: fc.constant('edit' as const),
  file: small,
  edit: fc.record({ how: fc.constantFrom(...EDITS), at: small }),
});
const actArbitrary: fc.Arbitrary<Act> = fc.oneof(
  { weight: 8, arbitrary: editArbitrary },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('create' as const), name: small, lines: fc.integer({ min: 1, max: 4 }) }) },
  { weight: 1, arbitrary: fc.constant<Act>({ do: 'open-daily-note' }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('delete' as const), file: small }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('rename' as const), file: small, name: small }) },
);
const troubleArbitrary: fc.Arbitrary<Trouble | null> = fc.oneof(
  { weight: 5, arbitrary: fc.constant(null) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom('fails' as const, 'reply-lost' as const), request: fc.integer({ min: 1, max: 12 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('crash' as const), operation: fc.integer({ min: 1, max: 30 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('person' as const), operation: fc.integer({ min: 1, max: 30 }), act: actArbitrary }) },
);
const device = fc.nat({ max: 2 });
export const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  { weight: 10, arbitrary: fc.record({ device, act: actArbitrary }) },
  { weight: 9, arbitrary: fc.record({ device, sync: troubleArbitrary }) },
  { weight: 1, arbitrary: fc.record({ device, lose: fc.constant('records' as const) }) },
);

/** The two promises: no word anyone typed is lost, and everything ends up the same everywhere. */
export function brokenPromises({ settled, owed, devices, server }: Outcome): string[] {
  const broken: string[] = [];
  if (!settled) broken.push('still not settled after 12 rounds');
  const there = server.contents();
  for (const d of devices) {
    const here = d.contents();
    const names = new Set([...here.keys(), ...there.keys()]);
    for (const name of names) if (here.get(name) !== there.get(name)) broken.push(`${name} differs on ${d.name}: ${JSON.stringify([here.get(name), there.get(name)])}`);
  }
  const everything = wordsIn([...there.values()].join('\n'));
  for (const w of owed) if (!everything.has(w)) broken.push(`${w} was lost`);
  return broken;
}
