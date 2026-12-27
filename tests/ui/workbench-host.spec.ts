import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { stageMenuAction } from './stageMenu';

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
  await page.getByRole('option', { name: /测试远程主机/ }).click();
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
  await page.getByRole('option', { name: /kept/ }).click();
  await expect(workspace).toHaveAttribute('title', /\/srv\/project\/kept/);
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
  await stageMenuAction(page, /^快捷输入/);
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

/** The first launch for a CLI on a host asks for a folder, like the system dialog does locally. */

test('remote startup restores every indexed identity and never falls back to an unindexed project', async ({ page }) => {
  await installIndependentSessions(page, { indexed: true, empty: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect.poll(() => independentRequests(page)).toHaveLength(3);
  const requests = await independentRequests(page);
  expect(requests.map(item => item.remoteIntent)).toEqual(['a', 'b', 'c'].map(id => ({ kind: 'reattach', remoteSessionId: `saved-${id}` })));
  expect(requests.every(item => item.sessionId === null)).toBe(true);
});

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
  await page.getByRole('option', { name: new RegExp(name) }).click();
}
const sessionTab = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const openSelectionWorkbench = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
};

test('host switching restores each host last session without relaunching, and falls back only inside the selected host', async ({ page }) => {
  await installHostSelections(page);
  await openSelectionWorkbench(page);
  await test.step('host switching restores each host last session without relaunching or replaying its terminal', async () => {
    await sessionTab(page, 'local-2').click();
    await selectHost(page, '测试远程主机');
    await sessionTab(page, 'host-1-2').click();
    await selectHost(page, '第二台主机');
    await sessionTab(page, 'host-2-2').click();
    const replays = await page.evaluate(() => (window as any).__hostSelectionCalls.filter((call: any) => call.command === 'replay_workbench_session').length);
    const projectReads = await page.evaluate(() => (window as any).__hostSelectionCalls.filter((call: any) => call.command === 'list_projects').length);
    for (let round = 0; round < 2; round++) {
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
  await test.step('an empty host and a removed remembered session keep fallback inside the selected host', async () => {
    await selectHost(page, '本机');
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
});

/**
 * An ACP endpoint row in Settings: the transport, the host and the credential
 * reference are shown, and a test states the real failure with its certificate
 * reason. The credential value itself is never on screen.
 */
