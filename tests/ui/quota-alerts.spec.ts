// Every test sets its own clock or reloads the page, so none of them shares one.
import { expect, test, type Page } from '@playwright/test';
import { currentQuotaAlerts, emitQuotaEvent, failNextApply, installQuotaMock, quotaCalls, setQuotaAlerts } from './quotaMock';

const START = new Date('2027-01-01T09:00:00');
const notices = (page: Page) => page.locator('[data-quota-alert]:visible');
const go = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
const recordsTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const hint = (page: Page) => page.locator('[data-workbench-quota-hint]');
const summaryLine = (page: Page) => page.locator('[data-quota-summary-line]');

test('15% left at a threshold of 20% is one notice with the same words in the workbench, on the tools page and in the records', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low'] });
  await page.goto('/');
  const words = ['主力套餐 · 5 小时 · 剩余 15%', '重置：2 小时后'];
  const once = async () => {
    await expect(notices(page)).toHaveCount(1);
    for (const text of words) await expect(notices(page)).toContainText(text);
    await expect(page.getByText('后端写死')).toHaveCount(0);
    await expect(page.locator('.toast')).toHaveCount(0);
    await expect(page.locator('.status-banner:visible')).toHaveCount(0);
  };
  await once();
  await expect(summaryLine(page)).toContainText('主力订阅');
  await expect(summaryLine(page)).toHaveAttribute('data-tone', 'warning');
  await go(page, '工具');
  await expect(page.locator('[data-profile-id="p1"] [data-quota-alert]')).toBeVisible();
  await once();
  await go(page, '记录');
  await recordsTab(page, '额度').click();
  await once();
  await recordsTab(page, '用量').click();
  await once();
  await go(page, '首页');
  await expect(notices(page)).toHaveCount(0);
  expect(await quotaCalls(page, 'refresh_usage_query')).toEqual([]);
});

test('closing it once closes it everywhere and after a restart, until the next period', async ({ page }) => {
  await page.clock.install({ time: START });
  await installQuotaMock(page, { alerts: ['low'] });
  await page.goto('/');
  const [first] = await currentQuotaAlerts(page);
  await notices(page).getByRole('button', { name: '本周期内不再提醒' }).click();
  await expect(notices(page)).toHaveCount(0);
  await expect(summaryLine(page)).toContainText('剩余 15%');
  await go(page, '工具');
  await expect(page.locator('[data-profile-id="p1"]')).toBeVisible();
  await expect(notices(page)).toHaveCount(0);

  await page.reload();
  await expect(summaryLine(page)).toBeVisible();
  await expect(notices(page)).toHaveCount(0);
  // The supplier moves the reset by seconds, and the rest shrinks below 5%: still the same period.
  const reset = await page.evaluate(() => (window as any).__quota.resetsAt as number);
  const key = (ms: number) => first.key.replace(/\d{4}-.*$/, new Date(ms).toISOString());
  await setQuotaAlerts(page, [{ ...first, key: key(reset + 3000), severity: 'critical', remainingPct: 4 }]);
  await expect.poll(async () => (await quotaCalls(page, 'list_quota_alerts')).length).toBeGreaterThan(1);
  await expect(notices(page)).toHaveCount(0);

  await page.clock.setFixedTime(new Date(reset + 60_000));
  await setQuotaAlerts(page, [{ ...first, key: key(reset + 5 * 3_600_000) }]);
  await expect(notices(page)).toHaveCount(1);
});

test('a new reading of the same period changes the numbers without another push', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low'] });
  await page.goto('/');
  await expect(notices(page)).toContainText('剩余 15%');
  await page.evaluate(() => {
    const mock = (window as any).__quota;
    const moved = new Date(mock.resetsAt + 3000).toISOString();
    const metric = mock.cache[0].success.result.metrics[0];
    metric.sourcePercent = 92;
    metric.window.resetsAt = moved;
    mock.alerts = [{ ...mock.alerts[0], key: `quota:low:q1:five:${moved}`, remainingPct: 8 }];
    mock.emit('cliora:usage-updated', { queryId: 'q1' });
  });
  await expect(notices(page)).toHaveCount(1);
  await expect(notices(page)).toContainText('剩余 8%');
  await expect(summaryLine(page)).toContainText('剩余 8%');
});

test('one quota that is low and runs out is one notice; closing it shows the one that was only counted', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low', 'depletion', 'backup'] });
  await page.goto('/');
  await expect(notices(page)).toHaveCount(1);
  await expect(notices(page)).toContainText('备用套餐 · 5 小时 · 剩余 3%');
  await expect(hint(page)).toContainText('另有 1 条提醒');
  await notices(page).getByRole('button', { name: '本周期内不再提醒' }).click();
  await expect(notices(page)).toContainText('主力套餐 · 5 小时 · 剩余 15%');
  await expect(notices(page)).toContainText('按当前速度会在恢复前用完');
  await expect(notices(page).getByRole('button', { name: '本周期内不再提醒' })).toBeFocused();
  await expect(hint(page)).not.toContainText('另有');
});

test('other pages say it once in passing, and closing that message counts', async ({ page }) => {
  await installQuotaMock(page);
  await page.goto('/');
  await expect(summaryLine(page)).toBeVisible();
  await go(page, '首页');
  const push = () => page.evaluate(() => {
    const mock = (window as any).__quota;
    const alert = { key: `quota:low:q1:five:${new Date(mock.resetsAt).toISOString()}`, kind: 'low_remaining', severity: 'warning', queryId: 'q1', toolId: null, title: '后端写死的标题', detail: '后端写死的说明', remainingPct: 15, createdAt: 0 };
    mock.alerts = [alert];
    mock.emit('cliora:quota-alert', alert);
  });
  await push();
  const toast = page.locator('.toast');
  await expect(toast).toContainText('主力套餐 · 5 小时 · 剩余 15%');
  await toast.locator('.toast-close').click();
  await expect(toast).toHaveCount(0);
  await push();
  await go(page, '工作台');
  await expect(summaryLine(page)).toBeVisible();
  await expect(notices(page)).toHaveCount(0);
  await expect(toast).toHaveCount(0);
});

test('the passing message opens the quota it is about', async ({ page }) => {
  await installQuotaMock(page);
  await page.goto('/');
  await go(page, '首页');
  await page.evaluate(() => {
    const mock = (window as any).__quota;
    mock.emit('cliora:quota-alert', { key: `quota:low:q2:five:${new Date(mock.resetsAt).toISOString()}`, kind: 'low_remaining', severity: 'critical', queryId: 'q2', toolId: null, title: '', detail: '', remainingPct: 3, createdAt: 0 });
  });
  await page.locator('.toast').getByRole('button', { name: '查看额度' }).click();
  await expect(recordsTab(page, '额度')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-quota-card="q2"]')).toBeFocused();
});

test('tray and notification entries open the quota view, a budget opens the costs', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['daily'], dailyBudget: 10 });
  await page.goto('/');
  await expect(notices(page)).toContainText('今日估算费用已达到预算上限');
  await expect(notices(page)).toContainText('上限 $10.00');
  await notices(page).getByRole('button', { name: '查看费用' }).click();
  await expect(recordsTab(page, '用量')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('$12.50').first()).toBeVisible();
  for (const [resourceView, tab] of [['quota', '额度'], ['usage', '用量'], ['quota', '额度']]) {
    await emitQuotaEvent(page, 'cliora:tray-repair', { page: 'connections', resourceView, toolId: null });
    await expect(recordsTab(page, tab)).toHaveAttribute('aria-selected', 'true');
  }
});

for (const [reading, text] of [['error', '额度查询失败 · 上次读数'], ['auth', '认证失效，自动刷新已暂停 · 上次读数'], ['expired', '读数已过期 · 上次读数'], ['none', '尚无额度数据'], ['unknown', '额度未知']] as const) {
  test(`a quota without a good reading says so and never 0% (${reading})`, async ({ page }) => {
    await installQuotaMock(page, { reading, used: 70 });
    await page.goto('/');
    await expect(summaryLine(page)).toContainText(text);
    const kept = reading !== 'none' && reading !== 'unknown';
    if (kept) await expect(summaryLine(page)).toContainText('剩余 30%');
    await expect(hint(page)).not.toContainText(/(^|\D)0%/);
    await summaryLine(page).click();
    await page.getByRole('button', { name: '查看全部额度' }).click();
    const card = page.locator('[data-quota-card="q1"]');
    await expect(card).toContainText(text);
    if (kept) await expect(card).toContainText('剩余 30%');
    await expect(card).not.toContainText(/(^|\D)0%/);
    if (reading === 'error' || reading === 'auth') {
      await expect(card).toContainText('站点未在限定时间内响应');
      await card.getByRole('button', { name: '检查配置' }).click();
      await expect(page.locator('[data-profile-id="p1"] [data-profile-name]')).toBeFocused();
      // The row keeps the numbers of the last reading, so it says their time as well.
      await expect(page.locator('[data-profile-id="p1"]')).toContainText('剩余 30%');
      await expect(page.locator('[data-profile-id="p1"]').getByText(/ · 上次读数 /)).toBeVisible();
    }
  });
}

test('the summary switches the configuration through the protected write and says when it counts', async ({ page }) => {
  await installQuotaMock(page);
  await page.goto('/');
  await summaryLine(page).click();
  await expect(hint(page).locator('[data-quota-switch-scope="global"]')).toHaveText('沿用全局 · 仅影响新会话');
  await hint(page).getByRole('button', { name: '切换到 备用网关' }).click();
  await expect(page.locator('.toast')).toContainText('运行中的会话可能继续使用原配置');
  await expect(summaryLine(page)).toContainText('备用网关');
  await expect(summaryLine(page)).toContainText('剩余 3%');
  expect(await quotaCalls(page, 'apply_registered_native_profile')).toEqual([{ toolId: 'codex', profileId: 'p2', scope: 'global', projectPath: null, allowTakeover: false }]);
  await page.keyboard.press('Escape');
  await expect(summaryLine(page)).toHaveAttribute('aria-expanded', 'false');
});

test('a file changed outside stops the switch and opens the comparison', async ({ page }) => {
  await installQuotaMock(page);
  await page.goto('/');
  await failNextApply(page, { code: 'native_takeover_required', message: '原生文件被外部修改' });
  await summaryLine(page).click();
  await hint(page).getByRole('button', { name: '切换到 备用网关' }).click();
  await expect(page.locator('dialog[open]')).toContainText('model = "outside"');
  expect(await quotaCalls(page, 'apply_registered_native_profile')).toHaveLength(1);
  expect(await quotaCalls(page, 'apply_compared_application')).toEqual([]);
});

test('a project with its own configuration shows and switches that one', async ({ page }) => {
  await installQuotaMock(page, { project: true });
  await page.goto('/');
  await expect(summaryLine(page)).toContainText('备用网关');
  await summaryLine(page).click();
  await expect(hint(page).locator('[data-quota-switch-scope="project"]')).toHaveText('项目“relay” · 仅影响新会话');
  await hint(page).getByRole('button', { name: '切换到 主力订阅' }).click();
  await expect(summaryLine(page)).toContainText('主力订阅');
  expect(await quotaCalls(page, 'apply_registered_native_profile')).toMatchObject([{ profileId: 'p1', scope: 'project', projectPath: '/tmp/repo' }]);
});

test('a session on another computer never borrows the quota or configuration of this one', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cliora:remote-target', 'h1'));
  await installQuotaMock(page, { remote: true, alerts: ['low'] });
  await page.goto('/');
  await expect(hint(page)).toContainText('会话在远程主机上，这里不显示其额度');
  await expect(summaryLine(page)).toHaveCount(0);
  await expect(notices(page)).toContainText('本机 · 主力套餐');
});

test('the threshold of the settings colors every view, and English has no Chinese words', async ({ page }) => {
  await installQuotaMock(page, { used: 70, threshold: 35, locale: 'en', alerts: ['low'] });
  await page.goto('/');
  await expect(summaryLine(page)).toHaveAttribute('data-tone', 'warning');
  await expect(notices(page)).toContainText('Main quota · 5 hours · 30% left');
  await summaryLine(page).click();
  expect(await hint(page).innerText()).not.toMatch(/\p{Script=Han}/u);
  await page.getByRole('button', { name: 'View all quotas' }).click();
  const view = page.locator('[data-quota-overview]');
  await expect(view.locator('[data-quota-card="q1"] [data-tone="warning"]').first()).toBeVisible();
  expect(await view.innerText()).not.toMatch(/\p{Script=Han}/u);
});

test('on the tools page an alert stands with the configuration it is about, and closing it moves on to the next', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low', 'backup'] });
  await page.goto('/');
  await go(page, '工具');
  await expect(page.locator('[data-profile-id="p2"] [data-quota-notice]')).toContainText('备用套餐');
  await expect(notices(page)).toHaveCount(1);
  await notices(page).getByRole('button', { name: '本周期内不再提醒' }).click();
  await expect(page.locator('[data-profile-id="p1"] [data-quota-notice]')).toContainText('主力套餐');
  await expect(notices(page)).toHaveCount(1);
  await expect(notices(page).getByRole('button', { name: '本周期内不再提醒' })).toBeFocused();
});

test('at 720px the opened summary keeps the line that folds it, and a session, in view', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await installQuotaMock(page, { alerts: ['low', 'backup'] });
  await page.goto('/');
  await page.locator('[data-narrow-session-trigger]').click();
  await summaryLine(page).click();
  const popover = page.locator('[data-narrow-session-popover]');
  await expect(popover.getByRole('button', { name: '切换到 备用网关' })).toBeAttached();
  const inside = () => popover.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return node.querySelector('[data-quota-summary-line]')!.getBoundingClientRect().bottom <= box.bottom;
  });
  expect(await inside()).toBe(true);
  await expect(popover.locator('[data-session-id]').first()).toBeInViewport({ ratio: 0.9 });
  await summaryLine(page).click();
  await expect(summaryLine(page)).toHaveAttribute('aria-expanded', 'false');
});

test('a quota that cannot be looked up is explained in readable lines', async ({ page }) => {
  await installQuotaMock(page, { empty: true, lookupFails: true });
  await page.goto('/');
  await go(page, '工具');
  const alert = page.locator('[data-profile-id="p1"]').getByRole('alert');
  await expect(alert).toBeVisible();
  expect((await alert.boundingBox())!.width).toBeGreaterThan(300);
});
