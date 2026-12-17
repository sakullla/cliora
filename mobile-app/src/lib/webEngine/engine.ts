/**
 * Stateful browser E2EE companion client engine (`WebCompanionEngine`) replacing
 * the legacy `browserPreviewFallback` in `mobileClient.ts`.
 *
 * Implements all 19 `mobile_*` commands, encrypted WireMessage RPC multiplexing,
 * `Subscribe` catch-up with per-host isolated cursors, exponential-backoff reconnect,
 * immediate write lockout on device revocation or host shutdown, offline overview caching,
 * and automatic `#pair=...` URL hash consumption & cleanup.
 */

import type {
  ConnectionState,
  DevicePermission,
  EndpointCandidate,
  RpcErrorPayload,
} from '../../../../src/types/mobileRemote.ts';
import type {
  AttentionItem,
  CommandError,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
  HostListResponse,
  HostProfileSummary,
  HostSyncCursors,
  LocalNotificationPayload,
  LocalNotificationRoute,
  NativeCapabilities,
  NotificationSessionKind,
  OfflineOverviewCache,
  OverviewFetchResult,
  PairOutcome,
  PairingTicketPreview,
  RemoteEvent,
  RpcRequest,
  RpcResponse,
  SecretApprovalReadonlyNotice,
  SubscribeResult,
} from '../../types/companion.ts';
import { shouldSuppressSessionNotification } from '../../models/companionModels.ts';
import { ProtocolEngineError, WebSessionCipher } from './crypto.ts';
import { unixNowSecs } from './encoding.ts';
import {
  type BrowserHistoryLike,
  type BrowserLocationLike,
  consumeWindowHashPairing,
  inspectPairingTicket,
  type WebHashPairingLaunch,
} from './pairing.ts';
import { type PageOriginContext } from './routing.ts';
import {
  type StorageLike,
  type StoredWebHostProfile,
  toHostProfileSummary,
  WebMobileStore,
} from './storage.ts';
import { WebSyncRegistry } from './sync.ts';
import {
  connectAndHandshake,
  DEFAULT_WEB_TRANSPORT_CONFIG,
  type EstablishedWebSession,
  pairWithUri,
  type WebLogicalTransport,
  type WebSocketFactory,
  type WebTransportConfig,
  WebTransportError,
} from './transport.ts';

type WireMessage =
  | { type: 'request'; id: number; request: RpcRequest }
  | {
      type: 'response';
      id: number;
      result: { status: 'ok'; data: RpcResponse } | { status: 'err'; error: RpcErrorPayload };
    }
  | { type: 'event'; seq: number; event: RemoteEvent }
  | { type: 'ping'; timestamp: number }
  | { type: 'pong'; timestamp: number };

export interface WebEngineOptions {
  storage?: StorageLike;
  storagePrefix?: string;
  transport?: Partial<WebTransportConfig>;
  webSocketFactory?: WebSocketFactory;
  pageOrigin?: PageOriginContext | null;
  rpcTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  reconnectInitialBackoffMs?: number;
  reconnectMaxBackoffMs?: number;
  autoReconnect?: boolean;
  consumeLocationHash?: boolean;
  locationObj?: BrowserLocationLike | null;
  historyObj?: BrowserHistoryLike | null;
}

interface PendingRpc {
  resolve: (res: RpcResponse) => void;
  reject: (err: CommandError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LiveSession {
  generation: number;
  hostId: string;
  hostName: string;
  transport: WebLogicalTransport;
  cipher: WebSessionCipher;
  pending: Map<number, PendingRpc>;
  nextRpcId: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  manualShutdown: boolean;
}

function makeDefaultStatus(): ConnectionStatus {
  return {
    hostId: null,
    hostName: null,
    state: 'host_offline',
    activeTransport: null,
    activeEndpoint: null,
    permission: null,
    allowPersistentRules: false,
    sessionBindingId: null,
    reason: null,
    attemptCount: 0,
    lastConnectedAt: null,
    routeAttempts: [],
  };
}

function toCommandError(err: unknown): CommandError {
  if (err instanceof WebTransportError) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
    };
  }
  if (err instanceof ProtocolEngineError) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
    };
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.code === 'string' && typeof rec.message === 'string') {
      return {
        code: rec.code,
        message: rec.message,
        retryable: Boolean(rec.retryable),
      };
    }
    if (typeof rec.message === 'string') {
      return { code: 'internal_error', message: rec.message, retryable: false };
    }
  }
  return {
    code: 'internal_error',
    message: typeof err === 'string' ? err : 'Unexpected error',
    retryable: false,
  };
}

function extractRequestSessionId(request: RpcRequest): string | null {
  if ('params' in request && request.params && typeof request.params === 'object') {
    const rec = request.params as Record<string, unknown>;
    if (typeof rec.session_id === 'string' && rec.session_id) {
      return rec.session_id;
    }
  }
  return null;
}

function normalizeNotificationSessionKind(
  kind?: string | null,
): NotificationSessionKind | null {
  if (kind === 'acp' || kind === 'pty' || kind === 'secret_prompt') return kind;
  return null;
}

function buildSecretNoticeKey(
  notice: Pick<SecretApprovalReadonlyNotice, 'session_id' | 'aliases' | 'expires_at'>,
): string {
  return `${notice.session_id ?? ''}|${(notice.aliases ?? []).join(',')}|${notice.expires_at ?? 0}`;
}

function readPageVisibilityAndFocus(): { isPageVisible: boolean; isWindowFocused: boolean } {
  if (typeof document === 'undefined') {
    return { isPageVisible: false, isWindowFocused: true };
  }
  const isPageVisible = document.visibilityState === 'visible';
  const isWindowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  return { isPageVisible, isWindowFocused };
}

export class WebCompanionEngine {
  readonly store: WebMobileStore;
  private readonly syncRegistry = new WebSyncRegistry();
  private readonly transportConfig: WebTransportConfig;
  private readonly rpcTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectInitialBackoffMs: number;
  private readonly reconnectMaxBackoffMs: number;
  private readonly autoReconnect: boolean;

  private status: ConnectionStatus;
  private live: LiveSession | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private readonly revokedHosts = new Set<string>();
  private pendingHashLaunch: WebHashPairingLaunch | null = null;

  private readonly eventListeners = new Set<(event: CompanionEvent) => void>();
  private readonly localNotifListeners = new Set<(payload: LocalNotificationPayload) => void>();
  private readonly localNotifActionListeners = new Set<(route: LocalNotificationRoute) => void>();
  private activeSessionContext: { hostId: string | null; sessionId: string | null } | null = null;
  private readonly seenAttentionIdsByHost = new Map<string, Set<string>>();
  private readonly seenSecretKeysByHost = new Map<string, Set<string>>();

  constructor(options: WebEngineOptions = {}) {
    this.store = new WebMobileStore(options.storage, options.storagePrefix);
    this.transportConfig = {
      ...DEFAULT_WEB_TRANSPORT_CONFIG,
      ...options.transport,
      ...(options.webSocketFactory ? { webSocketFactory: options.webSocketFactory } : {}),
      ...(options.pageOrigin !== undefined ? { pageOrigin: options.pageOrigin } : {}),
    };
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 15_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.reconnectInitialBackoffMs = options.reconnectInitialBackoffMs ?? 1000;
    this.reconnectMaxBackoffMs = options.reconnectMaxBackoffMs ?? 30_000;
    this.autoReconnect = options.autoReconnect ?? true;

    const activeHost = this.store.getActiveHost();
    this.status = activeHost
      ? {
          ...makeDefaultStatus(),
          hostId: activeHost.hostId,
          hostName: activeHost.hostName,
          state: 'host_offline',
          permission: activeHost.permission,
          allowPersistentRules: activeHost.allowPersistentRules,
          lastConnectedAt: activeHost.lastConnectedAt ?? null,
        }
      : {
          ...makeDefaultStatus(),
          reason: 'no_paired_host',
        };

    if (options.consumeLocationHash !== false) {
      this.pendingHashLaunch = consumeWindowHashPairing(options.locationObj, options.historyObj);
    }
  }

  /** Inspect any pending `#pair=...` launch captured from `window.location.hash` without clearing it. */
  peekPendingHashPairing(): WebHashPairingLaunch | null {
    return this.pendingHashLaunch ? { ...this.pendingHashLaunch } : null;
  }

  /** Consume and clear the captured `#pair=...` launch payload. */
  consumePendingHashPairing(): WebHashPairingLaunch | null {
    const current = this.pendingHashLaunch;
    this.pendingHashLaunch = null;
    return current ? { ...current } : null;
  }

  /** Capture a new `#pair=...` hash (e.g. on `hashchange`) and immediately scrub `window.location.hash`. */
  captureWindowHashPairing(
    locationObj?: BrowserLocationLike | null,
    historyObj?: BrowserHistoryLike | null,
  ): WebHashPairingLaunch | null {
    const parsed = consumeWindowHashPairing(locationObj, historyObj);
    if (parsed) {
      this.pendingHashLaunch = parsed;
    }
    return parsed;
  }

  subscribe(handler: (event: CompanionEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => {
      this.eventListeners.delete(handler);
    };
  }

  subscribeLocalNotifications(handler: (payload: LocalNotificationPayload) => void): () => void {
    this.localNotifListeners.add(handler);
    return () => {
      this.localNotifListeners.delete(handler);
    };
  }

  subscribeLocalNotificationActions(handler: (route: LocalNotificationRoute) => void): () => void {
    this.localNotifActionListeners.add(handler);
    return () => {
      this.localNotifActionListeners.delete(handler);
    };
  }

  /**
   * Updates the currently visible active host/session in the browser UI so automatic
   * attention notifications can suppress redundant popups for the active session (R5).
   */
  setActiveSessionContext(
    ctx: { hostId: string | null; sessionId: string | null } | null,
  ): void {
    this.activeSessionContext = ctx
      ? { hostId: ctx.hostId ?? null, sessionId: ctx.sessionId ?? null }
      : null;
  }

  /** Unified command router matching all 19 `mobile-app/src-tauri/src/commands.rs` IPC commands. */
  async invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    try {
      switch (cmd) {
        case 'mobile_get_device_identity':
          return this.getDeviceIdentity() as T;
        case 'mobile_update_device_name':
          return this.updateDeviceName(String(args.name ?? '')) as T;
        case 'mobile_inspect_pairing_uri':
          return this.inspectPairingUri(String(args.uri ?? '')) as T;
        case 'mobile_pair_host':
          return (await this.pairHost(
            String(args.uri ?? ''),
            typeof args.deviceName === 'string' ? args.deviceName : null,
          )) as T;
        case 'mobile_list_hosts':
          return this.listHosts() as T;
        case 'mobile_select_host':
          return (await this.selectHost(
            String(args.hostId ?? ''),
            args.autoConnect === undefined ? true : Boolean(args.autoConnect),
          )) as T;
        case 'mobile_remove_host':
          return (await this.removeHost(String(args.hostId ?? ''))) as T;
        case 'mobile_update_host_endpoints':
          return this.updateHostEndpoints(
            String(args.hostId ?? ''),
            Array.isArray(args.endpoints) ? (args.endpoints as EndpointCandidate[]) : [],
          ) as T;
        case 'mobile_connect':
          return (await this.connect(
            typeof args.hostId === 'string' ? args.hostId : null,
          )) as T;
        case 'mobile_disconnect':
          return (await this.disconnect()) as T;
        case 'mobile_get_connection_status':
          return this.getConnectionStatus() as T;
        case 'mobile_get_session_connection_state':
          return this.getSessionConnectionState(
            String(args.sessionId ?? ''),
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_notify_foreground':
          return (await this.notifyForeground()) as T;
        case 'mobile_send_rpc':
          return (await this.sendRpc(args.request as RpcRequest)) as T;
        case 'mobile_get_sync_cursors':
          return this.getSyncCursors(
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_get_overview':
          return (await this.getOverview(
            typeof args.hostId === 'string' ? args.hostId : null,
            Boolean(args.preferCache),
          )) as T;
        case 'mobile_get_cached_overview':
          return this.getCachedOverview(
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_dispatch_local_notification':
          return this.dispatchLocalNotification(
            String(args.title ?? ''),
            String(args.body ?? ''),
            typeof args.kind === 'string' ? args.kind : null,
            typeof args.sessionId === 'string' ? args.sessionId : null,
            typeof args.sessionKind === 'string' ? args.sessionKind : null,
          ) as T;
        case 'mobile_native_capabilities':
          return this.nativeCapabilities() as T;
        default:
          throw new ProtocolEngineError('invalid_request', `Unknown mobile command '${cmd}'`);
      }
    } catch (err) {
      throw toCommandError(err);
    }
  }

  getDeviceIdentity(): DeviceIdentitySummary {
    return this.store.deviceIdentitySummary();
  }

  updateDeviceName(name: string): DeviceIdentitySummary {
    return this.store.setDeviceName(name);
  }

  inspectPairingUri(uri: string): PairingTicketPreview {
    return inspectPairingTicket(uri, unixNowSecs());
  }

  async pairHost(uri: string, deviceName?: string | null): Promise<PairOutcome> {
    const summary =
      deviceName && deviceName.trim()
        ? this.store.setDeviceName(deviceName)
        : this.store.deviceIdentitySummary();
    const deviceIdentity = this.store.deviceIdentity();

    const { profile, transport, attempts } = await pairWithUri(
      uri,
      deviceIdentity,
      summary.deviceName,
      summary.platform,
      unixNowSecs(),
      this.transportConfig,
    );

    this.revokedHosts.delete(profile.hostId);
    const hostSummary = this.store.upsertHost(profile, true);
    this.disconnectInternal(hostSummary, 'paired');
    this.emit({ kind: 'host_switched', payload: { host_id: hostSummary.hostId } });

    return {
      host: hostSummary,
      transport,
      attempts,
    };
  }

  listHosts(): HostListResponse {
    return this.store.listHosts();
  }

  async selectHost(hostId: string, autoConnect = true): Promise<ConnectionStatus> {
    const hostSummary = this.store.setActiveHost(hostId);
    this.disconnectInternal(hostSummary, null);
    this.emit({ kind: 'host_switched', payload: { host_id: hostSummary.hostId } });

    if (autoConnect) {
      try {
        return await this.connectHostInternal(hostSummary.hostId);
      } catch (err) {
        const norm = toCommandError(err);
        if (norm.code === 'host_offline' || norm.code === 'reconnecting') {
          return this.getConnectionStatus();
        }
        throw norm;
      }
    }
    return this.getConnectionStatus();
  }

  async removeHost(hostId: string): Promise<HostListResponse> {
    const isActive = this.status.hostId === hostId;
    if (isActive) {
      this.disconnectInternal(null, 'host_removed');
    }
    this.revokedHosts.delete(hostId);
    this.seenAttentionIdsByHost.delete(hostId);
    this.seenSecretKeysByHost.delete(hostId);
    this.store.removeHost(hostId);
    this.syncRegistry.removeHost(hostId);
    const hosts = this.store.listHosts();
    if (isActive) {
      if (hosts.activeHostId) {
        const nextHost = this.store.getHost(hosts.activeHostId);
        if (nextHost) {
          this.disconnectInternal(toHostProfileSummary(nextHost), null);
        }
      }
    }
    return hosts;
  }

  updateHostEndpoints(hostId: string, endpoints: EndpointCandidate[]): HostProfileSummary {
    return this.store.updateHostEndpoints(hostId, endpoints);
  }

  async connect(hostId?: string | null): Promise<ConnectionStatus> {
    try {
      return await this.connectHostInternal(hostId ?? null);
    } catch (err) {
      const norm = toCommandError(err);
      if (norm.code === 'host_offline' || norm.code === 'reconnecting') {
        return this.getConnectionStatus();
      }
      throw norm;
    }
  }

  async disconnect(): Promise<ConnectionStatus> {
    const active = this.store.getActiveHost();
    this.disconnectInternal(active ? toHostProfileSummary(active) : null, 'disconnected');
    return this.getConnectionStatus();
  }

  getConnectionStatus(): ConnectionStatus {
    return {
      ...this.status,
      routeAttempts: this.status.routeAttempts.map((a) => ({ ...a })),
    };
  }

  getSessionConnectionState(sessionId: string, hostId?: string | null): ConnectionState {
    const targetId = this.resolveHostId(hostId);
    const hostState: ConnectionState =
      this.status.hostId === targetId ? this.status.state : 'host_offline';
    return this.syncRegistry.sessionConnectionState(targetId, sessionId, hostState);
  }

  async notifyForeground(): Promise<ConnectionStatus> {
    if (this.status.state === 'connected') {
      return this.getConnectionStatus();
    }
    const targetId = this.status.hostId ?? this.store.activeHostId();
    if (!targetId) {
      return this.getConnectionStatus();
    }
    if (this.revokedHosts.has(targetId)) {
      return this.getConnectionStatus();
    }
    return this.connect(targetId);
  }

  async sendRpc(request: RpcRequest): Promise<RpcResponse> {
    const currentHostId = this.status.hostId ?? this.store.activeHostId();
    if (currentHostId && this.revokedHosts.has(currentHostId)) {
      throw new ProtocolEngineError(
        'device_revoked',
        'Device credentials have been revoked; re-pairing is required',
      );
    }

    const session = this.live;
    if (!session) {
      const code =
        this.status.state === 'host_offline'
          ? 'host_offline'
          : this.status.state === 'session_ended'
            ? 'session_ended'
            : 'reconnecting';
      throw new ProtocolEngineError(code, `Not connected to desktop host (${this.status.state})`, true);
    }

    const targetSessionId = extractRequestSessionId(request);
    try {
      const response = await this.sendEncryptedRpcOnSession(session, request);
      this.applyRpcResponseSideEffects(session.hostId, response);
      if (request.method === 'acp_close' && response.kind === 'action_ack' && targetSessionId) {
        const info = this.syncRegistry
          .hostMut(session.hostId)
          .markSessionEnded(targetSessionId, 'acp_closed', null, unixNowSecs());
        this.emit({ kind: 'session_ended', payload: { host_id: session.hostId, info } });
      }
      return response;
    } catch (err) {
      const norm = toCommandError(err);
      if (norm.code === 'session_ended' && targetSessionId) {
        const info = this.syncRegistry
          .hostMut(session.hostId)
          .markSessionEnded(targetSessionId, norm.message, null, unixNowSecs());
        this.emit({ kind: 'session_ended', payload: { host_id: session.hostId, info } });
      }
      throw norm;
    }
  }

  getSyncCursors(hostId?: string | null): HostSyncCursors {
    const targetId = this.resolveHostId(hostId);
    return this.syncRegistry.snapshot(targetId);
  }

  async getOverview(hostId?: string | null, preferCache = false): Promise<OverviewFetchResult> {
    const targetId = this.resolveHostId(hostId);
    const isConnectedToTarget =
      this.status.state === 'connected' && this.status.hostId === targetId;

    if (!preferCache && isConnectedToTarget) {
      try {
        const resp = await this.sendRpc({ method: 'overview_snapshot' });
        if (resp.kind === 'overview_snapshot') {
          const snapshot = resp.payload;
          const cachedAt = unixNowSecs();
          if (snapshot.host_id === targetId) {
            this.store.saveOverviewCache(targetId, snapshot, cachedAt);
            this.emit({
              kind: 'overview_cached',
              payload: { host_id: targetId, cached_at: cachedAt },
            });
          }
          return {
            hostId: snapshot.host_id,
            hostName: snapshot.host_name,
            fromCache: false,
            cachedAt,
            snapshot,
          };
        }
      } catch {
        // Fall through to per-host offline cache.
      }
    }

    const cache = this.store.loadOverviewCache(targetId);
    if (cache) {
      return {
        hostId: cache.host_id,
        hostName: cache.host_name,
        fromCache: true,
        cachedAt: cache.cached_at,
        snapshot: cache.snapshot,
      };
    }

    throw new ProtocolEngineError(
      'no_cached_overview',
      `No offline overview cache stored for host '${targetId}'`,
    );
  }

  getCachedOverview(hostId?: string | null): OfflineOverviewCache | null {
    const targetId = this.resolveHostId(hostId);
    return this.store.loadOverviewCache(targetId);
  }

  dispatchLocalNotification(
    title: string,
    body: string,
    kind?: string | null,
    sessionId?: string | null,
    sessionKind?: string | null,
  ): boolean {
    const hostId = this.status.hostId ?? 'local';
    const hostName = this.status.hostName ?? 'Cliora Desktop';
    const normalizedKind = normalizeNotificationSessionKind(sessionKind);
    const payload: LocalNotificationPayload = {
      id: `web-notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      hostId,
      hostName,
      kind: kind ?? 'info',
      title,
      body,
      sessionId: sessionId ?? null,
      sessionKind: normalizedKind,
      timestamp: unixNowSecs(),
    };
    for (const listener of this.localNotifListeners) {
      try {
        listener(payload);
      } catch {
        // ignore listener errors
      }
    }

    // Best-effort browser Notification API when granted in secure context.
    try {
      if (
        typeof globalThis !== 'undefined' &&
        'Notification' in globalThis &&
        globalThis.Notification?.permission === 'granted'
      ) {
        const notif = new globalThis.Notification(title, { body });
        notif.onclick = () => {
          const route: LocalNotificationRoute = {
            hostId,
            sessionId: sessionId ?? null,
            sessionKind: normalizedKind,
            kind: payload.kind,
          };
          for (const listener of this.localNotifActionListeners) {
            try {
              listener(route);
            } catch {
              // ignore
            }
          }
        };
      }
    } catch {
      // Non-secure LAN HTTP or unsupported browser Notification constructor.
    }
    return true;
  }

  nativeCapabilities(): NativeCapabilities {
    const hasNotifApi =
      typeof globalThis !== 'undefined' &&
      'Notification' in globalThis &&
      globalThis.Notification?.permission === 'granted';
    const hasSpeech =
      typeof window !== 'undefined' &&
      ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window);
    return {
      platform: 'web',
      nativeNotifications: hasNotifApi,
      cameraQrScanner: false,
      photoPicker: true,
      voiceDictation: hasSpeech,
    };
  }

  /** Cleanly close all active sockets and timers (useful on page unload and in tests). */
  dispose(): void {
    this.generation += 1;
    this.stopActiveTasks();
    this.eventListeners.clear();
    this.localNotifListeners.clear();
    this.localNotifActionListeners.clear();
    this.seenAttentionIdsByHost.clear();
    this.seenSecretKeysByHost.clear();
    this.activeSessionContext = null;
  }

  // --- Internal lifecycle ---

  private resolveHostId(hostId?: string | null): string {
    if (hostId && hostId.trim()) return hostId.trim();
    const active = this.store.activeHostId();
    if (!active) {
      throw new ProtocolEngineError('no_active_host', 'No paired desktop host selected');
    }
    return active;
  }

  private resolveStoredHost(hostId?: string | null): StoredWebHostProfile {
    const targetId = this.resolveHostId(hostId);
    const host = this.store.getHost(targetId);
    if (!host) {
      throw new ProtocolEngineError('not_found', `Host '${targetId}' not found`);
    }
    return host;
  }

  private emit(event: CompanionEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private setStatus(next: ConnectionStatus): void {
    this.status = next;
    this.emit({ kind: 'connection_status_changed', payload: this.getConnectionStatus() });
  }

  private stopActiveTasks(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.live) {
      const old = this.live;
      this.live = null;
      old.manualShutdown = true;
      if (old.heartbeatTimer !== null) {
        clearInterval(old.heartbeatTimer);
        old.heartbeatTimer = null;
      }
      old.transport.close();
      for (const [, pending] of old.pending.entries()) {
        clearTimeout(pending.timer);
        pending.reject({
          code: 'host_offline',
          message: 'Connection closed',
          retryable: true,
        });
      }
      old.pending.clear();
    }
  }

  private disconnectInternal(hostSummary: HostProfileSummary | null, reason: string | null): void {
    this.generation += 1;
    this.stopActiveTasks();

    if (hostSummary) {
      this.setStatus({
        ...makeDefaultStatus(),
        hostId: hostSummary.hostId,
        hostName: hostSummary.hostName,
        state: 'host_offline',
        permission: this.revokedHosts.has(hostSummary.hostId) ? null : hostSummary.permission,
        allowPersistentRules: this.revokedHosts.has(hostSummary.hostId)
          ? false
          : hostSummary.allowPersistentRules,
        reason,
        lastConnectedAt: hostSummary.lastConnectedAt ?? null,
      });
    } else {
      this.setStatus({
        ...makeDefaultStatus(),
        reason,
      });
    }
  }

  private async connectHostInternal(hostId: string | null): Promise<ConnectionStatus> {
    const host = this.resolveStoredHost(hostId);
    this.store.setActiveHost(host.hostId);

    this.stopActiveTasks();
    this.generation += 1;
    const gen = this.generation;

    this.setStatus({
      ...makeDefaultStatus(),
      hostId: host.hostId,
      hostName: host.hostName,
      state: 'reconnecting',
      permission: host.permission,
      allowPersistentRules: host.allowPersistentRules,
      reason: 'connecting',
      attemptCount: 1,
      lastConnectedAt: host.lastConnectedAt ?? null,
    });

    const deviceIdentity = this.store.deviceIdentity();
    try {
      const established = await connectAndHandshake(
        host,
        deviceIdentity,
        unixNowSecs(),
        this.transportConfig,
      );
      if (this.generation !== gen) {
        established.transport.close();
        return this.getConnectionStatus();
      }
      this.installEstablishedSession(host, gen, established);
      await this.runSubscribeCatchup(host.hostId, gen).catch(() => {});
      return this.getConnectionStatus();
    } catch (err) {
      if (this.generation !== gen) {
        return this.getConnectionStatus();
      }
      const norm = toCommandError(err);
      const attempts = err instanceof WebTransportError ? err.attempts : [];

      if (norm.code === 'device_revoked') {
        this.markHostRevoked(host, norm.message, attempts);
        throw err;
      }

      if (norm.code === 'host_offline') {
        this.setStatus({
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'host_offline',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: norm.message,
          attemptCount: 1,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });
        if (this.autoReconnect) {
          this.scheduleReconnect(host.hostId, gen, norm.message, 1, this.reconnectInitialBackoffMs);
        }
        throw err;
      }

      if (norm.code === 'reconnecting') {
        this.setStatus({
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'reconnecting',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: norm.message,
          attemptCount: 1,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });
        if (this.autoReconnect) {
          this.scheduleReconnect(host.hostId, gen, null, 1, this.reconnectInitialBackoffMs);
        }
        throw err;
      }

      this.setStatus({
        ...makeDefaultStatus(),
        hostId: host.hostId,
        hostName: host.hostName,
        state: 'host_offline',
        permission: host.permission,
        allowPersistentRules: host.allowPersistentRules,
        reason: norm.message,
        lastConnectedAt: host.lastConnectedAt ?? null,
        routeAttempts: attempts,
      });
      throw err;
    }
  }

  private markHostRevoked(
    host: { hostId: string; hostName: string; lastConnectedAt?: number | null },
    reasonMsg: string,
    attempts: ConnectionStatus['routeAttempts'] = [],
  ): void {
    this.revokedHosts.add(host.hostId);
    // Downgrade stored policy immediately so UI locks all write controls even across reloads.
    try {
      this.store.updateHostPolicy(host.hostId, 'readonly', false);
    } catch {
      // ignore if host was already removed
    }
    this.setStatus({
      ...makeDefaultStatus(),
      hostId: host.hostId,
      hostName: host.hostName,
      state: 'host_offline',
      permission: null,
      allowPersistentRules: false,
      reason: reasonMsg.includes('revoked') ? reasonMsg : `device_revoked: ${reasonMsg}`,
      lastConnectedAt: host.lastConnectedAt ?? null,
      routeAttempts: attempts,
    });
  }

  private installEstablishedSession(
    host: StoredWebHostProfile,
    gen: number,
    established: EstablishedWebSession,
  ): void {
    const now = unixNowSecs();
    const { transport, cipher, outcome, attempts } = established;

    this.revokedHosts.delete(host.hostId);
    this.store.touchHostConnected(host.hostId, transport.kind, now);
    this.store.updateHostPolicy(host.hostId, outcome.permission, outcome.allowPersistentRules);

    const session: LiveSession = {
      generation: gen,
      hostId: host.hostId,
      hostName: host.hostName,
      transport,
      cipher,
      pending: new Map(),
      nextRpcId: 1,
      heartbeatTimer: null,
      manualShutdown: false,
    };

    if (this.heartbeatIntervalMs > 0) {
      session.heartbeatTimer = setInterval(() => {
        if (this.live !== session || session.manualShutdown) return;
        try {
          const pingFrame = session.cipher.encryptJson({
            type: 'ping',
            timestamp: unixNowSecs(),
          } satisfies WireMessage);
          session.transport.send(pingFrame);
        } catch {
          session.transport.close();
        }
      }, this.heartbeatIntervalMs);
    }

    this.live = session;
    this.setStatus({
      hostId: host.hostId,
      hostName: host.hostName,
      state: 'connected',
      activeTransport: transport.kind,
      activeEndpoint: transport.endpointUrl,
      permission: outcome.permission,
      allowPersistentRules: outcome.allowPersistentRules,
      sessionBindingId: outcome.sessionBindingIdHex,
      reason: null,
      attemptCount: 0,
      lastConnectedAt: now,
      routeAttempts: attempts,
    });

    void this.runSessionReadLoop(session);
  }

  private async runSubscribeCatchup(hostId: string, gen: number): Promise<void> {
    const session = this.live;
    if (!session || session.generation !== gen || session.hostId !== hostId) return;

    const subReq = this.syncRegistry.hostMut(hostId).buildSubscribeRequest();
    const response = await this.sendEncryptedRpcOnSession(session, subReq);
    if (response.kind === 'subscribed') {
      const result: SubscribeResult = response.payload;
      const now = unixNowSecs();
      const hostSync = this.syncRegistry.hostMut(hostId);
      for (const acp of result.acp_catchups ?? []) {
        hostSync.applyAcpCatchup(acp, now);
      }
      for (const pty of result.pty_replays ?? []) {
        hostSync.applyPtyReplay(pty);
      }
      this.seedSeenAttention(hostId, result.attention, result.secret_notices);
      this.emit({ kind: 'subscribed', payload: { host_id: hostId, result } });
    }
  }

  private sendEncryptedRpcOnSession(session: LiveSession, request: RpcRequest): Promise<RpcResponse> {
    const id = session.nextRpcId;
    session.nextRpcId += 1;

    const wire: WireMessage = { type: 'request', id, request };
    let encrypted: Uint8Array;
    try {
      encrypted = session.cipher.encryptJson(wire);
    } catch (err) {
      return Promise.reject(toCommandError(err));
    }

    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject({
          code: 'rpc_timeout',
          message: 'Desktop RPC request timed out',
          retryable: true,
        } satisfies CommandError);
      }, this.rpcTimeoutMs);

      session.pending.set(id, { resolve, reject, timer });

      try {
        session.transport.send(encrypted);
      } catch (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject({
          code: 'host_offline',
          message: err instanceof Error ? err.message : 'Connection closed while sending RPC',
          retryable: true,
        } satisfies CommandError);
      }
    });
  }

  private async runSessionReadLoop(session: LiveSession): Promise<void> {
    let hostOfflineReason: string | null = null;
    let closeReason: string | null = null;
    let deviceRevoked = false;

    while (!session.manualShutdown) {
      const frame = await session.transport.recv();
      if (!frame) break;

      if (frame.type === 'host_offline') {
        hostOfflineReason = frame.reason;
        break;
      }
      if (frame.type === 'host_online') {
        continue;
      }
      if (frame.type === 'closed') {
        closeReason = frame.reason;
        break;
      }

      let wire: WireMessage;
      try {
        wire = session.cipher.decryptJson<WireMessage>(frame.bytes);
      } catch (err) {
        closeReason = `E2EE frame verification failed: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }

      if (wire.type === 'response') {
        const pending = session.pending.get(wire.id);
        if (pending) {
          session.pending.delete(wire.id);
          clearTimeout(pending.timer);
          if (wire.result.status === 'ok') {
            pending.resolve(wire.result.data);
          } else {
            const rpcErr = wire.result.error;
            if (rpcErr.code === 'device_revoked') {
              deviceRevoked = true;
              hostOfflineReason = rpcErr.message;
            } else if (rpcErr.code === 'service_disabled') {
              hostOfflineReason = rpcErr.message;
            }
            pending.reject({
              code: rpcErr.code,
              message: rpcErr.message,
              retryable: Boolean(rpcErr.retryable),
            });
          }
        }
        if (deviceRevoked || hostOfflineReason !== null) {
          break;
        }
      } else if (wire.type === 'event') {
        this.handleLiveRemoteEvent(session.hostId, wire.seq, wire.event);
        if (wire.event.event === 'host_shutting_down') {
          const reason = wire.event.data.reason;
          if (reason.toLowerCase().includes('revoked')) {
            deviceRevoked = true;
          }
          hostOfflineReason = reason;
          break;
        }
      } else if (wire.type === 'ping') {
        try {
          const pong = session.cipher.encryptJson({
            type: 'pong',
            timestamp: wire.timestamp,
          } satisfies WireMessage);
          session.transport.send(pong);
        } catch {
          closeReason = 'pong write failed';
          break;
        }
      }
    }

    // Drain any buffered frames (e.g. `host_shutting_down` sent right before socket close).
    if (!session.manualShutdown && hostOfflineReason === null) {
      let buffered = session.transport.tryRecv();
      while (buffered) {
        if (buffered.type === 'payload') {
          try {
            const wire = session.cipher.decryptJson<WireMessage>(buffered.bytes);
            if (wire.type === 'event') {
              this.handleLiveRemoteEvent(session.hostId, wire.seq, wire.event);
              if (wire.event.event === 'host_shutting_down') {
                const reason = wire.event.data.reason;
                if (reason.toLowerCase().includes('revoked')) {
                  deviceRevoked = true;
                }
                hostOfflineReason = reason;
                break;
              }
            } else if (wire.type === 'response') {
              const pending = session.pending.get(wire.id);
              if (pending) {
                session.pending.delete(wire.id);
                clearTimeout(pending.timer);
                if (wire.result.status === 'ok') {
                  pending.resolve(wire.result.data);
                } else {
                  const rpcErr = wire.result.error;
                  if (rpcErr.code === 'device_revoked') {
                    deviceRevoked = true;
                    hostOfflineReason = rpcErr.message;
                  } else if (rpcErr.code === 'service_disabled') {
                    hostOfflineReason = rpcErr.message;
                  }
                  pending.reject({
                    code: rpcErr.code,
                    message: rpcErr.message,
                    retryable: Boolean(rpcErr.retryable),
                  });
                }
              }
              if (deviceRevoked || hostOfflineReason !== null) break;
            }
          } catch {
            break;
          }
        } else if (buffered.type === 'host_offline') {
          hostOfflineReason = buffered.reason;
          break;
        }
        buffered = session.transport.tryRecv();
      }
    }

    if (session.heartbeatTimer !== null) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }
    session.transport.close();

    // Fail any remaining in-flight RPCs immediately.
    const failCode = deviceRevoked
      ? 'device_revoked'
      : hostOfflineReason !== null
        ? 'host_offline'
        : 'reconnecting';
    const failMsg = hostOfflineReason ?? closeReason ?? 'connection closed';
    for (const [, pending] of session.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject({
        code: failCode,
        message: failMsg,
        retryable: !deviceRevoked,
      });
    }
    session.pending.clear();

    if (this.live === session) {
      this.live = null;
    }

    if (session.manualShutdown || this.generation !== session.generation) {
      return;
    }

    const prev = this.status;
    if (deviceRevoked) {
      this.markHostRevoked(
        {
          hostId: session.hostId,
          hostName: session.hostName,
          lastConnectedAt: prev.lastConnectedAt,
        },
        hostOfflineReason ?? 'device_revoked',
      );
      return;
    }

    if (hostOfflineReason !== null) {
      this.setStatus({
        ...makeDefaultStatus(),
        hostId: session.hostId,
        hostName: session.hostName,
        state: 'host_offline',
        permission: prev.permission,
        allowPersistentRules: prev.allowPersistentRules,
        reason: hostOfflineReason,
        lastConnectedAt: prev.lastConnectedAt,
      });
      if (this.autoReconnect) {
        this.scheduleReconnect(
          session.hostId,
          session.generation,
          hostOfflineReason,
          1,
          this.reconnectInitialBackoffMs,
        );
      }
      return;
    }

    this.setStatus({
      ...makeDefaultStatus(),
      hostId: session.hostId,
      hostName: session.hostName,
      state: 'reconnecting',
      permission: prev.permission,
      allowPersistentRules: prev.allowPersistentRules,
      reason: closeReason ?? 'connection_lost',
      attemptCount: 1,
      lastConnectedAt: prev.lastConnectedAt,
    });
    if (this.autoReconnect) {
      this.scheduleReconnect(
        session.hostId,
        session.generation,
        null,
        1,
        this.reconnectInitialBackoffMs,
      );
    }
  }

  private scheduleReconnect(
    hostId: string,
    gen: number,
    confirmedOfflineReason: string | null,
    attemptCount: number,
    backoffMs: number,
  ): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.generation !== gen || this.revokedHosts.has(hostId)) return;
      const host = this.store.getHost(hostId);
      if (!host) return;
      const deviceIdentity = this.store.deviceIdentity();

      const nextAttempt = attemptCount + 1;
      try {
        const established = await connectAndHandshake(
          host,
          deviceIdentity,
          unixNowSecs(),
          this.transportConfig,
        );
        if (this.generation !== gen) {
          established.transport.close();
          return;
        }
        this.installEstablishedSession(host, gen, established);
        await this.runSubscribeCatchup(host.hostId, gen).catch(() => {});
      } catch (err) {
        if (this.generation !== gen) return;
        const norm = toCommandError(err);
        const attempts = err instanceof WebTransportError ? err.attempts : [];

        if (norm.code === 'device_revoked') {
          this.markHostRevoked(host, norm.message, attempts);
          return;
        }

        const nextOfflineReason =
          norm.code === 'host_offline' ? norm.message : confirmedOfflineReason;
        this.setStatus({
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: nextOfflineReason ? 'host_offline' : 'reconnecting',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: nextOfflineReason ?? norm.message,
          attemptCount: nextAttempt,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });

        const nextBackoff = Math.min(backoffMs * 2, this.reconnectMaxBackoffMs);
        this.scheduleReconnect(hostId, gen, nextOfflineReason, nextAttempt, nextBackoff);
      }
    }, backoffMs);
  }

  private handleLiveRemoteEvent(hostId: string, seq: number, event: RemoteEvent): void {
    const now = unixNowSecs();
    const hostSync = this.syncRegistry.hostMut(hostId);

    switch (event.event) {
      case 'acp_event': {
        const ended = hostSync.recordAcpEvent(
          event.data.session_id,
          event.data.seq,
          event.data.payload,
          now,
        );
        if (ended) {
          this.emit({ kind: 'session_ended', payload: { host_id: hostId, info: ended } });
        }
        break;
      }
      case 'pty_created': {
        hostSync.recordPtySnapshot(event.data.session, now);
        break;
      }
      case 'pty_output': {
        hostSync.recordPtyOutput(event.data.session_id, event.data.offset, event.data.data_base64);
        break;
      }
      case 'pty_state': {
        const ended = hostSync.recordPtySnapshot(event.data.session, now);
        if (ended) {
          this.emit({ kind: 'session_ended', payload: { host_id: hostId, info: ended } });
        }
        break;
      }
      case 'pty_exit': {
        const exitCode = event.data.exit_code ?? null;
        const reason = exitCode !== null ? `pty_exited_${exitCode}` : 'pty_exited';
        const info = hostSync.markSessionEnded(event.data.session_id, reason, exitCode, now);
        this.emit({ kind: 'session_ended', payload: { host_id: hostId, info } });
        break;
      }
      case 'pty_grid_changed': {
        hostSync.recordPtyGrid(event.data);
        break;
      }
      case 'attention_updated': {
        this.handleAttentionUpdatedNotification(
          hostId,
          event.data.items ?? [],
          event.data.secret_notices ?? [],
        );
        break;
      }
      case 'secret_pending_readonly': {
        this.handleSecretPendingNotification(hostId, event.data);
        break;
      }
      case 'secret_pending_cleared': {
        if (event.data.remaining === 0) {
          this.seenSecretKeysByHost.delete(hostId);
        }
        break;
      }
      case 'device_policy_changed': {
        const { permission, allow_persistent_rules } = event.data;
        this.store.updateHostPolicy(hostId, permission, allow_persistent_rules);
        if (this.status.hostId === hostId) {
          this.setStatus({
            ...this.status,
            permission: permission as DevicePermission,
            allowPersistentRules: allow_persistent_rules,
          });
        }
        break;
      }
      default:
        break;
    }

    this.emit({
      kind: 'remote_event',
      payload: { host_id: hostId, seq, event },
    });
  }

  private applyRpcResponseSideEffects(hostId: string, response: RpcResponse): void {
    const now = unixNowSecs();
    const hostSync = this.syncRegistry.hostMut(hostId);

    switch (response.kind) {
      case 'host_status': {
        const st = response.payload;
        this.store.updateHostName(hostId, st.host_name);
        this.store.updateHostPolicy(hostId, st.permission, st.allow_persistent_rules);
        if (this.status.hostId === hostId) {
          this.setStatus({
            ...this.status,
            hostName: st.host_name,
            permission: st.permission,
            allowPersistentRules: st.allow_persistent_rules,
          });
        }
        break;
      }
      case 'workbench_snapshot': {
        const snap = response.payload;
        hostSync.seedFromWorkbench(
          snap.acp_sessions ?? [],
          snap.pty_sessions ?? [],
          snap.pty_grids ?? [],
          now,
        );
        this.seedSeenAttention(hostId, snap.attention, snap.secret_notices);
        break;
      }
      case 'acp_sessions': {
        for (const s of response.payload.sessions ?? []) {
          hostSync.recordAcpSnapshot(s, now);
        }
        break;
      }
      case 'acp_snapshot': {
        const ended = hostSync.recordAcpSnapshot(response.payload.session, now);
        if (ended) {
          this.emit({ kind: 'session_ended', payload: { host_id: hostId, info: ended } });
        }
        break;
      }
      case 'pty_sessions': {
        for (const p of response.payload.sessions ?? []) {
          hostSync.recordPtySnapshot(p, now);
        }
        break;
      }
      case 'acp_catch_up': {
        hostSync.applyAcpCatchup(response.payload, now);
        break;
      }
      case 'pty_replay': {
        hostSync.applyPtyReplay(response.payload);
        break;
      }
      case 'pty_grid': {
        hostSync.recordPtyGrid(response.payload);
        break;
      }
      case 'overview_snapshot': {
        if (response.payload.host_id === hostId) {
          this.store.saveOverviewCache(hostId, response.payload, now);
          this.emit({ kind: 'overview_cached', payload: { host_id: hostId, cached_at: now } });
        }
        break;
      }
      default:
        break;
    }
  }

  private seedSeenAttention(
    hostId: string,
    items: readonly AttentionItem[] | undefined,
    secretNotices: readonly SecretApprovalReadonlyNotice[] | undefined,
  ): void {
    const seenIds = new Set<string>();
    const seenSecrets = new Set<string>();
    for (const item of items ?? []) {
      if (item.item_id) seenIds.add(item.item_id);
      if (item.kind === 'secret_desktop_only') {
        seenSecrets.add(
          `${item.session_id ?? ''}|${(item.secret_aliases ?? []).join(',')}|${item.expires_at ?? 0}`,
        );
      }
    }
    this.seenAttentionIdsByHost.set(hostId, seenIds);

    for (const notice of secretNotices ?? []) {
      seenSecrets.add(buildSecretNoticeKey(notice));
    }
    this.seenSecretKeysByHost.set(hostId, seenSecrets);
  }

  private dispatchAttentionNotificationIfAllowed(
    hostId: string,
    input: {
      title: string;
      body: string;
      kind: string;
      sessionId: string | null;
      sessionKind: NotificationSessionKind | null;
    },
  ): boolean {
    const { isPageVisible, isWindowFocused } = readPageVisibilityAndFocus();
    if (
      shouldSuppressSessionNotification({
        notificationHostId: hostId,
        notificationSessionId: input.sessionId,
        notificationKind: input.kind,
        activeHostId: this.activeSessionContext?.hostId ?? null,
        activeSessionId: this.activeSessionContext?.sessionId ?? null,
        isPageVisible,
        isWindowFocused,
      })
    ) {
      return false;
    }
    return this.dispatchLocalNotification(
      input.title,
      input.body,
      input.kind,
      input.sessionId,
      input.sessionKind,
    );
  }

  private handleAttentionUpdatedNotification(
    hostId: string,
    items: readonly AttentionItem[],
    secretNotices: readonly SecretApprovalReadonlyNotice[],
  ): void {
    const prevSeenIds = this.seenAttentionIdsByHost.get(hostId) ?? new Set<string>();
    const nextSeenIds = new Set<string>();
    const prevSeenSecrets = this.seenSecretKeysByHost.get(hostId) ?? new Set<string>();
    const nextSeenSecrets = new Set<string>();
    const notifiedSecretKeys = new Set<string>();

    for (const item of items) {
      if (!item.item_id) continue;
      nextSeenIds.add(item.item_id);

      if (item.kind === 'secret_desktop_only') {
        const key = `${item.session_id ?? ''}|${(item.secret_aliases ?? []).join(',')}|${item.expires_at ?? 0}`;
        nextSeenSecrets.add(key);
        if (prevSeenIds.has(item.item_id) || prevSeenSecrets.has(key) || notifiedSecretKeys.has(key)) {
          continue;
        }
        notifiedSecretKeys.add(key);
      } else if (prevSeenIds.has(item.item_id)) {
        continue;
      }

      this.dispatchAttentionNotificationIfAllowed(hostId, {
        title: item.title || item.kind,
        body: item.summary || '',
        kind: item.kind,
        sessionId: item.session_id ?? null,
        sessionKind: normalizeNotificationSessionKind(item.session_kind),
      });
    }
    this.seenAttentionIdsByHost.set(hostId, nextSeenIds);

    for (const notice of secretNotices) {
      const key = buildSecretNoticeKey(notice);
      nextSeenSecrets.add(key);
      if (prevSeenSecrets.has(key) || notifiedSecretKeys.has(key)) continue;

      this.dispatchAttentionNotificationIfAllowed(hostId, {
        title: notice.source || 'Prompt Secrets',
        body: (notice.aliases ?? []).join(', '),
        kind: 'secret_desktop_only',
        sessionId: notice.session_id ?? null,
        sessionKind: 'secret_prompt',
      });
    }
    this.seenSecretKeysByHost.set(hostId, nextSeenSecrets);
  }

  private handleSecretPendingNotification(
    hostId: string,
    notice: SecretApprovalReadonlyNotice,
  ): void {
    const key = buildSecretNoticeKey(notice);
    let seen = this.seenSecretKeysByHost.get(hostId);
    if (!seen) {
      seen = new Set<string>();
      this.seenSecretKeysByHost.set(hostId, seen);
    }
    if (seen.has(key)) return;
    seen.add(key);

    this.dispatchAttentionNotificationIfAllowed(hostId, {
      title: notice.source || 'Prompt Secrets',
      body: (notice.aliases ?? []).join(', '),
      kind: 'secret_desktop_only',
      sessionId: notice.session_id ?? null,
      sessionKind: 'secret_prompt',
    });
  }
}
