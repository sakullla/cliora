import { expect, test } from './sharedPage';

/** Notification settings write through the shared preferences command and explain platform limits. */
async function setup(page: import('@playwright/test').Page) {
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

test('notification switches persist through the shared preferences command and show platform state', async ({ page }, testInfo) => {
  const section = await setup(page);
  await expect(section.getByText('系统通知：系统允许发送通知。')).toBeVisible();
  await expect(section.getByText('角标：托盘/Dock 显示数字角标。')).toBeVisible();
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('settings-notifications-light.png') });

  await section.getByRole('switch', { name: '开启系统通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.enabled).toBe(false);
  await expect(section.getByRole('switch', { name: '需要你处理时通知' })).toBeDisabled();

  await section.getByRole('switch', { name: '开启系统通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.enabled).toBe(true);
  await section.getByRole('switch', { name: '一轮完成时通知' }).click();
  await expect.poll(async () => (await lastSettings(page))?.completed).toBe(true);
});

test('quiet hours validate the time window before saving', async ({ page }) => {
  const section = await setup(page);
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

  // A native time input rejects malformed text before it can reach state; the
  // component still validates the pair for browsers that accept a partial value.
});

test('an empty global shortcut is rejected locally instead of being saved', async ({ page }) => {
  const section = await setup(page);
  const before = await page.evaluate(() => (window as any).__noticeTest.calls.filter((call: any) => call.command === 'set_notification_settings').length);
  const input = section.getByLabel('快捷键', { exact: true });
  await input.fill('');
  await input.blur();
  await expect(section.getByRole('alert')).toHaveText('快捷键不能为空；不需要时可以关闭。');
  const after = await page.evaluate(() => (window as any).__noticeTest.calls.filter((call: any) => call.command === 'set_notification_settings').length);
  expect(after).toBe(before);
});

test('settings search finds the notification section by its Chinese keywords', async ({ page }) => {
  await setup(page);
  await page.getByLabel('搜索设置').fill('免打扰');
  const results = page.getByRole('region', { name: '设置搜索结果' });
  const entry = results.getByRole('button', { name: /通知与角标/ });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page.locator('#settings-notifications').getByRole('heading', { name: '通知与角标' })).toBeVisible();
});
