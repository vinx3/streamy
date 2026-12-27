import { defineConfig, devices } from '@playwright/test';

// The E2E run starts its own daemon (temp home, --fake-mac, no serial port, a free API port) in
// e2e/global-setup.ts. It never touches the daemon on 47800 or ~/.config/streamy.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  outputDir: 'test-results',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
});
