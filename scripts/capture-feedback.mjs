/**
 * Before/after captures of the seven reported desktop screenshots with first-screen measurements.
 * Synthetic IPC in Chromium with a painted macOS frame; never native platform acceptance.
 *
 * The default 1160 width is the reported 1160x780 window; 1920 and 2560 are whole 1080p / 2K screens.
 * Point CLIORA_PRODUCT_BUILD_OUT at another build to capture it with the same data and sizes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  TICKET, FEEDBACK_NOW, feedbackChanges, feedbackHome, feedbackRecords, feedbackSteps, feedbackTools, feedbackWorkbench, installFeedbackOverrides,
} from './capture-feedback-fixtures.mjs';
import { installPromptFixtureBridge } from './capture-prompt-fixtures.mjs';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, openCli, openPage, parseCaptureArgs, planTasks,
  previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';
import { mock } from './capture-ui-mock.mjs';
import { installMacosChrome, installWorkbenchFixture } from './capture-workbench.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
/** Height of the reported window; also used for every width that is not a whole screen. */
const WINDOW_HEIGHT = 780;
const NARROWEST_INSPECTOR = 280;

/**
 * Evaluable in-page measurement, self-contained because Playwright serializes it into the page.
 * An item counts as `full` only when no scroll box or window edge cuts it; `partial` items show at
 * least 8px. Tops are window coordinates. Groups without any item on the page are left out.
 */
export function measureFirstScreen() {
  const shownBox = (node) => {
    const box = node.getBoundingClientRect();
    let { left, right, top, bottom } = box;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (parent === document.documentElement || style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const rect = parent.getBoundingClientRect();
      left = Math.max(left, rect.left); right = Math.min(right, rect.right); top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom);
    }
    left = Math.max(left, 0); right = Math.min(right, innerWidth); top = Math.max(top, 0); bottom = Math.min(bottom, innerHeight);
    const width = right - left, height = bottom - top;
    return { box, width, height, full: box.width > 0 && box.height > 0 && width >= box.width - 1 && height >= box.height - 1 };
  };
  const all = (selector) => [...document.querySelectorAll(selector)].filter((node) => node.getClientRects().length);
  const count = (nodes) => {
    const boxes = nodes.map(shownBox);
    return { total: nodes.length, full: boxes.filter((item) => item.full).length, partial: boxes.filter((item) => !item.full && item.width >= 8 && item.height >= 8).length, firstTop: Math.round(boxes[0].box.top) };
  };
  const result = { viewport: `${innerWidth}x${innerHeight}`, devicePixelRatio };
  const group = (key, selector, extra) => { const nodes = all(selector); if (nodes.length) result[key] = { ...count(nodes), ...extra?.(nodes) }; };
  group('repositories', '[data-repository-id]');
  // `ready`: the row head and every summary quota of the configuration are completely in view.
  group('configurations', '[data-profile-id]', (rows) => ({
    ready: rows.filter((row) => [row.querySelector('[data-tools-row-head]') ?? row.querySelector('button'), ...row.querySelectorAll('[data-quota-metric]')].every((node) => shownBox(node).full)).length,
    order: rows.map((row) => row.dataset.profileId),
  }));
  group('sessions', '[data-session-id]');
  const messages = all('[data-reader-root] [data-message-id]');
  if (messages.length) {
    result.conversation = {
      readerTop: Math.round(document.querySelector('[data-reader-root]').getBoundingClientRect().top),
      firstMessageTop: Math.round(messages[0].getBoundingClientRect().top),
      ...(({ full, partial }) => ({ full, partial }))(count(messages)),
    };
  }
  const stage = all('[data-acp-body] [data-item-id], .xterm-screen')[0];
  if (stage) result.stage = { left: Math.round(stage.getBoundingClientRect().left), top: Math.round(stage.getBoundingClientRect().top), width: Math.round(stage.getBoundingClientRect().width) };
  const inspector = all('[data-acp-inspector]')[0];
  if (inspector) {
    const scrollers = [inspector, ...inspector.querySelectorAll('*')].filter((node) => ['auto', 'scroll'].includes(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1);
    result.inspector = { width: Math.round(inspector.getBoundingClientRect().width), horizontalScrollers: scrollers.filter((node) => !node.closest('pre,code')).length };
  }
  group('steps', '[data-acp-steps-list] > *');
  // `collided`: rows in which two different texts overlap or run into each other without a gap.
  // `cut`: rows with text painted beyond the panel's right edge.
  const collided = (a, b) => a.node !== b.node && Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > -2 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 4;
  group('files', '[data-acp-inspector-file-row]', (rows) => {
    const texts = rows.map((row) => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const boxes = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of range.getClientRects()) if (box.width > 1) boxes.push({ node, box });
      }
      return boxes;
    });
    const edge = inspector ? inspector.getBoundingClientRect().right : innerWidth;
    // An ellipsis keeps the hidden end inside its own clip box, so only unclipped text counts as cut.
    const clipped = (node) => getComputedStyle(node.parentElement).textOverflow === 'ellipsis';
    return {
      collided: texts.filter((boxes) => boxes.some((a, index) => boxes.slice(index + 1).some((b) => !clipped(a.node) && !clipped(b.node) && collided(a, b)))).length,
      cut: texts.filter((boxes) => boxes.some(({ node, box }) => !clipped(node) && box.right > edge + 1)).length,
    };
  });
  return result;
}

const repositoriesReady = async (page, t) => {
  await openPage(page, t, '首页');
  await page.locator('[data-repository-id="repo-98"]').or(page.locator('[data-repository-id="repo-11"]')).first().waitFor({ state: 'attached' });
};
const showRepositories = (view) => async (page, { t }) => { await repositoriesReady(page, t); await page.locator(`[data-business-workspaces] [data-view="${view}"]`).waitFor(); };

/** The reported panel is 280px wide in the 1160 window; wider windows keep the product's own default. */
async function setInspectorWidth(page, width) {
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.waitFor();
  if (width !== 1160) return;
  const handle = page.locator('[data-acp-inspector-resizer]');
  const [panel, box] = await Promise.all([inspector.boundingBox(), handle.boundingBox()]);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + panel.width - NARROWEST_INSPECTOR, y, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction((expected) => Math.abs(document.querySelector('[data-acp-inspector]').getBoundingClientRect().width - expected) <= 1, NARROWEST_INSPECTOR);
}

/** `reported` is the number of the matching user screenshot. */
export const feedbackScenes = [
  {
    name: 'tools-maintenance', reported: 1, title: '工具 · CLI 更新中且桥接可更新，三个配置', state: 'running CLI update, bridge update available, exceeded and outdated quotas', kind: 'tools', data: feedbackTools,
    run: async (page, { t }) => {
      await openCli(page, 'Claude Code', t);
      await page.locator('[data-profile-id="claude"] [data-quota-metric]').nth(1).waitFor();
      const row = page.locator('[data-install-row="cli"]');
      if (!await row.isVisible()) await page.getByText(t('安装与更新'), { exact: true }).click();
      await page.locator('[data-install-row="acp"]').getByText('0.119.2').first().waitFor();
      await row.getByRole('button', { name: t.prefix('更新') }).click();
      await page.getByRole('dialog').getByRole('button', { name: t.prefix('更新') }).click();
      await page.locator('[data-maintenance-inline]').waitFor();
    },
  },
  {
    name: 'inspector-steps', reported: 2, title: '检查器 · 步骤与失败的长命令', state: '8 steps, last one failed with exit code 1', kind: 'chat', data: feedbackSteps,
    run: async (page, { width }) => {
      await page.locator('[data-acp-body="acp1"] [data-acp-process-inspect]').last().click();
      await page.locator('[data-acp-steps-list] > *').nth(7).waitFor();
      await setInspectorWidth(page, width);
    },
  },
  {
    name: 'inspector-changes', reported: 3, title: '检查器 · 12 个长路径改动文件', state: '12 session files outside the session directory, 3 in the worktree', kind: 'chat', data: feedbackChanges,
    run: async (page, { width }) => {
      await page.locator('[data-tool="inspector"]').click();
      await page.locator('[data-acp-inspector-file-row]').nth(11).waitFor();
      await setInspectorWidth(page, width);
    },
  },
  { name: 'home-repositories-grid', reported: 4, title: '首页 · 99 个仓库（网格）', state: '99 repositories, grid', kind: 'home', data: feedbackHome, storage: { 'cliora:workspace-view-mode': 'grid', 'cliora:workspace-tool': 'claude_code' }, run: showRepositories('grid') },
  { name: 'home-repositories-list', reported: 5, title: '首页 · 99 个仓库（列表）', state: '99 repositories, list', kind: 'home', data: feedbackHome, storage: { 'cliora:workspace-view-mode': 'list', 'cliora:workspace-tool': 'claude_code' }, run: showRepositories('list') },
  {
    name: 'home-repositories-list-scrolled', reported: 5, title: '首页 · 99 个仓库（列表，滚动到业务项目）', state: '99 repositories, list, page scrolled to the project as in the screenshot', kind: 'home', data: feedbackHome, storage: { 'cliora:workspace-view-mode': 'list', 'cliora:workspace-tool': 'claude_code' },
    run: async (page, options) => {
      await showRepositories('list')(page, options);
      await page.locator('[data-business-workspaces]').evaluate((node) => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
    },
  },
  {
    name: 'records-search', reported: 6, title: '记录 · 命中 3 条且 CLI 未确认安装', state: '3 of 644 sessions, resume blocked', kind: 'records', data: feedbackRecords,
    run: async (page, { t }) => {
      await openPage(page, t, '记录', { exact: false });
      const rows = page.getByLabel(t('会话列表')).locator('button[data-session-id]');
      await rows.nth(3).waitFor();
      await page.getByRole('textbox', { name: t('搜索会话') }).or(page.getByRole('searchbox')).first().fill(TICKET);
      await page.waitForFunction(() => document.querySelectorAll('button[data-session-id]').length === 3);
      await rows.first().click();
      await page.locator('[data-reader-root] [data-message-id]').first().waitFor();
      await page.getByText('CLI 未确认安装', { exact: false }).first().waitFor();
    },
  },
  { name: 'workbench-sessions', reported: 7, title: '工作台 · 五个项目八个会话', state: '8 sessions in 5 projects, 3 archived, terminal selected', kind: 'workbench', data: () => feedbackWorkbench(false), run: waitWorkbench },
  { name: 'workbench-sessions-mixed', reported: 7, title: '工作台 · 六个项目十二个会话，状态各异', state: '12 sessions in 6 projects: approval, working, idle, failed, ended', kind: 'workbench', data: () => feedbackWorkbench(true), run: waitWorkbench },
];

/** Every title has been read from its terminal and the three working sessions say so; up to 760px the list is only in a drawer. */
async function waitWorkbench(page, { width, t }) {
  await page.locator('.xterm-screen:visible').first().waitFor();
  if (width > 760) for (const [id, text] of [['t1', '优化拖拽排序动画效果'], ['t2', '整理 Claude 笔记'], ['t3', '整理 Claude 笔记索引'], ...['c3', 't2', 't3'].map((session) => [session, t.contains('正在输出')])]) {
    await page.locator(`[data-session-id="${id}"]`).filter({ hasText: text }).first().waitFor({ state: 'attached' });
  }
  await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows')].some((rows) => rows.textContent.includes('Ask Codex')));
}

export async function prepare(page, scene, { theme, language, url }) {
  await page.clock.setFixedTime(new Date(FEEDBACK_NOW));
  const data = scene.data();
  const storage = { ...scene.storage };
  if (scene.kind === 'chat' || scene.kind === 'workbench') {
    await installWorkbenchFixture(page, { theme, acpMode: 'conversation', locale: browserLocale(language) });
    if (scene.kind === 'workbench') Object.assign(storage, {
      'cliora:workbench-selected': data.selected, 'cliora:workbench-selected:local': data.selected,
      'cliora:workbench-archived-sessions': JSON.stringify(data.archived), 'cliora:workbench-rail-width': '288', 'cliora:workbench-rail-arrange': JSON.stringify({ pinned: [], order: data.order }),
    });
  } else await page.addInitScript(mock, theme);
  await page.addInitScript(installFeedbackOverrides, { kind: scene.kind, data, storage, language });
  await page.addInitScript(installPromptFixtureBridge);
  await installMacosChrome(page);
  await page.goto(url);
}

const METRIC_COLUMNS = [
  ['仓库 完整/露出', (m) => m.repositories && `${m.repositories.full}/${m.repositories.partial}`],
  ['配置 可读/总数', (m) => m.configurations && `${m.configurations.ready}/${m.configurations.total}`],
  ['会话 完整/露出', (m) => m.sessions && `${m.sessions.full}/${m.sessions.partial}`],
  ['对话起始 y', (m) => m.conversation?.firstMessageTop ?? m.stage?.top],
  ['检查器宽', (m) => m.inspector?.width],
  ['步骤 完整/露出', (m) => m.steps && `${m.steps.full}/${m.steps.partial}`],
  ['文件 完整/相连/越界', (m) => m.files && `${m.files.full}/${m.files.collided}/${m.files.cut}`],
];

export async function runFeedbackCapture({ browser, url, out, themes = ['light'], widths = [1160, 1920, 2560], only = '', jobs = 3, locale = 'zh', allowOverflow = false, invocation = 'node scripts/capture-feedback.mjs', source = null }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  fs.mkdirSync(out, { recursive: true });
  const manifestName = 'capture-feedback-manifest.json';
  const prune = previousCaptureCleanup(out, manifestName);
  const tasks = planTasks(feedbackScenes, { themes, widths, full: true, only });
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, title: scene.title, reported: scene.reported, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({
        viewport: captureViewport(width, WINDOW_HEIGHT), deviceScaleFactor: 1, locale: browserLocale(language), timezoneId: 'Asia/Shanghai', colorScheme: theme, reducedMotion: 'reduce',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await prepare(page, scene, { theme, language, url });
      await page.getByText(t('正在读取本机设置')).waitFor({ state: 'hidden' }).catch(() => {});
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      if (scene.kind === 'chat' || scene.kind === 'workbench') await openPage(page, t, '工作台');
      await scene.run(page, { theme, width, t });
      await page.mouse.move(0, 0);
      await settleCapture(page);
      shot.metrics = await page.evaluate(measureFirstScreen);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      if (shot.overflow) shot.over = over;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow && !allowOverflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n').slice(0, 3).join(' | ');
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  const manifest = writeGallery(out, {
    title: '反馈截图对应场景', manifestName, invocation, shots, failures, prune, locale: language,
    description: '7 张反馈截图的同数据场景与首屏度量。1160 宽为反馈窗口 1160x780，1920、2560 为 1080p 与 2K 整屏。',
    extra: { source, allowOverflow },
  });
  const rows = manifest.shots.map((shot) => `| ${shot.reported} | ${shot.name} | ${shot.theme} | ${shot.metrics.viewport} | ${METRIC_COLUMNS.map(([, read]) => read(shot.metrics) ?? '—').join(' | ')} | ${shot.over?.length ?? 0} |`);
  fs.appendFileSync(path.join(out, 'README.md'), `\n## 首屏度量\n\n“完整”指未被窗口或滚动区裁切；“可读”指配置标题行和全部摘要额度完整可见；对话起始 y 为首条消息（工作台为终端或首条消息）的窗口纵坐标。逐项数据在清单的 \`metrics\`。\n\n| 截图 | 场景 | 主题 | 视口 | ${METRIC_COLUMNS.map(([label]) => label).join(' | ')} | 溢出项 |\n| ${Array(METRIC_COLUMNS.length + 5).fill('---').join(' | ')} |\n${rows.join('\n')}\n`);
  return manifest;
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const parsed = parseCaptureArgs(argv, { theme: 'light', widths: [1160, 1920, 2560] });
  if (parsed.list) { console.log(feedbackScenes.map((scene) => scene.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/feedback-scenes'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    for (const locale of resolveCaptureLocales(argv)) {
      const manifest = await runFeedbackCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, allowOverflow: argv.includes('--allow-overflow'), source: process.env.CLIORA_CAPTURE_SOURCE ?? null, invocation: ['node', 'scripts/capture-feedback.mjs', ...argv].join(' ') });
      console.log(JSON.stringify({ out: localeOut(out, locale), locale, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
