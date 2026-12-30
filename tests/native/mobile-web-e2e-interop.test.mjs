import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  buildPairRequest,
  buildRelayRegister,
  bytesToHex,
  bytesToUtf8,
  canonicalPairRequestTranscript,
  computeAuthDigest,
  computeRelayRegisterMac,
  computeTranscriptHash,
  constantTimeEqual,
  decodeBase64,
  decodePairingTicket,
  decodeRelayFrame,
  decryptProfileBackupBytes,
  deriveSessionMaterial,
  encodeBase64,
  encodeBase64Url,
  encodePairingUri,
  encodeRelayFrame,
  encryptProfileBackupWithParams,
  hexToBytes,
  inspectPairingTicket,
  issuePairingTicket,
  MemoryStorage,
  parseWebHashLaunchParams,
  redeemPairingShortCode,
  signPairResponse,
  utf8ToBytes,
  verifyPairResponse,
  WebClientHandshake,
  WebCompanionEngine,
  WebIdentityKeyPair,
  WebPublicIdentity,
  WebServerHandshake,
  WebSessionCipher,
} from '../../mobile-app/src/lib/webEngine/index.ts';
import { hmac } from '../../mobile-app/node_modules/@noble/hashes/hmac.js';
import { sha256 } from '../../mobile-app/node_modules/@noble/hashes/sha2.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const MOBILE_APP_DIR = path.join(REPO_ROOT, 'mobile-app');
const MOBILE_DIST_DIR = path.join(MOBILE_APP_DIR, 'dist');
const MOBILE_RELAY_MANIFEST = path.join(REPO_ROOT, 'mobile-relay', 'Cargo.toml');

// ---------------------------------------------------------------------------
// Golden cross-language protocol vectors generated directly by Rust `mobile-protocol`
// (`IdentityKeyPair`, `PairingTicket`, `PairRequest`, `PairResponse`,
//  `ClientHandshake`/`ServerHandshake`, `RelayRegister`, `RelayFrame`).
// ---------------------------------------------------------------------------

const RUST_PROTOCOL_VECTORS = {
  hostSeedHex: '1111111111111111111111111111111111111111111111111111111111111111',
  deviceSeedHex: '2222222222222222222222222222222222222222222222222222222222222222',
  hostPubB64: '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=',
  hostId: '10ba682c8ad13513971e8b56881aab8b',
  hostFingerprint: '10BA-682C-8AD1-3513',
  devicePubB64: 'oJql9HpnWYAv+VX43C0qFKXJnSO+l/hkEn/5ODRVpPA=',
  deviceId: '1325b850c2871916eae203f0efc3c898',
  deviceFingerprint: '1325-B850-C287-1916',
  testMsgUtf8: 'cliora-remote-v2:interop-kat-msg',
  hostSigTestMsgB64:
    'EwyCJ+6ZeeiSQJIUlO0xKh9083P6ww9wEbJ4+tjFwD0DnPmrB4KkNLfEb7O8kISraamG3ObpP+3wPYCQ6RnwDA==',
  roomId: 'room-interop-kat',
  serverSecretUtf8: 'interop-relay-master-secret-2026',
  roomTokenB64: '6StmG3330KwReqKgDNcV5t4m8d4vTSVM03H8/CARzNI=',
  ticket: {
    version: 2,
    ticket_id: '4070912b3f699e0d5b1367b4a573fc13',
    host_id: '10ba682c8ad13513971e8b56881aab8b',
    host_name: 'Studio Desktop Kat',
    host_pubkey_b64: '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=',
    pairing_secret_b64: 'Wo+rBZ+c9QumTflb7FpVft65eRctaLY8xs6Q6o4CcDQ=',
    endpoints: [
      { kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 },
      { kind: 'tunnel', url: 'wss://studio.trycloudflare.com/ws', priority: 30 },
      { kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 },
    ],
    relay_room_id: 'room-interop-kat',
    relay_room_token_b64: '6StmG3330KwReqKgDNcV5t4m8d4vTSVM03H8/CARzNI=',
    issued_at: 1700000000,
    expires_at: 1700000300,
    host_signature_b64:
      'AKN2eaKUFa38nSzlMxpYYk/Dmhe+VdW9YjbzLEVJlTGZcwdkdU9+gInLbbHUXaUUKQcm3xKHex8SABoVXcnCBA==',
  },
  ticketB64Url:
    'eyJ2ZXJzaW9uIjoyLCJ0aWNrZXRfaWQiOiI0MDcwOTEyYjNmNjk5ZTBkNWIxMzY3YjRhNTczZmMxMyIsImhvc3RfaWQiOiIxMGJhNjgyYzhhZDEzNTEzOTcxZThiNTY4ODFhYWI4YiIsImhvc3RfbmFtZSI6IlN0dWRpbyBEZXNrdG9wIEthdCIsImhvc3RfcHVia2V5X2I2NCI6IjBFcXlNblFydEtzNkUyaTlSaFhrNXRBaVNyY2FBV3V2aFNDak1zbDNoemM9IiwicGFpcmluZ19zZWNyZXRfYjY0IjoiV28rckJaK2M5UXVtVGZsYjdGcFZmdDY1ZVJjdGFMWTh4czZRNm80Q2NEUT0iLCJlbmRwb2ludHMiOlt7ImtpbmQiOiJsYW4iLCJ1cmwiOiJ3czovLzE5Mi4xNjguMS41MDozNzIxOS93cyIsInByaW9yaXR5IjoxMH0seyJraW5kIjoidHVubmVsIiwidXJsIjoid3NzOi8vc3R1ZGlvLnRyeWNsb3VkZmxhcmUuY29tL3dzIiwicHJpb3JpdHkiOjMwfSx7ImtpbmQiOiJyZWxheSIsInVybCI6IndzczovL3JlbGF5LmV4YW1wbGUuY29tL3dzIiwicHJpb3JpdHkiOjQwfV0sInJlbGF5X3Jvb21faWQiOiJyb29tLWludGVyb3Ata2F0IiwicmVsYXlfcm9vbV90b2tlbl9iNjQiOiI2U3RtRzMzMzBLd1JlcUtnRE5jVjV0NG04ZDR2VFNWTTAzSDgvQ0FSek5JPSIsImlzc3VlZF9hdCI6MTcwMDAwMDAwMCwiZXhwaXJlc19hdCI6MTcwMDAwMDMwMCwiaG9zdF9zaWduYXR1cmVfYjY0IjoiQUtOMmVhS1VGYTM4blN6bE14cFlZay9EbWhlK1ZkVzlZamJ6TEVWSmxUR1pjd2RrZFU5K2dJbkxiYkhVWGFVVUtRY20zeEtIZXg4U0FCb1ZYY25DQkE9PSJ9',
  deviceEphX25519PubB64: 'MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM=',
  pairReq: {
    protocol: 'cliora-remote-v2',
    ticket_id: '4070912b3f699e0d5b1367b4a573fc13',
    device_pubkey_b64: 'oJql9HpnWYAv+VX43C0qFKXJnSO+l/hkEn/5ODRVpPA=',
    device_ephemeral_x25519_b64: 'MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM=',
    device_name: 'Mobile Web Safari',
    platform: 'web',
    mac_b64: 'qSks+b2eQzxjhjyAMHk1rvbCkS203YG8AxsBNHqnZjA=',
    device_signature_b64:
      'lGutvOElt3BM7wfi3R5QpJp5kOLukwIFKzGwvWFbCzWyqtUz3wmx6zfAdVtcmkQVCVM7rO4F6B50ddJYg1r3CQ==',
  },
  pairResp: {
    protocol: 'cliora-remote-v2',
    ticket_id: '4070912b3f699e0d5b1367b4a573fc13',
    host_id: '10ba682c8ad13513971e8b56881aab8b',
    host_name: 'Studio Desktop Kat',
    host_pubkey_b64: '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=',
    device_id: '1325b850c2871916eae203f0efc3c898',
    permission: 'control',
    endpoints: [
      { kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 },
      { kind: 'tunnel', url: 'wss://studio.trycloudflare.com/ws', priority: 30 },
      { kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 },
    ],
    relay_room_id: 'room-interop-kat',
    paired_at: 1700000010,
    host_signature_b64:
      'hZw/dV84j/4ApDg0TUQbX0kgcQ2hQCiC646r+34Jew5t0itlzKqQEdpnj2vIIcY064CjDZsxaHdZsNpme7oaDg==',
  },
  relayMac: 'Z5/oX3R9Ma+n1UEqIGZpUIR+weZGFu954X8qiVEzVz0=',
  relayRegFrameB64:
    'AXsicHJvdG9jb2wiOiJjbGlvcmEtcmVtb3RlLXYyIiwicm9vbV9pZCI6InJvb20taW50ZXJvcC1rYXQiLCJyb2xlIjoiY2xpZW50IiwiY29ubl9pZCI6ImNvbm4td2ViLTEiLCJzZXNzaW9uX2Vwb2NoIjowLCJ0aW1lc3RhbXAiOjE3MDAwMDAwMjAsIm5vbmNlX2I2NCI6ImJtOXVZMlV0Y21Wc1lYa3RhMkYwIiwiYXV0aF9tYWNfYjY0IjoiWjUvb1gzUjlNYStuMVVFcUlHWnBVSVIrd2VaR0Z1OTU0WDhxaVZFelZ6MD0ifQ==',
  relayRegisteredFrameB64:
    'Ansicm9vbV9pZCI6InJvb20taW50ZXJvcC1rYXQiLCJyb2xlIjoiY2xpZW50IiwiY29ubl9pZCI6ImNvbm4td2ViLTEiLCJob3N0X29ubGluZSI6dHJ1ZX0=',
  relayFwdFrameB64: 'AwAKY29ubi13ZWItMQIB3q2+7w==',
  relayErrFrameB64: 'CnsiY29kZSI6ImF1dGhfZmFpbGVkIiwibWVzc2FnZSI6ImJhZCBtYWMifQ==',
  clientHello: {
    protocol: 'cliora-remote-v2',
    device_id: '1325b850c2871916eae203f0efc3c898',
    device_pubkey_b64: 'oJql9HpnWYAv+VX43C0qFKXJnSO+l/hkEn/5ODRVpPA=',
    client_ephemeral_pub_b64: 'GLgEfDaQVnN1AZv4vWQSTeklUyKcDWL1M6YDtUz7wRM=',
    client_nonce_b64: 'iUE3ir5SArwZgk8rhhS+n8GvtGqfRBFJr8CPvUXNIeo=',
    timestamp: 1700000030,
  },
  serverHello: {
    protocol: 'cliora-remote-v2',
    host_id: '10ba682c8ad13513971e8b56881aab8b',
    host_pubkey_b64: '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=',
    server_ephemeral_pub_b64: 'ibnzs46rTQfcU/VF6CTnIY+v3yMj4UTWzgfLJubLaEs=',
    server_nonce_b64: 'PbYZK5UUYCczorKa0id8gMCiZVumk1I6KipKHn5nCio=',
    permission: 'control',
    allow_persistent_rules: false,
    host_signature_b64:
      'yJE40rABVQdtc4F6m0Fkc/pmp7WBN/M2ihoHdWC57p7PIX1QI3jw1QPAwaAOxzrC3G9m9j9SVG/TtzdAjp3ABw==',
  },
  clientFinish: {
    device_signature_b64:
      'QoXY6RQ7FiWCex3FXvQ6RfmwooWkxGPFMc3BjpUZ9inuOIybE3bZa0pMpy648xQj0qz5OACbTiRvLy9JHN+3Bg==',
  },
};

function deriveRoomTokenTs(serverSecretUtf8, roomId) {
  return hmac(
    sha256,
    utf8ToBytes(serverSecretUtf8),
    utf8ToBytes(`cliora-relay-room-token-v1:${roomId}`),
  );
}

// ---------------------------------------------------------------------------
// Helpers for OpenSSL (`node:crypto`) DER wrapping of raw Ed25519/X25519 keys
// ---------------------------------------------------------------------------

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function opensslEd25519Private(seed32) {
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]),
    format: 'der',
    type: 'pkcs8',
  });
}

function opensslEd25519Public(pub32) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pub32)]),
    format: 'der',
    type: 'spki',
  });
}

function opensslX25519Private(scalar32) {
  return crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(scalar32)]),
    format: 'der',
    type: 'pkcs8',
  });
}

function opensslX25519Public(pub32) {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(pub32)]),
    format: 'der',
    type: 'spki',
  });
}

function opensslEncryptFrame(key, noncePrefix, directionByte, seqBigInt, plaintext, codecByte = 0x00) {
  const inner =
    codecByte === 0x01
      ? Buffer.concat([Buffer.from([0x01]), zlib.deflateRawSync(plaintext)])
      : Buffer.concat([Buffer.from([0x00]), plaintext]);
  const header = Buffer.alloc(10);
  header[0] = 0x02;
  header[1] = directionByte;
  header.writeBigUInt64BE(seqBigInt, 2);

  const nonce = Buffer.alloc(12);
  Buffer.from(noncePrefix).copy(nonce, 0);
  nonce.writeBigUInt64BE(seqBigInt, 4);

  const cipher = crypto.createCipheriv('chacha20-poly1305', Buffer.from(key), nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(header, { plaintextLength: inner.length });
  const ct = Buffer.concat([cipher.update(inner), cipher.final()]);
  const tag = cipher.getAuthTag();
  return new Uint8Array(Buffer.concat([header, ct, tag]));
}

function opensslDecryptFrame(key, noncePrefix, expectedDirectionByte, expectedSeqBigInt, frameBytes) {
  const buf = Buffer.from(frameBytes);
  assert.ok(buf.length >= 27, 'frame shorter than header + codec + tag');
  assert.equal(buf[0], 0x02);
  assert.equal(buf[1], expectedDirectionByte);
  assert.equal(buf.readBigUInt64BE(2), expectedSeqBigInt);

  const header = buf.subarray(0, 10);
  const ct = buf.subarray(10, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);

  const nonce = Buffer.alloc(12);
  Buffer.from(noncePrefix).copy(nonce, 0);
  nonce.writeBigUInt64BE(expectedSeqBigInt, 4);

  const decipher = crypto.createDecipheriv('chacha20-poly1305', Buffer.from(key), nonce, {
    authTagLength: 16,
  });
  decipher.setAAD(header, { plaintextLength: ct.length });
  decipher.setAuthTag(tag);
  const inner = Buffer.concat([decipher.update(ct), decipher.final()]);
  assert.ok(inner.length >= 1, 'v2 inner payload must include 1B codec byte');
  const codec = inner[0];
  const body = inner.subarray(1);
  if (codec === 0x00) return body;
  if (codec === 0x01) return zlib.inflateRawSync(body);
  throw new Error(`Unexpected v2 codec byte: ${codec}`);
}

// ---------------------------------------------------------------------------
// Helpers for locating & spawning the real Rust `cliora-mobile-relay` binary
// ---------------------------------------------------------------------------

function resolveRelayBinary() {
  const exe = process.platform === 'win32' ? 'cliora-mobile-relay.exe' : 'cliora-mobile-relay';
  if (process.env.CLIORA_RELAY_BIN && fs.existsSync(process.env.CLIORA_RELAY_BIN)) {
    return process.env.CLIORA_RELAY_BIN;
  }

  const candidatePaths = [
    path.join(REPO_ROOT, 'mobile-relay', 'target', 'debug', exe),
    path.join(REPO_ROOT, 'mobile-relay', 'target', 'release', exe),
  ];

  let hasCargo = false;
  try {
    const metaRaw = execFileSync(
      'cargo',
      ['metadata', '--manifest-path', MOBILE_RELAY_MANIFEST, '--no-deps', '--format-version', '1'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    hasCargo = true;
    const meta = JSON.parse(metaRaw);
    if (meta.target_directory) {
      candidatePaths.unshift(
        path.join(meta.target_directory, 'debug', exe),
        path.join(meta.target_directory, 'release', exe),
      );
    }
  } catch {
    hasCargo = false;
  }

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (hasCargo) {
    try {
      execFileSync(
        'cargo',
        ['build', '--manifest-path', MOBILE_RELAY_MANIFEST, '--bin', 'cliora-mobile-relay'],
        { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      for (const candidate of candidatePaths) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Fall through if local default rustc toolchain differs from crate MSRV.
    }
  }

  return null;
}

async function spawnRelayProcess(binPath, args) {
  const child = spawn(binPath, args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrBuf = '';
  const listeningAddr = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Timed out waiting for cliora-mobile-relay to listen. stderr:\n${stderrBuf}`));
    }, 8000);

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/(?:listening on |bind=|"bind":")(127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `cliora-mobile-relay exited early (code=${code}, signal=${signal}). stderr:\n${stderrBuf}`,
        ),
      );
    });
  });

  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  return { child, listeningAddr, stop };
}

function sendRawHttpRequest(host, port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const chunks = [];
    socket.setTimeout(5000);
    socket.on('connect', () => {
      socket.write(rawRequest);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Raw HTTP request timed out'));
    });
    socket.on('error', reject);
  });
}

function openNodeWebSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const queue = [];
    const waiters = [];
    let closed = false;

    ws.onmessage = (ev) => {
      const data =
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ev.data instanceof Uint8Array
            ? ev.data
            : null;
      const waiter = waiters.shift();
      if (waiter) waiter({ type: 'message', data });
      else queue.push({ type: 'message', data });
    };
    ws.onclose = (ev) => {
      closed = true;
      const item = { type: 'close', code: ev.code, reason: ev.reason };
      while (waiters.length > 0) waiters.shift()(item);
      queue.push(item);
    };
    ws.onopen = () => {
      resolve({
        ws,
        sendBinary(bytes) {
          ws.send(bytes);
        },
        next(timeoutMs = 5000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (closed) return Promise.resolve({ type: 'close', code: 1000, reason: '' });
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(onItem);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`Timed out waiting for WS frame on ${url}`));
            }, timeoutMs);
            const onItem = (item) => {
              clearTimeout(timer);
              res(item);
            };
            waiters.push(onItem);
          });
        },
        close() {
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      });
    };
    ws.onerror = (err) => reject(err instanceof Error ? err : new Error(`WS error connecting ${url}`));
  });
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency RFC 6455 binary WebSocket server for single-port HTTP+WS tests
// ---------------------------------------------------------------------------

function createMinimalBinaryWsServer(httpServer, onBinaryConnection) {
  const sockets = new Set();

  function buildServerFrame(opcode, payloadBytes) {
    const payload = Buffer.from(payloadBytes);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  httpServer.on('upgrade', (req, socket, head) => {
    const reqPath = (req.url || '/').split('?')[0];
    const wsKey = req.headers['sec-websocket-key'];
    if (reqPath !== '/ws' || typeof wsKey !== 'string') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);
    sockets.add(socket);

    let rxBuf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragChunks = [];
    let fragOpcode = null;

    const peer = {
      onBinary: null,
      onClose: null,
      sendBinary(bytes) {
        if (!socket.destroyed) {
          socket.write(buildServerFrame(0x02, bytes));
        }
      },
      close() {
        if (!socket.destroyed) {
          try {
            socket.write(buildServerFrame(0x08, Buffer.alloc(0)));
          } catch {
            // ignore
          }
          socket.end();
        }
      },
    };

    onBinaryConnection(peer);

    function drainFrames() {
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (rxBuf.length < offset + maskLen + payloadLen) return;

        const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
        const rawPayload = rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);

        const payload = Buffer.alloc(payloadLen);
        if (maskKey) {
          for (let i = 0; i < payloadLen; i += 1) {
            payload[i] = rawPayload[i] ^ maskKey[i & 3];
          }
        } else {
          rawPayload.copy(payload);
        }

        if (opcode === 0x08) {
          peer.close();
          return;
        }
        if (opcode === 0x09) {
          if (!socket.destroyed) socket.write(buildServerFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x0a) continue;

        if (opcode === 0x01) {
          // Strict binary-only enforcement (mirrors `server.rs` rejecting text frames).
          peer.close();
          return;
        }

        if (opcode === 0x02) {
          if (fin) {
            peer.onBinary?.(new Uint8Array(payload));
          } else {
            fragOpcode = 0x02;
            fragChunks = [payload];
          }
        } else if (opcode === 0x00 && fragOpcode === 0x02) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = [];
            fragOpcode = null;
            peer.onBinary?.(new Uint8Array(full));
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      drainFrames();
    });
    socket.on('close', () => {
      sockets.delete(socket);
      peer.onClose?.();
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
    if (rxBuf.length > 0) drainFrames();
  });

  return {
    closeAll() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Byte-for-byte interop with Rust `mobile-protocol` golden vectors
// ---------------------------------------------------------------------------

test('Pure-TS webEngine matches Rust mobile-protocol golden vectors byte-for-byte', () => {
  const v = RUST_PROTOCOL_VECTORS;

  // Identity derivation & deterministic RFC 8032 Ed25519 signatures
  const hostKp = WebIdentityKeyPair.fromSecretBytes(hexToBytes(v.hostSeedHex));
  const deviceKp = WebIdentityKeyPair.fromSecretBytes(hexToBytes(v.deviceSeedHex));
  assert.equal(hostKp.publicIdentity().toB64(), v.hostPubB64);
  assert.equal(hostKp.publicIdentity().hostId(), v.hostId);
  assert.equal(hostKp.publicIdentity().fingerprint(), v.hostFingerprint);
  assert.equal(deviceKp.publicIdentity().toB64(), v.devicePubB64);
  assert.equal(deviceKp.publicIdentity().deviceId(), v.deviceId);
  assert.equal(deviceKp.publicIdentity().fingerprint(), v.deviceFingerprint);
  assert.equal(hostKp.signB64(utf8ToBytes(v.testMsgUtf8)), v.hostSigTestMsgB64);
  hostKp.publicIdentity().verifyB64(utf8ToBytes(v.testMsgUtf8), v.hostSigTestMsgB64);

  // Relay room token derivation matches Rust `derive_room_token`
  const tsRoomToken = deriveRoomTokenTs(v.serverSecretUtf8, v.roomId);
  assert.equal(encodeBase64(tsRoomToken), v.roomTokenB64);

  // Rust-signed PairingTicket decodes identically from `cliora-pair://v2/...` and Web `#pair=...`
  const nativeUri = `cliora-pair://v2/${v.ticketB64Url}`;
  const webUrl = `https://studio.trycloudflare.com/#pair=${v.ticketB64Url}&session=acp%2D99&kind=acp`;
  const decodedNative = decodePairingTicket(nativeUri, 1700000100);
  const decodedWeb = decodePairingTicket(webUrl, 1700000100);
  assert.deepEqual(decodedNative, v.ticket);
  assert.deepEqual(decodedWeb, v.ticket);
  // Expiry & tamper enforcement against Rust-signed ticket
  assert.throws(() => decodePairingTicket(webUrl, 1700000301), { code: 'pairing_expired' });
  const tamperedRustTicket = { ...v.ticket, host_name: 'Tampered Host' };
  const tamperedWebUrl = `https://studio.trycloudflare.com/#pair=${encodeBase64Url(utf8ToBytes(JSON.stringify(tamperedRustTicket)))}`;
  assert.throws(() => decodePairingTicket(tamperedWebUrl, 1700000100), { code: 'pairing_invalid' });
  const preview = inspectPairingTicket(webUrl, 1700000100);
  assert.equal(preview.hostId, v.hostId);
  assert.equal(preview.hostFingerprint, v.hostFingerprint);
  assert.equal(preview.relayRoomId, v.roomId);
  assert.equal(preview.hasRelayToken, true);

  // PairRequest built by TS matches Rust `PairRequest::build` MAC & Ed25519 signature byte-for-byte
  const tsPairReq = buildPairRequest(
    decodedWeb,
    deviceKp,
    decodeBase64(v.deviceEphX25519PubB64),
    'Mobile Web Safari',
    'web',
  );
  assert.deepEqual(tsPairReq, v.pairReq);

  // PairResponse signed by TS matches Rust `PairResponse::sign` byte-for-byte & verifies Rust receipt
  const tsPairResp = signPairResponse(
    hostKp,
    v.ticket.ticket_id,
    v.ticket.host_name,
    deviceKp.publicIdentity(),
    'control',
    v.ticket.endpoints,
    v.roomId,
    1700000010,
  );
  assert.equal(tsPairResp.host_signature_b64, v.pairResp.host_signature_b64);
  verifyPairResponse(v.pairResp, hostKp.publicIdentity(), deviceKp.publicIdentity(), v.ticket.ticket_id);

  // Rust handshake transcript hash & Ed25519 ServerHello / ClientFinish signatures match byte-for-byte
  const transcriptHash = computeTranscriptHash({
    deviceId: v.deviceId,
    devicePub: deviceKp.publicIdentity().toBytes(),
    clientEphPub: decodeBase64(v.clientHello.client_ephemeral_pub_b64),
    clientNonce: decodeBase64(v.clientHello.client_nonce_b64),
    hostId: v.hostId,
    hostPub: hostKp.publicIdentity().toBytes(),
    serverEphPub: decodeBase64(v.serverHello.server_ephemeral_pub_b64),
    serverNonce: decodeBase64(v.serverHello.server_nonce_b64),
    permission: v.serverHello.permission,
    allowPersistentRules: v.serverHello.allow_persistent_rules,
  });
  const serverAuthDigest = computeAuthDigest(utf8ToBytes('cliora-remote-v2:server-auth'), transcriptHash);
  const clientAuthDigest = computeAuthDigest(utf8ToBytes('cliora-remote-v2:client-auth'), transcriptHash);
  hostKp.publicIdentity().verifyB64(serverAuthDigest, v.serverHello.host_signature_b64);
  deviceKp.publicIdentity().verifyB64(clientAuthDigest, v.clientFinish.device_signature_b64);

  // Relay HMAC-SHA256 & binary frame encodings match Rust `mobile-protocol::relay` byte-for-byte
  const mac = computeRelayRegisterMac(
    tsRoomToken,
    v.roomId,
    'client',
    'conn-web-1',
    1700000020,
    'bm9uY2UtcmVsYXkta2F0',
    0,
  );
  assert.equal(mac, v.relayMac);

  const reg = buildRelayRegister(
    tsRoomToken,
    v.roomId,
    'client',
    'conn-web-1',
    1700000020,
    'bm9uY2UtcmVsYXkta2F0',
    0,
  );
  const regEncoded = encodeRelayFrame({ type: 'register', data: reg });
  assert.equal(encodeBase64(regEncoded), v.relayRegFrameB64);
  assert.deepEqual(decodeRelayFrame(decodeBase64(v.relayRegFrameB64)), {
    type: 'register',
    data: reg,
  });

  const registeredFrame = decodeRelayFrame(decodeBase64(v.relayRegisteredFrameB64));
  assert.deepEqual(registeredFrame, {
    type: 'registered',
    data: { room_id: v.roomId, role: 'client', conn_id: 'conn-web-1', host_online: true },
  });
  assert.equal(encodeBase64(encodeRelayFrame(registeredFrame)), v.relayRegisteredFrameB64);

  const fwdFrame = decodeRelayFrame(decodeBase64(v.relayFwdFrameB64));
  assert.equal(fwdFrame.type, 'forward');
  assert.equal(fwdFrame.conn_id, 'conn-web-1');
  assert.deepEqual(fwdFrame.payload, new Uint8Array([0x02, 0x01, 0xde, 0xad, 0xbe, 0xef]));
  assert.equal(encodeBase64(encodeRelayFrame(fwdFrame)), v.relayFwdFrameB64);

  const errFrame = decodeRelayFrame(decodeBase64(v.relayErrFrameB64));
  assert.deepEqual(errFrame, { type: 'error', code: 'auth_failed', message: 'bad mac' });
  assert.equal(encodeBase64(encodeRelayFrame(errFrame)), v.relayErrFrameB64);
});

// ---------------------------------------------------------------------------
// 2. Cross-implementation crypto interop: Pure-TS @noble/* <-> OpenSSL (node:crypto)
// ---------------------------------------------------------------------------

test('WebClientHandshake & WebSessionCipher interoperate byte-for-byte with OpenSSL (node:crypto) and enforce anti-replay/tamper bounds', () => {
  const hostSeed = hexToBytes(RUST_PROTOCOL_VECTORS.hostSeedHex);
  const deviceSeed = hexToBytes(RUST_PROTOCOL_VECTORS.deviceSeedHex);
  const hostKp = WebIdentityKeyPair.fromSecretBytes(hostSeed);
  const deviceKp = WebIdentityKeyPair.fromSecretBytes(deviceSeed);

  const opensslHostPriv = opensslEd25519Private(hostSeed);
  const opensslDevicePub = opensslEd25519Public(deviceKp.publicIdentity().toBytes());

  // 1. Pure-TS client initiates handshake
  const { handshake: clientHs, clientHello } = WebClientHandshake.initiate(
    deviceKp,
    hostKp.publicIdentity(),
    1700001000,
  );

  // 2. Independent OpenSSL server responds (zero shared crypto code with @noble/*)
  const serverEphScalar = crypto.randomBytes(32);
  const serverEphPriv = opensslX25519Private(serverEphScalar);
  const serverEphPubDer = crypto.createPublicKey(serverEphPriv).export({ format: 'der', type: 'spki' });
  const serverEphPub = new Uint8Array(serverEphPubDer.subarray(serverEphPubDer.length - 32));
  const serverNonce = new Uint8Array(crypto.randomBytes(32));

  const transcriptHash = computeTranscriptHash({
    deviceId: clientHello.device_id,
    devicePub: decodeBase64(clientHello.device_pubkey_b64),
    clientEphPub: decodeBase64(clientHello.client_ephemeral_pub_b64),
    clientNonce: decodeBase64(clientHello.client_nonce_b64),
    hostId: hostKp.publicIdentity().hostId(),
    hostPub: hostKp.publicIdentity().toBytes(),
    serverEphPub,
    serverNonce,
    permission: 'control',
    allowPersistentRules: false,
  });

  const sharedSecret = new Uint8Array(
    crypto.diffieHellman({
      privateKey: serverEphPriv,
      publicKey: opensslX25519Public(decodeBase64(clientHello.client_ephemeral_pub_b64)),
    }),
  );

  // Independent OpenSSL HKDF-SHA256 derivation
  const c2sOkm = new Uint8Array(
    crypto.hkdfSync('sha256', sharedSecret, transcriptHash, utf8ToBytes('cliora-remote-v2:c2s'), 36),
  );
  const s2cOkm = new Uint8Array(
    crypto.hkdfSync('sha256', sharedSecret, transcriptHash, utf8ToBytes('cliora-remote-v2:s2c'), 36),
  );
  const sessionId = new Uint8Array(
    crypto.hkdfSync('sha256', sharedSecret, transcriptHash, utf8ToBytes('cliora-remote-v2:session-id'), 32),
  );

  // Cross-check TS `deriveSessionMaterial` against OpenSSL HKDF
  const tsDerived = deriveSessionMaterial(sharedSecret, transcriptHash);
  assert.deepEqual(tsDerived.keys.c2sKey, c2sOkm.subarray(0, 32));
  assert.deepEqual(tsDerived.keys.c2sNoncePrefix, c2sOkm.subarray(32, 36));
  assert.deepEqual(tsDerived.keys.s2cKey, s2cOkm.subarray(0, 32));
  assert.deepEqual(tsDerived.keys.s2cNoncePrefix, s2cOkm.subarray(32, 36));
  assert.deepEqual(tsDerived.sessionId, sessionId);

  const serverAuthDigest = computeAuthDigest(utf8ToBytes('cliora-remote-v2:server-auth'), transcriptHash);
  const serverSig = crypto.sign(null, Buffer.from(serverAuthDigest), opensslHostPriv);

  const serverHello = {
    protocol: 'cliora-remote-v2',
    host_id: hostKp.publicIdentity().hostId(),
    host_pubkey_b64: hostKp.publicIdentity().toB64(),
    server_ephemeral_pub_b64: encodeBase64(serverEphPub),
    server_nonce_b64: encodeBase64(serverNonce),
    permission: 'control',
    allow_persistent_rules: false,
    host_signature_b64: serverSig.toString('base64'),
  };

  // 3. Pure-TS client processes OpenSSL ServerHello & produces ClientFinish + SessionCipher
  const { clientFinish, cipher: clientCipher, outcome } = clientHs.processServerHello(serverHello);
  assert.equal(outcome.sessionBindingIdHex, bytesToHex(sessionId, false));

  // 4. Independent OpenSSL server verifies TS ClientFinish signature
  const clientAuthDigest = computeAuthDigest(utf8ToBytes('cliora-remote-v2:client-auth'), transcriptHash);
  assert.equal(
    crypto.verify(
      null,
      Buffer.from(clientAuthDigest),
      opensslDevicePub,
      Buffer.from(clientFinish.device_signature_b64, 'base64'),
    ),
    true,
  );

  // 5. Bidirectional ChaCha20-Poly1305 frames interoperate with OpenSSL
  const c2sFrame0 = clientCipher.encryptJson({ type: 'ping', timestamp: 101 });
  const decC2s0 = opensslDecryptFrame(
    c2sOkm.subarray(0, 32),
    c2sOkm.subarray(32, 36),
    0x01,
    0n,
    c2sFrame0,
  );
  assert.deepEqual(JSON.parse(decC2s0.toString('utf8')), { type: 'ping', timestamp: 101 });

  const s2cFrame0 = opensslEncryptFrame(
    s2cOkm.subarray(0, 32),
    s2cOkm.subarray(32, 36),
    0x02,
    0n,
    Buffer.from(JSON.stringify({ type: 'pong', timestamp: 101 })),
  );
  assert.deepEqual(clientCipher.decryptJson(s2cFrame0), { type: 'pong', timestamp: 101 });

  // 6. Anti-replay, out-of-order, reflection, and tamper checks do NOT desync expected seq=1
  assert.throws(() => clientCipher.decrypt(s2cFrame0), { code: 'unauthenticated' });
  assert.throws(() => clientCipher.decrypt(c2sFrame0), { code: 'unauthenticated' });

  const s2cFrame2OutOfOrder = opensslEncryptFrame(
    s2cOkm.subarray(0, 32),
    s2cOkm.subarray(32, 36),
    0x02,
    2n,
    Buffer.from(JSON.stringify({ type: 'pong', timestamp: 202 })),
  );
  assert.throws(() => clientCipher.decrypt(s2cFrame2OutOfOrder), { code: 'unauthenticated' });

  const s2cFrame1 = opensslEncryptFrame(
    s2cOkm.subarray(0, 32),
    s2cOkm.subarray(32, 36),
    0x02,
    1n,
    Buffer.from(JSON.stringify({ type: 'pong', timestamp: 102 })),
  );
  const tamperedAad = new Uint8Array(s2cFrame1);
  tamperedAad[0] ^= 0x02;
  assert.throws(() => clientCipher.decrypt(tamperedAad));
  const tamperedTag = new Uint8Array(s2cFrame1);
  tamperedTag[tamperedTag.length - 1] ^= 0x80;
  assert.throws(() => clientCipher.decrypt(tamperedTag), { code: 'unauthenticated' });

  assert.equal(clientCipher.recv.nextExpectedSeq(), 1n);
  assert.deepEqual(clientCipher.decryptJson(s2cFrame1), { type: 'pong', timestamp: 102 });
  assert.equal(clientCipher.recv.nextExpectedSeq(), 2n);

  // 7. v2 deflate-raw (codec=0x01) interop in both directions: TS <-> OpenSSL
  const largePayload = { type: 'ping', text: 'cliora-v2-compressible-payload '.repeat(120) };
  const c2sCompressedFrame = clientCipher.encryptJson(largePayload);
  assert.ok(
    c2sCompressedFrame.length < JSON.stringify(largePayload).length / 2,
    'large repetitive JSON must compress significantly with deflate-raw',
  );
  const decC2sCompressed = opensslDecryptFrame(
    c2sOkm.subarray(0, 32),
    c2sOkm.subarray(32, 36),
    0x01,
    1n,
    c2sCompressedFrame,
  );
  assert.deepEqual(JSON.parse(decC2sCompressed.toString('utf8')), largePayload);

  const s2cCompressedFrame = opensslEncryptFrame(
    s2cOkm.subarray(0, 32),
    s2cOkm.subarray(32, 36),
    0x02,
    2n,
    Buffer.from(JSON.stringify(largePayload)),
    0x01,
  );
  assert.deepEqual(clientCipher.decryptJson(s2cCompressedFrame), largePayload);
  assert.equal(clientCipher.recv.nextExpectedSeq(), 3n);
});

// ---------------------------------------------------------------------------
// 3. Built `mobile-app/dist` PWA bundle integrity & zero `crypto.subtle` audit
// ---------------------------------------------------------------------------

test('Built mobile-app/dist bundle contains valid PWA assets and zero crypto.subtle references', (t) => {
  const indexPath = path.join(MOBILE_DIST_DIR, 'index.html');
  if (!fs.existsSync(indexPath)) {
    t.skip('mobile-app/dist has not been built yet; run `npm --prefix mobile-app run build` first');
    return;
  }

  const indexHtml = fs.readFileSync(indexPath, 'utf8');
  assert.ok(indexHtml.includes('manifest.webmanifest'), 'Built index.html must link manifest.webmanifest');
  assert.ok(!indexHtml.includes('user-scalable=no'), 'Built index.html must allow pinch-to-zoom');

  // Verify every asset referenced in built index.html exists under mobile-app/dist
  const assetRefs = [...indexHtml.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetRefs.length >= 2, 'Built index.html must reference bundled JS/CSS assets');
  for (const ref of assetRefs) {
    const abs = path.join(MOBILE_DIST_DIR, ref.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(abs), `Referenced dist asset missing: ${ref}`);
    assert.ok(fs.statSync(abs).size > 0, `Referenced dist asset is empty: ${ref}`);
  }

  // Verify manifest.webmanifest and every icon referenced by it exist in dist
  const manifest = JSON.parse(fs.readFileSync(path.join(MOBILE_DIST_DIR, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    const iconAbs = path.join(MOBILE_DIST_DIR, icon.src.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(iconAbs), `Dist PWA icon missing: ${icon.src}`);
  }

  // Audit every bundled JS chunk for zero `crypto.subtle` / `SubtleCrypto` calls (LAN HTTP safe)
  const assetsDir = path.join(MOBILE_DIST_DIR, 'assets');
  const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  assert.ok(jsFiles.length >= 1, 'Expected at least one JS bundle in mobile-app/dist/assets');
  for (const file of jsFiles) {
    const js = fs.readFileSync(path.join(assetsDir, file), 'utf8');
    assert.equal(
      /crypto\.subtle|SubtleCrypto/.test(js),
      false,
      `Bundled chunk ${file} must not depend on crypto.subtle`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Full E2E against REAL Rust `cliora-mobile-relay` binary + REAL `mobile-app/dist`
//    + REAL `globalThis.WebSocket` + pure-TS `WebCompanionEngine`
// ---------------------------------------------------------------------------

// Permission and disconnect events cross two WebSocket connections. Wait for
// the observed transition before checking the effect on subsequent RPCs.
async function waitForRelayStatus(engine, field, expected) {
  const deadline = performance.now() + 5000;
  while (engine.getConnectionStatus()[field] !== expected && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(engine.getConnectionStatus()[field], expected);
}

test('Real Rust cliora-mobile-relay serves mobile-app/dist and completes full WebCompanionEngine E2EE, redline, readonly, revocation & HostOffline closure', async (t) => {
  const relayBin = resolveRelayBinary();
  if (!relayBin) {
    t.skip('cliora-mobile-relay binary and cargo toolchain unavailable in this environment');
    return;
  }

  const masterSecret = 'interop-e2e-relay-master-secret-2026!';
  const roomId = 'room-e2e-live-1';

  // 1. Verify Rust `cliora-mobile-relay derive-token` matches TS HMAC-SHA256 byte-for-byte
  const derivedByRust = execFileSync(
    relayBin,
    ['derive-token', '--room-id', roomId, '--secret', masterSecret],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  const roomTokenBytes = deriveRoomTokenTs(masterSecret, roomId);
  const roomTokenB64 = encodeBase64(roomTokenBytes);
  assert.equal(derivedByRust, roomTokenB64);

  // Use real built `mobile-app/dist` when present; otherwise create a minimal temp fixture
  let tempWebDir = null;
  let webDir = MOBILE_DIST_DIR;
  let usingRealDist = fs.existsSync(path.join(MOBILE_DIST_DIR, 'index.html'));
  if (!usingRealDist) {
    tempWebDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-relay-web-'));
    fs.mkdirSync(path.join(tempWebDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tempWebDir, 'index.html'), '<!doctype html><html><title>Cliora</title></html>');
    fs.writeFileSync(path.join(tempWebDir, 'manifest.webmanifest'), '{"name":"Cliora","display":"standalone"}');
    fs.writeFileSync(path.join(tempWebDir, 'assets/app.js'), 'console.log("ok");');
    webDir = tempWebDir;
  }

  const relay = await spawnRelayProcess(relayBin, [
    '--bind',
    '127.0.0.1:0',
    '--secret',
    masterSecret,
    '--web-dir',
    webDir,
    // This test fetches every built asset at once, more than the default burst per IP.
    '--rate-limit-burst',
    '1000',
  ]);
  const [relayHost, relayPortStr] = relay.listeningAddr.split(':');
  const relayPort = Number(relayPortStr);
  const baseHttp = `http://${relay.listeningAddr}`;
  const relayWsUrl = `ws://${relay.listeningAddr}/ws`;

  let hostWs = null;
  let badWs = null;
  const engines = [];

  try {
    // 2. Verify real Rust HTTP endpoints: /healthz, /, /manifest.webmanifest, /assets/*, SPA fallback, 404 & traversal
    const healthRes = await fetch(`${baseHttp}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(healthText.includes(masterSecret), false, '/healthz must never leak secret');
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.protocol, 'cliora-remote-v2');

    const rootRes = await fetch(`${baseHttp}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootRes.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(rootRes.headers.get('cache-control')?.includes('no-store'));
    const rootHtml = await rootRes.text();
    assert.equal(rootHtml, fs.readFileSync(path.join(webDir, 'index.html'), 'utf8'));

    const manifestRes = await fetch(`${baseHttp}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.ok(manifestRes.headers.get('content-type')?.includes('application/manifest+json'));

    const assets = fs.readdirSync(path.join(webDir, 'assets')).sort();
    const jsAssets = assets.filter((f) => f.endsWith('.js'));
    assert.ok(jsAssets.length >= 1, 'Expected at least one JS asset under webDir/assets');
    if (usingRealDist) {
      assert.ok(
        jsAssets.some((f) => /^index-.*\.js$/.test(f)),
        `Expected a built index-*.js bundle under mobile-app/dist/assets, found: ${jsAssets.join(', ')}`,
      );
    }
    for (const jsAsset of jsAssets) {
      const jsRes = await fetch(`${baseHttp}/assets/${jsAsset}`);
      assert.equal(jsRes.status, 200, `Expected 200 for /assets/${jsAsset}`);
      assert.ok(jsRes.headers.get('content-type')?.includes('javascript'));
      assert.ok(jsRes.headers.get('cache-control')?.includes('immutable'));
      const fetchedBytes = new Uint8Array(await jsRes.arrayBuffer());
      const diskBytes = fs.readFileSync(path.join(webDir, 'assets', jsAsset));
      assert.equal(
        fetchedBytes.byteLength,
        diskBytes.byteLength,
        `Exact UTF-8 byte length mismatch for /assets/${jsAsset}`,
      );
      assert.equal(
        Buffer.compare(fetchedBytes, diskBytes),
        0,
        `Exact byte content mismatch for /assets/${jsAsset}`,
      );
    }

    const cssAssets = assets.filter((f) => f.endsWith('.css'));
    for (const cssAsset of cssAssets) {
      const cssRes = await fetch(`${baseHttp}/assets/${cssAsset}`);
      assert.equal(cssRes.status, 200, `Expected 200 for /assets/${cssAsset}`);
      assert.ok(cssRes.headers.get('content-type')?.includes('text/css'));
      assert.ok(cssRes.headers.get('cache-control')?.includes('immutable'));
      const fetchedBytes = new Uint8Array(await cssRes.arrayBuffer());
      const diskBytes = fs.readFileSync(path.join(webDir, 'assets', cssAsset));
      assert.equal(fetchedBytes.byteLength, diskBytes.byteLength);
      assert.equal(Buffer.compare(fetchedBytes, diskBytes), 0);
    }

    if (usingRealDist) {
      const manifestData = JSON.parse(fs.readFileSync(path.join(webDir, 'manifest.webmanifest'), 'utf8'));
      const firstIconSrc = manifestData.icons[0].src;
      const iconRes = await fetch(`${baseHttp}${firstIconSrc}`);
      assert.equal(iconRes.status, 200);
      assert.ok((await iconRes.arrayBuffer()).byteLength > 0);
    }

    const spaRes = await fetch(`${baseHttp}/workbench/acp-99`);
    assert.equal(spaRes.status, 200);
    assert.equal(await spaRes.text(), rootHtml);

    const missingAssetRes = await fetch(`${baseHttp}/assets/does-not-exist.js`);
    assert.equal(missingAssetRes.status, 404);

    // Path traversal probes over raw TCP (avoiding fetch URL normalization)
    for (const badPath of ['/../etc/passwd', '/%2e%2e/etc/passwd', '/assets/../../secret']) {
      const rawResp = await sendRawHttpRequest(
        relayHost,
        relayPort,
        `GET ${badPath} HTTP/1.1\r\nHost: ${relay.listeningAddr}\r\nConnection: close\r\n\r\n`,
      );
      assert.ok(
        rawResp.startsWith('HTTP/1.1 404 Not Found'),
        `Path traversal ${badPath} must return 404, got: ${rawResp.slice(0, 80)}`,
      );
    }

    // Relay origin rejects `POST /api/pair-code` with HTTP 405 -> `short_code_unsupported_origin`
    await assert.rejects(
      () => redeemPairingShortCode(baseHttp, 'ABCD-2345'),
      (err) => err.code === 'short_code_unsupported_origin' && err.retryable === false,
    );

    // 3. Real Rust relay rejects invalid HMAC room token with `RelayFrame::Error(auth_failed)`
    badWs = await openNodeWebSocket(relayWsUrl);
    const badReg = buildRelayRegister(
      utf8ToBytes('wrong-room-token-bytes-0123456789'),
      roomId,
      'client',
      null,
      Math.floor(Date.now() / 1000),
      encodeBase64(crypto.randomBytes(16)),
    );
    badWs.sendBinary(encodeRelayFrame({ type: 'register', data: badReg }));
    const badReply = await badWs.next();
    assert.equal(badReply.type, 'message');
    const decodedBad = decodeRelayFrame(badReply.data);
    assert.equal(decodedBad.type, 'error');
    assert.equal(decodedBad.code, 'auth_failed');
    badWs.close();

    // 4. Register a desktop host session over REAL WebSocket on the real Rust relay
    const hostKp = WebIdentityKeyPair.generate();
    const now = Math.floor(Date.now() / 1000);
    const ticket = issuePairingTicket(
      hostKp,
      'Real Relay Host',
      [{ kind: 'relay', url: relayWsUrl, priority: 40 }],
      { relayRoomId: roomId, relayRoomTokenB64: roomTokenB64, nowSecs: now, ttlSecs: 300 },
    );
    const ticketPayloadB64Url = encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)));
    const webHashUrl = `${baseHttp}/#pair=${ticketPayloadB64Url}&session=acp-99&kind=acp`;

    hostWs = await openNodeWebSocket(relayWsUrl);
    const hostReg = buildRelayRegister(
      roomTokenBytes,
      roomId,
      'host',
      'desktop-host-1',
      now,
      encodeBase64(crypto.randomBytes(16)),
    );
    hostWs.sendBinary(encodeRelayFrame({ type: 'register', data: hostReg }));
    const hostRegMsg = await hostWs.next();
    assert.equal(hostRegMsg.type, 'message');
    const hostRegistered = decodeRelayFrame(hostRegMsg.data);
    assert.equal(hostRegistered.type, 'registered');
    assert.equal(hostRegistered.data.role, 'host');
    assert.equal(hostRegistered.data.room_id, roomId);

    // Host state machine managing paired devices, single-use tickets, redline, readonly & revocation
    const activeTickets = new Map([[ticket.ticket_id, ticket]]);
    const pairedDevices = new Map(); // deviceId -> { pub, permission, revoked }
    const connStates = new Map(); // conn_id -> { stage, serverHs, cipher, deviceId }

    const sendHostForward = (connId, payloadBytes) => {
      hostWs.sendBinary(encodeRelayFrame({ type: 'forward', conn_id: connId, payload: payloadBytes }));
    };

    const hostLoop = (async () => {
      while (true) {
        const msg = await hostWs.next(15000);
        if (msg.type === 'close') break;
        const frame = decodeRelayFrame(msg.data);
        if (frame.type === 'ping') {
          hostWs.sendBinary(encodeRelayFrame({ type: 'pong', timestamp: frame.timestamp }));
          continue;
        }
        if (frame.type === 'client_disconnected') {
          connStates.delete(frame.conn_id);
          continue;
        }
        if (frame.type !== 'forward') continue;

        let st = connStates.get(frame.conn_id);
        if (!st) {
          st = { stage: 'init', serverHs: null, cipher: null, deviceId: null };
          connStates.set(frame.conn_id, st);
        }

        if (st.stage === 'init') {
          const hsMsg = JSON.parse(bytesToUtf8(frame.payload));
          if (hsMsg.stage === 'pair_request') {
            assert.equal(hsMsg.platform, 'web');
            const pendingTicket = activeTickets.get(hsMsg.ticket_id);
            if (!pendingTicket) {
              sendHostForward(
                frame.conn_id,
                utf8ToBytes(
                  JSON.stringify({
                    stage: 'reject',
                    error: {
                      code: 'pairing_replayed',
                      message: 'Pairing ticket already consumed',
                      retryable: false,
                    },
                  }),
                ),
              );
              continue;
            }
            activeTickets.delete(hsMsg.ticket_id);
            const devPub = WebPublicIdentity.fromB64(hsMsg.device_pubkey_b64);
            // Cryptographically verify PairRequest HMAC-SHA256 MAC & Ed25519 device signature
            const reqTranscript = canonicalPairRequestTranscript(hsMsg, hostKp.publicIdentity().hostId());
            const expectedMac = hmac(
              sha256,
              decodeBase64(pendingTicket.pairing_secret_b64),
              reqTranscript,
            );
            assert.equal(
              constantTimeEqual(decodeBase64(hsMsg.mac_b64), expectedMac),
              true,
              'PairRequest HMAC-SHA256 must verify on host',
            );
            devPub.verifyB64(reqTranscript, hsMsg.device_signature_b64);
            pairedDevices.set(devPub.deviceId(), {
              pub: devPub,
              permission: 'control',
              revoked: false,
            });
            const resp = signPairResponse(
              hostKp,
              hsMsg.ticket_id,
              'Real Relay Host',
              devPub,
              'control',
              [{ kind: 'relay', url: relayWsUrl, priority: 40 }],
              roomId,
              Math.floor(Date.now() / 1000),
            );
            sendHostForward(frame.conn_id, utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
            continue;
          }

          if (hsMsg.stage === 'client_hello') {
            const dev = pairedDevices.get(hsMsg.device_id);
            if (!dev || dev.revoked) {
              sendHostForward(
                frame.conn_id,
                utf8ToBytes(
                  JSON.stringify({
                    stage: 'reject',
                    error: {
                      code: 'device_revoked',
                      message: 'Device credentials have been revoked',
                      retryable: false,
                    },
                  }),
                ),
              );
              continue;
            }
            const { handshake, serverHello } = WebServerHandshake.respond(
              hostKp,
              hsMsg,
              dev.pub,
              dev.permission,
              false,
            );
            st.serverHs = handshake;
            st.deviceId = hsMsg.device_id;
            st.stage = 'await_finish';
            sendHostForward(
              frame.conn_id,
              utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })),
            );
            continue;
          }
        } else if (st.stage === 'await_finish') {
          const hsMsg = JSON.parse(bytesToUtf8(frame.payload));
          assert.equal(hsMsg.stage, 'client_finish');
          const { cipher } = st.serverHs.verifyClientFinish(hsMsg);
          st.cipher = cipher;
          st.stage = 'encrypted';
          continue;
        } else if (st.stage === 'encrypted') {
          const wire = st.cipher.decryptJson(frame.payload);
          if (wire.type === 'ping') {
            sendHostForward(frame.conn_id, st.cipher.encryptJson({ type: 'pong', timestamp: wire.timestamp }));
            continue;
          }
          if (wire.type !== 'request') continue;

          const { id, request } = wire;
          const dev = pairedDevices.get(st.deviceId);
          const method = request.method;

          // Prompt Secrets redline enforcement (mirrors `mobile_remote/authz.rs`)
          if (method.includes('secret')) {
            sendHostForward(
              frame.conn_id,
              st.cipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'err',
                  error: {
                    code: 'forbidden_secret_redline',
                    message: 'Prompt Secrets approval and raw secret access are desktop-only',
                    retryable: false,
                  },
                },
              }),
            );
            continue;
          }

          if (method === 'subscribe') {
            sendHostForward(
              frame.conn_id,
              st.cipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'subscribed',
                    payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                  },
                },
              }),
            );
          } else if (method === 'host_status') {
            sendHostForward(
              frame.conn_id,
              st.cipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'host_status',
                    payload: {
                      host_id: hostKp.publicIdentity().hostId(),
                      host_name: 'Real Relay Host',
                      protocol: 'cliora-remote-v1',
                      app_version: '0.4.267',
                      permission: dev.permission,
                      allow_persistent_rules: false,
                      keep_awake_enabled: false,
                      transport: 'relay',
                      server_time: Math.floor(Date.now() / 1000),
                    },
                  },
                },
              }),
            );
          } else if (method === 'overview_snapshot') {
            sendHostForward(
              frame.conn_id,
              st.cipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'overview_snapshot',
                    payload: {
                      host_id: hostKp.publicIdentity().hostId(),
                      host_name: 'Real Relay Host',
                      synced_at: Math.floor(Date.now() / 1000),
                      adapter_catalog: {},
                      quota_items: [],
                      usage_report: null,
                      recent_history: [],
                      failures: [],
                    },
                  },
                },
              }),
            );
          } else if (method === 'acp_send_prompt') {
            if (dev.permission !== 'control') {
              sendHostForward(
                frame.conn_id,
                st.cipher.encryptJson({
                  type: 'response',
                  id,
                  result: {
                    status: 'err',
                    error: {
                      code: 'forbidden_readonly',
                      message: 'Device is in read-only mode',
                      retryable: false,
                    },
                  },
                }),
              );
              continue;
            }
            sendHostForward(
              frame.conn_id,
              st.cipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'action_ack',
                    payload: { settled: true, already_settled: false },
                  },
                },
              }),
            );
          }
        }
      }
    })();

    // 5. Boot real `WebCompanionEngine` (using REAL `globalThis.WebSocket`, ZERO mocks!)
    const scrubbedUrls = [];
    const hashParsed = parseWebHashLaunchParams(webHashUrl);
    assert.equal(hashParsed?.targetSessionId, 'acp-99');
    assert.equal(hashParsed?.targetSessionKind, 'acp');

    const storage = new MemoryStorage();
    const engine = new WebCompanionEngine({
      storage,
      pageOrigin: { protocol: 'http:', host: relay.listeningAddr },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: true,
      locationObj: {
        hash: `#pair=${ticketPayloadB64Url}&session=acp-99&kind=acp`,
        pathname: '/',
        search: '',
      },
      historyObj: {
        replaceState(_d, _u, url) {
          scrubbedUrls.push(url);
        },
      },
      transport: { relayHeartbeatIntervalMs: 0 },
    });
    engines.push(engine);

    // Hash scrubbed immediately on boot
    assert.deepEqual(scrubbedUrls, ['/']);
    const pendingLaunch = engine.consumePendingHashPairing();
    assert.equal(pendingLaunch?.targetSessionId, 'acp-99');
    assert.equal(pendingLaunch?.targetSessionKind, 'acp');

    // Pair over REAL Rust relay WebSocket
    const pairOutcome = await engine.invoke('mobile_pair_host', {
      uri: pendingLaunch.uri,
      deviceName: 'E2E Web Browser',
    });
    assert.equal(pairOutcome.host.hostName, 'Real Relay Host');
    assert.equal(pairOutcome.transport, 'relay');

    // Ticket replay rejected with `pairing_replayed`
    await assert.rejects(
      () => engine.invoke('mobile_pair_host', { uri: pendingLaunch.uri }),
      (err) => err.code === 'pairing_replayed',
    );

    // Connect & complete mutual E2EE handshake over REAL Rust relay
    const connStatus = await engine.invoke('mobile_connect', {});
    assert.equal(connStatus.state, 'connected');
    assert.equal(connStatus.activeTransport, 'relay');
    assert.equal(connStatus.permission, 'control');

    // Encrypted RPC round-trips over REAL Rust relay
    const statusResp = await engine.invoke('mobile_send_rpc', {
      request: { method: 'host_status' },
    });
    assert.equal(statusResp.kind, 'host_status');
    assert.equal(statusResp.payload.transport, 'relay');

    const promptResp = await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'acp_send_prompt',
        params: { session_id: 'acp-99', text: 'hello via real rust relay', attachments: [] },
      },
    });
    assert.equal(promptResp.kind, 'action_ack');

    const liveOverview = await engine.invoke('mobile_get_overview', { preferCache: false });
    assert.equal(liveOverview.fromCache, false);
    assert.equal(liveOverview.hostName, 'Real Relay Host');

    // Prompt Secrets redline probe rejected with `forbidden_secret_redline`
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: { method: 'secret_approve_raw_read', params: { request_id: 'sec-1' } },
        }),
      (err) => err.code === 'forbidden_secret_redline',
    );

    // Live permission downgrade to `readonly` -> write rejected with `forbidden_readonly`
    const activeConn = [...connStates.entries()].find(([, s]) => s.stage === 'encrypted');
    assert.ok(activeConn, 'Expected an active encrypted relayed connection');
    const [activeConnId, activeState] = activeConn;
    pairedDevices.get(activeState.deviceId).permission = 'readonly';
    sendHostForward(
      activeConnId,
      activeState.cipher.encryptJson({
        type: 'event',
        seq: 1,
        event: {
          event: 'device_policy_changed',
          data: { permission: 'readonly', allow_persistent_rules: false },
        },
      }),
    );
    await waitForRelayStatus(engine, 'permission', 'readonly');

    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'acp_send_prompt',
            params: { session_id: 'acp-99', text: 'blocked in readonly', attachments: [] },
          },
        }),
      (err) => err.code === 'forbidden_readonly',
    );

    // Live revocation -> immediate lockout & reconnect rejection
    pairedDevices.get(activeState.deviceId).revoked = true;
    sendHostForward(
      activeConnId,
      activeState.cipher.encryptJson({
        type: 'event',
        seq: 2,
        event: { event: 'host_shutting_down', data: { reason: 'device_revoked' } },
      }),
    );
    await waitForRelayStatus(engine, 'state', 'host_offline');
    assert.equal(engine.getConnectionStatus().permission, null);
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'acp_send_prompt',
            params: { session_id: 'acp-99', text: 'blocked after revoke', attachments: [] },
          },
        }),
      (err) => err.code === 'device_revoked',
    );

    const revokedReconnectEngine = new WebCompanionEngine({
      storage,
      pageOrigin: { protocol: 'http:', host: relay.listeningAddr },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
      transport: { relayHeartbeatIntervalMs: 0 },
    });
    engines.push(revokedReconnectEngine);
    await assert.rejects(
      () => revokedReconnectEngine.invoke('mobile_connect', {}),
      (err) => err.code === 'device_revoked',
    );

    // 6. Real Rust relay `HostOffline` signaling when host disconnects
    const ticket2 = issuePairingTicket(
      hostKp,
      'Real Relay Host',
      [{ kind: 'relay', url: relayWsUrl, priority: 40 }],
      { relayRoomId: roomId, relayRoomTokenB64: roomTokenB64, nowSecs: now, ttlSecs: 300 },
    );
    activeTickets.set(ticket2.ticket_id, ticket2);

    const engine2 = new WebCompanionEngine({
      storage: new MemoryStorage(),
      pageOrigin: { protocol: 'http:', host: relay.listeningAddr },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
      transport: { relayHeartbeatIntervalMs: 0 },
    });
    engines.push(engine2);

    await engine2.invoke('mobile_pair_host', { uri: encodePairingUri(ticket2), deviceName: 'Web 2' });
    const st2 = await engine2.invoke('mobile_connect', {});
    assert.equal(st2.state, 'connected');
    await engine2.invoke('mobile_get_overview', { preferCache: false });

    // Close the desktop host WS -> real Rust relay broadcasts `RelayFrame::HostOffline`
    hostWs.close();
    await hostLoop;
    await waitForRelayStatus(engine2, 'state', 'host_offline');
    await assert.rejects(
      () => engine2.invoke('mobile_send_rpc', { request: { method: 'host_status' } }),
      (err) => err.code === 'host_offline',
    );
    // Offline overview cache remains readable
    const cached = await engine2.invoke('mobile_get_overview', { preferCache: false });
    assert.equal(cached.fromCache, true);
    assert.equal(cached.hostName, 'Real Relay Host');
  } finally {
    for (const e of engines) e.dispose();
    badWs?.close();
    hostWs?.close();
    await relay.stop();
    if (tempWebDir) {
      fs.rmSync(tempWebDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Real loopback single-port HTTP + short-code API + Direct Binary `/ws` E2E
//    (runs in ALL environments including frontend-only CI without Cargo)
// ---------------------------------------------------------------------------

test('Single-port HTTP + POST /api/pair-code short code + Direct Binary /ws E2EE closure over real loopback network', async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const shortCodes = new Map();
  let failedShortCodeAttempts = 0;
  let activeTicket = null;
  let pairedDevice = null;

  const hasBuiltDist = fs.existsSync(path.join(MOBILE_DIST_DIR, 'index.html'));
  const htmlBody = hasBuiltDist
    ? fs.readFileSync(path.join(MOBILE_DIST_DIR, 'index.html'))
    : Buffer.from('<!doctype html><html><title>Cliora Web</title></html>');

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, protocol: 'cliora-remote-v1' }));
      return;
    }

    if (reqPath === '/api/pair-code') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'method_not_allowed' }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (failedShortCodeAttempts >= 8) {
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'rate_limited' }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const norm = String(body.code || '')
          .replace(/[^A-Za-z0-9]/g, '')
          .toUpperCase();
        const entry = shortCodes.get(norm);
        if (!entry) {
          failedShortCodeAttempts += 1;
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'invalid_or_expired_code' }));
          return;
        }
        shortCodes.delete(norm);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(entry));
      });
      return;
    }

    if (reqPath === '/' || reqPath === '/index.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(htmlBody);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  let liveServerPeer = null;
  let liveServerCipher = null;
  const wsServer = createMinimalBinaryWsServer(server, (peer) => {
    let stage = 'init';
    let serverHs = null;
    let cipher = null;

    peer.onBinary = (bytes) => {
      if (stage === 'init') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        if (msg.stage === 'pair_request') {
          assert.equal(msg.platform, 'web');
          if (!activeTicket || activeTicket.ticket_id !== msg.ticket_id) {
            peer.sendBinary(
              utf8ToBytes(
                JSON.stringify({
                  stage: 'reject',
                  error: { code: 'pairing_replayed', message: 'Ticket already used', retryable: false },
                }),
              ),
            );
            peer.close();
            return;
          }
          const devPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const reqTranscript = canonicalPairRequestTranscript(msg, hostKp.publicIdentity().hostId());
          const expectedMac = hmac(
            sha256,
            decodeBase64(activeTicket.pairing_secret_b64),
            reqTranscript,
          );
          assert.equal(constantTimeEqual(decodeBase64(msg.mac_b64), expectedMac), true);
          devPub.verifyB64(reqTranscript, msg.device_signature_b64);
          pairedDevice = { pub: devPub, permission: 'control', revoked: false };
          const consumed = activeTicket;
          activeTicket = null;
          const resp = signPairResponse(
            hostKp,
            consumed.ticket_id,
            'Direct Loopback Desktop',
            devPub,
            'control',
            consumed.endpoints,
            null,
            Math.floor(Date.now() / 1000),
          );
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
          return;
        }
        if (msg.stage === 'client_hello') {
          if (!pairedDevice || pairedDevice.revoked) {
            peer.sendBinary(
              utf8ToBytes(
                JSON.stringify({
                  stage: 'reject',
                  error: { code: 'device_revoked', message: 'Revoked', retryable: false },
                }),
              ),
            );
            peer.close();
            return;
          }
          const { handshake, serverHello } = WebServerHandshake.respond(
            hostKp,
            msg,
            pairedDevice.pub,
            pairedDevice.permission,
            false,
          );
          serverHs = handshake;
          stage = 'await_finish';
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          return;
        }
      } else if (stage === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        const verified = serverHs.verifyClientFinish(msg);
        cipher = verified.cipher;
        liveServerCipher = cipher;
        liveServerPeer = peer;
        stage = 'encrypted';
        return;
      } else if (stage === 'encrypted') {
        const wire = cipher.decryptJson(bytes);
        if (wire.type !== 'request') return;
        const { id, request } = wire;
        if (request.method === 'subscribe') {
          peer.sendBinary(
            cipher.encryptJson({
              type: 'response',
              id,
              result: {
                status: 'ok',
                data: {
                  kind: 'subscribed',
                  payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                },
              },
            }),
          );
        } else if (request.method.includes('secret')) {
          peer.sendBinary(
            cipher.encryptJson({
              type: 'response',
              id,
              result: {
                status: 'err',
                error: {
                  code: 'forbidden_secret_redline',
                  message: 'Desktop-only secret access',
                  retryable: false,
                },
              },
            }),
          );
        } else if (request.method === 'acp_send_prompt') {
          peer.sendBinary(
            cipher.encryptJson({
              type: 'response',
              id,
              result: {
                status: 'ok',
                data: { kind: 'action_ack', payload: { settled: true, already_settled: false } },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;
  const directWsUrl = `ws://127.0.0.1:${port}/ws`;

  const now = Math.floor(Date.now() / 1000);
  activeTicket = issuePairingTicket(
    hostKp,
    'Direct Loopback Desktop',
    [{ kind: 'lan', url: directWsUrl, priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );
  const ticketUri = encodePairingUri(activeTicket);
  shortCodes.set('ABCD2345', {
    uri: ticketUri,
    ticketId: activeTicket.ticket_id,
    expiresAt: activeTicket.expires_at,
    targetSessionId: 'pty-7',
    targetSessionKind: 'pty',
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    pageOrigin: { protocol: 'http:', host: `127.0.0.1:${port}` },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  try {
    // 1. Single-port HTTP serves companion HTML + /healthz
    const pageRes = await fetch(`${baseHttp}/`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('x-content-type-options'), 'nosniff');

    const healthRes = await fetch(`${baseHttp}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).protocol, 'cliora-remote-v1');

    // 2. Redeem single-use 8-char short code via real HTTP `POST /api/pair-code`
    const redeemed = await redeemPairingShortCode(baseHttp, 'abcd-2345');
    assert.equal(redeemed.uri, ticketUri);
    assert.equal(redeemed.targetSessionId, 'pty-7');
    assert.equal(redeemed.targetSessionKind, 'pty');

    // Replay of consumed short code fails with `pairing_expired` (HTTP 404)
    await assert.rejects(
      () => redeemPairingShortCode(baseHttp, 'ABCD-2345'),
      (err) => err.code === 'pairing_expired',
    );

    // 8+ failed short-code attempts trigger HTTP 429 rate limiting (`rate_limited`, retryable)
    for (let i = 0; i < 7; i += 1) {
      await assert.rejects(
        () => redeemPairingShortCode(baseHttp, `BAD0-000${i}`),
        (err) => err.code === 'pairing_expired',
      );
    }
    await assert.rejects(
      () => redeemPairingShortCode(baseHttp, 'BAD0-9999'),
      (err) => err.code === 'rate_limited' && err.retryable === true,
    );

    // 3. Pair & connect over REAL loopback Direct Binary `/ws` on the exact same port
    const paired = await engine.invoke('mobile_pair_host', {
      uri: redeemed.uri,
      deviceName: 'LAN Safari',
    });
    assert.equal(paired.transport, 'lan');

    const status = await engine.invoke('mobile_connect', {});
    assert.equal(status.state, 'connected');
    assert.equal(status.activeTransport, 'lan');

    const ack = await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'acp_send_prompt',
        params: { session_id: 'pty-7', text: 'direct lan command', attachments: [] },
      },
    });
    assert.equal(ack.kind, 'action_ack');

    // Prompt Secrets redline rejection over direct WS
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: { method: 'secret_get_raw_value', params: { key: 'API_KEY' } },
        }),
      (err) => err.code === 'forbidden_secret_redline',
    );

    // Immediate revocation over direct WS
    pairedDevice.revoked = true;
    liveServerPeer.sendBinary(
      liveServerCipher.encryptJson({
        type: 'event',
        seq: 1,
        event: { event: 'host_shutting_down', data: { reason: 'device_revoked' } },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.getConnectionStatus().state, 'host_offline');
    assert.equal(engine.getConnectionStatus().permission, null);
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'acp_send_prompt',
            params: { session_id: 'pty-7', text: 'after revoke', attachments: [] },
          },
        }),
      (err) => err.code === 'device_revoked',
    );
  } finally {
    engine.dispose();
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Real loopback Direct WS E2EE interop for T2 incremental RPCs (drives, subagent history, prompts, notify channels)', async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const hostPub = hostKp.publicIdentity();
  const hostId = hostPub.hostId();
  const hostName = 'Interop T2 Desktop';
  const now = Math.floor(Date.now() / 1000);

  let serverPort = 0;
  let ticket = null;
  let pairedPub = null;

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const wsServer = createMinimalBinaryWsServer(server, (peer) => {
    let phase = 'init';
    let serverHs = null;
    let cipher = null;

    peer.onBinary = (bytes) => {
      if (phase === 'init') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        if (msg.stage === 'pair_request') {
          pairedPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const resp = signPairResponse(
            hostKp,
            ticket.ticket_id,
            hostName,
            pairedPub,
            'control',
            [{ kind: 'lan', url: `ws://127.0.0.1:${serverPort}/ws`, priority: 10 }],
            null,
            now,
          );
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
          return;
        }
        if (msg.stage === 'client_hello') {
          const { handshake, serverHello } = WebServerHandshake.respond(
            hostKp,
            msg,
            pairedPub,
            'control',
            false,
          );
          serverHs = handshake;
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          phase = 'await_finish';
          return;
        }
      }
      if (phase === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        cipher = serverHs.verifyClientFinish(msg).cipher;
        phase = 'encrypted';
        return;
      }
      if (phase === 'encrypted') {
        const wire = cipher.decryptJson(bytes);
        if (wire.type !== 'request') return;
        const sendOk = (data) =>
          peer.sendBinary(cipher.encryptJson({ type: 'response', id: wire.id, result: { status: 'ok', data } }));
        switch (wire.request.method) {
          case 'subscribe':
            sendOk({ kind: 'subscribed', payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] } });
            break;
          case 'list_directories':
            sendOk({
              kind: 'directories',
              payload: {
                parent: 'C:\\',
                items: ['C:\\Users', 'C:\\Projects'],
                truncated: false,
                is_git_repo: false,
                drives: ['C:\\', 'D:\\'],
              },
            });
            break;
          case 'acp_subagent_history':
            sendOk({
              kind: 'acp_subagent_history',
              payload: {
                sessionId: wire.request.params.child_session_id,
                items: [{ kind: 'message', id: 'm1', role: 'agent', text: 'subagent ok' }],
                truncated: false,
                totalItems: 1,
                nextOffset: null,
                error: null,
              },
            });
            break;
          case 'acp_attachment_upload': {
            const { upload_id, offset, total_bytes, data_base64 } = wire.request.params;
            const received_bytes = offset + decodeBase64(data_base64).length;
            sendOk({
              kind: 'acp_attachment_upload',
              payload: { upload_id, received_bytes, total_bytes, complete: received_bytes === total_bytes },
            });
            break;
          }
          case 'prompts_list':
            sendOk({
              kind: 'prompts_list',
              payload: {
                items: [
                  {
                    id: 'pr-1',
                    title: 'Safe Prompt',
                    preview: 'Use {{cliora-secret:uuid-1}}',
                    tags: ['ops'],
                    favorite: false,
                    updated_at: now,
                    has_secret_refs: true,
                  },
                ],
                total: 1,
              },
            });
            break;
          case 'prompts_get':
            sendOk({
              kind: 'prompts_get',
              payload: {
                id: wire.request.params.id,
                title: 'Safe Prompt',
                body: 'Run with {{cliora-secret:uuid-1}}',
                tags: ['ops'],
                updated_at: now,
                has_secret_refs: true,
              },
            });
            break;
          case 'notify_channels_status':
            sendOk({
              kind: 'notify_channels_status',
              payload: {
                always_external: true,
                channels: [
                  {
                    id: 'ntfy-1',
                    name: 'Ntfy',
                    kind: 'ntfy',
                    enabled: true,
                    redacted_target: 'https://ntfy.sh/<redacted>',
                    last_sent_at: now,
                    last_status: 'ok',
                    last_error: null,
                  },
                ],
              },
            });
            break;
          case 'notify_channel_test':
            sendOk({
              kind: 'notify_channel_test',
              payload: { ok: true, status_code: 200, error: null },
            });
            break;
          default:
            sendOk({ kind: 'action_ack', payload: { settled: true, already_settled: false } });
            break;
        }
      }
    };
  });

  let engine = null;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    serverPort = server.address().port;

    ticket = issuePairingTicket(
      hostKp,
      hostName,
      [{ kind: 'lan', url: `ws://127.0.0.1:${serverPort}/ws`, priority: 10 }],
      {
        relayRoomId: null,
        relayRoomTokenB64: null,
        nowSecs: now,
        ttlSecs: 300,
      },
    );

    engine = new WebCompanionEngine({
      storage: new MemoryStorage(),
      pageOrigin: { protocol: 'http:', host: `127.0.0.1:${serverPort}` },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
    });

    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) });
    const status = await engine.invoke('mobile_connect', { hostId });
    assert.equal(status.state, 'connected');

    const dirs = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'list_directories', params: { target_id: null, path: 'C:\\' } },
    });
    assert.deepEqual(dirs.payload.drives, ['C:\\', 'D:\\']);

    const sub = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: {
        method: 'acp_subagent_history',
        params: { session_id: 'acp-1', child_session_id: 'child-9', offset: 0, limit: 20 },
      },
    });
    assert.equal(sub.payload.sessionId, 'child-9');
    assert.equal(sub.payload.totalItems, 1);

    // Two full chunks of incompressible bytes fit the frame limit and keep their positions.
    const file = crypto.randomBytes(512 * 1024);
    for (const offset of [0, 256 * 1024]) {
      const progress = await engine.invoke('mobile_send_rpc', {
        hostId,
        request: {
          method: 'acp_attachment_upload',
          params: {
            upload_id: 'upload-01', name: '日志 1.log', mime_type: 'text/plain', total_bytes: file.length, offset,
            data_base64: file.subarray(offset, offset + 256 * 1024).toString('base64'),
          },
        },
      });
      assert.deepEqual(progress, {
        kind: 'acp_attachment_upload',
        payload: {
          upload_id: 'upload-01', received_bytes: offset + 256 * 1024, total_bytes: file.length, complete: offset > 0,
        },
      });
    }

    const plist = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'prompts_list', params: { query: 'Safe', limit: 10 } },
    });
    assert.equal(plist.payload.total, 1);
    assert.equal(plist.payload.items[0].has_secret_refs, true);

    const pdoc = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'prompts_get', params: { id: 'pr-1' } },
    });
    assert.ok(pdoc.payload.body.includes('{{cliora-secret:uuid-1}}'));

    const nstatus = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'notify_channels_status' },
    });
    assert.equal(nstatus.payload.channels[0].redacted_target, 'https://ntfy.sh/<redacted>');

    const ntest = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'notify_channel_test', params: { channel_id: 'ntfy-1' } },
    });
    assert.equal(ntest.payload.ok, true);
  } finally {
    engine?.dispose();
    wsServer.closeAll();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('cross-language PBKDF2-HMAC-SHA256 + ChaCha20-Poly1305 encrypted profile backup KAT matches Rust MobileStore bit-for-bit', () => {
  const salt = new Uint8Array(16).fill(0x11);
  const nonce = new Uint8Array(12).fill(0x22);
  const plaintext = utf8ToBytes('{"version":1,"test":"cliora-backup-kat"}');
  const expectedCiphertextB64 =
    'LzmZKptjDk7AeJQFfYUBEgSm22eqD8btRUHZPVcCnLb8XwBz6M05DCgbjKgwoR2qBIlWPYkl/nA=';

  const envJson = encryptProfileBackupWithParams(
    plaintext,
    'kat-passphrase-2026',
    salt,
    nonce,
    100_000,
  );
  const env = JSON.parse(envJson);
  assert.equal(env.format, 'cliora-mobile-backup-v1');
  assert.equal(env.kdf, 'pbkdf2-hmac-sha256');
  assert.equal(env.cipher, 'chacha20poly1305');
  assert.equal(env.iterations, 100_000);
  assert.equal(env.ciphertext_b64, expectedCiphertextB64);

  // Decrypting the Rust-generated envelope recovers the exact plaintext.
  const decrypted = decryptProfileBackupBytes(envJson, 'kat-passphrase-2026');
  assert.equal(bytesToUtf8(decrypted), '{"version":1,"test":"cliora-backup-kat"}');

  // Tampering with AAD-bound iteration count fails authentication.
  const tampered = JSON.stringify({ ...env, iterations: 120_000 });
  assert.throws(
    () => decryptProfileBackupBytes(tampered, 'kat-passphrase-2026'),
    { code: 'unauthenticated' },
  );
});
