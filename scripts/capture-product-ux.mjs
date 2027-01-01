/** Single-preview, single-browser concurrent product gallery capture; never native platform acceptance. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { runConfigurationCapture } from './capture-configuration.mjs';
import { runRuleResultsCapture } from './capture-library-rule-results.mjs';
import { runFlowsCapture } from './capture-flows.mjs';
import { runMemoryCapture } from './capture-memory.mjs';
import {
  ACCEPTANCE, ACCEPTANCE_NOTE, isMainModule, localeOut, parseCaptureArgs,
  readOption, resolveCaptureLocales, startPreview, fixDensity,
} from './capture-ready.mjs';
import { runSyncCapture } from './capture-sync.mjs';
import { runUiAreaCapture, uiAreaNames } from './capture-ui.mjs';
import { runWorkbenchCapture } from './capture-workbench.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const areaRunners = [
  ...uiAreaNames.map((id) => ({
    id,
    manifest: `capture-ui-${id}-manifest.json`,
    run: (ctx) => runUiAreaCapture({ area: id, ...ctx }),
  })),
  { id: 'configuration', manifest: 'capture-configuration-manifest.json', run: (ctx) => runConfigurationCapture(ctx) },
  { id: 'rule-results', manifest: 'capture-rule-results-manifest.json', run: (ctx) => runRuleResultsCapture(ctx) },
  { id: 'memory', manifest: 'capture-memory-manifest.json', run: (ctx) => runMemoryCapture(ctx) },
  { id: 'sync', manifest: 'capture-sync-manifest.json', run: (ctx) => runSyncCapture(ctx) },
  { id: 'flows', manifest: 'capture-flows-manifest.json', run: (ctx) => runFlowsCapture(ctx) },
  { id: 'workbench', manifest: 'capture-workbench-manifest.json', run: (ctx) => runWorkbenchCapture(ctx) },
];

export const productAreaNames = areaRunners.map((area) => area.id);

export async function runProductUxCapture({
  out = path.resolve(process.env.CLIORA_PRODUCT_CAPTURE_OUT ?? process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/product-ui-ux')),
  buildDir = path.resolve(root, process.env.CLIORA_PRODUCT_BUILD_OUT ?? 'dist'),
  themes = ['light', 'dark'],
  density = '',
  widths = [1360],
  full = false,
  only = '',
  workbenchOnly = '',
  jobs = 3,
  locales = ['zh'],
} = {}) {
  const requested = only ? only.split(',').map((item) => item.trim()).filter(Boolean) : productAreaNames;
  const unknown = requested.filter((id) => !productAreaNames.includes(id));
  if (unknown.length) throw new Error(`--only accepts ${productAreaNames.join(',')} (unknown: ${unknown.join(',')})`);
  const selected = areaRunners.filter((area) => requested.includes(area.id));
  fs.mkdirSync(out, { recursive: true });

  const startedAt = Date.now();
  let server = null;
  let browser = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    void browser?.close().catch(() => {});
    void server?.close().catch(() => {});
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const results = [];
  const allShots = [];
  const allFailures = [];
  try {
    server = await startPreview(root, buildDir);
    browser = fixDensity(await chromium.launch(), density);
    // zh keeps the existing `<area>/` folders; another language writes `<language>/<area>/` with suffixed files.
    for (const locale of locales) {
      for (const area of selected) {
        if (stopped) break;
        const folder = path.relative(out, path.join(localeOut(out, locale), area.id)).split(path.sep).join('/');
        const areaStart = Date.now();
        const areaOnly = area.id === 'workbench' ? workbenchOnly : '';
        const manifest = await area.run({
          browser,
          url: server.url,
          out: path.join(out, folder),
          themes,
          widths,
          full,
          only: areaOnly,
          jobs,
          locale,
        });
        const elapsedSec = ((Date.now() - areaStart) / 1000).toFixed(1);
        const result = {
          scene: area.id,
          locale,
          success: manifest.success,
          imageCount: manifest.imageCount,
          failures: manifest.failures,
          durationMs: Date.now() - areaStart,
          gallery: `${folder}/index.html`,
          manifest: `${folder}/${area.manifest}`,
        };
        results.push(result);
        for (const shot of manifest.shots) allShots.push({ area: area.id, ...shot, locale: shot.locale ?? locale, file: `${folder}/${shot.file}` });
        for (const failure of manifest.failures) allFailures.push({ area: area.id, ...failure, locale: failure.locale ?? locale });
        console.log(`${area.id} [${locale}]: ${result.success ? 'passed' : 'failed'} (${result.imageCount} images, ${result.failures.length} failures, ${elapsedSec}s)`);
      }
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }

  const durationMs = Date.now() - startedAt;
  const success = !stopped && allFailures.length === 0 && results.length === selected.length * locales.length && results.every((r) => r.success);
  const rootManifest = {
    capturedAt: new Date().toISOString(),
    synthetic: true,
    acceptance: ACCEPTANCE,
    success,
    durationMs,
    jobs,
    matrix: { themes, widths, full, locales, density: density || 'auto' },
    imageCount: allShots.length,
    results,
    shots: allShots,
    failures: allFailures,
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(rootManifest, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'README.md'), `# Product UI/UX captures\n\n${ACCEPTANCE_NOTE}\n\nTotal: ${allShots.length} images, ${allFailures.length} failures, ${(durationMs / 1000).toFixed(1)}s (single preview + single browser, concurrency ${jobs}).\n\n${results.map((r) => `- [${r.scene}${r.locale === 'zh' ? '' : ` (${r.locale})`}](${r.gallery}): ${r.success ? 'passed' : 'failed'} (${r.imageCount} images, ${(r.durationMs / 1000).toFixed(1)}s)`).join('\n')}\n`);
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Product UI/UX captures</title><style>body{max-width:860px;margin:40px auto;padding:0 24px;font:15px/1.6 system-ui;background:#111316;color:#eceef2}a{color:#7dd3fc}li{margin:10px 0}p{color:#9da5b4}</style><h1>Product UI/UX captures</h1><p>${ACCEPTANCE_NOTE}</p><p>共 ${allShots.length} 张截图 · ${allFailures.length} 项失败 · 耗时 ${(durationMs / 1000).toFixed(1)}s（单预览 + 单浏览器，页面并发 ${jobs}）· <a href="manifest.json">manifest.json</a></p><ul>${results.map((r) => `<li><a href="${r.gallery}">${r.scene}${r.locale === 'zh' ? '' : ` (${r.locale})`}</a> — ${r.success ? 'passed' : 'failed'} (${r.imageCount} images, ${(r.durationMs / 1000).toFixed(1)}s) · <a href="${r.manifest}">manifest</a></li>`).join('')}</ul></html>`);
  return rootManifest;
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const parsed = parseCaptureArgs(argv);
  if (parsed.list) {
    console.log(productAreaNames.join('\n'));
    process.exit(0);
  }
  const workbenchOnly = readOption(argv, '--workbench-only', '');
  const manifest = await runProductUxCapture({
    themes: parsed.themes,
    widths: parsed.widths,
    full: parsed.full,
    only: parsed.only,
    workbenchOnly,
    jobs: parsed.jobs,
    locales: resolveCaptureLocales(argv),
  });
  if (!manifest.success) process.exitCode = 1;
}
