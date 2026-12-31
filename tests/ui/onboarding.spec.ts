import type { Page } from '@playwright/test';
import { installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

type Options = { found?: string[]; managed?: string[]; completed?: boolean; closedHere?: boolean };
/** A database as the backend keeps it: what is enabled and whether the guide is over survive a reload. */
async function install(page: Page, { found = ['codex', 'claude_code'], managed = [], completed = false, closedHere = false }: Options = {}) {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { tools: [], data: { projects: [], workspaces: [], live: [], recent: [] } });
  await page.addInitScript(({ found, managed, completed, closedHere }) => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', pi: 'Pi' };
    const supported = { state: 'supported', reason: '' };
    if (!sessionStorage.db) {
      sessionStorage.db = JSON.stringify({ managed, completed });
      if (closedHere) localStorage.setItem('cliora:onboarding-complete', 'true');
    }
    const db = () => JSON.parse(sessionStorage.db);
    const store = (change: object) => { sessionStorage.db = JSON.stringify({ ...db(), ...change }); };
    const state = host.__setup = { failScan: 0, failEnable: 0, enabled: [] as string[][] };
    const catalog = () => ({ registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], launchForm: 'terminal', launch: supported, nativeConfig: supported })), managedIds: db().managed, preservedUnknown: [] });
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'get_bootstrap') { const value = await invoke(command, args); value.preferences.onboarding_completed = db().completed; return value; }
      if (command === 'set_onboarding_completed') { store({ completed: args.completed }); return invoke('get_bootstrap', {}); }
      if (command === 'list_cli_adapters') return catalog();
      if (command === 'set_registered_managed_tools') {
        if (state.failEnable-- > 0) throw { message: '数据库被占用' };
        state.enabled.push(args.managedIds);
        store({ managed: args.managedIds });
        return catalog();
      }
      if (command === 'scan_installed_tools_fast') {
        if (state.failScan-- > 0) throw { message: '探测失败' };
        return Object.entries(names).map(([toolId, name]) => ({ toolId, name, installed: found.includes(toolId), version: found.includes(toolId) ? '1.2.3' : null, managed: false, launchForm: 'terminal', capabilities: { acp: true, mcp: true } }));
      }
      return invoke(command, args);
    };
  }, { found, managed, completed, closedHere });
}
const guide = (page: Page) => page.getByRole('region', { name: '首次使用引导' });
const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.db));
const enabled = (page: Page) => page.evaluate(() => (window as any).__setup.enabled);

test('a fresh start on the workbench needs one press before the first task can be typed', async ({ page }) => {
  await install(page);
  await page.goto('/');
  const setup = page.locator('[data-setup-cli]');
  await expect(setup.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await setup.getByRole('button', { name: '启用所选 (2)' }).click();
  await expect(setup).toHaveCount(0);
  const task = page.locator('[data-workbench-launcher] textarea').first();
  await expect(task).toBeFocused();
  await page.keyboard.type('写一个脚本');
  await expect(task).toHaveValue('写一个脚本');
  expect((await enabled(page))[0].sort()).toEqual(['claude_code', 'codex']);
  await expect.poll(() => saved(page)).toMatchObject({ completed: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openHome(page);
  await expect(guide(page)).toHaveCount(0);
});

test('on the home page the same press leads to the task field; a configuration is only suggested', async ({ page }) => {
  await install(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.locator('main.content [data-variant="primary"]').filter({ visible: true })).toHaveCount(1);
  await guide(page).getByRole('button', { name: '启用所选 (2)' }).click();
  await expect(page.locator('[data-home-composer] textarea')).toBeFocused();
  await expect(guide(page)).toContainText('需要切换模型或服务商时，再新建配置');
  await expect(guide(page).getByRole('button', { name: '新建配置' })).toBeVisible();
  await expect.poll(() => saved(page)).toMatchObject({ completed: true });
  await page.reload();
  await openHome(page);
  await expect(page.locator('[data-home-composer]')).toBeVisible();
  await expect(guide(page)).toHaveCount(0);
});

test('without an installed CLI every one offers its installation, and that opens it', async ({ page }) => {
  await install(page, { found: [] });
  await page.goto('/');
  const setup = page.locator('[data-setup-cli]');
  await expect(setup).toContainText('没有检测到已安装的 CLI');
  await expect(setup.getByRole('button', { name: /^安装 / })).toHaveCount(3);
  await setup.getByRole('button', { name: '安装 Codex' }).click();
  await expect(page.locator('[data-tools-page]')).toBeVisible();
  await expect(page.locator('[data-install-row="cli"]')).toBeVisible();
  expect(await enabled(page)).toEqual([['codex']]);
});

test('a failed scan is never “not found”, and a failed enable keeps the choice for another try', async ({ page }) => {
  await install(page);
  await page.addInitScript(() => { (window as any).__setup.failScan = 1; (window as any).__setup.failEnable = 1; });
  await page.goto('/');
  const setup = page.locator('[data-setup-cli]');
  await expect(setup.getByRole('alert')).toContainText('探测失败，可重新探测');
  await expect(setup.getByText('没有检测到')).toHaveCount(0);
  await setup.getByRole('button', { name: '重试' }).click();
  await setup.locator('[data-scan-tool="codex"]').getByRole('checkbox').uncheck();
  await setup.getByRole('button', { name: '启用所选 (1)' }).click();
  await expect(setup.getByRole('alert')).toContainText('没能启用：数据库被占用');
  await expect(setup.locator('[data-scan-tool="codex"]').getByRole('checkbox')).not.toBeChecked();
  await setup.getByRole('button', { name: '启用所选 (1)' }).click();
  await expect(setup).toHaveCount(0);
  expect(await enabled(page)).toEqual([['claude_code']]);
});

for (const [name, options] of [
  ['finished', { managed: ['codex'], completed: true }],
  ['closed without a CLI', { completed: true }],
  ['closed while the database could not save it', { completed: false, closedHere: true }],
  ['left at the configuration step of the old guide', { managed: ['codex'], completed: false }],
] as [string, Options][]) test(`the guide stays away after an upgrade: ${name}`, async ({ page }) => {
  await install(page, options);
  await page.goto('/');
  await openHome(page);
  await expect(options.managed ? page.locator('[data-home-composer]') : page.getByText('尚未管理工具', { exact: true })).toBeVisible();
  await expect.poll(() => saved(page)).toMatchObject({ completed: true });
  await expect(guide(page)).toHaveCount(0);
});

test('the settings open the guide again, and it stays although a CLI is enabled', async ({ page }) => {
  await install(page, { managed: ['codex'], completed: true });
  await page.goto('/');
  await openHome(page);
  await page.keyboard.press('ControlOrMeta+,');
  await page.getByRole('button', { name: '重新查看 →' }).click();
  await expect(guide(page)).toBeVisible();
  await expect(guide(page).locator('[data-scan-tool="codex"]')).toContainText('已启用');
  await expect(page.locator('main.content [data-variant="primary"]').filter({ visible: true })).toHaveCount(1);
  await guide(page).getByRole('button', { name: '输入任务' }).click();
  await expect(page.locator('[data-home-composer] textarea')).toBeFocused();
  await expect(guide(page)).toBeVisible();
  await guide(page).getByRole('button', { name: '关闭引导' }).click();
  await expect(guide(page)).toHaveCount(0);
  await expect.poll(() => saved(page)).toMatchObject({ completed: true });
});
