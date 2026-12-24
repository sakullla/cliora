//! Long-term Ed25519 host/device identities and transport endpoint models.

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::ProtocolError;

pub const ED25519_PUBLIC_KEY_LEN: usize = 32;
pub const ED25519_SECRET_KEY_LEN: usize = 32;
pub const ED25519_SIGNATURE_LEN: usize = 64;

/// Fill `buf` with OS-backed cryptographically secure random bytes.
pub(crate) fn fill_random(buf: &mut [u8]) -> Result<(), ProtocolError> {
    getrandom::fill(buf).map_err(|err| ProtocolError::RngFailure(err.to_string()))
}

/// Derive a canonical 32-char lowercase hex host/device ID from a 32-byte Ed25519 public key.
///
/// Matches ADR-2: `sha256(pub)[..16]` hex.
pub fn derive_id_from_pubkey_bytes(pubkey: &[u8; ED25519_PUBLIC_KEY_LEN]) -> String {
    let digest = Sha256::digest(pubkey);
    hex::encode(&digest[..16])
}

/// Decode a fixed-size byte array from standard base64.
pub(crate) fn decode_b64_array<const N: usize>(b64: &str) -> Result<[u8; N], ProtocolError> {
    let bytes = B64_STD
        .decode(b64)
        .map_err(|err| ProtocolError::InvalidBase64(err.to_string()))?;
    if bytes.len() != N {
        return Err(ProtocolError::InvalidKeyLength {
            expected: N,
            actual: bytes.len(),
        });
    }
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Encode bytes as standard base64.
pub(crate) fn encode_b64(bytes: &[u8]) -> String {
    B64_STD.encode(bytes)
}

/// Long-term Ed25519 identity keypair for a desktop host or mobile companion device.
///
/// Intentionally does not implement `Serialize` so private key material is never
/// accidentally emitted in wire messages, logs, or snapshots.
#[derive(Clone)]
pub struct IdentityKeyPair {
    signing_key: SigningKey,
}

impl std::fmt::Debug for IdentityKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IdentityKeyPair")
            .field("id", &self.public_identity().id())
            .finish_non_exhaustive()
    }
}

impl IdentityKeyPair {
    /// Generate a fresh Ed25519 identity keypair using OS entropy.
    pub fn generate() -> Result<Self, ProtocolError> {
        let mut seed = Zeroizing::new([0u8; ED25519_SECRET_KEY_LEN]);
        fill_random(seed.as_mut())?;
        Ok(Self::from_secret_bytes(*seed))
    }

    /// Reconstruct an identity keypair from its 32-byte Ed25519 secret seed.
    pub fn from_secret_bytes(seed: [u8; ED25519_SECRET_KEY_LEN]) -> Self {
        let signing_key = SigningKey::from_bytes(&seed);
        Self { signing_key }
    }

    /// Reconstruct an identity keypair from base64-encoded secret seed bytes (for `CredentialStore`).
    pub fn from_secret_b64(b64: &str) -> Result<Self, ProtocolError> {
        let seed = Zeroizing::new(decode_b64_array::<ED25519_SECRET_KEY_LEN>(b64)?);
        Ok(Self::from_secret_bytes(*seed))
    }

    /// Export the 32-byte secret seed wrapped in `Zeroizing` for local secure storage only.
    pub fn to_secret_bytes(&self) -> Zeroizing<[u8; ED25519_SECRET_KEY_LEN]> {
        Zeroizing::new(self.signing_key.to_bytes())
    }

    /// Export the secret seed as base64 wrapped in `Zeroizing` for `CredentialStore` persistence.
    pub fn to_secret_b64(&self) -> Zeroizing<String> {
        let bytes = self.to_secret_bytes();
        Zeroizing::new(encode_b64(bytes.as_ref()))
    }

    /// Return the corresponding validated public identity.
    pub fn public_identity(&self) -> PublicIdentity {
        PublicIdentity {
            verifying_key: self.signing_key.verifying_key(),
        }
    }

    /// Sign arbitrary message bytes with Ed25519.
    pub fn sign(&self, message: &[u8]) -> [u8; ED25519_SIGNATURE_LEN] {
        self.signing_key.sign(message).to_bytes()
    }

    /// Sign arbitrary message bytes and return base64-encoded signature.
    pub fn sign_b64(&self, message: &[u8]) -> String {
        encode_b64(&self.sign(message))
    }
}

/// Validated Ed25519 public identity for a desktop host or mobile companion device.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PublicIdentity {
    verifying_key: VerifyingKey,
}

impl PublicIdentity {
    pub fn from_bytes(bytes: [u8; ED25519_PUBLIC_KEY_LEN]) -> Result<Self, ProtocolError> {
        let verifying_key =
            VerifyingKey::from_bytes(&bytes).map_err(|_| ProtocolError::InvalidSignature)?;
        if verifying_key.is_weak() {
            return Err(ProtocolError::InvalidSignature);
        }
        Ok(Self { verifying_key })
    }

    pub fn from_b64(b64: &str) -> Result<Self, ProtocolError> {
        let bytes = decode_b64_array::<ED25519_PUBLIC_KEY_LEN>(b64)?;
        Self::from_bytes(bytes)
    }

    pub fn to_bytes(&self) -> [u8; ED25519_PUBLIC_KEY_LEN] {
        self.verifying_key.to_bytes()
    }

    pub fn to_b64(&self) -> String {
        encode_b64(&self.to_bytes())
    }

    /// Canonical 32-char lowercase hex identifier (`sha256(pubkey)[..16]`).
    pub fn id(&self) -> String {
        derive_id_from_pubkey_bytes(&self.to_bytes())
    }

    /// Alias of [`Self::id`] for desktop hosts.
    pub fn host_id(&self) -> String {
        self.id()
    }

    /// Alias of [`Self::id`] for mobile devices.
    pub fn device_id(&self) -> String {
        self.id()
    }

    /// Human-readable 16-hex-char fingerprint (`XXXX-XXXX-XXXX-XXXX`) for visual comparison.
    pub fn fingerprint(&self) -> String {
        let digest = Sha256::digest(self.to_bytes());
        let upper = hex::encode_upper(&digest[..8]);
        format!(
            "{}-{}-{}-{}",
            &upper[0..4],
            &upper[4..8],
            &upper[8..12],
            &upper[12..16]
        )
    }

    /// Strictly verify a 64-byte Ed25519 signature over `message` (rejects weak/small-order keys and malleable R/S).
    pub fn verify(
        &self,
        message: &[u8],
        sig_bytes: &[u8; ED25519_SIGNATURE_LEN],
    ) -> Result<(), ProtocolError> {
        let signature = Signature::from_bytes(sig_bytes);
        self.verifying_key
            .verify_strict(message, &signature)
            .map_err(|_| ProtocolError::InvalidSignature)
    }

    /// Verify a base64-encoded Ed25519 signature over `message`.
    pub fn verify_b64(&self, message: &[u8], sig_b64: &str) -> Result<(), ProtocolError> {
        let sig_bytes = decode_b64_array::<ED25519_SIGNATURE_LEN>(sig_b64)?;
        self.verify(message, &sig_bytes)
    }
}

/// Companion client platform metadata shown on desktop and mobile.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DevicePlatform {
    Ios,
    Android,
    Web,
    Desktop,
    Unknown,
}

/// Connection route kind in order of preference (LAN -> Tailscale -> Tunnel -> Relay).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    Lan,
    Tailscale,
    Tunnel,
    Relay,
}

impl TransportKind {
    /// Default routing priority (lower value = tried first).
    pub const fn default_priority(self) -> u8 {
        match self {
            Self::Lan => 10,
            Self::Tailscale => 20,
            Self::Tunnel => 30,
            Self::Relay => 40,
        }
    }
}

/// Reachable WebSocket endpoint candidate advertised by a desktop host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EndpointCandidate {
    pub kind: TransportKind,
    pub url: String,
    #[serde(default)]
    pub priority: u8,
}

impl EndpointCandidate {
    pub fn new(kind: TransportKind, url: impl Into<String>) -> Self {
        Self {
            kind,
            url: url.into(),
            priority: kind.default_priority(),
        }
    }
}
