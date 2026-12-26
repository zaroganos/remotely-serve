import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { brokenPromises, differsFromEditor, oneEditor, runHistory, stepArbitrary } from './history.ts';

const RUNS = Number(process.env['SIM_RUNS'] ?? 2000);
const HOUR = 3_600_000;
const history = fc.array(stepArbitrary, { maxLength: 40, size: 'max' });

test(`no typed word is lost, and all devices end up identical (${RUNS} random histories)`, async () => {
  await fc.assert(
    fc.asyncProperty(history, fc.boolean(), async (steps, movesChangeEtag) => {
      expect(brokenPromises(await runHistory(steps, { movesChangeEtag }))).toEqual([]);
    }),
    { numRuns: RUNS },
  );
}, HOUR);

test(`when only one person edits, everyone gets exactly their files (${RUNS} random histories)`, async () => {
  await fc.assert(
    fc.asyncProperty(history, fc.boolean(), async (steps, movesChangeEtag) => {
      expect(differsFromEditor(await runHistory(oneEditor(steps), { movesChangeEtag, anchor: true }))).toEqual([]);
    }),
    { numRuns: RUNS },
  );
}, HOUR);
