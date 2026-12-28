import { addMac, assertNoHorizontalOverflow, baseUrl, expect, installBridge, openPairedPwa, test } from './fixtures';

test('pairing a second desktop clears the first desktop’s archive filter', async ({ page }) => {
  const { hostId: firstId } = await openPairedPwa(page, (summary) => {
    summary.acp_sessions.push({ ...summary.acp_sessions[0], id: 'old', archived: true });
  });
  await page.getByTestId('home-filter-archived').click();
  await expect(page.getByTestId('conversation-row-old')).toBeVisible();
  await addMac(page, () => {});
  await expect(page.getByTestId('conversation-row-mac-session')).toBeVisible();
  await expect(page.getByTestId('conversation-row-old')).toHaveCount(0);
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-' + firstId).click();
  await expect(page.getByTestId('conversation-row-old')).toBeVisible();
  await page.getByTestId('home-filter-all').click();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-mac-session')).toHaveCount(0);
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
  await page.getByTestId('home-refresh-sessions').click();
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
  await expect(retry).toContainText('同步失败');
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
  await expect(page.getByTestId('home-empty-sessions')).toBeVisible();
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

test('2-level Home IA: Host Switcher pill, Settings gear, Pending Approvals strip, Prompt Secrets redline, zero bottom tabs & zero PTY', async ({
  page,
}) => {
  await installBridge(page, { includeSecretNotice: true });
  await page.goto(baseUrl);

  await expect(page.getByTestId('home-screen')).toBeVisible();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page.getByTestId('home-settings-btn')).toBeVisible();
  await expect(page.getByTestId('home-new-chat-fab')).toBeVisible();

  // No bottom 3-tab bar, no PTY terminal rows
  await expect(page.locator('nav[role="tablist"]')).toHaveCount(0);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-pty-hidden')).toHaveCount(0);

  // Pinned Pending Approvals strip + read-only Prompt Secrets notice (zero approve buttons!)
  const strip = page.getByTestId('pending-approvals-strip');
  await expect(strip).toBeVisible();
  const secretCard = page.getByTestId('secret-readonly-notice');
  await expect(secretCard).toBeVisible();
  await expect(secretCard).toContainText('PROD_API_KEY');
  await expect(secretCard.locator('button')).toHaveCount(0);

  await assertNoHorizontalOverflow(page, 'home-390');
});

test('R6: Overview panel online quota/usage/history + 1-tap restore, and host-isolated offline cache', async ({
  page,
}) => {
  // Online flow
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-screen')).toBeVisible();

  // Quota tab distinguishes ok / unsupported / error+retry
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-codex')).toContainText(/不支持/);
  await expect(page.getByTestId('overview-quota-retry-gemini')).toBeVisible();
  await page.getByTestId('overview-quota-retry-gemini').click();

  // Usage tab switches 7d -> 30d
  await page.getByTestId('overview-tab-usage').click();
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('42');
  await page.getByTestId('overview-usage-30d').click();
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('120');

  // History tab search -> detail -> 1-tap restore opens NewChatSheet with resume banner
  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('overview-history-search').fill('Authz');
  await page.getByTestId('overview-history-item-hist-1').click();
  await expect(page.getByTestId('overview-history-messages')).toContainText('Completed audit cleanly');
  await page.getByTestId('overview-history-restore-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
  await expect(page.getByTestId('new-chat-resume-banner')).toContainText('Authz Migration Session');

  // Offline flow: hostA has cache, hostB has NO cache (strict host isolation)
  await installBridge(page, {
    pendingMode: 'none',
    initialOffline: true,
    overviewCachedHosts: ['host-studio'],
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-offline-banner')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();

  // Switch to host-macmini (uncached) -> shows offline empty state, zero data leaked from host-studio
  await page.getByTestId('overview-back-btn').click();
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-offline-empty')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toHaveCount(0);
});
