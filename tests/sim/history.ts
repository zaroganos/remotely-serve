import * as fc from 'fast-check';
import type { Answer, Question } from '../../src/plan/brakes.ts';
import type { Storage } from '../../src/core/types.ts';
import { MemoryRecords } from '../../src/records/memory.ts';
import { FakeDevice } from './fake-device.ts';
import { FakeServer, type Faults } from './fake-server.ts';

const NAMES = ['a.md', 'b.md', 'dir/a.md', 'dir/c.md', 'day.md', 'x.md', 'draw.canvas', 'dir/draw.canvas'];
const TEMPLATE = '# Day\n#### Morning\n- [ ] \n#### Evening\n- [ ] \n';
const DAY = 86_400_000;

const EDITS = ['add-line', 'change-word', 'extend-line', 'replace-line', 'remove-line', 'tick', 'set-property'] as const;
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
  /** `typing` picks a file someone is typing in. `other` answers what was asked last time the less usual way. */
  | { device: number; sync: Trouble | null; typing?: number; other?: boolean }
  /** The server's files go back to an earlier backup, or a new backup is made. */
  | { backup: 'make' | 'restore' }
  | { device: number; lose: 'records' };

export interface Outcome {
  settled: boolean;
  /** Words somebody typed and nobody who could see them removed. */
  owed: string[];
  devices: FakeDevice[];
  server: FakeServer;
  /** The first device's files, before everything synced in peace. */
  before: Map<string, string>;
}

export interface Options {
  /** Leave out the final syncs. */
  stopThere?: boolean;
  /** Start with a file that everyone has and nobody touches, so the server never looks lost. */
  anchor?: boolean;
  movesChangeEtag?: boolean;
  atOnce?: number;
  /** Where the server's files are kept, if someone else serves them. */
  server?: FakeServer;
  /** How a device reaches the server, if not directly. */
  connect?: (device: FakeDevice, faults: Faults) => Storage;
}

const ANCHOR = 'anchor.md';

class Crash extends Error {}

const wordsIn = (text: string): Set<string> => new Set(text.match(/\bw\d+\b/g) ?? []);
const count = (text: string, word: string): number => text.match(new RegExp(`\\b${word}\\b`, 'g'))?.length ?? 0;

/** Plays a history on three devices, then lets everything sync in peace. */
export async function runHistory(steps: Step[], options: Options = {}): Promise<Outcome> {
  const server = options.server ?? new FakeServer();
  const connect = options.connect ?? ((_device: FakeDevice, faults: Faults): Storage => server.client(faults));
  server.movesChangeEtag = options.movesChangeEtag ?? false;
  const devices = [new FakeDevice('Laptop'), new FakeDevice('Phone', -DAY), new FakeDevice('Tablet', DAY)];
  for (const device of devices.slice(0, 2)) device.templates = [TEMPLATE];
  for (const device of devices) device.atOnce = options.atOnce ?? 1;
  let backup: ReturnType<FakeServer['backUp']> | undefined;
  let restores = 0;
  const asked = new Map<FakeDevice, Question[]>();
  /** Files somebody just asked to move to the trash. They won't touch those at the same moment. */
  const trashing = new Set<string>();
  if (options.anchor) {
    devices[0]?.create(ANCHOR, 'anchor');
    for (const device of devices) await device.sync(connect(device, {}));
  }
  const owed = new Set<string>();
  let words = 0;
  const word = (): string => {
    const w = `w${++words}`;
    owed.add(w);
    return w;
  };

  const change = (device: FakeDevice, key: string, edit: (text: string) => string): void => {
    const before = device.text(key);
    // The tablet writes Windows line endings.
    device.type(key, (text) => (device.name === 'Tablet' ? edit(text.replaceAll('\r\n', '\n')).replaceAll('\n', '\r\n') : edit(text)));
    const after = device.text(key);
    // A clash can hold a word twice. Two people may each remove one copy, so removing any copy counts.
    for (const w of wordsIn(before)) if (count(after, w) < count(before, w)) owed.delete(w);
  };

  const act = async (device: FakeDevice, what: Act): Promise<void> => {
    const keys = [...device.files.keys()].filter((key) => key !== ANCHOR).sort();
    const pick = 'file' in what ? keys[what.file % keys.length] : undefined;
    const target = what.do === 'open-daily-note' ? 'day.md' : 'name' in what ? NAMES[what.name % NAMES.length] : undefined;
    if (trashing.has(pick ?? '') || trashing.has(target ?? '')) return;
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

  const otherAnswer = (device: FakeDevice, question: Question): Answer => {
    if (question.ask === 'large-delete') return { to: 'large-delete', choice: 'bring-back', keys: question.keys };
    if (question.ask === 'server-empty') return answer(question);
    for (const key of question.keys) trashing.add(key);
    for (const key of question.keys) if (device.files.has(key)) for (const w of wordsIn(device.text(key))) owed.delete(w);
    return { to: 'only-here', choice: 'trash', keys: question.keys };
  };

  const sync = async (device: FakeDevice, { sync: trouble, typing, other }: Extract<Step, { sync: unknown }>): Promise<void> => {
    const faults: Faults = {};
    // After a crash nothing goes on, whatever was under way.
    let crashed = false;
    const alive = (): void => {
      if (crashed) throw new Crash();
    };
    faults.failBefore = (n) => (alive(), trouble?.kind === 'fails' && n === trouble.request);
    if (trouble?.kind === 'reply-lost') faults.loseReplyAfter = (n) => n === trouble.request;
    device.onOperation = (n) => {
      if (trouble?.kind === 'crash' && n === trouble.operation) crashed = true;
      alive();
      if (trouble?.kind === 'person' && n === trouble.operation) void act(device, trouble.act);
    };
    try {
      if (typing !== undefined) for (const key of [...device.files.keys()].slice(typing, typing + 1)) device.typing.add(key);
      const answers = other ? (asked.get(device) ?? []).map((q) => otherAnswer(device, q)) : [];
      asked.set(device, (await device.sync(connect(device, faults), answers)).questions);
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
    } finally {
      device.onOperation = undefined;
      device.typing.clear();
      trashing.clear();
    }
  };

  const restore = (): void => {
    if (!backup) return;
    // What only the server had is lost with it.
    const onDevices = wordsIn(devices.flatMap((d) => [...d.contents().values()]).join('\n'));
    for (const w of owed) if (!onDevices.has(w)) owed.delete(w);
    server.restore(backup, `restore ${++restores}`);
  };

  for (const step of steps) {
    if ('backup' in step) {
      if (step.backup === 'make') backup = server.backUp();
      else restore();
      continue;
    }
    const device = devices[step.device % devices.length] as FakeDevice;
    if ('act' in step) await act(device, step.act);
    else if ('sync' in step) await sync(device, step);
    else device.records = new MemoryRecords();
  }

  const before = devices[0]?.contents() ?? new Map<string, string>();
  let settled = false;
  for (let i = 0; i < 12 && !settled && !options.stopThere; i++) {
    settled = true;
    for (const device of devices) {
      let report = await device.sync(connect(device, {}));
      if (report.questions.length) report = await device.sync(connect(device, {}), report.questions.map(answer));
      if (report.outcome !== 'nothing-changed') settled = false;
    }
  }
  return { settled, owed: [...owed], devices, server, before };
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
      break;
    case 'set-property': {
      const name = ['mood', 'rain', 'tags'][at % 3] ?? '';
      const value = name === 'tags' ? `tags:\n  - ${word()}` : `${name}: ${word()}`;
      const close = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
      if (close === -1) lines.unshift('---', value, '---');
      else {
        const old = lines.findIndex((l, n) => n < close && l.startsWith(`${name}:`));
        const length = old === -1 ? 0 : lines.slice(old + 1, close).findIndex((l) => !/^\s/.test(l));
        if (old === -1) lines.splice(close, 0, value);
        else lines.splice(old, length === -1 ? close - old : length + 1, value);
      }
    }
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
  { weight: 8, arbitrary: fc.record({ device, sync: troubleArbitrary }) },
  { weight: 2, arbitrary: fc.record({ device, sync: troubleArbitrary, typing: small, other: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ device, lose: fc.constant('records' as const) }) },
  { weight: 1, arbitrary: fc.record({ backup: fc.constantFrom('make' as const, 'make' as const, 'restore' as const) }) },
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

/** The same history with only the first device's owner doing anything, and its records never lost. */
export function oneEditor(steps: Step[]): Step[] {
  return steps.flatMap((step): Step[] => {
    if ('act' in step) return [{ ...step, device: 0 }];
    if ('lose' in step || 'backup' in step) return [];
    const someoneElse = step.device !== 0 && step.sync?.kind === 'person';
    return [{ device: step.device, sync: someoneElse ? null : step.sync, ...(step.typing === undefined ? {} : { typing: step.typing }) }];
  });
}

/** With one editor there is nothing to merge: everyone must end up with exactly the editor's files. */
export function differsFromEditor({ settled, before, devices, server }: Outcome): string[] {
  const broken = settled ? [] : ['still not settled after 12 rounds'];
  for (const [name, files] of [['server', server.contents()], ...devices.map((d) => [d.name, d.contents()])] as [string, Map<string, string>][]) {
    for (const key of new Set([...files.keys(), ...before.keys()])) {
      if (files.get(key) !== before.get(key)) broken.push(`${key} on ${name}: ${JSON.stringify([before.get(key), files.get(key)])}`);
    }
  }
  return broken;
}
