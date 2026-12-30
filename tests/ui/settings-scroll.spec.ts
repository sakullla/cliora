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

test('settings search follows the keyboard, restores the reading position and never saves a hidden form', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  const field = modal.getByRole('searchbox', { name: '搜索设置' });
  const panel = modal.locator('#settings-panel');
  await expect(modal.getByRole('tablist', { name: '设置分类' })).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(panel.locator('#settings-interface')).toBeVisible();
  const top = await panel.evaluate(node => {
    const scroller = node.parentElement!;
    scroller.scrollTop = 215;
    const save = node.appendChild(document.createElement('button'));
    save.dataset.dialogSave = '';
    save.onclick = () => { node.dataset.saved = 'true'; };
    return scroller.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  expect(await panel.evaluate(node => node.parentElement!.clientHeight)).toBeGreaterThan(330);
  await page.keyboard.press('Control+f');
  await expect(field).toBeFocused();
  await field.fill('cli');
  await field.press('Control+s');
  await expect(panel).not.toHaveAttribute('data-saved', 'true');
  const hits = modal.getByRole('region', { name: '设置搜索结果' }).getByRole('button');
  await field.press('ArrowUp');
  await expect(hits.last()).toHaveAttribute('aria-current', 'true');
  await expect(hits.last()).toBeInViewport({ ratio: 0.98 });
  await field.press('PageUp');
  await expect(hits.last()).not.toHaveAttribute('aria-current', 'true');
  await field.press('Escape');
  await expect.poll(() => panel.evaluate(node => node.parentElement!.scrollTop)).toBe(top);
  await field.fill('终端');
  await field.dispatchEvent('compositionstart');
  await field.press('Enter');
  await expect(field).toHaveValue('终端');
  await field.dispatchEvent('compositionend');
  await field.press('ArrowDown');
  const active = modal.locator('[data-active="true"][aria-current]');
  const label = await active.innerText();
  await active.click();
  await expect(panel.locator('[data-flash-anchor="true"]')).toBeVisible();
  await modal.getByRole('button', { name: '返回搜索结果' }).click();
  await expect(field).toHaveValue('终端');
  await expect(field).toBeFocused();
  await expect(active).toHaveText(label, { useInnerText: true });
  await field.fill('界面密度');
  await field.press('Enter');
  await expect(panel.locator('#settings-interface')).toBeFocused();
  await page.setViewportSize({ width: 1210, height: 750 });
  await expect(modal.getByRole('tablist', { name: '设置分类' })).toHaveAttribute('aria-orientation', 'vertical');
  await modal.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  await expect(modal.getByRole('button', { name: '返回搜索结果' })).toHaveCount(0);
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

