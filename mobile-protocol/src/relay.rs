//! Stateless E2EE relay routing envelopes and HMAC room-token authentication (R2, ADR-3).
//!
//! Binary wire format for every `RelayFrame` carried inside a WebSocket Binary message:
//! - Control frames (`0x01`, `0x02`, `0x04..=0x0A`): `[1B tag][UTF-8 JSON payload]`
//! - Opaque ciphertext forwarding (`0x03`): `[1B tag=0x03][2B BE conn_id_len][conn_id UTF-8][raw opaque payload]`
//!
//! The relay NEVER inspects, decrypts, logs, or persists the `payload` bytes of `Forward` frames.

use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::ProtocolError;
use crate::identity::{decode_b64_array, encode_b64};
use crate::{MAX_FRAME_BYTES, PROTOCOL_NAME};

type HmacSha256 = Hmac<Sha256>;

pub const MAX_RELAY_CONN_ID_LEN: usize = 128;
/// Maximum byte overhead added by `RelayFrame::Forward` (`1B tag + 2B conn_id_len + MAX_RELAY_CONN_ID_LEN`).
pub const MAX_RELAY_FORWARD_OVERHEAD: usize = 1 + 2 + MAX_RELAY_CONN_ID_LEN;
pub const DEFAULT_RELAY_AUTH_SKEW_SECS: u64 = 300;

const TAG_REGISTER: u8 = 0x01;
const TAG_REGISTERED: u8 = 0x02;
const TAG_FORWARD: u8 = 0x03;
const TAG_HOST_ONLINE: u8 = 0x04;
const TAG_HOST_OFFLINE: u8 = 0x05;
const TAG_CLIENT_CONNECTED: u8 = 0x06;
const TAG_CLIENT_DISCONNECTED: u8 = 0x07;
const TAG_PING: u8 = 0x08;
const TAG_PONG: u8 = 0x09;
const TAG_ERROR: u8 = 0x0A;

/// Role assumed by a WebSocket connection inside a stateless relay room.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayRole {
    Host,
    Client,
}

impl RelayRole {
    const fn as_tag(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Client => "client",
        }
    }
}

/// Machine-readable error codes emitted by `cliora-mobile-relay`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayErrorCode {
    ProtocolVersionMismatch,
    AuthFailed,
    RoomFull,
    HostAlreadyConnected,
    HostReplaced,
    HostOffline,
    ClientNotFound,
    FrameTooLarge,
    RateLimited,
    ProtocolError,
    Timeout,
}

/// First control frame sent by a host or mobile client to authenticate into a relay room.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RelayRegister {
    pub protocol: String,
    pub room_id: String,
    pub role: RelayRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conn_id: Option<String>,
    /// Monotonic host session generation used for atomic stale-host preemption (`cliora-remote-v2`).
    #[serde(default)]
    pub session_epoch: u64,
    pub timestamp: u64,
    pub nonce_b64: String,
    pub auth_mac_b64: String,
}

impl RelayRegister {
    /// Build a signed `RelayRegister` control frame authenticated by `room_token`.
    pub fn build(
        room_token: &[u8],
        room_id: impl Into<String>,
        role: RelayRole,
        conn_id: Option<String>,
        session_epoch: u64,
        timestamp: u64,
        nonce_b64: impl Into<String>,
    ) -> Result<Self, ProtocolError> {
        let room_id = room_id.into();
        let nonce_b64 = nonce_b64.into();
        let auth_mac_b64 = compute_relay_register_mac(
            room_token,
            &room_id,
            role,
            conn_id.as_deref(),
            session_epoch,
            timestamp,
            &nonce_b64,
        )?;
        Ok(Self {
            protocol: PROTOCOL_NAME.to_owned(),
            room_id,
            role,
            conn_id,
            session_epoch,
            timestamp,
            nonce_b64,
            auth_mac_b64,
        })
    }
}

/// Confirmation returned by the relay upon successful room registration.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RelayRegistered {
    pub room_id: String,
    pub role: RelayRole,
    pub conn_id: String,
    pub host_online: bool,
}

/// Derive a per-room 32-byte authentication token from a relay server secret and `room_id`.
pub fn derive_room_token(server_secret: &[u8], room_id: &str) -> Zeroizing<[u8; 32]> {
    let mut mac =
        HmacSha256::new_from_slice(server_secret).expect("HMAC-SHA256 accepts any key length");
    mac.update(b"cliora-relay-room-token-v1:");
    mac.update(room_id.as_bytes());
    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

/// Constant-time comparison of two arbitrary-length token slices using keyed HMAC hashing
/// so neither content nor length leaks via timing.
pub fn constant_time_token_eq(expected: &[u8], provided: &[u8]) -> bool {
    let mut a = HmacSha256::new_from_slice(b"cliora-relay-ct-eq-v1")
        .expect("HMAC-SHA256 accepts fixed key");
    a.update(expected);
    let digest_a = a.finalize().into_bytes();

    let mut b = HmacSha256::new_from_slice(b"cliora-relay-ct-eq-v1")
        .expect("HMAC-SHA256 accepts fixed key");
    b.update(provided);
    let digest_b = b.finalize().into_bytes();

    bool::from(digest_a.as_slice().ct_eq(digest_b.as_slice()))
}

fn push_lp_bytes(buf: &mut Vec<u8>, data: &[u8]) {
    let len = u32::try_from(data.len()).unwrap_or(u32::MAX);
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(data);
}

fn push_lp_str(buf: &mut Vec<u8>, s: &str) {
    push_lp_bytes(buf, s.as_bytes());
}

fn relay_auth_transcript(
    room_id: &str,
    role: RelayRole,
    conn_id: Option<&str>,
    session_epoch: u64,
    timestamp: u64,
    nonce_b64: &str,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(144);
    push_lp_str(&mut buf, "cliora-relay-auth-v2");
    push_lp_str(&mut buf, PROTOCOL_NAME);
    push_lp_str(&mut buf, room_id);
    push_lp_str(&mut buf, role.as_tag());
    match conn_id {
        Some(id) => {
            buf.push(1);
            push_lp_str(&mut buf, id);
        }
        None => buf.push(0),
    }
    buf.extend_from_slice(&session_epoch.to_be_bytes());
    buf.extend_from_slice(&timestamp.to_be_bytes());
    push_lp_str(&mut buf, nonce_b64);
    buf
}

/// Compute the HMAC-SHA256 authentication tag for a `RelayRegister` frame.
pub fn compute_relay_register_mac(
    room_token: &[u8],
    room_id: &str,
    role: RelayRole,
    conn_id: Option<&str>,
    session_epoch: u64,
    timestamp: u64,
    nonce_b64: &str,
) -> Result<String, ProtocolError> {
    if room_token.is_empty() || room_id.is_empty() || nonce_b64.is_empty() {
        return Err(ProtocolError::RelayAuthFailed);
    }
    if conn_id.is_some_and(|id| id.len() > MAX_RELAY_CONN_ID_LEN) {
        return Err(ProtocolError::RelayAuthFailed);
    }
    let transcript =
        relay_auth_transcript(room_id, role, conn_id, session_epoch, timestamp, nonce_b64);
    let mut mac = HmacSha256::new_from_slice(room_token)
        .map_err(|_| ProtocolError::RelayAuthFailed)?;
    mac.update(&transcript);
    Ok(encode_b64(&mac.finalize().into_bytes()))
}

/// Verify a `RelayRegister` frame's protocol name, timestamp skew, and constant-time HMAC tag.
pub fn verify_relay_register_mac(
    room_token: &[u8],
    register: &RelayRegister,
    now: u64,
    max_skew_secs: u64,
) -> Result<(), ProtocolError> {
    if register.protocol != PROTOCOL_NAME {
        return Err(ProtocolError::ProtocolVersionMismatch {
            expected: PROTOCOL_NAME.to_owned(),
            actual: register.protocol.clone(),
        });
    }
    if room_token.is_empty() || register.room_id.is_empty() || register.nonce_b64.is_empty() {
        return Err(ProtocolError::RelayAuthFailed);
    }
    if register
        .conn_id
        .as_deref()
        .is_some_and(|id| id.len() > MAX_RELAY_CONN_ID_LEN)
    {
        return Err(ProtocolError::RelayAuthFailed);
    }
    if now.abs_diff(register.timestamp) > max_skew_secs {
        return Err(ProtocolError::RelayAuthFailed);
    }
    let provided = decode_b64_array::<32>(&register.auth_mac_b64)
        .map_err(|_| ProtocolError::RelayAuthFailed)?;
    let transcript = relay_auth_transcript(
        &register.room_id,
        register.role,
        register.conn_id.as_deref(),
        register.session_epoch,
        register.timestamp,
        &register.nonce_b64,
    );
    let mut mac = HmacSha256::new_from_slice(room_token)
        .map_err(|_| ProtocolError::RelayAuthFailed)?;
    mac.update(&transcript);
    mac.verify_slice(&provided)
        .map_err(|_| ProtocolError::RelayAuthFailed)
}

#[derive(Serialize, Deserialize)]
struct RoomSignal {
    room_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct ClientSignal {
    room_id: String,
    conn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct HeartbeatPayload {
    timestamp: u64,
}

#[derive(Serialize, Deserialize)]
struct RelayErrorBody {
    code: RelayErrorCode,
    message: String,
}

/// Wire frame exchanged between desktop host, mobile companion, and `cliora-mobile-relay`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RelayFrame {
    Register(RelayRegister),
    Registered(RelayRegistered),
    /// Opaque end-to-end encrypted or handshake bytes routed between host and `conn_id`.
    Forward {
        conn_id: String,
        payload: Vec<u8>,
    },
    HostOnline {
        room_id: String,
    },
    HostOffline {
        room_id: String,
        reason: String,
    },
    ClientConnected {
        room_id: String,
        conn_id: String,
    },
    ClientDisconnected {
        room_id: String,
        conn_id: String,
        reason: String,
    },
    Ping {
        timestamp: u64,
    },
    Pong {
        timestamp: u64,
    },
    Error {
        code: RelayErrorCode,
        message: String,
    },
}

/// Zero-copy parser for `RelayFrame::Forward` frames.
///
/// Returns `Ok(Some((conn_id, payload)))` when `bytes` starts with `TAG_FORWARD`,
/// `Ok(None)` for non-`Forward` tags (so callers can fall back to `RelayFrame::decode`),
/// or `Err` when the frame exceeds `MAX_FRAME_BYTES` or has a malformed forward header.
pub fn parse_forward_frame(bytes: &[u8]) -> Result<Option<(&str, &[u8])>, ProtocolError> {
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            len: bytes.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    let Some((&tag, rest)) = bytes.split_first() else {
        return Err(ProtocolError::InvalidFrame("empty relay frame".to_owned()));
    };
    if tag != TAG_FORWARD {
        return Ok(None);
    }
    if rest.len() < 2 {
        return Err(ProtocolError::InvalidFrame(
            "truncated relay forward frame header".to_owned(),
        ));
    }
    let id_len = u16::from_be_bytes([rest[0], rest[1]]) as usize;
    if id_len > MAX_RELAY_CONN_ID_LEN {
        return Err(ProtocolError::InvalidFrame(format!(
            "relay conn_id exceeds limit ({id_len} > {MAX_RELAY_CONN_ID_LEN})"
        )));
    }
    let body = &rest[2..];
    if body.len() < id_len {
        return Err(ProtocolError::InvalidFrame(
            "truncated relay forward conn_id".to_owned(),
        ));
    }
    let conn_id = std::str::from_utf8(&body[..id_len])
        .map_err(|err| ProtocolError::InvalidFrame(format!("invalid UTF-8 conn_id: {err}")))?;
    Ok(Some((conn_id, &body[id_len..])))
}

/// Encode a `RelayFrame::Forward` frame directly from borrowed `(conn_id, payload)` slices
/// without intermediate `Vec<u8>` payload cloning.
pub fn encode_forward_frame(conn_id: &str, payload: &[u8]) -> Result<Vec<u8>, ProtocolError> {
    let id_bytes = conn_id.as_bytes();
    if id_bytes.len() > MAX_RELAY_CONN_ID_LEN {
        return Err(ProtocolError::InvalidFrame(format!(
            "relay conn_id too long ({} > {MAX_RELAY_CONN_ID_LEN})",
            id_bytes.len()
        )));
    }
    let total = 1usize
        .saturating_add(2)
        .saturating_add(id_bytes.len())
        .saturating_add(payload.len());
    if total > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            len: total,
            max: MAX_FRAME_BYTES,
        });
    }
    let mut out = Vec::with_capacity(total);
    out.push(TAG_FORWARD);
    let id_len = u16::try_from(id_bytes.len())
        .map_err(|_| ProtocolError::InvalidFrame("relay conn_id length overflow".to_owned()))?;
    out.extend_from_slice(&id_len.to_be_bytes());
    out.extend_from_slice(id_bytes);
    out.extend_from_slice(payload);
    Ok(out)
}

impl RelayFrame {
    /// Encode this frame into a binary WebSocket payload bounded by `MAX_FRAME_BYTES` (8 MiB).
    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        let bytes = match self {
            Self::Register(reg) => encode_json_frame(TAG_REGISTER, reg)?,
            Self::Registered(reg) => encode_json_frame(TAG_REGISTERED, reg)?,
            Self::Forward { conn_id, payload } => encode_forward_frame(conn_id, payload)?,
            Self::HostOnline { room_id } => encode_json_frame(
                TAG_HOST_ONLINE,
                &RoomSignal {
                    room_id: room_id.clone(),
                    reason: None,
                },
            )?,
            Self::HostOffline { room_id, reason } => encode_json_frame(
                TAG_HOST_OFFLINE,
                &RoomSignal {
                    room_id: room_id.clone(),
                    reason: Some(reason.clone()),
                },
            )?,
            Self::ClientConnected { room_id, conn_id } => encode_json_frame(
                TAG_CLIENT_CONNECTED,
                &ClientSignal {
                    room_id: room_id.clone(),
                    conn_id: conn_id.clone(),
                    reason: None,
                },
            )?,
            Self::ClientDisconnected {
                room_id,
                conn_id,
                reason,
            } => encode_json_frame(
                TAG_CLIENT_DISCONNECTED,
                &ClientSignal {
                    room_id: room_id.clone(),
                    conn_id: conn_id.clone(),
                    reason: Some(reason.clone()),
                },
            )?,
            Self::Ping { timestamp } => encode_json_frame(
                TAG_PING,
                &HeartbeatPayload {
                    timestamp: *timestamp,
                },
            )?,
            Self::Pong { timestamp } => encode_json_frame(
                TAG_PONG,
                &HeartbeatPayload {
                    timestamp: *timestamp,
                },
            )?,
            Self::Error { code, message } => encode_json_frame(
                TAG_ERROR,
                &RelayErrorBody {
                    code: *code,
                    message: message.clone(),
                },
            )?,
        };

        if bytes.len() > MAX_FRAME_BYTES {
            return Err(ProtocolError::FrameTooLarge {
                len: bytes.len(),
                max: MAX_FRAME_BYTES,
            });
        }
        Ok(bytes)
    }

    /// Decode a binary WebSocket payload into a `RelayFrame`, enforcing `MAX_FRAME_BYTES`.
    pub fn decode(bytes: &[u8]) -> Result<Self, ProtocolError> {
        if bytes.len() > MAX_FRAME_BYTES {
            return Err(ProtocolError::FrameTooLarge {
                len: bytes.len(),
                max: MAX_FRAME_BYTES,
            });
        }
        let (&tag, rest) = bytes
            .split_first()
            .ok_or_else(|| ProtocolError::InvalidFrame("empty relay frame".to_owned()))?;

        match tag {
            TAG_REGISTER => Ok(Self::Register(serde_json::from_slice(rest)?)),
            TAG_REGISTERED => Ok(Self::Registered(serde_json::from_slice(rest)?)),
            TAG_FORWARD => {
                if rest.len() < 2 {
                    return Err(ProtocolError::InvalidFrame(
                        "truncated relay forward frame header".to_owned(),
                    ));
                }
                let id_len = u16::from_be_bytes([rest[0], rest[1]]) as usize;
                if id_len > MAX_RELAY_CONN_ID_LEN {
                    return Err(ProtocolError::InvalidFrame(format!(
                        "relay conn_id exceeds limit ({id_len} > {MAX_RELAY_CONN_ID_LEN})"
                    )));
                }
                let body = &rest[2..];
                if body.len() < id_len {
                    return Err(ProtocolError::InvalidFrame(
                        "truncated relay forward conn_id".to_owned(),
                    ));
                }
                let conn_id = std::str::from_utf8(&body[..id_len])
                    .map_err(|err| ProtocolError::InvalidFrame(format!("invalid UTF-8 conn_id: {err}")))?
                    .to_owned();
                let payload = body[id_len..].to_vec();
                Ok(Self::Forward { conn_id, payload })
            }
            TAG_HOST_ONLINE => {
                let sig: RoomSignal = serde_json::from_slice(rest)?;
                Ok(Self::HostOnline {
                    room_id: sig.room_id,
                })
            }
            TAG_HOST_OFFLINE => {
                let sig: RoomSignal = serde_json::from_slice(rest)?;
                Ok(Self::HostOffline {
                    room_id: sig.room_id,
                    reason: sig.reason.unwrap_or_else(|| "host_disconnected".to_owned()),
                })
            }
            TAG_CLIENT_CONNECTED => {
                let sig: ClientSignal = serde_json::from_slice(rest)?;
                Ok(Self::ClientConnected {
                    room_id: sig.room_id,
                    conn_id: sig.conn_id,
                })
            }
            TAG_CLIENT_DISCONNECTED => {
                let sig: ClientSignal = serde_json::from_slice(rest)?;
                Ok(Self::ClientDisconnected {
                    room_id: sig.room_id,
                    conn_id: sig.conn_id,
                    reason: sig
                        .reason
                        .unwrap_or_else(|| "client_disconnected".to_owned()),
                })
            }
            TAG_PING => {
                let hb: HeartbeatPayload = serde_json::from_slice(rest)?;
                Ok(Self::Ping {
                    timestamp: hb.timestamp,
                })
            }
            TAG_PONG => {
                let hb: HeartbeatPayload = serde_json::from_slice(rest)?;
                Ok(Self::Pong {
                    timestamp: hb.timestamp,
                })
            }
            TAG_ERROR => {
                let err: RelayErrorBody = serde_json::from_slice(rest)?;
                Ok(Self::Error {
                    code: err.code,
                    message: err.message,
                })
            }
            other => Err(ProtocolError::InvalidFrame(format!(
                "unknown relay frame tag 0x{other:02x}"
            ))),
        }
    }
}

fn encode_json_frame<T: Serialize>(tag: u8, value: &T) -> Result<Vec<u8>, ProtocolError> {
    let json = serde_json::to_vec(value)?;
    let total = 1usize.saturating_add(json.len());
    if total > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            len: total,
            max: MAX_FRAME_BYTES,
        });
    }
    let mut out = Vec::with_capacity(total);
    out.push(tag);
    out.extend_from_slice(&json);
    Ok(out)
}
