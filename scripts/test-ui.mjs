import { failedTests, retryPlan } from './ui-test-report.mjs';
import { spawn } from 'node:child_process';
import { readdirSync, statSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
function newest(directory) {
  return Math.max(0, ...readdirSync(directory, { withFileTypes: true }).map(entry => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? newest(target) : statSync(target).mtimeMs;
  }));
}
async function spawnRun(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, ...env } });
    child.on('error', reject); child.on('close', resolve);
  });
}
async function run(args) {
  const code = await spawnRun(args, {});
  if (code !== 0) process.exit(Number(code ?? 1));
}
const artifact = path.join(root, 'dist/index.html');
const sharedTime = newest(path.join(root, 'src'));
const sourceTime = Math.max(sharedTime, ...['index.html', 'vite.config.ts', 'tsconfig.json', 'package-lock.json'].map(name => statSync(path.join(root, name)).mtimeMs));
if (!existsSync(artifact) || statSync(artifact).mtimeMs < sourceTime) {
  await run(['node_modules/typescript/bin/tsc', '-b']);
  await run(['node_modules/vite/bin/vite.js', 'build']);
}
const mobileRoot = path.join(root, 'mobile-app');
const mobileArtifact = path.join(mobileRoot, 'dist/index.html');
// A run against a build of its own (CLIORA_MOBILE_DIST_DIR) leaves mobile-app/dist alone.
if (!process.env.CLIORA_MOBILE_DIST_DIR && existsSync(path.join(mobileRoot, 'node_modules'))) {
  const mobileSourceTime = Math.max(
    // The mobile app imports models and icons of the desktop, and copies public/ (sw.js, manifest) into the build.
    sharedTime,
    ...['src', 'public', 'scripts'].map(name => path.join(mobileRoot, name)).filter(existsSync).map(newest),
    ...['index.html', 'vite.config.ts', 'tsconfig.json', 'package-lock.json']
      .map(name => path.join(mobileRoot, name))
      .filter(file => existsSync(file))
      .map(file => statSync(file).mtimeMs),
  );
  if (!existsSync(mobileArtifact) || statSync(mobileArtifact).mtimeMs < mobileSourceTime) {
    const mobileTsc = path.join(mobileRoot, 'node_modules/typescript/bin/tsc');
    const mobileVite = path.join(mobileRoot, 'node_modules/vite/bin/vite.js');
    const runMobile = async (args) => {
      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { cwd: mobileRoot, stdio: 'inherit', windowsHide: true, env: process.env });
        child.on('error', reject); child.on('close', resolve);
      });
      if (code !== 0) process.exit(Number(code ?? 1));
    };
    await runMobile([mobileTsc, '-b']);
    await runMobile([mobileVite, 'build']);
    // Stamps the service worker with the asset list, as `npm run build:mobile` does.
    await runMobile(['scripts/precache.mjs']);
  }
}

// ADR-7: bounded retries only for the proven environment failure class. The local
// preview under parallel load intermittently drops page requests with
// net::ERR_NO_BUFFER_SPACE (Windows + TUN proxy); those runs recorded 1-2 distinct
// failures per full pass that pass on an immediate re-run. Product failures never
// re-run, never get their assertion messages rewritten, and nothing is skipped:
// only tests whose recorded failure text matches the environment signature below
// are re-invoked at most once, and the retry count and category stay on stdout.
// The Playwright JSON report records hard timeouts as 'timedOut' and tests aborted
// by a fatal error as 'interrupted'; those are product failures too unless their
// error text carries the environment signature, so they count toward the failure
// set as well. The rerun result may replace the run exit code only when the whole
// failure set is environment-class; any product failure keeps the run red.
function reportFile(name) {
  return path.join(mkdtempSync(path.join(tmpdir(), 'cliora-test-ui-')), `${name}.json`);
}
function readReport(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const userArgs = process.argv.slice(2);
// Respect an explicit reporter choice: the environment retry needs our JSON report.
const useReporter = !userArgs.some(arg => arg.startsWith('--reporter'));
const start = performance.now();
let code;
if (!useReporter) {
  code = await spawnRun(['node_modules/@playwright/test/cli.js', 'test', ...userArgs], {});
} else {
  const first = reportFile('pass1');
  code = await spawnRun(['node_modules/@playwright/test/cli.js', 'test', ...userArgs, '--reporter=list,json'], { PLAYWRIGHT_JSON_OUTPUT_NAME: first });
  const report = code !== 0 ? readReport(first) : null;
  const plan = retryPlan(report, userArgs, root);
  if (plan) {
    const { envFailures, productFailures, retryFlags } = plan;
    console.log(`[env-retry] category=net::ERR_NO_BUFFER_SPACE count=${envFailures.length} product_failures=${productFailures} bounded_reruns=1 tests=${envFailures.map(item => item.selector).join(', ')}`);
    const second = reportFile('pass2');
    const rerun = await spawnRun(['node_modules/@playwright/test/cli.js', 'test', ...retryFlags, '--reporter=list,json', ...envFailures.map(item => item.selector)], { PLAYWRIGHT_JSON_OUTPUT_NAME: second });
    const rerunReport = readReport(second);
    const rerunRan = (rerunReport?.stats?.expected ?? 0) + (rerunReport?.stats?.unexpected ?? 0) + (rerunReport?.stats?.flaky ?? 0);
    if (rerunRan < envFailures.length) {
      console.log(`[env-retry] rerun matched ${rerunRan}/${envFailures.length} tests; keeping the original failure`);
    } else {
      const stillFailed = rerunReport ? failedTests(rerunReport, root).filter(item => item.env).length : envFailures.length;
      console.log(`[env-retry] rerun done: ${envFailures.length - stillFailed}/${envFailures.length} environment failures cleared`);
      // Product failures from pass 1 must keep the run red even if the rerun passed.
      code = productFailures > 0 ? (code ?? 1) : rerun;
    }
  }
}
console.log(`Browser suite: ${((performance.now() - start) / 1000).toFixed(2)}s (build preparation excluded)`);
process.exit(Number(code ?? 1));
