//! Mutual X25519 + Ed25519 authenticated key exchange with HKDF-SHA256 directional key derivation (R2, ADR-2).
//!
//! Handshake transcript:
//! 1. Client -> Host: `ClientHello` (device Ed25519 pubkey, ephemeral X25519 pubkey, 32B client nonce)
//! 2. Host -> Client: `ServerHello` (host Ed25519 pubkey, ephemeral X25519 pubkey, 32B server nonce,
//!    effective `DevicePermission`, `allow_persistent_rules`, Host Ed25519 signature over transcript)
//! 3. Client -> Host: `ClientFinish` (Client Ed25519 signature over transcript)
//!
//! Both sides derive independent ChaCha20-Poly1305 directional keys (`c2s`, `s2c`), 4-byte nonce prefixes,
//! and a 32-byte `session_binding_id` via HKDF-SHA256 keyed by the X25519 shared secret and salted by
//! the SHA-256 transcript digest.

use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{EphemeralSecret, PublicKey as X25519PublicKey};
use zeroize::Zeroizing;

use crate::authz::DevicePermission;
use crate::crypto::{DirectionalKeys, SessionCipher, SessionRole};
use crate::error::{ProtocolError, RpcErrorPayload};
use crate::identity::{
    decode_b64_array, encode_b64, fill_random, IdentityKeyPair, PublicIdentity,
};
use crate::pairing::{PairRequest, PairResponse};
use crate::PROTOCOL_NAME;

pub const HANDSHAKE_NONCE_LEN: usize = 32;
pub const X25519_PUBLIC_KEY_LEN: usize = 32;

const INFO_C2S: &[u8] = b"cliora-remote-v2:c2s";
const INFO_S2C: &[u8] = b"cliora-remote-v2:s2c";
const INFO_SESSION_ID: &[u8] = b"cliora-remote-v2:session-id";
const DOMAIN_TRANSCRIPT: &[u8] = b"cliora-remote-v2:handshake-transcript";
const DOMAIN_SERVER_AUTH: &[u8] = b"cliora-remote-v2:server-auth";
const DOMAIN_CLIENT_AUTH: &[u8] = b"cliora-remote-v2:client-auth";

/// Unencrypted control messages exchanged strictly during pairing or handshake setup,
/// before switching the connection to `SessionCipher` encrypted binary frames.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum HandshakeMessage {
    PairRequest(PairRequest),
    PairResponse(PairResponse),
    ClientHello(ClientHello),
    ServerHello(ServerHello),
    ClientFinish(ClientFinish),
    Reject { error: RpcErrorPayload },
}

/// Flight 1: Client -> Host handshake initiation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ClientHello {
    pub protocol: String,
    pub device_id: String,
    pub device_pubkey_b64: String,
    pub client_ephemeral_pub_b64: String,
    pub client_nonce_b64: String,
    pub timestamp: u64,
}

/// Flight 2: Host -> Client authenticated response and negotiated policy posture.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ServerHello {
    pub protocol: String,
    pub host_id: String,
    pub host_pubkey_b64: String,
    pub server_ephemeral_pub_b64: String,
    pub server_nonce_b64: String,
    pub permission: DevicePermission,
    pub allow_persistent_rules: bool,
    pub host_signature_b64: String,
}

/// Flight 3: Client -> Host mutual authentication signature binding server ephemeral & nonce.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ClientFinish {
    pub device_signature_b64: String,
}

/// Verified metadata emitted upon completing a mutual handshake.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HandshakeOutcome {
    pub session_binding_id_hex: String,
    pub peer_id: String,
    pub permission: DevicePermission,
    pub allow_persistent_rules: bool,
}

fn update_lp(hasher: &mut Sha256, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    hasher.update(len.to_be_bytes());
    hasher.update(bytes);
}

#[allow(clippy::too_many_arguments)]
fn compute_transcript_hash(
    device_id: &str,
    device_pub: &[u8; 32],
    client_eph_pub: &[u8; 32],
    client_nonce: &[u8; HANDSHAKE_NONCE_LEN],
    host_id: &str,
    host_pub: &[u8; 32],
    server_eph_pub: &[u8; 32],
    server_nonce: &[u8; HANDSHAKE_NONCE_LEN],
    permission: DevicePermission,
    allow_persistent_rules: bool,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    update_lp(&mut hasher, DOMAIN_TRANSCRIPT);
    update_lp(&mut hasher, PROTOCOL_NAME.as_bytes());
    update_lp(&mut hasher, device_id.as_bytes());
    update_lp(&mut hasher, device_pub);
    update_lp(&mut hasher, client_eph_pub);
    update_lp(&mut hasher, client_nonce);
    update_lp(&mut hasher, host_id.as_bytes());
    update_lp(&mut hasher, host_pub);
    update_lp(&mut hasher, server_eph_pub);
    update_lp(&mut hasher, server_nonce);
    hasher.update([match permission {
        DevicePermission::Readonly => 0u8,
        DevicePermission::Control => 1u8,
    }]);
    hasher.update([u8::from(allow_persistent_rules)]);
    hasher.finalize().into()
}

fn compute_auth_digest(domain: &[u8], transcript_hash: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    update_lp(&mut hasher, domain);
    hasher.update(transcript_hash);
    hasher.finalize().into()
}

fn derive_session_material(
    shared_secret: &[u8; 32],
    transcript_hash: &[u8; 32],
) -> Result<(DirectionalKeys, [u8; 32]), ProtocolError> {
    let hkdf = Hkdf::<Sha256>::new(Some(transcript_hash), shared_secret);

    let mut c2s_okm = Zeroizing::new([0u8; 36]);
    hkdf.expand(INFO_C2S, c2s_okm.as_mut())
        .map_err(|_| ProtocolError::HandshakeFailed("HKDF c2s expansion failed".to_owned()))?;

    let mut s2c_okm = Zeroizing::new([0u8; 36]);
    hkdf.expand(INFO_S2C, s2c_okm.as_mut())
        .map_err(|_| ProtocolError::HandshakeFailed("HKDF s2c expansion failed".to_owned()))?;

    let mut session_id = [0u8; 32];
    hkdf.expand(INFO_SESSION_ID, &mut session_id)
        .map_err(|_| ProtocolError::HandshakeFailed("HKDF session id expansion failed".to_owned()))?;

    let mut c2s_key = Zeroizing::new([0u8; 32]);
    c2s_key.copy_from_slice(&c2s_okm[0..32]);
    let mut c2s_nonce_prefix = [0u8; 4];
    c2s_nonce_prefix.copy_from_slice(&c2s_okm[32..36]);

    let mut s2c_key = Zeroizing::new([0u8; 32]);
    s2c_key.copy_from_slice(&s2c_okm[0..32]);
    let mut s2c_nonce_prefix = [0u8; 4];
    s2c_nonce_prefix.copy_from_slice(&s2c_okm[32..36]);

    Ok((
        DirectionalKeys {
            c2s_key,
            c2s_nonce_prefix,
            s2c_key,
            s2c_nonce_prefix,
        },
        session_id,
    ))
}

/// Client-side handshake state machine (mobile companion).
pub struct ClientHandshake {
    device_identity: IdentityKeyPair,
    expected_host_pubkey: PublicIdentity,
    client_ephemeral: EphemeralSecret,
    client_ephemeral_pub: [u8; X25519_PUBLIC_KEY_LEN],
    client_nonce: [u8; HANDSHAKE_NONCE_LEN],
}

impl ClientHandshake {
    /// Start a client handshake targeting a paired desktop host identified by `expected_host_pubkey`.
    pub fn initiate(
        device_identity: IdentityKeyPair,
        expected_host_pubkey: PublicIdentity,
        now: u64,
    ) -> Result<(Self, ClientHello), ProtocolError> {
        let client_ephemeral = EphemeralSecret::random();
        let client_ephemeral_pub = X25519PublicKey::from(&client_ephemeral).to_bytes();
        let mut client_nonce = [0u8; HANDSHAKE_NONCE_LEN];
        fill_random(&mut client_nonce)?;

        let device_pub = device_identity.public_identity();
        let hello = ClientHello {
            protocol: PROTOCOL_NAME.to_owned(),
            device_id: device_pub.device_id(),
            device_pubkey_b64: device_pub.to_b64(),
            client_ephemeral_pub_b64: encode_b64(&client_ephemeral_pub),
            client_nonce_b64: encode_b64(&client_nonce),
            timestamp: now,
        };

        Ok((
            Self {
                device_identity,
                expected_host_pubkey,
                client_ephemeral,
                client_ephemeral_pub,
                client_nonce,
            },
            hello,
        ))
    }

    /// Verify `ServerHello`, compute the X25519 shared secret and directional keys,
    /// and emit `ClientFinish` + established `SessionCipher`.
    pub fn process_server_hello(
        self,
        server_hello: &ServerHello,
    ) -> Result<(ClientFinish, SessionCipher, HandshakeOutcome), ProtocolError> {
        if server_hello.protocol != PROTOCOL_NAME {
            return Err(ProtocolError::ProtocolVersionMismatch {
                expected: PROTOCOL_NAME.to_owned(),
                actual: server_hello.protocol.clone(),
            });
        }

        let server_pub = PublicIdentity::from_b64(&server_hello.host_pubkey_b64)?;
        if server_pub != self.expected_host_pubkey
            || server_hello.host_id != self.expected_host_pubkey.host_id()
        {
            return Err(ProtocolError::HandshakeFailed(
                "server host identity does not match paired host".to_owned(),
            ));
        }

        let server_eph_pub =
            decode_b64_array::<X25519_PUBLIC_KEY_LEN>(&server_hello.server_ephemeral_pub_b64)?;
        let server_nonce =
            decode_b64_array::<HANDSHAKE_NONCE_LEN>(&server_hello.server_nonce_b64)?;

        let device_pub = self.device_identity.public_identity();
        let transcript_hash = compute_transcript_hash(
            &device_pub.device_id(),
            &device_pub.to_bytes(),
            &self.client_ephemeral_pub,
            &self.client_nonce,
            &server_pub.host_id(),
            &server_pub.to_bytes(),
            &server_eph_pub,
            &server_nonce,
            server_hello.permission,
            server_hello.allow_persistent_rules,
        );

        let server_auth_digest = compute_auth_digest(DOMAIN_SERVER_AUTH, &transcript_hash);
        server_pub.verify_b64(&server_auth_digest, &server_hello.host_signature_b64)?;

        let shared = self
            .client_ephemeral
            .diffie_hellman(&X25519PublicKey::from(server_eph_pub));
        if !shared.was_contributory() {
            return Err(ProtocolError::HandshakeFailed(
                "non-contributory X25519 shared secret rejected".to_owned(),
            ));
        }

        let (keys, session_id) = derive_session_material(shared.as_bytes(), &transcript_hash)?;

        let client_auth_digest = compute_auth_digest(DOMAIN_CLIENT_AUTH, &transcript_hash);
        let client_finish = ClientFinish {
            device_signature_b64: self.device_identity.sign_b64(&client_auth_digest),
        };

        let cipher = SessionCipher::from_keys(SessionRole::Client, keys);
        let outcome = HandshakeOutcome {
            session_binding_id_hex: hex::encode(session_id),
            peer_id: server_pub.host_id(),
            permission: server_hello.permission,
            allow_persistent_rules: server_hello.allow_persistent_rules,
        };
        Ok((client_finish, cipher, outcome))
    }
}

/// Server-side handshake state machine (desktop host).
pub struct ServerHandshake {
    authorized_device_pubkey: PublicIdentity,
    transcript_hash: [u8; 32],
    keys: DirectionalKeys,
    session_id: [u8; 32],
    permission: DevicePermission,
    allow_persistent_rules: bool,
}

impl ServerHandshake {
    /// Respond to `ClientHello` after the host has looked up the paired, non-revoked
    /// device's `authorized_device_pubkey` and current `permission`.
    pub fn respond(
        host_identity: &IdentityKeyPair,
        client_hello: &ClientHello,
        authorized_device_pubkey: PublicIdentity,
        permission: DevicePermission,
        allow_persistent_rules: bool,
    ) -> Result<(Self, ServerHello), ProtocolError> {
        if client_hello.protocol != PROTOCOL_NAME {
            return Err(ProtocolError::ProtocolVersionMismatch {
                expected: PROTOCOL_NAME.to_owned(),
                actual: client_hello.protocol.clone(),
            });
        }

        let claimed_device_pub = PublicIdentity::from_b64(&client_hello.device_pubkey_b64)?;
        if claimed_device_pub != authorized_device_pubkey
            || client_hello.device_id != authorized_device_pubkey.device_id()
        {
            return Err(ProtocolError::HandshakeFailed(
                "client identity does not match authorized paired device".to_owned(),
            ));
        }

        let client_eph_pub =
            decode_b64_array::<X25519_PUBLIC_KEY_LEN>(&client_hello.client_ephemeral_pub_b64)?;
        let client_nonce =
            decode_b64_array::<HANDSHAKE_NONCE_LEN>(&client_hello.client_nonce_b64)?;

        let server_ephemeral = EphemeralSecret::random();
        let server_eph_pub = X25519PublicKey::from(&server_ephemeral).to_bytes();
        let mut server_nonce = [0u8; HANDSHAKE_NONCE_LEN];
        fill_random(&mut server_nonce)?;

        let host_pub = host_identity.public_identity();
        let transcript_hash = compute_transcript_hash(
            &authorized_device_pubkey.device_id(),
            &authorized_device_pubkey.to_bytes(),
            &client_eph_pub,
            &client_nonce,
            &host_pub.host_id(),
            &host_pub.to_bytes(),
            &server_eph_pub,
            &server_nonce,
            permission,
            allow_persistent_rules,
        );

        let shared = server_ephemeral.diffie_hellman(&X25519PublicKey::from(client_eph_pub));
        if !shared.was_contributory() {
            return Err(ProtocolError::HandshakeFailed(
                "non-contributory X25519 shared secret rejected".to_owned(),
            ));
        }

        let (keys, session_id) = derive_session_material(shared.as_bytes(), &transcript_hash)?;

        let server_auth_digest = compute_auth_digest(DOMAIN_SERVER_AUTH, &transcript_hash);
        let server_hello = ServerHello {
            protocol: PROTOCOL_NAME.to_owned(),
            host_id: host_pub.host_id(),
            host_pubkey_b64: host_pub.to_b64(),
            server_ephemeral_pub_b64: encode_b64(&server_eph_pub),
            server_nonce_b64: encode_b64(&server_nonce),
            permission,
            allow_persistent_rules,
            host_signature_b64: host_identity.sign_b64(&server_auth_digest),
        };

        Ok((
            Self {
                authorized_device_pubkey,
                transcript_hash,
                keys,
                session_id,
                permission,
                allow_persistent_rules,
            },
            server_hello,
        ))
    }

    /// Verify `ClientFinish` and activate the server-side `SessionCipher`.
    pub fn verify_client_finish(
        self,
        client_finish: &ClientFinish,
    ) -> Result<(SessionCipher, HandshakeOutcome), ProtocolError> {
        let client_auth_digest = compute_auth_digest(DOMAIN_CLIENT_AUTH, &self.transcript_hash);
        self.authorized_device_pubkey
            .verify_b64(&client_auth_digest, &client_finish.device_signature_b64)?;

        let cipher = SessionCipher::from_keys(SessionRole::Server, self.keys);
        let outcome = HandshakeOutcome {
            session_binding_id_hex: hex::encode(self.session_id),
            peer_id: self.authorized_device_pubkey.device_id(),
            permission: self.permission,
            allow_persistent_rules: self.allow_persistent_rules,
        };
        Ok((cipher, outcome))
    }
}
