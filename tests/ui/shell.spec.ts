import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openHome } from './loadApp';

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

const pageNames = ['首页', '工作台', '工具', '资料库', '记录'] as const;

async function expectPageLanded(page: Page, name: (typeof pageNames)[number]) {
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
}

async function expectNoHorizontalScroll(page: Page) {
  await expect.poll(async () => page.evaluate(() => {
    const root = document.documentElement;
    const main = document.querySelector('main.content');
    const docOverflow = root.scrollWidth - window.innerWidth;
    const mainOverflow = main ? main.scrollWidth - main.clientWidth : 0;
    if (docOverflow <= 0 && mainOverflow <= 0) return '';
    const mainRect = main?.getBoundingClientRect();
    const wide = main ? [...main.querySelectorAll<HTMLElement>('*')].flatMap((el) => {
      const rect = el.getBoundingClientRect();
      if (!mainRect || rect.width < 2 || (rect.right <= mainRect.right + 1 && rect.left >= mainRect.left - 1)) return [];
      const cls = [...el.classList].slice(0, 2).join('.');
      return [`${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''} ${Math.round(rect.left)}..${Math.round(rect.right)}`];
    }).slice(0, 8) : [];
    return `doc ${docOverflow} main ${mainOverflow} ${wide.join(' | ')}`;
  })).toBe('');
}

test('full pages are navigable and browser mode never implies native data', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('status')).toContainText('浏览器预览');
  // The skip link is the first Tab stop: invisible for mouse users, visible under keyboard
  // focus, and Enter hands focus to the main region.
  const skip = page.getByRole('link', { name: '跳到主内容' });
  await expect(skip).toHaveCSS('opacity', '0');
  await page.keyboard.press('Tab');
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page.locator('#main')).toHaveAttribute('tabindex', '-1');
  // After the skip link, focus lands on the Spotlight quick jump trigger, then the page list.
  await page.reload();
  // Wait for the app to mount again before tabbing: keys pressed mid-mount reset focus.
  await expect(page.getByRole('status')).toContainText('浏览器预览');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /快速前往/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台' })).toBeFocused();
  await expect(page.locator('.brandmark')).toHaveAttribute('src', /128x128/);
  for (const name of ['首页', '工作台', '工具', '资料库', '记录']) {
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name }).click();
    await expectPageLanded(page, name);
    // The window title names the page the sidebar marks as current.
    await expect.poll(() => page.title()).toBe(`${name} · Cliora`);
  }
  // Settings opens as a centered dialog over the current page; the title stays with that page.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await expect.poll(() => page.title()).toBe('记录 · Cliora');
  await settings.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  await expect(settings.getByRole('switch').first()).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await page.setViewportSize({ width: 640, height: 760 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('settings default YOLO mode launches both a CLI and a project', async ({ page }) => {
  await page.addInitScript(() => {
    const requests: unknown[] = [];
    let modes = { cliMode: 'normal', projectMode: 'normal' };
    const workspace = (path: string) => ({
      probe: { selectedPath: path, installations: [{ path, version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } },
      profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
    });
    const settings = () => ({ selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], ...modes });
    Object.assign(window, {
      isTauri: true,
      __launchRequests: requests,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: { target?: 'cli' | 'project'; mode?: string; request?: { mode: string } } = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['grok', 'pi'], theme: 'system' }, tools: [{ id: 'grok', name: 'Grok' }, { id: 'pi', name: 'Pi' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'grok', name: 'Grok', interfaceFormats: [], yoloAvailable: true }, { id: 'pi', name: 'Pi', interfaceFormats: [], yoloAvailable: false }], managedIds: ['grok', 'pi'], preservedUnknown: [] };
        if (command === 'list_projects') return [
          { id: 'desk', name: '栖点', path: 'C:/Projects/cliora', available: true, preferredTool: 'grok', lastOpened: 2, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
          { id: 'notes', name: '笔记', path: 'C:/Projects/notes', available: true, preferredTool: 'pi', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
        ];
        if (command === 'get_registered_tool_workspace') return workspace(args && 'toolId' in args ? 'C:/tool.cmd' : 'C:/tool.cmd');
        if (command === 'get_launch_settings') return settings();
        if (command === 'set_default_launch_mode') { if (args.target === 'cli' || args.target === 'project') modes = { ...modes, [args.target === 'cli' ? 'cliMode' : 'projectMode']: args.mode }; return settings(); }
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:dialog|open') return 'C:/chosen';
        if (command === 'launch_cli') { requests.push(args.request); return { mode: args.request?.mode, status: 'terminal_requested' }; }
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const projects = page.getByRole('region', { name: '项目与启动' });
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toHaveCount(2);
  await expect(projects.getByRole('button', { name: '启动', exact: true })).toHaveCount(2);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  const settingsDialog = page.getByRole('dialog', { name: '设置' });
  await settingsDialog.getByRole('tab', { name: '终端与启动', exact: true }).click();
  await settingsDialog.getByRole('radiogroup', { name: 'CLI 默认启动模式' }).getByRole('radio', { name: 'YOLO 模式' }).click();
  await settingsDialog.getByRole('radiogroup', { name: '项目默认启动模式' }).getByRole('radio', { name: 'YOLO 模式' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toHaveCount(2);
  await expect(projects.getByRole('button', { name: '启动', exact: true })).toHaveCount(2);
  const toolLaunch = tools.getByRole('button', { name: '启动', exact: true });
  const projectLaunch = projects.getByRole('button', { name: '启动', exact: true });
  await toolLaunch.nth(0).click();
  await toolLaunch.nth(1).click();
  await projectLaunch.nth(0).click();
  await projectLaunch.nth(1).click();
  const requests = await page.evaluate(() => (window as typeof window & { __launchRequests: Array<Record<string, unknown>> }).__launchRequests);
  expect(requests).toEqual([
    { toolId: 'grok', projectId: null, sessionId: null, mode: 'yolo', directory: 'C:/chosen', worktreeIntent: 'given' },
    { toolId: 'pi', projectId: null, sessionId: null, mode: 'normal', directory: 'C:/chosen', worktreeIntent: 'given' },
    { toolId: 'grok', projectId: 'desk', sessionId: null, mode: 'yolo', directory: null, worktreeIntent: 'given' },
    { toolId: 'pi', projectId: 'notes', sessionId: null, mode: 'normal', directory: null, worktreeIntent: 'given' },
  ]);
});

test('storage failure preserves an actionable page and retry loads repaired data', { tag: '@integration' }, async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__storageRepaired = false;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'list_projects' || command === 'scan_installed_tools_fast') return [];
        if (command === 'get_bootstrap') {
          if (!(window as any).__storageRepaired) throw { code: 'storage_unavailable', message: '无法打开本机数据库', action: '先备份原数据库，再检查磁盘和权限；修复后点击重试。', data_directory: 'C:\\Users\\test\\AppData\\Roaming\\Cliora' };
        }
        if (command === 'list_cli_adapters') return {
          registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }],
          managedIds: ['codex'], preservedUnknown: [],
        };
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' } },
          profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        return {
          preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' },
          tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
        };
      } },
    });
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('无法打开本机数据库');
  await expect(page.getByRole('alert')).toContainText('C:\\Users\\test');
  await expect(page.getByRole('alert')).toContainText('暂时无法读取本机资料');
  await expect(page.getByRole('alert')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('.tool-row')).toHaveCount(0);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  const broken = page.getByRole('dialog', { name: '设置' });
  await expect(broken.getByRole('alert')).toBeVisible();
  await page.evaluate(() => { (window as any).__storageRepaired = true; });
  await broken.getByRole('button', { name: '重试读取' }).click();
  await broken.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  await expect(broken.getByRole('switch', { name: /Codex/ })).toBeVisible();
  await expect(broken.getByRole('alert')).toHaveCount(0);
});

const navEntries = [...pageNames, '设置'];

test('every navigation entry stays in the smallest window, in one row when narrow and at any density', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await openHome(page);
  for (const folded of [false, true]) {
    await page.setViewportSize({ width: 900, height: 560 });
    if (folded) {
      await page.reload();
      await openHome(page);
      await page.keyboard.press('Control+Backslash');
    }
    await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', String(folded));
    for (const density of ['compact', 'relaxed']) {
      await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
      for (const viewport of [{ width: 900, height: 560 }, { width: 720, height: 560 }]) {
        await page.setViewportSize(viewport);
        for (const name of navEntries) await expect(nav.getByRole('button', { name, exact: true }), `${density} ${viewport.width} ${name}`).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole('button', { name: /快速前往/ })).toBeInViewport({ ratio: 1 });
        await expectNoHorizontalScroll(page);
      }
      const rows = await nav.getByRole('button').evaluateAll((buttons) => new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().y))).size);
      expect(rows).toBe(1);
    }
  }
});

test('command palette jumps between pages and changes the density, and folds the sidebar on any page', async ({ page }) => {
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: '搜索会话、页面、工具、项目或操作' }).fill('设置');
  // The matched part of each label is marked, so the reason for a hit is visible.
  await expect(dialog.getByRole('option', { name: '设置' }).locator('mark')).toHaveText('设置');
  await dialog.getByRole('option', { name: '设置' }).click();
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);

  await page.keyboard.press('Control+K');
  await expect(dialog).toBeVisible();
  const combobox = dialog.getByRole('combobox', { name: '搜索会话、页面、工具、项目或操作' });
  await combobox.fill('没有这个页面');
  await expect(dialog.getByRole('status')).toContainText('没有匹配');
  await expect(dialog.locator('#command-list').getByRole('button', { name: '清空搜索' })).toBeVisible();
  await dialog.locator('#command-list').getByRole('button', { name: '清空搜索' }).click();
  await expect(combobox).toHaveValue('');
  await expect(dialog.getByRole('option', { name: /设置/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);

  await page.keyboard.press('Control+K');
  await dialog.getByRole('combobox', { name: '搜索会话、页面、工具、项目或操作' }).fill('资料库');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settingsModal = page.getByRole('dialog', { name: '设置' });
  await expect(settingsModal).toBeVisible();
  await settingsModal.getByRole('button', { name: '键盘快捷键', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '键盘快捷键' })).toContainText('快速前往');
  await expect(page.getByRole('dialog', { name: '键盘快捷键' })).toContainText(/\+1…5/);
  await expect(page.getByRole('dialog', { name: '键盘快捷键' })).toContainText(/\+,/);
  await expect(page.getByRole('dialog', { name: '键盘快捷键' })).not.toContainText('侧栏工具列表');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(settingsModal).toHaveCount(0);

  // The shortcut and the palette fold the pages' sidebar; the workbench keeps its own state.
  const sidebar = page.getByLabel('主导航');
  const width = (await sidebar.boundingBox())!.width;
  await page.keyboard.press('Control+Backslash');
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(56);
  expect(await page.evaluate(() => [localStorage.getItem('cliora:sidebar-collapsed'), localStorage.getItem('cliora:workbench-rail-slim')])).toEqual(['true', null]);
  await page.keyboard.press('Control+K');
  await combobox.fill('侧栏');
  await dialog.getByRole('option', { name: /展开侧栏/ }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(width);
  await page.keyboard.press('Control+K');
  // Density changes from here at once and is remembered.
  await combobox.fill('密度');
  await expect(dialog.getByRole('option')).toHaveCount(4);
  await dialog.getByRole('option', { name: /界面密度：宽松/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  expect(await page.evaluate(() => localStorage.getItem('cliora:interface-density'))).toBe('relaxed');
});

/** Native mock with indexed sessions and library items; records every IPC call. */

/** One terminal CLI, no projects or sessions: enough for the new-session entry points. */

