import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

type Options = { count: number; density?: 'compact' | 'standard' | 'relaxed'; theme?: 'light' | 'dark'; language?: 'zh' | 'en'; folded?: boolean; current?: string; pins?: string[]; recents?: string[] };

/** Fictional hosts on documentation addresses. A few of the first ones carry the awkward cases. */
async function install(page: Page, options: Options) {
  await page.addInitScript((options) => {
    const purposes = ['api', 'web', 'build', 'data', 'cache', 'queue'];
    const hosts = Array.from({ length: options.count }, (_, index) => ({
      id: `host-${index}`, name: `${purposes[index % 6]}-${String(index).padStart(3, '0')}`, host: `198.51.100.${index % 250}`, port: index % 7 === 0 ? 2222 : 22,
      user: index % 3 ? 'deploy' : 'ops', authMethod: index % 2 ? 'password' : 'key', identityFile: null, sshConfig: null, defaultPath: index % 5 ? null : '/srv/app', enabled: true, createdAt: 1, updatedAt: 1,
    }));
    if (options.count > 10) {
      Object.assign(hosts[1], { name: '同名主机', host: '192.0.2.10' });
      Object.assign(hosts[2], { name: '同名主机', host: '192.0.2.20' });
      Object.assign(hosts[3], { name: '名称特别长的预发布环境数据处理与报表导出服务器-华东二区-备用节点-long-name-for-truncation' });
      Object.assign(hosts[4], { name: 'ipv6-node', host: '2001:db8:85a3::8a2e:370:7334', port: 2222 });
      Object.assign(hosts[5], { name: 'retired-node', enabled: false });
    }
    const state = { hosts, calls: [] as Array<{ command: string; args: Record<string, unknown> }>, failTest: false };
    if (!localStorage.getItem('fixture:installed')) {
      localStorage.setItem('fixture:installed', '1');
      if (options.current) localStorage.setItem('cliora:remote-target', options.current);
      if (options.density) localStorage.setItem('cliora:interface-density', options.density);
      if (options.folded) localStorage.setItem('cliora:workbench-rail-slim', 'true');
      if (options.pins) localStorage.setItem('cliora:host-pins', JSON.stringify(options.pins));
      if (options.recents) localStorage.setItem('cliora:host-recents', JSON.stringify(options.recents));
    }
    const tool = { id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', launch: { state: 'available', reason: '' } };
    Object.assign(window, {
      isTauri: true, __scale: state, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          state.calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: options.theme ?? 'light', language: options.language ?? 'zh', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: [tool], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return structuredClone(state.hosts);
          if (command === 'list_remote_saved_passwords') return (args.targetIds as string[]).filter((id) => Number(id.slice(5)) % 4 === 1);
          if (command === 'delete_remote_target') { state.hosts.splice(state.hosts.findIndex((host) => host.id === args.id), 1); return null; }
          if (command === 'test_remote_target') { if (state.failTest) throw { message: '连接被拒绝', action: '检查主机地址。', remote: { reason: 'connect' } }; return { reachable: true, system: 'Linux fixture' }; }
          if (command === 'list_remote_directories') return { parent: args.parent, items: [], truncated: false };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          // The folded sidebar belongs to a workbench with a session.
          if (command === 'list_workbench_sessions' && options.folded) return [{ id: 's1', toolId: 'codex', projectId: 'remote:p1', directory: '/srv/app', mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
          if (command === 'list_remote_projects' && options.folded) return [{ id: 'p1', targetId: 'host-3', name: 'app', path: '/srv/app', preferredTool: 'codex', updatedAt: 1 }];
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
          return command === 'plugin:event|listen' ? 0 : [];
        },
      },
    });
  }, options);
  await page.goto('/');
  await expect(options.folded ? page.locator('.nav-menu') : page.locator('[data-workbench-launcher]')).toBeVisible();
}

const picker = (page: Page) => page.locator('[data-host-picker]');
const options = (page: Page) => picker(page).getByRole('option');
const active = (page: Page) => picker(page).locator('[role="option"][data-active]');
const trigger = (page: Page) => page.locator('.sidebar-host .host-switcher-trigger');
async function openPicker(page: Page) {
  await trigger(page).click();
  await expect(picker(page).getByRole('combobox')).toBeFocused();
}
/** Commands naming a remote host, or all commands, sent since the counter was cleared. */
const calls = (page: Page) => page.evaluate(() => (window as any).__scale.calls.map((call: any) => call.command) as string[]);
const clearCalls = (page: Page) => page.evaluate(() => { (window as any).__scale.calls = []; });
/** The active option is inside the list's visible box. */
async function expectActiveInView(page: Page) {
  await expect.poll(() => active(page).evaluate((row) => {
    const box = row.getBoundingClientRect();
    const list = row.closest('[role="listbox"]')!.getBoundingClientRect();
    return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
  })).toBe(true);
}
async function openHostSettings(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '远程主机', exact: true }).click();
  const panel = page.locator('#remote-ssh-settings');
  await expect(panel.locator('li[data-connection]').first()).toBeVisible();
  return panel;
}

test('500 hosts: search, keyboard, pins, recents and focus return', async ({ page }) => {
  await install(page, { count: 500, current: 'host-420', recents: ['host-7', 'host-8', 'host-9', 'host-10', 'host-11', 'host-12', 'gone'] });
  await expect(trigger(page)).toHaveAccessibleName('运行位置：api-420');
  await openPicker(page);
  await expect(active(page)).toContainText('api-420');
  await expect(active(page)).toHaveAttribute('aria-selected', 'true');
  await expect(picker(page).locator('[data-section="recent"]')).toHaveCount(5);
  // The workbench has just listed this host's folder, which is a result; the others have none.
  await expect(active(page)).toContainText('连接正常');
  await expect(picker(page).locator('[data-section="recent"][data-host-id="host-8"]')).toContainText('未测试');

  await test.step('name, address and user all match, and a clear empty result says so', async () => {
    const search = picker(page).getByRole('combobox');
    for (const [query, name] of [['build-128', 'build-128'], ['192.0.2.20', '同名主机'], ['2001:db8:85a3', 'ipv6-node'], ['[2001:db8:85a3::8a2e:370:7334]:2222', 'ipv6-node']]) {
      await search.fill(query);
      await expect(options(page)).toHaveCount(1);
      await expect(options(page)).toContainText(name);
      await expect(active(page)).toHaveCount(1);
    }
    await search.fill('同名主机');
    await expect(options(page)).toHaveCount(2);
    await expect(options(page).nth(0)).toContainText('192.0.2.10');
    await expect(options(page).nth(1)).toContainText('192.0.2.20');
    await search.fill('ops');
    await expect(picker(page).getByRole('status')).toHaveText('167 台');
    // A disabled host cannot be chosen, so it is not offered.
    await search.fill('retired');
    await expect(options(page)).toHaveCount(0);
    await expect(picker(page)).toContainText('没有匹配的主机');
    // Escape clears the search first and closes on the second press.
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(active(page)).toContainText('api-420');
  });

  await test.step('arrow keys, paging and the ends keep the active host in view', async () => {
    await page.keyboard.press('End');
    await expect(active(page)).toContainText('web-499');
    await expectActiveInView(page);
    for (let index = 0; index < 15; index += 1) await page.keyboard.press('ArrowUp');
    await expectActiveInView(page);
    await page.keyboard.press('PageUp');
    await expectActiveInView(page);
    await page.keyboard.press('Home');
    await expect(active(page)).toContainText('本机');
    await expectActiveInView(page);
    expect(await picker(page).getByRole('combobox').getAttribute('aria-activedescendant')).toBe(await active(page).getAttribute('id'));
  });

  await test.step('a pin is kept by id, leads the list and can be undone from the keyboard', async () => {
    await picker(page).getByRole('combobox').fill('data-009');
    await page.keyboard.press('Alt+Enter');
    await page.keyboard.press('Escape');
    await expect(picker(page).locator('[data-section="pinned"]')).toHaveCount(1);
    await expect(picker(page).locator('[data-section="pinned"]')).toContainText('data-009');
    await expect(picker(page).locator('[data-section="recent"]').filter({ hasText: 'data-009' })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('cliora:host-pins'))).toBe('["host-9"]');
    // The id of a host that no longer exists was dropped when the list was read.
    expect(await page.evaluate(() => localStorage.getItem('cliora:host-recents'))).not.toContain('gone');
  });

  await test.step('Tab reaches host management, then leaves to the trigger', async () => {
    await page.keyboard.press('Tab');
    await expect(picker(page).getByRole('button', { name: '管理远程主机…' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(picker(page)).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
  });

  await test.step('Enter switches and the choice becomes the most recent host', async () => {
    await page.keyboard.press('ArrowDown');
    await picker(page).getByRole('combobox').fill('cache-100');
    await page.keyboard.press('Enter');
    await expect(trigger(page)).toHaveAccessibleName('运行位置：cache-100');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:host-recents')!)[0])).toBe('host-100');
    // Clicking the open picker's own trigger closes it.
    await openPicker(page);
    await trigger(page).click();
    await expect(picker(page)).toHaveCount(0);
  });
});

test('host settings search, filter and test 500 hosts with a bounded list', async ({ page }) => {
  await install(page, { count: 500, pins: ['host-6'], recents: ['host-6'] });
  await clearCalls(page);
  const panel = await openHostSettings(page);
  const rows = panel.locator('li[data-connection]');
  await expect(panel.getByText('共 500 台主机')).toBeVisible();
  expect(await rows.count()).toBeLessThanOrEqual(40);
  await expect(panel.locator('li').filter({ hasText: '192.0.2.10' })).toContainText('已保存密码');
  // Passwords are looked up in one call for the hosts on screen, never for all 500.
  const lookups = () => page.evaluate(() => (window as any).__scale.calls.filter((call: any) => call.command === 'list_remote_saved_passwords').map((call: any) => call.args.targetIds.length) as number[]);
  expect(await lookups()).toHaveLength(1);
  expect((await lookups())[0]).toBeLessThanOrEqual(20);
  expect((await calls(page)).filter((command) => command === 'test_remote_target')).toEqual([]);
  // What follows the list is still within one screen of it.
  expect((await panel.locator('ul').first().locator('..').boundingBox())!.height).toBeLessThanOrEqual(560);

  const filters = panel.getByRole('group', { name: '按连接状态筛选' });
  await filters.getByRole('button', { name: /已停用/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('retired-node');
  await filters.getByRole('button', { name: /^全部/ }).click();

  const search = panel.getByRole('textbox', { name: '搜索主机' });
  await search.fill('api-300');
  await expect(rows).toHaveCount(1);
  await rows.getByRole('button', { name: '测试连接' }).click();
  await expect(rows).toContainText('连接成功 · Linux fixture');
  await page.evaluate(() => { (window as any).__scale.failTest = true; });
  await search.fill('api-306');
  await rows.getByRole('button', { name: '测试连接' }).click();
  await expect(rows).toContainText('连接被拒绝');
  await search.fill('');
  await filters.getByRole('button', { name: /连接失败/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('api-306');
  await filters.getByRole('button', { name: /^全部/ }).click();

  await test.step('editing comes back to the same row, and the arrow keys move between rows', async () => {
    await search.fill('data-4');
    await panel.getByRole('button', { name: '编辑 data-453', exact: true }).click();
    await panel.getByRole('form').getByRole('button', { name: '取消', exact: true }).click();
    const edit = panel.getByRole('button', { name: '编辑 data-453', exact: true });
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
    // Returning from editing keeps the search. Escape restores the complete
    // list at this host so the next arrow can move outside the search.
    await expect(search).toHaveValue('data-4');
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByRole('button', { name: '编辑 data-459', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(edit).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByRole('button', { name: '编辑 cache-454', exact: true })).toBeFocused();
    await page.keyboard.press('End');
    await expect(panel.getByRole('button', { name: '编辑 web-499', exact: true })).toBeFocused();
    // The whole list is one row in the Tab order.
    expect(await rows.locator('button[tabindex="0"]').count()).toBe(5);
  });

  await test.step('deleting a host clears its pin and recent use and hands the focus on', async () => {
    await search.fill('00');
    await panel.getByRole('button', { name: '删除 api-006', exact: true }).click();
    await page.getByRole('dialog', { name: '删除主机“api-006”？' }).getByRole('button', { name: '删除', exact: true }).click();
    await expect(panel.getByRole('button', { name: '删除 web-007', exact: true })).toBeFocused();
    expect(await page.evaluate(() => [localStorage.getItem('cliora:host-pins'), localStorage.getItem('cliora:host-recents')])).toEqual(['[]', '[]']);
  });

  // The results learned here show in the picker without checking anything again.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '设置' })).toHaveCount(0);
  await openPicker(page);
  await page.keyboard.type('api-30');
  await expect(options(page).filter({ hasText: 'api-300' })).toContainText('连接正常');
  await expect(options(page).filter({ hasText: 'api-306' })).toContainText('连接失败');
});

// Exercise each row height once, with the longest labels at the narrowest width.
// The optional screenshot gallery still includes both themes at each width.
