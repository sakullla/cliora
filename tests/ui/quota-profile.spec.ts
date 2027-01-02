import { expect, test, type Page } from '@playwright/test';
import { installQuotaMock } from './quotaMock';

const notices = (page: Page) => page.locator('[data-quota-alert]:visible');
const go = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
const foldWorkbench = (page: Page) => page.locator('.sidebar-toggle').click();

test('workbench sidebar renders no persistent quota/profile bar when expanded or folded', async ({ page }) => {
  await installQuotaMock(page, { alerts: ['low', 'backup'] });
  await page.goto('/');
  await expect(page.locator('[data-workbench-quota-hint]')).toHaveCount(0);
  await expect(page.locator('[data-quota-summary-line]')).toHaveCount(0);
  await expect(page.locator('[data-quota-mark]')).toHaveCount(0);
  await foldWorkbench(page);
  await expect(page.locator('[data-workbench-quota-hint]')).toHaveCount(0);
  await expect(page.locator('[data-quota-mark]')).toHaveCount(0);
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
  ['auth', { reading: 'auth' }, '额度查询需要重新登录'],
] as const) test(`the tools page does not call a configuration usable when its quota says ${state}`, async ({ page }) => {
  await installQuotaMock(page, options);
  await page.goto('/');
  await go(page, '工具');
  await expect(page.locator('[data-tools-current]')).toHaveAttribute('data-tools-current', state);
  await expect(page.locator('[data-tools-current]')).toContainText(words);
});

const currentLine = (page: Page) => page.locator('[data-tools-current]');
for (const [state, options, words, fix] of [
  ['missing', { trouble: ['missing'] }, 'CLI 未安装或无法运行', '查看诊断'],
  ['dependency', { trouble: ['dependency'] }, '缺少可用的依赖', '查看诊断'],
  ['recovery', { trouble: ['recovery'] }, '有配置写入没有完成', '查看诊断'],
  ['context', { trouble: ['context'], account: 'signed_in' }, '无法进入绑定账号的目录', '查看诊断'],
  ['rebind', { trouble: ['rebind', 'context'] }, '凭据需要重新绑定', '修改配置'],
  ['account', { account: 'expired' }, '绑定的账号需要重新登录', '查看账号'],
  ['account', { account: 'error' }, '绑定的账号需要重新登录', '查看账号'],
  ['recovery', { trouble: ['dependency', 'recovery'], account: 'expired', used: 100 }, '有配置写入没有完成，另有 3 项', '查看诊断'],
] as const) test(`the configuration in use is not called usable: ${words} (${JSON.stringify(options)})`, async ({ page }) => {
  await installQuotaMock(page, options as never);
  await page.goto('/');
  await go(page, '工具');
  const line = currentLine(page);
  await expect(line).toHaveAttribute('data-tools-current', state);
  await expect(line).toContainText(words);
  await expect(line.getByText('可用', { exact: true })).toHaveCount(0);
  await expect(line.locator('[data-current-fix]')).toHaveText(fix);
  // A banner about the same problem stands above it and covers nothing.
  const covered = await line.evaluate(node => { const top = node.getBoundingClientRect().top; const above = node.previousElementSibling?.getBoundingClientRect(); return !!above?.height && above.bottom > top; });
  expect(covered).toBe(false);
  // The button above cannot say that all is well at the same time.
  await expect(page.locator('[data-tool-diagnostics]')).toHaveAttribute('data-issue', 'true');
});

test('another expired account and a version that cannot be written leave the configuration usable', async ({ page }) => {
  await installQuotaMock(page, { account: 'signed_in', trouble: ['readonly'] });
  await page.goto('/');
  await go(page, '工具');
  await expect(currentLine(page)).toHaveAttribute('data-tools-current', 'usable');
  await expect(currentLine(page).locator('[data-tone="ok"]')).toHaveAttribute('title', /绑定的账号已登录。[\s\S]*额度没有用完/);
  await expect(page.locator('#tools-apply-blocked')).toBeVisible();
  await expect(page.locator('[data-tool-diagnostics]')).not.toHaveAttribute('data-issue', 'true');
});

test('an account that cannot be read is not confirmed, and is never called usable on the way', async ({ page }) => {
  await installQuotaMock(page, { account: 'signed_in' });
  await page.addInitScript(() => {
    const host = window as any;
    host.__quota.broken.push('list_accounts');
    host.__seen = [];
    new MutationObserver(() => { const value = document.querySelector('[data-tools-current]')?.getAttribute('data-tools-current'); if (value && host.__seen.at(-1) !== value) host.__seen.push(value); })
      .observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-tools-current'] });
  });
  await page.goto('/');
  await go(page, '工具');
  await expect(currentLine(page)).toContainText('尚未确认');
  await expect(currentLine(page).locator('[title*="没能读取"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__seen)).toEqual(['unconfirmed']);
  await page.evaluate(() => { (window as any).__quota.broken = []; window.dispatchEvent(new Event('focus')); });
  await expect(currentLine(page)).toHaveAttribute('data-tools-current', 'usable');
  expect(await page.evaluate(() => (window as any).__seen)).toEqual(['unconfirmed', 'usable']);
});

test('the way to settle a problem opens the diagnostics, the account or the quota', async ({ page }) => {
  await installQuotaMock(page, { trouble: ['dependency'] });
  await page.goto('/');
  await go(page, '工具');
  await currentLine(page).locator('[data-current-fix]').click();
  await expect(page.locator('[data-diagnostics]')).toBeVisible();
  await page.locator('[data-diagnostics-back]').click();
  await expect(currentLine(page).locator('[data-current-fix]')).toBeFocused();
});
test('an expired account leads to the accounts of the CLI', async ({ page }) => {
  await installQuotaMock(page, { account: 'expired' });
  await page.goto('/');
  await go(page, '工具');
  await currentLine(page).locator('[data-current-fix]').click();
  await expect(page.locator('[data-tools-page]').getByRole('tab', { name: '账号' })).toHaveAttribute('aria-selected', 'true');
});

for (const locale of ['zh', 'en'] as const) for (const reading of ['error', 'expired'] as const) test(`an old reading is shown with its time at 720 (${reading}, ${locale})`, async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await installQuotaMock(page, { reading, locale, account: 'expired', trouble: ['dependency'] });
  await page.goto('/');
  await go(page, locale === 'en' ? 'Tools' : '工具');
  const left = currentLine(page).locator('[data-current-left]');
  await expect(left).toHaveText(locale === 'en' ? /15%.* · last reading .*\d+:\d\d/i : /剩余 15% · 上次读数 .*\d+:\d\d/);
  // Whole, inside the line, and without a wider page.
  const fits = await currentLine(page).evaluate(node => { const line = node.getBoundingClientRect(); return [...node.children].every(item => { const box = item.getBoundingClientRect(); return box.right <= line.right + 1 && item.scrollWidth <= item.clientWidth + 1; }); });
  expect(fits).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
