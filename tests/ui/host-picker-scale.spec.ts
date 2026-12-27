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

test('no host and three hosts need no sections, and this device stays first', async ({ page }) => {
  await install(page, { count: 0 });
  await openPicker(page);
  await expect(options(page)).toHaveCount(1);
  await expect(options(page)).toHaveAttribute('aria-selected', 'true');
  await expect(picker(page).getByRole('button', { name: '管理远程主机…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger(page)).toBeFocused();
  await page.evaluate(() => {
    (window as any).__scale.hosts.push(...['alpha', 'beta', 'gamma'].map((name) => ({ id: name, name, host: `${name}.example`, port: 22, user: 'dev', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 })));
    window.dispatchEvent(new Event('cliora:remote-targets-changed'));
  });
  await openPicker(page);
  await expect(options(page)).toHaveCount(4);
  await expect(options(page).first()).toContainText('本机');
  await options(page).filter({ hasText: 'beta' }).click();
  await expect(trigger(page)).toHaveAccessibleName('运行位置：beta');
  // With everything in view the host just used is not listed twice.
  await openPicker(page);
  await expect(options(page)).toHaveCount(4);
});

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

test('500 hosts are never read, probed or rendered one by one', async ({ page }) => {
  await install(page, { count: 500 });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  // Start-up and both pages: no command names a host while this device is selected.
  const named = () => page.evaluate(() => (window as any).__scale.calls.filter((call: any) => call.args.targetId && call.args.targetId !== 'local').map((call: any) => `${call.command}:${call.args.targetId}`) as string[]);
  expect(await named()).toEqual([]);
  expect((await calls(page)).filter((command) => command === 'list_remote_targets').length).toBeLessThanOrEqual(4);

  await clearCalls(page);
  await openPicker(page);
  for (const key of ['End', 'PageUp', 'Home']) { await page.keyboard.press(key); await expect(options(page).count()).resolves.toBeLessThanOrEqual(30); }
  await page.keyboard.type('a');
  await expect(options(page).count()).resolves.toBeLessThanOrEqual(30);
  // Deliberate window: nothing polls behind an open picker.
  await page.waitForTimeout(400);
  expect((await calls(page)).filter((command) => command.includes('remote'))).toEqual([]);
  await page.keyboard.press('Escape');

  // Switching talks to the chosen host only, and re-reads the list at most once.
  await picker(page).getByRole('combobox').fill('web-007');
  await page.keyboard.press('Enter');
  await expect(trigger(page)).toHaveAccessibleName('运行位置：web-007');
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  // The switcher names the host one frame before the pages move to it.
  await expect.poll(async () => (await named()).length).toBeGreaterThan(0);
  expect([...new Set((await named()).map((call) => call.split(':')[1]))]).toEqual(['host-7']);
  expect((await calls(page)).filter((command) => command === 'list_remote_targets').length).toBeLessThanOrEqual(2);
});

test('opening the picker costs the same for 3 and 500 hosts', async ({ page }) => {
  const measure = async () => {
    const samples: number[] = [];
    for (let run = 0; run < 7; run += 1) {
      samples.push(await page.evaluate(async () => {
        const button = document.querySelector<HTMLButtonElement>('.sidebar-host .host-switcher-trigger')!;
        const started = performance.now();
        button.click();
        while (!document.querySelector('[data-host-picker] [role="option"]')) await new Promise((resolve) => setTimeout(resolve));
        document.querySelector<HTMLElement>('[data-host-picker]')!.getBoundingClientRect();
        return performance.now() - started;
      }));
      await page.keyboard.press('Escape');
      await expect(picker(page)).toHaveCount(0);
    }
    return samples.sort((a, b) => a - b)[3];
  };
  await install(page, { count: 3 });
  const few = await measure();
  await page.evaluate(() => {
    const { hosts } = (window as any).__scale;
    hosts.push(...Array.from({ length: 497 }, (_, index) => ({ ...hosts[0], id: `more-${index}`, name: `more ${index}` })));
    window.dispatchEvent(new Event('cliora:remote-targets-changed'));
  });
  await openPicker(page);
  await expect(options(page).nth(8)).toBeVisible();
  await page.keyboard.press('Escape');
  const many = await measure();
  test.info().annotations.push({ type: 'open', description: `3 hosts ${few.toFixed(1)}ms, 500 hosts ${many.toFixed(1)}ms` });
  console.log(`host picker open (median of 7): 3 hosts ${few.toFixed(1)}ms, 500 hosts ${many.toFixed(1)}ms`);
  // A list that rendered every host took hundreds of milliseconds; the margin absorbs a busy machine.
  expect(many - few).toBeLessThan(60);
});

test('the folded menu has one host line, and quick jump opens the same picker', async ({ page }) => {
  await install(page, { count: 500, folded: true, current: 'host-3' });
  const menuButton = page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '菜单', exact: true });
  // A starting terminal takes the focus once. Let it, so that it cannot do so after the picker closes.
  await expect(page.locator('.xterm-helper-textarea').first()).toBeFocused();
  await menuButton.click();
  const menu = page.getByRole('menu', { name: '菜单', exact: true });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(0);
  const line = menu.getByRole('menuitem', { name: /^运行位置：名称特别长/ });
  await expect(line).toHaveCount(1);
  expect((await menu.boundingBox())!.width).toBeLessThanOrEqual(400);
  await line.click();
  await expect(menu).toHaveCount(0);
  await expect(picker(page).getByRole('combobox')).toBeFocused();
  await expect(active(page)).toContainText('名称特别长');
  await page.keyboard.press('Escape');
  await expect(menuButton).toBeFocused();

  // A host's address finds the one quick-jump entry; there is no entry per host.
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-command-palette]');
  await palette.getByRole('combobox').fill('198.51.100.77');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(palette).toHaveCount(0);
  await expect(picker(page).getByRole('combobox')).toBeFocused();
  await page.keyboard.type('198.51.100.77');
  await expect(options(page)).toHaveCount(2);
  await page.keyboard.press('Enter');
  // That host has no session, so the workbench shows its launcher beside the open navigation.
  await expect(trigger(page)).toHaveAccessibleName('运行位置：queue-077');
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
const pickerSizes = [
  [720, 'relaxed', 'light', 'en'], [1280, 'standard', 'light', 'zh'], [1920, 'compact', 'light', 'en'],
  [720, 'compact', 'dark', 'zh'], [1280, 'relaxed', 'dark', 'en'], [1920, 'standard', 'dark', 'zh'],
] as const;
for (const [width, density, theme, language] of process.env.CLIORA_HOST_SHOTS ? pickerSizes : pickerSizes.slice(0, 3)) {
  test(`the picker and host settings fit at ${width}px, ${density}, ${theme}, ${language}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 720 ? 560 : 800 });
    await install(page, { count: 500, density, theme, language, current: 'host-3', pins: ['host-4'], recents: ['host-1', 'host-2'] });
    // Below 761px the sidebar is a top bar and the launcher has its own switcher for the same picker.
    await page.locator('.host-switcher-trigger:visible').last().click();
    await expect(active(page)).toBeVisible();
    const row = { compact: 28, standard: 32, relaxed: 36 }[density];
    expect((await active(page).boundingBox())!.height).toBe(row);
    const box = (await picker(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(width === 720 ? 560 : 800);
    await page.keyboard.press('Home');
    // Every row keeps its name readable and its parts apart, long names and IPv6 included.
    const faults = await options(page).evaluateAll((rows) => rows.flatMap((row) => {
      const right = row.getBoundingClientRect().right;
      const parts = [...row.children].map((part) => part.getBoundingClientRect());
      const name = row.querySelector('strong')!;
      const bad = name.getBoundingClientRect().width < Math.min(name.scrollWidth, 80) || parts.some((part, index) => part.right > right + 1 || (index > 0 && part.left < parts[index - 1].right - 1));
      return bad ? [row.textContent] : [];
    }));
    expect(faults).toEqual([]);
    const shot = process.env.CLIORA_HOST_SHOTS;
    if (shot) await page.screenshot({ path: `${shot}/picker-${width}-${density}-${theme}-${language}.png` });
    await picker(page).getByRole('button').last().click();
    const panel = page.locator('#remote-ssh-settings');
    const first = panel.locator('li[data-connection]').first();
    await expect(first).toBeVisible();
    expect((await first.boundingBox())!.height).toBe({ compact: 36, standard: 40, relaxed: 44 }[density]);
    await panel.locator('li[data-connection]').nth(3).hover();
    expect(await first.evaluate((node) => {
      for (let box = node.parentElement; box; box = box.parentElement) if (getComputedStyle(box).overflowX !== 'visible' && box.scrollWidth > box.clientWidth) return box.className;
      return '';
    })).toBe('');
    if (shot) await page.screenshot({ path: `${shot}/settings-${width}-${density}-${theme}-${language}.png` });
  });
}
