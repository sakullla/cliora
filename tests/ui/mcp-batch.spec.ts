import type { Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { expect, test } from './sharedPage';

async function review(page: Page, mode: 'partial' | 'preview' | 'conflict') {
  await page.addInitScript(mock as (theme: string) => Promise<void>, 'dark');
  await page.addInitScript(installPromptFixtureBridge);
  await page.goto('/');
  await page.evaluate(mode => {
    const host = window as any;
    const invoke = host.__TAURI_INTERNALS__.invoke;
    host.__captureMcpConflict = mode === 'conflict';
    host.batch = { writes: [], previews: [], resume: null };
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'preview_mcp_draft') {
        host.batch.previews.push(args);
        if (mode === 'preview' && args.draft.name === 'second') throw new Error('需要修正路径');
      }
      if (command !== 'commit_mcp_draft') return invoke(command, args);
      const index = host.batch.writes.push(args);
      if (mode === 'partial' && index === 1) {
        await new Promise<void>(resolve => { host.batch.resume = resolve; });
        const saved = await invoke(command, args);
        saved.targets[1] = { ...saved.targets[1], status: 'failed', detail: '目标暂时不可写' };
        return saved;
      }
      return invoke(command, args);
    };
  }, mode);
  await page.locator('.nav').getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('tab', { name: /^MCP/ }).click();
  await page.getByRole('button', { name: '新建 MCP', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '新建 MCP' });
  await dialog.getByRole('button', { name: '粘贴导入' }).click();
  await dialog.getByRole('textbox', { name: '粘贴 MCP JSON' }).fill(JSON.stringify({ mcpServers: {
    first: { command: 'npx', args: ['--api-key', 'fixture-secret-value', 'tool'] },
    second: { command: 'uvx', args: ['docs'] },
  } }));
  await dialog.getByRole('button', { name: '批量导入 2 项' }).click();
  const batch = page.getByRole('dialog', { name: '审查 MCP 导入' });
  await expect(batch.locator('[data-dialog-save]')).toBeEnabled();
  return batch;
}

test('batch preview failures can be excluded without writing an unchecked CLI or losing the footer', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const batch = await review(page, 'preview');
  const ready = batch.getByRole('button', { name: '只选通过预览的 1 项' });
  await expect(ready).toBeInViewport();
  await expect(batch).toContainText('需要修正路径');
  await expect(batch).not.toContainText('fixture-secret-value');
  await ready.click();
  await expect(batch.getByRole('checkbox', { name: '选择导入 second' })).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).batch.writes)).toHaveLength(0);
  await batch.getByRole('button', { name: '确认导入 1 项' }).click();
  await expect(batch.getByRole('button', { name: '完成', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => (window as any).batch.writes)).toMatchObject([{
    draft: { name: 'first', args: ['--api-key', 'fixture-secret-value', 'tool'] }, targets: [],
  }]);
  await batch.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('batch cancellation preserves choices, writes lock targets, and only the failed destination is retried', async ({ page }) => {
  const batch = await review(page, 'partial');
  const tools = batch.getByRole('region', { name: /分发到 CLI/ }).getByRole('checkbox');
  await tools.nth(0).check();
  await tools.nth(1).check();
  await expect(batch).toContainText(/全局配置.*Codex.*Claude/);
  const name = batch.getByRole('textbox', { name: '第 1 项的导入名称' });
  await name.fill('revised');
  await batch.locator('.guide-dialog-close').click();
  await expect(page.getByText('放弃未保存修改？', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tools.nth(0)).toBeChecked();
  await expect(tools.nth(1)).toBeChecked();
  await expect(name).toHaveValue('revised');
  await batch.getByRole('button', { name: '预览选中的 2 项' }).click();
  await batch.getByRole('button', { name: '确认导入 2 项' }).click();
  await expect(batch).toContainText('正在写入 1 / 2');
  await expect(tools.nth(1)).toBeDisabled();
  await expect(batch.locator('.guide-dialog-close')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+s');
  await expect(batch).toBeVisible();
  expect(await page.evaluate(() => (window as any).batch.writes)).toHaveLength(1);
  await page.evaluate(() => (window as any).batch.resume());
  await expect(batch).toContainText('已完成 1 / 2');
  await expect(batch.locator('[data-status="failed"]')).toContainText(/Claude.*目标暂时不可写/);
  await expect(batch.locator('[data-status="written"]')).toHaveCount(3);
  await batch.getByRole('button', { name: '预览选中的 1 项' }).click();
  await batch.getByRole('button', { name: '确认导入 1 项' }).click();
  await expect(batch.locator('[data-status="written"]')).toHaveCount(4);
  await expect(batch).not.toContainText('目标暂时不可写');
  const { writes, previews } = await page.evaluate(() => {
    const { writes, previews } = (window as any).batch;
    return { writes, previews };
  });
  expect(writes).toHaveLength(3);
  expect(writes[2].draft).toMatchObject({ id: 'capture-revised', expectedVersion: 1 });
  expect(writes[2].targets).toHaveLength(1);
  expect(writes[2].targets[0]).toMatchObject({ toolId: writes[0].targets[1].toolId, previewToken: 'capture-preview' });
  expect(previews.at(-1).targets.map((item: any) => item.toolId)).toEqual([writes[0].targets[1].toolId]);
  await batch.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a new target invalidates every replace consent and comparison text stays masked', async ({ page }) => {
  const batch = await review(page, 'conflict');
  const tools = batch.getByRole('region', { name: /分发到 CLI/ }).getByRole('checkbox');
  await tools.first().check();
  await batch.getByRole('button', { name: '预览选中的 2 项' }).click();
  const replace = batch.getByRole('checkbox', { name: /明确替换/ });
  await expect(replace).toHaveCount(2);
  await expect(batch).not.toContainText('fixture-secret-value');
  const confirm = batch.getByRole('button', { name: '确认导入 2 项' });
  await expect(confirm).toBeDisabled();
  await replace.first().check();
  await replace.last().check();
  await expect(confirm).toBeEnabled();
  await tools.nth(1).check();
  await expect(confirm).toHaveCount(0);
  await batch.getByRole('button', { name: '预览选中的 2 项' }).click();
  await expect(confirm).toBeDisabled();
  await expect(replace.first()).not.toBeChecked();
  await expect(replace.last()).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).batch.writes)).toHaveLength(0);
});
