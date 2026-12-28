import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, test } from './fixtures';

test('R2 & R3: project file tree, syntax-highlighted code viewer & chat code block, binary notice, and snippet insert', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    timeline: [
      {
        kind: 'message',
        id: 'm-code-1',
        role: 'agent',
        text: 'Here is the Rust handler:\n\n```rust\npub fn check_policy(ok: bool) -> bool {\n    ok\n}\n```',
        truncated: false,
        turnId: 'turn-code',
        subagent: null,
      },
    ],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  // R3: fenced code block in chat renders syntax highlight spans
  await expect(page.locator('[data-testid="chat-scroll-container"] [class*="tok-"]').first()).toBeVisible();

  // Seed existing draft so we verify snippet insert appends without overwriting
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('Existing note:');

  // R2: open project files from session More menu
  await page.getByTestId('chat-menu-btn').click();
  await page.getByTestId('menu-action-files').click();
  await expect(page.getByTestId('workspace-files-tree')).toBeVisible();
  await expect(page.getByTestId('files-entry-src')).toBeVisible();
  await expect(page.getByTestId('files-entry-.env.example')).toHaveCount(0);

  // Toggle hidden files
  await page.getByTestId('files-more').click();
  await page.getByTestId('files-more-hidden').click();
  await expect(page.getByTestId('files-entry-.env.example')).toBeVisible();

  // Enter src/ directory and check binary file notice
  await page.getByTestId('files-entry-src').click();
  await expect(page.getByTestId('files-entry-src/authz.rs')).toBeVisible();
  await page.getByTestId('files-entry-src/logo.png').click();
  await expect(page.getByTestId('files-viewer-binary')).toBeVisible();
  await page.getByTestId('files-viewer-back-btn').click().catch(async () => {
    await page.getByRole('button', { name: '返回' }).first().click();
  });

  // Open Rust source file, verify syntax highlight tokens, select lines 1..2, insert to draft
  await page.getByTestId('files-entry-src/authz.rs').click();
  await expect(page.getByTestId('workspace-file-viewer')).toBeVisible();
  await expect(page.locator('[data-testid="files-viewer-lines"] [class*="tok-"]').first()).toBeVisible();
  await page.getByTestId('files-code-line-1').click();
  await page.getByTestId('files-code-line-2').click();
  await page.getByTestId('files-insert-selection-btn').click();

  await expect(composer).toBeVisible();
  const draftVal = await composer.inputValue();
  expect(draftVal).toContain('Existing note:');
  expect(draftVal).toContain('src/authz.rs');
  expect(draftVal).toContain('pub struct AuthPolicy');
  await assertNoHorizontalOverflow(page, 'r2-r3-files-390');
});

test('R4: context usage >=70% hint, session fork navigation, and killing a running sub-terminal', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    snapshot: {
      info: {
        title: 'Authz Refactor',
        updatedAt: '2026-12-28T10:00:00.000Z',
        usage: { used: 156000, size: 200000 },
      },
      agent: {
        protocolVersion: 1,
        agentInfo: null,
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true },
        loadSession: false,
        authMethods: [],
        systemPrompt: { append: false, override: false },
        logout: false,
      },
      terminals: [
        {
          terminalId: 'term-run-1',
          command: 'cargo test --workspace',
          cwd: '/srv/project/cliora',
          output: 'running 42 tests...',
          truncated: false,
          released: false,
          agentOwned: false,
          exit: null,
          capabilities: [],
        },
      ],
    },
    timeline: [
      {
        kind: 'tool',
        id: 'tool-term-run-1',
        callId: 'call-term-run-1',
        title: 'Run workspace tests',
        toolKind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'term-run-1' }],
        locations: [],
        rawInput: '{"command":"cargo test --workspace"}',
        output: null,
        capabilities: ['cancel'],
        turnId: 'turn-run',
        subagent: null,
        permission: null,
      },
    ],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  // Open running tool step detail and terminate its sub-terminal
  const toggle = page.locator('[data-testid^="process-toggle-"]').last();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  await page.getByTestId('process-step-tool-term-run-1').click();
  const killBtn = page.getByTestId('step-kill-terminal-term-run-1');
  await expect(killBtn).toBeVisible();
  await killBtn.click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'acp_kill_terminal' && c.params.terminal_id === 'term-run-1'),
      ),
    )
    .toBe(true);
  await page.keyboard.press('Escape');

  // Session menu shows 78% context usage + compact suggestion, and forks directly into new session
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('session-menu-sheet')).toContainText('78%');
  await expect(page.getByTestId('menu-action-compact')).toContainText('78%');
  await page.getByTestId('menu-action-fork').click();

  await expect(page.getByTestId('chat-title')).toContainText('Fork · Authz Refactor');
  await assertNoHorizontalOverflow(page, 'r4-fork-390');
});

test('R5: cross-session and cross-host continuous pending approval flow skips Prompt Secrets and hides while typing', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'permissions',
    extraSessions: 1,
    extraWaiting: 1,
    hostBPermission: 'control',
    hostBPending: true,
    includeSecretNotice: true,
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    const win = window as any;
    win.__VIBRATE_LOG__ = [];
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: (pattern: any) => {
        win.__VIBRATE_LOG__.push(pattern);
        return true;
      },
    });
  });
  await page.goto(baseUrl);

  // Open first waiting session (acp-main has 2 permissions)
  await page.getByTestId('pending-item-attn-1').click();
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-perm-1').click();
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-perm-2').click();

  // R8 haptics fired on approval submit
  expect(await page.evaluate(() => (window as any).__VIBRATE_LOG__.length)).toBeGreaterThanOrEqual(2);

  // Next pending bar appears pointing to active host's second pending session (acp-extra-1)
  const nextBar = page.getByTestId('chat-next-pending-bar');
  await expect(nextBar).toBeVisible();
  await expect(nextBar).toContainText('Fix the flaky upload test');

  // Typing into composer hides the bar; clearing brings it back
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('hold on');
  await expect(nextBar).toHaveCount(0);
  await composer.fill('');
  await expect(nextBar).toBeVisible();

  // Jump to acp-extra-1 without returning to Home
  await page.getByTestId('chat-next-pending-btn').click();
  await expect(page.getByTestId('chat-title')).toContainText('Fix the flaky upload test');
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-acp-extra-1').click();

  // Next pending bar now points across hosts to MacMini-Build
  await expect(nextBar).toBeVisible();
  await expect(nextBar).toContainText('MacMini-Build');
  await page.getByTestId('chat-next-pending-btn').click();

  // Switched host and opened MacMini-Build's pending session
  await expect(page.getByTestId('chat-title')).toContainText('Release Pipeline Check');
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-hostb-1').click();

  // All actionable approvals complete (Prompt Secrets never become a target)
  await expect(page.getByTestId('chat-next-pending-bar')).toHaveCount(0);
});

test('R6: chat draft and unsaved Diff inline note persist across reload and purge on host removal', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  // Write chat draft
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('Remember to check retry backoff');

  // Open Changes -> Diff -> write unsaved inline review note without saving
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();
  await page.locator('[data-testid^="changes-diff-row-"]').first().click();
  const noteInput = page.locator('[data-testid="changes-comment-editor"] textarea');
  await expect(noteInput).toBeVisible();
  await noteInput.fill('Unsaved diff note survives reload');

  // Reload page completely and verify both chat draft & unsaved diff note survive
  await page.reload();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Remember to check retry backoff');
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.locator('[data-testid="changes-comment-editor"] textarea')).toHaveValue(
    'Unsaved diff note survives reload',
  );

  // Remove Studio-Linux host -> local drafts and unsaved diff notes for that host are purged
  await page.goto(baseUrl);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await page.getByTestId('settings-host-host-studio').click();
  await page.getByTestId('settings-host-remove').click();
  await page.getByTestId('settings-remove-confirm').click();
  await expect(page.getByTestId('settings-host-host-studio')).toHaveCount(0);

  const residual = await page.evaluate(() => ({
    drafts: Object.keys(localStorage).filter((k) => k.includes('host-studio')),
    notes: localStorage.getItem('cliora.mobile.noteDrafts.v1') || '',
  }));
  expect(residual.drafts).toEqual([]);
  expect(residual.notes).not.toContain('host-studio');
});

test('R7: terminal font size persists across reload, scrollback search locates matches, and command history stays in memory', async ({
  page,
}) => {
  const longOutput = [
    ...Array.from({ length: 120 }, (_, i) => `log line ${i + 1}`),
    'ERROR_MARKER_99: connection reset by peer',
    'ready> ',
  ].join('\r\n');

  await installBridge(page, {
    pendingMode: 'none',
    rpcResults: {
      pty_replay: {
        kind: 'pty_replay',
        payload: {
          session_id: 'pty-hidden',
          data_base64: Buffer.from(longOutput, 'utf8').toString('base64'),
          start_offset: 0,
          end_offset: longOutput.length,
          cols: 80,
          rows: 24,
          truncated: false,
          owner: { kind: 'this_mobile' },
        },
      },
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-screen')).toBeVisible();

  // Increase font size from 13 to 16
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-font-larger').click();
  await page.getByTestId('terminal-font-larger').click();
  await page.getByTestId('terminal-font-larger').click();
  await expect(page.getByTestId('terminal-font-size')).toHaveText('16');

  // Open buffer search from More menu and find ERROR_MARKER_99
  await page.getByTestId('terminal-find-btn').click();
  await page.getByTestId('terminal-search-input').fill('ERROR_MARKER_99');
  await expect(page.getByTestId('terminal-search-count')).toContainText('1/1');
  await page.getByTestId('terminal-search-close').click();

  // Send two commands and verify in-memory history refills without persisting to localStorage
  const input = page.getByTestId('terminal-input');
  await input.fill('cargo test --lib');
  await page.getByTestId('terminal-send').click();
  await input.fill('git status -sb');
  await page.getByTestId('terminal-send').click();

  await page.getByTestId('terminal-history-btn').click();
  await expect(page.getByTestId('terminal-history-sheet')).toContainText('git status -sb');
  await expect(page.getByTestId('terminal-history-sheet')).toContainText('cargo test --lib');
  await page.getByTestId('terminal-history-item-1').click();
  await expect(input).toHaveValue('cargo test --lib');

  const persistedHistoryLeak = await page.evaluate(() =>
    JSON.stringify(localStorage).includes('cargo test --lib'),
  );
  expect(persistedHistoryLeak).toBe(false);

  // Reload and verify font size stays 16
  await page.reload();
  await page.getByTestId('terminal-row-pty-hidden').click();
  await page.getByTestId('terminal-more-btn').click();
  await expect(page.getByTestId('terminal-font-size')).toHaveText('16');
});

test('R8: shortcuts, share_target, Wake Lock, App Badge 0->N->0, and pushsubscriptionchange auto-resync', async ({
  page,
}) => {
  // 1. Shortcut ?action=search opens SearchScreen and cleans URL
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(`${baseUrl}/?action=search`);
  await expect(page.getByTestId('search-input')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');

  // 2. Share Target pre-fills NewChatSheet draft, drops javascript: URL, cleans URL
  await page.goto(`${baseUrl}/?share_title=Triage&share_text=Inspect+auth+bug&share_url=javascript:alert(1)`);
  await expect(page.getByTestId('new-chat-prompt-input')).toBeVisible();
  const sharedVal = await page.getByTestId('new-chat-prompt-input').inputValue();
  expect(sharedVal).toContain('Triage');
  expect(sharedVal).toContain('Inspect auth bug');
  expect(sharedVal).not.toContain('javascript:');
  expect(new URL(page.url()).search).toBe('');

  // 3. Appearance Screen Wake Lock toggle acquires wakeLock when a session is running
  await installBridge(page, { pendingMode: 'none', sessionState: 'running' });
  await page.addInitScript(() => {
    const win = window as any;
    win.__WAKE_LOCK__ = { requests: 0, releases: 0 };
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async () => {
          win.__WAKE_LOCK__.requests += 1;
          return {
            released: false,
            release: async () => {
              win.__WAKE_LOCK__.releases += 1;
            },
            addEventListener() {},
            removeEventListener() {},
          };
        },
      },
    });
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-appearance').click();
  const wakeToggle = page.getByTestId('settings-wake-lock-toggle');
  await expect(wakeToggle).toHaveAttribute('aria-checked', 'false');
  await wakeToggle.click();
  await expect(wakeToggle).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => page.evaluate(() => (window as any).__WAKE_LOCK__.requests)).toBeGreaterThanOrEqual(1);

  // 4. pushsubscriptionchange pending marker auto-syncs subscription to desktop on boot without opening settings
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    localStorage.setItem(
      'cliora.mobile.notifications.pushOwner',
      JSON.stringify({
        hostId: 'host-studio',
        hostName: 'Studio-Linux',
        endpoint: 'https://push.example/old-1',
        confirmed: true,
      }),
    );
    localStorage.setItem(
      'cliora.mobile.pushResyncPending',
      JSON.stringify({ pending: true, resubscribed: true, changedAt: Date.now() }),
    );
    (window as any).Notification = { permission: 'granted', requestPermission: () => Promise.resolve('granted') };
    const sub = {
      endpoint: 'https://push.example/rotated-2',
      options: { applicationServerKey: null },
      getKey: () => new Uint8Array([7, 8, 9]).buffer,
      unsubscribe: async () => true,
    };
    const reg = { pushManager: { getSubscription: async () => sub } };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(reg),
        getRegistration: async () => reg,
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });
  await page.goto(baseUrl);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some(
            (c: any) =>
              c.method === 'web_push_subscribe'
              && c.hostId === 'host-studio'
              && c.params.endpoint === 'https://push.example/rotated-2',
          ),
      ),
    )
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('cliora.mobile.pushResyncPending')))
    .toBeNull();

  // 5. App badge transitions N -> 0 when pending approvals clear
  await installBridge(page, { pendingMode: 'permissions' });
  await page.addInitScript(() => {
    const win = window as any;
    win.__BADGE_SEQ__ = [];
    (navigator as any).setAppBadge = (n: number) => {
      win.__BADGE_SEQ__.push(n);
      return Promise.resolve();
    };
    (navigator as any).clearAppBadge = () => {
      win.__BADGE_SEQ__.push(0);
      return Promise.resolve();
    };
  });
  await page.goto(baseUrl);
  await expect.poll(() => page.evaluate(() => (window as any).__BADGE_SEQ__.at(-1))).toBe(1);
  await page.getByTestId('pending-item-attn-1').click();
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-perm-1').click();
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-perm-2').click();
  await page.getByTestId('chat-back-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).__BADGE_SEQ__.at(-1))).toBe(0);
});

test('R8: opening Notification Settings after background push resync failure clears stale failure and pending marker once readPush confirms', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const win = window as any;
    let subscribeAttempts = 0;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const origInvoke = bridge.invoke.bind(bridge);
    bridge.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === 'mobile_send_rpc' && args.request?.method === 'web_push_subscribe') {
        subscribeAttempts += 1;
        win.__PUSH_SUB_ATTEMPTS__ = subscribeAttempts;
        if (subscribeAttempts === 1) {
          throw { code: 'internal_error', message: 'transient_desktop_error' };
        }
      }
      return origInvoke(cmd, args);
    };

    localStorage.setItem(
      'cliora.mobile.notifications.pushOwner',
      JSON.stringify({
        hostId: 'host-studio',
        hostName: 'Studio-Linux',
        endpoint: 'https://push.example/rotated-3',
        confirmed: true,
      }),
    );
    localStorage.setItem(
      'cliora.mobile.pushResyncPending',
      JSON.stringify({ pending: true, resubscribed: true, changedAt: Date.now() }),
    );
    (window as any).Notification = { permission: 'granted', requestPermission: () => Promise.resolve('granted') };
    const sub = {
      endpoint: 'https://push.example/rotated-3',
      options: { applicationServerKey: null },
      getKey: () => new Uint8Array([7, 8, 9]).buffer,
      unsubscribe: async () => true,
    };
    const reg = { pushManager: { getSubscription: async () => sub } };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(reg),
        getRegistration: async () => reg,
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });

  await page.goto(baseUrl);
  // Wait for background syncWebPushIfNeeded to attempt and fail once
  await expect.poll(() => page.evaluate(() => (window as any).__PUSH_SUB_ATTEMPTS__ ?? 0)).toBe(1);
  // Pending marker remains until confirmed
  expect(await page.evaluate(() => localStorage.getItem('cliora.mobile.pushResyncPending'))).not.toBeNull();

  // Open Settings -> Notifications: readPush automatically retries web_push_subscribe and succeeds
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-notifications').click();

  await expect.poll(() => page.evaluate(() => (window as any).__PUSH_SUB_ATTEMPTS__ ?? 0)).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId('settings-webpush-toggle-btn')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('webpush-resync-failed')).toHaveCount(0);
  await expect(page.getByTestId('webpush-unconfirmed')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('cliora.mobile.pushResyncPending')))
    .toBeNull();
});

test('R9: offline read-only session snapshot cache survives offline reload, persists streamed acp_event turns, locks writes, and wipes when disabled', async ({
  page,
}) => {
  // Step 1: Online session sync & open conversation to cache its tail snapshot
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-scroll-container')).toContainText('Analysis paragraph 1');

  // Stream a new live turn via acp_event while staying on the conversation (never leaving/re-entering)
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST__.emitEvent({
      kind: 'remote_event',
      payload: {
        host_id: 'host-studio',
        seq: 50,
        event: {
          event: 'acp_event',
          data: {
            session_id: 'acp-main',
            payload: {
              sessionId: 'acp-main',
              seq: 50,
              kind: 'chunk',
              messageId: 'm-streamed-live-1',
              role: 'agent',
              text: 'Streamed subway conclusion 42',
              truncated: false,
              turnId: 'turn-live-50',
              subagent: null,
            },
          },
        },
      },
    });
  });
  await expect(page.getByTestId('chat-scroll-container')).toContainText('Streamed subway conclusion 42');

  // Verify cache written to localStorage
  const cachedKeyPresent = await page.evaluate(
    () => localStorage.getItem('cliora.mobile.offlineSessions.v1.host-studio') !== null,
  );
  expect(cachedKeyPresent).toBe(true);

  // Step 2: Cold launch while offline immediately (without leaving chat first) -> streamed turn must be persisted
  await installBridge(page, { pendingMode: 'none', initialOffline: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('home-offline-cache-strip')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();

  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-offline-strip')).toContainText('离线缓存');
  await expect(page.getByTestId('chat-scroll-container')).toContainText('Analysis paragraph 1');
  await expect(page.getByTestId('chat-scroll-container')).toContainText('Streamed subway conclusion 42');
  await expect(page.getByTestId('chat-composer-input')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'r9-offline-chat-390');

  // Step 3: Turn off offline cache in Settings -> Device & Backup -> cache immediately wiped
  await page.getByTestId('chat-back-btn').click();
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-device').click();
  const offlineToggle = page.getByTestId('settings-offline-cache-toggle');
  await expect(offlineToggle).toHaveAttribute('aria-checked', 'true');
  await offlineToggle.click();
  await expect(offlineToggle).toHaveAttribute('aria-checked', 'false');

  const cleared = await page.evaluate(
    () => localStorage.getItem('cliora.mobile.offlineSessions.v1.host-studio'),
  );
  expect(cleared).toBeNull();
});
