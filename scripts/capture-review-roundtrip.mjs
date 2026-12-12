/** Drive both real frontend implementations through synthetic IPC and scheme delivery.
 * Screenshots prove browser interaction/layout only. No native Git or system scheme claim.
 * Start Cliora Vite at 14736 and Twiglane preview:ui at 1430 before running.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { ACCEPTANCE, previousCaptureCleanup, settleCapture } from './capture-ready.mjs';
import { installReviewDesktop, REVIEW_SESSION_A, REVIEW_SESSION_B } from './capture-review-fixtures.mjs';

const argv = process.argv.slice(2);
const value = (flag, fallback) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback;
const out = path.resolve(value('--out', process.env.CLIORA_CAPTURE_OUT ?? 'docs/verification/ui-review-roundtrip'));
const clioraUrl = value('--cliora', process.env.CLIORA_PREVIEW_URL ?? 'http://127.0.0.1:14736');
const twiglaneUrl = value('--twiglane', 'http://127.0.0.1:1430');
const full = argv.includes('--full');
const themeOption = value('--theme', full ? 'all' : 'light');
if (!['all', 'light', 'dark'].includes(themeOption)) throw new Error('--theme accepts all, light or dark');
const themes = themeOption === 'all' ? ['light', 'dark'] : [themeOption];
const representative = new Set(['cliora-repository-prompt', 'twiglane-source-manager', 'cliora-returned-original-session']);
fs.mkdirSync(out, { recursive: true });
const prune = previousCaptureCleanup(out, 'manifest.json');
const report = {
  capturedAt: new Date().toISOString(),
  synthetic: true,
  acceptance: ACCEPTANCE,
  kind: 'two-frontends-synthetic-ipc-and-scheme',
  realGit: false,
  systemScheme: false,
  input: { projects: 2, repositoryMembers: 49, prompts: 124, reviewSources: 2, viewport: '1360x900' },
  shots: [],
  captures: [],
  failures: [],
  pageErrors: [],
  observations: [],
};

const browser = await chromium.launch();
const stop = () => { void browser.close().catch(() => {}); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  for (const theme of themes) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    const cliora = await context.newPage();
    const twiglane = await context.newPage();
    for (const [name, page] of [['cliora', cliora], ['twiglane', twiglane]]) {
      page.on('pageerror', (error) => {
        const entry = { type: 'pageerror', name, theme, message: error.message };
        report.failures.push(entry);
        report.pageErrors.push({ name, theme, message: error.message });
      });
    }
    try {
      await installReviewDesktop(cliora, theme);
      await twiglane.addInitScript((t) => localStorage.setItem('preview-theme', t), theme);
      await Promise.all([cliora.goto(clioraUrl), twiglane.goto(`${twiglaneUrl}/?cliora=external`)]);
      await twiglane.locator('.welcome-recent button').first().waitFor();
      const sources = twiglane.getByRole('button', { name: '选择 Cliora 审查来源', exact: true });
      const shot = async (page, name) => {
        if (name.startsWith('twiglane-')) {
          await expect(page.locator('.history-task-row[aria-pressed="true"]')).toBeVisible();
          await expect(page.locator('.task-detail .file-list .file-row').first()).toBeVisible();
          await expect(page.locator('.task-detail')).not.toHaveAttribute('aria-busy', 'true');
        }
        await settleCapture(page);
        const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
        if (overflow > 1) throw new Error(`${name}: horizontal overflow ${overflow}`);
        if (!full && !representative.has(name)) return;
        const file = `${theme}-${name}.png`;
        await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
        const bytes = fs.readFileSync(path.join(out, file));
        const shotEntry = { name, file, theme, width: 1360, horizontalOverflow: overflow, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
        report.shots.push(shotEntry);
        report.captures.push(shotEntry);
      };
      await cliora.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
      await cliora.locator(`[data-session-id="${REVIEW_SESSION_A}"]`).click();
      const stage = cliora.getByRole('region', { name: '当前会话' });
      await stage.getByRole('button', { name: '快捷输入', exact: true }).click();
      const pane = stage.getByRole('region', { name: '多行输入与提示词投递' });
      await pane.getByRole('textbox', { name: /编写多行内容/ }).fill('A 原始草稿');
      await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
      const picker = cliora.getByRole('dialog', { name: '查找提示词' });
      await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('API 回归');
      await picker.getByRole('button', { name: 'API 回归', exact: true }).click();
      await expect(picker.locator('pre')).toHaveText('API-specific-body');
      await shot(cliora, 'cliora-repository-prompt');
      await picker.getByRole('button', { name: '插入草稿', exact: true }).click();
      const sendReview = async (sessionId) => {
        await cliora.locator(`[data-session-id="${sessionId}"]`).click();
        await stage.locator('footer').getByLabel(/^Git 分支/).click();
        await cliora.getByRole('menu', { name: '在工作树中新开会话' }).getByRole('menuitem', { name: '在 Twiglane 中审查', exact: true }).click();
        const url = await cliora.evaluate(() => window.__reviewFixture.outgoing.at(-1));
        await cliora.keyboard.press('Escape');
        await twiglane.evaluate((u) => window.dispatchEvent(new CustomEvent('twiglane-preview-deep-link', { detail: [u] })), url);
        const id = new URL(url).searchParams.get('reviewId');
        await expect(sources).toHaveAttribute('data-value', id);
        await expect.poll(() => twiglane.evaluate(() => window.__clioraPreviewEvidence.receipts.length)).toBeGreaterThan(0);
        const receipt = await twiglane.evaluate(() => window.__clioraPreviewEvidence.receipts.at(-1));
        await cliora.evaluate((u) => window.__emitReviewLink(u), receipt);
        return { url, id };
      };
      const a = await sendReview(REVIEW_SESSION_A);
      await shot(twiglane, 'twiglane-source-a');
      const b = await sendReview(REVIEW_SESSION_B);
      await shot(twiglane, 'twiglane-source-b');
      const manager = twiglane.getByRole('button', { name: '管理审查来源（2）', exact: true });
      await manager.click();
      const sourceList = twiglane.getByRole('dialog', { name: '管理审查来源' });
      await sourceList.locator(`[data-review-source-id="${a.id}"] .review-source-switch`).click();
      await expect(sources).toHaveAttribute('data-value', a.id);
      await manager.click();
      await shot(twiglane, 'twiglane-source-manager');
      await manager.click();
      await twiglane.getByRole('button', { name: /返回 cliora/ }).click();
      await expect.poll(() => twiglane.evaluate(() => window.__clioraPreviewEvidence.returns.length)).toBe(1);
      const returned = await twiglane.evaluate(() => window.__clioraPreviewEvidence.returns[0]);
      await cliora.evaluate(({ returned, sessionId }) => {
        window.__reviewFixture.statuses[sessionId].uncommittedFiles = returned.uncommitted;
        window.__emitReviewLink(returned.url);
      }, { returned, sessionId: REVIEW_SESSION_A });
      await expect(cliora.locator(`[data-session-id="${REVIEW_SESSION_A}"]`)).toHaveAttribute('aria-selected', 'true');
      await stage.locator('footer').getByLabel(/^Git 分支/).click();
      await shot(cliora, 'cliora-returned-original-session');
      if (full) {
        const feedbackBatch = (feedbackId, digest) => ({
          feedbackId, reviewId: '6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8', sessionId: REVIEW_SESSION_A, resultRevision: 2,
          worktreePath: '/work/commerce/team-0/api', rangeVersion: 'range-7', commentCount: 2,
          comments: [{ path: 'src/lib/api.ts', kind: 'add', oldNo: null, newNo: 13, body: '读取失败时保留上一份结果。' }],
          state: 'prepared',
          link: `cliora://review-feedback?v=1&feedbackId=${feedbackId}&reviewId=6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8&sessionId=${REVIEW_SESSION_A}&resultRevision=2&digest=${digest}`,
        });
        const receiveFeedback = async (batch) => {
          const { link, ...preview } = batch;
          await cliora.evaluate((value) => window.__setReviewFeedback(value), preview);
          await cliora.evaluate((u) => window.__emitReviewLink(u), link);
        };
        const feedbackPanel = cliora.getByRole('region', { name: 'Twiglane 审阅意见' });
        await receiveFeedback(feedbackBatch('8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1', '082476955cbba23ba6e82c2eacfff6d59f82c347b088fdb2df0f426ee62c56fc'));
        await expect(feedbackPanel).toBeVisible();
        await shot(cliora, 'cliora-feedback-preview');
        await feedbackPanel.getByRole('button', { name: '发送到终端', exact: true }).click();
        await expect(feedbackPanel).toContainText('已写入终端一次');
        await shot(cliora, 'cliora-feedback-written');
      }
      report.observations.push({ theme, sourceA: a.id, sourceB: b.id });
    } finally {
      await context.close().catch(() => {});
    }
  }
  const success = report.failures.length === 0 && report.shots.length > 0;
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ ...report, success, imageCount: report.shots.length }, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>双端审查浏览器交互</title><p>合成 IPC / scheme；不是原生平台验收。</p>${report.shots.map((item) => `<figure><figcaption>${item.file}</figcaption><img style="max-width:100%" src="${item.file}"></figure>`).join('')}`);
  fs.writeFileSync(path.join(out, 'README.md'), `# 双端审查浏览器捕获\n\n合成 IPC 与链接投递；不是原生平台验收。共 ${report.shots.length} 张，${report.failures.length} 项失败。\n`);
  if (success) prune(report.shots.map((item) => item.file));
  console.log(JSON.stringify({ out, imageCount: report.shots.length, failures: report.failures }, null, 2));
  if (!success) process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
