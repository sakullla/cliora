import { expect, test, type Page } from '@playwright/test';
import { emitQuotaEvent, failNextApply, installQuotaMock, quotaCalls } from './quotaMock';
import { stageMenuAction } from './stageMenu';

const hint = (page: Page) => page.locator('[data-workbench-quota-hint]');
const summaryLine = (page: Page) => page.locator('[data-quota-summary-line]');
const notices = (page: Page) => page.locator('[data-quota-alert]:visible');
const mark = (page: Page) => page.locator('[data-quota-mark]');
const inUse = (page: Page) => hint(page).locator('button[aria-current="true"]');
const go = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
const recordsTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const applied = (page: Page) => quotaCalls(page, 'apply_registered_native_profile');
/** What another window or the tray does: the record changes, then the backend says so. */
async function applyElsewhere(page: Page, key: string, id: string) {
  await page.evaluate(([scope, profile]) => { (window as any).__quota.applied[scope] = profile; }, [key, id]);
  await emitQuotaEvent(page, 'cliora:bindings-changed', 'codex');
}

test('at 720px the configuration switched to is still the one in use after the switcher closes and opens', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  const trigger = page.locator('[data-narrow-session-trigger]');
  await trigger.click();
  await expect(summaryLine(page)).toContainText('备用网关');
  await summaryLine(page).click();
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(summaryLine(page)).toContainText('主力订阅');
  await trigger.click();
  await expect(hint(page)).toHaveCount(0);
  await trigger.click();
  await expect(summaryLine(page)).toContainText('主力订阅');
  await expect(summaryLine(page)).toContainText('剩余 15%');
  await summaryLine(page).click();
  await expect(inUse(page)).toContainText('主力订阅');
});

test('folding the sidebar and opening it keeps the configuration switched to', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await summaryLine(page).click();
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(summaryLine(page)).toContainText('主力订阅');
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(hint(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(summaryLine(page)).toContainText('主力订阅');
  await expect(summaryLine(page)).toContainText('剩余 15%');
});

test('a configuration that is only selected is not in use, and applying it goes to its project', async ({ page }) => {
  await installQuotaMock(page, { selected: true });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('主力订阅');
  await summaryLine(page).click();
  await expect(inUse(page)).toHaveCount(1);
  await expect(inUse(page)).toContainText('主力订阅');
  await expect(hint(page)).toContainText('也会影响其他沿用全局的项目');
  await expect(hint(page)).toContainText('已选择，尚未应用');
  await hint(page).getByRole('button', { name: '将 备用网关 应用到项目 relay' }).click();
  await expect(inUse(page)).toContainText('备用网关');
  expect(await applied(page)).toMatchObject([{ profileId: 'p2', scope: 'project', projectPath: '/tmp/repo' }]);
});

test('a session in another worktree follows the global configuration, not that of the main folder', async ({ page }) => {
  await installQuotaMock(page, { project: true, directory: '/tmp/worktrees/feature' });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('主力订阅');
  await summaryLine(page).click();
  await expect(hint(page)).toContainText('沿用全局配置。切换会修改全局配置');
  await hint(page).getByRole('button', { name: '切换到 备用网关' }).click();
  await expect(inUse(page)).toContainText('备用网关');
  expect(await applied(page)).toMatchObject([{ profileId: 'p2', scope: 'global', projectPath: null }]);
});

test('a worktree with a record of its own is named by its folder and switched there', async ({ page }) => {
  const directory = '/tmp/worktrees/feature';
  await installQuotaMock(page, { directory });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('主力订阅');
  await applyElsewhere(page, `project:${directory}`, 'p2');
  await expect(summaryLine(page)).toContainText('备用网关');
  await summaryLine(page).click();
  await expect(hint(page)).toContainText(`只切换此目录的配置，不改全局配置：${directory}`);
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(inUse(page)).toContainText('主力订阅');
  expect(await applied(page)).toMatchObject([{ profileId: 'p1', scope: 'project', projectPath: directory }]);
});

test('a session without a known folder names no configuration and offers no switch', async ({ page }) => {
  await installQuotaMock(page, { project: true, directory: '' });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('当前配置无法确定');
  await summaryLine(page).click();
  await expect(hint(page)).toContainText('未能读取此会话所在目录的配置记录');
  await expect(hint(page).getByRole('button', { name: /^切换到/ })).toHaveCount(0);
  await expect(hint(page)).not.toContainText('使用中');
  await hint(page).getByRole('button', { name: '前往工具页' }).click();
  await expect(page.locator('[data-profile-id="p1"]')).toBeVisible();
  expect(await applied(page)).toEqual([]);
});

test('a switch made elsewhere shows here, also after one made here', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await summaryLine(page).click();
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(inUse(page)).toContainText('主力订阅');
  await applyElsewhere(page, 'project:/tmp/repo', 'p2');
  await expect(inUse(page)).toContainText('备用网关');
  await expect(summaryLine(page)).toContainText('剩余 3%');
});

test('an answer from before a change never replaces the one from after it', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('备用网关');
  await page.evaluate(() => {
    const mock = (window as any).__quota;
    mock.slow = 800;
    mock.emit('cliora:bindings-changed', 'codex');
  });
  await expect.poll(async () => (await quotaCalls(page, 'get_registered_tool_workspace')).length).toBeGreaterThanOrEqual(4);
  await page.evaluate(() => { (window as any).__quota.slow = 0; });
  await applyElsewhere(page, 'project:/tmp/repo', 'p1');
  await expect(summaryLine(page)).toContainText('主力订阅');
  // Nothing else may happen while the older answer arrives.
  await page.waitForTimeout(1000);
  await expect(summaryLine(page)).toContainText('主力订阅');
});

test('a switch that is written but cannot be read back leaves no configuration marked as in use', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await summaryLine(page).click();
  await expect(inUse(page)).toContainText('备用网关');
  await page.evaluate(() => { (window as any).__quota.broken = ['list_projects', 'list_profile_choices', 'get_registered_tool_workspace']; });
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(summaryLine(page)).toContainText('当前配置无法确定');
  await expect(inUse(page)).toHaveCount(0);
  expect(await applied(page)).toHaveLength(1);
});

test('a project file changed outside stops the switch and opens the comparison of that project', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await failNextApply(page, { code: 'native_takeover_required', message: '原生文件被外部修改' });
  await summaryLine(page).click();
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(page.locator('dialog[open]')).toContainText('model = "outside"');
  expect(await applied(page)).toMatchObject([{ scope: 'project', projectPath: '/tmp/repo', allowTakeover: false }]);
  expect(await quotaCalls(page, 'compare_registered_application')).toMatchObject([{ scope: 'project', projectPath: '/tmp/repo' }]);
  expect(await quotaCalls(page, 'apply_compared_application')).toEqual([]);
});

test('the official quota of another account is not shown as that of the configuration', async ({ page }) => {
  await installQuotaMock(page, { officialAccount: 'acc-other' });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('主力订阅');
  await expect(summaryLine(page)).toContainText('未设置额度查询');
  await expect(summaryLine(page)).not.toContainText('15%');
});

test('without an applied configuration an official quota goes by its own name', async ({ page }) => {
  await installQuotaMock(page, { officialAccount: 'acc-other', unapplied: true });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('其他登录');
  await expect(summaryLine(page)).toContainText('剩余 15%');
});

test('the folded sidebar keeps one icon for alerts that are there already, and the keyboard opens the quota', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low', 'backup'] });
  await page.goto('/');
  await expect(notices(page)).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(mark(page)).toBeVisible();
  await page.reload();
  await expect(mark(page)).toHaveText('2');
  await expect(mark(page)).toHaveAccessibleName(/2 条额度提醒 · 备用套餐 · 5 小时 · 剩余 3%/);
  await expect(notices(page)).toHaveCount(1);
  await expect(page.locator('.toast')).toHaveCount(0);
  await mark(page).focus();
  await page.keyboard.press('Enter');
  await expect(recordsTab(page, '额度')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-quota-card="q2"]')).toBeFocused();
});

test('the folded icon of a budget opens the costs', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['daily'], dailyBudget: 10 });
  await page.goto('/');
  await expect(notices(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+\\');
  await mark(page).click();
  await expect(recordsTab(page, '用量')).toHaveAttribute('aria-selected', 'true');
});

test('focus mode hides the folded icon and leaving it brings the icon back', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low'] });
  await page.goto('/');
  await expect(notices(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(mark(page)).toBeVisible();
  await stageMenuAction(page, /^专注模式/);
  await expect(mark(page)).toHaveCount(0);
  await page.getByRole('button', { name: '退出专注模式（显示侧栏）' }).click();
  await expect(mark(page)).toBeVisible();
});

test('on the tools page 5% left has the color of the other views, and 15% stays a warning', async ({ page }) => {
  await installQuotaMock(page);
  await page.goto('/');
  await go(page, '工具');
  const line = (id: string) => page.locator(`[data-profile-id="${id}"] [data-quota-metric="five"] [data-level]`).first();
  await expect(line('p2')).toHaveAttribute('data-critical', 'true');
  await expect(line('p1')).toHaveAttribute('data-level', 'near');
  await expect(line('p1')).not.toHaveAttribute('data-critical');
  const color = (id: string) => line(id).locator('strong').first().evaluate(node => getComputedStyle(node).color);
  expect(await color('p2')).not.toBe(await color('p1'));
});

test('the tools page says first which configuration is used, that it is usable and what is left', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installQuotaMock(page, { alerts: ['low'] });
  await page.goto('/');
  await go(page, '工具');
  const current = page.locator('[data-tools-current]');
  await expect(current).toHaveAttribute('data-tools-current', 'usable');
  await expect(current).toContainText('主力订阅');
  await expect(current).toContainText('可用');
  await expect(current).toContainText('剩余 15%');
  // One alert on the page, and the line above the rows is not a second one.
  await expect(notices(page)).toHaveCount(1);
  await expect(current.locator('[data-quota-alert]')).toHaveCount(0);
  const boxes = await page.evaluate(() => ['[data-tools-taskbar]', '[data-tools-current]', '[data-profile-id]'].map(selector => { const box = document.querySelector(selector)!.getBoundingClientRect(); return [box.top, box.bottom]; }));
  expect(boxes[1][0]).toBeGreaterThanOrEqual(boxes[0][1]);
  expect(boxes[2][0]).toBeGreaterThanOrEqual(boxes[1][1]);
  expect(boxes[1][1] - boxes[1][0]).toBeLessThanOrEqual(30);
});

for (const [state, options, words] of [
  ['spent', { used: 100 }, '额度已用完或已到期'],
  ['auth', { reading: 'auth' }, '需要重新登录'],
] as const) test(`the tools page does not call a configuration usable when its quota says ${state}`, async ({ page }) => {
  await installQuotaMock(page, options);
  await page.goto('/');
  await go(page, '工具');
  await expect(page.locator('[data-tools-current]')).toHaveAttribute('data-tools-current', state);
  await expect(page.locator('[data-tools-current]')).toContainText(words);
});
