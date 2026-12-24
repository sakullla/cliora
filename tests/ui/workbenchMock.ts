import { expect, type Locator, type Page } from '@playwright/test';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';

export function installPlatformFixture(page: Page) {
  return Promise.all([
    page.addInitScript((macHost) => {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
      if (macHost) document.addEventListener('contextmenu', (event) => {
        if (navigator.platform === 'Win32' && event.isTrusted && event.button === 0 && event.buttons === 1
          && event.ctrlKey && !event.metaKey && event.target instanceof Element && event.target.closest('.xterm')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }, true);
    }, process.platform === 'darwin'),
    page.addInitScript(installPromptFixtureBridge),
  ]);
}

export function scrollState(node: Element) {
  const scrollbar = node.closest('[data-pane-session]')?.querySelector('[role="scrollbar"]');
  const top = Number(scrollbar?.getAttribute('aria-valuenow') ?? 0);
  const max = Number(scrollbar?.getAttribute('aria-valuemax') ?? 0);
  return { top, max, remaining: max - top, ratio: max ? top / max : 0 };
}

export const readScroll = (viewport: Locator) => viewport.evaluate(scrollState);
export const workbenchRoot = (page: Page) => page.locator('section[aria-label="当前会话"], section[aria-label="Current session"]').locator('../..');
export const activeTerminalTheme = (page: Page) => page.locator('[data-pane-session][data-term-theme]:not([hidden])').first();

export async function openAppearanceDialog(page: Page, kind: 'terminal' | 'acp' = 'terminal') {
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '更多终端操作', exact: true }).click();
  const root = page.locator('[data-workbench-menu="root"]');
  await root.locator('[data-workbench-menu-more]').click();
  await page.locator('[data-workbench-menu="submenu"]').getByRole('menuitem', { name: '阅读与终端外观', exact: true }).click();
  return page.getByRole('dialog', { name: kind === 'acp' ? '会话显示' : '终端显示' });
}

export async function openShortcutsDialog(page: Page) {
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '更多终端操作', exact: true }).click();
  const root = page.locator('[data-workbench-menu="root"]');
  await root.locator('[data-workbench-menu-more]').click();
  await page.locator('[data-workbench-menu="submenu"]').getByRole('menuitem', { name: '键盘快捷键', exact: true }).click();
  return page.getByRole('dialog', { name: '键盘快捷键' });
}

export const writes = (page: Page) => page.evaluate(() => (window as unknown as { __writes: string[] }).__writes.slice());
export const resetWrites = (page: Page) => page.evaluate(() => { (window as unknown as { __writes: string[] }).__writes.length = 0; });
export const openedUrls = (page: Page) => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened.slice());
export const writeLog = (page: Page) => page.evaluate(() => (window as unknown as { __writeLog: Array<{ sessionId: string; text: string }> }).__writeLog.slice());

export async function hiddenCursorOutput(page: Page, text: string) {
  const before = (await writes(page)).join('').length;
  await page.evaluate(value => (window as unknown as { __output: (text: string) => void }).__output(`${value}\x1b[?25$p`), text);
  await expect.poll(async () => (await writes(page)).join('').slice(before)).toContain('\x1b[?25;2$y');
}

export /** Synthetic native IPC shared by the workbench terminal tests. */
async function installWorkbenchMock(page: Page, holdStartup = false) {
  await page.addInitScript((holdStartup) => {
    let language: string | null = null;
    const bootstrap = () => ({ preferences: { schema_version: 1, managed_tools: ['codex', 'claude_code'], theme: 'light', language, remote_ssh_enabled: (window as unknown as { __sshEnabled?: boolean }).__sshEnabled ?? holdStartup }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }, { id: 'claude_code', name: 'Claude Code', installation: 'not_checked', configuration: 'not_checked' }] });
    let releaseStartup = () => {};
    const startupReady = new Promise<void>((resolve) => { releaseStartup = resolve; });
    const sessions = [{ id: 's1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', running: true, exitCode: null, startedAt: (window as unknown as { __oldSessions?: boolean }).__oldSessions ? 1 : Date.now() }];
    if ((window as unknown as { __twoSessions?: boolean }).__twoSessions) sessions.push({ id: 's2', toolId: 'claude_code', projectId: null, directory: 'D:/a-long-project-directory/for-the-second-session', mode: 'yolo', running: true, exitCode: null, startedAt: Date.now() });
    const moreSessions = (window as unknown as { __moreSessions?: typeof sessions }).__moreSessions;
    if (moreSessions) sessions.push(...moreSessions);
    if ((window as unknown as { __emptySessions?: boolean }).__emptySessions) sessions.length = 0;
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number[]> } = { handlers: [], listens: {} };
    const emitEvent = (event: string, payload: unknown) => {
      for (const id of bridge.listens[event] ?? []) {
        bridge.handlers[id]?.({ payload });
      }
    };
    const attentionSnapshots: Array<Record<string, unknown>> = [];
    const writes: string[] = [];
    const writeBytes: number[][] = [];
    const writeLog: Array<{ sessionId: string; text: string }> = [];
    const opened: string[] = [];
    const pathOpens: Array<{ sessionId: string; path: string; cwd?: string }> = [];
    const resizes: Array<{ sessionId: string; cols: number; rows: number }> = [];
    Object.assign(window, {
      isTauri: true,
      // A session that shows up later (a launch, another process) must heal a stale pending row.
      __addSession: (session: Record<string, unknown>) => { if (!sessions.some((item) => item.id === session.id)) sessions.push(session as never); },
      __attentionSnapshots: attentionSnapshots,
      __emitEvent: emitEvent,
      __resizes: resizes,
      __writes: writes,
      __writeBytes: writeBytes,
      __writeLog: writeLog,
      __opened: opened,
      __pathOpens: pathOpens,
      __releaseStartup: releaseStartup,
      __output: (text: string, sessionId = 's1', offset?: number) => {
        const bytes = new TextEncoder().encode(text);
        emitEvent('cliora:session-output', { sessionId, dataBase64: btoa(String.fromCharCode(...bytes)), ...(offset === undefined ? {} : { offset }) });
      },
      __exit: (exitCode: number | null, sessionId = 's1') => {
        emitEvent('cliora:session-exit', { sessionId, exitCode });
      },
      __sessionState: (sessionId: string, patch: Record<string, unknown>) => {
        const session = sessions.find((item) => item.id === sessionId);
        if (!session) return;
        Object.assign(session, patch);
        emitEvent('cliora:session-state', { ...session });
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (holdStartup && ['list_projects', 'get_launch_settings', 'list_remote_targets', 'list_remote_sessions'].includes(command)) await startupReady;
          if (command === 'get_bootstrap') return bootstrap();
          if (command === 'set_language') { language = args.language; return bootstrap(); }
          // A Settings toggle changes a launch-relevant prop, so the workbench lists projects again.
          if (command === 'set_remote_ssh_enabled') { (window as unknown as { __sshEnabled?: boolean }).__sshEnabled = args.enabled; return bootstrap(); }
          if (command === 'set_theme') return { preferences: { schema_version: 1, managed_tools: ['codex', 'claude_code'], theme: args.theme }, tools: [] };
          if (command === 'list_cli_adapters') {
            const resumeLatestAvailable = !!(window as unknown as { __resumeLatestAvailable?: boolean }).__resumeLatestAvailable;
            return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }, { id: 'claude_code', name: 'Claude Code', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex', 'claude_code'], preservedUnknown: [] };
          }
          if (command === 'get_launch_settings') {
            const harness = window as unknown as { __worktreeLaunch?: string; __worktreeLaunchError?: string | null };
            const error = harness.__worktreeLaunchError ?? null;
            return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal', worktreeLaunch: error ? null : (harness.__worktreeLaunch ?? 'direct'), worktreeLaunchError: error };
          }
          if (command === 'set_worktree_launch') {
            const harness = window as unknown as { __worktreeLaunch?: string; __worktreeLaunchError?: string | null; __worktreeSaves?: string[]; __worktreeSaveFails?: boolean };
            harness.__worktreeSaves = [...(harness.__worktreeSaves ?? []), args.mode];
            if (harness.__worktreeSaveFails) throw new Error('保存失败');
            harness.__worktreeLaunch = args.mode;
            harness.__worktreeLaunchError = null;
            return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal', worktreeLaunch: args.mode, worktreeLaunchError: null };
          }
          if (command === 'worktree_base_preview' || command === 'worktree_base_update') {
            const harness = window as unknown as {
              __basePreview?: Record<string, unknown>;
              __baseUpdateFails?: boolean;
              __baseReads?: unknown[];
              __baseUpdates?: unknown[];
            };
            const call = { directory: args.directory, base: args.base ?? null };
            if (command === 'worktree_base_preview') harness.__baseReads = [...(harness.__baseReads ?? []), call];
            else harness.__baseUpdates = [...(harness.__baseUpdates ?? []), call];
            if (command === 'worktree_base_update' && harness.__baseUpdateFails) throw new Error('更新远程基点失败：网络不可用');
            const base = args.base as { kind?: string; reference?: string } | null;
            const override = harness.__basePreview ?? {};
            const explicitRef = base?.kind === 'reference' ? (base.reference ?? null) : null;
            const defaultReference = typeof override.reference === 'string' ? override.reference : 'origin/main';
            const reference = explicitRef ?? (base?.kind === 'head' ? 'HEAD' : defaultReference);
            const candidates = Array.isArray(override.candidates)
              ? override.candidates
              : [reference, 'origin/main', 'main'].filter((item, index, list): item is string => !!item && list.indexOf(item) === index);
            return {
              ...override,
              kind: base?.kind ?? (typeof override.kind === 'string' ? override.kind : 'default'),
              reference: explicitRef ?? (override.available === false ? (override.reference ?? null) : reference),
              commit: typeof override.commit === 'string' ? override.commit : 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ff',
              shortCommit: typeof override.shortCommit === 'string' ? override.shortCommit : 'c0ffee1',
              remote: reference && reference.includes('/') ? reference.split('/')[0] : null,
              branch: reference && reference.includes('/') ? reference.split('/').slice(1).join('/') : null,
              degraded: override.degraded ?? null,
              candidates,
              available: explicitRef ? true : (override.available ?? true),
              reason: explicitRef ? null : (override.reason ?? null),
              // The branch the creation would allocate for the current task text.
              proposedBranch: typeof override.proposedBranch === 'string' || override.proposedBranch === null
                ? override.proposedBranch
                : String(args.taskText ?? '').trim().split(/\r?\n/).map((line) => line.trim()).find(Boolean)
                  ?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'shop',
            };
          }
          if (command === 'worktree_status') {
            const harness = window as unknown as {
              __worktreeStatus?: Record<string, Record<string, unknown>>;
              __worktreeStatusFails?: string[];
              __statusReads?: string[];
            };
            harness.__statusReads = [...(harness.__statusReads ?? []), args.directory];
            if ((harness.__worktreeStatusFails ?? []).includes(args.directory)) throw new Error('无法读取工作树状态');
            return harness.__worktreeStatus?.[args.directory] ?? {
              worktreePath: args.directory, managed: true, environment: 'prepared', branch: null, headOid: null, uncommittedFiles: 0, state: 'ready', reason: null,
            };
          }
          if (command === 'launch_cli') {
            const harness = window as unknown as {
              __launches?: unknown[];
              __worktreeScript?: Array<{ event?: { stage: string; worktreePath?: string; branch?: string; error?: string }; hold?: boolean; fail?: string }>;
              __worktreeRelease?: () => void;
            };
            const request = args.request as Record<string, any>;
            harness.__launches = [...(harness.__launches ?? []), request];
            const operationId: string | undefined = request?.worktree?.operationId;
            const emit = (stage: string, extra: Record<string, unknown> = {}) => {
              if (!operationId) return;
              emitEvent('cliora:worktree-launch', { operationId, stage, worktreePath: null, branch: null, sessionId: null, error: null, ...extra });
            };
            const settle = (directory: string) => {
              const id = `launched-${harness.__launches!.length}`;
              sessions.unshift({ id, toolId: request.toolId, projectId: request.projectId, directory, mode: request.mode || 'normal', running: true, exitCode: null, startedAt: Date.now() });
              return { toolId: request.toolId, projectId: request.projectId, mode: request.mode || 'normal', terminal: 'workbench', status: 'session_started', sessionId: id };
            };
            const explicit = request?.worktreeIntent === 'explicit' || request?.worktreeIntent === 'prepareRetry';
            if (!explicit) return settle(request.directory || 'C:/work');
            // A scripted explicit creation: real stage events, optional hold, failure or success.
            let directory = request.worktree?.retryDirectory ?? request.directory ?? 'C:/work-feat';
            for (const step of harness.__worktreeScript ?? []) {
              if (step.event) {
                directory = step.event.worktreePath ?? directory;
                emit(step.event.stage, {
                  ...(step.event.worktreePath ? { worktreePath: step.event.worktreePath } : {}),
                  ...(step.event.branch ? { branch: step.event.branch } : {}),
                  ...(step.event.error ? { error: step.event.error } : {}),
                  ...((step.event as Record<string, unknown>).logLine ? { logLine: (step.event as Record<string, unknown>).logLine } : {}),
                  ...((step.event as Record<string, unknown>).copySummary ? { copySummary: (step.event as Record<string, unknown>).copySummary } : {}),
                });
              }
              if (step.hold) await new Promise<void>((resolve) => { harness.__worktreeRelease = resolve; });
              if (step.fail) throw new Error(step.fail);
            }
            const result = settle(directory);
            emit('succeeded', { worktreePath: directory, sessionId: result.sessionId });
            return result;
          }
          if (command === 'sync_attention_snapshot') {
            const harness = window as unknown as { __attentionSnapshots?: unknown[] };
            harness.__attentionSnapshots = [...(harness.__attentionSnapshots ?? []), args.snapshot ?? null];
            return null;
          }
          if (command === 'list_projects') {
            const harness = window as unknown as { __projects?: unknown[]; __projectReads?: number };
            harness.__projectReads = (harness.__projectReads ?? 0) + 1;
            return harness.__projects ?? [];
          }
          if (command === 'list_remote_targets') return (window as unknown as { __remoteTargets?: unknown[] }).__remoteTargets ?? [];
          if (command === 'git_worktrees') {
            const harness = window as unknown as { __worktrees?: unknown[]; __worktreeReadFails?: boolean };
            if (harness.__worktreeReadFails) throw new Error('无法读取工作树列表');
            return harness.__worktrees ?? [];
          }
          if (command === 'list_worktree_ledger') return ((window as unknown as { __ledger?: unknown[] }).__ledger ?? []).map((item) => ({ ...(item as object) }));
          if (command === 'worktree_prepare') {
            const harness = window as unknown as { __prepareReads?: string[]; __prepareCommand?: string | null };
            harness.__prepareReads = [...(harness.__prepareReads ?? []), args.directory];
            return harness.__prepareCommand ?? null;
          }
          if (command === 'save_worktree_prepare') {
            const harness = window as unknown as { __prepareCommand?: string | null; __prepareSaves?: unknown[]; __prepareSaveFails?: boolean };
            harness.__prepareSaves = [...(harness.__prepareSaves ?? []), { directory: args.directory, command: args.command }];
            if (harness.__prepareSaveFails) throw new Error('保存失败');
            harness.__prepareCommand = args.command;
            return { mainCheckout: args.directory, command: args.command };
          }
          if (command === 'worktree_default_base') {
            const harness = window as unknown as { __defaultBaseReads?: string[]; __defaultBase?: string | null };
            harness.__defaultBaseReads = [...(harness.__defaultBaseReads ?? []), args.directory];
            return harness.__defaultBase ?? null;
          }
          if (command === 'save_worktree_default_base') {
            const harness = window as unknown as { __defaultBase?: string | null; __defaultBaseSaves?: unknown[] };
            harness.__defaultBaseSaves = [...(harness.__defaultBaseSaves ?? []), { directory: args.directory, reference: args.reference }];
            const reference = String(args.reference ?? '').trim();
            if (reference === 'origin/missing') throw new Error('基点 origin/missing 不存在或无法解析为提交。');
            harness.__defaultBase = reference || null;
            return { mainCheckout: args.directory, reference };
          }
          if (command === 'cleanup_worktree') {
            const harness = window as unknown as { __cleanups?: unknown[]; __cleanupError?: string; __cleanupNeedsConfirm?: boolean; __cleanupDetail?: string };
            harness.__cleanups = [...(harness.__cleanups ?? []), { path: args.path, confirm: args.confirm }];
            if (harness.__cleanupError) throw new Error(harness.__cleanupError);
            if (!args.confirm && harness.__cleanupNeedsConfirm) return { removed: false, needsConfirmation: true, detail: harness.__cleanupDetail ?? '将丢弃未提交的改动' };
            const ledgerHarness = window as unknown as { __ledger?: Array<{ worktreePath: string }> };
            if (ledgerHarness.__ledger) ledgerHarness.__ledger = ledgerHarness.__ledger.filter((row) => row.worktreePath !== args.path);
            return { removed: true, needsConfirmation: false, detail: '' };
          }
          if (command === 'workbench_git_context') return (window as unknown as { __gitContext?: unknown }).__gitContext ?? null;
          if (command === 'resolve_git_roots') {
            return (window as unknown as { __gitRoots?: Record<string, unknown> }).__gitRoots ?? {};
          }
          if (command === 'worktree_copy_files') {
            const harness = window as unknown as { __copyFiles?: string[] };
            return harness.__copyFiles ?? [];
          }
          if (command === 'save_worktree_copy_files') {
            const harness = window as unknown as { __copyFiles?: string[]; __copyFilesSaves?: unknown[] };
            const paths = Array.isArray(args.paths) ? args.paths : [];
            harness.__copyFiles = paths;
            harness.__copyFilesSaves = [...(harness.__copyFilesSaves ?? []), { directory: args.directory, paths }];
            return { mainCheckout: args.directory, paths };
          }
          if (command === 'workspace_list_files') {
            const harness = window as unknown as { __workspaceFiles?: string[] };
            const all = harness.__workspaceFiles ?? ['src/App.tsx', 'README.md'];
            const q = String(args.query ?? '').toLowerCase();
            const files = q ? all.filter((f) => f.toLowerCase().includes(q)) : all;
            return { files, truncated: false, root: args.directory ?? '' };
          }
          if (command === 'workspace_git_changes') {
            const harness = window as unknown as { __workspaceGitChanges?: Record<string, unknown> };
            return harness.__workspaceGitChanges ?? { available: true, branch: 'main', files: [], truncated: false };
          }
          if (command === 'inspect_worktree_cleanup') {
            const harness = window as unknown as { __worktreeInspections?: Record<string, Record<string, unknown>> };
            const custom = harness.__worktreeInspections?.[args.path];
            if (custom) return custom;
            const ledgerRows = (window as unknown as { __ledger?: Array<{ worktreePath: string; mainCheckout: string; branch: string }> }).__ledger ?? [];
            const row = ledgerRows.find((r) => r.worktreePath === args.path);
            return {
              managed: !!row,
              worktreePath: args.path,
              mainCheckout: row?.mainCheckout ?? null,
              branch: row?.branch ?? null,
              missing: false,
              otherRunningSessions: [],
              dirtyFiles: [],
              unmergedCommits: [],
              cleanAndMerged: true,
              detail: null,
            };
          }
          if (command === 'detect_external_ides') {
            return (window as unknown as { __externalIdes?: unknown[] }).__externalIdes ?? [
              { id: 'vscode', label: 'VS Code', kind: 'ide', path: '/usr/local/bin/code', available: true },
              { id: 'cursor', label: 'Cursor', kind: 'ide', path: '/usr/local/bin/cursor', available: true },
              { id: 'system_terminal', label: 'Terminal', kind: 'terminal', path: '/bin/zsh', available: true },
              { id: 'file_manager', label: 'Finder', kind: 'file_manager', path: '/usr/bin/open', available: true },
            ];
          }
          if (command === 'open_session_in_ide') {
            const harness = window as unknown as { __ideOpens?: unknown[]; __failIdeOpen?: string };
            harness.__ideOpens = [...(harness.__ideOpens ?? []), { sessionId: args.sessionId, ideId: args.ideId, directory: args.directory ?? null }];
            if (harness.__failIdeOpen) throw new Error(harness.__failIdeOpen);
            return null;
          }
          if (command === 'list_companion_terminals') {
            const harness = window as unknown as { __companionTerminals?: Array<Record<string, any>> };
            return (harness.__companionTerminals ?? []).filter((item) => item.ownerSessionId === args.ownerSessionId);
          }
          if (command === 'open_companion_terminal') {
            const harness = window as unknown as { __companionTerminals?: Array<Record<string, any>>; __companionSeq?: number };
            harness.__companionSeq = (harness.__companionSeq ?? 0) + 1;
            const created = {
              id: `companion-${harness.__companionSeq}`,
              ownerSessionId: args.ownerSessionId,
              directory: 'C:/work',
              shell: '/bin/zsh',
              running: true,
              exitCode: null,
              startedAt: Date.now(),
            };
            harness.__companionTerminals = [...(harness.__companionTerminals ?? []), created];
            return created;
          }
          if (command === 'close_companion_terminal') {
            const harness = window as unknown as { __companionTerminals?: Array<Record<string, any>> };
            harness.__companionTerminals = (harness.__companionTerminals ?? []).filter((item) => item.id !== args.terminalId);
            return null;
          }
          if (command === 'set_workbench_directory') {
            const session = sessions.find(item => item.id === args.sessionId);
            if (session) session.directory = args.directory;
            return args.directory;
          }
          if (command === 'open_workbench_path') {
            pathOpens.push({ sessionId: args.sessionId, path: args.path, cwd: sessions.find(item => item.id === args.sessionId)?.directory });
            if ((window as unknown as { __failPathOpen?: boolean }).__failPathOpen) throw new Error('文件或文件夹不存在');
            return null;
          }
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') {
            if ((window as unknown as { __failSessionList?: boolean }).__failSessionList) throw new Error('列表读取失败');
            return sessions.map((item) => ({ ...item }));
          }
          if (command === 'list_workbench_restore_sessions') {
            const harness = window as unknown as {
              __savedRestores?: Array<Record<string, any>>;
              __savedRestoreFails?: boolean;
              __restoreReport?: { restored?: Record<string, string>; failures?: Array<Record<string, any>> };
            };
            if (harness.__savedRestoreFails) throw new Error('无法读取上次会话');
            harness.__restoreListCalls = (harness.__restoreListCalls ?? 0) + 1;
            if (harness.__savedRestores) return harness.__savedRestores.map((item) => ({ ...item }));
            // Tests written before the saved-record read only declare a batch report; derive the
            // pending rows from it so the same fixture still exercises the queue.
            const report = harness.__restoreReport;
            if (!report) return [];
            // A record from an earlier run: an old start time and its own directory, so it never
            // looks like one of the live fixture sessions.
            const base = { projectId: null, mode: 'normal', startedAt: Date.now() - 3_600_000, stoppedAt: null, nativeId: null, accountId: null, contextId: null };
            return [
              ...Object.keys(report.restored ?? {}).map((id) => ({ ...base, id, toolId: 'codex', directory: 'C:/previous-run' })),
              ...(report.failures ?? []).map((item) => ({ ...base, ...item.session })),
            ];
          }
          if (command === 'restore_workbench_sessions') {
            const harness = window as unknown as {
              __restoreReport?: unknown;
              __restoreCalls?: number;
              __savedRestores?: Array<Record<string, any>>;
              __restoreScript?: Array<{ hold?: boolean; event: Record<string, any> }>;
              __restoreRelease?: () => void;
              __restoreDelay?: number;
            };
            harness.__restoreCalls = (harness.__restoreCalls ?? 0) + 1;
            // A batch that only answers at the end is the pre-event baseline for the timing test.
            if (harness.__restoreDelay) await new Promise<void>((resolve) => setTimeout(resolve, harness.__restoreDelay));
            const script = harness.__restoreScript;
            if (!Array.isArray(script)) {
              const report = harness.__restoreReport ?? { restored: {}, failures: [] } as { restored?: Record<string, string>; failures?: unknown[] };
              // A report-only batch still has to hand the view real sessions: the restore report
              // carries ids, so the list must agree or the view has nothing to show.
              for (const [savedId, id] of Object.entries(report.restored ?? {})) {
                if (sessions.some((item) => item.id === id)) continue;
                const saved = (harness.__savedRestores ?? []).find((item) => item.id === savedId) ?? { toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal' };
                sessions.push({ id, toolId: saved.toolId, projectId: saved.projectId ?? null, directory: saved.directory, mode: saved.mode ?? 'normal', running: true, exitCode: null, startedAt: Date.now() });
              }
              return report;
            }
            // A scripted batch publishes each record's own stages; a held step keeps the batch
            // promise pending while the already published rows are on screen.
            const restoreId = 'restore-' + harness.__restoreCalls;
            const emit = (payload: Record<string, unknown>) => {
              emitEvent('cliora:workbench-restore', { restoreId, detail: null, candidates: [], session: null, ...payload });
            };
            const restored: Record<string, string> = {};
            const failures: unknown[] = [];
            for (const step of script) {
              const event = step.event;
              if (event) {
                if (event.stage === 'restored') {
                  if (event.acpSession) {
                    restored[event.savedSessionId] = event.acpSession.id;
                    emit({ ...event, session: null, acpSession: event.acpSession });
                  } else {
                    const id: string = event.session?.id ?? 'restored-' + event.savedSessionId;
                    const snapshot = event.session ?? { id, toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() };
                    if (!sessions.some((item) => item.id === id)) sessions.push(snapshot);
                    restored[event.savedSessionId] = id;
                    emit({ ...event, session: snapshot });
                  }
                } else if (event.stage === 'failed') {
                  const saved = (harness.__savedRestores ?? []).find((item) => item.id === event.savedSessionId)
                    ?? { id: event.savedSessionId, toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal' };
                  failures.push({ session: saved, detail: event.detail ?? '', candidates: event.candidates ?? [] });
                  emit(event);
                } else {
                  emit(event);
                }
              }
              if (step.hold) await new Promise<void>((resolve) => { harness.__restoreRelease = resolve; });
            }
            return { restored, failures };
          }
          if (command === 'restore_workbench_session') {
            Object.assign(window, { __restoreChoice: args });
            const oneHarness = window as unknown as {
              __savedRestores?: Array<Record<string, any>>;
              __restoreOneFailure?: { detail: string; candidates: unknown[] };
              __restoreOne?: Array<{ sessionId: string; nativeId: string | null }>;
              __reconnectEvents?: boolean;
              __reconnectRelease?: () => void;
            };
            oneHarness.__restoreOne = [...(oneHarness.__restoreOne ?? []), { sessionId: args.sessionId, nativeId: args.nativeId ?? null }];
            const saved = (oneHarness.__savedRestores ?? []).find(item => item.id === args.sessionId);
            if (saved && !args.nativeId) {
              // A single record retried on its own: it may fail again without touching other rows.
              const retryFailure = oneHarness.__restoreOneFailure;
              if (retryFailure) return { restored: {}, failures: [{ session: saved, ...retryFailure }] };
              const retriedId = 'resumed-' + args.sessionId;
              if (!sessions.some(item => item.id === retriedId)) {
                sessions.push({ ...saved, id: retriedId, running: true, exitCode: null, startedAt: Date.now() });
              }
              return { restored: { [args.sessionId]: retriedId }, failures: [] };
            }
            const index = sessions.findIndex(item => item.id === args.sessionId);
            if (index >= 0) {
              const failure = (window as unknown as { __reconnectFailure?: { detail: string; candidates: unknown[] } }).__reconnectFailure;
              if (failure && !args.nativeId) return { restored: {}, failures: [{ session: sessions[index], ...failure }] };
              const id = `resumed-${args.sessionId}`;
              sessions.splice(index, 1, { ...sessions[index], id, running: true, exitCode: null });
              if (oneHarness.__reconnectEvents) {
                emitEvent('cliora:workbench-restore', {
                  restoreId: `reconnect-${id}`, savedSessionId: args.sessionId, stage: 'restored',
                  session: { ...sessions[index] }, detail: null, candidates: [],
                });
                await new Promise<void>(resolve => { oneHarness.__reconnectRelease = resolve; });
              }
              return { restored: { [args.sessionId]: id }, failures: [] };
            }
            return { restored: { [args.sessionId]: 's1' }, failures: [] };
          }
          if (command === 'forget_workbench_restore') { Object.assign(window, { __forgottenRestore: args.sessionId }); return null; }
          if (command === 'get_workbench_grid_layout') { return (window as any).__workbenchGridLayout ?? null; }
          if (command === 'save_workbench_grid_layout') { Object.assign(window, { __workbenchGridLayout: args.layout }); return null; }
          if (command === 'close_workbench_session') {
            const index = sessions.findIndex(item => item.id === args.sessionId);
            if (index < 0) throw new Error('会话不存在');
            sessions.splice(index, 1);
            return null;
          }
          if (command === 'open_external_url') {
            if ((window as unknown as { __failOpen?: boolean }).__failOpen) throw new Error('浏览器不可用');
            opened.push(args.url);
            return null;
          }
          if (command === 'replay_workbench_session') return (window as unknown as { __replayOverride?: string }).__replayOverride ?? btoa(args.sessionId === 's2' ? 'claude-ready\r\n> ' : 'codex-ready\r\n> ');
          if (command === 'write_workbench_session') {
            const raw = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
            const text = new TextDecoder().decode(raw);
            writes.push(text);
            writeBytes.push([...raw]);
            writeLog.push({ sessionId: args.sessionId, text });
            const beforeWrite = (window as unknown as { __beforeWrite?: (sessionId: string, text: string) => Promise<void> }).__beforeWrite;
            if (beforeWrite) await beforeWrite(args.sessionId, text);
            return null;
          }
          if (command === 'resize_workbench_session') {
            const resize = { sessionId: args.sessionId, cols: args.cols, rows: args.rows };
            resizes.push(resize);
            (window as Window & { __observeResize?: (grid: typeof resize) => void }).__observeResize?.(resize);
            return null;
          }
          if (command === 'sync_attention_snapshot') {
            attentionSnapshots.push(args.snapshot ?? {});
            return { permission: 'granted', badge: 'number', shortcutRegistered: true, shortcutError: null, trayAvailable: true, lastError: null };
          }
          if (command === 'plugin:event|listen') {
            bridge.listens[args.event] = [...(bridge.listens[args.event] ?? []), args.handler];
            return args.handler;
          }
          if (command === 'plugin:event|unlisten') {
            if (args.event && typeof args.eventId === 'number') {
              bridge.listens[args.event] = (bridge.listens[args.event] ?? []).filter((id) => id !== args.eventId);
            }
            return null;
          }
          return [];
        },
      },
    });
  }, holdStartup);
}

export async function openWorkbench(page: Page, english = false) {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: english ? 'Pages' : '页面' }).getByRole('button', { name: english ? 'Workbench' : '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await expect(page.getByTitle('拖入文件可插入路径')).toHaveCount(0);
  const input = page.locator('.xterm-helper-textarea:visible');
  await input.focus();
  return input;
}