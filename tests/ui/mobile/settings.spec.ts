import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, openPairedPwa, test } from './fixtures';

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
    await page.getByTestId('home-settings-btn').click();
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
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-notif-completed').click();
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

  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();

  // Switch language -> locale syncs to 'en'
  await page.getByTestId('settings-lang-en').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.locale))
    .toBe('en');
  await page.getByTestId('settings-lang-zh').click();

  // Expand host -> Diagnostics panel shows routeAttempts, lastResponseAt, retryAt
  await page.getByTestId('settings-host-host-studio').locator('button').first().click();
  await page.getByTestId('settings-diag-btn-host-studio').click();
  await expect(page.getByTestId('host-diagnostics-panel')).toBeVisible();
  await expect(page.getByTestId('diag-attempt-lan')).toContainText('connection refused');
  await expect(page.getByTestId('diag-attempt-relay')).toContainText('wss://relay.local/ws');

  // Web Push relay disabled explanation visible BEFORE applying LAN route (not silently hidden)
  await expect(page.getByTestId('settings-webpush-section')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toContainText('--enable-web-push');

  // Native LAN mDNS scan & 1-tap route update
  await page.getByTestId('settings-scan-lan-btn').click();
  await expect(page.getByTestId('lan-discovered-list')).toContainText('192.168.1.88');
  await page.getByTestId('apply-lan-route-host-studio').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('局域网地址');

  // External notify channel status & test trigger
  await expect(page.getByTestId('notify-channel-ch-ntfy')).toContainText('Ops Ntfy');
  await page.getByTestId('notify-channel-test-ch-ntfy').click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'notify_channel_test' && c.params.channel_id === 'ch-ntfy'),
      ),
    )
    .toBe(true);

  // Non-persistent storage hint visible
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
  await page.getByTestId('home-settings-btn').click();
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
  await page.getByTestId('home-settings-btn').click();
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
  await openPairedPwa(page);
  await page.getByTestId('home-settings-btn').click();

  // Export encrypted profile backup with passphrase
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-export-btn').click();
  const exported = await page.getByTestId('backup-export-output').inputValue();
  expect(exported).toContain('cliora-mobile-backup-v1');
  expect(exported).not.toContain('Studio-Linux'); // ciphertext only, zero plaintext host info

  // Wipe localStorage and reload (device is now unpaired)
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();

  // Open settings -> try wrong passphrase -> rejected cleanly
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('backup-import-input').fill(exported);
  await page.getByTestId('backup-passphrase-input').fill('WrongPass#9999');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('backup-error')).toBeVisible();

  // Enter correct passphrase -> restores paired host Studio-Linux
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('settings-screen')).toContainText('Studio-Linux');
});
