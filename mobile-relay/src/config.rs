//! Configuration, authentication modes, and CLI/environment parsing for `cliora-mobile-relay`.

use std::collections::HashMap;
use std::fmt;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use mobile_protocol::{
    derive_room_token, DEFAULT_RELAY_AUTH_SKEW_SECS, DEFAULT_RELAY_HEARTBEAT_SECS,
    DEFAULT_RELAY_TIMEOUT_SECS, MAX_FRAME_BYTES,
};
use thiserror::Error;
use zeroize::Zeroizing;

/// Default bind address when invoked via the standalone binary.
pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0:8787";

/// Minimum configurable frame limit (1 KiB) so control frames always fit.
pub const MIN_FRAME_BYTES: usize = 1024;

/// Maximum room identifier length in bytes.
pub const MAX_ROOM_ID_LEN: usize = 128;

/// Default maximum total concurrent WebSocket connections across all rooms.
pub const DEFAULT_MAX_CONNECTIONS: usize = 1024;

/// Default maximum concurrent active rooms.
pub const DEFAULT_MAX_ROOMS: usize = 256;

/// Default maximum concurrent mobile clients per room.
pub const DEFAULT_MAX_CLIENTS_PER_ROOM: usize = 16;

/// Default initial HTTP upgrade + registration timeout in seconds.
pub const DEFAULT_AUTH_TIMEOUT_SECS: u64 = 10;

/// Default per-connection bounded outbound frame queue depth.
pub const DEFAULT_OUTBOUND_QUEUE_CAPACITY: usize = 256;

/// Errors returned while validating configuration, binding, or running the relay.
#[derive(Debug, Error)]
pub enum RelayError {
    #[error("invalid relay configuration: {0}")]
    InvalidConfig(String),
    #[error("failed to read secret file '{path}': {source}")]
    SecretFile {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Room authentication policy enforced on every incoming `RelayFrame::Register`.
#[derive(Clone)]
pub enum RelayAuth {
    /// Master relay server secret; per-room 32-byte tokens are derived via
    /// `mobile_protocol::derive_room_token(secret, room_id)`.
    ServerSecret(Zeroizing<Vec<u8>>),
    /// Single shared room token accepted for any valid `room_id` (convenient for
    /// single-user self-hosted deployments).
    StaticToken(Zeroizing<Vec<u8>>),
    /// Explicit per-room allowlist mapping `room_id -> room_token`.
    RoomTokens(HashMap<String, Zeroizing<Vec<u8>>>),
}

impl fmt::Debug for RelayAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ServerSecret(_) => f.write_str("RelayAuth::ServerSecret([REDACTED])"),
            Self::StaticToken(_) => f.write_str("RelayAuth::StaticToken([REDACTED])"),
            Self::RoomTokens(map) => f
                .debug_struct("RelayAuth::RoomTokens")
                .field("room_count", &map.len())
                .finish(),
        }
    }
}

impl RelayAuth {
    /// Resolve the expected room token bytes for `room_id`, or `None` if the room is not allowed.
    pub(crate) fn resolve_room_token(&self, room_id: &str) -> Option<Zeroizing<Vec<u8>>> {
        match self {
            Self::ServerSecret(secret) => {
                let derived = derive_room_token(secret.as_slice(), room_id);
                Some(Zeroizing::new(derived.as_slice().to_vec()))
            }
            Self::StaticToken(token) => Some(token.clone()),
            Self::RoomTokens(map) => map.get(room_id).cloned(),
        }
    }

    /// Validate that authentication credentials are non-empty and well-formed.
    pub fn validate(&self) -> Result<(), RelayError> {
        match self {
            Self::ServerSecret(secret) => {
                if secret.is_empty() {
                    return Err(RelayError::InvalidConfig(
                        "server secret must not be empty".to_owned(),
                    ));
                }
            }
            Self::StaticToken(token) => {
                if token.is_empty() {
                    return Err(RelayError::InvalidConfig(
                        "static room token must not be empty".to_owned(),
                    ));
                }
            }
            Self::RoomTokens(map) => {
                if map.is_empty() {
                    return Err(RelayError::InvalidConfig(
                        "room token allowlist must not be empty".to_owned(),
                    ));
                }
                for (room_id, token) in map {
                    validate_room_id(room_id)
                        .map_err(|msg| RelayError::InvalidConfig(format!("room_id: {msg}")))?;
                    if token.is_empty() {
                        return Err(RelayError::InvalidConfig(format!(
                            "token for room '{room_id}' must not be empty"
                        )));
                    }
                }
            }
        }
        Ok(())
    }
}

/// Validate a room identifier (`1..=128` bytes, no ASCII control characters).
pub(crate) fn validate_room_id(room_id: &str) -> Result<(), &'static str> {
    if room_id.is_empty() {
        return Err("room_id must not be empty");
    }
    if room_id.len() > MAX_ROOM_ID_LEN {
        return Err("room_id exceeds 128 bytes");
    }
    if room_id.chars().any(char::is_control) {
        return Err("room_id must not contain control characters");
    }
    Ok(())
}

/// Runtime configuration for `cliora-mobile-relay`.
#[derive(Clone, Debug)]
pub struct RelayConfig {
    /// Local TCP address to listen on (`GET /healthz` and `GET /ws`).
    pub bind_addr: SocketAddr,
    /// Room authentication policy.
    pub auth: RelayAuth,
    /// Maximum binary WebSocket frame size in bytes (bounded by `MAX_FRAME_BYTES` = 8 MiB).
    pub max_frame_bytes: usize,
    /// Maximum total concurrent WebSocket connections across all rooms.
    pub max_connections: usize,
    /// Maximum concurrent active rooms.
    pub max_rooms: usize,
    /// Maximum concurrent mobile clients per room.
    pub max_clients_per_room: usize,
    /// Timeout for HTTP upgrade and initial `RelayFrame::Register`.
    pub auth_timeout: Duration,
    /// Interval between server-initiated `RelayFrame::Ping` heartbeats.
    pub heartbeat_interval: Duration,
    /// Idle timeout before forcefully closing an unresponsive peer.
    pub heartbeat_timeout: Duration,
    /// Maximum allowed clock skew in seconds for `RelayRegister.timestamp`.
    pub auth_clock_skew_secs: u64,
    /// Bounded outbound frame queue capacity per connection.
    pub outbound_queue_capacity: usize,
}

impl RelayConfig {
    /// Construct a default configuration using a master server secret (`derive_room_token`).
    pub fn with_server_secret(bind_addr: SocketAddr, secret: impl Into<Vec<u8>>) -> Self {
        Self::new(bind_addr, RelayAuth::ServerSecret(Zeroizing::new(secret.into())))
    }

    /// Construct a default configuration using a static shared room token.
    pub fn with_static_token(bind_addr: SocketAddr, token: impl Into<Vec<u8>>) -> Self {
        Self::new(bind_addr, RelayAuth::StaticToken(Zeroizing::new(token.into())))
    }

    /// Construct a default configuration using an explicit `room_id -> token` map.
    pub fn with_room_tokens(
        bind_addr: SocketAddr,
        tokens: HashMap<String, Vec<u8>>,
    ) -> Self {
        let map = tokens
            .into_iter()
            .map(|(k, v)| (k, Zeroizing::new(v)))
            .collect();
        Self::new(bind_addr, RelayAuth::RoomTokens(map))
    }

    /// Construct a default configuration with an explicit [`RelayAuth`] policy.
    pub fn new(bind_addr: SocketAddr, auth: RelayAuth) -> Self {
        Self {
            bind_addr,
            auth,
            max_frame_bytes: MAX_FRAME_BYTES,
            max_connections: DEFAULT_MAX_CONNECTIONS,
            max_rooms: DEFAULT_MAX_ROOMS,
            max_clients_per_room: DEFAULT_MAX_CLIENTS_PER_ROOM,
            auth_timeout: Duration::from_secs(DEFAULT_AUTH_TIMEOUT_SECS),
            heartbeat_interval: Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS),
            heartbeat_timeout: Duration::from_secs(DEFAULT_RELAY_TIMEOUT_SECS),
            auth_clock_skew_secs: DEFAULT_RELAY_AUTH_SKEW_SECS,
            outbound_queue_capacity: DEFAULT_OUTBOUND_QUEUE_CAPACITY,
        }
    }

    /// Override the maximum allowed binary frame size (must be `1024..=MAX_FRAME_BYTES`).
    pub fn max_frame_bytes(mut self, bytes: usize) -> Self {
        self.max_frame_bytes = bytes;
        self
    }

    /// Override the maximum total concurrent WebSocket connections.
    pub fn max_connections(mut self, limit: usize) -> Self {
        self.max_connections = limit;
        self
    }

    /// Override the maximum concurrent active rooms.
    pub fn max_rooms(mut self, limit: usize) -> Self {
        self.max_rooms = limit;
        self
    }

    /// Override the maximum concurrent clients per room.
    pub fn max_clients_per_room(mut self, limit: usize) -> Self {
        self.max_clients_per_room = limit;
        self
    }

    /// Override the registration/upgrade timeout.
    pub fn auth_timeout(mut self, timeout: Duration) -> Self {
        self.auth_timeout = timeout;
        self
    }

    /// Override heartbeat interval and idle timeout.
    pub fn heartbeat(mut self, interval: Duration, timeout: Duration) -> Self {
        self.heartbeat_interval = interval;
        self.heartbeat_timeout = timeout;
        self
    }

    /// Override the allowed clock skew for `RelayRegister.timestamp`.
    pub fn auth_clock_skew_secs(mut self, secs: u64) -> Self {
        self.auth_clock_skew_secs = secs;
        self
    }

    /// Override the per-connection outbound queue capacity.
    pub fn outbound_queue_capacity(mut self, cap: usize) -> Self {
        self.outbound_queue_capacity = cap;
        self
    }

    /// Validate all bounds and authentication invariants before binding.
    pub fn validate(&self) -> Result<(), RelayError> {
        self.auth.validate()?;
        if self.max_frame_bytes < MIN_FRAME_BYTES || self.max_frame_bytes > MAX_FRAME_BYTES {
            return Err(RelayError::InvalidConfig(format!(
                "max_frame_bytes ({}) must be within {MIN_FRAME_BYTES}..={MAX_FRAME_BYTES}",
                self.max_frame_bytes
            )));
        }
        if self.max_connections == 0 {
            return Err(RelayError::InvalidConfig(
                "max_connections must be at least 1".to_owned(),
            ));
        }
        if self.max_rooms == 0 {
            return Err(RelayError::InvalidConfig(
                "max_rooms must be at least 1".to_owned(),
            ));
        }
        if self.max_clients_per_room == 0 {
            return Err(RelayError::InvalidConfig(
                "max_clients_per_room must be at least 1".to_owned(),
            ));
        }
        if self.auth_timeout.is_zero() {
            return Err(RelayError::InvalidConfig(
                "auth_timeout must be greater than zero".to_owned(),
            ));
        }
        if self.heartbeat_interval.is_zero() {
            return Err(RelayError::InvalidConfig(
                "heartbeat_interval must be greater than zero".to_owned(),
            ));
        }
        if self.heartbeat_timeout <= self.heartbeat_interval {
            return Err(RelayError::InvalidConfig(
                "heartbeat_timeout must be strictly greater than heartbeat_interval".to_owned(),
            ));
        }
        if self.outbound_queue_capacity == 0 {
            return Err(RelayError::InvalidConfig(
                "outbound_queue_capacity must be at least 1".to_owned(),
            ));
        }
        Ok(())
    }
}

/// Parsed CLI command for `cliora-mobile-relay`.
#[derive(Debug)]
pub enum CliCommand {
    Help,
    Version,
    DeriveToken {
        room_id: String,
        server_secret: Zeroizing<Vec<u8>>,
    },
    Serve(RelayConfig),
}

/// Read a secret/token file and trim trailing CR/LF line endings without modifying internal bytes.
pub fn read_secret_file(path: &Path) -> Result<Zeroizing<Vec<u8>>, RelayError> {
    let mut bytes = std::fs::read(path).map_err(|source| RelayError::SecretFile {
        path: path.display().to_string(),
        source,
    })?;
    while matches!(bytes.last(), Some(b'\n' | b'\r')) {
        bytes.pop();
    }
    if bytes.is_empty() {
        return Err(RelayError::InvalidConfig(format!(
            "secret file '{}' is empty",
            path.display()
        )));
    }
    Ok(Zeroizing::new(bytes))
}

/// Format a derived 32-byte room token as standard Base64 for pasting into Cliora settings.
pub fn derive_room_token_b64(server_secret: &[u8], room_id: &str) -> Result<String, RelayError> {
    if server_secret.is_empty() {
        return Err(RelayError::InvalidConfig(
            "server secret must not be empty".to_owned(),
        ));
    }
    validate_room_id(room_id).map_err(|msg| RelayError::InvalidConfig(msg.to_owned()))?;
    let derived = derive_room_token(server_secret, room_id);
    Ok(B64.encode(derived.as_slice()))
}

/// Parse CLI arguments combined with environment variable defaults.
pub fn parse_cli_args<F>(args: &[String], get_env: F) -> Result<CliCommand, RelayError>
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(first) = args.first().map(String::as_str) {
        match first {
            "--help" | "-h" => return Ok(CliCommand::Help),
            "--version" | "-V" => return Ok(CliCommand::Version),
            "derive-token" => return parse_derive_token_args(&args[1..], get_env),
            _ => {}
        }
    }

    let mut bind_str = get_env("CLIORA_RELAY_BIND").unwrap_or_else(|| DEFAULT_BIND_ADDR.to_owned());
    let mut secret_val = get_env("CLIORA_RELAY_SECRET");
    let mut secret_file = get_env("CLIORA_RELAY_SECRET_FILE");
    let mut token_val = get_env("CLIORA_RELAY_TOKEN");
    let mut token_file = get_env("CLIORA_RELAY_TOKEN_FILE");
    let mut max_frame_bytes = parse_env_usize(&get_env, "CLIORA_RELAY_MAX_FRAME_BYTES", MAX_FRAME_BYTES)?;
    let mut max_connections =
        parse_env_usize(&get_env, "CLIORA_RELAY_MAX_CONNECTIONS", DEFAULT_MAX_CONNECTIONS)?;
    let mut max_rooms = parse_env_usize(&get_env, "CLIORA_RELAY_MAX_ROOMS", DEFAULT_MAX_ROOMS)?;
    let mut max_clients_per_room = parse_env_usize(
        &get_env,
        "CLIORA_RELAY_MAX_CLIENTS_PER_ROOM",
        DEFAULT_MAX_CLIENTS_PER_ROOM,
    )?;
    let mut heartbeat_secs = parse_env_u64(
        &get_env,
        "CLIORA_RELAY_HEARTBEAT_SECS",
        DEFAULT_RELAY_HEARTBEAT_SECS,
    )?;
    let mut timeout_secs =
        parse_env_u64(&get_env, "CLIORA_RELAY_TIMEOUT_SECS", DEFAULT_RELAY_TIMEOUT_SECS)?;
    let mut auth_timeout_secs = parse_env_u64(
        &get_env,
        "CLIORA_RELAY_AUTH_TIMEOUT_SECS",
        DEFAULT_AUTH_TIMEOUT_SECS,
    )?;
    let mut clock_skew_secs = parse_env_u64(
        &get_env,
        "CLIORA_RELAY_CLOCK_SKEW_SECS",
        DEFAULT_RELAY_AUTH_SKEW_SECS,
    )?;
    let mut outbound_queue_capacity = parse_env_usize(
        &get_env,
        "CLIORA_RELAY_OUTBOUND_QUEUE",
        DEFAULT_OUTBOUND_QUEUE_CAPACITY,
    )?;

    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--help" | "-h" => return Ok(CliCommand::Help),
            "--version" | "-V" => return Ok(CliCommand::Version),
            "--bind" => {
                bind_str = next_arg(args, &mut idx, "--bind")?;
            }
            "--secret" => {
                secret_val = Some(next_arg(args, &mut idx, "--secret")?);
                secret_file = None;
            }
            "--secret-file" => {
                secret_file = Some(next_arg(args, &mut idx, "--secret-file")?);
                secret_val = None;
            }
            "--token" => {
                token_val = Some(next_arg(args, &mut idx, "--token")?);
                token_file = None;
            }
            "--token-file" => {
                token_file = Some(next_arg(args, &mut idx, "--token-file")?);
                token_val = None;
            }
            "--max-frame-bytes" => {
                max_frame_bytes = parse_usize_flag(args, &mut idx, "--max-frame-bytes")?;
            }
            "--max-connections" => {
                max_connections = parse_usize_flag(args, &mut idx, "--max-connections")?;
            }
            "--max-rooms" => {
                max_rooms = parse_usize_flag(args, &mut idx, "--max-rooms")?;
            }
            "--max-clients-per-room" => {
                max_clients_per_room = parse_usize_flag(args, &mut idx, "--max-clients-per-room")?;
            }
            "--heartbeat-secs" => {
                heartbeat_secs = parse_u64_flag(args, &mut idx, "--heartbeat-secs")?;
            }
            "--timeout-secs" => {
                timeout_secs = parse_u64_flag(args, &mut idx, "--timeout-secs")?;
            }
            "--auth-timeout-secs" => {
                auth_timeout_secs = parse_u64_flag(args, &mut idx, "--auth-timeout-secs")?;
            }
            "--clock-skew-secs" => {
                clock_skew_secs = parse_u64_flag(args, &mut idx, "--clock-skew-secs")?;
            }
            "--outbound-queue" => {
                outbound_queue_capacity = parse_usize_flag(args, &mut idx, "--outbound-queue")?;
            }
            unknown => {
                return Err(RelayError::InvalidConfig(format!(
                    "unknown argument '{unknown}' (run with --help for usage)"
                )));
            }
        }
        idx += 1;
    }

    let bind_addr: SocketAddr = bind_str.parse().map_err(|err| {
        RelayError::InvalidConfig(format!("invalid bind address '{bind_str}': {err}"))
    })?;

    let has_secret = secret_val.is_some() || secret_file.is_some();
    let has_token = token_val.is_some() || token_file.is_some();
    if has_secret && has_token {
        return Err(RelayError::InvalidConfig(
            "cannot configure both --secret/CLIORA_RELAY_SECRET and --token/CLIORA_RELAY_TOKEN"
                .to_owned(),
        ));
    }

    let auth = if let Some(path) = secret_file {
        RelayAuth::ServerSecret(read_secret_file(Path::new(&path))?)
    } else if let Some(secret) = secret_val {
        RelayAuth::ServerSecret(Zeroizing::new(secret.into_bytes()))
    } else if let Some(path) = token_file {
        RelayAuth::StaticToken(read_secret_file(Path::new(&path))?)
    } else if let Some(token) = token_val {
        RelayAuth::StaticToken(Zeroizing::new(token.into_bytes()))
    } else {
        return Err(RelayError::InvalidConfig(
            "authentication is required: provide --secret / CLIORA_RELAY_SECRET (or --token / CLIORA_RELAY_TOKEN)"
                .to_owned(),
        ));
    };

    let config = RelayConfig::new(bind_addr, auth)
        .max_frame_bytes(max_frame_bytes)
        .max_connections(max_connections)
        .max_rooms(max_rooms)
        .max_clients_per_room(max_clients_per_room)
        .auth_timeout(Duration::from_secs(auth_timeout_secs))
        .heartbeat(
            Duration::from_secs(heartbeat_secs),
            Duration::from_secs(timeout_secs),
        )
        .auth_clock_skew_secs(clock_skew_secs)
        .outbound_queue_capacity(outbound_queue_capacity);

    config.validate()?;
    Ok(CliCommand::Serve(config))
}

fn parse_derive_token_args<F>(args: &[String], get_env: F) -> Result<CliCommand, RelayError>
where
    F: Fn(&str) -> Option<String>,
{
    let mut room_id: Option<String> = None;
    let mut secret_val = get_env("CLIORA_RELAY_SECRET");
    let mut secret_file = get_env("CLIORA_RELAY_SECRET_FILE");

    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--help" | "-h" => return Ok(CliCommand::Help),
            "--room-id" => {
                room_id = Some(next_arg(args, &mut idx, "--room-id")?);
            }
            "--secret" => {
                secret_val = Some(next_arg(args, &mut idx, "--secret")?);
                secret_file = None;
            }
            "--secret-file" => {
                secret_file = Some(next_arg(args, &mut idx, "--secret-file")?);
                secret_val = None;
            }
            unknown => {
                return Err(RelayError::InvalidConfig(format!(
                    "unknown derive-token argument '{unknown}'"
                )));
            }
        }
        idx += 1;
    }

    let room_id = room_id.ok_or_else(|| {
        RelayError::InvalidConfig("derive-token requires --room-id <id>".to_owned())
    })?;
    validate_room_id(&room_id).map_err(|msg| RelayError::InvalidConfig(msg.to_owned()))?;

    let server_secret = if let Some(path) = secret_file {
        read_secret_file(Path::new(&path))?
    } else if let Some(secret) = secret_val {
        Zeroizing::new(secret.into_bytes())
    } else {
        return Err(RelayError::InvalidConfig(
            "derive-token requires --secret, --secret-file, or CLIORA_RELAY_SECRET".to_owned(),
        ));
    };

    if server_secret.is_empty() {
        return Err(RelayError::InvalidConfig(
            "server secret must not be empty".to_owned(),
        ));
    }

    Ok(CliCommand::DeriveToken {
        room_id,
        server_secret,
    })
}

fn next_arg(args: &[String], idx: &mut usize, flag: &str) -> Result<String, RelayError> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| RelayError::InvalidConfig(format!("missing value for {flag}")))
}

fn parse_usize_flag(args: &[String], idx: &mut usize, flag: &str) -> Result<usize, RelayError> {
    let raw = next_arg(args, idx, flag)?;
    raw.parse::<usize>()
        .map_err(|err| RelayError::InvalidConfig(format!("invalid {flag} '{raw}': {err}")))
}

fn parse_u64_flag(args: &[String], idx: &mut usize, flag: &str) -> Result<u64, RelayError> {
    let raw = next_arg(args, idx, flag)?;
    raw.parse::<u64>()
        .map_err(|err| RelayError::InvalidConfig(format!("invalid {flag} '{raw}': {err}")))
}

fn parse_env_usize<F>(get_env: &F, key: &str, default: usize) -> Result<usize, RelayError>
where
    F: Fn(&str) -> Option<String>,
{
    match get_env(key) {
        Some(raw) if !raw.is_empty() => raw
            .parse::<usize>()
            .map_err(|err| RelayError::InvalidConfig(format!("invalid {key}='{raw}': {err}"))),
        _ => Ok(default),
    }
}

fn parse_env_u64<F>(get_env: &F, key: &str, default: u64) -> Result<u64, RelayError>
where
    F: Fn(&str) -> Option<String>,
{
    match get_env(key) {
        Some(raw) if !raw.is_empty() => raw
            .parse::<u64>()
            .map_err(|err| RelayError::InvalidConfig(format!("invalid {key}='{raw}': {err}"))),
        _ => Ok(default),
    }
}

/// Usage text displayed for `--help`.
pub const CLI_USAGE: &str = "\
cliora-mobile-relay - Stateless E2EE WebSocket relay for Cliora mobile remote control

USAGE:
  cliora-mobile-relay [OPTIONS]
  cliora-mobile-relay derive-token --room-id <ID> [--secret <SECRET> | --secret-file <PATH>]

OPTIONS:
  --bind <ADDR>                 Bind address (env: CLIORA_RELAY_BIND, default: 0.0.0.0:8787)
  --secret <SECRET>             Master relay secret; derives per-room HMAC tokens
                                (env: CLIORA_RELAY_SECRET)
  --secret-file <PATH>          Read master relay secret from file (env: CLIORA_RELAY_SECRET_FILE)
  --token <TOKEN>               Static shared room token for all rooms (env: CLIORA_RELAY_TOKEN)
  --token-file <PATH>           Read static room token from file (env: CLIORA_RELAY_TOKEN_FILE)
  --max-frame-bytes <BYTES>     Max binary frame size, <= 8388608 (env: CLIORA_RELAY_MAX_FRAME_BYTES)
  --max-connections <N>         Max total concurrent WebSocket connections (default: 1024)
  --max-rooms <N>               Max concurrent active rooms (default: 256)
  --max-clients-per-room <N>    Max concurrent clients per room (default: 16)
  --heartbeat-secs <SECS>       Relay ping interval in seconds (default: 20)
  --timeout-secs <SECS>         Peer idle timeout in seconds (default: 60)
  --auth-timeout-secs <SECS>    Upgrade + registration timeout in seconds (default: 10)
  --clock-skew-secs <SECS>      Allowed Register timestamp skew in seconds (default: 300)
  --outbound-queue <N>          Per-connection bounded outbound frame queue (default: 256)
  -V, --version                 Print version and protocol identifier
  -h, --help                    Print this help message

ENDPOINTS:
  GET /healthz                  Health probe returning JSON stats (no room/client PII)
  GET /ws                       WebSocket endpoint for cliora-remote-v1 relay frames
";
