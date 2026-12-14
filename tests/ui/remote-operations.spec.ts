import { expect, test } from './sharedPage';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type * as TypeScript from 'typescript';

const ts = createRequire(path.resolve('package.json'))('typescript') as typeof TypeScript;

// Exercise the production lifecycle with browser AbortSignal/timers. This is
// synthetic transport evidence; actual SSH acceptance is recorded separately.
const source = readFileSync('src/lib/remoteOperations.ts', 'utf8');
const javascript = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

test('a cancelled browser subscription ignores its late result while another reader completes', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (code) => {
    const { RemoteOperations } = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`);
    const calls: string[] = [];
    let finish!: (value: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const operations = new RemoteOperations(async (name: string) => {
      calls.push(name);
      return name === 'cancel_remote_operation' ? true : pending;
    });
    const signal = new AbortController();
    const a = operations.start('list', { scope: 'project' }, 'a', 'read', { shareKey: 'resource', signal: signal.signal });
    const b = operations.start('list', { scope: 'project' }, 'a', 'read', { shareKey: 'resource' });
    signal.abort();
    const failure = await a.promise.catch((error: { reason: string }) => error.reason);
    finish('current');
    return { failure, current: await b.promise, calls };
  }, javascript);
  expect(result).toEqual({ failure: 'cancelled', current: 'current', calls: ['list'] });
});

test('a dispatched write keeps its native unknown result and recovery action', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (code) => {
    const { RemoteOperations } = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`);
    const calls: string[] = [];
    let fail!: (error: unknown) => void;
    const pending = new Promise((_, reject) => { fail = reject; });
    const operations = new RemoteOperations(async (name: string) => {
      calls.push(name);
      return name === 'cancel_remote_operation' ? true : pending;
    });
    const handle = operations.start('save', {}, 'host', 'write');
    handle.cancel();
    fail({ code: 'remote_error', remote: { code: 'remote_unknown', stage: 'process_wait', reason: 'cancelled', outcome: 'unknown', action: '核查远端内容后再操作' } });
    return { failure: await handle.promise.catch((error: unknown) => error), calls };
  }, javascript);
  expect(result.calls).toEqual(['save', 'cancel_remote_operation']);
  expect(result.failure).toEqual({ code: 'remote_error', remote: { code: 'remote_unknown', stage: 'process_wait', reason: 'cancelled', outcome: 'unknown', action: '核查远端内容后再操作' } });
});

test('remote records retain a readable source and display the specific failed source', async ({ page }) => {
  await page.addInitScript(() => {
    const host = { id: 'history-host', name: '历史主机', host: '203.0.113.24', port: 22, user: 'fixture', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const tools = [{ id: 'codex', name: 'Codex' }, { id: 'claude_code', name: 'Claude Code' }];
    const facets = { state: 'available', reason: '' };
    const session = { id: 'remote-native:history-host:codex:fixture', toolId: 'codex', nativeId: 'fixture', title: '成功来源的对话', cwd: '/fixture', model: null, projectId: null, startedAt: 1, updatedAt: 2, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const totals = { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: null, unpricedTokens: 0 };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map(tool => tool.id), theme: 'light', remote_ssh_enabled: true }, tools };
          if (command === 'list_cli_adapters') return { registered: tools.map(tool => ({ ...tool, interfaceFormats: [], launchForm: 'terminal', nativeConfig: facets, launch: facets, resume: facets, resources: facets, history: facets })), managedIds: tools.map(tool => tool.id), preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_native_history_snapshot') return { sessions: [session], sourceFailures: [{ toolId: 'claude_code', message: 'fixture source permission failure', remote: null }] };
          if (command === 'get_remote_native_history') return { session, messages: [{ id: 'message', role: 'user', text: '成功来源的正文', timestamp: 2 }], usage: [], children: [], totals, resumeReason: null };
          if (command === 'copy_remote_history_resume_command') return `& 'ssh' '-tt' 'fixture@203.0.113.24' "codex resume 'fixture'"`;
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('region', { name: '记录内容' }).getByText('成功来源的对话', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Claude Code: fixture source permission failure')).toBeVisible();
  await expect(page.getByText('成功来源的正文')).toBeVisible();
  await expect(page.getByText('已刷新当前主机的记录。', { exact: true })).toHaveCount(0);
});

test('a remote record resumes on its own host and a record without a native id says why it cannot', async ({ page }) => {
  await page.addInitScript(() => {
    const host = { id: 'history-host', name: '历史主机', host: '203.0.113.24', port: 22, user: 'fixture', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const tools = [{ id: 'codex', name: 'Codex' }];
    const facets = { state: 'available', reason: '' };
    const record = { toolId: 'codex', model: null, projectId: null, startedAt: 1, updatedAt: 2, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const resumable = { ...record, id: 'remote-native:history-host:codex:resumable', nativeId: '01992e52-1ac0-7387-a5e4-41067718dd93', title: '可恢复的远端对话', cwd: '/srv/demo/packages/api' };
    const unidentified = { ...record, id: 'remote-native:history-host:codex:unidentified', nativeId: null, title: '没有恢复编号的远端对话', cwd: '/srv/demo', updatedAt: 1 };
    const totals = { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: null, unpricedTokens: 0 };
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    Object.assign(window, {
      __remoteResume: calls,
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools };
          if (command === 'list_cli_adapters') return { registered: tools.map(tool => ({ ...tool, interfaceFormats: [], launchForm: 'terminal', nativeConfig: facets, launch: facets, resume: facets, resources: facets, history: facets })), managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_native_history_snapshot') return { sessions: [resumable, unidentified], sourceFailures: [], availableSources: ['codex'] };
          if (command === 'get_remote_native_history') {
            const session = args.id === resumable.id ? resumable : unidentified;
            return { session, messages: [{ id: 'message', role: 'user', text: '远端正文', timestamp: 2 }], usage: [], children: [], totals, resumeReason: session.nativeId ? null : '原始记录没有可验证的恢复 ID' };
          }
          // The remote planner names what runs on the host; nothing is read from the local index.
          if (command === 'copy_remote_history_resume_command') return `& 'ssh' '-tt' 'fixture@203.0.113.24' "--session terminal create cliora-demo codex '/srv/demo/packages/api' normal 'codex resume ${resumable.nativeId}'"`;
          if (command === 'resume_remote_history_session') return { toolId: 'codex', projectId: 'remote:project', mode: args.mode, terminal: 'workbench', interaction: 'terminal', status: 'session_started', sessionId: 'remote-workbench-1', warnings: ['已将 /srv/demo/packages/api 添加为远程项目「api」'] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  const reader = page.getByRole('region', { name: '记录内容' });
  // The newest record is opened first: it resumes as a workbench terminal, as the saved setting says.
  await expect(reader.getByRole('heading', { name: '可恢复的远端对话' })).toBeVisible();
  const resume = reader.getByRole('button', { name: '在工作台继续', exact: true });
  await expect(resume).toBeVisible();
  expect(await resume.getAttribute('data-resume-interaction')).toBe('terminal');
  // Export and project linking read the local index, so a remote record offers neither.
  await reader.getByText('会话选项', { exact: true }).click();
  await expect(reader.getByText('查看恢复命令', { exact: true })).toBeVisible();
  await expect(reader.getByRole('button', { name: '导出 Markdown', exact: true })).toHaveCount(0);
  await expect(reader.getByRole('combobox', { name: '关联项目' })).toHaveCount(0);
  const planned = await page.evaluate(() => window.__remoteResume.filter(call => ['copy_remote_history_resume_command', 'copy_history_resume_command', 'resume_history_session'].includes(call.command)).map(call => [call.command, call.args.targetId, call.args.id, call.args.mode]));
  // A mount may confirm the same command more than once; every read stays on this host and record.
  expect(planned.length).toBeGreaterThan(0);
  for (const [command, targetId, id, mode] of planned) expect([command, targetId, id, mode]).toEqual(['copy_remote_history_resume_command', 'history-host', 'remote-native:history-host:codex:resumable', 'normal']);
  await resume.click();
  await expect(page.getByText('已将 /srv/demo/packages/api 添加为远程项目「api」', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__remoteResume.filter(call => call.command === 'resume_remote_history_session').map(call => [call.args.targetId, call.args.id, call.args.mode])))
    .toEqual([['history-host', 'remote-native:history-host:codex:resumable', 'normal']]);
  expect(await page.evaluate(() => window.__remoteResume.some(call => ['copy_history_resume_command', 'resume_history_session'].includes(call.command)))).toBe(false);

  // A record without a verifiable native id shows the reason instead of a resume.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.locator('[data-session-id="remote-native:history-host:codex:unidentified"]').click();
  await expect(reader.getByRole('heading', { name: '没有恢复编号的远端对话' })).toBeVisible();
  await expect(reader.getByText('原始记录没有可验证的恢复 ID', { exact: true })).toBeVisible();
  await expect(reader.getByRole('button', { name: '在工作台继续', exact: true })).toHaveCount(0);
  // Returning to the page confirms the open record again; the unidentified one is never planned.
  expect(await page.evaluate(() => window.__remoteResume.filter(call => call.command === 'copy_remote_history_resume_command').every(call => call.args.id === 'remote-native:history-host:codex:resumable'))).toBe(true);
});

test('remote history resumes as an ACP conversation when workbench interaction is acp, while keeping terminal fallback and respecting remoteRefusal', async ({ page }) => {
  await page.addInitScript(() => {
    const host = { id: 'history-host', name: 'Linux 主机', host: '203.0.113.24', port: 22, user: 'fixture', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const tools = [
      { id: 'antigravity', name: 'Antigravity', command: 'agy', yoloAvailable: true, acp: { state: 'unverified', evidence: 'handshake', reason: 'handshake', entry: { executable: 'agy', args: ['acp'], origin: 'native', environment: { set: [], bindInstallation: [], remove: [] }, versionRangeReason: '', capabilities: { session: true, authorization: true, cancel: true, resume: true }, rejectsSystemProgram: false, yolo: { kind: 'client' } } } },
      { id: 'pi', name: 'Pi', command: 'pi', yoloAvailable: true, acp: { state: 'unverified', evidence: 'handshake', reason: 'handshake', remoteRefusal: 'Pi 远端不支持 ACP', entry: { executable: 'pi-acp', args: [], origin: 'bridge', environment: { set: [], bindInstallation: [], remove: [] }, versionRangeReason: '', capabilities: { session: true, authorization: true, cancel: true, resume: true }, rejectsSystemProgram: false, yolo: { kind: 'client' } } } },
    ];
    const facets = { state: 'available', reason: '' };
    const totals = { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: null, unpricedTokens: 0 };
    const agySession = {
      id: 'remote-native:history-host:antigravity:conv-1', toolId: 'antigravity', nativeId: 'conv-1', title: '远端 Antigravity 对话',
      cwd: '/srv/project/cliora', projectId: null, model: 'gemini', startedAt: 1, updatedAt: 20, messageCount: 2, usageCount: 0, favorite: false, partial: false, stale: false,
    };
    const piSession = {
      id: 'remote-native:history-host:pi:conv-2', toolId: 'pi', nativeId: 'conv-2', title: '远端 Pi 对话',
      cwd: '/srv/project/cliora', projectId: null, model: 'claude', startedAt: 1, updatedAt: 10, messageCount: 2, usageCount: 0, favorite: false, partial: false, stale: false,
    };
    Object.assign(window, {
      __remoteResume: calls,
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['antigravity', 'pi'], theme: 'light', remote_ssh_enabled: true }, tools };
          if (command === 'list_cli_adapters') return { registered: tools.map(tool => ({ ...tool, interfaceFormats: [], launchForm: 'terminal', nativeConfig: facets, launch: facets, resume: facets, resources: facets, history: facets })), managedIds: ['antigravity', 'pi'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_native_history_snapshot') return { sessions: [agySession, piSession], sourceFailures: [], availableSources: ['antigravity', 'pi'] };
          if (command === 'get_remote_native_history') {
            const session = args.id === agySession.id ? agySession : piSession;
            return { session, messages: [{ id: 'message', role: 'user', text: '远端对话正文', timestamp: 20 }], usage: [], children: [], totals, resumeReason: null };
          }
          if (command === 'copy_remote_history_resume_command') return `& 'ssh' '-tt' 'fixture@203.0.113.24' "agy --resume 'conv-1'"`;
          if (command === 'resume_remote_history_session') {
            const interaction = args.interaction ?? 'terminal';
            return {
              toolId: args.id === agySession.id ? 'antigravity' : 'pi',
              projectId: 'remote:project',
              mode: args.mode,
              terminal: 'workbench',
              interaction,
              status: interaction === 'acp' ? 'acp_started' : 'session_started',
              sessionId: interaction === 'acp' ? 'remote-acp-1' : 'remote-pty-1',
              warnings: [],
            };
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'yolo', projectMode: 'yolo', interaction: 'acp', interactionError: null };
          if (command === 'get_tray_status') return { available: false, error: null };
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  const reader = page.getByRole('region', { name: '记录内容' });
  await expect(reader.getByRole('heading', { name: '远端 Antigravity 对话' })).toBeVisible();
  const primaryBtn = reader.getByRole('button', { name: '以 ACP 对话继续 · YOLO', exact: true });
  await expect(primaryBtn).toBeVisible();
  expect(await primaryBtn.getAttribute('data-resume-interaction')).toBe('acp');
  await primaryBtn.click();
  expect(await page.evaluate(() => window.__remoteResume.filter(call => call.command === 'resume_remote_history_session').map(call => [call.args.targetId, call.args.id, call.args.mode, call.args.interaction])))
    .toEqual([['history-host', 'remote-native:history-host:antigravity:conv-1', 'yolo', 'acp']]);

  // Explicit terminal fallback inside 会话选项 still launches a terminal session.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await reader.getByText('会话选项', { exact: true }).click();
  await reader.getByRole('button', { name: '改用终端继续', exact: true }).click();
  expect(await page.evaluate(() => window.__remoteResume.filter(call => call.command === 'resume_remote_history_session').map(call => [call.args.id, call.args.interaction])))
    .toEqual([
      ['remote-native:history-host:antigravity:conv-1', 'acp'],
      ['remote-native:history-host:antigravity:conv-1', 'terminal'],
    ]);

  // An adapter with remoteRefusal (e.g. Pi) falls back to terminal resume on remote hosts.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.locator('[data-session-id="remote-native:history-host:pi:conv-2"]').click();
  await expect(reader.getByRole('heading', { name: '远端 Pi 对话' })).toBeVisible();
  const piBtn = reader.getByRole('button', { name: '在工作台继续 · YOLO', exact: true });
  await expect(piBtn).toBeVisible();
  expect(await piBtn.getAttribute('data-resume-interaction')).toBe('terminal');
});

declare global { interface Window { __remoteResume: { command: string; args: Record<string, unknown> }[] } }

test('SWR returns expired same-host snapshots immediately, revalidates in background, and isolates host changes', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (code) => {
    const { RemoteOperations } = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`);
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const calls: Array<{ command: string; targetId: string; refresh?: boolean }> = [];
      let releaseRevalidate!: (value: string) => void;
      let rejectRevalidate!: (error: unknown) => void;
      let mode: 'initial' | 'hold' | 'fail' = 'initial';
      const operations = new RemoteOperations(async (command: string, args: Record<string, unknown>) => {
        const op = (args.operation ?? {}) as { targetId?: string; refresh?: boolean };
        calls.push({ command, targetId: String(op.targetId ?? ''), refresh: op.refresh });
        if (op.targetId === 'host-b:rev1') return 'host-b-v1';
        if (mode === 'initial') return 'host-a-v1';
        if (mode === 'hold') return await new Promise<string>(resolve => { releaseRevalidate = resolve; });
        return await new Promise<string>((_, reject) => { rejectRevalidate = reject; });
      });

      const first = await operations.start('list', { scope: 'global' }, 'host-a:rev1', 'read', { shareKey: 'swr-test', swr: true }).promise;
      offset += 31_000;
      mode = 'hold';
      const revalidated: string[] = [];
      const statuses: Array<{ stale: boolean; revalidating: boolean }> = [];
      const second = await operations.start('list', { scope: 'global' }, 'host-a:rev1', 'read', {
        shareKey: 'swr-test',
        swr: true,
        onFreshness: (status: { stale: boolean; revalidating: boolean }) => statuses.push({ stale: status.stale, revalidating: status.revalidating }),
        onRevalidated: (value: string) => revalidated.push(value),
      }).promise;
      const hostB = await operations.start('list', { scope: 'global' }, 'host-b:rev1', 'read', { shareKey: 'swr-test', swr: true }).promise;
      releaseRevalidate('host-a-v2');
      await new Promise(resolve => setTimeout(resolve, 0));

      offset += 31_000;
      mode = 'fail';
      const errors: string[] = [];
      const third = await operations.start('list', { scope: 'global' }, 'host-a:rev1', 'read', {
        shareKey: 'swr-test',
        swr: true,
        onFreshness: (status: { stale: boolean; revalidating: boolean }) => statuses.push({ stale: status.stale, revalidating: status.revalidating }),
        onRevalidateError: (error: { message?: string }) => errors.push(String(error?.message ?? error)),
      }).promise;
      rejectRevalidate({ message: 'bg revalidate failed' });
      await new Promise(resolve => setTimeout(resolve, 0));
      return { first, second, hostB, revalidated, third, errors, statuses, calls };
    } finally {
      Date.now = realNow;
    }
  }, javascript);

  expect(result.first).toBe('host-a-v1');
  expect(result.second).toBe('host-a-v1');
  expect(result.hostB).toBe('host-b-v1');
  expect(result.revalidated).toEqual(['host-a-v2']);
  expect(result.third).toBe('host-a-v2');
  expect(result.errors).toEqual(['bg revalidate failed']);
  expect(result.statuses.some(item => item.revalidating)).toBe(true);
  expect(result.statuses.at(-1)).toEqual({ stale: true, revalidating: false });
  expect(result.calls.filter(call => call.targetId === 'host-a:rev1' && call.refresh)).toHaveLength(2);
});
