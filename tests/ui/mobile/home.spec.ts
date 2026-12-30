import type { Page } from '@playwright/test';
import { addMac, assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, openPairedPwa, test } from './fixtures';

async function more(page: Page, action: string) {
  await page.getByTestId('home-more-btn').click();
  await page.getByTestId(`home-more-btn-${action}`).click();
}

/** Changes what the desktop answers, on top of the bridge installed before. */
async function patchBridge(page: Page, patch: (cmd: string, args: any, answer: any, win: any) => any) {
  await page.addInitScript(`{
    const bridge = window.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    const patch = ${patch.toString()};
    bridge.invoke = async (cmd, args) => patch(cmd, args, () => invoke(cmd, args), window);
  }`);
}

test('computers with the same name can be distinguished by fingerprint both in settings and when switching', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, _args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_list_hosts') result.hosts = result.hosts.map((host: any) => ({ ...host, hostName: 'Studio' }));
    return result;
  });
  await page.goto(baseUrl);
  await page.getByTestId('host-switcher-pill').click();
  const filter = page.getByTestId('host-filter');
  await expect(page.getByTestId('host-switch-host-macmini')).toContainText('0002');
  await filter.fill('studio 0001');
  await expect(page.getByTestId('host-switch-host-macmini')).toHaveCount(0);
  await expect(page.getByTestId('host-switch-host-studio')).toContainText('0001');
  await page.getByTestId('host-switcher-sheet-close').click();
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await expect(filter).toHaveValue('');
  await filter.fill('0002');
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);
  await expect(page.getByTestId('settings-host-host-macmini')).toContainText('0002');
});

test('the archive belongs to one desktop and is out of the list', async ({ page }) => {
  const { hostId: firstId } = await openPairedPwa(page, (summary) => {
    summary.acp_sessions.push({ ...summary.acp_sessions[0], id: 'old', archived: true, pending_count: 0, state: 'ready' });
  });
  const old = page.getByTestId('conversation-row-old');
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(old).toHaveCount(0);
  await more(page, 'archived');
  await expect(page.getByTestId('home-archived-sheet')).toBeVisible();
  await expect(old).toBeVisible();
  await page.keyboard.press('Escape');
  await addMac(page, () => {});
  await expect(page.getByTestId('conversation-row-mac-session')).toBeVisible();
  await page.getByTestId('home-more-btn').click();
  await expect(page.getByTestId('home-more-btn-search')).toBeVisible();
  await expect(page.getByTestId('home-more-btn-archived')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-' + firstId).click();
  await expect(page.getByTestId('conversation-row-mac-session')).toHaveCount(0);
  await more(page, 'archived');
  await old.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('a newly paired desktop recovers from an initially empty workbench and can refresh in place', async ({ page }) => {
  await openPairedPwa(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  let available = false;
  let title = 'Mac conversation';
  await addMac(page, (summary) => {
    if (!available) summary.acp_sessions = [];
    else summary.acp_sessions[0].title = title;
  });
  await expect(page.getByTestId('home-new-chat-fab')).toBeEnabled();
  await expect(page.getByTestId('conversation-row-acp-main')).toHaveCount(0);
  available = true;
  const row = page.getByTestId('conversation-row-mac-session');
  await expect(row).toContainText(title);
  title = 'Updated on Mac';
  await more(page, 'refresh');
  await expect(row).toContainText(title);
});

test('a second desktop returning the wrong host or a missing list shows retry, never an empty workbench', async ({ page }) => {
  await openPairedPwa(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  let mode = 'wrong-host';
  await addMac(page, (summary) => {
    if (mode === 'wrong-host') summary.host_id = 'another-desktop';
    if (mode === 'missing-list') delete summary.acp_sessions;
  });
  const retry = page.getByTestId('inline-retry-btn');
  await expect(page.getByTestId('inline-retry-bar')).toContainText('同步失败');
  await expect(page.getByTestId('home-empty-sessions')).toHaveCount(0);
  await expect(page.getByTestId('conversation-list')).toHaveCount(0);
  mode = 'missing-list';
  await retry.click();
  await expect(retry).toBeVisible();
  await expect(page.getByTestId('home-empty-sessions')).toHaveCount(0);
  mode = 'ready';
  await retry.click();
  await expect(page.getByTestId('conversation-row-mac-session')).toBeVisible();
  await expect(retry).toHaveCount(0);
});

test('a delta for an unknown conversation refreshes only the current desktop summary', async ({ page }) => {
  await installBridge(page);
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await page.evaluate(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      const response = await invoke(cmd, args);
      if (response?.kind === 'workbench_summary' && args.hostId === 'host-studio') {
        const sessions = response.payload.acp_sessions;
        sessions.push({ ...sessions[0], id: 'late-session' });
      }
      return response;
    };
    win.__MOBILE_TEST__.emitEvent({
      kind: 'remote_event', payload: { host_id: 'host-studio', seq: 3,
        event: { event: 'acp_event', data: { session_id: 'late-session', seq: 2,
          payload: { sessionId: 'late-session', seq: 2, update: 'status', status: { state: 'ready' } },
        } },
      },
    });
  });
  await expect(page.getByTestId('conversation-row-late-session')).toBeVisible();
});

test('home refreshes an empty list on a desktop activity signal even without focused session events', async ({ page }) => {
  await installBridge(page, { emptyUntilRestored: true, pendingMode: 'none' });
  await page.clock.install();
  await page.goto(baseUrl);
  await expect(page.getByTestId('terminal-row-pty-hidden')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-main')).toHaveCount(0);
  // Desktop restoration finishes after the bounded startup rechecks.
  await page.clock.runFor(5000);
  await page.evaluate(() => {
    const win = window as any;
    win.desktopRestored = true;
    win.__MOBILE_TEST__.emitEvent({
      kind: 'remote_event', payload: { host_id: 'host-studio', seq: 4,
        event: { event: 'attention_updated', data: { items: [], secret_notices: [] } },
      },
    });
  });
  await page.clock.runFor(500);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
});

test('one list: a session with two requests has one row, and a Prompt Secret has nothing to tap', async ({ page }) => {
  await installBridge(page, { includeSecretNotice: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page.getByTestId('home-settings-btn')).toBeVisible();
  await expect(page.locator('nav[role="tablist"]')).toHaveCount(0);

  const strip = page.getByTestId('pending-approvals-strip');
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toHaveCount(1);
  await expect(page.getByText('Authz Refactor')).toHaveCount(1);
  await expect(strip.getByTestId('conversation-row-acp-main')).toContainText('等你批准 2 项：cargo test --lib');
  await expect(page.getByTestId('terminal-row-pty-hidden')).toContainText('终端');
  await expect(page.getByTestId('conversation-row-pty-hidden')).toHaveCount(0);

  const secret = page.getByTestId('secret-readonly-notice');
  await expect(secret).toContainText('PROD_API_KEY');
  await expect(secret).toContainText('需在电脑上批准');
  await expect(secret).toContainText(/剩余 [0-3]:\d\d/);
  await expect(secret.locator('button, a, [role="button"], [tabindex]')).toHaveCount(0);
  expect(await secret.evaluate((el) => el.closest('button, a, [role="button"]'))).toBeNull();
  await secret.click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'home-390');

  await row.click();
  await expect(page.getByTestId('chat-screen')).toContainText('cargo test --lib');
});

test('the first screen holds two waiting sessions, five recent ones and the button below them', async ({ page }) => {
  await installBridge(page, { extraSessions: 19, extraWaiting: 1 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toContainText('npm run build');
  const button = (await page.getByTestId('home-new-chat-fab').boundingBox())!;
  const visible = async (group: string) => {
    const boxes = await page.getByTestId(group).locator('button').evaluateAll((rows) =>
      rows.map((el) => el.getBoundingClientRect().bottom));
    return boxes.filter((bottom) => bottom <= button.y).length;
  };
  expect(await visible('pending-approvals-strip')).toBe(2);
  expect(await visible('conversation-list')).toBeGreaterThanOrEqual(5);
  // Scrolled to the end, the last row is above the button.
  const last = page.getByTestId('conversation-list').locator('button').last();
  await last.scrollIntoViewIfNeeded();
  const box = (await last.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(button.y);
});

test('request texts are read two at a time for the first screen, and a failure keeps the plain words', async ({ page }) => {
  await installBridge(page, { extraSessions: 30, extraWaiting: 30, pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd !== 'mobile_send_rpc' || args.request.method !== 'acp_get_snapshot') return answer();
    win.loading = (win.loading ?? 0) + 1;
    win.most = Math.max(win.most ?? 0, win.loading);
    win.reads = [...(win.reads ?? []), args.request.params.session_id];
    await new Promise((done) => setTimeout(done, 20));
    win.loading -= 1;
    if (args.request.params.session_id === 'acp-extra-1') throw { code: 'rpc_timeout', message: 'slow', retryable: true };
    return answer();
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-extra-10')).toContainText('等你批准：npm run build');
  const failed = page.getByTestId('conversation-row-acp-extra-1');
  await expect(failed).toContainText('等你批准');
  await expect(failed).not.toContainText('npm run build');
  await expect.poll(() => page.evaluate(() => (window as any).loading)).toBe(0);
  const { most, reads } = await page.evaluate(() => ({ most: (window as any).most, reads: (window as any).reads }));
  expect(most).toBe(2);
  expect(new Set(reads).size).toBe(reads.length);
  expect(reads.length).toBeLessThanOrEqual(Math.ceil(844 / 60));
});

test('a time the desktop only filled in is not shown', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', extraSessions: 1 });
  await patchBridge(page, async (_cmd, _args, answer) => {
    const result = await answer();
    if (result?.kind === 'workbench_summary') result.payload.acp_sessions[0].updated_at = result.payload.generated_at;
    return result;
  });
  await page.goto(baseUrl);
  const time = /\d{1,2}:\d{2}|昨天|月/;
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toContainText(time);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-main')).not.toContainText(time);
});

test('a waiting session of another desktop is in the same group with its name and opens there', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event', payload: { host_id: 'host-macmini', seq: 9, event: { event: 'attention_updated', data: {
      items: [{ item_id: 'far', kind: 'answer', session_id: 'acp-main', session_kind: 'acp', host_label: 'local',
        target_id: null, title: 'Nightly build', project_name: 'atlas', tool_id: 'codex',
        summary: '1 pending elicitation response(s)', pending_count: 1, expires_at: null, updated_at: 1765600100 }],
      secret_notices: [],
    } } },
  }));
  const row = page.getByTestId('pending-cross-host-host-macmini-far');
  await expect(row).toContainText('Nightly build');
  await expect(row).toContainText('MacMini-Build · 等你回答');
  await row.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('MacMini-Build');
});

test('offline, revoked, turned off and view-only each say why and offer the one thing to do', async ({ page }) => {
  await installBridge(page, { initialOffline: true });
  await patchBridge(page, async (cmd, _args, answer, win) => {
    // Stays offline until the test lets it through, then answers like the desktop.
    if (cmd === 'mobile_connect' && !win.reachable) return { ...(await answer()), state: 'host_offline', reason: win.why ?? 'desktop_sleeping' };
    return answer();
  });
  await page.goto(baseUrl);
  const bar = page.getByTestId('inline-retry-bar');
  await expect(bar).toContainText('休眠');
  await expect(page.getByTestId('pending-approvals-strip')).toHaveCount(0);
  await expect(page.getByTestId('home-new-chat-fab')).toBeDisabled();
  await page.evaluate(() => { (window as any).why = 'device_revoked'; });
  await page.getByTestId('inline-retry-btn').click();
  await expect(bar).toContainText('取消');
  await page.getByTestId('inline-pair-again-btn').click();
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();

  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd === 'mobile_list_hosts') {
      const list = await answer();
      return { ...list, hosts: list.hosts.map((host: any) => host.hostId === 'host-studio' ? { ...host, enabled: Boolean(win.enabled) } : host) };
    }
    if (cmd === 'mobile_set_host_enabled') {
      win.enabled = args.enabled;
      const list = await win.__CLIORA_MOBILE_BRIDGE__.invoke('mobile_list_hosts');
      return list.hosts[0];
    }
    return answer();
  });
  await page.goto(baseUrl);
  await expect(bar).toContainText('已停止连接');
  await page.getByTestId('inline-enable-host-btn').click();
  await expect(bar).toHaveCount(0);

  await installBridge(page, { permission: 'readonly' });
  await page.goto(baseUrl);
  await expect(page.getByTestId('home-readonly-note')).toContainText('只能查看');
  await expect(page.getByTestId('home-new-chat-fab')).toHaveCount(0);
  await expect(bar).toHaveCount(0);
});

test.describe('touch', () => {
  test.use({ hasTouch: true });
  test('pulling the list down refreshes it, scrolling it does not', async ({ page }) => {
    await installBridge(page, { pendingMode: 'none', extraSessions: 19 });
    await page.goto(baseUrl);
    await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
    const loads = () => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
      .filter((entry: any) => entry.method === 'workbench_summary').length);
    const cdp = await page.context().newCDPSession(page);
    const drag = async (from: number, to: number) => {
      const at = (y: number) => [{ x: 200, y }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(from) });
      for (let step = 1; step <= 8; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(from + ((to - from) * step) / 8) });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const before = await loads();
    await drag(200, 420);
    await expect.poll(loads).toBe(before + 1);
    await drag(600, 300);
    await expect.poll(() => page.getByTestId('home-scroll').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await loads()).toBe(before + 1);
    await expect(page.getByTestId('home-screen')).toBeVisible();
  });
});

test('remote sessions are attached from More', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer) => {
    if (cmd === 'mobile_send_rpc' && args.request.method === 'attach_remote_session') {
      return { kind: 'launch_result', payload: { result: { sessionId: 'pty-hidden', interaction: 'terminal' } } };
    }
    const result = await answer();
    if (result?.kind === 'workbench_summary') {
      result.payload.unattached_remote_sessions = [{ remoteSessionId: 'far-1', projectId: 'p', targetId: 'build-box',
        toolId: 'codex', directory: '/srv/atlas', mode: 'normal', startedAt: 1, lastSeenAt: 1 }];
    }
    return result;
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await more(page, 'remote');
  await expect(page.getByTestId('remote-row-far-1')).toContainText('atlas');
  await page.getByTestId('remote-row-far-1').click();
  await expect(page.getByTestId('home-screen')).toHaveCount(0);
});

test('the recent filter keeps requests in sight and remembers its place through a round trip', async ({ page }) => {
  await installBridge(page, { extraSessions: 36, includeSecretNotice: true });
  await page.goto(baseUrl);
  const scroll = page.getByTestId('home-scroll');
  const strip = page.getByTestId('pending-approvals-strip');
  const filter = page.getByTestId('home-filter');
  await expect(strip).toContainText('3 项');
  await filter.click();
  await page.getByTestId('home-filter-terminal').click();
  await expect(strip.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(strip.getByTestId('secret-readonly-notice')).toBeVisible();
  await expect(page.getByTestId('terminal-row-pty-hidden')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toHaveCount(0);
  await filter.click();
  await page.getByTestId('home-filter-chat').click();
  await expect(page.getByTestId('terminal-row-pty-hidden')).toHaveCount(0);
  await scroll.evaluate(el => { el.scrollTop = 950; });
  await page.getByTestId('home-search-btn').click();
  await expect(page.getByTestId('search-input')).toBeFocused();
  await page.getByTestId('search-back-btn').click();
  await expect(page.getByTestId('terminal-row-pty-hidden')).toHaveCount(0);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(950);
  await assertNoHorizontalOverflow(page, 'home-filtered');
});

test('partial history pages retry from the same offset, while earlier matches stay readable', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer, win) => {
    const result = await answer();
    if (cmd !== 'mobile_send_rpc' || args.request.method !== 'overview_history_list') return result;
    const { offset, limit } = args.request.params;
    const fail = offset === 50 && !win.failedOnce;
    if (fail) win.failedOnce = true;
    const count = Math.min(limit, (fail ? 54 : 72) - offset);
    const items = Array.from({ length: count }, (_, i) => ({
      ...result.payload.items[0], id: 'page-' + (offset + i), nativeId: String(offset + i),
    }));
    result.payload = { items, total: offset + count, failures: fail ? [{ message: 'Retry this page' }] : [] };
    return result;
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-search-btn').click();
  await page.getByTestId('search-scope').click();
  await page.getByTestId('search-scope-history').click();
  await expect(page.getByTestId('search-open')).toHaveCount(0);
  const rows = page.getByTestId('search-history').locator('[data-testid^="history-item-"]');
  await expect(rows).toHaveCount(50);
  await page.getByTestId('history-load-more').click();
  await expect(rows).toHaveCount(54);
  await page.getByRole('alert').getByRole('button', { name: '重试' }).click();
  await expect(rows).toHaveCount(72);
  await expect(page.getByTestId('history-item-page-71')).toBeVisible();
  await expect(page.getByTestId('history-load-more')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((entry: any) => entry.method === 'overview_history_list').map((entry: any) => entry.params.offset))).toEqual([0, 50, 50]);
});

test('a saved prompt folds attached context and reveals a match in the original on the phone', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_history_list') {
      result.payload.items[0].toolId = 'antigravity';
    }
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_history_detail') {
      result.payload.detail.messages[0].text = '<USER_REQUEST>\nCheck routes\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOffice context\n</ADDITIONAL_METADATA>';
    }
    return result;
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-search-btn').click();
  await page.getByTestId('history-item-hist-1').click();
  const messages = page.getByTestId('history-messages');
  const toggle = messages.getByTestId('history-original');
  await expect(messages).toContainText('Check routes');
  await expect(messages).not.toContainText('Office context');
  await toggle.click();
  await expect(messages).toContainText('Office context');
  await toggle.click();
  await page.getByTestId('history-find').click();
  await page.getByTestId('history-query').fill('office');
  await expect(messages.locator('mark')).toHaveText('Office');
  await expect(toggle).toBeDisabled();
  await page.getByTestId('history-query').fill('routes');
  await expect(messages).not.toContainText('Office context');
});

test('matching native ids from other tools survive search and the reader steps through matching messages', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_history_list') {
      const saved = { ...result.payload.items[0], nativeId: 'native-1' };
      result.payload.items = [saved, { ...saved, id: 'other', toolId: 'codex' }];
    }
    return result;
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await page.getByTestId('home-search-btn').click();
  await page.getByTestId('search-input').fill('audit');
  await expect(page.getByTestId('history-item-other')).toBeVisible();
  await expect(page.getByTestId('history-item-hist-1')).toHaveCount(0);
  await page.getByTestId('search-scope').click();
  await page.getByTestId('search-scope-history').click();
  await page.getByTestId('history-item-hist-1').click();
  const messages = page.getByTestId('history-messages');
  await expect(messages.locator('mark')).toHaveCount(2);
  await expect(page.getByTestId('history-matches')).toHaveText('1 / 2');
  await page.getByTestId('history-next').click();
  await expect(messages.locator('[data-active=true]')).toContainText('Completed audit');
  await page.getByTestId('history-find').click();
  const input = page.getByTestId('history-query');
  await input.fill('routes');
  await expect(page.getByTestId('history-matches')).toHaveText('1 / 1');
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(page.getByTestId('history-restore-btn')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-input')).toHaveValue('audit');
});

test('search finds open sessions and history, filters by tool, reads and resumes', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', extraSessions: 6 });
  await page.goto(baseUrl);
  await more(page, 'search');
  await expect(page.getByTestId('search-input')).toBeFocused();
  await expect(page.getByTestId('history-item-hist-1')).toBeVisible();
  await page.getByTestId('search-input').fill('authz');
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((entry: any) => entry.method === 'overview_history_list').at(-1).params.query)).toBe('authz');

  await page.getByTestId('search-tool').click();
  await page.getByTestId('search-tool-codex').click();
  await expect(page.getByTestId('conversation-row-acp-main')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((entry: any) => entry.method === 'overview_history_list').at(-1).params.tool_id)).toBe('codex');
  await page.getByTestId('search-tool').click();
  await page.getByTestId('search-tool-all').click();

  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('search-input')).toHaveValue('authz');

  await page.getByTestId('history-item-hist-1').click();
  await expect(page.getByTestId('history-messages')).toContainText('Completed audit cleanly');
  await page.getByTestId('history-restore-btn').click();
  await expect(page.getByTestId('new-chat-resume-banner')).toContainText('Authz Migration Session');
});

test('quota and usage are one page: what needs attention first, one retry per CLI, 7 or 30 days', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, _args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_get_overview') {
      const metric = (id: string, label: string, sourcePercent: number) => ({ id, label, subject: 'account', subjectId: null,
        unit: { kind: 'requests' }, used: null, remaining: null, total: null, sourcePercent, unlimited: false,
        expiresAt: null, neverExpires: true, window: { durationSeconds: 1, resetsAt: '2099-01-02T03:04:00Z', recovery: 'fixed' }, missingReason: null });
      const quota = (name: string, metrics: unknown[]) => ({ name, toolId: name.toLowerCase(), supported: true, status: 'ok',
        cache: { success: { result: { metrics } }, errors: [] } });
      result.snapshot.quota_items.push(quota('Kimi', [metric('a', '5 小时', 20), metric('b', '本周', 92)]), quota('Grok', [metric('c', '本月', 10)]));
    }
    return result;
  });
  await page.goto(baseUrl);
  await more(page, 'overview');
  const attention = page.getByTestId('overview-quota-attention');
  await expect(attention.locator('[data-quota-status]')).toHaveCount(2);
  await expect(attention.locator('[data-quota-status]').first()).toContainText('Gemini CLI');
  await expect(attention.getByTestId('overview-quota-card-kimi')).toContainText('剩余 8%');
  await expect(page.getByTestId('overview-quota-panel').getByTestId('overview-quota-card-grok')).toContainText('剩余 90%');
  await expect(page.getByTestId('overview-quota-panel')).toContainText('不支持查询额度：Codex CLI');
  await expect(page.getByTestId('overview-quota-card-codex')).toHaveCount(0);
  await page.getByTestId('overview-quota-row-kimi').click();
  await expect(page.getByTestId('overview-quota-sheet')).toContainText('剩余 80%');
  await page.keyboard.press('Escape');

  await page.getByTestId('overview-quota-retry-gemini').click();
  await expect(page.getByTestId('overview-quota-retry-gemini')).toHaveCount(0);
  const refreshes = await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((entry: any) => entry.method === 'overview_refresh_quota').map((entry: any) => entry.params.tool_id));
  expect(refreshes).toEqual(['gemini']);

  await expect(page.getByTestId('overview-usage-kpis')).toContainText('42 次请求');
  await page.getByTestId('overview-usage-period').click();
  await page.getByTestId('overview-usage-period-30').click();
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('120 次请求');
  await expect(page.getByTestId('overview-usage-period')).toContainText('30 天');
});

test('overview shows what remains, identifies a stale reading and keeps paused quota read only', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, _args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_get_overview') {
      const item = result.snapshot.quota_items.find((row: any) => row.cache?.success);
      result.snapshot.quota_items = [item, {
        ...item, name: 'Paused', toolId: 'paused', queryId: 'paused', enabled: false,
      }, {
        ...item, name: 'Last valid', toolId: 'previous', queryId: 'previous',
        cache: { ...item.cache, errors: [{ code: 'timeout', message: 'Unreachable' }] },
      }];
    }
    return result;
  });
  await page.goto(baseUrl);
  await more(page, 'overview');
  await expect(page.getByTestId('overview-quota-card-previous')).toContainText('显示上次结果');
  const row = page.getByTestId('overview-quota-row-claude');
  await expect(row).toContainText('剩余 70%');
  await expect(row.locator('[style*="width: 70%"]')).toHaveCount(1);
  await row.click();
  await expect(page.getByTestId('overview-quota-sheet').locator('[style*="width: 70%"]')).toHaveCount(1);
  await expect(page.getByTestId('overview-refresh-tool')).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.getByTestId('overview-quota-row-paused').click();
  await expect(page.getByTestId('overview-quota-sheet')).toContainText('已暂停查询');
  await expect(page.getByTestId('overview-refresh-tool')).toHaveCount(0);
});

test('usage trends, breakdown and model names remain readable with incomplete costs on a small screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  const totals = (n: number) => ({
    total: n * 10000, cacheRead: n * 1000, input: n * 6000, cacheWrite: n * 1000, output: n * 2000,
    sessions: n, requests: n * 2, cost: n === 1 ? null : 0.05 * (20 - n),
  });
  await installBridge(page, { pendingMode: 'none', rpcResults: {
    overview_usage_report: { kind: 'overview_usage_report', payload: { report: {
      bucket: 'day', currency: 'USD', mixedCurrency: true,
      totals: { ...totals(7), unpricedTokens: 10000, unknownRequestRecords: 1 },
      timeline: [1, 3, 2].map((n, i) => ({ start: 1765555500000 + i * 86400000, totals: totals(n) })),
      byTool: [{ key: 'agent', label: 'Agent', totals: totals(7) }],
      byModel: Array.from({ length: 15 }, (_, i) => ({
        key: String(i), toolId: 'test-agent', label: 'Provider Model ' + String(i + 1).padStart(2, '0'), totals: totals(i + 1),
      })),
    } } },
  } });
  await page.goto(baseUrl);
  await more(page, 'overview');
  const summary = page.getByTestId('overview-usage-kpis');
  await expect(summary).toContainText('尚未定价');
  await expect(summary).toContainText('仅合计 USD');
  await expect(summary).toContainText('仅统计已知数据');
  await page.getByTestId('overview-usage-by').click();
  await page.getByTestId('overview-usage-by-byModel').click();
  const rows = page.getByTestId('overview-usage-list').getByRole('button');
  await expect(rows).toHaveCount(8);
  await expect(rows.first()).toContainText('Provider Model 15');
  await page.getByTestId('overview-usage-cost').click();
  await expect(rows.first()).toContainText('Provider Model 02');
  const readout = page.getByTestId('overview-trend-value');
  await expect(readout).toContainText('$0.90');
  await page.getByTestId('overview-previous').click();
  await expect(readout).toContainText('$0.85');
  await page.getByTestId('overview-usage-cursor').press('Home');
  await expect(readout).toContainText('—');
  await expect(page.getByTestId('overview-previous')).toBeDisabled();
  await page.getByTestId('overview-usage-more').click();
  await expect(rows).toHaveCount(15);
  await page.getByTestId('overview-usage-filter').fill('01 agent');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('—');
  await rows.first().click();
  const sheet = page.getByTestId('overview-usage-detail');
  await expect(sheet).toContainText('10,000');
  await expect(sheet).toContainText('1,000');
  await assertNoHorizontalOverflow(page, 'usage detail');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('overview-usage-filter')).toHaveValue('01 agent');
});

test('an unsuccessful usage period switch retries the chosen range in place', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_usage_report' && args.request.params.days === 30 && !win.refused) {
      win.refused = true;
      throw { code: 'rpc_timeout', message: 'Timeout' };
    }
    return await answer();
  });
  await page.goto(baseUrl);
  await more(page, 'overview');
  const period = page.getByTestId('overview-usage-period');
  await expect(period).toHaveText('近 7 天');
  await period.click();
  await page.getByTestId('overview-usage-period-30').click();
  const failure = page.getByTestId('overview-usage-error');
  await expect(failure).toBeVisible();
  await expect(period).toHaveText('近 7 天');
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('42 次请求');
  await failure.getByRole('button').click();
  await expect(failure).toHaveCount(0);
  await expect(period).toHaveText('近 30 天');
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('120 次请求');
});

/** The usage inside a snapshot has no limit in time: 900 requests, against 42 in the last 7 days. */
async function countAllTime(page: Page) {
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_usage_report') {
      if (win.held !== false) await new Promise<void>((done) => { win.release = done; });
      if (win.refused) throw { code: 'rpc_timeout', message: 'usage timed out', retryable: true };
    }
    const result = await answer();
    if (result?.snapshot) {
      const totals = { total: 9000000, input: 1, output: 1, requests: 900, sessions: 90, cost: 99 };
      result.snapshot.usage_report = { currency: 'USD', totals, byTool: [], byModel: [] };
    }
    return result;
  });
}

test('usage is named after the period it covers, also before and without a 7-day report', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await countAllTime(page);
  await page.goto(baseUrl);
  const period = page.getByTestId('overview-usage-period');
  const numbers = page.getByTestId('overview-usage-kpis');
  const release = (refused: boolean) => page.evaluate((value) => {
    Object.assign(window as any, { refused: value });
    (window as any).release();
  }, refused);
  const asked = () => page.waitForFunction(() => Boolean((window as any).release));

  await more(page, 'overview');
  await asked();
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();
  await expect(period).toHaveText('全部时间');
  await expect(numbers).toHaveCount(0);
  await release(false);
  await expect(numbers).toContainText('42 次请求');
  await expect(period).toHaveText('近 7 天');

  // Without the report the numbers of the snapshot stay, under their own name.
  await page.reload();
  await more(page, 'overview');
  await asked();
  await release(true);
  await expect(numbers).toContainText('900 次请求');
  await expect(period).toHaveText('全部时间');
  await page.evaluate(() => { Object.assign(window as any, { refused: false, held: false }); });
  await page.getByTestId('overview-refresh-btn').click();
  await expect(numbers).toContainText('42 次请求');
  await expect(period).toHaveText('近 7 天');
});

test('usage saved on the phone covers all time and says so', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', initialOffline: true, overviewCachedHosts: ['host-studio'] });
  await countAllTime(page);
  await patchBridge(page, async (cmd, _args, answer) => {
    const result = await answer();
    return cmd === 'mobile_connect' ? { ...result, state: 'host_offline', reason: 'desktop_sleeping' } : result;
  });
  await page.goto(baseUrl);
  await more(page, 'overview');
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('900 次请求');
  await expect(page.getByTestId('overview-usage-period')).toHaveText('全部时间');
  await expect(page.getByTestId('overview-usage-period')).toBeDisabled();
});

/** After `win.moved` the main session waits with another command that looks the same in every list. */
async function replaceRequest(page: Page) {
  await patchBridge(page, async (cmd, args, answer, win) => {
    const reading = cmd === 'mobile_send_rpc' && args.request.method === 'acp_get_snapshot';
    if (reading && win.moved) {
      win.reads = [...(win.reads ?? []), args.hostId];
      await new Promise<void>((done) => { win.release = done; });
    }
    const result = await answer();
    return reading && win.moved ? JSON.parse(JSON.stringify(result).replaceAll('cargo test --lib', 'git push --force')) : result;
  });
}

const sayWaiting = (page: Page, moved: boolean) => page.evaluate((value) => {
  const win = window as any;
  win.moved = value;
  // The same item, number and second as before: nothing in it tells the two requests apart.
  win.__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 9,
    event: { event: 'attention_updated', data: { secret_notices: [], items: [{ item_id: 'acp:acp-main:approval',
      kind: 'approval', session_id: 'acp-main', session_kind: 'acp', host_label: 'local', target_id: null,
      title: 'Authz Refactor', project_name: 'cliora', tool_id: 'claude', summary: '', pending_count: 2,
      expires_at: null, updated_at: 1765600100 }] } } } });
}, moved);

test('a new request of another desktop never shows the command of the one before', async ({ page }) => {
  await installBridge(page);
  await replaceRequest(page);
  await page.goto(baseUrl);
  // Its whole conversation is held on the phone from here on.
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toContainText('cargo test --lib');
  await page.goBack();
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  const row = page.getByTestId('pending-cross-host-host-studio-acp:acp-main:approval');
  await sayWaiting(page, false);
  await expect(row).toContainText('cargo test --lib');

  await sayWaiting(page, true);
  await page.waitForFunction(() => Boolean((window as any).release));
  await expect(row).toContainText('Studio-Linux · 等你批准 2 项');
  await expect(row).not.toContainText('cargo test');
  await page.evaluate(() => (window as any).release());
  await expect(row).toContainText('git push --force');
  expect(await page.evaluate(() => (window as any).reads)).toContain('host-studio');
});

test('a new request on this desktop hides the command of the one before until it was read', async ({ page }) => {
  await installBridge(page);
  await replaceRequest(page);
  await page.goto(baseUrl);
  const row = page.getByTestId('conversation-row-acp-main');
  await row.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await expect(row).toContainText('cargo test --lib');
  await sayWaiting(page, true);
  await page.waitForFunction(() => Boolean((window as any).release));
  await expect(row).toContainText('等你批准 2 项');
  await expect(row).not.toContainText('cargo test');
  await page.evaluate(() => (window as any).release());
  await expect(row).toContainText('git push --force');
});

test('a word from the messages finds the session that is open right now, once', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await patchBridge(page, async (cmd, args, answer) => {
    const result = await answer();
    if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_history_list') {
      // The desktop finds the word inside the messages of the open session, which has this native id.
      result.payload.items = args.request.params.query === 'flamingo'
        ? [{ ...result.payload.items[0], id: 'hist-open', nativeId: 'native-1' }] : [];
    }
    return result;
  });
  await page.goto(baseUrl);
  // Only a session that was read has its native id.
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await more(page, 'search');
  await page.getByTestId('search-input').fill('flamingo');
  const open = page.getByTestId('search-open').getByTestId('conversation-row-acp-main');
  await expect(open).toBeVisible();
  await expect(page.getByTestId('history-item-hist-open')).toHaveCount(0);
  await expect(page.getByTestId('search-empty')).toHaveCount(0);
  await open.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('saved quota, usage and history stay with their own desktop while offline', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', initialOffline: true, overviewCachedHosts: ['host-studio'] });
  // This desktop stays unreachable: the harness would connect on start.
  await patchBridge(page, async (cmd, _args, answer) => {
    const result = await answer();
    return cmd === 'mobile_connect' ? { ...result, state: 'host_offline', reason: 'desktop_sleeping' } : result;
  });
  await page.goto(baseUrl);
  await more(page, 'search');
  await expect(page.getByTestId('history-item-hist-1')).toContainText('Cached Release Audit');
  await page.getByTestId('history-item-hist-1').click();
  await expect(page.getByTestId('history-restore-blocked')).toBeVisible();
  await expect(page.getByTestId('history-restore-btn')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('search-back-btn').click();
  await more(page, 'overview');
  await expect(page.getByTestId('overview-offline-banner')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();
  await page.getByTestId('overview-back-btn').click();

  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await more(page, 'overview');
  await expect(page.getByTestId('overview-offline-empty')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toHaveCount(0);
  await page.getByTestId('overview-back-btn').click();
  await more(page, 'search');
  await expect(page.getByTestId('search-empty')).toContainText('没有找到');
  await expect(page.getByTestId('history-item-hist-1')).toHaveCount(0);
});

test('the list follows the desktop, also after a request was settled in the conversation', async ({ page }) => {
  await installBridge(page, { extraSessions: 1 });
  await patchBridge(page, async (_cmd, _args, answer, win) => {
    const result = await answer();
    if (result?.kind === 'workbench_summary' && win.settled) {
      result.payload.attention = [];
      Object.assign(result.payload.acp_sessions[0], { state: 'running', pending_count: 0, seq: 50 });
    }
    return result;
  });
  await page.goto(baseUrl);
  const strip = page.getByTestId('pending-approvals-strip');
  const settle = () => page.evaluate(() => {
    const win = window as any;
    win.settled = true;
    win.__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 9,
      event: { event: 'attention_updated', data: { items: [], secret_notices: [] } } } });
  });
  await expect(strip).toBeVisible();
  await settle();
  await expect(strip).toHaveCount(0);
  await expect(page.getByTestId('conversation-row-acp-main')).toContainText('运行中');

  await page.reload();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await settle();
  await page.goBack();
  await expect(page.getByTestId('conversation-row-acp-main')).toContainText('运行中');
  await expect(strip).toHaveCount(0);
});

test('a new web version is one line on the home page and nowhere else', async ({ page }) => {
  await page.addInitScript(() => {
    const target = Object.assign(new EventTarget(), {
      controller: {},
      ready: new Promise(() => {}),
      register: async () => Object.assign(new EventTarget(), {
        waiting: { postMessage: (message: { type: string }) => { document.title = message.type; } },
      }),
    });
    Object.defineProperty(navigator, 'serviceWorker', { value: target });
  });
  await openPairedPwa(page);
  await expect(page.getByTestId('pwa-update')).toContainText('有新版本');
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await expect(page.getByTestId('pwa-update')).toHaveCount(0);
  await page.goBack();
  await page.getByTestId('pwa-update-btn').click();
  await expect(page).toHaveTitle('SKIP_WAITING');
});

test('a command that is read while home is left and opened again is shown', async ({ page }) => {
  await installBridge(page);
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd === 'mobile_send_rpc' && args.request.method === 'acp_get_snapshot') {
      await new Promise<void>((done) => { win.release = done; });
    }
    return answer();
  });
  await page.goto(baseUrl);
  await page.waitForFunction(() => Boolean((window as any).release));
  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('home-screen')).toHaveCount(0);
  await page.goBack();
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toContainText('等你批准 2 项');
  await page.evaluate(() => (window as any).release());
  await expect(row).toContainText('cargo test --lib');
});

test('activity of other sessions neither hides a command nor keeps it from being shown', async ({ page }) => {
  await installBridge(page, { extraSessions: 1 });
  await patchBridge(page, async (cmd, args, answer, win) => {
    // A read takes longer than the desktop is quiet.
    if (cmd === 'mobile_send_rpc' && args.request.method === 'acp_get_snapshot') {
      await new Promise((done) => setTimeout(done, 300));
    }
    return answer();
  });
  await page.goto(baseUrl);
  const chatter = () => page.evaluate(() => {
    const item = { item_id: 'attn-1', kind: 'approval', session_id: 'acp-main', session_kind: 'acp',
      host_label: 'local', target_id: null, title: 'Authz Refactor', project_name: 'cliora', tool_id: 'claude', summary: '',
      pending_count: 2, expires_at: null, updated_at: 1765600100 };
    let count = 0;
    (window as any).chatter = setInterval(() => {
      count += 1;
      (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 100 + count,
        event: { event: 'attention_updated', data: { secret_notices: [], items: [
          { ...item, updated_at: item.updated_at + count },
          { ...item, item_id: `acp:acp-extra-1:failure-${count % 2}`, kind: 'failure', session_id: 'acp-extra-1', pending_count: 1, updated_at: item.updated_at + count },
        ] } } } });
    }, 100);
  });
  const here = page.getByTestId('conversation-row-acp-main');
  await chatter();
  await expect(here).toContainText('cargo test --lib');
  // Deliberate window: the command must stay on the screen while the desktop goes on.
  const hidden = await here.evaluate((row) => new Promise<number>((done) => {
    let count = 0;
    const timer = setInterval(() => { if (!row.textContent!.includes('cargo test --lib')) count += 1; }, 20);
    setTimeout(() => { clearInterval(timer); done(count); }, 1500);
  }));
  expect(hidden).toBe(0);

  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await expect(page.getByTestId('pending-cross-host-host-studio-attn-1')).toContainText('cargo test --lib');
});

/** Counts the frames in which the row of the main session shows `text`, from now on. */
const watchRow = (page: Page, text: string) => page.evaluate((words) => {
  const win = window as any;
  win.shown = 0;
  win.hidden = 0;
  const look = () => {
    const here = document.querySelector('[data-testid="conversation-row-acp-main"]')?.textContent ?? '';
    if (here.includes(words)) win.shown += 1; else win.hidden += 1;
    win.watch = requestAnimationFrame(look);
  };
  win.watch = requestAnimationFrame(look);
}, text);

/** Summaries wait for `win.releaseSummary` while `win.holdSummary`; after `win.moved` the main session has a later event. */
const holdSummaries = (page: Page) => patchBridge(page, async (cmd, args, answer, win) => {
  if (cmd !== 'mobile_send_rpc' || args.request.method !== 'workbench_summary') return answer();
  const moved = win.moved;
  if (win.holdSummary) await new Promise<void>((done) => { win.releaseSummary = done; });
  const result = await answer();
  if (moved) result.payload.acp_sessions[0].seq = 50;
  // The same list as in the events, so that nothing but the sequence differs.
  Object.assign(result.payload.attention[0], { item_id: 'acp:acp-main:approval' });
  return result;
});

test('a request replaced by one that looks the same hides its command at once, until the summary and the new text are here', async ({ page }) => {
  await installBridge(page);
  await holdSummaries(page);
  await replaceRequest(page);
  await page.goto(baseUrl);
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toContainText('cargo test --lib');

  // First a word about something else: the command is away only until the summary says that nothing moved.
  await page.evaluate(() => { (window as any).holdSummary = true; });
  await sayWaiting(page, false);
  await expect(row).not.toContainText('cargo test', { timeout: 300 });
  await page.waitForFunction(() => Boolean((window as any).releaseSummary));
  await page.evaluate(() => { (window as any).releaseSummary(); (window as any).releaseSummary = null; });
  await expect(row).toContainText('cargo test --lib');

  await sayWaiting(page, true);
  await expect(row).not.toContainText('cargo test', { timeout: 300 });
  await expect(row).toContainText('等你批准 2 项');
  await watchRow(page, 'cargo test');
  await page.waitForFunction(() => Boolean((window as any).releaseSummary));
  await page.evaluate(() => (window as any).releaseSummary());
  await page.waitForFunction(() => Boolean((window as any).release));
  await page.evaluate(() => (window as any).release());
  await expect(row).toContainText('git push --force');
  expect(await page.evaluate(() => (window as any).shown)).toBe(0);
});

test('a desktop that keeps speaking about nothing visible does not keep the command away', async ({ page }) => {
  await installBridge(page);
  await holdSummaries(page);
  await replaceRequest(page);
  await patchBridge(page, async (cmd, args, answer) => {
    // An answer takes longer than the desktop is quiet.
    if (cmd === 'mobile_send_rpc' && args.request.method === 'workbench_summary') await new Promise((done) => setTimeout(done, 150));
    return answer();
  });
  await page.goto(baseUrl);
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toContainText('cargo test --lib');
  await page.evaluate(() => {
    setInterval(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 9,
      event: { event: 'attention_updated', data: { secret_notices: [], items: [{ item_id: 'acp:acp-main:approval',
        kind: 'approval', session_id: 'acp-main', session_kind: 'acp', host_label: 'local', target_id: null,
        title: 'Authz Refactor', project_name: 'cliora', tool_id: 'claude', summary: '', pending_count: 2,
        expires_at: null, updated_at: 1765600100 }] } } } }), 100);
  });
  // The first words are checked one after another; then the command stays.
  await expect(row).not.toContainText('cargo test');
  await expect(row).toContainText('cargo test --lib');
  await watchRow(page, 'cargo test --lib');
  // Deliberate window: the command must stay on the screen while the desktop goes on.
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => (window as any).hidden)).toBe(0);
  // A request that is replaced meanwhile is still noticed, with the next summary.
  await page.evaluate(() => { (window as any).moved = true; });
  await page.waitForFunction(() => Boolean((window as any).release));
  await expect(row).not.toContainText('cargo test');
  await page.evaluate(() => (window as any).release());
  await expect(row).toContainText('git push --force');
});

test('a waiting session that moves all the time keeps its command and is not read without a pause', async ({ page }) => {
  await installBridge(page);
  await patchBridge(page, async (cmd, args, answer, win) => {
    const method = cmd === 'mobile_send_rpc' ? args.request.method : '';
    if (method !== 'workbench_summary' && method !== 'acp_get_snapshot') return answer();
    await new Promise((done) => setTimeout(done, 30));
    const result = JSON.parse(JSON.stringify(await answer()));
    // Every answer finds the session at a later event.
    win.seq = (win.seq ?? 50) + 1;
    if (method === 'acp_get_snapshot') result.payload.session.seq = win.seq;
    else {
      win.summaries = (win.summaries ?? 0) + 1;
      result.payload.acp_sessions[0].seq = win.seq;
      Object.assign(result.payload.attention[0], { item_id: 'acp:acp-main:approval' });
    }
    return result;
  });
  await page.goto(baseUrl);
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toContainText('cargo test --lib');
  await sayWaiting(page, false);
  await page.evaluate(() => {
    setInterval(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 9,
      event: { event: 'attention_updated', data: { secret_notices: [], items: [{ item_id: 'acp:acp-main:approval',
        kind: 'approval', session_id: 'acp-main', session_kind: 'acp', host_label: 'local', target_id: null,
        title: 'Authz Refactor', project_name: 'cliora', tool_id: 'claude', summary: '', pending_count: 2,
        expires_at: null, updated_at: 1765600100 }] } } } }), 100);
  });
  // Deliberate windows: the first checks and reads, then the time in which the command must stay.
  await page.waitForTimeout(2500);
  await watchRow(page, 'cargo test --lib');
  const before = await page.evaluate(() => (window as any).summaries);
  await page.waitForTimeout(2000);
  const seen = await page.evaluate(() => { const win = window as any; return { shown: win.shown, hidden: win.hidden, summaries: win.summaries }; });
  expect(seen.shown).toBeGreaterThan(0);
  expect(seen.hidden).toBe(0);
  expect(seen.summaries - before).toBeGreaterThan(1);
  expect(seen.summaries - before).toBeLessThanOrEqual(6);
});

test('a hidden command comes back after a summary failed, without another word of the desktop', async ({ page }) => {
  await installBridge(page);
  await holdSummaries(page);
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd === 'mobile_send_rpc' && args.request.method === 'workbench_summary' && win.failSummary) {
      win.failSummary = false;
      win.failedSummary = true;
      throw { code: 'rpc_timeout', message: 'Desktop RPC request timed out', retryable: true };
    }
    return answer();
  });
  await page.goto(baseUrl);
  const row = page.getByTestId('conversation-row-acp-main');
  await expect(row).toContainText('cargo test --lib');
  await page.evaluate(() => { (window as any).failSummary = true; });
  await sayWaiting(page, false);
  await page.waitForFunction(() => (window as any).failedSummary);
  await expect(row).not.toContainText('cargo test');
  await expect(row).toContainText('cargo test --lib', { timeout: 8000 });
});

/** A turn ends on a desktop while nobody looks. */
const finish = (page: Page, sessionId: string, options: Record<string, unknown> = {}) =>
  page.evaluate(([id, rest]) => (window as any).__MOBILE_TEST__.finishReply(id, rest), [sessionId, options] as const);
const dots = (page: Page) => page.getByTestId('home-screen').getByTestId('unread-dot');
const summaryReads = (page: Page, hostId: string) => page.evaluate((id) => (window as any).__MOBILE_TEST__.getRpcLog()
  .filter((call: any) => call.method === 'workbench_summary' && call.hostId === id).length, hostId);
async function showAll(page: Page) {
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-all').click();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('全部电脑');
}

async function leaveSettings(page: Page) {
  const home = page.getByTestId('home-screen');
  await expect(async () => {
    if (await home.count() === 0) await page.getByTestId('settings-back-btn').click({ timeout: 1000 });
    await expect(home).toBeVisible({ timeout: 300 });
  }).toPass();
}

test('a result is unread until its conversation was opened, also after a reload', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', extraSessions: 20 });
  await page.goto(baseUrl);
  const main = page.getByTestId('conversation-row-acp-main');
  await expect(page.getByTestId('conversation-row-acp-extra-20')).toBeVisible();
  await expect(dots(page)).toHaveCount(0);
  const before = await page.getByTestId(/^conversation-row-/).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-testid')));

  await finish(page, 'acp-main', { text: 'All tests pass now.' });
  await finish(page, 'acp-extra-2', { outcome: 'failed' });
  await finish(page, 'acp-extra-5', { outcome: 'cancelled' });
  await expect(dots(page)).toHaveCount(2);
  await expect(main).toHaveAccessibleName(/未读/);
  await expect(main.getByText('Authz Refactor')).toHaveCSS('font-weight', '700');
  expect(await page.getByTestId(/^conversation-row-/).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-testid')))).toEqual(before);
  await expect(page).toHaveTitle('Cliora');

  await page.getByTestId('home-filter').click();
  await page.getByTestId('home-filter-unread').click();
  await expect(page.getByTestId(/^conversation-row-/)).toHaveCount(2);
  await main.click();
  await expect(page.getByTestId('chat-screen')).toContainText('All tests pass now.');
  await page.goBack();
  await expect(main).toHaveCount(0);
  await expect(dots(page)).toHaveCount(1);

  // The marks are on the phone. The desktop of this test starts over with the page, so only the record is compared.
  const record = await page.evaluate(() => localStorage.getItem('cliora.mobile.readState.v1.host-studio')!);
  const marks = Object.values(JSON.parse(record) as Record<string, { id: string; unread: boolean }>);
  expect(marks.filter((mark) => mark.unread).map((mark) => mark.id)).toEqual(['acp-extra-2']);
  await more(page, 'read');
  await expect(dots(page)).toHaveCount(0);
  await expect(page.getByTestId('home-clear-filter')).toBeVisible();
});

test('unread marks survive a restart of the phone app and go with the computer', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', extraSessions: 2 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toBeVisible();
  await finish(page, 'acp-extra-1', { text: 'Done.' });
  await expect(dots(page)).toHaveCount(1);
  // Offline after the restart: the list and its marks come from the phone.
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (cmd === 'mobile_send_rpc') throw { code: 'host_offline', message: 'offline', retryable: true };
      const answer = await invoke(cmd, args);
      return answer?.state === 'connected' ? { ...answer, state: 'host_offline', reason: 'desktop_sleeping' } : answer;
    };
  });
  await page.reload();
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toBeVisible();
  await expect(dots(page)).toHaveCount(1);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora.mobile.readState.v1.host-studio'))).toBeNull();
});

test('renaming and a terminal that still runs are no news, a terminal that ends is', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const terminal = page.getByTestId('terminal-row-pty-hidden');
  await expect(terminal).toBeVisible();
  const emit = (event: unknown) => page.evaluate((data) => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event', payload: { host_id: 'host-studio', seq: 1, event: data },
  }), event);
  await emit({ event: 'session_meta_updated', data: { session_id: 'acp-main', custom_title: 'Renamed', archived: false } });
  await emit({ event: 'pty_output', data: { session_id: 'pty-hidden', offset: 0, data_base64: 'aGk=' } });
  await expect(page.getByTestId('conversation-row-acp-main')).toContainText('Renamed');
  await expect(dots(page)).toHaveCount(0);
  await emit({ event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } });
  await expect(terminal.getByTestId('unread-dot')).toBeVisible();
  await terminal.click();
  await expect(page.getByTestId('terminal-screen')).toBeVisible();
  await page.goBack();
  await expect(terminal).toBeVisible();
  await expect(dots(page)).toHaveCount(0);
});

test('an older desktop offers nothing about unread sessions', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', extraSessions: 3, legacyHost: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toBeVisible();
  await finish(page, 'acp-extra-1', { text: 'Done.' });
  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: {
    host_id: 'host-studio', seq: 1, event: { event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } } } }));
  await expect(page.getByTestId('terminal-row-pty-hidden')).toContainText('已结束');
  await expect(dots(page)).toHaveCount(0);
  await page.getByTestId('home-filter').click();
  await expect(page.getByTestId('home-filter-all')).toBeVisible();
  await expect(page.getByTestId('home-filter-unread')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('home-more-btn').click();
  await expect(page.getByTestId('home-more-btn-search')).toBeVisible();
  await expect(page.getByTestId('home-more-btn-read')).toHaveCount(0);
});

test('all computers: ten sessions of each in one list, remembered, and each goes on by itself', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, extraSessions: 9, hostBSessions: 10 });
  await page.goto(baseUrl);
  const rows = page.getByTestId(/^conversation-row-/);
  await expect(rows).toHaveCount(10);
  // One computer in view: the others are not read.
  expect(await summaryReads(page, 'host-macmini')).toBe(0);
  await showAll(page);
  await expect(rows).toHaveCount(20);
  await expect(page.getByTestId('conversation-row-acp-extra-1')).toContainText('Studio-Linux');
  const far = page.getByTestId('conversation-row-host-macmini-acp-extra-1');
  await expect(far).toContainText('MacMini-Build');
  await assertNoHorizontalOverflow(page, 'all computers');
  await page.reload();
  await expect(rows).toHaveCount(20);

  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: {
    hostId: 'host-studio', hostName: 'Studio-Linux', state: 'host_offline', activeTransport: null, activeEndpoint: null,
    permission: 'control', allowPersistentRules: false, sessionBindingId: null, reason: 'desktop_sleeping',
    attemptCount: 0, lastConnectedAt: 1, routeAttempts: [],
  } }));
  await expect(page.getByTestId('home-computer-host-studio')).toContainText(/Studio-Linux 离线 · 同步于 \d/);
  await expect(rows).toHaveCount(20);
  await finish(page, 'acp-extra-1', { hostId: 'host-macmini', text: 'Built.' });
  await expect(far.getByTestId('unread-dot')).toBeVisible();
  await expect(dots(page)).toHaveCount(1);

  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('MacMini-Build');
  await expect(rows).toHaveCount(10);
  await expect(page.getByTestId('conversation-row-acp-extra-1').getByTestId('unread-dot')).toBeVisible();
});

test('other computers are read at most every four seconds, and only while the list is on the screen', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, hostBSessions: 2 });
  await page.clock.install();
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await showAll(page);
  await page.clock.runFor(100);
  await expect.poll(() => summaryReads(page, 'host-macmini')).toBe(1);
  for (let i = 0; i < 5; i += 1) await finish(page, 'acp-extra-1', { hostId: 'host-macmini', text: `Step ${i}` });
  await page.clock.runFor(3500);
  expect(await summaryReads(page, 'host-macmini')).toBe(1);
  await page.clock.runFor(1000);
  await expect.poll(() => summaryReads(page, 'host-macmini')).toBe(2);
  await page.getByTestId('home-settings-btn').click();
  await finish(page, 'acp-extra-1', { hostId: 'host-macmini', text: 'Unseen' });
  await page.clock.runFor(20_000);
  expect(await summaryReads(page, 'host-macmini')).toBe(2);
});

test('a computer that is turned off, revoked or removed leaves the list at once', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, hostBSessions: 2 });
  await patchBridge(page, async (cmd, args, answer, win) => {
    if (cmd !== 'mobile_set_host_enabled') return answer();
    const { hosts } = await win.__CLIORA_MOBILE_BRIDGE__.invoke('mobile_list_hosts');
    return { ...hosts.find((host: any) => host.hostId === args.hostId), enabled: args.enabled };
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await showAll(page);
  const far = page.getByTestId(/^conversation-row-host-macmini-/);
  await expect(far).toHaveCount(2);
  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: {
    hostId: 'host-macmini', hostName: 'MacMini-Build', state: 'host_offline', activeTransport: null, activeEndpoint: null,
    permission: 'readonly', allowPersistentRules: false, sessionBindingId: null, reason: 'device_revoked',
    attemptCount: 0, lastConnectedAt: 1, routeAttempts: [],
  } }));
  await expect(far).toHaveCount(0);
  await expect(page.getByTestId('home-computer-host-macmini')).toContainText('已取消');
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();

  await page.reload();
  await expect(far).toHaveCount(2);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-macmini').click();
  await page.getByTestId('settings-host-enabled').click();
  await expect(page.getByTestId('settings-host-enabled')).toHaveAttribute('aria-checked', 'false');
  await leaveSettings(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(far).toHaveCount(0);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-macmini').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-host-host-macmini')).toHaveCount(0);
  await leaveSettings(page);
  // One computer is left, and the page is the one it always was.
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page.getByTestId('conversation-row-acp-main')).not.toContainText('Studio-Linux');
  await page.getByTestId('host-switcher-pill').click();
  await expect(page.getByTestId('host-switcher-add-btn')).toBeVisible();
  await expect(page.getByTestId('host-switch-all')).toHaveCount(0);
});

test('a session of another computer opens there; one that cannot be reached leaves everything in place', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, hostBSessions: 2 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await showAll(page);
  const far = page.getByTestId('conversation-row-host-macmini-acp-extra-2');
  await expect(far).toBeVisible();
  await page.evaluate(() => {
    const win = window as any;
    const away = { hostId: 'host-macmini', hostName: 'MacMini-Build', state: 'host_offline', activeTransport: null,
      activeEndpoint: null, permission: 'readonly', allowPersistentRules: false, sessionBindingId: null,
      reason: 'desktop_sleeping', attemptCount: 0, lastConnectedAt: 1, routeAttempts: [] };
    const invoke = win.__CLIORA_MOBILE_BRIDGE__.invoke;
    win.selected = [];
    win.away = true;
    win.__CLIORA_MOBILE_BRIDGE__.invoke = async (cmd: string, args: any) => {
      if (cmd === 'mobile_select_host') win.selected.push(args.hostId);
      return win.away && cmd === 'mobile_connect' && args.hostId === 'host-macmini' ? away : invoke(cmd, args);
    };
    win.__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: away });
  });
  await expect(page.getByTestId('home-computer-host-macmini')).toContainText('MacMini-Build 离线 · 同步于');
  await far.click();
  await expect(page.getByRole('status').filter({ hasText: '无法连接 MacMini-Build' })).toBeVisible();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  expect(await page.evaluate(() => (window as any).selected)).toEqual([]);
  await page.evaluate(() => { (window as any).away = false; });
  await far.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  expect(await page.evaluate(() => (window as any).selected)).toEqual(['host-macmini']);
  await page.goBack();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('全部电脑');
  await expect(page.getByTestId('conversation-row-host-studio-acp-main')).toBeVisible();
});

test('the search over all computers finds sessions by name on each and says whose history it reads', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, extraSessions: 2, hostBSessions: 3 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await showAll(page);
  await expect(page.getByTestId('conversation-row-host-macmini-acp-extra-1')).toBeVisible();
  await page.getByTestId('home-search-btn').click();
  await page.getByTestId('search-input').fill('flaky upload');
  await expect(page.getByTestId('search-open').getByTestId(/^conversation-row-/)).toHaveCount(2);
  await expect(page.getByTestId('search-history-of')).toContainText('Studio-Linux');
  await page.getByTestId('conversation-row-host-macmini-acp-extra-1').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('search-input')).toHaveValue('flaky upload');
});

/** Records every system notification as [title, body]. */
const watchNotices = (page: Page) => page.addInitScript(() => {
  const win = window as any;
  win.shown = [];
  win.Notification = class {
    static permission = 'granted';
    static requestPermission = () => Promise.resolve('granted');
    constructor(title: string, options: { body: string }) { win.shown.push([title, options.body]); }
  };
});
const notices = (page: Page): Promise<string[][]> => page.evaluate(() => (window as any).shown);
const completions = async (page: Page) => (await notices(page)).filter(([, body]) => body.includes('任务已完成'));

test('a conversation that is not open reminds once when it completes, never when it was stopped', async ({ page }) => {
  await watchNotices(page);
  const { desktop } = await openPairedPwa(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  desktop.finishReply('acp-main', { text: 'done' });
  await expect.poll(() => completions(page)).toEqual([['Cliora · Studio-Linux', '任务已完成']]);
  await expect(page.getByTestId('mobile-toast')).toContainText('Studio-Linux · 任务已完成');

  // The same turn again, then one that the user stopped.
  desktop.emitRemote({ event: 'attention_updated', data: { items: [], secret_notices: [] } });
  desktop.finishReply('acp-main', { text: 'half', outcome: 'cancelled' });
  // Deliberate window, longer than the pause between two summaries, in which nothing may appear.
  await page.waitForTimeout(4600);
  expect(await completions(page)).toHaveLength(1);
});

test('a muted session is marked at home, completes in silence and still asks', async ({ page }) => {
  await watchNotices(page);
  let restored = false;
  const { desktop } = await openPairedPwa(page, (summary) => {
    if (restored) summary.acp_sessions[0].id = 'acp-restored';
  });
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-menu-btn').click();
  const mute = page.getByTestId('menu-action-mute');
  await expect(mute).toContainText('批准和回答仍会提醒');
  await mute.click();
  await expect(mute).toHaveAttribute('aria-checked', 'true');
  await closeSheet(page, 'session-menu-sheet');
  await page.getByTestId('chat-back-btn').click();
  await expect(page.getByTestId('conversation-row-acp-main')).toContainText('已静音');

  // Deliberate window, longer than the pause between two summaries, in which no completion may appear.
  desktop.finishReply('acp-main', { text: 'done' });
  await page.waitForTimeout(4600);
  expect(await completions(page)).toEqual([]);
  const before = (await notices(page)).length;
  const word = (kind: string, id = 'acp-main') => desktop.emitRemote({ event: 'attention_updated', data: { items: [{
    item_id: `${id}:${kind}`, kind, session_id: id, session_kind: 'acp', title: 'x', pending_count: 1, updated_at: 1,
  }], secret_notices: [] } });
  word('failure');
  word('approval');
  await expect.poll(async () => (await notices(page)).slice(before)).toEqual([['Cliora · Studio-Linux', '等待权限审批']]);

  // The desktop restarts and continues the conversation under another id.
  restored = true;
  await page.reload();
  await expect(page.getByTestId('conversation-row-acp-restored')).toContainText('已静音');
  word('failure', 'acp-restored');
  word('answer', 'acp-restored');
  await expect.poll(() => notices(page)).toEqual([['Cliora · Studio-Linux', '等待表单 / 回答']]);
});

test('a muted terminal is marked at home, ends in silence and leaves nothing behind', async ({ page }) => {
  await watchNotices(page);
  let listed = true;
  const { desktop, hostId } = await openPairedPwa(page, (summary) => {
    if (!listed) summary.pty_sessions = [];
  });
  const row = page.getByTestId('terminal-row-pty-hidden');
  const exit = () => desktop.emitRemote({ event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 2 } });
  const failures = async () => (await notices(page)).filter(([, body]) => body.includes('失败'));
  await row.click();
  await page.getByTestId('terminal-more-btn').click();
  const mute = page.getByTestId('terminal-mute');
  await expect(mute).toContainText('批准和回答仍会提醒');
  await mute.click();
  await expect(mute).toHaveAttribute('aria-checked', 'true');
  await closeSheet(page, 'terminal-more-sheet');
  await page.getByTestId('terminal-back').click();
  await expect(row).toContainText('已静音');
  exit();
  desktop.emitRemote({ event: 'pty_exit', data: { session_id: 'pty-other', exit_code: 2 } });
  await expect.poll(failures).toHaveLength(1);

  await page.reload();
  await expect(row).toContainText('已静音');
  const kept = () => page.evaluate((id) => localStorage.getItem(`cliora.mobile.notifications.muted.${id}`), hostId);
  expect(await kept()).toContain('pty-hidden');
  listed = false;
  await page.reload();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect.poll(kept).toBeNull();
});

test('a muted session of another computer that waits says so', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', hostBPending: true, hostBPermission: 'control' });
  await page.addInitScript(() => localStorage.setItem('cliora.mobile.notifications.muted.host-macmini',
    JSON.stringify([{ key: 'native-b', id: 'acp-hostb-1' }])));
  await page.goto(baseUrl);
  await expect(page.locator('[data-testid^="pending-cross-host-host-macmini-"]')).toContainText('已静音');
  await expect(page.getByTestId('conversation-row-acp-main')).not.toContainText('已静音');
});

test('a push for a terminal opens the terminal, also from a desktop that does not say what it is', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  for (const kind of ['&sessionKind=pty', '&sessionKind=acp', '']) {
    await page.goto(`${baseUrl}/?hostId=host-studio&sessionId=pty-hidden${kind}`);
    await expect(page.getByTestId('terminal-screen')).toBeVisible();
  }
  await page.goto(`${baseUrl}/?hostId=host-studio&sessionId=acp-main`);
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});
