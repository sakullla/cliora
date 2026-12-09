import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench } from './acpMock';

/**
 * R3: the launcher's compact "Default" entry for mode, model and thought level. The
 * catalog it offers is what an earlier conversation of the same tool declared; the
 * choice travels in the launch envelope and with a preset. Synthetic IPC only: the
 * host applying the values is covered by the Rust session tests.
 */

async function openLauncher(page: Page) {
  const launcher = page.locator('[data-workbench-launcher]');
  const newBtn = page.getByRole('button', { name: '新建会话', exact: true }).first();
  await expect(launcher.or(newBtn).first()).toBeVisible();
  if (!(await launcher.isVisible())) await newBtn.click();
  await expect(launcher).toBeVisible();
  return launcher;
}

const select = (id: string, category: string, values: Array<[string, string]>) => ({
  id, name: id, description: null, category, type: 'select', currentValue: values[0][0],
  options: values.map(([value, name]) => ({ value, name, description: null, group: null })),
});

/** The configuration a running conversation publishes: the source of the catalog. */
const declared = {
  modes: null,
  models: null,
  options: [
    select('agent-mode', 'mode', [['plan', '规划'], ['build', '构建']]),
    select('pick', 'model', [['m1', 'Model One'], ['m2', 'Model Two']]),
    select('effort', 'thought_level', [['low', 'Low'], ['high', 'High']]),
    { id: 'web', name: '联网', description: null, category: null, type: 'boolean', currentValue: true, options: [] },
  ],
};

async function lastLaunch(page: Page) {
  return page.evaluate(() => (window as any).__acpTest.launches.at(-1));
}

/** Start one conversation and let it publish its options, as a ready session does. */
async function launchAndDeclare(page: Page, sessionId: string) {
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);
  await expect(page.locator(`[data-acp="true"][data-pane-session="${sessionId}"]`)).toBeVisible();
  await page.evaluate((id) => (window as any).__acpEvent({ sessionId: id, seq: 2, kind: 'config', config: (window as any).__declaredConfig }), sessionId);
}

test('without a remembered catalog the launcher has no new entry and the launch is unchanged', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  const pills = launcher.locator('[data-launcher-interaction], [data-launcher-mode], [data-launcher-place], [data-launcher-advanced]');
  await expect(pills).toHaveCount(4);
  await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(0);
  await launcher.locator('[data-launcher-submit]').click();
  const launch = await lastLaunch(page);
  expect(launch).toMatchObject({ interaction: 'acp', protocol: 'v1' });
  expect(launch).not.toHaveProperty('acpInitialSettings');
});

test('a remembered catalog adds one Default entry; choices travel in the envelope and with a preset', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await page.addInitScript((config) => { (window as any).__declaredConfig = config; }, declared);
  await openWorkbench(page);
  await launchAndDeclare(page, 'a1');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:acp-config-catalog'))).toContain('"toolId":"codex"');

  // The entry reads "Default" and stays folded: launching without opening it sends nothing new.
  let launcher = await openLauncher(page);
  const entry = launcher.locator('[data-launcher-settings]');
  const trigger = entry.locator('[data-launcher-settings-trigger]');
  await expect(trigger).toHaveText('默认');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(entry.locator('[data-launcher-settings-panel]')).toHaveCount(0);
  // It sits at the end of the existing option pills, which are all still there.
  await expect(launcher.locator('[data-launcher-interaction], [data-launcher-mode], [data-launcher-place], [data-launcher-advanced]')).toHaveCount(4);
  await launcher.locator('[data-launcher-submit]').click();
  expect(await lastLaunch(page)).not.toHaveProperty('acpInitialSettings');

  // Opening it shows one select per declared selector, each starting at the default.
  launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-settings-trigger]').click();
  const panel = launcher.locator('[data-launcher-settings-panel]');
  await expect(panel.locator('select')).toHaveCount(3);
  await expect(panel.locator('[data-launcher-setting="mode"]')).toHaveValue('');
  await panel.locator('[data-launcher-setting="model"]').selectOption('m2');
  await panel.locator('[data-launcher-setting="thought_level"]').selectOption('high');
  await expect(launcher.locator('[data-launcher-settings-trigger]')).toHaveText('Model Two · High');
  // Escape folds the panel first and leaves the launcher open.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeVisible();
  await launcher.locator('[data-launcher-submit]').click();
  expect((await lastLaunch(page)).acpInitialSettings).toEqual([
    { selector: 'model', configId: 'pick', value: 'm2' },
    { selector: 'thought_level', configId: 'effort', value: 'high' },
  ]);
  // A terminal retry or launch never carries them.
  expect((await page.evaluate(() => (window as any).__acpTest.launches)).filter((item: any) => item.interaction === 'terminal' && item.acpInitialSettings)).toEqual([]);

  // Saved with a preset, then brought back by using that preset on a fresh opening.
  launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-settings-trigger]')).toHaveText('默认');
  await launcher.locator('[data-launcher-settings-trigger]').click();
  await launcher.locator('[data-launcher-setting="mode"]').selectOption('build');
  await launcher.locator('[data-launcher-setting="model"]').selectOption('m1');
  await launcher.locator('[data-launcher-advanced]').click();
  let drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.getByRole('button', { name: '存为预设', exact: true }).click();
  await drawer.getByLabel('预设名称', { exact: true }).fill('构建 + M1');
  await drawer.getByRole('button', { name: '保存', exact: true }).click();
  await expect(drawer).toContainText('已保存预设「构建 + M1」');
  const presets = await page.evaluate(() => (window as any).__acpTest.launchPresets);
  expect(presets.at(-1).initialSettings).toEqual([
    { selector: 'mode', configId: 'agent-mode', value: 'build' },
    { selector: 'model', configId: 'pick', value: 'm1' },
  ]);
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await page.keyboard.press('Escape');

  launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-settings-trigger]')).toHaveText('默认');
  await launcher.locator('[data-launcher-advanced]').click();
  drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.getByLabel('选择 ACP 启动预设', { exact: true }).selectOption({ label: '构建 + M1' });
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-launcher-settings-trigger]')).toHaveText('构建 · Model One');
  await launcher.locator('[data-launcher-submit]').click();
  expect((await lastLaunch(page)).acpInitialSettings).toEqual([
    { selector: 'mode', configId: 'agent-mode', value: 'build' },
    { selector: 'model', configId: 'pick', value: 'm1' },
  ]);
});

test('the entry follows the chosen tool and protocol and disappears for a terminal launch', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await page.addInitScript((config) => { (window as any).__declaredConfig = config; }, declared);
  await openWorkbench(page);
  await launchAndDeclare(page, 'a1');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:acp-config-catalog'))).toContain('"protocol":"v1"');

  const launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(1);
  // A terminal launch has no conversation settings.
  await launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: '终端', exact: true }).click();
  await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(0);
  await launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: '对话', exact: true }).click();
  await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(1);
  // The catalog belongs to the protocol it was declared under: v2 Preview has none yet.
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.locator('[data-adv-tab="protocol"]').click();
  await drawer.locator('[data-acp-protocol="auto"]').click();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(0);
});

for (const theme of ['light', 'dark'] as const) {
  test(`the open entry stays inside a 720px window without horizontal overflow (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 760 });
    await installAcpMock(page, { interaction: 'acp', theme });
    await page.addInitScript((config) => { (window as any).__declaredConfig = config; }, declared);
    await openWorkbench(page);
    await launchAndDeclare(page, 'a1');
    const launcher = await openLauncher(page);
    await launcher.locator('[data-launcher-settings-trigger]').click();
    const panel = launcher.locator('[data-launcher-settings-panel]');
    await expect(panel).toBeVisible();
    await panel.locator('[data-launcher-setting="model"]').selectOption('m2');
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(720);
    const overflow = await page.evaluate(() => {
      const scroller = document.querySelector('[data-workbench-launcher]');
      const inner = [...(scroller?.querySelectorAll('*') ?? [])].find((node) => getComputedStyle(node).overflowX === 'auto');
      return Math.max(document.documentElement.scrollWidth - window.innerWidth, inner ? inner.scrollWidth - inner.clientWidth : 0);
    });
    expect(overflow).toBeLessThanOrEqual(0);
  });
}
