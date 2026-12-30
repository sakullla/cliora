import fs from 'node:fs';
import { WebIdentityKeyPair } from '../../../mobile-app/src/lib/webEngine/crypto';
import { inspectPairingTicket, issuePairingTicket } from '../../../mobile-app/src/lib/webEngine/pairing';
import { encodeRelayFrame } from '../../../mobile-app/src/lib/webEngine/relay';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, openPairedPwa, PAIRING_QR, registerDesktop, test } from './fixtures';

test('reopening a paired standalone PWA reconnects without the launch fragment or a new ticket', async ({ page }) => {
  const { desktop } = await openPairedPwa(page);
  const conversation = page.getByTestId('conversation-row-acp-main');
  await expect(conversation).toBeVisible();
  const summaryCount = () => desktop.getRpcLog().filter((entry: any) => entry.method === 'workbench_summary').length;
  const previous = summaryCount();
  await page.reload();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(conversation).toBeVisible();
  await expect(page.getByTestId('pairing-sheet')).toHaveCount(0);
  await expect.poll(summaryCount).toBeGreaterThan(previous);
});

test('PWA can cold-start offline and decode a photo after a single online visit', async ({ page, context }) => {
  await page.clock.setFixedTime(1700000010000);
  await page.goto(baseUrl);
  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await page.reload();
  await page.getByTestId('home-pair-desktop-btn').click({ timeout: 5000 });
  await page.getByTestId('pair-image-input').setInputFiles(PAIRING_QR);
  await expect(page.getByTestId('pair-preview-card')).toContainText('QR Fixture');
  const cached = await page.evaluate(async () => {
    const keys = await caches.keys();
    return Promise.all(keys.map(async (key) => (await (await caches.open(key)).keys()).map((r) => r.url)));
  });
  expect(cached.flat().every((url) => !/[?#]|\/api\/|\/ws\b|\/healthz/.test(url))).toBe(true);
});

test('iPhone Chrome guides installation and keeps the guide in Settings after dismissal', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone CriOS/130 Mobile Safari' });
  });
  await page.goto(baseUrl);
  const install = page.getByTestId('pwa-install');
  await expect(install).toContainText('Chrome 地址栏');
  await install.click();
  const guide = page.getByTestId('install-guide');
  await expect(guide).toContainText('添加到主屏幕');
  await expect(guide).toContainText('分开保存配对');
  await assertNoHorizontalOverflow(page, 'installation guide');
  await closeSheet(page, 'install-guide');
  await page.getByRole('button', { name: '隐藏首页安装提示' }).click();
  await expect(install).toHaveCount(0);
  await page.getByTestId('home-settings-btn').click();
  await expect(install).toBeVisible();
});

test('Android preserves a single-use installation request across navigation and hides it after install', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android Chrome/130 Mobile' });
  });
  await page.goto(baseUrl);
  const install = page.getByTestId('pwa-install');
  await expect(install).toContainText('Chrome 右上角');
  await page.evaluate(() => {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: () => { document.title = 'install requested'; },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });
    window.dispatchEvent(event);
  });
  await page.getByTestId('home-settings-btn').click();
  await expect(install).toContainText('轻点安装');
  await install.click();
  await expect(page).toHaveTitle('install requested');
  await expect(install).toContainText('Chrome 右上角');
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  await expect(install).toHaveCount(0);
});

for (const runtime of ['iOS Home Screen', 'native WebView'] as const) {
  test(`${runtime} without BarcodeDetector scans the same desktop ticket from camera and photos`, async ({ page }) => {
    const qr = fs.readFileSync(PAIRING_QR);
    const native = runtime === 'native WebView';
    if (native) await installBridge(page, { paired: false, nativeScannerUnavailable: true });
    await page.clock.setFixedTime(1700000010000);
    await page.addInitScript((data) => {
      Object.defineProperty(navigator, 'userAgent', { value: 'iPhone Mobile Safari' });
      Object.defineProperty(navigator, 'standalone', { value: true });
      Object.defineProperty(window, 'BarcodeDetector', { value: undefined });
      Object.defineProperty(navigator, 'mediaDevices', { value: {
        async getUserMedia() {
          const img = new Image();
          img.src = 'data:image/png;base64,' + data;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.width;
          canvas.height = img.height;
          const context = canvas.getContext('2d')!;
          const stream = canvas.captureStream(10);
          (window as any).__testCamera = stream;
          const draw = () => {
            if (!stream.active) return;
            context.drawImage(img, 0, 0);
            requestAnimationFrame(draw);
          };
          draw();
          return stream;
        },
      } });
    }, qr.toString('base64'));
    await page.goto(baseUrl);
    if (!native) await expect(page.getByText(/主屏幕应用单独保存/)).toBeVisible();
    await expect(page.getByTestId('pwa-install')).toHaveCount(0);
    await page.getByTestId('home-pair-desktop-btn').click();
    await page.getByTestId('pair-scan-btn').click();
    const preview = page.getByTestId('pair-preview-card');
    const name = native ? 'Workstation-New' : 'QR Fixture';
    await expect(preview).toContainText(name);
    await expect(page.getByTestId('pair-uri-input')).toHaveCount(0);
    await expect(preview).not.toContainText(/cliora-pair:\/\/v2\/|#pair=/);
    const fingerprint = await preview.locator('code').innerText();
    expect(fingerprint).toBeTruthy();
    expect(await page.evaluate(() => (window as any).__testCamera.active)).toBe(false);
    await page.getByTestId('pair-replace').click();
    await expect(page.getByTestId('pair-uri-input')).toHaveValue('');
    await expect(preview).toHaveCount(0);
    await page.getByTestId('pair-image-input').setInputFiles({ name: 'qr.png', mimeType: 'image/png', buffer: qr });
    await expect(preview).toContainText(name);
    await expect(preview.locator('code')).toHaveText(fingerprint);
    await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
  });
}

test('relay page explains a tunnel mismatch after QR launch and never offers short codes', async ({ page }) => {
  await page.route('**/healthz', (route) => route.fulfill({
    json: { protocol: 'cliora-remote-v2', status: 'ok', active_rooms: 1, max_frame_bytes: 8388608 },
  }));
  const wsUrl = baseUrl.replace('http:', 'ws:') + '/ws';
  let contacts = 0;
  await page.routeWebSocket(wsUrl, (ws) => {
    contacts += 1;
    ws.onMessage(() => ws.send(Buffer.from(encodeRelayFrame({
      type: 'error', code: 'protocol_error', message: 'invalid register frame',
    }))));
  });
  const ticket = issuePairingTicket(WebIdentityKeyPair.generate(), 'Test Desktop',
    [{ kind: 'tunnel', url: wsUrl, priority: 30 }]);
  await page.goto(baseUrl + '/#pair=' + Buffer.from(JSON.stringify(ticket)).toString('base64url'));
  await expect(page.getByTestId('pair-preview-card')).toContainText('Test Desktop');
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
  expect(contacts).toBe(0);
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('pair-error')).toContainText('外部隧道指向了中继服务');
  await page.getByTestId('pair-replace').click();
  const input = page.getByTestId('pair-uri-input');
  await expect(input).toHaveAttribute('placeholder', /完整配对链接/);
  await expect(page.getByTestId('pairing-sheet')).not.toContainText('8 位短码');
  await input.fill('ABCD-1234');
  await expect(page.getByTestId('pair-error')).toContainText('不支持短码');
  await expect(page.getByTestId('pair-submit-btn')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'relay pairing');
});

test('desktop web companion still offers short codes', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  const input = page.getByTestId('pair-uri-input');
  await expect(input).toHaveAttribute('placeholder', /8 位短码/);
  await input.fill('ABCD-1234');
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
});

test('the desktop and its fingerprint are shown before anything is paired, for a short code too', async ({ page }) => {
  await installBridge(page, { paired: false });
  await page.addInitScript(() => {
    const win = window as any;
    const invoke = win.__CLIORA_MOBILE_BRIDGE__.invoke;
    win.pairCalls = 0;
    win.__CLIORA_MOBILE_BRIDGE__.invoke = (cmd: string, args: any) => {
      if (cmd === 'mobile_pair_host') win.pairCalls += 1;
      return invoke(cmd, args);
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  await expect(page.getByTestId('pair-submit-btn')).toHaveCount(0);
  await page.getByTestId('pair-uri-input').fill('ABCD-1234');
  await page.getByTestId('pair-submit-btn').click();
  const preview = page.getByTestId('pair-preview-card');
  await expect(preview).toContainText('Workstation-New');
  await expect(preview).toContainText('9988-7766');
  expect(await page.evaluate(() => (window as any).pairCalls)).toBe(0);
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Workstation-New');
  expect(await page.evaluate(() => (window as any).pairCalls)).toBe(1);
});

for (const [code, words] of [['pairing_expired', '已过期'], ['pairing_invalid', '无效']]) {
  test(`a code that is ${code} says so and offers another scan, never a connect button`, async ({ page }) => {
    await installBridge(page, { paired: false });
    await page.addInitScript((failure) => {
      const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
      const invoke = bridge.invoke;
      bridge.invoke = async (cmd: string, args: any) => {
        if (cmd === 'mobile_inspect_pairing_uri') throw { code: failure, message: failure, retryable: false };
        return invoke(cmd, args);
      };
    }, code);
    await page.goto(baseUrl);
    await page.getByTestId('home-pair-desktop-btn').click();
    await page.getByTestId('pair-uri-input').fill('cliora-pair://v2/old');
    await expect(page.getByTestId('pair-error')).toContainText(words);
    await expect(page.getByTestId('pair-submit-btn')).toHaveCount(0);
    await expect(page.getByTestId('pair-scan-btn')).toBeEnabled();
  });
}

test('an opened pairing link pairs only after the desktop and fingerprint were confirmed', async ({ page }) => {
  const { link } = await registerDesktop(page, 'Studio-Linux');
  const preview = page.getByTestId('pair-preview-card');
  const unpaired = async () => {
    await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();
    await expect(page.getByTestId('pairing-sheet')).toHaveCount(0);
    await expect(page.getByTestId('host-switcher-pill')).toHaveCount(0);
  };
  await page.goto(baseUrl);
  await unpaired();
  // Once into the running app, once as a cold start.
  for (const open of [() => page.goto(link), async () => { await page.goto('about:blank'); await page.goto(link); }]) {
    await open();
    await expect(preview).toContainText('Studio-Linux');
    await expect(preview).toContainText(inspectPairingTicket(link).hostFingerprint);
    await expect(page).toHaveURL(baseUrl + '/');
    await closeSheet(page, 'pairing-sheet');
    await unpaired();
    await page.reload();
    await unpaired();
  }
  // The system back closes the sheet and pairs nothing either.
  await page.goto(link);
  await expect(preview).toBeVisible();
  await page.goBack();
  await unpaired();
  // A ticket works once: that it still does shows that nothing above has used it. The link leads to its session.
  await page.goto(link + '&session=acp-main&kind=acp');
  await expect(preview).toBeVisible();
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
});

test('a bad code stays explained and can be replaced after a cancelled scan or the same code again', async ({ page }) => {
  await installBridge(page, { paired: false });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    win.failure = 'pairing_expired';
    win.checks = 0;
    bridge.invoke = async (cmd: string, args: any) => {
      if (cmd === 'mobile_inspect_pairing_uri') {
        win.checks += 1;
        if (win.failure) throw { code: win.failure, message: win.failure, retryable: false };
      }
      const result = await invoke(cmd, args);
      return cmd === 'mobile_native_capabilities' ? { ...result, cameraQrScanner: true } : result;
    };
    win.scans = 0;
    bridge.scanQr = async () => {
      win.scans += 1;
      return win.scan;
    };
    Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => 'cliora-pair://v2/old' } });
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  await page.getByTestId('pair-paste-btn').click();
  const usable = async () => {
    await expect(page.getByTestId('pair-error')).toContainText('已过期');
    await expect(page.getByTestId('pair-scan-btn')).toBeEnabled();
    await expect(page.getByTestId('pair-submit-btn')).toHaveCount(0);
  };
  const checks = () => page.evaluate(() => (window as any).checks);
  await usable();

  await page.evaluate(() => { (window as any).scan = { status: 'cancelled' }; });
  await page.getByTestId('pair-scan-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).scans)).toBe(1);
  await usable();

  let before = await checks();
  await page.getByTestId('pair-paste-btn').click();
  await expect.poll(checks).toBe(before + 1);
  await usable();

  before = await checks();
  await page.evaluate(() => { (window as any).scan = { status: 'scanned', value: 'cliora-pair://v2/old' }; });
  await page.getByTestId('pair-scan-btn').click();
  await expect.poll(checks).toBe(before + 1);
  await usable();

  // The same input is really checked again, not only its old error kept.
  await page.evaluate(() => { (window as any).failure = null; });
  await page.getByTestId('pair-paste-btn').click();
  await expect(page.getByTestId('pair-preview-card')).toContainText('Workstation-New');
  await expect(page.getByTestId('pair-error')).toHaveCount(0);
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
});

test('a refused camera explains what to do and leaves the link field usable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      getUserMedia: async () => { throw new DOMException('no', 'NotAllowedError'); },
    } });
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  await page.getByTestId('pair-scan-btn').click();
  await expect(page.getByTestId('pairing-sheet')).toContainText('摄像头权限被拒绝');
  await expect(page.getByTestId('pair-scan-btn')).toBeEnabled();
  await expect(page.getByTestId('pair-uri-input')).toBeEditable();
});

test('a late clipboard read cannot replace a new entry or make a short code connect in one step', async ({ page }) => {
  await installBridge(page, { paired: false });
  await page.addInitScript(() => {
    const win = window as any;
    Object.defineProperty(navigator, 'clipboard', { value: {
      readText: () => new Promise(resolve => { win.completePaste = resolve; }),
    } });
    win.checks = [];
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = (cmd: string, args: any) => {
      if (cmd === 'mobile_inspect_pairing_uri') win.checks.push(args.uri);
      return invoke(cmd, args);
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  const input = page.getByTestId('pair-uri-input');
  await page.getByTestId('pair-paste-btn').click();
  await input.fill('ABCD-1');
  await expect(page.getByTestId('pairing-sheet')).toContainText('5 / 8');
  await page.evaluate(() => (window as any).completePaste('cliora-pair://v2/stale'));
  await expect(input).toHaveValue('ABCD-1');
  await input.fill('ABCD-1234');
  await input.press('Enter');
  await expect(page.getByTestId('pair-preview-card')).toContainText('Workstation-New');
  await expect(input).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).checks)).toEqual(['cliora-pair://v2/redeemed-ABCD-1234']);
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
});

test('an expiring preview stops offering Connect and lets the user replace it', async ({ page }) => {
  await installBridge(page, { paired: false });
  await page.clock.install();
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  await page.getByTestId('pair-uri-input').fill('cliora-pair://v2/soon-expired');
  await expect(page.getByTestId('pair-preview-card').getByRole('timer')).toContainText(/(5:00|4:59)/);
  await page.clock.fastForward(301_000);
  await expect(page.getByTestId('pair-error')).toContainText('已过期');
  await expect(page.getByTestId('pair-submit-btn')).toHaveCount(0);
  await page.getByTestId('pair-replace').click();
  await expect(page.getByTestId('pair-uri-input')).toHaveValue('');
  await expect(page.getByTestId('pair-error')).toHaveCount(0);
  await expect(page.getByTestId('pair-scan-btn')).toBeEnabled();
});

test('confirming a computer once locks its identity until pairing answers', async ({ page }) => {
  await installBridge(page, { paired: false });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    win.pairs = 0;
    bridge.invoke = async (cmd: string, args: any) => {
      if (cmd === 'mobile_pair_host') {
        win.pairs++;
        await new Promise(resolve => { win.finishPair = resolve; });
      }
      return invoke(cmd, args);
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  await page.getByTestId('pair-uri-input').fill('cliora-pair://v2/connect-once');
  const submit = page.getByTestId('pair-submit-btn');
  await expect(submit).toBeEnabled();
  await submit.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(submit).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('pair-replace')).toBeDisabled();
  expect(await page.evaluate(() => (window as any).pairs)).toBe(1);
  await page.evaluate(() => (window as any).finishPair());
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Workstation-New');
});
