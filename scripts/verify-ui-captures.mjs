/** Build (unless --skip-build) and run the unified single-browser concurrent UI capture engine. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { productAreaNames, runProductUxCapture } from './capture-product-ux.mjs';
import { parseCaptureArgs, readOption, resolveCaptureDensity, resolveCaptureLocales } from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const argv = process.argv.slice(2);
const parsed = parseCaptureArgs(argv);

if (parsed.list) {
  console.log(productAreaNames.join('\n'));
  process.exit(0);
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** Append locale coverage and wide-only scenes to the gallery README. */
function appendCaptureSummary(out, manifest) {
  const locales = manifest.matrix.locales ?? ['zh'];
  const areas = [...new Set(manifest.results.map((result) => result.scene))];
  const cell = (area, locale) => {
    const result = manifest.results.find((item) => item.scene === area && item.locale === locale);
    if (!result) return '—';
    return `[${result.imageCount} 张${result.failures.length ? `，${result.failures.length} 项失败` : ''}](${result.gallery})`;
  };
  const coverage = `\n## 语言覆盖\n\n本次按 ${locales.join('、')} 截图（宽度 ${manifest.matrix.widths.join('、')}，主题 ${manifest.matrix.themes.join('、')}）。中文图片在 \`<区域>/\`，英文图片在 \`en/<区域>/\`，文件名带 \`-en\` 后缀；manifest.json 的每张截图都带 \`locale\` 字段。\n\n| 区域 | ${locales.join(' | ')} |\n| --- | ${locales.map(() => '---').join(' | ')} |\n${areas.map((area) => `| ${area} | ${locales.map((locale) => cell(area, locale)).join(' | ')} |`).join('\n')}\n`;
  const skipped = [];
  for (const result of manifest.results) {
    try {
      const area = JSON.parse(fs.readFileSync(path.join(out, result.manifest), 'utf8'));
      for (const item of area.skipped ?? []) skipped.push({ area: result.locale && result.locale !== 'zh' ? `${result.scene} (${result.locale})` : result.scene, ...item });
    } catch { /* An area that failed before writing its manifest has nothing to list. */ }
  }
  const wide = skipped.length
    ? `\n## 仅宽屏场景\n\n这些场景在较窄宽度下没有对应界面，未截图也不计为失败。\n\n| 区域 | 场景 | 未截图宽度 | 最小宽度 | 理由 |\n| --- | --- | --- | --- | --- |\n${skipped.map((item) => `| ${item.area} | ${item.name} | ${item.width} | ${item.minWidth} | ${item.reason} |`).join('\n')}\n`
    : '';
  fs.appendFileSync(path.join(out, 'README.md'), `${coverage}${wide}`);
}

const startedAt = Date.now();
if (!parsed.skipBuild) {
  console.log('> build: tsc -b && vite build');
  if (await runNode(['node_modules/typescript/bin/tsc', '-b']) !== 0 || await runNode(['node_modules/vite/bin/vite.js', 'build']) !== 0) {
    console.error('前端构建失败，未运行截图。');
    process.exit(1);
  }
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
  density: resolveCaptureDensity(argv),
});
appendCaptureSummary(path.resolve(process.env.CLIORA_PRODUCT_CAPTURE_OUT ?? process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/product-ui-ux')), manifest);

console.log(`\n截图验收结果（合成 IPC，仅浏览器界面检查，不是原生平台验收）：`);
console.log(`- 状态: ${manifest.success ? '通过' : '失败'} (${manifest.imageCount} 张，${manifest.failures.length} 项失败)`);
console.log(`- 总耗时: ${((Date.now() - startedAt) / 1000).toFixed(1)}s（单预览 + 单浏览器，并发 ${parsed.jobs}）`);
if (manifest.failures.length) {
  for (const item of manifest.failures) {
    console.error(`  FAIL [${item.area ?? ''}${item.locale && item.locale !== 'zh' ? `/${item.locale}` : ''}] ${item.name ?? ''} ${item.theme ?? ''} ${item.width ?? ''}: ${item.message ?? JSON.stringify(item.over ?? item)}`);
  }
}
if (!manifest.success) {
  if (!manifest.failures.length) console.error('  FAIL: No screenshots matched the requested filter or area run did not succeed.');
  process.exitCode = 1;
}
