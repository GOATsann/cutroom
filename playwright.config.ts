import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  // Scratch output from test runs lives here; never collect tests from it.
  testIgnore: ['**/tmp/**'],
  timeout: 180_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [['list']],
  globalSetup: './tests/e2e/global-setup.ts',
  // Fails the run when a test left anything in tests/e2e/tmp (docs/TESTS.md, "Disk").
  globalTeardown: './tests/e2e/global-teardown.ts',
  // Exports and traces of passing tests are deleted; a failure keeps its own for debugging.
  preserveOutput: 'failures-only',
  use: { trace: 'retain-on-failure' },
});
