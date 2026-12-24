//! Structured protocol errors and wire RPC error codes for `cliora-remote-v2`.

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Low-level cryptographic, framing, pairing, handshake, and relay codec errors.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid key length: expected {expected} bytes, got {actual}")]
    InvalidKeyLength { expected: usize, actual: usize },

    #[error("invalid base64 encoding: {0}")]
    InvalidBase64(String),

    #[error("invalid cryptographic signature")]
    InvalidSignature,

    #[error("invalid pairing URI: {0}")]
    InvalidPairingUri(String),

    #[error("pairing ticket expired (expires_at={expires_at}, now={now})")]
    PairingTicketExpired { expires_at: u64, now: u64 },

    #[error("pairing ticket already consumed or unknown")]
    PairingTicketReplayed,

    #[error("pairing MAC verification failed")]
    PairingMacMismatch,

    #[error("pairing host identity mismatch")]
    PairingHostMismatch,

    #[error("handshake failed: {0}")]
    HandshakeFailed(String),

    #[error("protocol version mismatch: expected {expected}, got {actual}")]
    ProtocolVersionMismatch { expected: String, actual: String },

    #[error("AEAD encryption or decryption failed: {0}")]
    CryptoFailure(String),

    #[error("nonce replay or out-of-order frame rejected (expected={expected}, received={received})")]
    NonceReplay { expected: u64, received: u64 },

    #[error("nonce counter exhausted; re-handshake required")]
    NonceOverflow,

    #[error("frame exceeds maximum size ({len} > {max} bytes)")]
    FrameTooLarge { len: usize, max: usize },

    #[error("malformed wire frame: {0}")]
    InvalidFrame(String),

    #[error("relay room authentication failed")]
    RelayAuthFailed,

    #[error("random number generator failed: {0}")]
    RngFailure(String),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Closed-set machine-readable RPC error codes shared across desktop host and mobile companion.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    ProtocolVersionMismatch,
    Unauthenticated,
    DeviceRevoked,
    ServiceDisabled,
    PairingExpired,
    PairingReplayed,
    PairingInvalid,
    ForbiddenReadOnly,
    ForbiddenHighRiskLocked,
    ForbiddenSecretRedline,
    ForbiddenUnsupportedWrite,
    AlreadySettled,
    NotFound,
    InvalidRequest,
    SessionEnded,
    HostOffline,
    Conflict,
    UnsupportedCapability,
    InternalError,
}

/// Structured error returned in an encrypted RPC response or handshake rejection.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RpcErrorPayload {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl RpcErrorPayload {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
            details: None,
        }
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn protocol_version_mismatch(expected: &str, actual: &str) -> Self {
        Self::new(
            ErrorCode::ProtocolVersionMismatch,
            format!(
                "Protocol version mismatch: expected '{expected}', got '{actual}'. Please update Cliora Desktop, mobile companion, and relay together."
            ),
        )
        .with_details(serde_json::json!({
            "expected": expected,
            "actual": actual,
        }))
    }

    pub fn service_disabled() -> Self {
        Self::new(
            ErrorCode::ServiceDisabled,
            "Desktop remote control service is disabled",
        )
    }

    pub fn device_revoked() -> Self {
        Self::new(
            ErrorCode::DeviceRevoked,
            "Device credentials have been revoked; re-pairing is required",
        )
    }

    pub fn forbidden_readonly(action: &str) -> Self {
        Self::new(
            ErrorCode::ForbiddenReadOnly,
            format!("Device is in read-only mode and cannot execute '{action}'"),
        )
    }

    pub fn forbidden_high_risk_locked(action: &str) -> Self {
        Self::new(
            ErrorCode::ForbiddenHighRiskLocked,
            format!(
                "Action '{action}' is locked by desktop security policy; enable mobile persistent rules on desktop first"
            ),
        )
    }

    pub fn forbidden_secret_redline() -> Self {
        Self::new(
            ErrorCode::ForbiddenSecretRedline,
            "Prompt Secrets approval and raw secret reads are strictly restricted to the desktop host",
        )
    }

    pub fn forbidden_unsupported_write(action: &str) -> Self {
        Self::new(
            ErrorCode::ForbiddenUnsupportedWrite,
            format!("Desktop configuration write '{action}' is not supported over mobile remote control"),
        )
    }

    pub fn already_settled(request_id: &str) -> Self {
        Self::new(
            ErrorCode::AlreadySettled,
            format!("Pending request '{request_id}' was already settled by another client"),
        )
    }
}
