import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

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

test('running sessions lead the recent row and open in the workbench', async ({ page }) => {
  await open(page, { live: true });
  const recent = page.locator('[data-home-section="recent"]');
  await expect(recent.getByRole('heading')).toContainText('正在进行');
  await expect(recent.locator('[data-live-session]')).toHaveCount(2);
  await expect(recent.getByRole('listitem').first()).toHaveAttribute('data-live-session', /live-/);
  await recent.locator('[data-live-session="live-0"]').getByRole('button').click();
  await expect(page.locator('[role="tab"][data-session-id="live-0"]')).toHaveAttribute('aria-selected', 'true');
});

