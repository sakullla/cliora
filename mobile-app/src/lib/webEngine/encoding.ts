/**
 * Binary, Base64/Base64url, Hex, UTF-8, and length-prefixed framing helpers
 * matching `mobile-protocol` byte-for-byte with zero `crypto.subtle` or Node-only dependencies.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function utf8ToBytes(value: string): Uint8Array {
  return textEncoder.encode(value);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function randomBytes(length: number): Uint8Array {
  if (length <= 0) return new Uint8Array(0);
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Cryptographically secure random generator (crypto.getRandomValues) is unavailable');
  }
  const out = new Uint8Array(length);
  // Web Crypto getRandomValues limits single calls to 65,536 bytes.
  const MAX_CHUNK = 65_536;
  for (let offset = 0; offset < length; offset += MAX_CHUNK) {
    cryptoObj.getRandomValues(out.subarray(offset, Math.min(length, offset + MAX_CHUNK)));
  }
  return out;
}

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array, upper = false): string {
  const alphabet = upper ? '0123456789ABCDEF' : '0123456789abcdef';
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    out += alphabet[b >>> 4] + alphabet[b & 0x0f];
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_ALPHABET[(n >>> 18) & 63] +
      B64_ALPHABET[(n >>> 12) & 63] +
      B64_ALPHABET[(n >>> 6) & 63] +
      B64_ALPHABET[n & 63];
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      B64_ALPHABET[(n >>> 18) & 63] +
      B64_ALPHABET[(n >>> 12) & 63] +
      B64_ALPHABET[(n >>> 6) & 63] +
      '=';
  }
  return out;
}

export function decodeBase64(input: string): Uint8Array {
  const s = input.trim();
  if (s.length === 0) return new Uint8Array(0);
  if (s.length % 4 !== 0) {
    throw new Error('Invalid base64 length');
  }
  let pad = 0;
  if (s.endsWith('==')) pad = 2;
  else if (s.endsWith('=')) pad = 1;

  const outLen = (s.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outOffset = 0;

  for (let i = 0; i < s.length; i += 4) {
    const c0 = s.charCodeAt(i);
    const c1 = s.charCodeAt(i + 1);
    const c2 = s.charCodeAt(i + 2);
    const c3 = s.charCodeAt(i + 3);

    const v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
    const isLast = i + 4 === s.length;
    const v2 = isLast && pad === 2 && c2 === 61 ? 0 : c2 < 128 ? B64_LOOKUP[c2] : -1;
    const v3 = isLast && pad >= 1 && c3 === 61 ? 0 : c3 < 128 ? B64_LOOKUP[c3] : -1;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error('Invalid base64 character');
    }

    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outOffset < outLen) out[outOffset++] = (n >>> 16) & 0xff;
    if (outOffset < outLen) out[outOffset++] = (n >>> 8) & 0xff;
    if (outOffset < outLen) out[outOffset++] = n & 0xff;
  }

  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(input: string): Uint8Array {
  const s = input.trim();
  if (s.length === 0) return new Uint8Array(0);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) {
    throw new Error('Invalid base64url character');
  }
  const rem = s.length % 4;
  if (rem === 1) {
    throw new Error('Invalid base64url length');
  }
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + (rem === 0 ? '' : '='.repeat(4 - rem));
  return decodeBase64(padded);
}

export function decodeFixedBase64(b64: string, expectedLen: number, label = 'key'): Uint8Array {
  const bytes = decodeBase64(b64);
  if (bytes.length !== expectedLen) {
    throw new Error(`Invalid ${label} length: expected ${expectedLen} bytes, got ${bytes.length}`);
  }
  return bytes;
}

export function encodeU16BE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error(`u16 out of range: ${value}`);
  }
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

export function decodeU16BE(bytes: Uint8Array, offset = 0): number {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
}

export function encodeU32BE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`u32 out of range: ${value}`);
  }
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

export function encodeU64BE(value: number | bigint): Uint8Array {
  const v = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  if (v < 0n || v > 0xffffffffffffffffn) {
    throw new Error(`u64 out of range: ${value}`);
  }
  const out = new Uint8Array(8);
  let cur = v;
  for (let i = 7; i >= 0; i -= 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

export function decodeU64BE(bytes: Uint8Array, offset = 0): bigint {
  let out = 0n;
  for (let i = 0; i < 8; i += 1) {
    out = (out << 8n) | BigInt(bytes[offset + i]);
  }
  return out;
}

export function pushLpBytes(parts: Uint8Array[], bytes: Uint8Array): void {
  parts.push(encodeU32BE(bytes.length), bytes);
}

export function pushLpStr(parts: Uint8Array[], value: string): void {
  pushLpBytes(parts, utf8ToBytes(value));
}

export function pushOptStr(parts: Uint8Array[], value: string | null | undefined): void {
  if (value !== null && value !== undefined) {
    parts.push(new Uint8Array([1]));
    pushLpStr(parts, value);
  } else {
    parts.push(new Uint8Array([0]));
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function unixNowSecs(): number {
  return Math.floor(Date.now() / 1000);
}
