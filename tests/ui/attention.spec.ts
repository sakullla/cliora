import { expect, test } from './sharedPage';

/**
 * The workbench pushes one display-only snapshot to the native attention hub and
 * reacts to the hub's open/show/stale events. Notification settings write through
 * the shared preferences command and explain platform limits.
 */
async function setupEvents(page: import('@playwright/test').Page, notifications?: Record<string, unknown>) {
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
  await setupEvents(page);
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
  await setupEvents(page);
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

async function setupSettings(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const calls: Array<{ command: string; args: Record<string, any> }> = [];
    const status = {
      permission: 'granted',
      badge: 'number',
      shortcutRegistered: true,
      shortcutError: null,
      trayAvailable: true,
      lastError: null,
    };
    Object.assign(window, {
      isTauri: true,
      __noticeTest: { calls },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') {
            return {
              preferences: {
                schema_version: 1,
                managed_tools: ['codex'],
                theme: 'light',
                notifications: {
                  enabled: true, needsYou: true, failure: true, completed: false, sound: true,
                  dndEnabled: false, dndStart: '22:00', dndEnd: '08:00', shortcutEnabled: true, shortcut: 'CmdOrCtrl+Shift+U',
                },
              },
              tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
            };
          }
          if (command === 'notification_status') return status;
          if (command === 'request_notification_permission') return 'granted';
          if (command === 'set_notification_settings') {
            calls.push({ command, args });
            return {
              preferences: {
                schema_version: 1,
                managed_tools: ['codex'],
                theme: 'light',
                notifications: args.settings,
              },
              tools: [],
            };
          }
          if (command === 'list_cli_adapters') return { registered: [], managedIds: [], preservedUnknown: [] };
          if (command === 'plugin:event|listen') return args.handler;
          if (command === 'plugin:event|unlisten') return null;
          if (command === 'plugin:app|version') return '0.4.242';
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], presets: [], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: true, error: null };
          return [];
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const section = page.locator('#settings-notifications');
  await expect(section.getByRole('heading', { name: '通知与角标' })).toBeVisible();
  return section;
}

async function lastSettings(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const calls = (window as any).__noticeTest.calls.filter((call: any) => call.command === 'set_notification_settings');
    return calls.length ? calls[calls.length - 1].args.settings : null;
  });
}

test('notification switches persist through the shared preferences command and show platform state', async ({ page }) => {
  const section = await setupSettings(page);
  await expect(section.getByText('系统通知：系统允许发送通知。')).toBeVisible();
  await expect(section.getByText('角标：托盘/Dock 显示数字角标。')).toBeVisible();
  await section.scrollIntoViewIfNeeded();

  await section.getByRole('switch', { name: '开启系统通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.enabled).toBe(false);
  await expect(section.getByRole('switch', { name: '需要你处理时通知' })).toBeDisabled();

  await section.getByRole('switch', { name: '开启系统通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.enabled).toBe(true);
  await section.getByRole('switch', { name: '一轮完成时通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.completed).toBe(true);
});

test('quiet hours validate the time window before saving', async ({ page }) => {
  const section = await setupSettings(page);
  await section.getByRole('switch', { name: '免打扰时段' }).click();
  await expect.poll(async () => (await lastSettings(page))?.dndEnabled).toBe(true);
  const start = section.getByLabel('免打扰开始时间');
  const end = section.getByLabel('免打扰结束时间');
  await start.fill('23:30');
  await start.blur();
  await expect.poll(async () => (await lastSettings(page))?.dndStart).toBe('23:30');
  await end.fill('07:15');
  await end.blur();
  await expect.poll(async () => (await lastSettings(page))?.dndEnd).toBe('07:15');
});

test('an empty global shortcut is rejected locally instead of being saved', async ({ page }) => {
  const section = await setupSettings(page);
  const before = await page.evaluate(() => (window as any).__noticeTest.calls.filter((call: any) => call.command === 'set_notification_settings').length);
  const input = section.getByLabel('快捷键', { exact: true });
  await input.fill('');
  await input.blur();
  await expect(section.getByRole('alert')).toHaveText('快捷键不能为空；不需要时可以关闭。');
  const after = await page.evaluate(() => (window as any).__noticeTest.calls.filter((call: any) => call.command === 'set_notification_settings').length);
  expect(after).toBe(before);
});

test('settings search finds the notification section by its Chinese keywords', async ({ page }) => {
  await setupSettings(page);
  await page.getByLabel('搜索设置').fill('免打扰');
  const results = page.getByRole('region', { name: '设置搜索结果' });
  const entry = results.getByRole('button', { name: /通知与角标/ });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page.locator('#settings-notifications').getByRole('heading', { name: '通知与角标' })).toBeVisible();
});
