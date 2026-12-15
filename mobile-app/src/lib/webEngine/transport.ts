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
  private closed = false;

  constructor(
    kind: TransportKind,
    endpointUrl: string,
    sendImpl: (payload: Uint8Array) => void,
    closeImpl: () => void,
    hasPendingInboundImpl: () => boolean = () => false,
  ) {
    this.kind = kind;
    this.endpointUrl = endpointUrl;
    this.sendImpl = sendImpl;
    this.closeImpl = closeImpl;
    this.hasPendingInboundImpl = hasPendingInboundImpl;
  }

  pushInbound(frame: TransportFrame): void {
    if (this.closed) return;
    if (frame.type === 'closed' || frame.type === 'host_offline') {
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
  | { ok: true; transport: WebLogicalTransport }
  | { ok: false; kind: 'skipped' | 'host_offline' | 'failed'; reason: string };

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

  return { ok: true, transport };
}

async function openRelayWs(
  url: string,
  roomId: string,
  roomToken: Uint8Array,
  connectTimeoutMs: number,
  heartbeatIntervalMs: number,
  wsFactory: WebSocketFactory,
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
  );
  const registerBytes = encodeRelayFrame({ type: 'register', data: register });

  let phase: 'registering' | 'live' | 'done' = 'registering';
  let assignedConnId = '';
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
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

    switch (frame.type) {
      case 'forward':
        transport.pushInbound({ type: 'payload', bytes: frame.payload });
        break;
      case 'host_offline':
        phase = 'done';
        stopHeartbeat();
        try {
          ws.close();
        } catch {
          // ignore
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
        phase = 'done';
        stopHeartbeat();
        try {
          ws.close();
        } catch {
          // ignore
        }
        if (frame.code === 'host_offline') {
          transport.pushInbound({ type: 'host_offline', reason: frame.message });
        } else {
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

    const failRegistration = (kind: 'host_offline' | 'failed', reason: string) => {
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
            if (!registeredFrame.data.host_online) {
              failRegistration('host_offline', 'desktop host is not connected to the relay room');
              return;
            }
            assignedConnId = registeredFrame.data.conn_id;
            phase = 'live';
            if (heartbeatIntervalMs > 0) {
              heartbeatTimer = setInterval(() => {
                if (phase !== 'live') return;
                try {
                  ws.send(encodeRelayFrame({ type: 'ping', timestamp: unixNowSecs() }));
                } catch {
                  // socket close handler will emit closed
                }
              }, heartbeatIntervalMs);
            }
            settleReg({ ok: true, transport });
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
    );
  }

  return openDirectWs(candidate.kind, candidate.url, config.directConnectTimeoutMs, wsFactory);
}

async function recvHandshakeMessage(
  transport: WebLogicalTransport,
  timeoutMs: number,
): Promise<{ ok: true; msg: HandshakeMessage } | { ok: false; kind: 'host_offline' | 'failed'; reason: string }> {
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
 * (`cliora-pair://v1/...` or Web `#pair=...`) and verify the signed `PairResponse`.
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

  for (const candidate of runnableRoutes) {

    const opened = await openRoute(candidate, ticket.relay_room_id, relayToken, config);
    if (!opened.ok) {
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
      attempts.push({
        kind: candidate.kind,
        url: candidate.url,
        outcome: reply.kind,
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
  throw new WebTransportError('reconnecting', 'Unable to reach desktop host on any advertised route', {
    retryable: true,
    attempts,
  });
}

/**
 * Connect to a paired desktop host using browser-safe multi-path failover and complete
 * the mutual X25519 + Ed25519 authenticated E2EE handshake.
 */
export async function connectAndHandshake(
  host: StoredWebHostProfile,
  deviceIdentity: WebIdentityKeyPair,
  nowSecs = unixNowSecs(),
  config: WebTransportConfig = DEFAULT_WEB_TRANSPORT_CONFIG,
): Promise<EstablishedWebSession> {
  const hostPub = WebPublicIdentity.fromB64(host.hostPubkeyB64);
  if (hostPub.hostId() !== host.hostId) {
    throw new WebTransportError('unauthenticated', 'Stored host_id does not match host public key');
  }
  const relayToken = decodeHostRelayToken(host);

  const pageOrigin = config.pageOrigin !== undefined ? config.pageOrigin : detectBrowserPageOrigin();
  const planned = planBrowserRoutes(host.endpoints, pageOrigin);
  if (planned.length === 0) {
    throw new WebTransportError('reconnecting', 'Host profile has no configured endpoints', {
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

  for (const candidate of runnableRoutes) {

    const opened = await openRoute(candidate, host.relayRoomId, relayToken, config);
    if (!opened.ok) {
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
    const { handshake, clientHello } = WebClientHandshake.initiate(deviceIdentity, hostPub, nowSecs);
    try {
      transport.send(utf8ToBytes(JSON.stringify({ stage: 'client_hello', ...clientHello })));
    } catch {
      if (!transport.hasPendingOrQueuedInbound()) {
        transport.close();
        attempts.push({
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'failed',
          detail: 'failed to send client_hello',
        });
        continue;
      }
    }

    const reply = await recvHandshakeMessage(transport, config.handshakeTimeoutMs);
    if (!reply.ok) {
      transport.close();
      if (reply.kind === 'host_offline') confirmedHostOffline = reply.reason;
      attempts.push({
        kind: candidate.kind,
        url: candidate.url,
        outcome: reply.kind,
        detail: reply.reason,
      });
      continue;
    }

    const msg = reply.msg;
    if (msg.stage === 'server_hello') {
      let result;
      try {
        result = handshake.processServerHello(msg);
      } catch (err) {
        transport.close();
        throw new WebTransportError(
          'unauthenticated',
          err instanceof Error ? err.message : String(err),
          { attempts },
        );
      }
      try {
        transport.send(
          utf8ToBytes(JSON.stringify({ stage: 'client_finish', ...result.clientFinish })),
        );
      } catch {
        transport.close();
        attempts.push({
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'failed',
          detail: 'failed to send client_finish',
        });
        continue;
      }

      attempts.push({
        kind: candidate.kind,
        url: candidate.url,
        outcome: 'connected',
        detail: null,
      });
      return {
        transport,
        cipher: result.cipher,
        outcome: result.outcome,
        attempts,
      };
    }

    if (msg.stage === 'reject') {
      transport.close();
      if (msg.error.code === 'service_disabled') {
        confirmedHostOffline = msg.error.message;
        attempts.push({
          kind: candidate.kind,
          url: candidate.url,
          outcome: 'host_offline',
          detail: msg.error.message,
        });
        continue;
      }
      if (msg.error.code === 'device_revoked') {
        throw new WebTransportError('device_revoked', msg.error.message, {
          retryable: false,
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

    transport.close();
    throw new WebTransportError(
      'unauthenticated',
      `Unexpected handshake reply: ${msg.stage}`,
      { attempts },
    );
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
