/**
 * Public entrypoint for the pure-TypeScript `cliora-remote-v1` Web/PWA E2EE companion engine.
 */

export {
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  constantTimeEqual,
  decodeBase64,
  decodeBase64Url,
  decodeFixedBase64,
  decodeU16BE,
  decodeU64BE,
  encodeBase64,
  encodeBase64Url,
  encodeU16BE,
  encodeU32BE,
  encodeU64BE,
  hexToBytes,
  pushLpBytes,
  pushLpStr,
  pushOptStr,
  randomBytes,
  unixNowSecs,
  utf8ToBytes,
} from './encoding.ts';

export {
  AEAD_TAG_LEN,
  deriveFingerprintFromPubkeyBytes,
  deriveIdFromPubkeyBytes,
  DIRECTION_CLIENT_TO_SERVER,
  DIRECTION_SERVER_TO_CLIENT,
  ED25519_PUBLIC_KEY_LEN,
  ED25519_SECRET_KEY_LEN,
  ED25519_SIGNATURE_LEN,
  ENCRYPTED_FRAME_OVERHEAD,
  ENCRYPTED_FRAME_VERSION,
  ENCRYPTED_HEADER_LEN,
  MAX_ENCRYPTED_FRAME_BYTES,
  MAX_FRAME_BYTES,
  MAX_PLAINTEXT_BYTES,
  MAX_RELAY_CONN_ID_LEN,
  MAX_RELAY_FORWARD_OVERHEAD,
  PAIRING_URI_PREFIX,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
  WebRecvCipher,
  WebSendCipher,
  WebSessionCipher,
  type DirectionalKeys,
  type FrameDirection,
  type SessionRole,
} from './crypto.ts';

export {
  buildPairRequest,
  canonicalPairRequestTranscript,
  canonicalPairResponseTranscript,
  canonicalTicketSigningBytes,
  consumeWindowHashPairing,
  decodePairingTicket,
  decodePairingTicketUnverifiedTime,
  encodePairingUri,
  extractWebPairFragment,
  inspectPairingTicket,
  issuePairingTicket,
  PAIRING_SECRET_LEN,
  parseWebHashLaunchParams,
  redeemPairingShortCode,
  signPairResponse,
  verifyPairingTicketExpiry,
  verifyPairingTicketIntegrity,
  verifyPairResponse,
  type BrowserHistoryLike,
  type BrowserLocationLike,
  type PairingTicket,
  type PairRequest,
  type PairResponse,
  type ShortCodeRedeemResult,
  type WebHashPairingLaunch,
} from './pairing.ts';

export {
  computeAuthDigest,
  computeTranscriptHash,
  deriveSessionMaterial,
  HANDSHAKE_NONCE_LEN,
  WebClientHandshake,
  WebServerHandshake,
  X25519_PUBLIC_KEY_LEN,
  type ClientFinish,
  type ClientHello,
  type HandshakeMessage,
  type HandshakeOutcome,
  type ServerHello,
} from './handshake.ts';

export {
  buildRelayRegister,
  computeRelayRegisterMac,
  decodeRelayFrame,
  encodeRelayFrame,
  type RelayErrorCode,
  type RelayFrame,
  type RelayRegister,
  type RelayRegistered,
  type RelayRole,
} from './relay.ts';

export {
  detectBrowserPageOrigin,
  makeSkippedAttempt,
  mergePairedEndpoints,
  planBrowserRoutes,
  prioritizeEndpoints,
  type PageOriginContext,
  type PlannedRoute,
} from './routing.ts';

export {
  decodeHostRelayToken,
  detectDefaultWebDeviceName,
  MemoryStorage,
  toHostProfileSummary,
  validateHostId,
  WebMobileStore,
  type StorageLike,
  type StoredWebHostProfile,
} from './storage.ts';

export {
  extractAcpState,
  WebHostSyncState,
  WebSyncRegistry,
} from './sync.ts';

export {
  connectAndHandshake,
  DEFAULT_WEB_TRANSPORT_CONFIG,
  pairWithUri,
  WebLogicalTransport,
  WebTransportError,
  type EstablishedWebSession,
  type TransportFrame,
  type WebSocketFactory,
  type WebSocketLike,
  type WebTransportConfig,
} from './transport.ts';

export { WebCompanionEngine, type WebEngineOptions } from './engine.ts';
