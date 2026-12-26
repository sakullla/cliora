import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { chooseProfile, draftCaretSettled, openHome } from './loadApp';
import { installWorkbenchMock } from './workbenchMock';
import { stageMenuAction } from './stageMenu';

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

async function expectFullyInFirstScreen(page: Page, locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual((viewport?.height ?? 0) + 1);
  await expect.poll(() => page.locator('main.content').evaluate((el) => el.scrollTop)).toBe(0);
}

async function installDesktop(page: Page, projects: unknown[] = []) {
  await page.addInitScript((seed) => {
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok', pi: 'Pi', open_code: 'OpenCode' };
    const tools = Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' }));
    const workspace = () => ({
      probe: {
        selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' },
        interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [],
      },
      profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
    });
    const usage = () => ({
      generatedAt: 0, from: null, to: null, bucket: 'day', currency: 'USD', previous: null, timeline: [],
      totals: { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 },
      byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0,
      partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: null, priceSources: [], scans: [],
    });
    let theme = 'system';
    const bootstrap = () => ({ preferences: { schema_version: 1, managed_tools: Object.keys(names), theme }, tools });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { theme?: string } = {}) => {
          if (command === 'get_bootstrap') return bootstrap();
          if (command === 'set_theme') { theme = args.theme ?? theme; return bootstrap(); }
          if (command === 'list_cli_adapters') return {
            registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, launch: { state: 'planned', reason: '' }, resume: { state: 'planned', reason: '' }, resources: { state: 'planned', reason: '' }, history: { state: 'planned', reason: '' } })),
            managedIds: Object.keys(names), preservedUnknown: [],
          };
          if (command === 'get_registered_tool_workspace') return workspace();
          if (command === 'list_projects') return seed;
          if ((command === 'list_library_items' || command === 'list_library_titles') || command === 'list_history_sessions' || command === 'list_history_prices' || command === 'refresh_history' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp' || command === 'list_portable_items') return [];
          if (command === 'get_usage_report') return usage();
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return () => {};
          return null;
        },
      },
    });
  }, projects);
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

test('native settings result drives the home list and empty management stays recoverable', async ({ page }) => {
  await page.addInitScript(() => {
    let managed = ['codex', 'claude_code', 'grok', 'pi', 'open_code'];
    let theme = 'system';
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok', pi: 'Pi', open_code: 'OpenCode' };
    const bootstrap = () => ({
      preferences: { schema_version: 1, managed_tools: managed, theme },
      tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })),
    });
    const catalog = () => ({
      registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, launch: { state: 'planned', reason: '' }, resume: { state: 'planned', reason: '' }, resources: { state: 'planned', reason: '' }, history: { state: 'planned', reason: '' } })),
      managedIds: managed, preservedUnknown: [],
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { managedIds?: string[]; theme?: string } = {}) => {
          if (command === 'set_registered_managed_tools') { managed = args.managedIds ?? managed; return catalog(); }
          if (command === 'set_theme') theme = args.theme ?? theme;
          if (command === 'list_cli_adapters') return catalog();
          if (command === 'list_projects') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_workspace') return {
            probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' } },
            profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
          };
          return bootstrap();
        },
      },
    });
  });
  await page.goto('/');
  await expect(page.getByText('正在读取本机设置')).toBeHidden();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  for (const name of ['Codex', 'Claude Code', 'Grok', 'Pi', 'OpenCode']) {
    await settings.getByRole('switch', { name: new RegExp(name) }).uncheck();
  }
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  await expect(page.getByText('尚未管理工具')).toBeVisible();
  // With nothing managed, 前往设置 lands on CLI tools directly.
  await page.getByRole('button', { name: '前往设置' }).click();
  await expect(settings.getByRole('tab', { name: 'CLI 工具', exact: true })).toHaveAttribute('aria-selected', 'true');
  await settings.getByRole('switch', { name: /Codex/ }).check();
  await settings.getByRole('tab', { name: '通用', exact: true }).click();
  const themes = settings.getByRole('radiogroup', { name: '主题' });
  await themes.getByRole('radio', { name: '浅色' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(themes.getByRole('radio', { name: '深色' })).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  // One on its row, and one in place of the start button while it is the only CLI there is.
  await expect(page.locator('[data-tool-row]').getByRole('button', { name: '去安装 →' })).toHaveCount(1);
  await expect(page.locator('[data-home-composer]').getByRole('button', { name: '去安装 →' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '去安装 →' })).toHaveCount(2);
  await expect(page.locator('[aria-label="受管理工具"]')).toContainText('Codex');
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

test('home resumes with native session ID and explicit normal or YOLO mode', async ({ page }) => {
  await page.addInitScript(() => {
    const requests: unknown[] = [];
    Object.assign(window, {
      isTauri: true,
      __launchRequests: requests,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: { request?: { mode: string } } = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['grok'], theme: 'system' }, tools: [{ id: 'grok', name: 'Grok', installation: 'not_checked', configuration: 'not_checked' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'grok', name: 'Grok', interfaceFormats: [], yoloAvailable: true, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['grok'], preservedUnknown: [] };
        if (command === 'list_projects') return [];
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'launch_cli') { requests.push(args.request); return { mode: args.request?.mode, status: 'terminal_requested' }; }
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  await page.getByText('恢复指定会话', { exact: true }).click();
  await expect(page.getByRole('textbox', { name: '恢复会话 ID' })).toBeVisible();
  await page.getByRole('textbox', { name: '恢复会话 ID' }).fill('session-中文 1');
  await page.getByRole('button', { name: '恢复', exact: true }).click();
  await page.getByRole('button', { name: 'YOLO 恢复' }).click();
  const requests = await page.evaluate(() => (window as typeof window & { __launchRequests: Array<Record<string, unknown>> }).__launchRequests);
  expect(requests).toEqual([
    { toolId: 'grok', projectId: null, sessionId: 'session-中文 1', mode: 'normal', directory: null, worktreeIntent: 'given' },
    { toolId: 'grok', projectId: null, sessionId: 'session-中文 1', mode: 'yolo', directory: null, worktreeIntent: 'given' },
  ]);
});

for (const [locale, button, yolo, normal] of [['zh', 'YOLO 恢复', '无法读取启动设置，已按你选择的 YOLO 模式启动。', '无法读取启动设置，已按普通模式启动。'], ['en', 'Resume with YOLO', 'Launch settings could not be read; started in YOLO mode as you chose.', 'Launch settings could not be read; started in normal mode.']]) {
  test(`a resume without readable settings names the mode it really used (${locale})`, async ({ page }) => {
    await page.addInitScript((locale) => {
      localStorage.setItem('cliora:language', locale);
      const requests: unknown[] = [];
      Object.assign(window, {
        isTauri: true,
        __launchRequests: requests,
        __TAURI_INTERNALS__: { invoke: async (command: string, args: { request?: { mode: string } } = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['grok'], theme: 'system', language: locale }, tools: [{ id: 'grok', name: 'Grok', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'grok', name: 'Grok', interfaceFormats: [], yoloAvailable: true, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['grok'], preservedUnknown: [] };
          if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
          if (command === 'launch_cli') { requests.push(args.request); return { mode: args.request?.mode, status: 'terminal_requested' }; }
          if (command === 'get_launch_settings') throw { message: '读取失败' };
          if (command === 'list_projects') return [];
          throw new Error(`Unexpected IPC: ${command}`);
        } },
      });
    }, locale);
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: locale === 'zh' ? '首页' : 'Home', exact: true }).click();
    const home = page.locator('main.content');
    await home.locator('button[aria-expanded]').filter({ hasText: locale === 'zh' ? '恢复指定会话' : /resume/i }).click();
    const section = home.locator('#home-resume-by-id');
    await section.getByRole('textbox').fill('synthetic-session');
    await section.getByRole('button', { name: button, exact: true }).click();
    await expect(page.getByText(yolo, { exact: false }).first()).toBeVisible();
    await expect(page.getByText(normal, { exact: false })).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__launchRequests.map((request: any) => request.mode))).toEqual(['yolo']);
  });
}

test('storage failure preserves an actionable page and retry loads repaired data', { tag: '@integration' }, async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__storageRepaired = false;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'list_projects') return [];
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


// Startup docks the session list while the reader may already be pressing a page button.
for (const layout of [
  { name: 'wide', width: 1360, slim: false, docks: true },
  { name: 'folded rail', width: 1360, slim: true, docks: true },
  { name: 'narrow', width: 720, slim: false, docks: false },
]) {
  test(`a page button pressed while startup finishes still navigates (${layout.name})`, async ({ page }) => {
    await page.setViewportSize({ width: layout.width, height: 780 });
    const crashes: string[] = [];
    page.on('pageerror', (error) => crashes.push(error.message));
    await installWorkbenchMock(page);
    await page.addInitScript((slim) => {
      if (slim) localStorage.setItem('cliora:workbench-rail-slim', 'true');
      const internals = (window as any).__TAURI_INTERNALS__;
      const base = internals.invoke.bind(internals);
      const ready = new Promise<void>((resolve) => { (window as any).__releaseBootstrap = resolve; });
      internals.invoke = async (command: string, args: unknown) => {
        if (command === 'get_bootstrap') await ready;
        // The workbench fixture has no tools page data.
        if (command === 'get_registered_tool_workspace') return {
          probe: {
            selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' },
            interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [],
          },
          profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        return base(command, args);
      };
    }, layout.slim);
    const nav = page.getByRole('navigation', { name: '页面' });
    // The folded workbench has one button for all of them.
    const tools = nav.getByRole('button', { name: layout.slim ? '菜单' : '工具', exact: true });
    const shell = page.locator('.shell');
    const settled = async () => {
      await page.evaluate(() => (window as any).__releaseBootstrap());
      await expect(page.getByRole('region', { name: '当前会话' }).locator('.xterm').first()).toBeVisible();
      if (layout.docks) await expect(shell).toHaveAttribute('data-context', 'workbench');
      else await expect(shell).not.toHaveAttribute('data-context', 'workbench');
    };
    const landed = async () => {
      await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
      await expect(tools).toHaveAttribute('aria-current', 'page');
    };

    await page.goto('/');
    if (!layout.slim) await expect(nav.locator('[aria-current="page"]')).toHaveAccessibleName('工作台');
    await tools.evaluate((node) => { (window as any).__toolsButton = node; });
    await tools.hover();
    await page.mouse.down();
    await settled();
    expect(await page.evaluate(() => (window as any).__toolsButton.isConnected)).toBe(true);
    await page.mouse.up();
    if (layout.slim) {
      await page.getByRole('menuitem', { name: /^工具/ }).click();
      await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
      expect(crashes).toEqual([]);
      return;
    }
    await landed();
    expect(await tools.evaluate((node) => node === (window as any).__toolsButton)).toBe(true);

    // Releasing elsewhere still cancels the press.
    await nav.getByRole('button', { name: '首页', exact: true }).hover();
    await page.mouse.down();
    await page.mouse.move(layout.width - 200, 600);
    await page.mouse.up();
    await landed();

    // Keyboard focus stays on a button the new layout still shows. The session has ended here: a live
    // terminal takes the keyboard on purpose once it opens.
    await page.goto('/');
    await page.evaluate(() => (window as any).__sessionState('s1', { running: false, exitCode: 0 }));
    const focused = nav.getByRole('button', { name: '工具', exact: true });
    await focused.focus();
    await settled();
    await expect(focused).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
    await expect(focused).toHaveAttribute('aria-current', 'page');
    expect(crashes).toEqual([]);
  });
}

test('custom tool icons persist across reload, preserve theme and management, and reset across pages', async ({ page }) => {
  await page.addInitScript(() => {
    const read = () => JSON.parse(localStorage.getItem('icon-preferences') ?? '{"schema_version":1,"managed_tools":["codex"],"theme":"dark","tool_icons":{}}');
    const bootstrap = () => ({ preferences: read(), tools: [{ id: 'codex', name: 'Codex' }] });
    Object.assign(window, { isTauri: true, __iconCalls: [], __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
      (window as any).__iconCalls.push({ command, args });
      if (command === 'get_bootstrap') return bootstrap();
      if (command === 'set_tool_icon' || command === 'set_theme') {
        const next = read();
        if (command === 'set_theme') next.theme = args.theme;
        else if (args.dataUrl) next.tool_icons[args.toolId] = args.dataUrl;
        else delete next.tool_icons[args.toolId];
        localStorage.setItem('icon-preferences', JSON.stringify(next));
        return bootstrap();
      }
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: read().managed_tools, preservedUnknown: [] };
      if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
      if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: 'C:/codex.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null };
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command === 'plugin:dialog|open') return 'C:/chosen project';
      if (command === 'launch_cli') return { mode: args.request.mode, status: 'terminal_requested' };
      throw new Error(`Unexpected IPC: ${command}`);
    } } });
  });
  await page.goto('/');
  await openHome(page);
  const nav = page.getByRole('navigation', { name: '页面' });
  const logo = page.getByLabel('受管理工具').locator('img').first();
  await expect(logo).toBeVisible();
  const defaultSource = await logo.getAttribute('src');
  await page.getByRole('button', { name: '启动', exact: true }).click();
  expect((await page.evaluate(() => (window as any).__iconCalls)).find((call: any) => call.command === 'launch_cli').args.request).toMatchObject({ mode: 'normal', sessionId: null, projectId: null, directory: 'C:/chosen project' });
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  const settingsModal = page.getByRole('dialog', { name: '设置' });
  await settingsModal.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII=';
  const codexRow = settingsModal.locator('.managed-tool-row').filter({ hasText: 'Codex' });
  await codexRow.getByLabel('Codex 自定义图标').setInputFiles({ name: 'custom.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
  await expect(codexRow.locator('img')).toHaveAttribute('src', `data:image/png;base64,${base64}`);
  await settingsModal.getByRole('tab', { name: '通用', exact: true }).click();
  await settingsModal.getByRole('radiogroup', { name: '主题' }).getByRole('radio', { name: '浅色' }).click();
  await page.keyboard.press('Escape');
  await nav.getByRole('button', { name: '工具' }).click();
  await expect(page.locator('[data-workspace-chrome] h2 img').first()).toHaveAttribute('src', `data:image/png;base64,${base64}`);
  await page.reload();
  await openHome(page);
  await expect(logo).toHaveAttribute('src', `data:image/png;base64,${base64}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  await settingsModal.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  await expect(settingsModal.getByRole('switch', { name: 'Codex', exact: true })).toBeChecked();
  await settingsModal.locator('.managed-tool-row').filter({ hasText: 'Codex' }).getByRole('button', { name: '恢复默认', exact: true }).click();
  await page.keyboard.press('Escape');
  await nav.getByRole('button', { name: '首页' }).click();
  await expect(logo).toHaveAttribute('src', defaultSource!);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('home switches the active configuration from the tool row', async ({ page }) => {
  await page.addInitScript(() => {
    const applied = { codex: 'daily' };
    const profiles = [
      { id: 'daily', tool: 'codex', name: '日常', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5' } },
      { id: 'work', tool: 'codex', name: '工作', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5-codex' } },
    ];
    Object.assign(window, {
      isTauri: true,
      __switchCalls: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, string> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') {
          const profile = profiles.find((item) => item.id === applied.codex);
          return { probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles, binding: { scopeKey: 'global', tool: 'codex', profileId: applied.codex, profileVersion: profile?.version ?? 1, managed: {} }, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        }
        if (command === 'apply_registered_native_profile') { (window as unknown as { __switchCalls: unknown[] }).__switchCalls.push(args); applied.codex = args.profileId; return { applications: [] }; }
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const current = tools.getByRole('button', { name: '切换Codex的配置' });
  await expect(current).toHaveText('日常');
  await chooseProfile(tools, '切换Codex的配置', '工作');
  await expect(current).toHaveText('工作');
  const calls = await page.evaluate(() => (window as unknown as { __switchCalls: Array<Record<string, unknown>> }).__switchCalls);
  expect(calls[0]).toMatchObject({ toolId: 'codex', profileId: 'work', scope: 'global', allowTakeover: false });
});

test('browser preview keeps every page reachable at 640 and does not scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 768 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  const status = page.locator('.sidebar-status');
  await expect(status).toHaveText('浏览器预览');
  await expect(status).not.toContainText('本机资料');
  await expect(page.getByRole('status').filter({ hasText: '浏览器预览' })).toBeVisible();
  for (const name of pageNames) {
    const button = nav.getByRole('button', { name });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(36);
    await button.click();
    await expectPageLanded(page, name);
    await expectNoHorizontalScroll(page);
  }
  await nav.getByRole('button', { name: '设置' }).click();
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '设置' })).toHaveCount(0);
});

test('desktop shell keeps on-device copy, first-screen actions, and no sideways scroll', async ({ page }) => {
  await installDesktop(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await expect(page.getByText('正在读取本机设置')).toBeHidden();
  const status = page.locator('.sidebar-status');
  await expect(status).toHaveText('本机资料 · 仅存于此设备');
  await expect(page.locator('.brand')).toHaveAttribute('title', '本机资料仅存于此设备');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '设置' }).click();
  const settingsModal = page.getByRole('dialog', { name: '设置' });
  await expect(settingsModal.getByRole('tablist', { name: '设置分类' })).toBeVisible();
  await expect(settingsModal.getByRole('heading', { name: '界面', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settingsModal).toHaveCount(0);
  await nav.getByRole('button', { name: '资料库' }).click();
  await expectFullyInFirstScreen(page, page.getByRole('button', { name: '新建提示词', exact: true }));
  await nav.getByRole('button', { name: '记录' }).click();
  const search = page.getByRole('textbox', { name: '搜索会话' });
  const sessions = page.getByRole('tab', { name: '会话' });
  await expect(search.or(sessions).first()).toBeVisible();
  if (await search.isVisible()) await expectFullyInFirstScreen(page, search);
  else await expectFullyInFirstScreen(page, sessions);
  for (const width of [1360, 900, 640]) {
    await page.setViewportSize({ width, height: width === 640 ? 760 : 768 });
    for (const name of pageNames) {
      const button = nav.getByRole('button', { name });
      await button.click();
      await expectPageLanded(page, name);
      await expect(status).toHaveText('本机资料 · 仅存于此设备');
      await expectNoHorizontalScroll(page);
    }
  }
});



const navEntries = [...pageNames, '设置'];

test('the open bar names every entry in place on every page, and pages fill wide windows', async ({ page }) => {
  await installDesktop(page);
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  const sidebar = page.getByLabel('主导航');
  const layout = () => nav.getByRole('button').evaluateAll((buttons) => buttons.map((button) => {
    const box = button.getBoundingClientRect();
    const label = button.querySelector<HTMLElement>('.nav-text');
    const labelVisible = !!label && getComputedStyle(label).display !== 'none';
    return { name: button.getAttribute('aria-label'), label: label?.textContent, labelVisible, cut: labelVisible && label.scrollWidth > label.clientWidth, x: box.x, y: box.y, width: box.width, height: box.height };
  }));
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expectPageLanded(page, '首页');
  const reference = await layout();
  expect(reference.map((entry) => entry.label)).toEqual(['搜索', '工作台', '首页', '工具', '资料库', '记录', '设置', '主题']);
  for (const entry of reference) {
    expect(entry.name).toBeTruthy();
    expect(entry.cut, entry.label ?? '').toBe(false);
  }
  // Unified 240px expanded sidebar: Spotlight search, 5 horizontal page rows, and compact utility footer (Settings + Theme).
  expect((await sidebar.boundingBox())!.width).toBe(240);
  const pageRows = reference.slice(1, 6);
  expect(new Set(pageRows.map((entry) => entry.y)).size).toBe(5);
  for (const entry of pageRows) {
    expect(entry.labelVisible).toBe(true);
    expect(entry.width).toBeGreaterThanOrEqual(216);
  }
  for (const name of pageNames) {
    await nav.getByRole('button', { name, exact: true }).click();
    await expectPageLanded(page, name);
    // Without a session to list, the workbench has the exact same unified 240px sidebar.
    expect(await layout(), name).toEqual(reference);
  }
  // Pages use the width they get, without a cap and without scrolling sideways.
  for (const width of [1160, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const name of ['首页', '工具', '资料库', '记录']) {
      await nav.getByRole('button', { name, exact: true }).click();
      await expectPageLanded(page, name);
      await expectNoHorizontalScroll(page);
      expect((await page.locator('.content-inner').boundingBox())!.width).toBeGreaterThan(width - 240 - 40);
      expect(await page.locator('.content-inner').evaluate((node) => getComputedStyle(node).containerName)).toBe('page');
      // Exactly one page title, whoever renders it.
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    }
  }
});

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

test('the page sidebar folds from its button to icons that name themselves, and stays folded after a restart', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  await openHome(page);
  const nav = page.getByRole('navigation', { name: '页面' });
  const sidebar = page.getByLabel('主导航');
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(56);
  await page.reload();
  await openHome(page);
  expect((await sidebar.boundingBox())!.width).toBe(56);
  for (const name of navEntries) await expect(nav.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  await expect(nav.locator('.nav-text:visible')).toHaveCount(0);
  // Hover and keyboard focus both name an icon, beside the sidebar.
  const tip = page.locator('.sidebar-tip');
  await nav.getByRole('button', { name: '资料库', exact: true }).hover();
  await expect(tip).toContainText('资料库');
  expect((await tip.boundingBox())!.x).toBeGreaterThanOrEqual(56);
  await page.mouse.move(700, 400);
  await expect(tip).toHaveCount(0);
  await nav.getByRole('button', { name: '资料库', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(tip).toContainText('记录');
  await page.keyboard.press('Enter');
  await expectPageLanded(page, '记录');
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(240);
  await expect(tip).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cliora:sidebar-collapsed'))).toBe('false');
});

test('fifteen sessions in the smallest window: the menu stays in view and every session can be reached, open and folded', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 560 });
  await page.addInitScript(() => Object.assign(window, { __sshEnabled: true, __moreSessions: Array.from({ length: 14 }, (_, index) => (
    { id: `m${index}`, toolId: index % 2 ? 'codex' : 'claude_code', projectId: null, directory: `C:/work/p${index % 5}`, mode: 'normal', running: true, exitCode: null, startedAt: Date.now() }
  )) }));
  await installWorkbenchMock(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  const sidebar = page.getByLabel('主导航');
  const list = sidebar.getByRole('tablist', { name: '会话列表' });
  const sessions = list.getByRole('tab');
  await expect(sessions).toHaveCount(15);
  const reachEach = async () => {
    for (const index of [14, 0, 7]) {
      await sessions.nth(index).scrollIntoViewIfNeeded();
      await expect(sessions.nth(index)).toBeInViewport({ ratio: 1 });
      const [row, box] = [(await sessions.nth(index).boundingBox())!, (await list.boundingBox())!];
      expect(row.y + row.height).toBeLessThanOrEqual(box.y + box.height + 1);
    }
  };
  for (const name of navEntries) await expect(nav.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: /快速前往/ })).toBeInViewport({ ratio: 1 });
  await reachEach();

  // Another page has the sidebar for a while; the list comes back where it was.
  await list.evaluate((node) => { node.scrollTop = 60; });
  const scrolled = await list.evaluate((node) => node.scrollTop);
  expect(scrolled).toBeGreaterThan(0);
  await nav.getByRole('button', { name: '资料库', exact: true }).click();
  await expect(list).toHaveCount(0);
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBe(scrolled);

  // The narrowest sidebar moves what does not fit into a menu; the workbench, home and search stay.
  const edge = page.getByRole('separator', { name: /拖动调整会话栏宽度/ });
  await edge.focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(216);
  for (const name of ['工作台', '首页', /快速前往/, '更多页面与设置']) await expect(nav.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
  await nav.getByRole('button', { name: '更多页面与设置' }).click();
  await expect(page.getByRole('menuitem', { name: /资料库/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /切换主题/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Folded: one column with three buttons beside the session icons.
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(56);
  const menu = nav.getByRole('button', { name: '菜单', exact: true });
  await expect(sidebar.getByRole('button')).toHaveCount(3);
  await reachEach();
  for (const button of [page.getByRole('button', { name: '展开侧栏', exact: true }), sidebar.getByRole('button', { name: '新建会话' }), menu]) await expect(button).toBeInViewport({ ratio: 1 });
  await sessions.nth(3).hover();
  await expect(page.locator('.sidebar-tip strong')).not.toBeEmpty();
  await expect(sessions.nth(3)).toHaveAccessibleName(/./);

  // The menu is a keyboard menu with every page and tool.
  await menu.focus();
  await page.keyboard.press('Enter');
  const popup = page.getByRole('menu', { name: '菜单', exact: true });
  await expect(popup).toBeVisible();
  for (const name of [...pageNames, '搜索', '切换主题', '设置', '运行位置：本机']) await expect(popup.getByRole('menuitem', { name: new RegExp(`^${name}`) })).toBeAttached();
  await expect(popup.getByRole('menuitem', { name: /^记录/ }).locator('kbd')).toHaveText(/\+5$/);
  const box = (await popup.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(560);
  await expect(popup.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(popup.getByRole('menuitem', { name: /^设置/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  // Hosts have one line in the menu; it opens the shared picker, which marks this device and leads to host management.
  await menu.click();
  await popup.getByRole('menuitem', { name: '运行位置：本机' }).click();
  const hosts = page.getByRole('dialog', { name: '运行位置' });
  await expect(popup).toHaveCount(0);
  await expect(hosts.getByRole('option', { name: /本机/ })).toHaveAttribute('aria-selected', 'true');
  await expect(hosts.getByRole('button', { name: '管理远程主机…' })).toBeVisible();
  await expect(hosts.getByRole('combobox', { name: '搜索主机' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(hosts).toHaveCount(0);
  await expect(menu).toBeFocused();
  // Without unfolding: a page through the menu, and one click back to the same session.
  await sessions.nth(5).click();
  const open = await sessions.nth(5).getAttribute('data-session-id');
  await menu.click();
  await popup.getByRole('menuitem', { name: /^资料库/ }).click();
  await expectPageLanded(page, '资料库');
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator(`[data-session-id="${open}"]`)).toHaveAttribute('aria-selected', 'true');
  expect((await sidebar.boundingBox())!.width).toBe(56);
});

test('quick jump leads the sidebar and opens from its button and shortcut at every width', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  const jump = page.getByRole('button', { name: /快速前往/ });
  const nav = page.getByRole('navigation', { name: '页面' });
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(jump).toBeVisible();
  const first = (await nav.getByRole('button', { name: '工作台', exact: true }).boundingBox())!;
  const jumpBox = (await jump.boundingBox())!;
  expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(first.y + 1);
  await jump.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: 640, height: 760 });
  // The narrow shell keeps a visible search entry as well as Mod+K.
  await expect(jump).toBeVisible();
  expect((await jump.boundingBox())!.width).toBeLessThanOrEqual(40);
  await jump.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // The active workbench owns Ctrl+K. Exercise the global shortcut on Home
  // after navigation, independent of when the lazy workbench registers.
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  await expect(dialog).toBeVisible();
});

test('command palette jumps between pages and changes the density, and folds the sidebar on any page', async ({ page }) => {
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('设置');
  // The matched part of each label is marked, so the reason for a hit is visible.
  await expect(dialog.getByRole('option', { name: '设置' }).locator('mark')).toHaveText('设置');
  await dialog.getByRole('option', { name: '设置' }).click();
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);

  await page.keyboard.press('Control+K');
  await expect(dialog).toBeVisible();
  const combobox = dialog.getByRole('combobox', { name: '搜索页面、工具或项目' });
  await combobox.fill('没有这个页面');
  await expect(dialog.getByRole('status')).toContainText('没有匹配');
  await expect(dialog.locator('#command-list').getByRole('button', { name: '清空搜索' })).toBeVisible();
  await dialog.locator('#command-list').getByRole('button', { name: '清空搜索' }).click();
  await expect(combobox).toHaveValue('');
  await expect(dialog.getByRole('option', { name: /设置/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);

  await page.keyboard.press('Control+K');
  await dialog.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('资料库');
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

for (const platform of ['MacIntel', 'Win32']) test(`the sidebar shortcut works from text fields and keeps what was typed; a terminal keeps Ctrl+\\ (${platform})`, async ({ page }) => {
  await page.addInitScript((value) => Object.defineProperty(navigator, 'platform', { configurable: true, value }), platform);
  await installWorkbenchMock(page);
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  const mac = platform === 'MacIntel';
  const fold = mac ? 'Meta+Backslash' : 'Control+Backslash';
  const sidebar = page.getByLabel('主导航');
  const width = () => sidebar.evaluate((node) => Math.round(node.getBoundingClientRect().width));
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();

  // The session search goes away with the list; its text and the keyboard come back with it.
  const search = page.locator('[data-rail-search]');
  await sidebar.getByRole('button', { name: /搜索会话/ }).click();
  await expect(search).toBeFocused();
  await search.fill('codex');
  await page.keyboard.press(fold);
  await expect.poll(width).toBe(56);
  await expect(page.getByRole('button', { name: '展开侧栏', exact: true })).toBeFocused();
  await page.keyboard.press(fold);
  await expect.poll(width).toBe(240);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('codex');
  await search.fill('');

  // The quick input keeps its draft and the caret.
  await stageMenuAction(page, /^快捷输入/);
  const draft = page.getByRole('region', { name: '多行输入与提示词投递' }).locator('textarea');
  await draft.fill('half a thought');
  await page.keyboard.press(fold);
  await expect.poll(width).toBe(56);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('half a thought');
  await page.keyboard.press(fold);
  await expect.poll(width).toBe(240);

  // In the terminal Ctrl+\\ is the CLI's (0x1c); Command is not.
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.press('Control+Backslash');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writes: string[] }).__writes.join(''))).toContain('\x1c');
  expect(await width()).toBe(240);
  if (mac) {
    await page.keyboard.press('Meta+Backslash');
    await expect.poll(width).toBe(56);
    await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
    await page.keyboard.press('Meta+Backslash');
    await expect.poll(width).toBe(240);
  }

  // An open dialog keeps the shortcut away; the help says what it does and where it does not.
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).focus();
  await page.keyboard.press('?');
  const help = page.getByRole('dialog', { name: '键盘快捷键' });
  await expect(help).toContainText('折叠或展开侧栏');
  await expect(help).toContainText(mac ? '终端内也可用；Ctrl+\\ 仍发送给终端' : '终端内 Ctrl+\\ 发送给终端');
  await page.keyboard.press(fold);
  expect(await width()).toBe(240);
});

test('command palette scrolls a filtered project into view', async ({ page }) => {
  const projects = Array.from({ length: 8 }, (_, index) => ({
    id: `p${index}`,
    name: `项目${index}`,
    path: `/work/p${index}`,
    available: true,
    preferredTool: null,
    lastOpened: index,
    modelOverrides: {},
    selectedProfiles: {},
    appliedProfiles: {},
    reapplyProfiles: {},
  }));
  await installDesktop(page, projects);
  await page.setViewportSize({ width: 1100, height: 640 });
  await page.goto('/');
  await openHome(page);
  // Most recent first: p0 (least recently opened) is the last row, below the fold.
  const target = page.locator('[data-project-id="p0"]');
  const search = page.getByRole('textbox', { name: '搜索项目' });
  await search.fill('项目7');
  await expect(target).toHaveCount(0);

  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await dialog.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('项目0');
  await page.keyboard.press('Enter');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(search).toHaveValue('');
  await expect.poll(() => target.evaluate((element) => {
    const main = document.querySelector('main');
    if (!main) return false;
    const item = element.getBoundingClientRect();
    const box = main.getBoundingClientRect();
    return item.top >= box.top - 1 && item.bottom <= box.bottom + 1;
  })).toBe(true);
  await expect.poll(() => page.locator('main.content').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(target).toBeFocused();
  await search.fill('项目7');
  await expect(target).toHaveCount(0);
  await expect(page.locator('[data-project-id="p7"]')).toHaveCount(1);
});

/** Native mock with indexed sessions and library items; records every IPC call. */
async function installPaletteData(page: Page) {
  await page.addInitScript(() => {
    const commands: string[] = [];
    const resumes: unknown[] = [];
    // Indexed DB snapshot: s1 is the most recent, s7 the oldest, s5 has no title.
    const sessions = Array.from({ length: 7 }, (_, index) => ({
      id: `s${index + 1}`, toolId: 'codex', nativeId: null, title: index === 4 ? '' : `面板会话${index + 1}`,
      cwd: null, model: null, projectId: null, startedAt: null, updatedAt: 8 - index, favorite: false,
      partial: false, stale: false, messageCount: index + 1, usageCount: 0,
    }));
    const entry = (kind: string, index: number) => ({
      id: `${kind}-${index}`, kind, title: kind === 'rule' ? `面板规则${index}` : `面板提示词${index}`,
      body: `内容 ${index}`, category: '', projectId: null, version: 1, updatedAt: index,
    });
    const prompts = [1, 2, 3].map((index) => entry('prompt', index));
    const rules = [1, 2].map((index) => entry('rule', index));
    Object.assign(window, {
      isTauri: true,
      __commands: commands,
      __resumes: resumes,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        commands.push(command);
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return [];
        if (command === 'list_history_sessions') return sessions;
        if ((command === 'list_library_items' || command === 'list_library_titles')) return args.kind === 'rule' ? rules : prompts;
        if (command === 'resume_history_session') { resumes.push(args); return { mode: args.mode, status: 'terminal_requested' }; }
        if (command === 'refresh_history') return [];
        if (command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'list_native_mcp' || command === 'list_history_prices' || command === 'list_history_scans' || command === 'list_portable_items') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return () => {};
        return null;
      } },
    });
  });
}

test('command palette lists indexed sessions and library entries without scanning', async ({ page }) => {
  await installPaletteData(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.command-group', { hasText: '最近会话' })).toBeVisible();
  await expect(dialog.locator('.command-group', { hasText: '资料库' })).toBeVisible();
  // Both groups are capped at five entries; the sixth and seventh sessions stay out.
  await expect(dialog.getByRole('option', { name: /面板会话/ })).toHaveCount(4);
  await expect(dialog.getByRole('option', { name: /未命名会话/ })).toHaveCount(1);
  await expect(dialog.getByRole('option', { name: '面板会话6' })).toHaveCount(0);
  await expect(dialog.getByRole('option', { name: /面板提示词|面板规则/ })).toHaveCount(5);
  // The palette reads the indexed snapshot only: opening it never triggers a scan.
  const opened = await page.evaluate(() => (window as typeof window & { __commands: string[] }).__commands);
  expect(opened).toContain('list_history_sessions');
  expect(opened).toContain('list_library_titles');
  expect(opened).not.toContain('refresh_history');
  // Choosing a session reuses the Records resume command and its default mode.
  await dialog.getByRole('option', { name: '面板会话1' }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __resumes: unknown[] }).__resumes)).toEqual([{ id: 's1', mode: 'normal' }]);
  expect(await page.evaluate(() => (window as typeof window & { __commands: string[] }).__commands)).not.toContain('refresh_history');
});

/** One terminal CLI, no projects or sessions: enough for the new-session entry points. */
async function installTerminalTool(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, launchForm: 'terminal', launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  });
}

test('new session leads the palette and Alt+N opens it from any page', async ({ page }) => {
  // The printed key follows the keyboard: macOS labels Option ⌥, everything else Alt.
  const altN = `${process.platform === 'darwin' ? '⌥' : 'Alt'}+N`;
  await installTerminalTool(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  const combobox = palette.getByRole('combobox', { name: '搜索页面、工具或项目' });
  await expect(combobox).toBeFocused();
  // The header row is the field; the input itself draws no second focus box.
  expect(await combobox.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe('none');
  const first = palette.getByRole('option').first();
  await expect(first).toHaveAccessibleName(/新建会话/);
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(first).toContainText(altN);
  await page.keyboard.press('Enter');
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(page.getByRole('dialog', { name: '新建工作台会话' })).toHaveCount(0);

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();
  await expect(launcher).toBeHidden();
  // Typing in a field keeps Alt+N for the field.
  const search = page.locator('main input[data-page-search]').first();
  await search.focus();
  await page.keyboard.press('Alt+N');
  await expect(launcher).toBeHidden();
  await search.blur();
  await page.keyboard.press('Alt+N');
  await expect(launcher).toBeVisible();
  // Leave the launcher composer before opening the global shortcut help with '?'.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();

  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: '键盘快捷键' })).toContainText(altN);
});

test('a desktop command-palette resume failure stays on the current page', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions = [
      { id: 'desk', toolId: 'cursor', nativeId: null, title: '桌面会话', cwd: null, model: null, projectId: null, startedAt: null, updatedAt: 2, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 },
      { id: 'term', toolId: 'codex', nativeId: null, title: '终端会话', cwd: null, model: null, projectId: null, startedAt: null, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['cursor', 'codex'], theme: 'light' }, tools: [{ id: 'cursor', name: 'Cursor' }, { id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'cursor', name: 'Cursor', launchForm: 'desktop', interfaceFormats: [], history: { state: 'available', reason: '' } }, { id: 'codex', name: 'Codex', launchForm: 'terminal', interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['cursor', 'codex'], preservedUnknown: [] };
          if (command === 'list_projects' || (command === 'list_library_items' || command === 'list_library_titles') || command === 'list_history_prices') return [];
          if (command === 'list_history_sessions') return sessions;
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'resume_history_session') throw new Error(args.id === 'desk' ? '桌面会话没有恢复' : '终端会话没有恢复');
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: /快速前往/ }).click();
  await page.getByRole('dialog', { name: '快速前往' }).getByRole('option', { name: '桌面会话' }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '桌面会话没有恢复' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toHaveCount(0);
  await page.getByRole('button', { name: /快速前往/ }).click();
  await page.getByRole('dialog', { name: '快速前往' }).getByRole('option', { name: '终端会话' }).click();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: '当前会话' }).getByRole('alert')).toContainText('终端会话没有恢复');
});

test('command palette hides the session and library groups when data is empty', async ({ page }) => {
  await installDesktop(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.command-group', { hasText: '页面' })).toBeVisible();
  await expect(dialog.locator('.command-group', { hasText: '最近会话' })).toHaveCount(0);
  await expect(dialog.locator('.command-group', { hasText: '资料库' })).toHaveCount(0);
  await expect(dialog.getByRole('option', { name: /未命名会话/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('command palette library entry jumps to the library page and opens the item', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await installPaletteData(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  // Empty query: the new-session action leads, then recent sessions ahead of pages.
  await expect.poll(async () => (await dialog.locator('.command-group').allTextContents()).slice(0, 2)).toEqual(['开始', '最近会话']);
  const groups = await dialog.locator('.command-group').allTextContents();
  expect(groups.indexOf('最近会话')).toBeLessThan(groups.indexOf('页面'));
  // Secondary action on a recent session jumps to Records and focuses that exact session instead of defaulting to s1.
  await dialog.getByRole('button', { name: '面板会话2 · 在记录中查看' }).click();
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
  await expect(page.locator('[data-session-id="s2"][aria-current="true"]')).toBeVisible();

  await page.keyboard.press('Control+K');
  await dialog.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('面板规则2');
  await page.keyboard.press('Enter');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();
  // The spotlight lands on the rule tab even though the library opens on prompts.
  await expect(page.getByRole('tab', { name: /^长期规则/ })).toHaveAttribute('aria-selected', 'true');
  const editor = page.getByRole('dialog', { name: '修改规则' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('标题')).toHaveValue('面板规则2');
  await expect(editor.getByRole('button', { name: '复制全文' })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('command palette preserves local navigation when async sources fail and can retry', async ({ page }) => {
  await page.addInitScript(() => {
    let failSources = true;
    Object.assign(window, {
      isTauri: true,
      __healPaletteSources: () => { failSources = false; },
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') {
            if (failSources) throw new Error('projects read failed');
            return [{ id: 'p-recovered', name: '恢复后的项目', path: 'C:/recovered', available: true, preferredTool: 'codex', lastOpened: 10, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
          }
          if (command === 'list_history_sessions' || (command === 'list_library_items' || command === 'list_library_titles')) {
            if (failSources) throw new Error('history read failed');
            return [];
          }
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command.startsWith('plugin:event|')) return 1;
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await openHome(page);
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.command-source-notice')).toContainText('部分最近内容暂未读入');
  // Local page and tool navigation remain available despite async failures.
  await expect(dialog.getByRole('option', { name: /设置/ })).toBeVisible();
  await expect(dialog.getByRole('option', { name: /Codex/ })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __healPaletteSources: () => void }).__healPaletteSources());
  await dialog.getByRole('button', { name: '重试读取' }).click();
  await expect(dialog.locator('.command-source-notice')).toHaveCount(0);
  await expect(dialog.getByRole('option', { name: /恢复后的项目/ })).toBeVisible();
});

test('workbench separates two sessions, marks a self-exit, and returns to management pages', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions = [
      { id: 's1', toolId: 'codex', projectId: 'p1', directory: 'C:/alpha', mode: 'normal', running: true, exitCode: null },
      { id: 's2', toolId: 'claude_code', projectId: 'p1', directory: 'C:/alpha', mode: 'yolo', running: true, exitCode: null },
    ];
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code' };
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    const writes: Array<{ sessionId: string; dataBase64: string }> = [];
    const closed: string[] = [];
    Object.assign(window, {
      isTauri: true, __writes: writes, __closed: closed, __events: bridge,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __emit: (event: string, payload: { sessionId?: string; exitCode?: number | null }) => {
        if (event === 'cliora:session-exit') {
          const item = sessions.find((entry) => entry.id === payload.sessionId);
          if (item) { item.running = false; item.exitCode = payload.exitCode ?? null; }
        }
        const id = bridge.listens[event];
        bridge.handlers[id]?.({ payload });
      },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light' }, tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_cli_adapters') return { registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], yoloAvailable: true, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } })), managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'list_projects') return [{ id: 'p1', name: 'Alpha', path: 'C:/alpha', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'replay_workbench_session') {
            const text = args.sessionId === 's2' ? 'claude-ready' : 'codex-ready';
            const encoded = btoa(text);
            const emitOutput = (dataBase64: string) => {
              const id = bridge.listens['cliora:session-output'];
              bridge.handlers[id]?.({ payload: { sessionId: args.sessionId, dataBase64 } });
            };
            queueMicrotask(() => {
              emitOutput(args.sessionId === 's2' ? encoded : btoa('ready'));
              if (args.sessionId === 's2') emitOutput(btoa('!'));
            });
            return encoded;
          }
          if (command === 'write_workbench_session') { writes.push({ sessionId: args.sessionId, dataBase64: args.dataBase64 }); return null; }
          if (command === 'resize_workbench_session') return null;
          if (command === 'close_workbench_session') { closed.push(args.sessionId); const index = sessions.findIndex((item) => item.id === args.sessionId); if (index >= 0) sessions.splice(index, 1); return null; }
          if (command === 'set_theme') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: args.theme }, tools: [] };
          if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
          if ((command === 'list_library_items' || command === 'list_library_titles') || command === 'list_history_sessions' || command === 'list_history_prices' || command === 'refresh_history' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'list_rule_placements' || command === 'list_portable_items' || command === 'list_native_mcp' || command === 'scan_native_skills') return [];
          if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
          if (command === 'get_usage_report') return { generatedAt: 0, from: null, to: null, bucket: 'day', currency: 'USD', previous: null, timeline: [], totals: { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 }, byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0, partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: null, priceSources: [], scans: [] };
          if (command === 'get_webdav_status') return { configured: false, enabled: false, endpoint: null, lastSuccess: null, lastError: null, retryAfter: null, uploaded: 0, downloaded: 0, pendingChanges: 0, conflicts: [] };
          if (command === 'plugin:event|listen') { bridge.listens[args.event] = args.handler; return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  const codex = page.getByRole('tab', { name: /Codex/ });
  const claude = page.getByRole('tab', { name: /Claude Code/ });
  // The project is named by the group above, not again in each row.
  const alpha = page.locator('[data-group]').filter({ hasText: 'Alpha' });
  await expect(alpha.getByRole('tab', { name: /Codex/ })).toBeVisible();
  // Rail cards only flag the exceptional YOLO mode; the normal mode stays in the stage header.
  await expect(codex).not.toContainText('YOLO');
  await expect(claude).toContainText('YOLO');
  await expect(alpha.getByRole('tab', { name: /Claude Code/ })).toBeVisible();

  // Pressing a card and dragging it up or down reorders the rail; the release does not reselect it.
  const railList = page.getByRole('tablist', { name: '会话列表' });
  await expect(railList.getByRole('tab').first()).toHaveText(/Codex/);
  await expect(railList.locator('[draggable="true"]')).toHaveCount(0);
  const selectedBefore = await railList.getByRole('tab', { selected: true }).getAttribute('data-session-id');
  const from = (await claude.boundingBox())!;
  const to = (await codex.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 12, { steps: 3 });
  await expect(railList.locator('[data-dragging]')).toHaveCount(1);
  await page.mouse.move(to.x + to.width / 2, to.y + 6, { steps: 6 });
  await expect(railList.locator('[data-drop="before"] [data-session-id="s1"]')).toHaveCount(1);
  await page.mouse.up();
  await expect(railList.getByRole('tab').first()).toHaveText(/Claude Code/);
  await expect(railList.locator('[data-dragging]')).toHaveCount(0);
  await expect(railList.getByRole('tab', { selected: true })).toHaveAttribute('data-session-id', selectedBefore!);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-rail-arrange') ?? 'null')?.order?.slice(0, 2))).toEqual(['s2', 's1']);
  // A short press without travel stays a plain click.
  await codex.click();
  await expect(codex).toHaveAttribute('aria-selected', 'true');
  await expect(railList.getByRole('tab').first()).toHaveText(/Claude Code/);
  // Selecting a session focuses its terminal on a deferred frame. Under full-suite
  // load that frame can land after the next commands, stealing focus mid-test; wait
  // for the real focus to settle before moving it to the rail (ADR-7).
  await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
  // The keyboard twin moves the focused card back down.
  await claude.focus();
  await expect(claude).toBeFocused();
  await page.keyboard.press('Alt+Shift+ArrowDown');
  await expect(railList.getByRole('tab').first()).toHaveText(/Codex/);
  await expect(claude).toBeFocused();
  // Native HTML5 drag events are not a reorder path.
  await page.evaluate(() => {
    const source = document.querySelector('[data-session-id="s2"]')!.parentElement!;
    const target = document.querySelector('[data-session-id="s1"]')!.parentElement!;
    const dataTransfer = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
    const rect = target.getBoundingClientRect();
    for (const type of ['dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: rect.left + 12, clientY: rect.top + 8 }));
    }
  });
  await expect(railList.getByRole('tab').first()).toHaveText(/Codex/);
  const codexOutput = page.locator('.xterm-accessibility-tree').first();
  await expect(codexOutput).toContainText('codex-ready');
  await expect(codexOutput).not.toContainText('codex-readyready');
  const stage = page.getByRole('region', { name: '当前会话' });
  // A CLI names its task through OSC 0; the header keeps the spinner glyph, the rail row has its own state icon.
  await page.evaluate(() => {
    const bridge = (window as unknown as { __events: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } }).__events;
    const title = String.fromCharCode(0x1b) + ']0;\u280b \u4fee\u590d\u767b\u5f55' + String.fromCharCode(7);
    const bytes = new TextEncoder().encode(title);
    bridge.handlers[bridge.listens['cliora:session-output']]?.({ payload: { sessionId: 's1', dataBase64: btoa(String.fromCharCode(...bytes)) } });
  });
  await expect(stage.locator('h2')).toHaveText('⠋ 修复登录');
  await expect(codex.locator('strong')).toHaveText(/^修复登录$/);
  await expect(codex.locator('[class*="sessionPlace"]')).toHaveCount(0);
  await expect(stage).toContainText('修复登录');
  // User-facing emoji in an OSC title survives title sanitizing. This is
  // important for remote CLIs that use emoji to indicate the active task.
  await page.evaluate(() => {
    const bridge = (window as unknown as { __events: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } }).__events;
    const title = String.fromCharCode(0x1b) + ']0;✨ 远端修复' + String.fromCharCode(7);
    const bytes = new TextEncoder().encode(title);
    bridge.handlers[bridge.listens['cliora:session-output']]?.({ payload: { sessionId: 's1', dataBase64: btoa(String.fromCharCode(...bytes)) } });
  });
  await expect(stage.locator('h2')).toHaveText('✨ 远端修复');
  await expect(codex.locator('strong')).toHaveText(/^远端修复$/);
  await codex.click({ button: 'right' });
  const rowMenu = page.getByRole('menu', { name: 'Codex 会话操作' });
  await expect(rowMenu.getByRole('menuitem')).toHaveText(['置顶', '收藏', '重命名会话', '归档会话', '复制工作目录路径', '结束此会话']);
  await page.keyboard.press('Escape');
  await expect(rowMenu).toHaveCount(0);
  await expect(codex).toBeFocused();
  await codex.press('Shift+F10');
  await expect(rowMenu).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(rowMenu).toHaveCount(0);
  // Pinning remains available without drag sorting and moves Claude Code to the top.
  await claude.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Claude Code 会话操作' }).getByRole('menuitem', { name: '置顶' }).click();
  await expect(railList.getByRole('tab').first()).toHaveText(/Claude Code/);
  await expect(claude.locator('[data-rail-pinned]')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-rail-arrange') ?? '{}'))).toMatchObject({ pinned: ['s2'] });
  await codex.click();
  await expect(codex).toHaveAttribute('aria-selected', 'true');
  // The title bar names the CLI through its icon, not as text beside the title.
  await expect(stage.getByRole('img', { name: 'Codex' })).toBeVisible();
  await expect(stage).toContainText('Alpha');
  // Normal mode is the default and stays quiet; only YOLO is called out.
  await expect(stage.getByText('普通', { exact: true })).toHaveCount(0);
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.type('a');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writes: Array<{ sessionId: string }> }).__writes.map((item) => item.sessionId))).toEqual(['s1']);
  await claude.click();
  await expect(stage).toContainText('Claude Code');
  await expect(stage).toContainText('YOLO');
  const claudeOutput = page.locator('.xterm-accessibility-tree').last();
  await expect(claudeOutput).toContainText('claude-ready!');
  await expect(claudeOutput).not.toContainText('claude-readyclaude-ready');
  await page.evaluate(() => { (window as unknown as { __writes: unknown[] }).__writes.length = 0; });
  await stageMenuAction(page, /^快捷输入/);
  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' });
  const composerInput = composer.getByRole('textbox');
  await composerInput.fill('second-session draft');
  await codex.click();
  await expect(composerInput).toHaveValue('');
  await composerInput.fill('  first draft  ');
  await claude.click();
  await expect(composerInput).toHaveValue('second-session draft');
  await composerInput.fill('  second draft  ');
  await composerInput.press('Enter');
  await expect(composerInput).toHaveValue('');
  await codex.click();
  await expect(composerInput).toHaveValue('  first draft  ');
  await composerInput.press('Enter');
  await expect(composerInput).toBeFocused();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writes: Array<{ sessionId: string; dataBase64: string }> }).__writes.map((item) => ({ sessionId: item.sessionId, text: atob(item.dataBase64) })))).toEqual([
    { sessionId: 's2', text: '  second draft  \r' },
    { sessionId: 's1', text: '  first draft  \r' },
  ]);
  const collapsed = await composerInput.boundingBox();
  await composerInput.fill(Array.from({ length: 6 }, (_, index) => `line-${index + 1}`).join('\n'));
  await expect.poll(async () => (await composerInput.boundingBox())!.height).toBeGreaterThan(collapsed!.height);
  expect((await composerInput.boundingBox())!.height).toBeLessThanOrEqual(144);
  // The terminal refits a frame or two after the input grew; read both boxes in one frame once it settled.
  await expect.poll(() => composer.evaluate((node) => {
    const terminal = [...node.closest('section[aria-label="当前会话"]')!.querySelectorAll('.xterm')].find((item) => item.getClientRects().length)!;
    return node.getBoundingClientRect().top - terminal.getBoundingClientRect().bottom;
  })).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => { (window as unknown as { __writes: unknown[] }).__writes.length = 0; });
  await claude.click();
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.type('z');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writes: Array<{ sessionId: string }> }).__writes.map((item) => item.sessionId))).toEqual(['s2']);
  await stage.getByRole('button', { name: '更多终端操作' }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '结束此会话' }).click();
  const endConfirmation = page.getByRole('dialog', { name: '结束这个会话？' });
  await expect(endConfirmation).toBeVisible();
  await endConfirmation.getByRole('button', { name: '取消' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __closed: string[] }).__closed)).toEqual([]);
  await stage.getByRole('button', { name: '更多终端操作' }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '结束此会话' }).click();
  await endConfirmation.getByRole('button', { name: '结束进程' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __closed: string[] }).__closed)).toEqual(['s2']);
  await expect(claude).toHaveCount(0);
  await expect(codex).toBeVisible();
  await page.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit('cliora:session-exit', { sessionId: 's1', exitCode: 0 }));
  await expect(codex).toContainText('已结束');
  await expect(stage).toContainText('已结束');
  const openPage = async (name: string) => {
    const button = nav.getByRole('button', { name, exact: true });
    const discard = page.getByRole('dialog', { name: '放弃未保存修改？' });
    await button.click();
    if (await discard.isVisible()) await discard.getByRole('button', { name: '放弃修改' }).click();
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
    // Stay until the tools workspace paints. Leaving earlier skips the probe render.
    if (name === '工具') await expect(page.getByText('安装与更新', { exact: true }).first()).toBeVisible();
  };
  for (const name of ['首页', '工作台', '工具', '资料库', '记录']) await openPage(name);
  // Settings is a modal over the page, not a destination itself.
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await openPage('工作台');
  await expect(codex).toContainText('已结束');
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveCount(0);
});

test('a late session-switch focus frame does not take the keyboard from the quick input', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions = [
      { id: 's1', toolId: 'codex', projectId: 'p1', directory: 'C:/alpha', mode: 'normal', running: true, exitCode: null },
      { id: 's2', toolId: 'claude_code', projectId: 'p1', directory: 'C:/alpha', mode: 'normal', running: true, exitCode: null },
    ];
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code' };
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    const writes: Array<{ sessionId: string; dataBase64: string }> = [];
    // Frames requested while holding are kept until released. This stands in for a busy main
    // thread whose next frame lands after the user (or a test) has already moved on.
    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const held = new Map<number, FrameRequestCallback>();
    let holding = false;
    let nextHeld = -1;
    window.requestAnimationFrame = (callback) => {
      if (!holding) return requestFrame(callback);
      const id = nextHeld--;
      held.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = (id) => { if (id < 0) held.delete(id); else cancelFrame(id); };
    Object.assign(window, {
      isTauri: true, __writes: writes,
      __holdFrames: () => { holding = true; },
      __releaseFrames: () => {
        holding = false;
        const callbacks = [...held.values()];
        held.clear();
        for (const callback of callbacks) callback(performance.now());
        return callbacks.length;
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light' }, tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_cli_adapters') return { registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], yoloAvailable: true, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } })), managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'list_projects') return [{ id: 'p1', name: 'Alpha', path: 'C:/alpha', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'replay_workbench_session') return btoa(args.sessionId === 's2' ? 'claude-ready' : 'codex-ready');
          if (command === 'write_workbench_session') { writes.push({ sessionId: args.sessionId, dataBase64: args.dataBase64 }); return null; }
          if (command === 'plugin:event|listen') { bridge.listens[args.event] = args.handler; return args.handler; }
          if (command === 'list_library_items' || command === 'list_library_titles' || command === 'list_history_sessions') return [];
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const codex = page.getByRole('tab', { name: /Codex/ });
  const claude = page.getByRole('tab', { name: /Claude Code/ });
  await codex.click();
  await expect(codex).toHaveAttribute('aria-selected', 'true');
  await stageMenuAction(page, /^快捷输入/);
  const composerInput = stage.getByRole('region', { name: '多行输入与提示词投递' }).getByRole('textbox');
  await composerInput.fill('earlier draft');
  const writes = () => page.evaluate(() => (window as unknown as { __writes: Array<{ sessionId: string; dataBase64: string }> }).__writes.map((item) => ({ sessionId: item.sessionId, text: atob(item.dataBase64) })));

  // Switch with the focus frames held, move into the quick input and type, then let the late
  // frames run. The typed text must stay in the quick input and be what Enter sends.
  await page.evaluate(() => (window as unknown as { __holdFrames: () => void }).__holdFrames());
  await claude.click();
  await expect(claude).toHaveAttribute('aria-selected', 'true');
  await expect(composerInput).toHaveValue('');
  await composerInput.fill('typed after switch');
  expect(await page.evaluate(() => (window as unknown as { __releaseFrames: () => number }).__releaseFrames())).toBeGreaterThan(0);
  await expect(composerInput).toBeFocused();
  await expect(composerInput).toHaveValue('typed after switch');
  await page.keyboard.press('Enter');
  await expect(composerInput).toHaveValue('');
  await expect.poll(writes).toEqual([{ sessionId: 's2', text: 'typed after switch\r' }]);

  // The same for a switch back to a session with a saved draft that is replaced before the frame.
  await page.evaluate(() => (window as unknown as { __holdFrames: () => void }).__holdFrames());
  await codex.click();
  await expect(codex).toHaveAttribute('aria-selected', 'true');
  await expect(composerInput).toHaveValue('earlier draft');
  await composerInput.fill('replacement');
  expect(await page.evaluate(() => (window as unknown as { __releaseFrames: () => number }).__releaseFrames())).toBeGreaterThan(0);
  await expect(composerInput).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(writes).toEqual([{ sessionId: 's2', text: 'typed after switch\r' }, { sessionId: 's1', text: 'replacement\r' }]);

  // Without an editable field in between, the late frame still hands the keyboard to the terminal.
  await page.evaluate(() => (window as unknown as { __holdFrames: () => void }).__holdFrames());
  await claude.click();
  await expect(claude).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => (window as unknown as { __releaseFrames: () => number }).__releaseFrames());
  await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
});

test('workbench modal dialog scales to 40+ CLIs, supports on-demand composer, find, bell attention, and ended cleanup', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions: Array<{ id: string; toolId: string; projectId: string | null; directory: string; mode: string; running: boolean; exitCode: number | null; startedAt: number }> = [];
    const launches: Array<Record<string, unknown>> = [];
    const writes: Array<{ sessionId: string; text: string }> = [];
    const closed: string[] = [];
    const names: Record<string, string> = {
      codex: 'Codex',
      claude_code: 'Claude Code',
      ...Object.fromEntries(Array.from({ length: 42 }, (_, idx) => [`cli_tool_${idx + 1}`, `CLI Tool ${idx + 1}`])),
    };
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    Object.assign(window, {
      isTauri: true, __launches: launches, __writes: writes, __closed: closed,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __emitExit: (sessionId: string, exitCode: number) => {
        const item = sessions.find((entry) => entry.id === sessionId);
        if (item) { item.running = false; item.exitCode = exitCode; }
        const id = bridge.listens['cliora:session-exit'];
        bridge.handlers[id]?.({ payload: { sessionId, exitCode } });
      },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light' }, tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_cli_adapters') return { registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: true, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } })), managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'list_projects') return [{ id: 'p1', name: 'Alpha', path: 'C:/alpha', available: true, preferredTool: 'claude_code', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
          if ((command === 'list_library_items' || command === 'list_library_titles')) return args.kind === 'prompt' ? [{ id: 'pr1', kind: 'prompt', title: '代码审查', body: '请审查当前改动', category: '开发', projectId: null, version: 1, updatedAt: 1 }, ...Array.from({ length: 31 }, (_, index) => ({ id: `pr${index + 2}`, kind: 'prompt', title: `提示词 ${index + 2}`, body: `第 ${index + 2} 条提示词正文`, category: '开发', projectId: null, version: 1, updatedAt: 1 }))] : [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'launch_cli') {
            launches.push(args.request);
            const id = `wb-${sessions.length + 1}`;
            sessions.push({
              id,
              toolId: args.request.toolId,
              projectId: args.request.projectId ?? null,
              directory: args.request.projectId === 'p1' ? 'C:/alpha' : (args.request.directory ?? 'C:/home'),
              mode: args.request.mode,
              running: true,
              exitCode: null,
              startedAt: Date.now(),
            });
            return { toolId: args.request.toolId, projectId: args.request.projectId ?? null, mode: args.request.mode, terminal: 'workbench', status: 'session_started', sessionId: id };
          }
          if (command === 'replay_workbench_session') return btoa(`welcome-${args.sessionId}\r\nready-line-alpha`);
          if (command === 'write_workbench_session') {
            writes.push({ sessionId: args.sessionId, text: atob(args.dataBase64) });
            return null;
          }
          if (command === 'resize_workbench_session') return null;
          if (command === 'close_workbench_session') {
            closed.push(args.sessionId);
            const idx = sessions.findIndex((item) => item.id === args.sessionId);
            if (idx >= 0) sessions.splice(idx, 1);
            return null;
          }
          if (command === 'plugin:event|listen') { bridge.listens[args.event] = args.handler; return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(page.getByRole('dialog', { name: '新建工作台会话' })).toHaveCount(0);

  // Select workspace project (which auto-selects Claude Code) and choose YOLO mode directly on the launcher + library prompt
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Alpha/ }).click();
  await launcher.getByRole('radio', { name: /YOLO/ }).click();
  await launcher.getByRole('button', { name: '代码审查' }).click();
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);

  await expect(page.locator('[data-group]').filter({ hasText: 'Alpha' }).getByRole('tab', { name: /Claude Code/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toContainText('YOLO');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches)).toEqual([
    { toolId: 'claude_code', projectId: 'p1', sessionId: null, mode: 'yolo', directory: null, initialPrompt: '请审查当前改动', worktreeIntent: 'given', taskText: '请审查当前改动' },
  ]);

  // Open the docked quick-input composer and send multi-line / prompt text
  await stage.locator('.xterm-screen').click();
  await page.keyboard.press('ControlOrMeta+Shift+M');
  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' }).getByRole('textbox');
  // 32 library prompts: three stay in the row (pills or its 更多 menu), the rest open in one searchable list.
  const promptGroup = stage.getByRole('group', { name: '资料库提示词' });
  await expect(promptGroup.locator('button[data-variant]:not([data-select-trigger])')).toHaveCount(3);
  const allPrompts = promptGroup.getByRole('button', { name: '查找提示词', exact: true });
  await allPrompts.click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await expect(picker.getByText('共 32 条', { exact: true })).toBeVisible();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('第 30 条');
  await picker.getByRole('button', { name: /提示词 30/ }).click();
  await expect(picker.locator('pre')).toHaveText('第 30 条提示词正文');
  await picker.getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer).toHaveValue('第 30 条提示词正文');
  await expect(composer).toBeFocused();
  await composer.fill('status check');
  await composer.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writes: Array<{ sessionId: string; text: string }> }).__writes)).toEqual([
    { sessionId: 'wb-1', text: 'status check\r' },
  ]);

  // Search terminal output
  await page.keyboard.press('ControlOrMeta+Shift+F');
  await stage.getByRole('searchbox', { name: '在终端输出中查找…' }).fill('ready-line');
  await expect(stage).toContainText('1 / 1');

  // Toggle Focus Mode
  await stageMenuAction(page, /^专注模式/);
  await expect(stage.getByRole('button', { name: '退出专注模式（显示侧栏）' })).toBeVisible();
  await stage.getByRole('button', { name: '退出专注模式（显示侧栏）' }).click();

  // Open Direct-Chat Launcher from the rail, search among 40+ CLIs by ID, and submit with Mod+Enter from the prompt field
  const rail = page.getByRole('complementary', { name: '会话列表' });
  await rail.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(launcher).toBeVisible();
  await launcher.getByRole('button', { name: 'CLI 工具' }).click();
  await page.getByRole('textbox', { name: '搜索 40+ CLI 工具名称或标识' }).fill('cli_tool_38');
  await page.getByRole('option', { name: /CLI Tool 38/ }).click();
  const promptField = launcher.getByRole('textbox', { name: '初始提示词（可选）' });
  await promptField.focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(launcher).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /CLI Tool 38/ })).toBeVisible();

  // Mark wb-1 exited; the ended group folds away and its clear action removes it
  await page.evaluate(() => (window as unknown as { __emitExit: (id: string, code: number) => void }).__emitExit('wb-1', 0));
  const endedGroup = rail.getByRole('button', { name: /已结束/, expanded: true });
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toBeVisible();
  await endedGroup.click();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /CLI Tool 38/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-ended-collapsed'))).toBe('true');
  await rail.getByRole('button', { name: /已结束/, expanded: false }).click();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toBeVisible();
  await rail.getByRole('button', { name: '清理已结束' }).click();
  await expect(page.getByRole('tab', { name: /CLI Tool 38/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveCount(0);
});

test('workbench re-reads library prompts after the library changes', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions: Array<{ id: string; toolId: string; projectId: string | null; directory: string; mode: string; running: boolean; exitCode: number | null; startedAt: number }> = [];
    const library = { prompts: [{ id: 'pr1', kind: 'prompt', title: '旧标题', body: '旧正文', category: '', projectId: null, version: 1, updatedAt: 1 }] };
    const bridge: { handlers: Array<(event: { payload: unknown }) => void> } = { handlers: [] };
    Object.assign(window, {
      isTauri: true, __library: library,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'light' }, tools: [{ id: 'claude_code', name: 'Claude Code', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'claude_code', name: 'Claude Code', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: true, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['claude_code'], preservedUnknown: [] };
          if (command === 'list_projects') return [{ id: 'p1', name: 'Alpha', path: 'C:/alpha', available: true, preferredTool: 'claude_code', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
          if ((command === 'list_library_items' || command === 'list_library_titles')) return args.kind === 'prompt' ? library.prompts.map((item) => ({ ...item })) : [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'launch_cli') {
            const id = `wb-${sessions.length + 1}`;
            sessions.push({ id, toolId: args.request.toolId, projectId: args.request.projectId ?? null, directory: 'C:/alpha', mode: args.request.mode, running: true, exitCode: null, startedAt: Date.now() });
            return { toolId: args.request.toolId, projectId: args.request.projectId ?? null, mode: args.request.mode, terminal: 'workbench', status: 'session_started', sessionId: id };
          }
          if (command === 'replay_workbench_session') return btoa('ready');
          if (command === 'plugin:event|listen') return args.handler;
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  });
  const rename = (title: string) => page.evaluate((next) => {
    (window as unknown as { __library: { prompts: Array<{ title: string; body: string }> } }).__library.prompts[0].title = next;
  }, title);

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('group', { name: '资料库提示词' })).toContainText('旧标题');
  await nav.getByRole('button', { name: '首页', exact: true }).click();

  // Editing the library between openings shows the new title on the next visit to the launcher.
  await rename('新标题');
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(launcher.getByRole('group', { name: '资料库提示词' })).toContainText('新标题');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Alpha/ }).click();
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);

  await stage.locator('.xterm-screen').click();
  await page.keyboard.press('ControlOrMeta+Shift+M');
  const composerPrompts = stage.getByRole('group', { name: '资料库提示词' });
  await expect(composerPrompts).toContainText('新标题');
  await draftCaretSettled(page);
  await page.keyboard.press('Escape');
  await expect(composerPrompts).toHaveCount(0);

  // Reopening the composer re-reads the library too.
  await rename('第三版');
  await stage.locator('.xterm-screen').click();
  await page.keyboard.press('ControlOrMeta+Shift+M');
  await expect(composerPrompts).toContainText('第三版');
});

test('command palette surfaces live workbench sessions and searches deep settings and usage sections', async ({ page }) => {
  await page.addInitScript(() => {
    // The native snapshot lists favorites first, however old they are.
    const entry = (id: string, title: string, updatedAt: number, favorite: boolean) => ({ id, toolId: 'codex', nativeId: null, title, cwd: null, model: null, projectId: null, startedAt: null, updatedAt, favorite, partial: false, stale: false, messageCount: 1, usageCount: 0 });
    const history = [...Array.from({ length: 30 }, (_, index) => entry(`old-${index}`, `旧收藏 ${index}`, 100 - index, true)), entry('recent-1', '最近的会话', 5000, false), entry('recent-2', '次近的会话', 4000, false)];
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: any = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, launchForm: 'terminal', launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_workbench_sessions') return [{ id: 'live-1', toolId: 'codex', projectId: null, directory: 'C:/repos/alpha-service', mode: 'normal', running: true, exitCode: null }];
          if (command === 'replay_workbench_session') return btoa('\x1b]0;Draft release notes\x07ready');
          if (command === 'list_history_sessions') return history.slice(0, args.filter.limit);
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_usage_report') return { generatedAt: 0, from: null, to: null, bucket: 'day', currency: 'USD', previous: null, timeline: [], totals: { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 }, byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0, partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: null, priceSources: [], scans: [] };
          if (command === 'get_webdav_status') return { configured: false, enabled: false, endpoint: '', lastSuccess: null, lastError: null, pendingChanges: 0, retryAfter: null, uploaded: 0, downloaded: 0, conflicts: [] };
          if (command.startsWith('plugin:event|')) return 1;
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await expect(page.locator('[data-session-id="live-1"]')).toContainText('Draft release notes');
  await openHome(page);
  // Keys pressed before the shell mounts never reach the shortcut listener.
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await page.keyboard.press('Control+K');
  const dialog = page.getByRole('dialog', { name: '快速前往' });
  await expect(dialog).toBeVisible();
  // Active workbench sessions appear at rest; deep settings sections stay hidden until searched.
  await expect(dialog.locator('.command-group', { hasText: '进行中会话' })).toBeVisible();
  await expect(dialog.getByRole('option', { name: /alpha-service/ })).toBeVisible();
  // It is named by its title, although the workbench is not the page on screen.
  await expect(dialog.locator('[data-command-id="live-session-live-1"] .command-label')).toHaveText('Draft release notes');
  // History comes newest first: old favorites do not push out recent sessions.
  await expect(dialog.locator('[data-command-id^="session-"] .command-label').first()).toHaveText('最近的会话');
  await expect(dialog.locator('[data-command-id^="session-"] .command-label').nth(1)).toHaveText('次近的会话');
  await expect(dialog.getByRole('option', { name: /同步与备份/ })).toHaveCount(0);

  // Searching "webdav" jumps directly to the Settings modal -> Sync & backup.
  const input = dialog.getByRole('combobox', { name: '搜索页面、工具或项目' });
  await input.fill('webdav');
  await expect(dialog.getByRole('option', { name: /同步与备份/ })).toBeVisible();
  await page.keyboard.press('Enter');
  const settingsModal = page.getByRole('dialog', { name: '设置' });
  await expect(settingsModal).toBeVisible();
  await expect(settingsModal.getByRole('tab', { name: '同步与备份', exact: true })).toHaveAttribute('aria-selected', 'true');

  // Searching "token" jumps directly to Records -> Usage.
  await page.keyboard.press('Control+K');
  await dialog.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('token');
  await expect(dialog.getByRole('option', { name: /用量总览/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab', { name: '用量', exact: true })).toHaveAttribute('aria-selected', 'true');

  // Selecting the live session switches straight to Workbench on that session.
  await page.keyboard.press('Control+K');
  await dialog.getByRole('option', { name: /alpha-service/ }).click();
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('Draft release notes');
});

test('home uses compact page header and dark theme keeps clear surface and muted-text separation', async ({ page }) => {
  await installDesktop(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await expect(page.getByText('正在读取本机设置')).toBeHidden();
  await openHome(page);

  const header = page.locator('header.page-head');
  await expect(header).toHaveAttribute('data-compact', 'true');
  await expect(header.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await expect(header.getByRole('button', { name: '新建会话' })).toBeVisible();
  const headerBox = await header.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(headerBox!.height).toBeLessThanOrEqual(64);
  await expectNoHorizontalScroll(page);

  // One entry steps through the three themes: system, light, dark.
  await page.getByRole('button', { name: /^切换主题/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: /^切换主题/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string) => style.getPropertyValue(name).trim().toLowerCase();
    const parseHex = (hex: string) => [0, 2, 4].map((offset) => parseInt(hex.slice(1 + offset, 3 + offset), 16));
    const luminance = (hex: string) => {
      const [r, g, b] = parseHex(hex).map((value) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const sidebar = read('--sidebar');
    const bg = read('--bg');
    const surface = read('--surface');
    const surfaceRaised = read('--surface-raised');
    const surface2 = read('--surface-2');
    const surface3 = read('--surface-3');
    const line = read('--line');
    const text3 = read('--text-3');
    return {
      surfaces: [sidebar, bg, surface, surfaceRaised, surface2, surface3],
      line,
      text3OnSurface3: contrast(text3, surface3),
    };
  });
  // The sidebar is part of the frame; the page and every step above it are apart from it and from each other.
  expect(tokens.surfaces[0]).toBe(tokens.surfaces[1]);
  expect(new Set(tokens.surfaces).size).toBe(5);
  expect(tokens.line).not.toBe(tokens.surfaces[2]);
  expect(tokens.text3OnSurface3).toBeGreaterThanOrEqual(4.5);
});
