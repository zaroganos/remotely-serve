import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import type { FakeDevice } from '../sim/fake-device.ts';
import { FakeServer } from '../sim/fake-server.ts';
import { brokenPromises, runHistory, stepArbitrary, type Step } from '../sim/history.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { connect, newFolder, server } from './place.ts';

const RUNS = Number(process.env['SERVER_RUNS'] ?? 12);
const SEED = Number(process.env['SERVER_SEED'] ?? Date.now() % 1_000_000);

/** Without faults, which would only test this side, and without restoring backups, which only an admin can do. */
const calm = (steps: Step[]): Step[] =>
  steps.flatMap((step): Step[] => {
    if ('backup' in step) return [];
    return 'sync' in step && step.sync?.kind !== 'person' ? [{ ...step, sync: null }] : [step];
  });

if (server) {
  const real = server;
  const histories = fc.sample(fc.array(stepArbitrary, { minLength: 8, maxLength: 20 }), { numRuns: RUNS, seed: SEED });
  test.concurrent.each((await histories).map((steps, i) => [i + 1, steps] as const))(`history %i of seed ${SEED}: nothing is lost, and all devices end up identical`, async (_i, steps) => {
    const folder = newFolder();
    const folders = new Map<FakeDevice, MemoryFolders>();
    const outcome = await runHistory(calm(steps), {
      atOnce: 4,
      connect: (device) => {
        if (!folders.has(device)) folders.set(device, new MemoryFolders());
        return connect(real, folder, { folders: folders.get(device) as MemoryFolders });
      },
    });
    // What is really there, read by a device that remembers nothing.
    const reader = connect(real, folder);
    const there = new FakeServer();
    for (const { key } of (await reader.list())?.entries ?? []) {
      await there.client().write(key, (await reader.read(key)).bytes, { mtime: 0, ifMatch: null });
    }
    expect(brokenPromises({ ...outcome, server: there }), JSON.stringify(steps)).toEqual([]);
  }, 300_000);
} else test.skip('no test server', () => {});
