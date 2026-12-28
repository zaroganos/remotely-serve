import { describe, expect, test } from 'vitest';
import type { RemoteEntry } from '../../src/core/types.ts';
import { applyBrakes, deleteLimit, serverReplaced, type Answer, type BrakeInput } from '../../src/plan/brakes.ts';
import { makePlan } from '../../src/plan/plan.ts';
import { L, R, rec } from './builders.ts';

const names = (n: number, prefix = 'f'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, '0')}`);
const run = (input: Partial<BrakeInput>, answers: Answer[] = []) => {
  const full: BrakeInput = { local: [], remote: [], records: [], undecided: [], ...input };
  const { undecided: _, ...result } = applyBrakes(makePlan({ ...full, remote: full.remote ?? [], renames: [], caseInsensitive: false }), full, answers);
  return result;
};
const recorded = (keys: string[]) => keys.map((k) => rec(k, 'h', `e-${k}`, `id-${k}`));
const here = (keys: string[]) => keys.map((k) => L(k, 'h'));
const there = (keys: string[]): RemoteEntry[] => keys.map((k) => R(k, `e-${k}`, `id-${k}`));

test.each([[0, 3], [40, 3], [100, 5], [400, 20], [7000, 20]])('of %i files, up to %i deletes pass', (n, limit) => {
  expect(deleteLimit(n)).toBe(limit);
});

describe('large deletes', () => {
  const all = names(100);
  const gone = all.slice(0, 6);
  const left = all.slice(6);

  test('five of a hundred go through', () => {
    const result = run({ local: here(all.slice(5)), remote: there(all), records: recorded(all) });
    expect(result.actions).toHaveLength(5);
    expect(result.questions).toEqual([]);
  });
  test('six deleted here are held, and asked about', () => {
    expect(run({ local: here(left), remote: there(all), records: recorded(all) })).toEqual({
      actions: [],
      questions: [{ ask: 'large-delete', side: 'remote', keys: gone }],
    });
  });
  test('six deleted there are held, and asked about', () => {
    expect(run({ local: here(all), remote: there(left), records: recorded(all) })).toEqual({
      actions: [],
      questions: [{ ask: 'large-delete', side: 'local', keys: gone }],
    });
  });
  test('each side is counted on its own', () => {
    const result = run({ local: here(all.slice(4)), remote: there([...all.slice(0, 96)]), records: recorded(all) });
    expect(result.actions).toHaveLength(8);
    expect(result.questions).toEqual([]);
  });
  test('an ordinary edit still syncs while deletes are held', () => {
    const local = here(left).map((f, i) => (i === 0 ? { ...f, hash: 'new' } : f));
    const result = run({ local, remote: there(all), records: recorded(all) });
    expect(result.actions).toEqual([{ do: 'upload', key: left[0], ifMatch: `e-${left[0]}` }]);
    expect(result.questions).toHaveLength(1);
  });
  test('"delete" lets them go', () => {
    const result = run({ local: here(left), remote: there(all), records: recorded(all) }, [{ to: 'large-delete', choice: 'delete', keys: gone }]);
    expect(result.actions.map((a) => a.do)).toEqual(gone.map(() => 'delete-remote'));
    expect(result.questions).toEqual([]);
  });
  test('"bring back" restores them on the side they went missing from', () => {
    const answer: Answer = { to: 'large-delete', choice: 'bring-back', keys: gone };
    expect(run({ local: here(left), remote: there(all), records: recorded(all) }, [answer]).actions).toEqual(gone.map((key) => ({ do: 'download', key, expectHash: null, bringBack: true })));
    expect(run({ local: here(all), remote: there(left), records: recorded(all) }, [answer]).actions).toEqual(gone.map((key) => ({ do: 'upload', key, ifMatch: null })));
  });
  test('more files deleted after the answer was given are asked about again', () => {
    const result = run({ local: here(all.slice(12)), remote: there(all), records: recorded(all) }, [{ to: 'large-delete', choice: 'delete', keys: gone }]);
    expect(result.actions).toHaveLength(6);
    expect(result.questions).toEqual([{ ask: 'large-delete', side: 'remote', keys: all.slice(6, 12) }]);
  });
  test('moves are not counted as deletes', () => {
    const moved = there(all).map((f) => ({ ...f, key: `new/${f.key}` }));
    const result = run({ local: here(all), remote: moved, records: recorded(all) });
    expect(result.actions).toHaveLength(100);
    expect(result.questions).toEqual([]);
  });
});

describe('an empty or missing server folder', () => {
  const some = names(3);
  test.each([[null], [[]]])('with records (%j) stops everything', (remote) => {
    expect(run({ local: here(some), remote, records: recorded(some) })).toEqual({ actions: [], questions: [{ ask: 'server-empty' }] });
  });
  test('makes the records worthless once the person says "upload this vault"', () => {
    const records = recorded(some);
    expect(serverReplaced({ remote: null, records, restored: false }, [])).toBe(false);
    expect(serverReplaced({ remote: null, records, restored: false }, [{ to: 'server-empty', choice: 'upload-vault' }])).toBe(true);
    expect(serverReplaced({ remote: null, records: [], restored: true }, [{ to: 'server-empty', choice: 'upload-vault' }])).toBe(false);
  });
  test('that was filled again by another device makes the records worthless too', () => {
    const again = some.map((key) => R(key, `new-${key}`, `new-id-${key}`));
    expect(serverReplaced({ remote: again, records: recorded(some), restored: false }, [])).toBe(true);
    expect(serverReplaced({ remote: there(some), records: recorded(some), restored: true }, [])).toBe(true);
    expect(serverReplaced({ remote: [...again, ...there(some.slice(0, 1))], records: recorded(some), restored: false }, [])).toBe(false);
  });
  test('without records it is a new setup, and everything uploads', () => {
    expect(run({ local: here(some), remote: null })).toEqual({ actions: some.map((key) => ({ do: 'upload', key, ifMatch: null })), questions: [] });
  });
});

describe('files only on this device, with no record of a sync', () => {
  const input = { local: here(['both', 'mine']), remote: there(['both', 'theirs']) };

  test('are held and asked about, while the rest syncs', () => {
    expect(run(input)).toEqual({
      actions: [{ do: 'reconcile', key: 'both' }, { do: 'download', key: 'theirs', expectHash: null }],
      questions: [{ ask: 'only-here', keys: ['mine'] }],
    });
  });
  test('are still asked about later, when the other files have records', () => {
    const later = { local: here(['both', 'mine', 'new']), remote: there(['both']), records: recorded(['both']), undecided: ['mine'] };
    expect(run(later)).toEqual({ actions: [{ do: 'upload', key: 'new', ifMatch: null }], questions: [{ ask: 'only-here', keys: ['mine'] }] });
  });
  test('"upload" and "trash" do what they say, file by file', () => {
    const answers: Answer[] = [{ to: 'only-here', choice: 'upload', keys: ['a'] }, { to: 'only-here', choice: 'trash', keys: ['b'] }];
    const result = run({ local: here(['a', 'b', 'c']), remote: there(['x']), records: recorded(['x']), undecided: ['a', 'b', 'c'] }, answers);
    expect(result.actions).toContainEqual({ do: 'upload', key: 'a', ifMatch: null });
    expect(result.actions).toContainEqual({ do: 'delete-local', key: 'b', expectHash: 'h' });
    expect(result.questions).toContainEqual({ ask: 'only-here', keys: ['c'] });
  });
});
