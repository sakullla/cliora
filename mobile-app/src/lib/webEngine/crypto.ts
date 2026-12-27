/**
 * Pure-TS `cliora-remote-v2` cryptography (Ed25519 identity + ChaCha20-Poly1305 directional framing
 * + PBKDF2-HMAC-SHA256 encrypted profile backup) using `@noble/curves`, `@noble/hashes`, and `@noble/ciphers`.
 *
 * Intentionally does NOT depend on `crypto.subtle` so it operates identically in non-secure
 * LAN HTTP contexts (`http://192.168.x.x:37219`) and HTTPS/Relay contexts.
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  bytesToHex,
  bytesToUtf8,
  decodeBase64,
  decodeFixedBase64,
  decodeU64BE,
  encodeBase64,
  encodeU64BE,
  randomBytes,
  utf8ToBytes,
} from './encoding.ts';

export const PROTOCOL_NAME = 'cliora-remote-v2';
export const PROTOCOL_VERSION = 2;
export { PAIRING_URI_PREFIX } from '../../models/pairingLink.ts';
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_RELAY_CONN_ID_LEN = 128;
export const MAX_RELAY_FORWARD_OVERHEAD = 1 + 2 + MAX_RELAY_CONN_ID_LEN;

export const ED25519_PUBLIC_KEY_LEN = 32;
export const ED25519_SECRET_KEY_LEN = 32;
export const ED25519_SIGNATURE_LEN = 64;

export const ENCRYPTED_FRAME_VERSION = 0x02;
export const ENCRYPTED_HEADER_LEN = 10;
export const PAYLOAD_CODEC_LEN = 1;
export const AEAD_TAG_LEN = 16;
export const ENCRYPTED_FRAME_OVERHEAD = ENCRYPTED_HEADER_LEN + PAYLOAD_CODEC_LEN + AEAD_TAG_LEN;
export const MAX_ENCRYPTED_FRAME_BYTES = MAX_FRAME_BYTES - MAX_RELAY_FORWARD_OVERHEAD;
export const MAX_PLAINTEXT_BYTES = MAX_ENCRYPTED_FRAME_BYTES - ENCRYPTED_FRAME_OVERHEAD;
export const MAX_DECOMPRESSED_BYTES = MAX_PLAINTEXT_BYTES;

export const PAYLOAD_CODEC_RAW = 0x00;
export const PAYLOAD_CODEC_DEFLATE_RAW = 0x01;
export const COMPRESS_MIN_BYTES = 1024;
export const CRYPTO_WORKER_THRESHOLD_BYTES = 16 * 1024;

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

interface NodeZlibLike {
  deflateRawSync(buf: Uint8Array, opts?: { level?: number }): Uint8Array;
  inflateRawSync(buf: Uint8Array, opts?: { maxOutputLength?: number }): Uint8Array;
}

let cachedNodeZlib: NodeZlibLike | null | undefined;
function getNodeZlib(): NodeZlibLike | null {
  if (cachedNodeZlib !== undefined) return cachedNodeZlib;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const mod = proc?.getBuiltinModule?.('node:zlib') as NodeZlibLike | undefined;
    cachedNodeZlib =
      mod && typeof mod.deflateRawSync === 'function' && typeof mod.inflateRawSync === 'function'
        ? mod
        : null;
  } catch {
    cachedNodeZlib = null;
  }
  return cachedNodeZlib;
}

function encodeInnerPayloadSync(plaintext: Uint8Array): Uint8Array {
  if (plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Frame exceeds maximum encrypted size (${plaintext.length + ENCRYPTED_FRAME_OVERHEAD} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
    );
  }
  if (plaintext.length >= COMPRESS_MIN_BYTES) {
    const zlib = getNodeZlib();
    if (zlib) {
      try {
        const compressed = zlib.deflateRawSync(plaintext, { level: 1 });
        if (
          compressed.byteLength * 10 < plaintext.byteLength * 9 &&
          compressed.byteLength <= MAX_PLAINTEXT_BYTES
        ) {
          const inner = new Uint8Array(PAYLOAD_CODEC_LEN + compressed.byteLength);
          inner[0] = PAYLOAD_CODEC_DEFLATE_RAW;
          inner.set(compressed, PAYLOAD_CODEC_LEN);
          return inner;
        }
      } catch {
        // Fall back to raw uncompressed codec.
      }
    }
  }
  const inner = new Uint8Array(PAYLOAD_CODEC_LEN + plaintext.length);
  inner[0] = PAYLOAD_CODEC_RAW;
  inner.set(plaintext, PAYLOAD_CODEC_LEN);
  return inner;
}

async function deflateRawAsync(plaintext: Uint8Array): Promise<Uint8Array | null> {
  const zlib = getNodeZlib();
  if (zlib) {
    try {
      return new Uint8Array(zlib.deflateRawSync(plaintext, { level: 1 }));
    } catch {
      return null;
    }
  }
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(plaintext.byteLength);
    copy.set(plaintext);
    const writeDone = writer.write(copy).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writeDone;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

async function encodeInnerPayloadAsync(plaintext: Uint8Array): Promise<Uint8Array> {
  if (plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Frame exceeds maximum encrypted size (${plaintext.length + ENCRYPTED_FRAME_OVERHEAD} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
    );
  }
  if (plaintext.length >= COMPRESS_MIN_BYTES) {
    const compressed = await deflateRawAsync(plaintext);
    if (
      compressed &&
      compressed.byteLength * 10 < plaintext.byteLength * 9 &&
      compressed.byteLength <= MAX_PLAINTEXT_BYTES
    ) {
      const inner = new Uint8Array(PAYLOAD_CODEC_LEN + compressed.byteLength);
      inner[0] = PAYLOAD_CODEC_DEFLATE_RAW;
      inner.set(compressed, PAYLOAD_CODEC_LEN);
      return inner;
    }
  }
  const inner = new Uint8Array(PAYLOAD_CODEC_LEN + plaintext.length);
  inner[0] = PAYLOAD_CODEC_RAW;
  inner.set(plaintext, PAYLOAD_CODEC_LEN);
  return inner;
}

function decodeInnerPayloadSync(inner: Uint8Array): Uint8Array {
  if (inner.length === 0) {
    throw new ProtocolEngineError('invalid_request', 'Decrypted frame missing payload codec byte');
  }
  const codec = inner[0];
  const payload = inner.subarray(PAYLOAD_CODEC_LEN);
  if (codec === PAYLOAD_CODEC_RAW) {
    if (payload.length > MAX_DECOMPRESSED_BYTES) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Payload exceeds maximum size (${payload.length} > ${MAX_DECOMPRESSED_BYTES})`,
      );
    }
    return payload.slice();
  }
  if (codec === PAYLOAD_CODEC_DEFLATE_RAW) {
    const zlib = getNodeZlib();
    if (!zlib) {
      throw new ProtocolEngineError(
        'invalid_request',
        'Synchronous deflate-raw decode unavailable in this runtime; use decryptAsync',
      );
    }
    try {
      const out = zlib.inflateRawSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      if (out.byteLength > MAX_DECOMPRESSED_BYTES) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Decompressed payload exceeds limit (${out.byteLength} > ${MAX_DECOMPRESSED_BYTES})`,
        );
      }
      return new Uint8Array(out);
    } catch (err) {
      if (err instanceof ProtocolEngineError) throw err;
      throw new ProtocolEngineError(
        'invalid_request',
        `deflate-raw decompression failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw new ProtocolEngineError(
    'invalid_request',
    `Unsupported encrypted payload codec 0x${codec.toString(16).padStart(2, '0')}`,
  );
}

async function inflateRawBoundedAsync(payload: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const zlib = getNodeZlib();
  if (zlib) {
    try {
      const out = zlib.inflateRawSync(payload, { maxOutputLength: maxBytes });
      if (out.byteLength > maxBytes) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Decompressed payload exceeds limit (${out.byteLength} > ${maxBytes})`,
        );
      }
      return new Uint8Array(out);
    } catch (err) {
      if (err instanceof ProtocolEngineError) throw err;
      throw new ProtocolEngineError(
        'invalid_request',
        `deflate-raw decompression failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (typeof DecompressionStream !== 'function') {
    throw new ProtocolEngineError(
      'invalid_request',
      'DecompressionStream(deflate-raw) is unavailable in this browser',
    );
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(payload.byteLength);
  copy.set(payload);
  const writeDone = writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new ProtocolEngineError(
            'invalid_request',
            `Decompressed payload exceeds limit (${total} > ${maxBytes})`,
          );
        }
        chunks.push(value);
      }
    }
    await writeDone;
  } catch (err) {
    void writeDone.catch(() => {});
    if (err instanceof ProtocolEngineError) throw err;
    throw new ProtocolEngineError(
      'invalid_request',
      `deflate-raw decompression failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function decodeInnerPayloadAsync(inner: Uint8Array): Promise<Uint8Array> {
  if (inner.length === 0) {
    throw new ProtocolEngineError('invalid_request', 'Decrypted frame missing payload codec byte');
  }
  const codec = inner[0];
  const payload = inner.subarray(PAYLOAD_CODEC_LEN);
  if (codec === PAYLOAD_CODEC_RAW) {
    if (payload.length > MAX_DECOMPRESSED_BYTES) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Payload exceeds maximum size (${payload.length} > ${MAX_DECOMPRESSED_BYTES})`,
      );
    }
    return payload.slice();
  }
  if (codec === PAYLOAD_CODEC_DEFLATE_RAW) {
    return inflateRawBoundedAsync(payload, MAX_DECOMPRESSED_BYTES);
  }
  throw new ProtocolEngineError(
    'invalid_request',
    `Unsupported encrypted payload codec 0x${codec.toString(16).padStart(2, '0')}`,
  );
}

// --- Optional Browser Crypto Web Worker with Graceful Main-Thread Fallback (R6) ---

interface CryptoWorkerPending {
  resolve: (data: Uint8Array) => void;
  reject: (err: Error) => void;
}

class CryptoWorkerBridge {
  private worker: Worker | null = null;
  private disabled = false;
  private nextId = 1;
  private readonly pending = new Map<number, CryptoWorkerPending>();

  private ensureWorker(): Worker | null {
    if (this.disabled) return null;
    if (this.worker) return this.worker;
    if (typeof window === 'undefined' || typeof Worker !== 'function') {
      this.disabled = true;
      return null;
    }
    try {
      const worker = new Worker(new URL('./cryptoWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; data?: Uint8Array; code?: string; message?: string }>) => {
        const msg = ev.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok && msg.data) {
          entry.resolve(msg.data);
        } else {
          entry.reject(
            new ProtocolEngineError(msg.code || 'invalid_request', msg.message || 'Crypto worker failed'),
          );
        }
      };
      worker.onerror = () => {
        this.failAllAndDisable();
      };
      this.worker = worker;
      return worker;
    } catch {
      this.disabled = true;
      return null;
    }
  }

  private failAllAndDisable(): void {
    this.disabled = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Crypto worker unavailable'));
    }
    this.pending.clear();
  }

  call(payload: Record<string, unknown>): Promise<Uint8Array> | null {
    const worker = this.ensureWorker();
    if (!worker) return null;
    const id = this.nextId++;
    return new Promise<Uint8Array>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, ...payload });
      } catch {
        this.pending.delete(id);
        this.failAllAndDisable();
        reject(new Error('Crypto worker postMessage failed'));
      }
    });
  }
}

const cryptoWorkerBridge = new CryptoWorkerBridge();

/** Outbound half of directional ChaCha20-Poly1305 session cipher with monotonic 64-bit seq & deflate-raw codec. */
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

  private reserveSeq(): bigint {
    if (this.seq >= MAX_U64) {
      throw new ProtocolEngineError('internal_error', 'Nonce counter exhausted; re-handshake required');
    }
    const current = this.seq;
    this.seq = current + 1n;
    return current;
  }

  encryptRawInner(inner: Uint8Array): Uint8Array {
    if (inner.length > MAX_ENCRYPTED_FRAME_BYTES - ENCRYPTED_HEADER_LEN - AEAD_TAG_LEN) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Frame exceeds maximum encrypted size (${inner.length + ENCRYPTED_HEADER_LEN + AEAD_TAG_LEN} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
      );
    }
    const currentSeq = this.reserveSeq();
    const header = buildHeader(this.direction, currentSeq);
    const nonce = buildAeadNonce(this.noncePrefix, currentSeq);
    const ciphertext = chacha20poly1305(this.key, nonce, header).encrypt(inner);
    const frame = new Uint8Array(ENCRYPTED_HEADER_LEN + ciphertext.length);
    frame.set(header, 0);
    frame.set(ciphertext, ENCRYPTED_HEADER_LEN);
    return frame;
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    const inner = encodeInnerPayloadSync(plaintext);
    return this.encryptRawInner(inner);
  }

  async encryptAsync(plaintext: Uint8Array): Promise<Uint8Array> {
    if (plaintext.length > MAX_PLAINTEXT_BYTES) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Frame exceeds maximum encrypted size (${plaintext.length + ENCRYPTED_FRAME_OVERHEAD} > ${MAX_ENCRYPTED_FRAME_BYTES})`,
      );
    }
    const currentSeq = this.reserveSeq();
    const header = buildHeader(this.direction, currentSeq);
    const nonce = buildAeadNonce(this.noncePrefix, currentSeq);

    if (plaintext.length >= CRYPTO_WORKER_THRESHOLD_BYTES) {
      const workerCall = cryptoWorkerBridge.call({
        op: 'encrypt',
        key: this.key,
        nonce,
        aad: header,
        plaintext,
        compressMinBytes: COMPRESS_MIN_BYTES,
        maxPlaintextBytes: MAX_PLAINTEXT_BYTES,
      });
      if (workerCall) {
        try {
          return await workerCall;
        } catch (err) {
          if (err instanceof ProtocolEngineError) throw err;
          // Graceful main-thread fallback if worker failed to initialize.
        }
      }
    }

    const inner = await encodeInnerPayloadAsync(plaintext);
    const ciphertext = chacha20poly1305(this.key, nonce, header).encrypt(inner);
    const frame = new Uint8Array(ENCRYPTED_HEADER_LEN + ciphertext.length);
    frame.set(header, 0);
    frame.set(ciphertext, ENCRYPTED_HEADER_LEN);
    return frame;
  }

  encryptJson(value: unknown): Uint8Array {
    return this.encrypt(utf8ToBytes(JSON.stringify(value)));
  }

  encryptJsonAsync(value: unknown): Promise<Uint8Array> {
    return this.encryptAsync(utf8ToBytes(JSON.stringify(value)));
  }
}

/** Inbound half of directional ChaCha20-Poly1305 session cipher enforcing anti-replay, direction & bounded deflate-raw decode. */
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

  private validateFrameHeader(frame: Uint8Array): {
    header: Uint8Array;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
    seq: bigint;
  } {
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
        'protocol_version_mismatch',
        `Protocol version mismatch: expected encrypted frame version 0x${ENCRYPTED_FRAME_VERSION.toString(16).padStart(2, '0')}, got 0x${version.toString(16).padStart(2, '0')}`,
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

    return {
      header,
      nonce: buildAeadNonce(this.noncePrefix, seq),
      ciphertext: frame.subarray(ENCRYPTED_HEADER_LEN),
      seq,
    };
  }

  decrypt(frame: Uint8Array): Uint8Array {
    const { header, nonce, ciphertext, seq } = this.validateFrameHeader(frame);

    let inner: Uint8Array;
    try {
      inner = chacha20poly1305(this.key, nonce, header).decrypt(ciphertext);
    } catch {
      throw new ProtocolEngineError('unauthenticated', 'AEAD authentication failed');
    }

    const plaintext = decodeInnerPayloadSync(inner);

    // Advance counter strictly AFTER AEAD verification and codec decoding succeed.
    this.expectedSeq = seq + 1n;
    return plaintext;
  }

  async decryptAsync(frame: Uint8Array): Promise<Uint8Array> {
    const { header, nonce, ciphertext, seq } = this.validateFrameHeader(frame);

    if (frame.length >= CRYPTO_WORKER_THRESHOLD_BYTES) {
      const workerCall = cryptoWorkerBridge.call({
        op: 'decrypt',
        key: this.key,
        nonce,
        aad: header,
        ciphertext,
        maxDecompressedBytes: MAX_DECOMPRESSED_BYTES,
      });
      if (workerCall) {
        try {
          const plaintext = await workerCall;
          this.expectedSeq = seq + 1n;
          return plaintext;
        } catch (err) {
          if (err instanceof ProtocolEngineError) throw err;
          // Graceful main-thread fallback if worker crashed or failed to initialize.
        }
      }
    }

    let inner: Uint8Array;
    try {
      inner = chacha20poly1305(this.key, nonce, header).decrypt(ciphertext);
    } catch {
      throw new ProtocolEngineError('unauthenticated', 'AEAD authentication failed');
    }

    const plaintext = await decodeInnerPayloadAsync(inner);
    this.expectedSeq = seq + 1n;
    return plaintext;
  }

  decryptJson<T = unknown>(frame: Uint8Array): T {
    const plaintext = this.decrypt(frame);
    return JSON.parse(bytesToUtf8(plaintext)) as T;
  }

  async decryptJsonAsync<T = unknown>(frame: Uint8Array): Promise<T> {
    const plaintext = await this.decryptAsync(frame);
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

  encryptAsync(plaintext: Uint8Array): Promise<Uint8Array> {
    return this.send.encryptAsync(plaintext);
  }

  decrypt(frame: Uint8Array): Uint8Array {
    return this.recv.decrypt(frame);
  }

  decryptAsync(frame: Uint8Array): Promise<Uint8Array> {
    return this.recv.decryptAsync(frame);
  }

  encryptJson(value: unknown): Uint8Array {
    return this.send.encryptJson(value);
  }

  encryptJsonAsync(value: unknown): Promise<Uint8Array> {
    return this.send.encryptJsonAsync(value);
  }

  decryptJson<T = unknown>(frame: Uint8Array): T {
    return this.recv.decryptJson<T>(frame);
  }

  decryptJsonAsync<T = unknown>(frame: Uint8Array): Promise<T> {
    return this.recv.decryptJsonAsync<T>(frame);
  }
}

// --- Passphrase-Encrypted Profile Backup (`cliora-mobile-backup-v1`, PBKDF2-HMAC-SHA256 + ChaCha20-Poly1305) ---

export const PROFILE_BACKUP_FORMAT = 'cliora-mobile-backup-v1';
export const PROFILE_BACKUP_KDF = 'pbkdf2-hmac-sha256';
export const PROFILE_BACKUP_CIPHER = 'chacha20poly1305';
export const PROFILE_BACKUP_PBKDF2_ITERATIONS = 210_000;
export const PROFILE_BACKUP_MIN_ITERATIONS = 100_000;
export const PROFILE_BACKUP_MAX_ITERATIONS = 1_000_000;
export const PROFILE_BACKUP_MIN_PASSPHRASE_LEN = 8;
export const PROFILE_BACKUP_MAX_PASSPHRASE_LEN = 1024;
const PROFILE_BACKUP_SALT_LEN = 16;
const PROFILE_BACKUP_NONCE_LEN = 12;
const PROFILE_BACKUP_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

interface EncryptedProfileBackupEnvelope {
  format: string;
  kdf: string;
  iterations: number;
  cipher: string;
  salt_b64: string;
  nonce_b64: string;
  ciphertext_b64: string;
}

function backupAadBytes(iterations: number): Uint8Array {
  return utf8ToBytes(
    `${PROFILE_BACKUP_FORMAT}:${PROFILE_BACKUP_KDF}:${iterations}:${PROFILE_BACKUP_CIPHER}`,
  );
}

/**
 * Encrypt raw plaintext bytes into a `cliora-mobile-backup-v1` JSON envelope using explicit
 * salt and nonce (matching Rust `storage::encrypt_profile_backup_with_params` bit-for-bit).
 */
export function encryptProfileBackupWithParams(
  plaintext: Uint8Array,
  passphrase: string,
  salt: Uint8Array,
  nonce: Uint8Array,
  iterations = PROFILE_BACKUP_PBKDF2_ITERATIONS,
): string {
  if (
    !Number.isInteger(iterations) ||
    iterations < PROFILE_BACKUP_MIN_ITERATIONS ||
    iterations > PROFILE_BACKUP_MAX_ITERATIONS
  ) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Unsupported PBKDF2 iteration count: ${iterations}`,
    );
  }
  if (salt.length !== PROFILE_BACKUP_SALT_LEN) {
    throw new ProtocolEngineError('invalid_request', 'Backup salt must be 16 bytes');
  }
  if (nonce.length !== PROFILE_BACKUP_NONCE_LEN) {
    throw new ProtocolEngineError('invalid_request', 'Backup nonce must be 12 bytes');
  }

  const key = pbkdf2(sha256, utf8ToBytes(passphrase), salt, { c: iterations, dkLen: 32 });
  const aad = backupAadBytes(iterations);
  const ciphertext = chacha20poly1305(key, nonce, aad).encrypt(plaintext);
  key.fill(0);

  const envelope: EncryptedProfileBackupEnvelope = {
    format: PROFILE_BACKUP_FORMAT,
    kdf: PROFILE_BACKUP_KDF,
    iterations,
    cipher: PROFILE_BACKUP_CIPHER,
    salt_b64: encodeBase64(salt),
    nonce_b64: encodeBase64(nonce),
    ciphertext_b64: encodeBase64(ciphertext),
  };
  return JSON.stringify(envelope);
}

/** Encrypt raw plaintext bytes into a `cliora-mobile-backup-v1` JSON envelope with CSPRNG salt & nonce. */
export function encryptProfileBackupBytes(
  plaintext: Uint8Array,
  passphrase: string,
  iterations = PROFILE_BACKUP_PBKDF2_ITERATIONS,
): string {
  const passBytes = utf8ToBytes(passphrase);
  if (
    Array.from(passphrase).length < PROFILE_BACKUP_MIN_PASSPHRASE_LEN ||
    passphrase.trim().length === 0
  ) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Passphrase must be at least ${PROFILE_BACKUP_MIN_PASSPHRASE_LEN} characters`,
    );
  }
  if (passBytes.length > PROFILE_BACKUP_MAX_PASSPHRASE_LEN) {
    throw new ProtocolEngineError('invalid_request', 'Passphrase exceeds maximum allowed length');
  }
  const salt = randomBytes(PROFILE_BACKUP_SALT_LEN);
  const nonce = randomBytes(PROFILE_BACKUP_NONCE_LEN);
  return encryptProfileBackupWithParams(plaintext, passphrase, salt, nonce, iterations);
}

/** Decrypt and authenticate a `cliora-mobile-backup-v1` JSON envelope. */
export function decryptProfileBackupBytes(envelopeJson: string, passphrase: string): Uint8Array {
  const trimmed = envelopeJson.trim();
  if (!trimmed || utf8ToBytes(trimmed).length > PROFILE_BACKUP_MAX_PAYLOAD_BYTES) {
    throw new ProtocolEngineError(
      'invalid_request',
      'Backup payload is empty or exceeds maximum allowed size',
    );
  }
  const passBytes = utf8ToBytes(passphrase);
  if (!passphrase || passBytes.length > PROFILE_BACKUP_MAX_PASSPHRASE_LEN) {
    throw new ProtocolEngineError('unauthenticated', 'Invalid backup passphrase');
  }

  let envelope: Partial<EncryptedProfileBackupEnvelope>;
  try {
    envelope = JSON.parse(trimmed) as Partial<EncryptedProfileBackupEnvelope>;
  } catch (err) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Malformed encrypted backup JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new ProtocolEngineError('invalid_request', 'Malformed encrypted backup envelope');
  }
  if (envelope.format !== PROFILE_BACKUP_FORMAT) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Unsupported backup format '${String(envelope.format ?? '')}'`,
    );
  }
  if (envelope.kdf !== PROFILE_BACKUP_KDF) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Unsupported backup KDF '${String(envelope.kdf ?? '')}'`,
    );
  }
  if (envelope.cipher !== PROFILE_BACKUP_CIPHER) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Unsupported backup cipher '${String(envelope.cipher ?? '')}'`,
    );
  }
  const iterations = envelope.iterations;
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < PROFILE_BACKUP_MIN_ITERATIONS ||
    iterations > PROFILE_BACKUP_MAX_ITERATIONS
  ) {
    throw new ProtocolEngineError(
      'invalid_request',
      `Unsupported backup PBKDF2 iterations ${String(iterations)}`,
    );
  }

  let salt: Uint8Array;
  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    salt = decodeBase64(String(envelope.salt_b64 ?? '').trim());
  } catch {
    throw new ProtocolEngineError('invalid_request', 'Invalid backup salt base64');
  }
  if (salt.length < PROFILE_BACKUP_SALT_LEN || salt.length > 64) {
    throw new ProtocolEngineError('invalid_request', 'Invalid backup salt length');
  }
  try {
    nonce = decodeBase64(String(envelope.nonce_b64 ?? '').trim());
  } catch {
    throw new ProtocolEngineError('invalid_request', 'Invalid backup nonce base64');
  }
  if (nonce.length !== PROFILE_BACKUP_NONCE_LEN) {
    throw new ProtocolEngineError('invalid_request', 'Invalid backup nonce length');
  }
  try {
    ciphertext = decodeBase64(String(envelope.ciphertext_b64 ?? '').trim());
  } catch {
    throw new ProtocolEngineError('invalid_request', 'Invalid backup ciphertext base64');
  }
  if (ciphertext.length < AEAD_TAG_LEN) {
    throw new ProtocolEngineError('invalid_request', 'Backup ciphertext is truncated');
  }

  const key = pbkdf2(sha256, passBytes, salt, { c: iterations, dkLen: 32 });
  const aad = backupAadBytes(iterations);
  try {
    return chacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch {
    throw new ProtocolEngineError(
      'unauthenticated',
      'Wrong passphrase or corrupted encrypted backup',
    );
  } finally {
    key.fill(0);
  }
}
