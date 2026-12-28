import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { differsFromEditor, oneEditor, runHistory, stepArbitrary } from './history.ts';

// The real one finishes in any order. With this one, a history that failed fails again.
vi.mock('../../src/core/hash.ts', async () => {
  const { createHash } = await import('node:crypto');
  return { sha256: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex') };
});

const RUNS = Number(process.env['SIM_RUNS'] ?? 2000);
const HOUR = 3_600_000;
const history = fc.array(stepArbitrary, { maxLength: 40, size: 'max' });

test(`when only one person edits, everyone gets exactly their files (${RUNS} random histories)`, async () => {
  await fc.assert(
    fc.asyncProperty(history, fc.boolean(), fc.integer({ min: 1, max: 4 }), async (steps, movesChangeEtag, atOnce) => {
      expect(differsFromEditor(await runHistory(oneEditor(steps), { movesChangeEtag, atOnce, anchor: true }))).toEqual([]);
    }),
    { numRuns: RUNS },
  );
}, HOUR);
