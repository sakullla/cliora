import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';
import {
  buildRelayDockerCommand,
  DEFAULT_VAPID_SUBJECT,
  shouldAutoCloseHandoff,
  validateVapidSubject,
} from '../../src/features/remote/mobileRemoteHelpers';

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
  expireFirstTicket?: boolean;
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
      webPushEnabled: false,
      vapidSubject: 'https://github.com/sakullla/cliora',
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
        if (typeof u.webPushEnabled === 'boolean') config.webPushEnabled = u.webPushEnabled;
        if (typeof u.vapidSubject === 'string') {
          const trimmed = u.vapidSubject.trim();
          if (trimmed.toLowerCase().includes('@localhost') || trimmed.toLowerCase().startsWith('http://')) {
            throw { code: 'invalid_request', message: 'VAPID 联系标识禁止使用 localhost 或非 HTTPS 地址' };
          }
          config.vapidSubject = trimmed || 'https://github.com/sakullla/cliora';
        }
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
          expiresAt: opts.expireFirstTicket && ticketSeq === 1 ? now - 1 : now + 300,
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

test('pairing hides expired and used codes, changes tracks by keyboard and recovers from a denied copy', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true, expireFirstTicket: true });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  await modal.getByRole('button', { name: '配对新设备' }).click();
  const view = modal.locator('[data-mobile-pair-view]');
  const qr = view.locator('[data-mobile-pair-qr]');
  await expect(view.getByText('配对码已过期，请重新生成')).toBeVisible();
  await expect(qr).toHaveCount(0);
  await view.getByRole('button', { name: '重新生成' }).click();
  await expect(qr).toBeInViewport({ ratio: 1 });
  const web = await qr.getAttribute('src');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async () => { throw new Error('denied'); } },
  }));
  await view.getByRole('button', { name: '复制链接' }).click();
  await expect(view.getByText(/未能写入剪贴板/)).toBeVisible();
  await view.getByRole('radio', { name: '手机相机' }).press('ArrowRight');
  await expect(view.getByRole('radio', { name: '伴侣 App' })).toBeChecked();
  await expect(view.getByText(/未能写入剪贴板/)).toHaveCount(0);
  await expect(qr).not.toHaveAttribute('src', web!);
  const code = view.locator('[data-mobile-pair-uri]');
  await expect(code).not.toBeVisible();
  await view.getByText('显示一次性文本配对码').click();
  await expect(code).toHaveText('cliora-pair://v1/MOCK_TICKET_2_SECURE');
  await view.getByRole('radio', { name: '手机相机' }).click();
  await expect(qr).toHaveAttribute('src', web!);
  await page.evaluate(() => (window as any).__mobileRemoteTest.emitMobileRemoteChanged({
    kind: 'device_paired', deviceId: 'dev-07', deviceName: 'Office iPad', platform: 'ios',
  }));
  await expect(view.locator('[data-mobile-pair-success]')).toContainText('Office iPad');
  await expect(qr).toHaveCount(0);
  await view.getByRole('button', { name: '管理已配对设备' }).click();
  await expect(modal.locator('#settings-mobile-devices')).toBeFocused();
  await expect(modal.locator('[data-paired-device="dev-07"]')).toBeInViewport();
  expect((await getCalls(page)).ticketRequests).toHaveLength(2);
});

test('settings refresh, unrelated switches and subviews preserve drafts, disabling clears temporary credentials', async ({ page }) => {
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  const panel = modal.locator('[data-mobile-remote-settings]');
  await panel.locator('#settings-mobile-network > button').click();
  await panel.getByLabel('自托管 E2EE 中继 URL（可选）').fill('wss://draft.example.com/ws');
  await panel.getByRole('button', { name: '一键生成房间与密钥' }).click();
  const input = panel.getByLabel('中继房间密钥');
  const draft = await input.inputValue();
  expect(draft).toHaveLength(44);
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await panel.getByRole('switch', { name: '远程控制开启时阻止系统休眠' }).click();
  await panel.getByRole('button', { name: '配对新设备' }).click();
  await expect(modal.locator('[data-mobile-pair-qr]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.locator('[data-remote-entry="pair"]')).toBeFocused();
  await expect(input).toHaveValue(draft);
  await expect(panel.getByLabel('自托管 E2EE 中继 URL（可选）')).toHaveValue('wss://draft.example.com/ws');
  expect((await getCalls(page)).configUpdates).toEqual([{ keepAwake: true }]);
  const toggle = panel.getByRole('switch', { name: '开启手机远程控制' });
  await toggle.click();
  await expect(input).toHaveCount(0);
  await toggle.click();
  await expect(input).toHaveValue('');
  await expect(panel.getByLabel('自托管 E2EE 中继 URL（可选）')).toHaveValue('');
});

test('online devices sort first and filtering keeps each repeated name tied to its own permission', async ({ page }) => {
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  await page.evaluate(() => {
    for (let n = 0; n < 5; n++) (window as any).__mobileRemoteTest.emitMobileRemoteChanged({
      kind: 'device_paired', deviceId: 'dev-11110' + n, deviceName: 'Office iPad', platform: 'ios', transport: 'tailscale',
    });
  });
  const list = modal.locator('#settings-mobile-devices');
  const rows = list.locator('[data-paired-device]');
  await expect(rows).toHaveCount(7);
  await expect(rows.first()).toHaveAttribute('data-paired-device', 'dev-iphone');
  const field = list.getByRole('textbox');
  await field.fill('iPad tailscale 111103');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-paired-device', 'dev-111103');
  await rows.getByRole('radio', { name: '完整控制' }).click();
  await expect(rows.getByRole('radio', { name: '完整控制' })).toBeChecked();
  expect((await getCalls(page)).permissionChanges).toEqual([{ deviceId: 'dev-111103', permission: 'control' }]);
  await list.getByRole('radio', { name: '在线', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await list.getByRole('button', { name: '清除筛选' }).click();
  await expect(field).toBeFocused();
  await list.getByRole('radiogroup', { name: '筛选设备' }).getByText('完整控制').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute('data-paired-device', 'dev-111103');
  await expect(list).not.toContainText('DDDDDDDD');
});

test('audit refresh keeps the search, Escape clears it before restoring focus and scroll to the opener', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  await modal.locator('#settings-mobile-security > button').click();
  const opener = modal.getByRole('button', { name: '查看审计日志' });
  await opener.click();
  const log = modal.locator('[data-mobile-audit-view]');
  const rows = log.locator('[data-audit-kind]');
  await expect(rows).toHaveCount(3);
  await log.getByRole('radio', { name: '已拒绝' }).click();
  const field = log.getByRole('textbox');
  await field.fill('iphone redline');
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('mark')).toHaveCount(2);
  await log.getByRole('button', { name: '刷新' }).click();
  await expect.poll(async () => (await getCalls(page)).auditRequests).toBe(2);
  await expect(field).toHaveValue('iphone redline');
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(rows).toHaveCount(1);
  await field.press('Escape');
  await expect(opener).toBeFocused();
  await expect(opener).toBeInViewport();
});

test('notification edits require explicit discard and restore focus on the channel row', async ({ page }) => {
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');
  const modal = await openMobileRemoteSettings(page);
  await modal.locator('#settings-mobile-notify > button').click();
  const opener = modal.locator('[data-notify-channel="ch-1"] [data-remote-entry="edit"]');
  await opener.click();
  const field = modal.getByLabel('通道名称');
  await field.fill('Office alerts');
  await field.press('Escape');
  const discard = page.getByRole('button', { name: '放弃更改', exact: true });
  await expect(discard).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).toHaveValue('Office alerts');
  await field.press('Escape');
  await discard.click();
  await expect(opener).toBeFocused();
  expect((await getCalls(page)).channelSaves).toHaveLength(0);
});

test('relay setup copies the unsaved room token only on request and keeps the Docker template redacted', async ({ page }) => {
  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');
  const panel = (await openMobileRemoteSettings(page)).locator('[data-mobile-remote-settings]');
  await panel.locator('[data-collapsible="network"] button').first().click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text: string) => { (window as any).__copiedText = text; } },
    });
  });
  const clipboard = () => page.evaluate(() => (window as any).__copiedText);
  await panel.getByLabel('自托管 E2EE 中继 URL（可选）').fill('wss://relay.example.com/ws');
  await panel.getByRole('button', { name: '一键生成房间与密钥' }).click();
  const input = panel.getByLabel('中继房间密钥');
  await expect(input).toHaveAttribute('type', 'password');
  const draft = await input.inputValue();
  expect(draft).toHaveLength(44);
  expect(await clipboard()).toBeUndefined();
  await panel.getByRole('button', { name: '复制密钥', exact: true }).click();
  await expect(panel.getByRole('button', { name: '已复制密钥' })).toBeVisible();
  expect(await clipboard()).toBe(draft);
  await panel.locator('[data-copy-docker-cmd]').click();
  expect(await clipboard()).toContain('<YOUR_ROOM_TOKEN>');
  expect(await clipboard()).not.toContain(draft);
  await panel.getByRole('button', { name: '保存网络与中继设置' }).click();
  await expect(panel.getByText('已保存密钥', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(panel.getByRole('button', { name: /复制密钥/ })).toHaveCount(0);
});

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
  // On another page the host pill sits above the compact horizontal utility row (Settings + Mobile + Theme).
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  const [homeHost, homePhone, homeTheme] = (await Promise.all([page.locator('.sidebar-host'), capsule, page.locator('.theme-cycle')].map((entry) => entry.boundingBox()))).map((box) => box!);
  expect(homePhone.y).toBeGreaterThanOrEqual(homeHost.y + homeHost.height);
  expect(homeTheme.y).toBeGreaterThanOrEqual(homeHost.y + homeHost.height);
  expect(Math.abs(homePhone.y - homeTheme.y)).toBeLessThanOrEqual(2);
  expect(homeTheme.x).toBeGreaterThanOrEqual(homePhone.x + homePhone.width);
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
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toHaveText('http://192.168.1.42:37219');
  await expect(dialog.locator('[data-mobile-pair-web-url]')).toHaveAttribute('href', 'http://192.168.1.42:37219/#pair=MOCK_WEB_1&session=a1&kind=acp');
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
  await expect(dialog.locator('[data-mobile-pair-qr], [data-mobile-pair-web-url], [data-mobile-pair-short-code]')).toHaveCount(0);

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

test('R8/R9 desktop settings: VAPID subject validation & save, relay Docker command flags, and handoff off-state helper', async ({ page }) => {
  // Pure helper contracts for T2 outcomes
  expect(DEFAULT_VAPID_SUBJECT).toBe('https://github.com/sakullla/cliora');
  expect(validateVapidSubject('')).toBe('ok');
  expect(validateVapidSubject('https://github.com/sakullla/cliora')).toBe('ok');
  expect(validateVapidSubject('mailto:ops@example.com')).toBe('ok');
  expect(validateVapidSubject('mailto:cliora@localhost')).toBe('localhost_forbidden');
  expect(validateVapidSubject('https://localhost/contact')).toBe('localhost_forbidden');
  expect(validateVapidSubject('http://example.com')).toBe('invalid_scheme');

  expect(shouldAutoCloseHandoff(false, false)).toBe(false);
  expect(shouldAutoCloseHandoff(false, true)).toBe(false);
  expect(shouldAutoCloseHandoff(true, true)).toBe(false);
  expect(shouldAutoCloseHandoff(true, false)).toBe(true);

  const turnkeyCmd = buildRelayDockerCommand(true);
  expect(turnkeyCmd).toContain('<YOUR_ROOM_TOKEN>');
  expect(turnkeyCmd).toContain('--enable-web-push');
  expect(turnkeyCmd).toContain('--trusted-proxies');
  const relayOnlyCmd = buildRelayDockerCommand(false);
  expect(relayOnlyCmd).toContain('CLIORA_RELAY_WEB_DIR=""');
  expect(relayOnlyCmd).toContain('--trusted-proxies');

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page);
  await installMobileRemoteHarness(page, { enabled: true });
  await page.goto('/');

  const panel = (await openMobileRemoteSettings(page)).locator('[data-mobile-remote-settings]');

  // Primary collapsed surface still hides VAPID jargon.
  await expect(panel).not.toContainText('VAPID');

  // 1. Network disclosure shows Docker command + deployment hint with --enable-web-push and --trusted-proxies.
  await panel.locator('[data-collapsible="network"] button').first().click();
  const networkCard = panel.locator('[data-collapsible="network"]');
  await expect(networkCard).toContainText('--enable-web-push');
  await expect(networkCard).toContainText('--trusted-proxies');

  // 2. Notification disclosure exposes VAPID subject configuration with client validation & save.
  await panel.locator('[data-collapsible="notify"] button').first().click();
  const vapidForm = panel.locator('[data-vapid-subject-form]');
  await expect(vapidForm).toBeVisible();
  const vapidInput = vapidForm.locator('input');
  await expect(vapidInput).toHaveValue(DEFAULT_VAPID_SUBJECT);

  // Rejects @localhost inline without calling backend.
  await vapidInput.fill('mailto:cliora@localhost');
  await vapidForm.getByRole('button', { name: '保存推送标识' }).click();
  await expect(vapidForm.locator('[data-vapid-subject-error]')).toBeVisible();
  expect((await getCalls(page)).configUpdates).toHaveLength(0);

  // Rejects non-HTTPS http:// inline.
  await vapidInput.fill('http://example.com');
  await vapidForm.getByRole('button', { name: '保存推送标识' }).click();
  await expect(vapidForm.locator('[data-vapid-subject-error]')).toBeVisible();
  expect((await getCalls(page)).configUpdates).toHaveLength(0);

  // Accepts valid mailto: and persists via updateConfig.
  await vapidInput.fill('mailto:alerts@example.com');
  await vapidForm.getByRole('button', { name: '保存推送标识' }).click();
  await expect(vapidForm.locator('[data-vapid-subject-error]')).toHaveCount(0);
  await expect(vapidInput).toHaveValue('mailto:alerts@example.com');

  // Reset default button restores compliant default and saves cleanly.
  await vapidForm.getByRole('button', { name: '恢复默认' }).click();
  await expect(vapidInput).toHaveValue(DEFAULT_VAPID_SUBJECT);
  await vapidForm.getByRole('button', { name: '保存推送标识' }).click();

  const calls = await getCalls(page);
  expect(calls.configUpdates).toEqual([
    { vapidSubject: 'mailto:alerts@example.com' },
    { vapidSubject: DEFAULT_VAPID_SUBJECT },
  ]);
  expect(pageErrors).toEqual([]);
});

