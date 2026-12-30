import type { TurnAction } from '@cliora/lib/acpSendPolicy';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AttachmentUploadChunk,
  AttachmentUploadPayload,
  AccessDecision,
  AcpCancelWorkItemKind,
  AcpCheckpointList,
  AcpFileList,
  AcpHistoryListPage,
  AcpHunkRevertOutcomePayload,
  AcpPermissionProfile,
  AcpRevertOutcomePayload,
  AcpRevertPreview,
  AcpReviewFileDiff,
  AcpSessionSnapshot,
  AcpSubagentHistory,
  AcpUndoOutcomePayload,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  ActionAckPayload,
  AttentionItem,
  BackupPreferences,
  BatchPermissionDecision,
  CommandError,
  CompanionEvent,
  ConnectionState,
  ConnectionStatus,
  DeviceIdentitySummary,
  DirectoryListingPayload,
  DiscoveredLanHost,
  ElicitationAction,
  EndpointCandidate,
  GitCommitResult,
  GitCreatePrResult,
  GitDeliveryStatus,
  GitMergeMode,
  GitMergeWorktreeResult,
  GitPushResult,
  HistoryDetail,
  HistorySession,
  HostListResponse,
  HostProfileSummary,
  HostFeature,
  HostStatusPayload,
  HostSyncCursors,
  LaunchCatalogPayload,
  LaunchResult,
  LocalNotificationContext,
  LocalNotificationPayload,
  LocalNotificationRoute,
  MobileStorageStatus,
  NativeCapabilities,
  NotificationSessionKind,
  NotifyChannelsStatusPayload,
  NotifyChannelTestPayload,
  OfflineOverviewCache,
  OverviewFailure,
  OverviewFetchResult,
  OverviewSnapshotPayload,
  PairingTicketPreview,
  PairOutcome,
  ProfileBackupExportResult,
  ProfileBackupImportResult,
  PtyGridState,
  PtyReplayPayload,
  QuotaOverviewItem,
  RemoteAcpAttachment,
  RemoteAcpForkPrompt,
  RemoteLaunchRequest,
  RemotePromptDocument,
  RemotePromptSummary,
  RewindTarget,
  RpcRequest,
  RpcResponse,
  SecretApprovalReadonlyNotice,
  UsageReport,
  WebPushPreferences,
  WebPushStatusPayload,
  WorkbenchSnapshotPayload,
  WorkbenchSummaryPayload,
  WorkspaceFileContent,
  WorkspaceTreeListing,
  WorktreeBase,
  WorktreeBasePreview,
} from '../types/companion';
import {
  consumeWindowHashPairing,
  extractWebPairFragment,
  parseWebHashLaunchParams,
  PROTOCOL_NAME,
  redeemPairingShortCode as redeemShortCodeApi,
  type ShortCodeRedeemResult,
  WebCompanionEngine,
  type WebHashPairingLaunch,
} from './webEngine/index.ts';

export const COMPANION_EVENT_NAME = 'cliora-mobile:event';
export const LOCAL_NOTIFICATION_EVENT_NAME = 'cliora-mobile:local-notification';
export const LOCAL_NOTIFICATION_ACTION_EVENT_NAME = 'cliora-mobile:local-notification-action';

export type {
  LocalNotificationPayload,
  LocalNotificationRoute,
  NotificationSessionKind,
  ShortCodeRedeemResult,
  WebHashPairingLaunch,
};

/** Structured result returned by `triggerNativeQrScan()` (R3, ADR-3). */
export type NativeQrScanResult =
  | { status: 'scanned'; value: string }
  | { status: 'cancelled' }
  | { status: 'denied'; reason?: string }
  | { status: 'failed'; reason: 'camera_busy' | 'scan_failed' }
  | { status: 'unsupported'; reason?: string };

export interface MobileCompanionBridge {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  subscribe?: (handler: (event: CompanionEvent) => void) => () => void;
  subscribeLocalNotifications?: (handler: (payload: LocalNotificationPayload) => void) => () => void;
  subscribeLocalNotificationActions?: (handler: (route: LocalNotificationRoute) => void) => () => void;
  scanQr?: () => Promise<NativeQrScanResult | string | null>;
  openCameraSettings?: () => Promise<boolean>;
  redeemShortCode?: (shortCode: string) => Promise<ShortCodeRedeemResult>;
  canRedeemSameOriginShortCode?: boolean;
}

declare global {
  interface Window {
    __CLIORA_MOBILE_BRIDGE__?: MobileCompanionBridge;
    __TAURI_INTERNALS__?: {
      invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }
}

export function normalizeCommandError(err: unknown): CommandError {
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

/**
 * Detect whether a remote RPC error indicates that an older desktop host does not
 * recognize a newly-added `cliora-remote-v2` method (R7, ADR-3).
 *
 * Older hosts keep the E2EE session alive and return `invalid_request` with
 * `"Invalid wire request payload: unknown variant ..."` so the UI can show a clear
 * upgrade prompt without disconnecting.
 */
export function isUnsupportedHostMethodError(err: unknown): boolean {
  const norm = normalizeCommandError(err);
  if (norm.code !== 'invalid_request') return false;
  const msg = norm.message.toLowerCase();
  return (
    msg.includes('unknown variant') ||
    msg.includes('invalid wire request payload') ||
    msg.includes('unknown rpc method')
  );
}

/** Whether the desktop names `feature` in its status. An older one names none: hide the function then. */
export function hostSupports(
  status: Pick<HostStatusPayload, 'features'> | null | undefined,
  feature: HostFeature,
): boolean {
  return Array.isArray(status?.features) && status.features.includes(feature);
}

/** The largest decoded chunk of `acpAttachmentUpload`. Mirrors `mobile_protocol::ATTACHMENT_CHUNK_BYTES`. */
export const ATTACHMENT_CHUNK_BYTES = 256 * 1024;
/** Mirrors `mobile_protocol::MAX_ATTACHMENT_FILE_BYTES`. */
export const MAX_ATTACHMENT_FILE_BYTES = 5 * 1024 * 1024;
/** Pictures and files together in one message. Mirrors `mobile_protocol::MAX_MESSAGE_ATTACHMENTS`. */
export const MAX_MESSAGE_ATTACHMENTS = 8;

const ATTACHMENT_ERRORS = [
  'attachment_invalid',
  'attachment_empty',
  'attachment_too_large',
  'attachment_quota_exceeded',
  'attachment_content_mismatch',
  'attachment_not_found',
  'attachment_incomplete',
  'attachment_already_sent',
  'attachment_limit',
  'attachment_unsupported_session',
  'attachment_storage_failed',
  'attachment_unavailable',
] as const;
export type AttachmentErrorCode = (typeof ATTACHMENT_ERRORS)[number];

/** Why the desktop refused an uploaded file or a message with one. Its message starts with the code. */
export function attachmentErrorCode(err: unknown): AttachmentErrorCode | null {
  const code = normalizeCommandError(err).message.split(':', 1)[0];
  return ATTACHMENT_ERRORS.find((known) => known === code) ?? null;
}

function getInjectedBridge(): MobileCompanionBridge | null {
  if (typeof window === 'undefined') return null;
  return window.__CLIORA_MOBILE_BRIDGE__ ?? null;
}

function hasTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  return typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

/**
 * Whether the companion UI is running inside the native Tauri Android/iOS/Desktop WebView
 * (`__TAURI_INTERNALS__`, `tauri://`, or `tauri.localhost` origin) rather than a browser/PWA tab.
 */
export function isNativeTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  if (hasTauriRuntime()) return true;
  const protocol = window.location?.protocol ?? '';
  const hostname = (window.location?.hostname ?? '').toLowerCase();
  return (
    protocol === 'tauri:' ||
    hostname === 'tauri.localhost' ||
    hostname.endsWith('.tauri.localhost')
  );
}

export function isWebCompanionRuntime(): boolean {
  return !getInjectedBridge() && !hasTauriRuntime();
}

let webEngineSingleton: WebCompanionEngine | null = null;

/** Lazily create and return the browser-native `cliora-remote-v2` E2EE engine singleton. */
export function getWebCompanionEngine(): WebCompanionEngine {
  if (!webEngineSingleton) {
    webEngineSingleton = new WebCompanionEngine();
  }
  return webEngineSingleton;
}

/** Consume any pending `#pair=...&session=...&kind=...` launch parameter and immediately clear the hash. */
export function consumePendingHashPairing(): WebHashPairingLaunch | null {
  if (isWebCompanionRuntime()) {
    const engine = getWebCompanionEngine();
    const pending = engine.consumePendingHashPairing();
    if (pending) return pending;
  }
  return consumeWindowHashPairing();
}

/** Peek any captured `#pair=...` launch parameter without clearing it from engine memory. */
export function peekPendingHashPairing(): WebHashPairingLaunch | null {
  if (isWebCompanionRuntime()) {
    return getWebCompanionEngine().peekPendingHashPairing();
  }
  if (typeof window !== 'undefined' && window.location?.hash) {
    return parseWebHashLaunchParams(window.location.hash);
  }
  return null;
}

/** Parse either a `cliora-pair://v2/...` URI or a Web `#pair=...` URL into normalized launch info. */
export { extractWebPairFragment, parseWebHashLaunchParams };

const SHORT_CODE_UNSUPPORTED_ORIGIN_MESSAGE =
  'Short-code redemption is only available when opened directly from the desktop Cliora Web origin; paste the full pairing link or cliora-pair:// code instead';

export type PairingOrigin = 'native' | 'relay' | 'web';
let relayOrigin: string | undefined;
let originProbe: { origin: string; result: Promise<PairingOrigin> } | undefined;

/** Synchronous runtime guard. Web callers also await the origin probe before redemption. */
export function canRedeemSameOriginShortCode(): boolean {
  const bridge = getInjectedBridge();
  if (bridge && typeof bridge.canRedeemSameOriginShortCode === 'boolean') {
    return bridge.canRedeemSameOriginShortCode;
  }
  if (bridge && typeof bridge.redeemShortCode === 'function') {
    return true;
  }
  if (!isWebCompanionRuntime()) {
    return false;
  }
  if (typeof window === 'undefined' || !window.location) {
    return false;
  }
  const { protocol, hostname } = window.location;
  const isHttpOrHttps = protocol === 'http:' || protocol === 'https:';
  const normalizedHost = typeof hostname === 'string' ? hostname.toLowerCase() : '';
  return (
    isHttpOrHttps &&
    (!relayOrigin || relayOrigin !== window.location.origin) &&
    normalizedHost !== 'tauri.localhost' &&
    !normalizedHost.endsWith('.tauri.localhost')
  );
}

/** The relay serves the same PWA as desktop, but cannot exchange a desktop short code. */
export async function checkPairingOrigin(): Promise<PairingOrigin> {
  if (!isWebCompanionRuntime()) return canRedeemSameOriginShortCode() ? 'web' : 'native';
  const origin = typeof window !== 'undefined' && window.location?.origin;
  if (!origin) return 'native';
  if (origin === relayOrigin) return 'relay';
  if (!canRedeemSameOriginShortCode()) return 'native';
  if (originProbe?.origin === origin) return originProbe.result;
  const result = probePairingOrigin(origin);
  originProbe = { origin, result };
  try {
    return await result;
  } finally {
    if (originProbe?.result === result) originProbe = undefined;
  }
}

async function probePairingOrigin(origin: string): Promise<PairingOrigin> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(`${origin}/healthz`, {
      mode: 'same-origin', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      cache: 'no-store', signal: controller.signal,
    });
    if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
      const health = await response.json();
      if (health?.protocol === PROTOCOL_NAME && health.status === 'ok' &&
        Number.isSafeInteger(health.active_rooms) && Number.isSafeInteger(health.max_frame_bytes)) {
        relayOrigin = origin;
        return 'relay';
      }
    }
  } catch {
    // Desktop versions without a health endpoint still accept POST /api/pair-code.
  } finally {
    clearTimeout(timer);
  }
  return 'web';
}

/** Redeem an 8-character single-use pairing short code against a desktop HTTP origin (`POST /api/pair-code`). */
export async function redeemPairingShortCode(
  shortCode: string,
  baseHttpUrl?: string,
): Promise<ShortCodeRedeemResult> {
  const trimmedBase = baseHttpUrl?.trim();
  if (!trimmedBase || (typeof window !== 'undefined' && trimmedBase.replace(/\/+$/, '') === window.location?.origin)) {
    if (await checkPairingOrigin() !== 'web') {
      throw {
        code: 'short_code_unsupported_origin',
        message: SHORT_CODE_UNSUPPORTED_ORIGIN_MESSAGE,
        retryable: false,
      } satisfies CommandError;
    }
    const bridge = getInjectedBridge();
    if (bridge?.redeemShortCode) {
      try {
        return await bridge.redeemShortCode(shortCode);
      } catch (err) {
        throw normalizeCommandError(err);
      }
    }
  }

  const origin =
    trimmedBase ||
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  if (!origin || origin === 'null') {
    throw {
      code: 'short_code_unsupported_origin',
      message: SHORT_CODE_UNSUPPORTED_ORIGIN_MESSAGE,
      retryable: false,
    } satisfies CommandError;
  }
  try {
    return await redeemShortCodeApi(origin, shortCode);
  } catch (err) {
    throw normalizeCommandError(err);
  }
}

async function callNative<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const bridge = getInjectedBridge();
  if (bridge) {
    try {
      return await bridge.invoke<T>(cmd, args);
    } catch (err) {
      throw normalizeCommandError(err);
    }
  }
  if (hasTauriRuntime()) {
    try {
      return await invoke<T>(cmd, args);
    } catch (err) {
      throw normalizeCommandError(err);
    }
  }
  try {
    return await getWebCompanionEngine().invoke<T>(cmd, args);
  } catch (err) {
    throw normalizeCommandError(err);
  }
}

export async function subscribeCompanionEvents(
  handler: (event: CompanionEvent) => void,
): Promise<() => void> {
  const bridge = getInjectedBridge();
  if (bridge?.subscribe) {
    return bridge.subscribe(handler);
  }
  if (hasTauriRuntime()) {
    const unlisten = await listen<CompanionEvent>(COMPANION_EVENT_NAME, (evt) => {
      if (evt.payload) handler(evt.payload);
    });
    return unlisten;
  }
  return getWebCompanionEngine().subscribe(handler);
}

export async function subscribeLocalNotifications(
  handler: (payload: LocalNotificationPayload) => void,
): Promise<() => void> {
  const bridge = getInjectedBridge();
  if (bridge?.subscribeLocalNotifications) {
    return bridge.subscribeLocalNotifications(handler);
  }
  if (hasTauriRuntime()) {
    const unlisten = await listen<LocalNotificationPayload>(
      LOCAL_NOTIFICATION_EVENT_NAME,
      (evt) => {
        if (evt.payload) handler(evt.payload);
      },
    );
    return unlisten;
  }
  return getWebCompanionEngine().subscribeLocalNotifications(handler);
}

export async function subscribeLocalNotificationActions(
  handler: (route: LocalNotificationRoute) => void,
): Promise<() => void> {
  const bridge = getInjectedBridge();
  if (bridge?.subscribeLocalNotificationActions) {
    return bridge.subscribeLocalNotificationActions(handler);
  }
  if (hasTauriRuntime()) {
    const unlisten = await listen<LocalNotificationRoute>(
      LOCAL_NOTIFICATION_ACTION_EVENT_NAME,
      (evt) => {
        if (evt.payload) handler(evt.payload);
      },
    );
    return unlisten;
  }
  return getWebCompanionEngine().subscribeLocalNotificationActions(handler);
}

export interface BarcodeScannerPluginLike {
  Format: { QRCode: string };
  checkPermissions: () => Promise<string>;
  requestPermissions: () => Promise<string>;
  scan: (options?: { windowed?: boolean; formats?: string[]; cameraDirection?: 'back' | 'front' }) => Promise<{
    content?: string;
  }>;
  cancel: () => Promise<void>;
  openAppSettings?: () => Promise<void>;
}

function classifyScannerError(err: unknown): NativeQrScanResult {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err ?? '');
  const lower = raw.toLowerCase();
  if (
    lower.includes('cancel') ||
    lower.includes('abort') ||
    lower.includes('dismiss')
  ) {
    return { status: 'cancelled' };
  }
  if (/not implemented|not supported|unsupported|plugin .*not found|no camera/.test(lower)) {
    return { status: 'unsupported', reason: 'camera_scanner_unavailable' };
  }
  if (/camera.*(?:in[_ ]use|busy)/.test(lower)) {
    return { status: 'failed', reason: 'camera_busy' };
  }
  if (
    lower.includes('no permission') ||
    lower.includes('permission denied') ||
    lower.includes('permission_denied') ||
    lower.includes('not authorized') ||
    lower.includes('unauthorized') ||
    lower.includes('restricted')
  ) {
    return { status: 'denied', reason: 'camera_permission_denied' };
  }
  return { status: 'failed', reason: 'scan_failed' };
}

/**
 * Pure state machine driving `@tauri-apps/plugin-barcode-scanner` with `data-qr-scanning`
 * transparent overlay lifecycle management (exported for direct unit testing).
 */
export async function runBarcodeScannerFlow(
  plugin: BarcodeScannerPluginLike,
  docElement?: { dataset: Record<string, string | undefined> } | null,
): Promise<NativeQrScanResult> {
  try {
    let permission = await plugin.checkPermissions();
    if (permission === 'prompt' || permission === 'prompt-with-rationale') {
      permission = await plugin.requestPermissions();
    }
    if (permission === 'denied') {
      return { status: 'denied', reason: 'camera_permission_denied' };
    }
    if (permission !== 'granted') {
      return { status: 'failed', reason: 'scan_failed' };
    }
  } catch (err) {
    return classifyScannerError(err);
  }

  if (docElement) {
    docElement.dataset.qrScanning = 'true';
  }
  try {
    const result = await plugin.scan({
      windowed: true,
      cameraDirection: 'back',
      formats: [plugin.Format.QRCode],
    });
    const content = result?.content?.trim();
    if (content) {
      return { status: 'scanned', value: content };
    }
    return { status: 'cancelled' };
  } catch (err) {
    return classifyScannerError(err);
  } finally {
    if (docElement) {
      delete docElement.dataset.qrScanning;
    }
  }
}

function normalizeBridgeScanResult(
  raw: NativeQrScanResult | string | null | undefined,
): NativeQrScanResult {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { status: 'scanned', value: trimmed } : { status: 'cancelled' };
  }
  if (raw && typeof raw === 'object' && 'status' in raw) {
    return raw;
  }
  return { status: 'unsupported', reason: 'bridge_scan_unavailable' };
}

/**
 * Invoke the native iOS/Android QR code scanner (`tauri-plugin-barcode-scanner`) and return
 * a structured status (`scanned` | `cancelled` | `denied` | `failed` | `unsupported`).
 */
export async function triggerNativeQrScan(): Promise<NativeQrScanResult> {
  const bridge = getInjectedBridge();
  if (bridge?.scanQr) {
    try {
      return normalizeBridgeScanResult(await bridge.scanQr());
    } catch (err) {
      return classifyScannerError(err);
    }
  }
  if (!hasTauriRuntime()) {
    return { status: 'unsupported', reason: 'browser_runtime' };
  }
  try {
    const plugin = (await import('@tauri-apps/plugin-barcode-scanner')) as unknown as BarcodeScannerPluginLike;
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    return await runBarcodeScannerFlow(plugin, docEl);
  } catch (err) {
    return classifyScannerError(err);
  }
}

/** Cancel an active native camera QR scan overlay and restore the WebView surface. */
export async function cancelNativeQrScan(): Promise<void> {
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.qrScanning;
  }
  if (!hasTauriRuntime()) return;
  try {
    const plugin = await import('@tauri-apps/plugin-barcode-scanner');
    await plugin.cancel();
  } catch {
    // Ignore when no active scan is running or platform does not implement cancel.
  }
}

/** Open OS application settings so the user can re-enable camera permissions after denying. */
export async function openNativeCameraSettings(): Promise<boolean> {
  const bridge = getInjectedBridge();
  if (bridge?.openCameraSettings) {
    try {
      return await bridge.openCameraSettings();
    } catch {
      return false;
    }
  }
  if (!hasTauriRuntime()) return false;
  try {
    const plugin = await import('@tauri-apps/plugin-barcode-scanner');
    await plugin.openAppSettings();
    return true;
  } catch {
    return false;
  }
}

/** Permission prompts are requested only by an explicit tap in Settings. */
export async function localNotificationPermission(request = false): Promise<NotificationPermission | null> {
  if (hasTauriRuntime()) {
    if (request) {
      const result = await invoke<string>('plugin:notification|request_permission');
      return result === 'granted' ? 'granted' : result === 'denied' ? 'denied' : 'default';
    }
    const granted = await invoke<boolean | null>('plugin:notification|is_permission_granted');
    return granted == null ? 'default' : granted ? 'granted' : 'denied';
  }
  if (!window.isSecureContext || typeof window.Notification?.requestPermission !== 'function') return null;
  return request ? Notification.requestPermission() : Notification.permission;
}

// --- Tauri 2 Mobile / WebCompanionEngine IPC Commands ---

export const mobileApi = {
  getDeviceIdentity: () => callNative<DeviceIdentitySummary>('mobile_get_device_identity'),

  updateDeviceName: (name: string) =>
    callNative<DeviceIdentitySummary>('mobile_update_device_name', { name }),

  inspectPairingUri: (uri: string) =>
    callNative<PairingTicketPreview>('mobile_inspect_pairing_uri', { uri }),

  pairHost: (uri: string, deviceName?: string | null) =>
    callNative<PairOutcome>('mobile_pair_host', {
      uri,
      deviceName: deviceName ?? null,
    }),

  listHosts: () => callNative<HostListResponse>('mobile_list_hosts'),

  selectHost: (hostId: string, autoConnect = true) =>
    callNative<ConnectionStatus>('mobile_select_host', { hostId, autoConnect }),

  removeHost: (hostId: string) => callNative<HostListResponse>('mobile_remove_host', { hostId }),

  updateHostEndpoints: (hostId: string, endpoints: EndpointCandidate[]) =>
    callNative<HostProfileSummary>('mobile_update_host_endpoints', { hostId, endpoints }),

  setHostEnabled: (hostId: string, enabled: boolean) =>
    callNative<HostProfileSummary>('mobile_set_host_enabled', { hostId, enabled }),

  connectEnabledHosts: () =>
    callNative<Record<string, ConnectionStatus>>('mobile_connect_enabled_hosts'),

  connect: (hostId?: string | null) =>
    callNative<ConnectionStatus>('mobile_connect', { hostId: hostId ?? null }),

  disconnect: (hostId?: string | null) =>
    callNative<ConnectionStatus>('mobile_disconnect', hostId ? { hostId } : undefined),

  getConnectionStatus: (hostId?: string | null) =>
    callNative<ConnectionStatus>(
      'mobile_get_connection_status',
      hostId ? { hostId } : undefined,
    ),

  getAllConnectionStatuses: () =>
    callNative<Record<string, ConnectionStatus>>('mobile_get_all_connection_statuses'),

  getSessionConnectionState: (sessionId: string, hostId?: string | null) =>
    callNative<ConnectionState>('mobile_get_session_connection_state', {
      sessionId,
      hostId: hostId ?? null,
    }),

  notifyForeground: () => callNative<ConnectionStatus>('mobile_notify_foreground'),

  sendRpc: (request: RpcRequest, hostId?: string | null) =>
    callNative<RpcResponse>('mobile_send_rpc', hostId ? { request, hostId } : { request }),

  getSyncCursors: (hostId?: string | null) =>
    callNative<HostSyncCursors>('mobile_get_sync_cursors', { hostId: hostId ?? null }),

  getOverview: (hostId?: string | null, preferCache = false) =>
    callNative<OverviewFetchResult>('mobile_get_overview', {
      hostId: hostId ?? null,
      preferCache,
    }),

  getCachedOverview: (hostId?: string | null) =>
    callNative<OfflineOverviewCache | null>('mobile_get_cached_overview', {
      hostId: hostId ?? null,
    }),

  setNotificationContext: (context: LocalNotificationContext) =>
    callNative<void>('mobile_set_notification_context', { context }),

  dispatchLocalNotification: (
    title: string,
    body: string,
    kind?: string | null,
    sessionId?: string | null,
    sessionKind?: NotificationSessionKind | null,
    hostId?: string | null,
  ) =>
    callNative<boolean>('mobile_dispatch_local_notification', {
      title,
      body,
      kind: kind ?? null,
      sessionId: sessionId ?? null,
      sessionKind: sessionKind ?? null,
      ...(hostId ? { hostId } : {}),
    }),

  nativeCapabilities: () => callNative<NativeCapabilities>('mobile_native_capabilities'),

  discoverLanHosts: (timeoutMs?: number) =>
    callNative<DiscoveredLanHost[]>(
      'mobile_discover_lan_hosts',
      timeoutMs != null ? { timeoutMs } : undefined,
    ),

  applyDiscoveredHostRoute: (hostId: string, wsUrl: string) =>
    callNative<HostProfileSummary>('mobile_apply_discovered_host_route', {
      hostId,
      wsUrl,
    }),

  exportProfileBackup: (passphrase: string, preferences?: BackupPreferences) =>
    callNative<ProfileBackupExportResult>('mobile_export_profile_backup', {
      passphrase,
      ...(preferences ? { preferences } : {}),
    }),

  importProfileBackup: (payload: string, passphrase: string) =>
    callNative<ProfileBackupImportResult>('mobile_import_profile_backup', {
      payload,
      passphrase,
    }),

  getStorageStatus: () => callNative<MobileStorageStatus>('mobile_storage_status'),
};

// --- Typed RPC convenience helpers ---

type RpcPayloadOf<K extends RpcResponse['kind']> = Extract<RpcResponse, { kind: K }>['payload'];

function expectKind<K extends RpcResponse['kind']>(
  response: RpcResponse,
  expected: K,
): RpcPayloadOf<K> {
  if (response.kind !== expected) {
    throw {
      code: 'internal_error',
      message: `Unexpected RPC response kind '${response.kind}', expected '${expected}'`,
      retryable: false,
    } satisfies CommandError;
  }
  return response.payload as RpcPayloadOf<K>;
}

export const remoteRpc = {
  hostStatus: async (hostId?: string | null): Promise<HostStatusPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'host_status' }, hostId), 'host_status'),

  workbenchSnapshot: async (hostId?: string | null): Promise<WorkbenchSnapshotPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'workbench_snapshot' }, hostId),
      'workbench_snapshot',
    ),

  workbenchSummary: async (hostId?: string | null): Promise<WorkbenchSummaryPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'workbench_summary' }, hostId),
      'workbench_summary',
    ),

  setFocusSession: async (
    sessionId: string | null,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'set_focus_session', params: { session_id: sessionId } },
        hostId,
      ),
      'action_ack',
    ),

  attentionList: async (
    hostId?: string | null,
  ): Promise<{ items: AttentionItem[]; secret_notices: SecretApprovalReadonlyNotice[] }> =>
    expectKind(await mobileApi.sendRpc({ method: 'attention_list' }, hostId), 'attention_list'),

  acpGetSnapshot: async (sessionId: string, hostId?: string | null): Promise<AcpSessionSnapshot> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_get_snapshot', params: { session_id: sessionId } }, hostId),
      'acp_snapshot',
    ).session,

  acpGetSnapshotWindowed: async (
    sessionId: string,
    options?: { tailLimit?: number | null; beforeSeq?: number | null; hostId?: string | null },
  ): Promise<{
    session: AcpSessionSnapshot;
    has_more_history?: boolean;
    oldest_seq?: number | null;
    total_items?: number | null;
  }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_get_snapshot',
          params: {
            session_id: sessionId,
            tail_limit: options?.tailLimit ?? null,
            before_seq: options?.beforeSeq ?? null,
          },
        },
        options?.hostId,
      ),
      'acp_snapshot',
    ),

  acpGetMedia: async (
    sessionId: string,
    mediaId: string,
    hostId?: string | null,
  ): Promise<{ mime_type: string; data_base64: string }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_get_media',
          params: { session_id: sessionId, media_id: mediaId },
        },
        hostId,
      ),
      'acp_media',
    ),

  acpListFiles: async (
    sessionId: string,
    query?: string | null,
    limit?: number | null,
    hostId?: string | null,
  ): Promise<AcpFileList> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_list_files',
          params: {
            session_id: sessionId,
            query: query ?? null,
            limit: limit ?? null,
          },
        },
        hostId,
      ),
      'acp_files',
    ).files,

  acpSubagentHistory: async (
    sessionId: string,
    childSessionId: string,
    options?: { offset?: number | null; limit?: number | null; hostId?: string | null },
    hostId?: string | null,
  ): Promise<AcpSubagentHistory> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_subagent_history',
          params: {
            session_id: sessionId,
            child_session_id: childSessionId,
            offset: options?.offset ?? null,
            limit: options?.limit ?? null,
          },
        },
        hostId ?? options?.hostId,
      ),
      'acp_subagent_history',
    ),

  acpSendPrompt: async (
    sessionId: string,
    text: string,
    attachments: RemoteAcpAttachment[] = [],
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_send_prompt',
        params: { session_id: sessionId, text, attachments },
      }, hostId),
      'action_ack',
    ),

  acpStopTurn: async (sessionId: string, hostId?: string | null): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_stop_turn', params: { session_id: sessionId } },
        hostId,
      ),
      'action_ack',
    ),

  acpForceStop: async (
    sessionId: string,
    turnId?: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_force_stop',
          params: { session_id: sessionId, ...(turnId ? { turn_id: turnId } : {}) },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpSetMode: async (
    sessionId: string,
    modeId: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_set_mode',
          params: { session_id: sessionId, mode_id: modeId },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpSetConfig: async (
    sessionId: string,
    configId: string,
    value: unknown,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_set_config',
          params: { session_id: sessionId, config_id: configId, value },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpCancelWorkItem: async (
    sessionId: string,
    kind: AcpCancelWorkItemKind,
    target: string,
    subagent?: string | null,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_cancel_work_item',
          params: {
            session_id: sessionId,
            kind,
            target,
            subagent: subagent ?? null,
          },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpKillTerminal: async (
    sessionId: string,
    terminalId: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_kill_terminal',
          params: { session_id: sessionId, terminal_id: terminalId },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpReconnect: async (
    sessionId: string,
    hostId?: string | null,
  ): Promise<AcpSessionSnapshot> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_reconnect', params: { session_id: sessionId } },
        hostId,
      ),
      'acp_snapshot',
    ).session,

  acpResumeSession: async (
    sessionId: string,
    hostId?: string | null,
  ): Promise<AcpSessionSnapshot> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_resume_session',
          params: { session_id: sessionId },
        },
        hostId,
      ),
      'acp_snapshot',
    ).session,

  acpClose: async (sessionId: string, hostId?: string | null): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_close', params: { session_id: sessionId } },
        hostId,
      ),
      'action_ack',
    ),

  acpForkSession: async (
    sessionId: string,
    options?: {
      sourceNativeId?: string | null;
      messageId?: string | null;
      initialPrompt?: RemoteAcpForkPrompt | null;
      hostId?: string | null;
    },
    hostId?: string | null,
  ): Promise<AcpSessionSnapshot> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_fork_session',
          params: {
            session_id: sessionId,
            source_native_id: options?.sourceNativeId ?? null,
            message_id: options?.messageId ?? null,
            initial_prompt: options?.initialPrompt
              ? {
                  text: options.initialPrompt.text,
                  attachments: options.initialPrompt.attachments ?? [],
                }
              : null,
          },
        },
        hostId ?? options?.hostId,
      ),
      'acp_snapshot',
    ).session,

  acpRespondPermission: async (
    sessionId: string,
    requestId: string,
    optionId: string | null,
    cancelled = false,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_permission',
        params: { session_id: sessionId, request_id: requestId, option_id: optionId, cancelled },
      }, hostId),
      'action_ack',
    ),

  acpRespondBatchPermission: async (
    sessionId: string,
    decisions: BatchPermissionDecision[],
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_batch_permission',
        params: { session_id: sessionId, decisions },
      }, hostId),
      'action_ack',
    ),

  acpRespondAccess: async (
    sessionId: string,
    requestId: string,
    decision: AccessDecision,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_respond_access',
          params: { session_id: sessionId, request_id: requestId, decision },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpRespondElicitation: async (
    sessionId: string,
    requestId: string,
    action: ElicitationAction,
    content?: Record<string, unknown> | null,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_respond_elicitation',
          params: { session_id: sessionId, request_id: requestId, action, content: content ?? null },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueAdd: async (
    sessionId: string,
    text: string,
    attachments: RemoteAcpAttachment[] = [],
    action?: TurnAction,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_add',
        params: { session_id: sessionId, text, attachments, ...(action && { action: { turn_id: action.turnId, interrupt: action.interrupt } }) },
      }, hostId),
      'action_ack',
    ),

  /** Send one chunk. The answer says where to continue, also after a repeated chunk or a gap. */
  acpAttachmentUpload: async (
    chunk: AttachmentUploadChunk,
    hostId?: string | null,
  ): Promise<AttachmentUploadPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_attachment_upload', params: chunk }, hostId),
      'acp_attachment_upload',
    ),

  /** Cancel an upload or remove a file that was not sent. Repeating it is harmless. */
  acpAttachmentDiscard: async (
    uploadId: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_attachment_discard', params: { upload_id: uploadId } },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueUpdate: async (
    sessionId: string,
    itemId: string,
    text: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_queue_update',
          params: { session_id: sessionId, item_id: itemId, text },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueRemove: async (
    sessionId: string,
    itemId: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_queue_remove',
          params: { session_id: sessionId, item_id: itemId },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueSetPaused: async (
    sessionId: string,
    paused: boolean,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_queue_set_paused',
          params: { session_id: sessionId, paused },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueSendNow: async (
    sessionId: string,
    itemId: string,
    action?: TurnAction,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_queue_send_now',
          params: {
            session_id: sessionId,
            item_id: itemId,
            ...(action && { action: { turn_id: action.turnId, interrupt: action.interrupt } }),
          },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpQueueReorder: async (
    sessionId: string,
    itemId: string,
    delta: number,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_queue_reorder',
          params: { session_id: sessionId, item_id: itemId, delta },
        },
        hostId,
      ),
      'action_ack',
    ),

  acpGetWorktreeDiff: async (sessionId: string, hostId?: string | null): Promise<AcpWorktreeChanges> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_get_worktree_diff', params: { session_id: sessionId } }, hostId),
      'acp_worktree_diff',
    ).diff,

  acpGetWorktreeFileDiff: async (sessionId: string, path: string, hostId?: string | null): Promise<AcpWorktreeFileDiff> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_get_worktree_file_diff',
        params: { session_id: sessionId, path },
      }, hostId),
      'acp_worktree_file_diff',
    ).diff,

  acpGetWorktreeFileDiffWithReview: async (
    sessionId: string,
    path: string,
    reviewScope?: 'turn' | 'all' | 'worktree' | null,
    hostId?: string | null,
  ): Promise<{ diff: AcpWorktreeFileDiff; review_diff?: AcpReviewFileDiff | null }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_get_worktree_file_diff',
          params: {
            session_id: sessionId,
            path,
            ...(reviewScope ? { review_scope: reviewScope } : {}),
          },
        },
        hostId,
      ),
      'acp_worktree_file_diff',
    ),

  acpReviewFileDiff: async (
    sessionId: string,
    scope: 'turn' | 'all' | 'worktree',
    path: string,
    hostId?: string | null,
  ): Promise<AcpReviewFileDiff> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_review_file_diff',
        params: { session_id: sessionId, scope, path },
      }, hostId),
      'acp_review_file_diff',
    ).diff,

  acpListCheckpoints: async (
    sessionId: string,
    hostId?: string | null,
  ): Promise<AcpCheckpointList> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_list_checkpoints', params: { session_id: sessionId } },
        hostId,
      ),
      'acp_checkpoints',
    ).checkpoints,

  acpPreviewRewind: async (
    sessionId: string,
    target: RewindTarget,
    hostId?: string | null,
  ): Promise<AcpRevertPreview | AcpReviewFileDiff> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_preview_rewind',
          params: { session_id: sessionId, target },
        },
        hostId,
      ),
      'acp_rewind_preview',
    ).preview,

  acpRewindCheckpoint: async (
    sessionId: string,
    target: RewindTarget,
    confirmed: boolean,
    hostId?: string | null,
  ): Promise<AcpRevertOutcomePayload | AcpHunkRevertOutcomePayload> => {
    const res = await mobileApi.sendRpc(
      {
        method: 'acp_rewind_checkpoint',
        params: { session_id: sessionId, target, confirmed },
      },
      hostId,
    );
    if (res.kind === 'acp_revert_result') return res.payload;
    if (res.kind === 'acp_hunk_revert_result') return res.payload;
    throw {
      code: 'internal_error',
      message: `Unexpected rewind response kind '${res.kind}'`,
      retryable: false,
    } satisfies CommandError;
  },

  acpUndoRewind: async (
    sessionId: string,
    undoId: string,
    confirmed: boolean,
    hostId?: string | null,
  ): Promise<AcpUndoOutcomePayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_undo_rewind',
          params: { session_id: sessionId, undo_id: undoId, confirmed },
        },
        hostId,
      ),
      'acp_undo_result',
    ),

  acpAddPermissionRule: async (
    sessionId: string,
    requestId: string,
    hostId?: string | null,
  ) =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_add_permission_rule',
          params: { session_id: sessionId, request_id: requestId },
        },
        hostId,
      ),
      'acp_permission_rule',
    ).rule,

  acpSetAutoApprove: async (
    sessionId: string,
    enabled: boolean,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'acp_set_auto_approve',
          params: { session_id: sessionId, enabled },
        },
        hostId,
      ),
      'action_ack',
    ),

  ptyReplay: async (sessionId: string, afterOffset?: number | null, hostId?: string | null): Promise<PtyReplayPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_replay',
        params: { session_id: sessionId, after_offset: afterOffset ?? null },
      }, hostId),
      'pty_replay',
    ),

  ptyWriteInput: async (sessionId: string, dataBase64: string, hostId?: string | null): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_write_input',
        params: { session_id: sessionId, data_base64: dataBase64 },
      }, hostId),
      'action_ack',
    ),

  ptySetWidthMode: async (
    sessionId: string,
    takeControl: boolean,
    cols?: number | null,
    rows?: number | null,
    hostId?: string | null,
  ): Promise<PtyGridState> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'pty_set_width_mode',
          params: {
            session_id: sessionId,
            take_control: takeControl,
            cols: cols ?? null,
            rows: rows ?? null,
          },
        },
        hostId,
      ),
      'pty_grid',
    ),

  ptyResize: async (
    sessionId: string,
    cols: number,
    rows: number,
    hostId?: string | null,
  ): Promise<PtyGridState> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'pty_resize',
          params: { session_id: sessionId, cols, rows },
        },
        hostId,
      ),
      'pty_grid',
    ),

  ptyClose: async (sessionId: string, hostId?: string | null): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'pty_close', params: { session_id: sessionId } }, hostId),
      'action_ack',
    ),

  launchCatalog: async (hostId?: string | null): Promise<LaunchCatalogPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'launch_catalog' }, hostId), 'launch_catalog'),

  listDirectories: async (params?: {
    targetId?: string | null;
    path?: string | null;
    hostId?: string | null;
  }, hostId?: string | null): Promise<DirectoryListingPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'list_directories',
        params: {
          target_id: params?.targetId ?? null,
          path: params?.path ?? null,
        },
      }, hostId ?? params?.hostId),
      'directories',
    ),

  worktreeBasePreview: async (
    params: {
      directory: string;
      base?: WorktreeBase | null;
      taskText?: string | null;
      hostId?: string | null;
    },
    hostId?: string | null,
  ): Promise<WorktreeBasePreview> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'worktree_base_preview',
          params: {
            directory: params.directory,
            base: params.base ?? null,
            task_text: params.taskText ?? null,
          },
        },
        hostId ?? params.hostId,
      ),
      'worktree_base_preview',
    ).preview,

  launchSession: async (request: RemoteLaunchRequest, hostId?: string | null): Promise<LaunchResult> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'launch_session', params: { request } }, hostId),
      'launch_result',
    ).result,

  attachRemoteSession: async (targetId: string, remoteSessionId: string, hostId?: string | null): Promise<LaunchResult> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'attach_remote_session',
        params: { target_id: targetId, remote_session_id: remoteSessionId },
      }, hostId),
      'launch_result',
    ).result,

  overviewSnapshot: async (hostId?: string | null): Promise<OverviewSnapshotPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'overview_snapshot' }, hostId),
      'overview_snapshot',
    ),

  overviewRefreshQuota: async (
    toolId?: string | null,
    hostId?: string | null,
  ): Promise<{ items: QuotaOverviewItem[]; synced_at: number }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'overview_refresh_quota',
          params: { tool_id: toolId ?? null },
        },
        hostId,
      ),
      'overview_quota',
    ),

  overviewHistoryList: async (
    params: {
      query?: string | null;
      toolId?: string | null;
      limit?: number | null;
      offset?: number | null;
      hostId?: string | null;
    },
    hostId?: string | null,
  ): Promise<{ items: HistorySession[]; total?: number | null; failures: OverviewFailure[] }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'overview_history_list',
          params: {
            query: params.query ?? null,
            tool_id: params.toolId ?? null,
            limit: params.limit ?? 50,
            offset: params.offset ?? 0,
          },
        },
        hostId ?? params.hostId,
      ),
      'overview_history_list',
    ),

  overviewHistoryDetail: async (
    sessionId: string,
    source?: string | null,
    hostId?: string | null,
  ): Promise<HistoryDetail> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'overview_history_detail',
          params: { session_id: sessionId, source: source ?? null },
        },
        hostId,
      ),
      'overview_history_detail',
    ).detail,

  overviewUsageReport: async (
    days?: number | null,
    hostId?: string | null,
  ): Promise<{ report: UsageReport; synced_at: number }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'overview_usage_report',
          params: { days: days ?? null },
        },
        hostId,
      ),
      'overview_usage_report',
    ),

  promptsList: async (params?: {
    query?: string | null;
    limit?: number | null;
    hostId?: string | null;
  }): Promise<{ items: RemotePromptSummary[]; total: number }> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'prompts_list',
          params: {
            query: params?.query ?? null,
            limit: params?.limit ?? null,
          },
        },
        params?.hostId,
      ),
      'prompts_list',
    ),

  promptsGet: async (id: string, hostId?: string | null): Promise<RemotePromptDocument> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'prompts_get', params: { id } }, hostId),
      'prompts_get',
    ),

  notifyChannelsStatus: async (hostId?: string | null): Promise<NotifyChannelsStatusPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'notify_channels_status' }, hostId),
      'notify_channels_status',
    ),

  notifyChannelTest: async (
    channelId: string,
    hostId?: string | null,
  ): Promise<NotifyChannelTestPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'notify_channel_test', params: { channel_id: channelId } },
        hostId,
      ),
      'notify_channel_test',
    ),

  // --- R2 Git Delivery ---
  gitDeliveryStatus: async (
    sessionId: string,
    hostId?: string | null,
  ): Promise<GitDeliveryStatus> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'git_delivery_status', params: { session_id: sessionId } },
        hostId,
      ),
      'git_delivery_status',
    ).status,

  gitStage: async (
    sessionId: string,
    options?: { paths?: string[] | null; unstage?: boolean; expectedRevision?: string | null; hostId?: string | null },
  ): Promise<GitDeliveryStatus> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'git_stage',
          params: {
            session_id: sessionId,
            paths: options?.paths ?? null,
            unstage: Boolean(options?.unstage),
            expected_revision: options?.expectedRevision,
          },
        },
        options?.hostId,
      ),
      'git_delivery_status',
    ).status,

  gitCommit: async (
    sessionId: string,
    params: { title: string; body?: string | null; stageAll?: boolean; expectedRevision?: string | null; hostId?: string | null },
  ): Promise<GitCommitResult> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'git_commit',
          params: {
            session_id: sessionId,
            title: params.title,
            body: params.body ?? null,
            stage_all: Boolean(params.stageAll),
            expected_revision: params.expectedRevision,
          },
        },
        params.hostId,
      ),
      'git_commit_result',
    ).result,

  gitPush: async (
    sessionId: string,
    params?: { remote?: string | null; setUpstream?: boolean; hostId?: string | null },
  ): Promise<GitPushResult> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'git_push',
          params: {
            session_id: sessionId,
            remote: params?.remote ?? null,
            set_upstream: Boolean(params?.setUpstream),
          },
        },
        params?.hostId,
      ),
      'git_push_result',
    ).result,

  gitMergeWorktree: async (
    sessionId: string,
    params: {
      mode: GitMergeMode;
      targetBranch?: string | null;
      keepConflicts?: boolean;
      squashMessage?: string | null;
      hostId?: string | null;
    },
  ): Promise<GitMergeWorktreeResult> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'git_merge_worktree',
          params: {
            session_id: sessionId,
            mode: params.mode,
            target_branch: params.targetBranch ?? null,
            keep_conflicts: Boolean(params.keepConflicts),
            squash_message: params.squashMessage ?? null,
          },
        },
        params.hostId,
      ),
      'git_merge_worktree_result',
    ).result,

  gitCreatePr: async (
    sessionId: string,
    params: {
      title: string;
      body?: string | null;
      baseBranch?: string | null;
      draft?: boolean;
      hostId?: string | null;
    },
  ): Promise<GitCreatePrResult> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'git_create_pr',
          params: {
            session_id: sessionId,
            title: params.title,
            body: params.body ?? null,
            base_branch: params.baseBranch ?? null,
            draft: Boolean(params.draft),
          },
        },
        params.hostId,
      ),
      'git_create_pr_result',
    ).result,

  // --- R3 Workspace Read-Only Files ---
  workspaceListTree: async (
    sessionId: string,
    params?: {
      relativePath?: string | null;
      showHidden?: boolean;
      query?: string | null;
      limit?: number | null;
      hostId?: string | null;
    },
  ): Promise<WorkspaceTreeListing> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'workspace_list_tree',
          params: {
            session_id: sessionId,
            relative_path: params?.relativePath ?? null,
            show_hidden: Boolean(params?.showHidden),
            query: params?.query ?? null,
            limit: params?.limit ?? null,
          },
        },
        params?.hostId,
      ),
      'workspace_tree',
    ).tree,

  workspaceReadFile: async (
    sessionId: string,
    relativePath: string,
    params?: {
      startLine?: number | null;
      maxLines?: number | null;
      maxBytes?: number | null;
      hostId?: string | null;
    },
  ): Promise<WorkspaceFileContent> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'workspace_read_file',
          params: {
            session_id: sessionId,
            relative_path: relativePath,
            start_line: params?.startLine ?? null,
            max_lines: params?.maxLines ?? null,
            max_bytes: params?.maxBytes ?? null,
          },
        },
        params?.hostId,
      ),
      'workspace_file',
    ).file,

  // --- R6 Session Maintenance ---
  acpCompact: async (sessionId: string, hostId?: string | null): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_compact', params: { session_id: sessionId } },
        hostId,
      ),
      'action_ack',
    ),

  acpRenameSession: async (
    sessionId: string,
    title: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_rename_session', params: { session_id: sessionId, title } },
        hostId,
      ),
      'action_ack',
    ),

  acpSetArchived: async (
    sessionId: string,
    archived: boolean,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_set_archived', params: { session_id: sessionId, archived } },
        hostId,
      ),
      'action_ack',
    ),

  acpHistoryList: async (
    sessionId: string,
    cursor?: string | null,
    hostId?: string | null,
  ): Promise<AcpHistoryListPage> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_history_list', params: { session_id: sessionId, cursor: cursor ?? null } },
        hostId,
      ),
      'acp_history_list',
    ).page,

  acpHistoryDelete: async (
    sessionId: string,
    nativeId: string,
    hostId?: string | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_history_delete', params: { session_id: sessionId, native_id: nativeId } },
        hostId,
      ),
      'action_ack',
    ),

  // --- R9 Self-Hosted Web Push (VAPID) ---
  webPushStatus: async (hostId?: string | null): Promise<WebPushStatusPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'web_push_status' }, hostId),
      'web_push_status',
    ),

  webPushSubscribe: async (
    params: { endpoint: string; p256dh: string; auth: string; label?: string | null },
    hostId?: string | null,
  ): Promise<WebPushStatusPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        {
          method: 'web_push_subscribe',
          params: {
            endpoint: params.endpoint,
            p256dh: params.p256dh,
            auth: params.auth,
            label: params.label ?? null,
          },
        },
        hostId,
      ),
      'web_push_status',
    ),

  webPushUnsubscribe: async (
    endpoint?: string | null,
    hostId?: string | null,
  ): Promise<WebPushStatusPayload> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'web_push_unsubscribe', params: { endpoint: endpoint ?? null } },
        hostId,
      ),
      'web_push_status',
    ),

  /** Needs the `push_preferences` host feature and a subscription. What comes back is what applies. */
  webPushSetPreferences: async (
    preferences: WebPushPreferences,
    hostId?: string | null,
  ): Promise<WebPushPreferences> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'web_push_set_preferences', params: { preferences } },
        hostId,
      ),
      'web_push_preferences',
    ),

  // --- R14 Shared-Service Permission Profile ---
  acpSetPermissionProfile: async (
    sessionId: string,
    profile: AcpPermissionProfile,
    hostId?: string | null,
  ): Promise<{ session_id: string; profile: AcpPermissionProfile; locked: boolean }> =>
    expectKind(
      await mobileApi.sendRpc(
        { method: 'acp_set_permission_profile', params: { session_id: sessionId, profile } },
        hostId,
      ),
      'acp_permission_profile',
    ),
};
