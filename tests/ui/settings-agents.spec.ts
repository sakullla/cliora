import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock } from './acpMock';

async function openAgents(page: Page) {
  await installAcpMock(page, { conversations: [] });
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).first().click();
  await page.locator('[data-category=tools]').click();
  const panel = page.locator('#acp-custom-agents-settings');
  await panel.locator('[data-custom-agents-empty]').waitFor();
  return panel;
}

test('custom agent keeps the draft on failed review and only binds a protected value on Save', async ({ page }) => {
  const panel = await openAgents(page);
  await page.evaluate(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    win.writes = [];
    ipc.invoke = async (cmd: string, args: any) => {
      if (cmd === 'acp_custom_agent_save') {
        win.writes.push({
          document: args.agent, secrets: Object.keys(args.secretValues),
          mapped: args.secretValues.DEMO_KEY === 'canary-test-only',
        });
        if (win.writes.length === 1) throw { message: '测试保存失败，请重试' };
      }
      return invoke(cmd, args);
    };
  });
  await panel.getByRole('button', { name: '添加自定义 Agent' }).click();
  const form = panel.locator('[data-agent-editor]');
  const name = form.getByLabel('显示名称');
  const command = form.getByLabel('可执行命令');
  const save = panel.locator('[data-dialog-save]');
  await expect(name).toBeFocused();
  await name.fill('示例助手');
  await name.press('Control+s');
  await expect(command).toBeFocused();
  await command.fill('example');
  await form.locator('textarea').fill('--root\nproject demo');
  await form.locator('[data-agent-checkbox=enabled] input').check();
  const add = form.getByRole('button', { name: '添加变量' });
  await add.click();
  const env = form.locator('[data-agent-env]');
  const key = env.first().locator('input').first();
  await expect(key).toBeFocused();
  await key.fill('DEMO_KEY');
  const secret = env.first().locator('input[type=password]');
  await secret.fill('canary-test-only');
  await add.click();
  const second = env.nth(1).locator('input').first();
  await second.fill('DEMO_KEY');
  await save.click();
  await expect(second).toBeFocused();
  await expect(env.nth(1)).toContainText('变量名重复');
  await second.fill('SCOPE');
  await env.nth(1).locator('input[type=checkbox]').uncheck();
  await env.nth(1).locator('input[type=password]').fill('demo');
  await expect(save).toBeInViewport({ ratio: 1 });
  await second.press('Control+s');
  const review = panel.locator('[data-acp-custom-agent-confirm]');
  await expect(review).toContainText('example --root "project demo"');
  await expect(review).toContainText('DEMO_KEY · SCOPE');
  await expect(review).not.toContainText('canary-test-only');
  const writes = () => page.evaluate(() => (window as any).writes);
  expect(await writes()).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(review).toHaveCount(0);
  await expect(secret).toHaveValue('canary-test-only');
  await save.click();
  const confirm = review.locator('[data-confirm-accept]');
  await confirm.click();
  await expect(review.getByRole('alert')).toContainText('测试保存失败');
  await expect(review.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await confirm.click();
  const saved = panel.locator('[data-custom-agent-id]').first();
  await expect(saved).toContainText('示例助手');
  const log = await writes();
  expect(log).toHaveLength(2);
  expect(log[1].document.env).toEqual([
    { key: 'DEMO_KEY', value: null, credentialReference: null },
    { key: 'SCOPE', value: 'demo', credentialReference: null },
  ]);
  expect(log[1].secrets).toEqual(['DEMO_KEY']);
  expect(log[1].mapped).toBe(true);
  await saved.getByRole('button', { name: /编辑 Agent/ }).click();
  await expect(form).toContainText('已存入本机凭据库');
  await expect(form).not.toContainText('acp-custom-env-mock');
  await form.getByLabel('默认工作目录').fill('/work/next');
  await save.click();
  await expect(review).toContainText('/work/next');
  await page.keyboard.press('Escape');
  await expect(review).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByText('未保存的命令和变量将丢失。')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(form.getByLabel('默认工作目录')).toHaveValue('/work/next');
  expect(await writes()).toHaveLength(2);
});

test('registry search combines name and source, excludes disabled cached entries and reviews reinstallation', async ({ page }) => {
  const panel = await openAgents(page);
  await page.evaluate(() => {
    const state = (window as any).__acpTest;
    state.registrySources.push({ id: 'offline', name: 'Hidden', enabled: false, official: false, url: 'https://example.org/old' });
    state.registryEntries = ['official', 'offline'].map(sourceId => ({
      sourceId, sourceName: sourceId === 'official' ? 'Team One' : 'Hidden', name: 'Editor Demo', id: 'registry-example',
      command: 'example', args: ['--stdio'], version: '2', description: 'Workspace helper', sourceUrl: 'https://example.org/' + sourceId,
    }));
  });
  const registry = panel.locator('[data-acp-registry-panel]');
  const tab = panel.getByRole('tab', { name: 'ACP Registry' });
  await tab.click();
  const entries = registry.locator('[data-registry-entry-id]');
  await expect(entries).toHaveCount(1);
  await registry.getByRole('searchbox').fill('team editor');
  await expect(entries.locator('mark')).toHaveText(['Editor', 'Team']);
  await entries.getByRole('button').click();
  await panel.locator('[data-confirm-accept]').click();
  await expect(panel.locator('[data-custom-agent-id="registry-example"]')).toBeVisible();
  await tab.click();
  await entries.getByRole('button', { name: '查看替换' }).click();
  await expect(panel.locator('[data-acp-custom-agent-confirm]')).toContainText('替换同一标识');
  await page.keyboard.press('Escape');
  await registry.locator('summary').click();
  await registry.getByRole('button', { name: '禁用', exact: true }).click();
  await expect(entries).toHaveCount(0);
  await expect(registry).toContainText('启用至少一个来源');
  await registry.getByRole('button', { name: '启用', exact: true }).last().click();
  await expect(registry.locator('[data-state=no-results]')).toBeVisible();
  await registry.getByRole('searchbox').press('Escape');
  await expect(entries).toContainText('Hidden');
});
