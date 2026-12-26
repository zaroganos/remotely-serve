import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { brokenPromises, runHistory, stepArbitrary } from './history.ts';

const RUNS = Number(process.env['SIM_RUNS'] ?? 2000);

test(
  `no typed word is lost, and all devices end up identical (${RUNS} random histories)`,
  async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArbitrary, { maxLength: 40, size: 'max' }), async (steps) => {
        expect(brokenPromises(await runHistory(steps))).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  },
  3_600_000,
);
