/**
 * Stateless E2EE relay binary framing and HMAC-SHA256 room-token authentication.
 *
 * Byte-for-byte compatible with `mobile-protocol/src/relay.rs`.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  MAX_FRAME_BYTES,
  MAX_RELAY_CONN_ID_LEN,
  PROTOCOL_NAME,
  ProtocolEngineError,
} from './crypto.ts';
import {
  bytesToUtf8,
  concatBytes,
  decodeU16BE,
  encodeBase64,
  encodeU16BE,
  encodeU64BE,
  pushLpStr,
  pushOptStr,
  utf8ToBytes,
} from './encoding.ts';

const TAG_REGISTER = 0x01;
const TAG_REGISTERED = 0x02;
const TAG_FORWARD = 0x03;
const TAG_HOST_ONLINE = 0x04;
const TAG_HOST_OFFLINE = 0x05;
const TAG_CLIENT_CONNECTED = 0x06;
const TAG_CLIENT_DISCONNECTED = 0x07;
const TAG_PING = 0x08;
const TAG_PONG = 0x09;
const TAG_ERROR = 0x0a;

export type RelayRole = 'host' | 'client';

export type RelayErrorCode =
  | 'protocol_version_mismatch'
  | 'auth_failed'
  | 'room_full'
  | 'host_already_connected'
  | 'host_replaced'
  | 'host_offline'
  | 'client_not_found'
  | 'frame_too_large'
  | 'rate_limited'
  | 'protocol_error'
  | 'timeout';

export interface RelayRegister {
  protocol: string;
  room_id: string;
  role: RelayRole;
  conn_id?: string | null;
  session_epoch: number;
  timestamp: number;
  nonce_b64: string;
  auth_mac_b64: string;
}

export interface RelayRegistered {
  room_id: string;
  role: RelayRole;
  conn_id: string;
  host_online: boolean;
}

export type RelayFrame =
  | { type: 'register'; data: RelayRegister }
  | { type: 'registered'; data: RelayRegistered }
  | { type: 'forward'; conn_id: string; payload: Uint8Array }
  | { type: 'host_online'; room_id: string }
  | { type: 'host_offline'; room_id: string; reason: string }
  | { type: 'client_connected'; room_id: string; conn_id: string }
  | { type: 'client_disconnected'; room_id: string; conn_id: string; reason: string }
  | { type: 'ping'; timestamp: number }
  | { type: 'pong'; timestamp: number }
  | { type: 'error'; code: RelayErrorCode; message: string };

function relayAuthTranscript(
  roomId: string,
  role: RelayRole,
  connId: string | null | undefined,
  sessionEpoch: number,
  timestamp: number,
  nonceB64: string,
): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpStr(parts, 'cliora-relay-auth-v2');
  pushLpStr(parts, PROTOCOL_NAME);
  pushLpStr(parts, roomId);
  pushLpStr(parts, role);
  pushOptStr(parts, connId ?? null);
  parts.push(encodeU64BE(sessionEpoch));
  parts.push(encodeU64BE(timestamp));
  pushLpStr(parts, nonceB64);
  return concatBytes(...parts);
}

/** Compute the HMAC-SHA256 authentication tag for a `RelayRegister` control frame (`cliora-remote-v2`). */
export function computeRelayRegisterMac(
  roomToken: Uint8Array,
  roomId: string,
  role: RelayRole,
  connId: string | null | undefined,
  timestamp: number,
  nonceB64: string,
  sessionEpoch = 0,
): string {
  if (roomToken.length === 0 || !roomId || !nonceB64) {
    throw new ProtocolEngineError('unauthenticated', 'Relay room authentication parameters missing');
  }
  if (connId && utf8ToBytes(connId).length > MAX_RELAY_CONN_ID_LEN) {
    throw new ProtocolEngineError('unauthenticated', 'Relay conn_id exceeds maximum length');
  }
  const transcript = relayAuthTranscript(roomId, role, connId, sessionEpoch, timestamp, nonceB64);
  return encodeBase64(hmac(sha256, roomToken, transcript));
}

/** Build a signed `RelayRegister` control frame authenticated by `roomToken` (`cliora-remote-v2`). */
export function buildRelayRegister(
  roomToken: Uint8Array,
  roomId: string,
  role: RelayRole,
  connId: string | null | undefined,
  timestamp: number,
  nonceB64: string,
  sessionEpoch = 0,
): RelayRegister {
  const authMacB64 = computeRelayRegisterMac(
    roomToken,
    roomId,
    role,
    connId,
    timestamp,
    nonceB64,
    sessionEpoch,
  );
  return {
    protocol: PROTOCOL_NAME,
    room_id: roomId,
    role,
    ...(connId ? { conn_id: connId } : {}),
    session_epoch: sessionEpoch,
    timestamp,
    nonce_b64: nonceB64,
    auth_mac_b64: authMacB64,
  };
}

function encodeJsonFrame(tag: number, value: unknown): Uint8Array {
  const jsonBytes = utf8ToBytes(JSON.stringify(value));
  const total = 1 + jsonBytes.length;
  if (total > MAX_FRAME_BYTES) {
    throw new ProtocolEngineError('invalid_request', `Relay frame too large (${total} > ${MAX_FRAME_BYTES})`);
  }
  const out = new Uint8Array(total);
  out[0] = tag;
  out.set(jsonBytes, 1);
  return out;
}

/** Encode a `RelayFrame` into its binary WebSocket payload. */
export function encodeRelayFrame(frame: RelayFrame): Uint8Array {
  switch (frame.type) {
    case 'register':
      return encodeJsonFrame(TAG_REGISTER, frame.data);
    case 'registered':
      return encodeJsonFrame(TAG_REGISTERED, frame.data);
    case 'forward': {
      const idBytes = utf8ToBytes(frame.conn_id);
      if (idBytes.length > MAX_RELAY_CONN_ID_LEN) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Relay conn_id too long (${idBytes.length} > ${MAX_RELAY_CONN_ID_LEN})`,
        );
      }
      const total = 1 + 2 + idBytes.length + frame.payload.length;
      if (total > MAX_FRAME_BYTES) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Relay forward frame too large (${total} > ${MAX_FRAME_BYTES})`,
        );
      }
      const out = new Uint8Array(total);
      out[0] = TAG_FORWARD;
      out.set(encodeU16BE(idBytes.length), 1);
      out.set(idBytes, 3);
      out.set(frame.payload, 3 + idBytes.length);
      return out;
    }
    case 'host_online':
      return encodeJsonFrame(TAG_HOST_ONLINE, { room_id: frame.room_id });
    case 'host_offline':
      return encodeJsonFrame(TAG_HOST_OFFLINE, { room_id: frame.room_id, reason: frame.reason });
    case 'client_connected':
      return encodeJsonFrame(TAG_CLIENT_CONNECTED, { room_id: frame.room_id, conn_id: frame.conn_id });
    case 'client_disconnected':
      return encodeJsonFrame(TAG_CLIENT_DISCONNECTED, {
        room_id: frame.room_id,
        conn_id: frame.conn_id,
        reason: frame.reason,
      });
    case 'ping':
      return encodeJsonFrame(TAG_PING, { timestamp: frame.timestamp });
    case 'pong':
      return encodeJsonFrame(TAG_PONG, { timestamp: frame.timestamp });
    case 'error':
      return encodeJsonFrame(TAG_ERROR, { code: frame.code, message: frame.message });
  }
}

/** TAG_ERROR is also a newline, so a plain JSON parser can mistake it for whitespace. */
export function isRelayProtocolError(bytes: Uint8Array): boolean {
  if (bytes[0] !== TAG_ERROR) return false;
  const frame = decodeRelayFrame(bytes);
  return frame.type === 'error' && frame.code === 'protocol_error';
}

/** Decode a binary WebSocket payload into a `RelayFrame`. */
export function decodeRelayFrame(bytes: Uint8Array): RelayFrame {
  if (bytes.length > MAX_FRAME_BYTES) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Relay frame exceeds maximum size (${bytes.length} > ${MAX_FRAME_BYTES})`,
    );
  }
  if (bytes.length === 0) {
    throw new ProtocolEngineError('invalid_request', 'Empty relay frame');
  }
  const tag = bytes[0];
  const rest = bytes.subarray(1);

  switch (tag) {
    case TAG_REGISTER:
      return { type: 'register', data: JSON.parse(bytesToUtf8(rest)) as RelayRegister };
    case TAG_REGISTERED:
      return { type: 'registered', data: JSON.parse(bytesToUtf8(rest)) as RelayRegistered };
    case TAG_FORWARD: {
      if (rest.length < 2) {
        throw new ProtocolEngineError('invalid_request', 'Truncated relay forward frame header');
      }
      const idLen = decodeU16BE(rest, 0);
      if (idLen > MAX_RELAY_CONN_ID_LEN) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Relay conn_id exceeds limit (${idLen} > ${MAX_RELAY_CONN_ID_LEN})`,
        );
      }
      const body = rest.subarray(2);
      if (body.length < idLen) {
        throw new ProtocolEngineError('invalid_request', 'Truncated relay forward conn_id');
      }
      const connId = bytesToUtf8(body.subarray(0, idLen));
      const payload = body.slice(idLen);
      return { type: 'forward', conn_id: connId, payload };
    }
    case TAG_HOST_ONLINE: {
      const sig = JSON.parse(bytesToUtf8(rest)) as { room_id: string };
      return { type: 'host_online', room_id: sig.room_id };
    }
    case TAG_HOST_OFFLINE: {
      const sig = JSON.parse(bytesToUtf8(rest)) as { room_id: string; reason?: string };
      return {
        type: 'host_offline',
        room_id: sig.room_id,
        reason: sig.reason || 'host_disconnected',
      };
    }
    case TAG_CLIENT_CONNECTED: {
      const sig = JSON.parse(bytesToUtf8(rest)) as { room_id: string; conn_id: string };
      return { type: 'client_connected', room_id: sig.room_id, conn_id: sig.conn_id };
    }
    case TAG_CLIENT_DISCONNECTED: {
      const sig = JSON.parse(bytesToUtf8(rest)) as {
        room_id: string;
        conn_id: string;
        reason?: string;
      };
      return {
        type: 'client_disconnected',
        room_id: sig.room_id,
        conn_id: sig.conn_id,
        reason: sig.reason || 'client_disconnected',
      };
    }
    case TAG_PING: {
      const hb = JSON.parse(bytesToUtf8(rest)) as { timestamp: number };
      return { type: 'ping', timestamp: hb.timestamp };
    }
    case TAG_PONG: {
      const hb = JSON.parse(bytesToUtf8(rest)) as { timestamp: number };
      return { type: 'pong', timestamp: hb.timestamp };
    }
    case TAG_ERROR: {
      const err = JSON.parse(bytesToUtf8(rest)) as { code: RelayErrorCode; message: string };
      return { type: 'error', code: err.code, message: err.message };
    }
    default:
      throw new ProtocolEngineError(
        'invalid_request',
        `Unknown relay frame tag 0x${tag.toString(16).padStart(2, '0')}`,
      );
  }
}
