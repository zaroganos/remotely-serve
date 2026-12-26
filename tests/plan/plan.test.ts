import { describe, expect, test } from 'vitest';
import { makePlan, type Plan, type PlanInput } from '../../src/plan/plan.ts';
import { L, R, rec } from './builders.ts';

const plan = (input: Partial<PlanInput>): Plan =>
  makePlan({ local: [], remote: [], records: [], renames: [], caseInsensitive: false, ...input });
const kinds = (input: Partial<PlanInput>): string[] => plan(input).actions.map((a) => a.do);

describe('the decision table', () => {
  const same = [L('a', 'h')];
  const edited = [L('a', 'h2')];
  const there = [R('a', 'e', '1')];
  const editedThere = [R('a', 'e2', '1')];
  const known = [rec('a', 'h', 'e', '1')];
  const beat = [{ key: 'a', about: 'edit-beat-delete' }];

  test.each<[string, Partial<PlanInput>, unknown[], unknown[]]>([
    ['nothing changed', { local: same, remote: there, records: known }, [], []],
    ['edited here', { local: edited, remote: there, records: known }, [{ do: 'upload', key: 'a', ifMatch: 'e' }], []],
    ['edited there', { local: same, remote: editedThere, records: known }, [{ do: 'download', key: 'a', expectHash: 'h' }], []],
    ['edited in both places', { local: edited, remote: editedThere, records: known }, [{ do: 'reconcile', key: 'a' }], []],
    ['deleted here', { remote: there, records: known }, [{ do: 'delete-remote', key: 'a', ifMatch: 'e' }], []],
    ['deleted here, edited there', { remote: editedThere, records: known }, [{ do: 'download', key: 'a', expectHash: null }], beat],
    ['deleted there', { local: same, records: known }, [{ do: 'delete-local', key: 'a', expectHash: 'h' }], []],
    ['edited here, deleted there', { local: edited, records: known }, [{ do: 'upload', key: 'a', ifMatch: null }], beat],
    ['deleted in both places', { records: known }, [{ do: 'forget', key: 'a' }], []],
    ['new here', { local: same }, [{ do: 'upload', key: 'a', ifMatch: null }], []],
    ['new there', { remote: there }, [{ do: 'download', key: 'a', expectHash: null }], []],
    ['new in both places', { local: same, remote: there }, [{ do: 'reconcile', key: 'a' }], []],
  ])('%s', (_name, input, actions, notices) => {
    expect(plan(input)).toEqual({ actions, notices });
  });
});

describe('renames', () => {
  const known = [rec('a', 'h', 'e', '1')];
  const aToB = [{ from: 'a', to: 'b' }];

  test('a local rename becomes one move on the server', () => {
    expect(plan({ local: [L('b', 'h')], remote: [R('a', 'e', '1')], records: known, renames: aToB }).actions).toEqual([
      { do: 'move-remote', from: 'a', to: 'b', ifMatch: 'e' },
    ]);
  });
  test('renamed and edited: move, then upload', () => {
    expect(kinds({ local: [L('b', 'h2')], remote: [R('a', 'e', '1')], records: known, renames: aToB })).toEqual(['move-remote', 'upload']);
  });
  test('renamed here, edited there: move the version that is there, then download', () => {
    expect(plan({ local: [L('b', 'h')], remote: [R('a', 'e2', '1')], records: known, renames: aToB }).actions).toEqual([
      { do: 'move-remote', from: 'a', to: 'b', ifMatch: 'e2' },
      { do: 'download', key: 'b', expectHash: 'h' },
    ]);
  });
  test('a rename on the server is followed here', () => {
    expect(plan({ local: [L('a', 'h')], remote: [R('b', 'e', '1')], records: known }).actions).toEqual([{ do: 'move-local', from: 'a', to: 'b' }]);
  });
  test('a move whose reply was lost only updates the record', () => {
    expect(plan({ local: [L('b', 'h')], remote: [R('b', 'e', '1')], records: known, renames: aToB }).actions).toEqual([{ do: 'rekey', from: 'a', to: 'b' }]);
  });
  test('a file that has the same new name on both sides only updates the record', () => {
    expect(plan({ local: [L('b', 'h')], remote: [R('b', 'e2', '1')], records: known }).actions).toEqual([
      { do: 'rekey', from: 'a', to: 'b' },
      { do: 'download', key: 'b', expectHash: 'h' },
    ]);
  });
  test('chained renames act as one', () => {
    expect(plan({ local: [L('c', 'h')], remote: [R('a', 'e', '1')], records: known, renames: [...aToB, { from: 'b', to: 'c' }] }).actions).toEqual([
      { do: 'move-remote', from: 'a', to: 'c', ifMatch: 'e' },
    ]);
  });
  test('renamed there and back again is no rename', () => {
    expect(plan({ local: [L('a', 'h')], remote: [R('a', 'e', '1')], records: known, renames: [...aToB, { from: 'b', to: 'a' }] }).actions).toEqual([]);
  });
  test('a move whose reply was lost, and then something else happened to the file', () => {
    const there = [R('b', 'e', '1')];
    const more = (from: string, to: string) => [...aToB, { from, to }];
    expect(plan({ remote: there, records: known, renames: aToB }).actions).toEqual([
      { do: 'rekey', from: 'a', to: 'b' },
      { do: 'delete-remote', key: 'b', ifMatch: 'e' },
    ]);
    expect(plan({ local: [L('c', 'h')], remote: there, records: known, renames: more('b', 'c') }).actions).toEqual([
      { do: 'rekey', from: 'a', to: 'b' },
      { do: 'move-remote', from: 'b', to: 'c', ifMatch: 'e' },
    ]);
    expect(plan({ local: [L('a', 'h')], remote: there, records: known, renames: more('b', 'a') }).actions).toEqual([
      { do: 'rekey', from: 'a', to: 'b' },
      { do: 'move-remote', from: 'b', to: 'a', ifMatch: 'e' },
    ]);
  });
  test('renamed, then deleted, is a delete', () => {
    expect(kinds({ remote: [R('a', 'e', '1')], records: known, renames: aToB })).toEqual(['delete-remote']);
  });
  test('renamed, then a new file under the old name', () => {
    expect(plan({ local: [L('a', 'new'), L('b', 'h')], remote: [R('a', 'e', '1')], records: known, renames: aToB }).actions).toEqual([
      { do: 'move-remote', from: 'a', to: 'b', ifMatch: 'e' },
      { do: 'upload', key: 'a', ifMatch: null },
    ]);
  });
  test('renamed differently on two devices keeps both names', () => {
    expect(plan({ local: [L('b', 'h')], remote: [R('c', 'e', '1')], records: known, renames: aToB }).actions).toEqual([
      { do: 'upload', key: 'b', ifMatch: null },
      { do: 'download', key: 'c', expectHash: null },
      { do: 'forget', key: 'a' },
    ]);
  });
  test('renames that make room for each other run in that order, on either side', () => {
    const records = [rec('a', 'h', 'e', '1'), rec('b', 'i', 'f', '2')];
    const before = { local: [L('a', 'h'), L('b', 'i')], remote: [R('a', 'e', '1'), R('b', 'f', '2')] };
    const after = { local: [L('b', 'h'), L('c', 'i')], remote: [R('b', 'e', '1'), R('c', 'f', '2')] };
    const order = (input: Partial<PlanInput>) => plan({ records, ...input }).actions.map((x) => ('from' in x ? [x.do, x.from, x.to] : [x.do, x.key]));
    expect(order({ local: after.local, remote: before.remote, renames: [{ from: 'b', to: 'c' }, { from: 'a', to: 'b' }] })).toEqual([
      ['move-remote', 'b', 'c'], ['move-remote', 'a', 'b'],
    ]);
    expect(order({ local: before.local, remote: after.remote })).toEqual([['move-local', 'b', 'c'], ['move-local', 'a', 'b']]);
    // a makes way through a temporary name
    expect(order({ local: [L('a', 'i'), L('c', 'h')], remote: before.remote, renames: [{ from: 'a', to: 't' }, { from: 'b', to: 'a' }, { from: 't', to: 'c' }] })).toEqual([
      ['move-remote', 'a', 'c'], ['move-remote', 'b', 'a'],
    ]);
  });
  test('two files that swapped names on the server are downloaded, not moved', () => {
    const input = { local: [L('a', 'h'), L('b', 'i')], remote: [R('a', 'f', '2'), R('b', 'e', '1')], records: [...known, rec('b', 'i', 'f', '2')] };
    expect(kinds(input)).toEqual(['download', 'download']);
  });
});

describe('names that cannot exist side by side', () => {
  test('names differing only in case are held where the disk cannot tell them apart', () => {
    const input = {
      local: [L('Note.md', 'h')],
      remote: [R('Note.md', 'e', '1'), R('note.md', 'f', '2')],
      records: [rec('Note.md', 'h', 'e', '1')],
    };
    expect(plan({ ...input, caseInsensitive: true })).toEqual({
      actions: [],
      notices: [{ key: 'Note.md', about: 'case-clash' }, { key: 'note.md', about: 'case-clash' }],
    });
    expect(kinds({ ...input, caseInsensitive: false })).toEqual(['download']);
  });
  test('a file and a folder with the same name are held', () => {
    expect(plan({ local: [L('a', 'h')], remote: [R('a/b.md', 'e', '1')] })).toEqual({
      actions: [],
      notices: [{ key: 'a', about: 'file-folder-clash' }, { key: 'a/b.md', about: 'file-folder-clash' }],
    });
  });
  test('when one of the two is on its way out, it goes first and the other waits', () => {
    expect(plan({ local: [L('a/b.md', 'h')], remote: [R('a', 'f', '2')], records: [rec('a/b.md', 'h', 'e', '1')] })).toEqual({
      actions: [{ do: 'delete-local', key: 'a/b.md', expectHash: 'h' }],
      notices: [],
      deferred: true,
    });
  });
  test('a rename that only changes case is an ordinary move', () => {
    const input = { local: [L('note.md', 'h')], remote: [R('Note.md', 'e', '1')], records: [rec('Note.md', 'h', 'e', '1')], caseInsensitive: true };
    expect(kinds({ ...input, renames: [{ from: 'Note.md', to: 'note.md' }] })).toEqual(['move-remote']);
  });
  test('a move into a held name is held whole', () => {
    const input = {
      local: [L('B', 'h2')], remote: [R('a', 'e', '1'), R('b', 'f', '2')], records: [rec('a', 'h', 'e', '1')],
      renames: [{ from: 'a', to: 'B' }], caseInsensitive: true,
    };
    expect(plan(input).actions).toEqual([]);
  });
});

test('deletes come last', () => {
  expect(kinds({ local: [L('n', 'h')], remote: [R('a', 'e', '1')], records: [rec('a', 'h', 'e', '1')] })).toEqual(['upload', 'delete-remote']);
});
