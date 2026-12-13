/** Build (unless --skip-build) and run the unified single-browser concurrent UI capture engine. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { productAreaNames, runProductUxCapture } from './capture-product-ux.mjs';
import { parseCaptureArgs, readOption, resolveCaptureLocales } from './capture-ready.mjs';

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

/**
 * The competitive gap matrix (docs/sakullla-workflow/2026-12-12-ui-ux-chat-acp-competitive-gap/01-exploration.md §4)
 * mapped to the gallery: what this round closed and the scenes that show it, and what it left out and why.
 */
const gapMatrix = {
  closed: [
    { id: 'G1', gap: '详细过程 / Ctrl+O', scenes: ['workbench-acp-detail'] },
    { id: 'G2', gap: 'Diff 按 Hunk「保留」', scenes: ['workbench-acp-review-comments'] },
    { id: 'G3', gap: 'Diff 行级批注汇总填入草稿', scenes: ['workbench-acp-review-comments'] },
    { id: 'G4', gap: '建议下一句（Tab 采纳，不发送）', scenes: ['workbench-acp-suggestions'] },
    { id: 'G8', gap: '回到此处：代码、对话或两者', scenes: ['workbench-acp-rewind'] },
    { id: 'G9', gap: '对话大纲与会话书签', scenes: ['workbench-acp-outline', 'workbench-acp-outline-bookmarks'] },
  ],
  notThisRound: [
    { id: 'G5', gap: '未读完成与「需要你」状态', reason: '核实后已具备：会话轨有未读点与「需要你」分组（SessionRail.tsx、sessionTaskState.ts），不再列为缺失。' },
    { id: 'G6', gap: '会话轨按状态过滤', reason: '核实后已基本具备：「需要你」分组与类型筛选、搜索已覆盖主要场景。' },
    { id: 'G7', gap: '排队与 Steer 语义', reason: '「立即发送 = 停止并发送」已覆盖（src-tauri/src/acp/queue.rs）；插入式 steer 取决于 agent 协议，本轮不做。' },
    { id: 'G10', gap: '工作树生命周期', reason: '核实后已具备：工作树清理按 ledger 执行（git_worktree.rs、commands.rs），审阅走 Twiglane。' },
    { id: 'G11', gap: '通知时机与提示音', reason: '核实后已具备：完成通知支持提示音与勿扰（attention.rs）。' },
    { id: 'G12', gap: '音频/文档附件', reason: '使用面窄，本轮不做。' },
    { id: 'G13', gap: '多 agent Team / 广播', reason: '架构成本高，本轮不做。' },
    { id: 'G14', gap: '远程控制 / WebUI', reason: '后端为主、用户影响低，本轮不做。' },
    { id: 'G15', gap: '持久化时间线 / 全文检索', reason: '沿用 11-08 R12 的排除。' },
  ],
};

/** Append the gap matrix and the wide-only scenes to the gallery README, linking each scene's actual shots. */
function appendGapMatrix(out, manifest) {
  const shotsOf = (scene) => manifest.shots.filter((shot) => (shot.scenario ?? shot.name) === scene);
  const link = (scene) => {
    const shots = shotsOf(scene);
    if (!shots.length) return `\`${scene}\`（本次未截图）`;
    return `\`${scene}\`：${shots.map((shot) => `[${shot.theme} ${shot.width}${shot.locale && shot.locale !== 'zh' ? ` ${shot.locale}` : ''}](${shot.file})`).join(' · ')}`;
  };
  // Language coverage: images per area and language, so a reader sees which areas have an English pass.
  const locales = manifest.matrix.locales ?? ['zh'];
  const areas = [...new Set(manifest.results.map((result) => result.scene))];
  const cell = (area, locale) => {
    const result = manifest.results.find((item) => item.scene === area && item.locale === locale);
    if (!result) return '—';
    return `[${result.imageCount} 张${result.failures.length ? `，${result.failures.length} 项失败` : ''}](${result.gallery})`;
  };
  const coverage = `\n## 语言覆盖\n\n本次按 ${locales.join('、')} 截图（宽度 ${manifest.matrix.widths.join('、')}，主题 ${manifest.matrix.themes.join('、')}）。中文图片在 \`<区域>/\`，英文图片在 \`en/<区域>/\`，文件名带 \`-en\` 后缀；manifest.json 的每张截图都带 \`locale\` 字段。\n\n| 区域 | ${locales.join(' | ')} |\n| --- | ${locales.map(() => '---').join(' | ')} |\n${areas.map((area) => `| ${area} | ${locales.map((locale) => cell(area, locale)).join(' | ')} |`).join('\n')}\n`;
  const closed = gapMatrix.closed.map((item) => `| ${item.id} | ${item.gap} | ${item.scenes.map(link).join('<br>')} |`).join('\n');
  const left = gapMatrix.notThisRound.map((item) => `| ${item.id} | ${item.gap} | ${item.reason} |`).join('\n');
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
  fs.appendFileSync(path.join(out, 'README.md'), `${coverage}\n## 差距矩阵对照\n\n来源：\`docs/sakullla-workflow/2026-12-12-ui-ux-chat-acp-competitive-gap/01-exploration.md\` §4。\n\n### 本轮补齐\n\n| ID | 差距 | 截图场景 |\n| --- | --- | --- |\n${closed}\n\n### 本轮不做\n\n| ID | 差距 | 依据 |\n| --- | --- | --- |\n${left}\n${wide}`);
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
});
appendGapMatrix(path.resolve(process.env.CLIORA_PRODUCT_CAPTURE_OUT ?? process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/product-ui-ux')), manifest);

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
