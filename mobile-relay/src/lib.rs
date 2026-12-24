//! Standalone stateless self-hosted E2EE WebSocket relay (`cliora-mobile-relay`).
//!
//! Architecture & security properties (R2, ADR-3):
//! - Serves `GET /healthz` (non-sensitive JSON status/counters), `GET /ws` (binary `RelayFrame`s),
//!   and optional read-only static Web/PWA companion assets when `--web-dir` /
//!   `CLIORA_RELAY_WEB_DIR` is configured.
//! - Authenticates every host and mobile client via constant-time HMAC-SHA256 room tokens
//!   (`mobile_protocol::verify_relay_register_mac`) with timestamp skew & nonce replay checks.
//! - Routes opaque ciphertext bytes between 1 desktop host and N mobile clients per room with
//!   zero plaintext inspection, zero decryption keys, and zero disk persistence.
//! - Emits explicit `HostOnline` / `HostOffline` and `ClientConnected` / `ClientDisconnected`
//!   signals, bounded 8 MiB frame limits, global & per-room connection limits, and heartbeat timeouts.

pub mod config;
pub mod hub;
pub mod server;
pub(crate) mod web;
pub mod webpush;

pub use config::{
    derive_room_token_b64, parse_cli_args, read_secret_file, CliCommand, RelayAuth, RelayConfig,
    RelayError, CLI_USAGE, DEFAULT_AUTH_TIMEOUT_SECS, DEFAULT_BIND_ADDR,
    DEFAULT_MAX_CLIENTS_PER_ROOM, DEFAULT_MAX_CONNECTIONS, DEFAULT_MAX_ROOMS,
    DEFAULT_MAX_UNAUTH_CONNECTIONS, DEFAULT_OUTBOUND_QUEUE_CAPACITY,
    DEFAULT_PER_IP_RATE_LIMIT_BURST, DEFAULT_PER_IP_RATE_LIMIT_PER_SEC, MAX_RELAY_NONCE_LEN,
    MAX_ROOM_ID_LEN, MIN_FRAME_BYTES,
};
pub use hub::RelayStats;
pub use server::{HealthzPayload, RelayHandle, RelayServer};
pub use webpush::{RelayWebPushRequest, RelayWebPushResponse};
