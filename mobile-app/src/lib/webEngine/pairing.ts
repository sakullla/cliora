/**
 * Single-use pairing ticket parsing (`cliora-pair://v1/...` & Web `#pair=...`),
 * URL hash extraction/cleanup, PairRequest signing, PairResponse verification,
 * and 8-char short-code redemption.
 *
 * Byte-for-byte compatible with `mobile-protocol/src/pairing.rs`.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type {
  DevicePermission,
  DevicePlatform,
  EndpointCandidate,
} from '../../../../src/types/mobileRemote.ts';
import type { PairingTicketPreview } from '../../types/companion.ts';
import {
  PAIRING_URI_PREFIX,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
} from './crypto.ts';
import {
  bytesToUtf8,
  concatBytes,
  decodeBase64Url,
  decodeFixedBase64,
  encodeBase64,
  encodeBase64Url,
  encodeU32BE,
  encodeU64BE,
  pushLpStr,
  pushOptStr,
  randomBytes,
  unixNowSecs,
  utf8ToBytes,
} from './encoding.ts';
import { prioritizeEndpoints } from './routing.ts';

export const PAIRING_SECRET_LEN = 32;

export interface PairingTicket {
  version: number;
  ticket_id: string;
  host_id: string;
  host_name: string;
  host_pubkey_b64: string;
  pairing_secret_b64: string;
  endpoints: EndpointCandidate[];
  relay_room_id?: string | null;
  relay_room_token_b64?: string | null;
  issued_at: number;
  expires_at: number;
  host_signature_b64: string;
}

export interface PairRequest {
  protocol: string;
  ticket_id: string;
  device_pubkey_b64: string;
  device_ephemeral_x25519_b64: string;
  device_name: string;
  platform: DevicePlatform;
  mac_b64: string;
  device_signature_b64: string;
}

export interface PairResponse {
  protocol: string;
  ticket_id: string;
  host_id: string;
  host_name: string;
  host_pubkey_b64: string;
  device_id: string;
  permission: DevicePermission;
  endpoints: EndpointCandidate[];
  relay_room_id?: string | null;
  paired_at: number;
  host_signature_b64: string;
}

export interface WebHashPairingLaunch {
  /** Normalized `cliora-pair://v1/<base64url>` URI. */
  uri: string;
  /** Raw base64url ticket payload from `#pair=...`. */
  payload: string;
  /** Optional target session ID from `&session=...`. */
  targetSessionId: string | null;
  /** Optional target session kind (`acp` | `pty`) from `&kind=...`. */
  targetSessionKind: 'acp' | 'pty' | null;
}

export interface ShortCodeRedeemResult {
  uri: string;
  ticketId: string;
  expiresAt: number;
  targetSessionId: string | null;
  targetSessionKind: 'acp' | 'pty' | null;
}

/** Extract `pair=<base64url>` payload from a Web pairing URL or fragment (`http(s)://.../#pair=...&session=...`). */
export function extractWebPairFragment(input: string): string | null {
  const trimmed = input.trim();
  let fragment: string | null = null;
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    fragment = trimmed.slice(hashIdx + 1);
  } else if (trimmed.startsWith('pair=')) {
    fragment = trimmed;
  } else {
    return null;
  }

  for (const part of fragment.split('&')) {
    if (part.startsWith('pair=')) {
      const value = part.slice('pair='.length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

/** Parse `#pair=<base64url>[&session=<id>&kind=acp|pty]` from a URL or location hash. */
export function parseWebHashLaunchParams(hashOrUrl: string): WebHashPairingLaunch | null {
  const trimmed = hashOrUrl.trim();
  if (!trimmed) return null;

  const hashIdx = trimmed.indexOf('#');
  const fragment =
    hashIdx >= 0
      ? trimmed.slice(hashIdx + 1)
      : trimmed.startsWith('pair=')
        ? trimmed
        : '';
  if (!fragment) return null;

  let payload: string | null = null;
  let targetSessionId: string | null = null;
  let targetSessionKind: 'acp' | 'pty' | null = null;

  for (const part of fragment.split('&')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) continue;

    if (key === 'pair') {
      payload = rawVal;
    } else if (key === 'session') {
      try {
        const decoded = decodeURIComponent(rawVal).trim();
        if (decoded) targetSessionId = decoded;
      } catch {
        targetSessionId = rawVal;
      }
    } else if (key === 'kind') {
      const normalized = rawVal.toLowerCase();
      if (normalized === 'acp' || normalized === 'pty') {
        targetSessionKind = normalized;
      }
    }
  }

  if (!payload) return null;
  return {
    uri: `${PAIRING_URI_PREFIX}${payload}`,
    payload,
    targetSessionId,
    targetSessionKind,
  };
}

export interface BrowserLocationLike {
  hash: string;
  pathname: string;
  search: string;
}

export interface BrowserHistoryLike {
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
}

/**
 * Parse `#pair=...` from `window.location.hash` and IMMEDIATELY clear the URL fragment
 * via `history.replaceState` so the single-use pairing secret never remains in history or Referer.
 */
export function consumeWindowHashPairing(
  locationObj?: BrowserLocationLike | null,
  historyObj?: BrowserHistoryLike | null,
): WebHashPairingLaunch | null {
  const loc = locationObj ?? (typeof window !== 'undefined' ? window.location : null);
  const hist = historyObj ?? (typeof window !== 'undefined' ? window.history : null);
  if (!loc || !loc.hash) return null;

  const parsed = parseWebHashLaunchParams(loc.hash);
  if (!parsed) return null;

  if (hist && typeof hist.replaceState === 'function') {
    try {
      const cleanUrl = `${loc.pathname || '/'}${loc.search || ''}`;
      hist.replaceState(null, '', cleanUrl);
    } catch {
      // Best-effort cleanup in restricted iframe/history environments.
    }
  }
  return parsed;
}

export function canonicalTicketSigningBytes(ticket: PairingTicket): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpStr(parts, 'cliora-remote-v2:pairing-ticket');
  parts.push(encodeU32BE(ticket.version));
  pushLpStr(parts, ticket.ticket_id);
  pushLpStr(parts, ticket.host_id);
  pushLpStr(parts, ticket.host_name);
  pushLpStr(parts, ticket.host_pubkey_b64);
  pushLpStr(parts, ticket.pairing_secret_b64);
  parts.push(encodeU32BE(ticket.endpoints.length));
  for (const ep of ticket.endpoints) {
    pushLpStr(parts, ep.kind);
    pushLpStr(parts, ep.url);
    parts.push(new Uint8Array([(ep.priority ?? 0) & 0xff]));
  }
  pushOptStr(parts, ticket.relay_room_id ?? null);
  pushOptStr(parts, ticket.relay_room_token_b64 ?? null);
  parts.push(encodeU64BE(ticket.issued_at));
  parts.push(encodeU64BE(ticket.expires_at));
  return concatBytes(...parts);
}

const VALID_TRANSPORT_KINDS = new Set(['lan', 'tailscale', 'tunnel', 'relay']);
const VALID_PERMISSIONS = new Set(['readonly', 'control']);

function validateEndpointsRuntime(endpoints: unknown): void {
  if (!Array.isArray(endpoints)) {
    throw new ProtocolEngineError('pairing_invalid', 'endpoints must be an array');
  }
  for (let i = 0; i < endpoints.length; i += 1) {
    const ep = endpoints[i] as Record<string, unknown> | null | undefined;
    if (!ep || typeof ep !== 'object') {
      throw new ProtocolEngineError('pairing_invalid', `endpoints[${i}] must be an object`);
    }
    if (typeof ep.kind !== 'string' || !VALID_TRANSPORT_KINDS.has(ep.kind)) {
      throw new ProtocolEngineError('pairing_invalid', `endpoints[${i}].kind is invalid`);
    }
    if (typeof ep.url !== 'string') {
      throw new ProtocolEngineError('pairing_invalid', `endpoints[${i}].url must be a string`);
    }
    if (
      ep.priority !== undefined &&
      (typeof ep.priority !== 'number' || !Number.isInteger(ep.priority) || ep.priority < 0 || ep.priority > 255)
    ) {
      throw new ProtocolEngineError('pairing_invalid', `endpoints[${i}].priority must be a uint8`);
    }
  }
}

function validateNonNegativeInt(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolEngineError('pairing_invalid', `${field} must be a non-negative integer`);
  }
}

/** Verify ticket version, runtime field types, host_id derivation, secret length, and host Ed25519 signature. */
export function verifyPairingTicketIntegrity(ticket: PairingTicket): WebPublicIdentity {
  if (!ticket || typeof ticket !== 'object') {
    throw new ProtocolEngineError('pairing_invalid', 'Malformed pairing ticket payload');
  }
  if (ticket.version !== PROTOCOL_VERSION) {
    throw new ProtocolEngineError(
      'protocol_version_mismatch',
      `Protocol version mismatch: expected ${PROTOCOL_VERSION}, got ${String(ticket.version)}`,
    );
  }
  if (typeof ticket.ticket_id !== 'string' || !ticket.ticket_id) {
    throw new ProtocolEngineError('pairing_invalid', 'ticket_id must not be empty');
  }
  if (typeof ticket.host_id !== 'string' || !ticket.host_id) {
    throw new ProtocolEngineError('pairing_invalid', 'host_id must be a non-empty string');
  }
  if (typeof ticket.host_name !== 'string') {
    throw new ProtocolEngineError('pairing_invalid', 'host_name must be a string');
  }
  if (typeof ticket.host_pubkey_b64 !== 'string' || !ticket.host_pubkey_b64) {
    throw new ProtocolEngineError('pairing_invalid', 'host_pubkey_b64 must be a non-empty string');
  }
  if (typeof ticket.pairing_secret_b64 !== 'string' || !ticket.pairing_secret_b64) {
    throw new ProtocolEngineError('pairing_invalid', 'pairing_secret_b64 must be a non-empty string');
  }
  if (typeof ticket.host_signature_b64 !== 'string' || !ticket.host_signature_b64) {
    throw new ProtocolEngineError('pairing_invalid', 'host_signature_b64 must be a non-empty string');
  }
  if (ticket.relay_room_id !== undefined && ticket.relay_room_id !== null && typeof ticket.relay_room_id !== 'string') {
    throw new ProtocolEngineError('pairing_invalid', 'relay_room_id must be a string when present');
  }
  if (
    ticket.relay_room_token_b64 !== undefined &&
    ticket.relay_room_token_b64 !== null &&
    typeof ticket.relay_room_token_b64 !== 'string'
  ) {
    throw new ProtocolEngineError('pairing_invalid', 'relay_room_token_b64 must be a string when present');
  }
  validateNonNegativeInt(ticket.issued_at, 'issued_at');
  validateNonNegativeInt(ticket.expires_at, 'expires_at');
  validateEndpointsRuntime(ticket.endpoints);

  const hostPub = WebPublicIdentity.fromB64(ticket.host_pubkey_b64);
  if (hostPub.hostId() !== ticket.host_id) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing host identity mismatch');
  }
  try {
    decodeFixedBase64(ticket.pairing_secret_b64, PAIRING_SECRET_LEN, 'pairing_secret');
  } catch (err) {
    throw new ProtocolEngineError(
      'pairing_invalid',
      err instanceof Error ? err.message : 'Invalid pairing secret',
    );
  }

  const transcript = canonicalTicketSigningBytes(ticket);
  try {
    hostPub.verifyB64(transcript, ticket.host_signature_b64);
  } catch {
    throw new ProtocolEngineError('pairing_invalid', 'Invalid pairing ticket host signature');
  }
  return hostPub;
}

export function verifyPairingTicketExpiry(ticket: PairingTicket, nowSecs = unixNowSecs()): void {
  if (nowSecs > ticket.expires_at) {
    throw new ProtocolEngineError(
      'pairing_expired',
      `Pairing ticket expired (expires_at=${ticket.expires_at}, now=${nowSecs})`,
    );
  }
}

/** Encode a signed `PairingTicket` into `cliora-pair://v1/<base64url>`. */
export function encodePairingUri(ticket: PairingTicket): string {
  return `${PAIRING_URI_PREFIX}${encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)))}`;
}

/** Decode either `cliora-pair://v1/<base64url>` or a Web `#pair=<base64url>[&...]` URL without checking expiry. */
export function decodePairingTicketUnverifiedTime(input: string): PairingTicket {
  const trimmed = input.trim();
  let encoded: string | null = null;
  if (trimmed.startsWith(PAIRING_URI_PREFIX)) {
    encoded = trimmed.slice(PAIRING_URI_PREFIX.length).trim();
  } else if (trimmed.startsWith('cliora-pair://')) {
    const rest = trimmed.slice('cliora-pair://'.length);
    const slashIdx = rest.indexOf('/');
    const verSeg = slashIdx > 0 ? rest.slice(0, slashIdx) : '';
    if (/^v\d+$/.test(verSeg)) {
      throw new ProtocolEngineError(
        'protocol_version_mismatch',
        `Protocol version mismatch: expected v${PROTOCOL_VERSION}, got ${verSeg}. Please update Cliora Desktop, mobile companion, and relay together.`,
      );
    }
  } else {
    encoded = extractWebPairFragment(trimmed);
  }

  if (!encoded) {
    throw new ProtocolEngineError(
      'pairing_invalid',
      `URI must start with '${PAIRING_URI_PREFIX}' or contain '#pair='`,
    );
  }

  let parsed: PairingTicket;
  try {
    const jsonBytes = decodeBase64Url(encoded);
    parsed = JSON.parse(bytesToUtf8(jsonBytes)) as PairingTicket;
  } catch (err) {
    throw new ProtocolEngineError(
      'pairing_invalid',
      `Failed to decode pairing ticket: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  verifyPairingTicketIntegrity(parsed);
  return parsed;
}

/** Decode either `cliora-pair://v1/...` or Web `#pair=...`, verifying cryptographic signature and expiry. */
export function decodePairingTicket(input: string, nowSecs = unixNowSecs()): PairingTicket {
  const ticket = decodePairingTicketUnverifiedTime(input);
  verifyPairingTicketExpiry(ticket, nowSecs);
  return ticket;
}

/** Inspect either a native URI or Web `#pair=` link and return safe public preview metadata. */
export function inspectPairingTicket(
  input: string,
  nowSecs = unixNowSecs(),
): PairingTicketPreview {
  const ticket = decodePairingTicket(input, nowSecs);
  const hostPub = WebPublicIdentity.fromB64(ticket.host_pubkey_b64);
  return {
    ticketId: ticket.ticket_id,
    hostId: ticket.host_id,
    hostName: ticket.host_name,
    hostFingerprint: hostPub.fingerprint(),
    endpoints: prioritizeEndpoints(ticket.endpoints),
    relayRoomId: ticket.relay_room_id ?? null,
    hasRelayToken: Boolean(ticket.relay_room_token_b64 && ticket.relay_room_token_b64.trim().length > 0),
    issuedAt: ticket.issued_at,
    expiresAt: ticket.expires_at,
  };
}

export function canonicalPairRequestTranscript(req: PairRequest, hostId: string): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpStr(parts, 'cliora-remote-v2:pair-request');
  pushLpStr(parts, req.protocol);
  pushLpStr(parts, hostId);
  pushLpStr(parts, req.ticket_id);
  pushLpStr(parts, req.device_pubkey_b64);
  pushLpStr(parts, req.device_ephemeral_x25519_b64);
  pushLpStr(parts, req.device_name);
  pushLpStr(parts, req.platform);
  return concatBytes(...parts);
}

/** Construct a MAC- and Ed25519-authenticated `PairRequest` matching `mobile-protocol::PairRequest::build`. */
export function buildPairRequest(
  ticket: PairingTicket,
  deviceIdentity: WebIdentityKeyPair,
  deviceEphemeralX25519Pub: Uint8Array,
  deviceName: string,
  platform: DevicePlatform,
): PairRequest {
  const pairingSecret = decodeFixedBase64(ticket.pairing_secret_b64, PAIRING_SECRET_LEN, 'pairing_secret');
  if (deviceEphemeralX25519Pub.length !== 32) {
    throw new ProtocolEngineError('internal_error', 'Ephemeral X25519 public key must be 32 bytes');
  }
  const devicePub = deviceIdentity.publicIdentity();
  const req: PairRequest = {
    protocol: PROTOCOL_NAME,
    ticket_id: ticket.ticket_id,
    device_pubkey_b64: devicePub.toB64(),
    device_ephemeral_x25519_b64: encodeBase64(deviceEphemeralX25519Pub),
    device_name: deviceName,
    platform,
    mac_b64: '',
    device_signature_b64: '',
  };
  const transcript = canonicalPairRequestTranscript(req, ticket.host_id);
  const tag = hmac(sha256, pairingSecret, transcript);
  req.mac_b64 = encodeBase64(tag);
  req.device_signature_b64 = deviceIdentity.signB64(transcript);
  return req;
}

export function canonicalPairResponseTranscript(
  resp: PairResponse,
  devicePubkeyB64: string,
): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpStr(parts, 'cliora-remote-v2:pair-response');
  pushLpStr(parts, resp.protocol);
  pushLpStr(parts, resp.ticket_id);
  pushLpStr(parts, resp.host_id);
  pushLpStr(parts, resp.host_name);
  pushLpStr(parts, resp.host_pubkey_b64);
  pushLpStr(parts, resp.device_id);
  pushLpStr(parts, devicePubkeyB64);
  pushLpStr(parts, resp.permission);
  parts.push(encodeU32BE(resp.endpoints.length));
  for (const ep of resp.endpoints) {
    pushLpStr(parts, ep.kind);
    pushLpStr(parts, ep.url);
    parts.push(new Uint8Array([(ep.priority ?? 0) & 0xff]));
  }
  pushOptStr(parts, resp.relay_room_id ?? null);
  parts.push(encodeU64BE(resp.paired_at));
  return concatBytes(...parts);
}

/** Verify the desktop host's signed `PairResponse` receipt against expected host & device identities. */
export function verifyPairResponse(
  resp: PairResponse,
  expectedHost: WebPublicIdentity,
  expectedDevice: WebPublicIdentity,
  expectedTicketId: string,
): void {
  if (!resp || typeof resp !== 'object') {
    throw new ProtocolEngineError('pairing_invalid', 'Malformed pairing response payload');
  }
  if (resp.protocol !== PROTOCOL_NAME) {
    throw new ProtocolEngineError(
      'protocol_version_mismatch',
      `Protocol version mismatch: expected ${PROTOCOL_NAME}, got ${String(resp.protocol)}`,
    );
  }
  if (typeof resp.ticket_id !== 'string' || resp.ticket_id !== expectedTicketId) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing response ticket_id mismatch');
  }
  if (
    typeof resp.host_id !== 'string' ||
    typeof resp.host_name !== 'string' ||
    typeof resp.host_pubkey_b64 !== 'string' ||
    typeof resp.device_id !== 'string' ||
    typeof resp.host_signature_b64 !== 'string'
  ) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing response contains invalid string fields');
  }
  if (typeof resp.permission !== 'string' || !VALID_PERMISSIONS.has(resp.permission)) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing response permission is invalid');
  }
  if (resp.relay_room_id !== undefined && resp.relay_room_id !== null && typeof resp.relay_room_id !== 'string') {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing response relay_room_id is invalid');
  }
  validateNonNegativeInt(resp.paired_at, 'paired_at');
  validateEndpointsRuntime(resp.endpoints);

  const respHost = WebPublicIdentity.fromB64(resp.host_pubkey_b64);
  if (!respHost.equals(expectedHost) || resp.host_id !== expectedHost.hostId()) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing response host identity mismatch');
  }
  if (resp.device_id !== expectedDevice.deviceId()) {
    throw new ProtocolEngineError('unauthenticated', 'Pairing response device_id mismatch');
  }
  const transcript = canonicalPairResponseTranscript(resp, expectedDevice.toB64());
  expectedHost.verifyB64(transcript, resp.host_signature_b64);
}

/** Sign a `PairResponse` (primarily for pure-TS unit/interop testing). */
export function signPairResponse(
  hostIdentity: WebIdentityKeyPair,
  ticketId: string,
  hostName: string,
  devicePubkey: WebPublicIdentity,
  permission: DevicePermission,
  endpoints: EndpointCandidate[],
  relayRoomId: string | null,
  pairedAt: number,
): PairResponse {
  const hostPub = hostIdentity.publicIdentity();
  const resp: PairResponse = {
    protocol: PROTOCOL_NAME,
    ticket_id: ticketId,
    host_id: hostPub.hostId(),
    host_name: hostName,
    host_pubkey_b64: hostPub.toB64(),
    device_id: devicePubkey.deviceId(),
    permission,
    endpoints,
    ...(relayRoomId ? { relay_room_id: relayRoomId } : {}),
    paired_at: pairedAt,
    host_signature_b64: '',
  };
  const transcript = canonicalPairResponseTranscript(resp, devicePubkey.toB64());
  resp.host_signature_b64 = hostIdentity.signB64(transcript);
  return resp;
}

/** Issue a fresh signed `PairingTicket` (primarily for pure-TS unit/interop testing). */
export function issuePairingTicket(
  hostIdentity: WebIdentityKeyPair,
  hostName: string,
  endpoints: EndpointCandidate[],
  options: {
    relayRoomId?: string | null;
    relayRoomTokenB64?: string | null;
    nowSecs?: number;
    ttlSecs?: number;
    ticketId?: string;
    pairingSecret?: Uint8Array;
  } = {},
): PairingTicket {
  const now = options.nowSecs ?? unixNowSecs();
  const ttl = options.ttlSecs && options.ttlSecs > 0 ? options.ttlSecs : 300;
  const ticketId =
    options.ticketId ??
    Array.from(randomBytes(16))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  const secretBytes = options.pairingSecret ?? randomBytes(PAIRING_SECRET_LEN);
  const hostPub = hostIdentity.publicIdentity();
  const ticket: PairingTicket = {
    version: PROTOCOL_VERSION,
    ticket_id: ticketId,
    host_id: hostPub.hostId(),
    host_name: hostName,
    host_pubkey_b64: hostPub.toB64(),
    pairing_secret_b64: encodeBase64(secretBytes),
    endpoints,
    ...(options.relayRoomId ? { relay_room_id: options.relayRoomId } : {}),
    ...(options.relayRoomTokenB64 ? { relay_room_token_b64: options.relayRoomTokenB64 } : {}),
    issued_at: now,
    expires_at: now + ttl,
    host_signature_b64: '',
  };
  ticket.host_signature_b64 = hostIdentity.signB64(canonicalTicketSigningBytes(ticket));
  return ticket;
}

async function parseShortCodeResponseBody(response: Response): Promise<{
  isJson: boolean;
  jsonObject: Record<string, unknown> | null;
}> {
  if (typeof response.text === 'function') {
    const rawText = await response.text();
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { isJson: true, jsonObject: parsed as Record<string, unknown> };
      }
      return { isJson: true, jsonObject: null };
    } catch {
      return { isJson: false, jsonObject: null };
    }
  }
  if (typeof response.json === 'function') {
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { isJson: true, jsonObject: parsed as Record<string, unknown> };
      }
      return { isJson: true, jsonObject: null };
    } catch {
      return { isJson: false, jsonObject: null };
    }
  }
  return { isJson: false, jsonObject: null };
}

/** Redeem a single-use 8-char short code via desktop `POST /api/pair-code`. */
export async function redeemPairingShortCode(
  baseHttpUrl: string,
  shortCode: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ShortCodeRedeemResult> {
  const cleanedCode = shortCode.trim();
  if (!cleanedCode) {
    throw new ProtocolEngineError('pairing_invalid', 'Pairing short code must not be empty');
  }
  const base = baseHttpUrl.replace(/\/+$/, '');
  const response = await fetchImpl(`${base}/api/pair-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: cleanedCode }),
  });

  if (response.status === 429) {
    throw new ProtocolEngineError(
      'rate_limited',
      'Too many short-code attempts; please wait and retry',
      true,
    );
  }

  const { isJson, jsonObject } = await parseShortCodeResponseBody(response);

  if (response.status === 405) {
    throw new ProtocolEngineError(
      'short_code_unsupported_origin',
      'Short-code redemption is only supported on the desktop-served Web companion origin',
      false,
    );
  }

  if (response.status === 404) {
    const errCode = typeof jsonObject?.error === 'string' ? jsonObject.error : null;
    if (errCode === 'invalid_or_expired_code' || errCode === 'pairing_expired') {
      throw new ProtocolEngineError(
        'pairing_expired',
        'Pairing short code is invalid or expired',
        false,
      );
    }
    throw new ProtocolEngineError(
      'short_code_unsupported_origin',
      'Short-code redemption is only supported on the desktop-served Web companion origin',
      false,
    );
  }

  if (!response.ok) {
    const detail =
      typeof jsonObject?.message === 'string' && jsonObject.message.trim()
        ? `: ${jsonObject.message.trim()}`
        : typeof jsonObject?.error === 'string' && jsonObject.error.trim()
          ? `: ${jsonObject.error.trim()}`
          : '';
    throw new ProtocolEngineError(
      'short_code_failed',
      `Short-code redemption failed (HTTP ${response.status})${detail}`,
      response.status >= 500,
    );
  }

  if (!isJson) {
    throw new ProtocolEngineError(
      'short_code_unsupported_origin',
      'Short-code redemption is only supported on the desktop-served Web companion origin',
      false,
    );
  }

  if (!jsonObject || typeof jsonObject.uri !== 'string' || !jsonObject.uri) {
    throw new ProtocolEngineError(
      'pairing_invalid',
      'Desktop returned invalid short-code payload',
      false,
    );
  }
  const kindRaw =
    typeof jsonObject.targetSessionKind === 'string'
      ? jsonObject.targetSessionKind.toLowerCase()
      : null;
  return {
    uri: jsonObject.uri,
    ticketId: typeof jsonObject.ticketId === 'string' ? jsonObject.ticketId : '',
    expiresAt: typeof jsonObject.expiresAt === 'number' ? jsonObject.expiresAt : 0,
    targetSessionId:
      typeof jsonObject.targetSessionId === 'string' ? jsonObject.targetSessionId : null,
    targetSessionKind: kindRaw === 'acp' || kindRaw === 'pty' ? kindRaw : null,
  };
}
