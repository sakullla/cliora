import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Locator, type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { cliItem, openCli } from './cli-switcher';
import { expectReadable } from './text-fit';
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

test('the launch directory is remembered, and right-click picks another', async ({ page }) => {
  await installHome(page);
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const launch = tools.getByRole('button', { name: '启动', exact: true });
  await launch.click();
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('C:/work'));
  await expect(tools.getByRole('status')).toHaveText('Codex 已向外部终端发出请求。');

  await launch.click();
  await expect(tools.getByRole('status')).toHaveText('Codex 已向外部终端发出请求。');
  expect(await page.evaluate(() => (window as unknown as { __launchRequests: Array<Record<string, unknown>> }).__launchRequests)).toEqual([
    { toolId: 'codex', projectId: null, sessionId: null, mode: 'normal', directory: 'C:/work', worktreeIntent: 'given' },
    { toolId: 'codex', projectId: null, sessionId: null, mode: 'normal', directory: 'C:/work', worktreeIntent: 'given' },
  ]);

  await launch.click({ button: 'right' });
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('D:/else'));
  await expect(tools.getByRole('status')).toHaveText('Codex 已向外部终端发出请求。');
  let requests = await page.evaluate(() => (window as unknown as { __launchRequests: Array<Record<string, unknown>> }).__launchRequests);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toEqual({ toolId: 'codex', projectId: null, sessionId: null, mode: 'normal', directory: 'D:/else', worktreeIntent: 'given' });

  const dirMenu = tools.getByRole('button', { name: 'Codex 的更多操作' });
  await dirMenu.click();
  const menu = page.getByRole('menu', { name: 'Codex 的更多操作' });
  await expect(menu.getByRole('menuitem', { name: '编辑配置' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '选择其他目录…' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '清除记住的目录' })).toBeVisible();
  await menu.getByRole('menuitem', { name: '选择其他目录…' }).click();
  await expect(menu).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('E:/menu'));
  await expect(tools.getByRole('status')).toHaveText('Codex 已向外部终端发出请求。');
  requests = await page.evaluate(() => (window as unknown as { __launchRequests: Array<Record<string, unknown>> }).__launchRequests);
  expect(requests).toHaveLength(4);
  expect(requests[3]).toEqual({ toolId: 'codex', projectId: null, sessionId: null, mode: 'normal', directory: 'E:/menu', worktreeIntent: 'given' });

  await dirMenu.click();
  await page.getByRole('menu', { name: 'Codex 的更多操作' }).getByRole('menuitem', { name: '清除记住的目录' }).click();
  await launch.click();
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog(null));
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await expect(tools.getByRole('status')).toHaveCount(0);
  requests = await page.evaluate(() => (window as unknown as { __launchRequests: Array<Record<string, unknown>> }).__launchRequests);
  expect(requests).toHaveLength(4);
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

test('an English launch failure with the stable code shows a localized recovery hint', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await installHome(page);
  await page.goto('/');
  await openHome(page);
  await page.evaluate(() => {
    // Only the code routes this; the raw message stays Chinese exactly as the backend sends it.
    (window as unknown as { __launchError?: unknown }).__launchError = { code: 'terminal_command_too_long', message: '启动命令超过 CMD 长度限制，请在设置中选择 PowerShell 或 Windows Terminal' };
  });
  const tools = page.getByLabel('Managed tools');
  await tools.getByRole('button', { name: 'Launch', exact: true }).click();
  await page.evaluate(() => (window as unknown as { __resolveDialog: (value: string | null) => void }).__resolveDialog('C:/work'));
  const alert = tools.getByRole('alert');
  await expect(alert).toContainText('failed to launch');
  await expect(alert).toContainText('exceeds the terminal length limit');
  await expect(alert).toContainText('Settings → Terminal');
  await expect(alert).not.toContainText('CMD');
});

test('the onboarding config entry routes to setup while no CLI is managed yet', async ({ page }) => {
  await installFreshState(page);
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '首次使用引导' });
  await expect(card).toBeVisible();
  // Without a managed CLI there is no configuration target; the entry guides to step 1
  // instead of landing on the empty tools page.
  await card.getByRole('button', { name: '去创建', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('tab', { name: 'CLI 工具', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: '工具', level: 1 })).toHaveCount(0);
});

test('an English takeover error opens the comparison by error code alone', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await installHome(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  await page.evaluate(() => {
    const state = window as unknown as { __applyError?: { code?: string; message: string }; __compareResult: unknown; __comparedCalls: unknown[] };
    // Neither legacy marker string appears in the message, so only the code can route this.
    state.__applyError = { code: 'native_takeover_required', message: 'Native settings differ from this profile' };
    state.__compareResult = {
      profile: { id: 'work', tool: 'codex', name: '工作', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5-codex' } },
      common: null,
      files: [{ role: 'settings', format: 'toml', current: 'model = "old"', proposed: { model: 'new' }, proposedText: 'model = "new"\n' }],
    };
    state.__comparedCalls = [];
  });
  const tools = page.getByLabel('Managed tools');
  await chooseProfile(tools, 'Switch Codex profile', '工作');
  const dialog = page.getByRole('dialog', { name: 'Compare the current file with this profile' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('list', { name: 'What changed' })).toContainText('model');
  await expect(tools.getByRole('alert')).toHaveCount(0);
  await expect(tools.getByRole('button', { name: /Codex/ }).filter({ hasText: '日常' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Use incoming content' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tools.getByRole('status')).toHaveText('Codex written to the native file; the next launch reads it.');
  await expect(tools.locator('[data-select-trigger]', { hasText: '工作' })).toBeVisible();
  const compared = await page.evaluate(() => (window as unknown as { __comparedCalls: unknown[] }).__comparedCalls);
  expect(compared).toHaveLength(1);
});

test('project tool keyboard selection keeps failures in the dialog and restores focus on failure and success', async ({ page }) => {
  await page.addInitScript(() => {
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok', pi: 'Pi', open_code: 'OpenCode' };
    const ids = Object.keys(names);
    let preferred = 'codex';
    let failNext = false;
    const project = () => ({ id: 'demo', name: 'Demo', path: 'C:/demo', available: true, preferredTool: preferred, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} });
    Object.assign(window, {
      isTauri: true,
      __toolCalls: [] as unknown[],
      __failNextTool: () => { failNext = true; },
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'system' }, tools: ids.map((id) => ({ id, name: names[id] })) };
        if (command === 'list_cli_adapters') return { registered: ids.map((id) => ({ id, name: names[id], interfaceFormats: [], yoloAvailable: true })), managedIds: ids, preservedUnknown: [] };
        if (command === 'list_projects') return [project()];
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: `C:/${args.toolId}.cmd`, installations: [{ path: `C:/${args.toolId}.cmd`, version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'set_project_tool') {
          (window as unknown as { __toolCalls: unknown[] }).__toolCalls.push(args);
          if (failNext) { failNext = false; throw { message: '项目工具保存被拒绝' }; }
          preferred = args.toolId;
          return project();
        }
        return null;
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  const projects = page.getByRole('region', { name: '项目与启动' });
  await projects.getByRole('button', { name: 'Demo 的更多操作', exact: true }).click();
  await page.getByRole('menu', { name: 'Demo 的更多操作' }).getByRole('menuitem', { name: '修改', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '修改Demo' });
  const trigger = editor.getByRole('button', { name: 'Demo 的工具' });
  await expect(trigger).toContainText('Codex');
  await page.evaluate(() => (window as unknown as { __failNextTool: () => void }).__failNextTool());
  await trigger.focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('listbox', { name: 'Demo 的工具' });
  await expect(list.getByRole('option')).toHaveCount(6);
  const search = page.getByLabel('搜索工具');
  await expect(search).toBeFocused();
  await search.fill('gr');
  await expect(list.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');

  await expect(editor.getByRole('alert')).toContainText('项目工具保存被拒绝');
  await expect(editor).toBeVisible();
  await expect(trigger).toContainText('Codex');
  await expect(trigger).toBeFocused();
  await expect(page.locator('.home-launcher > div[role="alert"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __toolCalls: unknown[] }).__toolCalls)).toEqual([{ projectId: 'demo', toolId: 'grok' }]);

  // Retrying the same choice uses the same IPC and returns focus after the successful save too.
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await search.fill('gr');
  await page.keyboard.press('Enter');
  await expect(trigger).toContainText('Grok');
  await expect(trigger).toBeFocused();
  await expect(editor.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __toolCalls: unknown[] }).__toolCalls)).toEqual([
    { projectId: 'demo', toolId: 'grok' },
    { projectId: 'demo', toolId: 'grok' },
  ]);
});

/** Two tools that differ in YOLO support; the project default mode is YOLO, so the mode follows the launched tool. */
async function installSplitLaunch(page: Page, options: { remote?: boolean } = {}) {
  await page.addInitScript((remote: boolean) => {
    const host = { id: 'host-1', name: '测试主机', host: '10.0.0.2', port: 22, user: 'dev', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 };
    if (remote) localStorage.setItem('cliora:remote-target', host.id);
    else localStorage.removeItem('cliora:remote-target');
    const names: Record<string, string> = { codex: 'Codex', grok: 'Grok' };
    const ids = Object.keys(names);
    let preferred = 'codex';
    const project = () => ({ id: 'demo', name: 'Demo', path: 'C:/demo', available: true, preferredTool: preferred, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });
    const calls: Array<[string, unknown]> = [];
    const state = { failSave: false };
    Object.assign(window, {
      isTauri: true,
      __calls: calls,
      __split: state,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'light', remote_ssh_enabled: remote }, tools: ids.map((id) => ({ id, name: names[id] })) };
        if (command === 'list_cli_adapters') return { registered: ids.map((id) => ({ id, name: names[id], interfaceFormats: [], launchForm: 'terminal', yoloAvailable: id === 'grok' })), managedIds: ids, preservedUnknown: [] };
        if (command === 'list_projects') return [project()];
        if (command === 'list_remote_targets') return [host];
        if (command === 'list_remote_projects') return [{ id: 'rp', targetId: host.id, name: '远程仓库', path: '/srv/repo', preferredTool: 'codex', updatedAt: 1 }];
        if (command === 'probe_remote_clis') return (args.toolIds as string[]).map((toolId) => ({ targetId: host.id, toolId, executable: toolId, installed: true, version: '1.0.0', detail: null }));
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: `C:/${args.toolId}.cmd`, installations: [{ path: `C:/${args.toolId}.cmd`, version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'yolo' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        // A stored language without one in bootstrap is synced through this command at startup.
        if (command === 'set_language') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'light', remote_ssh_enabled: remote, language: args.language }, tools: ids.map((id) => ({ id, name: names[id] })) };
        if (command === 'set_project_tool') {
          calls.push([command, args]);
          if (state.failSave) throw { message: '项目文件被占用' };
          preferred = args.toolId;
          return project();
        }
        if (command === 'launch_cli') {
          calls.push([command, args.request]);
          return { mode: args.request.mode, status: 'terminal_requested', toolId: args.request.toolId, projectId: args.request.projectId, terminal: 'auto' };
        }
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  }, options.remote ?? false);
}

const splitCalls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: Array<[string, unknown]> }).__calls);

test('the project launch menu saves another tool, then launches it with that tool\'s mode', async ({ page }) => {
  await installSplitLaunch(page);
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '项目与启动' }).locator('[data-project-id="demo"]');
  await expect(card.locator('[data-split-variant="secondary"]')).toHaveCount(1);
  const launch = card.getByRole('button', { name: '启动', exact: true });
  await expect(launch).toHaveAttribute('data-variant', 'secondary');
  const menuButton = card.getByRole('button', { name: '用其他工具启动 Demo' });
  await menuButton.click();
  const menu = page.getByRole('menu', { name: '用其他工具启动 Demo' });
  await expect(menu.getByRole('menuitem')).toHaveText([/Codex/, /Grok/]);
  await expect(menu.getByRole('menuitem', { name: /Codex/ })).toHaveAttribute('aria-current', 'true');
  await expect(menu).not.toContainText('工作台');
  await menu.getByRole('menuitem', { name: /Grok/ }).click();
  await expect(card.locator('[class*="lead"]')).toContainText('Grok');
  await expect(page.locator('.toast-stack [role="status"]')).toContainText('已向外部终端发送启动 YOLO请求');
  expect(await splitCalls(page)).toEqual([
    ['set_project_tool', { projectId: 'demo', toolId: 'grok' }],
    ['launch_cli', { toolId: 'grok', projectId: 'demo', sessionId: null, mode: 'yolo', directory: null, worktreeIntent: 'given' }],
  ]);

  // The primary half keeps launching the project's (now saved) tool; Codex has no YOLO, so it runs normally.
  await launch.click();
  await menuButton.click();
  await page.getByRole('menu', { name: '用其他工具启动 Demo' }).getByRole('menuitem', { name: /Codex/ }).click();
  const calls = await splitCalls(page);
  expect(calls.slice(2)).toEqual([
    ['launch_cli', { toolId: 'grok', projectId: 'demo', sessionId: null, mode: 'yolo', directory: null, worktreeIntent: 'given' }],
    ['set_project_tool', { projectId: 'demo', toolId: 'codex' }],
    ['launch_cli', { toolId: 'codex', projectId: 'demo', sessionId: null, mode: 'normal', directory: null, worktreeIntent: 'given' }],
  ]);
});

test('a failed tool save from the launch menu shows the page error and does not launch', async ({ page }) => {
  await installSplitLaunch(page);
  await page.goto('/');
  await openHome(page);
  await page.evaluate(() => { (window as unknown as { __split: { failSave: boolean } }).__split.failSave = true; });
  const projects = page.getByRole('region', { name: '项目与启动' });
  const card = projects.locator('[data-project-id="demo"]');
  await card.getByRole('button', { name: '用其他工具启动 Demo' }).click();
  await page.getByRole('menu', { name: '用其他工具启动 Demo' }).getByRole('menuitem', { name: /Grok/ }).click();
  const alert = projects.getByRole('alert');
  await expect(alert).toContainText('项目文件被占用');
  await expect(projects.getByRole('status')).toHaveCount(0);
  await expect(card.locator('[class*="lead"]')).toContainText('Codex');
  await expect(card.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  expect(await splitCalls(page)).toEqual([['set_project_tool', { projectId: 'demo', toolId: 'grok' }]]);
});

test('a remote project changes its preferred tool without launching a session', async ({ page }) => {
  await installSplitLaunch(page, { remote: true });
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '项目与启动' }).locator('[data-project-id="remote:rp"]');
  const trigger = card.getByRole('button', { name: '远程仓库 的工具' });
  await expect(trigger).toContainText('Codex');
  await trigger.click();
  await page.getByRole('listbox', { name: '远程仓库 的工具' }).getByRole('option', { name: 'Grok' }).click();
  await expect(trigger).toContainText('Grok');
  await expect(card.locator('[class*="lead"]')).toContainText('Grok');
  await expect(card.getByRole('button', { name: '用其他工具启动 远程仓库' })).toBeEnabled();
  expect(await splitCalls(page)).toEqual([]);
});

test('a remote project launches another tool from the menu without saving it', async ({ page }) => {
  await installSplitLaunch(page, { remote: true });
  await page.goto('/');
  await openHome(page);
  const projects = page.getByRole('region', { name: '项目与启动' });
  const card = projects.locator('[data-project-id="remote:rp"]');
  await expect(card).toContainText('远程仓库');
  await expect(projects.locator('[data-project-id="demo"]')).toHaveCount(0);
  await expect(card.locator('[data-split-variant="secondary"]')).toHaveCount(1);
  await card.getByRole('button', { name: '用其他工具启动 远程仓库' }).click();
  await page.getByRole('menu', { name: '用其他工具启动 远程仓库' }).getByRole('menuitem', { name: /Grok/ }).click();
  await expect(card.locator('[class*="lead"]')).toContainText('Grok');
  await expect.poll(() => splitCalls(page)).toEqual([
    ['launch_cli', { toolId: 'grok', projectId: 'remote:rp', sessionId: null, mode: 'yolo', directory: null, remoteIntent: { kind: 'new' }, worktreeIntent: 'given' }],
  ]);
});

test('an English remote tool row carries the adapter reason on the switch column', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await installSplitLaunch(page, { remote: true });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('Managed tools');
  const row = tools.locator('[data-tool-row]').filter({ hasText: 'Codex' });
  // Profile switching does not run over SSH; the quiet placeholder carries the reason on hover.
  const unconfigured = row.getByText('Not configured');
  await expect(unconfigured).toBeVisible();
  await expect(unconfigured).toHaveAttribute('title', 'Remote configuration writes are provided by the matching CLI adapter.');
});

test('detection failure names the tool and points at edit or reread', async ({ page }) => {
  await installHome(page, true);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const alert = tools.getByRole('alert');
  await expect(alert).toHaveText('Codex 检测失败。可重新检测或编辑配置。 找不到 Codex 可执行文件');
  await expect(tools.getByRole('status')).toHaveCount(0);
  await expect(tools).not.toContainText('操作失败，请重试');
  await expect(tools.getByRole('button', { name: '编辑配置 →' })).toBeEnabled();
  await readableError(alert);
  const color = await alert.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--danger)';
    el.appendChild(probe);
    const match = getComputedStyle(probe).color === getComputedStyle(el).color;
    probe.remove();
    return match;
  });
  expect(color).toBe(true);
});

test('a long failure detail wraps onto two clamped lines instead of one clipped line', async ({ page }) => {
  await installHome(page, true);
  await page.addInitScript(() => {
    // A native failure can carry a long unbroken path; the note must wrap it, not clip to one line.
    (window as unknown as { __probeError?: string }).__probeError = `找不到 Codex 可执行文件：C:/Users/dev/.codex/sessions/${'x'.repeat(360)}`;
  });
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const alert = tools.getByRole('alert');
  await expect(alert).toContainText('Codex 检测失败');
  await expect(alert).toContainText('找不到 Codex 可执行文件');
  await readableError(alert, true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test('many profiles stay in one searchable menu', async ({ page }) => {
  await page.addInitScript(() => {
    const applied = { codex: 'p0' };
    const profiles = Array.from({ length: 20 }, (_, index) => ({ id: `p${index}`, tool: 'codex', name: index === 0 ? '日常' : `配置 ${index}`, version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: `m${index}` } }));
    Object.assign(window, {
      isTauri: true,
      __applyCalls: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args: { profileId?: string } = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') {
          const profile = profiles.find((item) => item.id === applied.codex);
          return { probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles, binding: { scopeKey: 'global', tool: 'codex', profileId: applied.codex, profileVersion: profile?.version ?? 1, managed: {} }, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        }
        if (command === 'apply_registered_native_profile') { (window as unknown as { __applyCalls: unknown[] }).__applyCalls.push(args); applied.codex = args.profileId ?? applied.codex; return { applications: [] }; }
        if (command === 'inspect_registered_native_draft') return null;
        return null;
      } },
    });
  });
  await page.setViewportSize({ width: 1160, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  await expect(tools.getByRole('radiogroup')).toHaveCount(0);
  const menu = tools.getByRole('button', { name: '切换Codex的配置' });
  await expect(menu).toContainText('日常');
  // One line: the model is in the tooltip and the open list, not under the name.
  await expect(menu).not.toContainText('m0');
  await expect(menu).toHaveAttribute('title', /日常 · m0/);
  const rowHeight = () => menu.evaluate((element) => element.closest('[data-tool-row]')?.getBoundingClientRect().height ?? 999);
  expect(await rowHeight()).toBeLessThan(56);
  // One line on a wide page as well.
  await page.setViewportSize({ width: 1440, height: 768 });
  await expect.poll(rowHeight).toBeLessThanOrEqual(48);
  await menu.click();
  const list = page.getByRole('listbox', { name: '切换Codex的配置' });
  await expect(list.getByRole('option')).toHaveCount(20);
  expect((await list.boundingBox())!.height).toBeLessThan(360);
  const before = await list.evaluate((node) => node.scrollTop);
  const visibleIndex = await list.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const options = [...node.querySelectorAll<HTMLElement>('[role="option"]')];
    return options.findLastIndex((option) => {
      const rect = option.getBoundingClientRect();
      return rect.top >= box.top + 2 && rect.bottom <= box.bottom - 2;
    });
  });
  expect(visibleIndex).toBeGreaterThan(2);
  await list.getByRole('option').nth(visibleIndex).hover();
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBe(before);
  for (let step = 0; step < 6; step += 1) await page.keyboard.press('ArrowDown');
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(before);
  await page.getByLabel('搜索配置').fill('配置 12');
  await expect(list.getByRole('option')).toHaveCount(1);
  await list.getByRole('option', { name: '配置 12' }).click();
  await expect(menu).toContainText('配置 12');
  await expect(menu).toHaveAttribute('title', /配置 12 · m12/);
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(tools.getByRole('status')).toHaveText('Codex 已写入原生文件，下次启动读取。');
  const calls = await page.evaluate(() => (window as unknown as { __applyCalls: Array<{ profileId: string }> }).__applyCalls);
  expect(calls.map((call) => call.profileId)).toEqual(['p12']);
});

test('a short profile menu is one line, switches with arrow keys and keeps the model in the tooltip', async ({ page }) => {
  await page.addInitScript(() => {
    const applied = { codex: 'plan-b' };
    const profiles = [
      { id: 'plan-a', tool: 'codex', name: 'Plan A', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'model-a' } },
      { id: 'plan-b', tool: 'codex', name: 'Plan B', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'model-b' } },
      { id: 'plan-c', tool: 'codex', name: 'Plan C', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'model-c' } },
      { id: 'plan-d', tool: 'codex', name: 'Plan D', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'model-d' } },
      { id: 'plan-e', tool: 'codex', name: 'Plan E', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'model-e' } },
      { id: 'spare', tool: 'codex', name: '备用', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'spare-model' } },
    ];
    Object.assign(window, {
      isTauri: true,
      __applyCalls: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args: { profileId?: string } = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') {
          const profile = profiles.find((item) => item.id === applied.codex);
          return { probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles, binding: { scopeKey: 'global', tool: 'codex', profileId: applied.codex, profileVersion: profile?.version ?? 1, managed: {} }, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        }
        if (command === 'apply_registered_native_profile') { (window as unknown as { __applyCalls: unknown[] }).__applyCalls.push(args); applied.codex = args.profileId ?? applied.codex; return { applications: [] }; }
        return null;
      } },
    });
  });
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const menu = tools.getByRole('button', { name: '切换Codex的配置' });
  await expect(menu).toHaveText('Plan B');
  await expect(menu).toHaveAttribute('title', /Plan B · model-b/);
  await expect(menu.locator('small')).toHaveCount(0);
  await expect(tools.getByRole('button', { name: '下一个配置' })).toHaveCount(0);
  await menu.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(menu).toHaveText('Plan C');
  await expect(menu).toHaveAttribute('title', /Plan C · model-c/);
  await expect(tools.getByRole('status')).toHaveText('Codex 已写入原生文件，下次启动读取。');
  await menu.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(menu).toHaveText('Plan B');
  await menu.focus();
  await page.keyboard.press('ArrowRight');
  await expect(menu).toHaveText('Plan C');
  await menu.click();
  const list = page.getByRole('listbox', { name: '切换Codex的配置' });
  await expect(list.getByRole('option')).toHaveCount(6);
  const search = page.getByLabel('搜索配置');
  await expect(search).toBeFocused();
  await search.fill('plan d');
  await expect(list.getByRole('option')).toHaveCount(1);
  await expect(list.getByRole('option', { name: 'Plan D' })).toBeVisible();
  await search.fill('');
  await expect(list.getByRole('option')).toHaveCount(6);
  const option = list.getByRole('option', { name: 'Plan D' });
  await expect(option).toContainText('model-d');
  const optionStacked = await option.evaluate((element) => {
    const name = element.querySelector('strong')?.getBoundingClientRect();
    const model = element.querySelector('small')?.getBoundingClientRect();
    return !!name && !!model && model.top >= name.bottom - 1;
  });
  expect(optionStacked).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await menu.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(menu).toHaveText('Plan D');
  await expect(menu).toHaveAttribute('title', /Plan D · model-d/);
  const calls = await page.evaluate(() => (window as unknown as { __applyCalls: Array<{ profileId: string }> }).__applyCalls);
  expect(calls.map((call) => call.profileId)).toEqual(['plan-c', 'plan-b', 'plan-c', 'plan-d']);
});


test('a transient version failure automatically rechecks and enables launch', freshPage('page.clock'), async ({ page }) => {
  await installHome(page);
  await page.clock.install();
  await page.addInitScript(() => { (window as unknown as { __probeMode: string }).__probeMode = 'failed'; });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  await expect(tools).toContainText('版本检测失败');
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await expect(tools.getByRole('button', { name: '重新检测', exact: true })).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __probeMode: string }).__probeMode = 'available'; });
  await page.clock.fastForward(8500);
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await expect(tools).toContainText('1.0.0');
  const calls = await page.evaluate(() => (window as unknown as { __probeCalls: Array<{ fresh: boolean; summary: boolean }> }).__probeCalls);
  expect(calls.map(({ fresh, summary }) => ({ fresh, summary }))).toEqual([{ fresh: false, summary: true }, { fresh: true, summary: true }]);
});

test('missing installations do not loop and a manual recheck discovers a new install', freshPage('page.clock'), async ({ page }) => {
  await installHome(page);
  await page.clock.install();
  await page.addInitScript(() => { (window as unknown as { __probeMode: string }).__probeMode = 'absent'; });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  await expect(tools).toContainText('未发现安装');
  await page.clock.fastForward(30_000);
  expect(await page.evaluate(() => (window as unknown as { __probeCalls: unknown[] }).__probeCalls.length)).toBe(1);
  await page.evaluate(() => { (window as unknown as { __probeMode: string }).__probeMode = 'available'; });
  await tools.getByRole('button', { name: '重新检测', exact: true }).click();
  await expect(tools.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { __probeCalls: Array<{ fresh: boolean }> }).__probeCalls[1].fresh)).toBe(true);
});

test('desktop tools launch directly and an uninstalled editor keeps official guidance', async ({ page }) => {
  await page.addInitScript(() => {
    const management = { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, rules: { global: false, project: false } };
    const descriptor = (id: string, name: string, launchForm: 'desktop' | 'terminal') => ({
      id, name, launchForm, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false, management,
    });
    const installed = (id: string) => ({
      tool: id, latestVersionSupported: false, selectedPath: `C:/Apps/${id}.exe`,
      installations: [{ path: `C:/Apps/${id}.exe`, version: '1.0.0', source: 'native', status: 'available', detail: null }],
      nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [],
      installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null, nativeInstallCommand: null, npmInstallCommand: null,
    });
    const cursorMissing = {
      tool: 'cursor', latestVersionSupported: false, selectedPath: null, installations: [],
      nativeFiles: [], nativeWrites: { state: 'unknown', reason: '未发现可确认身份的 CLI' }, interfaceFormats: [], providerPresets: [], dependencies: [],
      installUrl: 'https://cursor.com/docs/configuration/shell', upgradeHint: 'Cursor 桌面编辑器请从官网安装后启动。不探测、不回退到 agent，也不提供猜测的安装命令。',
      installCommand: null, upgradeCommand: null, nativeInstallCommand: null, npmInstallCommand: null,
    };
    const dialogs: Array<(value: string | null) => void> = [];
    const state = {
      cursorInstalled: false,
      launchRequests: [] as unknown[],
      dialogs,
    };
    const workspace = (toolId: string) => ({
      probe: toolId === 'cursor' && !state.cursorInstalled ? cursorMissing : installed(toolId),
      profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
    });
    Object.assign(window, {
      isTauri: true,
      __desktop: state,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['zcode', 'deepseek', 'cursor', 'codex'], theme: 'system', tool_icons: {} }, tools: [] };
        if (command === 'list_cli_adapters') return {
          registered: [
            descriptor('zcode', 'ZCode', 'desktop'),
            descriptor('deepseek', 'DeepSeek Harness', 'desktop'),
            descriptor('cursor', 'Cursor', 'desktop'),
            descriptor('codex', 'Codex', 'terminal'),
          ],
          managedIds: ['zcode', 'deepseek', 'cursor', 'codex'],
          preservedUnknown: [],
        };
        if (command === 'get_registered_tool_workspace') return workspace(String(args.toolId));
        if (command === 'get_registered_tool_context') return { effectiveContextId: null, nativeContextError: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_projects') return [{ id: 'proj-1', name: '演示项目', path: 'C:/work/demo', available: true, preferredTool: 'zcode', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
        if (command === 'plugin:dialog|open') return new Promise((resolve) => dialogs.push(resolve));
        if (command === 'launch_cli') {
          state.launchRequests.push(args.request);
          return { mode: args.request.mode, status: args.request.toolId === 'codex' ? 'terminal_requested' : 'desktop_requested', toolId: args.request.toolId, projectId: args.request.projectId, terminal: args.request.toolId === 'codex' ? 'auto' : 'desktop' };
        }
        if (command === 'open_external_url') return null;
        if (command.startsWith('plugin:event|') || command.startsWith('plugin:window|')) return 1;
        if (command.startsWith('list_') || command === 'usage_presets' || command === 'account_capabilities') return [];
        return null;
      } },
    });
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const row = (name: string) => tools.locator('[data-tool-row]').filter({ hasText: name });
  const dialogs = () => page.evaluate(() => (window as unknown as { __desktop: { dialogs: unknown[] } }).__desktop.dialogs.length);
  const requests = () => page.evaluate(() => (window as unknown as { __desktop: { launchRequests: Array<{ toolId: string; projectId: string | null; sessionId: string | null; directory: string | null; mode: string }> } }).__desktop.launchRequests);

  async function launchDirect(name: string, toolId: string) {
    const launch = row(name).getByRole('button', { name: '启动', exact: true });
    const before = await dialogs();
    await launch.click();
    await expect(row(name).getByRole('status')).toContainText('已请求启动桌面应用');
    await expect(launch).toBeEnabled();
    await launch.click();
    await expect(launch).toBeEnabled();
    await launch.click({ button: 'right' });
    await expect(launch).toBeEnabled();
    expect(await dialogs()).toBe(before);
    const mine = (await requests()).filter((item) => item.toolId === toolId && item.projectId == null);
    expect(mine.length).toBeGreaterThanOrEqual(3);
    for (const item of mine) {
      expect(item.directory).toBeNull();
      expect(item.sessionId).toBeNull();
      expect(item.mode).toBe('normal');
    }
    // Desktop tools have no launch directory; their row menu keeps profile creation and the edit entry.
    await row(name).getByRole('button', { name: `${name} 的更多操作` }).click();
    const rowMenu = page.getByRole('menu', { name: `${name} 的更多操作` });
    await expect(rowMenu.getByRole('menuitem')).toHaveText(['收藏并置顶', '新建配置', '编辑配置']);
    await page.keyboard.press('Escape');
    await expect(rowMenu).toHaveCount(0);
    await expect(row(name)).not.toContainText('选择其他目录');
    await expect(row(name)).not.toContainText('清除记住的目录');
  }

  await expect(row('ZCode').getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await launchDirect('ZCode', 'zcode');
  await launchDirect('DeepSeek Harness', 'deepseek');
  const cursor = row('Cursor');
  await expect(cursor.getByRole('button', { name: '重新检测', exact: true })).toBeVisible();
  await expect(cursor.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await cursor.getByRole('button', { name: 'Cursor 的更多操作' }).click();
  await expect(page.getByRole('menu', { name: 'Cursor 的更多操作' }).getByRole('menuitem')).toHaveText(['重新检测', '收藏并置顶']);
  await page.keyboard.press('Escape');
  await expect(cursor).not.toContainText('选择其他目录');
  await expect(cursor).not.toContainText('清除记住的目录');

  const codex = row('Codex');
  await expect(codex.getByRole('button', { name: 'Codex 的更多操作' })).toBeVisible();
  await codex.getByRole('button', { name: 'Codex 的更多操作' }).click();
  await expect(page.getByRole('menuitem', { name: '选择其他目录…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await codex.getByRole('button', { name: '启动', exact: true }).click();
  await expect.poll(dialogs).toBe(1);
  await page.evaluate(() => {
    const pending = (window as unknown as { __desktop: { dialogs: Array<(value: string | null) => void> } }).__desktop.dialogs.shift();
    pending?.('C:/chosen');
  });
  await expect(codex.getByRole('status')).toContainText('已向外部终端发出请求');
  const codexRequest = (await requests()).find((item) => item.toolId === 'codex');
  expect(codexRequest?.directory).toBe('C:/chosen');
  expect(await dialogs()).toBe(0);

  const projects = page.getByLabel('项目与启动');
  const projectLaunch = projects.getByRole('button', { name: '启动', exact: true });
  await projectLaunch.click();
  await expect(page.locator('.toast-stack [role="status"]')).toContainText('ZCode 已请求启动桌面应用');
  await expect(projects).not.toContainText('已向外部终端');
  expect(await dialogs()).toBe(0);
  const projectRequest = (await requests()).find((item) => item.projectId === 'proj-1');
  expect(projectRequest).toMatchObject({ toolId: 'zcode', projectId: 'proj-1', sessionId: null, directory: null, mode: 'normal' });
  await projects.getByRole('button', { name: '演示项目 的更多操作', exact: true }).click();
  await page.getByRole('menu', { name: '演示项目 的更多操作' }).getByRole('menuitem', { name: '修改', exact: true }).click();
  const projectEdit = page.getByRole('dialog');
  await expect(projectEdit.getByRole('button', { name: '这次用 YOLO', exact: true })).toHaveCount(0);
  await projectEdit.getByRole('button', { name: '关闭', exact: true }).click();

  await cursor.getByRole('button', { name: '去安装 →', exact: true }).click();
  const workspace = page.getByRole('region', { name: '工具' });
  await expect(workspace.getByRole('heading', { level: 2, name: 'Cursor' })).toBeVisible();
  await expect(cliItem(page, 'Cursor')).toHaveAttribute('aria-current', 'true');
  const guide = workspace.getByRole('link', { name: '官方安装说明 ↗' });
  await expect(guide).toBeVisible();
  await expect(guide).toHaveAttribute('href', /cursor\.com/);
  await expect(workspace.getByRole('button', { name: '安装', exact: true })).toHaveCount(0);
  await expect(workspace.getByRole('button', { name: '安装 npm' })).toHaveCount(0);
  await expect(workspace).not.toContainText('npm');
  await expect(workspace).not.toContainText('agent');
  await openCli(page, 'ZCode');
  await expect(workspace.getByRole('heading', { level: 2, name: 'ZCode' })).toBeVisible();
  const toolLaunch = workspace.getByRole('button', { name: '启动', exact: true });
  await expect(toolLaunch).toHaveAttribute('title', '直接启动已安装的 ZCode，不选择目录');
  const beforeTool = await dialogs();
  await toolLaunch.click();
  await expect(page.locator('.toast-stack [role="status"]')).toContainText('ZCode 已请求启动桌面应用');
  await toolLaunch.click({ button: 'right' });
  await expect(toolLaunch).toBeEnabled();
  expect(await dialogs()).toBe(beforeTool);
  const toolRequests = (await requests()).filter((item) => item.toolId === 'zcode' && item.projectId == null);
  expect(toolRequests.at(-1)?.directory).toBeNull();
  expect(toolRequests.at(-2)?.directory).toBeNull();

  await page.evaluate(() => { (window as unknown as { __desktop: { cursorInstalled: boolean } }).__desktop.cursorInstalled = true; });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  await launchDirect('Cursor', 'cursor');
  await openCli(page, 'Cursor');
  await expect(workspace.getByRole('heading', { level: 2, name: 'Cursor' })).toBeVisible();
  const cursorLaunch = workspace.getByRole('button', { name: '启动', exact: true });
  await expect(cursorLaunch).toHaveAttribute('title', '直接启动已安装的 Cursor，不选择目录');
  const beforeCursor = await dialogs();
  await cursorLaunch.click();
  await cursorLaunch.click({ button: 'right' });
  await expect(page.locator('.toast-stack [role="status"]')).toContainText('Cursor 已请求启动桌面应用');
  expect(await dialogs()).toBe(beforeCursor);
  const cursorRequests = (await requests()).filter((item) => item.toolId === 'cursor' && item.projectId == null);
  expect(cursorRequests.length).toBeGreaterThanOrEqual(2);
  for (const item of cursorRequests) expect(item.directory).toBeNull();
});

/** Native mock in the fully fresh state; a localStorage seed keeps variants across reloads. */
async function installFreshState(page: Page) {
  await page.addInitScript(() => {
    const seed = JSON.parse(localStorage.getItem('__fresh-seed') ?? '{}') as {
      managed?: string[];
      profiles?: Array<{ id: string; name: string }>;
      projects?: Array<Record<string, unknown>>;
    };
    const state = { managed: seed.managed ?? [], profiles: seed.profiles ?? [], projects: seed.projects ?? [] };
    const catalog = () => ({
      registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true }],
      managedIds: [...state.managed],
      preservedUnknown: [],
    });
    Object.assign(window, {
      isTauri: true,
      __fresh: state,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: [...state.managed], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return catalog();
        if (command === 'set_registered_managed_tools') { state.managed = [...(args.managedIds ?? [])]; return catalog(); }
        if (command === 'list_projects') return [...state.projects];
        if (command === 'list_portable_items') return state.profiles.map((profile) => ({ key: `profile:${profile.id}`, kind: 'profile', toolId: 'codex', label: profile.name, status: 'available', pendingFields: [] }));
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles: state.profiles.map((profile) => ({ id: profile.id, tool: 'codex', name: profile.name, version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5' } })),
          binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        if (command === 'launch_cli') return { mode: 'normal', status: 'terminal_requested' };
        if (command === 'plugin:dialog|open') return 'C:/work';
        return null;
      } },
    });
  });
}

test('the fresh onboarding checklist checks its steps and retires once complete', async ({ page }) => {
  await installFreshState(page);
  await page.setViewportSize({ width: 761, height: 560 });
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '首次使用引导' });
  await expect(card).toBeVisible();
  await expect(card.getByRole('listitem')).toHaveCount(3);
  await expect(card.locator('li[data-done]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await expect(page.locator('main.content [data-variant="primary"]:visible')).toHaveCount(1);
  await expect(card.getByRole('button', { name: '去勾选', exact: true })).toHaveAttribute('data-variant', 'primary');
  await expect(page.locator('[data-home-section="recent"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeInViewport({ ratio: 1 });

  // Step 1: the entry opens the Settings modal on the unified CLI list; enabling one marks the step.
  await card.getByRole('button', { name: '去勾选', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings.getByRole('switch', { name: 'Codex' }).check();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  await expect(card.locator('li[data-done]')).toHaveCount(1);
  await expect(page.locator('main.content [data-variant="primary"]:visible')).toHaveCount(1);
  await card.getByRole('button', { name: '去启动', exact: true }).click();
  await expect(page.locator('[data-home-composer] textarea')).toBeFocused();
  await page.setViewportSize({ width: 1160, height: 780 });

  // Step 2: the entry opens the new-profile dialog. Close it before navigating
  // home, then simulate a saved profile to check the onboarding progress.
  await card.getByRole('button', { name: '去创建', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
  const profileDialog = page.getByRole('dialog', { name: '新建配置', exact: true });
  await expect(profileDialog).toBeVisible();
  await profileDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(profileDialog).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __fresh: { profiles: Array<{ id: string; name: string }> } }).__fresh.profiles = [{ id: 'daily', name: '日常' }]; });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页' }).click();
  await expect(card.locator('li[data-done]')).toHaveCount(2);

  // Step 3: one launch through the app finishes the guide and records both markers.
  await page.getByLabel('受管理工具').getByRole('button', { name: '启动', exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cliora:onboarding-complete'))).toBe('true');
  expect(await page.evaluate(() => localStorage.getItem('cliora:onboarding-launched'))).toBe('true');
});

test('closing the onboarding checklist keeps it away and settings reopens it', async ({ page }) => {
  await installFreshState(page);
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '首次使用引导' });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '关闭引导' }).click();
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cliora:onboarding-complete'))).toBe('true');
  await page.reload();
  await openHome(page);
  await expect(card).toHaveCount(0);
  await expect(page.getByText('尚未管理工具')).toBeVisible();

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  await page.getByRole('button', { name: '重新查看 →' }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('cliora:onboarding-complete'))).toBeNull();
});

test('any existing tool, profile, or project keeps the onboarding checklist hidden', async ({ page }) => {
  await installFreshState(page);
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '首次使用引导' });
  await expect(card).toBeVisible();
  const seedVariant = async (value: Record<string, unknown>) => {
    await page.evaluate((data) => localStorage.setItem('__fresh-seed', JSON.stringify(data)), value);
    await page.reload();
    await openHome(page);
    await expect(card).toHaveCount(0);
  };
  await seedVariant({ managed: ['codex'] });
  await seedVariant({ profiles: [{ id: 'daily', name: '日常' }] });
  await seedVariant({ projects: [{ id: 'demo', name: 'Demo', path: 'C:/demo', available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }] });
});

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

test('a library prompt opens in the workbench with its initial text', async ({ page }) => {
  await page.addInitScript(() => {
    const prompt = { id: 'prompt-1', kind: 'prompt', title: '审查改动', body: '请先阅读 diff', category: '', projectId: null, version: 1, updatedAt: 1 };
    const launches: Array<Record<string, unknown>> = [];
    const sessions: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      isTauri: true, __promptLaunches: launches,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'terminal', yoloAvailable: false, interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects' || command === 'list_rule_placements' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_mcp_placements') return [];
          if (command === 'list_library_items') return args.kind === 'prompt' ? [prompt] : [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'launch_cli') {
            launches.push(args.request);
            sessions.push({ id: 'prompt-session', toolId: args.request.toolId, projectId: args.request.projectId, directory: 'C:/work', mode: args.request.mode, running: true, exitCode: null });
            return { toolId: args.request.toolId, projectId: args.request.projectId, mode: args.request.mode, terminal: 'workbench', status: 'session_started', sessionId: 'prompt-session' };
          }
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'replay_workbench_session') return btoa('prompt-ready');
          if (command === 'resize_workbench_session') return null;
          if (command === 'plugin:dialog|open') return 'C:/sample/folder';
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('button', { name: '启动会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '用这条提示词启动' });
  // The same working-directory picker as the workbench's new-session dialog.
  const place = dialog.getByRole('button', { name: '工作目录 / 项目' });
  await expect(place).toHaveText('默认主目录');
  await place.click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  await expect(place).toContainText('folder');
  await dialog.getByRole('button', { name: '在工作台启动' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __promptLaunches: Array<{ initialPrompt?: string; directory?: string | null; projectId: string | null }> }).__promptLaunches.map((item) => [item.initialPrompt, item.directory, item.projectId]))).toEqual([['请先阅读 diff', 'C:/sample/folder', null]]);
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('Codex');
  await expect(page.getByText('已请求外部终端启动会话')).toHaveCount(0);
});

test('a desktop library launch failure stays in the dialog', async ({ page }) => {
  await page.addInitScript(() => {
    const prompt = { id: 'prompt-1', kind: 'prompt', title: '打开编辑器', body: '请打开仓库', category: '', projectId: null, version: 1, updatedAt: 1 };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['cursor'], theme: 'light' }, tools: [{ id: 'cursor', name: 'Cursor' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'cursor', name: 'Cursor', launchForm: 'desktop', yoloAvailable: false, interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['cursor'], preservedUnknown: [] };
          if (command === 'list_projects' || command === 'list_rule_placements' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_mcp_placements' || command === 'list_library_items' && args.kind !== 'prompt') return [];
          if (command === 'list_library_items') return [prompt];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'launch_cli') throw new Error('桌面没有打开');
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('button', { name: '启动会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '用这条提示词启动' });
  await expect(dialog.getByRole('button', { name: '工作目录 / 项目' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '启动应用' }).click();
  await expect(dialog.getByRole('alert')).toContainText('桌面没有打开');
  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toHaveCount(0);
});

test('home lists the tools in daily use first and folds the rest behind one toggle', async ({ page }) => {
  await page.addInitScript(() => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const name = (id: string) => `Tool ${id.toUpperCase()}`;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'system' }, tools: ids.map((id) => ({ id, name: name(id) })) };
        if (command === 'list_cli_adapters') return { registered: ids.map((id) => ({ id, name: name(id), interfaceFormats: [], launchForm: 'terminal' })), managedIds: ids, preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: `C:/${args.toolId}.cmd`, installations: [{ path: `C:/${args.toolId}.cmd`, version: '1.0.0', status: 'available', source: 'native' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles: args.toolId === 'c' ? [{ id: 'daily', tool: 'c', name: '日常', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'm1' } }] : [],
          binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:dialog|open') return 'C:/work';
        if (command === 'launch_cli') return { mode: args.request.mode, status: 'terminal_requested', toolId: args.request.toolId, projectId: null, terminal: 'auto' };
        if (command.startsWith('plugin:event|')) return 1;
        if (command.startsWith('list_') || command === 'usage_presets') return [];
        return null;
      } },
    });
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openHome(page);
  const tools = page.getByLabel('受管理工具');
  const rows = tools.locator('[data-tool-row]');
  // What to do and what runs come first, then where to do it; the CLIs, which are rarely changed, end the page.
  const launcher = page.getByRole('region', { name: '项目与启动' });
  await expect(launcher.getByRole('heading', { name: /^仓库/ })).toBeVisible();
  expect((await launcher.boundingBox())!.y).toBeLessThan((await tools.boundingBox())!.y);

  // Only the configured tool is listed; the other seven fold behind one toggle.
  await expect(tools.getByText('常用工具', { exact: true })).toHaveCount(1);
  await expect(tools.getByText('其他工具', { exact: true })).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Tool C');
  const more = tools.getByRole('button', { name: '其他 7 个工具', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(rows).toHaveCount(8);
  const less = tools.getByRole('button', { name: '收起其他工具', exact: true });
  await expect(less).toHaveAttribute('aria-expanded', 'true');
  // Expanded, the common heading names only the common rows and the folded rows get their own heading.
  const commonHeading = tools.getByText('常用工具', { exact: true });
  const otherHeading = tools.getByText('其他工具', { exact: true });
  await expect(commonHeading).toHaveCount(1);
  await expect(otherHeading).toHaveCount(1);
  const boxes = {
    common: (await commonHeading.boundingBox())!,
    commonRow: (await rows.filter({ hasText: 'Tool C' }).boundingBox())!,
    other: (await otherHeading.boundingBox())!,
    otherRow: (await rows.filter({ hasText: 'Tool A' }).boundingBox())!,
  };
  expect(boxes.common.y).toBeLessThanOrEqual(boxes.commonRow.y);
  expect(boxes.other.y).toBeGreaterThan(boxes.commonRow.y);
  expect(boxes.other.y).toBeLessThan(boxes.otherRow.y);

  // A row without profiles is quiet: grey 未配置, version as plain text, 新建配置 in the row menu.
  const toolF = rows.filter({ hasText: 'Tool F' });
  await expect(toolF).toContainText('未配置');
  await expect(toolF.locator('[data-status="managedTool.ok"]')).toHaveText('1.0.0');
  await expect(toolF.getByRole('button', { name: '新建配置' })).toHaveCount(0);
  await toolF.getByRole('button', { name: 'Tool F 的更多操作' }).click();
  await expect(page.getByRole('menu', { name: 'Tool F 的更多操作' }).getByRole('menuitem', { name: '新建配置', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  const heights = await rows.evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);

  // A launched tool joins the daily list, and the list survives a reload.
  await toolF.getByRole('button', { name: '启动', exact: true }).click();
  await expect(toolF.getByRole('status')).toContainText('已向外部终端发出请求');
  await less.click();
  await expect(rows).toHaveCount(2);
  // Folded again, only the common heading describes the visible rows.
  await expect(tools.getByText('其他工具', { exact: true })).toHaveCount(0);
  await expect(tools.getByText('常用工具', { exact: true })).toHaveCount(1);
  await page.reload();
  await openHome(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Tool C');
  await expect(rows.nth(1)).toContainText('Tool F');
  await expect(tools.getByRole('button', { name: '其他 6 个工具', exact: true })).toHaveAttribute('aria-expanded', 'false');

  // Starring a folded tool pins it to the top, above the daily list, and it stays there after a reload.
  await tools.getByRole('button', { name: '其他 6 个工具', exact: true }).click();
  const star = rows.filter({ hasText: 'Tool H' }).getByRole('button', { name: '收藏 Tool H', exact: true });
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(0)).toContainText('Tool H');
  await tools.getByRole('button', { name: '收起其他工具', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.reload();
  await openHome(page);
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Tool H');
  await expect(tools.getByRole('button', { name: '其他 5 个工具', exact: true })).toBeVisible();
  // Removing the star returns it to the fold.
  await rows.nth(0).getByRole('button', { name: '收藏 Tool H', exact: true }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Tool C');
});
test('a failed compared apply explains itself in the dialog and retries with a fresh comparison', async ({ page }) => {
  await installHome(page);
  await page.setViewportSize({ width: 1360, height: 768 });
  await page.goto('/');
  await openHome(page);
  await page.evaluate(() => {
    const state = window as unknown as { __applyError: string; __compareResult: unknown; __applyComparedError: string };
    state.__applyError = '原生文件已有不同的字段值：settings；请确认接管';
    state.__applyComparedError = '配置资料在比较后变化，请重新比较';
    state.__compareResult = {
      profile: { id: 'work', tool: 'codex', name: '工作', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5-codex' } },
      common: null,
      files: [{ role: 'settings', format: 'toml', current: 'model = "old"', proposed: { model: 'new' }, proposedText: 'model = "new"\n' }],
    };
  });
  const tools = page.getByLabel('受管理工具');
  await chooseProfile(tools, '切换Codex的配置', '工作');
  const dialog = page.getByRole('dialog', { name: '比较当前文件与本次配置' });
  await expect(dialog).toBeVisible();
  const compares = () => page.evaluate(() => (window as unknown as { __compareCount: number }).__compareCount);
  const before = await compares();
  await dialog.getByRole('button', { name: '使用本次内容' }).click();
  await expect(dialog.getByRole('alert')).toContainText('配置资料在比较后变化');
  await expect.poll(compares).toBe(before + 1);
  await dialog.getByRole('button', { name: '使用本次内容' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tools.getByRole('status')).toHaveText('Codex 已写入原生文件，下次启动读取。');
});

/** Home with projects: one managed CLI and the desktop-shaped project records. */
async function installContinue(page: Page, mode: 'projects' | 'empty' | 'fail-first' | 'fail-always' = 'projects') {
  await page.addInitScript((mode: string) => {
    const projects = [
      { id: 'desk', name: '栖点', path: 'C:\Projects\cliora', available: true, preferredTool: 'codex', lastOpened: 1790758800, modelOverrides: {}, selectedProfiles: { codex: 'daily' }, appliedProfiles: { codex: 'daily' } },
      { id: 'site', name: '个人网站', path: 'C:\Projects\personal-site', available: true, preferredTool: 'codex', lastOpened: 1790028800, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
    ];
    let reads = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: false }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } },
          profiles: [{ id: 'daily', tool: 'codex', name: '日常', version: 1, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model: 'gpt-5' } }],
          binding: { scopeKey: 'global', tool: 'codex', profileId: 'daily', profileVersion: 1, managed: {} },
          snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_projects') {
          reads += 1;
          if (mode === 'empty') return [];
          // The first read fails like an unreadable database; the reload uses the same command.
          if (mode === 'fail-first' && reads === 1) throw { code: 'storage_unavailable', message: '无法打开本机数据库', action: '检查磁盘和权限后重试。' };
          // A retry of an unreadable database takes a moment and fails the same way.
          if (mode === 'fail-always') { await new Promise((resolve) => setTimeout(resolve, 600)); throw { code: 'storage_unavailable', message: '无法打开本机数据库', action: '检查磁盘和权限后重试。' }; }
          return projects;
        }
        if (command.startsWith('plugin:event|')) return 1;
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  }, mode);
}

test('continue working leads home and every project keeps one launch entry', async ({ page }) => {
  await installContinue(page);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openHome(page);
  const launcher = page.getByRole('region', { name: '项目与启动' });
  const tools = page.getByLabel('受管理工具');
  await expect(launcher.getByRole('heading', { name: /^仓库/ })).toBeVisible();
  const cards = launcher.locator('[data-project-id]');
  await expect(cards).toHaveCount(2);
  expect((await launcher.boundingBox())!.y).toBeLessThan((await tools.boundingBox())!.y);
  // Recent work comes from the existing last-opened data, and each card has exactly one primary launch.
  for (const card of await cards.all()) {
    await expect(card.locator('[title*="上次"]')).toBeVisible();
    await expect(card.getByRole('button', { name: '启动', exact: true })).toHaveCount(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test('an empty project list offers the next step without hiding the tools band', async ({ page }) => {
  await installContinue(page, 'empty');
  await page.goto('/');
  await openHome(page);
  const launcher = page.getByRole('region', { name: '项目与启动' });
  await expect(launcher).toContainText('还没有项目');
  await expect(launcher.getByRole('button', { name: '添加项目', exact: true })).toBeVisible();
  // The already-managed tools stay reachable below the empty project band.
  await expect(page.getByLabel('受管理工具').getByRole('button', { name: '启动', exact: true })).toHaveCount(1);
});

test('a failed project read keeps its message and reloads the list in place', async ({ page }) => {
  await installContinue(page, 'fail-first');
  await page.goto('/');
  await openHome(page);
  const launcher = page.getByRole('region', { name: '项目与启动' });
  const alert = launcher.getByRole('alert');
  // The native failure keeps its own message; the reload action sits beside it in the same band.
  await expect(alert).toContainText('无法打开本机数据库');
  await alert.getByRole('button', { name: '重新读取项目', exact: true }).click();
  await expect(launcher.locator('[data-project-id]')).toHaveCount(2);
  await expect(launcher.getByRole('alert')).toHaveCount(0);
});

test('a failed project read shows the error alone and reports a failed retry', async ({ page }) => {
  await installContinue(page, 'fail-always');
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openHome(page);
  const launcher = page.getByRole('region', { name: '项目与启动' });
  await expect(launcher.getByRole('alert')).toContainText('无法打开本机数据库');
  // R2/R8: an unreadable list is not an empty list, so the empty state and its add action stay absent.
  await expect(launcher.getByText('还没有项目', { exact: true })).toHaveCount(0);
  await expect(launcher).not.toContainText('添加本机目录作为项目');
  await expect(launcher.getByRole('button', { name: '添加项目', exact: true })).toHaveCount(0);
  const reload = launcher.getByRole('button', { name: '重新读取项目', exact: true });
  await reload.click();
  // The retry itself is perceivable, and a repeated failure still says something new.
  await expect(reload).toBeDisabled();
  await expect(reload).toHaveAttribute('aria-busy', 'true');
  await expect(launcher.getByRole('alert')).toContainText('再次读取仍然失败');
  await expect(reload).toBeEnabled();
  await expect(reload).not.toHaveAttribute('aria-busy', 'true');
  await expect(launcher.getByText('还没有项目', { exact: true })).toHaveCount(0);
  // A second retry keeps the same honest band instead of stacking duplicates.
  await reload.click();
  await expect(launcher.getByRole('alert')).toHaveCount(1);
  await expect(launcher.getByRole('alert')).toContainText('再次读取仍然失败');
});

test('recent sessions expose empty and failed reads, then recover to a resumable long-text list', async ({ page }) => {
  await page.addInitScript(() => {
    const resumes: unknown[] = [];
    const sessions = [
      { id: 'recent-1', nativeId: 'native-1', toolId: 'codex', title: '一段很长的中英文混合会话标题，用于确认窄窗口不会挤压恢复操作或产生横向滚动', cwd: 'C:/Projects/a-very-long-project-directory', updatedAt: 2000000000000, projectId: null },
      { id: 'recent-2', nativeId: 'native-2', toolId: 'codex', title: '第二个最近会话', cwd: null, updatedAt: 1999999990000, projectId: null },
    ];
    Object.assign(window, {
      isTauri: true,
      __recentResumes: resumes,
      __setRecentMode: (mode: string) => sessionStorage.setItem('test.recent-mode', mode),
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], launchForm: 'terminal', resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_history_sessions') {
          const mode = sessionStorage.getItem('test.recent-mode') ?? 'fail';
          if (mode === 'fail') throw new Error('synthetic recent read failure');
          return mode === 'empty' ? [] : sessions;
        }
        if (command === 'resume_history_session') { resumes.push(args); return { status: 'terminal_requested', mode: args.mode }; }
        if (command.startsWith('list_') || command.startsWith('plugin:event|')) return [];
        return null;
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  const recent = page.getByRole('region', { name: '最近会话', exact: true });
  await expect(recent.getByRole('alert')).toContainText('无法读取最近会话');
  await page.evaluate(() => (window as unknown as { __setRecentMode: (mode: string) => void }).__setRecentMode('empty'));
  await recent.getByRole('button', { name: '重试读取', exact: true }).click();
  await expect(recent).toContainText('还没有可恢复的最近会话');
  await expect(recent.getByRole('alert')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as { __setRecentMode: (mode: string) => void }).__setRecentMode('ready'));
  await page.reload();
  await openHome(page);
  await expect(recent.getByRole('listitem')).toHaveCount(2);
  await recent.getByRole('button', { name: /继续会话「一段很长/ }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __recentResumes: unknown[] }).__recentResumes)).toEqual([{ id: 'recent-1', mode: 'normal' }]);
  await expect(page.getByRole('status').filter({ hasText: '已请求外部终端恢复会话。' })).toBeVisible();
  for (const width of [1360, 900, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await expect(recent.getByRole('button', { name: /继续会话「一段很长/ })).toBeVisible();
    // Continue working leads the launcher at every width.
    const [recentBox, main] = [(await recent.boundingBox())!, (await page.getByRole('region', { name: '项目与启动' }).boundingBox())!];
    expect(recentBox.y + recentBox.height).toBeLessThanOrEqual(main.y);
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  await recent.getByRole('button', { name: '在记录中查看「第二个最近会话」', exact: true }).click();
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
  await expect(page.locator('[data-session-id="recent-2"][aria-current="true"]')).toBeVisible();
});

test('continuing a recent session follows the CLI default YOLO mode', async ({ page }) => {
  await page.addInitScript(() => {
    const resumes: unknown[] = [];
    Object.assign(window, {
      isTauri: true,
      __recentResumes: resumes,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], launchForm: 'terminal', yoloAvailable: true, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'yolo', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_history_sessions') return [{ id: 'recent-1', nativeId: 'native-1', toolId: 'codex', title: '最近会话一', cwd: null, updatedAt: 2000000000000, projectId: null }];
        if (command === 'resume_history_session') { resumes.push(args); return { status: 'terminal_requested', mode: args.mode }; }
        if (command.startsWith('list_') || command.startsWith('plugin:event|')) return [];
        return null;
      } },
    });
  });
  await page.goto('/');
  await openHome(page);
  const recent = page.getByRole('region', { name: '最近会话', exact: true });
  const resume = recent.getByRole('button', { name: /继续会话「最近会话一/ });
  await resume.focus();
  await expect(resume).toHaveAccessibleName(/YOLO/);
  await expect(resume.getByText('YOLO')).toBeVisible();
  await resume.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __recentResumes: unknown[] }).__recentResumes)).toEqual([{ id: 'recent-1', mode: 'yolo' }]);
});


/** One host with two projects that share a name and a tail directory, plus a long Chinese name. */
async function installProjectDetails(page: Page) {
  await page.addInitScript(() => {
    const host = { id: 'host-1', name: '测试主机', host: '10.0.0.2', port: 22, user: 'dev', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const remote = [
      { id: 'a', targetId: host.id, name: 'api', path: '/srv/team-a/services/api', preferredTool: 'codex', updatedAt: 1 },
      { id: 'b', targetId: host.id, name: 'api', path: '/srv/team-b/services/api', preferredTool: 'codex', updatedAt: 1 },
      { id: 'c', targetId: host.id, name: '栖点桌面工具远程开发环境主仓库与发布脚本', path: '/srv/teams/product/projects/cliora-desktop-release-pipeline', preferredTool: 'codex', updatedAt: 1 },
    ];
    const state = { copied: [] as string[], failCopy: false, launches: 0 };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { if (state.failCopy) throw new Error('denied'); state.copied.push(value); } } });
    const exec = document.execCommand.bind(document);
    document.execCommand = (command: string, ...rest: unknown[]) => command === 'copy' && state.failCopy ? false : exec(command, ...(rest as [boolean, string]));
    Object.assign(window, {
      isTauri: true,
      __details: state,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], launchForm: 'terminal', yoloAvailable: false }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_remote_targets') return [host];
        if (command === 'list_remote_projects') return remote;
        if (command === 'probe_remote_clis') return (args.toolIds as string[]).map((toolId) => ({ targetId: host.id, toolId, executable: toolId, installed: true, version: '1.0.0', detail: null }));
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'launch_cli') { state.launches += 1; return { mode: 'normal', status: 'terminal_requested' }; }
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  });
}

const details = (page: Page) => page.evaluate(() => (window as unknown as { __details: { copied: string[]; failCopy: boolean; launches: number } }).__details);

test('remote project details are keyboard readable and copyable, and the same host keeps directories apart', async ({ page }) => {
  await installProjectDetails(page);
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto('/');
  await openHome(page);
  const projects = page.getByRole('region', { name: '项目与启动' });
  const first = projects.locator('[data-project-id="remote:a"]');
  const second = projects.locator('[data-project-id="remote:b"]');
  // Same name on the same host: the directory label keeps the segment that tells them apart.
  await expect(first.locator('[class*="cardPath"]')).toHaveText('…/team-a/services/api');
  await expect(second.locator('[class*="cardPath"]')).toHaveText('…/team-b/services/api');
  // The heading names the host once; the address is in the tooltips and the details.
  await expect(projects.getByTitle('dev@10.0.0.2', { exact: true })).toHaveText('测试主机');
  await expect(first.locator('[class*="cardPath"]')).toHaveAttribute('title', /dev@10\.0\.0\.2/);

  // Keyboard only: the more menu opens on 项目信息 and the dialog shows every value in full.
  const more = first.getByRole('button', { name: 'api 的更多操作', exact: true });
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'api 的更多操作' });
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await expect(menu.getByRole('menuitem').first()).toHaveText('项目信息');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'api 的项目信息' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('/srv/team-a/services/api');
  await expect(dialog).toContainText('dev@10.0.0.2');
  await expect(dialog).toContainText('测试主机');
  const copyPath = dialog.getByRole('button', { name: '复制远程目录', exact: true });
  await copyPath.focus();
  await page.keyboard.press('Enter');
  await expect(copyPath).toHaveText('已复制');
  expect((await details(page)).copied).toEqual(['/srv/team-a/services/api']);

  // A copy failure stays beside its row and the value stays readable.
  await page.evaluate(() => { (window as unknown as { __details: { failCopy: boolean } }).__details.failCopy = true; });
  await dialog.getByRole('button', { name: '复制连接地址', exact: true }).click();
  await expect(dialog.locator('[data-info-row="address"]').getByRole('alert')).toContainText('复制失败');
  await expect(dialog.locator('[data-info-row="path"]').getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(more).toBeFocused();
  expect((await details(page)).launches).toBe(0);

  // A long Chinese name stays on one ellipsized line with real room, its tooltip and details carry it in full.
  const long = projects.locator('[data-project-id="remote:c"]');
  const title = await long.locator('strong').first().evaluate((node) => ({ width: node.getBoundingClientRect().width, card: node.closest('[data-project-id]')!.getBoundingClientRect().width, lines: Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)), full: node.getAttribute('title') }));
  expect(title.width).toBeGreaterThan(title.card * 0.25);
  expect(title.lines).toBe(1);
  // In one column there is room for all of it.
  await page.setViewportSize({ width: 880, height: 900 });
  expect(await long.locator('strong').first().evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(title.full).toBe('栖点桌面工具远程开发环境主仓库与发布脚本');
  await long.getByRole('button', { name: /的更多操作$/ }).click();
  await page.getByRole('menuitem', { name: '项目信息', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('栖点桌面工具远程开发环境主仓库与发布脚本');
  await expect(page.getByRole('dialog')).toContainText('/srv/teams/product/projects/cliora-desktop-release-pipeline');
});

test('local project details show the full directory and never launch', async ({ page }) => {
  await installSplitLaunch(page);
  await page.goto('/');
  await openHome(page);
  const card = page.getByRole('region', { name: '项目与启动' }).locator('[data-project-id="demo"]');
  await card.getByRole('button', { name: 'Demo 的更多操作', exact: true }).click();
  await page.getByRole('menu', { name: 'Demo 的更多操作' }).getByRole('menuitem', { name: '项目信息', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Demo 的项目信息' });
  await expect(dialog.locator('[data-info-row="path"]')).toContainText('C:/demo');
  await expect(dialog.locator('[data-info-row="host"]')).toContainText('本机');
  await expect(dialog.getByRole('button', { name: '复制目录', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  expect(await splitCalls(page)).toEqual([]);
});

/** Remote rows on one host with tools of different name lengths; the project default mode is YOLO. */
async function installRemoteColumns(page: Page) {
  await page.addInitScript(() => {
    const host = { id: 'host-1', name: '产品开发主机', host: '192.0.2.10', port: 22, user: 'fixture', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok' };
    const ids = Object.keys(names);
    const remote = [
      { id: 'a', targetId: host.id, name: 'website', path: '/srv/projects/website', preferredTool: 'claude_code', updatedAt: 1 },
      { id: 'b', targetId: host.id, name: 'cliora', path: '/srv/projects/cliora', preferredTool: 'codex', updatedAt: 1 },
      { id: 'c', targetId: host.id, name: 'backend', path: '/srv/projects/backend', preferredTool: 'grok', updatedAt: 1 },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'light', remote_ssh_enabled: true }, tools: ids.map((id) => ({ id, name: names[id] })) };
        if (command === 'list_cli_adapters') return { registered: ids.map((id) => ({ id, name: names[id], interfaceFormats: [], launchForm: 'terminal', yoloAvailable: id !== 'codex' })), managedIds: ids, preservedUnknown: [] };
        if (command === 'list_remote_targets') return [host];
        if (command === 'list_remote_projects') return remote;
        if (command === 'probe_remote_clis') return (args.toolIds as string[]).map((toolId) => ({ targetId: host.id, toolId, executable: toolId, installed: true, version: '1.0.0', detail: null }));
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: `C:/${args.toolId}.cmd`, installations: [{ path: `C:/${args.toolId}.cmd`, version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' } }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'yolo' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  });
}

test('remote project rows keep stable columns and state the YOLO default once', async ({ page }) => {
  await installRemoteColumns(page);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openHome(page);
  const launcher = page.getByRole('region', { name: '项目与启动' });
  // The same wording as the local list: projects, not directories.
  await expect(launcher.getByRole('heading', { name: /^仓库/ })).toBeVisible();
  await expect(launcher.getByRole('button', { name: '添加项目', exact: true })).toBeVisible();
  const rows = launcher.locator('[data-project-id^="remote:"]');
  await expect(rows).toHaveCount(3);
  // YOLO is the project default: stated once next to the heading, not on every row.
  await expect(launcher.locator('[data-launch-default="yolo"]')).toHaveCount(1);
  await expect(rows.getByText('YOLO', { exact: true })).toHaveCount(0);
  // Only the row whose CLI has no YOLO flag says it launches differently.
  await expect(rows.locator('[data-launch-mode="normal"]')).toHaveCount(1);
  await expect(launcher.locator('[data-project-id="remote:b"] [data-launch-mode="normal"]')).toHaveText('普通');
  // Names and paths start at the same x on every row of a column.
  const geometry = await rows.evaluateAll((items) => items.map((item) => {
    const box = (selector: string) => item.querySelector(selector)!.getBoundingClientRect();
    const left = item.getBoundingClientRect().left;
    return { name: Math.round(box('strong').left - left), path: Math.round(box('[class*="cardPath"]').left - left) };
  }));
  expect(new Set(geometry.map((row) => row.name)).size).toBe(1);
  expect(new Set(geometry.map((row) => row.path)).size).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test('a path without room for all of it keeps its folder, and same-named folders keep what tells them apart', async ({ page }) => {
  await page.addInitScript(() => {
    const now = Date.now();
    const paths = ['/Users/demo/work/platform-0/checkout-api', '/Users/demo/work/platform-1/billing', '/Users/demo/work/platform-2-of-a-long-name/inventory', '/Users/demo/north/services/shared', '/Users/demo/south/services/shared'];
    const tool = (id: string, name: string) => ({ id, name, interfaceFormats: [], launchForm: 'terminal', resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } });
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [tool('codex', 'Codex')], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'normal', projectMode: 'normal' };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command === 'list_projects') return paths.map((path, index) => ({ id: `p${index}`, name: `Project ${index}`, path, available: true, preferredTool: 'codex', lastOpened: Math.floor(now / 1000) - index * 7200, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }));
      if (command === 'list_history_sessions') return paths.map((cwd, index) => ({ id: `h${index}`, nativeId: `n${index}`, toolId: 'codex', title: `Session ${index}`, cwd, updatedAt: now - (index + 1) * 3_600_000, projectId: null }));
      if (command.startsWith('list_') || command.startsWith('plugin:event|')) return [];
      return null;
    } } });
  });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/');
  await openHome(page);
  const recent = page.locator('[data-home-section="recent"]');
  // A card names the folder alone, and more of its path when another session's folder has the same name.
  await expect(recent.getByRole('listitem').nth(0)).toContainText('checkout-api');
  await expect(recent.getByRole('listitem').nth(0)).not.toContainText('platform-0');
  await expect(recent.getByRole('listitem').nth(3)).toContainText('services/shared');
  await expect(recent.getByRole('button', { name: /Session 0/ }).first()).toHaveAttribute('title', /\/Users\/demo\/work\/platform-0\/checkout-api/);
  // Which characters of a path can be seen: on its one line, and not beyond a box that cuts them.
  const read = () => page.locator('main.content').evaluate((root) => [...root.querySelectorAll<HTMLElement>('[class*="cardPath"]')].filter((node) => node.checkVisibility()).map((node) => {
    const line = node.getBoundingClientRect();
    let seen = '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let part = walker.nextNode() as Text | null; part; part = walker.nextNode() as Text | null) {
      let right = line.right;
      for (let at = part.parentElement!; at !== node; at = at.parentElement!) right = Math.min(right, at.getBoundingClientRect().right);
      for (let index = 0; index < part.data.length; index++) {
        const range = document.createRange();
        range.setStart(part, index); range.setEnd(part, index + 1);
        const box = range.getBoundingClientRect();
        if (box.top < line.bottom - 3 && box.right <= right + .5) seen += part.data[index];
      }
    }
    return { text: node.textContent ?? '', seen, height: line.height };
  }));
  let dropped = 0;
  for (const width of [720, 1040, 1160, 1366, 1440, 1600, 1920]) for (const density of ['compact', 'standard', 'relaxed']) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => new Promise((resolve) => { document.documentElement.dataset.density = value; requestAnimationFrame(() => requestAnimationFrame(resolve)); }), density);
    const lines = await read();
    expect(lines.length, `${width} ${density}`).toBe(5);
    for (const { text, seen, height } of lines) {
      const where = `${width} ${density} ${text}: ${seen}`;
      const folder = text.split('/').at(-1)!;
      expect(height, where).toBeLessThanOrEqual(20);
      // Two folders named alike are told apart by the part before them, which is what stays there.
      expect(seen.startsWith('…/') && folder === 'shared' || seen.endsWith(folder), where).toBe(true);
      if (seen !== text) dropped += 1;
    }
  }
  // The narrow places were really narrow; at the widest single-column width (under the 240px sidebar) every path fits in full.
  expect(dropped).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1180, height: 900 });
  await expect.poll(async () => (await read()).every((line) => line.seen === line.text)).toBe(true);
  await expectReadable(page.locator('main.content'));
});

test('installed managed tools without a version omit an idle green dot', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_registered_tool_workspace') return {
            probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: null, status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
            profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
          };
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          if (command.startsWith('list_')) return [];
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await openHome(page);
  const badge = page.getByLabel('受管理工具').locator('[data-tool-row] [data-status="managedTool.ok"]').first();
  await expect(badge).toBeVisible();
  // An idle installed CLI renders its label only, with no status dot child before the label.
  await expect(badge.locator('> span')).toHaveCount(1);
});
