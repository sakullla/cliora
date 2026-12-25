import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

// What the task field of the home page may start: no YOLO it did not show, and no CLI that is known to be
// missing. Synthetic data only.

type Installs = Record<string, 'installed' | 'missing' | 'failed' | 'held'>;
type Options = { yolo?: boolean; remote?: boolean; holdSettings?: boolean; settingsFail?: boolean; installs?: Installs; storage?: Record<string, string> };

async function open(page: Page, { holdSettings = false, settingsFail = false, installs = {}, ...options }: Options = {}) {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { ...options, data: homeData() });
  await page.addInitScript(({ holdSettings, settingsFail, installs }) => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const state = { waiting: [] as Array<() => void>, hold: holdSettings, installs };
    (window as any).__composer = state;
    internals.invoke = async (command: string, args: any) => {
      const value = await invoke(command, args);
      if (command === 'get_launch_settings') {
        if (state.hold) await new Promise<void>((resolve) => { state.waiting.push(resolve); });
        if (settingsFail) throw { message: '读取失败' };
      }
      const set = (toolId: string) => state.installs[toolId];
      if (command === 'get_registered_tool_workspace' && set(args.toolId)) {
        if (set(args.toolId) === 'held') await new Promise<void>(() => {});
        const installed = set(args.toolId) === 'installed';
        value.probe.selectedPath = installed ? `/bin/${args.toolId}` : null;
        value.probe.installations = installed ? [{ path: `/bin/${args.toolId}`, version: '1.0.0', status: 'available', source: 'npm', detail: null }]
          : set(args.toolId) === 'failed' ? [{ path: `/bin/${args.toolId}`, version: null, status: 'probe_failed', source: 'npm', detail: '超时' }] : [];
      }
      if (command === 'probe_remote_clis') for (const item of value) if (set(item.toolId)) {
        item.installed = set(item.toolId) === 'installed';
        item.detail = set(item.toolId) === 'failed' ? '连接超时' : null;
      }
      return value;
    };
  }, { holdSettings, settingsFail, installs });
  await page.goto('/');
  await openHome(page);
}
const composer = (page: Page) => page.locator('[data-home-composer]');
const task = (page: Page) => composer(page).getByRole('textbox', { name: '要做的事' });
const cli = (page: Page) => composer(page).getByRole('button', { name: '用哪个 CLI' });
const launches = (page: Page) => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => /^launch_/.test(call.command) && call.args.request).map((call: any) => ({ mode: call.args.request.mode, toolId: call.args.request.toolId as string, prompt: call.args.request.initialPrompt })));
const release = (page: Page) => page.evaluate(() => { const state = (window as any).__composer; state.hold = false; for (const resolve of state.waiting.splice(0)) resolve(); });
async function pick(page: Page, name: string) {
  await cli(page).click();
  await page.getByRole('listbox', { name: '用哪个 CLI' }).getByRole('option', { name }).click();
}

for (const outcome of ['answer', 'fail'] as const) test(`a task sent before the settings ${outcome} starts once, whole, and not in YOLO it did not show`, async ({ page }) => {
  await open(page, { yolo: true, holdSettings: true, settingsFail: outcome === 'fail' });
  await task(page).fill('检查限流\n并补测试');
  await expect(composer(page).locator('[data-composer-mode="yolo"]')).toHaveCount(0);
  await task(page).evaluate((node) => { for (let count = 0; count < 2; count += 1) node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher.getByRole('textbox').first()).toHaveValue('检查限流\n并补测试');
  await page.waitForTimeout(200); // Deliberate window: nothing starts before the settings answer.
  expect(await launches(page)).toEqual([]);
  await release(page);
  await expect.poll(async () => (await launches(page)).length).toBe(1);
  expect((await launches(page))[0]).toMatchObject({ mode: 'normal', prompt: '检查限流\n并补测试' });
  await page.waitForTimeout(200); // Deliberate window: the second Enter starts nothing.
  expect(await launches(page)).toHaveLength(1);
});

test('YOLO the page shows starts', async ({ page }) => {
  await open(page, { yolo: true });
  await expect(composer(page).locator('[data-composer-mode="yolo"]')).toBeVisible();
  await task(page).fill('检查限流');
  await task(page).press('Enter');
  await expect.poll(() => launches(page)).toMatchObject([{ mode: 'yolo' }]);
});

test('the launcher opened later follows the saved mode again', async ({ page }) => {
  await open(page, { yolo: true, holdSettings: true });
  await task(page).fill('检查限流');
  await task(page).press('Enter');
  await release(page);
  await expect.poll(() => launches(page)).toMatchObject([{ mode: 'normal' }]);
  await openHome(page);
  await task(page).fill('再看一次');
  await composer(page).getByRole('button', { name: '更多设置' }).click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await expect(page.locator('[data-workbench-launcher]').getByRole('radio', { name: 'YOLO' })).toBeChecked();
});

test('a CLI that is not installed is not the default, says so in the menu and leads to its installation', async ({ page }) => {
  await open(page, { installs: { claude_code: 'missing', codex: 'missing', pi: 'installed' }, storage: { 'cliora:workbench-last-tool': 'codex' } });
  await expect(cli(page)).toContainText('Pi');
  await expect(composer(page).getByRole('button', { name: '开始', exact: true })).toBeVisible();
  await task(page).fill('检查限流');
  await cli(page).click();
  const options = page.getByRole('listbox', { name: '用哪个 CLI' });
  await expect(options.getByRole('option', { name: 'Codex' })).toContainText('未安装');
  await expect(options.getByRole('option', { name: 'Pi' })).not.toContainText('未安装');
  await options.getByRole('option', { name: 'Codex' }).click();
  await expect(composer(page).getByRole('status')).toHaveText('Codex 未安装，安装后才能开始；已输入的内容会保留。');
  await expect(composer(page).getByRole('button', { name: '开始', exact: true })).toHaveCount(0);
  await expect(composer(page).locator('[data-variant="primary"]')).toHaveCount(1);
  await composer(page).getByRole('button', { name: /去安装/ }).click();
  await expect(page.locator('[data-tools-page]')).toBeVisible();
  await expect(page.getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(await launches(page)).toEqual([]);
  // Installed there, it starts from here with what was typed.
  await page.evaluate(() => { (window as any).__composer.installs.codex = 'installed'; });
  await openHome(page);
  await expect(task(page)).toHaveValue('检查限流');
  await expect(cli(page)).toContainText('Codex');
  await composer(page).getByRole('button', { name: '开始', exact: true }).click();
  await expect.poll(() => launches(page)).toMatchObject([{ toolId: 'codex', prompt: '检查限流' }]);
});

for (const unknown of ['failed', 'held'] as const) test(`a CLI whose check ${unknown === 'held' ? 'has not answered' : 'failed'} is not taken for missing`, async ({ page }) => {
  await open(page, { installs: { claude_code: 'missing', codex: unknown }, storage: { 'cliora:workbench-last-tool': 'codex' } });
  await pick(page, 'Claude Code');
  await expect(composer(page).getByRole('button', { name: /去安装/ })).toBeVisible();
  await pick(page, 'Codex');
  await expect(composer(page).getByRole('button', { name: /去安装/ })).toHaveCount(0);
  await task(page).fill('检查限流');
  await task(page).press('Enter');
  await expect.poll(() => launches(page)).toMatchObject([{ toolId: 'codex' }]);
});

test('on another host its own CLIs decide', async ({ page }) => {
  await open(page, { remote: true, installs: { claude_code: 'missing', codex: 'failed', pi: 'installed' } });
  await expect(cli(page)).toContainText('Pi');
  await pick(page, 'Codex');
  await expect(composer(page).getByRole('button', { name: '开始', exact: true })).toBeVisible();
  await pick(page, 'Claude Code');
  await expect(composer(page).getByRole('button', { name: /去安装/ })).toBeVisible();
});
