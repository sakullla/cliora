import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AccessDecision,
  AcpCheckpointList,
  AcpHunkRevertOutcomePayload,
  AcpRevertOutcomePayload,
  AcpRevertPreview,
  AcpReviewFileDiff,
  AcpSessionSnapshot,
  AcpUndoOutcomePayload,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  ActionAckPayload,
  BatchPermissionDecision,
  CommandError,
  CompanionEvent,
  ConnectionState,
  ConnectionStatus,
  DeviceIdentitySummary,
  ElicitationAction,
  EndpointCandidate,
  HistoryDetail,
  HistorySession,
  HostListResponse,
  HostProfileSummary,
  HostStatusPayload,
  HostSyncCursors,
  LaunchCatalogPayload,
  LaunchResult,
  LocalNotificationPayload,
  LocalNotificationRoute,
  NativeCapabilities,
  NotificationSessionKind,
  OfflineOverviewCache,
  OverviewFailure,
  OverviewFetchResult,
  OverviewSnapshotPayload,
  PairingTicketPreview,
  PairOutcome,
  PtyGridState,
  PtyReplayPayload,
  QuotaOverviewItem,
  RemoteAcpAttachment,
  RemoteLaunchRequest,
  RewindTarget,
  RpcRequest,
  RpcResponse,
  UsageReport,
  WorkbenchSnapshotPayload,
} from '../types/companion';

export const COMPANION_EVENT_NAME = 'cliora-mobile:event';
export const CONNECTION_STATUS_EVENT_NAME = 'cliora-mobile:connection-status';
export const LOCAL_NOTIFICATION_EVENT_NAME = 'cliora-mobile:local-notification';
export const LOCAL_NOTIFICATION_ACTION_EVENT_NAME = 'cliora-mobile:local-notification-action';

export type { LocalNotificationPayload, LocalNotificationRoute, NotificationSessionKind };

export interface MobileCompanionBridge {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  subscribe?: (handler: (event: CompanionEvent) => void) => () => void;
  subscribeLocalNotifications?: (handler: (payload: LocalNotificationPayload) => void) => () => void;
  subscribeLocalNotificationActions?: (handler: (route: LocalNotificationRoute) => void) => () => void;
  scanQr?: () => Promise<string | null>;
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

function getInjectedBridge(): MobileCompanionBridge | null {
  if (typeof window === 'undefined') return null;
  return window.__CLIORA_MOBILE_BRIDGE__ ?? null;
}

function hasTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  return typeof window.__TAURI_INTERNALS__?.invoke === 'function';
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
  return browserPreviewFallback<T>(cmd, args);
}

/** Graceful browser-only preview fallback when opened outside Tauri without an injected bridge. */
async function browserPreviewFallback<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  switch (cmd) {
    case 'mobile_get_device_identity':
      return {
        deviceId: 'preview-device-001',
        devicePubkeyB64: 'PREVIEW_PUBKEY',
        fingerprint: 'PREV-IEW0-0001-DEMO',
        deviceName: 'Mobile Web Preview',
        platform: 'desktop',
      } as T;
    case 'mobile_list_hosts':
      return { activeHostId: null, hosts: [] } as T;
    case 'mobile_get_connection_status':
      return {
        hostId: null,
        hostName: null,
        state: 'host_offline',
        activeTransport: null,
        activeEndpoint: null,
        permission: null,
        allowPersistentRules: false,
        sessionBindingId: null,
        reason: 'no_paired_host',
        attemptCount: 0,
        lastConnectedAt: null,
        routeAttempts: [],
      } as T;
    case 'mobile_native_capabilities':
      return {
        platform: 'desktop',
        nativeNotifications: false,
        cameraQrScanner: false,
        photoPicker: true,
        voiceDictation: true,
      } as T;
    case 'mobile_update_device_name':
      return {
        deviceId: 'preview-device-001',
        devicePubkeyB64: 'PREVIEW_PUBKEY',
        fingerprint: 'PREV-IEW0-0001-DEMO',
        deviceName: String(args?.name ?? 'Mobile Web Preview'),
        platform: 'desktop',
      } as T;
    default:
      throw {
        code: 'host_offline',
        message: `Command '${cmd}' requires the Tauri Mobile runtime or a paired desktop host.`,
        retryable: false,
      } satisfies CommandError;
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
  return () => {};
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
  return () => {};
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
  return () => {};
}

export async function triggerNativeQrScan(): Promise<string | null> {
  const bridge = getInjectedBridge();
  if (bridge?.scanQr) {
    return bridge.scanQr();
  }
  return null;
}

// --- Tauri 2 Mobile IPC Commands (`mobile-app/src-tauri/src/commands.rs`) ---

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

  connect: (hostId?: string | null) =>
    callNative<ConnectionStatus>('mobile_connect', { hostId: hostId ?? null }),

  disconnect: () => callNative<ConnectionStatus>('mobile_disconnect'),

  getConnectionStatus: () => callNative<ConnectionStatus>('mobile_get_connection_status'),

  getSessionConnectionState: (sessionId: string, hostId?: string | null) =>
    callNative<ConnectionState>('mobile_get_session_connection_state', {
      sessionId,
      hostId: hostId ?? null,
    }),

  notifyForeground: () => callNative<ConnectionStatus>('mobile_notify_foreground'),

  sendRpc: (request: RpcRequest) => callNative<RpcResponse>('mobile_send_rpc', { request }),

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

  dispatchLocalNotification: (
    title: string,
    body: string,
    kind?: string | null,
    sessionId?: string | null,
    sessionKind?: NotificationSessionKind | null,
  ) =>
    callNative<boolean>('mobile_dispatch_local_notification', {
      title,
      body,
      kind: kind ?? null,
      sessionId: sessionId ?? null,
      sessionKind: sessionKind ?? null,
    }),

  nativeCapabilities: () => callNative<NativeCapabilities>('mobile_native_capabilities'),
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
  hostStatus: async (): Promise<HostStatusPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'host_status' }), 'host_status'),

  workbenchSnapshot: async (): Promise<WorkbenchSnapshotPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'workbench_snapshot' }), 'workbench_snapshot'),

  acpGetSnapshot: async (sessionId: string): Promise<AcpSessionSnapshot> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_get_snapshot', params: { session_id: sessionId } }),
      'acp_snapshot',
    ).session,

  acpSendPrompt: async (
    sessionId: string,
    text: string,
    attachments: RemoteAcpAttachment[] = [],
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_send_prompt',
        params: { session_id: sessionId, text, attachments },
      }),
      'action_ack',
    ),

  acpStopTurn: async (sessionId: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_stop_turn', params: { session_id: sessionId } }),
      'action_ack',
    ),

  acpRespondPermission: async (
    sessionId: string,
    requestId: string,
    optionId: string | null,
    cancelled = false,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_permission',
        params: { session_id: sessionId, request_id: requestId, option_id: optionId, cancelled },
      }),
      'action_ack',
    ),

  acpRespondBatchPermission: async (
    sessionId: string,
    decisions: BatchPermissionDecision[],
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_batch_permission',
        params: { session_id: sessionId, decisions },
      }),
      'action_ack',
    ),

  acpRespondAccess: async (
    sessionId: string,
    requestId: string,
    decision: AccessDecision,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_access',
        params: { session_id: sessionId, request_id: requestId, decision },
      }),
      'action_ack',
    ),

  acpRespondElicitation: async (
    sessionId: string,
    requestId: string,
    action: ElicitationAction,
    content?: Record<string, unknown> | null,
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_respond_elicitation',
        params: { session_id: sessionId, request_id: requestId, action, content: content ?? null },
      }),
      'action_ack',
    ),

  acpQueueAdd: async (
    sessionId: string,
    text: string,
    attachments: RemoteAcpAttachment[] = [],
  ): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_add',
        params: { session_id: sessionId, text, attachments },
      }),
      'action_ack',
    ),

  acpQueueUpdate: async (sessionId: string, itemId: string, text: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_update',
        params: { session_id: sessionId, item_id: itemId, text },
      }),
      'action_ack',
    ),

  acpQueueRemove: async (sessionId: string, itemId: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_remove',
        params: { session_id: sessionId, item_id: itemId },
      }),
      'action_ack',
    ),

  acpQueueSetPaused: async (sessionId: string, paused: boolean): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_set_paused',
        params: { session_id: sessionId, paused },
      }),
      'action_ack',
    ),

  acpQueueSendNow: async (sessionId: string, itemId: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_queue_send_now',
        params: { session_id: sessionId, item_id: itemId },
      }),
      'action_ack',
    ),

  acpGetWorktreeDiff: async (sessionId: string): Promise<AcpWorktreeChanges> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_get_worktree_diff', params: { session_id: sessionId } }),
      'acp_worktree_diff',
    ).diff,

  acpGetWorktreeFileDiff: async (sessionId: string, path: string): Promise<AcpWorktreeFileDiff> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_get_worktree_file_diff',
        params: { session_id: sessionId, path },
      }),
      'acp_worktree_file_diff',
    ).diff,

  acpReviewFileDiff: async (
    sessionId: string,
    scope: 'turn' | 'all',
    path: string,
  ): Promise<AcpReviewFileDiff> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_review_file_diff',
        params: { session_id: sessionId, scope, path },
      }),
      'acp_review_file_diff',
    ).diff,

  acpListCheckpoints: async (sessionId: string): Promise<AcpCheckpointList> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'acp_list_checkpoints', params: { session_id: sessionId } }),
      'acp_checkpoints',
    ).checkpoints,

  acpPreviewRewind: async (
    sessionId: string,
    target: RewindTarget,
  ): Promise<AcpRevertPreview | AcpReviewFileDiff> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_preview_rewind',
        params: { session_id: sessionId, target },
      }),
      'acp_rewind_preview',
    ).preview,

  acpRewindCheckpoint: async (
    sessionId: string,
    target: RewindTarget,
    confirmed: boolean,
  ): Promise<AcpRevertOutcomePayload | AcpHunkRevertOutcomePayload> => {
    const res = await mobileApi.sendRpc({
      method: 'acp_rewind_checkpoint',
      params: { session_id: sessionId, target, confirmed },
    });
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
  ): Promise<AcpUndoOutcomePayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_undo_rewind',
        params: { session_id: sessionId, undo_id: undoId, confirmed },
      }),
      'acp_undo_result',
    ),

  acpAddPermissionRule: async (sessionId: string, requestId: string) =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_add_permission_rule',
        params: { session_id: sessionId, request_id: requestId },
      }),
      'acp_permission_rule',
    ).rule,

  acpSetAutoApprove: async (sessionId: string, enabled: boolean): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'acp_set_auto_approve',
        params: { session_id: sessionId, enabled },
      }),
      'action_ack',
    ),

  ptyReplay: async (sessionId: string, afterOffset?: number | null): Promise<PtyReplayPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_replay',
        params: { session_id: sessionId, after_offset: afterOffset ?? null },
      }),
      'pty_replay',
    ),

  ptyWriteInput: async (sessionId: string, dataBase64: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_write_input',
        params: { session_id: sessionId, data_base64: dataBase64 },
      }),
      'action_ack',
    ),

  ptySetWidthMode: async (
    sessionId: string,
    takeControl: boolean,
    cols?: number | null,
    rows?: number | null,
  ): Promise<PtyGridState> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_set_width_mode',
        params: {
          session_id: sessionId,
          take_control: takeControl,
          cols: cols ?? null,
          rows: rows ?? null,
        },
      }),
      'pty_grid',
    ),

  ptyResize: async (sessionId: string, cols: number, rows: number): Promise<PtyGridState> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'pty_resize',
        params: { session_id: sessionId, cols, rows },
      }),
      'pty_grid',
    ),

  ptyClose: async (sessionId: string): Promise<ActionAckPayload> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'pty_close', params: { session_id: sessionId } }),
      'action_ack',
    ),

  launchCatalog: async (): Promise<LaunchCatalogPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'launch_catalog' }), 'launch_catalog'),

  launchSession: async (request: RemoteLaunchRequest): Promise<LaunchResult> =>
    expectKind(
      await mobileApi.sendRpc({ method: 'launch_session', params: { request } }),
      'launch_result',
    ).result,

  attachRemoteSession: async (targetId: string, remoteSessionId: string): Promise<LaunchResult> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'attach_remote_session',
        params: { target_id: targetId, remote_session_id: remoteSessionId },
      }),
      'launch_result',
    ).result,

  overviewSnapshot: async (): Promise<OverviewSnapshotPayload> =>
    expectKind(await mobileApi.sendRpc({ method: 'overview_snapshot' }), 'overview_snapshot'),

  overviewRefreshQuota: async (
    toolId?: string | null,
  ): Promise<{ items: QuotaOverviewItem[]; synced_at: number }> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'overview_refresh_quota',
        params: { tool_id: toolId ?? null },
      }),
      'overview_quota',
    ),

  overviewHistoryList: async (params: {
    query?: string | null;
    toolId?: string | null;
    limit?: number | null;
    offset?: number | null;
  }): Promise<{ items: HistorySession[]; total?: number | null; failures: OverviewFailure[] }> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'overview_history_list',
        params: {
          query: params.query ?? null,
          tool_id: params.toolId ?? null,
          limit: params.limit ?? 50,
          offset: params.offset ?? 0,
        },
      }),
      'overview_history_list',
    ),

  overviewHistoryDetail: async (
    sessionId: string,
    source?: string | null,
  ): Promise<HistoryDetail> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'overview_history_detail',
        params: { session_id: sessionId, source: source ?? null },
      }),
      'overview_history_detail',
    ).detail,

  overviewUsageReport: async (
    days?: number | null,
  ): Promise<{ report: UsageReport; synced_at: number }> =>
    expectKind(
      await mobileApi.sendRpc({
        method: 'overview_usage_report',
        params: { days: days ?? null },
      }),
      'overview_usage_report',
    ),
};
