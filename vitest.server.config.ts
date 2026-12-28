import { defineConfig } from 'vitest/config';

/** Tests against a real Nextcloud. See tests/server/harness.ts. One file at a time, to go easy on the server. */
export default defineConfig({
  test: { include: ['tests/server/**/*.test.ts'], passWithNoTests: true, fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 },
});
