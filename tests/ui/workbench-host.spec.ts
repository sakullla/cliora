import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openHome } from './loadApp';

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

const host = {
  id: 'host-1',
  name: '测试远程主机',
  host: '212.60.153.19',
  port: 22,
  user: 'root',
  authMethod: 'key',
  identityFile: '',
  sshConfig: null,
  defaultPath: '/srv/project',
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

/** Hold list_remote_targets until the test releases it, so the workbench mounts against an empty host list. */
async function installHostDesktop(page: Page, options: { savedHost?: boolean; holdTargets?: boolean; savedFolders?: boolean } = {}) {
  await page.addInitScript(({ host, savedHost, holdTargets, savedFolders }) => {
    if (savedHost) localStorage.setItem('cliora:remote-target', host.id);
    else localStorage.removeItem('cliora:remote-target');
    let releaseTargets = () => {};
    const targetsReady = new Promise<void>((resolve) => { releaseTargets = resolve; });
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code' };
    const tools = Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' }));
    const registered = Object.entries(names).map(([id, name]) => ({
      id, name, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal',
      nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
    }));
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    Object.assign(window, {
      isTauri: true,
      __releaseTargets: () => releaseTargets(),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light', remote_ssh_enabled: true }, tools };
          if (command === 'list_cli_adapters') return { registered, managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'list_remote_targets') {
            if (holdTargets) await targetsReady;
            return [host];
          }
          // The host has /srv/project/kept; /srv/project/elsewhere was saved but does not exist there.
          const folders = savedFolders ? [
            { id: 'kept', targetId: host.id, name: 'kept', path: '/srv/project/kept', preferredTool: null, updatedAt: 2 },
            { id: 'elsewhere', targetId: host.id, name: 'elsewhere', path: '/srv/project/elsewhere', preferredTool: null, updatedAt: 3 },
          ] : [];
          const deleted = ((window as unknown as { __deletedRemote?: string[] }).__deletedRemote ??= []);
          if (command === 'list_remote_directories') return { parent: args.parent, items: args.parent === '/srv/project' ? ['/srv/project/kept'] : [], truncated: false };
          if (command === 'list_remote_projects') return folders.filter((item) => !deleted.includes(item.id));
          if (command === 'delete_remote_project') { deleted.push(String(args.id)); return null; }
          if (command === 'list_projects') return savedFolders ? [{ id: 'local-app', name: 'local-app', path: 'C:/work/local-app', available: true, preferredTool: null, lastOpened: 5, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }] : [];
          if (command === 'plugin:dialog|open') {
            const result = (window as unknown as { __dialogResult?: string | null }).__dialogResult;
            if (result === 'fail') throw new Error('系统文件夹对话框不可用');
            return result ?? null;
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions' || command === 'list_projects' || command === 'list_remote_projects' || command === 'list_remote_sessions' || command === 'list_library_items') return [];
          if (command === 'plugin:event|listen') { bridge.listens[String(args.event ?? '')] = Number(args.handler ?? 0); return args.handler ?? 0; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  }, { host, savedHost: options.savedHost ?? false, holdTargets: options.holdTargets ?? false, savedFolders: options.savedFolders ?? false });
}

test('a failed local folder dialog is reported in the launcher and keeps the choices; cancelling stays silent', async ({ page }) => {
  await installHostDesktop(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const cliSelect = launcher.getByRole('button', { name: 'CLI 工具' });
  await cliSelect.click();
  await page.getByRole('option', { name: /Claude Code/ }).click();
  await expect(cliSelect).toContainText('Claude Code');
  const workspace = launcher.getByRole('button', { name: '工作目录 / 项目' });
  const before = await workspace.getAttribute('title');

  // Cancel resolves null: no message.
  await page.evaluate(() => { (window as unknown as { __dialogResult?: string | null }).__dialogResult = null; });
  await workspace.click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('alert')).toHaveCount(0);

  // A real dialog failure is visible in-place on the launcher; nothing the user chose is lost.
  await page.evaluate(() => { (window as unknown as { __dialogResult?: string | null }).__dialogResult = 'fail'; });
  if (!(await page.getByRole('button', { name: '选择其他文件夹…' }).isVisible())) await workspace.click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  await expect(launcher.getByRole('alert')).toContainText('系统文件夹对话框不可用');
  await expect(launcher).toBeVisible();
  await expect(cliSelect).toContainText('Claude Code');
  await expect(workspace).toHaveAttribute('title', before ?? '');

  // Retrying with a working dialog applies the folder and clears the failure.
  await page.evaluate(() => { (window as unknown as { __dialogResult?: string | null }).__dialogResult = 'C:/picked folder'; });
  if (!(await page.getByRole('button', { name: '选择其他文件夹…' }).isVisible())) await workspace.click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  await expect(workspace).toHaveAttribute('title', /C:\/picked folder/);
  await expect(launcher.getByRole('alert')).toHaveCount(0);
  await expect(cliSelect).toContainText('Claude Code');
});

test('a saved remote host stays the workbench target while its list is still loading', async ({ page }) => {
  await installHostDesktop(page, { savedHost: true, holdTargets: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toBeVisible();
  // The host list is still pending. This used to treat that gap as "host missing" and launch locally.
  await page.waitForTimeout(100);
  await page.evaluate(() => (window as unknown as { __releaseTargets: () => void }).__releaseTargets());
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const sidebarHost = page.locator('.sidebar-host').getByRole('button', { name: '运行位置：测试远程主机' });
  await expect(sidebarHost).toBeVisible();
  // A wide expanded sidebar keeps the only host switcher; the launcher does not repeat it.
  await expect(stage.getByRole('button', { name: /^运行位置：/ })).toHaveCount(0);
  // A host uses the same direct-chat launcher as this computer; its home entry points at the host.
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', '默认主目录 · 测试远程主机 · /srv/project');
  await expect(page.getByRole('dialog', { name: '选择远程文件夹' })).toHaveCount(0);
});

test('a typed remote path stays in the picker path field', async ({ page }) => {
  await installHostDesktop(page, { savedHost: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  const dialog = page.getByRole('dialog', { name: '选择远程文件夹' });
  await expect(dialog.getByRole('navigation', { name: '当前位置' })).toContainText('srv');
  await dialog.getByRole('button', { name: '输入路径' }).click();
  const path = dialog.getByRole('textbox', { name: '远程路径' });
  await expect(path).toHaveValue('/srv/project');
  expect(await path.evaluate((input) => getComputedStyle(input).userSelect)).toBe('text');
  await path.fill('/tmp/typed-project');
  await page.evaluate(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  await page.waitForTimeout(200);
  await expect(path).toHaveValue('/tmp/typed-project');
  await path.press('Enter');
  await expect(dialog.locator('footer code')).toHaveText('/tmp/typed-project');
  await dialog.getByRole('button', { name: '选择此文件夹' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', 'typed-project · /tmp/typed-project');
});

test('moving onto manage hosts does not shift the host menu', async ({ page }) => {
  await installHostDesktop(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  const menu = page.locator('.host-switcher-menu');
  const manage = menu.getByRole('menuitem', { name: '管理远程主机…' });
  await expect(manage).toBeVisible();
  // Measure hover after the menu's entrance animation, not during its initial translation.
  await menu.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))));
  const before = await menu.boundingBox();
  await manage.hover();
  const tops = await page.evaluate(async () => {
    const node = document.querySelector('.host-switcher-menu');
    if (!node) return [];
    const samples: number[] = [];
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      samples.push(node.getBoundingClientRect().top);
    }
    return samples;
  });
  const after = await menu.boundingBox();
  expect(before && after).toBeTruthy();
  expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(1);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1);
});

test('choosing a remote host in the sidebar makes the next new session remote', async ({ page }) => {
  await installHostDesktop(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' })).toBeVisible();
  await expect(stage.getByRole('button', { name: /^运行位置：/ })).toHaveCount(0);

  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('menuitemradio', { name: /测试远程主机/ }).click();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：测试远程主机' })).toBeVisible();
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', /测试远程主机/);
  await expect(page.getByRole('dialog', { name: '选择远程文件夹' })).toHaveCount(0);
});

test('the launcher lists only the current host folders and flags the ones that host does not have', async ({ page }) => {
  await installHostDesktop(page, { savedFolders: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  const workspace = launcher.getByRole('button', { name: '工作目录 / 项目' });

  await workspace.click();
  await expect(page.getByRole('option', { name: /local-app/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /kept/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // The launcher follows the workbench host.
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('menuitemradio', { name: /测试远程主机/ }).click();
  await expect(workspace).toHaveAttribute('title', '默认主目录 · 测试远程主机 · /srv/project');

  // A saved folder the host does not have is flagged, cannot be chosen, and can be dropped in one click.
  const notice = launcher.locator('[data-remote-gone]');
  await expect(notice).toContainText('测试远程主机 上有 1 个已保存目录不存在');
  await workspace.click();
  await expect(page.getByRole('option', { name: /local-app/ })).toHaveCount(0);
  await expect(page.getByRole('option', { name: /kept/ })).toBeEnabled();
  await expect(page.getByRole('option', { name: /elsewhere.*主机上已不存在/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await notice.getByRole('button', { name: '从列表移除' }).click();
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __deletedRemote?: string[] }).__deletedRemote)).toEqual(['elsewhere']);
  await workspace.click();
  await expect(page.getByRole('option', { name: /elsewhere/ })).toHaveCount(0);
  await expect(page.getByRole('option', { name: /kept/ })).toBeVisible();
});

test('the direct-chat launcher offers saved places from the selected host only', async ({ page }) => {
  await installHostDesktop(page, { savedFolders: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  const workspace = launcher.getByRole('button', { name: '工作目录 / 项目' });
  await workspace.click();
  await expect(page.getByRole('option', { name: /local-app/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /kept/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('menuitemradio', { name: /测试远程主机/ }).click();
  await workspace.click();
  await expect(page.getByRole('option', { name: /local-app/ })).toHaveCount(0);
  await page.getByRole('option', { name: /kept/ }).click();
  await expect(workspace).toHaveAttribute('title', /\/srv\/project\/kept/);
});

test('switching hosts brings back each host own place instead of reporting a missing folder', async ({ page }) => {
  await installHostDesktop(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  const workspace = launcher.getByRole('button', { name: '工作目录 / 项目' });
  await page.evaluate(() => { (window as unknown as { __dialogResult?: string | null }).__dialogResult = 'C:/picked folder'; });
  await workspace.click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  await expect(workspace).toHaveAttribute('title', /C:\/picked folder/);

  // The sidebar switch: the host opens on its own home, not on the local folder.
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('menuitemradio', { name: /测试远程主机/ }).click();
  await expect(workspace).toHaveAttribute('title', '默认主目录 · 测试远程主机 · /srv/project');
  await expect(launcher.locator('[data-workspace-unavailable]')).toHaveCount(0);
  await expect(launcher.locator('[data-launcher-submit]')).toBeEnabled();

  // Back on this computer, the folder picked there comes back.
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：测试远程主机' }).click();
  await page.getByRole('menuitemradio', { name: /本机/ }).click();
  await expect(workspace).toHaveAttribute('title', /C:\/picked folder/);
  await expect(launcher.locator('[data-workspace-unavailable]')).toHaveCount(0);
});

test('a remote session composer lists that host library, not this computer', async ({ page }) => {
  await page.addInitScript((host) => {
    localStorage.setItem('cliora:remote-target', host.id);
    const sessions = [{ id: 'remote-1', toolId: 'codex', projectId: 'remote:proj-1', directory: '/srv/project', mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
    const calls: Array<{ command: string; targetId?: string; kind?: string }> = [];
    const state = { fail: false, failures: 0 };
    const actualNow = Date.now; let advance = 0; Date.now = () => actualNow() + advance;
    const names: Record<string, string> = { codex: 'Codex' };
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    Object.assign(window, {
      isTauri: true,
      __libraryCalls: calls,
      __promptState: state,
      __expirePromptCache: () => { advance += 31000; },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'list_library_items' || command === 'list_remote_library_items') calls.push({ command, targetId: typeof args.targetId === 'string' ? args.targetId : undefined, kind: typeof args.kind === 'string' ? args.kind : undefined });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_directories') return { parent: args.parent, items: [], truncated: false };
          if (command === 'list_remote_projects') return [{ id: 'proj-1', targetId: host.id, name: 'project', path: '/srv/project', preferredTool: 'codex', updatedAt: 1 }];
          if (command === 'save_remote_project') return { id: 'proj-1', targetId: host.id, name: 'project', path: '/srv/project', preferredTool: 'codex', updatedAt: 1 };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'list_library_items') return args.kind === 'prompt' ? [{ id: 'local-1', kind: 'prompt', title: 'ui/ux重做', body: 'local-only-body', category: '', projectId: null, version: 1, updatedAt: 1 }] : [];
          if (command === 'list_remote_library_items' && state.fail) { state.failures++; throw { message: 'prompt fixture denied' }; }
          if (command === 'list_remote_library_items') return args.targetId === host.id && args.kind === 'prompt' ? [{ id: 'remote-prompt', kind: 'prompt', title: '远端提示', body: 'remote-only-body', category: '', projectId: null, version: 1, updatedAt: 1 }] : [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'replay_workbench_session') return btoa('ready\r\n');
          if (command === 'resize_workbench_session' || command === 'write_workbench_session') return null;
          if (command === 'plugin:event|listen') { bridge.listens[String(args.event ?? '')] = Number(args.handler ?? 0); return args.handler ?? 0; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  }, host);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('/srv/project');
  await stage.getByRole('button', { name: '快捷输入', exact: true }).click();
  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' });
  await expect(composer.getByRole('button', { name: '远端提示' })).toBeVisible();
  await expect(composer.getByRole('button', { name: 'ui/ux重做' })).toHaveCount(0);
  // The workbench reads that host's library. A later open reuses a recent result, and never the local library.
  const remoteCalls = await page.evaluate(() => (window as unknown as { __libraryCalls: Array<{ command: string; targetId?: string; kind?: string }> }).__libraryCalls.filter((item) => item.command === 'list_remote_library_items'));
  expect(remoteCalls.length).toBeGreaterThan(0);
  expect(remoteCalls.every((item) => item.targetId === host.id && item.kind === 'prompt')).toBe(true);
  const input = composer.getByRole('textbox');
  await input.fill('keep-composer-draft');
  await page.evaluate(() => { (window as any).__promptState.fail = true; (window as any).__expirePromptCache(); });
  const navigation = page.getByRole('navigation', { name: '页面' });
  await navigation.getByRole('button', { name: '首页', exact: true }).click();
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(composer.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。')).toBeVisible();
  await expect(composer.getByRole('button', { name: '远端提示' })).toBeVisible();
  await expect(input).toHaveValue('keep-composer-draft');
  expect(await page.evaluate(() => (window as any).__promptState.failures)).toBeGreaterThan(0);
  await page.evaluate(() => { (window as any).__promptState.fail = false; });
  await composer.getByRole('button', { name: '重试提示词' }).click();
  await expect(composer.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。')).toHaveCount(0);
  await expect(input).toHaveValue('keep-composer-draft');
  await expect(stage).toContainText('/srv/project');
  await page.evaluate(() => { (window as any).__promptState.fail = true; (window as any).__expirePromptCache(); });
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。')).toBeVisible();
  const initial = launcher.getByRole('textbox', { name: '初始提示词（可选）' });
  await initial.fill('keep-new-session-draft');
  await page.evaluate(() => { (window as any).__promptState.fail = false; });
  await launcher.getByRole('button', { name: '重试提示词' }).click();
  await expect(launcher.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。')).toHaveCount(0);
  await expect(launcher.getByRole('button', { name: '远端提示' })).toBeVisible();
  await expect(initial).toHaveValue('keep-new-session-draft');
  await launcher.locator('[data-launcher-back]').click();
  await expect(input).toHaveValue('keep-composer-draft');
  await expect(stage).toContainText('/srv/project');
});

test('remote composer prompt SWR shows cached prompts immediately after TTL expiry and updates on revalidation', async ({ page }) => {
  await page.addInitScript((host) => {
    localStorage.setItem('cliora:remote-target', host.id);
    const sessions = [{ id: 'remote-1', toolId: 'codex', projectId: 'remote:proj-1', directory: '/srv/project', mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
    const state = { title: '远端提示', hold: false, agentFail: false };
    let release = () => {};
    const actualNow = Date.now; let advance = 0; Date.now = () => actualNow() + advance;
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    Object.assign(window, {
      isTauri: true,
      __swrPromptState: state,
      __expireSwrPrompts: () => { advance += 31_000; },
      __releaseSwrPrompts: () => { state.hold = false; release(); },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_directories') return { parent: args.parent, items: [], truncated: false };
          if (command === 'list_remote_projects') return [{ id: 'proj-1', targetId: host.id, name: 'project', path: '/srv/project', preferredTool: 'codex', updatedAt: 1 }];
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'list_remote_library_items') {
            if (state.hold) await new Promise<void>(resolve => { release = resolve; });
            if (state.agentFail) {
              throw {
                code: 'remote_agent_download_failed',
                message: 'agent download failed in prompt picker',
                remote: {
                  code: 'remote_agent_download_failed',
                  stage: 'agent_download_failed',
                  reason: 'agent_download_failed',
                  message: 'agent download failed in prompt picker',
                  action: '请重试下载或手动导入本地 Agent。',
                  agentTarget: 'x86_64-unknown-linux-musl',
                  releaseUrl: 'https://github.com/example/cliora/releases/latest',
                  outcome: 'failed',
                  retryable: true,
                },
              };
            }
            return args.targetId === host.id && args.kind === 'prompt' ? [{ id: 'remote-prompt', kind: 'prompt', title: state.title, body: 'remote-only-body', category: '', projectId: null, version: 1, updatedAt: 1 }] : [];
          }
          if (command === 'plugin:dialog|open') return '/tmp/cliora-remote-agent-x86_64-unknown-linux-musl.tar.gz';
          if (command === 'import_local_remote_agent') {
            state.agentFail = false;
            return { version: '0.4.189', protocol: 1, target: 'x86_64-unknown-linux-musl', sha256: 'a'.repeat(64), sizeBytes: 2_000_000, cachedPath: String(args.path ?? ''), source: 'manual', verified: true };
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'replay_workbench_session') return btoa('ready\r\n');
          if (command === 'resize_workbench_session' || command === 'write_workbench_session') return null;
          if (command === 'plugin:event|listen') { bridge.listens[String(args.event ?? '')] = Number(args.handler ?? 0); return args.handler ?? 0; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  }, host);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '快捷输入', exact: true }).click();
  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' });
  await expect(composer.getByRole('button', { name: '远端提示' })).toBeVisible();

  await page.evaluate(() => {
    const state = (window as any).__swrPromptState;
    state.title = '远端提示 v2';
    state.hold = true;
    (window as any).__expireSwrPrompts();
  });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(composer.getByRole('button', { name: '远端提示' })).toBeVisible();
  await expect(composer.locator('[data-remote-revalidating="true"]')).toBeVisible();
  // In a narrow split the refresh spinner still leaves the header actions uncovered.
  await composer.getByRole('textbox').fill('one\ntwo');
  await composer.evaluate((node) => { (node as HTMLElement).style.width = '320px'; });
  await expect.poll(() => composer.evaluate((node) => ['清空', '收起输入面板', '查找提示词'].filter((name) => { const item = node.querySelector(`[aria-label="${name}"]`)!; const box = item.getBoundingClientRect(); return !item.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)); }))).toEqual([]);
  expect(await composer.locator('[data-remote-revalidating="true"]').evaluate((node) => { const box = node.getBoundingClientRect(); const clear = node.closest('section')!.querySelector('[aria-label="清空"]')!.getBoundingClientRect(); return box.width > 0 && box.right <= clear.left; })).toBe(true);
  await composer.evaluate((node) => { (node as HTMLElement).style.width = ''; });
  await page.evaluate(() => (window as any).__releaseSwrPrompts());
  await expect(composer.getByRole('button', { name: '远端提示 v2' })).toBeVisible();
  await expect(composer.locator('[data-remote-revalidating="true"]')).toHaveCount(0);

  // When PromptPicker hits agent_download_failed, compact inline recovery offers Retry + Manual Import.
  await page.evaluate(() => {
    const state = (window as any).__swrPromptState;
    state.agentFail = true;
    (window as any).__expireSwrPrompts();
  });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  const recovery = composer.locator('[data-agent-recovery="agent_download_failed"]');
  await expect(recovery).toBeVisible();
  await expect(recovery).toHaveAttribute('data-compact', 'true');
  // The smallest window with a long draft and that notice: sending and closing stay reachable.
  await page.setViewportSize({ width: 720, height: 560 });
  await composer.getByRole('textbox').fill(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join('\n'));
  for (const name of ['发送', '收起输入面板']) await expect(composer.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  expect(await composer.evaluate((node) => {
    const send = node.querySelector('[aria-label="发送"]')!.getBoundingClientRect();
    const dock = node.getBoundingClientRect();
    const stage = node.parentElement!.getBoundingClientRect();
    return send.bottom <= dock.bottom && dock.bottom <= Math.min(stage.bottom, innerHeight);
  })).toBe(true);
  await expect(recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true })).toBeVisible();
  await recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(recovery).toHaveCount(0);
  await expect(composer.getByRole('button', { name: '远端提示 v2' })).toBeVisible();
});

/** Product entry-point checks; the SSH/process identity is verified separately in Rust/native runs. */
async function installIndependentSessions(page: Page, options: { kernel?: boolean; indexed?: boolean; empty?: boolean; fail?: boolean; hold?: boolean; initial?: 'local' | 'saved-a'; initialDisconnected?: boolean; holdIndex?: boolean; holdListAfterLaunch?: boolean } = {}) {
  await page.addInitScript(({ host, options }) => {
    localStorage.setItem('cliora:remote-target', host.id);
    const project = { id: 'same-project', targetId: host.id, name: 'shared-project', path: '/srv/project', preferredTool: 'codex', updatedAt: 1 };
    const make = (id: string) => ({ id, toolId: 'codex', projectId: `remote:${project.id}`, directory: project.path, mode: 'normal', running: true, exitCode: null as number | null, startedAt: 1, remoteSessionId: `cliora-${id}`, connectionState: 'connecting', reattachable: false, stateRevision: 0, remoteEndResult: null as unknown });
    const sessions = options.empty ? [] : [make('original-a')];
    if (options.initialDisconnected) Object.assign(sessions[0], { running: false, connectionState: 'disconnected', reattachable: true, exitCode: 255 });
    if (options.initial === 'local') Object.assign(sessions[0], { projectId: null, directory: 'C:\\local-project', remoteSessionId: null });
    if (options.initial === 'saved-a') sessions[0].remoteSessionId = 'saved-a';
    const requests: Array<Record<string, unknown>> = [];
    let release = () => {};
    const ready = new Promise<void>(resolve => { release = resolve; });
    let releaseIndex = () => {};
    const indexReady = new Promise<void>(resolve => { releaseIndex = resolve; });
    const handlers: Array<(event: { payload: unknown }) => void> = [];
    const listens: Record<string, number> = {};
    let releaseList = () => {};
    const listReady = new Promise<void>(resolve => { releaseList = resolve; });
    const updateState = (patch: Record<string, unknown>, publish = true, id = sessions[0]?.id) => {
      const session = sessions.find(item => item.id === id);
      if (!session) return;
      Object.assign(session, patch, { stateRevision: session.stateRevision + 1 });
      if (publish) handlers[listens['cliora:session-state']]?.({ payload: { ...session } });
    };
    const descriptor = { id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } };
    Object.assign(window, {
      isTauri: true, __savedRemoteProjects: [], __independentRequests: requests, __independentSessions: sessions, __releaseIndependentLaunch: () => release(),
      __releaseIndependentIndex: () => releaseIndex(), __independentIndexPending: false,
      __releaseIndependentList: releaseList, __remoteState: updateState, __remoteEndFails: false, __remoteCloseCalls: [],
      __independentFreshList: false, __independentDelayedListResolved: false, __reattachCalls: [], __terminalWrites: [], __queryOnReattach: false,
      __remoteExit: (stateRevision: number) => handlers[listens['cliora:session-exit']]?.({ payload: { sessionId: sessions[0].id, exitCode: 255, stateRevision } }),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { handlers.push(callback); return handlers.length - 1; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [descriptor], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings' || command === 'set_preferred_terminal') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_projects') return [project];
          if (command === 'list_remote_directories') return { parent: args.parent, items: [project.path], truncated: false };
          if (command === 'save_remote_project') { const saved = args.project as { path: string }; (window as unknown as { __savedRemoteProjects: unknown[] }).__savedRemoteProjects.push(saved); return { ...project, ...saved, id: saved.path === project.path ? project.id : 'saved-' + saved.path }; }
          if (command === 'list_workbench_sessions') {
            const snapshot = sessions.map(item => ({ ...item }));
            const harness = window as unknown as { __independentFreshList: boolean };
            const fresh = harness.__independentFreshList;
            harness.__independentFreshList = false;
            if (options.holdListAfterLaunch && requests.length && !fresh) {
              await listReady;
              Object.assign(window, { __independentDelayedListResolved: true });
            }
            return snapshot;
          }
          if (command === 'close_workbench_session') {
            const harness = window as unknown as { __remoteEndFails: boolean; __remoteCloseCalls: unknown[] };
            harness.__remoteCloseCalls.push(args.sessionId);
            if (harness.__remoteEndFails) {
              updateState({ connectionState: 'unknown', remoteEndResult: { outcome: 'unknown', stage: 'timeout', exitCode: null } });
              throw { message: '远程结束结果未知，记录已保留，请重试结束以核查' };
            }
            const index = sessions.findIndex(item => item.id === args.sessionId);
            if (index >= 0) sessions.splice(index, 1);
            return null;
          }
          if (command === 'reattach_workbench_session') {
            const harness = window as unknown as { __reattachCalls: unknown[]; __queryOnReattach: boolean };
            harness.__reattachCalls.push(args);
            updateState({ running: true, connectionState: 'connecting', reattachable: false, exitCode: null });
            if (harness.__queryOnReattach) handlers[listens['cliora:session-output']]?.({ payload: { sessionId: sessions[0].id, dataBase64: btoa('\x1b[6n') } });
            return null;
          }
          if (command === 'list_remote_sessions') {
            Object.assign(window, { __independentIndexPending: true });
            if (options.holdIndex) await indexReady;
            if (options.kernel && args.targetId === host.id) {
              return ['terminal', 'acp', 'occupied'].map(kind => ({
                remoteSessionId: kind, targetId: host.id, projectId: project.id, toolId: 'codex',
                directory: project.path, mode: 'normal', startedAt: 1, lastSeenAt: 1,
                interaction: kind === 'terminal' ? 'terminal' : 'acp', controlled: kind === 'occupied',
              }));
            }
            return options.indexed ? ['a', 'b', 'c'].map(id => ({ remoteSessionId: `saved-${id}`, targetId: host.id, projectId: project.id, toolId: 'codex', directory: project.path, mode: 'normal', startedAt: 1, lastSeenAt: 1 })) : [];
          }
          if (command === 'launch_cli') {
            const request = args.request as Record<string, unknown>;
            requests.push(request);
            const ordinal = requests.length;
            if (options.hold) await ready;
            if (options.fail) throw { message: 'new remote process rejected' };
            const session = make(`new-${ordinal}`);
            const intent = request.remoteIntent as { kind?: string; remoteSessionId?: string } | undefined;
            if (intent?.kind === 'reattach') session.remoteSessionId = intent.remoteSessionId!;
            sessions.push(session);
            return { toolId: 'codex', projectId: `remote:${project.id}`, mode: 'normal', terminal: 'workbench', status: 'session_started', sessionId: session.id, remoteSessionId: session.remoteSessionId };
          }
          if (command === 'probe_remote_clis') return [{ targetId: host.id, toolId: 'codex', executable: 'codex', installed: true, version: '1.0', detail: null }];
          if (command === 'replay_workbench_session') return btoa('fixture-ready\r\n');
          if (command === 'restore_workbench_sessions') return { restored: {}, failures: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen') { listens[String(args.event)] = Number(args.handler); return args.handler; }
          if (command === 'write_workbench_session') {
            (window as unknown as { __terminalWrites: unknown[] }).__terminalWrites.push(args);
            return null;
          }
          if (command === 'plugin:event|unlisten' || command === 'resize_workbench_session') return null;
          return [];
        },
      },
    });
  }, { host, options });
}

const independentRequests = (page: Page) => page.evaluate(() => (window as unknown as { __independentRequests: Array<Record<string, unknown>> }).__independentRequests);

async function quickRemoteLaunch(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { toolId: 'codex', targetId: 'host-1', quickLaunch: true } })));
}

/** The first launch for a CLI on a host asks for a folder, like the system dialog does locally. */
async function pickRemoteFolder(page: Page, folder?: string) {
  const picker = page.getByRole('dialog', { name: '选择远程文件夹' });
  await expect(picker).toBeVisible();
  if (folder) await picker.getByRole('option').filter({ hasText: folder }).click();
  await picker.getByRole('button', { name: '选择此文件夹' }).click();
  await expect(picker).toHaveCount(0);
}

test('remote tool quick launch asks for a folder once, then reuses it and guards duplicate submission', async ({ page }) => {
  await installIndependentSessions(page, { hold: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[role="tab"][data-session-id="original-a"]')).toBeVisible();
  await quickRemoteLaunch(page);
  await pickRemoteFolder(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  // The first launch is still pending. The workbench handles a request in a timeout it sets on this
  // event, so a timeout set afterwards runs once the duplicate has been accepted or dropped.
  await page.evaluate(() => new Promise<void>((resolve) => {
    window.addEventListener('cliora:open-remote-session', () => { setTimeout(() => setTimeout(resolve)); }, { once: true });
    window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { toolId: 'codex', targetId: 'host-1', quickLaunch: true } }));
  }));
  expect(await independentRequests(page)).toHaveLength(1);
  expect((await independentRequests(page))[0]).toMatchObject({ projectId: 'remote:same-project', sessionId: null, remoteIntent: { kind: 'new' } });
  await page.evaluate(() => (window as unknown as { __releaseIndependentLaunch: () => void }).__releaseIndependentLaunch());
  await expect(page.locator('[role="tab"][data-session-id="new-1"]')).toBeVisible();
  // The remembered folder launches straight away, without the picker.
  await quickRemoteLaunch(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(2);
  await expect(page.getByRole('dialog', { name: '选择远程文件夹' })).toHaveCount(0);
  await expect(page.locator('[role="tab"][data-session-id="new-2"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="original-a"]')).toBeVisible();
  // Deliberate window: no late third launch follows once both sessions are listed.
  await page.waitForTimeout(300);
  expect(await independentRequests(page)).toHaveLength(2);
});

test('the home tool row launches on a host with the same steps as this computer', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await openHome(page);
  const row = page.locator('[data-tool-row]').filter({ hasText: 'Codex' });
  const launch = row.getByRole('button', { name: '启动', exact: true });
  await expect(launch).toBeEnabled();
  // First launch: the in-app folder picker replaces the system dialog; nothing else is asked.
  await launch.click();
  await pickRemoteFolder(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  expect((await independentRequests(page))[0]).toMatchObject({ toolId: 'codex', projectId: 'remote:same-project', sessionId: null, remoteIntent: { kind: 'new' }, directory: null });
  await expect(page.getByRole('region', { name: '当前会话' })).toBeVisible();
  // The folder is remembered: the next launch starts at once.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await launch.click();
  await expect.poll(() => independentRequests(page)).toHaveLength(2);
  await expect(page.getByRole('dialog', { name: '选择远程文件夹' })).toHaveCount(0);
  // Right-click chooses another folder, and cancelling it launches nothing.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await launch.click({ button: 'right' });
  const picker = page.getByRole('dialog', { name: '选择远程文件夹' });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: '取消', exact: true }).click();
  await expect(picker).toHaveCount(0);
  expect(await independentRequests(page)).toHaveLength(2);
  await expect(launch).toBeEnabled();
});

test('adding a project on a host picks a folder and saves it like a local project', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await openHome(page);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择远程文件夹' });
  await picker.getByRole('button', { name: '输入路径' }).click();
  await picker.getByRole('textbox', { name: '远程路径' }).fill('/srv/other');
  await picker.getByRole('textbox', { name: '远程路径' }).press('Enter');
  await picker.getByRole('button', { name: '选择此文件夹' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __savedRemoteProjects: unknown[] }).__savedRemoteProjects)).toEqual([expect.objectContaining({ targetId: 'host-1', name: 'other', path: '/srv/other' })]);
});

test('remote project launch sends new intent even when its directory is already running', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await openHome(page);
  const card = page.locator('[data-project-id="remote:same-project"]');
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '启动', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  expect((await independentRequests(page))[0]).toMatchObject({ projectId: 'remote:same-project', sessionId: null, remoteIntent: { kind: 'new' } });
});

test('workbench new remote session uses the launcher and launches the host home folder', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  expect((await independentRequests(page))[0]).toMatchObject({ projectId: 'remote:same-project', sessionId: null, remoteIntent: { kind: 'new' } });
});

test('a second desktop discovers available ACP and terminal sessions on its selected host', async ({ page }) => {
  await installIndependentSessions(page, { kernel: true, empty: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(2);
  const requests = await independentRequests(page);
  expect(requests.map(item => item.remoteIntent)).toEqual(['terminal', 'acp'].map(remoteSessionId => ({ kind: 'reattach', remoteSessionId })));
  expect(requests[1]).toMatchObject({ interaction: 'acp', protocol: 'auto' });
});

test('remote startup restores every indexed identity and never falls back to an unindexed project', async ({ page }) => {
  await installIndependentSessions(page, { indexed: true, empty: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(3);
  const requests = await independentRequests(page);
  expect(requests.map(item => item.remoteIntent)).toEqual(['a', 'b', 'c'].map(id => ({ kind: 'reattach', remoteSessionId: `saved-${id}` })));
  expect(requests.every(item => item.sessionId === null)).toBe(true);
});

test('remote startup restores indexed sessions alongside an existing local session', async ({ page }) => {
  await installIndependentSessions(page, { indexed: true, initial: 'local' });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(3);
  expect((await independentRequests(page)).map(item => item.remoteIntent)).toEqual(['a', 'b', 'c'].map(id => ({ kind: 'reattach', remoteSessionId: `saved-${id}` })));
  await expect(page.locator('[role="tab"][data-session-id="new-3"]')).toBeVisible();
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：测试远程主机' }).click();
  await page.getByRole('menuitemradio', { name: /本机/ }).click();
  await expect(page.locator('[role="tab"][data-session-id="original-a"]')).toBeVisible();
});

test('remote startup restores only missing identities when one indexed session is already attached', async ({ page }) => {
  await installIndependentSessions(page, { indexed: true, initial: 'saved-a' });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(2);
  expect((await independentRequests(page)).map(item => item.remoteIntent)).toEqual(['b', 'c'].map(id => ({ kind: 'reattach', remoteSessionId: `saved-${id}` })));
  for (const id of ['original-a', 'new-1', 'new-2']) await expect(page.locator(`[role="tab"][data-session-id="${id}"]`)).toBeVisible();
});

test('late remote index discovery preserves a newly launched session and still restores saved identities', async ({ page }) => {
  await installIndependentSessions(page, { indexed: true, empty: true, holdIndex: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __independentIndexPending: boolean }).__independentIndexPending)).toBe(true);
  await quickRemoteLaunch(page);
  await pickRemoteFolder(page);
  await expect(page.locator('[role="tab"][data-session-id="new-1"]')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __releaseIndependentIndex: () => void }).__releaseIndependentIndex());
  await expect.poll(() => independentRequests(page)).toHaveLength(4);
  expect((await independentRequests(page)).map(item => item.remoteIntent)).toEqual([{ kind: 'new' }, ...['a', 'b', 'c'].map(id => ({ kind: 'reattach', remoteSessionId: `saved-${id}` }))]);
  for (const id of ['new-1', 'new-2', 'new-3', 'new-4']) await expect(page.locator(`[role="tab"][data-session-id="${id}"]`)).toBeVisible();
});

test('remote startup without an index does not create a session implicitly', async ({ page }) => {
  await installIndependentSessions(page, { empty: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  expect(await independentRequests(page)).toEqual([]);
});

test('failed same-directory quick launch keeps the old session and reports the new failure', async ({ page }) => {
  await installIndependentSessions(page, { fail: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[role="tab"][data-session-id="original-a"]')).toBeVisible();
  await quickRemoteLaunch(page);
  await pickRemoteFolder(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  await expect(page.locator('[role="tab"][data-session-id="original-a"]')).toBeVisible();
  await expect(page.getByText('new remote process rejected', { exact: false })).toBeVisible();
});

test('remote readiness, disconnect, unknown and remote end stay distinct from CLI activity', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('SSH · 连接中');
  const state = (patch: Record<string, unknown>) => page.evaluate(patch => (window as unknown as { __remoteState: (patch: Record<string, unknown>) => void }).__remoteState(patch), patch);
  await state({ connectionState: 'connected' });
  await expect(stage.locator('[class*="sshTag"]')).toHaveCount(0);
  await state({ running: false, connectionState: 'disconnected', reattachable: true, exitCode: 255 });
  await expect(stage).toContainText('SSH · 已断开，可继续会话');
  await expect(page.locator('[data-drag-id="original-a"]')).toHaveAttribute('data-pending', 'true');
  // 255 is the SSH transport's code: the title bar and banner do not present it as a CLI failure.
  await expect(stage).not.toContainText('退出码 255');
  await expect(page.getByRole('button', { name: '清理已结束', exact: true })).toHaveCount(0);
  await stage.getByRole('button', { name: '继续会话', exact: true }).first().click();
  await expect(stage).toContainText('SSH · 连接中');
  await expect(stage.locator('textarea')).toBeEnabled();
  await state({ running: false, connectionState: 'unknown', reattachable: true, exitCode: 46 });
  await expect(stage).toContainText('SSH · 远端状态未知');
  await expect(stage.getByTitle(/SSH 退出码 46/).first()).toBeVisible();
  await state({ running: false, connectionState: 'remote_ended', reattachable: false, exitCode: 44 });
  await expect(stage).toContainText('SSH · 远端已结束');
  await expect(stage.getByRole('button', { name: '继续会话', exact: true })).toHaveCount(0);
});

test('restarting an ended remote terminal asks for native history and retains the old terminal until reconnected', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('SSH · 连接中');
  const state = (patch: Record<string, unknown>, id: string) => page.evaluate(({ patch, id }) =>
    (window as unknown as { __remoteState: (patch: Record<string, unknown>, publish: boolean, id: string) => void }).__remoteState(patch, true, id), { patch, id });
  await state({ running: false, connectionState: 'remote_ended', exitCode: null }, 'original-a');
  await stage.getByRole('button', { name: '重新启动', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  expect((await independentRequests(page))[0].remoteIntent).toEqual({ kind: 'resume', remoteSessionId: 'cliora-original-a' });
  const original = page.locator('[role="tab"][data-session-id="original-a"]');
  await expect(original).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="new-1"]')).toBeVisible();
  await state({ connectionState: 'connected' }, 'new-1');
  await expect(original).toHaveCount(0);
  await expect(stage.locator('[class*="sshTag"]')).toHaveCount(0);
});

test('an unconfirmed remote end preserves its tab, terminal and recovery action', async ({ page }) => {
  await installIndependentSessions(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.evaluate(() => { (window as unknown as { __remoteEndFails: boolean }).__remoteEndFails = true; });
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '结束此会话' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '结束进程', exact: true }).click();
  await expect(page.locator('[data-session-id="original-a"]')).toBeVisible();
  await expect(stage).toContainText('远程结束结果未知，记录已保留');
  await expect(stage).toContainText('SSH · 远端状态未知');
  await expect(stage.locator('textarea')).toBeEnabled();
  await stage.getByRole('button', { name: '更多终端操作', exact: true }).click();
  await expect(page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '结束此会话' })).toBeEnabled();
  await page.keyboard.press('Escape');
});

test('a selected session awaiting listing never displays or accepts input in the previous terminal', async ({ page }) => {
  await installIndependentSessions(page, { holdListAfterLaunch: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-pane-session="original-a"]')).toBeVisible();
  await quickRemoteLaunch(page);
  await pickRemoteFolder(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  await expect(page.locator('[data-pane-session="original-a"]')).toBeHidden();
  await expect(page.locator('[data-pane-session="original-a"] textarea')).toBeDisabled();
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('正在读取会话');
  await page.evaluate(() => (window as unknown as { __remoteState: (patch: object) => void }).__remoteState({ connectionState: 'connected' }));
  await page.evaluate(() => (window as unknown as { __releaseIndependentList: () => void }).__releaseIndependentList());
  await expect(page.locator('[data-pane-session="new-1"]')).toBeVisible();
  await expect(page.locator('[data-pane-session="new-1"] textarea')).toBeEnabled();
  await page.locator('[data-session-id="original-a"]').click();
  await expect(page.getByRole('region', { name: '当前会话' }).locator('[class*="sshTag"]')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __remoteExit: (revision: number) => void }).__remoteExit(0));
  await expect(page.locator('[data-pane-session="original-a"] textarea')).toBeEnabled();
});

test('an older event cache cannot replace a newer listed state when an earlier list resolves', async ({ page }) => {
  await installIndependentSessions(page, { holdListAfterLaunch: true });
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: '页面' });
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-pane-session="original-a"] textarea')).toBeEnabled();
  await quickRemoteLaunch(page);
  await pickRemoteFolder(page);
  await expect.poll(() => independentRequests(page)).toHaveLength(1);
  await page.evaluate(() => {
    const harness = window as unknown as { __remoteState: (patch: object, publish?: boolean) => void; __independentFreshList: boolean };
    // Event cache revision 1; the delayed launch list already captured revision 0.
    harness.__remoteState({ connectionState: 'connected' });
    // Revision 2 is observable only through a fresh list, not through an event.
    harness.__remoteState({ running: false, connectionState: 'disconnected', reattachable: true, exitCode: 255 }, false);
    harness.__independentFreshList = true;
  });
  await navigation.getByRole('button', { name: '首页', exact: true }).click();
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-session-id="original-a"]').click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('SSH · 已断开，可继续会话');
  await expect(page.locator('[data-pane-session="original-a"] textarea')).toBeDisabled();
  await page.evaluate(() => (window as unknown as { __releaseIndependentList: () => void }).__releaseIndependentList());
  await expect.poll(() => page.evaluate(() => (window as unknown as { __independentDelayedListResolved: boolean }).__independentDelayedListResolved)).toBe(true);
  await page.locator('[data-session-id="original-a"]').click();
  await expect(stage).toContainText('SSH · 已断开，可继续会话');
  await expect(page.locator('[data-pane-session="original-a"] textarea')).toBeDisabled();
});

test('an initially disconnected terminal starts with input disabled', async ({ page }) => {
  await installIndependentSessions(page, { initialDisconnected: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('SSH · 已断开，可继续会话');
  await expect(stage.locator('textarea')).toBeDisabled();
});

test('reattach uses the mounted grid after a disconnected resize and answers its first cursor query', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await installIndependentSessions(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage.locator('textarea')).toBeEnabled();
  await page.evaluate(() => {
    const harness = window as unknown as { __remoteState: (patch: object) => void; __queryOnReattach: boolean };
    harness.__remoteState({ running: false, connectionState: 'disconnected', reattachable: true, exitCode: 255 });
    harness.__queryOnReattach = true;
  });
  await expect(stage.locator('textarea')).toBeDisabled();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect.poll(() => stage.locator('.xterm-screen').evaluate(node => node.clientWidth)).toBeGreaterThan(1000);
  await stage.getByRole('button', { name: '继续会话', exact: true }).click();
  const calls = await page.evaluate(() => (window as unknown as { __reattachCalls: Array<{ sessionId: string; cols: number; rows: number }> }).__reattachCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0].sessionId).toBe('original-a');
  expect(calls[0].cols).toBeGreaterThan(80);
  expect(calls[0].rows).toBeGreaterThan(24);
  // The fixture supplies only the query; xterm must produce its own response.
  const writes = () => page.evaluate(() => (window as unknown as { __terminalWrites: Array<{ dataBase64: string }> }).__terminalWrites.map(item => atob(item.dataBase64)).join(''));
  await expect.poll(writes).toMatch(/\x1b\[\d+;\d+R/);
  const reply = (await writes()).match(/\x1b\[(\d+);(\d+)R/)!;
  expect(Number(reply[1])).toBeLessThanOrEqual(calls[0].rows);
  expect(Number(reply[2])).toBeLessThanOrEqual(calls[0].cols);
});

// The banner placement depends on width, not theme: each width runs once, in alternating themes.
for (const [width, theme] of [[900, 'light'], [640, 'dark']] as const) {
  {
    test(`disconnected sessions continue from the banner, not a second toolbar button, at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await installIndependentSessions(page);
      await page.goto('/');
      await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
      await page.evaluate(theme => {
        document.documentElement.setAttribute('data-theme', theme);
        (window as unknown as { __remoteState: (patch: object) => void }).__remoteState({ running: false, connectionState: 'disconnected', reattachable: true, exitCode: 255 });
      }, theme);
      const stage = page.getByRole('region', { name: '当前会话' });
      const resume = stage.getByRole('button', { name: '继续会话', exact: true });
      await expect(resume).toHaveCount(1);
      await expect(resume).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('toolbar', { name: '终端操作' }).getByRole('button', { name: '继续会话', exact: true })).toHaveCount(0);
      await expect(stage.locator('[data-tool="more"]')).toBeVisible();
      await expect(stage.getByRole('button', { name: '查找输出', exact: true })).toHaveCount(0);
      // The SSH code stays a hint, not a failure: the banner uses the connection tone.
      await expect(stage.locator('[data-connection]')).toBeVisible();
      await expect(stage.locator('[data-failed]')).toHaveCount(0);
    });
  }
}

async function installHostSelections(page: Page, delayedProjects = false) {
  await installHostDesktop(page);
  await page.addInitScript(({ host, delayedProjects }) => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    const targets = [host, { ...host, id: 'host-2', name: '第二台主机', host: 'second.invalid' }, { ...host, id: 'host-empty', name: '空主机', host: 'empty.invalid' }];
    const projects = targets.map(target => ({ id: target.id + '-project', targetId: target.id, name: target.name, path: '/srv/project', preferredTool: 'codex', updatedAt: 1 }));
    const sessions = ['local', 'host-1', 'host-2'].flatMap(targetId => [1, 2].map(index => ({
      id: `${targetId}-${index}`, toolId: 'codex', projectId: targetId === 'local' ? null : `remote:${targetId}-project`,
      directory: `/fixture/${targetId}/${index}`, mode: 'normal', running: true, exitCode: null, startedAt: index,
    })));
    let release = () => {};
    const ready = new Promise<void>(resolve => { release = resolve; });
    w.__releaseHostProjects = release;
    w.__hostSelectionSessions = sessions;
    w.__hostSelectionCalls = [];
    w.__TAURI_INTERNALS__.invoke = async (command: string, args: any = {}) => {
      w.__hostSelectionCalls.push({ command, args });
      if (command === 'list_remote_targets') return structuredClone(targets);
      if (command === 'list_remote_projects') { if (delayedProjects) await ready; return structuredClone(projects); }
      if (command === 'list_workbench_sessions') return structuredClone(sessions);
      if (command === 'replay_workbench_session') return btoa(`output-${args.sessionId}\r\n`);
      if (command === 'restore_workbench_sessions') return { restored: {}, failures: [] };
      if (command === 'workbench_git_context') return null;
      return invoke(command, args);
    };
  }, { host, delayedProjects });
}

async function selectHost(page: Page, name: string) {
  await page.locator('.sidebar-host').getByRole('button').click();
  await page.getByRole('menuitemradio', { name: new RegExp(name) }).click();
}
const sessionTab = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const openSelectionWorkbench = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
};

test('host switching restores each host last session without relaunching or replaying its terminal', async ({ page }) => {
  await installHostSelections(page);
  await openSelectionWorkbench(page);
  await sessionTab(page, 'local-2').click();
  await selectHost(page, '测试远程主机');
  await sessionTab(page, 'host-1-2').click();
  await selectHost(page, '第二台主机');
  await sessionTab(page, 'host-2-2').click();
  const replays = await page.evaluate(() => (window as any).__hostSelectionCalls.filter((call: any) => call.command === 'replay_workbench_session').length);
  const projectReads = await page.evaluate(() => (window as any).__hostSelectionCalls.filter((call: any) => call.command === 'list_projects').length);
  for (let round = 0; round < 3; round++) {
    for (const [hostName, id] of [['本机', 'local-2'], ['测试远程主机', 'host-1-2'], ['第二台主机', 'host-2-2']]) {
      await selectHost(page, hostName);
      await expect(sessionTab(page, id)).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('[data-pane-session="' + id + '"]')).toBeVisible();
    }
  }
  const calls = await page.evaluate(() => (window as any).__hostSelectionCalls);
  expect(calls.filter((call: any) => call.command === 'replay_workbench_session')).toHaveLength(replays);
  expect(calls.filter((call: any) => call.command === 'list_projects')).toHaveLength(projectReads);
  expect(calls.filter((call: any) => ['launch_cli', 'reattach_workbench_session', 'close_workbench_session'].includes(call.command))).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('cliora:workbench-selected'))).toBe('local-2');
});

test('host selection survives reload and late project discovery without a local session replacing it', async ({ page }) => {
  await installHostSelections(page, true);
  await page.addInitScript(() => {
    localStorage.setItem('cliora:remote-target', 'host-1');
    localStorage.setItem('cliora:workbench-selected:host-1', 'host-1-2');
    localStorage.setItem('cliora:workbench-selected:local', 'local-2');
  });
  await openSelectionWorkbench(page);
  await expect(sessionTab(page, 'local-1')).toHaveCount(0);
  await page.evaluate(() => (window as any).__releaseHostProjects());
  await expect(sessionTab(page, 'host-1-2')).toHaveAttribute('aria-selected', 'true');
  await selectHost(page, '本机');
  await expect(sessionTab(page, 'local-2')).toHaveAttribute('aria-selected', 'true');
  await selectHost(page, '测试远程主机');
  await expect(sessionTab(page, 'host-1-2')).toHaveAttribute('aria-selected', 'true');
});

test('an empty host and a removed remembered session keep fallback inside the selected host', async ({ page }) => {
  await installHostSelections(page);
  await openSelectionWorkbench(page);
  await sessionTab(page, 'local-2').click();
  await selectHost(page, '测试远程主机');
  await sessionTab(page, 'host-1-2').click();
  await selectHost(page, '空主机');
  await expect(page.locator('[role="tab"][data-session-id]')).toHaveCount(0);
  await selectHost(page, '本机');
  await expect(sessionTab(page, 'local-2')).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => {
    const sessions = (window as any).__hostSelectionSessions;
    sessions.splice(sessions.findIndex((session: any) => session.id === 'host-1-2'), 1);
  });
  // Returning to the page refreshes the authoritative list, as a remote close would.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await selectHost(page, '测试远程主机');
  await expect(sessionTab(page, 'host-1-1')).toHaveAttribute('aria-selected', 'true');
  await expect(sessionTab(page, 'host-1-2')).toHaveCount(0);
});

/**
 * An ACP endpoint row in Settings: the transport, the host and the credential
 * reference are shown, and a test states the real failure with its certificate
 * reason. The credential value itself is never on screen.
 */
test('the settings screen shows ACP endpoints with their transport, host and certificate failure', async ({ page }) => {
  await page.addInitScript(() => {
    const row = {
      id: 'endpoint-1', name: '团队网关', kind: 'http', url: 'https://agent.example.com/acp', host: 'agent.example.com',
      scheme: 'wss', secure: true, loopback: false, auth: 'bearer',
      credentialReference: 'connection-00000000-0000-4000-8000-000000000000', http2PriorKnowledge: false,
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: [], theme: 'light', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: [], managedIds: [], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [];
          if (command === 'list_workbench_sessions' || command === 'list_projects') return [];
          if (command === 'acp_endpoints') return [row];
          if (command === 'acp_test_endpoint') {
            (window as unknown as { __testedEndpoint?: string }).__testedEndpoint = String(args.endpointId);
            return {
              ok: false, transport: null, agent: null, protocolVersion: null, services: null,
              error: '端点证书不受系统信任，连接已中止', certificate: 'untrusted',
            };
          }
          if (command === 'plugin:event|listen') return args.handler ?? 0;
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  // Endpoints sit with the other connection settings, not with a specific host.
  await page.getByRole('tab', { name: '远程主机' }).click();
  const panel = page.locator('#acp-endpoint-settings');
  await expect(panel.getByRole('heading', { name: 'ACP 端点' })).toBeVisible();
  const row = panel.getByRole('listitem').filter({ hasText: '团队网关' });
  await expect(row).toContainText('HTTP · agent.example.com');
  await expect(row).toContainText('Streamable HTTP');
  await expect(row).toContainText('凭据引用');
  await expect(row).toContainText('已加密');
  // The credential reference travels by reference; its value is never returned.
  await expect(row).not.toContainText('00000000-0000-4000-8000-000000000000');
  await row.getByRole('button', { name: '测试连接' }).click();
  await expect(row.getByRole('status')).toContainText('端点证书不受系统信任');
  await expect(row.getByRole('status')).toContainText('不会跳过校验');
  expect(await page.evaluate(() => (window as unknown as { __testedEndpoint?: string }).__testedEndpoint)).toBe('endpoint-1');
});

test('the launcher repeats the host switcher only while the sidebar switcher is folded or out of view', async ({ page }) => {
  await installHostDesktop(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const launcherHost = launcher.getByRole('button', { name: '运行位置：本机' });
  // Wide with the sidebar expanded: one switcher, in the sidebar.
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' })).toBeVisible();
  await expect(launcherHost).toHaveCount(0);
  // Narrow: the sidebar collapses into the top bar, so the launcher offers the named chip again.
  await page.setViewportSize({ width: 720, height: 800 });
  await expect(launcherHost).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(launcherHost).toHaveCount(0);
});
