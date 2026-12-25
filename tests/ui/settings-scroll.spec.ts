import { expect, test } from './sharedPage';
import { openHome } from './loadApp';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';
import { expectToastClear } from './toastCover';

test('settings modal keeps wheel inside the active category, searches across categories, and peels Escape in layers', async ({ page }) => {
  await page.addInitScript(() => {
    let managed = ['codex', 'claude_code'];
    let theme = 'light';
    const icons: Record<string, string> = {};
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', kimi_code: 'Kimi Code' };
    const bootstrap = () => ({
      preferences: { schema_version: 1, managed_tools: managed, theme, remote_ssh_enabled: true, tool_icons: { ...icons } },
      tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })),
    });
    const catalog = () => ({
      registered: Object.entries(names).map(([id, name]) => ({
        id,
        name,
        interfaceFormats: ['openai_chat'],
        launchForm: 'terminal',
        yoloAvailable: true,
        nativeConfig: { state: 'available', reason: '' },
        launch: { state: 'available', reason: '' },
        resume: { state: 'available', reason: '' },
        resources: { state: 'available', reason: '' },
        history: { state: 'available', reason: '' },
      })),
      managedIds: managed,
      preservedUnknown: [{ id: 'legacy_cli', profileCount: 2 }],
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap' || command === 'set_language') return bootstrap();
          if (command === 'set_theme') { theme = String(args.theme); return bootstrap(); }
          if (command === 'set_tool_icon') {
            if (args.dataUrl) icons[args.toolId] = String(args.dataUrl);
            else delete icons[args.toolId];
            return bootstrap();
          }
          if (command === 'list_cli_adapters' || command === 'set_registered_managed_tools') {
            if (command === 'set_registered_managed_tools') managed = args.managedIds ?? managed;
            return catalog();
          }
          if (command === 'get_launch_settings') {
            return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal', presets: [] };
          }
          if (command === 'get_tray_status') return { available: true, error: null };
          if (command === 'plugin:app|version') return '0.4.131';
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });

  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();

  // Mod+, opens the centered modal without replacing the underlying page or title.
  await page.keyboard.press('ControlOrMeta+Comma');
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  await expect.poll(() => page.title()).toBe('首页 · Cliora');

  const categories = modal.getByRole('tablist', { name: '设置分类' });
  expect(await categories.getByRole('tab').evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('aria-label')))).toEqual([
    '通用', 'CLI 工具', '终端与启动', '工作树', '远程主机', '手机远程控制', '同步与备份',
  ]);
  const general = categories.getByRole('tab', { name: '通用', exact: true });
  await expect(general).toHaveAttribute('aria-selected', 'true');

  // Wheel at the top or bottom boundary stays inside the current category instead of jumping tabs.
  await modal.locator('#app-update').hover();
  for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 240);
  await expect(general).toHaveAttribute('aria-selected', 'true');
  for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, -240);
  await expect(general).toHaveAttribute('aria-selected', 'true');

  // Cross-category instant search finds YOLO under Terminal & launch, and no-match is recoverable.
  const search = modal.getByRole('searchbox', { name: '搜索设置' });
  await search.fill('zzzz-no-match');
  await expect(modal.getByText('没有找到相关设置')).toBeVisible();
  await modal.getByRole('button', { name: '清空搜索' }).last().click();
  await expect(search).toHaveValue('');

  await search.fill('YOLO');
  await expect(modal.getByRole('region', { name: '设置搜索结果' }).getByText('终端与启动', { exact: true })).toBeVisible();
  // First Escape clears the search query while keeping the modal open.
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(modal).toBeVisible();

  // Selecting a search hit jumps straight to its category, clears the query, and highlights the target anchor.
  await search.fill('YOLO');
  await search.press('Enter');
  await expect(categories.getByRole('tab', { name: '终端与启动', exact: true })).toHaveAttribute('aria-selected', 'true');
  const terminalGroup = modal.locator('#settings-terminal');
  await expect(terminalGroup).toBeVisible();
  await expect(terminalGroup).toHaveAttribute('data-flash-anchor', 'true');
  const flashStyle = await terminalGroup.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { boxShadow: cs.boxShadow, animationName: cs.animationName };
  });
  expect(flashStyle.boxShadow).not.toBe('none');
  expect(flashStyle.animationName).toBe('none');

  // Unified CLI tools list: enable switch + inline custom icon upload/validation/restore, no second <details>.
  await categories.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  await expect(modal.locator('details.icon-settings')).toHaveCount(0);
  const codexRow = modal.locator('.managed-tool-row').filter({ hasText: 'Codex' });
  await expect(codexRow.getByRole('switch', { name: 'Codex' })).toBeChecked();
  await expect(codexRow.getByRole('button', { name: '恢复默认' })).toHaveCount(0);
  await expect(modal.getByText('legacy_cli')).toBeVisible();
  await expect(modal.getByText('保留 2 份配置')).toBeVisible();

  // Reject oversized (>128 KB) icon without replacing the default icon.
  await codexRow.getByLabel('Codex 自定义图标').setInputFiles({
    name: 'too-big.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(130 * 1024, 1),
  });
  await expect(modal.locator('#settings-managed').getByRole('alert')).toContainText('128 KB');
  await expect(codexRow.getByRole('button', { name: '恢复默认' })).toHaveCount(0);

  // Valid PNG updates the icon and reveals Restore default; restoring hides it again.
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII=';
  await codexRow.getByLabel('Codex 自定义图标').setInputFiles({
    name: 'ok.png',
    mimeType: 'image/png',
    buffer: Buffer.from(base64, 'base64'),
  });
  await expect(codexRow.locator('img')).toHaveAttribute('src', `data:image/png;base64,${base64}`);
  await expect(codexRow.getByText('自定义图标')).toBeVisible();
  // Settings toasts render inside the modal top-layer so they stay visible and clickable above the backdrop.
  const modalToast = modal.locator('.toast-stack [role="status"]');
  await expect(modalToast).toBeVisible();
  for (const width of [720, 1160, 1920]) { await page.setViewportSize({ width, height: 820 }); await expectToastClear(page); }
  await page.setViewportSize({ width: 1280, height: 820 });
  await modalToast.getByRole('button', { name: '关闭提示' }).click();
  await expect(modalToast).toHaveCount(0);
  await codexRow.getByRole('button', { name: '恢复默认' }).click();
  await expect(codexRow.getByRole('button', { name: '恢复默认' })).toHaveCount(0);

  // Layered Escape: closing a top confirmation dialog leaves Settings open; next Escape closes Settings.
  await categories.getByRole('tab', { name: '通用', exact: true }).click();
  await modal.getByRole('region', { name: '关闭与托盘', exact: true }).getByRole('button', { name: '完全退出' }).click();
  await expect(page.getByRole('dialog', { name: '完全退出栖点？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '完全退出栖点？' })).toHaveCount(0);
  await expect(modal).toBeVisible();

  // Narrow desktop minimum (720px) and tighter narrow width: horizontal category bar shows edge fade cues without sideways overflow.
  await page.setViewportSize({ width: 720, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 520, height: 760 });
  const nav = modal.getByRole('navigation', { name: '设置分类' });
  const navWrap = nav.locator('..');
  await expect(navWrap).toHaveAttribute('data-fade-right', 'true');
  await nav.evaluate((el) => { el.scrollLeft = el.scrollWidth; el.dispatchEvent(new Event('scroll')); });
  await expect(navWrap).toHaveAttribute('data-fade-left', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
});

test('the selected category is completely visible in the narrow category bar', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 760 });
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  await page.locator('nav button[aria-label="设置"]').click();
  const tabs = page.getByRole('dialog', { name: '设置' }).getByRole('tab');
  // Selected without a pointer or focus moving there, as a deep link does.
  const clear = (tab: ReturnType<typeof tabs.first>) => tab.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const nav = el.closest('nav')!;
    const bar = nav.getBoundingClientRect();
    const fade = 28;
    return box.left >= bar.left + (nav.scrollLeft > 2 ? fade : 0)
      && box.right <= bar.right - (nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2 ? fade : 0);
  });
  for (const tab of [tabs.last(), tabs.first()]) {
    await tab.evaluate((el: HTMLElement) => el.click());
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => clear(tab)).toBe(true);
  }
});

test('opening settings over an unsaved tool configuration draft never prompts to discard changes', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const nameInput = page.getByRole('dialog').getByLabel('配置名称');
  await nameInput.fill('未保存草稿');

  // The draft dialog owns pointer input, so exercise the shell action directly — the same
  // approach the remote-session tests use. Opening Settings must not run canLeave.
  await page.locator('nav button[aria-label="设置"]').dispatchEvent('click');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await expect(page.getByRole('dialog', { name: '放弃未保存修改？' })).toHaveCount(0);

  // One Escape peels Settings; the draft underneath keeps its unsaved text.
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('未保存草稿');

  // A real page transition still asks once — visiting Settings consumed nothing.
  await page.locator('nav button[aria-label="首页"]').dispatchEvent('click');
  const discard = page.getByRole('dialog', { name: '放弃未保存修改？' });
  await expect(discard).toBeVisible();
  await discard.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('未保存草稿');
});

test('in-panel sub-views hand Escape back to the category and Mod+S saves the active form', async ({ page }) => {
  await page.addInitScript(() => {
    const target = { id: 'h1', name: 'fixture', host: 'key.invalid', port: 22, user: 'fixture', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: null, enabled: true, createdAt: 0, updatedAt: 0 };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: [], theme: 'light', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: [], managedIds: [], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_remote_targets') return [{ ...target }];
          if (command === 'list_remote_saved_passwords') return [];
          if (command === 'save_remote_target') {
            const incoming = args.target as typeof target;
            (window as unknown as { __hostSaved?: unknown }).__hostSaved = incoming;
            return { ...target, ...incoming };
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '远程主机', exact: true }).click();
  await page.getByRole('button', { name: '编辑 fixture', exact: true }).click();
  const editor = page.getByRole('region', { name: '编辑主机', exact: true });
  await expect(editor).toBeVisible();
  await expect(page.getByRole('button', { name: '添加主机', exact: true })).toHaveCount(0);

  // Escape inside the sub-view returns to the host list; Settings stays open.
  await editor.getByLabel(/^主机地址/).press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加主机', exact: true })).toBeVisible();

  // The back button does the same, and Mod+S submits the form it frames.
  await page.getByRole('button', { name: '编辑 fixture', exact: true }).click();
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '返回', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: '编辑 fixture', exact: true }).click();
  await editor.getByLabel(/^显示名称/).fill('renamed');
  await page.keyboard.press('Control+s');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __hostSaved?: { name?: string } }).__hostSaved?.name)).toBe('renamed');
  await expect(page.getByRole('region', { name: '编辑主机', exact: true })).toHaveCount(0);

  // Escape precedence: sub-view -> clear search -> close modal.
  await page.getByRole('button', { name: '编辑 renamed', exact: true }).click();
  await expect(editor).toBeVisible();
  const modal = page.getByRole('dialog', { name: '设置' });
  const search = modal.getByRole('searchbox', { name: '搜索设置' });
  await search.fill('YOLO');
  await search.press('Escape');
  // First Escape exits the sub-view while keeping the search query and modal open.
  await expect(search).toHaveValue('YOLO');
  await expect(modal).toBeVisible();
  // Second Escape clears the search query and reveals the host list (sub-view already exited).
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加主机', exact: true })).toBeVisible();
  // Third Escape closes the Settings modal.
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
});

test('CLI tools keeps one opaque sticky row that rows never show through, and focus and search land clear of it', async ({ page }) => {
  await page.addInitScript(() => {
    const names: Record<string, string> = Object.fromEntries(Array.from({ length: 18 }, (_, index) => [`tool_${index}`, `Fixture CLI ${index + 1}`]));
    const managed = Object.keys(names).slice(0, 6);
    // Enough rows below the managed list to scroll that list's sticky row all the way out.
    const customAgents = Array.from({ length: 14 }, (_, index) => ({
      id: `custom-${index}`, name: `Fixture agent ${index + 1}`, command: 'fixture-acp', args: ['--stdio'], cwd: null, env: [], probeCapabilities: true,
      enabled: true, confirmed: true, sourceUrl: null, packageSpec: null, version: '1.0.0', description: null, updatedAt: 0,
    }));
    const bootstrap = () => ({
      preferences: { schema_version: 1, managed_tools: managed, theme: 'light', tool_icons: {} },
      tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })),
    });
    const catalog = () => ({
      registered: Object.entries(names).map(([id, name]) => ({
        id, name, interfaceFormats: [], launchForm: 'terminal', yoloAvailable: true,
        nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' },
        resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
      })),
      managedIds: managed,
      preservedUnknown: [],
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap' || command === 'set_language') return bootstrap();
          if (command === 'list_cli_adapters') return catalog();
          if (command === 'acp_custom_agents_list') return customAgents;
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal', presets: [] };
          if (command === 'get_tray_status') return { available: true, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });

  await page.goto('/');
  for (const viewport of [{ width: 1360, height: 900 }, { width: 720, height: 720 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '设置' });
    await modal.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
    const group = modal.locator('#settings-managed');
    await expect(group.locator('.managed-tool-row')).toHaveCount(18);
    await expect(modal.locator('[data-custom-agent-id]')).toHaveCount(14);
    const scroller = modal.locator('#settings-panel').locator('..');
    const max = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight);
    expect(max, `scrollable at ${viewport.width}px`).toBeGreaterThan(200);

    // Every 4px from top to bottom: whatever part of the sticky row is inside the scroller is opaque and on top.
    const scan = await scroller.evaluate((el) => {
      const result = { bad: [] as string[], stuck: 0, leaving: 0, headHeight: 0 };
      const group = el.querySelector<HTMLElement>('#settings-managed')!;
      const head = group.querySelector<HTMLElement>(':scope > .setting-intro')!;
      const description = group.querySelector<HTMLElement>('.managed-description')!;
      result.headHeight = head.offsetHeight;
      if (head.contains(description)) result.bad.push('description is part of the sticky row');
      const end = el.scrollHeight - el.clientHeight;
      for (let top = 0; top <= end + 3; top += 4) {
        el.scrollTop = Math.min(top, end);
        // Same handler the browser's scroll event runs before the next paint.
        el.dispatchEvent(new Event('scroll'));
        const frame = el.getBoundingClientRect();
        const rect = head.getBoundingClientRect();
        const groupRect = group.getBoundingClientRect();
        if (rect.bottom <= frame.top + 1) continue;
        const style = getComputedStyle(head);
        if (style.opacity !== '1' || style.visibility !== 'visible' || head.hasAttribute('data-pushed')) result.bad.push(`${top}: hidden placeholder`);
        if (!/^rgb\(/.test(style.backgroundColor)) result.bad.push(`${top}: background ${style.backgroundColor}`);
        const from = Math.max(rect.top, frame.top) + 1;
        for (let y = from; y < rect.bottom - 1; y += 4) {
          for (const x of [rect.left + 24, rect.left + rect.width / 2, rect.right - 24]) {
            const hit = document.elementFromPoint(x, y);
            // The group's rounded bottom corners may expose the scroller itself, never a list row.
            if (hit?.closest('.managed-tool-row, .managed-description')) result.bad.push(`${top}: row at ${x},${y}`);
          }
        }
        if (groupRect.top >= frame.top - 0.5) continue;
        if (rect.top >= frame.top - 0.5) {
          result.stuck += 1;
          if (rect.top - frame.top > 1) result.bad.push(`${top}: gap ${rect.top - frame.top} above the sticky row`);
        } else {
          result.leaving += 1;
          // It only moves out with the end of its group, so nothing of the list is left below it.
          if (Math.abs(rect.bottom - groupRect.bottom) > 2) result.bad.push(`${top}: left before its group`);
        }
        if (getComputedStyle(el).maskImage !== 'none') result.bad.push(`${top}: edge fade over the sticky row`);
      }
      return result;
    });
    const label = `${viewport.width}px`;
    expect(scan.bad, label).toEqual([]);
    expect(scan.stuck, `${label} stuck samples`).toBeGreaterThan(20);
    expect(scan.leaving, `${label} leaving samples`).toBeGreaterThan(5);
    expect(scan.headHeight, `${label} sticky row height`).toBeLessThanOrEqual(56);
    await expect(scroller).toHaveAttribute('data-scrolled', 'true');

    // Tabbing backwards from the last switch: every focused control is fully below the sticky row.
    const switches = group.getByRole('switch');
    await switches.last().focus();
    for (let index = 0; index < 40; index += 1) {
      await page.keyboard.press('Shift+Tab');
      const clear = await scroller.evaluate((el) => {
        const active = document.activeElement as HTMLElement;
        const head = el.querySelector('#settings-managed > .setting-intro')!;
        const search = active.matches('#settings-managed input[type="search"], #settings-managed [role="searchbox"]');
        if (!active.closest('.managed-tool-row')) return { search, ok: head.contains(active) && head.getBoundingClientRect().top >= el.getBoundingClientRect().top - 0.5 };
        return { search, ok: active.getBoundingClientRect().top >= head.getBoundingClientRect().bottom - 0.5 };
      });
      expect(clear.ok, `${label} focus step ${index}`).toBe(true);
      if (clear.search) break;
    }
    await expect(group.getByRole('searchbox')).toBeFocused();

    // A settings search hit lands with the title and the filter fully visible.
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const search = modal.getByRole('searchbox', { name: '搜索设置' });
    await search.fill('管理的 CLI');
    await search.press('Enter');
    await expect(group).toHaveAttribute('data-flash-anchor', 'true');
    await expect(group.getByRole('heading', { name: /管理的 CLI/ })).toBeInViewport({ ratio: 1 });
    await expect(group.getByRole('searchbox')).toBeInViewport({ ratio: 1 });

    await scroller.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
    await expect(scroller).not.toHaveAttribute('data-scrolled', 'true');
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
  }
});

test('multi-group settings pages never show a half group header while the next group pushes it out', async ({ page }) => {
  await page.addInitScript(() => {
    const hosts = Array.from({ length: 6 }, (_, index) => ({
      id: `h${index}`, name: `Fixture host ${index + 1}`, host: `host-${index}.invalid`, port: 22, user: 'fixture', authMethod: 'key',
      identityFile: null, sshConfig: null, defaultPath: '/srv/repo', enabled: true, createdAt: 0, updatedAt: 0,
    }));
    const bootstrap = () => ({
      preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true, tool_icons: {} },
      tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap' || command === 'set_language') return bootstrap();
          if (command === 'list_cli_adapters') return { registered: [], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal', presets: [] };
          if (command === 'get_tray_status') return { available: true, error: null };
          if (command === 'list_remote_targets') return hosts;
          if (command === 'list_remote_saved_passwords') return [];
          if (command === 'plugin:app|version') return '0.4.131';
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });

  type Scan = { max: number; headers: number; samples: number; pushed: number; stuck: number; bad: string[]; fadedWhileStuck: number };
  await page.goto('/');
  for (const viewport of [{ width: 1360, height: 720 }, { width: 720, height: 720 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '设置' });
    await expect(modal).toBeVisible();
    const scroller = modal.locator('#settings-panel').locator('..');

    for (const tab of ['通用', '终端与启动', '远程主机']) {
      await modal.getByRole('tab', { name: tab, exact: true }).click();
      await expect(modal.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
      if (tab === '远程主机') await expect(modal.getByText('Fixture host 6')).toBeVisible();
      await expect.poll(() => scroller.evaluate((el) => el.querySelectorAll('.setting-intro').length)).toBeGreaterThan(0);

      // Every 4px from top to bottom: each header is fully inside the viewport, fully above it, or hidden whole.
      const scan: Scan = await scroller.evaluate((el) => {
        const result = { max: el.scrollHeight - el.clientHeight, headers: el.querySelectorAll('.setting-intro').length, samples: 0, pushed: 0, stuck: 0, bad: [] as string[], fadedWhileStuck: 0 };
        const positions = new Set<number>();
        for (let top = 0; top <= result.max; top += 4) positions.add(top);
        positions.add(result.max);
        for (const top of positions) {
          el.scrollTop = top;
          // Same handler the browser's scroll event runs before the next paint.
          el.dispatchEvent(new Event('scroll'));
          const frameTop = el.getBoundingClientRect().top;
          result.samples += 1;
          let stuckHere = false;
          el.querySelectorAll<HTMLElement>('.setting-intro').forEach((intro, index) => {
            const rect = intro.getBoundingClientRect();
            const style = getComputedStyle(intro);
            // Pushed headers are only painted invisible; they never leave the accessibility tree.
            if (style.visibility !== 'visible' || style.display === 'none') result.bad.push(`intro ${index} at scrollTop ${top}: visibility ${style.visibility}`);
            if (intro.hasAttribute('data-pushed')) {
              if (style.opacity !== '0' || style.pointerEvents !== 'none') result.bad.push(`intro ${index} at scrollTop ${top}: pushed but painted`);
              // Only a header that would be half cut is marked; a header that is fully above the edge is left alone.
              if (rect.bottom <= frameTop + 0.5 || rect.top >= frameTop - 0.5) result.bad.push(`intro ${index} at scrollTop ${top}: pushed while not cut`);
              result.pushed += 1;
              return;
            }
            if (style.opacity !== '1') result.bad.push(`intro ${index} at scrollTop ${top}: opacity ${style.opacity}`);
            const whole = rect.top >= frameTop - 0.5;
            const gone = rect.bottom <= frameTop + 0.5;
            if (!whole && !gone) result.bad.push(`intro ${index} at scrollTop ${top}: top ${rect.top - frameTop}, bottom ${rect.bottom - frameTop}`);
            const groupTop = intro.parentElement!.getBoundingClientRect().top;
            if (whole && groupTop < frameTop - 0.5 && rect.top - frameTop <= 1) stuckHere = true;
          });
          if (stuckHere) {
            result.stuck += 1;
            if (getComputedStyle(el).maskImage !== 'none') result.fadedWhileStuck += 1;
          }
        }
        return result;
      });
      const label = `${tab} at ${viewport.width}x${viewport.height}`;
      expect(scan.max, `${label} scrolls`).toBeGreaterThan(100);
      expect(scan.bad, label).toEqual([]);
      // The scan really crossed group boundaries: headers stuck, and later ones pushed earlier ones out.
      expect(scan.stuck, `${label} stuck samples`).toBeGreaterThan(0);
      // Pages that previously showed half headers here; Terminal & launch at 1360x720 cannot scroll its last group up far enough.
      if (tab !== '终端与启动' || viewport.width === 720) expect(scan.pushed, `${label} pushed samples`).toBeGreaterThan(0);
      // The scroll edge fade never washes out a stuck header.
      expect(scan.fadedWhileStuck, label).toBe(0);
    }

    // Real (asynchronous) scroll events hide a pushed header before the next frame is painted.
    await modal.getByRole('tab', { name: '通用', exact: true }).click();
    const headings = modal.locator('#settings-panel').getByRole('heading', { level: 2 });
    const headingNames = await headings.allTextContents();
    expect(headingNames).toContain('界面');
    const boundary = await scroller.evaluate((el) => {
      const intros = Array.from(el.querySelectorAll<HTMLElement>('.setting-intro'));
      const first = intros[0];
      const group = first.parentElement!;
      const frameTop = el.getBoundingClientRect().top;
      // Leave half a header of the first group inside the viewport.
      return Math.round(el.scrollTop + group.getBoundingClientRect().bottom - frameTop - first.offsetHeight / 2);
    });
    const afterFrame = await scroller.evaluate(async (el, top) => {
      el.scrollTop = top;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const first = el.querySelector<HTMLElement>('.setting-intro')!;
      const style = getComputedStyle(first);
      return { opacity: style.opacity, visibility: style.visibility, pushed: first.hasAttribute('data-pushed') };
    }, boundary);
    expect(afterFrame).toEqual({ opacity: '0', visibility: 'visible', pushed: true });
    // The pushed header's heading stays exposed to assistive tech, and so do all the others.
    await expect(headings).toHaveText(headingNames);
    await expect(modal.locator('#settings-panel').getByRole('heading', { name: '界面', level: 2 })).toHaveCount(1);
    // Scrolled to the bottom, every group heading is still in the accessibility tree.
    await scroller.evaluate(async (el) => {
      el.scrollTop = el.scrollHeight;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    await expect(headings).toHaveText(headingNames);

    // Keyboard focus that lands inside a half-cut header scrolls it back whole and paints it.
    await scroller.evaluate(async (el, top) => {
      el.scrollTop = top;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }, boundary);
    await expect(modal.locator('.setting-intro').first()).toHaveAttribute('data-pushed', '');
    const focused = await scroller.evaluate(async (el) => {
      const first = el.querySelector<HTMLElement>('.setting-intro')!;
      const heading = first.querySelector<HTMLElement>('h2')!;
      heading.tabIndex = -1;
      heading.focus();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const frameTop = el.getBoundingClientRect().top;
      const rect = first.getBoundingClientRect();
      const result = { pushed: first.hasAttribute('data-pushed'), opacity: getComputedStyle(first).opacity, whole: rect.top >= frameTop - 0.5 && rect.bottom > frameTop };
      heading.blur();
      heading.removeAttribute('tabindex');
      return result;
    });
    expect(focused).toEqual({ pushed: false, opacity: '1', whole: true });

    await scroller.evaluate(async (el) => {
      el.scrollTop = 0;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    await expect(modal.locator('.setting-intro').first()).toBeVisible();
    await expect(modal.locator('.setting-intro[data-pushed]')).toHaveCount(0);

    if (viewport.width === 720) {
      // A save confirmation rendered in a pushed header is still announced as a live status.
      await modal.getByRole('tab', { name: '终端与启动', exact: true }).click();
      const terminalGroup = modal.locator('#settings-terminal');
      await expect(terminalGroup).toBeVisible();
      const pushTerminalHeader = () => scroller.evaluate(async (el) => {
        const intro = el.querySelector<HTMLElement>('#settings-terminal > .setting-intro')!;
        const group = intro.parentElement!;
        const frameTop = el.getBoundingClientRect().top;
        el.scrollTop = Math.round(el.scrollTop + group.getBoundingClientRect().bottom - frameTop - intro.offsetHeight / 2);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return intro.hasAttribute('data-pushed');
      });
      expect(await pushTerminalHeader()).toBe(true);
      // Activate without Playwright's scroll-into-view so the header stays pushed.
      await terminalGroup.getByRole('radio', { name: 'YOLO' }).last().evaluate((button) => (button as HTMLElement).click());
      expect(await pushTerminalHeader()).toBe(true);
      await expect(terminalGroup.getByRole('status')).toHaveText('终端设置已保存。');
    }

    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
  }
});

test('every settings category fits from 720 to 1920px at every density', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  const tabs = modal.getByRole('tablist', { name: '设置分类' }).getByRole('tab');
  const names = await tabs.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')!));
  expect(names.length).toBeGreaterThan(5);
  for (const width of [720, 1160, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [index, name] of names.entries()) {
      await tabs.nth(index).click();
      await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
      await expect(modal.getByRole('tabpanel').first()).toBeVisible();
      const report = await modal.evaluate((node) => ['compact', 'standard', 'relaxed'].map((density) => {
        document.documentElement.dataset.density = density;
        const box = node.getBoundingClientRect();
        const panel = node.querySelector<HTMLElement>('#settings-panel')!;
        const scroller = panel.parentElement!;
        const edge = scroller.getBoundingClientRect().right;
        const outside = [...panel.querySelectorAll<HTMLElement>('button, input, select, [role="switch"], strong, small')]
          .filter((item) => item.offsetWidth && !item.closest('.sr-only') && item.getBoundingClientRect().right > edge + 1).map((item) => item.textContent || item.tagName);
        return { density, inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, sideways: scroller.scrollWidth - scroller.clientWidth, outside };
      }));
      expect(report, `${name} ${width}`).toEqual(['compact', 'standard', 'relaxed'].map((density) => ({ density, inside: true, sideways: 0, outside: [] })));
    }
  }
});

test('rows of every settings category follow the density', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const row = page.getByRole('dialog', { name: '设置' }).locator('#settings-density');
  const heights: number[] = [];
  for (const name of ['紧凑', '标准', '宽松']) {
    await row.getByRole('radio', { name }).click();
    heights.push((await row.boundingBox())!.height);
  }
  expect(heights[0]).toBeLessThan(heights[1]);
  expect(heights[1]).toBeLessThan(heights[2]);
});
