import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, openPairedPwa, test } from './fixtures';

async function openSettings(page: Page, ...path: string[]) {
  await page.getByTestId('home-settings-btn').click();
  for (const id of path) await page.getByTestId(id).click();
}
const back = (page: Page) => page.getByTestId('settings-back-btn').click();
const mutedByHost = (page: Page) =>
  page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.mutedByHost);

/** A browser with push: a registration that remembers its subscription over reloads. */
async function installPush(page: Page, options: { subscribed: boolean; refuseToEnd?: boolean }) {
  await page.addInitScript(({ subscribed, refuseToEnd }) => {
    const win = window as any;
    if (sessionStorage.getItem('push') === null) sessionStorage.setItem('push', subscribed ? 'on' : 'off');
    win.Notification = { permission: 'granted', requestPermission: () => Promise.resolve('granted') };
    const subscription = {
      endpoint: 'https://push.example/1',
      getKey: () => new Uint8Array([1, 2, 3]).buffer,
      unsubscribe: async () => {
        if (refuseToEnd) return false;
        sessionStorage.setItem('push', 'off');
        return true;
      },
    };
    const registration = { pushManager: {
      getSubscription: async () => (sessionStorage.getItem('push') === 'on' ? subscription : null),
      subscribe: async () => { sessionStorage.setItem('push', 'on'); return subscription; },
    } };
    Object.defineProperty(navigator, 'serviceWorker', { value: {
      ready: Promise.resolve(registration), getRegistration: async () => registration,
      addEventListener() {}, removeEventListener() {},
    } });
  }, options);
}
const browserPush = (page: Page) => page.evaluate(() => sessionStorage.getItem('push'));
const pushStatus = (subscribed: boolean) => ({ kind: 'web_push_status', payload: {
  enabled: true, supported: true, vapid_public_key: 'BEl62iUY', subscribed, subscription_count: 1, relay_push_available: true,
} });
const methods = (page: Page) =>
  page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog().map((call: any) => call.method));

test('the first screen fits a phone, shows every current value, and Back leaves one level at a time', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page);
  await expect(page.getByTestId('settings-open-hosts')).toContainText('2/2 在线');
  await expect(page.getByTestId('settings-open-notifications')).toContainText(/已开启|系统未允许/);
  await expect(page.getByTestId('settings-open-appearance')).toContainText('跟随系统');
  await expect(page.getByTestId('settings-open-language')).toContainText('中文');
  await expect(page.getByTestId('settings-open-device')).toContainText('iPhone 16 Pro');
  await expect(page.getByTestId('settings-open-device')).toBeInViewport({ ratio: 1 });
  expect(await page.getByTestId('settings-screen').evaluate((screen) =>
    [...screen.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 1
      && /auto|scroll/.test(getComputedStyle(el).overflowY)).length)).toBe(0);

  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await expect(page.getByTestId('settings-host-page')).toBeVisible();
  await back(page);
  await expect(page.getByTestId('settings-host-host-studio')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('settings-open-hosts')).toBeVisible();
  await back(page);
  await expect(page.getByTestId('home-screen')).toBeVisible();

  await openSettings(page, 'settings-open-appearance', 'settings-theme-dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await back(page);
  await expect(page.getByTestId('settings-open-appearance')).toContainText('深色');
});

test('the phone switch silences every host, keeps the kinds chosen, and survives a restart', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications', 'settings-notif-completed');
  await expect.poll(() => mutedByHost(page)).toEqual({ 'host-studio': ['completed'], 'host-macmini': [] });
  await expect(page.getByTestId('settings-notif-disconnected')).toHaveCount(0);

  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(device).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('settings-notif-completed')).toHaveCount(0);
  const everything = expect.arrayContaining(['approval', 'answer', 'completed', 'failure', 'quota', 'secret_desktop_only', 'info']);
  const silent = { 'host-studio': everything, 'host-macmini': everything };
  await expect.poll(() => mutedByHost(page)).toEqual(silent);

  await page.reload();
  await expect.poll(() => mutedByHost(page)).toEqual(silent);
  await openSettings(page);
  await expect(page.getByTestId('settings-open-notifications')).toContainText('已关闭');
  await page.getByTestId('settings-open-notifications').click();
  await device.click();
  await expect(page.getByTestId('settings-notif-completed')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('settings-notif-approval')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => mutedByHost(page)).toEqual({ 'host-studio': ['completed'], 'host-macmini': [] });
});

test('a silenced web companion shows neither its own notice nor a browser notification', async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as any;
    win.shown = [];
    win.Notification = class {
      static permission = 'granted';
      static requestPermission = () => Promise.resolve('granted');
      constructor(title: string) { win.shown.push(title); }
    };
  });
  const { desktop } = await openPairedPwa(page);
  const notify = (id: string) => desktop.emitRemote({ event: 'attention_updated', data: {
    items: [{ item_id: id, session_id: 'acp-main', session_kind: 'acp', kind: 'approval', title: 'x', created_at: 1 }],
    secret_notices: [],
  } });
  const shown = () => page.evaluate(() => (window as any).shown.length);
  const toast = page.getByTestId('mobile-toast');

  await openSettings(page, 'settings-open-notifications');
  await notify('one');
  await expect.poll(shown).toBe(1);
  await expect(toast).toBeVisible();
  await expect(toast).toHaveCount(0);

  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(device).toBeEnabled();
  await notify('two');
  // Deliberate window in which nothing may appear.
  await page.waitForTimeout(400);
  expect(await shown()).toBe(1);
  await expect(toast).toHaveCount(0);

  await device.click();
  await expect(device).toBeEnabled();
  await notify('three');
  await expect.poll(shown).toBe(2);
});

test('the phone switch ends browser push and brings it back for the host in use', async ({ page }) => {
  await installPush(page, { subscribed: true });
  await installBridge(page, { pendingMode: 'none', rpcResults: {
    web_push_status: pushStatus(true), web_push_subscribe: pushStatus(true), web_push_unsubscribe: pushStatus(false),
  } });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications');
  const push = page.getByTestId('settings-webpush-toggle-btn');
  await expect(push).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('settings-webpush-section')).toContainText('不区分上面的类型');

  await page.getByTestId('settings-notif-device').click();
  await expect.poll(() => browserPush(page)).toBe('off');
  await expect(push).toHaveCount(0);
  await expect.poll(() => methods(page)).toContain('web_push_unsubscribe');
  expect(await methods(page)).not.toContain('web_push_subscribe');

  await page.getByTestId('settings-notif-device').click();
  await expect.poll(() => browserPush(page)).toBe('on');
  await expect(push).toHaveAttribute('aria-checked', 'true');
  expect(await methods(page)).toContain('web_push_subscribe');

  // Turned off by hand, it stays off when the phone is silenced and may speak again.
  await push.click();
  await expect.poll(() => browserPush(page)).toBe('off');
  await page.getByTestId('settings-notif-device').click();
  await expect(push).toHaveCount(0);
  await page.getByTestId('settings-notif-device').click();
  await expect(push).toHaveAttribute('aria-checked', 'false');
  expect(await browserPush(page)).toBe('off');
});

test('an offline host does not keep the phone from being silenced', async ({ page }) => {
  await installPush(page, { subscribed: true });
  await installBridge(page, { pendingMode: 'none', initialOffline: true });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications');
  const device = page.getByTestId('settings-notif-device');
  await expect(page.getByTestId('webpush-reason-offline')).toBeVisible();
  await device.click();
  await expect(device).toBeEnabled();
  await expect(device).toHaveAttribute('aria-checked', 'false');
  expect(await browserPush(page)).toBe('off');
  await expect(page.getByTestId('mobile-toast')).toHaveCount(0);
  await device.click();
  await expect(page.getByTestId('webpush-reason-offline')).toContainText('自动恢复');
});

test('the phone switch goes back on when the browser refuses to end push', async ({ page }) => {
  await installPush(page, { subscribed: true, refuseToEnd: true });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications');
  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(page.getByTestId('mobile-toast')).toContainText('没能更改通知');
  await expect(device).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => mutedByHost(page)).toEqual({ 'host-studio': [], 'host-macmini': [] });
});

test('"Connect to this host" disconnects, stays off after a restart, and reconnects', async ({ page }) => {
  const { hostId } = await openPairedPwa(page);
  await openSettings(page, 'settings-open-hosts', `settings-host-${hostId}`);
  const toggle = page.getByTestId('settings-host-enabled');
  await expect(page.getByTestId('settings-host-state')).toContainText('已连接');
  await toggle.click();
  await expect(page.getByTestId('settings-host-state')).toContainText('已停用');
  await expect(page.getByTestId('settings-host-retry')).toHaveCount(0);

  await page.reload();
  await openSettings(page, 'settings-open-hosts', `settings-host-${hostId}`);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('settings-host-state')).toContainText('已停用');
  await toggle.click();
  await expect(page.getByTestId('settings-host-state')).toContainText('已连接');
});

test('a host page edits addresses, explains being offline, and asks before removing', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', initialOffline: true });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-hosts', 'settings-host-host-studio');
  await expect(page.getByTestId('settings-host-state')).toContainText('离线');

  await page.getByTestId('settings-host-routes').click();
  const fields = page.getByTestId('settings-routes-sheet').getByLabel('WebSocket 地址');
  await expect(fields).toHaveCount(2);
  await fields.first().fill('http://192.168.1.9');
  await page.getByTestId('settings-routes-save').click();
  await expect(page.getByRole('alert')).toContainText('ws://');
  await fields.first().fill('ws://192.168.1.9:37219/ws');
  await page.getByTestId('settings-routes-save').click();
  await expect(page.getByTestId('settings-routes-sheet')).toHaveCount(0);
  await page.getByTestId('settings-host-routes').click();
  await expect(fields.first()).toHaveValue('ws://192.168.1.9:37219/ws');
  await closeSheet(page, 'settings-routes-sheet');

  await page.getByTestId('settings-host-retry').click();
  await expect(page.getByTestId('settings-host-state')).toContainText('已连接');

  await page.getByTestId('settings-host-remove').click();
  await expect(page.getByTestId('settings-remove-sheet')).toContainText('重新配对');
  await closeSheet(page, 'settings-remove-sheet');
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-host-page')).toHaveCount(0);
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
  await expect(page.getByTestId('settings-host-host-macmini')).toBeVisible();
});

for (const runtime of ['native', 'PWA']) {
  test(`${runtime} asks for OS notification permission only on tap`, async ({ page }) => {
    await installBridge(page);
    await page.addInitScript((native) => {
      const win = window as any;
      win.permissionRequests = 0;
      const grant = () => {
        win.permissionRequests++;
        return Promise.resolve('granted');
      };
      if (native) {
        win.__TAURI_INTERNALS__ = { invoke(cmd: string) {
          if (cmd === 'plugin:notification|is_permission_granted') return Promise.resolve(null);
          if (cmd === 'plugin:notification|request_permission') return grant();
          throw new Error(cmd);
        } };
      } else {
        win.Notification = { permission: 'default', requestPermission: grant };
      }
    }, runtime === 'native');
    await page.goto(baseUrl);
    await openSettings(page, 'settings-open-notifications');
    const button = page.getByTestId('settings-notification-permission');
    await expect(button).toBeVisible();
    expect(await page.evaluate(() => (window as any).permissionRequests)).toBe(0);
    await button.click();
    await expect(button).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).permissionRequests)).toBe(1);
  });
}

test('notification settings reach the native dispatcher per host and survive a restart', async ({ page }) => {
  await installBridge(page);
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications', 'settings-notif-completed');
  const muted = () => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.mutedByHost);
  const expected = { 'host-studio': ['completed'], 'host-macmini': [] };
  await expect.poll(muted).toEqual(expected);
  await page.reload();
  await expect.poll(muted).toEqual(expected);
});

test('R8: Settings WebPush reasons, external notify test, route diagnostics, LAN discovery, locale sync & app badge', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'permissions',
    lanDiscovery: true,
    storageStatus: { persistent: false, backend: 'local_storage', hostCount: 2 },
    diagnostics: {
      activeTransport: 'relay',
      lastResponseAt: 1765600123,
      retryAt: 1765600180,
      routeAttempts: [
        { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', outcome: 'failed', detail: 'connection refused' },
        { kind: 'relay', url: 'wss://relay.local/ws', outcome: 'connected', detail: 'ok' },
      ],
    },
    webPushStatus: {
      enabled: true,
      supported: true,
      vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      subscribed: false,
      subscription_count: 0,
      relay_push_available: false,
    },
    notifyChannels: {
      always_external: false,
      channels: [
        {
          id: 'ch-ntfy',
          name: 'Ops Ntfy',
          kind: 'ntfy',
          enabled: true,
          redacted_target: 'https://ntfy.sh/cliora-***',
          last_status: 'ok',
        },
      ],
    },
  });
  await page.addInitScript(() => {
    const win = window as any;
    win.__BADGE_LOG__ = [];
    win.Notification = { permission: 'default', requestPermission: () => Promise.resolve('granted') };
    (navigator as any).setAppBadge = (n: number) => {
      win.__BADGE_LOG__.push(n);
      return Promise.resolve();
    };
    (navigator as any).clearAppBadge = () => {
      win.__BADGE_LOG__.push(0);
      return Promise.resolve();
    };
  });
  await page.goto(baseUrl);

  // App badge updated for pending approvals and locale synced to LocalNotificationContext
  await expect
    .poll(() => page.evaluate(() => (window as any).__BADGE_LOG__.at(-1)))
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.locale))
    .toBe('zh');

  await openSettings(page, 'settings-open-language');

  // Switch language -> locale syncs to 'en'
  await page.getByTestId('settings-lang-en').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.locale))
    .toBe('en');
  await page.getByTestId('settings-lang-zh').click();
  await back(page);

  // Host page -> diagnostics show routeAttempts, lastResponseAt, retryAt
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-diagnostics').click();
  await expect(page.getByTestId('host-diagnostics-panel')).toBeVisible();
  await expect(page.getByTestId('diag-attempt-lan')).toContainText('connection refused');
  await expect(page.getByTestId('diag-attempt-relay')).toContainText('wss://relay.local/ws');
  await expect(page.getByTestId('diag-last-response')).toContainText(':');
  await expect(page.getByTestId('diag-retry-at')).toContainText(':');
  await closeSheet(page, 'host-diagnostics-panel');
  await back(page);
  await back(page);

  // Web Push relay disabled explanation visible BEFORE applying LAN route (not silently hidden)
  await page.getByTestId('settings-open-notifications').click();
  await expect(page.getByTestId('settings-webpush-section')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toContainText('--enable-web-push');

  // External notify channel status & test trigger
  await expect(page.getByTestId('notify-channel-ch-ntfy')).toContainText('Ops Ntfy');
  await page.getByTestId('notify-channel-ch-ntfy').click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'notify_channel_test' && c.params.channel_id === 'ch-ntfy'),
      ),
    )
    .toBe(true);
  await assertNoHorizontalOverflow(page, 'settings-notifications-390');
  await back(page);

  // Native LAN mDNS scan & 1-tap route update
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-scan-lan-btn').click();
  await expect(page.getByTestId('lan-discovered-list')).toContainText('192.168.1.88');
  await page.getByTestId('apply-lan-route-host-studio').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('局域网地址');
  await back(page);

  // Non-persistent storage hint visible
  await expect(page.getByTestId('settings-open-device')).toContainText('建议备份');
  await page.getByTestId('settings-open-device').click();
  await expect(page.getByTestId('storage-non-persistent-hint')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'settings-390');
});

test('R8: Settings shows iOS non-standalone Web Push guidance explicitly', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Mobile Safari' });
    Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
    delete (window as any).PushManager;
  });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications');
  await expect(page.getByTestId('webpush-reason-ios')).toContainText('添加到主屏幕');
});

test('R8: Settings distinguishes desktop Web Push disabled on LAN from relay --enable-web-push without loading flash', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    diagnostics: {
      activeTransport: 'lan',
    },
    webPushStatus: {
      enabled: false,
      supported: true,
      vapid_public_key: null,
      subscribed: false,
      subscription_count: 0,
      relay_push_available: false,
    },
    webPushStatusDelayMs: 350,
  });
  await page.addInitScript(() => {
    (window as any).Notification = {
      permission: 'default',
      requestPermission: () => Promise.resolve('granted'),
    };
  });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-notifications');
  await expect(page.getByTestId('settings-webpush-section')).toBeVisible();

  // While web_push_status is still in-flight, loading indicator is shown and host-disabled does NOT flash
  await expect(page.getByTestId('webpush-status-loading')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-host-disabled')).toHaveCount(0);
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toHaveCount(0);

  // Once resolved with enabled=false & supported=true on LAN, shows desktop host-disabled banner (NOT relay --enable-web-push)
  await expect(page.getByTestId('webpush-reason-host-disabled')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-host-disabled')).toContainText('桌面端尚未启用 Web Push');
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toHaveCount(0);
  await expect(page.getByTestId('settings-webpush-toggle-btn')).toHaveCount(0);
});

test('R8: real PBKDF2+ChaCha20 encrypted profile backup exports, rejects wrong passphrase, and restores after storage wipe', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await openPairedPwa(page);
  await openSettings(page, 'settings-open-device', 'settings-backup-export');

  // Export encrypted profile backup with passphrase
  await page.getByTestId('backup-passphrase-input').fill('short');
  await page.getByTestId('backup-export-btn').click();
  await expect(page.getByTestId('backup-error')).toContainText('8');
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-export-btn').click();
  await expect(page.getByTestId('backup-export-done')).toContainText('1');
  await page.getByTestId('backup-copy-btn').click();
  const exported: string = await page.evaluate(() => (window as any).copied);
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-download-btn').click()]);
  expect(fs.readFileSync((await file.path())!, 'utf8')).toBe(exported);
  expect(exported).toContain('cliora-mobile-backup-v1');
  expect(exported).not.toContain('Studio-Linux'); // ciphertext only, zero plaintext host info

  // Wipe localStorage and reload (device is now unpaired)
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();

  // Open settings -> try wrong passphrase -> rejected cleanly
  await openSettings(page, 'settings-open-device');
  await expect(page.getByTestId('settings-screen')).not.toContainText(/PBKDF2|ChaCha20/);
  await page.getByTestId('settings-backup-restore').click();
  await page.getByTestId('backup-import-input').fill(exported);
  await page.getByTestId('backup-passphrase-input').fill('WrongPass#9999');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('backup-error')).toBeVisible();

  // Enter correct passphrase -> restores paired host Studio-Linux
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('backup-restore-sheet')).toHaveCount(0);
  await back(page);
  await page.getByTestId('settings-open-hosts').click();
  await expect(page.getByTestId('settings-screen')).toContainText('Studio-Linux');
});
