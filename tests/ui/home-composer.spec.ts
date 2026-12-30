import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

// What the task field of the home page may start: no YOLO it did not show, and no CLI that is known to be
// missing. Synthetic data only.

type Installs = Record<string, 'installed' | 'missing' | 'failed' | 'held'>;
type Options = { acp?: 'supported' | 'unsupported' | 'localOnly'; interaction?: 'terminal' | 'acp'; yolo?: boolean; remote?: boolean; holdSettings?: boolean; settingsFail?: boolean; installs?: Installs; storage?: Record<string, string> };

async function open(page: Page, { holdSettings = false, settingsFail = false, installs = {}, acp, interaction, ...options }: Options = {}) {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { ...options, data: homeData() });
  await page.addInitScript(({ holdSettings, settingsFail, installs, acp, interaction }) => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const state = { waiting: [] as Array<() => void>, hold: holdSettings, installs };
    (window as any).__composer = state;
    internals.invoke = async (command: string, args: any) => {
      const value = await invoke(command, args);
      if (command === 'list_cli_adapters' && acp) {
        for (const tool of value.registered) tool.acp = {
          state: acp === 'unsupported' ? 'unsupported' : 'supported',
          entry: { executable: 'example-acp', capabilities: { session: true } },
          remoteRefusal: acp === 'localOnly' ? 'Local only' : null,
        };
      }
      if (command === 'get_launch_settings') {
        if (interaction) value.interaction = interaction;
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
  }, { holdSettings, settingsFail, installs, acp, interaction });
  await page.goto('/');
  await openHome(page);
}
const composer = (page: Page) => page.locator('[data-home-composer]');
const task = (page: Page) => composer(page).getByRole('textbox', { name: '要做的事' });
const cli = (page: Page) => composer(page).getByRole('button', { name: '用哪个 CLI' });
const launches = (page: Page) => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => /^launch_/.test(call.command) && call.args.request).map((call: any) => ({ mode: call.args.request.mode, toolId: call.args.request.toolId as string, prompt: call.args.request.initialPrompt })));

test('YOLO the page shows starts', async ({ page }) => {
  await open(page, { yolo: true });
  await expect(composer(page).locator('[data-composer-mode="yolo"]')).toBeVisible();
  await task(page).fill('检查限流');
  await task(page).press('Enter');
  await expect.poll(() => launches(page)).toMatchObject([{ mode: 'yolo' }]);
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

test('chat and terminal on Home use their own approval support and preserve text across pages', async ({ page }) => {
  await open(page, { acp: 'supported', yolo: true });
  const box = composer(page);
  const terminal = box.getByRole('radio', { name: '终端' });
  const chat = box.getByRole('radio', { name: '对话' });
  await expect(terminal).toBeChecked();
  await expect(box.locator('[data-composer-mode="yolo"]')).toBeVisible();
  await task(page).fill('核对新的导出格式');
  await terminal.press('ArrowLeft');
  await expect(chat).toBeChecked();
  await expect(box.locator('[data-composer-mode="yolo"]')).toHaveCount(0);
  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openHome(page);
  await expect(task(page)).toHaveValue('核对新的导出格式');
  await expect(chat).toBeChecked();
  await task(page).press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__homeCalls
    .filter((call: any) => call.command === 'launch_workspace_cli').map((call: any) => call.args.request)))
    .toMatchObject([{ interaction: 'acp', mode: 'normal', initialPrompt: '核对新的导出格式' }]);
});

test('an unsupported saved chat never silently starts a terminal, even on Enter', async ({ page }) => {
  await open(page, { acp: 'unsupported', interaction: 'acp', yolo: true });
  const box = composer(page);
  await expect(box.getByRole('status')).toContainText('不支持对话');
  await expect(box.getByRole('button', { name: '开始', exact: true })).toBeDisabled();
  await task(page).fill('等我确认启动位置');
  await task(page).press('Enter');
  await expect(task(page)).toHaveValue('等我确认启动位置');
  expect(await launches(page)).toEqual([]);
  await box.getByRole('radio', { name: '终端' }).click();
  await expect(box.locator('[data-composer-mode="yolo"]')).toBeVisible();
  await expect(task(page)).toBeFocused();
  await task(page).press('Enter');
  await expect.poll(() => launches(page)).toMatchObject([{ mode: 'yolo', prompt: '等我确认启动位置' }]);
});

test('a local-only conversation is blocked on a remote host without dropping the draft', async ({ page }) => {
  await open(page, { remote: true, acp: 'localOnly', interaction: 'acp' });
  const box = composer(page);
  await expect(box.getByRole('radio', { name: '对话' })).toBeDisabled();
  await expect(box.getByRole('button', { name: '开始', exact: true })).toBeDisabled();
  await task(page).fill('只在选中的主机运行');
  await task(page).press('Enter');
  expect(await launches(page)).toEqual([]);
  await box.getByRole('radio', { name: '终端' }).click();
  await expect(box.getByRole('button', { name: '开始', exact: true })).toBeEnabled();
  await expect(task(page)).toHaveValue('只在选中的主机运行');
  await expect(task(page)).toBeFocused();
});

test('a failed installation check offers a retry without claiming the CLI is missing', async ({ page }) => {
  await open(page, { installs: { codex: 'failed' } });
  const row = page.locator('[data-tool-row]').filter({ has: page.getByRole('button', { name: '管理 Codex' }) });
  await expect(row.getByRole('alert')).toContainText('超时');
  await expect(row.getByRole('button', { name: /去安装/ })).toHaveCount(0);
  await page.evaluate(() => { (window as any).__composer.installs.codex = 'installed'; });
  await row.getByRole('button', { name: '重新检测', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveCount(0);
  await expect(row.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  expect(await launches(page)).toEqual([]);
});
