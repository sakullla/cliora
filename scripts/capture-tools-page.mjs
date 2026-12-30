/**
 * The tools page in every tab and state, at 720, 1160, 1440 and 1920, in both themes. Synthetic IPC in Chromium,
 * never native acceptance. Usage: node scripts/capture-tools-page.mjs [--only 'tools-mcp*'] [--size 1160] [--theme light] [--locale en]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { captureViewport, findOverflow, isMainModule, openPage, captureText, parseCaptureArgs, planTasks, previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery, browserLocale, localeSuffix } from './capture-ready.mjs';
import { mock } from './capture-ui-mock.mjs';
import { installMacosChrome } from './capture-workbench.mjs';
import { installToolsFixtures, toolsData, TOOLS_NOW } from './capture-tools-fixtures.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tab = (name, empty = false) => async (page, t) => {
  const control = page.getByRole('tab', { name: t(name), exact: true });
  await control.click();
  // A lazy tab can briefly have no panel at all. Wait for the selected panel's actual result.
  const panel = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
  await panel.locator(empty ? '[data-state="empty"]' : name === '账号' ? '[data-account-id]' : '[data-document-shell] button[class*="_row_"]').first().waitFor();
};
const row = (name) => async (page) => { await page.getByRole('tabpanel').getByRole('button').filter({ has: page.getByText(name, { exact: true }) }).first().click(); };
const steps = (...run) => async (page, t) => { for (const step of run) await step(page, t); };
export const toolsScenes = [
  { name: 'tools-configs', title: '配置 · 三个配置与额度', data: {} },
  { name: 'tools-configs-hover', title: '配置 · 悬停的一行', data: {}, run: (page) => page.locator('[data-profile-id="team"]').hover() },
  { name: 'tools-configs-many', title: '16 个 CLI、14 个配置', data: { tools: 'many', configs: 'many' } },
  { name: 'tools-configs-plain', title: '配置 · 没有额度', data: { configs: 'plain' } },
  { name: 'tools-configs-changed', title: '配置 · 原生文件被外部修改', data: { file: 'changed' } },
  { name: 'tools-empty', title: '还没有配置', data: { configs: 'none', items: 'none' } },
  { name: 'tools-error', title: '配置读取失败', data: { failed: true } },
  { name: 'tools-install', title: '安装与更新', data: {}, run: (page, t) => page.getByRole('main').getByText(t('安装与更新'), { exact: true }).click() },
  { name: 'tools-accounts', title: '账号', data: {}, run: tab('账号') },
  { name: 'tools-accounts-empty', title: '没有账号', data: { items: 'none' }, run: tab('账号', true) },
  { name: 'tools-mcp', title: 'MCP · 24 个', data: {}, run: tab('MCP') },
  { name: 'tools-mcp-open', title: 'MCP · 打开一个', data: {}, run: steps(tab('MCP'), row('filesystem')) },
  { name: 'tools-mcp-empty', title: '没有 MCP', data: { items: 'none' }, run: tab('MCP', true) },
  { name: 'tools-skills', title: 'Skill · 120 个', data: {}, run: tab('Skill') },
  { name: 'tools-skills-open', title: 'Skill · 打开一个', data: {}, run: steps(tab('Skill'), row('pdf-processing')) },
  { name: 'tools-agents', title: 'Agents', data: {}, run: tab('Agents') },
  { name: 'tools-agents-open', title: 'Agents · 打开一个', data: {}, run: steps(tab('Agents'), row('reviewer')) },
  { name: 'tools-plugins', title: '插件', data: {}, run: tab('插件') },
  { name: 'tools-plugins-open', title: '插件 · 打开一个', data: {}, run: steps(tab('插件'), row('Code Review')) },
];

async function main() {
  const argv = process.argv.slice(2);
  const [locale] = resolveCaptureLocales(argv);
  const { themes, widths, only } = parseCaptureArgs(argv, { theme: 'all', size: '720,1160,1440,1920' });
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/tools-page'));
  const t = await captureText(locale);
  const prune = previousCaptureCleanup(out, 'capture-tools-manifest.json');
  const { url, close } = await startPreview(root);
  const browser = await chromium.launch();
  const shots = [], failures = [];
  try {
    await runPool(planTasks(toolsScenes, { themes, widths, full: true, only }), 3, async ({ scene, theme, width }) => {
      const file = `${scene.name}-${theme}-${width}${localeSuffix(locale)}.png`;
      const shot = { name: scene.name, title: scene.title, file, theme, width, locale, pageErrors: [], overflow: false, actionError: null };
      const context = await browser.newContext({ viewport: captureViewport(width, 780), deviceScaleFactor: 1, locale: browserLocale(locale), timezoneId: 'Asia/Shanghai', colorScheme: theme, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.on('pageerror', (error) => shot.pageErrors.push(String(error)));
      try {
        await page.clock.setFixedTime(TOOLS_NOW);
        await page.addInitScript(mock, theme);
        await page.addInitScript(installToolsFixtures, { data: toolsData(scene.data), storage: { 'cliora:language': locale } });
        await installMacosChrome(page);
        await page.goto(url);
        await openPage(page, t, '工具');
        await page.locator('[data-workspace-chrome] h2').waitFor();
        if (!scene.data.failed) await page.locator('[data-tools-board]').waitFor();
        await page.locator('[data-tool-id="claude_code"][data-state="current"], [data-workspace-chrome] h2').first().waitFor();
        await scene.run?.(page, t);
        await settleCapture(page);
        await page.waitForTimeout(400); // Deliberate: the counts below the list are read after the page is drawn.
        // What the first screen holds: the height of a row and how many are completely in view.
        shot.metrics = await page.evaluate(() => {
          const rows = [...document.querySelectorAll('[role="tabpanel"]:not([hidden]) :is([data-profile-id], button[class*="_row_"], [class*="_accountHead_"])')].map((node) => ({ node, box: node.getBoundingClientRect() })).filter(({ box }) => box.height);
          const shown = ({ node, box }) => [box.top + 3, box.bottom - 3].every((y) => node.contains(document.elementFromPoint(box.left + 40, y)));
          return { rows: rows.length, rowHeights: [...new Set(rows.map(({ box }) => Math.round(box.height)))].sort((a, b) => a - b), firstRowTop: rows.length ? Math.round(rows[0].box.top) : null, visible: rows.filter(shown).length };
        });
        const over = await page.evaluate(findOverflow, {});
        shot.overflow = over.length > 0;
        if (over.length) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
        if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
        await page.screenshot({ path: path.join(out, file) });
      } catch (error) { shot.actionError = String(error).slice(0, 300); failures.push({ type: 'scenario', name: scene.name, theme, width, message: shot.actionError }); }
      shots.push(shot);
      await context.close();
    });
  } finally { await browser.close(); await close(); }
  const manifest = writeGallery(out, { title: '工具页截图', manifestName: 'capture-tools-manifest.json', invocation: `node scripts/capture-tools-page.mjs ${argv.join(' ')}`.trim(), shots, failures, prune: only ? null : prune, locale });
  console.log(`${manifest.imageCount} images, ${failures.length} failures`);
  for (const failure of failures) console.log(JSON.stringify(failure).slice(0, 400));
  process.exitCode = failures.length ? 1 : 0;
}
if (isMainModule(import.meta.url)) await main();
