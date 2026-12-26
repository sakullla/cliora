import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { installAcpMock, snapshot, toolItem } from './acpMock';
import { openHome } from './loadApp';
import { expect, freshPage, test } from './sharedPage';

type Options = { yolo?: boolean; remote?: boolean; live?: boolean; data?: unknown };

/** One business project of 103 repositories, five CLIs, as the page is really used. */
async function open(page: Page, { live = false, data = homeData(), ...options }: Options = {}) {
  const sessions = live ? [
    { id: 'live-0', toolId: 'claude_code', projectId: null, directory: '/Users/demouser/work/aurora/aurora-api-orders', mode: 'normal', running: true, exitCode: null, startedAt: 1 },
    { id: 'live-1', toolId: 'codex', projectId: null, directory: '/Users/demouser/work/aurora/harbor-gateway', mode: 'normal', running: true, exitCode: null, startedAt: 2 },
  ] : [];
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { ...options, data: { ...(data as object), live: sessions } });
  await page.goto('/');
  if (live) await expect(page.locator('[data-session-id="live-1"]').first()).toBeVisible();
  await openHome(page);
}
const composer = (page: Page) => page.locator('[data-home-composer]');
const launches = (page: Page) => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => /^(launch_|start_|create_|acp_(?!config_catalog_list|endpoints|custom_agents_enabled))/.test(call.command)));
const rows = (page: Page) => page.locator('[data-repository-id]');

test('the first screen of a 1280x780 window has the task field and the repositories used last, one line each', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 780 });
  await open(page, { live: true });
  await expect(rows(page).first()).toBeVisible();
  await expect(page.locator('[data-tool-row] [data-status="managedTool.ok"]').first()).toBeVisible();
  await expect(composer(page)).toBeInViewport({ ratio: 1 });
  const shown = await rows(page).evaluateAll((nodes) => {
    const bottom = document.querySelector('main.content')!.getBoundingClientRect().bottom;
    return nodes.map((node) => node.getBoundingClientRect()).filter((box) => box.bottom <= bottom).map((box) => Math.round(box.height));
  });
  expect(shown.length).toBeGreaterThanOrEqual(6);
  expect([...new Set(shown)]).toEqual([44]);
  // One primary action on the page.
  await expect(page.locator('main.content [data-variant="primary"]').filter({ visible: true })).toHaveCount(1);
});

test('nothing on the page overlaps or leaves it, from narrow to wide and at every density', async ({ page }) => {
  await open(page, { live: true, yolo: true });
  await expect(rows(page).first()).toBeVisible();
  for (const width of [720, 900, 1160, 1440, 1920, 2560]) for (const density of ['compact', 'standard', 'relaxed']) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => new Promise((resolve) => { document.documentElement.dataset.density = value; requestAnimationFrame(() => requestAnimationFrame(resolve)); }), density);
    const wrong = await page.locator('main.content').evaluate((main) => {
      const found: string[] = [];
      if (main.scrollWidth > main.clientWidth) found.push('the page scrolls sideways');
      const groups = ['.home > *', '[data-home-composer] button', '.section-heading > *', '[data-home-section="recent"] li', '[data-tool-row]', '[data-business-workspaces] button[aria-pressed]:not([data-repository-id] *)', '[data-repository-id]'];
      for (const group of groups) {
        const nodes = [...main.querySelectorAll(group)].filter((node) => node.getClientRects().length).slice(0, 40);
        const boxes = nodes.map((node) => node.getBoundingClientRect());
        boxes.forEach((a, index) => boxes.slice(index + 1).forEach((b) => {
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`${group}: ${nodes[index].textContent?.slice(0, 20)}`);
        }));
      }
      return found;
    });
    expect(wrong, `${width} ${density}`).toEqual([]);
  }
});

test('the actions of a repository appear with the pointer or the keyboard and move nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await open(page);
  const row = page.locator('[data-repository-id="repo-2"]');
  const start = row.locator('[data-row-primary]').first();
  const opacity = () => start.evaluate((node) => { let value = 1; for (let at: Element | null = node; at; at = at.parentElement) value *= Number(getComputedStyle(at).opacity); return value; });
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe(0);
  const height = (await row.boundingBox())!.height;
  await row.hover();
  await expect.poll(opacity).toBe(1);
  expect((await row.boundingBox())!.height).toBe(height);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe(0);
  // From the row before, Tab alone reaches the actions, and they are visible when it does.
  await row.getByRole('button', { name: /的更多操作$/ }).focus();
  await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  await expect.poll(opacity).toBe(1);
});

test('a task typed on the home page starts in the chosen repository with the chosen CLI', async ({ page }) => {
  await open(page);
  const box = composer(page);
  const task = box.getByRole('textbox', { name: '要做的事' });
  await box.getByRole('button', { name: '在哪里做' }).click();
  await page.keyboard.type('harbor-gateway');
  await page.getByRole('listbox', { name: '在哪里做' }).getByRole('option', { name: /harbor-gateway/ }).click();
  await box.getByRole('button', { name: '用哪个 CLI' }).click();
  await page.getByRole('listbox', { name: '用哪个 CLI' }).getByRole('option', { name: 'Codex' }).click();
  // An empty field and a line break start nothing.
  await task.focus();
  await page.keyboard.press('Enter');
  await task.fill('检查限流');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('并补测试');
  expect(await launches(page)).toEqual([]);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await launches(page)).length).toBeGreaterThan(0);
  const [launch] = await launches(page);
  const sent = JSON.stringify(launch);
  expect(sent).toContain('harbor-gateway');
  expect(sent).toContain('codex');
  expect(sent).toContain('检查限流\\n并补测试');
  expect((await launches(page)).length).toBe(1);
});

test('more options opens the full launcher with what was entered and starts nothing', async ({ page }) => {
  await open(page);
  await composer(page).getByRole('textbox', { name: '要做的事' }).fill('先别启动');
  await composer(page).getByRole('button', { name: '更多设置' }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('textbox').first()).toHaveValue('先别启动');
  expect(await launches(page)).toEqual([]);
});

test('running sessions lead the recent row and open in the workbench', async ({ page }) => {
  await open(page, { live: true });
  const recent = page.locator('[data-home-section="recent"]');
  await expect(recent.getByRole('heading')).toContainText('正在进行');
  await expect(recent.locator('[data-live-session]')).toHaveCount(2);
  await expect(recent.getByRole('listitem').first()).toHaveAttribute('data-live-session', /live-/);
  await recent.locator('[data-live-session="live-0"]').getByRole('button').click();
  await expect(page.locator('[role="tab"][data-session-id="live-0"]')).toHaveAttribute('aria-selected', 'true');
});

test('a session that waits for an answer comes before one that works, each in its own words', async ({ page }) => {
  await installAcpMock(page, { conversations: (['running', 'waiting_permission', 'ready'] as const).map((state, index) => snapshot({ id: `acp-${index}`, state, directory: `/work/service-${index}`, info: { title: `任务 ${index}`, updatedAt: null, usage: null }, ...(state === 'waiting_permission' ? { timeline: [toolItem('call-1', { title: '执行命令', toolKind: 'execute', status: 'pending', permission: { userQuestion: false, requestId: 'perm-1', turnId: 't1', options: [{ id: 'allow', name: '允许', kind: 'allow_once' }], outcome: null } })], pending: ['perm-1'] } : {}) } as never)) });
  await page.goto('/');
  await expect(page.locator('[data-session-id="acp-1"]').first()).toBeVisible();
  await openHome(page);
  const cards = page.locator('[data-home-section="recent"] [data-live-session]');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText('任务 1');
  await expect(cards.nth(0).locator('[data-state="waiting"]').first()).toBeVisible();
  await expect(cards.nth(1)).toContainText('任务 0');
  await expect(cards.nth(1).locator('[data-state="working"]').first()).toBeVisible();
});

test('the page says when its default skips approvals', async ({ page }) => {
  await open(page, { yolo: true });
  await expect(composer(page).getByText('YOLO', { exact: true })).toBeVisible();
  await expect(page.locator('[data-business-workspaces]').getByText('YOLO', { exact: true }).first()).toBeVisible();
});

test('without a pointer that hovers the actions of a row are there and cover nothing', freshPage('a touch context'), async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await open(page);
    const row = page.locator('[data-repository-id="repo-2"]');
    const [name, start] = [(await row.locator('strong').boundingBox())!, (await row.locator('[data-row-primary]').first().boundingBox())!];
    expect(start.x).toBeGreaterThanOrEqual(name.x + name.width);
    await expect(row.locator('[data-row-primary]').first()).toHaveCSS('opacity', '1');
    await expect(row.getByRole('button', { name: /的更多操作$/ })).toHaveCSS('opacity', '1');
  } finally { await context.close(); }
});

test('a CLI that is not installed keeps its state and its way to install clear of each other, with and without hover', freshPage('a touch context'), async ({ browser }) => {
  for (const touch of [true, false]) {
    const context = await browser.newContext({ hasTouch: touch, isMobile: touch, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
    try {
      const page = await context.newPage();
      await open(page);
      const row = page.locator('[data-tool-row][data-missing]').first();
      for (const width of [720, 1160, 1920]) {
        await page.setViewportSize({ width, height: 780 });
        await row.scrollIntoViewIfNeeded();
        if (!touch) await row.hover();
        const install = row.getByRole('button', { name: /^去安装/ });
        const more = row.getByRole('button', { name: /更多操作/ });
        const state = row.locator('[data-status="managedTool.missing"]');
        await expect(install).toHaveCSS('opacity', '1');
        await expect(more).toHaveCSS('opacity', '1');
        await expect(state).toBeVisible();
        await expect.poll(async () => {
          const [word, first, last] = [(await state.boundingBox())!, (await install.boundingBox())!, (await more.boundingBox())!];
          return { state: word.x + word.width <= first.x + 1, buttons: first.x + first.width <= last.x + 1 };
        }, { message: `${touch ? 'touch' : 'pointer'} ${width}` }).toEqual({ state: true, buttons: true });
      }
      await row.getByRole('button', { name: /更多操作/ }).click();
      await expect(page.getByRole('menuitem', { name: '重新检测', exact: true })).toBeVisible();
    } finally { await context.close(); }
  }
});
