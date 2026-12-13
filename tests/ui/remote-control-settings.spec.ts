import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * T4 Playwright E2E coverage (synthetic Tauri IPC):
 * - Desktop Settings `mobile` category (`RemoteControlSettings.tsx`): service/keep-awake switches,
 *   host/port save, persistent-rules security lock & Prompt Secrets red-line notice,
 *   LAN/Tailscale/Tunnel/Self-Hosted Relay settings, QR SVG + text pairing sub-view,
 *   device readonly/control switching & destructive revocation confirm, Webhook/ntfy/Bark CRUD
 *   and test send, and remote audit log viewer.
 * - Desktop Workbench live sync: externally created PTY sessions (`cliora:session-created`),
 *   PTY width ownership (`cliora:session-grid` + reclaim), and ACP checkpoint/worktree revert
 *   refresh (`cliora:acp-worktree-changed`).
 */

type MobileMockOptions = {
  enabled?: boolean;
  pendingSecretApprovals?: number;
  ptySessions?: Array<Record<string, unknown>>;
  initialPtyGrids?: Array<{
    session_id: string;
    cols: number;
    rows: number;
    owner: { mode: 'desktop' } | { mode: 'mobile'; device_id: string };
  }>;
};

async function installMobileRemoteHarness(page: Page, options: MobileMockOptions = {}) {
  await page.addInitScript((opts: MobileMockOptions) => {
    const win = window as unknown as Record<string, any>;
    const internals = win.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') return;

    const origInvoke = internals.invoke.bind(internals);
    const origTransform = internals.transformCallback.bind(internals);

    const callbackMap = new Map<number, (event: { payload: unknown }) => void>();
    const eventListeners = new Map<string, Set<number>>();

    internals.transformCallback = (cb: (event: { payload: unknown }) => void) => {
      const id = origTransform(cb);
      callbackMap.set(id, cb);
      return id;
    };

    const emitEvent = (eventName: string, payload: unknown) => {
      const ids = eventListeners.get(eventName);
      if (!ids) return;
      for (const id of ids) {
        callbackMap.get(id)?.({ payload });
      }
    };

    const config = {
      enabled: Boolean(opts.enabled ?? false),
      bindPort: 37219,
      keepAwake: false,
      allowPersistentRules: false,
      hostName: 'Studio-Linux',
      hostId: 'host-0123456789abcdef',
      hostPubkeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      tunnelUrl: '',
      relayUrl: '',
      relayRoomId: '',
      hasRelayToken: false,
      notifyAlwaysExternal: false,
      updatedAt: 1765600000,
    };

    let ticketSeq = 0;
    const devices = [
      {
        deviceId: 'dev-iphone',
        name: 'iPhone 16 Pro',
        platform: 'ios',
        pubkeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
        permission: 'readonly',
        createdAt: 1765500000,
        lastSeenAt: 1765600100,
        lastTransport: 'lan',
        revokedAt: null,
      },
      {
        deviceId: 'dev-pixel',
        name: 'Pixel 9',
        platform: 'android',
        pubkeyB64: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
        permission: 'control',
        createdAt: 1765510000,
        lastSeenAt: 1765599000,
        lastTransport: 'relay',
        revokedAt: null,
      },
    ];

    let channelSeq = 1;
    const channels: Array<Record<string, any>> = [
      {
        channelId: 'ch-1',
        kind: 'webhook',
        name: 'Team Webhook',
        endpointUrl: 'https://hooks.example.com/cliora',
        hasCredential: true,
        enabled: true,
        events: ['approval', 'secret_desktop_only', 'failure'],
        lastStatus: null,
        lastError: null,
        lastSentAt: null,
        createdAt: 1765520000,
      },
    ];

    const auditEntries = [
      {
        id: 'aud-3',
        timestamp: 1765600300,
        event_kind: 'forbidden_rejected',
        outcome: 'denied',
        device_id: 'dev-iphone',
        device_name: 'iPhone 16 Pro',
        transport: 'lan',
        action: 'secret_approve',
        session_id: 'a1',
        reason_code: 'forbidden_secret_redline',
      },
      {
        id: 'aud-2',
        timestamp: 1765600200,
        event_kind: 'approval_submitted',
        outcome: 'allowed',
        device_id: 'dev-pixel',
        device_name: 'Pixel 9',
        transport: 'relay',
        action: 'acp_respond_permission',
        session_id: 'a1',
        reason_code: null,
      },
      {
        id: 'aud-1',
        timestamp: 1765600100,
        event_kind: 'paired',
        outcome: 'allowed',
        device_id: 'dev-iphone',
        device_name: 'iPhone 16 Pro',
        transport: 'lan',
        action: null,
        session_id: null,
        reason_code: null,
      },
    ];

    const ptySessions: Array<Record<string, any>> = Array.isArray(opts.ptySessions)
      ? opts.ptySessions.map((item) => ({ ...item }))
      : [];

    const ptyGrids = new Map<string, { session_id: string; cols: number; rows: number; owner: any }>();
    for (const grid of opts.initialPtyGrids ?? []) {
      ptyGrids.set(grid.session_id, { ...grid });
    }

    const calls = {
      configUpdates: [] as Array<Record<string, unknown>>,
      permissionChanges: [] as Array<{ deviceId: string; permission: string }>,
      revocations: [] as string[],
      channelSaves: [] as Array<Record<string, unknown>>,
      channelDeletes: [] as string[],
      channelTests: [] as string[],
      auditRequests: 0,
      resizeCalls: [] as Array<{ sessionId: string; cols: number; rows: number }>,
      reclaimCalls: [] as Array<{ sessionId: string; cols: number | null; rows: number | null }>,
      worktreeCalls: 0,
      checkpointCalls: 0,
    };

    let customWorktreeChanges: Record<string, unknown> | null = null;
    let customCheckpoints: Record<string, unknown> | null = null;

    const buildStatus = () => {
      const endpoints = config.enabled
        ? [
            { kind: 'lan', url: `ws://192.168.1.42:${config.bindPort}/ws`, priority: 10 },
            { kind: 'tailscale', url: `ws://100.88.12.5:${config.bindPort}/ws`, priority: 20 },
            ...(config.tunnelUrl ? [{ kind: 'tunnel', url: config.tunnelUrl, priority: 30 }] : []),
            ...(config.relayUrl ? [{ kind: 'relay', url: config.relayUrl, priority: 40 }] : []),
          ]
        : [];
      const relayConfigured = Boolean(config.relayUrl && config.relayRoomId && config.hasRelayToken);
      return {
        config: { ...config },
        hostFingerprint: 'A1B2-C3D4-E5F6-0718',
        running: config.enabled,
        listenAddr: config.enabled ? `0.0.0.0:${config.bindPort}` : null,
        listenError: null,
        endpoints,
        relay: {
          state: config.enabled && relayConfigured ? 'connected' : 'disabled',
          error: null,
          url: config.relayUrl || null,
          roomId: config.relayRoomId || null,
        },
        activeConnections: config.enabled
          ? devices
              .filter((d) => d.deviceId === 'dev-iphone')
              .map((d) => ({
                connectionId: 'conn-1',
                deviceId: d.deviceId,
                deviceName: d.name,
                transport: 'lan',
                connectedAt: 1765600050,
              }))
          : [],
        activeDeviceCount: config.enabled && devices.some((d) => d.deviceId === 'dev-iphone') ? 1 : 0,
        pairedDeviceCount: devices.length,
        pendingSecretApprovals: opts.pendingSecretApprovals ?? 0,
      };
    };

    const sampleQrSvg = (seq: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges" role="img" aria-label="Cliora Pairing QR Code"><rect width="100%" height="100%" fill="#ffffff"/><path d="M4 4h7v7H4zM18 4h7v7h-7zM4 18h7v7H4zM${12 + (seq % 4)} 14h2v2h-2z" fill="#111111"/></svg>`;

    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'plugin:event|listen') {
        const set = eventListeners.get(args.event) ?? new Set<number>();
        set.add(args.handler);
        eventListeners.set(args.event, set);
        return origInvoke(command, args);
      }
      if (command === 'plugin:event|unlisten') {
        const set = eventListeners.get(args.event);
        set?.delete(args.eventId ?? args.handler);
        return origInvoke(command, args);
      }

      if (command === 'mobile_remote_status') return buildStatus();
      if (command === 'mobile_remote_update_config') {
        const u = args.update ?? {};
        calls.configUpdates.push({ ...u });
        if (typeof u.enabled === 'boolean') config.enabled = u.enabled;
        if (typeof u.bindPort === 'number') config.bindPort = u.bindPort;
        if (typeof u.keepAwake === 'boolean') config.keepAwake = u.keepAwake;
        if (typeof u.allowPersistentRules === 'boolean') config.allowPersistentRules = u.allowPersistentRules;
        if (typeof u.hostName === 'string' && u.hostName.trim()) config.hostName = u.hostName.trim();
        if (typeof u.tunnelUrl === 'string') config.tunnelUrl = u.tunnelUrl;
        if (typeof u.relayUrl === 'string') config.relayUrl = u.relayUrl;
        if (typeof u.relayRoomId === 'string') config.relayRoomId = u.relayRoomId;
        if (typeof u.relayToken === 'string') config.hasRelayToken = u.relayToken.length > 0;
        if (typeof u.notifyAlwaysExternal === 'boolean') config.notifyAlwaysExternal = u.notifyAlwaysExternal;
        config.updatedAt = Math.floor(Date.now() / 1000);
        return buildStatus();
      }
      if (command === 'mobile_remote_issue_pairing_ticket') {
        if (!config.enabled) throw { code: 'service_disabled', message: '请先开启手机远程控制' };
        ticketSeq += 1;
        const now = Math.floor(Date.now() / 1000);
        const status = buildStatus();
        return {
          ticketId: `ticket-${ticketSeq}`,
          uri: `cliora-pair://v1/MOCK_TICKET_${ticketSeq}_SECURE`,
          qrSvg: sampleQrSvg(ticketSeq),
          hostId: config.hostId,
          hostName: config.hostName,
          hostFingerprint: status.hostFingerprint,
          endpoints: status.endpoints,
          issuedAt: now,
          expiresAt: now + 300,
          ttlSeconds: 300,
        };
      }
      if (command === 'mobile_remote_list_devices') {
        return devices.map((item) => ({ ...item }));
      }
      if (command === 'mobile_remote_set_device_permission') {
        calls.permissionChanges.push({ deviceId: args.deviceId, permission: args.permission });
        const target = devices.find((item) => item.deviceId === args.deviceId);
        if (!target) throw { code: 'not_found', message: '设备不存在' };
        target.permission = args.permission;
        return { ...target };
      }
      if (command === 'mobile_remote_revoke_device') {
        calls.revocations.push(args.deviceId);
        const idx = devices.findIndex((item) => item.deviceId === args.deviceId);
        if (idx < 0) throw { code: 'not_found', message: '设备不存在' };
        const [removed] = devices.splice(idx, 1);
        return { ...removed, revokedAt: Math.floor(Date.now() / 1000) };
      }
      if (command === 'mobile_remote_list_notify_channels') {
        return channels.map((item) => ({ ...item, events: [...item.events] }));
      }
      if (command === 'mobile_remote_save_notify_channel') {
        const draft = args.draft ?? {};
        calls.channelSaves.push({ ...draft });
        const existingIdx = draft.channelId ? channels.findIndex((c) => c.channelId === draft.channelId) : -1;
        if (existingIdx >= 0) {
          const prev = channels[existingIdx];
          const updated = {
            ...prev,
            kind: draft.kind,
            name: draft.name,
            endpointUrl: draft.endpointUrl,
            enabled: draft.enabled,
            events: [...(draft.events ?? [])],
            hasCredential: draft.credential === '' ? false : draft.credential ? true : prev.hasCredential,
          };
          channels[existingIdx] = updated;
          return { ...updated };
        }
        channelSeq += 1;
        const created = {
          channelId: `ch-${channelSeq}`,
          kind: draft.kind,
          name: draft.name,
          endpointUrl: draft.endpointUrl,
          hasCredential: Boolean(draft.credential),
          enabled: draft.enabled ?? true,
          events: [...(draft.events ?? [])],
          lastStatus: null,
          lastError: null,
          lastSentAt: null,
          createdAt: Math.floor(Date.now() / 1000),
        };
        channels.push(created);
        return { ...created };
      }
      if (command === 'mobile_remote_delete_notify_channel') {
        calls.channelDeletes.push(args.channelId);
        const idx = channels.findIndex((c) => c.channelId === args.channelId);
        if (idx >= 0) channels.splice(idx, 1);
        return null;
      }
      if (command === 'mobile_remote_test_notify_channel') {
        calls.channelTests.push(args.channelId);
        const sentAt = Math.floor(Date.now() / 1000);
        const target = channels.find((c) => c.channelId === args.channelId);
        // Simulate a real backend delivery failure (`lastStatus: 'failed'`, matching Rust notify.rs)
        // on the pre-existing `ch-1` webhook while newly added channels succeed.
        if (args.channelId === 'ch-1') {
          if (target) {
            target.lastStatus = 'failed';
            target.lastError = 'connection refused';
            target.lastSentAt = sentAt;
          }
          return { channelId: args.channelId, ok: false, error: 'connection refused', sentAt };
        }
        if (target) {
          target.lastStatus = 'ok';
          target.lastError = null;
          target.lastSentAt = sentAt;
        }
        return { channelId: args.channelId, ok: true, error: null, sentAt };
      }
      if (command === 'mobile_remote_list_audit') {
        calls.auditRequests += 1;
        return auditEntries.map((item) => ({ ...item }));
      }
      if (command === 'mobile_remote_list_pty_grids') {
        return Array.from(ptyGrids.values());
      }
      if (command === 'mobile_remote_reclaim_pty_width') {
        const entry = {
          session_id: args.sessionId,
          cols: args.cols ?? 120,
          rows: args.rows ?? 36,
          owner: { mode: 'desktop' as const },
        };
        calls.reclaimCalls.push({ sessionId: args.sessionId, cols: args.cols ?? null, rows: args.rows ?? null });
        ptyGrids.set(args.sessionId, entry);
        emitEvent('cliora:session-grid', {
          sessionId: entry.session_id,
          cols: entry.cols,
          rows: entry.rows,
          owner: entry.owner,
        });
        return entry;
      }

      // PTY session overrides when testing live PTY sync
      if (command === 'list_workbench_sessions' && ptySessions.length > 0) {
        return ptySessions.map((item) => ({ ...item }));
      }
      if (command === 'replay_workbench_session' && ptySessions.length > 0) {
        return { dataBase64: btoa('ready$ '), endOffset: 7, cols: 80, rows: 24 };
      }
      if (command === 'resize_workbench_session') {
        calls.resizeCalls.push({ sessionId: args.sessionId, cols: args.cols, rows: args.rows });
        return null;
      }

      // ACP worktree/checkpoint tracking for `cliora:acp-worktree-changed` live sync test
      if (command === 'acp_worktree_changes') {
        calls.worktreeCalls += 1;
        if (customWorktreeChanges) return customWorktreeChanges;
      }
      if (command === 'acp_checkpoints') {
        calls.checkpointCalls += 1;
        if (customCheckpoints) return customCheckpoints;
      }

      return origInvoke(command, args);
    };

    win.__mobileRemoteTest = {
      calls,
      emitSessionCreated: (session: Record<string, any>) => {
        if (!ptySessions.some((item) => item.id === session.id)) ptySessions.push({ ...session });
        emitEvent('cliora:session-created', session);
      },
      emitSessionGrid: (grid: { sessionId: string; cols: number; rows: number; owner: any }) => {
        ptyGrids.set(grid.sessionId, {
          session_id: grid.sessionId,
          cols: grid.cols,
          rows: grid.rows,
          owner: grid.owner,
        });
        emitEvent('cliora:session-grid', grid);
      },
      setAcpWorktreeState: (worktreeChanges: Record<string, unknown>, checkpoints: Record<string, unknown>) => {
        customWorktreeChanges = worktreeChanges;
        customCheckpoints = checkpoints;
      },
      emitAcpWorktreeChanged: (sessionId: string, reason = 'checkpoint_revert') => {
        emitEvent('cliora:acp-worktree-changed', { sessionId, reason });
      },
    };
  }, options);
}

async function openMobileRemoteSettings(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  await modal.getByRole('tab', { name: '手机远程控制', exact: true }).click();
  await expect(modal.locator('[data-mobile-remote-settings]')).toBeVisible();
  return modal;
}

const getCalls = (page: Page) => page.evaluate(() => (window as any).__mobileRemoteTest.calls);

test('desktop Remote Control settings: service switches, security red-line, relay config, and settings search', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: false, pendingSecretApprovals: 1 });
  await page.goto('/');

  // Settings search discovers the new mobile category and jumps directly to it.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  await modal.getByLabel('搜索设置').fill('手机远程控制');
  const searchHit = modal.getByRole('region', { name: '设置搜索结果' }).getByRole('button', { name: /手机远程控制/ }).first();
  await expect(searchHit).toBeVisible();
  await searchHit.click();

  const panel = modal.locator('[data-mobile-remote-settings]');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('未开启', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '配对新设备' })).toBeDisabled();

  // Prompt Secrets desktop-only red-line notice & live pending secret badge are visible.
  const redline = panel.locator('[data-secret-redline-notice]');
  await expect(redline).toContainText('Prompt Secrets 仅限桌面端审批');
  await expect(redline).toContainText('当前有 1 条密钥审批等待桌面处理');

  // Enable remote control service & keep-awake & persistent-rules toggle.
  const enableSwitch = panel.getByRole('switch', { name: '开启手机远程控制' });
  await expect(enableSwitch).not.toBeChecked();
  await enableSwitch.click();
  await expect(enableSwitch).toBeChecked();
  await expect(panel.getByText('服务运行中', { exact: true })).toBeVisible();
  await expect(panel.getByText('ws://192.168.1.42:37219/ws')).toBeVisible();
  await expect(panel.getByText('ws://100.88.12.5:37219/ws')).toBeVisible();
  await expect(panel.getByRole('button', { name: '配对新设备' })).toBeEnabled();

  const keepAwakeSwitch = panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' });
  await keepAwakeSwitch.click();
  await expect(keepAwakeSwitch).toBeChecked();

  const persistentSwitch = panel.getByRole('switch', { name: '允许已授权手机修改持久权限规则与 autoApprove' });
  await expect(persistentSwitch).not.toBeChecked();
  await persistentSwitch.click();
  await expect(persistentSwitch).toBeChecked();

  // Configure external Tunnel + Self-Hosted E2EE Relay and verify token saved/cleared.
  await panel.getByLabel('外部隧道 URL（可选）').fill('wss://tunnel.example.com/ws');
  await panel.getByLabel('自托管 E2EE 中继 URL（可选）').fill('wss://relay.example.com/ws');
  await panel.getByLabel('中继房间 ID').fill('studio-room-1');
  await panel.getByLabel('中继房间密钥').fill('super-room-secret');
  await panel.getByRole('button', { name: '保存网络与中继设置' }).click();

  await expect(panel.getByText('已保存密钥', { exact: true })).toBeVisible();
  await expect(panel.getByText('中继桥接状态: 已连接')).toBeVisible();

  await panel.getByRole('button', { name: '清除密钥' }).click();
  await expect(panel.getByText('已保存密钥', { exact: true })).toBeHidden();

  const calls = await getCalls(page);
  expect(calls.configUpdates).toEqual(expect.arrayContaining([
    { enabled: true },
    { keepAwake: true },
    { allowPersistentRules: true },
    expect.objectContaining({
      tunnelUrl: 'wss://tunnel.example.com/ws',
      relayUrl: 'wss://relay.example.com/ws',
      relayRoomId: 'studio-room-1',
      relayToken: 'super-room-secret',
    }),
    { relayToken: '' },
  ]));
  expect(pageErrors).toEqual([]);
});

test('QR SVG and text-code pairing sub-view issues, regenerates, and exits with Escape', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  await modal.getByRole('button', { name: '配对新设备' }).click();

  const pairView = modal.locator('[data-mobile-pair-view]');
  await expect(pairView).toBeVisible();

  const qrImg = pairView.locator('[data-mobile-pair-qr]');
  await expect(qrImg).toBeVisible();
  await expect(qrImg).toHaveAttribute('src', /^data:image\/svg\+xml;charset=utf-8,/);

  const uriCode = pairView.locator('[data-mobile-pair-uri]');
  await expect(uriCode).toHaveText('cliora-pair://v1/MOCK_TICKET_1_SECURE');
  await expect(pairView).toContainText('A1B2-C3D4-E5F6-0718');
  await expect(pairView).toContainText('ws://192.168.1.42:37219/ws');

  // Regenerating issues a brand new single-use ticket.
  await pairView.getByRole('button', { name: '重新生成' }).click();
  await expect(uriCode).toHaveText('cliora-pair://v1/MOCK_TICKET_2_SECURE');

  // Escape leaves the sub-view while keeping the Settings modal open.
  await page.keyboard.press('Escape');
  await expect(modal).toBeVisible();
  await expect(modal.locator('[data-mobile-remote-settings]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('paired device permission switching and destructive revocation confirm', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  const iphoneRow = modal.locator('[data-paired-device="dev-iphone"]');
  await expect(iphoneRow).toBeVisible();
  await expect(iphoneRow).toContainText('iPhone 16 Pro');
  await expect(iphoneRow).toContainText('在线');
  await expect(iphoneRow.getByRole('radio', { name: '只读监控' })).toHaveAttribute('aria-checked', 'true');

  // Switch permission from readonly to control.
  await iphoneRow.getByRole('radio', { name: '完整控制' }).click();
  await expect(iphoneRow.getByRole('radio', { name: '完整控制' })).toHaveAttribute('aria-checked', 'true');

  // Destructive revocation requires confirmation: cancel first, then confirm.
  await iphoneRow.getByRole('button', { name: '吊销' }).click();
  const confirmDialog = page.getByRole('dialog', { name: /吊销设备「iPhone 16 Pro」/ });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '取消' }).click();
  await expect(iphoneRow).toBeVisible();

  await iphoneRow.getByRole('button', { name: '吊销' }).click();
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '立即吊销' }).click();
  await expect(iphoneRow).toBeHidden();

  const calls = await getCalls(page);
  expect(calls.permissionChanges).toEqual([{ deviceId: 'dev-iphone', permission: 'control' }]);
  expect(calls.revocations).toEqual(['dev-iphone']);
  expect(pageErrors).toEqual([]);
});

test('offline notification channels CRUD, test send, and audit log viewer', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);

  // Failed test send persists `lastStatus: 'failed'` (matching Rust notify.rs) and renders both banner & per-channel failure badge.
  const webhookRow = modal.locator('[data-notify-channel="ch-1"]');
  await expect(webhookRow).toBeVisible();
  await webhookRow.getByRole('button', { name: '发送测试' }).click();
  await expect(modal).toContainText('「Team Webhook」发送失败：connection refused');
  await expect(webhookRow).toContainText('上次发送失败：connection refused');

  // Add a Bark channel via sub-view.
  await modal.getByRole('button', { name: '新增通知通道' }).click();
  const form = modal.locator('[data-mobile-channel-form]');
  await expect(form).toBeVisible();
  await form.getByRole('radio', { name: 'Bark' }).click();
  await form.getByLabel('通道名称').fill('随身 Bark');
  await form.getByLabel('接收地址（URL）').fill('https://api.day.app/demo-key');
  await form.getByLabel('鉴权令牌 / Header（可选）').fill('bark-token-123');
  await form.getByRole('checkbox', { name: '回合完成' }).uncheck();
  await form.getByRole('button', { name: '保存通道' }).click();

  const barkRow = modal.locator('[data-notify-channel="ch-2"]');
  await expect(barkRow).toBeVisible();
  await expect(barkRow).toContainText('随身 Bark');
  await expect(barkRow).toContainText('Bark');

  // Test send updates delivery badge.
  await barkRow.getByRole('button', { name: '发送测试' }).click();
  await expect(barkRow).toContainText('上次送达正常');
  await expect(modal).toContainText('测试通知已发送到「随身 Bark」');

  // Delete channel with confirmation.
  await barkRow.getByRole('button', { name: '删除 随身 Bark' }).click();
  const confirmDialog = page.getByRole('dialog', { name: /删除通知通道「随身 Bark」/ });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '删除通道' }).click();
  await expect(barkRow).toBeHidden();

  // Open Audit Log viewer sub-view and inspect closed-set entries.
  await modal.getByRole('button', { name: '查看审计日志' }).click();
  const auditView = modal.locator('[data-mobile-audit-view]');
  await expect(auditView).toBeVisible();
  await expect(auditView.locator('[data-audit-kind="forbidden_rejected"]')).toContainText('forbidden_secret_redline');
  await expect(auditView.locator('[data-audit-kind="forbidden_rejected"]')).toContainText('已拒绝');
  await expect(auditView.locator('[data-audit-kind="approval_submitted"]')).toContainText('手机提交审批');
  await expect(auditView.locator('[data-audit-kind="paired"]')).toContainText('设备配对成功');

  await auditView.getByRole('button', { name: '刷新' }).click();
  const calls = await getCalls(page);
  expect(calls.channelSaves.length).toBe(1);
  expect(calls.channelTests).toEqual(['ch-1', 'ch-2']);
  expect(calls.channelDeletes).toEqual(['ch-2']);
  expect(calls.auditRequests).toBeGreaterThanOrEqual(2);
  expect(pageErrors).toEqual([]);
});

test('desktop Workbench live-syncs externally created PTY sessions and PTY width ownership', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, { conversations: [] });
  await installMobileRemoteHarness(page, {
    enabled: true,
    ptySessions: [
      {
        id: 's1',
        toolId: 'codex',
        projectId: null,
        directory: '/work/demo',
        mode: 'normal',
        running: true,
        exitCode: null,
        startedAt: Date.now(),
      },
    ],
  });
  await openWorkbench(page);

  const pane = page.locator('[data-pane-session="s1"]');
  await expect(pane).toBeVisible();
  await expect(pane).toHaveAttribute('data-width-owner', 'desktop');

  // 1. External mobile client launches a new PTY session -> `cliora:session-created` merges it into desktop rail.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.emitSessionCreated({
      id: 's-mobile-1',
      toolId: 'claude_code',
      projectId: null,
      directory: '/work/mobile-api',
      mode: 'normal',
      running: true,
      exitCode: null,
      startedAt: Date.now(),
    });
  });
  await expect(page.locator('[role="tab"][data-session-id="s-mobile-1"]')).toBeVisible();

  // 2. Mobile device takes PTY width ownership -> `cliora:session-grid` locks desktop auto-resize & shows reclaim banner.
  const resizesBefore = (await getCalls(page)).resizeCalls.length;
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.emitSessionGrid({
      sessionId: 's1',
      cols: 48,
      rows: 24,
      owner: { mode: 'mobile', device_id: 'dev-iphone' },
    });
  });

  await expect(pane).toHaveAttribute('data-width-owner', 'mobile');
  const ownerBar = page.locator('[data-mobile-width-owner="s1"]');
  await expect(ownerBar).toBeVisible();
  await expect(ownerBar).toContainText('当前终端列宽由手机端接管');
  await expect(ownerBar).toContainText('48×24');

  // Resizing desktop viewport while mobile owns width does NOT push resize_workbench_session.
  await page.setViewportSize({ width: 1180, height: 760 });
  // Deliberate 150ms settle window to verify no desktop resize IPC fires while mobile owns width.
  await page.waitForTimeout(150);
  expect((await getCalls(page)).resizeCalls.length).toBe(resizesBefore);

  // Reclaiming width button has accessible name/tooltip even in compact frames, calls `mobile_remote_reclaim_pty_width`, and restores desktop ownership.
  const reclaimButton = ownerBar.getByRole('button', { name: '切回桌面列宽' });
  await expect(reclaimButton).toHaveAttribute('aria-label', '切回桌面列宽');
  await expect(reclaimButton).toHaveAttribute('title', '切回桌面列宽');
  await reclaimButton.click();
  await expect(ownerBar).toBeHidden();
  await expect(pane).toHaveAttribute('data-width-owner', 'desktop');
  const reclaimCalls = (await getCalls(page)).reclaimCalls;
  expect(reclaimCalls.length).toBe(1);
  expect(reclaimCalls[0].sessionId).toBe('s1');
  expect(pageErrors).toEqual([]);
});

test('desktop AcpConversation live-refreshes worktree changes and checkpoints on cliora:acp-worktree-changed', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const initialWorktree = {
    available: true,
    reason: null,
    root: '/work/demo',
    branch: 'main',
    totalAdded: 12,
    totalRemoved: 2,
    files: [
      { path: 'src/retry.ts', status: 'modified', added: 8, removed: 2, binary: false, untracked: false },
      { path: 'src/metrics.ts', status: 'added', added: 4, removed: 0, binary: false, untracked: true },
    ],
  };
  const initialCheckpoints = {
    available: true,
    reason: null,
    items: [
      { turnId: 'turn-1', promptPreview: '加固登录重试', createdAtMs: 1730000000000, changedFiles: 2, paths: ['src/retry.ts', 'src/metrics.ts'] },
    ],
  };

  const conv = snapshot({
    id: 'a1',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '加固登录重试', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: true },
      toolItem('call-edit', {
        title: '编辑 retry.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/work/demo/src/retry.ts', oldText: 'a\n', newText: 'a\nb\n' }],
        locations: [{ path: '/work/demo/src/retry.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已完成修改。', { turnId: 'turn-1' }),
    ],
  });

  await installAcpMock(page, {
    conversations: [conv],
    worktreeChanges: initialWorktree,
    checkpoints: initialCheckpoints,
  });
  await installMobileRemoteHarness(page, { enabled: true });
  await openWorkbench(page);

  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Open Changes / Inspector drawer and switch to the Git worktree view.
  const inspectorToggle = page.getByRole('button', { name: /打开控制台/ }).first();
  await expect(inspectorToggle).toBeVisible();
  await inspectorToggle.click();
  const worktreeRadio = page.getByRole('radio', { name: /Git 工作树/ });
  await expect(worktreeRadio).toContainText('(2)');
  await worktreeRadio.click();
  await expect(page.getByRole('button', { name: /metrics\.ts/ })).toBeVisible();

  const before = await getCalls(page);

  // Simulate an external mobile checkpoint revert that removes src/metrics.ts and leaves 1 file.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.setAcpWorktreeState(
      {
        available: true,
        reason: null,
        root: '/work/demo',
        branch: 'main',
        totalAdded: 3,
        totalRemoved: 1,
        files: [
          { path: 'src/retry.ts', status: 'modified', added: 3, removed: 1, binary: false, untracked: false },
        ],
      },
      {
        available: true,
        reason: null,
        items: [],
      },
    );
    (window as any).__mobileRemoteTest.emitAcpWorktreeChanged('a1', 'checkpoint_revert');
  });

  // Desktop refreshes worktreeChanges & checkpoints automatically on the event.
  await expect.poll(async () => (await getCalls(page)).worktreeCalls).toBeGreaterThan(before.worktreeCalls);
  await expect.poll(async () => (await getCalls(page)).checkpointCalls).toBeGreaterThan(before.checkpointCalls);
  await expect(worktreeRadio).toContainText('(1)');
  await expect(page.getByRole('button', { name: /metrics\.ts/ })).toBeHidden();
  await expect(page.getByRole('button', { name: /retry\.ts/ })).toBeVisible();
  expect(pageErrors).toEqual([]);
});
