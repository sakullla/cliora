import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock } from './acpMock';

/**
 * R8 / ADR-8: Settings → General ends with an "Advanced" group that stays collapsed
 * until opened. It holds the keep-awake switch (on by default), which saves through
 * set_power_settings and reads back after a reload; the settings search reaches it.
 * Synthetic IPC only: the hold itself is covered by the Rust tests in
 * src-tauri/src/power.rs, and the platform request needs a desktop check.
 */

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);

async function openSettings(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const advanced = page.locator('#settings-advanced');
  await expect(advanced.getByRole('heading', { name: '高级' })).toBeVisible();
  return advanced;
}

test('the advanced group is collapsed by default and its keep-awake switch saves and reads back', async ({ page }) => {
  await installAcpMock(page);
  await page.goto('/');
  const advanced = await openSettings(page);
  const keepAwake = page.getByRole('switch', { name: '生成时阻止系统休眠' });
  await expect(advanced).not.toHaveAttribute('open', /.*/);
  await expect(keepAwake).toBeHidden();

  await advanced.getByText('高级', { exact: true }).click();
  await expect(advanced).toHaveAttribute('open', '');
  await expect(keepAwake).toBeVisible();
  await expect(keepAwake).toBeChecked();
  await expect(keepAwake).toBeEnabled();

  await keepAwake.click();
  await expect(keepAwake).not.toBeChecked();
  await expect.poll(async () => (await testState(page)).powerSaves).toEqual([false]);

  // The saved value is what the next load reads; the group is collapsed again.
  await page.reload();
  const reopened = await openSettings(page);
  await expect(reopened).not.toHaveAttribute('open', /.*/);
  await reopened.getByText('高级', { exact: true }).click();
  const again = page.getByRole('switch', { name: '生成时阻止系统休眠' });
  await expect(again).toBeEnabled();
  await expect(again).not.toBeChecked();

  await again.click();
  await expect(again).toBeChecked();
  await expect.poll(async () => (await testState(page)).powerSaves).toEqual([true]);
});

test('the settings search finds the keep-awake switch and opens the collapsed group', async ({ page }) => {
  await installAcpMock(page);
  await page.goto('/');
  const advanced = await openSettings(page);
  await expect(advanced).not.toHaveAttribute('open', /.*/);

  await page.getByLabel('搜索设置').fill('休眠');
  const entry = page.getByRole('region', { name: '设置搜索结果' }).getByRole('button', { name: /生成时阻止系统休眠/ });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(advanced).toHaveAttribute('open', '');
  await expect(page.getByRole('switch', { name: '生成时阻止系统休眠' })).toBeVisible();
});

test('a saved "off" is shown as off', async ({ page }) => {
  await installAcpMock(page, { keepAwakeWhileGenerating: false });
  await page.goto('/');
  const advanced = await openSettings(page);
  await advanced.getByText('高级', { exact: true }).click();
  await expect(page.getByRole('switch', { name: '生成时阻止系统休眠' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: '生成时阻止系统休眠' })).toBeEnabled();
});
