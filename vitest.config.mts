import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/core/**/*.test.ts', 'src/**/*.test.ts'],
    environment: 'node',
    // Makes the test media in tests/fixtures before the run (a fresh checkout has none), and fails
    // the run when a test leaves a cutroom-* folder in the system temp folder (docs/TESTS.md).
    globalSetup: ['tests/core/global-setup.ts'],
    // Property tests and ffmpeg passes take about 1 s alone; on a busy computer (files run in
    // parallel) some went past the 5 s default. The tests check results, not speed.
    testTimeout: 20_000,
  },
});
