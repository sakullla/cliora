import { test, expect } from './sharedPage';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';

test('CLI management finds IDs across names, follows keyboard focus and links past long lists to custom agents', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    const writes = win.visibilityWrites = [] as string[][];
    ipc.invoke = async (command: string, args: any) => {
      if (command !== 'list_cli_adapters' && command !== 'set_registered_managed_tools') return invoke(command, args);
      const result = await invoke('list_cli_adapters', {});
      if (command === 'set_registered_managed_tools') writes.push(args.managedIds);
      return {
        ...result,
        registered: [...result.registered, ...Array.from({ length: 32 }, (_, i) => ({
          ...result.registered[0], id: 'word_processor_' + i, name: 'Shared Editor ' + i,
        }))],
        managedIds: writes.at(-1) ?? result.managedIds,
        preservedUnknown: [{ id: 'retired_adapter', profileCount: 2 }],
      };
    };
  });
  await page.setViewportSize({ width: 790, height: 480 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('[data-category=tools]').click();
  const group = page.locator('#settings-managed');
  const field = group.getByRole('searchbox');
  const first = group.getByRole('switch').first();
  await expect(group.getByRole('switch')).toHaveCount(33);
  await field.fill('retired');
  await expect(group).toContainText('保留 2 份配置');
  await expect(group.getByRole('switch')).toHaveCount(0);
  await field.fill('Shared processor_');
  await expect(group.getByRole('switch')).toHaveCount(32);
  await expect(group.locator('.managed-tool-row').first().locator('mark')).toHaveText(['Shared', 'processor_']);
  await group.getByRole('radio', { name: /未启用/ }).click();
  await field.press('Enter');
  await expect(first).toBeFocused();
  await first.press('End');
  const last = group.getByRole('switch').last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  const writes = () => page.evaluate(() => (window as any).visibilityWrites);
  expect(await writes()).toEqual([]);
  await last.press('Space');
  await expect(group.getByRole('switch')).toHaveCount(31);
  expect(await writes()).toEqual([['codex', 'word_processor_31']]);
  await expect(last).toBeFocused();
  await last.press('Home');
  await expect(first).toBeFocused();
  const top = await group.locator('.managed-head').boundingBox();
  expect((await first.boundingBox())!.y).toBeGreaterThan(top!.y + top!.height);
  await first.press('/');
  await expect(field).toBeFocused();
  await field.fill('wrong name');
  await group.getByRole('button', { name: '清除筛选' }).click();
  await expect(group.getByRole('switch')).toHaveCount(33);
  await expect(field).toBeFocused();
  await group.getByRole('button', { name: '自定义 Agent', exact: true }).click();
  const agents = page.locator('#acp-custom-agents-settings');
  await expect(agents).toBeFocused();
  await expect(agents).toBeInViewport();
});
