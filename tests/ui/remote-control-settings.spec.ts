import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

async function openStageMoreSubmenu(page: Page) {
  await page.locator('[data-tool="more"]').click();
  const root = page.locator('[data-workbench-menu="root"]');
  await expect(root).toBeVisible();
  await root.locator('[data-workbench-menu-more]').click();
  const submenu = page.locator('[data-workbench-menu="submenu"]');
  await expect(submenu).toBeVisible();
  return submenu;
}

/**
 * T4 Playwright E2E coverage (synthetic Tauri IPC):
 * - Desktop Shell sidebar status capsule & lightweight one-step "Continue on phone" handoff dialog
 *   (including real-time `cliora:mobile-remote-changed` pairing feedback and listen-error recovery).
 * - Workbench topbar `.stageTail` and session-rail row menu "Continue on phone" targeting active session.
 * - Refactored `RemoteControlSettings.tsx`: focused first screen, elevated Prompt Secrets red-line,
 *   3-tier scenario networking (LAN / Tailscale auto-detect + 3-step guide / collapsible Advanced
 *   Public Internet with optional `cloudflared` quick tunnel, one-click relay generation + Docker
 *   command, and multi-path `mobile_remote_diagnose` self-check), dual-track Web/PWA + Companion App
 *   pairing with 8-char short code and real-time pairing success, progressive disclosure for security
 *   & notifications, notification preset templates (ntfy / Bark / Webhook), device permissions &
 *   revocation confirm, audit log viewer, and live PTY/ACP sync regressions.
 */

type MobileMockOptions = {
  enabled?: boolean;
  remoteSshEnabled?: boolean;
  listenError?: string | null;
  portConflictError?: string | null;
  relayActiveDespiteListenError?: boolean;
  pendingSecretApprovals?: number;
  hasTailscale?: boolean;
  quickTunnelAvailable?: boolean;
  deferQuickTunnelStart?: boolean;
  deferRelayWebProbe?: boolean;
  webBundleEmbedded?: boolean;
  relayWebAbsent?: boolean;
  relayUrl?: string;
  ticketWebUrlBase?: string;
  ticketEndpointsOverride?: Array<{ kind: 'lan' | 'tailscale' | 'tunnel' | 'relay'; url: string; priority: number }>;
  diagnoseChecks?: Array<Record<string, unknown>>;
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
      relayUrl: opts.relayUrl ?? '',
      relayRoomId: '',
      hasRelayToken: false,
      notifyAlwaysExternal: false,
      updatedAt: 1765600000,
    };

    const hasTailscale = opts.hasTailscale ?? true;
    let portConflictError: string | null = opts.portConflictError ?? opts.listenError ?? null;
    let listenError: string | null = opts.listenError ?? null;
    const relayActiveDespiteListenError = Boolean(opts.relayActiveDespiteListenError ?? false);
    const deferQuickTunnelStart = Boolean(opts.deferQuickTunnelStart ?? false);
    const deferRelayWebProbe = Boolean(opts.deferRelayWebProbe ?? false);
    let pendingQuickTunnelResolve: ((status: Record<string, unknown>) => void) | null = null;
    let pendingRelayWebProbeResolve: ((result: Record<string, unknown>) => void) | null = null;
    const quickTunnel: {
      available: boolean;
      binaryPath: string | null;
      state: 'idle' | 'starting' | 'running' | 'error';
      publicUrl: string | null;
      error: string | null;
      startedAt: number | null;
    } = {
      available: opts.quickTunnelAvailable ?? true,
      binaryPath: (opts.quickTunnelAvailable ?? true) ? '/usr/local/bin/cloudflared' : null,
      state: 'idle',
      publicUrl: null,
      error: null,
      startedAt: null,
    };

    let ticketSeq = 0;
    const devices: Array<Record<string, any>> = [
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
      ticketRequests: [] as Array<{ ttlSeconds: number | null; targetSessionId: string | null; targetSessionKind: string | null }>,
      quickTunnelStarts: 0,
      quickTunnelStops: 0,
      diagnoseCalls: 0,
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
      const listenerRunning = config.enabled && !listenError;
      const relayBridgeActive = config.enabled && relayActiveDespiteListenError;
      const running = listenerRunning || relayBridgeActive;
      const endpoints = listenerRunning
        ? [
            { kind: 'lan', url: `ws://192.168.1.42:${config.bindPort}/ws`, priority: 10 },
            ...(hasTailscale ? [{ kind: 'tailscale', url: `ws://100.88.12.5:${config.bindPort}/ws`, priority: 20 }] : []),
            ...(quickTunnel.state === 'running' && quickTunnel.publicUrl
              ? [{ kind: 'tunnel', url: `${quickTunnel.publicUrl.replace(/^https:/, 'wss:')}/ws`, priority: 25 }]
              : []),
            ...(config.tunnelUrl ? [{ kind: 'tunnel', url: config.tunnelUrl, priority: 30 }] : []),
            ...(config.relayUrl ? [{ kind: 'relay', url: config.relayUrl, priority: 40 }] : []),
          ]
        : [];
      const relayConfigured = Boolean(config.relayUrl && config.relayRoomId && config.hasRelayToken);
      const activeConnections = listenerRunning
        ? devices
            .filter((d) => d.deviceId === 'dev-iphone' || d.platform === 'web')
            .map((d, index) => ({
              connectionId: `conn-${index + 1}`,
              deviceId: d.deviceId,
              deviceName: d.name,
              transport: d.lastTransport ?? 'lan',
              connectedAt: 1765600050,
            }))
        : [];
      return {
        config: { ...config },
        hostFingerprint: 'A1B2-C3D4-E5F6-0718',
        running,
        listenAddr: listenerRunning ? `0.0.0.0:${config.bindPort}` : null,
        listenError,
        endpoints,
        relay: {
          state: (listenerRunning && relayConfigured) || relayBridgeActive ? 'connected' : 'disabled',
          error: null,
          url: config.relayUrl || null,
          roomId: config.relayRoomId || null,
        },
        quickTunnel: { ...quickTunnel },
        webBundleEmbedded: opts.webBundleEmbedded ?? true,
        activeConnections,
        activeDeviceCount: activeConnections.length,
        pairedDeviceCount: devices.length,
        pendingSecretApprovals: opts.pendingSecretApprovals ?? 0,
      };
    };

    const sampleQrSvg = (seq: number, label = 'Cliora Pairing QR Code') =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges" role="img" aria-label="${label}"><rect width="100%" height="100%" fill="#ffffff"/><path d="M4 4h7v7H4zM18 4h7v7h-7zM4 18h7v7H4zM${12 + (seq % 4)} 14h2v2h-2z" fill="#111111"/></svg>`;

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

      if (command === 'get_bootstrap' && typeof opts.remoteSshEnabled === 'boolean') {
        const result = await origInvoke(command, args);
        if (result && typeof result === 'object' && 'preferences' in result) {
          return {
            ...result,
            preferences: {
              ...result.preferences,
              remote_ssh_enabled: opts.remoteSshEnabled,
            },
          };
        }
        return result;
      }

      if (command === 'mobile_remote_status') return buildStatus();
      if (command === 'mobile_remote_update_config') {
        const u = args.update ?? {};
        calls.configUpdates.push({ ...u });
        const prevEnabled = config.enabled;
        const prevPort = config.bindPort;
        if (typeof u.enabled === 'boolean') {
          config.enabled = u.enabled;
          if (!u.enabled) {
            quickTunnel.state = 'idle';
            quickTunnel.publicUrl = null;
          }
        }
        if (typeof u.bindPort === 'number') config.bindPort = u.bindPort;
        if (typeof u.keepAwake === 'boolean') config.keepAwake = u.keepAwake;
        if (typeof u.allowPersistentRules === 'boolean') config.allowPersistentRules = u.allowPersistentRules;
        if (typeof u.hostName === 'string' && u.hostName.trim()) config.hostName = u.hostName.trim();
        if (typeof u.tunnelUrl === 'string') config.tunnelUrl = u.tunnelUrl;
        if (typeof u.relayUrl === 'string') config.relayUrl = u.relayUrl;
        if (typeof u.relayRoomId === 'string') config.relayRoomId = u.relayRoomId;
        if (typeof u.relayToken === 'string') config.hasRelayToken = u.relayToken.length > 0;
        if (typeof u.notifyAlwaysExternal === 'boolean') config.notifyAlwaysExternal = u.notifyAlwaysExternal;
        // Mirror Rust `config_update_requires_restart`: only restart when enabled or bindPort actually changes.
        const requiresRestart = prevEnabled !== config.enabled || prevPort !== config.bindPort;
        if (requiresRestart) {
          listenError = config.enabled ? portConflictError : null;
        }
        config.updatedAt = Math.floor(Date.now() / 1000);
        return buildStatus();
      }
      if (command === 'mobile_remote_issue_pairing_ticket') {
        if (!config.enabled) throw { code: 'service_disabled', message: '请先开启手机远程控制' };
        ticketSeq += 1;
        const targetSessionId = args.targetSessionId ?? null;
        const targetSessionKind = args.targetSessionKind ?? null;
        calls.ticketRequests.push({
          ttlSeconds: args.ttlSeconds ?? null,
          targetSessionId,
          targetSessionKind,
        });
        const now = Math.floor(Date.now() / 1000);
        const status = buildStatus();
        const sessionSuffix = targetSessionId
          ? `&session=${encodeURIComponent(targetSessionId)}${targetSessionKind ? `&kind=${encodeURIComponent(targetSessionKind)}` : ''}`
          : '';
        const baseHttp = opts.ticketWebUrlBase ?? (
          quickTunnel.state === 'running' && quickTunnel.publicUrl
            ? quickTunnel.publicUrl
            : `http://192.168.1.42:${config.bindPort}`
        );
        const ticketEndpoints = opts.ticketEndpointsOverride ?? status.endpoints;
        return {
          ticketId: `ticket-${ticketSeq}`,
          uri: `cliora-pair://v1/MOCK_TICKET_${ticketSeq}_SECURE`,
          appTarget: targetSessionId ? `#pair=MOCK_WEB_${ticketSeq}${sessionSuffix}` : null,
          qrSvg: sampleQrSvg(ticketSeq, 'Cliora App QR'),
          webUrl: `${baseHttp}/#pair=MOCK_WEB_${ticketSeq}${sessionSuffix}`,
          webQrSvg: sampleQrSvg(ticketSeq + 10, 'Cliora Web QR'),
          shortCode: `ABCD-${1000 + ticketSeq}`,
          targetSessionId,
          targetSessionKind,
          hostId: config.hostId,
          hostName: config.hostName,
          hostFingerprint: status.hostFingerprint,
          endpoints: ticketEndpoints,
          issuedAt: now,
          expiresAt: now + 300,
          ttlSeconds: 300,
        };
      }
      if (command === 'mobile_remote_start_quick_tunnel') {
        calls.quickTunnelStarts += 1;
        if (!config.enabled) throw { code: 'service_disabled', message: '请先开启手机远程控制' };
        if (deferQuickTunnelStart) {
          quickTunnel.state = 'starting';
          quickTunnel.publicUrl = null;
          quickTunnel.error = null;
          emitEvent('cliora:mobile-remote-changed', {
            kind: 'tunnel_changed',
            state: 'starting',
            timestamp: Math.floor(Date.now() / 1000),
          });
          return new Promise((resolve) => {
            pendingQuickTunnelResolve = resolve;
          });
        }
        quickTunnel.state = 'running';
        quickTunnel.publicUrl = 'https://jade-studio.trycloudflare.com';
        quickTunnel.error = null;
        quickTunnel.startedAt = Math.floor(Date.now() / 1000);
        const next = buildStatus();
        emitEvent('cliora:mobile-remote-changed', {
          kind: 'tunnel_changed',
          state: 'running',
          timestamp: Math.floor(Date.now() / 1000),
        });
        return next;
      }
      if (command === 'mobile_remote_stop_quick_tunnel') {
        calls.quickTunnelStops += 1;
        quickTunnel.state = 'idle';
        quickTunnel.publicUrl = null;
        quickTunnel.error = null;
        quickTunnel.startedAt = null;
        const next = buildStatus();
        if (pendingQuickTunnelResolve) {
          const resolvePending = pendingQuickTunnelResolve;
          pendingQuickTunnelResolve = null;
          resolvePending(next);
        }
        emitEvent('cliora:mobile-remote-changed', {
          kind: 'tunnel_changed',
          state: 'idle',
          timestamp: Math.floor(Date.now() / 1000),
        });
        return next;
      }
      if (command === 'mobile_remote_diagnose') {
        calls.diagnoseCalls += 1;
        if (args.stage) {
          const stageCodes: Record<string, string> = {
            relay_health: 'relay_health_ok', relay_room: 'relay_room_ok', relay_host: 'relay_host_offline',
            relay_device: 'relay_device_waiting', relay_web: opts.relayWebAbsent ? 'web_absent' : 'web_available',
          };
          const code = stageCodes[args.stage] ?? 'web_unverified';
          const result = {
            checkedAt: Math.floor(Date.now() / 1000),
            serviceEnabled: config.enabled,
            checks: [{
              path: args.stage === 'relay_web' || args.stage === 'relay_device' ? args.stage : 'relay',
              code,
              status: ['relay_host_offline', 'relay_device_waiting', 'web_absent'].includes(code) ? 'warn' : 'ok',
              url: opts.ticketWebUrlBase ?? 'https://relay.example.com',
              detail: 'SHOULD_NOT_LEAK',
            }],
          };
          if (args.stage === 'relay_web' && deferRelayWebProbe) {
            return new Promise((resolve) => {
              pendingRelayWebProbeResolve = () => resolve(result);
            });
          }
          return result;
        }
        const checks = opts.diagnoseChecks ?? [
          {
            path: 'listener',
            status: config.enabled && !listenError ? 'ok' : 'warn',
            code: config.enabled && !listenError ? 'listener_ok' : 'service_disabled',
            url: config.enabled ? `http://127.0.0.1:${config.bindPort}` : null,
            latencyMs: 3,
            detail: null,
          },
          {
            path: 'lan',
            status: 'ok',
            code: 'lan_ready',
            url: `http://192.168.1.42:${config.bindPort}`,
            latencyMs: null,
            detail: null,
          },
          {
            path: 'tailscale',
            status: hasTailscale ? 'ok' : 'unconfigured',
            code: hasTailscale ? 'tailscale_ready' : 'tailscale_not_detected',
            url: hasTailscale ? `http://100.88.12.5:${config.bindPort}` : null,
            latencyMs: null,
            detail: null,
          },
          {
            path: 'quick_tunnel',
            status: quickTunnel.state === 'running' ? 'ok' : 'unconfigured',
            code: !quickTunnel.available
              ? 'quick_tunnel_not_installed'
              : quickTunnel.state === 'running'
                ? 'quick_tunnel_running'
                : 'quick_tunnel_idle',
            url: quickTunnel.publicUrl,
            latencyMs: quickTunnel.state === 'running' ? 42 : null,
            detail: null,
          },
          {
            path: 'custom_tunnel',
            status: config.tunnelUrl ? 'ok' : 'unconfigured',
            code: config.tunnelUrl ? 'tunnel_ok' : 'tunnel_unconfigured',
            url: config.tunnelUrl || null,
            latencyMs: config.tunnelUrl ? 28 : null,
            detail: null,
          },
          {
            path: 'relay',
            status: config.relayUrl ? 'error' : 'unconfigured',
            code: config.relayUrl ? 'relay_auth_failed' : 'relay_unconfigured',
            url: config.relayUrl || null,
            latencyMs: config.relayUrl ? 65 : null,
            detail: config.relayUrl ? 'auth_failed' : null,
          },
        ];
        return {
          checkedAt: Math.floor(Date.now() / 1000),
          serviceEnabled: config.enabled,
          checks,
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
      resolveRelayWebProbe: () => {
        if (pendingRelayWebProbeResolve) {
          const fn = pendingRelayWebProbeResolve;
          pendingRelayWebProbeResolve = null;
          fn({});
        }
      },
      setPortConflict: (err: string | null) => {
        portConflictError = err;
      },
      setEnabled: (enabled: boolean) => {
        config.enabled = enabled;
        if (!enabled) {
          quickTunnel.state = 'idle';
          quickTunnel.publicUrl = null;
          listenError = null;
        } else {
          listenError = portConflictError;
        }
        config.updatedAt = Math.floor(Date.now() / 1000);
        emitEvent('cliora:mobile-remote-changed', {
          kind: 'status_changed',
          timestamp: Math.floor(Date.now() / 1000),
        });
      },
      emitMobileRemoteChanged: (event: Record<string, any>) => {
        if (event.kind === 'device_paired') {
          const newId = event.deviceId ?? `dev-paired-${devices.length + 1}`;
          if (!devices.some((item) => item.deviceId === newId)) {
            devices.unshift({
              deviceId: newId,
              name: event.deviceName ?? 'Safari on iPhone',
              platform: event.platform ?? 'web',
              pubkeyB64: 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=',
              permission: 'readonly',
              createdAt: Math.floor(Date.now() / 1000),
              lastSeenAt: Math.floor(Date.now() / 1000),
              lastTransport: event.transport ?? 'lan',
              revokedAt: null,
            });
          }
        }
        emitEvent('cliora:mobile-remote-changed', {
          timestamp: Math.floor(Date.now() / 1000),
          ...event,
        });
      },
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

test('sidebar capsule & workbench handoff entries are hidden when off, appear when enabled, support live pairing, and auto-close on disable', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: [agentMessage('m1', 'ready')] })],
  });
  await installMobileRemoteHarness(page, { enabled: false, remoteSshEnabled: true });
  await page.goto('/');
  await openWorkbench(page);

  // All mobile remote desktop entries stay hidden while mobile remote control is disabled,
  // while SSH remote host switcher remains visible and unaffected.
  const capsule = page.locator('[data-mobile-remote-capsule]');
  await expect(capsule).toHaveCount(0);
  await expect(page.locator('[data-tool="mobile-handoff"]')).toHaveCount(0);
  const disabledStageSubmenu = await openStageMoreSubmenu(page);
  await expect(disabledStageSubmenu.locator('[data-stage-menu-mobile]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.sidebar-host')).toBeVisible();

  const sessionTab = page.locator('[role="tab"][data-session-id="a1"]');
  await expect(sessionTab).toBeVisible();
  await sessionTab.click({ button: 'right' });
  await expect(page.locator('[data-session-menu-mobile]')).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '在手机上继续' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Enable mobile remote control from Settings -> desktop entries & fused sidebar capsule appear immediately.
  const settingsModal = await openMobileRemoteSettings(page);
  await settingsModal.getByRole('switch', { name: '开启手机远程控制' }).click();
  await expect(settingsModal.getByText('服务运行中', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settingsModal).toBeHidden();

  // The host switcher and the phone entry share a row above the workbench's row of icons.
  await expect(capsule).toBeVisible();
  await expect(capsule).toHaveAttribute('data-state', 'online');
  await expect(capsule).toHaveAttribute('aria-label', '手机远程 · 1 台在线');
  // One icon beside the host's name; the words are its spoken name and tooltip.
  await expect(capsule).toHaveAttribute('title', /1 台设备在线/);
  const column = await Promise.all([page.locator('.sidebar-host'), capsule, page.locator('.theme-cycle')].map((entry) => entry.boundingBox()));
  for (const box of column) expect(box).not.toBeNull();
  const [host, phone, theme] = column.map((box) => box!);
  expect(phone.y).toBe(host.y);
  expect(phone.x).toBeGreaterThanOrEqual(host.x + host.width);
  expect(theme.y).toBeGreaterThanOrEqual(phone.y + phone.height);
  // On another page they are rows of one column.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  const rows = (await Promise.all([page.locator('.sidebar-host'), capsule, page.locator('.theme-cycle')].map((entry) => entry.boundingBox()))).map((box) => box!);
  expect(new Set(rows.map((box) => box.x)).size).toBe(1);
  for (let index = 1; index < rows.length; index += 1) expect(rows[index].y).toBeGreaterThanOrEqual(rows[index - 1].y + rows[index - 1].height);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(sessionTab).toBeVisible();

  // Clicking the workbench handoff action inside Stage More -> More opens the dialog and immediately displays Web/PWA QR code + short code.
  const enabledStageSubmenu = await openStageMoreSubmenu(page);
  const stageMenuMobile = enabledStageSubmenu.locator('[data-stage-menu-mobile]');
  await expect(stageMenuMobile).toBeVisible();
  await stageMenuMobile.click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-mobile-pair-qr]')).toBeVisible();
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toContainText('http://192.168.1.42:37219/#pair=MOCK_WEB_1');
  await expect(dialog.locator('[data-mobile-pair-short-code]')).toHaveText('ABCD-1001');

  // Real-time `device_paired` event shows immediate pairing success banner with device name & Web platform.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.emitMobileRemoteChanged({
      kind: 'device_paired',
      deviceId: 'dev-safari',
      deviceName: 'Safari on iPhone',
      platform: 'web',
      transport: 'lan',
    });
  });
  const success = dialog.locator('[data-mobile-pair-success]');
  await expect(success).toBeVisible();
  await expect(success).toContainText('已配对成功：Safari on iPhone');
  await expect(success).toContainText('Web 浏览器');

  // Turning off remote control from the dialog auto-closes the dialog and hides all mobile remote desktop entries.
  await dialog.getByRole('button', { name: '关闭远程控制' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(capsule).toHaveCount(0);
  const reDisabledStageSubmenu = await openStageMoreSubmenu(page);
  await expect(reDisabledStageSubmenu.locator('[data-stage-menu-mobile]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.sidebar-host')).toBeVisible();

  await sessionTab.click({ button: 'right' });
  await expect(page.locator('[data-session-menu-mobile]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(pageErrors).toEqual([]);
});

for (const locale of ['zh', 'en'] as const) test(`the host keeps its name beside the phone in the narrowest and the default sidebar (${locale})`, async ({ page }) => {
  await page.addInitScript((value) => localStorage.setItem('cliora:language', value), locale);
  await installAcpMock(page, { remoteHost: true, conversations: [snapshot({ id: 'a1', projectId: 'remote:folder', directory: '/srv/repo', timeline: [agentMessage('m1', 'ready')] } as never)] });
  await installMobileRemoteHarness(page, { enabled: true, remoteSshEnabled: true });
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: any) => {
      const value = await invoke(command, args);
      return command === 'list_remote_targets' ? value.map((item: any) => ({ ...item, name: 'orchard-build-07' })) : value;
    };
  });
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  const phone = page.locator('[data-mobile-remote-capsule]');
  const name = page.locator('.sidebar-host strong');
  await expect(name).toHaveText('orchard-build-07');
  await expect(phone).toBeVisible();
  const edge = page.locator('[role="separator"][aria-valuenow]').first();
  for (const width of [248, 216]) {
    if (width === 216) { await edge.focus(); await page.keyboard.press('Home'); }
    await expect.poll(async () => Math.round((await page.locator('.sidebar').boundingBox())!.width)).toBe(width);
    // The row of icons settles its columns once the new width has been measured.
    await expect.poll(async () => {
      const [host, icon] = [(await page.locator('.sidebar-host').boundingBox())!, (await phone.boundingBox())!];
      return {
        cut: await name.evaluate((node) => node.scrollWidth > node.clientWidth),
        small: icon.width <= 44, apart: icon.x >= host.x + host.width - 1, inside: icon.x + icon.width <= width,
      };
    }, { message: `${width}` }).toEqual({ cut: false, small: true, apart: true, inside: true });
  }
  await expect(phone).toHaveAccessibleName(locale === 'zh' ? /^手机远程 · / : /^Mobile · /);
});

test('sidebar capsule & handoff dialog surface listenError with working Retry restart and port fix action', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true, listenError: 'address already in use (0.0.0.0:37219)' });
  await page.goto('/');

  const capsule = page.locator('[data-mobile-remote-capsule]');
  await expect(capsule).toHaveAttribute('data-state', 'error');
  await expect(capsule).toContainText('连接异常');

  await capsule.click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('address already in use (0.0.0.0:37219)');
  await expect(dialog.locator('[data-mobile-pair-qr]')).toHaveCount(0);

  // Clicking fix port closes the handoff dialog and jumps straight to mobile settings with security/port expanded.
  await dialog.getByRole('button', { name: '前往设置修复端口' }).click();
  await expect(page.locator('[data-mobile-remote-settings]')).toBeVisible();
  await expect(page.locator('[data-collapsible="security"] button[aria-expanded="true"]')).toBeVisible();
  await page.keyboard.press('Escape');

  // Reopen handoff dialog, free the port conflict, and click Retry -> forces disable/re-enable restart and recovers.
  await capsule.click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.setPortConflict(null);
  });
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog.locator('[data-mobile-pair-qr]')).toBeVisible();
  await expect(capsule).toHaveAttribute('data-state', 'online');

  const calls = await getCalls(page);
  expect(calls.configUpdates).toEqual([{ enabled: false }, { enabled: true }]);
  expect(pageErrors).toEqual([]);
});

test('RemoteControlSettings enabling into a listenError suppresses green running state, expands port editor, disables pairing, and recovers via Retry', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: false,
    portConflictError: 'address already in use (0.0.0.0:37219)',
    relayActiveDespiteListenError: true,
  });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  const panel = modal.locator('[data-mobile-remote-settings]');

  // Security/port section and other sub-sections stay hidden while disabled.
  await expect(panel.locator('[data-collapsible="security"]')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '配对新设备' })).toHaveCount(0);

  // Flip the service toggle ON into a port conflict (even with relay bridge running):
  await panel.getByRole('switch', { name: '开启手机远程控制' }).click();

  // Must surface listenError with recovery actions, NOT green enabledSaved banner or green Running badge.
  await expect(panel).toContainText('监听异常：address already in use (0.0.0.0:37219)');
  await expect(panel.getByText('已开启手机远程控制。')).toHaveCount(0);
  await expect(panel.getByText('服务运行中', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('监听异常', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '配对新设备' })).toBeDisabled();
  await expect(panel.locator('[data-collapsible="security"] button[aria-expanded="true"]')).toBeVisible();
  await expect(panel.getByRole('button', { name: '修改端口' })).toBeVisible();

  // Free the port conflict and click Retry -> performs disable/re-enable restart and recovers cleanly.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.setPortConflict(null);
  });
  await panel.getByRole('button', { name: '重试' }).click();
  await expect(panel.getByText('服务运行中', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '配对新设备' })).toBeEnabled();

  const calls = await getCalls(page);
  expect(calls.configUpdates).toEqual([{ enabled: true }, { enabled: false }, { enabled: true }]);
  expect(pageErrors).toEqual([]);
});

test('cloudflared quick tunnel Stop button stays enabled with Stop label and cancels while starting', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: true,
    quickTunnelAvailable: true,
    deferQuickTunnelStart: true,
  });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  const panel = modal.locator('[data-mobile-remote-settings]');
  await panel.locator('[data-collapsible="network"] button').first().click();

  const tunnelCard = panel.locator('[data-quick-tunnel-card]');
  await tunnelCard.getByRole('button', { name: '启动快捷隧道' }).click();

  // While state === 'starting' and startQuickTunnel is still in-flight, Stop stays clickable and is NOT mislabeled "正在停止…".
  await expect(tunnelCard).toContainText('启动中');
  const stopButton = tunnelCard.getByRole('button', { name: '停止隧道' });
  await expect(stopButton).toBeVisible();
  await expect(stopButton).toBeEnabled();
  await expect(tunnelCard.getByText('正在停止…')).toHaveCount(0);

  await stopButton.click();
  await expect(tunnelCard).toContainText('未启动');
  const calls = await getCalls(page);
  expect(calls.quickTunnelStarts).toBe(1);
  expect(calls.quickTunnelStops).toBe(1);
  expect(pageErrors).toEqual([]);
});

test('workbench stageTail and session row menu "Continue on phone" pass targetSessionId & kind to pairing ticket', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const conv = snapshot({
    id: 'a1',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '重构远程控制交互', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: true },
      agentMessage('m1', '已准备好。', { turnId: 'turn-1' }),
    ],
  });

  await installAcpMock(page, { conversations: [conv] });
  await installMobileRemoteHarness(page, { enabled: true });
  await openWorkbench(page);

  // 1. Trigger handoff from the Stage More -> More submenu (R3 minimalist stage header).
  await expect(page.locator('[data-tool="mobile-handoff"]')).toHaveCount(0);
  const stageSubmenu = await openStageMoreSubmenu(page);
  const stageMenuMobile = stageSubmenu.locator('[data-stage-menu-mobile]');
  await expect(stageMenuMobile).toBeVisible();
  await stageMenuMobile.click();

  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-mobile-handoff-target="a1"]')).toContainText('AI 对话');
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toContainText('session=a1&kind=acp');

  // Primary surface shows 1-step smart QR + clickable web link + 8-char short code without dual-track radio tabs.
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog.locator('[data-mobile-pair-short-code]')).toHaveText('ABCD-1001');
  // Tucked-away advanced drawer reveals Companion App pairing code, legacy note, install guidance, and App QR switch.
  const advanced = dialog.locator('[data-mobile-pair-advanced]');
  await advanced.locator('summary').click();
  await expect(dialog.locator('[data-mobile-pair-uri]')).toHaveText('#pair=MOCK_WEB_1&session=a1&kind=acp');
  await expect(dialog).toContainText('旧版配对后需在任务中心手动选择会话');
  await expect(dialog.locator('[data-companion-install-guide]')).toContainText('GitHub Releases');
  await dialog.getByRole('button', { name: '改用伴侣 App 二维码' }).click();
  await expect(dialog.locator('[data-mobile-pair-short-code]')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // 2. Trigger handoff from the session row context menu (`buildSessionRowMenu` -> More submenu, R13).
  const sessionTab = page.locator('[role="tab"][data-session-id="a1"]');
  await expect(sessionTab).toBeVisible();
  await sessionTab.click({ button: 'right' });
  const rowMore = page.locator('[data-workbench-menu="root"] [data-session-menu-more]');
  if (await rowMore.count()) {
    await rowMore.click();
  }
  const rowMobileAction = page.locator('[data-session-menu-mobile]');
  await expect(rowMobileAction).toBeVisible();
  await expect(rowMobileAction).toContainText('在手机上继续');
  await rowMobileAction.click();

  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-mobile-handoff-target="a1"]')).toBeVisible();

  const calls = await getCalls(page);
  expect(calls.ticketRequests).toEqual([
    { ttlSeconds: null, targetSessionId: 'a1', targetSessionKind: 'acp' },
    { ttlSeconds: null, targetSessionId: 'a1', targetSessionKind: 'acp' },
  ]);
  expect(pageErrors).toEqual([]);
});

test('desktop Remote Control settings: focused first screen, elevated red-line, progressive disclosure, and relay config', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: false, pendingSecretApprovals: 1 });
  await page.goto('/');

  // Settings search discovers the mobile master switch entry while hiding disabled sub-section anchors.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  const searchInput = modal.getByLabel('搜索设置');
  await searchInput.fill('中继');
  await expect(modal.getByRole('region', { name: '设置搜索结果' }).getByRole('button', { name: /手机远程控制/ })).toHaveCount(0);
  await searchInput.fill('手机远程控制');
  const searchHit = modal.getByRole('region', { name: '设置搜索结果' }).getByRole('button', { name: /手机远程控制/ }).first();
  await expect(searchHit).toBeVisible();
  await searchHit.click();

  const panel = modal.locator('[data-mobile-remote-settings]');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('未开启', { exact: true })).toBeVisible();

  // While disabled, only the master switch & description remain; sub-sections, keep-awake, pair button, and redline notice are hidden.
  await expect(panel.getByRole('button', { name: '配对新设备' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '刷新' })).toHaveCount(0);
  await expect(panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' })).toHaveCount(0);
  await expect(panel.locator('[data-secret-redline-notice]')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-devices')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-network')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-security')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-notify')).toHaveCount(0);

  // Enable remote control service -> sub-sections, elevated redline notice, and LAN/Tailscale endpoints appear immediately.
  const enableSwitch = panel.getByRole('switch', { name: '开启手机远程控制' });
  await expect(enableSwitch).not.toBeChecked();
  await enableSwitch.click();
  await expect(enableSwitch).toBeChecked();
  await expect(panel.getByText('服务运行中', { exact: true })).toBeVisible();

  // Prompt Secrets desktop-only red-line notice is automatically elevated to top when enabled and pending > 0.
  const redline = panel.locator('[data-secret-redline-notice]');
  await expect(redline).toBeVisible();
  await expect(redline).toContainText('Prompt Secrets 仅限桌面端审批');
  await expect(redline).toContainText('当前有 1 条密钥审批等待桌面处理');

  // Primary surface shows compact human-friendly reachability pills without raw URLs or technical jargon.
  const reachability = panel.locator('[data-reachability-summary]');
  await expect(reachability).toBeVisible();
  await expect(reachability).toContainText('同 Wi-Fi 可用');
  await expect(reachability).toContainText('Tailscale 可用');
  await expect(panel).not.toContainText('ws://');
  await expect(panel).not.toContainText('_cliora-remote._tcp');
  await expect(panel).not.toContainText('RFC 8291');
  await expect(panel).not.toContainText('VAPID');
  expect((await getCalls(page)).ticketRequests).toHaveLength(0);

  // Network, notifications, and security advanced disclosures are all collapsed by default.
  await expect(panel.locator('[data-collapsible="network"] button[aria-expanded="false"]')).toBeVisible();
  await expect(panel.locator('[data-collapsible="notify"] button[aria-expanded="false"]')).toBeVisible();
  await expect(panel.locator('[data-collapsible="security"] button[aria-expanded="false"]')).toBeVisible();
  await expect(panel.locator('[data-collapsible="network"]')).toContainText('同 Wi-Fi 已就绪 · Tailscale 已就绪');
  await expect(panel.getByRole('button', { name: '配对新设备' })).toBeEnabled();

  // Expand Network collapsible to verify LAN/Tailscale tiers, plain-language discovery label, and flattened Public Internet section (no nested collapsible).
  await panel.locator('[data-collapsible="network"] button').first().click();
  await expect(panel.locator('[data-network-tier="advanced"]')).toBeVisible();
  await expect(panel.locator('[data-network-tier="advanced"] button[aria-expanded]')).toHaveCount(0);
  await expect(panel.locator('[data-network-tier="lan"]')).toContainText('ws://192.168.1.42:37219/ws');
  await expect(panel.locator('[data-mdns-control]')).toContainText('局域网自动发现');
  await expect(panel.locator('[data-mdns-control]')).not.toContainText('_cliora-remote._tcp');
  await expect(panel.locator('[data-network-tier="tailscale"]')).toContainText('已就绪，外出可用');
  await expect(panel.locator('[data-network-tier="tailscale"]')).toContainText('ws://100.88.12.5:37219/ws');

  const keepAwakeSwitch = panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' });
  await keepAwakeSwitch.click();
  await expect(keepAwakeSwitch).toBeChecked();

  // Expand Security collapsible and toggle persistent rules.
  await panel.locator('[data-collapsible="security"] button').first().click();
  const persistentSwitch = panel.getByRole('switch', { name: '允许已授权手机修改持久权限规则与 autoApprove' });
  await expect(persistentSwitch).not.toBeChecked();
  await persistentSwitch.click();
  await expect(persistentSwitch).toBeChecked();

  // Configure external Tunnel + Self-Hosted E2EE Relay directly inside the flattened Public Internet section.
  await panel.getByLabel('外部隧道 URL（可选）').fill('wss://tunnel.example.com/ws');
  await panel.getByLabel('自托管 E2EE 中继 URL（可选）').fill('wss://relay.example.com/ws');
  await panel.getByLabel('中继房间 ID').fill('studio-room-1');
  await panel.getByLabel('中继房间密钥').fill('super-room-secret');
  await panel.getByRole('button', { name: '保存网络与中继设置' }).click();

  await expect(panel.getByText('已保存密钥', { exact: true })).toBeVisible();
  await expect(panel.getByText('中继桥接状态: 已连接').first()).toBeVisible();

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

test('three-tier networking: Tailscale 3-step guide, cloudflared quick tunnel, one-click relay generation, and connectivity self-check', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true, hasTailscale: false, quickTunnelAvailable: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  const panel = modal.locator('[data-mobile-remote-settings]');

  // When only LAN is available, the collapsed network summary clearly guides users to expand for remote access.
  await expect(panel.locator('[data-collapsible="network"] button[aria-expanded="false"]')).toBeVisible();
  await expect(panel.locator('[data-collapsible="network"]')).toContainText('仅同 Wi-Fi 可用');

  // Expand Network disclosure, then verify Tailscale 3-step setup guide and flattened Public Internet section.
  await panel.locator('[data-collapsible="network"] button').first().click();
  const tsTier = panel.locator('[data-network-tier="tailscale"]');
  await expect(tsTier).toContainText('未检测到');
  await expect(tsTier).toContainText('三步开启外出免配置访问');

  // Start and stop optional `cloudflared` quick tunnel directly without a second nested disclosure click.
  const tunnelCard = panel.locator('[data-quick-tunnel-card]');
  await expect(tunnelCard).toBeVisible();
  await tunnelCard.getByRole('button', { name: '启动快捷隧道' }).click();
  await expect(tunnelCard).toContainText('https://jade-studio.trycloudflare.com');
  await expect(tunnelCard).toContainText('在线');
  await tunnelCard.getByRole('button', { name: '停止隧道' }).click();
  await expect(tunnelCard).toContainText('未启动');

  // One-click generate random Room ID & 32-byte Base64 token + turnkey Web-bundled GHCR Docker command (zero secret leak, no manual volume mount).
  await panel.locator('[data-generate-relay-config]').click();
  const roomInput = panel.getByLabel('中继房间 ID');
  const tokenInput = panel.getByLabel('中继房间密钥');
  await expect(roomInput).toHaveValue(/^studio-[a-z0-9]{8}$/);
  const generatedToken = await tokenInput.inputValue();
  expect(generatedToken.length).toBeGreaterThanOrEqual(40);
  await expect(panel).not.toContainText(generatedToken);
  const dockerPre = panel.locator('pre').first();
  await expect(dockerPre).toContainText('CLIORA_RELAY_TOKEN="<YOUR_ROOM_TOKEN>"');
  await expect(dockerPre).toContainText('ghcr.io/sakullla/cliora-mobile-relay:latest');
  await expect(dockerPre).not.toContainText('mobile-app/dist:/usr/share/cliora-mobile-web');
  await expect(dockerPre).not.toContainText('CLIORA_RELAY_WEB_DIR=""');
  await panel.getByRole('radio', { name: '仅转发' }).click();
  await expect(dockerPre).toContainText('CLIORA_RELAY_WEB_DIR=""');
  await panel.getByRole('radio', { name: '开箱即用（内置 Web/PWA）' }).click();
  await expect(dockerPre).not.toContainText('CLIORA_RELAY_WEB_DIR=""');

  // Save relay URL and run multi-path connectivity self-check (`mobile_remote_diagnose`).
  await panel.getByLabel('自托管 E2EE 中继 URL（可选）').fill('wss://relay.example.com/ws');
  await panel.getByRole('button', { name: '保存网络与中继设置' }).click();

  await panel.locator('[data-diagnose-button]').click();
  const diagPanel = panel.locator('[data-diagnose-panel]');
  await expect(diagPanel).toBeVisible();
  await expect(diagPanel.locator('[data-diagnose-path="listener"]')).toContainText('可用');
  await expect(diagPanel.locator('[data-diagnose-path="lan"]')).toContainText('可用');
  await expect(diagPanel.locator('[data-diagnose-path="tailscale"]')).toContainText('未配置');
  await expect(diagPanel.locator('[data-diagnose-path="relay"]')).toContainText('异常');
  await expect(diagPanel.locator('[data-diagnose-path="relay"]')).toContainText('中继房间鉴权失败');

  const calls = await getCalls(page);
  expect(calls.quickTunnelStarts).toBe(1);
  expect(calls.quickTunnelStops).toBe(1);
  expect(calls.diagnoseCalls).toBe(1);
  expect(pageErrors).toEqual([]);
});

test('missing cloudflared binary shows lightweight install hint without errors', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true, quickTunnelAvailable: false });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  const panel = modal.locator('[data-mobile-remote-settings]');
  await panel.locator('[data-collapsible="network"] button').first().click();

  const tunnelCard = panel.locator('[data-quick-tunnel-card]');
  await expect(tunnelCard).toContainText('本机未检测到 cloudflared');
  await expect(tunnelCard).toContainText('brew install cloudflared');
  await expect(tunnelCard.getByRole('button', { name: '启动快捷隧道' })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('1-step smart QR pairing sub-view keeps primary surface clean, tucks advanced options, supports real-time pairing event, regenerate, and Escape', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);
  await modal.getByRole('button', { name: '配对新设备' }).click();

  const pairView = modal.locator('[data-mobile-pair-view]');
  await expect(pairView).toBeVisible();

  // Primary surface shows one smart QR code, clickable pairing link, and 8-char short code with zero dual-track radio clutter.
  await expect(pairView.getByRole('radio')).toHaveCount(0);
  const qrImg = pairView.locator('[data-mobile-pair-qr]');
  await expect(qrImg).toBeVisible();
  await expect(qrImg).toHaveAttribute('src', /^data:image\/svg\+xml;charset=utf-8,/);
  await expect(pairView.locator('[data-mobile-pair-web-url]')).toHaveText('http://192.168.1.42:37219/#pair=MOCK_WEB_1');
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveText('ABCD-1001');

  // Tucked-away advanced disclosure reveals Companion App URI, install guide, host fingerprint, and included endpoints.
  const advanced = pairView.locator('[data-mobile-pair-advanced]');
  await expect(advanced).not.toHaveAttribute('open', '');
  await advanced.locator('summary').click();
  const uriCode = pairView.locator('[data-mobile-pair-uri]');
  await expect(uriCode).toHaveText('cliora-pair://v1/MOCK_TICKET_1_SECURE');
  await expect(pairView).toContainText('A1B2-C3D4-E5F6-0718');
  await expect(pairView).toContainText('ws://192.168.1.42:37219/ws');
  await expect(pairView.locator('[data-companion-install-guide]')).toBeVisible();

  // Switching to Companion App QR hides the 8-char Web short code; regenerating issues a brand new single-use ticket.
  await pairView.getByRole('button', { name: '改用伴侣 App 二维码' }).click();
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveCount(0);
  await pairView.getByRole('button', { name: '重新生成' }).click();
  await expect(pairView.locator('[data-mobile-pair-uri]')).toHaveText('cliora-pair://v1/MOCK_TICKET_2_SECURE');
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveCount(0);

  // Returning to 1-step QR restores the clickable link and new 8-char short code.
  await pairView.getByRole('button', { name: '返回一键扫码' }).click();
  await expect(pairView.locator('[data-mobile-pair-web-url]')).toHaveText('http://192.168.1.42:37219/#pair=MOCK_WEB_2');
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveText('ABCD-1002');

  // Real-time `device_paired` event shows live success feedback in the pairing sub-view.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.emitMobileRemoteChanged({
      kind: 'device_paired',
      deviceId: 'dev-web-chrome',
      deviceName: 'Chrome on Android',
      platform: 'web',
      transport: 'lan',
    });
  });
  await expect(pairView.locator('[data-mobile-pair-success]')).toContainText('已配对成功：Chrome on Android');
  await expect(pairView.locator('[data-mobile-pair-success]')).toContainText('Web 浏览器');

  // Escape leaves the sub-view while keeping the Settings modal open, and the new Web device is listed.
  await page.keyboard.press('Escape');
  await expect(modal).toBeVisible();
  await expect(modal.locator('[data-mobile-remote-settings]')).toBeVisible();
  await expect(modal.locator('[data-paired-device="dev-web-chrome"]')).toContainText('Web 浏览器');
  expect(pageErrors).toEqual([]);
});

test('pairing panel hides 8-char short code when webUrl points to a relay-only origin', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: true,
    relayUrl: 'wss://relay.example.com/ws',
    ticketWebUrlBase: 'https://relay.example.com',
    ticketEndpointsOverride: [
      { kind: 'lan', url: 'ws://192.168.1.42:37219/ws', priority: 10 },
      { kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 },
    ],
  });
  await page.goto('/');

  // 1. Check in Settings pairing sub-view: Web/PWA tab hides short code for relay-only webUrl origin.
  const modal = await openMobileRemoteSettings(page);
  await modal.getByRole('button', { name: '配对新设备' }).click();
  const pairView = modal.locator('[data-mobile-pair-view]');
  await expect(pairView).toBeVisible();
  await expect(pairView.locator('[data-mobile-pair-qr]')).toBeVisible();
  await expect(pairView.locator('[data-mobile-pair-web-url]')).toHaveText('https://relay.example.com/#pair=MOCK_WEB_1');
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveCount(0);

  // Tucked-away advanced section still exposes full `cliora-pair://` URI without short code.
  await pairView.locator('[data-mobile-pair-advanced] summary').click();
  await expect(pairView.locator('[data-mobile-pair-uri]')).toHaveText('cliora-pair://v1/MOCK_TICKET_1_SECURE');
  await expect(pairView.locator('[data-mobile-pair-short-code]')).toHaveCount(0);

  // 2. Check in sidebar handoff dialog as well.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('[data-mobile-remote-capsule]').click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toHaveText('https://relay.example.com/#pair=MOCK_WEB_2');
  await expect(dialog.locator('[data-mobile-pair-short-code]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('R10: pairing panel keeps reachable relay QR and URL visible and responsive while background web probe is in flight', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: true,
    relayUrl: 'wss://relay.example.com/ws',
    ticketWebUrlBase: 'https://relay.example.com',
    deferRelayWebProbe: true,
    ticketEndpointsOverride: [
      { kind: 'lan', url: 'ws://192.168.1.42:37219/ws', priority: 10 },
      { kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 },
    ],
  });
  await page.goto('/');

  await page.locator('[data-mobile-remote-capsule]').click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog).toBeVisible();

  // While the background relay_web probe is still pending, QR and link stay immediately visible & usable!
  await expect(dialog.locator('[data-mobile-pair-qr]')).toBeVisible();
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toHaveText('https://relay.example.com/#pair=MOCK_WEB_1');
  await expect(dialog.locator('[data-mobile-pair-probing]')).toBeVisible();
  await expect(dialog.locator('[data-mobile-pair-unavailable]')).toHaveCount(0);

  // Once the background probe resolves as available, the probing badge clears smoothly with zero disruption.
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.resolveRelayWebProbe();
  });
  await expect(dialog.locator('[data-mobile-pair-probing]')).toHaveCount(0);
  await expect(dialog.locator('[data-mobile-pair-qr]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('English dark handoff explains loopback without showing an unusable QR code', async ({ page }) => {
  await installAcpMock(page, { theme: 'dark' });
  await installMobileRemoteHarness(page, {
    enabled: true,
    ticketWebUrlBase: 'http://127.0.0.2:37219',
    ticketEndpointsOverride: [{ kind: 'lan', url: 'ws://127.0.0.2:37219/ws', priority: 10 }],
  });
  await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
  await page.goto('/');
  await page.locator('[data-mobile-remote-capsule]').click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog.locator('[data-mobile-pair-unavailable]')).toContainText('No LAN or remote path detected');
  await expect(dialog.locator('[data-mobile-pair-qr]')).toHaveCount(0);
  await expect(dialog.locator('[data-mobile-pair-short-code]')).toHaveCount(0);
  await expect(dialog.locator('[data-mobile-pair-uri]')).toHaveCount(0);
  await expect(dialog.locator('[data-mobile-handoff-routes]')).toContainText('No LAN or remote path detected');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('App pairing with LAN and a connected loopback relay only advertises the local network', async ({ page }) => {
  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: true,
    hasTailscale: false,
    relayUrl: 'ws://127.0.0.1:8787/ws',
    relayActiveDespiteListenError: true,
  });
  await page.goto('/');
  await page.locator('[data-mobile-remote-capsule]').click();
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  await expect(dialog.locator('[data-mobile-pair-qr]')).toBeVisible();
  await dialog.locator('[data-mobile-pair-advanced] summary').click();
  await expect(dialog.locator('[data-mobile-pair-route="lan"]')).toContainText('同一网络');
  const routes = dialog.locator('[data-mobile-handoff-routes]');
  await expect(routes).toContainText('同 Wi-Fi / 局域网');
  await expect(routes).not.toContainText('自托管中继');
});

test('relay verification keeps host, app and web stages separate and never copies endpoint data', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 850 });
  await installAcpMock(page);
  await installMobileRemoteHarness(page, {
    enabled: true,
    relayUrl: 'wss://relay.example.com/ws',
    ticketWebUrlBase: 'https://relay.example.com',
    relayWebAbsent: true,
  });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  const verification = modal.locator('[data-relay-verification]');
  await verification.locator('summary').first().focus();
  await page.keyboard.press('Enter');
  await verification.locator('[data-relay-run]').click();
  await expect(verification.locator('[data-relay-step="relay_host"]')).toContainText('桌面尚未连接');
  await expect(verification.locator('[data-relay-step="relay_web"]')).toContainText('未托管网页');
  await expect(verification.locator('[data-relay-step="relay_device"]')).toContainText('暂无设备');
  await verification.getByText('预览脱敏诊断').click();
  const preview = verification.locator('[data-relay-preview]');
  await expect(preview).toContainText('relay_host_offline');
  await expect(preview).not.toContainText('SHOULD_NOT_LEAK');
  await expect(preview).not.toContainText('relay.example.com');
  await verification.getByRole('button', { name: '复测房间鉴权' }).click();
  await expect.poll(async () => (await getCalls(page)).diagnoseCalls).toBe(6);
  await verification.getByRole('button', { name: '前往配对' }).click();
  await expect(modal.locator('[data-mobile-pair-unavailable]')).toContainText('未托管网页');
  await expect(modal.locator('[data-mobile-pair-qr]')).toHaveCount(0);
  await modal.getByRole('button', { name: '伴侣 App 配对' }).click();
  await expect(modal.locator('[data-mobile-pair-qr]')).toBeVisible();
  await expect(modal.locator('[data-mobile-pair-uri]')).toHaveText('cliora-pair://v1/MOCK_TICKET_1_SECURE');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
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

test('offline notification channels CRUD with preset templates, test send, and audit log viewer', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const modal = await openMobileRemoteSettings(page);

  // Expand Offline Notifications collapsible section and verify plain-language Web Push copy (no VAPID/RFC 8291 jargon).
  await modal.locator('[data-collapsible="notify"] button').first().click();
  const webPushRow = modal.locator('[data-web-push-control]');
  await expect(webPushRow).toBeVisible();
  await expect(webPushRow).toContainText('浏览器后台推送');
  await expect(webPushRow).not.toContainText('VAPID');
  await expect(webPushRow).not.toContainText('RFC 8291');

  // Failed test send persists `lastStatus: 'failed'` and renders both banner & per-channel failure badge.
  const webhookRow = modal.locator('[data-notify-channel="ch-1"]');
  await expect(webhookRow).toBeVisible();
  await webhookRow.getByRole('button', { name: '发送测试' }).click();
  await expect(modal).toContainText('「Team Webhook」发送失败：connection refused');
  await expect(webhookRow).toContainText('上次发送失败：connection refused');

  // Add a Bark channel via sub-view using the one-click Bark preset template first.
  await modal.getByRole('button', { name: '新增通知通道' }).click();
  const form = modal.locator('[data-mobile-channel-form]');
  await expect(form).toBeVisible();
  await form.locator('[data-notify-preset="bark"]').click();
  await expect(form.getByLabel('通道名称')).toHaveValue('iPhone Bark 推送');
  await expect(form.getByLabel('接收地址（URL）')).toHaveValue('https://api.day.app/<your-bark-key>');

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

  // Expand Security collapsible and inspect redline notice + Audit Log viewer sub-view.
  await modal.locator('[data-collapsible="security"] button').first().click();
  await expect(modal.locator('[data-secret-redline-notice]')).toBeVisible();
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
  const inspectorToggle = page.locator('[data-stage-changes]').first();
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

test('R6 regression: disabling mobile remote auto-closes handoff dialog, resets settings subView, hides search sub-anchors, and restores persisted state on re-enable without affecting SSH hosts', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const conv = snapshot({
    id: 'a1',
    state: 'running',
    timeline: [agentMessage('m1', 'ready')],
  });

  await installAcpMock(page, { conversations: [conv] });
  await installMobileRemoteHarness(page, {
    enabled: true,
    remoteSshEnabled: true,
    relayUrl: 'wss://relay.example.com/ws',
    pendingSecretApprovals: 1,
  });
  await page.goto('/');
  await openWorkbench(page);

  const capsule = page.locator('[data-mobile-remote-capsule]');
  const dialog = page.locator('[data-mobile-handoff-dialog]');
  const sessionTab = page.locator('[role="tab"][data-session-id="a1"]');

  // 1. Enabled state: sidebar capsule, Stage More handoff entry, and SSH host switcher are visible.
  await expect(capsule).toBeVisible();
  await expect(page.locator('[data-tool="mobile-handoff"]')).toHaveCount(0);
  await expect(page.locator('.sidebar-host')).toBeVisible();

  // Open handoff dialog from Stage More -> More submenu, then disable externally -> dialog auto-closes and entries disappear.
  const enabledSubmenu = await openStageMoreSubmenu(page);
  await expect(enabledSubmenu.locator('[data-stage-menu-mobile]')).toBeVisible();
  await enabledSubmenu.locator('[data-stage-menu-mobile]').click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.setEnabled(false);
  });
  await expect(dialog).toHaveCount(0);
  await expect(capsule).toHaveCount(0);
  const disabledSubmenu = await openStageMoreSubmenu(page);
  await expect(disabledSubmenu.locator('[data-stage-menu-mobile]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.sidebar-host')).toBeVisible();

  await sessionTab.click({ button: 'right' });
  await expect(page.locator('[data-session-menu-mobile]')).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '在手机上继续' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 2. Settings search while disabled: keeps master switch & SSH hosts, hides mobile sub-section anchors.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  const searchInput = modal.getByLabel('搜索设置');
  const searchRegion = modal.getByRole('region', { name: '设置搜索结果' });

  for (const hiddenQuery of ['中继', '审计', '离线通知', '防休眠']) {
    await searchInput.fill(hiddenQuery);
    await expect(searchRegion.getByRole('button', { name: /手机远程控制/ })).toHaveCount(0);
  }

  // SSH remote host settings search entry stays intact while mobile remote is disabled.
  await searchInput.fill('远程主机');
  await expect(searchRegion.getByRole('button', { name: /远程主机/ }).first()).toBeVisible();

  await searchInput.fill('手机远程控制');
  const mobileHit = searchRegion.getByRole('button', { name: /手机远程控制/ }).first();
  await expect(mobileHit).toBeVisible();
  await mobileHit.click();

  const panel = modal.locator('[data-mobile-remote-settings]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('#settings-mobile-devices')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-network')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-security')).toHaveCount(0);
  await expect(panel.locator('#settings-mobile-notify')).toHaveCount(0);
  await expect(panel.locator('[data-secret-redline-notice]')).toHaveCount(0);

  // 3. Re-enable -> persisted devices, relay URL, redline notice, and search sub-anchors restore immediately.
  const enableSwitch = panel.getByRole('switch', { name: '开启手机远程控制' });
  await enableSwitch.click();
  await expect(enableSwitch).toBeChecked();
  await expect(panel.locator('[data-paired-device="dev-iphone"]')).toBeVisible();
  await expect(panel.locator('[data-secret-redline-notice]')).toBeVisible();
  await expect(panel.getByLabel('自托管 E2EE 中继 URL（可选）')).toHaveValue('wss://relay.example.com/ws');

  // Toggle keepAwake ON so we can verify persistence across another disable/re-enable cycle.
  const keepAwakeSwitch = panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' });
  await keepAwakeSwitch.click();
  await expect(keepAwakeSwitch).toBeChecked();

  // Search sub-anchor now resolves again while enabled.
  await searchInput.fill('中继');
  await expect(searchRegion.getByRole('button', { name: /手机远程控制/ }).first()).toBeVisible();
  await searchInput.fill('');

  // 4. Enter pairing sub-view, then disable externally -> subView resets back to disabled main view.
  await panel.getByRole('button', { name: '配对新设备' }).click();
  await expect(modal.locator('[data-mobile-pair-view]')).toBeVisible();
  await page.evaluate(() => {
    (window as any).__mobileRemoteTest.setEnabled(false);
  });
  await expect(modal.locator('[data-mobile-pair-view]')).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('switch', { name: '开启手机远程控制' })).not.toBeChecked();
  await expect(panel.locator('#settings-mobile-devices')).toHaveCount(0);

  // 5. Re-enable again -> keepAwake, paired devices, relay URL, and desktop workbench entries all restore.
  await panel.getByRole('switch', { name: '开启手机远程控制' }).click();
  await expect(panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' })).toBeChecked();
  await expect(panel.locator('[data-paired-device="dev-iphone"]')).toBeVisible();
  await expect(panel.getByLabel('自托管 E2EE 中继 URL（可选）')).toHaveValue('wss://relay.example.com/ws');

  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(capsule).toBeVisible();
  const reEnabledStageSubmenu = await openStageMoreSubmenu(page);
  await expect(reEnabledStageSubmenu.locator('[data-stage-menu-mobile]')).toBeVisible();
  await page.keyboard.press('Escape');
  await sessionTab.click({ button: 'right' });
  const reEnabledRowMore = page.locator('[data-workbench-menu="root"] [data-session-menu-more]');
  if (await reEnabledRowMore.count()) {
    await reEnabledRowMore.click();
  }
  await expect(page.locator('[data-session-menu-mobile]')).toBeVisible();
  await expect(page.locator('[data-session-menu-mobile]')).toContainText('在手机上继续');
  await page.keyboard.press('Escape');
  if (await page.locator('[data-workbench-menu="root"]').count()) {
    await page.keyboard.press('Escape');
  }
  expect(pageErrors).toEqual([]);
});

for (const width of [1160, 720]) for (const theme of ['light', 'dark'] as const) {
  test(`groups are separated by one line each, all of the same length (${width}px, ${theme})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 2600 });
    await page.emulateMedia({ colorScheme: theme });
    await installAcpMock(page);
    await installMobileRemoteHarness(page, { enabled: true, hasTailscale: true, quickTunnelAvailable: true });
    await page.goto('/');
    const modal = await openMobileRemoteSettings(page);
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const panel = modal.locator('[data-mobile-remote-settings]');
    await expect(panel.locator('[data-paired-device]').first()).toBeVisible();
    /** Every line drawn across the panel, from top to bottom. */
    const lines = () => panel.evaluate((root) => {
      const found = [...root.querySelectorAll<HTMLElement>('section, section div, section ul, section li')].flatMap((node) => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        // A framed box is no separator, and a filled one keeps its own lines inside.
        if (!box.height || Number.parseFloat(style.borderLeftWidth)) return [];
        for (let outer = node.parentElement; outer && outer !== root; outer = outer.parentElement) if (Number.parseFloat(getComputedStyle(outer).borderTopLeftRadius)) return [];
        const span = { left: Math.round(box.left), right: Math.round(box.right) };
        return [
          ...(Number.parseFloat(style.borderTopWidth) ? [{ ...span, y: Math.round(box.top) }] : []),
          ...(Number.parseFloat(style.borderBottomWidth) ? [{ ...span, y: Math.round(box.bottom) }] : []),
        ];
      });
      return found.sort((a, b) => a.y - b.y);
    });
    const check = async () => {
      const all = await lines();
      expect(all.length).toBeGreaterThan(5);
      expect(new Set(all.map((line) => `${line.left}-${line.right}`)).size).toBe(1);
      // The shortest thing between two lines is a row; anything less is a doubled line.
      const near = all.slice(1).filter((line, index) => line.y - all[index].y < 32).map((line) => line.y);
      expect(near).toEqual([]);
    };
    await check();
    await info.attach('folded', { body: await modal.screenshot(), contentType: 'image/png' });
    for (const name of ['network', 'notify', 'security']) {
      const item = panel.locator(`[data-collapsible="${name}"]`);
      const trigger = item.locator('button[aria-expanded]').first();
      if (await trigger.getAttribute('aria-expanded') === 'false') await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await info.attach(name, { body: await modal.screenshot(), contentType: 'image/png' });
      await check();
      await trigger.click();
    }
  });
}
