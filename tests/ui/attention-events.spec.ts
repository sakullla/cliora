import { expect, test } from './sharedPage';

/**
 * The workbench pushes one display-only snapshot to the native attention hub and
 * reacts to the hub's open/show/stale events. The tray and OS notifications are
 * native; these tests cover the contract at the IPC boundary.
 */
async function setup(page: import('@playwright/test').Page, notifications?: Record<string, unknown>) {
  await page.addInitScript((notifications) => {
    const sessions = [
      { id: 's1', toolId: 'codex', projectId: null, directory: 'C:/home', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
      { id: 's2', toolId: 'codex', projectId: null, directory: 'C:/home', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 30_000 },
    ];
    const callbacks = new Map<number, (event: unknown) => void>();
    const handlers = new Map<string, number[]>();
    let callbackId = 0;
    const calls: Array<{ command: string; args: Record<string, any> }> = [];
    Object.assign(window, {
      isTauri: true,
      __attentionTest: {
        calls,
        emit: (event: string, payload: unknown) => (handlers.get(event) ?? []).forEach((id) => callbacks.get(id)?.({ event, id: 1, payload })),
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++callbackId, callback); return callbackId; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'plugin:event|listen') { handlers.set(args.event, [...(handlers.get(args.event) ?? []), args.handler]); return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          if (command === 'sync_attention_snapshot' || command === 'notify_turn_completed') {
            calls.push({ command, args });
            return command === 'sync_attention_snapshot'
              ? { permission: 'granted', badge: 'number', shortcutRegistered: true, shortcutError: null, trayAvailable: true, lastError: null }
              : null;
          }
          if (command === 'get_bootstrap') {
            return {
              preferences: {
                schema_version: 1,
                managed_tools: ['codex'],
                theme: 'light',
                ...(notifications ? { notifications } : {}),
              },
              tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
            };
          }
          if (command === 'list_cli_adapters') {
            return {
              registered: [{
                id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false,
                projectModelOverride: false, launchForm: 'terminal',
                nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' },
                resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' },
                history: { state: 'available', reason: '' },
              }],
              managedIds: ['codex'],
              preservedUnknown: [],
            };
          }
          if (command === 'list_projects') return [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map(session => ({ ...session }));
          if (command === 'replay_workbench_session') return btoa('ready');
          if (command === 'workbench_git_context') return null;
          if (command === 'git_worktrees') return [];
          if (command === 'checkpoint_workbench_sessions') return null;
          if (['write_workbench_session', 'resize_workbench_session'].includes(command)) return null;
          return [];
        },
      },
    });
  }, notifications ?? null);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tablist', { name: '会话列表' }).getByRole('tab', { name: /Codex/ }).first()).toBeVisible();
}

test('the workbench sends display-only session state to the native attention hub', async ({ page }) => {
  await setup(page);
  await expect.poll(async () => page.evaluate(() => (window as any).__attentionTest.calls
    .filter((call: any) => call.command === 'sync_attention_snapshot')
    .reduce((count: number, call: any) => count + (call.args.snapshot?.sessions?.length ?? 0), 0))).toBeGreaterThan(0);
  const snapshot = await page.evaluate(() => {
    const calls = (window as any).__attentionTest.calls.filter((call: any) => call.command === 'sync_attention_snapshot');
    return calls[calls.length - 1].args.snapshot;
  });
  expect(snapshot.sessions.length).toBe(2);
  expect(snapshot.sessions[0]).toMatchObject({ sessionId: expect.any(String), running: true, reason: null });
  const keys = Object.keys(snapshot.sessions[0]).sort();
  expect(keys).toEqual(['place', 'reason', 'running', 'sessionId', 'sinceMs', 'targetId', 'title', 'toolId', 'toolName']);
  expect(keys.some((key) => /prompt|body|transcript|secret/i.test(key))).toBe(false);
  const completion = await page.evaluate(() => (window as any).__attentionTest.calls.some((call: any) => call.command === 'notify_turn_completed'));
  expect(completion).toBe(false);
});

test('opening a session from the attention hub selects it, and a stale click explains itself', async ({ page }) => {
  await setup(page);
  const rail = page.getByRole('tablist', { name: '会话列表' });
  const first = rail.getByRole('tab', { name: /Codex/ }).first();
  const second = rail.getByRole('tab', { name: /Codex/ }).nth(1);
  await first.click();
  await expect(first).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => (window as any).__attentionTest.emit('cliora:attention-open', { sessionId: 's2', targetId: null }));
  await expect(second).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => (window as any).__attentionTest.emit('cliora:attention-stale', { sessionId: 'missing' }));
  await expect(page.getByText('这个会话已结束或已关闭，没有可打开的对话。')).toBeVisible();
});
