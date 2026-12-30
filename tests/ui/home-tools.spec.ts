import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { chooseProfile, openHome } from './loadApp';

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

async function installHome(page: Page, detect = false) {
  await page.addInitScript((failDetection: boolean) => {
    const applied = { codex: 'daily' };
    const profiles = [
      { id: 'daily', tool: 'codex', name: '日常', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5' } },
      { id: 'work', tool: 'codex', name: '工作', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5-codex' } },
    ];
    const dialogs: Array<(value: string | null) => void> = [];
    const applies: Array<{ resolve: () => void; reject: (reason?: unknown) => void }> = [];
    let failLaunch = false;
    let holdApply = false;
    const workspace = () => {
      const profile = profiles.find((item) => item.id === applied.codex);
      return {
        probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
        profiles,
        binding: { scopeKey: 'global', tool: 'codex', profileId: applied.codex, profileVersion: profile?.version ?? 1, managed: {} },
        snapshots: [], recoveryNeeded: [], common: null, customPath: null,
      };
    };
    Object.assign(window, {
      isTauri: true,
      __probeMode: failDetection ? 'error' : 'available',
      __probeCalls: [] as unknown[],
      __launchRequests: [] as unknown[],
      __applyCalls: [] as unknown[],
      __resolveDialog: (value: string | null) => {
        const resolve = dialogs.shift();
        if (!resolve) throw new Error('no dialog');
        resolve(value);
      },
      __failNextLaunch: () => { failLaunch = true; },
      __holdNextApply: () => { holdApply = true; },
      __resolveApply: (ok: boolean) => {
        const pending = applies.shift();
        if (!pending) throw new Error('no apply');
        if (ok) pending.resolve();
        else pending.reject({ message: '写入被拒绝' });
      },
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, string> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') {
          const state = window as unknown as { __probeMode: string; __probeCalls: unknown[]; __probeError?: string };
          state.__probeCalls.push(args);
          if (state.__probeMode === 'error') throw { message: state.__probeError ?? '找不到 Codex 可执行文件' };
          const result = workspace();
          if (state.__probeMode === 'failed' || state.__probeMode === 'absent') return { ...result, probe: { ...result.probe, selectedPath: null, nativeWrites: { state: 'unknown', reason: '未确认 CLI 身份' }, installations: state.__probeMode === 'absent' ? [] : [{ path: 'C:/codex.cmd', version: null, status: 'probe_failed', detail: '版本命令超时' }] } };
          return result;
        }
        if (command === 'plugin:dialog|open') return new Promise((resolve) => dialogs.push(resolve));
        if (command === 'launch_cli') {
          (window as unknown as { __launchRequests: unknown[] }).__launchRequests.push(args.request);
          const forcedLaunch = (window as unknown as { __launchError?: unknown }).__launchError;
          if (forcedLaunch) { (window as unknown as { __launchError?: unknown }).__launchError = undefined; throw forcedLaunch; }
          if (failLaunch) { failLaunch = false; throw { message: '终端不存在' }; }
          return { mode: 'normal', status: 'terminal_requested' };
        }
        if (command === 'apply_registered_native_profile') {
          (window as unknown as { __applyCalls: unknown[] }).__applyCalls.push(args);
          const forced = (window as unknown as { __applyError?: string | { code?: string; message: string } }).__applyError;
          if (forced) throw typeof forced === 'string' ? { message: forced } : forced;
          const profileId = args.profileId;
          const finish = () => { applied.codex = profileId; return { applications: [] }; };
          if (holdApply) {
            holdApply = false;
            return new Promise((resolve, reject) => applies.push({ resolve: () => resolve(finish()), reject }));
          }
          return finish();
        }
        if (command === 'compare_registered_application') { const state = window as unknown as { __compareResult: unknown; __compareCount?: number }; state.__compareCount = (state.__compareCount ?? 0) + 1; return state.__compareResult; }
        if (command === 'apply_compared_application') {
          const failure = (window as unknown as { __applyComparedError?: string }).__applyComparedError;
          if (failure) { (window as unknown as { __applyComparedError?: string }).__applyComparedError = undefined; throw { message: failure }; }
          const comparison = (args as unknown as { comparison?: { profile?: { id?: string } } }).comparison;
          applied.codex = comparison?.profile?.id ?? applied.codex;
          const calls = ((window as unknown as { __comparedCalls?: unknown[] }).__comparedCalls ??= []);
          calls.push(args);
          return { status: 'written_for_next_session' };
        }
        if (command === 'plugin:window|set_theme') return null;
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  }, detect);
}

async function oneLine(note: Locator) {
  await expect(note).toBeVisible();
  const shown = await note.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const style = getComputedStyle(el);
    return range.getClientRects().length === 1 && style.whiteSpace === 'nowrap' && el.scrollWidth <= el.clientWidth + 1;
  });
  expect(shown).toBe(true);
}

/** Failure notices wrap to at most two lines: a short detail stays fully visible, a long one clamps there. */
async function readableError(note: Locator, clamped = false) {
  await expect(note).toBeVisible();
  const shown = await note.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    // Mid-word wrapping (overflow-wrap: anywhere) fragments one visual line into several
    // client rects, so count distinct line tops inside the clamped box, not raw rects.
    const lines = new Set([...range.getClientRects()].filter((rect) => rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1).map((rect) => Math.round(rect.top))).size;
    return { lines, wrap: style.whiteSpace, clamp: style.webkitLineClamp, fits: el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 };
  });
  expect(shown.wrap).toBe('normal');
  expect(shown.clamp).toBe('2');
  expect(shown.lines).toBeGreaterThanOrEqual(1);
  expect(shown.lines).toBeLessThanOrEqual(2);
  if (clamped) expect(shown.lines).toBe(2);
  else expect(shown.fits).toBe(true);
}

test('launch names the tool, blocks a second click, and ignores a cancelled directory', async ({ page }) => {
  await installHome(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const launch = tools.getByRole('button', { name: '启动', exact: true });
  await expect(launch).toBeEnabled();
  await launch.click();
  const starting = tools.getByRole('button', { name: '正在启动', exact: true });
  await expect(starting).toBeDisabled();
  await expect(starting).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog(null));
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await expect(tools.getByRole('status')).toHaveCount(0);
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(tools).not.toContainText('已向外部终端');
  await expect(tools).not.toContainText('已登录');
  await expect(tools).not.toContainText('会话已开始');
  expect(await page.evaluate(() => (window as unknown as { __launchRequests: unknown[] }).__launchRequests)).toEqual([]);

  await tools.getByRole('button', { name: '启动', exact: true }).click();
  await expect(tools.getByRole('button', { name: '正在启动', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('C:/work'));
  const row = tools.getByRole('button', { name: '启动', exact: true }).locator('..').locator('..');
  const status = row.getByRole('status');
  await expect(status).toHaveText('Codex 已向外部终端发出请求。');
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(tools).not.toContainText('已登录');
  await expect(tools).not.toContainText('会话已开始');
  await expect(tools).not.toContainText('会话已经开始');
  await oneLine(status);
  await page.locator('#main').evaluate((el) => { el.scrollTop = 0; });
  const box = await tools.getByRole('button', { name: '启动', exact: true }).boundingBox();
  expect(box).toBeTruthy();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(768);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1360);
  expect(await page.evaluate(() => (window as unknown as { __launchRequests: Array<Record<string, unknown>> }).__launchRequests)).toEqual([
    { toolId: 'codex', projectId: null, sessionId: null, mode: 'normal', directory: 'C:/work', worktreeIntent: 'given' },
  ]);
});

test('launch failure names the tool and replaces the previous success', { tag: '@integration' }, async ({ page }) => {
  await installHome(page);
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  await tools.getByRole('button', { name: '启动', exact: true }).click();
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('C:/work'));
  await expect(tools.getByRole('status')).toHaveText('Codex 已向外部终端发出请求。');
  await page.evaluate(() => (window as unknown as { __failNextLaunch: () => void }).__failNextLaunch());
  await tools.getByRole('button', { name: '启动', exact: true }).click();
  const alert = tools.getByRole('alert');
  await expect(alert).toContainText('Codex');
  await expect(alert).toContainText('启动失败');
  await expect(alert).toContainText('可再次启动或编辑配置');
  await expect(alert).toContainText('终端不存在');
  await expect(tools.getByRole('status')).toHaveCount(0);
  await expect(tools).not.toContainText('已向外部终端');
  await expect(tools).not.toContainText('已登录');
  await expect(tools).not.toContainText('会话已开始');
  await expect(tools).not.toContainText('检测失败');
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await expect(tools.getByRole('button', { name: '编辑配置 →' })).toBeEnabled();
});

test('applying a profile reports the native write, and failure keeps the previous selection', async ({ page }) => {
  await installHome(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const current = tools.getByRole('button', { name: '切换Codex的配置' });
  const choose = (name: string) => chooseProfile(tools, '切换Codex的配置', name);
  await expect(current).toHaveText('日常');
  // Moving focus or exploring the picker must not write an unconfirmed profile.
  await current.press('ArrowLeft');
  await current.press('ArrowRight');
  await current.press('ArrowDown');
  await expect(page.getByRole('listbox', { name: '切换Codex的配置' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(current).toBeFocused();
  await expect(current).toHaveText('日常');
  expect(await page.evaluate(() => (window as any).__applyCalls)).toEqual([]);
  await page.evaluate(() => (window as unknown as { __holdNextApply: () => void }).__holdNextApply());
  await choose('工作');
  const progress = tools.getByRole('status');
  await expect(progress).toHaveText('正在应用 Codex 的配置。');
  await oneLine(progress);
  await expect(current).toBeDisabled();
  await expect(current).toHaveText('日常');
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __resolveApply: (ok: boolean) => void }).__resolveApply(true));
  const saved = tools.getByRole('status');
  await expect(saved).toHaveText('Codex 已写入原生文件，下次启动读取。');
  await oneLine(saved);
  await expect(current).toHaveText('工作');
  await expect(tools.getByRole('alert')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as { __holdNextApply: () => void }).__holdNextApply());
  await choose('日常');
  await expect(tools.getByRole('status')).toHaveText('正在应用 Codex 的配置。');
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(current).toHaveText('工作');
  await page.evaluate(() => (window as unknown as { __resolveApply: (ok: boolean) => void }).__resolveApply(false));
  const alert = tools.getByRole('alert');
  await expect(alert).toContainText('Codex');
  await expect(alert).toContainText('未切换');
  await expect(alert).toContainText('写入被拒绝');
  await readableError(alert);
  await expect(tools.getByRole('status')).toHaveCount(0);
  await expect(tools).not.toContainText('已写入原生文件');
  await expect(current).toHaveText('工作');

  await choose('日常');
  await expect(tools.getByRole('status')).toHaveText('Codex 已写入原生文件，下次启动读取。');
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(current).toHaveText('日常');
  const calls = await page.evaluate(() => (window as unknown as { __applyCalls: Array<Record<string, unknown>> }).__applyCalls);
  expect(calls.map((call) => ({ toolId: call.toolId, profileId: call.profileId, scope: call.scope, allowTakeover: call.allowTakeover }))).toEqual([
    { toolId: 'codex', profileId: 'work', scope: 'global', allowTakeover: false },
    { toolId: 'codex', profileId: 'daily', scope: 'global', allowTakeover: false },
    { toolId: 'codex', profileId: 'daily', scope: 'global', allowTakeover: false },
  ]);
});

test('a home switch that differs from the file opens the comparison', async ({ page }) => {
  await installHome(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  await page.evaluate(() => {
    const state = window as unknown as { __applyError: string; __compareResult: unknown; __comparedCalls: unknown[] };
    state.__applyError = '原生文件已有不同的字段值：settings；请确认接管';
    state.__compareResult = {
      profile: { id: 'work', tool: 'codex', name: '工作', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5-codex' } },
      common: null,
      files: [{ role: 'settings', format: 'toml', current: 'model = "old"', proposed: { model: 'new' }, proposedText: 'model = "new"\n' }],
    };
    state.__comparedCalls = [];
  });
  const tools = page.getByLabel('受管理工具');
  await chooseProfile(tools, '切换Codex的配置', '工作');
  const dialog = page.getByRole('dialog', { name: '比较当前文件与本次配置' });
  await expect(dialog).toBeVisible();
  const changed = dialog.getByRole('list', { name: '改了什么' });
  await expect(changed).toContainText('model');
  await expect(changed).toContainText('"old"');
  await expect(changed).toContainText('"new"');
  await expect(dialog.getByText('改了 1 处 · 删除 1 行，新增 1 行')).toBeVisible();
  await expect(dialog.getByText('model = "old"')).toBeVisible();
  await expect(dialog.getByText('model = "new"')).toBeVisible();
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(tools.getByRole('button', { name: /Codex/ }).filter({ hasText: '日常' })).toBeVisible();
  await dialog.getByRole('button', { name: '使用本次内容' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tools.getByRole('status')).toHaveText('Codex 已写入原生文件，下次启动读取。');
  await expect(tools.locator('[data-select-trigger]', { hasText: '工作' })).toBeVisible();
  const compared = await page.evaluate(() => (window as unknown as { __comparedCalls: unknown[] }).__comparedCalls);
  expect(compared).toHaveLength(1);
});

/** Two tools that differ in YOLO support; the project default mode is YOLO, so the mode follows the launched tool. */

/** Native mock in the fully fresh state; a localStorage seed keeps variants across reloads. */

test('workbench launch opens the page, external and desktop launches do not, and failure can be retried there', async ({ page }) => {
  await page.addInitScript(() => {
    const sessions: Array<Record<string, unknown>> = [];
    const launches: unknown[] = [];
    const control = { mode: 'workbench' as 'workbench' | 'external' | 'desktop' | 'fail' };
    const project = { id: 'p1', name: '示例项目', path: 'C:/work', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} };
    const facet = { state: 'available', reason: '' };
    const workspace = () => ({ probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [] }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null });
    Object.assign(window, {
      isTauri: true, __launches: launches, __bench: control,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex', 'cursor'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }, { id: 'cursor', name: 'Cursor' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'terminal', yoloAvailable: false, interfaceFormats: [], nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet }, { id: 'cursor', name: 'Cursor', launchForm: 'desktop', yoloAvailable: false, interfaceFormats: [], nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet }], managedIds: ['codex', 'cursor'], preservedUnknown: [] };
          if (command === 'list_projects') return [project];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }, { id: 'windows_terminal', label: 'Windows Terminal', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_workspace') return workspace();
          if (command === 'launch_cli') {
            launches.push(args.request);
            if (control.mode === 'fail') throw { message: '目录不可用' };
            if (control.mode === 'external') return { toolId: args.request.toolId, projectId: args.request.projectId, mode: args.request.mode, terminal: 'windows_terminal', status: 'terminal_requested', sessionId: null };
            if (control.mode === 'desktop') return { toolId: args.request.toolId, projectId: args.request.projectId, mode: args.request.mode, terminal: 'desktop', status: 'desktop_requested', sessionId: null };
            const id = `s${sessions.length + 1}`;
            sessions.push({ id, toolId: args.request.toolId, projectId: args.request.projectId, directory: 'C:/work', mode: args.request.mode, running: true, exitCode: null });
            return { toolId: args.request.toolId, projectId: args.request.projectId, mode: args.request.mode, terminal: 'workbench', status: 'session_started', sessionId: id };
          }
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'replay_workbench_session') return btoa('ready');
          if (command === 'resize_workbench_session' || command === 'write_workbench_session') return null;
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });
  const setMode = (mode: string) => page.evaluate((value) => { (window as unknown as { __bench: { mode: string } }).__bench.mode = value; }, mode);
  await page.goto('/');
  await openHome(page);
  const projects = page.getByRole('region', { name: '项目与启动' });
  await projects.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toContainText('Codex');
  await expect(stage).toContainText('示例项目');
  // Normal mode is the quiet default: the title bar only calls out YOLO.
  await expect(stage.getByText('YOLO', { exact: true })).toHaveCount(0);
  await expect(page.getByText('已向外部终端')).toHaveCount(0);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await setMode('external');
  await projects.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await expect(page.locator('.toast-stack [role="status"]')).toContainText('已向外部终端发送启动请求');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(1);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await setMode('desktop');
  const cursor = page.locator('[data-tool-row]', { hasText: 'Cursor' });
  await cursor.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await expect(cursor.getByRole('status')).toContainText('已请求启动桌面应用');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(1);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await setMode('fail');
  await projects.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  const alert = page.getByRole('region', { name: '当前会话' }).getByRole('alert');
  await expect(alert).toContainText('目录不可用');
  await expect(alert).toContainText('不会改用外部终端');
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(1);
  await setMode('workbench');
  await alert.getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(2);
  await expect(alert).toHaveCount(0);
});

/** Home with projects: one managed CLI and the desktop-shaped project records. */

/** One host with two projects that share a name and a tail directory, plus a long Chinese name. */

/** Remote rows on one host with tools of different name lengths; the project default mode is YOLO. */

