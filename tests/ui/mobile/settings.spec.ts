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

type PushOptions = {
  /** The host whose key the browser's subscription was made for when the test starts. */
  subscribed?: 'host-studio' | 'host-macmini' | 'host-gone';
  /** The subscription comes from a version that did not record its host. */
  legacy?: boolean;
  /** The phone recorded this host, which never answered that it registered the endpoint. */
  unconfirmed?: boolean;
  /** The browser renewed its subscription: the phone and the host still know the endpoint before it. */
  renewed?: boolean;
  /** The browser does not tell the key of a subscription. */
  hideKey?: boolean;
  /** Hosts that list a subscription of this phone which no longer exists. */
  stale?: string[];
  readonly?: string[];
  offline?: string[];
  removeFails?: boolean;
  /** A desktop that pushes every kind. */
  legacyHost?: boolean;
};

/**
 * A browser with one push subscription, and two desktops that each know their own subscriptions and have a key of
 * their own. Everything survives a reload. `window.pushTest` switches failures on and off during a test.
 */
async function installPush(page: Page, options: PushOptions = {}) {
  await installBridge(page, { pendingMode: 'none', legacyHost: options.legacyHost });
  await page.addInitScript((opts) => {
    const win = window as any;
    const keys: Record<string, string> = { 'host-studio': 'BAAA', 'host-macmini': 'BBBB', 'host-gone': 'BCCC' };
    const names: Record<string, string> = { 'host-studio': 'Studio-Linux', 'host-macmini': 'MacMini-Build', 'host-gone': 'Old-Host' };
    const read = () => JSON.parse(sessionStorage.getItem('push')!);
    const write = (change: (state: any) => void) => {
      const state = read();
      change(state);
      sessionStorage.setItem('push', JSON.stringify(state));
    };
    if (sessionStorage.getItem('push') === null) {
      const first = 'https://push.example/1';
      const known: Record<string, string[]> = { 'host-studio': [], 'host-macmini': [], 'host-gone': [] };
      for (const host of opts.stale ?? []) known[host].push('https://push.example/stale');
      const old = 'https://push.example/old';
      if (opts.subscribed && !opts.unconfirmed) known[opts.subscribed].push(opts.renewed ? old : first);
      sessionStorage.setItem('push', JSON.stringify({
        count: 1, known, browser: opts.subscribed ? { endpoint: first, key: keys[opts.subscribed] } : null,
      }));
      if (opts.subscribed && !opts.legacy) {
        localStorage.setItem('cliora.mobile.notifications.pushOwner', JSON.stringify({
          hostId: opts.subscribed, hostName: names[opts.subscribed],
          endpoint: opts.renewed ? old : first, confirmed: !opts.unconfirmed,
        }));
      }
    }

    win.pushTest = {
      refuseToEnd: false, refuseNew: false, refuseHost: null, refuseStatus: false,
      removeFails: Boolean(opts.removeFails),
      /** Commands that do not answer while they are listed, and how long others take. */
      hold: [], delay: {},
      /** The preferences that were sent, and what the desktop makes of them. */
      sent: [], decide: {}, refusePreferences: false,
    };
    const answerTime = async (name: string) => {
      if (win.pushTest.delay[name]) await new Promise((resolve) => setTimeout(resolve, win.pushTest.delay[name]));
      while (win.pushTest.hold.includes(name)) await new Promise((resolve) => setTimeout(resolve, 20));
    };
    win.Notification = { permission: 'granted', requestPermission: () => Promise.resolve('granted') };
    const bytes = (key: string) => Uint8Array.from(atob(key), (char) => char.charCodeAt(0)).buffer;
    const text = (key: Uint8Array) => btoa(String.fromCharCode(...key));
    const wrap = (sub: any) => sub && {
      endpoint: sub.endpoint,
      options: { applicationServerKey: opts.hideKey ? null : bytes(sub.key) },
      getKey: () => new Uint8Array([1, 2, 3]).buffer,
      unsubscribe: async () => {
        if (win.pushTest.refuseToEnd) return false;
        write((state) => { state.browser = null; });
        return true;
      },
    };
    const registration = { pushManager: {
      getSubscription: async () => wrap(read().browser),
      subscribe: async ({ applicationServerKey }: any) => {
        if (win.pushTest.refuseNew) throw new Error('push service down');
        write((state) => {
          state.count += 1;
          state.browser = { endpoint: `https://push.example/${state.count}`, key: text(applicationServerKey) };
        });
        return wrap(read().browser);
      },
    } };
    Object.defineProperty(navigator, 'serviceWorker', { value: {
      ready: Promise.resolve(registration), getRegistration: async () => registration,
      addEventListener() {}, removeEventListener() {},
    } });

    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    bridge.subscribeLocalNotificationActions = (handler: any) => {
      win.tapNotification = handler;
      return () => {};
    };
    const invoke = bridge.invoke;
    const calls: string[] = win.pushCalls = [];
    const patchHost = (host: any) => host && {
      ...host,
      permission: opts.readonly?.includes(host.hostId) ? 'readonly' : 'control',
      enabled: !read().disabled?.includes(host.hostId),
    };
    const patchStatus = (status: any) => {
      if (!status?.hostId) return status;
      const { enabled, permission } = patchHost(status);
      return {
        ...status, permission,
        state: !enabled || win.pushTest.offline.includes(status.hostId) ? 'host_offline' : 'connected',
      };
    };
    win.pushTest.offline = opts.offline ?? [];
    bridge.invoke = async (cmd: string, args: any = {}) => {
      const method: string = args.request?.method ?? '';
      if (cmd === 'mobile_send_rpc' && method.startsWith('web_push')) {
        const { hostId, request: { params = {} } } = args;
        if (win.pushTest.offline.includes(hostId)) throw { code: 'host_offline', message: 'offline' };
        await answerTime(method);
        if (method === 'web_push_status' && win.pushTest.refuseStatus) throw { code: 'internal_error', message: 'no status' };
        if (method === 'web_push_set_preferences') {
          win.pushTest.sent.push(structuredClone(params.preferences));
          if (win.pushTest.refusePreferences) throw { code: 'internal_error', message: 'disk full' };
          if (!read().known[hostId].length) throw { code: 'invalid_request', message: 'not subscribed' };
          const preferences = { ...params.preferences, ...win.pushTest.decide };
          write((state) => { state.preferences = { ...state.preferences, [hostId]: preferences }; });
          return { kind: 'web_push_preferences', payload: preferences };
        }
        if (method !== 'web_push_status') {
          calls.push(`${method.replace('web_push_', '')} ${hostId}`);
          if (opts.readonly?.includes(hostId)) throw { code: 'permission_denied', message: 'read-only' };
          if (win.pushTest.refuseHost === hostId) throw { code: 'internal_error', message: 'desktop refused' };
          write((state) => {
            // As on the desktop: a device without a subscription has no preferences.
            if (method === 'web_push_unsubscribe') delete state.preferences?.[hostId];
            state.known[hostId] = method === 'web_push_subscribe'
              ? [...new Set([...state.known[hostId], params.endpoint])]
              : state.known[hostId].filter((item: string) => params.endpoint && item !== params.endpoint);
          });
        }
        const count = read().known[hostId].length;
        return { kind: 'web_push_status', payload: {
          enabled: true, supported: true, vapid_public_key: keys[hostId], subscribed: count > 0,
          subscription_count: count, relay_push_available: true,
        } };
      }
      if (cmd === 'mobile_remove_host') {
        await answerTime(cmd);
        if (win.pushTest.removeFails) throw { code: 'internal_error', message: 'disk full' };
        calls.push(`remove ${args.hostId}`);
      }
      if (cmd === 'mobile_set_host_enabled') {
        calls.push(`${args.enabled ? 'enable' : 'disable'} ${args.hostId}`);
        write((state) => { state.disabled = args.enabled ? [] : [args.hostId]; });
        return patchHost((await invoke('mobile_list_hosts')).hosts.find((host: any) => host.hostId === args.hostId));
      }
      const result = await invoke(cmd, args);
      if (result?.hosts) return { ...result, hosts: result.hosts.map(patchHost) };
      if (cmd === 'mobile_get_all_connection_statuses' || cmd === 'mobile_connect_enabled_hosts') {
        return Object.fromEntries(Object.entries(result).map(([id, status]) => [id, patchStatus(status)]));
      }
      return result?.state ? patchStatus(result) : result;
    };
  }, options);
  await page.goto(baseUrl);
  await openSettings(page);
}

type PushSnapshot = { browser: 'host-studio' | 'host-macmini' | 'host-gone' | null; reaches: string[]; calls: string[] };
/** Whose key the browser's subscription has, the hosts whose pushes really arrive, and what the hosts were asked. */
const pushState = (page: Page): Promise<PushSnapshot> => page.evaluate(() => {
  const { browser, known } = JSON.parse(sessionStorage.getItem('push')!);
  const keys: Record<string, any> = { BAAA: 'host-studio', BBBB: 'host-macmini', BCCC: 'host-gone' };
  const host = browser && keys[browser.key];
  return {
    browser: host,
    reaches: host && known[host].includes(browser.endpoint) ? [host] : [],
    calls: (window as any).pushCalls,
  };
});
const setPushTest = (page: Page, change: Record<string, unknown>) =>
  page.evaluate((value) => Object.assign((window as any).pushTest, value), change);
const pushSwitch = (page: Page) => page.getByTestId('settings-webpush-toggle-btn');
const pushGroup = (page: Page) => page.getByTestId('settings-webpush-section');
const openNotifications = (page: Page) => page.getByTestId('settings-open-notifications').click();
async function useHost(page: Page, hostId: string) {
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId(`settings-host-${hostId}`).click();
  await page.getByTestId('settings-host-switch').click();
  await expect(page.getByTestId('settings-host-switch')).toHaveCount(0);
  await back(page);
  await back(page);
}
async function switchPhone(page: Page, on: boolean) {
  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(device).toHaveAttribute('aria-checked', String(on));
  await expect(device).toBeEnabled();
}

test('addresses stay editable on validation failure, keep their priority and ask before discarding', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-hosts', 'settings-host-host-studio', 'settings-host-routes');
  const fields = page.getByTestId('settings-routes-sheet').getByLabel('WebSocket 地址');
  const saved = await fields.first().inputValue();
  await page.getByTestId('settings-route-add').click();
  await expect(fields.nth(1)).toBeFocused();
  await fields.nth(1).fill(saved);
  await page.getByTestId('settings-routes-save').click();
  await expect(page.getByRole('alert')).toContainText('相同地址');
  await expect(fields.nth(1)).toHaveAttribute('aria-invalid', 'true');
  await fields.nth(1).fill('ws://192.168.1.9:37219/ws');
  await page.getByTestId('settings-route-up').last().click();
  await expect(fields.first()).toHaveValue('ws://192.168.1.9:37219/ws');
  await page.getByTestId('settings-routes-sheet-close').click();
  await page.getByTestId('settings-route-keep').click();
  await expect(fields.first()).toHaveValue('ws://192.168.1.9:37219/ws');
  await page.getByTestId('settings-routes-save').click();
  await expect(page.getByTestId('settings-routes-sheet')).toHaveCount(0);
  await page.getByTestId('settings-host-routes').click();
  await expect(fields.first()).toHaveValue('ws://192.168.1.9:37219/ws');
  await expect(fields.nth(1)).toHaveValue(saved);
  await page.getByTestId('settings-route-delete').first().click();
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-route-discard').click();
  await page.getByTestId('settings-host-routes').click();
  await expect(fields).toHaveCount(3);
  await assertNoHorizontalOverflow(page, 'saved addresses');
});

test('the appearance samples are a keyboard-accessible single choice', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page, 'settings-open-appearance');
  await page.getByTestId('settings-theme-system').press('ArrowLeft');
  await expect(page.getByTestId('settings-theme-dark')).toBeFocused();
  await expect(page.getByTestId('settings-theme-dark')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('settings-theme-system')).toHaveAttribute('aria-checked', 'true');
});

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

test('the phone switch ends browser push and brings it back', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  await expect(pushGroup(page)).toContainText('现在由 Studio-Linux 推送');
  await expect(pushGroup(page)).toContainText('同样的提醒类型');

  await switchPhone(page, false);
  await expect(pushSwitch(page)).toHaveCount(0);
  await expect.poll(() => pushState(page)).toMatchObject({ browser: null, calls: expect.arrayContaining(['unsubscribe host-studio']) });

  await switchPhone(page, true);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  expect((await pushState(page)).reaches).toEqual(['host-studio']);

  // Turned off by hand, it stays off when the phone is silenced and may speak again.
  await pushSwitch(page).click();
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await switchPhone(page, false);
  await switchPhone(page, true);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  expect((await pushState(page)).browser).toBeNull();
});

test('the phone switch brings push back for its own host while another host is in use', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await useHost(page, 'host-macmini');
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await expect(pushGroup(page)).toContainText('现在由 Studio-Linux 推送');
  await switchPhone(page, false);
  expect((await pushState(page)).browser).toBeNull();
  await switchPhone(page, true);
  await expect.poll(async () => (await pushState(page)).reaches).toEqual(['host-studio']);
  await expect(pushGroup(page)).toContainText('现在由 Studio-Linux 推送');
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  expect((await pushState(page)).calls).not.toContain('subscribe host-macmini');
});

for (const { name, options, change, text } of [
  { name: 'offline', options: {}, change: { offline: ['host-studio'] }, text: 'Studio-Linux 离线' },
  { name: 'read-only', options: { readonly: ['host-studio'] }, change: {}, text: '只读权限' },
]) {
  test(`push does not come back for a host that is ${name}, says why, and goes to no other host`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio', ...options });
    await setPushTest(page, change);
    await useHost(page, 'host-macmini');
    if (name === 'offline') {
      await page.getByTestId('settings-open-hosts').click();
      await page.getByTestId('settings-host-host-studio').click();
      await page.getByTestId('settings-host-switch').click();
      await expect(page.getByTestId('settings-host-state')).toContainText('离线');
      await back(page);
      await back(page);
      await useHost(page, 'host-macmini');
    }
    await openNotifications(page);
    await switchPhone(page, false);
    await switchPhone(page, true);
    await expect(page.getByTestId('webpush-not-resumed')).toContainText(text);
    await expect(page.getByTestId('webpush-not-resumed')).toContainText('打开此页会自动恢复');
    await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
    const state = await pushState(page);
    expect(state.browser).toBeNull();
    expect(state.calls.filter((call) => call.startsWith('subscribe'))).toEqual([]);
  });
}

test('push does not come back for a host removed meanwhile, and the note can be dismissed', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await switchPhone(page, false);
  await back(page);
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
  await back(page);
  await openNotifications(page);
  await switchPhone(page, true);
  await expect(page.getByTestId('webpush-not-resumed')).toContainText('Studio-Linux 已移除');
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  expect((await pushState(page)).browser).toBeNull();
  await page.getByTestId('webpush-not-resumed').click();
  await expect(page.getByTestId('webpush-not-resumed')).toHaveCount(0);
});

test('a failed return of push is explained and can be tried again', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await switchPhone(page, false);
  await setPushTest(page, { refuseHost: 'host-studio' });
  await switchPhone(page, true);
  const row = page.getByTestId('webpush-not-resumed');
  await expect(row).toContainText('desktop refused');
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  expect((await pushState(page)).browser).toBeNull();
  await setPushTest(page, { refuseHost: null });
  await row.click();
  await expect(row).toHaveCount(0);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  expect((await pushState(page)).reaches).toEqual(['host-studio']);
});

test('a host with an old endpoint is not shown as on, and taking push over asks first', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', stale: ['host-macmini'] });
  await useHost(page, 'host-macmini');
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');

  await pushSwitch(page).click();
  const sheet = page.getByTestId('webpush-move-sheet');
  await expect(sheet).toContainText('Studio-Linux 的后台推送会停止');
  await closeSheet(page, 'webpush-move-sheet');
  expect((await pushState(page)).reaches).toEqual(['host-studio']);

  await pushSwitch(page).click();
  await page.getByTestId('webpush-move-confirm').click();
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  await expect(pushGroup(page)).toContainText('现在由 MacMini-Build 推送');
  // The subscription was made again with the key of the new host, and the old host was told.
  await expect.poll(() => pushState(page)).toMatchObject({
    browser: 'host-macmini', reaches: ['host-macmini'], calls: ['subscribe host-macmini', 'unsubscribe host-studio'],
  });
  await back(page);
  await useHost(page, 'host-studio');
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
});

for (const { name, change, reaches, toast } of [
  { name: 'the browser keeps the old one', change: { refuseToEnd: true }, reaches: ['host-studio'], toast: '浏览器没有完成推送设置' },
  { name: 'the push service refuses', change: { refuseNew: true }, reaches: [], toast: 'Studio-Linux 的后台推送也已停止' },
  { name: 'the new host refuses', change: { refuseHost: 'host-macmini' }, reaches: [], toast: 'Studio-Linux 的后台推送也已停止' },
]) {
  test(`taking push over shows what is left when ${name}`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio' });
    await useHost(page, 'host-macmini');
    await openNotifications(page);
    await setPushTest(page, change);
    await pushSwitch(page).click();
    await page.getByTestId('webpush-move-confirm').click();
    await expect(page.getByTestId('mobile-toast')).toContainText(toast);
    await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
    await expect(pushGroup(page)).toContainText(reaches.length ? '现在由 Studio-Linux 推送' : '后台推送使用同样的提醒类型');
    if (!reaches.length) await expect(pushGroup(page)).not.toContainText('现在由');
    expect(await pushState(page)).toMatchObject({ browser: reaches[0] ?? null, reaches });
  });
}

test('push of an earlier version counts for the host whose key it has', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacy: true });
  await useHost(page, 'host-macmini');
  await openNotifications(page);
  await expect(pushGroup(page)).toContainText('现在由 Studio-Linux 推送');
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await back(page);
  await useHost(page, 'host-studio');
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
});

test('push of an earlier version that fits no host is off, and turning it on says what ends', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacy: true, hideKey: true });
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await expect(pushGroup(page)).not.toContainText('现在由');
  await pushSwitch(page).click();
  await expect(page.getByTestId('webpush-move-sheet')).toContainText('无法确认属于哪台电脑');
  await page.getByTestId('webpush-move-confirm').click();
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  expect((await pushState(page)).reaches).toEqual(['host-studio']);
});

test('a read-only host has no push switch and is never subscribed', async ({ page }) => {
  await installPush(page, { readonly: ['host-studio'] });
  await openNotifications(page);
  await expect(page.getByTestId('webpush-reason-readonly')).toContainText('只读权限');
  await expect(pushGroup(page).getByRole('switch')).toHaveCount(0);
  await expect(pushGroup(page).getByRole('button')).toHaveCount(0);
  await switchPhone(page, false);
  await switchPhone(page, true);
  await expect(page.getByTestId('webpush-reason-readonly')).toBeVisible();
  expect(await pushState(page)).toMatchObject({ browser: null, calls: expect.not.arrayContaining(['subscribe host-studio']) });
});

for (const offline of [false, true]) {
  test(`removing the host that pushes ends push first${offline ? ', also while it is offline' : ''}`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio', offline: offline ? ['host-studio'] : [] });
    await page.getByTestId('settings-open-hosts').click();
    await page.getByTestId('settings-host-host-studio').click();
    await page.getByTestId('settings-host-remove').click();
    await expect(page.getByTestId('settings-remove-sheet')).toContainText('后台推送会停止');
    await page.getByTestId('settings-remove-confirm').click();
    await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
    expect(await pushState(page)).toMatchObject({
      browser: null, calls: offline ? ['remove host-studio'] : ['unsubscribe host-studio', 'remove host-studio'],
    });
  });
}

test('turning off the host that pushes ends push, and removing another host leaves it alone', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-macmini').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-host-host-macmini')).toHaveCount(0);
  expect((await pushState(page)).reaches).toEqual(['host-studio']);

  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-enabled').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('后台推送已停止');
  await expect(page.getByTestId('settings-host-state')).toContainText('已停用');
  expect(await pushState(page)).toMatchObject({
    browser: null, calls: ['remove host-macmini', 'unsubscribe host-studio', 'disable host-studio'],
  });
});

test('when push cannot be ended, disconnecting and removing say that it may go on', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await setPushTest(page, { refuseToEnd: true });
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-enabled').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('可能继续推送');
  await page.getByTestId('settings-host-remove').click();
  const confirm = page.getByTestId('settings-remove-confirm');
  await confirm.click();
  await expect(page.getByTestId('settings-remove-sheet').getByRole('alert')).toContainText('可能继续推送');
  expect((await pushState(page)).calls).not.toContain('remove host-studio');
  await expect(confirm).toHaveText('仍要移除');
  await confirm.click();
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
});

test('a host that could not be removed stays in the confirmation for another try', async ({ page }) => {
  await installPush(page, { removeFails: true });
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-remove-sheet').getByRole('alert')).toContainText('没能移除这台电脑');
  await setPushTest(page, { removeFails: false });
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-remove-sheet')).toHaveCount(0);
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
  await expect(page.getByTestId('settings-host-host-macmini')).toBeVisible();
});

async function startRemoving(page: Page) {
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
}
const tapNotification = (page: Page, hostId: string) => page.evaluate((id) => {
  (window as any).tapNotification({ hostId: id, sessionId: 'acp-main', sessionKind: 'acp' });
}, hostId);
/** Longer than a host may be waited for: nothing may happen to the host in it. */
const outlastTheWait = (page: Page) => page.waitForTimeout(3400);

for (const { name, leave } of [
  { name: 'Cancel', leave: (page: Page) => page.getByRole('button', { name: '取消', exact: true }).click() },
  { name: 'a tap beside the sheet', leave: (page: Page) => page.getByTestId('settings-remove-sheet').click({ position: { x: 20, y: 20 } }) },
  { name: 'Back', leave: (page: Page) => page.goBack() },
  { name: 'opening a notification', leave: (page: Page) => tapNotification(page, 'host-studio') },
]) {
  test(`${name} keeps the host while its push is being stopped, and says that push has ended`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio' });
    await setPushTest(page, { hold: ['web_push_unsubscribe'] });
    await startRemoving(page);
    await expect.poll(async () => (await pushState(page)).browser).toBeNull();
    await expect(page.getByTestId('settings-remove-confirm')).toHaveText('正在停止推送…');
    await leave(page);
    await expect(page.getByTestId('settings-remove-sheet')).toHaveCount(0);
    await expect(page.getByTestId('mobile-toast')).toContainText('没有移除 Studio-Linux');
    await expect(page.getByTestId('mobile-toast')).toContainText('后台推送已停止，可在「通知」中重新开启');
    const place = page.getByTestId(name === 'opening a notification' ? 'chat-composer-input' : 'settings-host-page');
    await expect(place).toBeVisible();
    await outlastTheWait(page);
    await expect(place).toBeVisible();
    expect((await pushState(page)).calls).not.toContain('remove host-studio');
  });
}

test('cancelling while the owner of push is looked up leaves push and the host alone', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacy: true });
  await setPushTest(page, { hold: ['web_push_status'] });
  await startRemoving(page);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByTestId('mobile-toast')).toContainText('没有移除 Studio-Linux');
  await expect(page.getByTestId('mobile-toast')).not.toContainText('后台推送');
  await setPushTest(page, { hold: [] });
  await back(page);
  await back(page);
  await back(page);
  await outlastTheWait(page);
  await expect(page.getByTestId('home-screen')).toBeVisible();
  expect(await pushState(page)).toMatchObject({ reaches: ['host-studio'], calls: [] });
});

test('a removal that has begun cannot be cancelled and does not pull the reader back', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await setPushTest(page, { hold: ['mobile_remove_host'] });
  await startRemoving(page);
  const sheet = page.getByTestId('settings-remove-sheet');
  await expect(page.getByTestId('settings-remove-confirm')).toHaveText('正在移除…');
  await expect(page.getByTestId('settings-remove-confirm')).toBeDisabled();
  await expect(sheet.getByRole('button')).toHaveCount(1);
  await sheet.click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('Escape');
  await page.goBack();
  await expect(sheet).toBeVisible();

  await tapNotification(page, 'host-macmini');
  await expect(page.getByTestId('chat-composer-input')).toBeVisible();
  await setPushTest(page, { hold: [] });
  await expect.poll(async () => (await pushState(page)).calls).toContain('remove host-studio');
  // Deliberate window in which the reader must stay in the conversation.
  await page.waitForTimeout(400);
  await expect(page.getByTestId('chat-composer-input')).toBeVisible();
});

test('leaving the page while push is being stopped keeps the host connected', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await setPushTest(page, { hold: ['web_push_unsubscribe'] });
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-enabled').click();
  await expect.poll(async () => (await pushState(page)).browser).toBeNull();
  await back(page);
  await expect(page.getByTestId('mobile-toast')).toContainText('没有断开 Studio-Linux');
  await expect(page.getByTestId('mobile-toast')).toContainText('后台推送已停止');
  await outlastTheWait(page);
  expect((await pushState(page)).calls).not.toContain('disable host-studio');
});

test('asking for the owner and telling the host share one time limit', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacy: true });
  await setPushTest(page, { delay: { web_push_status: 2000 }, hold: ['web_push_unsubscribe'] });
  await startRemoving(page);
  // One after the other they would take five seconds.
  await expect(page.getByTestId('settings-host-page')).toHaveCount(0, { timeout: 4200 });
  expect((await pushState(page)).browser).toBeNull();
});

for (const { name, change } of [
  { name: 'fails', change: { refuseStatus: true } },
  { name: 'does not answer', change: { hold: ['web_push_status'] } },
]) {
  test(`push of an earlier version may go on when its host ${name}, and removing says so`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio', legacy: true });
    await setPushTest(page, change);
    await startRemoving(page);
    await expect(page.getByTestId('settings-remove-sheet').getByRole('alert')).toContainText('它可能继续推送');
    expect(await pushState(page)).toMatchObject({ browser: 'host-studio', calls: [] });
    await expect(page.getByTestId('settings-remove-confirm')).toHaveText('仍要移除');
  });
}

for (const { name, options } of [
  { name: 'the browser renewed it', options: { renewed: true } },
  { name: 'the page closed before the host answered', options: { unconfirmed: true, stale: ['host-studio'] } },
  { name: 'an earlier version made it', options: { legacy: true } },
]) {
  test(`the subscription is registered again, once, when ${name}`, async ({ page }) => {
    await installPush(page, { subscribed: 'host-studio', ...options });
    await openNotifications(page);
    await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
    expect(await pushState(page)).toMatchObject({ reaches: ['host-studio'], calls: ['subscribe host-studio'] });
    await back(page);
    await openNotifications(page);
    await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
    expect((await pushState(page)).calls).toEqual(['subscribe host-studio']);
  });
}

test('an endpoint that the host does not confirm is shown as off and sent again only on request', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', renewed: true });
  await setPushTest(page, { refuseHost: 'host-studio' });
  await openNotifications(page);
  const row = page.getByTestId('webpush-unconfirmed');
  await expect(row).toContainText('Studio-Linux 没有确认登记');
  await expect(row).toContainText('desktop refused');
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await expect(pushGroup(page)).not.toContainText('现在由');
  // Deliberate window in which nothing may be sent.
  await page.waitForTimeout(400);
  expect((await pushState(page)).calls).toEqual(['subscribe host-studio']);
  await setPushTest(page, { refuseHost: null });
  await row.click();
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  await expect(row).toHaveCount(0);
  expect(await pushState(page)).toMatchObject({ reaches: ['host-studio'], calls: ['subscribe host-studio', 'subscribe host-studio'] });
});

test('an unconfirmed endpoint of a read-only host is not sent and not shown as working', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', unconfirmed: true, stale: ['host-studio'], readonly: ['host-studio'] });
  await useHost(page, 'host-macmini');
  await openNotifications(page);
  await expect(page.getByTestId('webpush-unconfirmed')).toContainText('只读权限');
  await expect(pushGroup(page)).not.toContainText('现在由');
  await pushSwitch(page).click();
  await expect(page.getByTestId('webpush-move-sheet')).toContainText('Studio-Linux 的后台推送会停止');
  expect((await pushState(page)).calls).toEqual([]);
});

test('silencing the phone says when push of an earlier version will not come back', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacy: true, offline: ['host-studio'] });
  await openNotifications(page);
  await switchPhone(page, false);
  await expect(page.getByTestId('mobile-toast')).toContainText('原有的后台推送已停止');
  await expect(page.getByTestId('mobile-toast')).toContainText('重新开启');
  expect((await pushState(page)).browser).toBeNull();
});

test('explanations wrap on a narrow phone in English', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await installPush(page, { subscribed: 'host-studio' });
  await page.getByTestId('settings-open-language').click();
  await page.getByTestId('settings-lang-en').click();
  await back(page);
  await openNotifications(page);
  const text = page.getByText('No Webhook, ntfy or Bark is set up on the computer');
  await expect(text).toBeVisible();
  expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await assertNoHorizontalOverflow(page, 'notifications-360-en');
});

test('an offline host does not keep the phone from being silenced', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', offline: ['host-studio'] });
  await openNotifications(page);
  await expect(page.getByTestId('webpush-reason-offline')).toBeVisible();
  await switchPhone(page, false);
  expect((await pushState(page)).browser).toBeNull();
  await expect(page.getByTestId('mobile-toast')).toHaveCount(0);
  await switchPhone(page, true);
  await expect(page.getByTestId('webpush-reason-offline')).toContainText('自动恢复');
});

test('the phone switch goes back on when the browser refuses to end push', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await setPushTest(page, { refuseToEnd: true });
  await openNotifications(page);
  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(page.getByTestId('mobile-toast')).toContainText('没能更改通知');
  await expect(device).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => mutedByHost(page)).toEqual({ 'host-studio': [], 'host-macmini': [] });
});

const sentChoices = (page: Page) => page.evaluate(() => (window as any).pushTest.sent);
const keptChoices = (page: Page, hostId = 'host-studio') =>
  page.evaluate((id) => JSON.parse(sessionStorage.getItem('push')!).preferences?.[id] ?? null, hostId);
const everyKind = {
  approval: true, answer: true, completed: true, failure: true, show_session_name: false, muted_sessions: [],
};

test('the kinds and the session names go to the desktop that pushes, and its answer applies', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await expect.poll(() => keptChoices(page)).toEqual(everyKind);
  await page.getByTestId('settings-notif-completed').click();
  await expect.poll(() => keptChoices(page)).toEqual({ ...everyKind, completed: false });

  const names = page.getByTestId('settings-notif-names');
  await expect(names).toHaveAttribute('aria-checked', 'false');
  await expect(names).toContainText('锁屏');
  await names.click();
  await expect.poll(() => keptChoices(page)).toEqual({ ...everyKind, completed: false, show_session_name: true });
  await expect(pushGroup(page)).toContainText('和会话名');
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext.showSessionNames)).toBe(true);
  await expect.poll(() => page.evaluate(async () => Boolean(
    await (await caches.open('cliora-pwa-meta-v1')).match('/__cliora_push_session_names')))).toBe(true);

  await setPushTest(page, { decide: { failure: false } });
  await page.getByTestId('settings-notif-answer').click();
  await expect(page.getByTestId('settings-notif-failure')).toHaveAttribute('aria-checked', 'false');
  await expect.poll(async () => (await mutedByHost(page))['host-studio']).toEqual(['answer', 'completed', 'failure']);
  const count = (await sentChoices(page)).length;
  await page.reload();
  await openSettings(page);
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  expect(await sentChoices(page), 'nothing changed since').toEqual([]);
  expect(count).toBe(4);
});

test('while another computer pushes, the page says that its types apply', async ({ page }) => {
  await installPush(page, { subscribed: 'host-macmini' });
  await openNotifications(page);
  await expect(pushGroup(page)).toContainText('现在由 MacMini-Build 推送。后台推送使用 MacMini-Build 的提醒类型');
  await expect.poll(() => keptChoices(page, 'host-macmini')).toEqual(everyKind);
  await page.getByTestId('settings-notif-completed').click();
  await expect(page.getByTestId('settings-notif-completed')).toHaveAttribute('aria-checked', 'false');
  // Deliberate window in which nothing may be sent.
  await page.waitForTimeout(300);
  expect(await keptChoices(page, 'host-macmini')).toEqual(everyKind);
  await back(page);
  await useHost(page, 'host-macmini');
  await openNotifications(page);
  await expect(pushGroup(page)).toContainText('使用同样的提醒类型');
});

test('push choices that did not arrive are explained and sent again', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await expect.poll(() => keptChoices(page)).toEqual(everyKind);
  await setPushTest(page, { refusePreferences: true });
  await page.getByTestId('settings-notif-completed').click();
  const row = page.getByTestId('webpush-choices-problem');
  await expect(row).toContainText('仍按原来的设置推送：disk full');
  await expect(page.getByTestId('settings-notif-completed')).toHaveAttribute('aria-checked', 'false');
  expect((await keptChoices(page)).completed).toBe(true);
  await setPushTest(page, { refusePreferences: false });
  await row.click();
  await expect(row).toHaveCount(0);
  expect((await keptChoices(page)).completed).toBe(false);
});

test('choices are sent only with a subscription, and again after every new one', async ({ page }) => {
  await installPush(page);
  await openNotifications(page);
  await page.getByTestId('settings-notif-failure').click();
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'false');
  expect(await sentChoices(page)).toEqual([]);
  await pushSwitch(page).click();
  await expect.poll(() => keptChoices(page)).toEqual({ ...everyKind, failure: false });
  await pushSwitch(page).click();
  await expect.poll(() => keptChoices(page)).toBeNull();
  await pushSwitch(page).click();
  await expect.poll(() => keptChoices(page)).toEqual({ ...everyKind, failure: false });
  await expect(page.getByTestId('webpush-choices-problem')).toHaveCount(0);

  // The desktop has cleared its list: not an error of the network, so nothing is repeated.
  const before = (await sentChoices(page)).length;
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem('push')!);
    state.known['host-studio'] = [];
    sessionStorage.setItem('push', JSON.stringify(state));
  });
  await page.getByTestId('settings-notif-answer').click();
  // Deliberate window in which nothing may be sent.
  await page.waitForTimeout(300);
  expect((await sentChoices(page)).length).toBe(before);
  await expect(page.getByTestId('webpush-choices-problem')).toHaveCount(0);
});

test('choices made while the desktop is away reach it when it is back', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await expect.poll(() => keptChoices(page)).toEqual(everyKind);
  const state = async (next: 'host_offline' | 'connected') => {
    await setPushTest(page, { offline: next === 'connected' ? [] : ['host-studio'] });
    await page.evaluate((value) => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: {
      hostId: 'host-studio', hostName: 'Studio-Linux', state: value, permission: 'control', attemptCount: 0, routeAttempts: [],
    } }), next);
  };
  await state('host_offline');
  await page.getByTestId('settings-notif-completed').click();
  await expect(page.getByTestId('webpush-choices-problem')).toContainText('连接后会自动同步');
  await state('connected');
  await expect.poll(async () => (await keptChoices(page)).completed).toBe(false);
  await expect(page.getByTestId('webpush-choices-problem')).toHaveCount(0);
});

test('an older desktop keeps its explanation and is sent no choices', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio', legacyHost: true });
  await openNotifications(page);
  await expect(pushSwitch(page)).toHaveAttribute('aria-checked', 'true');
  await expect(pushGroup(page)).toContainText('不区分上面的类型');
  await page.getByTestId('settings-notif-names').click();
  await page.getByTestId('settings-notif-completed').click();
  await expect(page.getByTestId('settings-notif-completed')).toHaveAttribute('aria-checked', 'false');
  await expect(pushGroup(page)).toContainText('推送只含电脑名称和事件类型');
  await expect(page.getByTestId('webpush-choices-problem')).toHaveCount(0);
  expect(await sentChoices(page)).toEqual([]);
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
  await expect(page.getByTestId('webpush-reason-host-disabled')).toContainText('电脑上还没有启用 Web Push');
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

test('a host opened while it is being removed gives way to one that is left', async ({ page }) => {
  await installPush(page);
  await useHost(page, 'host-macmini');
  await setPushTest(page, { hold: ['mobile_remove_host'] });
  await startRemoving(page);
  await expect(page.getByTestId('settings-remove-confirm')).toHaveText('正在移除…');
  await tapNotification(page, 'host-studio');
  await expect(page.getByTestId('chat-composer-input')).toBeVisible();
  await setPushTest(page, { hold: [] });
  await expect(page.getByTestId('home-screen')).toBeVisible();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('MacMini-Build');
  await expect(page.getByTestId('conversation-list')).toBeVisible();
  await expect(page.getByTestId('home-new-chat-fab')).toBeEnabled();
});

test('a long message stays long enough to be read and can be closed', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.addInitScript(() => localStorage.setItem('cliora.mobile.locale', 'en'));
  await installPush(page, { subscribed: 'host-gone', legacy: true });
  await openNotifications(page);
  await page.getByTestId('settings-notif-device').click();
  const toast = page.getByTestId('mobile-toast');
  await expect(toast).toContainText('The earlier background push has stopped');
  // Deliberate window: a short message is gone after three seconds.
  await page.waitForTimeout(3300);
  await expect(toast).toBeVisible();
  await assertNoHorizontalOverflow(page, 'toast-360-en');
  await page.getByTestId('mobile-toast-close').click();
  await expect(toast).toHaveCount(0);
});

test('a browser that never ends push does not keep the phone switch waiting', async ({ page }) => {
  await installPush(page, { subscribed: 'host-studio' });
  await openNotifications(page);
  await page.evaluate(async () => {
    const registration: any = await navigator.serviceWorker.getRegistration('/');
    const get = registration.pushManager.getSubscription;
    registration.pushManager.getSubscription = async () => {
      const found = await get();
      return found && { ...found, unsubscribe: () => new Promise(() => {}) };
    };
  });
  const device = page.getByTestId('settings-notif-device');
  await device.click();
  await expect(device).toBeDisabled();
  await expect(device).toBeEnabled({ timeout: 8000 });
  await expect(device).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('mobile-toast')).toContainText('浏览器没有回应');
});

test('short replies are edited, sorted, limited to twelve and turned off, and stay after a restart', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await openSettings(page);
  await expect(page.getByTestId('settings-open-quick-replies')).toContainText('3');
  await page.getByTestId('settings-open-quick-replies').click();
  const rows = page.locator('[data-testid^="quick-reply-edit-"]');
  const field = page.getByTestId('quick-reply-input');
  await expect(rows).toHaveText(['继续', '运行测试', '解释一下改动']);
  await expect(page.getByTestId('settings-screen')).toContainText('不要保存密码或密钥');
  await page.getByTestId('quick-reply-down-0').click();
  await expect(rows).toHaveText(['运行测试', '继续', '解释一下改动']);
  await rows.nth(2).click();
  await page.getByTestId('quick-reply-delete').click();
  await rows.nth(0).click();
  await field.fill('  跑一遍测试  ');
  await page.getByTestId('quick-reply-save').click();
  await expect(rows).toHaveText(['跑一遍测试', '继续']);
  const add = page.getByTestId('quick-reply-add');
  await add.click();
  await field.fill('   ');
  await expect(page.getByTestId('quick-reply-save')).toBeDisabled();
  for (let i = 3; i <= 12; i += 1) {
    if (i > 3) await add.click();
    await field.fill(`Reply ${i}`);
    await page.getByTestId('quick-reply-save').click();
    await expect(rows).toHaveCount(i);
  }
  await expect(add).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'quick replies');
  await page.reload();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.locator('[data-testid^="quick-reply-"]')).toHaveCount(12);
  await page.goBack();
  await openSettings(page, 'settings-open-quick-replies', 'quick-replies-toggle');
  await back(page);
  await expect(page.getByTestId('settings-open-quick-replies')).toContainText('已关闭');
  await back(page);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-composer-input')).toBeVisible();
  await expect(page.getByTestId('composer-suggestions')).toHaveCount(0);
});

test('a backup brings the short replies back, and the native shell is given the same ones', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await openPairedPwa(page);
  const kept = JSON.stringify({ enabled: true, items: ['Ship it', '继续'] });
  await page.evaluate((value) => localStorage.setItem('cliora.mobile.quickReplies', value), kept);
  await page.reload();
  await openSettings(page, 'settings-open-device', 'settings-backup-export');
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-export-btn').click();
  await page.getByTestId('backup-copy-btn').click();
  const exported: string = await page.evaluate(() => (window as any).copied);
  expect(exported).not.toContain('Ship it');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await openSettings(page, 'settings-open-device', 'settings-backup-restore');
  await page.getByTestId('backup-import-input').fill(exported);
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('backup-restore-sheet')).toHaveCount(0);
  await back(page);
  await page.getByTestId('settings-open-quick-replies').click();
  await expect(page.locator('[data-testid^="quick-reply-edit-"]')).toHaveText(['Ship it', '继续']);
});

for (const [name, preferences, expected] of [
  ['with replies', { quickReplies: { enabled: true, items: ['From the backup'] } }, ['From the backup']],
  ['of an earlier version', undefined, ['Mine']],
] as const) {
  test(`the native shell passes the short replies through: a backup ${name}`, async ({ page }) => {
    await installBridge(page, { pendingMode: 'none' });
    await page.addInitScript((restored) => {
      localStorage.setItem('cliora.mobile.quickReplies', JSON.stringify({ enabled: true, items: ['Mine'] }));
      const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
      const invoke = bridge.invoke;
      bridge.invoke = async (cmd: string, args: any) => {
        if (cmd === 'mobile_export_profile_backup') {
          (window as any).exportedWith = args;
          return { format: 'cliora-mobile-backup-v1', payload: '{}', hostCount: 1, exportedAt: 1 };
        }
        if (cmd === 'mobile_import_profile_backup') {
          return {
            identity: await invoke('mobile_get_device_identity', {}), hosts: await invoke('mobile_list_hosts', {}),
            importedHostCount: 1, ...(restored ? { preferences: restored } : {}),
          };
        }
        return invoke(cmd, args);
      };
    }, preferences);
    await page.goto(baseUrl);
    await openSettings(page, 'settings-open-device', 'settings-backup-export');
    await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
    await page.getByTestId('backup-export-btn').click();
    await expect(page.getByTestId('backup-export-done')).toBeVisible();
    expect(await page.evaluate(() => (window as any).exportedWith)).toEqual({
      passphrase: 'StrongPass#2026', preferences: { quickReplies: { enabled: true, items: ['Mine'] } },
    });
    await closeSheet(page, 'backup-export-sheet');
    await page.getByTestId('settings-backup-restore').click();
    await page.getByTestId('backup-import-input').fill('{}');
    await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
    await page.getByTestId('backup-import-btn').click();
    await expect(page.getByTestId('backup-restore-sheet')).toHaveCount(0);
    await back(page);
    await page.getByTestId('settings-open-quick-replies').click();
    await expect(page.locator('[data-testid^="quick-reply-edit-"]')).toHaveText([...expected]);
  });
}
