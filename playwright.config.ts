import os from 'node:os';
import { defineConfig, devices } from '@playwright/test';

// Vite binds port 0 atomically. Playwright takes the actual URL from its ready
// line before launching workers, including when several suites start together.
const configuredPort = process.env.PLAYWRIGHT_PORT;
const port = configuredPort === undefined ? 0 : Number(configuredPort);
if (configuredPort !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
  throw new Error('PLAYWRIGHT_PORT must be an integer from 0 to 65535');
}

// Only true SwiftShader WebGL tests (workbench-webgl.spec.ts and workbench-terminal-webgl.spec.ts)
// need Chromium's software GPU on 1 worker (terminal-gpu). All DOM-rendered terminal tests in
// workbench-terminal.spec.ts reuse sharedPage and run in parallel.
const webglSuites = /workbench-(?:terminal-)?webgl\.spec\.ts$/;
const terminalSuite = /workbench-terminal\.spec\.ts$/;
const softwareGpu = { launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } };
const terminalWorkers = Number(process.env.PLAYWRIGHT_TERMINAL_WORKERS ?? '3');
if (!Number.isInteger(terminalWorkers) || terminalWorkers < 1) throw new Error('PLAYWRIGHT_TERMINAL_WORKERS must be a positive integer');

export default defineConfig({
  testDir: './tests/ui',
  fullyParallel: true,
  // The hosted runners take three to four times as long as a desktop for the same layout sweeps, some of which
  // came within a second of the default 30s. Only the time to finish grows there; every assertion is the same.
  timeout: process.env.CI ? 60_000 : 30_000,
  expect: { timeout: process.env.CI ? 10_000 : 5_000 },
  projects: [
    { name: 'terminal-gpu', testMatch: webglSuites, use: softwareGpu, workers: 1 },
    { name: 'terminal', testMatch: terminalSuite, workers: terminalWorkers },
    { name: 'ui', testIgnore: /workbench-(?:terminal|webgl|terminal-webgl)\.spec\.ts$/ },
  ],
  // ADR-7: workers track the machine's logical CPUs (8 here) instead of a hardcoded number.
  // The recorded environment-class failures (net::ERR_NO_BUFFER_SPACE on page.goto) also
  // appeared with 2 workers, so lowering the count is not the fix; bounded retries for that
  // failure class live in scripts/test-ui.mjs and the specs' load helper.
  workers: Number(process.env.PLAYWRIGHT_WORKERS ?? String(Math.min(8, os.availableParallelism()))),
  // Existing specs assert Chinese copy; pin the locale so language auto-detection stays deterministic.
  use: { reducedMotion: 'reduce', locale: 'zh-CN', ...devices['Desktop Chrome'] },
  webServer: { command: `node node_modules/vite/bin/vite.js preview --mode test --host 127.0.0.1 --port ${port} --strictPort`,
    wait: { stdout: /Local:\s*(?<PLAYWRIGHT_TEST_BASE_URL>http:\/\/127\.0\.0\.1:\d+)\// },
    reuseExistingServer: false, timeout: 30000 },
});
