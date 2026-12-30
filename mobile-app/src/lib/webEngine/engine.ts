/**
 * Stateful browser E2EE companion client engine (`WebCompanionEngine`) with bounded
 * multi-host concurrent connection pooling (`MAX_CONCURRENT_HOSTS = 6`).
 *
 * Implements all `mobile_*` commands, per-host isolated encrypted WireMessage RPC multiplexing,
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
  AcpSessionSummary,
  AttentionItem,
  CommandError,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
  DiscoveredLanHost,
  HostListResponse,
  HostProfileSummary,
  HostSyncCursors,
  LocalNotificationContext,
  LocalNotificationPayload,
  LocalNotificationRoute,
  MobileStorageStatus,
  NativeCapabilities,
  NotificationSessionKind,
  OfflineOverviewCache,
  OverviewFetchResult,
  PairOutcome,
  PairingTicketPreview,
  BackupPreferences,
  ProfileBackupExportResult,
  ProfileBackupImportResult,
  RemoteEvent,
  RpcRequest,
  RpcResponse,
  SecretApprovalReadonlyNotice,
  SubscribeResult,
} from '../../types/companion.ts';
import { notificationEnabled } from '../notificationPreferences.ts';
import { shouldSuppressSessionNotification } from '../../models/companionModels.ts';
import { COMPLETION_PAUSE_MS, HostSessions } from './completions.ts';
import { ProtocolEngineError, WebPublicIdentity, WebSessionCipher } from './crypto.ts';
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
  connectAndHandshakeWithOptions,
  DEFAULT_WEB_TRANSPORT_CONFIG,
  type EstablishedWebSession,
  handshakeExistingTransport,
  pairWithUri,
  probeDirectUpgrade,
  type WebLogicalTransport,
  type WebSocketFactory,
  type WebTransportConfig,
  WebTransportError,
} from './transport.ts';

/** Maximum number of desktop hosts kept concurrently connected in the Web engine pool (R6). */
export const MAX_CONCURRENT_HOSTS = 6;
const FOREGROUND_LIVENESS_TIMEOUT_MS = 2000;
const RELAY_UPGRADE_INTERVAL_MS = 30_000;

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
  lanUpgradeTimer: ReturnType<typeof setInterval> | null;
  livenessProbes: Array<(alive: boolean) => void>;
  sendChain: Promise<void>;
  unansweredPings: number;
  manualShutdown: boolean;
  superseded: boolean;
}

interface HostSlot {
  hostId: string;
  status: ConnectionStatus;
  live: LiveSession | null;
  waitingTransport: WebLogicalTransport | null;
  stickyEndpoint: string | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  generation: number;
  lastActivityAt: number;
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
    lastResponseAt: null,
    retryAt: null,
    routeAttempts: [],
  };
}

function cloneStatus(status: ConnectionStatus): ConnectionStatus {
  return {
    ...status,
    routeAttempts: status.routeAttempts.map((a) => ({ ...a })),
  };
}

function offlineStatusForSummary(
  host: Pick<
    HostProfileSummary,
    'hostId' | 'hostName' | 'permission' | 'allowPersistentRules' | 'lastConnectedAt'
  >,
  reason: string | null,
  revoked = false,
): ConnectionStatus {
  return {
    ...makeDefaultStatus(),
    hostId: host.hostId,
    hostName: host.hostName,
    state: 'host_offline',
    permission: revoked ? null : host.permission,
    allowPersistentRules: revoked ? false : host.allowPersistentRules,
    reason,
    lastConnectedAt: host.lastConnectedAt ?? null,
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

const DESENSITIZED_NOTIFICATION_LABELS = {
  zh: {
    approval: '等待权限审批',
    answer: '等待表单 / 回答',
    failure: '任务执行失败',
    completed: '任务已完成',
    secret_desktop_only: '需回桌面端审批密钥',
    attention: '有待处理动态，请打开查看',
  },
  en: {
    approval: 'Waiting for approval',
    answer: 'Waiting for your answer',
    failure: 'Task failed',
    completed: 'Task completed',
    secret_desktop_only: 'Desktop secret approval required',
    attention: 'Open Cliora to review activity.',
  },
} as const;

export function normalizeNotificationLocale(raw?: string | null): 'zh' | 'en' | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('en')) return 'en';
  return null;
}

/** The same cleaning for the name of a computer and of a session: no secret placeholders, one line, 48 characters. */
function sanitizeNotificationName(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\{\{cliora-secret:[^}]*\}\}/gi, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

function normalizeNotificationEventKind(rawKind?: string | null): keyof typeof DESENSITIZED_NOTIFICATION_LABELS.en {
  const candidate = String(rawKind ?? '').trim().toLowerCase();
  if (candidate === 'secret_desktop_only') return 'secret_desktop_only';
  if (candidate === 'approval' || candidate === 'permission_required' || candidate === 'access_required') {
    return 'approval';
  }
  if (candidate === 'answer' || candidate === 'elicitation_required') return 'answer';
  if (candidate === 'failure' || candidate === 'task_failed' || candidate === 'error') return 'failure';
  if (candidate === 'completed' || candidate === 'task_completed') return 'completed';
  return 'attention';
}

/**
 * Build strictly desensitized OS/browser notification copy aligned 1:1 with `public/sw.js`
 * and Rust `mobile-app/src-tauri/src/notifications.rs::build_desensitized_os_notification`.
 */
export function buildDesensitizedOsNotification(
  hostName: string | null | undefined,
  kind: string | null | undefined,
  locale?: string | null,
  /** Only where the person chose to see it. */
  sessionName?: string | null,
): { title: string; body: string } {
  const safeHost = sanitizeNotificationName(hostName);
  const title = safeHost ? `Cliora · ${safeHost}` : 'Cliora';
  const explicitLocale = normalizeNotificationLocale(locale);
  const resolvedLocale =
    explicitLocale ??
    (typeof navigator !== 'undefined' && String(navigator.language || '').toLowerCase().startsWith('zh')
      ? 'zh'
      : 'en');
  const eventKind = normalizeNotificationEventKind(kind);
  const label = DESENSITIZED_NOTIFICATION_LABELS[resolvedLocale][eventKind];
  const safeSession = sanitizeNotificationName(sessionName);
  const body = safeSession ? `${label} · ${safeSession}` : label;
  return { title, body };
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

  private activeHostId: string | null = null;
  private readonly slots = new Map<string, HostSlot>();
  private readonly revokedHosts = new Set<string>();
  private pendingHashLaunch: WebHashPairingLaunch | null = null;

  private readonly eventListeners = new Set<(event: CompanionEvent) => void>();
  private readonly localNotifListeners = new Set<(payload: LocalNotificationPayload) => void>();
  private readonly localNotifActionListeners = new Set<(route: LocalNotificationRoute) => void>();
  private activeSessionContext: { hostId: string | null; sessionId: string | null } | null = null;
  private mutedByHost = new Map<string, string[]>();
  private mutedSessionsByHost = new Map<string, ReadonlySet<string>>();
  private showSessionNames = false;
  private notificationLocale: 'zh' | 'en' | null = null;
  private readonly sessionsByHost = new Map<string, HostSessions>();
  private readonly completionChecks = new Map<string, {
    last: number; reading: boolean; again: boolean; timer: ReturnType<typeof setTimeout> | null;
  }>();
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

    const list = this.store.listHosts();
    this.activeHostId = list.activeHostId ?? null;
    for (const host of list.hosts) {
      this.slots.set(host.hostId, {
        hostId: host.hostId,
        status: offlineStatusForSummary(host, null),
        live: null,
        waitingTransport: null,
        reconnectTimer: null,
        generation: 0,
        lastActivityAt: host.lastConnectedAt ?? host.pairedAt,
        stickyEndpoint: null,
      });
    }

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

  /** Unified command router matching all `mobile-app/src-tauri/src/commands.rs` IPC commands. */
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
          return (await this.updateHostEndpoints(
            String(args.hostId ?? ''),
            Array.isArray(args.endpoints) ? (args.endpoints as EndpointCandidate[]) : [],
          )) as T;
        case 'mobile_set_host_enabled':
          return (await this.setHostEnabled(
            String(args.hostId ?? ''),
            Boolean(args.enabled),
          )) as T;
        case 'mobile_connect_enabled_hosts':
          return (await this.connectEnabledHosts()) as T;
        case 'mobile_connect':
          return (await this.connect(
            typeof args.hostId === 'string' ? args.hostId : null,
          )) as T;
        case 'mobile_disconnect':
          return (await this.disconnect(
            typeof args.hostId === 'string' ? args.hostId : null,
          )) as T;
        case 'mobile_get_connection_status':
          return this.getConnectionStatus(
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_get_all_connection_statuses':
          return this.getAllConnectionStatuses() as T;
        case 'mobile_get_session_connection_state':
          return this.getSessionConnectionState(
            String(args.sessionId ?? ''),
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_notify_foreground':
          return (await this.notifyForeground()) as T;
        case 'mobile_send_rpc':
          return (await this.sendRpc(
            args.request as RpcRequest,
            typeof args.hostId === 'string' ? args.hostId : null,
          )) as T;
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
        case 'mobile_set_notification_context': {
          const context = args.context as LocalNotificationContext;
          this.mutedByHost = new Map(Object.entries(context?.mutedByHost ?? {}));
          this.mutedSessionsByHost = new Map(Object.entries(context?.mutedSessionsByHost ?? {})
            .map(([hostId, ids]) => [hostId, new Set(ids)]));
          this.showSessionNames = context?.showSessionNames === true;
          this.notificationLocale = normalizeNotificationLocale(context?.locale ?? null);
          this.setActiveSessionContext({
            hostId: context?.focusedHostId ?? null,
            sessionId: context?.focusedSessionId ?? null,
          });
          return undefined as T;
        }
        case 'mobile_dispatch_local_notification':
          return this.dispatchLocalNotification(
            String(args.title ?? ''),
            String(args.body ?? ''),
            typeof args.kind === 'string' ? args.kind : null,
            typeof args.sessionId === 'string' ? args.sessionId : null,
            typeof args.sessionKind === 'string' ? args.sessionKind : null,
            typeof args.hostId === 'string' ? args.hostId : null,
          ) as T;
        case 'mobile_native_capabilities':
          return this.nativeCapabilities() as T;
        case 'mobile_discover_lan_hosts':
          return this.discoverLanHosts() as T;
        case 'mobile_apply_discovered_host_route':
          return (await this.applyDiscoveredHostRoute(
            String(args.hostId ?? ''),
            String(args.wsUrl ?? ''),
          )) as T;
        case 'mobile_export_profile_backup':
          return this.exportProfileBackup(
            String(args.passphrase ?? ''),
            args.preferences as BackupPreferences | undefined,
          ) as T;
        case 'mobile_import_profile_backup':
          return (await this.importProfileBackup(
            String(args.payload ?? ''),
            String(args.passphrase ?? ''),
          )) as T;
        case 'mobile_storage_status':
          return this.getStorageStatus() as T;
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
    const hostSummary = this.store.upsertHost({ ...profile, enabled: true }, true);
    this.activeHostId = hostSummary.hostId;

    // Reset ONLY the newly paired host's slot so other enabled hosts remain connected.
    const slot = this.getOrCreateSlotForSummary(hostSummary);
    this.disconnectSlotInternal(slot, hostSummary, 'paired');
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
    this.activeHostId = hostSummary.hostId;
    const slot = this.getOrCreateSlotForSummary(hostSummary);
    slot.lastActivityAt = unixNowSecs();
    this.emit({ kind: 'host_switched', payload: { host_id: hostSummary.hostId } });

    if (autoConnect && hostSummary.enabled) {
      if (slot.status.state === 'connected' && slot.live) {
        return cloneStatus(slot.status);
      }
      try {
        return await this.connectHostInternal(hostSummary.hostId);
      } catch (err) {
        const norm = toCommandError(err);
        if (norm.code === 'host_offline' || norm.code === 'reconnecting') {
          return this.getConnectionStatus(hostSummary.hostId);
        }
        throw norm;
      }
    }
    return this.getConnectionStatus(hostSummary.hostId);
  }

  async removeHost(hostId: string): Promise<HostListResponse> {
    const wasActive = this.currentActiveHostId() === hostId;
    const slot = this.slots.get(hostId);
    if (slot) {
      this.disconnectSlotInternal(slot, null, 'host_removed');
      this.slots.delete(hostId);
    }
    this.revokedHosts.delete(hostId);
    this.seenAttentionIdsByHost.delete(hostId);
    this.seenSecretKeysByHost.delete(hostId);
    this.forgetSessions(hostId);
    this.store.removeHost(hostId);
    this.syncRegistry.removeHost(hostId);

    const hosts = this.store.listHosts();
    if (wasActive) {
      this.activeHostId = hosts.activeHostId ?? null;
      if (this.activeHostId) {
        const nextStatus = this.getConnectionStatus(this.activeHostId);
        this.emit({ kind: 'connection_status_changed', payload: nextStatus });
        this.emit({ kind: 'host_switched', payload: { host_id: this.activeHostId } });
      } else {
        this.emit({
          kind: 'connection_status_changed',
          payload: { ...makeDefaultStatus(), reason: 'no_paired_host' },
        });
      }
    }
    return hosts;
  }

  async updateHostEndpoints(
    hostId: string,
    endpoints: EndpointCandidate[],
  ): Promise<HostProfileSummary> {
    const summary = this.store.updateHostEndpoints(hostId, endpoints);
    if (summary.enabled && !this.revokedHosts.has(hostId)) {
      try {
        await this.connectHostInternal(hostId);
      } catch {
        // Endpoints are persisted and reconnect loop is armed; return updated summary cleanly.
      }
    }
    return summary;
  }

  async setHostEnabled(hostId: string, enabled: boolean): Promise<HostProfileSummary> {
    const summary = this.store.setHostEnabled(hostId, enabled);
    const slot = this.getOrCreateSlotForSummary(summary);
    if (!enabled) {
      this.disconnectSlotInternal(slot, summary, 'host_disabled');
    } else if (!slot.live && !this.revokedHosts.has(hostId)) {
      try {
        await this.connectHostInternal(hostId);
      } catch {
        // Keep status updated by connectHostInternal; return persisted summary cleanly.
      }
    }
    return summary;
  }

  async connectEnabledHosts(): Promise<Record<string, ConnectionStatus>> {
    const candidates = this.selectEnabledHostsToConnect();
    await Promise.all(
      candidates.map(async (host) => {
        const slot = this.getOrCreateSlotForProfile(host);
        if (slot.live || this.revokedHosts.has(host.hostId)) return;
        try {
          await this.connectHostInternal(host.hostId);
        } catch {
          // Single host failure never aborts sibling hosts.
        }
      }),
    );
    return this.getAllConnectionStatuses();
  }

  async connect(hostId?: string | null): Promise<ConnectionStatus> {
    const targetId = this.resolveHostId(hostId);
    try {
      return await this.connectHostInternal(targetId);
    } catch (err) {
      const norm = toCommandError(err);
      if (norm.code === 'host_offline' || norm.code === 'reconnecting') {
        return this.getConnectionStatus(targetId);
      }
      throw norm;
    }
  }

  async disconnect(hostId?: string | null): Promise<ConnectionStatus> {
    const targetId = hostId?.trim() || this.currentActiveHostId();
    if (!targetId) {
      return { ...makeDefaultStatus(), reason: 'no_paired_host' };
    }
    const host = this.store.getHost(targetId);
    const summary = host ? toHostProfileSummary(host) : null;
    const slot = summary
      ? this.getOrCreateSlotForSummary(summary)
      : this.getOrCreateEmptySlot(targetId);
    this.disconnectSlotInternal(slot, summary, 'disconnected');
    return cloneStatus(slot.status);
  }

  disconnectAll(): void {
    for (const slot of this.slots.values()) {
      const host = this.store.getHost(slot.hostId);
      const summary = host ? toHostProfileSummary(host) : null;
      this.disconnectSlotInternal(slot, summary, 'disconnected');
    }
  }

  getConnectionStatus(hostId?: string | null): ConnectionStatus {
    const targetId = hostId?.trim() || this.currentActiveHostId();
    if (!targetId) {
      return { ...makeDefaultStatus(), reason: 'no_paired_host' };
    }
    const existing = this.slots.get(targetId);
    if (existing) {
      return cloneStatus(existing.status);
    }
    const stored = this.store.getHost(targetId);
    if (stored) {
      const slot = this.getOrCreateSlotForProfile(stored);
      return cloneStatus(slot.status);
    }
    return { ...makeDefaultStatus(), hostId: targetId };
  }

  getAllConnectionStatuses(): Record<string, ConnectionStatus> {
    const out: Record<string, ConnectionStatus> = {};
    const list = this.store.listHosts();
    for (const host of list.hosts) {
      const slot = this.getOrCreateSlotForSummary(host);
      out[host.hostId] = cloneStatus(slot.status);
    }
    for (const [hostId, slot] of this.slots.entries()) {
      if (!out[hostId]) {
        out[hostId] = cloneStatus(slot.status);
      }
    }
    return out;
  }

  getSessionConnectionState(sessionId: string, hostId?: string | null): ConnectionState {
    const targetId = this.resolveHostId(hostId);
    const hostState: ConnectionState = this.getConnectionStatus(targetId).state;
    return this.syncRegistry.sessionConnectionState(targetId, sessionId, hostState);
  }

  async notifyForeground(): Promise<ConnectionStatus> {
    const candidates = this.selectEnabledHostsToConnect();
    if (candidates.length === 0) {
      return this.getConnectionStatus();
    }
    await Promise.all(
      candidates.map(async (host) => {
        const slot = this.getOrCreateSlotForProfile(host);
        if (this.revokedHosts.has(host.hostId)) {
          return;
        }
        if (slot.live) {
          const liveSession = slot.live;
          const alive = await this.probeLiveSessionLiveness(liveSession);
          if (alive) {
            if (liveSession.transport.kind === 'relay' && slot.live === liveSession) {
              void this.tryUpgradeRelayToDirect(slot, host, liveSession.generation);
            }
            return;
          }
          // Zombie socket detected after background suspend: tear down and reconnect immediately.
        }
        try {
          await this.connectHostInternal(host.hostId);
        } catch {
          // Single host failure never interrupts sibling host reconnect on foreground resume.
        }
      }),
    );
    return this.getConnectionStatus();
  }

  private probeLiveSessionLiveness(session: LiveSession): Promise<boolean> {
    if (session.manualShutdown || session.superseded || session.transport.isClosed()) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (alive: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = session.livenessProbes.indexOf(done);
        if (idx >= 0) session.livenessProbes.splice(idx, 1);
        resolve(alive);
      };
      const timer = setTimeout(() => {
        done(false);
      }, FOREGROUND_LIVENESS_TIMEOUT_MS);
      session.livenessProbes.push(done);
      this.enqueueEncryptedSend(session, {
        type: 'ping',
        timestamp: unixNowSecs(),
      }).catch(() => {
        done(false);
      });
    });
  }

  private enqueueEncryptedSend(session: LiveSession, wire: WireMessage): Promise<void> {
    if (session.manualShutdown || session.superseded || session.transport.isClosed()) {
      return Promise.reject(new WebTransportError('host_offline', 'Transport is closed', { retryable: true }));
    }
    // Reserve monotonic seq synchronously before async compression/worker offload,
    // and serialize transport writes through `sendChain` so frames always arrive in seq order.
    let encryptedPromise: Promise<Uint8Array>;
    try {
      encryptedPromise = session.cipher.encryptJsonAsync(wire);
    } catch (err) {
      return Promise.reject(err);
    }
    const next = session.sendChain.then(async () => {
      const frame = await encryptedPromise;
      if (session.manualShutdown || session.superseded || session.transport.isClosed()) {
        throw new WebTransportError('host_offline', 'Transport closed before write', { retryable: true });
      }
      session.transport.send(frame);
    });
    session.sendChain = next.catch(() => {});
    return next;
  }

  async sendRpc(request: RpcRequest, hostId?: string | null): Promise<RpcResponse> {
    const targetId = this.resolveHostId(hostId);
    if (this.revokedHosts.has(targetId)) {
      throw new ProtocolEngineError(
        'device_revoked',
        'Device credentials have been revoked; re-pairing is required',
      );
    }

    const slot = this.slots.get(targetId);
    const session = slot?.live ?? null;
    if (!session) {
      const state = slot?.status.state ?? 'host_offline';
      const code =
        state === 'host_offline'
          ? 'host_offline'
          : state === 'session_ended'
            ? 'session_ended'
            : 'reconnecting';
      throw new ProtocolEngineError(code, `Not connected to desktop host (${state})`, true);
    }

    const targetSessionId = extractRequestSessionId(request);
    if (request.method === 'set_focus_session') {
      this.syncRegistry.hostMut(session.hostId).setFocusedSession(request.params.session_id ?? null);
    }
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
    const isConnectedToTarget = this.getConnectionStatus(targetId).state === 'connected';

    if (!preferCache && isConnectedToTarget) {
      try {
        const resp = await this.sendRpc({ method: 'overview_snapshot' }, targetId);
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
    hostIdOverride?: string | null,
    hostNameOverride?: string | null,
    /** The session's own name, where the event brings one that no summary has told yet. */
    sessionNameHint?: string | null,
  ): boolean {
    const hostId = hostIdOverride?.trim() || this.currentActiveHostId() || 'local';
    const hostName = hostNameOverride?.trim() || this.resolveHostName(hostId);
    if (this.mutedByHost.get(hostId)?.includes(kind ?? 'info') || !notificationEnabled(hostId, kind ?? 'info')) return false;
    if ((kind === 'completed' || kind === 'failure') && sessionId && this.isSessionMuted(hostId, sessionId)) return false;
    if (shouldSuppressSessionNotification({
      notificationHostId: hostId,
      notificationSessionId: sessionId ?? null,
      notificationKind: kind ?? 'info',
      activeHostId: this.activeSessionContext?.hostId ?? null,
      activeSessionId: this.activeSessionContext?.sessionId ?? null,
      ...readPageVisibilityAndFocus(),
    })) return false;
    const normalizedKind = normalizeNotificationSessionKind(sessionKind);
    const sessionName = this.showSessionNames && sessionId
      ? sanitizeNotificationName(this.sessionsByHost.get(hostId)?.name(sessionId) || sessionNameHint) : '';
    const payload: LocalNotificationPayload = {
      id: `web-notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      hostId,
      hostName,
      kind: kind ?? 'info',
      title,
      body,
      sessionId: sessionId ?? null,
      sessionKind: normalizedKind,
      ...(sessionName ? { sessionName } : {}),
      ...(this.notificationLocale ? { locale: this.notificationLocale } : {}),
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
        const route: LocalNotificationRoute = {
          hostId, sessionId: sessionId ?? null, sessionKind: normalizedKind, kind: payload.kind,
        };
        const pairedHostName = hostNameOverride?.trim() || this.resolvePairedHostName(hostId);
        const { title: osTitle, body: osBody } = buildDesensitizedOsNotification(
          pairedHostName,
          payload.kind,
          this.notificationLocale,
          sessionName,
        );
        let notif: Notification;
        try {
          notif = new globalThis.Notification(osTitle, { body: osBody });
        } catch {
          // Mobile browsers may only support notifications via an active service worker.
          void globalThis.navigator?.serviceWorker?.getRegistration()
            .then((registration) => registration?.showNotification(osTitle, { body: osBody, data: route }))
            .catch(() => {});
          return true;
        }
        notif.onclick = () => {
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
    return {
      platform: 'web',
      nativeNotifications: hasNotifApi,
      cameraQrScanner: false,
      photoPicker: true,
      lanDiscovery: false,
    };
  }

  /** Browser runtime cannot run raw UDP mDNS; gracefully returns empty list (R8). */
  discoverLanHosts(): DiscoveredLanHost[] {
    return [];
  }

  /** Updates a paired host's primary LAN endpoint safely; never bypasses pairing or accepts loopback (R8). */
  async applyDiscoveredHostRoute(hostId: string, wsUrl: string): Promise<HostProfileSummary> {
    const existing = this.store.getHost(hostId);
    if (!existing) {
      throw new ProtocolEngineError('not_found', `Host '${hostId}' is not paired`);
    }
    const trimmed = wsUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ProtocolEngineError('invalid_request', 'Invalid discovered LAN WebSocket URL');
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new ProtocolEngineError('invalid_request', 'Discovered endpoint must use ws:// or wss://');
    }
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (
      !rawHost ||
      rawHost === 'localhost' ||
      rawHost === '::1' ||
      rawHost === '0:0:0:0:0:0:0:1' ||
      rawHost === '127.0.0.1' ||
      rawHost.startsWith('127.')
    ) {
      throw new ProtocolEngineError(
        'invalid_request',
        'Loopback address is rejected as a discovered LAN route',
      );
    }
    const normalized = parsed.toString();
    const others = existing.endpoints.filter((ep) => ep.url !== normalized);
    const merged: EndpointCandidate[] = [
      { kind: 'lan', url: normalized, priority: 0 },
      ...others.map((ep, idx) => ({ ...ep, priority: idx + 1 })),
    ];
    return await this.updateHostEndpoints(hostId, merged);
  }

  getStorageStatus(): MobileStorageStatus {
    return this.store.storageStatus();
  }

  exportProfileBackup(passphrase: string, preferences?: BackupPreferences): ProfileBackupExportResult {
    return this.store.exportProfileBackup(passphrase, preferences);
  }

  async importProfileBackup(
    payload: string,
    passphrase: string,
  ): Promise<ProfileBackupImportResult> {
    // Validate and persist backup first so wrong passphrase / malformed JSON never drops active sessions.
    const result = this.store.importProfileBackup(payload, passphrase);

    for (const slot of this.slots.values()) {
      slot.generation += 1;
      this.stopSlotTasks(slot);
    }
    this.slots.clear();
    this.revokedHosts.clear();
    this.seenAttentionIdsByHost.clear();
    this.seenSecretKeysByHost.clear();
    for (const hostId of [...this.sessionsByHost.keys()]) this.forgetSessions(hostId);

    for (const host of result.hosts.hosts) {
      this.slots.set(host.hostId, {
        hostId: host.hostId,
        status: offlineStatusForSummary(host, null),
        live: null,
        waitingTransport: null,
        stickyEndpoint: null,
        reconnectTimer: null,
        generation: 0,
        lastActivityAt: host.lastConnectedAt ?? host.pairedAt,
      });
    }
    this.activeHostId = result.hosts.activeHostId ?? null;

    if (this.activeHostId) {
      const nextStatus = this.getConnectionStatus(this.activeHostId);
      this.emit({ kind: 'connection_status_changed', payload: nextStatus });
      this.emit({ kind: 'host_switched', payload: { host_id: this.activeHostId } });
    } else {
      this.emit({
        kind: 'connection_status_changed',
        payload: { ...makeDefaultStatus(), reason: 'no_paired_host' },
      });
    }
    return result;
  }

  /** Cleanly close all active sockets and timers across all host slots (useful on unload/tests). */
  dispose(): void {
    for (const slot of this.slots.values()) {
      slot.generation += 1;
      this.stopSlotTasks(slot);
    }
    this.slots.clear();
    this.eventListeners.clear();
    this.localNotifListeners.clear();
    this.localNotifActionListeners.clear();
    this.seenAttentionIdsByHost.clear();
    this.seenSecretKeysByHost.clear();
    for (const hostId of [...this.completionChecks.keys()]) this.forgetSessions(hostId);
    this.activeSessionContext = null;
    this.mutedByHost.clear();
  }

  // --- Internal lifecycle ---

  private currentActiveHostId(): string | null {
    if (this.activeHostId) return this.activeHostId;
    const fromStore = this.store.activeHostId();
    if (fromStore) {
      this.activeHostId = fromStore;
    }
    return fromStore;
  }

  private resolveHostName(hostId: string): string {
    return this.resolvePairedHostName(hostId) ?? 'Cliora Desktop';
  }

  private resolvePairedHostName(hostId: string): string | null {
    const slotName = this.slots.get(hostId)?.status.hostName?.trim();
    if (slotName) return slotName;
    try {
      const stored = this.store.getHost(hostId);
      if (stored?.hostName?.trim()) return stored.hostName.trim();
    } catch {
      // ignore invalid host id like 'local'
    }
    return null;
  }

  private resolveHostId(hostId?: string | null): string {
    if (hostId && hostId.trim()) return hostId.trim();
    const active = this.currentActiveHostId();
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

  private getOrCreateSlotForProfile(profile: StoredWebHostProfile): HostSlot {
    return this.getOrCreateSlotForSummary(toHostProfileSummary(profile));
  }

  private getOrCreateSlotForSummary(summary: HostProfileSummary): HostSlot {
    let slot = this.slots.get(summary.hostId);
    if (!slot) {
      slot = {
        hostId: summary.hostId,
        status: offlineStatusForSummary(
          summary,
          null,
          this.revokedHosts.has(summary.hostId),
        ),
        live: null,
        waitingTransport: null,
        stickyEndpoint: null,
        reconnectTimer: null,
        generation: 0,
        lastActivityAt: summary.lastConnectedAt ?? summary.pairedAt,
      };
      this.slots.set(summary.hostId, slot);
    }
    return slot;
  }

  private getOrCreateEmptySlot(hostId: string): HostSlot {
    let slot = this.slots.get(hostId);
    if (!slot) {
      slot = {
        hostId,
        status: { ...makeDefaultStatus(), hostId },
        live: null,
        waitingTransport: null,
        stickyEndpoint: null,
        reconnectTimer: null,
        generation: 0,
        lastActivityAt: 0,
      };
      this.slots.set(hostId, slot);
    }
    return slot;
  }

  private selectEnabledHostsToConnect(): StoredWebHostProfile[] {
    const list = this.store.listHosts();
    const activeId = this.currentActiveHostId() ?? list.activeHostId ?? null;
    const enabledSummaries = list.hosts
      .filter((h) => h.enabled !== false)
      .sort((a, b) => {
        const aActive = a.hostId === activeId ? 1 : 0;
        const bActive = b.hostId === activeId ? 1 : 0;
        if (bActive !== aActive) return bActive - aActive;
        const aTs = a.lastConnectedAt ?? a.pairedAt;
        const bTs = b.lastConnectedAt ?? b.pairedAt;
        if (bTs !== aTs) return bTs - aTs;
        return a.hostId.localeCompare(b.hostId);
      });

    const out: StoredWebHostProfile[] = [];
    for (const summary of enabledSummaries.slice(0, MAX_CONCURRENT_HOSTS)) {
      const stored = this.store.getHost(summary.hostId);
      if (stored) out.push(stored);
    }
    return out;
  }

  private enforceConcurrentHostLimit(protectedHostId: string): void {
    const activeId = this.currentActiveHostId();
    const otherLive: Array<{ slot: HostSlot; isActive: boolean; lastActivityAt: number }> = [];
    for (const slot of this.slots.values()) {
      if (slot.hostId !== protectedHostId && slot.live !== null) {
        otherLive.push({
          slot,
          isActive: slot.hostId === activeId,
          lastActivityAt: slot.lastActivityAt,
        });
      }
    }
    if (otherLive.length < MAX_CONCURRENT_HOSTS) {
      return;
    }

    // Evict oldest non-active background hosts first so total stays <= MAX_CONCURRENT_HOSTS.
    otherLive.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? 1 : -1;
      if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt - b.lastActivityAt;
      return a.slot.hostId.localeCompare(b.slot.hostId);
    });
    const evictCount = otherLive.length + 1 - MAX_CONCURRENT_HOSTS;
    for (const entry of otherLive.slice(0, evictCount)) {
      const host = this.store.getHost(entry.slot.hostId);
      const summary = host ? toHostProfileSummary(host) : null;
      this.disconnectSlotInternal(entry.slot, summary, 'concurrency_limit_evicted');
    }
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

  private setSlotStatus(slot: HostSlot, next: ConnectionStatus): void {
    slot.status = next;
    this.emit({ kind: 'connection_status_changed', payload: cloneStatus(next) });
  }

  private stopSlotTasks(slot: HostSlot): void {
    if (slot.reconnectTimer !== null) {
      clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
    if (slot.waitingTransport) {
      const wt = slot.waitingTransport;
      slot.waitingTransport = null;
      wt.close();
    }
    if (slot.live) {
      const old = slot.live;
      slot.live = null;
      old.manualShutdown = true;
      old.superseded = true;
      if (old.heartbeatTimer !== null) {
        clearInterval(old.heartbeatTimer);
        old.heartbeatTimer = null;
      }
      if (old.lanUpgradeTimer !== null) {
        clearInterval(old.lanUpgradeTimer);
        old.lanUpgradeTimer = null;
      }
      for (const probe of old.livenessProbes.splice(0)) {
        probe(false);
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

  private disconnectSlotInternal(
    slot: HostSlot,
    hostSummary: HostProfileSummary | null,
    reason: string | null,
  ): void {
    slot.generation += 1;
    this.stopSlotTasks(slot);

    if (hostSummary) {
      this.setSlotStatus(
        slot,
        offlineStatusForSummary(
          hostSummary,
          reason,
          this.revokedHosts.has(hostSummary.hostId),
        ),
      );
    } else {
      this.setSlotStatus(slot, {
        ...makeDefaultStatus(),
        hostId: slot.hostId,
        reason,
      });
    }
  }

  private async connectHostInternal(hostId: string | null): Promise<ConnectionStatus> {
    const host = this.resolveStoredHost(hostId);
    if (!this.currentActiveHostId()) {
      this.store.setActiveHost(host.hostId);
      this.activeHostId = host.hostId;
    }

    const slot = this.getOrCreateSlotForProfile(host);
    const prevLastResponseAt = slot.status.lastResponseAt ?? null;
    this.stopSlotTasks(slot);
    slot.generation += 1;
    slot.lastActivityAt = unixNowSecs();
    const gen = slot.generation;

    this.setSlotStatus(slot, {
      ...makeDefaultStatus(),
      hostId: host.hostId,
      hostName: host.hostName,
      state: 'reconnecting',
      permission: host.permission,
      allowPersistentRules: host.allowPersistentRules,
      reason: 'connecting',
      attemptCount: 1,
      lastConnectedAt: host.lastConnectedAt ?? null,
      lastResponseAt: prevLastResponseAt,
      retryAt: null,
    });

    const deviceIdentity = this.store.deviceIdentity();
    const allowWaitingRoom = this.autoReconnect && host.enabled !== false;
    try {
      const outcome = await connectAndHandshakeWithOptions(
        host,
        deviceIdentity,
        unixNowSecs(),
        this.transportConfig,
        {
          stickyUrl: slot.stickyEndpoint,
          allowWaitingRoom,
        },
      );
      if (slot.generation !== gen) {
        if (outcome.kind === 'established') outcome.session.transport.close();
        else outcome.transport.close();
        return cloneStatus(slot.status);
      }
      if (outcome.kind === 'waiting_room') {
        this.setSlotStatus(slot, {
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'host_offline',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: outcome.reason,
          attemptCount: 1,
          lastResponseAt: prevLastResponseAt,
          retryAt: null,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: outcome.attempts,
        });
        this.enterRelayWaitingRoom(slot, host.hostId, gen, outcome.transport, outcome.reason);
        throw new WebTransportError('host_offline', outcome.reason, {
          retryable: true,
          attempts: outcome.attempts,
        });
      }
      const established = outcome.session;
      // Enforce bounded pool cap synchronously right before installing the live session so
      // offline/unreachable hosts never evict healthy siblings and parallel connects stay <= MAX_CONCURRENT_HOSTS.
      this.enforceConcurrentHostLimit(host.hostId);
      if (slot.generation !== gen) {
        established.transport.close();
        return cloneStatus(slot.status);
      }
      this.installEstablishedSession(slot, host, gen, established);
      await this.runSubscribeCatchup(slot, host.hostId, gen).catch(() => {});
      return cloneStatus(slot.status);
    } catch (err) {
      if (slot.generation !== gen) {
        return cloneStatus(slot.status);
      }
      if (slot.waitingTransport) {
        // Waiting room is already armed and status is set to host_offline; propagate cleanly.
        throw err;
      }
      const norm = toCommandError(err);
      const attempts = err instanceof WebTransportError ? err.attempts : [];

      if (norm.code === 'device_revoked') {
        this.markHostRevoked(slot, host, norm.message, attempts);
        throw err;
      }

      if (norm.code === 'protocol_version_mismatch') {
        this.setSlotStatus(slot, {
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'host_offline',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: `protocol_version_mismatch: ${norm.message}`,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });
        throw err;
      }

      const retryAt = this.autoReconnect && host.enabled !== false
        ? unixNowSecs() + Math.ceil(this.reconnectInitialBackoffMs / 1000) : null;
      if (norm.code === 'host_offline') {
        this.setSlotStatus(slot, {
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'host_offline',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: norm.message,
          attemptCount: 1,
          lastResponseAt: prevLastResponseAt,
          retryAt,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });
        if (this.autoReconnect && host.enabled !== false) {
          this.scheduleReconnect(slot, host.hostId, gen, norm.message, 1, this.reconnectInitialBackoffMs);
        }
        throw err;
      }

      if (norm.code === 'reconnecting') {
        this.setSlotStatus(slot, {
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: 'reconnecting',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: norm.message,
          attemptCount: 1,
          lastResponseAt: prevLastResponseAt,
          retryAt,
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });
        if (this.autoReconnect && host.enabled !== false) {
          this.scheduleReconnect(slot, host.hostId, gen, null, 1, this.reconnectInitialBackoffMs);
        }
        throw err;
      }

      this.setSlotStatus(slot, {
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
    slot: HostSlot,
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
    this.setSlotStatus(slot, {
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
    slot: HostSlot,
    host: StoredWebHostProfile,
    gen: number,
    established: EstablishedWebSession,
  ): void {
    const now = unixNowSecs();
    const { transport, cipher, outcome, attempts } = established;

    this.revokedHosts.delete(host.hostId);
    slot.lastActivityAt = now;
    slot.stickyEndpoint = transport.endpointUrl;
    if (slot.waitingTransport && slot.waitingTransport !== transport) {
      slot.waitingTransport.close();
      slot.waitingTransport = null;
    } else if (slot.waitingTransport === transport) {
      slot.waitingTransport = null;
    }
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
      lanUpgradeTimer: null,
      livenessProbes: [],
      sendChain: Promise.resolve(),
      unansweredPings: 0,
      manualShutdown: false,
      superseded: false,
    };

    if (this.heartbeatIntervalMs > 0) {
      session.heartbeatTimer = setInterval(() => {
        if (slot.live !== session || session.manualShutdown || session.superseded) return;
        // Count unanswered probes, not wall time while background timers are suspended.
        if (session.unansweredPings >= 2) {
          session.transport.close();
          return;
        }
        session.unansweredPings++;
        this.enqueueEncryptedSend(session, {
          type: 'ping',
          timestamp: unixNowSecs(),
        }).catch(() => {
          if (!session.superseded && !session.manualShutdown && slot.live === session) {
            session.transport.close();
          }
        });
      }, this.heartbeatIntervalMs);
    }

    if (transport.kind === 'relay' && this.autoReconnect) {
      session.lanUpgradeTimer = setInterval(() => {
        if (slot.live !== session || session.manualShutdown || session.superseded) return;
        const stored = this.store.getHost(host.hostId);
        if (stored && stored.enabled !== false) {
          void this.tryUpgradeRelayToDirect(slot, stored, session.generation);
        }
      }, RELAY_UPGRADE_INTERVAL_MS);
    }

    slot.live = session;
    this.setSlotStatus(slot, {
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
      lastResponseAt: now,
      retryAt: null,
      routeAttempts: attempts,
    });

    void this.runSessionReadLoop(slot, session);
  }

  private async runSubscribeCatchup(slot: HostSlot, hostId: string, gen: number): Promise<void> {
    const session = slot.live;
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
      this.sessionsOf(hostId).restart();
      if (hostSync.sendsOpenSessionOnly() || this.mutedSessionsByHost.get(hostId)?.size) {
        this.checkCompletions(hostId, 0);
      }
      this.emit({ kind: 'subscribed', payload: { host_id: hostId, result } });
    }
  }

  private sendEncryptedRpcOnSession(session: LiveSession, request: RpcRequest): Promise<RpcResponse> {
    const id = session.nextRpcId;
    session.nextRpcId += 1;

    const wire: WireMessage = { type: 'request', id, request };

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

      this.enqueueEncryptedSend(session, wire).catch((err) => {
        if (!session.pending.has(id)) return;
        clearTimeout(timer);
        session.pending.delete(id);
        const norm = toCommandError(err);
        reject({
          code: norm.code === 'internal_error' ? 'host_offline' : norm.code,
          message: norm.message || 'Connection closed while sending RPC',
          retryable: norm.retryable || norm.code === 'host_offline',
        } satisfies CommandError);
      });
    });
  }

  private async runSessionReadLoop(slot: HostSlot, session: LiveSession): Promise<void> {
    let lastResponseAt = unixNowSecs();
    let lastEmittedResponseAt = lastResponseAt;
    let hostOfflineReason: string | null = null;
    let hostPreempted = false;
    let relayOpenForWaiting = false;
    let closeReason: string | null = null;
    let deviceRevoked = false;

    while (!session.manualShutdown) {
      const frame = await session.transport.recv();
      if (!frame) {
        if (session.unansweredPings >= 2) closeReason = 'heartbeat timeout';
        break;
      }

      if (frame.type === 'host_offline') {
        hostOfflineReason = frame.reason;
        relayOpenForWaiting =
          session.transport.kind === 'relay' && !session.transport.isClosed();
        session.superseded = true;
        break;
      }
      if (frame.type === 'host_online') {
        if (session.transport.kind === 'relay' && !session.transport.isClosed()) {
          // Atomic host preemption (R5): mobile-relay replaced a stale host slot with a newer
          // host epoch without sending `host_offline`. Exit the superseded encrypted session
          // while keeping the open relay transport so we immediately re-handshake on it.
          hostPreempted = true;
          session.superseded = true;
          break;
        }
        continue;
      }
      if (frame.type === 'closed') {
        closeReason = frame.reason;
        break;
      }

      let wire: WireMessage;
      try {
        wire = await session.cipher.decryptJsonAsync<WireMessage>(frame.bytes);
        session.unansweredPings = 0;
        const now = unixNowSecs();
        lastResponseAt = now;
        slot.lastActivityAt = now;
        if (slot.live === session && slot.status.state === 'connected') {
          slot.status = {
            ...slot.status,
            lastResponseAt: now,
            retryAt: null,
          };
          if (now - lastEmittedResponseAt >= 5) {
            lastEmittedResponseAt = now;
            this.emit({ kind: 'connection_status_changed', payload: cloneStatus(slot.status) });
          }
        }
        for (const probe of session.livenessProbes.splice(0)) {
          probe(true);
        }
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
        this.handleLiveRemoteEvent(slot, session.hostId, wire.seq, wire.event);
        if (wire.event.event === 'host_shutting_down') {
          const reason = wire.event.data.reason;
          if (reason.toLowerCase().includes('revoked')) {
            deviceRevoked = true;
          }
          hostOfflineReason = reason;
          break;
        }
      } else if (wire.type === 'ping') {
        this.enqueueEncryptedSend(session, {
          type: 'pong',
          timestamp: wire.timestamp,
        }).catch(() => {
          if (!session.superseded && !session.manualShutdown && slot.live === session) {
            session.transport.close();
          }
        });
      }
    }

    // Drain any buffered frames (e.g. `host_shutting_down` sent right before socket close).
    // Never drain under the old cipher when exiting for atomic host preemption (`host_online`).
    if (!session.manualShutdown && hostOfflineReason === null && !hostPreempted) {
      let buffered = session.transport.tryRecv();
      while (buffered) {
        if (buffered.type === 'payload') {
          try {
            const wire = await session.cipher.decryptJsonAsync<WireMessage>(buffered.bytes);
            if (wire.type === 'event') {
              this.handleLiveRemoteEvent(slot, session.hostId, wire.seq, wire.event);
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
          relayOpenForWaiting =
            session.transport.kind === 'relay' && !session.transport.isClosed();
          break;
        }
        buffered = session.transport.tryRecv();
      }
    }

    session.superseded = true;
    if (session.heartbeatTimer !== null) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }
    if (session.lanUpgradeTimer !== null) {
      clearInterval(session.lanUpgradeTimer);
      session.lanUpgradeTimer = null;
    }
    for (const probe of session.livenessProbes.splice(0)) {
      probe(false);
    }

    const storedHostForWait = this.store.getHost(session.hostId);
    const hostEnabled = storedHostForWait ? storedHostForWait.enabled !== false : false;
    const keepForPreemption =
      !session.manualShutdown &&
      slot.generation === session.generation &&
      !deviceRevoked &&
      hostPreempted &&
      session.transport.kind === 'relay' &&
      !session.transport.isClosed() &&
      hostEnabled;
    const keepInWaitingRoom =
      !session.manualShutdown &&
      slot.generation === session.generation &&
      !deviceRevoked &&
      relayOpenForWaiting &&
      hostOfflineReason !== null &&
      this.autoReconnect &&
      hostEnabled;

    if (!keepForPreemption && !keepInWaitingRoom) {
      session.transport.close();
    }

    // Fail any remaining in-flight RPCs immediately.
    const failCode = deviceRevoked
      ? 'device_revoked'
      : hostOfflineReason !== null
        ? 'host_offline'
        : 'reconnecting';
    const failMsg = hostPreempted
      ? 'desktop host reconnected; re-handshaking session'
      : (hostOfflineReason ?? closeReason ?? 'connection closed');
    for (const [, pending] of session.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject({
        code: failCode,
        message: failMsg,
        retryable: !deviceRevoked,
      });
    }
    session.pending.clear();

    if (slot.live === session) {
      slot.live = null;
    }

    if (session.manualShutdown || slot.generation !== session.generation) {
      return;
    }

    const prev = slot.status;
    if (deviceRevoked) {
      this.markHostRevoked(
        slot,
        {
          hostId: session.hostId,
          hostName: session.hostName,
          lastConnectedAt: prev.lastConnectedAt,
        },
        hostOfflineReason ?? 'device_revoked',
      );
      return;
    }

    if (keepForPreemption) {
      this.setSlotStatus(slot, {
        ...makeDefaultStatus(),
        hostId: session.hostId,
        hostName: session.hostName,
        state: 'reconnecting',
        permission: prev.permission,
        allowPersistentRules: prev.allowPersistentRules,
        reason: 'host_reconnected',
        lastResponseAt,
        retryAt: null,
        attemptCount: 1,
        lastConnectedAt: prev.lastConnectedAt,
      });
      this.enterRelayWaitingRoom(
        slot,
        session.hostId,
        session.generation,
        session.transport,
        null,
        true,
      );
      return;
    }

    const retryAt = this.autoReconnect && hostEnabled && !keepInWaitingRoom
      ? unixNowSecs() + Math.ceil(this.reconnectInitialBackoffMs / 1000) : null;

    if (hostOfflineReason !== null) {
      this.setSlotStatus(slot, {
        ...makeDefaultStatus(),
        hostId: session.hostId,
        hostName: session.hostName,
        state: 'host_offline',
        permission: prev.permission,
        allowPersistentRules: prev.allowPersistentRules,
        reason: hostOfflineReason,
        lastResponseAt,
        retryAt,
        lastConnectedAt: prev.lastConnectedAt,
      });
      if (keepInWaitingRoom) {
        this.enterRelayWaitingRoom(
          slot,
          session.hostId,
          session.generation,
          session.transport,
          hostOfflineReason,
        );
      } else if (this.autoReconnect && hostEnabled) {
        this.scheduleReconnect(
          slot,
          session.hostId,
          session.generation,
          hostOfflineReason,
          1,
          this.reconnectInitialBackoffMs,
        );
      }
      return;
    }

    this.setSlotStatus(slot, {
      ...makeDefaultStatus(),
      hostId: session.hostId,
      hostName: session.hostName,
      state: 'reconnecting',
      permission: prev.permission,
      allowPersistentRules: prev.allowPersistentRules,
      reason: closeReason ?? 'connection_lost',
      lastResponseAt,
      retryAt,
      attemptCount: 1,
      lastConnectedAt: prev.lastConnectedAt,
    });
    if (this.autoReconnect && hostEnabled) {
      this.scheduleReconnect(
        slot,
        session.hostId,
        session.generation,
        null,
        1,
        this.reconnectInitialBackoffMs,
      );
    }
  }

  /** Background non-disruptive upgrade from Relay to direct LAN/Tailscale (R5). */
  private async tryUpgradeRelayToDirect(
    slot: HostSlot,
    host: StoredWebHostProfile,
    expectedGen: number,
  ): Promise<void> {
    if (slot.generation !== expectedGen || this.revokedHosts.has(host.hostId)) return;
    if (!slot.live || slot.live.superseded || slot.live.transport.kind !== 'relay') return;
    const deviceIdentity = this.store.deviceIdentity();
    const established = await probeDirectUpgrade(
      host,
      deviceIdentity,
      unixNowSecs(),
      this.transportConfig,
    );
    if (!established) return;
    if (
      slot.generation !== expectedGen ||
      this.revokedHosts.has(host.hostId) ||
      !slot.live ||
      slot.live.superseded ||
      slot.live.transport.kind !== 'relay'
    ) {
      established.transport.close();
      return;
    }
    const nextGen = slot.generation + 1;
    slot.generation = nextGen;
    this.stopSlotTasks(slot);
    this.installEstablishedSession(slot, host, nextGen, established);
    await this.runSubscribeCatchup(slot, host.hostId, nextGen).catch(() => {});
  }

  /**
   * Stay registered in the stateless Relay waiting room on `host_offline` (or immediately
   * re-handshake on atomic host preemption when `immediateHostOnline` is `true`) and perform an
   * instant E2EE handshake the moment `HostOnline` arrives (zero polling storm, R5).
   */
  private enterRelayWaitingRoom(
    slot: HostSlot,
    hostId: string,
    gen: number,
    transport: WebLogicalTransport,
    offlineReason: string | null,
    immediateHostOnline = false,
  ): void {
    if (slot.waitingTransport && slot.waitingTransport !== transport) {
      slot.waitingTransport.close();
    }
    slot.waitingTransport = transport;

    void (async () => {
      let latestOfflineReason = offlineReason;
      let runImmediately = immediateHostOnline;
      try {
        while (slot.generation === gen && !this.revokedHosts.has(hostId)) {
          let triggerHandshake = false;
          if (runImmediately) {
            runImmediately = false;
            triggerHandshake = true;
          } else {
            const frame = await transport.recv();
            if (!frame) break;
            if (frame.type === 'closed') break;
            if (frame.type === 'host_offline') {
              latestOfflineReason = frame.reason;
              continue;
            }
            if (frame.type === 'payload') {
              continue;
            }
            if (frame.type === 'host_online') {
              triggerHandshake = true;
            }
          }

          if (!triggerHandshake) continue;

          if (slot.generation !== gen || this.revokedHosts.has(hostId)) {
            transport.close();
            return;
          }
          const host = this.store.getHost(hostId);
          if (!host || host.enabled === false) {
            transport.close();
            return;
          }
          const deviceIdentity = this.store.deviceIdentity();
          const hostPub = WebPublicIdentity.fromB64(host.hostPubkeyB64);
          try {
            const { cipher, outcome } = await handshakeExistingTransport(
              transport,
              deviceIdentity,
              hostPub,
              unixNowSecs(),
              this.transportConfig.handshakeTimeoutMs,
            );
            if (slot.generation !== gen || this.revokedHosts.has(hostId)) {
              transport.close();
              return;
            }
            this.enforceConcurrentHostLimit(hostId);
            if (slot.generation !== gen || this.revokedHosts.has(hostId)) {
              transport.close();
              return;
            }
            this.installEstablishedSession(slot, host, gen, {
              transport,
              cipher,
              outcome,
              attempts: [
                { kind: transport.kind, url: transport.endpointUrl, outcome: 'connected', detail: null },
              ],
            });
            await this.runSubscribeCatchup(slot, hostId, gen).catch(() => {});
            return;
          } catch (err) {
            const norm = toCommandError(err);
            if (norm.code === 'host_offline') {
              latestOfflineReason = norm.message;
              if (slot.generation === gen && !this.revokedHosts.has(hostId)) {
                this.setSlotStatus(slot, {
                  ...makeDefaultStatus(),
                  hostId: host.hostId,
                  hostName: host.hostName,
                  state: 'host_offline',
                  permission: host.permission,
                  allowPersistentRules: host.allowPersistentRules,
                  reason: norm.message,
                  lastResponseAt: slot.status.lastResponseAt,
                  retryAt: null,
                  lastConnectedAt: host.lastConnectedAt ?? null,
                });
              }
              if (!transport.isClosed() && this.autoReconnect) {
                continue;
              }
              if (this.autoReconnect) {
                break;
              }
              return;
            }
            if (norm.code === 'device_revoked') {
              transport.close();
              if (slot.waitingTransport === transport) slot.waitingTransport = null;
              this.markHostRevoked(slot, host, norm.message);
              return;
            }
            if (norm.code === 'protocol_version_mismatch') {
              transport.close();
              if (slot.waitingTransport === transport) slot.waitingTransport = null;
              this.setSlotStatus(slot, {
                ...makeDefaultStatus(),
                hostId: host.hostId,
                hostName: host.hostName,
                state: 'host_offline',
                permission: host.permission,
                allowPersistentRules: host.allowPersistentRules,
                reason: `protocol_version_mismatch: ${norm.message}`,
                lastConnectedAt: host.lastConnectedAt ?? null,
              });
              return;
            }
            break;
          }
        }
      } finally {
        if (slot.waitingTransport === transport) {
          slot.waitingTransport = null;
          transport.close();
        }
      }

      if (slot.generation === gen && !this.revokedHosts.has(hostId) && this.autoReconnect) {
        const host = this.store.getHost(hostId);
        if (host && host.enabled !== false) {
          this.setSlotStatus(slot, {
            ...slot.status,
            retryAt: unixNowSecs() + Math.ceil(this.reconnectInitialBackoffMs / 1000),
          });
          this.scheduleReconnect(
            slot,
            hostId,
            gen,
            latestOfflineReason,
            1,
            this.reconnectInitialBackoffMs,
          );
        }
      }
    })();
  }

  private scheduleReconnect(
    slot: HostSlot,
    hostId: string,
    gen: number,
    confirmedOfflineReason: string | null,
    attemptCount: number,
    backoffMs: number,
  ): void {
    if (slot.reconnectTimer !== null) {
      clearTimeout(slot.reconnectTimer);
    }
    slot.reconnectTimer = setTimeout(async () => {
      slot.reconnectTimer = null;
      if (slot.generation !== gen || this.revokedHosts.has(hostId)) return;
      const host = this.store.getHost(hostId);
      if (!host || host.enabled === false) return;
      const deviceIdentity = this.store.deviceIdentity();

      const nextAttempt = attemptCount + 1;
      try {
        const outcome = await connectAndHandshakeWithOptions(
          host,
          deviceIdentity,
          unixNowSecs(),
          this.transportConfig,
          {
            stickyUrl: slot.stickyEndpoint,
            allowWaitingRoom: true,
          },
        );
        if (slot.generation !== gen || this.revokedHosts.has(hostId)) {
          if (outcome.kind === 'established') outcome.session.transport.close();
          else outcome.transport.close();
          return;
        }
        if (outcome.kind === 'waiting_room') {
          this.setSlotStatus(slot, {
            ...makeDefaultStatus(),
            hostId: host.hostId,
            hostName: host.hostName,
            state: 'host_offline',
            permission: host.permission,
            allowPersistentRules: host.allowPersistentRules,
            reason: outcome.reason,
            attemptCount: nextAttempt,
            lastResponseAt: slot.status.lastResponseAt,
            retryAt: null,
            lastConnectedAt: host.lastConnectedAt ?? null,
            routeAttempts: outcome.attempts,
          });
          this.enterRelayWaitingRoom(slot, hostId, gen, outcome.transport, outcome.reason);
          return;
        }
        const established = outcome.session;
        this.enforceConcurrentHostLimit(hostId);
        if (slot.generation !== gen || this.revokedHosts.has(hostId)) {
          established.transport.close();
          return;
        }
        this.installEstablishedSession(slot, host, gen, established);
        await this.runSubscribeCatchup(slot, host.hostId, gen).catch(() => {});
      } catch (err) {
        if (slot.generation !== gen) return;
        const norm = toCommandError(err);
        const attempts = err instanceof WebTransportError ? err.attempts : [];

        if (norm.code === 'device_revoked') {
          this.markHostRevoked(slot, host, norm.message, attempts);
          return;
        }

        if (norm.code === 'protocol_version_mismatch') {
          this.setSlotStatus(slot, {
            ...makeDefaultStatus(),
            hostId: host.hostId,
            hostName: host.hostName,
            state: 'host_offline',
            permission: host.permission,
            allowPersistentRules: host.allowPersistentRules,
            reason: `protocol_version_mismatch: ${norm.message}`,
            attemptCount: nextAttempt,
            lastConnectedAt: host.lastConnectedAt ?? null,
            routeAttempts: attempts,
          });
          return;
        }

        const nextOfflineReason =
          norm.code === 'host_offline' ? norm.message : confirmedOfflineReason;
        const nextBackoff = Math.min(backoffMs * 2, this.reconnectMaxBackoffMs);
        this.setSlotStatus(slot, {
          ...makeDefaultStatus(),
          hostId: host.hostId,
          hostName: host.hostName,
          state: nextOfflineReason ? 'host_offline' : 'reconnecting',
          permission: host.permission,
          allowPersistentRules: host.allowPersistentRules,
          reason: nextOfflineReason ?? norm.message,
          attemptCount: nextAttempt,
          lastResponseAt: slot.status.lastResponseAt,
          retryAt: unixNowSecs() + Math.ceil(nextBackoff / 1000),
          lastConnectedAt: host.lastConnectedAt ?? null,
          routeAttempts: attempts,
        });

        this.scheduleReconnect(slot, hostId, gen, nextOfflineReason, nextAttempt, nextBackoff);
      }
    }, backoffMs);
  }

  private handleLiveRemoteEvent(
    slot: HostSlot,
    hostId: string,
    seq: number,
    event: RemoteEvent,
  ): void {
    const now = unixNowSecs();
    const hostSync = this.syncRegistry.hostMut(hostId);

    switch (event.event) {
      case 'acp_event': {
        if (hostSync.isCompletingTurn(event.data.session_id, event.data.seq, event.data.payload)) {
          const sessions = this.sessionsOf(hostId);
          sessions.report(event.data.session_id);
          if (sessions.tellsMarkers === false) this.remindOfCompleted(hostId, sessions.takeReported());
          else this.checkCompletions(hostId, 0);
        }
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
        if (exitCode !== null && exitCode !== 0) {
          this.dispatchAttentionNotificationIfAllowed(hostId, {
            kind: 'failure', sessionId: event.data.session_id, sessionKind: 'pty',
          });
        }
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
        if (hostSync.sendsOpenSessionOnly() && this.sessionsOf(hostId).tellsMarkers !== false
          && notificationEnabled(hostId, 'completed')) this.checkCompletions(hostId);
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
      case 'session_meta_updated': {
        this.sessionsOf(hostId).note(event.data.session_id, null, event.data.custom_title);
        break;
      }
      case 'device_policy_changed': {
        const { permission, allow_persistent_rules } = event.data;
        this.store.updateHostPolicy(hostId, permission, allow_persistent_rules);
        this.setSlotStatus(slot, {
          ...slot.status,
          permission: permission as DevicePermission,
          allowPersistentRules: allow_persistent_rules,
        });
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
    const slot = this.slots.get(hostId);

    switch (response.kind) {
      case 'host_status': {
        const st = response.payload;
        this.sessionsOf(hostId).tellsMarkers = st.features?.includes('reply_marker') ?? false;
        this.store.updateHostName(hostId, st.host_name);
        this.store.updateHostPolicy(hostId, st.permission, st.allow_persistent_rules);
        // Every status event makes the app read its list again, so one without news is not sent.
        if (slot && (slot.status.hostName !== st.host_name || slot.status.permission !== st.permission
          || Boolean(slot.status.allowPersistentRules) !== Boolean(st.allow_persistent_rules))) {
          this.setSlotStatus(slot, {
            ...slot.status,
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
        this.seedFromList(hostId, snap.attention, snap.secret_notices);
        break;
      }
      case 'workbench_summary': {
        const summary = response.payload;
        this.noteSummary(hostId, summary.acp_sessions ?? []);
        hostSync.seedFromWorkbenchSummary(
          summary.acp_sessions ?? [],
          summary.pty_sessions ?? [],
          summary.pty_grids ?? [],
          now,
        );
        this.seedFromList(hostId, summary.attention, summary.secret_notices);
        break;
      }
      case 'acp_sessions': {
        for (const s of response.payload.sessions ?? []) {
          hostSync.recordAcpSnapshot(s, now);
        }
        break;
      }
      case 'acp_snapshot': {
        const { session } = response.payload;
        this.sessionsOf(hostId).note(session.id, session.nativeSessionId, session.customTitle || session.info?.title);
        const ended = hostSync.recordAcpSnapshot(session, now);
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

  /**
   * The list of the computer in use shows its requests, so they need no reminder. The list of another computer is
   * read beside it, perhaps before its `attention_updated` is here: that one still has to remind.
   */
  private seedFromList(
    hostId: string,
    items: readonly AttentionItem[] | undefined,
    secretNotices: readonly SecretApprovalReadonlyNotice[] | undefined,
  ): void {
    if (hostId === this.currentActiveHostId()) this.seedSeenAttention(hostId, items, secretNotices);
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
      kind: string;
      sessionId: string | null;
      sessionKind: NotificationSessionKind | null;
      sessionName?: string | null;
    },
  ): boolean {
    return this.dispatchLocalNotification(
      'Cliora',
      '',
      input.kind,
      input.sessionId,
      input.sessionKind,
      hostId,
      this.resolveHostName(hostId),
      input.sessionName,
    );
  }

  private sessionsOf(hostId: string): HostSessions {
    let sessions = this.sessionsByHost.get(hostId);
    if (!sessions) {
      sessions = new HostSessions();
      this.sessionsByHost.set(hostId, sessions);
    }
    return sessions;
  }

  private forgetSessions(hostId: string): void {
    this.sessionsByHost.delete(hostId);
    clearTimeout(this.completionChecks.get(hostId)?.timer ?? undefined);
    this.completionChecks.delete(hostId);
  }

  private isSessionMuted(hostId: string, sessionId: string): boolean {
    const muted = this.mutedSessionsByHost.get(hostId);
    if (!muted?.size) return false;
    const nativeId = this.sessionsByHost.get(hostId)?.nativeId(sessionId);
    return muted.has(sessionId) || Boolean(nativeId && muted.has(nativeId));
  }

  private remindOfCompleted(hostId: string, sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.dispatchAttentionNotificationIfAllowed(hostId, { kind: 'completed', sessionId, sessionKind: 'acp' });
    }
  }

  private noteSummary(hostId: string, summaries: readonly AcpSessionSummary[]): void {
    this.completionCheck(hostId).last = Date.now();
    this.remindOfCompleted(hostId, this.sessionsOf(hostId).observe(summaries));
  }

  private completionCheck(hostId: string) {
    let check = this.completionChecks.get(hostId);
    if (!check) {
      check = { last: 0, reading: false, again: false, timer: null };
      this.completionChecks.set(hostId, check);
    }
    return check;
  }

  /**
   * Reads a summary for the completions alone. It changes neither the cursors nor what counts as reminded, so a
   * request that comes with it still reminds. A summary that the app reads meanwhile does the same work.
   */
  private checkCompletions(hostId: string, delay?: number): void {
    const check = this.completionCheck(hostId);
    if (check.reading) {
      check.again = true;
      return;
    }
    const wait = delay ?? Math.max(0, check.last + COMPLETION_PAUSE_MS - Date.now());
    if (check.timer && wait > 0) return;
    clearTimeout(check.timer ?? undefined);
    check.timer = setTimeout(async () => {
      check.timer = null;
      const session = this.slots.get(hostId)?.live;
      if (!session) return;
      check.reading = true;
      check.again = false;
      try {
        const response = await this.sendEncryptedRpcOnSession(session, { method: 'workbench_summary' });
        if (this.slots.get(hostId)?.live === session && response.kind === 'workbench_summary') {
          this.noteSummary(hostId, response.payload.acp_sessions ?? []);
        }
      } catch (err) {
        check.last = Date.now();
        // A desktop without summaries has no markers either.
        if (toCommandError(err).code === 'invalid_request' && this.sessionsByHost.has(hostId)) {
          const sessions = this.sessionsOf(hostId);
          sessions.tellsMarkers = false;
          this.remindOfCompleted(hostId, sessions.takeReported());
        }
      }
      check.reading = false;
      const reported = this.sessionsByHost.get(hostId)?.hasReported();
      if (check.again && this.completionChecks.get(hostId) === check) this.checkCompletions(hostId, reported ? 0 : undefined);
    }, wait);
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
        kind: item.kind,
        sessionId: item.session_id ?? null,
        sessionKind: normalizeNotificationSessionKind(item.session_kind),
        // Without a name of its own the desktop puts the project or the CLI here.
        sessionName: item.session_kind === 'acp' && item.title !== item.project_name && item.title !== item.tool_id
          ? item.title : null,
      });
    }
    this.seenAttentionIdsByHost.set(hostId, nextSeenIds);

    for (const notice of secretNotices) {
      const key = buildSecretNoticeKey(notice);
      nextSeenSecrets.add(key);
      if (prevSeenSecrets.has(key) || notifiedSecretKeys.has(key)) continue;

      this.dispatchAttentionNotificationIfAllowed(hostId, {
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
      kind: 'secret_desktop_only',
      sessionId: notice.session_id ?? null,
      sessionKind: 'secret_prompt',
    });
  }
}
