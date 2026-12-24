/**
 * Mutual X25519 + Ed25519 authenticated key exchange with HKDF-SHA256 directional key derivation.
 *
 * Byte-for-byte compatible with `mobile-protocol/src/handshake.rs`:
 * 1. Client -> Host: `ClientHello`
 * 2. Host -> Client: `ServerHello`
 * 3. Client -> Host: `ClientFinish`
 */

import { x25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { expand as hkdfExpand, extract as hkdfExtract } from '@noble/hashes/hkdf.js';
import type { DevicePermission, RpcErrorPayload } from '../../../../src/types/mobileRemote.ts';
import type { PairRequest, PairResponse } from './pairing.ts';
import {
  type DirectionalKeys,
  PROTOCOL_NAME,
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
  WebSessionCipher,
} from './crypto.ts';
import {
  bytesToHex,
  concatBytes,
  decodeFixedBase64,
  encodeBase64,
  pushLpBytes,
  pushLpStr,
  randomBytes,
  unixNowSecs,
  utf8ToBytes,
} from './encoding.ts';

export const HANDSHAKE_NONCE_LEN = 32;
export const X25519_PUBLIC_KEY_LEN = 32;

const INFO_C2S = utf8ToBytes('cliora-remote-v2:c2s');
const INFO_S2C = utf8ToBytes('cliora-remote-v2:s2c');
const INFO_SESSION_ID = utf8ToBytes('cliora-remote-v2:session-id');
const DOMAIN_TRANSCRIPT = utf8ToBytes('cliora-remote-v2:handshake-transcript');
const DOMAIN_SERVER_AUTH = utf8ToBytes('cliora-remote-v2:server-auth');
const DOMAIN_CLIENT_AUTH = utf8ToBytes('cliora-remote-v2:client-auth');

export interface ClientHello {
  protocol: string;
  device_id: string;
  device_pubkey_b64: string;
  client_ephemeral_pub_b64: string;
  client_nonce_b64: string;
  timestamp: number;
}

export interface ServerHello {
  protocol: string;
  host_id: string;
  host_pubkey_b64: string;
  server_ephemeral_pub_b64: string;
  server_nonce_b64: string;
  permission: DevicePermission;
  allow_persistent_rules: boolean;
  host_signature_b64: string;
}

export interface ClientFinish {
  device_signature_b64: string;
}

export type HandshakeMessage =
  | ({ stage: 'pair_request' } & PairRequest)
  | ({ stage: 'pair_response' } & PairResponse)
  | ({ stage: 'client_hello' } & ClientHello)
  | ({ stage: 'server_hello' } & ServerHello)
  | ({ stage: 'client_finish' } & ClientFinish)
  | { stage: 'reject'; error: RpcErrorPayload };

export interface HandshakeOutcome {
  sessionBindingIdHex: string;
  peerId: string;
  permission: DevicePermission;
  allowPersistentRules: boolean;
}

export function computeTranscriptHash(params: {
  deviceId: string;
  devicePub: Uint8Array;
  clientEphPub: Uint8Array;
  clientNonce: Uint8Array;
  hostId: string;
  hostPub: Uint8Array;
  serverEphPub: Uint8Array;
  serverNonce: Uint8Array;
  permission: DevicePermission;
  allowPersistentRules: boolean;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpBytes(parts, DOMAIN_TRANSCRIPT);
  pushLpStr(parts, PROTOCOL_NAME);
  pushLpStr(parts, params.deviceId);
  pushLpBytes(parts, params.devicePub);
  pushLpBytes(parts, params.clientEphPub);
  pushLpBytes(parts, params.clientNonce);
  pushLpStr(parts, params.hostId);
  pushLpBytes(parts, params.hostPub);
  pushLpBytes(parts, params.serverEphPub);
  pushLpBytes(parts, params.serverNonce);
  parts.push(new Uint8Array([params.permission === 'control' ? 1 : 0]));
  parts.push(new Uint8Array([params.allowPersistentRules ? 1 : 0]));
  return sha256(concatBytes(...parts));
}

export function computeAuthDigest(domain: Uint8Array, transcriptHash: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  pushLpBytes(parts, domain);
  // Matches Rust `hasher.update(transcript_hash)` (raw 32 bytes, NOT length-prefixed).
  parts.push(transcriptHash);
  return sha256(concatBytes(...parts));
}

export function deriveSessionMaterial(
  sharedSecret: Uint8Array,
  transcriptHash: Uint8Array,
): { keys: DirectionalKeys; sessionId: Uint8Array } {
  // Note: `@noble/hashes/hkdf` takes `(hash, ikm, salt)`.
  const prk = hkdfExtract(sha256, sharedSecret, transcriptHash);
  const c2sOkm = hkdfExpand(sha256, prk, INFO_C2S, 36);
  const s2cOkm = hkdfExpand(sha256, prk, INFO_S2C, 36);
  const sessionId = hkdfExpand(sha256, prk, INFO_SESSION_ID, 32);

  return {
    keys: {
      c2sKey: c2sOkm.slice(0, 32),
      c2sNoncePrefix: c2sOkm.slice(32, 36),
      s2cKey: s2cOkm.slice(0, 32),
      s2cNoncePrefix: s2cOkm.slice(32, 36),
    },
    sessionId,
  };
}

function computeX25519SharedSecret(secretKey: Uint8Array, peerPub: Uint8Array): Uint8Array {
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(secretKey, peerPub);
  } catch {
    throw new ProtocolEngineError('unauthenticated', 'Non-contributory X25519 shared secret rejected');
  }
  let nonZero = 0;
  for (let i = 0; i < shared.length; i += 1) {
    nonZero |= shared[i];
  }
  if (nonZero === 0) {
    throw new ProtocolEngineError('unauthenticated', 'Non-contributory X25519 shared secret rejected');
  }
  return shared;
}

/** Client-side handshake state machine (mobile browser). */
export class WebClientHandshake {
  private readonly deviceIdentity: WebIdentityKeyPair;
  private readonly expectedHostPubkey: WebPublicIdentity;
  private readonly clientEphemeralSecret: Uint8Array;
  private readonly clientEphemeralPub: Uint8Array;
  private readonly clientNonce: Uint8Array;

  private constructor(
    deviceIdentity: WebIdentityKeyPair,
    expectedHostPubkey: WebPublicIdentity,
    clientEphemeralSecret: Uint8Array,
    clientEphemeralPub: Uint8Array,
    clientNonce: Uint8Array,
  ) {
    this.deviceIdentity = deviceIdentity;
    this.expectedHostPubkey = expectedHostPubkey;
    this.clientEphemeralSecret = clientEphemeralSecret;
    this.clientEphemeralPub = clientEphemeralPub;
    this.clientNonce = clientNonce;
  }

  static initiate(
    deviceIdentity: WebIdentityKeyPair,
    expectedHostPubkey: WebPublicIdentity,
    nowSecs = unixNowSecs(),
  ): { handshake: WebClientHandshake; clientHello: ClientHello } {
    const clientEphemeralSecret = randomBytes(32);
    const clientEphemeralPub = x25519.getPublicKey(clientEphemeralSecret);
    const clientNonce = randomBytes(HANDSHAKE_NONCE_LEN);

    const devicePub = deviceIdentity.publicIdentity();
    const clientHello: ClientHello = {
      protocol: PROTOCOL_NAME,
      device_id: devicePub.deviceId(),
      device_pubkey_b64: devicePub.toB64(),
      client_ephemeral_pub_b64: encodeBase64(clientEphemeralPub),
      client_nonce_b64: encodeBase64(clientNonce),
      timestamp: nowSecs,
    };

    const handshake = new WebClientHandshake(
      deviceIdentity,
      expectedHostPubkey,
      clientEphemeralSecret,
      clientEphemeralPub,
      clientNonce,
    );
    return { handshake, clientHello };
  }

  processServerHello(serverHello: ServerHello): {
    clientFinish: ClientFinish;
    cipher: WebSessionCipher;
    outcome: HandshakeOutcome;
  } {
    if (serverHello.protocol !== PROTOCOL_NAME) {
      throw new ProtocolEngineError(
        'protocol_version_mismatch',
        `Protocol version mismatch: expected ${PROTOCOL_NAME}, got ${serverHello.protocol}`,
      );
    }

    const serverPub = WebPublicIdentity.fromB64(serverHello.host_pubkey_b64);
    if (!serverPub.equals(this.expectedHostPubkey) || serverHello.host_id !== this.expectedHostPubkey.hostId()) {
      throw new ProtocolEngineError(
        'unauthenticated',
        'Server host identity does not match paired host',
      );
    }

    const serverEphPub = decodeFixedBase64(
      serverHello.server_ephemeral_pub_b64,
      X25519_PUBLIC_KEY_LEN,
      'server X25519 ephemeral key',
    );
    const serverNonce = decodeFixedBase64(
      serverHello.server_nonce_b64,
      HANDSHAKE_NONCE_LEN,
      'server handshake nonce',
    );

    const devicePub = this.deviceIdentity.publicIdentity();
    const transcriptHash = computeTranscriptHash({
      deviceId: devicePub.deviceId(),
      devicePub: devicePub.toBytes(),
      clientEphPub: this.clientEphemeralPub,
      clientNonce: this.clientNonce,
      hostId: serverPub.hostId(),
      hostPub: serverPub.toBytes(),
      serverEphPub,
      serverNonce,
      permission: serverHello.permission,
      allowPersistentRules: Boolean(serverHello.allow_persistent_rules),
    });

    const serverAuthDigest = computeAuthDigest(DOMAIN_SERVER_AUTH, transcriptHash);
    serverPub.verifyB64(serverAuthDigest, serverHello.host_signature_b64);

    const sharedSecret = computeX25519SharedSecret(this.clientEphemeralSecret, serverEphPub);
    const { keys, sessionId } = deriveSessionMaterial(sharedSecret, transcriptHash);

    const clientAuthDigest = computeAuthDigest(DOMAIN_CLIENT_AUTH, transcriptHash);
    const clientFinish: ClientFinish = {
      device_signature_b64: this.deviceIdentity.signB64(clientAuthDigest),
    };

    const cipher = new WebSessionCipher('client', keys);
    const outcome: HandshakeOutcome = {
      sessionBindingIdHex: bytesToHex(sessionId, false),
      peerId: serverPub.hostId(),
      permission: serverHello.permission,
      allowPersistentRules: Boolean(serverHello.allow_persistent_rules),
    };

    return { clientFinish, cipher, outcome };
  }
}

/** Server-side handshake state machine (used for pure-TS unit/interop tests). */
export class WebServerHandshake {
  private readonly authorizedDevicePubkey: WebPublicIdentity;
  private readonly transcriptHash: Uint8Array;
  private readonly keys: DirectionalKeys;
  private readonly sessionId: Uint8Array;
  private readonly permission: DevicePermission;
  private readonly allowPersistentRules: boolean;

  private constructor(
    authorizedDevicePubkey: WebPublicIdentity,
    transcriptHash: Uint8Array,
    keys: DirectionalKeys,
    sessionId: Uint8Array,
    permission: DevicePermission,
    allowPersistentRules: boolean,
  ) {
    this.authorizedDevicePubkey = authorizedDevicePubkey;
    this.transcriptHash = transcriptHash;
    this.keys = keys;
    this.sessionId = sessionId;
    this.permission = permission;
    this.allowPersistentRules = allowPersistentRules;
  }

  static respond(
    hostIdentity: WebIdentityKeyPair,
    clientHello: ClientHello,
    authorizedDevicePubkey: WebPublicIdentity,
    permission: DevicePermission,
    allowPersistentRules: boolean,
  ): { handshake: WebServerHandshake; serverHello: ServerHello } {
    if (clientHello.protocol !== PROTOCOL_NAME) {
      throw new ProtocolEngineError(
        'protocol_version_mismatch',
        `Protocol version mismatch: expected ${PROTOCOL_NAME}, got ${clientHello.protocol}`,
      );
    }

    const claimedPub = WebPublicIdentity.fromB64(clientHello.device_pubkey_b64);
    if (!claimedPub.equals(authorizedDevicePubkey) || clientHello.device_id !== authorizedDevicePubkey.deviceId()) {
      throw new ProtocolEngineError(
        'unauthenticated',
        'Client identity does not match authorized paired device',
      );
    }

    const clientEphPub = decodeFixedBase64(
      clientHello.client_ephemeral_pub_b64,
      X25519_PUBLIC_KEY_LEN,
      'client X25519 ephemeral key',
    );
    const clientNonce = decodeFixedBase64(
      clientHello.client_nonce_b64,
      HANDSHAKE_NONCE_LEN,
      'client handshake nonce',
    );

    const serverEphemeralSecret = randomBytes(32);
    const serverEphPub = x25519.getPublicKey(serverEphemeralSecret);
    const serverNonce = randomBytes(HANDSHAKE_NONCE_LEN);

    const hostPub = hostIdentity.publicIdentity();
    const transcriptHash = computeTranscriptHash({
      deviceId: authorizedDevicePubkey.deviceId(),
      devicePub: authorizedDevicePubkey.toBytes(),
      clientEphPub,
      clientNonce,
      hostId: hostPub.hostId(),
      hostPub: hostPub.toBytes(),
      serverEphPub,
      serverNonce,
      permission,
      allowPersistentRules,
    });

    const sharedSecret = computeX25519SharedSecret(serverEphemeralSecret, clientEphPub);
    const { keys, sessionId } = deriveSessionMaterial(sharedSecret, transcriptHash);

    const serverAuthDigest = computeAuthDigest(DOMAIN_SERVER_AUTH, transcriptHash);
    const serverHello: ServerHello = {
      protocol: PROTOCOL_NAME,
      host_id: hostPub.hostId(),
      host_pubkey_b64: hostPub.toB64(),
      server_ephemeral_pub_b64: encodeBase64(serverEphPub),
      server_nonce_b64: encodeBase64(serverNonce),
      permission,
      allow_persistent_rules: allowPersistentRules,
      host_signature_b64: hostIdentity.signB64(serverAuthDigest),
    };

    const handshake = new WebServerHandshake(
      authorizedDevicePubkey,
      transcriptHash,
      keys,
      sessionId,
      permission,
      allowPersistentRules,
    );
    return { handshake, serverHello };
  }

  verifyClientFinish(clientFinish: ClientFinish): {
    cipher: WebSessionCipher;
    outcome: HandshakeOutcome;
  } {
    const clientAuthDigest = computeAuthDigest(DOMAIN_CLIENT_AUTH, this.transcriptHash);
    this.authorizedDevicePubkey.verifyB64(clientAuthDigest, clientFinish.device_signature_b64);

    const cipher = new WebSessionCipher('server', this.keys);
    const outcome: HandshakeOutcome = {
      sessionBindingIdHex: bytesToHex(this.sessionId, false),
      peerId: this.authorizedDevicePubkey.deviceId(),
      permission: this.permission,
      allowPersistentRules: this.allowPersistentRules,
    };
    return { cipher, outcome };
  }
}
