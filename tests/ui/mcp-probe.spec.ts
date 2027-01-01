import { installConfigurationWorkspace } from './configuration-workspace-fixture';
import { expect, test } from './sharedPage';

test('manual MCP discovery stops queued probes and mounts only one page of a large inventory', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    host.probes = [];
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'list_mcp_definitions') return [];
      if (command === 'list_native_mcp') return { issues: [], entries: ['docs', 'alpha', 'beta', 'gamma'].map(name => ({
        name, transport: 'stdio', command: 'fixture', args: [], cwd: '', url: '', env: {}, headers: {},
        enabled: true, inLibrary: false, protectedValues: false,
      })) };
      if (command === 'probe_mcp_server') {
        await new Promise(resolve => host.probes.push({ target: args.target, resolve }));
        return {
          ok: true, serverName: args.target.name, latencyMs: 15, transport: 'stdio', estimatedContextTokens: 4032,
          checkedAt: 1000, estimatedContextIsApproximate: true,
          tools: Array.from({ length: 400 }, (_, index) => ({
            name: 'tool_' + index, parameters: [index === 360 ? 'destination' : 'path'], description: 'search', schemaBytes: 44,
          })),
        };
      }
      return invoke(command, args);
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await page.getByText('docs', { exact: true }).first().click();
  const all = page.getByRole('button', { name: '批量探测连接' });
  const batch = page.getByRole('dialog', { name: '批量探测 MCP 连接' });
  const count = () => page.evaluate(() => (window as any).probes.length);
  await expect(all).toBeEnabled();
  await all.click();
  await expect(batch.getByRole('button', { name: /查看将执行的内容/ })).toHaveCount(0);
  expect(await count()).toBe(0);
  await batch.getByRole('button', { name: '开始探测 (4)' }).click();
  await expect.poll(count).toBe(2);
  await batch.getByRole('button', { name: '停止后续探测' }).click();
  await page.evaluate(() => (window as any).probes.forEach((item: any) => item.resolve()));
  await expect(batch.getByText('正常 2 项，失败 0 项，未测 2 项')).toBeVisible();
  expect(await count()).toBe(2);
  await batch.getByRole('button', { name: '完成' }).click();
  await expect(all).toBeFocused();
  const panel = page.getByRole('region', { name: '运行时连接探测' });
  await expect(panel).toContainText('400 个工具');
  await expect(panel).toContainText('4,032 Token');
  const list = panel.getByRole('listitem', { includeHidden: true });
  await expect(list).toHaveCount(0);
  await panel.locator('summary').click();
  await expect(list).toHaveCount(24);
  await panel.getByRole('button', { name: '下一页' }).click();
  await expect(list.first()).toContainText('tool_24');
  await panel.getByLabel('搜索工具、参数或描述').fill('destination');
  await expect(list).toHaveCount(1);
  await expect(list).toContainText('tool_360');
  await panel.locator('summary').click();
  await expect(list).toHaveCount(0);
  expect(await count()).toBe(2);
});
