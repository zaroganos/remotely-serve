import { test } from 'vitest';
import { describeStorage } from '../storage/contract.ts';
import { connect, newFolder, server } from './place.ts';

const real = server;
if (real) {
  describeStorage('nextcloud storage on the real server', async () => {
    const folder = newFolder();
    return { storage: connect(real, folder), other: connect(real, folder), close: async () => {} };
  });
} else test.skip('no test server', () => {});
