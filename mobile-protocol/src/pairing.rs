//! Single-use QR/text pairing tickets (`cliora-pair://v2/<base64url>`) and authenticated pairing exchange (R1, ADR-1/ADR-2).

use std::collections::HashMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::authz::DevicePermission;
use crate::error::ProtocolError;
use crate::identity::{
    decode_b64_array, encode_b64, fill_random, DevicePlatform, EndpointCandidate, IdentityKeyPair,
    PublicIdentity,
};
use crate::{DEFAULT_PAIRING_TTL_SECS, PAIRING_URI_PREFIX, PROTOCOL_NAME, PROTOCOL_VERSION};

type HmacSha256 = Hmac<Sha256>;

pub const PAIRING_SECRET_LEN: usize = 32;
pub const PAIRING_TICKET_ID_LEN: usize = 16;

fn push_lp_bytes(buf: &mut Vec<u8>, data: &[u8]) {
    let len = u32::try_from(data.len()).unwrap_or(u32::MAX);
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(data);
}

fn push_lp_str(buf: &mut Vec<u8>, s: &str) {
    push_lp_bytes(buf, s.as_bytes());
}

fn push_opt_str(buf: &mut Vec<u8>, opt: Option<&str>) {
    match opt {
        Some(value) => {
            buf.push(1);
            push_lp_str(buf, value);
        }
        None => buf.push(0),
    }
}

fn platform_tag(platform: DevicePlatform) -> &'static str {
    match platform {
        DevicePlatform::Ios => "ios",
        DevicePlatform::Android => "android",
        DevicePlatform::Web => "web",
        DevicePlatform::Desktop => "desktop",
        DevicePlatform::Unknown => "unknown",
    }
}

fn transport_tag(kind: crate::identity::TransportKind) -> &'static str {
    match kind {
        crate::identity::TransportKind::Lan => "lan",
        crate::identity::TransportKind::Tailscale => "tailscale",
        crate::identity::TransportKind::Tunnel => "tunnel",
        crate::identity::TransportKind::Relay => "relay",
    }
}

fn permission_tag(permission: DevicePermission) -> &'static str {
    match permission {
        DevicePermission::Readonly => "readonly",
        DevicePermission::Control => "control",
    }
}

/// Extract the `pair=<base64url>` payload from a Web pairing URL or fragment (`http(s)://.../#pair=...&session=...`).
pub fn extract_web_pair_fragment(input: &str) -> Option<&str> {
    let fragment = if let Some((_, frag)) = input.split_once('#') {
        frag
    } else if input.starts_with("pair=") {
        input
    } else {
        return None;
    };
    for part in fragment.split('&') {
        if let Some(value) = part.strip_prefix("pair=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Time-limited, single-use pairing ticket issued by a desktop host and encoded into QR / text URI.
#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
pub struct PairingTicket {
    pub version: u32,
    pub ticket_id: String,
    pub host_id: String,
    pub host_name: String,
    pub host_pubkey_b64: String,
    pub pairing_secret_b64: String,
    pub endpoints: Vec<EndpointCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_token_b64: Option<String>,
    pub issued_at: u64,
    pub expires_at: u64,
    pub host_signature_b64: String,
}

impl std::fmt::Debug for PairingTicket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingTicket")
            .field("version", &self.version)
            .field("ticket_id", &self.ticket_id)
            .field("host_id", &self.host_id)
            .field("host_name", &self.host_name)
            .field("host_pubkey_b64", &self.host_pubkey_b64)
            .field("pairing_secret_b64", &"<redacted>")
            .field("endpoints", &self.endpoints)
            .field("relay_room_id", &self.relay_room_id)
            .field(
                "relay_room_token_b64",
                &self.relay_room_token_b64.as_ref().map(|_| "<redacted>"),
            )
            .field("issued_at", &self.issued_at)
            .field("expires_at", &self.expires_at)
            .field("host_signature_b64", &self.host_signature_b64)
            .finish()
    }
}

impl PairingTicket {
    /// Issue a fresh signed single-use pairing ticket valid for `ttl_secs` (defaults to 300s when 0).
    #[allow(clippy::too_many_arguments)]
    pub fn issue(
        host_identity: &IdentityKeyPair,
        host_name: impl Into<String>,
        endpoints: Vec<EndpointCandidate>,
        relay_room_id: Option<String>,
        relay_room_token_b64: Option<String>,
        now: u64,
        ttl_secs: u64,
    ) -> Result<Self, ProtocolError> {
        let mut ticket_id_bytes = [0u8; PAIRING_TICKET_ID_LEN];
        fill_random(&mut ticket_id_bytes)?;
        let ticket_id = hex::encode(ticket_id_bytes);

        let mut pairing_secret = Zeroizing::new([0u8; PAIRING_SECRET_LEN]);
        fill_random(pairing_secret.as_mut())?;

        let host_pub = host_identity.public_identity();
        let ttl = if ttl_secs == 0 {
            DEFAULT_PAIRING_TTL_SECS
        } else {
            ttl_secs
        };
        let expires_at = now.saturating_add(ttl);

        let mut ticket = Self {
            version: PROTOCOL_VERSION,
            ticket_id,
            host_id: host_pub.host_id(),
            host_name: host_name.into(),
            host_pubkey_b64: host_pub.to_b64(),
            pairing_secret_b64: encode_b64(pairing_secret.as_ref()),
            endpoints,
            relay_room_id,
            relay_room_token_b64,
            issued_at: now,
            expires_at,
            host_signature_b64: String::new(),
        };

        let transcript = ticket.canonical_signing_bytes();
        ticket.host_signature_b64 = host_identity.sign_b64(&transcript);
        Ok(ticket)
    }

    /// Encode this ticket payload as URL-safe unpadded base64 (used by both `cliora-pair://` and `#pair=`).
    pub fn encode_base64url(&self) -> Result<String, ProtocolError> {
        let json = serde_json::to_vec(self)?;
        Ok(B64_URL.encode(json))
    }

    /// Encode this ticket into the compact text pairing URI `cliora-pair://v2/<base64url>`.
    pub fn encode_uri(&self) -> Result<String, ProtocolError> {
        let encoded = self.encode_base64url()?;
        Ok(format!("{PAIRING_URI_PREFIX}{encoded}"))
    }

    /// Decode a raw base64url ticket payload and verify its signature without checking clock expiry.
    pub fn decode_base64url_unverified_time(encoded: &str) -> Result<Self, ProtocolError> {
        let trimmed = encoded.trim();
        if trimmed.is_empty() {
            return Err(ProtocolError::InvalidPairingUri(
                "empty pairing payload".to_owned(),
            ));
        }
        let bytes = B64_URL
            .decode(trimmed)
            .map_err(|err| ProtocolError::InvalidPairingUri(err.to_string()))?;
        let ticket: Self = serde_json::from_slice(&bytes)?;
        ticket.verify_integrity()?;
        Ok(ticket)
    }

    /// Decode a pairing URI, verify cryptographic integrity/signature, and check expiration at `now`.
    pub fn decode_uri(uri: &str, now: u64) -> Result<Self, ProtocolError> {
        let ticket = Self::decode_uri_unverified_time(uri)?;
        ticket.verify_expiry(now)?;
        Ok(ticket)
    }

    /// Decode a pairing URI and verify its cryptographic signature/fields without checking clock expiry.
    pub fn decode_uri_unverified_time(uri: &str) -> Result<Self, ProtocolError> {
        let trimmed = uri.trim();
        if let Some(encoded) = trimmed.strip_prefix(PAIRING_URI_PREFIX) {
            return Self::decode_base64url_unverified_time(encoded);
        }
        if let Some(rest) = trimmed.strip_prefix("cliora-pair://") {
            if let Some((ver_segment, _)) = rest.split_once('/') {
                if let Some(ver_digits) = ver_segment.strip_prefix('v') {
                    if !ver_digits.is_empty() && ver_digits.chars().all(|c| c.is_ascii_digit()) {
                        return Err(ProtocolError::ProtocolVersionMismatch {
                            expected: PROTOCOL_VERSION.to_string(),
                            actual: ver_digits.to_owned(),
                        });
                    }
                }
            }
        }
        Err(ProtocolError::InvalidPairingUri(format!(
            "URI must start with '{PAIRING_URI_PREFIX}'"
        )))
    }

    /// Decode either a `cliora-pair://v2/<base64url>` URI or a Web `#pair=<base64url>[&...]` URL,
    /// verifying cryptographic integrity without checking clock expiry.
    pub fn decode_any_unverified_time(input: &str) -> Result<Self, ProtocolError> {
        let trimmed = input.trim();
        if trimmed.starts_with("cliora-pair://") {
            return Self::decode_uri_unverified_time(trimmed);
        }
        if let Some(encoded) = extract_web_pair_fragment(trimmed) {
            return Self::decode_base64url_unverified_time(encoded);
        }
        Err(ProtocolError::InvalidPairingUri(format!(
            "URI must start with '{PAIRING_URI_PREFIX}' or contain '#pair='"
        )))
    }

    /// Decode either a `cliora-pair://v1/...` URI or a Web `#pair=...` URL and check expiry at `now`.
    pub fn decode_any(input: &str, now: u64) -> Result<Self, ProtocolError> {
        let ticket = Self::decode_any_unverified_time(input)?;
        ticket.verify_expiry(now)?;
        Ok(ticket)
    }

    /// Verify version, host_id derivation, secret length, and host Ed25519 signature over all fields.
    pub fn verify_integrity(&self) -> Result<PublicIdentity, ProtocolError> {
        if self.version != PROTOCOL_VERSION {
            return Err(ProtocolError::ProtocolVersionMismatch {
                expected: PROTOCOL_VERSION.to_string(),
                actual: self.version.to_string(),
            });
        }
        if self.ticket_id.is_empty() {
            return Err(ProtocolError::InvalidPairingUri(
                "ticket_id must not be empty".to_owned(),
            ));
        }
        let host_pub = PublicIdentity::from_b64(&self.host_pubkey_b64)?;
        if host_pub.host_id() != self.host_id {
            return Err(ProtocolError::PairingHostMismatch);
        }
        let _secret = self.pairing_secret()?;
        let transcript = self.canonical_signing_bytes();
        host_pub.verify_b64(&transcript, &self.host_signature_b64)?;
        Ok(host_pub)
    }

    /// Check whether this ticket is expired at `now` (Unix epoch seconds).
    pub fn verify_expiry(&self, now: u64) -> Result<(), ProtocolError> {
        if now > self.expires_at {
            return Err(ProtocolError::PairingTicketExpired {
                expires_at: self.expires_at,
                now,
            });
        }
        Ok(())
    }

    /// Extract the 32-byte pairing secret wrapped in `Zeroizing`.
    pub fn pairing_secret(&self) -> Result<Zeroizing<[u8; PAIRING_SECRET_LEN]>, ProtocolError> {
        let bytes = decode_b64_array::<PAIRING_SECRET_LEN>(&self.pairing_secret_b64)?;
        Ok(Zeroizing::new(bytes))
    }

    /// Return the validated host public identity embedded in this ticket.
    pub fn host_public_identity(&self) -> Result<PublicIdentity, ProtocolError> {
        let host_pub = PublicIdentity::from_b64(&self.host_pubkey_b64)?;
        if host_pub.host_id() != self.host_id {
            return Err(ProtocolError::PairingHostMismatch);
        }
        Ok(host_pub)
    }

    fn canonical_signing_bytes(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(256);
        push_lp_str(&mut buf, "cliora-remote-v2:pairing-ticket");
        buf.extend_from_slice(&self.version.to_be_bytes());
        push_lp_str(&mut buf, &self.ticket_id);
        push_lp_str(&mut buf, &self.host_id);
        push_lp_str(&mut buf, &self.host_name);
        push_lp_str(&mut buf, &self.host_pubkey_b64);
        push_lp_str(&mut buf, &self.pairing_secret_b64);
        let ep_len = u32::try_from(self.endpoints.len()).unwrap_or(u32::MAX);
        buf.extend_from_slice(&ep_len.to_be_bytes());
        for ep in &self.endpoints {
            push_lp_str(&mut buf, transport_tag(ep.kind));
            push_lp_str(&mut buf, &ep.url);
            buf.push(ep.priority);
        }
        push_opt_str(&mut buf, self.relay_room_id.as_deref());
        push_opt_str(&mut buf, self.relay_room_token_b64.as_deref());
        buf.extend_from_slice(&self.issued_at.to_be_bytes());
        buf.extend_from_slice(&self.expires_at.to_be_bytes());
        buf
    }
}

/// Authenticated pairing request sent by the mobile companion to the desktop host (ADR-2).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PairRequest {
    pub protocol: String,
    pub ticket_id: String,
    pub device_pubkey_b64: String,
    pub device_ephemeral_x25519_b64: String,
    pub device_name: String,
    pub platform: DevicePlatform,
    pub mac_b64: String,
    pub device_signature_b64: String,
}

impl PairRequest {
    /// Construct a MAC- and signature-authenticated `PairRequest` from a decoded `PairingTicket`.
    pub fn build(
        ticket: &PairingTicket,
        device_identity: &IdentityKeyPair,
        device_ephemeral_x25519_pub: &[u8; 32],
        device_name: impl Into<String>,
        platform: DevicePlatform,
    ) -> Result<Self, ProtocolError> {
        let pairing_secret = ticket.pairing_secret()?;
        let device_pub = device_identity.public_identity();
        let mut req = Self {
            protocol: PROTOCOL_NAME.to_owned(),
            ticket_id: ticket.ticket_id.clone(),
            device_pubkey_b64: device_pub.to_b64(),
            device_ephemeral_x25519_b64: encode_b64(device_ephemeral_x25519_pub),
            device_name: device_name.into(),
            platform,
            mac_b64: String::new(),
            device_signature_b64: String::new(),
        };

        let transcript = req.canonical_transcript(&ticket.host_id);
        let mut mac = HmacSha256::new_from_slice(pairing_secret.as_ref())
            .map_err(|_| ProtocolError::PairingMacMismatch)?;
        mac.update(&transcript);
        let tag = mac.finalize().into_bytes();
        req.mac_b64 = encode_b64(&tag);
        req.device_signature_b64 = device_identity.sign_b64(&transcript);
        Ok(req)
    }

    /// Verify protocol version, ticket expiry, constant-time HMAC-SHA256, and device Ed25519 signature.
    pub fn verify(
        &self,
        ticket: &PairingTicket,
        now: u64,
    ) -> Result<PublicIdentity, ProtocolError> {
        if self.protocol != PROTOCOL_NAME {
            return Err(ProtocolError::ProtocolVersionMismatch {
                expected: PROTOCOL_NAME.to_owned(),
                actual: self.protocol.clone(),
            });
        }
        if self.ticket_id != ticket.ticket_id {
            return Err(ProtocolError::PairingMacMismatch);
        }
        ticket.verify_expiry(now)?;

        // Validate ephemeral X25519 public key length.
        let _ephemeral = decode_b64_array::<32>(&self.device_ephemeral_x25519_b64)?;

        let pairing_secret = ticket.pairing_secret()?;
        let transcript = self.canonical_transcript(&ticket.host_id);
        let provided_mac = decode_b64_array::<32>(&self.mac_b64)
            .map_err(|_| ProtocolError::PairingMacMismatch)?;

        let mut mac = HmacSha256::new_from_slice(pairing_secret.as_ref())
            .map_err(|_| ProtocolError::PairingMacMismatch)?;
        mac.update(&transcript);
        mac.verify_slice(&provided_mac)
            .map_err(|_| ProtocolError::PairingMacMismatch)?;

        let device_pub = PublicIdentity::from_b64(&self.device_pubkey_b64)?;
        device_pub.verify_b64(&transcript, &self.device_signature_b64)?;
        Ok(device_pub)
    }

    fn canonical_transcript(&self, host_id: &str) -> Vec<u8> {
        let mut buf = Vec::with_capacity(256);
        push_lp_str(&mut buf, "cliora-remote-v2:pair-request");
        push_lp_str(&mut buf, &self.protocol);
        push_lp_str(&mut buf, host_id);
        push_lp_str(&mut buf, &self.ticket_id);
        push_lp_str(&mut buf, &self.device_pubkey_b64);
        push_lp_str(&mut buf, &self.device_ephemeral_x25519_b64);
        push_lp_str(&mut buf, &self.device_name);
        push_lp_str(&mut buf, platform_tag(self.platform));
        buf
    }
}

/// Signed pairing receipt returned by the desktop host upon accepting a `PairRequest` (ADR-2).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PairResponse {
    pub protocol: String,
    pub ticket_id: String,
    pub host_id: String,
    pub host_name: String,
    pub host_pubkey_b64: String,
    pub device_id: String,
    pub permission: DevicePermission,
    pub endpoints: Vec<EndpointCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_id: Option<String>,
    pub paired_at: u64,
    pub host_signature_b64: String,
}

impl PairResponse {
    #[allow(clippy::too_many_arguments)]
    pub fn sign(
        host_identity: &IdentityKeyPair,
        ticket_id: impl Into<String>,
        host_name: impl Into<String>,
        device_pubkey: &PublicIdentity,
        permission: DevicePermission,
        endpoints: Vec<EndpointCandidate>,
        relay_room_id: Option<String>,
        paired_at: u64,
    ) -> Self {
        let host_pub = host_identity.public_identity();
        let mut resp = Self {
            protocol: PROTOCOL_NAME.to_owned(),
            ticket_id: ticket_id.into(),
            host_id: host_pub.host_id(),
            host_name: host_name.into(),
            host_pubkey_b64: host_pub.to_b64(),
            device_id: device_pubkey.device_id(),
            permission,
            endpoints,
            relay_room_id,
            paired_at,
            host_signature_b64: String::new(),
        };
        let transcript = resp.canonical_transcript(&device_pubkey.to_b64());
        resp.host_signature_b64 = host_identity.sign_b64(&transcript);
        resp
    }

    /// Verify host identity, device binding, and Ed25519 signature over the pairing receipt.
    pub fn verify(
        &self,
        expected_host: &PublicIdentity,
        expected_device: &PublicIdentity,
        expected_ticket_id: &str,
    ) -> Result<(), ProtocolError> {
        if self.protocol != PROTOCOL_NAME {
            return Err(ProtocolError::ProtocolVersionMismatch {
                expected: PROTOCOL_NAME.to_owned(),
                actual: self.protocol.clone(),
            });
        }
        if self.ticket_id != expected_ticket_id {
            return Err(ProtocolError::PairingHostMismatch);
        }
        let resp_host = PublicIdentity::from_b64(&self.host_pubkey_b64)?;
        if &resp_host != expected_host || self.host_id != expected_host.host_id() {
            return Err(ProtocolError::PairingHostMismatch);
        }
        if self.device_id != expected_device.device_id() {
            return Err(ProtocolError::InvalidSignature);
        }
        let transcript = self.canonical_transcript(&expected_device.to_b64());
        expected_host.verify_b64(&transcript, &self.host_signature_b64)
    }

    fn canonical_transcript(&self, device_pubkey_b64: &str) -> Vec<u8> {
        let mut buf = Vec::with_capacity(256);
        push_lp_str(&mut buf, "cliora-remote-v2:pair-response");
        push_lp_str(&mut buf, &self.protocol);
        push_lp_str(&mut buf, &self.ticket_id);
        push_lp_str(&mut buf, &self.host_id);
        push_lp_str(&mut buf, &self.host_name);
        push_lp_str(&mut buf, &self.host_pubkey_b64);
        push_lp_str(&mut buf, &self.device_id);
        push_lp_str(&mut buf, device_pubkey_b64);
        push_lp_str(&mut buf, permission_tag(self.permission));
        let ep_len = u32::try_from(self.endpoints.len()).unwrap_or(u32::MAX);
        buf.extend_from_slice(&ep_len.to_be_bytes());
        for ep in &self.endpoints {
            push_lp_str(&mut buf, transport_tag(ep.kind));
            push_lp_str(&mut buf, &ep.url);
            buf.push(ep.priority);
        }
        push_opt_str(&mut buf, self.relay_room_id.as_deref());
        buf.extend_from_slice(&self.paired_at.to_be_bytes());
        buf
    }
}

/// In-memory single-use pairing ticket store enforcing atomic consumption and expiry.
#[derive(Default, Debug)]
pub struct PairingTicketStore {
    tickets: HashMap<String, PairingTicket>,
}

impl PairingTicketStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a newly issued ticket.
    pub fn insert(&mut self, ticket: PairingTicket) {
        self.tickets.insert(ticket.ticket_id.clone(), ticket);
    }

    /// Atomically consume a ticket for a `PairRequest`.
    ///
    /// - Rejects unknown/replayed tickets with `ProtocolError::PairingTicketReplayed`.
    /// - Removes and rejects expired tickets with `ProtocolError::PairingTicketExpired`.
    /// - Only removes the ticket permanently once validated (or expired) — failed MAC attempts
    ///   still consume the ticket to prevent brute-force guessing against a single ticket.
    pub fn verify_and_consume(
        &mut self,
        request: &PairRequest,
        now: u64,
    ) -> Result<(PairingTicket, PublicIdentity), ProtocolError> {
        let Some(ticket) = self.tickets.remove(&request.ticket_id) else {
            return Err(ProtocolError::PairingTicketReplayed);
        };
        ticket.verify_expiry(now)?;
        let device_pub = request.verify(&ticket, now)?;
        Ok((ticket, device_pub))
    }

    /// Remove all tickets expired before `now`.
    pub fn prune_expired(&mut self, now: u64) -> usize {
        let before = self.tickets.len();
        self.tickets.retain(|_, ticket| now <= ticket.expires_at);
        before - self.tickets.len()
    }

    pub fn active_count(&self) -> usize {
        self.tickets.len()
    }
}
