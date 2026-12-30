import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildDesensitizedOsNotification,
  buildPairRequest,
  buildRelayRegister,
  bytesToUtf8,
  canonicalPairRequestTranscript,
  consumeWindowHashPairing,
  decodeBase64,
  decodePairingTicket,
  decodeRelayFrame,
  decryptProfileBackupBytes,
  DEFAULT_WEB_TRANSPORT_CONFIG,
  encodeBase64,
  encodeBase64Url,
  encodePairingUri,
  encodeRelayFrame,
  encryptProfileBackupBytes,
  inspectPairingTicket,
  issuePairingTicket,
  MemoryStorage,
  pairWithUri,
  parseWebHashLaunchParams,
  planBrowserRoutes,
  PROFILE_BACKUP_FORMAT,
  redeemPairingShortCode,
  signPairResponse,
  utf8ToBytes,
  WebClientHandshake,
  WebCompanionEngine,
  WebIdentityKeyPair,
  WebMobileStore,
  WebPublicIdentity,
  WebServerHandshake,
} from '../../mobile-app/src/lib/webEngine/index.ts';
import {
  checkMobileVersions,
  patchAndroidProject,
  patchIosProject,
  REQUIRED_ANDROID_PERMISSIONS,
  REQUIRED_IOS_BONJOUR_SERVICES,
  REQUIRED_IOS_PLIST_STRINGS,
} from '../../scripts/mobile-release.mjs';
import { hmac } from '../../mobile-app/node_modules/@noble/hashes/hmac.js';
import { sha256 } from '../../mobile-app/node_modules/@noble/hashes/sha2.js';
import { x25519 } from '../../mobile-app/node_modules/@noble/curves/ed25519.js';
import {
  canRedeemSameOriginShortCode,
  consumePendingHashPairing,
  isUnsupportedHostMethodError,
  mobileApi,
  redeemPairingShortCode as redeemClientShortCode,
  remoteRpc,
  runBarcodeScannerFlow,
} from '../../mobile-app/src/lib/mobileClient.ts';
import { MAX_CONCURRENT_HOSTS } from '../../mobile-app/src/lib/webEngine/engine.ts';
import { validateAndNormalizeEndpoints } from '../../mobile-app/src/lib/webEngine/routing.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_APP_DIR = path.resolve(__dirname, '../../mobile-app');

test('shared mobile API calls match registered Tauri commands, Rust arguments and PWA handlers', async () => {
  const read = (file) => fs.readFileSync(path.join(MOBILE_APP_DIR, file), 'utf8');
  const registered = Array.from(read('src-tauri/src/lib.rs').matchAll(/commands::(mobile_\w+)/g), (m) => m[1]);
  const commands = read('src-tauri/src/commands.rs');
  const web = Array.from(read('src/lib/webEngine/engine.ts').matchAll(/case '(mobile_\w+)'/g), (m) => m[1]);
  const calls = new Map();
  const previous = globalThis.window;
  try {
    globalThis.window = { __CLIORA_MOBILE_BRIDGE__: {
      invoke: (cmd, args) => calls.set(cmd, Object.keys(args ?? {}).sort()),
    } };
    for (const method of Object.values(mobileApi)) {
      // Supply optional arguments too, including hostId and timeoutMs.
      await method(...Array(8).fill('fixture'));
    }
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
  assert.deepEqual([...calls.keys()].sort(), registered.sort());
  assert.deepEqual(web.sort(), registered);
  const signatures = [...commands.matchAll(/pub (?:async )?fn (mobile_\w+)\(([^)]*)\)/g)];
  assert.deepEqual(signatures.map((m) => m[1]).sort(), registered);
  for (const [, name, signature] of signatures) {
    const keys = [...signature.matchAll(/(?:^|,)\s*(\w+)\s*:/g)]
      .map((m) => m[1]).filter((arg) => arg !== 'state')
      .map((arg) => arg.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()));
    assert.deepEqual(calls.get(name), keys.sort(), name);
  }
});

test('mobile browser notification fallback respects host mutes and passes only routing data to the worker', async () => {
  const engine = new WebCompanionEngine({ storage: new MemoryStorage() });
  const previousNotification = Object.getOwnPropertyDescriptor(globalThis, 'Notification');
  const previousWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const displayed = [];
  try {
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: class {
      static permission = 'granted';
      constructor() { throw new TypeError('Service worker required'); }
    } });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      getRegistration: async () => ({ showNotification: (...args) => displayed.push(args) }),
    } });
    await engine.invoke('mobile_set_notification_context', {
      context: { mutedByHost: { a: ['completed'] }, focusedHostId: null, focusedSessionId: null, locale: 'en' },
    });
    const args = { title: 'Private project', body: 'Private output', kind: 'completed',
      sessionId: 'chat', sessionKind: 'acp' };
    assert.equal(await engine.invoke('mobile_dispatch_local_notification', { ...args, hostId: 'a' }), false);
    assert.equal(await engine.invoke('mobile_dispatch_local_notification', { ...args, hostId: 'b' }), true);
    assert.deepEqual(displayed, [['Cliora', {
      body: 'Task completed',
      data: { hostId: 'b', sessionId: 'chat', sessionKind: 'acp', kind: 'completed' },
    }]]);

    // Switching locale to zh emits closed-set Chinese desensitized labels for all five event kinds.
    displayed.length = 0;
    await engine.invoke('mobile_set_notification_context', {
      context: { mutedByHost: {}, focusedHostId: null, focusedSessionId: null, locale: 'zh' },
    });
    const expectedZh = [
      ['approval', '等待权限审批'],
      ['answer', '等待表单 / 回答'],
      ['failure', '任务执行失败'],
      ['completed', '任务已完成'],
      ['secret_desktop_only', '需回桌面端审批密钥'],
      ['info', '有待处理动态，请打开查看'],
    ];
    for (const [kind, expectedBody] of expectedZh) {
      await engine.invoke('mobile_dispatch_local_notification', {
        title: 'SECRET_TOKEN=leaked {{cliora-secret:abc}}',
        body: 'private diff +password=123',
        kind,
        sessionId: 'chat',
        sessionKind: 'acp',
        hostId: 'b',
      });
      await new Promise((r) => setTimeout(r, 0));
      const last = displayed[displayed.length - 1];
      assert.equal(last[0], 'Cliora');
      assert.equal(last[1].body, expectedBody);
      assert.ok(!JSON.stringify(last).includes('SECRET_TOKEN'));
      assert.ok(!JSON.stringify(last).includes('cliora-secret'));
    }
    const stripped = buildDesensitizedOsNotification('Studio {{cliora-secret:xyz}}\nMac', 'approval', 'en');
    assert.deepEqual(stripped, { title: 'Cliora · Studio Mac', body: 'Waiting for approval' });
  } finally {
    engine.dispose();
    if (previousNotification) Object.defineProperty(globalThis, 'Notification', previousNotification);
    else delete globalThis.Notification;
    if (previousWorker) Object.defineProperty(navigator, 'serviceWorker', previousWorker);
    else delete navigator.serviceWorker;
  }
});

// ---------------------------------------------------------------------------
// In-memory MockWebSocket harness for deterministic Direct & Relay WS testing
// ---------------------------------------------------------------------------

function createMockWsRegistry() {
  const handlers = new Map();

  function register(url, onConnection) {
    handlers.set(url, onConnection);
  }

  function factory(url) {
    const serverHandler = handlers.get(url);
    const clientWs = {
      binaryType: 'arraybuffer',
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data) {
        if (this.readyState !== 1) throw new Error('WebSocket not open');
        const bytes =
          data instanceof Uint8Array
            ? new Uint8Array(data)
            : new Uint8Array(data);
        queueMicrotask(() => {
          serverPeer.onClientMessage?.(bytes);
        });
      },
      close(code = 1000, reason = '') {
        serverPeer.clientClosedCount += 1;
        if (this.readyState === 3) return;
        this.readyState = 3;
        queueMicrotask(() => {
          serverPeer.onClientClose?.(code, reason);
          this.onclose?.({ code, reason });
        });
      },
    };

    const serverPeer = {
      onClientMessage: null,
      onClientClose: null,
      clientClosedCount: 0,
      sendBinary(bytes) {
        if (clientWs.readyState !== 1) return;
        const copy = new Uint8Array(bytes);
        queueMicrotask(() => {
          clientWs.onmessage?.({ data: copy.buffer });
        });
      },
      sendBinaryAndCloseImmediately(bytes, code = 1000, reason = '') {
        if (clientWs.readyState !== 1) return;
        const copy = new Uint8Array(bytes);
        queueMicrotask(() => {
          clientWs.onmessage?.({ data: copy.buffer });
          clientWs.readyState = 3;
          clientWs.onclose?.({ code, reason });
        });
      },
      sendBlobAndCloseImmediately(bytes, code = 1000, reason = '') {
        if (clientWs.readyState !== 1) return;
        const blob = new Blob([new Uint8Array(bytes)]);
        queueMicrotask(() => {
          clientWs.onmessage?.({ data: blob });
          clientWs.readyState = 3;
          clientWs.onclose?.({ code, reason });
        });
      },
      sendMultipleSynchronously(chunks, { asBlob = false, closeAfter = false } = {}) {
        if (clientWs.readyState !== 1) return;
        const prepared = chunks.map((b) =>
          asBlob ? new Blob([new Uint8Array(b)]) : new Uint8Array(b).buffer,
        );
        queueMicrotask(() => {
          for (const data of prepared) {
            clientWs.onmessage?.({ data });
          }
          if (closeAfter) {
            clientWs.readyState = 3;
            clientWs.onclose?.({ code: 1000, reason: '' });
          }
        });
      },
      sendText(text) {
        if (clientWs.readyState !== 1) return;
        queueMicrotask(() => {
          clientWs.onmessage?.({ data: text });
        });
      },
      close(code = 1000, reason = '') {
        if (clientWs.readyState === 3) return;
        clientWs.readyState = 3;
        queueMicrotask(() => {
          clientWs.onclose?.({ code, reason });
        });
      },
    };

    queueMicrotask(() => {
      if (!serverHandler) {
        clientWs.readyState = 3;
        clientWs.onerror?.(new Error(`ECONNREFUSED ${url}`));
        return;
      }
      clientWs.readyState = 1;
      serverHandler(serverPeer);
      clientWs.onopen?.({});
    });

    return clientWs;
  }

  return { register, factory };
}

// ---------------------------------------------------------------------------
// 1. Pure-TS cryptography (Ed25519, X25519, HKDF, ChaCha20-Poly1305)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 2. Dual pairing URI (`cliora-pair://` & Web `#pair=`), hash scrubbing & short code
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 3. Browser mixed-content safe route planning
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 4. Relay binary framing codec
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 5. Storage persistence, redaction & per-host isolation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 6. End-to-end WebCompanionEngine: Direct WS, Relay WS, Catch-up, Revocation & Shutdown
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 7. Native QR barcode scanner state machine (`runBarcodeScannerFlow`)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 8. PWA manifest, icons & viewport accessibility
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 9. Review regression tests: send+immediate-close ordering, PairResponse close,
//    single-use hash consumption, and malformed ticket runtime validation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 10. Short-code HTTP error classification & same-origin runtime guard
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 15. Protocol v2 upgrades: deflate-raw compression, zip-bomb cap,
//     protocol_version_mismatch, Relay Waiting Room, Happy Eyeballs,
//     and 2s foreground liveness probe
// ---------------------------------------------------------------------------

test("crypto identity, X25519+Ed25519 handshake, ChaCha20-Poly1305 cipher, v2 compression, and zero crypto.subtle", async () => {
  // WebIdentityKeyPair & WebPublicIdentity derive ID/fingerprint and enforce strict Ed25519
  (() => {
  const kp = WebIdentityKeyPair.generate();
  const pub = kp.publicIdentity();

  assert.match(pub.id(), /^[0-9a-f]{32}$/);
  assert.match(pub.fingerprint(), /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(pub.hostId(), pub.id());
  assert.equal(pub.deviceId(), pub.id());

  // Round-trip via secret seed b64
  const restored = WebIdentityKeyPair.fromSecretB64(kp.toSecretB64());
  assert.equal(restored.publicIdentity().toB64(), pub.toB64());

  const msg = utf8ToBytes('cliora-remote-v1-test-payload');
  const sig = kp.signB64(msg);
  pub.verifyB64(msg, sig);

  // Tampered message rejected
  assert.throws(() => pub.verifyB64(utf8ToBytes('cliora-remote-v1-tampered'), sig), {
    code: 'unauthenticated',
  });

  // Small-order / weak Ed25519 public key (identity point: 0x01 followed by 31 zeros) rejected
  const identityPoint = new Uint8Array(32);
  identityPoint[0] = 1;
  assert.throws(() => WebPublicIdentity.fromBytes(identityPoint), {
    code: 'pairing_invalid',
  });
  })();

  // Mutual X25519+Ed25519 handshake & ChaCha20-Poly1305 SessionCipher enforce anti-replay and direction
  (() => {
  const hostKp = WebIdentityKeyPair.generate();
  const deviceKp = WebIdentityKeyPair.generate();

  const { handshake: clientHs, clientHello } = WebClientHandshake.initiate(
    deviceKp,
    hostKp.publicIdentity(),
    1_700_000_000,
  );
  const { handshake: serverHs, serverHello } = WebServerHandshake.respond(
    hostKp,
    clientHello,
    deviceKp.publicIdentity(),
    'control',
    false,
  );
  const { clientFinish, cipher: clientCipher, outcome: clientOutcome } =
    clientHs.processServerHello(serverHello);
  const { cipher: serverCipher, outcome: serverOutcome } =
    serverHs.verifyClientFinish(clientFinish);

  assert.equal(clientOutcome.sessionBindingIdHex, serverOutcome.sessionBindingIdHex);
  assert.equal(clientOutcome.sessionBindingIdHex.length, 64);
  assert.equal(clientOutcome.permission, 'control');
  assert.equal(clientOutcome.allowPersistentRules, false);

  // Bidirectional encrypted JSON round-trip (v2 frame header = 0x02)
  const frame0 = clientCipher.encryptJson({ type: 'ping', timestamp: 123 });
  assert.equal(frame0[0], 0x02); // version
  assert.equal(frame0[1], 0x01); // c2s direction
  assert.deepEqual(serverCipher.decryptJson(frame0), { type: 'ping', timestamp: 123 });

  const sFrame0 = serverCipher.encryptJson({ type: 'pong', timestamp: 123 });
  assert.equal(sFrame0[0], 0x02);
  assert.equal(sFrame0[1], 0x02); // s2c direction
  assert.deepEqual(clientCipher.decryptJson(sFrame0), { type: 'pong', timestamp: 123 });

  // Anti-replay: re-decrypting frame0 must fail
  assert.throws(() => serverCipher.decrypt(frame0), { code: 'unauthenticated' });

  // Reflection attack: feeding client's own c2s frame back into clientCipher.decrypt must fail
  const frame1 = clientCipher.encryptJson({ type: 'ping', timestamp: 456 });
  assert.throws(() => clientCipher.decrypt(frame1), { code: 'unauthenticated' });

  // Tampered header/AAD or ciphertext must fail WITHOUT desynchronizing nextExpectedSeq
  const tampered = new Uint8Array(frame1);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => serverCipher.decrypt(tampered), { code: 'unauthenticated' });
  assert.equal(serverCipher.recv.nextExpectedSeq(), 1n);
  // Genuine frame1 still decrypts cleanly at seq=1
  assert.deepEqual(serverCipher.decryptJson(frame1), { type: 'ping', timestamp: 456 });

  // Non-contributory all-zero X25519 peer public key rejected
  const badHello = {
    ...clientHello,
    client_ephemeral_pub_b64: encodeBase64(new Uint8Array(32)),
  };
  assert.throws(
    () => WebServerHandshake.respond(hostKp, badHello, deviceKp.publicIdentity(), 'control', false),
    { code: 'unauthenticated' },
  );
  })();

  // webEngine has zero crypto.subtle dependencies and authenticates PairRequest MAC + Ed25519
  (() => {
  // Static check: no source file in webEngine/ references crypto.subtle.
  const webEngineDir = path.join(MOBILE_APP_DIR, 'src/lib/webEngine');
  for (const file of fs.readdirSync(webEngineDir)) {
    if (!file.endsWith('.ts')) continue;
    const src = fs.readFileSync(path.join(webEngineDir, file), 'utf8');
    // Ignore comments mentioning "crypto.subtle" by checking executable tokens outside comments
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(
      stripped.includes('subtle'),
      false,
      `${file} must not reference crypto.subtle for LAN HTTP non-secure context compatibility`,
    );
  }

  // Verify PairRequest HMAC-SHA256 + Ed25519 signature transcript matches specification.
  const hostKp = WebIdentityKeyPair.generate();
  const deviceKp = WebIdentityKeyPair.generate();
  const now = 1_700_000_000;
  const ticket = issuePairingTicket(
    hostKp,
    'LAN Host',
    [{ kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );
  const ephPub = x25519.getPublicKey(x25519.utils.randomSecretKey());
  const req = buildPairRequest(ticket, deviceKp, ephPub, 'Safari LAN', 'web');
  const transcript = canonicalPairRequestTranscript(req, ticket.host_id);
  const expectedMac = encodeBase64(hmac(sha256, decodeBase64(ticket.pairing_secret_b64), transcript));
  assert.equal(req.mac_b64, expectedMac);
  deviceKp.publicIdentity().verifyB64(transcript, req.device_signature_b64);

  // Verify WebCompanionEngine captures and scrubs `#pair=...` automatically on boot.
  const payload = encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)));
  const scrubbed = [];
  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    consumeLocationHash: true,
    locationObj: { hash: `#pair=${payload}&session=s-7&kind=acp`, pathname: '/', search: '' },
    historyObj: {
      replaceState(_d, _u, url) {
        scrubbed.push(url);
      },
    },
  });
  try {
    assert.deepEqual(scrubbed, ['/']);
    const pending = engine.peekPendingHashPairing();
    assert.equal(pending?.targetSessionId, 's-7');
    assert.equal(pending?.targetSessionKind, 'acp');
    const consumed = engine.consumePendingHashPairing();
    assert.equal(consumed?.payload, payload);
    assert.equal(engine.peekPendingHashPairing(), null);
  } finally {
    engine.dispose();
  }
  })();

  // v2 SessionCipher deflate-raw compression, incompressible fallback, async path, and zip-bomb cap
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const deviceKp = WebIdentityKeyPair.generate();
  const { handshake: clientHs, clientHello } = WebClientHandshake.initiate(
    deviceKp,
    hostKp.publicIdentity(),
    1_700_000_000,
  );
  const { handshake: serverHs, serverHello } = WebServerHandshake.respond(
    hostKp,
    clientHello,
    deviceKp.publicIdentity(),
    'control',
    false,
  );
  const { clientFinish, cipher: clientCipher } = clientHs.processServerHello(serverHello);
  const { cipher: serverCipher } = serverHs.verifyClientFinish(clientFinish);

  // 1. Repetitive >= 1 KiB payload compresses via deflate-raw (codec = 0x01)
  const bigObj = { type: 'event', text: 'cliora-acp-log-line-0123456789\n'.repeat(160) };
  const rawJsonLen = utf8ToBytes(JSON.stringify(bigObj)).length;
  const compressedFrame = await clientCipher.encryptJsonAsync(bigObj);
  assert.equal(compressedFrame[0], 0x02);
  assert.ok(compressedFrame.length < rawJsonLen / 3, 'repetitive payload should shrink >3x');
  assert.deepEqual(await serverCipher.decryptJsonAsync(compressedFrame), bigObj);

  // 2. Legacy v1 header (0x01) rejected with protocol_version_mismatch without advancing seq
  const fakeV1Frame = new Uint8Array(compressedFrame);
  fakeV1Frame[0] = 0x01;
  assert.throws(
    () => serverCipher.decrypt(fakeV1Frame),
    (err) => err && err.code === 'protocol_version_mismatch',
  );
  assert.equal(serverCipher.recv.nextExpectedSeq(), 1n);

  // 3. Zip bomb (> MAX_DECOMPRESSED_BYTES = 16 MiB) rejected cleanly without desyncing seq
  const zlib = process.getBuiltinModule('node:zlib');
  const hugeZeros = new Uint8Array(17 * 1024 * 1024);
  const bombDeflated = zlib.deflateRawSync(hugeZeros);
  const bombInner = new Uint8Array(1 + bombDeflated.length);
  bombInner[0] = 0x01;
  bombInner.set(bombDeflated, 1);
  // Encrypt using seq=1 (clientCipher.send is at seq=1)
  const bombFrame = clientCipher.send.encryptRawInner(bombInner);
  assert.throws(
    () => serverCipher.decrypt(bombFrame),
    (err) => err && err.code === 'invalid_request',
  );
  // Sequence counter must NOT have advanced past 1
  assert.equal(serverCipher.recv.nextExpectedSeq(), 1n);
  })();
});

test("pairing URI/hash/ticket decoding, short-code redemption, and browser route planning", async () => {
  // Dual pairing parser supports cliora-pair:// and Web #pair=, rejects expired/tampered, and clears hash
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const now = 1_700_000_000;
  const ticket = issuePairingTicket(
    hostKp,
    'Studio Mac',
    [
      { kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 },
      { kind: 'tunnel', url: 'wss://studio.trycloudflare.com/ws', priority: 30 },
    ],
    { nowSecs: now, ttlSecs: 300 },
  );

  const nativeUri = encodePairingUri(ticket);
  const payload = encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)));
  const webUrl = `https://studio.trycloudflare.com/#pair=${payload}&session=acp%2D42%2Fmain&kind=acp`;

  const previewNative = inspectPairingTicket(nativeUri, now + 10);
  const previewWeb = inspectPairingTicket(webUrl, now + 10);
  assert.deepEqual(previewWeb, previewNative);
  assert.equal(previewWeb.hostName, 'Studio Mac');
  assert.equal(previewWeb.ticketId, ticket.ticket_id);

  // Expiry rejected
  assert.throws(() => decodePairingTicket(webUrl, now + 301), { code: 'pairing_expired' });

  // Tampered host_name rejected
  const tamperedTicket = { ...ticket, host_name: 'Evil Host' };
  const tamperedUri = encodePairingUri(tamperedTicket);
  assert.throws(() => decodePairingTicket(tamperedUri, now + 10), { code: 'pairing_invalid' });

  // Hash launch parsing + immediate history.replaceState scrubbing
  const parsed = parseWebHashLaunchParams(webUrl);
  assert.equal(parsed?.uri, nativeUri);
  assert.equal(parsed?.targetSessionId, 'acp-42/main');
  assert.equal(parsed?.targetSessionKind, 'acp');

  const replacedCalls = [];
  const fakeLocation = {
    hash: `#pair=${payload}&session=pty%2D9&kind=pty`,
    pathname: '/app',
    search: '?lang=zh',
  };
  const fakeHistory = {
    replaceState(data, unused, url) {
      replacedCalls.push({ data, unused, url });
    },
  };
  const consumed = consumeWindowHashPairing(fakeLocation, fakeHistory);
  assert.equal(consumed?.uri, nativeUri);
  assert.equal(consumed?.targetSessionId, 'pty-9');
  assert.equal(consumed?.targetSessionKind, 'pty');
  assert.deepEqual(replacedCalls, [{ data: null, unused: '', url: '/app?lang=zh' }]);

  // Short code redemption via mocked fetch
  const redeemed = await redeemPairingShortCode(
    'http://192.168.1.50:37219/',
    'ABCD-2345',
    async (url, init) => {
      assert.equal(url, 'http://192.168.1.50:37219/api/pair-code');
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { code: 'ABCD-2345' });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            uri: nativeUri,
            ticketId: ticket.ticket_id,
            expiresAt: ticket.expires_at,
            targetSessionId: 'acp-42/main',
            targetSessionKind: 'acp',
          };
        },
      };
    },
  );
  assert.equal(redeemed.uri, nativeUri);
  assert.equal(redeemed.targetSessionId, 'acp-42/main');
  assert.equal(redeemed.targetSessionKind, 'acp');
  })();

  // planBrowserRoutes blocks non-loopback ws:// on HTTPS pages and prefers same-origin routes
  (() => {
  const endpoints = [
    { kind: 'lan', url: 'ws://192.168.1.10:37219/ws', priority: 10 },
    { kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 },
    { kind: 'tailscale', url: 'ws://100.88.1.2:37219/ws', priority: 20 },
    { kind: 'tunnel', url: 'wss://demo.trycloudflare.com/ws', priority: 30 },
    { kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 },
  ];

  // HTTPS page hosted on quick tunnel: skips ws:// routes and puts same-origin wss:// first.
  const httpsPlan = planBrowserRoutes(endpoints, {
    protocol: 'https:',
    host: 'demo.trycloudflare.com',
  });
  const runnableHttps = httpsPlan.filter((r) => !r.skipReason);
  const skippedHttps = httpsPlan.filter((r) => r.skipReason);
  assert.deepEqual(
    runnableHttps.map((r) => r.candidate.url),
    ['wss://demo.trycloudflare.com/ws', 'wss://relay.example.com/ws'],
  );
  assert.equal(skippedHttps.length, 3);
  assert.ok(skippedHttps.every((r) => r.skipReason.includes('mixed_content_blocked')));

  // HTTP LAN page: puts same-origin LAN IP first before other LAN/Tailscale/Tunnel/Relay routes.
  const httpPlan = planBrowserRoutes(endpoints, {
    protocol: 'http:',
    host: '192.168.1.50:37219',
  });
  assert.equal(httpPlan[0].candidate.url, 'ws://192.168.1.50:37219/ws');
  assert.equal(httpPlan[0].skipReason, null);
  assert.equal(httpPlan.filter((r) => r.skipReason).length, 0);
  })();

  // consumePendingHashPairing returns a post-init #pair=... ticket only once (single-use)
  (() => {
  const prevWindow = globalThis.window;
  const hostKp = WebIdentityKeyPair.generate();
  const ticket = issuePairingTicket(
    hostKp,
    'Hash Host',
    [{ kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 }],
  );
  const payload = encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)));

  const mockLocation = { hash: '', pathname: '/', search: '' };
  const mockHistory = {
    replaceState(_data, _unused, url) {
      const idx = typeof url === 'string' ? url.indexOf('#') : -1;
      mockLocation.hash = idx >= 0 ? url.slice(idx) : '';
    },
  };

  globalThis.window = {
    location: mockLocation,
    history: mockHistory,
  };

  try {
    // Initial boot with empty hash
    assert.equal(consumePendingHashPairing(), null);

    // Simulate post-init hashchange delivering a new #pair=... ticket
    mockLocation.hash = `#pair=${payload}&session=acp-99&kind=acp`;

    const first = consumePendingHashPairing();
    assert.equal(first?.payload, payload);
    assert.equal(first?.targetSessionId, 'acp-99');
    assert.equal(mockLocation.hash, '');

    // Second call (e.g. React StrictMode double effect) MUST return null, never replay the ticket
    const second = consumePendingHashPairing();
    assert.equal(second, null);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  })();

  // decodePairingTicket rejects malformed JSON field types with pairing_invalid (never raw TypeError/RangeError)
  (() => {
  const hostKp = WebIdentityKeyPair.generate();
  const now = 1_700_000_000;
  const validTicket = issuePairingTicket(
    hostKp,
    'Valid Host',
    [{ kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );

  const malformedCases = [
    { ...validTicket, host_name: 12345 },
    { ...validTicket, host_id: null },
    { ...validTicket, host_pubkey_b64: 999 },
    { ...validTicket, pairing_secret_b64: {} },
    { ...validTicket, host_signature_b64: [] },
    { ...validTicket, issued_at: 'not-a-number' },
    { ...validTicket, expires_at: -5 },
    { ...validTicket, relay_room_id: 42 },
    { ...validTicket, relay_room_token_b64: true },
    { ...validTicket, endpoints: [{ kind: 'carrier_pigeon', url: 'ws://x/ws', priority: 1 }] },
    { ...validTicket, endpoints: [{ kind: 'lan', url: 123, priority: 1 }] },
    { ...validTicket, endpoints: [{ kind: 'lan', url: 'ws://x/ws', priority: 999 }] },
    { ...validTicket, endpoints: [null] },
  ];

  for (const bad of malformedCases) {
    const badUri = `cliora-pair://v2/${encodeBase64Url(utf8ToBytes(JSON.stringify(bad)))}`;
    assert.throws(
      () => decodePairingTicket(badUri, now),
      (err) => err && err.name === 'ProtocolEngineError' && err.code === 'pairing_invalid',
      `Expected ProtocolEngineError(pairing_invalid) for ${JSON.stringify(bad)}`,
    );
  }

  // Legacy v1 pairing URIs must fail explicitly with protocol_version_mismatch
  const v1Uri = `cliora-pair://v1/${encodeBase64Url(utf8ToBytes(JSON.stringify({ ...validTicket, version: 1 })))}`;
  assert.throws(
    () => decodePairingTicket(v1Uri, now),
    (err) => err && err.name === 'ProtocolEngineError' && err.code === 'protocol_version_mismatch',
    'Expected protocol_version_mismatch for legacy v1 pairing URI',
  );
  })();

  // redeemPairingShortCode classifies desktop 404/429/500/200 and non-desktop 405/404/200 HTML responses accurately
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const ticket = issuePairingTicket(
    hostKp,
    'Short Code Desktop',
    [{ kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 }],
  );
  const validUri = encodePairingUri(ticket);

  const mockFetch = (status, body, contentType = 'application/json; charset=utf-8') => async () =>
    new Response(body, { status, headers: { 'Content-Type': contentType } });

  // 1. 404 JSON { error: 'invalid_or_expired_code' } -> pairing_expired
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(404, JSON.stringify({ error: 'invalid_or_expired_code' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'pairing_expired' &&
      err.retryable === false,
  );

  // 1b. 404 JSON { error: 'pairing_expired' } -> pairing_expired
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(404, JSON.stringify({ error: 'pairing_expired' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'pairing_expired' &&
      err.retryable === false,
  );

  // 2. 429 -> rate_limited (retryable: true)
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(429, JSON.stringify({ error: 'rate_limited' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'rate_limited' &&
      err.retryable === true,
  );

  // 3. 405 (Relay / static host) -> short_code_unsupported_origin
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'https://relay.example.com',
        'ABCD-2345',
        mockFetch(405, JSON.stringify({ error: 'method_not_allowed' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_unsupported_origin' &&
      err.retryable === false,
  );

  // 4. 404 non-JSON HTML (non-desktop host) -> short_code_unsupported_origin
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'https://static.example.com',
        'ABCD-2345',
        mockFetch(404, '<!doctype html><html><body>404 Not Found</body></html>', 'text/html'),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_unsupported_origin' &&
      err.retryable === false,
  );

  // 4b. 404 non-desktop JSON payload -> short_code_unsupported_origin
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'https://static.example.com',
        'ABCD-2345',
        mockFetch(404, JSON.stringify({ error: 'not_found' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_unsupported_origin' &&
      err.retryable === false,
  );

  // 5. 200 non-JSON HTML SPA fallback -> short_code_unsupported_origin
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'https://spa-host.example.com',
        'ABCD-2345',
        mockFetch(200, '<!doctype html><html><div id="root"></div></html>', 'text/html'),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_unsupported_origin' &&
      err.retryable === false,
  );

  // 6. 500 JSON error -> short_code_failed
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(500, JSON.stringify({ error: 'internal_server_error' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_failed' &&
      err.retryable === true,
  );

  // 6b. 400 JSON error -> short_code_failed
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(400, JSON.stringify({ error: 'invalid_json' })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'short_code_failed' &&
      err.retryable === false,
  );

  // 7. 200 valid JSON missing `uri` -> pairing_invalid
  await assert.rejects(
    () =>
      redeemPairingShortCode(
        'http://192.168.1.50:37219',
        'ABCD-2345',
        mockFetch(200, JSON.stringify({ ticketId: ticket.ticket_id })),
      ),
    (err) =>
      err.name === 'ProtocolEngineError' &&
      err.code === 'pairing_invalid' &&
      err.retryable === false,
  );

  // 8. 200 valid JSON -> decoded ShortCodeRedeemResult
  const redeemed = await redeemPairingShortCode(
    'http://192.168.1.50:37219/',
    'ABCD-2345',
    mockFetch(
      200,
      JSON.stringify({
        uri: validUri,
        ticketId: ticket.ticket_id,
        expiresAt: ticket.expires_at,
        targetSessionId: 'acp-7',
        targetSessionKind: 'ACP',
      }),
    ),
  );
  assert.deepEqual(redeemed, {
    uri: validUri,
    ticketId: ticket.ticket_id,
    expiresAt: ticket.expires_at,
    targetSessionId: 'acp-7',
    targetSessionKind: 'acp',
  });
  })();

  // canRedeemSameOriginShortCode and mobileClient.redeemPairingShortCode guard non-Web/Tauri origins and support test bridges
  await (async () => {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('fetch should not have been called');
  };

  try {
    // 1. Desktop-served LAN HTTP Web origin -> allowed
    globalThis.window = {
      location: {
        protocol: 'http:',
        hostname: '192.168.1.50',
        origin: 'http://192.168.1.50:37219',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), true);

    // 2. HTTPS tunnel Web origin -> allowed
    globalThis.window = {
      location: {
        protocol: 'https:',
        hostname: 'studio.trycloudflare.com',
        origin: 'https://studio.trycloudflare.com',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), true);

    // 3. Tauri native WebView (`__TAURI_INTERNALS__`) -> blocked without fetch
    globalThis.window = {
      __TAURI_INTERNALS__: { invoke: async () => null },
      location: {
        protocol: 'tauri:',
        hostname: 'localhost',
        origin: 'tauri://localhost',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), false);
    await assert.rejects(
      () => redeemClientShortCode('ABCD-2345'),
      (err) => err.code === 'short_code_unsupported_origin' && err.retryable === false,
    );
    assert.equal(fetchCalls, 0);

    // 4. Android/Windows Tauri WebView hostname `http://tauri.localhost` -> blocked without fetch
    globalThis.window = {
      location: {
        protocol: 'http:',
        hostname: 'tauri.localhost',
        origin: 'http://tauri.localhost',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), false);
    await assert.rejects(
      () => redeemClientShortCode('ABCD-2345'),
      (err) => err.code === 'short_code_unsupported_origin' && err.retryable === false,
    );
    assert.equal(fetchCalls, 0);

    // 5. Injected Native App bridge (no redeemShortCode, no override) -> blocked without fetch
    globalThis.window = {
      __CLIORA_MOBILE_BRIDGE__: {
        invoke: async () => null,
      },
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:4173',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), false);
    await assert.rejects(
      () => redeemClientShortCode('ABCD-2345'),
      (err) => err.code === 'short_code_unsupported_origin' && err.retryable === false,
    );
    assert.equal(fetchCalls, 0);

    // 6. Injected bridge with `redeemShortCode` -> allowed & delegates + normalizes errors
    let delegatedCode = null;
    globalThis.window = {
      __CLIORA_MOBILE_BRIDGE__: {
        invoke: async () => null,
        redeemShortCode: async (code) => {
          delegatedCode = code;
          if (code === 'FAIL-9999') {
            throw { code: 'short_code_unsupported_origin', message: 'Relay 405', retryable: false };
          }
          return {
            uri: 'cliora-pair://v1/mock',
            ticketId: 't-1',
            expiresAt: 1_800_000_000,
            targetSessionId: 'acp-1',
            targetSessionKind: 'acp',
          };
        },
      },
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:4173',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), true);
    const bridgeResult = await redeemClientShortCode('ABCD-2345');
    assert.equal(delegatedCode, 'ABCD-2345');
    assert.equal(bridgeResult.uri, 'cliora-pair://v1/mock');
    await assert.rejects(
      () => redeemClientShortCode('FAIL-9999'),
      (err) => err.code === 'short_code_unsupported_origin' && err.message === 'Relay 405',
    );
    assert.equal(fetchCalls, 0);

    // 7. Injected bridge with explicit `canRedeemSameOriginShortCode: false` overrides `redeemShortCode`
    let shouldNotBeCalled = false;
    globalThis.window = {
      __CLIORA_MOBILE_BRIDGE__: {
        invoke: async () => null,
        canRedeemSameOriginShortCode: false,
        redeemShortCode: async () => {
          shouldNotBeCalled = true;
          throw new Error('should not run');
        },
      },
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:4173',
      },
    };
    assert.equal(canRedeemSameOriginShortCode(), false);
    await assert.rejects(
      () => redeemClientShortCode('ABCD-2345'),
      (err) => err.code === 'short_code_unsupported_origin' && err.retryable === false,
    );
    assert.equal(shouldNotBeCalled, false);
    assert.equal(fetchCalls, 0);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
    globalThis.fetch = prevFetch;
  }
  })();
});

test("RelayFrame codec, WebMobileStore persistence/secret isolation, and PWA manifest/scanner flows", async () => {
  // RelayFrame encode/decode round-trips Register, Forward opaque payload, and control signals
  (() => {
  const token = utf8ToBytes('super-secret-relay-room-token');
  const reg = buildRelayRegister(token, 'room-42', 'client', null, 1_700_000_000, encodeBase64(new Uint8Array(16)));
  const encodedReg = encodeRelayFrame({ type: 'register', data: reg });
  assert.equal(encodedReg[0], 0x01);
  const decodedReg = decodeRelayFrame(encodedReg);
  assert.equal(decodedReg.type, 'register');
  assert.equal(decodedReg.data.auth_mac_b64, reg.auth_mac_b64);

  const opaque = new Uint8Array([0x01, 0x01, 0xde, 0xad, 0xbe, 0xef]);
  const encodedFwd = encodeRelayFrame({ type: 'forward', conn_id: 'conn-99', payload: opaque });
  assert.equal(encodedFwd[0], 0x03);
  const decodedFwd = decodeRelayFrame(encodedFwd);
  assert.equal(decodedFwd.type, 'forward');
  assert.equal(decodedFwd.conn_id, 'conn-99');
  assert.deepEqual(decodedFwd.payload, opaque);

  const offline = decodeRelayFrame(
    encodeRelayFrame({ type: 'host_offline', room_id: 'room-42', reason: 'sleeping' }),
  );
  assert.deepEqual(offline, { type: 'host_offline', room_id: 'room-42', reason: 'sleeping' });
  })();

  // WebMobileStore persists web identity, isolates per-host caches, and never leaks secrets in DTOs
  (() => {
  const mem = new MemoryStorage();
  const store1 = new WebMobileStore(mem);
  const id1 = store1.deviceIdentitySummary();
  assert.equal(id1.platform, 'web');
  assert.equal(JSON.stringify(id1).includes('secret'), false);

  store1.setDeviceName('Safari iPhone');
  const store2 = new WebMobileStore(mem);
  const id2 = store2.deviceIdentitySummary();
  assert.equal(id2.deviceId, id1.deviceId);
  assert.equal(id2.deviceName, 'Safari iPhone');

  const hostKpA = WebIdentityKeyPair.generate();
  const hostKpB = WebIdentityKeyPair.generate();
  const hostIdA = hostKpA.publicIdentity().hostId();
  const hostIdB = hostKpB.publicIdentity().hostId();

  const summaryA = store2.upsertHost(
    {
      hostId: hostIdA,
      hostName: 'Mac Studio',
      hostPubkeyB64: hostKpA.publicIdentity().toB64(),
      hostFingerprint: hostKpA.publicIdentity().fingerprint(),
      permission: 'control',
      allowPersistentRules: false,
      endpoints: [{ kind: 'lan', url: 'ws://192.168.1.50:37219/ws', priority: 10 }],
      relayRoomId: 'room-a',
      relayRoomTokenB64: encodeBase64(utf8ToBytes('top-secret-token')),
      pairedAt: 1_700_000_000,
    },
    true,
  );
  assert.equal(summaryA.hasRelayToken, true);
  assert.equal(JSON.stringify(summaryA).includes('top-secret-token'), false);

  store2.upsertHost(
    {
      hostId: hostIdB,
      hostName: 'Linux Box',
      hostPubkeyB64: hostKpB.publicIdentity().toB64(),
      hostFingerprint: hostKpB.publicIdentity().fingerprint(),
      permission: 'readonly',
      allowPersistentRules: false,
      endpoints: [{ kind: 'lan', url: 'ws://192.168.1.60:37219/ws', priority: 10 }],
      pairedAt: 1_700_000_010,
    },
    false,
  );

  store2.saveOverviewCache(
    hostIdA,
    {
      host_id: hostIdA,
      host_name: 'Mac Studio',
      synced_at: 100,
      adapter_catalog: {},
      quota_items: [],
      usage_report: null,
      recent_history: [],
      failures: [],
    },
    101,
  );
  store2.saveOverviewCache(
    hostIdB,
    {
      host_id: hostIdB,
      host_name: 'Linux Box',
      synced_at: 200,
      adapter_catalog: {},
      quota_items: [],
      usage_report: null,
      recent_history: [],
      failures: [],
    },
    201,
  );

  assert.throws(() => store2.loadOverviewCache('../escape'), { code: 'invalid_request' });
  store2.removeHost(hostIdA);
  assert.equal(store2.loadOverviewCache(hostIdA), null);
  assert.equal(store2.loadOverviewCache(hostIdB)?.snapshot.host_name, 'Linux Box');
  })();

  // scanner startup failures stay retryable and never echo raw plugin diagnostics
  await (async () => {
  for (const [message, reason] of [
    ['CAMERA_IN_USE', 'camera_busy'],
    ['Camera initialization failed: sensitive details', 'scan_failed'],
  ]) {
    const doc = { dataset: {} };
    const result = await runBarcodeScannerFlow({
      Format: { QRCode: 'QR_CODE' },
      checkPermissions: async () => 'granted',
      scan: async () => { throw new Error(message); },
    }, doc);
    assert.deepEqual(result, { status: 'failed', reason });
    assert.equal(doc.dataset.qrScanning, undefined);
  }
  })();

  // runBarcodeScannerFlow handles scanned, prompt->denied, cancelled, unsupported, and data-qr-scanning cleanup
  await (async () => {
  const makeDoc = () => ({ dataset: {} });

  // Case 1: Granted & scanned, verifies `data-qr-scanning` is set during scan and removed after.
  {
    const doc = makeDoc();
    let seenDuringScan = null;
    const res = await runBarcodeScannerFlow(
      {
        Format: { QRCode: 'QR_CODE' },
        checkPermissions: async () => 'granted',
        requestPermissions: async () => 'granted',
        scan: async () => {
          seenDuringScan = doc.dataset.qrScanning;
          return { content: 'https://demo.trycloudflare.com/#pair=abc123' };
        },
        cancel: async () => {},
      },
      doc,
    );
    assert.equal(seenDuringScan, 'true');
    assert.equal(doc.dataset.qrScanning, undefined);
    assert.deepEqual(res, {
      status: 'scanned',
      value: 'https://demo.trycloudflare.com/#pair=abc123',
    });
  }

  // Case 2: Prompt -> requestPermissions denied -> structured `denied`
  {
    const doc = makeDoc();
    let scanCalled = false;
    const res = await runBarcodeScannerFlow(
      {
        Format: { QRCode: 'QR_CODE' },
        checkPermissions: async () => 'prompt',
        requestPermissions: async () => 'denied',
        scan: async () => {
          scanCalled = true;
          return { content: 'never' };
        },
        cancel: async () => {},
      },
      doc,
    );
    assert.equal(scanCalled, false);
    assert.equal(res.status, 'denied');
    assert.equal(doc.dataset.qrScanning, undefined);
  }

  // Case 3: User cancels scan -> structured `cancelled` & cleanup
  {
    const doc = makeDoc();
    const res = await runBarcodeScannerFlow(
      {
        Format: { QRCode: 'QR_CODE' },
        checkPermissions: async () => 'granted',
        requestPermissions: async () => 'granted',
        scan: async () => {
          assert.equal(doc.dataset.qrScanning, 'true');
          throw new Error('User cancelled barcode scanning');
        },
        cancel: async () => {},
      },
      doc,
    );
    assert.deepEqual(res, { status: 'cancelled' });
    assert.equal(doc.dataset.qrScanning, undefined);
  }

  // Case 4: Plugin unsupported on platform -> structured `unsupported`
  {
    const doc = makeDoc();
    const res = await runBarcodeScannerFlow(
      {
        Format: { QRCode: 'QR_CODE' },
        checkPermissions: async () => {
          throw new Error('Plugin barcode-scanner is not implemented on desktop');
        },
        requestPermissions: async () => 'denied',
        scan: async () => ({ content: '' }),
        cancel: async () => {},
      },
      doc,
    );
    assert.equal(res.status, 'unsupported');
    assert.equal(doc.dataset.qrScanning, undefined);
  }
  })();

  // PWA manifest, icons, and accessible viewport (no user-scalable=no) are configured
  (() => {
  const manifestPath = path.join(MOBILE_APP_DIR, 'public/manifest.webmanifest');
  const htmlPath = path.join(MOBILE_APP_DIR, 'index.html');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    const rel = icon.src.replace(/^\/+/, '');
    const iconFile = path.join(MOBILE_APP_DIR, 'public', rel);
    assert.ok(fs.existsSync(iconFile), `Missing PWA icon referenced by manifest: ${icon.src}`);
  }
  assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 2, 'manifest must define shortcuts');
  const shortcutUrls = manifest.shortcuts.map((s) => s.url);
  assert.ok(shortcutUrls.includes('/?action=new'), 'manifest shortcuts must include /?action=new');
  assert.ok(shortcutUrls.includes('/?action=search'), 'manifest shortcuts must include /?action=search');
  for (const shortcut of manifest.shortcuts) {
    for (const icon of shortcut.icons ?? []) {
      const iconFile = path.join(MOBILE_APP_DIR, 'public', icon.src.replace(/^\/+/, ''));
      assert.ok(fs.existsSync(iconFile), `Missing shortcut icon: ${icon.src}`);
    }
  }
  assert.equal(manifest.share_target?.action, '/');
  assert.equal(manifest.share_target?.method, 'GET');
  assert.deepEqual(manifest.share_target?.params, {
    title: 'share_title',
    text: 'share_text',
    url: 'share_url',
  });

  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(html.includes('rel="manifest"'), 'index.html must link manifest.webmanifest');
  assert.ok(!html.includes('user-scalable=no'), 'index.html must not block pinch zoom with user-scalable=no');
  })();
});

test('A relay configured as a tunnel gives actionable feedback and allows another pairing route', async () => {
  const host = WebIdentityKeyPair.generate();
  const device = WebIdentityKeyPair.generate();
  const registry = createMockWsRegistry();
  const tunnel = { kind: 'tunnel', url: 'wss://relay.example.test/ws', priority: 30 };
  const direct = { kind: 'tunnel', url: 'wss://desktop.example.test/ws', priority: 31 };
  registry.register(tunnel.url, (peer) => {
    peer.onClientMessage = () => {
      peer.sendBinary(encodeRelayFrame({
        type: 'error', code: 'protocol_error', message: 'invalid register frame',
      }));
    };
  });
  registry.register(direct.url, (peer) => {
    peer.onClientMessage = (bytes) => {
      const request = JSON.parse(bytesToUtf8(bytes));
      const receipt = signPairResponse(host, request.ticket_id, 'Desktop', device.publicIdentity(),
        'readonly', [direct], null, now);
      peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...receipt })));
    };
  });
  const now = Math.floor(Date.now() / 1000);
  function pair(endpoints) {
    const ticket = issuePairingTicket(host, 'Desktop', endpoints, { nowSecs: now, ttlSecs: 300 });
    const uri = encodePairingUri(ticket);
    assert.equal(inspectPairingTicket(uri).hostName, 'Desktop');
    return pairWithUri(uri, device, 'Phone', 'web', now, {
      ...DEFAULT_WEB_TRANSPORT_CONFIG, webSocketFactory: registry.factory,
    });
  }
  await assert.rejects(pair([tunnel]), { code: 'relay_as_tunnel' });
  const result = await pair([tunnel, direct]);
  assert.deepEqual(result.attempts.map((a) => a.outcome), ['failed', 'connected']);
});

test("WebCompanionEngine Direct WS pairing, E2EE RPC, plaintext rejection, and pairWithUri cleanup", async () => {
  // WebCompanionEngine completes Direct WS pairing, E2EE RPC, live events, cache fallback & revocation lockout
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const hostUrl = 'ws://192.168.1.50:37219/ws';
  const registry = createMockWsRegistry();

  let pairedDevicePub = null;
  let activeServerPeer = null;
  let activeServerCipher = null;
  let revokedOnServer = false;

  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Studio Desktop',
    [{ kind: 'lan', url: hostUrl, priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );
  const webHashUrl = `http://192.168.1.50:37219/#pair=${encodeBase64Url(utf8ToBytes(JSON.stringify(ticket)))}&session=acp-1&kind=acp`;

  registry.register(hostUrl, (peer) => {
    let stage = 'init';
    let serverHs = null;
    let serverCipher = null;

    peer.onClientMessage = (bytes) => {
      if (stage === 'init') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        if (msg.stage === 'pair_request') {
          assert.equal(msg.platform, 'web');
          pairedDevicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const resp = signPairResponse(
            hostKp,
            msg.ticket_id,
            'Studio Desktop',
            pairedDevicePub,
            'control',
            [{ kind: 'lan', url: hostUrl, priority: 10 }],
            null,
            now,
          );
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
          return;
        }
        if (msg.stage === 'client_hello') {
          if (revokedOnServer) {
            peer.sendBinary(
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
            peer.close();
            return;
          }
          const { handshake, serverHello } = WebServerHandshake.respond(
            hostKp,
            msg,
            pairedDevicePub,
            'control',
            false,
          );
          serverHs = handshake;
          stage = 'await_finish';
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          return;
        }
      } else if (stage === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        assert.equal(msg.stage, 'client_finish');
        const { cipher } = serverHs.verifyClientFinish(msg);
        serverCipher = cipher;
        activeServerCipher = cipher;
        activeServerPeer = peer;
        stage = 'encrypted';
        return;
      } else if (stage === 'encrypted') {
        const wire = serverCipher.decryptJson(bytes);
        if (wire.type === 'request') {
          const { id, request } = wire;
          if (request.method === 'subscribe') {
            peer.sendBinary(
              serverCipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'subscribed',
                    payload: {
                      acp_catchups: [],
                      pty_replays: [],
                      attention: [],
                      secret_notices: [],
                    },
                  },
                },
              }),
            );
          } else if (request.method === 'overview_snapshot') {
            peer.sendBinary(
              serverCipher.encryptJson({
                type: 'response',
                id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'overview_snapshot',
                    payload: {
                      host_id: hostKp.publicIdentity().hostId(),
                      host_name: 'Studio Desktop',
                      synced_at: now,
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
          } else if (request.method === 'acp_send_prompt') {
            peer.sendBinary(
              serverCipher.encryptJson({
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
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.50:37219' },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  const events = [];
  engine.subscribe((ev) => events.push(ev));

  try {
    // Pair directly using the Web `#pair=...` URL
    const pairOutcome = await engine.invoke('mobile_pair_host', {
      uri: webHashUrl,
      deviceName: 'My Mobile Safari',
    });
    assert.equal(pairOutcome.host.hostName, 'Studio Desktop');
    assert.equal(pairOutcome.transport, 'lan');

    // Connect and complete E2EE handshake + Subscribe catch-up
    const status = await engine.invoke('mobile_connect', {});
    assert.equal(status.state, 'connected');
    assert.equal(status.permission, 'control');
    assert.ok(events.some((e) => e.kind === 'subscribed'));

    // Live RPC & overview cache persistence
    const overview = await engine.invoke('mobile_get_overview', { preferCache: false });
    assert.equal(overview.fromCache, false);
    assert.equal(overview.hostName, 'Studio Desktop');

    // Live policy downgrade event updates status immediately
    activeServerPeer.sendBinary(
      activeServerCipher.encryptJson({
        type: 'event',
        seq: 1,
        event: {
          event: 'device_policy_changed',
          data: { permission: 'readonly', allow_persistent_rules: false },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.getConnectionStatus().permission, 'readonly');

    // Immediate revocation via `host_shutting_down` locks write operations immediately!
    revokedOnServer = true;
    activeServerPeer.sendBinary(
      activeServerCipher.encryptJson({
        type: 'event',
        seq: 2,
        event: {
          event: 'host_shutting_down',
          data: { reason: 'device_revoked' },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const revokedStatus = engine.getConnectionStatus();
    assert.equal(revokedStatus.state, 'host_offline');
    assert.equal(revokedStatus.permission, null);
    assert.ok(revokedStatus.reason?.includes('revoked'));

    // Any subsequent write RPC is rejected immediately with `device_revoked`
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'acp_send_prompt',
            params: { session_id: 'acp-1', text: 'hi', attachments: [] },
          },
        }),
      (err) => err.code === 'device_revoked',
    );

    // Offline overview cache remains safely readable while disconnected
    const cachedOverview = await engine.invoke('mobile_get_overview', { preferCache: false });
    assert.equal(cachedOverview.fromCache, true);
    assert.equal(cachedOverview.hostName, 'Studio Desktop');
  } finally {
    engine.dispose();
  }
  })();

  // Direct WS transport rejects unexpected plaintext text frames (no plaintext downgrade)
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const hostUrl = 'ws://192.168.1.77:37219/ws';
  const registry = createMockWsRegistry();
  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Plaintext Attacker',
    [{ kind: 'lan', url: hostUrl, priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );

  registry.register(hostUrl, (peer) => {
    peer.onClientMessage = () => {
      peer.sendText('{"stage":"pair_response","fake":true}');
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.77:37219' },
    autoReconnect: false,
    consumeLocationHash: false,
  });

  try {
    await assert.rejects(
      () => engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) }),
      (err) => err.code === 'reconnecting',
    );
  } finally {
    engine.dispose();
  }
  })();

  // pairWithUri closes transport cleanly when PairResponse verification throws
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const wrongHostKp = WebIdentityKeyPair.generate();
  const hostUrl = 'ws://192.168.1.90:37219/ws';
  const registry = createMockWsRegistry();
  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Real Host',
    [{ kind: 'lan', url: hostUrl, priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );

  let serverPeerRef = null;
  registry.register(hostUrl, (peer) => {
    serverPeerRef = peer;
    peer.onClientMessage = (bytes) => {
      const msg = JSON.parse(bytesToUtf8(bytes));
      if (msg.stage === 'pair_request') {
        const devicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
        // Signed by the WRONG host key -> verifyPairResponse will throw!
        const forgedResp = signPairResponse(
          wrongHostKp,
          msg.ticket_id,
          'Evil Host',
          devicePub,
          'control',
          [{ kind: 'lan', url: hostUrl, priority: 10 }],
          null,
          now,
        );
        peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...forgedResp })));
      }
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.90:37219' },
    autoReconnect: false,
    consumeLocationHash: false,
  });

  try {
    await assert.rejects(
      () => engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) }),
      (err) => err.code === 'pairing_invalid',
    );
    assert.ok(
      serverPeerRef.clientClosedCount >= 1,
      'Transport WebSocket must be closed when verifyPairResponse throws',
    );
  } finally {
    engine.dispose();
  }
  })();
});

test("WebCompanionEngine Relay binary Forward frames and Direct/Relay terminal frame preservation", async () => {
  // WebCompanionEngine communicates over Relay binary Forward frames and handles HostOffline
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const relayUrl = 'wss://relay.example.com/ws';
  const roomId = 'room-relay-1';
  const roomTokenB64 = encodeBase64(utf8ToBytes('relay-secret-key-32-bytes-long!!'));
  const registry = createMockWsRegistry();

  let pairedDevicePub = null;
  let relayPeerRef = null;
  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Relay Desktop',
    [
      { kind: 'lan', url: 'ws://192.168.1.99:37219/ws', priority: 10 }, // skipped on HTTPS!
      { kind: 'relay', url: relayUrl, priority: 40 },
    ],
    { relayRoomId: roomId, relayRoomTokenB64: roomTokenB64, nowSecs: now, ttlSecs: 300 },
  );

  registry.register(relayUrl, (peer) => {
    relayPeerRef = peer;
    let registered = false;
    let stage = 'init';
    let serverHs = null;
    let serverCipher = null;

    const sendForwarded = (payload) => {
      peer.sendBinary(encodeRelayFrame({ type: 'forward', conn_id: 'c-1', payload }));
    };

    peer.onClientMessage = (bytes) => {
      const frame = decodeRelayFrame(bytes);
      if (!registered) {
        assert.equal(frame.type, 'register');
        assert.equal(frame.data.room_id, roomId);
        assert.equal(frame.data.role, 'client');
        registered = true;
        peer.sendBinary(
          encodeRelayFrame({
            type: 'registered',
            data: { room_id: roomId, role: 'client', conn_id: 'c-1', host_online: true },
          }),
        );
        return;
      }
      if (frame.type !== 'forward') return;

      if (stage === 'init') {
        const msg = JSON.parse(bytesToUtf8(frame.payload));
        if (msg.stage === 'pair_request') {
          pairedDevicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const resp = signPairResponse(
            hostKp,
            msg.ticket_id,
            'Relay Desktop',
            pairedDevicePub,
            'control',
            [{ kind: 'relay', url: relayUrl, priority: 40 }],
            roomId,
            now,
          );
          sendForwarded(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
          return;
        }
        if (msg.stage === 'client_hello') {
          const { handshake, serverHello } = WebServerHandshake.respond(
            hostKp,
            msg,
            pairedDevicePub,
            'control',
            true,
          );
          serverHs = handshake;
          stage = 'await_finish';
          sendForwarded(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          return;
        }
      } else if (stage === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(frame.payload));
        const { cipher } = serverHs.verifyClientFinish(msg);
        serverCipher = cipher;
        stage = 'encrypted';
      } else if (stage === 'encrypted') {
        const wire = serverCipher.decryptJson(frame.payload);
        if (wire.type === 'request' && wire.request.method === 'subscribe') {
          sendForwarded(
            serverCipher.encryptJson({
              type: 'response',
              id: wire.id,
              result: {
                status: 'ok',
                data: {
                  kind: 'subscribed',
                  payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                },
              },
            }),
          );
        } else if (wire.type === 'request' && wire.request.method === 'host_status') {
          sendForwarded(
            serverCipher.encryptJson({
              type: 'response',
              id: wire.id,
              result: {
                status: 'ok',
                data: {
                  kind: 'host_status',
                  payload: {
                    host_id: hostKp.publicIdentity().hostId(),
                    host_name: 'Relay Desktop',
                    protocol: 'cliora-remote-v1',
                    app_version: '0.4.267',
                    permission: 'control',
                    allow_persistent_rules: true,
                    keep_awake_enabled: false,
                    transport: 'relay',
                    server_time: now,
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'https:', host: 'relay.example.com' },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
    transport: { relayHeartbeatIntervalMs: 0 },
  });

  try {
    const pairRes = await engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) });
    assert.equal(pairRes.transport, 'relay');
    assert.ok(pairRes.attempts.some((a) => a.outcome === 'skipped' && a.detail?.includes('mixed_content_blocked')));

    const connStatus = await engine.invoke('mobile_connect', {});
    assert.equal(connStatus.state, 'connected');
    assert.equal(connStatus.activeTransport, 'relay');
    assert.equal(connStatus.allowPersistentRules, true);

    const hostStatus = await engine.invoke('mobile_send_rpc', { request: { method: 'host_status' } });
    assert.equal(hostStatus.kind, 'host_status');
    assert.equal(hostStatus.payload.transport, 'relay');

    // Relay reports desktop host went offline -> immediate lockout
    relayPeerRef.sendBinary(
      encodeRelayFrame({ type: 'host_offline', room_id: roomId, reason: 'desktop_closed' }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.getConnectionStatus().state, 'host_offline');
    await assert.rejects(
      () => engine.invoke('mobile_send_rpc', { request: { method: 'host_status' } }),
      (err) => err.code === 'host_offline',
    );
  } finally {
    engine.dispose();
  }
  })();

  // Direct WS preserves terminal frames (HostShuttingDown, Reject) when server closes immediately (ArrayBuffer & Blob)
  await (async () => {
  for (const useBlob of [false, true]) {
    const hostKp = WebIdentityKeyPair.generate();
    const hostUrl = `ws://192.168.1.${useBlob ? '81' : '80'}:37219/ws`;
    const registry = createMockWsRegistry();
    const now = Math.floor(Date.now() / 1000);
    const ticket = issuePairingTicket(
      hostKp,
      'Immediate Close Host',
      [{ kind: 'lan', url: hostUrl, priority: 10 }],
      { nowSecs: now, ttlSecs: 300 },
    );

    let pairedDevicePub = null;
    let activePeer = null;
    let activeCipher = null;
    let mode = 'normal'; // 'normal' | 'revoked' | 'replayed_pair'

    registry.register(hostUrl, (peer) => {
      let stage = 'init';
      let serverHs = null;
      let serverCipher = null;

      const sendFinalAndClose = (bytes) => {
        if (useBlob) {
          peer.sendBlobAndCloseImmediately(bytes);
        } else {
          peer.sendBinaryAndCloseImmediately(bytes);
        }
      };

      peer.onClientMessage = (bytes) => {
        if (stage === 'init') {
          const msg = JSON.parse(bytesToUtf8(bytes));
          if (msg.stage === 'pair_request') {
            if (mode === 'replayed_pair') {
              sendFinalAndClose(
                utf8ToBytes(
                  JSON.stringify({
                    stage: 'reject',
                    error: {
                      code: 'pairing_replayed',
                      message: 'Pairing ticket already used',
                      retryable: false,
                    },
                  }),
                ),
              );
              return;
            }
            pairedDevicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
            const resp = signPairResponse(
              hostKp,
              msg.ticket_id,
              'Immediate Close Host',
              pairedDevicePub,
              'control',
              [{ kind: 'lan', url: hostUrl, priority: 10 }],
              null,
              now,
            );
            sendFinalAndClose(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
            return;
          }
          if (msg.stage === 'client_hello') {
            if (mode === 'revoked') {
              sendFinalAndClose(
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
              return;
            }
            const { handshake, serverHello } = WebServerHandshake.respond(
              hostKp,
              msg,
              pairedDevicePub,
              'control',
              false,
            );
            serverHs = handshake;
            stage = 'await_finish';
            peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
            return;
          }
        } else if (stage === 'await_finish') {
          const msg = JSON.parse(bytesToUtf8(bytes));
          const { cipher } = serverHs.verifyClientFinish(msg);
          serverCipher = cipher;
          activeCipher = cipher;
          activePeer = peer;
          stage = 'encrypted';
        } else if (stage === 'encrypted') {
          const wire = serverCipher.decryptJson(bytes);
          if (wire.type === 'request' && wire.request.method === 'subscribe') {
            peer.sendBinary(
              serverCipher.encryptJson({
                type: 'response',
                id: wire.id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'subscribed',
                    payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                  },
                },
              }),
            );
          }
        }
      };
    });

    const engine = new WebCompanionEngine({
      storage: new MemoryStorage(),
      webSocketFactory: registry.factory,
      pageOrigin: { protocol: 'http:', host: `192.168.1.${useBlob ? '81' : '80'}:37219` },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
    });

    try {
      // 1. Pair with immediate PairResponse + close
      const paired = await engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) });
      assert.equal(paired.host.hostName, 'Immediate Close Host');

      // 2. Replayed pairing with Reject('pairing_replayed') + immediate close preserves exact error code
      mode = 'replayed_pair';
      await assert.rejects(
        () => engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) }),
        (err) => err.code === 'pairing_replayed',
      );
      mode = 'normal';

      // 3. Connect and receive HostShuttingDown('service_disabled') + immediate close -> host_offline (not reconnecting)
      const st1 = await engine.invoke('mobile_connect', {});
      assert.equal(st1.state, 'connected');
      const shutFrame = activeCipher.encryptJson({
        type: 'event',
        seq: 1,
        event: { event: 'host_shutting_down', data: { reason: 'service_disabled' } },
      });
      if (useBlob) {
        activePeer.sendBlobAndCloseImmediately(shutFrame);
      } else {
        activePeer.sendBinaryAndCloseImmediately(shutFrame);
      }
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.getConnectionStatus().state, 'host_offline');
      assert.equal(engine.getConnectionStatus().reason, 'service_disabled');

      // 4. Reconnect, then live revocation via HostShuttingDown('device_revoked') + immediate close
      const st2 = await engine.invoke('mobile_connect', {});
      assert.equal(st2.state, 'connected');
      const revFrame = activeCipher.encryptJson({
        type: 'event',
        seq: 2,
        event: { event: 'host_shutting_down', data: { reason: 'device_revoked' } },
      });
      if (useBlob) {
        activePeer.sendBlobAndCloseImmediately(revFrame);
      } else {
        activePeer.sendBinaryAndCloseImmediately(revFrame);
      }
      await new Promise((r) => setTimeout(r, 25));
      const revokedStatus = engine.getConnectionStatus();
      assert.equal(revokedStatus.state, 'host_offline');
      assert.equal(revokedStatus.permission, null);
      assert.ok(revokedStatus.reason?.includes('revoked'));

      // 5. Revoked device reconnect (Reject('device_revoked') + immediate close) rejects with device_revoked
      mode = 'revoked';
      const freshEngine = new WebCompanionEngine({
        storage: engine.store.storage,
        webSocketFactory: registry.factory,
        pageOrigin: { protocol: 'http:', host: `192.168.1.${useBlob ? '81' : '80'}:37219` },
        autoReconnect: false,
        heartbeatIntervalMs: 0,
        consumeLocationHash: false,
      });
      try {
        await assert.rejects(
          () => freshEngine.invoke('mobile_connect', {}),
          (err) => err.code === 'device_revoked',
        );
        assert.equal(freshEngine.getConnectionStatus().permission, null);
      } finally {
        freshEngine.dispose();
      }
    } finally {
      engine.dispose();
    }
  }
  })();

  // Relay WS preserves back-to-back RelayRegistered + Forward(Reject) + immediate close without race (ArrayBuffer & Blob)
  await (async () => {
  for (const asBlob of [false, true]) {
    const hostKp = WebIdentityKeyPair.generate();
    const relayUrl = `wss://relay-${asBlob ? 'blob' : 'buf'}.example.com/ws`;
    const roomId = 'room-race';
    const roomTokenB64 = encodeBase64(utf8ToBytes('relay-race-token-32-bytes-long!!'));
    const registry = createMockWsRegistry();
    const now = Math.floor(Date.now() / 1000);

    const ticket = issuePairingTicket(
      hostKp,
      'Relay Race Host',
      [{ kind: 'relay', url: relayUrl, priority: 40 }],
      { relayRoomId: roomId, relayRoomTokenB64: roomTokenB64, nowSecs: now, ttlSecs: 300 },
    );

    registry.register(relayUrl, (peer) => {
      peer.onClientMessage = (bytes) => {
        const frame = decodeRelayFrame(bytes);
        if (frame.type === 'register') {
          // Deliver RelayRegistered AND an immediate forwarded Reject + close back-to-back!
          const regFrame = encodeRelayFrame({
            type: 'registered',
            data: { room_id: roomId, role: 'client', conn_id: 'c-race', host_online: true },
          });
          const rejectPayload = utf8ToBytes(
            JSON.stringify({
              stage: 'reject',
              error: {
                code: 'pairing_replayed',
                message: 'Replayed over relay',
                retryable: false,
              },
            }),
          );
          const fwdFrame = encodeRelayFrame({
            type: 'forward',
            conn_id: 'c-race',
            payload: rejectPayload,
          });
          peer.sendMultipleSynchronously([regFrame, fwdFrame], { asBlob, closeAfter: true });
        }
      };
    });

    const engine = new WebCompanionEngine({
      storage: new MemoryStorage(),
      webSocketFactory: registry.factory,
      pageOrigin: { protocol: 'https:', host: `relay-${asBlob ? 'blob' : 'buf'}.example.com` },
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
      transport: { relayHeartbeatIntervalMs: 0 },
    });

    try {
      await assert.rejects(
        () => engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) }),
        (err) => err.code === 'pairing_replayed',
      );
    } finally {
      engine.dispose();
    }
  }
  })();
});

test("ACP remoteRpc wrappers, sync side effects, and older-host unsupported-method classification", async () => {
  // isUnsupportedHostMethodError classifies older-host unknown-variant errors without false positives
  (() => {
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'Invalid wire request payload: unknown variant `acp_list_files`, expected one of ...',
      retryable: false,
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'unknown variant `acp_fork_session`',
      retryable: false,
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'Invalid wire request payload: missing field',
      retryable: false,
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: "Unknown RPC method 'acp_future'",
      retryable: false,
    }),
    true,
  );

  // Domain invalid_request or other error codes must NOT be misclassified as older-host errors.
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'acp_fork_prompt_empty',
      retryable: false,
    }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'unsupported_capability',
      message: 'Agent does not declare session/fork',
      retryable: false,
    }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'forbidden_read_only',
      message: 'unknown variant `acp_set_mode`',
      retryable: false,
    }),
    false,
  );
  assert.equal(isUnsupportedHostMethodError(null), false);
  assert.equal(isUnsupportedHostMethodError('unknown variant'), false);
  })();

  // remoteRpc exposes typed wrappers for all 10 new ACP RPCs plus acpGetMedia
  await (async () => {
  const prevWindow = globalThis.window;
  const sent = [];

  globalThis.window = {
    __CLIORA_MOBILE_BRIDGE__: {
      invoke: async (cmd, args) => {
        assert.equal(cmd, 'mobile_send_rpc');
        const req = args.request;
        sent.push(req);
        switch (req.method) {
          case 'acp_get_media':
            return {
              kind: 'acp_media',
              payload: { mime_type: 'image/png', data_base64: 'iVBORw0=' },
            };
          case 'acp_list_files':
            return {
              kind: 'acp_files',
              payload: { files: { files: ['src/App.tsx', 'Cargo.toml'], truncated: false, source: 'git' } },
            };
          case 'acp_reconnect':
            return {
              kind: 'acp_snapshot',
              payload: { session: { id: req.params.session_id, state: 'ready', seq: 11 } },
            };
          case 'acp_resume_session':
            return {
              kind: 'acp_snapshot',
              payload: { session: { id: req.params.session_id, state: 'ready', seq: 12 } },
            };
          case 'acp_fork_session':
            return {
              kind: 'acp_snapshot',
              payload: { session: { id: 'acp-forked-2', state: 'ready', seq: 1 } },
            };
          default:
            return {
              kind: 'action_ack',
              payload: { settled: true, already_settled: false, detail: null },
            };
        }
      },
    },
  };

  try {
    const media = await remoteRpc.acpGetMedia('acp-1', 'm-1');
    assert.deepEqual(media, { mime_type: 'image/png', data_base64: 'iVBORw0=' });

    const files = await remoteRpc.acpListFiles('acp-1', 'src', 25);
    assert.deepEqual(files, { files: ['src/App.tsx', 'Cargo.toml'], truncated: false, source: 'git' });

    assert.equal((await remoteRpc.acpSetMode('acp-1', 'architect')).settled, true);
    assert.equal((await remoteRpc.acpSetConfig('acp-1', 'thought_level', 'high')).settled, true);
    assert.equal((await remoteRpc.acpForceStop('acp-1')).settled, true);
    assert.equal((await remoteRpc.acpCancelWorkItem('acp-1', 'tool', 'call-9', 'sub-1')).settled, true);
    assert.equal((await remoteRpc.acpKillTerminal('acp-1', 'term-2')).settled, true);
    assert.equal((await remoteRpc.acpReconnect('acp-1')).seq, 11);
    assert.equal((await remoteRpc.acpResumeSession('acp-1')).seq, 12);
    assert.equal((await remoteRpc.acpClose('acp-1')).settled, true);

    const forked = await remoteRpc.acpForkSession('acp-1', {
      sourceNativeId: 'native-1',
      messageId: 'msg-5',
      initialPrompt: { text: 'retry cleanly', attachments: [{ type: 'file', path: 'README.md' }] },
    });
    assert.equal(forked.id, 'acp-forked-2');

    assert.deepEqual(
      sent.map((r) => r.method),
      [
        'acp_get_media',
        'acp_list_files',
        'acp_set_mode',
        'acp_set_config',
        'acp_force_stop',
        'acp_cancel_work_item',
        'acp_kill_terminal',
        'acp_reconnect',
        'acp_resume_session',
        'acp_close',
        'acp_fork_session',
      ],
    );
    assert.deepEqual(sent[10].params, {
      session_id: 'acp-1',
      source_native_id: 'native-1',
      message_id: 'msg-5',
      initial_prompt: {
        text: 'retry cleanly',
        attachments: [{ type: 'file', path: 'README.md' }],
      },
    });
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  })();

  // WebCompanionEngine handles new ACP RPC sync side effects and older-host unsupported-method errors without disconnecting
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const hostUrl = 'ws://192.168.1.51:37219/ws';
  const registry = createMockWsRegistry();

  let pairedDevicePub = null;
  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Upgradeable Desktop',
    [{ kind: 'lan', url: hostUrl, priority: 10 }],
    { nowSecs: now, ttlSecs: 300 },
  );

  registry.register(hostUrl, (peer) => {
    let stage = 'init';
    let serverHs = null;
    let serverCipher = null;

    peer.onClientMessage = (bytes) => {
      if (stage === 'init') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        if (msg.stage === 'pair_request') {
          pairedDevicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const resp = signPairResponse(
            hostKp,
            msg.ticket_id,
            'Upgradeable Desktop',
            pairedDevicePub,
            'control',
            [{ kind: 'lan', url: hostUrl, priority: 10 }],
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
            pairedDevicePub,
            'control',
            false,
          );
          serverHs = handshake;
          stage = 'await_finish';
          peer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          return;
        }
      } else if (stage === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(bytes));
        const { cipher } = serverHs.verifyClientFinish(msg);
        serverCipher = cipher;
        stage = 'encrypted';
        return;
      } else if (stage === 'encrypted') {
        const wire = serverCipher.decryptJson(bytes);
        if (wire.type !== 'request') return;
        const { id, request } = wire;
        const sendOk = (data) =>
          peer.sendBinary(
            serverCipher.encryptJson({
              type: 'response',
              id,
              result: { status: 'ok', data },
            }),
          );
        const sendErr = (code, message) =>
          peer.sendBinary(
            serverCipher.encryptJson({
              type: 'response',
              id,
              result: { status: 'err', error: { code, message, retryable: false } },
            }),
          );

        switch (request.method) {
          case 'subscribe':
            sendOk({
              kind: 'subscribed',
              payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
            });
            break;
          case 'acp_list_files':
            // Simulate an older host rejecting a new method with serde `unknown variant`.
            if (request.params.query === '__simulate_older_host__') {
              sendErr(
                'invalid_request',
                'Invalid wire request payload: unknown variant `acp_list_files`, expected one of `host_status`, `subscribe`',
              );
            } else {
              sendOk({
                kind: 'acp_files',
                payload: { files: { files: ['src/index.ts'], truncated: false, source: 'git' } },
              });
            }
            break;
          case 'acp_close':
            sendOk({ kind: 'action_ack', payload: { settled: true, already_settled: false } });
            break;
          case 'acp_reconnect':
            sendOk({
              kind: 'acp_snapshot',
              payload: { session: { id: request.params.session_id, state: 'ready', seq: 15 } },
            });
            break;
          case 'acp_fork_session':
            sendOk({
              kind: 'acp_snapshot',
              payload: { session: { id: 'acp-child-99', state: 'ready', seq: 3 } },
            });
            break;
          case 'list_directories':
            if (request.params.path === '__simulate_older_host__') {
              sendErr(
                'invalid_request',
                'Invalid wire request payload: unknown variant `list_directories`',
              );
            } else {
              sendOk({
                kind: 'directories',
                payload: {
                  parent: request.params.path || '/home/dev',
                  items: ['/home/dev/projects', '/home/dev/work'],
                  truncated: false,
                  is_git_repo: true,
                },
              });
            }
            break;
          case 'worktree_base_preview':
            sendOk({
              kind: 'worktree_base_preview',
              payload: {
                preview: {
                  kind: 'default',
                  reference: 'origin/main',
                  commit: 'abc1234567890',
                  shortCommit: 'abc1234',
                  remote: 'origin',
                  branch: 'main',
                  proposedBranch: 'feat/mobile-launcher',
                  degraded: null,
                  candidates: ['origin/main', 'main'],
                  available: true,
                  reason: null,
                },
              },
            });
            break;
          default:
            sendOk({ kind: 'action_ack', payload: { settled: true, already_settled: false } });
            break;
        }
      }
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.51:37219' },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  const events = [];
  engine.subscribe((ev) => events.push(ev));

  try {
    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) });
    const status = await engine.invoke('mobile_connect', {});
    assert.equal(status.state, 'connected');

    // 1. Older-host unsupported method error is classified cleanly AND keeps connection alive.
    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'acp_list_files',
            params: { session_id: 'acp-1', query: '__simulate_older_host__', limit: 10 },
          },
        }),
      (err) => isUnsupportedHostMethodError(err) === true,
    );
    assert.equal(engine.getConnectionStatus().state, 'connected');

    // 2. Subsequent RPC on the same live E2EE session succeeds.
    const filesResp = await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'acp_list_files',
        params: { session_id: 'acp-1', query: 'src', limit: 10 },
      },
    });
    assert.equal(filesResp.kind, 'acp_files');
    assert.deepEqual(filesResp.payload.files.files, ['src/index.ts']);

    // 3. `acp_close` marks the session ended in sync cursors and emits `session_ended`.
    await engine.invoke('mobile_send_rpc', {
      request: { method: 'acp_close', params: { session_id: 'acp-1' } },
    });
    assert.equal(engine.getSessionConnectionState('acp-1'), 'session_ended');
    assert.ok(events.some((ev) => ev.kind === 'session_ended' && ev.payload.info.sessionId === 'acp-1'));

    // 4. `acp_reconnect` returning a ready AcpSnapshot clears ended state and updates cursor.
    await engine.invoke('mobile_send_rpc', {
      request: { method: 'acp_reconnect', params: { session_id: 'acp-1' } },
    });
    assert.equal(engine.getSessionConnectionState('acp-1'), 'connected');
    assert.equal(engine.getSyncCursors().acpCursors['acp-1'], 15);

    // 5. `acp_fork_session` returning a new AcpSnapshot seeds the new session's sync cursor.
    await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'acp_fork_session',
        params: { session_id: 'acp-1', message_id: 'msg-1', initial_prompt: null },
      },
    });
    assert.equal(engine.getSyncCursors().acpCursors['acp-child-99'], 3);

    // 6. `list_directories` & `worktree_base_preview` round-trip over E2EE and handle older-host errors cleanly.
    const dirResp = await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'list_directories',
        params: { target_id: null, path: '/home/dev' },
      },
    });
    assert.equal(dirResp.kind, 'directories');
    assert.equal(dirResp.payload.is_git_repo, true);
    assert.deepEqual(dirResp.payload.items, ['/home/dev/projects', '/home/dev/work']);

    await assert.rejects(
      () =>
        engine.invoke('mobile_send_rpc', {
          request: {
            method: 'list_directories',
            params: { target_id: null, path: '__simulate_older_host__' },
          },
        }),
      (err) => isUnsupportedHostMethodError(err) === true,
    );
    assert.equal(engine.getConnectionStatus().state, 'connected');

    const previewResp = await engine.invoke('mobile_send_rpc', {
      request: {
        method: 'worktree_base_preview',
        params: { directory: '/home/dev', base: { kind: 'default' }, task_text: 'Mobile launcher' },
      },
    });
    assert.equal(previewResp.kind, 'worktree_base_preview');
    assert.equal(previewResp.payload.preview.proposedBranch, 'feat/mobile-launcher');
  } finally {
    engine.dispose();
  }
  })();
});

test("multi-host pool isolation, explicit hostId routing, and MAX_CONCURRENT_HOSTS regression", async () => {
  // R1/R6: WebCompanionEngine omits voiceDictation, validates/reconnects endpoints, isolates multi-host pool up to MAX_CONCURRENT_HOSTS, and tags background notifications with source hostId
  await (async () => {
  const registry = createMockWsRegistry();

  function createMockHostServer(hostName, wsUrl, { relayRoomId = null } = {}) {
    const hostKp = WebIdentityKeyPair.generate();
    const hostPub = hostKp.publicIdentity();
    const hostId = hostPub.hostId();
    const now = Math.floor(Date.now() / 1000);
    const endpoints = [{ kind: 'lan', url: wsUrl, priority: 10 }];
    const ticket = issuePairingTicket(hostKp, hostName, endpoints, {
      relayRoomId,
      relayRoomTokenB64: relayRoomId ? encodeBase64(new Uint8Array(32).fill(7)) : null,
      nowSecs: now,
      ttlSecs: 300,
    });
    const deviceState = { pub: null, revoked: false };
    let currentServerPeer = null;
    let currentCipher = null;
    let currentUrl = wsUrl;

    function attachAt(url) {
      currentUrl = url;
      registry.register(url, (serverPeer) => {
        let phase = 'init';
        let serverHs = null;
        let cipher = null;

        serverPeer.onClientMessage = (bytes) => {
          if (phase === 'init') {
            const msg = JSON.parse(bytesToUtf8(bytes));
            if (msg.stage === 'pair_request') {
              deviceState.pub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
              const pairResp = signPairResponse(
                hostKp,
                ticket.ticket_id,
                hostName,
                deviceState.pub,
                'control',
                [{ kind: 'lan', url: currentUrl, priority: 10 }],
                relayRoomId,
                now,
              );
              serverPeer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...pairResp })));
              return;
            }
            if (msg.stage === 'client_hello') {
              if (deviceState.revoked) {
                serverPeer.sendBinary(
                  utf8ToBytes(
                    JSON.stringify({
                      stage: 'reject',
                      error: { code: 'device_revoked', message: 'revoked', retryable: false },
                    }),
                  ),
                );
                return;
              }
              const { handshake, serverHello } = WebServerHandshake.respond(
                hostKp,
                msg,
                deviceState.pub,
                'control',
                true,
              );
              serverHs = handshake;
              serverPeer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
              phase = 'await_finish';
              return;
            }
          }
          if (phase === 'await_finish') {
            const msg = JSON.parse(bytesToUtf8(bytes));
            cipher = serverHs.verifyClientFinish(msg).cipher;
            currentServerPeer = serverPeer;
            currentCipher = cipher;
            phase = 'encrypted';
            return;
          }
          if (phase === 'encrypted') {
            const wire = cipher.decryptJson(bytes);
            if (wire.type !== 'request') return;
            const sendOk = (data) =>
              serverPeer.sendBinary(
                cipher.encryptJson({ type: 'response', id: wire.id, result: { status: 'ok', data } }),
              );
            switch (wire.request.method) {
              case 'subscribe':
                sendOk({
                  kind: 'subscribed',
                  payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                });
                break;
              case 'host_status':
                sendOk({
                  kind: 'host_status',
                  payload: {
                    host_id: hostId,
                    host_name: hostName,
                    protocol: 'cliora-remote-v1',
                    app_version: '0.4.274',
                    permission: 'control',
                    allow_persistent_rules: true,
                    keep_awake_enabled: false,
                    transport: 'lan',
                    server_time: now,
                  },
                });
                break;
              default:
                sendOk({ kind: 'action_ack', payload: { settled: true, already_settled: false } });
                break;
            }
          }
        };
      });
    }

    attachAt(wsUrl);
    return {
      hostId,
      hostName,
      ticket,
      attachAt,
      revoke() {
        deviceState.revoked = true;
        if (currentServerPeer && currentCipher) {
          currentServerPeer.sendBinaryAndCloseImmediately(
            currentCipher.encryptJson({
              type: 'event',
              seq: 99,
              event: { event: 'host_shutting_down', data: { reason: 'device_revoked' } },
            }),
          );
        }
      },
      pushEvent(seq, event) {
        assert.ok(currentServerPeer && currentCipher, `host ${hostName} must be connected`);
        currentServerPeer.sendBinary(
          currentCipher.encryptJson({ type: 'event', seq, event }),
        );
      },
    };
  }

  // 1. Endpoint validation helper enforces non-empty, ws/wss, relay room check, and canonical sorting.
  assert.throws(() => validateAndNormalizeEndpoints([], false), /At least one valid endpoint/);
  assert.throws(
    () => validateAndNormalizeEndpoints([{ kind: 'lan', url: 'https://bad/ws', priority: 10 }], false),
    /must use ws:\/\/ or wss:\/\//,
  );
  assert.throws(
    () => validateAndNormalizeEndpoints([{ kind: 'relay', url: 'wss://relay.example.com/ws', priority: 40 }], false),
    /requires a configured relay room/,
  );
  const normalized = validateAndNormalizeEndpoints(
    [
      { kind: 'tunnel', url: 'wss://box.example.com/ws', priority: 30 },
      { kind: 'lan', url: ' ws://192.168.1.9:37219/ws ', priority: 10 },
      { kind: 'lan', url: 'ws://192.168.1.9:37219/ws', priority: 10 },
    ],
    false,
  );
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].kind, 'lan');
  assert.equal(normalized[0].url, 'ws://192.168.1.9:37219/ws');
  assert.equal(normalized[1].kind, 'tunnel');

  const hostA = createMockHostServer('Alpha Studio', 'ws://192.168.1.101:37219/ws');
  const hostB = createMockHostServer('Beta Workstation', 'ws://192.168.1.102:37219/ws');

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.101:37219' },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  const notifications = [];
  engine.subscribeLocalNotifications((payload) => notifications.push(payload));

  try {
    // R1: nativeCapabilities omits voiceDictation
    const caps = await engine.invoke('mobile_native_capabilities');
    assert.equal('voiceDictation' in caps, false);

    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(hostA.ticket) });
    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(hostB.ticket) });

    // Concurrently connect all enabled hosts
    const allStatuses = await engine.invoke('mobile_connect_enabled_hosts');
    assert.equal(allStatuses[hostA.hostId].state, 'connected');
    assert.equal(allStatuses[hostB.hostId].state, 'connected');

    // Selecting Host A keeps Host B connected
    const activeA = await engine.invoke('mobile_select_host', { hostId: hostA.hostId, autoConnect: true });
    assert.equal(activeA.state, 'connected');
    const statusesAfterSwitch = await engine.invoke('mobile_get_all_connection_statuses');
    assert.equal(statusesAfterSwitch[hostA.hostId].state, 'connected');
    assert.equal(statusesAfterSwitch[hostB.hostId].state, 'connected');

    // Background Host B emits AttentionUpdated -> notification carries Host B's hostId & hostName!
    engine.setActiveSessionContext({ hostId: hostA.hostId, sessionId: 'acp-a-1' });
    hostB.pushEvent(1, {
      event: 'attention_updated',
      data: {
        items: [
          {
            item_id: 'attn-beta-1',
            kind: 'approval',
            session_id: 'acp-b-1',
            session_kind: 'acp',
            host_label: 'local',
            title: 'Approve git push',
            summary: 'Approval needed',
            pending_count: 1,
            updated_at: 1700000001,
          },
        ],
        secret_notices: [],
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const betaNotif = notifications.find((n) => n.sessionId === 'acp-b-1');
    assert.ok(betaNotif, 'expected local notification from background host B');
    assert.equal(betaNotif.hostId, hostB.hostId);
    assert.equal(betaNotif.hostName, 'Beta Workstation');
    assert.equal(betaNotif.title, 'Cliora');
    assert.equal(betaNotif.body, '');

    // Explicit hostId RPC routing targets Host B while Host A remains active
    const explicitB = await engine.invoke('mobile_send_rpc', {
      hostId: hostB.hostId,
      request: { method: 'host_status' },
    });
    assert.equal(explicitB.kind, 'host_status');
    assert.equal(explicitB.payload.host_name, 'Beta Workstation');

    // Updating Host B endpoints to a new URL persists AND immediately reconnects Host B
    const newBUrl = 'ws://192.168.1.202:37219/ws';
    hostB.attachAt(newBUrl);
    const updatedB = await engine.invoke('mobile_update_host_endpoints', {
      hostId: hostB.hostId,
      endpoints: [{ kind: 'lan', url: newBUrl, priority: 10 }],
    });
    assert.equal(updatedB.endpoints[0].url, newBUrl);
    const bStatusAfterUpdate = await engine.invoke('mobile_get_connection_status', { hostId: hostB.hostId });
    assert.equal(bStatusAfterUpdate.state, 'connected');
    assert.equal(bStatusAfterUpdate.activeEndpoint, newBUrl);

    // Invalid endpoint update fails without disrupting existing connection
    await assert.rejects(
      () =>
        engine.invoke('mobile_update_host_endpoints', {
          hostId: hostB.hostId,
          endpoints: [{ kind: 'lan', url: 'ftp://invalid', priority: 10 }],
        }),
      (err) => err.code === 'invalid_request',
    );
    assert.equal(engine.getConnectionStatus(hostB.hostId).state, 'connected');

    // Disabling Host B disconnects ONLY Host B; Host A stays connected
    const disabledB = await engine.invoke('mobile_set_host_enabled', {
      hostId: hostB.hostId,
      enabled: false,
    });
    assert.equal(disabledB.enabled, false);
    assert.equal(engine.getConnectionStatus(hostB.hostId).state, 'host_offline');
    assert.equal(engine.getConnectionStatus(hostA.hostId).state, 'connected');

    // Re-enabling Host B reconnects Host B automatically
    const enabledB = await engine.invoke('mobile_set_host_enabled', {
      hostId: hostB.hostId,
      enabled: true,
    });
    assert.equal(enabledB.enabled, true);
    assert.equal(engine.getConnectionStatus(hostB.hostId).state, 'connected');

    // Revoking Host B isolates failure to Host B; Host A remains healthy and responsive
    hostB.revoke();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(engine.getConnectionStatus(hostB.hostId).state, 'host_offline');
    assert.equal(engine.getConnectionStatus(hostA.hostId).state, 'connected');
    const alphaStillHealthy = await engine.invoke('mobile_send_rpc', {
      request: { method: 'host_status' },
    });
    assert.equal(alphaStillHealthy.payload.host_name, 'Alpha Studio');

    // Pool concurrency bound: connect 6 additional hosts -> never exceeds MAX_CONCURRENT_HOSTS (6)
    for (let i = 0; i < 6; i += 1) {
      const h = createMockHostServer(`Extra-${i}`, `ws://192.168.1.${110 + i}:37219/ws`);
      await engine.invoke('mobile_pair_host', { uri: encodePairingUri(h.ticket) });
      await engine.invoke('mobile_connect', { hostId: h.hostId });
    }
    const finalStatuses = engine.getAllConnectionStatuses();
    const liveCount = Object.values(finalStatuses).filter((s) => s.state === 'connected').length;
    assert.ok(
      liveCount <= MAX_CONCURRENT_HOSTS,
      `expected <= ${MAX_CONCURRENT_HOSTS} live hosts, got ${liveCount}`,
    );
  } finally {
    engine.dispose();
  }
  })();

  // R5/R6: mobileClient exposes typed wrappers for T2 RPCs, multi-host commands, and explicit hostId routing
  await (async () => {
  const calls = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    __CLIORA_MOBILE_BRIDGE__: {
      async invoke(cmd, args) {
        calls.push({ cmd, args });
        if (cmd === 'mobile_get_all_connection_statuses') return { 'host-1': { state: 'connected', allowPersistentRules: false, attemptCount: 0, routeAttempts: [] } };
        if (cmd === 'mobile_set_host_enabled') return { hostId: args.hostId, enabled: args.enabled };
        if (cmd === 'mobile_connect_enabled_hosts') return {};
        if (cmd === 'mobile_send_rpc') {
          const req = args.request;
          switch (req.method) {
            case 'acp_subagent_history':
              return {
                kind: 'acp_subagent_history',
                payload: { sessionId: req.params.child_session_id, items: [], truncated: false, totalItems: 0, nextOffset: null, error: null },
              };
            case 'prompts_list':
              return { kind: 'prompts_list', payload: { items: [], total: 0 } };
            case 'prompts_get':
              return {
                kind: 'prompts_get',
                payload: { id: req.params.id, title: 'T', body: 'Hello', updated_at: 1, has_secret_refs: false },
              };
            case 'notify_channels_status':
              return { kind: 'notify_channels_status', payload: { always_external: false, channels: [] } };
            case 'notify_channel_test':
              return { kind: 'notify_channel_test', payload: { ok: true, status_code: 200, error: null } };
            case 'attention_list':
              return { kind: 'attention_list', payload: { items: [], secret_notices: [] } };
            default:
              return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
          }
        }
        return null;
      },
    },
  };

  try {
    await mobileApi.getAllConnectionStatuses();
    await mobileApi.setHostEnabled('host-2', false);
    await mobileApi.connectEnabledHosts();
    const sub = await remoteRpc.acpSubagentHistory('acp-1', 'child-1', { offset: 0, limit: 20, hostId: 'host-2' });
    assert.equal(sub.sessionId, 'child-1');
    const plist = await remoteRpc.promptsList({ query: 'bug', limit: 10, hostId: 'host-2' });
    assert.equal(plist.total, 0);
    const pdoc = await remoteRpc.promptsGet('p-1', 'host-2');
    assert.equal(pdoc.body, 'Hello');
    const nstat = await remoteRpc.notifyChannelsStatus('host-2');
    assert.equal(nstat.always_external, false);
    const ntest = await remoteRpc.notifyChannelTest('ch-1', 'host-2');
    assert.equal(ntest.ok, true);
    await remoteRpc.attentionList('host-2');

    const rpcCalls = calls.filter((c) => c.cmd === 'mobile_send_rpc');
    assert.equal(rpcCalls.length, 6);
    assert.ok(rpcCalls.every((c) => c.args.hostId === 'host-2'));
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  })();

  // R6 regression: offline 7th host never evicts healthy siblings and parallel >6 connects strictly enforce MAX_CONCURRENT_HOSTS
  await (async () => {
  const registry = createMockWsRegistry();

  function createPoolMockHost(hostName, wsUrl) {
    const hostKp = WebIdentityKeyPair.generate();
    const hostId = hostKp.publicIdentity().hostId();
    const now = Math.floor(Date.now() / 1000);
    const ticket = issuePairingTicket(
      hostKp,
      hostName,
      [{ kind: 'lan', url: wsUrl, priority: 10 }],
      { nowSecs: now, ttlSecs: 300 },
    );
    let devicePub = null;
    let online = true;

    function attach(url) {
      registry.register(url, (serverPeer) => {
        if (!online) {
          serverPeer.close(1006, 'offline');
          return;
        }
        let phase = 'init';
        let serverHs = null;
        let cipher = null;
        serverPeer.onClientMessage = (bytes) => {
          if (phase === 'init') {
            const msg = JSON.parse(bytesToUtf8(bytes));
            if (msg.stage === 'pair_request') {
              devicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
              const pairResp = signPairResponse(
                hostKp,
                ticket.ticket_id,
                hostName,
                devicePub,
                'control',
                [{ kind: 'lan', url, priority: 10 }],
                null,
                now,
              );
              serverPeer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...pairResp })));
              return;
            }
            if (msg.stage === 'client_hello') {
              const { handshake, serverHello } = WebServerHandshake.respond(
                hostKp,
                msg,
                devicePub,
                'control',
                true,
              );
              serverHs = handshake;
              serverPeer.sendBinary(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
              phase = 'await_finish';
              return;
            }
          }
          if (phase === 'await_finish') {
            cipher = serverHs.verifyClientFinish(JSON.parse(bytesToUtf8(bytes))).cipher;
            phase = 'encrypted';
            return;
          }
          if (phase === 'encrypted') {
            const wire = cipher.decryptJson(bytes);
            if (wire.type !== 'request') return;
            const data =
              wire.request.method === 'subscribe'
                ? { kind: 'subscribed', payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] } }
                : { kind: 'action_ack', payload: { settled: true, already_settled: false } };
            serverPeer.sendBinary(
              cipher.encryptJson({ type: 'response', id: wire.id, result: { status: 'ok', data } }),
            );
          }
        };
      });
    }

    attach(wsUrl);
    return {
      hostId,
      ticket,
      wsUrl,
      setOnline(flag) {
        online = flag;
      },
      attach,
    };
  }

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'http:', host: '192.168.1.150:37219' },
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  try {
    // 1. Pair and connect MAX_CONCURRENT_HOSTS (6) healthy live hosts.
    const healthy = [];
    for (let i = 0; i < MAX_CONCURRENT_HOSTS; i += 1) {
      const h = createPoolMockHost(`Healthy-${i}`, `ws://192.168.1.${150 + i}:37219/ws`);
      await engine.invoke('mobile_pair_host', { uri: encodePairingUri(h.ticket) });
      const st = await engine.invoke('mobile_connect', { hostId: h.hostId });
      assert.equal(st.state, 'connected');
      healthy.push(h);
    }

    // 2. Pair a 7th host, then take it offline before dialing / updating endpoints / re-enabling.
    const offline7 = createPoolMockHost('Offline-7th', 'ws://192.168.1.160:37219/ws');
    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(offline7.ticket) });
    offline7.setOnline(false);

    await engine.invoke('mobile_select_host', { hostId: healthy[0].hostId, autoConnect: true });
    const offlineConnectStatus = await engine.invoke('mobile_connect', { hostId: offline7.hostId });
    assert.notEqual(offlineConnectStatus.state, 'connected');

    await engine.invoke('mobile_update_host_endpoints', {
      hostId: offline7.hostId,
      endpoints: [{ kind: 'lan', url: 'ws://192.168.1.250:37219/ws', priority: 10 }],
    });
    await engine.invoke('mobile_set_host_enabled', { hostId: offline7.hostId, enabled: false });
    await engine.invoke('mobile_set_host_enabled', { hostId: offline7.hostId, enabled: true });

    // All 6 healthy hosts must remain connected and NONE may be evicted!
    const afterOffline = engine.getAllConnectionStatuses();
    for (const h of healthy) {
      assert.equal(
        afterOffline[h.hostId].state,
        'connected',
        `offline 7th host must not evict healthy host ${h.hostId}`,
      );
      assert.notEqual(afterOffline[h.hostId].reason, 'concurrency_limit_evicted');
    }

    // 3. Bring 7th host back online + add 8th live host, then connect all 8 in parallel!
    offline7.setOnline(true);
    await engine.invoke('mobile_update_host_endpoints', {
      hostId: offline7.hostId,
      endpoints: [{ kind: 'lan', url: offline7.wsUrl, priority: 10 }],
    });
    const host8 = createPoolMockHost('Live-8th', 'ws://192.168.1.161:37219/ws');
    await engine.invoke('mobile_pair_host', { uri: encodePairingUri(host8.ticket) });

    engine.disconnectAll();
    const allHosts = [...healthy, offline7, host8];
    await Promise.all(allHosts.map((h) => engine.invoke('mobile_connect', { hostId: h.hostId })));

    const parallelStatuses = engine.getAllConnectionStatuses();
    const parallelLive = Object.values(parallelStatuses).filter((s) => s.state === 'connected').length;
    const parallelEvicted = Object.values(parallelStatuses).filter(
      (s) => s.reason === 'concurrency_limit_evicted',
    ).length;
    assert.equal(
      parallelLive,
      MAX_CONCURRENT_HOSTS,
      `parallel 8-host connect must strictly enforce MAX_CONCURRENT_HOSTS=${MAX_CONCURRENT_HOSTS}, got ${parallelLive}`,
    );
    assert.equal(parallelEvicted, 2);

    // 4. connectEnabledHosts while a non-top-6 host is already live must also preserve MAX_CONCURRENT_HOSTS.
    engine.disconnectAll();
    await engine.invoke('mobile_connect', { hostId: host8.hostId });
    const bulkStatuses = await engine.invoke('mobile_connect_enabled_hosts');
    const bulkLive = Object.values(bulkStatuses).filter((s) => s.state === 'connected').length;
    assert.ok(
      bulkLive <= MAX_CONCURRENT_HOSTS,
      `connectEnabledHosts must not exceed MAX_CONCURRENT_HOSTS=${MAX_CONCURRENT_HOSTS}, got ${bulkLive}`,
    );
  } finally {
    engine.dispose();
  }
  })();
});

test("SW security invariants, LAN discovery, and M2 remoteRpc wrappers", async () => {
  // M2 R7/R8/R9/R2/R3/R6/R14: sw.js security invariants, WebCompanionEngine LAN discovery, and all M2 remoteRpc wrappers
  await (async () => {
  // 1. Verify sw.js exists in public/ and dist/ and enforces strict cache safety + zero blind approve/deny push actions
  const swPublic = fs.readFileSync(
    path.join(process.cwd(), 'mobile-app', 'public', 'sw.js'),
    'utf8',
  );
  assert.ok(swPublic.includes('cliora-pwa-shell-'));
  assert.ok(swPublic.includes('/api/'));
  assert.ok(swPublic.includes('/ws'));
  assert.ok(swPublic.includes('pair-code'));
  assert.ok(swPublic.includes('SKIP_WAITING'));
  assert.ok(swPublic.includes("addEventListener('push'"));
  assert.ok(swPublic.includes("addEventListener('notificationclick'"));
  assert.ok(swPublic.includes("addEventListener('pushsubscriptionchange'"));
  assert.ok(swPublic.includes('CLIORA_NOTIFICATION_CLICK'));
  assert.ok(swPublic.includes('CLIORA_PUSH_SUBSCRIPTION_CHANGED'));
  assert.ok(swPublic.includes('share_text'));
  // Strictly zero lock-screen blind allow/deny action buttons in Web Push notification
  assert.equal(/\bactions\s*:\s*\[/.test(swPublic), false);

  // 2. Verify WebCompanionEngine M2 native commands (discoverLanHosts, applyDiscoveredHostRoute, lanDiscovery cap)
  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });
  try {
    const caps = await engine.invoke('mobile_native_capabilities');
    assert.equal(caps.lanDiscovery, false);
    const discovered = await engine.invoke('mobile_discover_lan_hosts');
    assert.deepEqual(discovered, []);
    // Unknown host must NEVER bypass pairing
    await assert.rejects(
      () =>
        engine.invoke('mobile_apply_discovered_host_route', {
          hostId: '0123456789abcdef0123456789abcdef',
          wsUrl: 'ws://192.168.1.99:37219/ws',
        }),
      (err) => err.code === 'not_found' || err.code === 'invalid_request',
    );
  } finally {
    engine.dispose();
  }

  // 3. Verify mobileClient typed wrappers for all 17 new M2 RPCs & LAN commands
  const recorded = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    __CLIORA_MOBILE_BRIDGE__: {
      async invoke(cmd, args) {
        recorded.push({ cmd, args });
        if (cmd === 'mobile_discover_lan_hosts') return [];
        if (cmd === 'mobile_apply_discovered_host_route') return { hostId: args.hostId };
        if (cmd === 'mobile_send_rpc') {
          const m = args.request.method;
          switch (m) {
            case 'git_delivery_status':
            case 'git_stage':
              return { kind: 'git_delivery_status', payload: { status: { available: true, branch: 'main', detachedHead: false, ahead: 1, behind: 0, isLinkedWorktree: false, stagedFiles: [], unstagedFiles: [], untrackedFiles: [], conflictedFiles: [], recentCommits: [] } } };
            case 'git_commit':
              return { kind: 'git_commit_result', payload: { result: { oid: 'abc1234', shortOid: 'abc1234', title: 'feat', status: { available: true } } } };
            case 'git_push':
              return { kind: 'git_push_result', payload: { result: { remote: 'origin', branch: 'main', output: '', status: { available: true } } } };
            case 'git_merge_worktree':
              return { kind: 'git_merge_worktree_result', payload: { result: { outcome: 'merged', mode: 'merge', sourceBranch: 'feat', targetBranch: 'main', conflictedFiles: [], aborted: false, message: 'ok', status: { available: true } } } };
            case 'git_create_pr':
              return { kind: 'git_create_pr_result', payload: { result: { created: true, prUrl: 'https://example.com/pr/1', branch: 'feat', message: 'ok' } } };
            case 'workspace_list_tree':
              return { kind: 'workspace_tree', payload: { tree: { root: '/repo', relativePath: '', entries: [], truncated: false, showHidden: false } } };
            case 'workspace_read_file':
              return { kind: 'workspace_file', payload: { file: { path: 'src/a.ts', status: 'ok', content: 'export const x = 1;', sizeBytes: 19, truncated: false } } };
            case 'acp_history_list':
              return { kind: 'acp_history_list', payload: { page: { sessions: [], nextCursor: null, activeNativeId: null } } };
            case 'web_push_status':
            case 'web_push_subscribe':
            case 'web_push_unsubscribe':
              return { kind: 'web_push_status', payload: { enabled: true, supported: true, vapid_public_key: 'BKey', subscribed: m === 'web_push_subscribe', subscription_count: m === 'web_push_subscribe' ? 1 : 0, relay_push_available: false } };
            case 'acp_set_permission_profile':
              return { kind: 'acp_permission_profile', payload: { session_id: args.request.params.session_id, profile: args.request.params.profile, locked: false } };
            default:
              return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
          }
        }
        return null;
      },
    },
  };

  try {
    await mobileApi.discoverLanHosts(1500);
    await mobileApi.applyDiscoveredHostRoute('host-1', 'ws://192.168.1.50:37219/ws');
    assert.equal((await remoteRpc.gitDeliveryStatus('s1')).branch, 'main');
    assert.equal((await remoteRpc.gitStage('s1', { paths: ['a.ts'], unstage: false })).branch, 'main');
    assert.equal((await remoteRpc.gitCommit('s1', { title: 'feat', stageAll: true })).shortOid, 'abc1234');
    assert.equal((await remoteRpc.gitPush('s1', { setUpstream: true })).remote, 'origin');
    assert.equal((await remoteRpc.gitMergeWorktree('s1', { mode: 'squash' })).outcome, 'merged');
    assert.equal((await remoteRpc.gitCreatePr('s1', { title: 'PR' })).created, true);
    assert.equal((await remoteRpc.workspaceListTree('s1', { showHidden: true })).root, '/repo');
    assert.equal((await remoteRpc.workspaceReadFile('s1', 'src/a.ts')).status, 'ok');
    assert.equal((await remoteRpc.acpCompact('s1')).settled, true);
    assert.equal((await remoteRpc.acpRenameSession('s1', 'New Name')).settled, true);
    assert.equal((await remoteRpc.acpSetArchived('s1', true)).settled, true);
    assert.deepEqual((await remoteRpc.acpHistoryList('s1')).sessions, []);
    assert.equal((await remoteRpc.acpHistoryDelete('s1', 'old-1')).settled, true);
    assert.equal((await remoteRpc.webPushStatus('host-1')).enabled, true);
    assert.equal(
      (await remoteRpc.webPushSubscribe({ endpoint: 'https://push.example/1', p256dh: 'k1', auth: 'a1' }, 'host-1')).subscribed,
      true,
    );
    assert.equal((await remoteRpc.webPushUnsubscribe('https://push.example/1', 'host-1')).subscribed, false);
    assert.equal((await remoteRpc.acpSetPermissionProfile('s1', 'workspace_safe')).profile, 'workspace_safe');
    assert.equal(recorded.filter((r) => r.cmd === 'mobile_send_rpc').length, 17);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  })();
});

test("Relay Waiting Room and Happy Eyeballs direct/relay race", async () => {
  // Relay Waiting Room keeps socket open on host_online=false and resumes instantly on host_online
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const roomId = 'room-waiting-v2';
  const roomToken = new Uint8Array(32).fill(0x55);
  const relayUrl = 'wss://relay.waiting.test/ws';
  const registry = createMockWsRegistry();

  let relayConnections = 0;
  let waitingPeer = null;
  let hostServerHs = null;
  let hostCipher = null;
  let registeredConnId = null;

  registry.register(relayUrl, (peer) => {
    relayConnections += 1;
    waitingPeer = peer;
    peer.onClientMessage = (bytes) => {
      const frame = decodeRelayFrame(bytes);
      if (frame.type === 'register') {
        registeredConnId = frame.data.conn_id;
        // Host is initially offline -> client should stay in waiting room on this socket!
        peer.sendBinary(
          encodeRelayFrame({
            type: 'registered',
            data: {
              room_id: roomId,
              role: 'client',
              conn_id: registeredConnId,
              host_online: false,
            },
          }),
        );
        return;
      }
      if (frame.type === 'forward') {
        if (!hostCipher) {
          const msg = JSON.parse(bytesToUtf8(frame.payload));
          if (msg.stage === 'client_hello') {
            const devPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
            const { handshake, serverHello } = WebServerHandshake.respond(
              hostKp,
              msg,
              devPub,
              'control',
              false,
            );
            hostServerHs = handshake;
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: registeredConnId,
                payload: utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })),
              }),
            );
          } else if (msg.stage === 'client_finish') {
            const res = hostServerHs.verifyClientFinish(msg);
            hostCipher = res.cipher;
          }
          return;
        }
        const wire = hostCipher.decryptJson(frame.payload);
        if (wire.type === 'request') {
          const reply =
            wire.request.method === 'subscribe'
              ? {
                  kind: 'subscribed',
                  payload: {
                    overview: {
                      host: {
                        host_id: hostKp.publicIdentity().hostId(),
                        host_name: 'Waiting Room Host',
                        version: '0.4.0',
                        online: true,
                        server_time: 1_700_000_000,
                      },
                      attention: [],
                      acp_sessions: [],
                      pty_sessions: [],
                    },
                    acp_catchups: [],
                    pty_replays: [],
                  },
                }
              : { kind: 'action_ack', payload: { settled: true, already_settled: false } };
          peer.sendBinary(
            encodeRelayFrame({
              type: 'forward',
              conn_id: registeredConnId,
              payload: hostCipher.encryptJson({
                type: 'response',
                id: wire.id,
                result: { status: 'ok', data: reply },
              }),
            }),
          );
        }
      }
    };
  });

  const storage = new MemoryStorage();
  const store = new WebMobileStore(storage);
  store.upsertHost(
    {
      hostId: hostKp.publicIdentity().hostId(),
      hostName: 'Waiting Room Host',
      hostPubkeyB64: hostKp.publicIdentity().toB64(),
      hostFingerprint: hostKp.publicIdentity().fingerprint(),
      permission: 'control',
      allowPersistentRules: false,
      endpoints: [{ kind: 'relay', url: relayUrl, priority: 40 }],
      relayRoomId: roomId,
      relayRoomTokenB64: encodeBase64(roomToken),
      pairedAt: 1_700_000_000,
      lastConnectedAt: null,
      lastTransport: null,
      enabled: true,
    },
    true,
  );

  const engine = new WebCompanionEngine({
    storage,
    webSocketFactory: registry.factory,
    autoReconnect: true,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });

  try {
    const status1 = await engine.invoke('mobile_connect', {
      hostId: hostKp.publicIdentity().hostId(),
    });
    assert.equal(status1.state, 'host_offline');
    assert.equal(status1.retryAt, null, 'waiting room should park on open socket without reconnect timer');
    assert.equal(relayConnections, 1, 'should stay parked on the single open Relay socket');

    // Simulate Desktop coming back online -> Relay pushes HostOnline on the SAME socket!
    waitingPeer.sendBinary(encodeRelayFrame({ type: 'host_online' }));

    const deadline = Date.now() + 2000;
    while (
      engine.getConnectionStatus(hostKp.publicIdentity().hostId()).state !== 'connected' &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const status2 = engine.getConnectionStatus(hostKp.publicIdentity().hostId());
    assert.equal(status2.state, 'connected');
    assert.equal(status2.activeTransport, 'relay');
    assert.equal(
      relayConnections,
      1,
      'HostOnline must complete handshake on the SAME waiting-room socket with zero reconnects',
    );
  } finally {
    engine.dispose();
  }
  })();

  // Happy Eyeballs races blackholed LAN against Relay without waiting for full direct timeout, and 2s foreground probe tears down zombie socket
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const roomId = 'room-happy-eyeballs';
  const roomToken = new Uint8Array(32).fill(0x66);
  const blackholeLanUrl = 'ws://192.0.2.99:37219/ws';
  const relayUrl = 'wss://relay.happy.test/ws';

  let dropPings = false;
  let relayServerPeer = null;
  let hostServerHs = null;
  let hostCipher = null;
  let registeredConnId = null;

  const customFactory = (url) => {
    if (url === blackholeLanUrl) {
      // Simulate blackholed LAN: socket hangs in CONNECTING forever until closed
      return {
        binaryType: 'arraybuffer',
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send() {},
        close() {
          this.readyState = 3;
        },
      };
    }
    return registry.factory(url);
  };

  const registry = createMockWsRegistry();
  registry.register(relayUrl, (peer) => {
    relayServerPeer = peer;
    hostServerHs = null;
    hostCipher = null;
    peer.onClientMessage = (bytes) => {
      const frame = decodeRelayFrame(bytes);
      if (frame.type === 'register') {
        registeredConnId = frame.data.conn_id;
        peer.sendBinary(
          encodeRelayFrame({
            type: 'registered',
            data: {
              room_id: roomId,
              role: 'client',
              conn_id: registeredConnId,
              host_online: true,
            },
          }),
        );
        return;
      }
      if (frame.type === 'forward') {
        if (!hostCipher) {
          const msg = JSON.parse(bytesToUtf8(frame.payload));
          if (msg.stage === 'client_hello') {
            const devPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
            const { handshake, serverHello } = WebServerHandshake.respond(
              hostKp,
              msg,
              devPub,
              'control',
              false,
            );
            hostServerHs = handshake;
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: registeredConnId,
                payload: utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })),
              }),
            );
          } else if (msg.stage === 'client_finish') {
            hostCipher = hostServerHs.verifyClientFinish(msg).cipher;
          }
          return;
        }
        const wire = hostCipher.decryptJson(frame.payload);
        if (wire.type === 'ping') {
          if (!dropPings) {
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: registeredConnId,
                payload: hostCipher.encryptJson({ type: 'pong', timestamp: wire.timestamp }),
              }),
            );
          }
          return;
        }
        if (wire.type === 'request') {
          peer.sendBinary(
            encodeRelayFrame({
              type: 'forward',
              conn_id: registeredConnId,
              payload: hostCipher.encryptJson({
                type: 'response',
                id: wire.id,
                result: {
                  status: 'ok',
                  data: {
                    kind: 'subscribed',
                    payload: {
                      overview: {
                        host: {
                          host_id: hostKp.publicIdentity().hostId(),
                          host_name: 'Happy Eyeballs Host',
                          version: '0.4.0',
                          online: true,
                          server_time: 1_700_000_000,
                        },
                        attention: [],
                        acp_sessions: [],
                        pty_sessions: [],
                      },
                      acp_catchups: [],
                      pty_replays: [],
                    },
                  },
                },
              }),
            }),
          );
        }
      }
    };
  });

  const storage = new MemoryStorage();
  const store = new WebMobileStore(storage);
  store.upsertHost(
    {
      hostId: hostKp.publicIdentity().hostId(),
      hostName: 'Happy Eyeballs Host',
      hostPubkeyB64: hostKp.publicIdentity().toB64(),
      hostFingerprint: hostKp.publicIdentity().fingerprint(),
      permission: 'control',
      allowPersistentRules: false,
      endpoints: [
        { kind: 'lan', url: blackholeLanUrl, priority: 10 },
        { kind: 'relay', url: relayUrl, priority: 40 },
      ],
      relayRoomId: roomId,
      relayRoomTokenB64: encodeBase64(roomToken),
      pairedAt: 1_700_000_000,
      lastConnectedAt: null,
      lastTransport: null,
      enabled: true,
    },
    true,
  );

  const engine = new WebCompanionEngine({
    storage,
    webSocketFactory: customFactory,
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    connectTimeoutMs: 3500,
    consumeLocationHash: false,
  });

  try {
    const t0 = Date.now();
    const status = await engine.invoke('mobile_connect', {
      hostId: hostKp.publicIdentity().hostId(),
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(status.state, 'connected');
    assert.equal(status.activeTransport, 'relay');
    assert.ok(
      elapsedMs < 1500,
      `Happy Eyeballs must beat 3500ms direct blackhole timeout (took ${elapsedMs}ms)`,
    );

    // Now simulate silent zombie socket (host stops replying to Pings) and trigger foreground probe
    dropPings = true;
    const zombiePeer = relayServerPeer;
    const prevClosed = zombiePeer.clientClosedCount;
    await engine.invoke('mobile_notify_foreground');
    assert.ok(
      zombiePeer.clientClosedCount > prevClosed,
      'foreground liveness probe must tear down silent zombie socket within 2s',
    );
    assert.notEqual(
      relayServerPeer,
      zombiePeer,
      'foreground liveness probe must immediately reconnect a fresh live socket',
    );
  } finally {
    engine.dispose();
  }
  })();
});

test("Relay atomic HostOnline preemption and overlapping ping/offline handoff", async () => {
  // WebCompanionEngine re-handshakes immediately on the SAME Relay socket when HostOnline arrives mid-session (atomic host preemption)
  await (async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const roomId = 'room-preempt-web';
  const roomToken = new Uint8Array(32).fill(0x77);
  const relayUrl = 'wss://relay.preempt.test/ws';

  let relayConnections = 0;
  let hostEpoch = 1;
  let stallEpoch1Rpcs = false;
  let stalledRpcReceivedResolve = null;
  const stalledRpcReceived = new Promise((resolve) => {
    stalledRpcReceivedResolve = resolve;
  });
  let subscribeEpochs = [];
  let relayPeer = null;
  let hostServerHs = null;
  let hostCipher = null;
  let registeredConnId = null;

  const registry = createMockWsRegistry();
  registry.register(relayUrl, (peer) => {
    relayConnections += 1;
    relayPeer = peer;
    hostServerHs = null;
    hostCipher = null;
    peer.onClientMessage = (bytes) => {
      const frame = decodeRelayFrame(bytes);
      if (frame.type === 'register') {
        registeredConnId = frame.data.conn_id;
        peer.sendBinary(
          encodeRelayFrame({
            type: 'registered',
            data: {
              room_id: roomId,
              role: 'client',
              conn_id: registeredConnId,
              host_online: true,
            },
          }),
        );
        return;
      }
      if (frame.type === 'forward') {
        if (!hostCipher) {
          const msg = JSON.parse(bytesToUtf8(frame.payload));
          if (msg.stage === 'client_hello') {
            const devPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
            const { handshake, serverHello } = WebServerHandshake.respond(
              hostKp,
              msg,
              devPub,
              'control',
              false,
            );
            hostServerHs = handshake;
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: registeredConnId,
                payload: utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })),
              }),
            );
          } else if (msg.stage === 'client_finish') {
            hostCipher = hostServerHs.verifyClientFinish(msg).cipher;
          }
          return;
        }
        const wire = hostCipher.decryptJson(frame.payload);
        if (wire.type === 'request') {
          if (hostEpoch === 1 && stallEpoch1Rpcs && wire.request.method !== 'subscribe') {
            // Simulate half-open stale Host v1 dropping RPCs silently right before preemption.
            stalledRpcReceivedResolve?.();
            return;
          }
          if (wire.request.method === 'subscribe') {
            subscribeEpochs.push(hostEpoch);
          }
          const reply =
            wire.request.method === 'subscribe'
              ? {
                  kind: 'subscribed',
                  payload: {
                    overview: {
                      host: {
                        host_id: hostKp.publicIdentity().hostId(),
                        host_name: `Preempt Host v${hostEpoch}`,
                        version: '0.4.0',
                        online: true,
                        server_time: 1_700_000_000 + hostEpoch,
                      },
                      attention: [],
                      acp_sessions: [],
                      pty_sessions: [],
                    },
                    acp_catchups: [],
                    pty_replays: [],
                  },
                }
              : {
                  kind: 'host_status',
                  payload: {
                    host_id: hostKp.publicIdentity().hostId(),
                    host_name: `Preempt Host v${hostEpoch}`,
                    version: '0.4.0',
                    online: true,
                    server_time: 1_700_000_000 + hostEpoch,
                  },
                };
          peer.sendBinary(
            encodeRelayFrame({
              type: 'forward',
              conn_id: registeredConnId,
              payload: hostCipher.encryptJson({
                type: 'response',
                id: wire.id,
                result: { status: 'ok', data: reply },
              }),
            }),
          );
        }
      }
    };
  });

  const storage = new MemoryStorage();
  const store = new WebMobileStore(storage);
  const hostId = hostKp.publicIdentity().hostId();
  store.upsertHost(
    {
      hostId,
      hostName: 'Preempt Host',
      hostPubkeyB64: hostKp.publicIdentity().toB64(),
      hostFingerprint: hostKp.publicIdentity().fingerprint(),
      permission: 'control',
      allowPersistentRules: false,
      endpoints: [{ kind: 'relay', url: relayUrl, priority: 40 }],
      relayRoomId: roomId,
      relayRoomTokenB64: encodeBase64(roomToken),
      pairedAt: 1_700_000_000,
      lastConnectedAt: null,
      lastTransport: null,
      enabled: true,
    },
    true,
  );

  const engine = new WebCompanionEngine({
    storage,
    webSocketFactory: registry.factory,
    autoReconnect: true,
    heartbeatIntervalMs: 0,
    rpcTimeoutMs: 5000,
    consumeLocationHash: false,
  });

  try {
    const status1 = await engine.invoke('mobile_connect', { hostId });
    assert.equal(status1.state, 'connected');
    assert.equal(status1.activeTransport, 'relay');
    assert.ok(status1.sessionBindingId);
    assert.equal(relayConnections, 1);
    assert.deepEqual(subscribeEpochs, [1]);

    // Queue an in-flight RPC against the now half-open Host v1 and wait until it hits the wire.
    stallEpoch1Rpcs = true;
    const inflightPromise = engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'host_status' },
    });
    await stalledRpcReceived;

    // Host v2 atomically preempts Host v1 on mobile-relay: relay swaps host slot to a fresh
    // Stage-1 handshake parser and pushes `host_online` directly (NO `host_offline`!) on the
    // existing client relay socket.
    hostEpoch = 2;
    hostServerHs = null;
    hostCipher = null;
    relayPeer.sendBinary(encodeRelayFrame({ type: 'host_online' }));

    // The in-flight RPC on the superseded cipher must fail promptly and be retryable.
    await assert.rejects(
      inflightPromise,
      (err) => err && err.retryable === true,
      'in-flight RPC on superseded cipher must fail promptly with retryable error',
    );

    // Wait for immediate re-handshake on the SAME open relay socket + subscribe catch-up on v2.
    const deadline = Date.now() + 2000;
    while (
      (engine.getConnectionStatus(hostId).state !== 'connected' ||
        engine.getConnectionStatus(hostId).sessionBindingId === status1.sessionBindingId ||
        !subscribeEpochs.includes(2)) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const status2 = engine.getConnectionStatus(hostId);
    assert.equal(status2.state, 'connected');
    assert.equal(status2.activeTransport, 'relay');
    assert.notEqual(
      status2.sessionBindingId,
      status1.sessionBindingId,
      'preemption re-handshake must establish a brand new E2EE session binding',
    );
    assert.equal(
      relayConnections,
      1,
      'atomic preemption recovery must reuse the SAME open Relay socket without tearing it down',
    );
    assert.deepEqual(subscribeEpochs, [1, 2]);

    // Live RPCs against Host v2 succeed immediately.
    const rpc2 = await engine.invoke('mobile_send_rpc', {
      hostId,
      request: { method: 'host_status' },
    });
    assert.equal(rpc2.kind, 'host_status');
    assert.equal(rpc2.payload.host_name, 'Preempt Host v2');
  } finally {
    engine.dispose();
  }
  })();

  // WebCompanionEngine keeps the Relay socket open when an encrypted ping overlaps with HostOnline preemption or HostOffline waiting-room handoff
  await (async () => {
  const createRelayHarness = ({ autoReconnect, heartbeatIntervalMs = 0 }) => {
    const hostKp = WebIdentityKeyPair.generate();
    const roomId = `room-ping-race-${autoReconnect ? 'wait' : 'preempt'}-${heartbeatIntervalMs}`;
    const roomToken = new Uint8Array(32).fill(0x5a);
    const relayUrl = `wss://relay.pingrace.${roomId}.test/ws`;

    const state = {
      relayConnections: 0,
      hostEpoch: 1,
      subscribeEpochs: [],
      relayPeer: null,
      hostServerHs: null,
      hostCipher: null,
      registeredConnId: null,
      clientPingSeenResolve: null,
      clientPingSeen: null,
    };
    state.clientPingSeen = new Promise((resolve) => {
      state.clientPingSeenResolve = resolve;
    });

    const registry = createMockWsRegistry();
    registry.register(relayUrl, (peer) => {
      state.relayConnections += 1;
      state.relayPeer = peer;
      state.hostServerHs = null;
      state.hostCipher = null;
      peer.onClientMessage = (bytes) => {
        const frame = decodeRelayFrame(bytes);
        if (frame.type === 'register') {
          state.registeredConnId = frame.data.conn_id;
          peer.sendBinary(
            encodeRelayFrame({
              type: 'registered',
              data: {
                room_id: roomId,
                role: 'client',
                conn_id: state.registeredConnId,
                host_online: true,
              },
            }),
          );
          return;
        }
        if (frame.type === 'forward') {
          if (!state.hostCipher) {
            let msg;
            try {
              msg = JSON.parse(bytesToUtf8(frame.payload));
            } catch {
              // Ignore stale encrypted v2 frame sent before client observed host_online.
              return;
            }
            if (msg.stage === 'client_hello') {
              const devPub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
              const { handshake, serverHello } = WebServerHandshake.respond(
                hostKp,
                msg,
                devPub,
                'control',
                false,
              );
              state.hostServerHs = handshake;
              peer.sendBinary(
                encodeRelayFrame({
                  type: 'forward',
                  conn_id: state.registeredConnId,
                  payload: utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })),
                }),
              );
            } else if (msg.stage === 'client_finish') {
              state.hostCipher = state.hostServerHs.verifyClientFinish(msg).cipher;
            }
            return;
          }
          const wire = state.hostCipher.decryptJson(frame.payload);
          if (wire.type === 'ping') {
            state.clientPingSeenResolve?.();
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: state.registeredConnId,
                payload: state.hostCipher.encryptJson({
                  type: 'pong',
                  timestamp: wire.timestamp,
                }),
              }),
            );
            return;
          }
          if (wire.type === 'request') {
            if (wire.request.method === 'subscribe') {
              state.subscribeEpochs.push(state.hostEpoch);
            }
            const reply =
              wire.request.method === 'subscribe'
                ? {
                    kind: 'subscribed',
                    payload: {
                      overview: {
                        host: {
                          host_id: hostKp.publicIdentity().hostId(),
                          host_name: `Race Host v${state.hostEpoch}`,
                          version: '0.4.0',
                          online: true,
                          server_time: 1_700_000_000 + state.hostEpoch,
                        },
                        attention: [],
                        acp_sessions: [],
                        pty_sessions: [],
                      },
                      acp_catchups: [],
                      pty_replays: [],
                    },
                  }
                : {
                    kind: 'host_status',
                    payload: {
                      host_id: hostKp.publicIdentity().hostId(),
                      host_name: `Race Host v${state.hostEpoch}`,
                      version: '0.4.0',
                      online: true,
                      server_time: 1_700_000_000 + state.hostEpoch,
                    },
                  };
            peer.sendBinary(
              encodeRelayFrame({
                type: 'forward',
                conn_id: state.registeredConnId,
                payload: state.hostCipher.encryptJson({
                  type: 'response',
                  id: wire.id,
                  result: { status: 'ok', data: reply },
                }),
              }),
            );
          }
        }
      };
    });

    const storage = new MemoryStorage();
    const store = new WebMobileStore(storage);
    const hostId = hostKp.publicIdentity().hostId();
    store.upsertHost(
      {
        hostId,
        hostName: 'Race Host',
        hostPubkeyB64: hostKp.publicIdentity().toB64(),
        hostFingerprint: hostKp.publicIdentity().fingerprint(),
        permission: 'control',
        allowPersistentRules: false,
        endpoints: [{ kind: 'relay', url: relayUrl, priority: 40 }],
        relayRoomId: roomId,
        relayRoomTokenB64: encodeBase64(roomToken),
        pairedAt: 1_700_000_000,
        lastConnectedAt: null,
        lastTransport: null,
        enabled: true,
      },
      true,
    );

    const engine = new WebCompanionEngine({
      storage,
      webSocketFactory: registry.factory,
      autoReconnect,
      heartbeatIntervalMs,
      rpcTimeoutMs: 5000,
      consumeLocationHash: false,
    });

    return { engine, hostId, state };
  };

  // Case 1: Encrypted server `ping` immediately followed by Relay `host_online` (preemption)
  // with `autoReconnect: false` so any accidental socket close cannot be masked by backoff.
  {
    const { engine, hostId, state } = createRelayHarness({ autoReconnect: false });
    try {
      const status1 = await engine.invoke('mobile_connect', { hostId });
      assert.equal(status1.state, 'connected');
      assert.equal(state.relayConnections, 1);

      const pingFrame = encodeRelayFrame({
        type: 'forward',
        conn_id: state.registeredConnId,
        payload: state.hostCipher.encryptJson({ type: 'ping', timestamp: 1_700_000_001 }),
      });
      state.hostEpoch = 2;
      state.hostServerHs = null;
      state.hostCipher = null;
      state.relayPeer.sendBinary(pingFrame);
      state.relayPeer.sendBinary(encodeRelayFrame({ type: 'host_online' }));

      const deadline = Date.now() + 2000;
      while (
        (engine.getConnectionStatus(hostId).state !== 'connected' ||
          engine.getConnectionStatus(hostId).sessionBindingId === status1.sessionBindingId ||
          !state.subscribeEpochs.includes(2)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }

      const status2 = engine.getConnectionStatus(hostId);
      assert.equal(status2.state, 'connected', 'preemption must complete even after overlapping ping');
      assert.notEqual(status2.sessionBindingId, status1.sessionBindingId);
      assert.equal(state.relayPeer.clientClosedCount, 0, 'pong rejection must NOT close shared Relay socket');
      assert.equal(state.relayConnections, 1);
      assert.deepEqual(state.subscribeEpochs, [1, 2]);
    } finally {
      engine.dispose();
    }
  }

  // Case 2: Encrypted server `ping` immediately followed by Relay `host_offline` (waiting room).
  {
    const { engine, hostId, state } = createRelayHarness({ autoReconnect: true });
    try {
      const status1 = await engine.invoke('mobile_connect', { hostId });
      assert.equal(status1.state, 'connected');
      assert.equal(state.relayConnections, 1);

      const pingFrame = encodeRelayFrame({
        type: 'forward',
        conn_id: state.registeredConnId,
        payload: state.hostCipher.encryptJson({ type: 'ping', timestamp: 1_700_000_002 }),
      });
      state.hostEpoch = 2;
      state.hostServerHs = null;
      state.hostCipher = null;
      state.relayPeer.sendBinary(pingFrame);
      state.relayPeer.sendBinary(encodeRelayFrame({ type: 'host_offline', reason: 'host_sleeping' }));

      const waitDeadline = Date.now() + 1000;
      while (
        engine.getConnectionStatus(hostId).state !== 'host_offline' &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // Yield a couple of ticks so any queued pong rejection settles before HostOnline arrives.
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(engine.getConnectionStatus(hostId).state, 'host_offline');
      assert.equal(state.relayPeer.clientClosedCount, 0, 'waiting-room Relay socket must stay open after ping+host_offline');
      assert.equal(state.relayConnections, 1);

      state.relayPeer.sendBinary(encodeRelayFrame({ type: 'host_online' }));

      const resumeDeadline = Date.now() + 2000;
      while (
        (engine.getConnectionStatus(hostId).state !== 'connected' ||
          engine.getConnectionStatus(hostId).sessionBindingId === status1.sessionBindingId ||
          !state.subscribeEpochs.includes(2)) &&
        Date.now() < resumeDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }

      const status2 = engine.getConnectionStatus(hostId);
      assert.equal(status2.state, 'connected');
      assert.notEqual(status2.sessionBindingId, status1.sessionBindingId);
      assert.equal(state.relayPeer.clientClosedCount, 0);
      assert.equal(state.relayConnections, 1);
      assert.deepEqual(state.subscribeEpochs, [1, 2]);
    } finally {
      engine.dispose();
    }
  }

  // Case 3: Active client heartbeat timer `ping` in-flight when `host_online` preemption arrives.
  // Deterministically overlap heartbeat `encryptJsonAsync` with `host_online` so the heartbeat
  // send rejects with `session.superseded === true` AFTER `enterRelayWaitingRoom` takes ownership.
  {
    const { engine, hostId, state } = createRelayHarness({
      autoReconnect: false,
      heartbeatIntervalMs: 15,
    });
    let restoreEncrypt = null;
    try {
      const status1 = await engine.invoke('mobile_connect', { hostId });
      assert.equal(status1.state, 'connected');
      assert.equal(state.relayConnections, 1);

      const sessionCipherProto = Object.getPrototypeOf(state.hostCipher);
      const origEncryptJsonAsync = sessionCipherProto.encryptJsonAsync;
      let interceptedHeartbeatPing = false;
      restoreEncrypt = () => {
        sessionCipherProto.encryptJsonAsync = origEncryptJsonAsync;
      };
      sessionCipherProto.encryptJsonAsync = function (value) {
        const res = origEncryptJsonAsync.call(this, value);
        if (!interceptedHeartbeatPing && value && value.type === 'ping') {
          interceptedHeartbeatPing = true;
          // Trigger Host v2 atomic preemption while this client heartbeat ping is still awaiting
          // async encryption, so `enqueueEncryptedSend` deterministically rejects on `superseded`.
          state.hostEpoch = 2;
          state.hostServerHs = null;
          state.hostCipher = null;
          state.relayPeer.sendBinary(encodeRelayFrame({ type: 'host_online' }));
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              res.then(resolve, reject);
            }, 10);
          });
        }
        return res;
      };

      const deadline = Date.now() + 2000;
      while (
        (!interceptedHeartbeatPing ||
          engine.getConnectionStatus(hostId).state !== 'connected' ||
          engine.getConnectionStatus(hostId).sessionBindingId === status1.sessionBindingId ||
          !state.subscribeEpochs.includes(2)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(interceptedHeartbeatPing, true, 'heartbeat timer ping must have overlapped preemption');
      // Wait past the delayed encryption settle so the rejected heartbeat `.catch()` has run.
      await new Promise((r) => setTimeout(r, 30));
      const status2 = engine.getConnectionStatus(hostId);
      assert.equal(status2.state, 'connected');
      assert.notEqual(status2.sessionBindingId, status1.sessionBindingId);
      assert.equal(
        state.relayPeer.clientClosedCount,
        0,
        'superseded heartbeat ping rejection must NOT close shared Relay socket',
      );
      assert.equal(state.relayConnections, 1);
      assert.deepEqual(state.subscribeEpochs, [1, 2]);
      const rpc2 = await engine.invoke('mobile_send_rpc', {
        hostId,
        request: { method: 'host_status' },
      });
      assert.equal(rpc2.kind, 'host_status');
      assert.equal(rpc2.payload.host_name, 'Race Host v2');
    } finally {
      restoreEncrypt?.();
      engine.dispose();
    }
  }
  })();
});

test('all remoteRpc helpers explicitly forward hostId, applyDiscoveredHostRoute rejects loopback, and encrypted profile backup + storage status work end-to-end', async () => {
  // 1. Verify all newly-updated and existing session/control/overview remoteRpc methods forward explicit hostId
  const recorded = [];
  const previousWindow = globalThis.window;
  try {
    globalThis.window = {
      __CLIORA_MOBILE_BRIDGE__: {
        invoke: async (cmd, args) => {
          recorded.push({ cmd, args });
          const method = args?.request?.method;
          switch (method) {
            case 'acp_get_media':
              return { kind: 'acp_media', payload: { mime_type: 'image/png', data_base64: '' } };
            case 'acp_attachment_upload':
              return { kind: 'acp_attachment_upload', payload: { upload_id: 'upload-01', received_bytes: 1, total_bytes: 1, complete: true } };
            case 'acp_list_files':
              return { kind: 'acp_files', payload: { files: { files: [], truncated: false } } };
            case 'acp_subagent_history':
              return { kind: 'acp_subagent_history', payload: { sessionId: 'c', items: [], totalItems: 0 } };
            case 'acp_reconnect':
            case 'acp_resume_session':
            case 'acp_fork_session':
              return { kind: 'acp_snapshot', payload: { session: { id: 's1' } } };
            case 'acp_list_checkpoints':
              return { kind: 'acp_checkpoints', payload: { checkpoints: { turns: [] } } };
            case 'acp_preview_rewind':
              return { kind: 'acp_rewind_preview', payload: { preview: { files: [] } } };
            case 'acp_rewind_checkpoint':
              return { kind: 'acp_revert_result', payload: { turn_id: 't1', restored: [], deleted: [] } };
            case 'acp_undo_rewind':
              return { kind: 'acp_undo_result', payload: { status: 'ok', paths: [] } };
            case 'acp_add_permission_rule':
              return { kind: 'acp_permission_rule', payload: { rule: {} } };
            case 'pty_set_width_mode':
            case 'pty_resize':
              return { kind: 'pty_grid', payload: { session_id: 'p1', cols: 80, rows: 24, owner: { mode: 'desktop' } } };
            case 'worktree_base_preview':
              return { kind: 'worktree_base_preview', payload: { preview: { branch: 'main' } } };
            case 'overview_snapshot':
              return { kind: 'overview_snapshot', payload: { host_id: 'host-a' } };
            case 'overview_refresh_quota':
              return { kind: 'overview_quota', payload: { items: [], synced_at: 1 } };
            case 'overview_history_list':
              return { kind: 'overview_history_list', payload: { items: [], failures: [] } };
            case 'overview_history_detail':
              return { kind: 'overview_history_detail', payload: { detail: { id: 'h1' } } };
            case 'overview_usage_report':
              return { kind: 'overview_usage_report', payload: { report: {}, synced_at: 1 } };
            default:
              return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
          }
        },
      },
    };

    const h = 'host-explicit-A';
    await remoteRpc.acpGetMedia('s1', 'm1', h);
    await remoteRpc.acpListFiles('s1', 'foo', 10, h);
    await remoteRpc.acpSubagentHistory('s1', 'c1', { offset: 0, limit: 10 }, h);
    await remoteRpc.acpStopTurn('s1', h);
    await remoteRpc.acpForceStop('s1', 't1', h);
    await remoteRpc.acpSetMode('s1', 'code', h);
    await remoteRpc.acpSetConfig('s1', 'model', 'sonnet', h);
    await remoteRpc.acpCancelWorkItem('s1', 'tool', 'tool-1', null, h);
    await remoteRpc.acpKillTerminal('s1', 'term-1', h);
    await remoteRpc.acpReconnect('s1', h);
    await remoteRpc.acpResumeSession('s1', h);
    await remoteRpc.acpClose('s1', h);
    await remoteRpc.acpForkSession('s1', { sourceNativeId: 'n1' }, h);
    await remoteRpc.acpRespondAccess('s1', 'req-1', 'once', h);
    await remoteRpc.acpRespondElicitation('s1', 'req-2', 'accept', {}, h);
    await remoteRpc.acpAttachmentUpload({ upload_id: 'upload-01', name: 'a', mime_type: '', total_bytes: 1, offset: 0, data_base64: 'YQ==' }, h);
    await remoteRpc.acpAttachmentDiscard('upload-01', h);
    await remoteRpc.acpQueueUpdate('s1', 'q1', 'edited', h);
    await remoteRpc.acpQueueRemove('s1', 'q1', h);
    await remoteRpc.acpQueueSetPaused('s1', true, h);
    await remoteRpc.acpQueueSendNow('s1', 'q1', undefined, h);
    await remoteRpc.acpListCheckpoints('s1', h);
    await remoteRpc.acpPreviewRewind('s1', { kind: 'turn', turn_id: 't1' }, h);
    await remoteRpc.acpRewindCheckpoint('s1', { kind: 'turn', turn_id: 't1' }, true, h);
    await remoteRpc.acpUndoRewind('s1', 'u1', true, h);
    await remoteRpc.acpAddPermissionRule('s1', 'req-3', h);
    await remoteRpc.acpSetAutoApprove('s1', true, h);
    await remoteRpc.ptySetWidthMode('p1', true, 80, 24, h);
    await remoteRpc.ptyResize('p1', 90, 30, h);
    await remoteRpc.ptyClose('p1', h);
    await remoteRpc.worktreeBasePreview({ directory: '/repo' }, h);
    await remoteRpc.overviewSnapshot(h);
    await remoteRpc.overviewRefreshQuota('claude', h);
    await remoteRpc.overviewHistoryList({ query: 'fix' }, h);
    await remoteRpc.overviewHistoryDetail('h1', 'claude', h);
    await remoteRpc.overviewUsageReport(7, h);

    assert.equal(recorded.length, 36);
    for (const entry of recorded) {
      assert.equal(entry.cmd, 'mobile_send_rpc');
      assert.equal(entry.args.hostId, h, `missing hostId for ${entry.args?.request?.method}`);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }

  // 2. WebCompanionEngine: applyDiscoveredHostRoute rejects loopback & encrypted profile backup roundtrip
  const memEngine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    autoReconnect: false,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
  });
  try {
    const storageStatus = await memEngine.invoke('mobile_storage_status');
    assert.deepEqual(storageStatus, { persistent: false, backend: 'memory_fallback', hostCount: 0 });

    const hostKp = WebIdentityKeyPair.generate();
    const hostPub = hostKp.publicIdentity();
    memEngine.store.upsertHost(
      {
        hostId: hostPub.hostId(),
        hostName: 'Work Mac',
        hostPubkeyB64: hostPub.toB64(),
        hostFingerprint: hostPub.fingerprint(),
        permission: 'control',
        allowPersistentRules: false,
        endpoints: [{ kind: 'lan', url: 'ws://192.168.1.20:37219/ws', priority: 10 }],
        relayRoomId: 'room-backup-1',
        relayRoomTokenB64: encodeBase64(utf8ToBytes('super-secret-relay-token')),
        pairedAt: 1700000000,
        lastConnectedAt: null,
        lastTransport: null,
        enabled: true,
      },
      true,
    );
    await memEngine.invoke('mobile_update_device_name', { name: 'Travel iPad' });

    // Loopback URLs rejected identically to Rust discovery.rs
    for (const badUrl of [
      'ws://127.0.0.1:37219/ws',
      'ws://localhost:37219/ws',
      'ws://[::1]:37219/ws',
      'ws://127.0.1.5:37219/ws',
      'http://192.168.1.55:37219/ws',
    ]) {
      await assert.rejects(
        memEngine.invoke('mobile_apply_discovered_host_route', {
          hostId: hostPub.hostId(),
          wsUrl: badUrl,
        }),
        { code: 'invalid_request' },
      );
    }
    const updatedRoute = await memEngine.invoke('mobile_apply_discovered_host_route', {
      hostId: hostPub.hostId(),
      wsUrl: 'ws://192.168.1.55:37219/ws',
    });
    assert.equal(updatedRoute.endpoints[0].url, 'ws://192.168.1.55:37219/ws');

    // Weak passphrase rejected
    await assert.rejects(
      memEngine.invoke('mobile_export_profile_backup', { passphrase: 'short' }),
      { code: 'invalid_request' },
    );

    const idBefore = await memEngine.invoke('mobile_get_device_identity');
    const exported = await memEngine.invoke('mobile_export_profile_backup', {
      passphrase: 'strong-backup-passphrase',
    });
    assert.equal(exported.format, PROFILE_BACKUP_FORMAT);
    assert.equal(exported.hostCount, 1);
    assert.ok(!exported.payload.includes('super-secret-relay-token'));
    assert.ok(!exported.payload.includes('Work Mac'));

    // Import into a brand-new engine with a custom persistent StorageLike
    const map = new Map();
    const persistentBacking = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, v),
      removeItem: (k) => map.delete(k),
    };
    const restoreEngine = new WebCompanionEngine({
      storage: persistentBacking,
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      consumeLocationHash: false,
    });
    try {
      const stBefore = await restoreEngine.invoke('mobile_storage_status');
      assert.deepEqual(stBefore, { persistent: true, backend: 'local_storage', hostCount: 0 });

      await assert.rejects(
        restoreEngine.invoke('mobile_import_profile_backup', {
          payload: exported.payload,
          passphrase: 'wrong-passphrase',
        }),
        { code: 'unauthenticated' },
      );

      const imported = await restoreEngine.invoke('mobile_import_profile_backup', {
        payload: exported.payload,
        passphrase: 'strong-backup-passphrase',
      });
      assert.equal(imported.importedHostCount, 1);
      // A backup without settings, as earlier versions wrote it, reports none.
      assert.equal('preferences' in imported, false);
      const preferences = { quickReplies: { enabled: false, items: ['继续'] } };
      const withReplies = await memEngine.invoke('mobile_export_profile_backup', {
        passphrase: 'strong-backup-passphrase', preferences,
      });
      const restored = await restoreEngine.invoke('mobile_import_profile_backup', {
        payload: withReplies.payload, passphrase: 'strong-backup-passphrase',
      });
      assert.deepEqual(restored.preferences, preferences);
      assert.equal(restored.importedHostCount, 1);
      assert.equal(imported.identity.deviceId, idBefore.deviceId);
      assert.equal(imported.identity.fingerprint, idBefore.fingerprint);
      assert.equal(imported.identity.deviceName, 'Travel iPad');
      assert.equal(imported.hosts.activeHostId, hostPub.hostId());
      assert.equal(imported.hosts.hosts[0].hasRelayToken, true);
      assert.equal(imported.hosts.hosts[0].endpoints[0].url, 'ws://192.168.1.55:37219/ws');

      const stAfter = await restoreEngine.invoke('mobile_storage_status');
      assert.deepEqual(stAfter, { persistent: true, backend: 'local_storage', hostCount: 1 });
    } finally {
      restoreEngine.dispose();
    }

    // Raw crypto roundtrip check
    const rawEnv = encryptProfileBackupBytes(utf8ToBytes('hello-backup'), 'passphrase-1234', 100_000);
    assert.equal(bytesToUtf8(decryptProfileBackupBytes(rawEnv, 'passphrase-1234')), 'hello-backup');
  } finally {
    memEngine.dispose();
  }
});

test('scripts/mobile-release.mjs patches Android and iOS projects cleanly in isolated scratch directories', () => {
  const versionCheck = checkMobileVersions();
  assert.equal(versionCheck.ok, true);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-mobile-release-test-'));
  try {
    // Android project patch & idempotency
    const androidDir = path.join(scratch, 'gen-android');
    const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
        '    <application android:label="Cliora">',
        '    </application>',
        '</manifest>',
      ].join('\n'),
      'utf8',
    );
    const androidFirst = patchAndroidProject(androidDir);
    assert.equal(androidFirst.changed, true);
    const patchedManifest = fs.readFileSync(manifestPath, 'utf8');
    for (const perm of REQUIRED_ANDROID_PERMISSIONS) {
      assert.ok(patchedManifest.includes(`android:name="${perm}"`), `missing Android permission ${perm}`);
    }
    assert.ok(fs.existsSync(androidFirst.rulesPath));
    const androidSecond = patchAndroidProject(androidDir);
    assert.equal(androidSecond.changed, false);

    // iOS project patch & idempotency (Info.plist usage strings + NSBonjourServices + opaque AppIcon set)
    const appleDir = path.join(scratch, 'gen-apple');
    const plistPath = path.join(appleDir, 'cliora-mobile_iOS', 'Info.plist');
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(
      plistPath,
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        '<dict>',
        '\t<key>CFBundleIdentifier</key>',
        '\t<string>com.cliora.mobile</string>',
        '</dict>',
        '</plist>',
      ].join('\n'),
      'utf8',
    );
    const iosFirst = patchIosProject(appleDir);
    assert.equal(iosFirst.changed, true);
    const patchedPlist = fs.readFileSync(plistPath, 'utf8');
    for (const key of Object.keys(REQUIRED_IOS_PLIST_STRINGS)) {
      assert.ok(patchedPlist.includes(`<key>${key}</key>`), `missing iOS Info.plist key ${key}`);
    }
    assert.ok(patchedPlist.includes('<key>NSBonjourServices</key>'));
    for (const svc of REQUIRED_IOS_BONJOUR_SERVICES) {
      assert.ok(patchedPlist.includes(`<string>${svc}</string>`), `missing Bonjour service ${svc}`);
    }
    assert.ok(patchedPlist.includes('<key>ITSAppUsesNonExemptEncryption</key>'));
    assert.ok(iosFirst.icons.syncedFiles.includes('AppIcon-512@2x.png'));
    const iosSecond = patchIosProject(appleDir);
    assert.equal(iosSecond.changed, false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('WebCompanionEngine Relay Pong timeout closes blackholed waiting_room and auto-reconnects', async () => {
  const hostKp = WebIdentityKeyPair.generate();
  const relayUrl = 'wss://relay-pong-timeout.example.com/ws';
  const roomId = 'room-pong-timeout';
  const roomTokenB64 = encodeBase64(utf8ToBytes('relay-pong-secret-key-32-bytes!!'));
  const registry = createMockWsRegistry();
  const now = Math.floor(Date.now() / 1000);
  const ticket = issuePairingTicket(
    hostKp,
    'Blackhole Relay Desktop',
    [{ kind: 'relay', url: relayUrl, priority: 40 }],
    { relayRoomId: roomId, relayRoomTokenB64: roomTokenB64, nowSecs: now, ttlSecs: 300 },
  );

  let pairedDevicePub = null;
  let connectionCount = 0;
  let waitingRoomPingsSeen = 0;
  let waitingRoomClosedByClient = false;

  registry.register(relayUrl, (peer) => {
    connectionCount += 1;
    const connIdx = connectionCount;
    let registered = false;
    let stage = 'init';
    let serverHs = null;
    let serverCipher = null;

    const sendForwarded = (payload) => {
      peer.sendBinary(encodeRelayFrame({ type: 'forward', conn_id: `c-${connIdx}`, payload }));
    };

    peer.onClientClose = () => {
      if (connIdx === 2) {
        waitingRoomClosedByClient = true;
      }
    };

    peer.onClientMessage = (bytes) => {
      const frame = decodeRelayFrame(bytes);
      if (!registered) {
        assert.equal(frame.type, 'register');
        registered = true;
        // Conn 1: pair while host is online.
        // Conn 2: host_online = false (enters waiting_room), answers 1st ping then blackholes.
        // Conn 3: host_online = true (auto-reconnected after waiting_room Pong timeout).
        peer.sendBinary(
          encodeRelayFrame({
            type: 'registered',
            data: {
              room_id: roomId,
              role: 'client',
              conn_id: `c-${connIdx}`,
              host_online: connIdx !== 2,
            },
          }),
        );
        return;
      }

      if (frame.type === 'ping') {
        if (connIdx === 2) {
          waitingRoomPingsSeen += 1;
          // Answer only the first ping so counter resets once, then blackhole subsequent pings.
          if (waitingRoomPingsSeen === 1) {
            peer.sendBinary(encodeRelayFrame({ type: 'pong', timestamp: frame.timestamp }));
          }
          return;
        }
        peer.sendBinary(encodeRelayFrame({ type: 'pong', timestamp: frame.timestamp }));
        return;
      }

      if (frame.type !== 'forward') return;

      if (stage === 'init') {
        const msg = JSON.parse(bytesToUtf8(frame.payload));
        if (msg.stage === 'pair_request') {
          pairedDevicePub = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const resp = signPairResponse(
            hostKp,
            msg.ticket_id,
            'Blackhole Relay Desktop',
            pairedDevicePub,
            'control',
            [{ kind: 'relay', url: relayUrl, priority: 40 }],
            roomId,
            now,
          );
          sendForwarded(utf8ToBytes(JSON.stringify({ stage: 'pair_response', ...resp })));
          return;
        }
        if (msg.stage === 'client_hello') {
          const { handshake, serverHello } = WebServerHandshake.respond(
            hostKp,
            msg,
            pairedDevicePub,
            'control',
            true,
          );
          serverHs = handshake;
          stage = 'await_finish';
          sendForwarded(utf8ToBytes(JSON.stringify({ stage: 'server_hello', ...serverHello })));
          return;
        }
      } else if (stage === 'await_finish') {
        const msg = JSON.parse(bytesToUtf8(frame.payload));
        const { cipher } = serverHs.verifyClientFinish(msg);
        serverCipher = cipher;
        stage = 'encrypted';
      } else if (stage === 'encrypted') {
        const wire = serverCipher.decryptJson(frame.payload);
        if (wire.type === 'request' && wire.request.method === 'subscribe') {
          sendForwarded(
            serverCipher.encryptJson({
              type: 'response',
              id: wire.id,
              result: {
                status: 'ok',
                data: {
                  kind: 'subscribed',
                  payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
                },
              },
            }),
          );
        }
      }
    };
  });

  const engine = new WebCompanionEngine({
    storage: new MemoryStorage(),
    webSocketFactory: registry.factory,
    pageOrigin: { protocol: 'https:', host: 'relay-pong-timeout.example.com' },
    autoReconnect: true,
    reconnectInitialBackoffMs: 25,
    reconnectMaxBackoffMs: 80,
    heartbeatIntervalMs: 0,
    consumeLocationHash: false,
    transport: { relayHeartbeatIntervalMs: 35 },
  });

  try {
    // Conn 1: pair host cleanly.
    const pairRes = await engine.invoke('mobile_pair_host', { uri: encodePairingUri(ticket) });
    assert.equal(pairRes.transport, 'relay');

    // Conn 2: connect while host is offline -> enters waiting_room (`host_offline`).
    const connStatus = await engine.invoke('mobile_connect', {});
    assert.equal(connStatus.state, 'host_offline');
    assert.equal(connectionCount, 2);

    // Wait for waiting_room Pong timeout to close Conn 2 and auto-reconnect to Conn 3 (`connected`).
    const deadline = Date.now() + 3000;
    while (engine.getConnectionStatus().state !== 'connected' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(waitingRoomClosedByClient, true, 'blackholed waiting_room socket must be actively closed');
    assert.ok(
      waitingRoomPingsSeen >= 3,
      `expected >= 3 pings in waiting_room (1 answered + 2 unanswered), got ${waitingRoomPingsSeen}`,
    );
    assert.equal(connectionCount, 3, 'engine must auto-reconnect after relay heartbeat timeout');
    assert.equal(engine.getConnectionStatus().state, 'connected');
  } finally {
    engine.dispose();
  }
});

test('features, reply markers and uploads are read from a newer desktop and absent on an older one', async () => {
  const { createHarness } = await import('../ui/mobile/harness.ts');
  const { attachmentErrorCode, hostSupports, isUnsupportedHostMethodError } = await import('../../mobile-app/src/lib/mobileClient.ts');
  const previousWindow = globalThis.window;
  const use = (desktop) => {
    globalThis.window = {
      __CLIORA_MOBILE_BRIDGE__: {
        invoke: async (_cmd, args) => {
          const answer = await desktop.reply(args.request);
          if (answer.status === 'err') throw answer.error;
          return answer.data;
        },
      },
    };
    return desktop;
  };
  const chunk = (offset, text, total = 6) => ({
    upload_id: 'upload-01', name: '../日志 1.log', mime_type: 'text/plain', total_bytes: total, offset, data_base64: btoa(text),
  });
  const markerOf = async () => (await remoteRpc.workbenchSummary('h')).acp_sessions[0].reply_marker;
  const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
  try {
    const desktop = use(createHarness({ webHostId: 'h' }));
    const status = await remoteRpc.hostStatus('h');
    assert.ok(hostSupports(status, 'reply_marker') && hostSupports(status, 'attachment_upload'));
    assert.ok(hostSupports(status, 'push_preferences'));

    const chosen = { approval: true, answer: true, completed: false, failure: true, show_session_name: false, muted_sessions: [' n ', 'n'] };
    assert.equal((await refusal(remoteRpc.webPushSetPreferences(chosen, 'h'))).code, 'invalid_request', 'nothing is subscribed');
    await remoteRpc.webPushSubscribe({ endpoint: 'https://push.example/1', p256dh: 'k', auth: 'a' }, 'h');
    assert.deepEqual(await remoteRpc.webPushSetPreferences(chosen, 'h'), { ...chosen, muted_sessions: ['n'] });

    const first = await markerOf();
    await remoteRpc.acpSendPrompt('acp-main', 'my own message', [], 'h');
    assert.deepEqual(await markerOf(), first, 'an own message leaves the marker alone');
    desktop.finishReply('acp-main', { text: 'a new reply' });
    const replied = await markerOf();
    assert.notDeepEqual(replied, first);
    desktop.finishReply('acp-main', { outcome: 'failed' });
    assert.equal((await markerOf()).outcome, 'failed');

    assert.equal((await remoteRpc.acpAttachmentUpload(chunk(0, 'abc'), 'h')).received_bytes, 3);
    assert.equal((await remoteRpc.acpAttachmentUpload(chunk(0, 'abc'), 'h')).received_bytes, 3);
    assert.equal(attachmentErrorCode(await refusal(remoteRpc.acpAttachmentUpload(chunk(0, 'xyz'), 'h'))), 'attachment_content_mismatch');
    const uploaded = [{ type: 'uploaded', upload_id: 'upload-01' }];
    assert.equal(attachmentErrorCode(await refusal(remoteRpc.acpSendPrompt('acp-main', 'see', uploaded, 'h'))), 'attachment_incomplete');
    assert.equal((await remoteRpc.acpAttachmentUpload(chunk(3, 'def'), 'h')).complete, true);
    await remoteRpc.acpSendPrompt('acp-main', 'see', uploaded, 'h');
    assert.deepEqual(desktop.getUploads().map(({ name, bytes }) => [name, bytes]), [['日志 1.log', 'abcdef']]);
    assert.equal(attachmentErrorCode(await refusal(remoteRpc.acpAttachmentDiscard('upload-01', 'h'))), 'attachment_already_sent');
    assert.equal(attachmentErrorCode(new Error('something else')), null);

    use(createHarness({ webHostId: 'h', legacyHost: true }));
    const legacy = await remoteRpc.hostStatus('h');
    assert.equal('features' in legacy, false);
    assert.equal(hostSupports(legacy, 'reply_marker'), false);
    const session = (await remoteRpc.workbenchSummary('h')).acp_sessions[0];
    assert.equal('reply_marker' in session || 'native_id' in session, false);
    assert.ok(isUnsupportedHostMethodError(await refusal(remoteRpc.acpAttachmentUpload(chunk(0, 'abc'), 'h'))));
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
