// Example config. Merge into yours if you already have one.
import { defineConfig } from '@playwright/test';

// Set once in the main process; workers inherit it, so the spec, the fixture
// and the report folders all agree on the run id.
process.env.MONITOR_RUN_ID ??= new Date().toISOString().replace(/[:.]/g, '-');
const RUN_ID = process.env.MONITOR_RUN_ID;
const OUT = process.env.MONITOR_OUT_DIR ?? '.';

const sandbox = process.env.MONITOR_CHROMIUM_SANDBOX === '1';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0, // each retry would add another row to metrics/runs.jsonl
  timeout: 150_000,
  expect: { timeout: 10_000 },
  outputDir: `${OUT}/${RUN_ID}/test-results`,
  reporter: [
    ['list'],
    ['html', { outputFolder: `${OUT}/${RUN_ID}/html`, open: 'never' }],
    ['json', { outputFile: `${OUT}/${RUN_ID}/results.json` }],
  ],
  use: {
    // The agent passes the check's target as MONITOR_BASE_URL.
    baseURL: process.env.MONITOR_BASE_URL ?? 'https://demo.playwright.dev',
    actionTimeout: 30_000,
    navigationTimeout: 45_000,
    // Replayable evidence for failed runs: open with `npx playwright show-trace`.
    trace: 'retain-on-failure',
    video: process.env.MONITOR_VIDEO === 'off' ? 'off' : 'retain-on-failure',
    screenshot: 'off', // the fixture already captures full-page screenshots
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        // The agent turns Chromium's sandbox on where it works (MONITOR_CHROMIUM_SANDBOX=1), so a page that breaks out of the
        // renderer is still held in it. Optional: use an installed Chrome instead of Playwright's bundled Chromium.
        launchOptions: {
          chromiumSandbox: sandbox,
          ...(process.env.MONITOR_CHROME_PATH
            ? { executablePath: process.env.MONITOR_CHROME_PATH, args: sandbox ? [] : ['--no-sandbox'] }
            : {}),
        },
      },
    },
  ],
});
