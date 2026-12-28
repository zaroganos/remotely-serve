import { expect, test } from 'vitest';
import { runPool } from '../../src/run/pool.ts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('does everything, a few at a time, starting in order', async () => {
  const started: number[] = [];
  let now = 0;
  let most = 0;
  const result = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    started.push(n);
    most = Math.max(most, ++now);
    await tick();
    now--;
    return 'go-on';
  });
  expect(result).toBe('finished');
  expect(started).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(most).toBe(3);
});

test('after a stop, starts nothing new, and waits for what is under way', async () => {
  const started: number[] = [];
  const ended: number[] = [];
  const result = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
    started.push(n);
    if (n === 1) return 'stop';
    await tick();
    ended.push(n);
    return 'go-on';
  });
  expect(result).toBe('stopped');
  expect(started).toEqual([1, 2]);
  expect(ended).toEqual([2]);
});

test('an unexpected error comes out once the others have ended', async () => {
  const ended: number[] = [];
  const work = async (n: number): Promise<'go-on'> => {
    if (n === 1) throw new Error('crash');
    await tick();
    ended.push(n);
    return 'go-on';
  };
  await expect(runPool([1, 2, 3], 2, work)).rejects.toThrow('crash');
  expect(ended).toEqual([2]);
});

test('nothing to do', async () => expect(await runPool([], 4, async () => 'stop')).toBe('finished'));
