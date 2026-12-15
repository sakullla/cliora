/**
 * Pure-TS `cliora-remote-v1` cryptography (Ed25519 identity + ChaCha20-Poly1305 directional framing)
 * using `@noble/curves`, `@noble/hashes`, and `@noble/ciphers`.
 *
 * Intentionally does NOT depend on `crypto.subtle` so it operates identically in non-secure
 * LAN HTTP contexts (`http://192.168.x.x:37219`) and HTTPS/Relay contexts.
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  bytesToHex,
  bytesToUtf8,
  decodeFixedBase64,
  decodeU64BE,
  encodeBase64,
  encodeU64BE,
  randomBytes,
  utf8ToBytes,
} from './encoding.ts';

export const PROTOCOL_NAME = 'cliora-remote-v1';
export const PROTOCOL_VERSION = 1;
export const PAIRING_URI_PREFIX = 'cliora-pair://v1/';
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_RELAY_CONN_ID_LEN = 128;
export const MAX_RELAY_FORWARD_OVERHEAD = 1 + 2 + MAX_RELAY_CONN_ID_LEN;

export const ED25519_PUBLIC_KEY_LEN = 32;
export const ED25519_SECRET_KEY_LEN = 32;
export const ED25519_SIGNATURE_LEN = 64;

export const ENCRYPTED_FRAME_VERSION = 0x01;
export const ENCRYPTED_HEADER_LEN = 10;
export const AEAD_TAG_LEN = 16;
export const ENCRYPTED_FRAME_OVERHEAD = ENCRYPTED_HEADER_LEN + AEAD_TAG_LEN;
export const MAX_ENCRYPTED_FRAME_BYTES = MAX_FRAME_BYTES - MAX_RELAY_FORWARD_OVERHEAD;
export const MAX_PLAINTEXT_BYTES = MAX_ENCRYPTED_FRAME_BYTES - ENCRYPTED_FRAME_OVERHEAD;

export const DIRECTION_CLIENT_TO_SERVER = 0x01;
export const DIRECTION_SERVER_TO_CLIENT = 0x02;

export type FrameDirection = typeof DIRECTION_CLIENT_TO_SERVER | typeof DIRECTION_SERVER_TO_CLIENT;
export type SessionRole = 'client' | 'server';

export interface DirectionalKeys {
  c2sKey: Uint8Array;
  c2sNoncePrefix: Uint8Array;
  s2cKey: Uint8Array;
  s2cNoncePrefix: Uint8Array;
}

export class ProtocolEngineError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ProtocolEngineError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** Derive canonical 32-char lowercase hex host/device ID (`sha256(pub)[..16]` hex). */
export function deriveIdFromPubkeyBytes(pubkey: Uint8Array): string {
  if (pubkey.length !== ED25519_PUBLIC_KEY_LEN) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Invalid Ed25519 public key length: expected 32, got ${pubkey.length}`,
    );
  }
  const digest = sha256(pubkey);
  return bytesToHex(digest.subarray(0, 16), false);
}

/** Human-readable 16-hex-char fingerprint (`XXXX-XXXX-XXXX-XXXX`). */
export function deriveFingerprintFromPubkeyBytes(pubkey: Uint8Array): string {
  const digest = sha256(pubkey);
  const upper = bytesToHex(digest.subarray(0, 8), true);
  return `${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}-${upper.slice(12, 16)}`;
}

/** Validated Ed25519 public identity rejecting invalid/small-order keys and non-strict signatures. */
export class WebPublicIdentity {
  readonly bytes: Uint8Array;

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  static fromBytes(raw: Uint8Array): WebPublicIdentity {
    if (raw.length !== ED25519_PUBLIC_KEY_LEN) {
      throw new ProtocolEngineError(
        'pairing_invalid',
        `Invalid Ed25519 public key length: expected 32, got ${raw.length}`,
      );
    }
    try {
      const point = ed25519.Point.fromBytes(raw);
      if (point.isSmallOrder()) {
        throw new ProtocolEngineError('pairing_invalid', 'Weak/small-order Ed25519 public key rejected');
      }
    } catch (err) {
      if (err instanceof ProtocolEngineError) throw err;
      throw new ProtocolEngineError('pairing_invalid', 'Invalid Ed25519 public key');
    }
    return new WebPublicIdentity(new Uint8Array(raw));
  }

  static fromB64(b64: string): WebPublicIdentity {
    let bytes: Uint8Array;
    try {
      bytes = decodeFixedBase64(b64, ED25519_PUBLIC_KEY_LEN, 'Ed25519 public key');
    } catch (err) {
      throw new ProtocolEngineError(
        'pairing_invalid',
        err instanceof Error ? err.message : 'Invalid Ed25519 public key base64',
      );
    }
    return WebPublicIdentity.fromBytes(bytes);
  }

  toBytes(): Uint8Array {
    return new Uint8Array(this.bytes);
  }

  toB64(): string {
    return encodeBase64(this.bytes);
  }

  id(): string {
    return deriveIdFromPubkeyBytes(this.bytes);
  }

  hostId(): string {
    return this.id();
  }

  deviceId(): string {
    return this.id();
  }

  fingerprint(): string {
    return deriveFingerprintFromPubkeyBytes(this.bytes);
  }

  equals(other: WebPublicIdentity): boolean {
    if (this.bytes.length !== other.bytes.length) return false;
    let diff = 0;
    for (let i = 0; i < this.bytes.length; i += 1) {
      diff |= this.bytes[i] ^ other.bytes[i];
    }
    return diff === 0;
  }

  /** Strictly verify a 64-byte Ed25519 signature (RFC 8032 / non-malleable, matching `verify_strict`). */
  verify(message: Uint8Array, signature: Uint8Array): void {
    if (signature.length !== ED25519_SIGNATURE_LEN) {
      throw new ProtocolEngineError('unauthenticated', 'Invalid Ed25519 signature length');
    }
    let valid = false;
    try {
      valid = ed25519.verify(signature, message, this.bytes, { zip215: false });
    } catch {
      valid = false;
    }
    if (!valid) {
      throw new ProtocolEngineError('unauthenticated', 'Invalid cryptographic signature');
    }
  }

  verifyB64(message: Uint8Array, sigB64: string): void {
    let sigBytes: Uint8Array;
    try {
      sigBytes = decodeFixedBase64(sigB64, ED25519_SIGNATURE_LEN, 'Ed25519 signature');
    } catch {
      throw new ProtocolEngineError('unauthenticated', 'Invalid Ed25519 signature encoding');
    }
    this.verify(message, sigBytes);
  }
}

/** Long-term Ed25519 identity keypair for the mobile browser or desktop host. */
export class WebIdentityKeyPair {
  private readonly secretKey: Uint8Array;
  private readonly pubIdentity: WebPublicIdentity;

  private constructor(secretKey: Uint8Array) {
    this.secretKey = secretKey;
    const pubBytes = ed25519.getPublicKey(secretKey);
    this.pubIdentity = WebPublicIdentity.fromBytes(pubBytes);
  }

  static generate(): WebIdentityKeyPair {
    return new WebIdentityKeyPair(randomBytes(ED25519_SECRET_KEY_LEN));
  }

  static fromSecretBytes(seed: Uint8Array): WebIdentityKeyPair {
    if (seed.length !== ED25519_SECRET_KEY_LEN) {
      throw new ProtocolEngineError(
        'internal_error',
        `Invalid Ed25519 secret key length: expected 32, got ${seed.length}`,
      );
    }
    return new WebIdentityKeyPair(new Uint8Array(seed));
  }

  static fromSecretB64(b64: string): WebIdentityKeyPair {
    const seed = decodeFixedBase64(b64, ED25519_SECRET_KEY_LEN, 'Ed25519 secret key');
    return WebIdentityKeyPair.fromSecretBytes(seed);
  }

  toSecretBytes(): Uint8Array {
    return new Uint8Array(this.secretKey);
  }

  toSecretB64(): string {
    return encodeBase64(this.secretKey);
  }

  publicIdentity(): WebPublicIdentity {
    return this.pubIdentity;
  }

  sign(message: Uint8Array): Uint8Array {
    return ed25519.sign(message, this.secretKey);
  }

  signB64(message: Uint8Array): string {
    return encodeBase64(this.sign(message));
  }
}

const MAX_U64 = 0xffffffffffffffffn;

function buildHeader(direction: FrameDirection, seq: bigint): Uint8Array {
  const header = new Uint8Array(ENCRYPTED_HEADER_LEN);
  header[0] = ENCRYPTED_FRAME_VERSION;
  header[1] = direction;
  header.set(encodeU64BE(seq), 2);
  return header;
}

function buildAeadNonce(prefix: Uint8Array, seq: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(prefix, 0);
  nonce.set(encodeU64BE(seq), 4);
  return nonce;
}

/** Outbound half of directional ChaCha20-Poly1305 session cipher with monotonic 64-bit seq. */
export class WebSendCipher {
  private readonly key: Uint8Array;
  private readonly noncePrefix: Uint8Array;
  private readonly direction: FrameDirection;
  private seq = 0n;

  constructor(key: Uint8Array, noncePrefix: Uint8Array, direction: FrameDirection) {
    if (key.length !== 32) {
      throw new ProtocolEngineError('internal_error', 'ChaCha20-Poly1305 key must be 32 bytes');
    }
    if (noncePrefix.length !== 4) {
      throw new ProtocolEngineError('internal_error', 'Nonce prefix must be 4 bytes');
    }
    this.key = new Uint8Array(key);
    this.noncePrefix = new Uint8Array(noncePrefix);
    this.direction = direction;
  }

  nextSeq(): bigint {
    return this.seq;
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    if (plaintext.length > MAX_PLAINTEXT_BYTES) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Frame exceeds maximum encrypted size (${plaintext.length + ENCRYPTED_FRAME_OVERHEAD} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
      );
    }
    if (this.seq >= MAX_U64) {
      throw new ProtocolEngineError('internal_error', 'Nonce counter exhausted; re-handshake required');
    }
    const currentSeq = this.seq;
    const header = buildHeader(this.direction, currentSeq);
    const nonce = buildAeadNonce(this.noncePrefix, currentSeq);
    const ciphertext = chacha20poly1305(this.key, nonce, header).encrypt(plaintext);
    this.seq = currentSeq + 1n;

    const frame = new Uint8Array(ENCRYPTED_HEADER_LEN + ciphertext.length);
    frame.set(header, 0);
    frame.set(ciphertext, ENCRYPTED_HEADER_LEN);
    return frame;
  }

  encryptJson(value: unknown): Uint8Array {
    return this.encrypt(utf8ToBytes(JSON.stringify(value)));
  }
}

/** Inbound half of directional ChaCha20-Poly1305 session cipher enforcing anti-replay & direction. */
export class WebRecvCipher {
  private readonly key: Uint8Array;
  private readonly noncePrefix: Uint8Array;
  private readonly expectedDirection: FrameDirection;
  private expectedSeq = 0n;

  constructor(key: Uint8Array, noncePrefix: Uint8Array, expectedDirection: FrameDirection) {
    if (key.length !== 32) {
      throw new ProtocolEngineError('internal_error', 'ChaCha20-Poly1305 key must be 32 bytes');
    }
    if (noncePrefix.length !== 4) {
      throw new ProtocolEngineError('internal_error', 'Nonce prefix must be 4 bytes');
    }
    this.key = new Uint8Array(key);
    this.noncePrefix = new Uint8Array(noncePrefix);
    this.expectedDirection = expectedDirection;
  }

  nextExpectedSeq(): bigint {
    return this.expectedSeq;
  }

  decrypt(frame: Uint8Array): Uint8Array {
    if (frame.length > MAX_ENCRYPTED_FRAME_BYTES) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Encrypted frame exceeds limit (${frame.length} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
      );
    }
    if (frame.length < ENCRYPTED_FRAME_OVERHEAD) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Encrypted frame too short (${frame.length} < ${ENCRYPTED_FRAME_OVERHEAD} bytes)`,
      );
    }

    const header = frame.subarray(0, ENCRYPTED_HEADER_LEN);
    const version = header[0];
    if (version !== ENCRYPTED_FRAME_VERSION) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Unsupported encrypted frame version 0x${version.toString(16).padStart(2, '0')}`,
      );
    }

    const direction = header[1];
    if (direction !== DIRECTION_CLIENT_TO_SERVER && direction !== DIRECTION_SERVER_TO_CLIENT) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Unknown frame direction byte 0x${direction.toString(16).padStart(2, '0')}`,
      );
    }
    if (direction !== this.expectedDirection) {
      throw new ProtocolEngineError(
        'unauthenticated',
        'Unexpected frame direction (possible reflection attack)',
      );
    }

    const seq = decodeU64BE(header, 2);
    if (seq !== this.expectedSeq) {
      throw new ProtocolEngineError(
        'unauthenticated',
        `Nonce replay or out-of-order frame rejected (expected=${this.expectedSeq}, received=${seq})`,
      );
    }
    if (seq >= MAX_U64) {
      throw new ProtocolEngineError('internal_error', 'Nonce counter exhausted; re-handshake required');
    }

    const nonce = buildAeadNonce(this.noncePrefix, seq);
    const ciphertext = frame.subarray(ENCRYPTED_HEADER_LEN);

    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.key, nonce, header).decrypt(ciphertext);
    } catch {
      throw new ProtocolEngineError('unauthenticated', 'AEAD authentication failed');
    }

    // Advance counter strictly AFTER AEAD verification succeeds so forged frames cannot desync state.
    this.expectedSeq = seq + 1n;
    return plaintext;
  }

  decryptJson<T = unknown>(frame: Uint8Array): T {
    const plaintext = this.decrypt(frame);
    return JSON.parse(bytesToUtf8(plaintext)) as T;
  }
}

/** Full-duplex directional AEAD session cipher matching `mobile_protocol::SessionCipher`. */
export class WebSessionCipher {
  readonly role: SessionRole;
  readonly send: WebSendCipher;
  readonly recv: WebRecvCipher;

  constructor(role: SessionRole, keys: DirectionalKeys) {
    this.role = role;
    if (role === 'client') {
      this.send = new WebSendCipher(keys.c2sKey, keys.c2sNoncePrefix, DIRECTION_CLIENT_TO_SERVER);
      this.recv = new WebRecvCipher(keys.s2cKey, keys.s2cNoncePrefix, DIRECTION_SERVER_TO_CLIENT);
    } else {
      this.send = new WebSendCipher(keys.s2cKey, keys.s2cNoncePrefix, DIRECTION_SERVER_TO_CLIENT);
      this.recv = new WebRecvCipher(keys.c2sKey, keys.c2sNoncePrefix, DIRECTION_CLIENT_TO_SERVER);
    }
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    return this.send.encrypt(plaintext);
  }

  decrypt(frame: Uint8Array): Uint8Array {
    return this.recv.decrypt(frame);
  }

  encryptJson(value: unknown): Uint8Array {
    return this.send.encryptJson(value);
  }

  decryptJson<T = unknown>(frame: Uint8Array): T {
    return this.recv.decryptJson<T>(frame);
  }
}
