/** Build (unless --skip-build) and run the unified single-browser concurrent UI capture engine. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { productAreaNames, runProductUxCapture } from './capture-product-ux.mjs';
import { parseCaptureArgs, readOption } from './capture-ready.mjs';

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
});

console.log(`\n截图验收结果（合成 IPC，仅浏览器界面检查，不是原生平台验收）：`);
console.log(`- 状态: ${manifest.success ? '通过' : '失败'} (${manifest.imageCount} 张，${manifest.failures.length} 项失败)`);
console.log(`- 总耗时: ${((Date.now() - startedAt) / 1000).toFixed(1)}s（单预览 + 单浏览器，并发 ${parsed.jobs}）`);
if (manifest.failures.length) {
  for (const item of manifest.failures) {
    console.error(`  FAIL [${item.area ?? ''}] ${item.name ?? ''} ${item.theme ?? ''} ${item.width ?? ''}: ${item.message ?? JSON.stringify(item.over ?? item)}`);
  }
}
if (!manifest.success) {
  if (!manifest.failures.length) console.error('  FAIL: No screenshots matched the requested filter or area run did not succeed.');
  process.exitCode = 1;
}
