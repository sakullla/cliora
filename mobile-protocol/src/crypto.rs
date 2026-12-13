//! Directional ChaCha20-Poly1305 encrypted framing with monotonic 64-bit nonce anti-replay.
//!
//! Wire format of an encrypted binary frame:
//! `[1B version=0x01][1B direction][8B BE seq_nonce][ciphertext || 16B Poly1305 tag]`
//!
//! The 10-byte header is authenticated as AEAD Associated Data (AAD), and the 12-byte
//! ChaCha20-Poly1305 nonce is constructed as `[4B directional HKDF prefix || 8B BE seq_nonce]`.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use serde::de::DeserializeOwned;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::error::ProtocolError;
use crate::relay::MAX_RELAY_FORWARD_OVERHEAD;
use crate::MAX_FRAME_BYTES;

pub const ENCRYPTED_FRAME_VERSION: u8 = 0x01;
pub const ENCRYPTED_HEADER_LEN: usize = 10;
pub const AEAD_TAG_LEN: usize = 16;
pub const ENCRYPTED_FRAME_OVERHEAD: usize = ENCRYPTED_HEADER_LEN + AEAD_TAG_LEN;
/// Maximum encrypted frame byte size so every encrypted frame fits cleanly inside
/// `RelayFrame::Forward` with any valid `conn_id` (up to `MAX_RELAY_CONN_ID_LEN` bytes)
/// without exceeding the 8 MiB relay `MAX_FRAME_BYTES` limit.
pub const MAX_ENCRYPTED_FRAME_BYTES: usize = MAX_FRAME_BYTES - MAX_RELAY_FORWARD_OVERHEAD;
pub const MAX_PLAINTEXT_BYTES: usize = MAX_ENCRYPTED_FRAME_BYTES - ENCRYPTED_FRAME_OVERHEAD;

/// Direction of an encrypted session frame (prevents reflection attacks).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Direction {
    ClientToServer = 0x01,
    ServerToClient = 0x02,
}

impl Direction {
    fn from_u8(byte: u8) -> Result<Self, ProtocolError> {
        match byte {
            0x01 => Ok(Self::ClientToServer),
            0x02 => Ok(Self::ServerToClient),
            other => Err(ProtocolError::InvalidFrame(format!(
                "unknown frame direction byte 0x{other:02x}"
            ))),
        }
    }
}

/// Endpoint role within an established E2EE session.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionRole {
    Client,
    Server,
}

/// Directional key material derived via HKDF-SHA256 during the mutual handshake.
pub(crate) struct DirectionalKeys {
    pub(crate) c2s_key: Zeroizing<[u8; 32]>,
    pub(crate) c2s_nonce_prefix: [u8; 4],
    pub(crate) s2c_key: Zeroizing<[u8; 32]>,
    pub(crate) s2c_nonce_prefix: [u8; 4],
}

fn build_aead_nonce(prefix: &[u8; 4], seq: u64) -> Nonce {
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes[0..4].copy_from_slice(prefix);
    nonce_bytes[4..12].copy_from_slice(&seq.to_be_bytes());
    *Nonce::from_slice(&nonce_bytes)
}

fn build_header(direction: Direction, seq: u64) -> [u8; ENCRYPTED_HEADER_LEN] {
    let mut header = [0u8; ENCRYPTED_HEADER_LEN];
    header[0] = ENCRYPTED_FRAME_VERSION;
    header[1] = direction as u8;
    header[2..10].copy_from_slice(&seq.to_be_bytes());
    header
}

/// Outbound half of a directional `SessionCipher` (suitable for split async WS writers).
pub struct SendCipher {
    cipher: ChaCha20Poly1305,
    direction: Direction,
    nonce_prefix: [u8; 4],
    next_seq: u64,
}

impl std::fmt::Debug for SendCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SendCipher")
            .field("direction", &self.direction)
            .field("next_seq", &self.next_seq)
            .finish_non_exhaustive()
    }
}

impl SendCipher {
    fn new(key: &Zeroizing<[u8; 32]>, nonce_prefix: [u8; 4], direction: Direction) -> Self {
        let cipher = ChaCha20Poly1305::new(key.as_ref().into());
        Self {
            cipher,
            direction,
            nonce_prefix,
            next_seq: 0,
        }
    }

    /// Current outbound monotonic sequence counter.
    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    /// Encrypt `plaintext` into an authenticated wire frame and advance the monotonic nonce counter.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, ProtocolError> {
        if plaintext.len() > MAX_PLAINTEXT_BYTES {
            return Err(ProtocolError::FrameTooLarge {
                len: plaintext.len().saturating_add(ENCRYPTED_FRAME_OVERHEAD),
                max: MAX_ENCRYPTED_FRAME_BYTES,
            });
        }
        let seq = self.next_seq;
        let next = seq.checked_add(1).ok_or(ProtocolError::NonceOverflow)?;
        let header = build_header(self.direction, seq);
        let nonce = build_aead_nonce(&self.nonce_prefix, seq);

        let ciphertext = self
            .cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: &header,
                },
            )
            .map_err(|_| ProtocolError::CryptoFailure("encryption failed".to_owned()))?;

        self.next_seq = next;

        let mut frame = Vec::with_capacity(ENCRYPTED_HEADER_LEN + ciphertext.len());
        frame.extend_from_slice(&header);
        frame.extend_from_slice(&ciphertext);
        Ok(frame)
    }

    /// Serialize `value` to JSON and encrypt it into an authenticated wire frame.
    pub fn encrypt_json<T: Serialize>(&mut self, value: &T) -> Result<Vec<u8>, ProtocolError> {
        let plaintext = serde_json::to_vec(value)?;
        self.encrypt(&plaintext)
    }
}

/// Inbound half of a directional `SessionCipher` (suitable for split async WS readers).
pub struct RecvCipher {
    cipher: ChaCha20Poly1305,
    expected_direction: Direction,
    nonce_prefix: [u8; 4],
    next_expected_seq: u64,
}

impl std::fmt::Debug for RecvCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecvCipher")
            .field("expected_direction", &self.expected_direction)
            .field("next_expected_seq", &self.next_expected_seq)
            .finish_non_exhaustive()
    }
}

impl RecvCipher {
    fn new(
        key: &Zeroizing<[u8; 32]>,
        nonce_prefix: [u8; 4],
        expected_direction: Direction,
    ) -> Self {
        let cipher = ChaCha20Poly1305::new(key.as_ref().into());
        Self {
            cipher,
            expected_direction,
            nonce_prefix,
            next_expected_seq: 0,
        }
    }

    /// Next expected inbound monotonic sequence counter.
    pub fn next_expected_seq(&self) -> u64 {
        self.next_expected_seq
    }

    /// Authenticate and decrypt an incoming encrypted wire frame.
    ///
    /// Enforces frame size bounds, direction separation, exact monotonic sequence counter
    /// anti-replay, and Poly1305 AEAD verification before advancing the receive counter.
    pub fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>, ProtocolError> {
        if frame.len() > MAX_ENCRYPTED_FRAME_BYTES {
            return Err(ProtocolError::FrameTooLarge {
                len: frame.len(),
                max: MAX_ENCRYPTED_FRAME_BYTES,
            });
        }
        if frame.len() < ENCRYPTED_FRAME_OVERHEAD {
            return Err(ProtocolError::InvalidFrame(format!(
                "encrypted frame too short ({} < {ENCRYPTED_FRAME_OVERHEAD} bytes)",
                frame.len()
            )));
        }

        let header = &frame[..ENCRYPTED_HEADER_LEN];
        let version = header[0];
        if version != ENCRYPTED_FRAME_VERSION {
            return Err(ProtocolError::InvalidFrame(format!(
                "unsupported encrypted frame version 0x{version:02x}"
            )));
        }

        let direction = Direction::from_u8(header[1])?;
        if direction != self.expected_direction {
            return Err(ProtocolError::CryptoFailure(
                "unexpected frame direction (possible reflection attack)".to_owned(),
            ));
        }

        let mut seq_bytes = [0u8; 8];
        seq_bytes.copy_from_slice(&header[2..10]);
        let seq = u64::from_be_bytes(seq_bytes);

        if seq != self.next_expected_seq {
            return Err(ProtocolError::NonceReplay {
                expected: self.next_expected_seq,
                received: seq,
            });
        }

        let next = seq.checked_add(1).ok_or(ProtocolError::NonceOverflow)?;
        let nonce = build_aead_nonce(&self.nonce_prefix, seq);
        let ciphertext = &frame[ENCRYPTED_HEADER_LEN..];

        let plaintext = self
            .cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: ciphertext,
                    aad: header,
                },
            )
            .map_err(|_| ProtocolError::CryptoFailure("AEAD authentication failed".to_owned()))?;

        // Advance counter strictly AFTER AEAD verification succeeds so forged frames cannot desync state.
        self.next_expected_seq = next;
        Ok(plaintext)
    }

    /// Decrypt an incoming wire frame and deserialize its JSON payload.
    pub fn decrypt_json<T: DeserializeOwned>(&mut self, frame: &[u8]) -> Result<T, ProtocolError> {
        let plaintext = self.decrypt(frame)?;
        Ok(serde_json::from_slice(&plaintext)?)
    }
}

/// Full-duplex directional AEAD session cipher established by the X25519+Ed25519 handshake.
#[derive(Debug)]
pub struct SessionCipher {
    role: SessionRole,
    send: SendCipher,
    recv: RecvCipher,
}

impl SessionCipher {
    pub(crate) fn from_keys(role: SessionRole, keys: DirectionalKeys) -> Self {
        let (send, recv) = match role {
            SessionRole::Client => (
                SendCipher::new(&keys.c2s_key, keys.c2s_nonce_prefix, Direction::ClientToServer),
                RecvCipher::new(&keys.s2c_key, keys.s2c_nonce_prefix, Direction::ServerToClient),
            ),
            SessionRole::Server => (
                SendCipher::new(&keys.s2c_key, keys.s2c_nonce_prefix, Direction::ServerToClient),
                RecvCipher::new(&keys.c2s_key, keys.c2s_nonce_prefix, Direction::ClientToServer),
            ),
        };
        Self { role, send, recv }
    }

    pub fn role(&self) -> SessionRole {
        self.role
    }

    pub fn send_seq(&self) -> u64 {
        self.send.next_seq()
    }

    pub fn recv_expected_seq(&self) -> u64 {
        self.recv.next_expected_seq()
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, ProtocolError> {
        self.send.encrypt(plaintext)
    }

    pub fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>, ProtocolError> {
        self.recv.decrypt(frame)
    }

    pub fn encrypt_json<T: Serialize>(&mut self, value: &T) -> Result<Vec<u8>, ProtocolError> {
        self.send.encrypt_json(value)
    }

    pub fn decrypt_json<T: DeserializeOwned>(&mut self, frame: &[u8]) -> Result<T, ProtocolError> {
        self.recv.decrypt_json(frame)
    }

    /// Split into independent send and receive halves for concurrent async WebSocket tasks.
    pub fn split(self) -> (SendCipher, RecvCipher) {
        (self.send, self.recv)
    }
}
