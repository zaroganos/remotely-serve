import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { FakeServer } from '../sim/fake-server.ts';
import { brokenPromises, runHistory, stepArbitrary } from '../sim/history.ts';
import { overHttp } from './histories.ts';

const RUNS = Number(process.env['HTTP_RUNS'] ?? 150);

test(`over HTTP: no typed word is lost, and all devices end up identical (${RUNS} random histories)`, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArbitrary, { maxLength: 40, size: 'max' }), fc.integer({ min: 1, max: 4 }), async (steps, atOnce) => {
      await overHttp(new FakeServer(), async (options) => {
        expect(brokenPromises(await runHistory(steps, { ...options, atOnce }))).toEqual([]);
      });
    }),
    { numRuns: RUNS },
  );
}, 3_600_000);
