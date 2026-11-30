import { expect, test } from './sharedPage';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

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
