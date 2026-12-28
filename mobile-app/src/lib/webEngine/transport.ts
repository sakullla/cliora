/**
 * Browser/Node binary WebSocket transport layer supporting:
 * - Direct E2EE WebSocket (`lan`, `tailscale`, `tunnel`)
 * - Self-hosted `cliora-mobile-relay` binary framing (`relay`)
 * - Multi-path route failover with HTTPS mixed-content safety
 * - Single-use authenticated pairing (`pairWithUri`) and mutual X25519+Ed25519 handshake (`connectAndHandshake`)
 */

import { x25519 } from '@noble/curves/ed25519.js';
import type {
  DevicePlatform,
  EndpointCandidate,
  RpcErrorPayload,
  TransportKind,
} from '../../../../src/types/mobileRemote.ts';
import type { RouteAttemptSummary } from '../../types/companion.ts';
import {
  MAX_FRAME_BYTES,
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
  WebSessionCipher,
} from './crypto.ts';
import {
  bytesToUtf8,
  decodeBase64,
  encodeBase64,
  randomBytes,
  unixNowSecs,
  utf8ToBytes,
} from './encoding.ts';
import {
  type HandshakeMessage,
  type HandshakeOutcome,
  WebClientHandshake,
} from './handshake.ts';
import {
  buildPairRequest,
  decodePairingTicket,
  verifyPairResponse,
} from './pairing.ts';
import {
  buildRelayRegister,
  decodeRelayFrame,
  encodeRelayFrame,
  isRelayProtocolError,
} from './relay.ts';
import {
  detectBrowserPageOrigin,
  makeSkippedAttempt,
  mergePairedEndpoints,
  type PageOriginContext,
  planBrowserRoutes,
} from './routing.ts';
import { decodeHostRelayToken, type StoredWebHostProfile } from './storage.ts';

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface WebTransportConfig {
  directConnectTimeoutMs: number;
  relayConnectTimeoutMs: number;
  handshakeTimeoutMs: number;
  relayHeartbeatIntervalMs: number;
  pageOrigin?: PageOriginContext | null;
  webSocketFactory?: WebSocketFactory;
}

export const DEFAULT_WEB_TRANSPORT_CONFIG: WebTransportConfig = {
  directConnectTimeoutMs: 3500,
  relayConnectTimeoutMs: 8000,
  handshakeTimeoutMs: 10000,
  relayHeartbeatIntervalMs: 20000,
};

/** Happy Eyeballs staggered head-start for the primary/sticky direct route before racing fallbacks (R5). */
export const HAPPY_EYEBALLS_HEAD_START_MS = 250;

/** Maximum consecutive unanswered relay pings before declaring the relay socket half-open/dead. */
const MAX_UNANSWERED_RELAY_PINGS = 2;

export type ConnectOutcome =
  | { kind: 'established'; session: EstablishedWebSession }
  | {
      kind: 'waiting_room';
      transport: WebLogicalTransport;
      reason: string;
      attempts: RouteAttemptSummary[];
    };

export type TransportFrame =
  | { type: 'payload'; bytes: Uint8Array }
  | { type: 'host_offline'; reason: string }
  | { type: 'host_online' }
  | { type: 'closed'; reason: string | null };

export class WebTransportError extends ProtocolEngineError {
  readonly attempts: RouteAttemptSummary[];
  readonly rpcError?: RpcErrorPayload;

  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; attempts?: RouteAttemptSummary[]; rpcError?: RpcErrorPayload } = {},
  ) {
    super(code, message, options.retryable ?? false);
    this.name = 'WebTransportError';
    this.attempts = options.attempts ?? [];
    this.rpcError = options.rpcError;
  }
}

export interface EstablishedWebSession {
  transport: WebLogicalTransport;
  cipher: WebSessionCipher;
  outcome: HandshakeOutcome;
  attempts: RouteAttemptSummary[];
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('WebSocket API is unavailable in this runtime');
  }
  return new globalThis.WebSocket(url) as unknown as WebSocketLike;
}

function tryExtractBinarySync(data: unknown): Uint8Array | 'blob' | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return 'blob';
  }
  // Text frame or unsupported type -> return null so caller enforces binary-only framing.
  return null;
}

/**
 * Serializes WebSocket `onmessage`, `onerror`, and `onclose` events in strict arrival order.
 *
 * - Synchronous binary payloads (`ArrayBuffer`, `Uint8Array`, typed arrays) execute immediately
 *   with zero microtask hop when no prior `Blob` conversion is pending.
 * - If a browser emits a `Blob`, subsequent frames, `onerror`, and `onclose` chain behind the
 *   `Blob.arrayBuffer()` promise so terminal frames (`HostShuttingDown`, `Reject`, `HostOffline`)
 *   are never preempted or dropped by an immediate socket close.
 */
function createOrderedSocketDispatcher() {
  let pendingAsync: Promise<void> | null = null;

  const runSyncOrQueue = (fn: () => void) => {
    if (pendingAsync === null) {
      fn();
      return;
    }
    const next = pendingAsync.then(() => {
      fn();
    });
    pendingAsync = next;
    void next.finally(() => {
      if (pendingAsync === next) {
        pendingAsync = null;
      }
    });
  };

  const dispatchMessage = (data: unknown, onDecoded: (bytes: Uint8Array | null) => void) => {
    const syncResult = tryExtractBinarySync(data);
    if (syncResult !== 'blob') {
      runSyncOrQueue(() => onDecoded(syncResult));
      return;
    }
    const blob = data as Blob;
    const prev = pendingAsync ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        const buf = await blob.arrayBuffer();
        onDecoded(new Uint8Array(buf));
      } catch {
        onDecoded(null);
      }
    });
    pendingAsync = next;
    void next.finally(() => {
      if (pendingAsync === next) {
        pendingAsync = null;
      }
    });
  };

  const hasPending = () => pendingAsync !== null;

  return { runSyncOrQueue, dispatchMessage, hasPending };
}

/** Async buffered binary frame channel abstracting Direct WS and Relay WS. */
export class WebLogicalTransport {
  readonly kind: TransportKind;
  readonly endpointUrl: string;

  private readonly queue: TransportFrame[] = [];
  private readonly waiters: Array<(frame: TransportFrame | null) => void> = [];
  private readonly sendImpl: (payload: Uint8Array) => void;
  private readonly closeImpl: () => void;
  private readonly hasPendingInboundImpl: () => boolean;
  private readonly keepOpenOnHostOffline: boolean;
  private closed = false;

  constructor(
    kind: TransportKind,
    endpointUrl: string,
    sendImpl: (payload: Uint8Array) => void,
    closeImpl: () => void,
    hasPendingInboundImpl: () => boolean = () => false,
    keepOpenOnHostOffline = false,
  ) {
    this.kind = kind;
    this.endpointUrl = endpointUrl;
    this.sendImpl = sendImpl;
    this.closeImpl = closeImpl;
    this.hasPendingInboundImpl = hasPendingInboundImpl;
    this.keepOpenOnHostOffline = keepOpenOnHostOffline;
  }

  isClosed(): boolean {
    return this.closed;
  }

  pushInbound(frame: TransportFrame): void {
    if (this.closed) return;
    if (frame.type === 'closed' || (frame.type === 'host_offline' && !this.keepOpenOnHostOffline)) {
      this.closed = true;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(frame);
    } else {
      this.queue.push(frame);
    }
    if (this.closed) {
      while (this.waiters.length > 0) {
        const next = this.waiters.shift();
        next?.(null);
      }
    }
  }

  send(payload: Uint8Array): void {
    if (this.closed) {
      throw new WebTransportError('host_offline', 'Transport is closed', { retryable: true });
    }
    this.sendImpl(payload);
  }

  tryRecv(): TransportFrame | null {
    return this.queue.shift() ?? null;
  }

  hasPendingOrQueuedInbound(): boolean {
    return this.queue.length > 0 || this.hasPendingInboundImpl();
  }

  recv(timeoutMs?: number): Promise<TransportFrame | null> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift() ?? null);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise<TransportFrame | null>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const wrapped = (frame: TransportFrame | null) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(frame);
      };
      this.waiters.push(wrapped);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          const idx = this.waiters.indexOf(wrapped);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve(null);
        }, timeoutMs);
      }
    });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.closeImpl();
      } catch {
        // Ignore close errors.
      }
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        waiter?.(null);
      }
    }
  }
}

type RouteOpenResult =
  | { ok: true; transport: WebLogicalTransport; hostOnline: boolean }
  | {
      ok: false;
      kind: 'skipped' | 'host_offline' | 'protocol_version_mismatch' | 'failed';
      reason: string;
    };

function openRawWebSocket(
  url: string,
  connectTimeoutMs: number,
  wsFactory: WebSocketFactory,
): Promise<{ ok: true; ws: WebSocketLike } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocketLike;
    try {
      ws = wsFactory(url);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      resolve({
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve({ ok: false, reason: `connect timeout after ${connectTimeoutMs}ms` });
    }, connectTimeoutMs);

    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.onopen = null;
      ws.onerror = null;
      ws.onclose = null;
      resolve({ ok: true, ws });
    };

    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve({ ok: false, reason: 'websocket connection error' });
    };

    ws.onclose = (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = ev?.reason ? `closed (${ev.code ?? 0}: ${ev.reason})` : `closed (${ev?.code ?? 0})`;
      resolve({ ok: false, reason: detail });
    };
  });
}

async function openDirectWs(
  kind: TransportKind,
  url: string,
  connectTimeoutMs: number,
  wsFactory: WebSocketFactory,
): Promise<RouteOpenResult> {
  const opened = await openRawWebSocket(url, connectTimeoutMs, wsFactory);
  if (!opened.ok) {
    return { ok: false, kind: 'failed', reason: opened.reason };
  }
  const { ws } = opened;
  let closed = false;
  const dispatcher = createOrderedSocketDispatcher();

  const transport = new WebLogicalTransport(
    kind,
    url,
    (payload) => {
      ws.send(payload);
    },
    () => {
      closed = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
    dispatcher.hasPending,
  );

  ws.onmessage = (ev) => {
    dispatcher.dispatchMessage(ev.data, (bytes) => {
      if (closed) return;
      if (!bytes) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        transport.pushInbound({
          type: 'closed',
          reason: 'unexpected text frame on binary E2EE transport',
        });
        return;
      }
      if (bytes.length > MAX_FRAME_BYTES) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        transport.pushInbound({
          type: 'closed',
          reason: 'incoming frame exceeds 8 MiB limit',
        });
        return;
      }
      transport.pushInbound({ type: 'payload', bytes });
    });
  };

  ws.onerror = () => {
    dispatcher.runSyncOrQueue(() => {
      if (closed) return;
      closed = true;
      transport.pushInbound({ type: 'closed', reason: 'websocket error' });
    });
  };

  ws.onclose = (ev) => {
    dispatcher.runSyncOrQueue(() => {
      if (closed) return;
      closed = true;
      transport.pushInbound({
        type: 'closed',
        reason: ev?.reason || null,
      });
    });
  };

  return { ok: true, transport, hostOnline: true };
}

async function openRelayWs(
  url: string,
  roomId: string,
  roomToken: Uint8Array,
  connectTimeoutMs: number,
  heartbeatIntervalMs: number,
  wsFactory: WebSocketFactory,
  keepWaiting = false,
): Promise<RouteOpenResult> {
  const opened = await openRawWebSocket(url, connectTimeoutMs, wsFactory);
  if (!opened.ok) {
    return { ok: false, kind: 'failed', reason: opened.reason };
  }
  const { ws } = opened;

  const nonceB64 = encodeBase64(randomBytes(16));
  const register = buildRelayRegister(
    roomToken,
    roomId,
    'client',
    null,
    unixNowSecs(),
    nonceB64,
    0,
  );
  const registerBytes = encodeRelayFrame({ type: 'register', data: register });

  let phase: 'registering' | 'live' | 'done' = 'registering';
  let assignedConnId = '';
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let unansweredRelayPings = 0;
  const dispatcher = createOrderedSocketDispatcher();
  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const transport = new WebLogicalTransport(
    'relay',
    url,
    (payload) => {
      const encoded = encodeRelayFrame({
        type: 'forward',
        conn_id: assignedConnId,
        payload,
      });
      ws.send(encoded);
    },
    () => {
      phase = 'done';
      stopHeartbeat();
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
    dispatcher.hasPending,
    keepWaiting,
  );

  const handleLiveRelayBytes = (bytes: Uint8Array) => {
    if (phase !== 'live') return;
    let frame;
    try {
      frame = decodeRelayFrame(bytes);
    } catch (err) {
      phase = 'done';
      stopHeartbeat();
      try {
        ws.close();
      } catch {
        // ignore
      }
      transport.pushInbound({
        type: 'closed',
        reason: `malformed relay frame: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    unansweredRelayPings = 0;

    switch (frame.type) {
      case 'forward':
        transport.pushInbound({ type: 'payload', bytes: frame.payload });
        break;
      case 'host_offline':
        if (!keepWaiting) {
          phase = 'done';
          stopHeartbeat();
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        transport.pushInbound({ type: 'host_offline', reason: frame.reason });
        break;
      case 'host_online':
        transport.pushInbound({ type: 'host_online' });
        break;
      case 'ping':
        try {
          ws.send(encodeRelayFrame({ type: 'pong', timestamp: frame.timestamp }));
        } catch {
          // ignore
        }
        break;
      case 'pong':
        break;
      case 'error':
        if (frame.code === 'host_offline') {
          if (!keepWaiting) {
            phase = 'done';
            stopHeartbeat();
            try {
              ws.close();
            } catch {
              // ignore
            }
          }
          transport.pushInbound({ type: 'host_offline', reason: frame.message });
        } else {
          phase = 'done';
          stopHeartbeat();
          try {
            ws.close();
          } catch {
            // ignore
          }
          transport.pushInbound({
            type: 'closed',
            reason: `relay error (${frame.code}): ${frame.message}`,
          });
        }
        break;
      default:
        break;
    }
  };

  return await new Promise<RouteOpenResult>((resolve) => {
    let regSettled = false;
    const regTimer = setTimeout(() => {
      if (regSettled) return;
      regSettled = true;
      phase = 'done';
      stopHeartbeat();
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve({ ok: false, kind: 'failed', reason: 'relay registration timed out' });
    }, connectTimeoutMs);

    const settleReg = (result: RouteOpenResult) => {
      if (regSettled) return;
      regSettled = true;
      clearTimeout(regTimer);
      resolve(result);
    };

    const failRegistration = (
      kind: 'host_offline' | 'protocol_version_mismatch' | 'failed',
      reason: string,
    ) => {
      phase = 'done';
      stopHeartbeat();
      try {
        ws.close();
      } catch {
        // ignore
      }
      settleReg({ ok: false, kind, reason });
    };

    // Single persistent handler wired once so frames arriving right after RelayRegistered
    // or right before socket close are processed strictly in arrival order with zero race.
    ws.onmessage = (ev) => {
      dispatcher.dispatchMessage(ev.data, (bytes) => {
        if (phase === 'done') return;

        if (phase === 'registering') {
          if (!bytes) {
            failRegistration('failed', 'relay returned non-binary registration response');
            return;
          }
          let registeredFrame;
          try {
            registeredFrame = decodeRelayFrame(bytes);
          } catch (err) {
            failRegistration('failed', err instanceof Error ? err.message : String(err));
            return;
          }

          if (registeredFrame.type === 'registered') {
            if (!registeredFrame.data.host_online && !keepWaiting) {
              failRegistration('host_offline', 'desktop host is not connected to the relay room');
              return;
            }
            assignedConnId = registeredFrame.data.conn_id;
            phase = 'live';
            unansweredRelayPings = 0;
            if (heartbeatIntervalMs > 0) {
              heartbeatTimer = setInterval(() => {
                if (phase !== 'live') return;
                if (unansweredRelayPings >= MAX_UNANSWERED_RELAY_PINGS) {
                  phase = 'done';
                  stopHeartbeat();
                  try {
                    ws.close(4000, 'relay heartbeat timeout');
                  } catch {
                    // ignore
                  }
                  transport.pushInbound({
                    type: 'closed',
                    reason: 'relay heartbeat timeout',
                  });
                  return;
                }
                unansweredRelayPings += 1;
                try {
                  ws.send(encodeRelayFrame({ type: 'ping', timestamp: unixNowSecs() }));
                } catch {
                  phase = 'done';
                  stopHeartbeat();
                  try {
                    ws.close();
                  } catch {
                    // ignore
                  }
                  transport.pushInbound({
                    type: 'closed',
                    reason: 'relay heartbeat send failed',
                  });
                }
              }, heartbeatIntervalMs);
            }
            settleReg({ ok: true, transport, hostOnline: registeredFrame.data.host_online });
            return;
          }

          if (registeredFrame.type === 'error' && registeredFrame.code === 'protocol_version_mismatch') {
            failRegistration('protocol_version_mismatch', registeredFrame.message);
            return;
          }
          if (registeredFrame.type === 'error' && registeredFrame.code === 'host_offline') {
            failRegistration('host_offline', registeredFrame.message);
            return;
          }
          if (registeredFrame.type === 'error') {
            failRegistration(
              'failed',
              `relay rejected client (${registeredFrame.code}): ${registeredFrame.message}`,
            );
            return;
          }
          failRegistration('failed', `unexpected first relay frame: ${registeredFrame.type}`);
          return;
        }

        // Live relay phase
        if (!bytes) {
          phase = 'done';
          stopHeartbeat();
          try {
            ws.close();
          } catch {
            // ignore
          }
          transport.pushInbound({
            type: 'closed',
            reason: 'unexpected text frame on relay transport',
          });
          return;
        }
        handleLiveRelayBytes(bytes);
      });
    };

    ws.onerror = () => {
      dispatcher.runSyncOrQueue(() => {
        if (phase === 'done') return;
        if (phase === 'registering') {
          failRegistration('failed', 'relay registration websocket error');
          return;
        }
        phase = 'done';
        stopHeartbeat();
        transport.pushInbound({ type: 'closed', reason: 'relay websocket error' });
      });
    };

    ws.onclose = (ev) => {
      dispatcher.runSyncOrQueue(() => {
        if (phase === 'done') return;
        if (phase === 'registering') {
          failRegistration('failed', 'relay closed connection before registration confirmation');
          return;
        }
        phase = 'done';
        stopHeartbeat();
        transport.pushInbound({ type: 'closed', reason: ev?.reason || null });
      });
    };

    try {
      ws.send(registerBytes);
    } catch (err) {
      failRegistration(
        'failed',
        `relay register send failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

async function openRoute(
  candidate: EndpointCandidate,
  relayRoomId: string | null | undefined,
  relayRoomToken: Uint8Array | null,
  config: WebTransportConfig,
  keepRelayWaiting = false,
): Promise<RouteOpenResult> {
  const wsFactory = config.webSocketFactory ?? defaultWebSocketFactory;
  if (candidate.kind === 'relay') {
    if (!relayRoomId || !relayRoomId.trim()) {
      return { ok: false, kind: 'skipped', reason: 'relay route skipped: missing relay_room_id' };
    }
    if (!relayRoomToken || relayRoomToken.length === 0) {
      return { ok: false, kind: 'skipped', reason: 'relay route skipped: missing relay room token' };
    }
    return openRelayWs(
      candidate.url,
      relayRoomId,
      relayRoomToken,
      config.relayConnectTimeoutMs,
      config.relayHeartbeatIntervalMs,
      wsFactory,
      keepRelayWaiting,
    );
  }

  return openDirectWs(candidate.kind, candidate.url, config.directConnectTimeoutMs, wsFactory);
}

async function recvHandshakeMessage(
  transport: WebLogicalTransport,
  timeoutMs: number,
): Promise<{ ok: true; msg: HandshakeMessage } | { ok: false; kind: 'host_offline' | 'failed' | 'relay_as_tunnel'; reason: string }> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, kind: 'failed', reason: 'handshake response timeout' };
    }
    const frame = await transport.recv(remaining);
    if (!frame) {
      return { ok: false, kind: 'failed', reason: 'handshake response timeout or closed' };
    }
    if (frame.type === 'host_online') {
      continue;
    }
    if (frame.type === 'host_offline') {
      return { ok: false, kind: 'host_offline', reason: frame.reason };
    }
    if (frame.type === 'closed') {
      return {
        ok: false,
        kind: 'failed',
        reason: frame.reason ?? 'transport closed during handshake',
      };
    }
    try {
      if (transport.kind === 'tunnel' && isRelayProtocolError(frame.bytes)) {
        return { ok: false, kind: 'relay_as_tunnel', reason: 'Tunnel endpoint expects relay registration' };
      }
      const msg = JSON.parse(bytesToUtf8(frame.bytes)) as HandshakeMessage;
      return { ok: true, msg };
    } catch (err) {
      return {
        ok: false,
        kind: 'failed',
        reason: `invalid handshake JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/**
 * Perform single-use authenticated pairing across browser-safe prioritized routes
 * (`cliora-pair://v2/...` or Web `#pair=...`) and verify the signed `PairResponse`.
 */
export async function pairWithUri(
  uri: string,
  deviceIdentity: WebIdentityKeyPair,
  deviceName: string,
  platform: DevicePlatform,
  nowSecs = unixNowSecs(),
  config: WebTransportConfig = DEFAULT_WEB_TRANSPORT_CONFIG,
): Promise<{
  profile: StoredWebHostProfile;
  transport: TransportKind;
  attempts: RouteAttemptSummary[];
}> {
  const ticket = decodePairingTicket(uri, nowSecs);
  const hostPub = WebPublicIdentity.fromB64(ticket.host_pubkey_b64);

  const deviceEphSecret = randomBytes(32);
  const deviceEphPub = x25519.getPublicKey(deviceEphSecret);
  const pairRequest = buildPairRequest(ticket, deviceIdentity, deviceEphPub, deviceName, platform);

  let relayToken: Uint8Array | null = null;
  if (ticket.relay_room_token_b64 && ticket.relay_room_token_b64.trim()) {
    try {
      relayToken = decodeBase64(ticket.relay_room_token_b64.trim());
    } catch (err) {
      throw new WebTransportError(
        'pairing_invalid',
        `Invalid relay token: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const pageOrigin = config.pageOrigin !== undefined ? config.pageOrigin : detectBrowserPageOrigin();
  const planned = planBrowserRoutes(ticket.endpoints, pageOrigin);
  if (planned.length === 0) {
    throw new WebTransportError('reconnecting', 'Pairing ticket contains no endpoint candidates', {
      retryable: true,
    });
  }

  const attempts: RouteAttemptSummary[] = [];
  const runnableRoutes = [];
  for (const route of planned) {
    if (route.skipReason) {
      attempts.push(makeSkippedAttempt(route.candidate, route.skipReason));
    } else {
      runnableRoutes.push(route.candidate);
    }
  }
  let confirmedHostOffline: string | null = null;
  let relayAsTunnel: string | null = null;

  for (const candidate of runnableRoutes) {

    const opened = await openRoute(candidate, ticket.relay_room_id, relayToken, config, false);
    if (!opened.ok) {
      if (opened.kind === 'protocol_version_mismatch') {
        throw new WebTransportError('protocol_version_mismatch', opened.reason, { attempts });
      }
      if (opened.kind === 'host_offline') confirmedHostOffline = opened.reason;
      attempts.push({
        kind: candidate.kind,
        url: candidate.url,
        outcome: opened.kind,
        detail: opened.reason,
      });
      continue;
    }

    const transport = opened.transport;
    try {
      const reqPayload = utf8ToBytes(JSON.stringify({ stage: 'pair_request', ...pairRequest }));
      transport.send(reqPayload);
    } catch {
      if (!transport.hasPendingOrQueuedInbound()) {
        transport.close();
        attempts.push({
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'failed',
          detail: 'failed to send pair_request',
        });
        continue;
      }
    }

    const reply = await recvHandshakeMessage(transport, config.handshakeTimeoutMs);
    if (!reply.ok) {
      transport.close();
      if (reply.kind === 'host_offline') confirmedHostOffline = reply.reason;
      if (reply.kind === 'relay_as_tunnel') relayAsTunnel = reply.reason;
      attempts.push({
        kind: candidate.kind,
        url: candidate.url,
        outcome: reply.kind === 'relay_as_tunnel' ? 'failed' : reply.kind,
        detail: reply.reason,
      });
      continue;
    }

    const msg = reply.msg;
    try {
      if (msg.stage === 'pair_response') {
        const devicePub = deviceIdentity.publicIdentity();
        verifyPairResponse(msg, hostPub, devicePub, ticket.ticket_id);

        const mergedEndpoints = mergePairedEndpoints(msg.endpoints, ticket.endpoints, candidate);
        const relayRoomId = msg.relay_room_id ?? ticket.relay_room_id ?? null;

        const profile: StoredWebHostProfile = {
          hostId: hostPub.hostId(),
          hostName: msg.host_name,
          hostPubkeyB64: hostPub.toB64(),
          hostFingerprint: hostPub.fingerprint(),
          permission: msg.permission,
          allowPersistentRules: false,
          endpoints: mergedEndpoints,
          relayRoomId,
          relayRoomTokenB64: ticket.relay_room_token_b64 ?? null,
          pairedAt: msg.paired_at,
          lastConnectedAt: nowSecs,
          lastTransport: candidate.kind,
        };
        attempts.push({
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'connected',
          detail: null,
        });
        return { profile, transport: candidate.kind, attempts };
      }

      if (msg.stage === 'reject') {
        if (msg.error.code === 'service_disabled') {
          attempts.push({
            kind: candidate.kind,
            url: candidate.url,
            outcome: 'host_offline',
            detail: msg.error.message,
          });
          throw new WebTransportError('host_offline', msg.error.message, {
            retryable: true,
            attempts,
            rpcError: msg.error,
          });
        }
        throw new WebTransportError(msg.error.code, msg.error.message, {
          retryable: Boolean(msg.error.retryable),
          attempts,
          rpcError: msg.error,
        });
      }

      throw new WebTransportError(
        'pairing_invalid',
        `Unexpected pairing stage response: ${msg.stage}`,
        { attempts },
      );
    } finally {
      transport.close();
    }
  }

  if (confirmedHostOffline) {
    throw new WebTransportError('host_offline', confirmedHostOffline, {
      retryable: true,
      attempts,
    });
  }
  if (relayAsTunnel) {
    throw new WebTransportError('relay_as_tunnel', relayAsTunnel, { attempts });
  }
  throw new WebTransportError('reconnecting', 'Unable to reach desktop host on any advertised route', {
    retryable: true,
    attempts,
  });
}

/**
 * Complete an E2EE mutual X25519 + Ed25519 handshake on an already-open `WebLogicalTransport`
 * (used by both Happy Eyeballs candidate racing and Relay waiting-room `host_online` resume).
 */
export async function handshakeExistingTransport(
  transport: WebLogicalTransport,
  deviceIdentity: WebIdentityKeyPair,
  hostPub: WebPublicIdentity,
  nowSecs: number,
  handshakeTimeoutMs: number,
): Promise<{ cipher: WebSessionCipher; outcome: HandshakeOutcome }> {
  const { handshake, clientHello } = WebClientHandshake.initiate(deviceIdentity, hostPub, nowSecs);
  try {
    transport.send(utf8ToBytes(JSON.stringify({ stage: 'client_hello', ...clientHello })));
  } catch {
    if (!transport.hasPendingOrQueuedInbound()) {
      throw new WebTransportError('reconnecting', 'failed to send client_hello', { retryable: true });
    }
  }

  const reply = await recvHandshakeMessage(transport, handshakeTimeoutMs);
  if (!reply.ok) {
    if (reply.kind === 'host_offline') {
      throw new WebTransportError('host_offline', reply.reason, { retryable: true });
    }
    throw new WebTransportError('reconnecting', reply.reason, { retryable: true });
  }

  const msg = reply.msg;
  if (msg.stage === 'server_hello') {
    let result;
    try {
      result = handshake.processServerHello(msg);
    } catch (err) {
      const code =
        err instanceof ProtocolEngineError ? err.code : 'unauthenticated';
      throw new WebTransportError(
        code,
        err instanceof Error ? err.message : String(err),
      );
    }
    try {
      transport.send(
        utf8ToBytes(JSON.stringify({ stage: 'client_finish', ...result.clientFinish })),
      );
    } catch {
      throw new WebTransportError('reconnecting', 'failed to send client_finish', { retryable: true });
    }
    return { cipher: result.cipher, outcome: result.outcome };
  }

  if (msg.stage === 'reject') {
    if (msg.error.code === 'service_disabled') {
      throw new WebTransportError('host_offline', msg.error.message, {
        retryable: true,
        rpcError: msg.error,
      });
    }
    throw new WebTransportError(msg.error.code, msg.error.message, {
      retryable: Boolean(msg.error.retryable),
      rpcError: msg.error,
    });
  }

  throw new WebTransportError('unauthenticated', `Unexpected handshake reply: ${msg.stage}`);
}

type CandidateRaceResult =
  | { kind: 'established'; session: EstablishedWebSession }
  | { kind: 'waiting_room'; transport: WebLogicalTransport; reason: string; attempt: RouteAttemptSummary }
  | { kind: 'host_offline'; reason: string; attempt: RouteAttemptSummary }
  | { kind: 'terminal'; error: WebTransportError }
  | { kind: 'failed'; attempt: RouteAttemptSummary };

async function attemptSingleCandidate(
  candidate: EndpointCandidate,
  host: StoredWebHostProfile,
  relayToken: Uint8Array | null,
  deviceIdentity: WebIdentityKeyPair,
  hostPub: WebPublicIdentity,
  nowSecs: number,
  config: WebTransportConfig,
  allowWaitingRoom: boolean,
): Promise<CandidateRaceResult> {
  const opened = await openRoute(
    candidate,
    host.relayRoomId,
    relayToken,
    config,
    allowWaitingRoom,
  );
  if (!opened.ok) {
    if (opened.kind === 'protocol_version_mismatch') {
      return {
        kind: 'terminal',
        error: new WebTransportError('protocol_version_mismatch', opened.reason),
      };
    }
    if (opened.kind === 'host_offline') {
      return {
        kind: 'host_offline',
        reason: opened.reason,
        attempt: {
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'host_offline',
          detail: opened.reason,
        },
      };
    }
    return {
      kind: 'failed',
      attempt: {
        kind: candidate.kind,
        url: candidate.url,
        outcome: opened.kind,
        detail: opened.reason,
      },
    };
  }

  const transport = opened.transport;
  if (!opened.hostOnline && candidate.kind === 'relay' && allowWaitingRoom) {
    const reason = 'desktop host is not connected to the relay room';
    return {
      kind: 'waiting_room',
      transport,
      reason,
      attempt: {
        kind: candidate.kind,
        url: candidate.url,
        outcome: 'host_offline',
        detail: reason,
      },
    };
  }

  try {
    const { cipher, outcome } = await handshakeExistingTransport(
      transport,
      deviceIdentity,
      hostPub,
      nowSecs,
      config.handshakeTimeoutMs,
    );
    return {
      kind: 'established',
      session: {
        transport,
        cipher,
        outcome,
        attempts: [{ kind: candidate.kind, url: candidate.url, outcome: 'connected', detail: null }],
      },
    };
  } catch (err) {
    const werr =
      err instanceof WebTransportError
        ? err
        : new WebTransportError('reconnecting', err instanceof Error ? err.message : String(err), {
            retryable: true,
          });
    if (werr.code === 'host_offline') {
      if (candidate.kind === 'relay' && allowWaitingRoom && !transport.isClosed()) {
        return {
          kind: 'waiting_room',
          transport,
          reason: werr.message,
          attempt: {
            kind: candidate.kind,
            url: candidate.url,
            outcome: 'host_offline',
            detail: werr.message,
          },
        };
      }
      transport.close();
      return {
        kind: 'host_offline',
        reason: werr.message,
        attempt: {
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'host_offline',
          detail: werr.message,
        },
      };
    }
    transport.close();
    if (
      werr.code === 'device_revoked' ||
      werr.code === 'protocol_version_mismatch' ||
      werr.code === 'unauthenticated' ||
      werr.rpcError
    ) {
      return { kind: 'terminal', error: werr };
    }
    return {
      kind: 'failed',
      attempt: {
        kind: candidate.kind,
        url: candidate.url,
        outcome: 'failed',
        detail: werr.message,
      },
    };
  }
}

const TRANSPORT_SORT_ORDER: Record<TransportKind, number> = {
  lan: 0,
  tailscale: 1,
  tunnel: 2,
  relay: 3,
};

/**
 * Connect to a paired desktop host using Happy Eyeballs parallel route racing with sticky route
 * head-start and optional Relay waiting room (R5).
 */
export async function connectAndHandshakeWithOptions(
  host: StoredWebHostProfile,
  deviceIdentity: WebIdentityKeyPair,
  nowSecs = unixNowSecs(),
  config: WebTransportConfig = DEFAULT_WEB_TRANSPORT_CONFIG,
  options: { stickyUrl?: string | null; allowWaitingRoom?: boolean } = {},
): Promise<ConnectOutcome> {
  const hostPub = WebPublicIdentity.fromB64(host.hostPubkeyB64);
  if (hostPub.hostId() !== host.hostId) {
    throw new WebTransportError('unauthenticated', 'Stored host_id does not match host public key');
  }
  const relayToken = decodeHostRelayToken(host);
  const allowWaitingRoom = Boolean(options.allowWaitingRoom);

  const pageOrigin = config.pageOrigin !== undefined ? config.pageOrigin : detectBrowserPageOrigin();
  const planned = planBrowserRoutes(host.endpoints, pageOrigin, options.stickyUrl ?? null);
  if (planned.length === 0) {
    throw new WebTransportError('reconnecting', 'Host profile has no configured endpoints', {
      retryable: true,
    });
  }

  const attempts: RouteAttemptSummary[] = [];
  const runnableRoutes: EndpointCandidate[] = [];
  for (const route of planned) {
    if (route.skipReason) {
      attempts.push(makeSkippedAttempt(route.candidate, route.skipReason));
    } else {
      runnableRoutes.push(route.candidate);
    }
  }

  if (runnableRoutes.length === 0) {
    throw new WebTransportError('reconnecting', 'Unable to reach desktop host on any configured route', {
      retryable: true,
      attempts,
    });
  }

  const [primary, ...rest] = runnableRoutes;
  let settled = false;
  let confirmedHostOffline: string | null = null;
  let waitingRoom: { transport: WebLogicalTransport; reason: string } | null = null;
  let terminalError: WebTransportError | null = null;
  let winnerSession: EstablishedWebSession | null = null;
  let staggerTimer: ReturnType<typeof setTimeout> | null = null;
  let restLaunched = false;

  const activePromises = new Set<Promise<void>>();
  let resolveRaceDone: (() => void) | null = null;
  const raceDonePromise = new Promise<void>((resolve) => {
    resolveRaceDone = resolve;
  });

  const finishRace = () => {
    if (settled) return;
    settled = true;
    if (staggerTimer !== null) {
      clearTimeout(staggerTimer);
      staggerTimer = null;
    }
    resolveRaceDone?.();
  };

  const launchCandidate = (candidate: EndpointCandidate) => {
    const p = attemptSingleCandidate(
      candidate,
      host,
      relayToken,
      deviceIdentity,
      hostPub,
      nowSecs,
      config,
      allowWaitingRoom,
    ).then((res) => {
      if (settled) {
        // Close any losing transport that finished after winner was chosen.
        if (res.kind === 'established') res.session.transport.close();
        else if (res.kind === 'waiting_room') res.transport.close();
        return;
      }

      if (res.kind === 'established') {
        if (waitingRoom) {
          waitingRoom.transport.close();
          waitingRoom = null;
        }
        const mergedAttempts = [...attempts, ...res.session.attempts].sort(
          (a, b) => (TRANSPORT_SORT_ORDER[a.kind] ?? 9) - (TRANSPORT_SORT_ORDER[b.kind] ?? 9),
        );
        winnerSession = { ...res.session, attempts: mergedAttempts };
        finishRace();
        return;
      }

      if (res.kind === 'terminal') {
        if (waitingRoom) {
          waitingRoom.transport.close();
          waitingRoom = null;
        }
        terminalError = new WebTransportError(res.error.code, res.error.message, {
          retryable: res.error.retryable,
          attempts,
          rpcError: res.error.rpcError,
        });
        finishRace();
        return;
      }

      if (res.kind === 'waiting_room') {
        attempts.push(res.attempt);
        confirmedHostOffline = res.reason;
        if (waitingRoom) waitingRoom.transport.close();
        waitingRoom = { transport: res.transport, reason: res.reason };
      } else if (res.kind === 'host_offline') {
        attempts.push(res.attempt);
        confirmedHostOffline = res.reason;
        launchRemaining();
      } else {
        attempts.push(res.attempt);
        launchRemaining();
      }
    }).finally(() => {
      activePromises.delete(p);
      if (!settled && restLaunched && activePromises.size === 0) {
        finishRace();
      }
    });
    activePromises.add(p);
  };

  const launchRemaining = () => {
    if (restLaunched || settled) return;
    restLaunched = true;
    if (staggerTimer !== null) {
      clearTimeout(staggerTimer);
      staggerTimer = null;
    }
    if (rest.length === 0) {
      if (activePromises.size === 0) finishRace();
      return;
    }
    for (const candidate of rest) {
      launchCandidate(candidate);
    }
  };

  if (rest.length === 0) {
    restLaunched = true;
  } else {
    staggerTimer = setTimeout(launchRemaining, HAPPY_EYEBALLS_HEAD_START_MS);
  }
  launchCandidate(primary);

  await raceDonePromise;

  if (winnerSession) {
    return { kind: 'established', session: winnerSession };
  }
  if (terminalError) {
    throw terminalError;
  }
  if (waitingRoom) {
    const wr = waitingRoom as { transport: WebLogicalTransport; reason: string };
    return {
      kind: 'waiting_room',
      transport: wr.transport,
      reason: wr.reason,
      attempts,
    };
  }
  if (confirmedHostOffline) {
    throw new WebTransportError('host_offline', confirmedHostOffline, {
      retryable: true,
      attempts,
    });
  }
  throw new WebTransportError('reconnecting', 'Unable to reach desktop host on any configured route', {
    retryable: true,
    attempts,
  });
}

/**
 * Connect to a paired desktop host using browser-safe Happy Eyeballs failover and complete
 * the mutual X25519 + Ed25519 authenticated E2EE handshake.
 */
export async function connectAndHandshake(
  host: StoredWebHostProfile,
  deviceIdentity: WebIdentityKeyPair,
  nowSecs = unixNowSecs(),
  config: WebTransportConfig = DEFAULT_WEB_TRANSPORT_CONFIG,
): Promise<EstablishedWebSession> {
  const outcome = await connectAndHandshakeWithOptions(host, deviceIdentity, nowSecs, config, {
    allowWaitingRoom: false,
  });
  if (outcome.kind === 'established') {
    return outcome.session;
  }
  outcome.transport.close();
  throw new WebTransportError('host_offline', outcome.reason, {
    retryable: true,
    attempts: outcome.attempts,
  });
}

/**
 * Non-disruptively probe direct LAN/Tailscale routes for background Relay -> LAN upgrade (R5).
 */
export async function probeDirectUpgrade(
  host: StoredWebHostProfile,
  deviceIdentity: WebIdentityKeyPair,
  nowSecs = unixNowSecs(),
  config: WebTransportConfig = DEFAULT_WEB_TRANSPORT_CONFIG,
): Promise<EstablishedWebSession | null> {
  const directEndpoints = host.endpoints.filter(
    (ep) => ep.kind === 'lan' || ep.kind === 'tailscale',
  );
  if (directEndpoints.length === 0) return null;
  try {
    return await connectAndHandshake(
      { ...host, endpoints: directEndpoints },
      deviceIdentity,
      nowSecs,
      config,
    );
  } catch {
    return null;
  }
}
