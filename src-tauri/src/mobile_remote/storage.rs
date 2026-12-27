//! Local-only SQLite v43 storage and `CredentialStore` persistence for Mobile Remote Control (ADR-2, ADR-6).
//!
//! All four tables (`remote_mobile_config`, `remote_mobile_devices`, `remote_notify_channels`,
//! `remote_mobile_audit`) are strictly local-only without `sync_outbox` triggers. Private keys,
//! relay room tokens, and notification channel secrets live exclusively in `CredentialStore`.

use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use mobile_protocol::{
    AuditEventKind, AuditOutcome, DevicePermission, DevicePlatform, ErrorCode, IdentityKeyPair,
    NotifyChannelKind, NotifyEventType, RemoteAuditEntry, TransportKind,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::credentials::CredentialStore;
use crate::database::Database;

pub const DEFAULT_BIND_PORT: u16 = 37219;
pub const CRED_HOST_IDENTITY: &str = "remote-ctrl-host-identity";
pub const CRED_RELAY_TOKEN: &str = "remote-ctrl-relay-token";
const EXT_CONFIG_SETTINGS_KEY: &str = "remote_mobile_ext_config_v1";
const SESSION_META_SETTINGS_KEY: &str = "remote_session_meta_v1";
const SESSION_PROFILES_SETTINGS_KEY: &str = "remote_session_profiles_v1";
pub const MAX_AUDIT_ENTRIES: usize = 500;
pub const AUDIT_RETENTION_SECS: i64 = 30 * 24 * 60 * 60;

pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

pub fn default_host_name() -> String {
    for key in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(64).collect();
            }
        }
    }
    #[cfg(unix)]
    if let Ok(content) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return trimmed.chars().take(64).collect();
        }
    }
    "Cliora Desktop".to_owned()
}

/// Persisted desktop remote control configuration (never carries private keys or tokens).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRemoteConfig {
    pub enabled: bool,
    pub bind_port: u16,
    pub keep_awake: bool,
    pub allow_persistent_rules: bool,
    pub host_name: String,
    pub host_id: String,
    pub host_pubkey_b64: String,
    pub tunnel_url: String,
    pub relay_url: String,
    pub relay_room_id: String,
    pub has_relay_token: bool,
    pub notify_always_external: bool,
    /// Optional companion PWA/Web base URL attached as desensitized deep-links (`?hostId=...&sessionId=...`)
    /// on Webhook/ntfy/Bark & Web Push notifications (R9).
    #[serde(default)]
    pub companion_entry_url: String,
    /// Enable self-hosted VAPID Web Push delivery to subscribed PWA browsers (R9).
    #[serde(default)]
    pub web_push_enabled: bool,
    /// Enable LAN mDNS/Bonjour service advertisement (`_cliora-remote._tcp.local.`) (R8).
    #[serde(default = "default_true")]
    pub mdns_enabled: bool,
    /// RFC 8292 VAPID contact URI (`https://...` or non-localhost `mailto:...`) (R8).
    #[serde(default = "default_vapid_subject")]
    pub vapid_subject: String,
    pub updated_at: u64,
}

impl Default for MobileRemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_port: DEFAULT_BIND_PORT,
            keep_awake: false,
            allow_persistent_rules: false,
            host_name: default_host_name(),
            host_id: String::new(),
            host_pubkey_b64: String::new(),
            tunnel_url: String::new(),
            relay_url: String::new(),
            relay_room_id: String::new(),
            has_relay_token: false,
            notify_always_external: false,
            companion_entry_url: String::new(),
            web_push_enabled: false,
            mdns_enabled: true,
            vapid_subject: default_vapid_subject(),
            updated_at: 0,
        }
    }
}

/// Partial update payload submitted from desktop Settings UI.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MobileRemoteConfigUpdate {
    pub enabled: Option<bool>,
    pub bind_port: Option<u16>,
    pub keep_awake: Option<bool>,
    pub allow_persistent_rules: Option<bool>,
    pub host_name: Option<String>,
    pub tunnel_url: Option<String>,
    pub relay_url: Option<String>,
    pub relay_room_id: Option<String>,
    /// `Some("")` clears the stored relay room token; `Some(non_empty)` updates it in `CredentialStore`; `None` leaves unchanged.
    pub relay_token: Option<String>,
    pub notify_always_external: Option<bool>,
    pub companion_entry_url: Option<String>,
    pub web_push_enabled: Option<bool>,
    pub mdns_enabled: Option<bool>,
    pub vapid_subject: Option<String>,
}

/// Local-only extended remote settings stored in `app_settings` (`remote_mobile_ext_config_v1`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtendedRemoteConfig {
    #[serde(default)]
    companion_entry_url: String,
    #[serde(default)]
    web_push_enabled: bool,
    #[serde(default = "default_true")]
    mdns_enabled: bool,
    #[serde(default = "default_vapid_subject")]
    vapid_subject: String,
}

impl Default for ExtendedRemoteConfig {
    fn default() -> Self {
        Self {
            companion_entry_url: String::new(),
            web_push_enabled: false,
            mdns_enabled: true,
            vapid_subject: default_vapid_subject(),
        }
    }
}

/// Persisted local-only session metadata managed by R6 (`AcpRenameSession` / `AcpSetArchived`).
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
    #[serde(default)]
    pub archived: bool,
    pub updated_at: u64,
}

/// Persisted paired mobile companion device metadata.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedDeviceRecord {
    pub device_id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub pubkey_b64: String,
    pub permission: DevicePermission,
    pub created_at: u64,
    pub last_seen_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_transport: Option<TransportKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
}

/// Persisted external offline notification channel (Webhook / ntfy / Bark).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyChannelRecord {
    pub channel_id: String,
    pub kind: NotifyChannelKind,
    pub name: String,
    pub endpoint_url: String,
    pub has_credential: bool,
    pub enabled: bool,
    pub events: Vec<NotifyEventType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sent_at: Option<u64>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyChannelDraft {
    #[serde(default)]
    pub channel_id: Option<String>,
    pub kind: NotifyChannelKind,
    pub name: String,
    pub endpoint_url: String,
    /// Optional Bearer/Authorization header value or secret stored exclusively in `CredentialStore`.
    /// `Some("")` clears existing credential; `Some(non_empty)` saves it; `None` keeps existing.
    #[serde(default)]
    pub credential: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub events: Vec<NotifyEventType>,
}

fn default_true() -> bool {
    true
}

fn default_vapid_subject() -> String {
    crate::mobile_remote::webpush::DEFAULT_VAPID_SUBJECT.to_owned()
}

fn notify_credential_id(channel_id: &str) -> String {
    let clean: String = channel_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        .take(96)
        .collect();
    format!("remote-ctrl-notify-{clean}")
}

fn permission_to_str(permission: DevicePermission) -> &'static str {
    match permission {
        DevicePermission::Readonly => "readonly",
        DevicePermission::Control => "control",
    }
}

fn permission_from_str(raw: &str) -> DevicePermission {
    match raw {
        "control" => DevicePermission::Control,
        _ => DevicePermission::Readonly,
    }
}

fn platform_to_str(platform: DevicePlatform) -> &'static str {
    match platform {
        DevicePlatform::Ios => "ios",
        DevicePlatform::Android => "android",
        DevicePlatform::Web => "web",
        DevicePlatform::Desktop => "desktop",
        DevicePlatform::Unknown => "unknown",
    }
}

fn platform_from_str(raw: &str) -> DevicePlatform {
    match raw {
        "ios" => DevicePlatform::Ios,
        "android" => DevicePlatform::Android,
        "web" => DevicePlatform::Web,
        "desktop" => DevicePlatform::Desktop,
        _ => DevicePlatform::Unknown,
    }
}

fn transport_to_str(transport: TransportKind) -> &'static str {
    match transport {
        TransportKind::Lan => "lan",
        TransportKind::Tailscale => "tailscale",
        TransportKind::Tunnel => "tunnel",
        TransportKind::Relay => "relay",
    }
}

fn transport_from_str(raw: &str) -> Option<TransportKind> {
    match raw {
        "lan" => Some(TransportKind::Lan),
        "tailscale" => Some(TransportKind::Tailscale),
        "tunnel" => Some(TransportKind::Tunnel),
        "relay" => Some(TransportKind::Relay),
        _ => None,
    }
}

fn channel_kind_to_str(kind: NotifyChannelKind) -> &'static str {
    match kind {
        NotifyChannelKind::Webhook => "webhook",
        NotifyChannelKind::Ntfy => "ntfy",
        NotifyChannelKind::Bark => "bark",
    }
}

fn channel_kind_from_str(raw: &str) -> NotifyChannelKind {
    match raw {
        "ntfy" => NotifyChannelKind::Ntfy,
        "bark" => NotifyChannelKind::Bark,
        _ => NotifyChannelKind::Webhook,
    }
}

fn audit_kind_to_str(kind: AuditEventKind) -> &'static str {
    match kind {
        AuditEventKind::Paired => "paired",
        AuditEventKind::PairRejected => "pair_rejected",
        AuditEventKind::Connected => "connected",
        AuditEventKind::Disconnected => "disconnected",
        AuditEventKind::PermissionChanged => "permission_changed",
        AuditEventKind::Revoked => "revoked",
        AuditEventKind::ApprovalSubmitted => "approval_submitted",
        AuditEventKind::CheckpointReverted => "checkpoint_reverted",
        AuditEventKind::HighRiskAction => "high_risk_action",
        AuditEventKind::ForbiddenRejected => "forbidden_rejected",
    }
}

fn audit_kind_from_str(raw: &str) -> AuditEventKind {
    match raw {
        "paired" => AuditEventKind::Paired,
        "pair_rejected" => AuditEventKind::PairRejected,
        "connected" => AuditEventKind::Connected,
        "disconnected" => AuditEventKind::Disconnected,
        "permission_changed" => AuditEventKind::PermissionChanged,
        "revoked" => AuditEventKind::Revoked,
        "approval_submitted" => AuditEventKind::ApprovalSubmitted,
        "checkpoint_reverted" => AuditEventKind::CheckpointReverted,
        "high_risk_action" => AuditEventKind::HighRiskAction,
        _ => AuditEventKind::ForbiddenRejected,
    }
}

fn audit_outcome_to_str(outcome: AuditOutcome) -> &'static str {
    match outcome {
        AuditOutcome::Allowed => "allowed",
        AuditOutcome::Denied => "denied",
        AuditOutcome::Failed => "failed",
    }
}

fn audit_outcome_from_str(raw: &str) -> AuditOutcome {
    match raw {
        "allowed" => AuditOutcome::Allowed,
        "denied" => AuditOutcome::Denied,
        _ => AuditOutcome::Failed,
    }
}

fn error_code_to_str(code: ErrorCode) -> &'static str {
    match code {
        ErrorCode::ProtocolVersionMismatch => "protocol_version_mismatch",
        ErrorCode::Unauthenticated => "unauthenticated",
        ErrorCode::DeviceRevoked => "device_revoked",
        ErrorCode::ServiceDisabled => "service_disabled",
        ErrorCode::PairingExpired => "pairing_expired",
        ErrorCode::PairingReplayed => "pairing_replayed",
        ErrorCode::PairingInvalid => "pairing_invalid",
        ErrorCode::ForbiddenReadOnly => "forbidden_read_only",
        ErrorCode::ForbiddenHighRiskLocked => "forbidden_high_risk_locked",
        ErrorCode::ForbiddenSecretRedline => "forbidden_secret_redline",
        ErrorCode::ForbiddenUnsupportedWrite => "forbidden_unsupported_write",
        ErrorCode::AlreadySettled => "already_settled",
        ErrorCode::NotFound => "not_found",
        ErrorCode::InvalidRequest => "invalid_request",
        ErrorCode::SessionEnded => "session_ended",
        ErrorCode::HostOffline => "host_offline",
        ErrorCode::Conflict => "conflict",
        ErrorCode::UnsupportedCapability => "unsupported_capability",
        ErrorCode::InternalError => "internal_error",
    }
}

fn error_code_from_str(raw: &str) -> Option<ErrorCode> {
    match raw {
        "protocol_version_mismatch" => Some(ErrorCode::ProtocolVersionMismatch),
        "unauthenticated" => Some(ErrorCode::Unauthenticated),
        "device_revoked" => Some(ErrorCode::DeviceRevoked),
        "service_disabled" => Some(ErrorCode::ServiceDisabled),
        "pairing_expired" => Some(ErrorCode::PairingExpired),
        "pairing_replayed" => Some(ErrorCode::PairingReplayed),
        "pairing_invalid" => Some(ErrorCode::PairingInvalid),
        "forbidden_read_only" => Some(ErrorCode::ForbiddenReadOnly),
        "forbidden_high_risk_locked" => Some(ErrorCode::ForbiddenHighRiskLocked),
        "forbidden_secret_redline" => Some(ErrorCode::ForbiddenSecretRedline),
        "forbidden_unsupported_write" => Some(ErrorCode::ForbiddenUnsupportedWrite),
        "already_settled" => Some(ErrorCode::AlreadySettled),
        "not_found" => Some(ErrorCode::NotFound),
        "invalid_request" => Some(ErrorCode::InvalidRequest),
        "session_ended" => Some(ErrorCode::SessionEnded),
        "host_offline" => Some(ErrorCode::HostOffline),
        "conflict" => Some(ErrorCode::Conflict),
        "unsupported_capability" => Some(ErrorCode::UnsupportedCapability),
        "internal_error" => Some(ErrorCode::InternalError),
        _ => None,
    }
}

pub fn load_config(db: &Database) -> Result<MobileRemoteConfig, String> {
    db.with_connection(|conn| {
        let ext: ExtendedRemoteConfig = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [EXT_CONFIG_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let resolved_vapid_subject =
            crate::mobile_remote::webpush::normalize_and_validate_vapid_subject(&ext.vapid_subject)
                .unwrap_or_else(|_| default_vapid_subject());

        let row = conn
            .query_row(
                "SELECT enabled, bind_port, keep_awake, allow_persistent_rules, host_name,
                        host_id, host_pubkey_b64, tunnel_url, relay_url, relay_room_id,
                        relay_token_credential_id, notify_always_external, updated_at
                 FROM remote_mobile_config WHERE singleton = 1",
                [],
                |row| {
                    let port: i64 = row.get(1)?;
                    let host_name: String = row.get(4)?;
                    let cred_id: String = row.get(10)?;
                    Ok(MobileRemoteConfig {
                        enabled: row.get::<_, i64>(0)? != 0,
                        bind_port: u16::try_from(port).unwrap_or(DEFAULT_BIND_PORT),
                        keep_awake: row.get::<_, i64>(2)? != 0,
                        allow_persistent_rules: row.get::<_, i64>(3)? != 0,
                        host_name: if host_name.trim().is_empty() {
                            default_host_name()
                        } else {
                            host_name
                        },
                        host_id: row.get(5)?,
                        host_pubkey_b64: row.get(6)?,
                        tunnel_url: row.get(7)?,
                        relay_url: row.get(8)?,
                        relay_room_id: row.get(9)?,
                        has_relay_token: !cred_id.trim().is_empty(),
                        notify_always_external: row.get::<_, i64>(11)? != 0,
                        companion_entry_url: ext.companion_entry_url.clone(),
                        web_push_enabled: ext.web_push_enabled,
                        mdns_enabled: ext.mdns_enabled,
                        vapid_subject: resolved_vapid_subject.clone(),
                        updated_at: u64::try_from(row.get::<_, i64>(12)?).unwrap_or(0),
                    })
                },
            )
            .optional()
            .map_err(|err| format!("无法读取手机远程控制配置：{err}"))?;
        Ok(row.unwrap_or_else(|| MobileRemoteConfig {
            companion_entry_url: ext.companion_entry_url,
            web_push_enabled: ext.web_push_enabled,
            mdns_enabled: ext.mdns_enabled,
            vapid_subject: resolved_vapid_subject,
            ..Default::default()
        }))
    })
}

pub fn save_config(
    db: &Database,
    creds: &dyn CredentialStore,
    update: MobileRemoteConfigUpdate,
) -> Result<MobileRemoteConfig, String> {
    let mut cfg = load_config(db)?;
    if let Some(enabled) = update.enabled {
        cfg.enabled = enabled;
    }
    if let Some(port) = update.bind_port {
        if port < 1024 {
            return Err("监听端口必须大于等于 1024".into());
        }
        cfg.bind_port = port;
    }
    if let Some(keep_awake) = update.keep_awake {
        cfg.keep_awake = keep_awake;
    }
    if let Some(allow) = update.allow_persistent_rules {
        cfg.allow_persistent_rules = allow;
    }
    if let Some(host_name) = update.host_name {
        let trimmed = host_name.trim();
        cfg.host_name = if trimmed.is_empty() {
            default_host_name()
        } else {
            trimmed.chars().take(64).collect()
        };
    }
    if let Some(tunnel_url) = update.tunnel_url {
        let trimmed = tunnel_url.trim().to_owned();
        if !trimmed.is_empty() {
            validate_ws_or_http_url(&trimmed, "外部隧道地址")?;
        }
        cfg.tunnel_url = trimmed;
    }
    if let Some(relay_url) = update.relay_url {
        let trimmed = relay_url.trim().to_owned();
        if !trimmed.is_empty() {
            validate_ws_or_http_url(&trimmed, "自托管中继地址")?;
        }
        cfg.relay_url = trimmed;
    }
    if let Some(relay_room_id) = update.relay_room_id {
        let trimmed = relay_room_id.trim();
        if trimmed.len() > 128 {
            return Err("中继房间 ID 过长（上限 128 字符）".into());
        }
        cfg.relay_room_id = trimmed.to_owned();
    }
    if let Some(notify_always) = update.notify_always_external {
        cfg.notify_always_external = notify_always;
    }
    if let Some(entry_url) = update.companion_entry_url {
        let trimmed = entry_url.trim().to_owned();
        if !trimmed.is_empty() {
            validate_http_url(&trimmed, "伴侣端入口 URL")?;
        }
        cfg.companion_entry_url = trimmed;
    }
    if let Some(wp) = update.web_push_enabled {
        cfg.web_push_enabled = wp;
    }
    if let Some(mdns) = update.mdns_enabled {
        cfg.mdns_enabled = mdns;
    }
    if let Some(subject) = update.vapid_subject {
        cfg.vapid_subject =
            crate::mobile_remote::webpush::normalize_and_validate_vapid_subject(&subject)?;
    }

    let mut relay_cred_id = if cfg.has_relay_token {
        CRED_RELAY_TOKEN.to_owned()
    } else {
        String::new()
    };
    if let Some(token) = update.relay_token {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            let _ = creds.delete(CRED_RELAY_TOKEN);
            relay_cred_id.clear();
            cfg.has_relay_token = false;
        } else {
            creds.put(CRED_RELAY_TOKEN, trimmed)?;
            relay_cred_id = CRED_RELAY_TOKEN.to_owned();
            cfg.has_relay_token = true;
        }
    }

    cfg.updated_at = unix_now_secs();
    persist_config_row(db, &cfg, &relay_cred_id)?;
    Ok(cfg)
}

fn persist_config_row(
    db: &Database,
    cfg: &MobileRemoteConfig,
    relay_cred_id: &str,
) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO remote_mobile_config (
                singleton, enabled, bind_port, keep_awake, allow_persistent_rules,
                host_name, host_id, host_pubkey_b64, tunnel_url, relay_url,
                relay_room_id, relay_token_credential_id, notify_always_external, updated_at
             ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(singleton) DO UPDATE SET
                enabled = excluded.enabled,
                bind_port = excluded.bind_port,
                keep_awake = excluded.keep_awake,
                allow_persistent_rules = excluded.allow_persistent_rules,
                host_name = excluded.host_name,
                host_id = excluded.host_id,
                host_pubkey_b64 = excluded.host_pubkey_b64,
                tunnel_url = excluded.tunnel_url,
                relay_url = excluded.relay_url,
                relay_room_id = excluded.relay_room_id,
                relay_token_credential_id = excluded.relay_token_credential_id,
                notify_always_external = excluded.notify_always_external,
                updated_at = excluded.updated_at",
            params![
                i64::from(cfg.enabled),
                i64::from(cfg.bind_port),
                i64::from(cfg.keep_awake),
                i64::from(cfg.allow_persistent_rules),
                cfg.host_name,
                cfg.host_id,
                cfg.host_pubkey_b64,
                cfg.tunnel_url,
                cfg.relay_url,
                cfg.relay_room_id,
                relay_cred_id,
                i64::from(cfg.notify_always_external),
                i64::try_from(cfg.updated_at).unwrap_or(0),
            ],
        )
        .map_err(|err| format!("无法保存手机远程控制配置：{err}"))?;
        let ext = ExtendedRemoteConfig {
            companion_entry_url: cfg.companion_entry_url.clone(),
            web_push_enabled: cfg.web_push_enabled,
            mdns_enabled: cfg.mdns_enabled,
            vapid_subject: cfg.vapid_subject.clone(),
        };
        if let Ok(ext_json) = serde_json::to_string(&ext) {
            conn.execute(
                "INSERT INTO app_settings(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![EXT_CONFIG_SETTINGS_KEY, ext_json],
            )
            .map_err(|err| format!("无法保存扩展远程控制配置：{err}"))?;
        }
        Ok(())
    })?;
    crate::mobile_remote::authz::invalidate_policy_cache();
    Ok(())
}

/// Ensure a persistent Ed25519 host identity exists in `CredentialStore` and its public metadata is cached in SQLite.
pub fn ensure_host_identity(
    db: &Database,
    creds: &dyn CredentialStore,
) -> Result<(IdentityKeyPair, MobileRemoteConfig), String> {
    let keypair = match creds.lookup(CRED_HOST_IDENTITY)? {
        Some(secret_b64) => IdentityKeyPair::from_secret_b64(secret_b64.trim())
            .map_err(|err| format!("本机远程身份密钥格式损坏：{err}"))?,
        None => {
            let generated = IdentityKeyPair::generate()
                .map_err(|err| format!("无法生成本机远程身份密钥：{err}"))?;
            let secret_b64 = generated.to_secret_b64();
            creds.put(CRED_HOST_IDENTITY, secret_b64.as_str())?;
            generated
        }
    };

    let pub_id = keypair.public_identity();
    let mut cfg = load_config(db)?;
    let expected_id = pub_id.host_id();
    let expected_pub = pub_id.to_b64();
    if cfg.host_id != expected_id || cfg.host_pubkey_b64 != expected_pub {
        cfg.host_id = expected_id;
        cfg.host_pubkey_b64 = expected_pub;
        if cfg.updated_at == 0 {
            cfg.updated_at = unix_now_secs();
        }
        let cred_id = if cfg.has_relay_token {
            CRED_RELAY_TOKEN
        } else {
            ""
        };
        persist_config_row(db, &cfg, cred_id)?;
    }
    Ok((keypair, cfg))
}

/// Zeroizing relay room token material loaded from `CredentialStore`.
pub struct RelayRoomToken {
    pub bytes: Zeroizing<Vec<u8>>,
    pub b64: Zeroizing<String>,
}

/// Minimum decoded byte length before treating a configured relay token as Base64-encoded
/// raw key bytes rather than a raw UTF-8 passphrase. Matches
/// `mobile-relay/src/config.rs::MIN_DECODED_B64_TOKEN_LEN` (16 bytes) so 4-char-aligned
/// alphanumeric passphrases shorter than 22 chars (e.g. `"cliorarelaytoken"`) are not
/// unexpectedly Base64-decoded into shorter bytes that fail HMAC auth on the relay.
const MIN_DECODED_B64_TOKEN_LEN: usize = 16;

/// Load the relay room token bytes from `CredentialStore` if configured.
/// Supports either base64-encoded tokens decoding to at least 16 raw bytes (matching
/// `cliora-mobile-relay`'s `derive_room_token_b64` and `MIN_DECODED_B64_TOKEN_LEN`)
/// or raw UTF-8 shared token strings.
pub fn load_relay_room_token(
    creds: &dyn CredentialStore,
) -> Result<Option<RelayRoomToken>, String> {
    let Some(raw) = creds.lookup(CRED_RELAY_TOKEN)? else {
        return Ok(None);
    };
    let trimmed = raw.trim().to_owned();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let token_bytes = match B64_STD.decode(&trimmed) {
        Ok(decoded) if decoded.len() >= MIN_DECODED_B64_TOKEN_LEN => decoded,
        _ => trimmed.as_bytes().to_vec(),
    };
    let token_b64 = B64_STD.encode(&token_bytes);
    Ok(Some(RelayRoomToken {
        bytes: Zeroizing::new(token_bytes),
        b64: Zeroizing::new(token_b64),
    }))
}

fn validate_ws_or_http_url(raw: &str, label: &str) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|_| format!("{label}不是合法 URL"))?;
    if !matches!(parsed.scheme(), "ws" | "wss" | "http" | "https") {
        return Err(format!("{label}仅支持 ws/wss/http/https 协议"));
    }
    if parsed.host_str().is_none() {
        return Err(format!("{label}缺少主机名"));
    }
    Ok(())
}

fn validate_http_url(raw: &str, label: &str) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|_| format!("{label}不是合法 URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("{label}仅支持 http/https 协议"));
    }
    if parsed.host_str().is_none() {
        return Err(format!("{label}缺少主机名"));
    }
    Ok(())
}

// --- Local-only Session Maintenance Metadata (R6) & Permission Profile Cache (R14) ---

pub fn load_all_session_meta(
    db: &Database,
) -> std::collections::BTreeMap<String, RemoteSessionMeta> {
    db.with_read_connection(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [SESSION_META_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .unwrap_or(None);
        Ok(raw
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    })
    .unwrap_or_default()
}

pub fn get_session_meta(db: &Database, session_id: &str) -> Option<RemoteSessionMeta> {
    load_all_session_meta(db).remove(session_id)
}

fn save_all_session_meta(
    db: &Database,
    map: &std::collections::BTreeMap<String, RemoteSessionMeta>,
) -> Result<(), String> {
    let json = serde_json::to_string(map)
        .map_err(|err| format!("序列化会话元数据失败：{err}"))?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings(key, value) VALUES(?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SESSION_META_SETTINGS_KEY, json],
        )
        .map(|_| ())
        .map_err(|err| format!("保存会话元数据失败：{err}"))
    })
}

pub fn set_session_custom_title(
    db: &Database,
    session_id: &str,
    raw_title: &str,
) -> Result<RemoteSessionMeta, String> {
    let clean: String = raw_title
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(120)
        .collect();
    let mut map = load_all_session_meta(db);
    let entry = map.entry(session_id.to_owned()).or_default();
    entry.custom_title = (!clean.is_empty()).then_some(clean);
    entry.updated_at = unix_now_secs();
    let result = entry.clone();
    if result.custom_title.is_none() && !result.archived {
        map.remove(session_id);
    }
    save_all_session_meta(db, &map)?;
    Ok(result)
}

pub fn set_session_archived(
    db: &Database,
    session_id: &str,
    archived: bool,
) -> Result<RemoteSessionMeta, String> {
    let mut map = load_all_session_meta(db);
    let entry = map.entry(session_id.to_owned()).or_default();
    entry.archived = archived;
    entry.updated_at = unix_now_secs();
    let result = entry.clone();
    if result.custom_title.is_none() && !result.archived {
        map.remove(session_id);
    }
    save_all_session_meta(db, &map)?;
    Ok(result)
}

pub fn load_session_permission_profile(
    db: &Database,
    session_id: &str,
) -> Option<mobile_protocol::RemotePermissionProfile> {
    db.with_read_connection(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [SESSION_PROFILES_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .unwrap_or(None);
        let map: std::collections::BTreeMap<String, mobile_protocol::RemotePermissionProfile> =
            raw.and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
        Ok(map.get(session_id).copied())
    })
    .ok()
    .flatten()
}

pub fn save_session_permission_profile(
    db: &Database,
    session_id: &str,
    profile: mobile_protocol::RemotePermissionProfile,
) -> Result<(), String> {
    db.with_connection(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [SESSION_PROFILES_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .unwrap_or(None);
        let mut map: std::collections::BTreeMap<String, mobile_protocol::RemotePermissionProfile> =
            raw.and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
        map.insert(session_id.to_owned(), profile);
        let text = serde_json::to_string(&map)
            .map_err(|err| format!("序列化会话权限档位失败：{err}"))?;
        conn.execute(
            "INSERT INTO app_settings(key, value) VALUES(?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SESSION_PROFILES_SETTINGS_KEY, text],
        )
        .map(|_| ())
        .map_err(|err| format!("保存会话权限档位失败：{err}"))
    })
}

// --- Paired Devices CRUD ---

pub fn upsert_paired_device(db: &Database, device: &PairedDeviceRecord) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO remote_mobile_devices (
                device_id, name, platform, pubkey_b64, permission_level,
                created_at, last_seen_at, last_transport, revoked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(device_id) DO UPDATE SET
                name = excluded.name,
                platform = excluded.platform,
                pubkey_b64 = excluded.pubkey_b64,
                permission_level = excluded.permission_level,
                last_seen_at = excluded.last_seen_at,
                last_transport = excluded.last_transport,
                revoked_at = excluded.revoked_at",
            params![
                device.device_id,
                device.name,
                platform_to_str(device.platform),
                device.pubkey_b64,
                permission_to_str(device.permission),
                i64::try_from(device.created_at).unwrap_or(0),
                i64::try_from(device.last_seen_at).unwrap_or(0),
                device.last_transport.map(transport_to_str),
                device.revoked_at.and_then(|v| i64::try_from(v).ok()),
            ],
        )
        .map_err(|err| format!("无法保存配对设备：{err}"))?;
        Ok(())
    })?;
    crate::mobile_remote::authz::invalidate_policy_cache();
    Ok(())
}

pub fn get_device(db: &Database, device_id: &str) -> Result<Option<PairedDeviceRecord>, String> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT device_id, name, platform, pubkey_b64, permission_level,
                    created_at, last_seen_at, last_transport, revoked_at
             FROM remote_mobile_devices WHERE device_id = ?1",
            params![device_id],
            row_to_device,
        )
        .optional()
        .map_err(|err| format!("无法查询配对设备：{err}"))
    })
}

pub fn list_devices(
    db: &Database,
    include_revoked: bool,
) -> Result<Vec<PairedDeviceRecord>, String> {
    db.with_connection(|conn| {
        let sql = if include_revoked {
            "SELECT device_id, name, platform, pubkey_b64, permission_level,
                    created_at, last_seen_at, last_transport, revoked_at
             FROM remote_mobile_devices
             ORDER BY revoked_at IS NOT NULL ASC, last_seen_at DESC, device_id ASC"
        } else {
            "SELECT device_id, name, platform, pubkey_b64, permission_level,
                    created_at, last_seen_at, last_transport, revoked_at
             FROM remote_mobile_devices
             WHERE revoked_at IS NULL
             ORDER BY last_seen_at DESC, device_id ASC"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|err| format!("无法读取配对设备列表：{err}"))?;
        let rows = stmt
            .query_map([], row_to_device)
            .map_err(|err| format!("无法读取配对设备列表：{err}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|err| format!("无法解析配对设备：{err}"))?);
        }
        Ok(out)
    })
}

fn row_to_device(row: &rusqlite::Row<'_>) -> rusqlite::Result<PairedDeviceRecord> {
    let platform_str: String = row.get(2)?;
    let perm_str: String = row.get(4)?;
    let transport_str: Option<String> = row.get(7)?;
    let revoked: Option<i64> = row.get(8)?;
    Ok(PairedDeviceRecord {
        device_id: row.get(0)?,
        name: row.get(1)?,
        platform: platform_from_str(&platform_str),
        pubkey_b64: row.get(3)?,
        permission: permission_from_str(&perm_str),
        created_at: u64::try_from(row.get::<_, i64>(5)?).unwrap_or(0),
        last_seen_at: u64::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
        last_transport: transport_str.as_deref().and_then(transport_from_str),
        revoked_at: revoked.and_then(|v| u64::try_from(v).ok()),
    })
}

pub fn set_device_permission(
    db: &Database,
    device_id: &str,
    permission: DevicePermission,
) -> Result<PairedDeviceRecord, String> {
    db.with_connection(|conn| {
        let updated = conn
            .execute(
                "UPDATE remote_mobile_devices
                 SET permission_level = ?1
                 WHERE device_id = ?2 AND revoked_at IS NULL",
                params![permission_to_str(permission), device_id],
            )
            .map_err(|err| format!("无法更新设备权限：{err}"))?;
        if updated == 0 {
            return Err("设备不存在或已被吊销".into());
        }
        Ok(())
    })?;
    crate::mobile_remote::authz::invalidate_policy_cache();
    get_device(db, device_id)?.ok_or_else(|| "设备不存在".into())
}

pub fn touch_device_seen(
    db: &Database,
    device_id: &str,
    transport: TransportKind,
    now: u64,
) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE remote_mobile_devices
             SET last_seen_at = ?1, last_transport = ?2
             WHERE device_id = ?3",
            params![
                i64::try_from(now).unwrap_or(0),
                transport_to_str(transport),
                device_id
            ],
        )
        .map_err(|err| format!("无法更新设备活跃时间：{err}"))?;
        Ok(())
    })
}

pub fn revoke_device(db: &Database, device_id: &str, now: u64) -> Result<PairedDeviceRecord, String> {
    db.with_connection(|conn| {
        let updated = conn
            .execute(
                "UPDATE remote_mobile_devices
                 SET revoked_at = ?1
                 WHERE device_id = ?2 AND revoked_at IS NULL",
                params![i64::try_from(now).unwrap_or(0), device_id],
            )
            .map_err(|err| format!("无法吊销设备：{err}"))?;
        if updated == 0 {
            return Err("设备不存在或已被吊销".into());
        }
        Ok(())
    })?;
    crate::mobile_remote::authz::invalidate_policy_cache();
    get_device(db, device_id)?.ok_or_else(|| "设备不存在".into())
}

// --- Notification Channels CRUD ---

pub fn list_notify_channels(db: &Database) -> Result<Vec<NotifyChannelRecord>, String> {
    db.with_connection(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, kind, name, endpoint_url, credential_id, enabled,
                        events_json, last_status, last_error, last_sent_at, created_at
                 FROM remote_notify_channels
                 ORDER BY created_at DESC, channel_id ASC",
            )
            .map_err(|err| format!("无法读取通知通道列表：{err}"))?;
        let rows = stmt
            .query_map([], row_to_notify_channel)
            .map_err(|err| format!("无法读取通知通道列表：{err}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|err| format!("无法解析通知通道：{err}"))?);
        }
        Ok(out)
    })
}

pub fn get_notify_channel(
    db: &Database,
    channel_id: &str,
) -> Result<Option<(NotifyChannelRecord, Option<String>)>, String> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT channel_id, kind, name, endpoint_url, credential_id, enabled,
                    events_json, last_status, last_error, last_sent_at, created_at
             FROM remote_notify_channels WHERE channel_id = ?1",
            params![channel_id],
            |row| {
                let cred_id: Option<String> = row.get(4)?;
                let record = row_to_notify_channel(row)?;
                Ok((record, cred_id))
            },
        )
        .optional()
        .map_err(|err| format!("无法读取通知通道：{err}"))
    })
}

fn row_to_notify_channel(row: &rusqlite::Row<'_>) -> rusqlite::Result<NotifyChannelRecord> {
    let kind_str: String = row.get(1)?;
    let cred_id: Option<String> = row.get(4)?;
    let events_json: String = row.get(6)?;
    let events: Vec<NotifyEventType> = serde_json::from_str(&events_json).unwrap_or_default();
    let last_sent: Option<i64> = row.get(9)?;
    Ok(NotifyChannelRecord {
        channel_id: row.get(0)?,
        kind: channel_kind_from_str(&kind_str),
        name: row.get(2)?,
        endpoint_url: row.get(3)?,
        has_credential: cred_id.as_deref().is_some_and(|id| !id.trim().is_empty()),
        enabled: row.get::<_, i64>(5)? != 0,
        events,
        last_status: row.get(7)?,
        last_error: row.get(8)?,
        last_sent_at: last_sent.and_then(|v| u64::try_from(v).ok()),
        created_at: u64::try_from(row.get::<_, i64>(10)?).unwrap_or(0),
    })
}

pub fn save_notify_channel(
    db: &Database,
    creds: &dyn CredentialStore,
    draft: NotifyChannelDraft,
) -> Result<NotifyChannelRecord, String> {
    let name = draft.name.trim().to_owned();
    if name.is_empty() {
        return Err("通知通道名称不能为空".into());
    }
    let endpoint_url = draft.endpoint_url.trim().to_owned();
    let parsed = url::Url::parse(&endpoint_url).map_err(|_| "通知通道 URL 无效")?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("通知通道仅支持 http 或 https 地址".into());
    }

    let channel_id = draft
        .channel_id
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let existing = get_notify_channel(db, &channel_id)?;
    let mut cred_id = existing.as_ref().and_then(|(_, cid)| cid.clone());
    if let Some(secret) = draft.credential {
        let trimmed = secret.trim();
        let target_cred_id = notify_credential_id(&channel_id);
        if trimmed.is_empty() {
            if let Some(old) = &cred_id {
                let _ = creds.delete(old);
            }
            cred_id = None;
        } else {
            creds.put(&target_cred_id, trimmed)?;
            cred_id = Some(target_cred_id);
        }
    }

    let events = if draft.events.is_empty() {
        vec![
            NotifyEventType::Approval,
            NotifyEventType::Answer,
            NotifyEventType::SecretDesktopOnly,
            NotifyEventType::Failure,
        ]
    } else {
        draft.events
    };
    let events_json =
        serde_json::to_string(&events).map_err(|err| format!("无法序列化通知事件列表：{err}"))?;
    let created_at = existing
        .as_ref()
        .map(|(rec, _)| rec.created_at)
        .unwrap_or_else(unix_now_secs);

    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO remote_notify_channels (
                channel_id, kind, name, endpoint_url, credential_id,
                enabled, events_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(channel_id) DO UPDATE SET
                kind = excluded.kind,
                name = excluded.name,
                endpoint_url = excluded.endpoint_url,
                credential_id = excluded.credential_id,
                enabled = excluded.enabled,
                events_json = excluded.events_json",
            params![
                channel_id,
                channel_kind_to_str(draft.kind),
                name,
                endpoint_url,
                cred_id,
                i64::from(draft.enabled),
                events_json,
                i64::try_from(created_at).unwrap_or(0),
            ],
        )
        .map_err(|err| format!("无法保存通知通道：{err}"))?;
        Ok(())
    })?;

    Ok(get_notify_channel(db, &channel_id)?
        .map(|(rec, _)| rec)
        .expect("saved notify channel exists"))
}

pub fn delete_notify_channel(
    db: &Database,
    creds: &dyn CredentialStore,
    channel_id: &str,
) -> Result<(), String> {
    if let Some((_, Some(cred_id))) = get_notify_channel(db, channel_id)? {
        let _ = creds.delete(&cred_id);
    }
    db.with_connection(|conn| {
        conn.execute(
            "DELETE FROM remote_notify_channels WHERE channel_id = ?1",
            params![channel_id],
        )
        .map_err(|err| format!("无法删除通知通道：{err}"))?;
        Ok(())
    })
}

pub fn record_notify_result(
    db: &Database,
    channel_id: &str,
    status: &str,
    error: Option<&str>,
    sent_at: u64,
) -> Result<(), String> {
    let clamped_error = error.map(|msg| msg.chars().take(240).collect::<String>());
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE remote_notify_channels
             SET last_status = ?1, last_error = ?2, last_sent_at = ?3
             WHERE channel_id = ?4",
            params![
                status,
                clamped_error,
                i64::try_from(sent_at).unwrap_or(0),
                channel_id
            ],
        )
        .map_err(|err| format!("无法记录通知送达状态：{err}"))?;
        Ok(())
    })
}

pub fn load_notify_channel_credential(
    db: &Database,
    creds: &dyn CredentialStore,
    channel_id: &str,
) -> Result<Option<Zeroizing<String>>, String> {
    let Some((_, Some(cred_id))) = get_notify_channel(db, channel_id)? else {
        return Ok(None);
    };
    Ok(creds.lookup(&cred_id)?.map(Zeroizing::new))
}

// --- Audit Trail (bounded 500 entries / 30 days) ---

pub fn prune_audit(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    cliora_storage::prune_mobile_remote_audit(conn, now)
}

#[allow(clippy::too_many_arguments)]
pub fn record_audit(
    db: &Database,
    event_kind: AuditEventKind,
    outcome: AuditOutcome,
    device_id: Option<&str>,
    device_name: Option<&str>,
    transport: Option<TransportKind>,
    action: Option<&str>,
    session_id: Option<&str>,
    reason_code: Option<ErrorCode>,
) -> Result<RemoteAuditEntry, String> {
    let entry = RemoteAuditEntry {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp: unix_now_secs(),
        event_kind,
        outcome,
        device_id: device_id.map(|s| s.chars().take(64).collect()),
        device_name: device_name.map(|s| s.chars().take(64).collect()),
        transport,
        action: action.map(|s| s.chars().take(80).collect()),
        session_id: session_id.map(|s| s.chars().take(96).collect()),
        reason_code,
    };
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO remote_mobile_audit (
                id, timestamp, event_kind, outcome, device_id, device_name,
                transport, action, session_id, reason_code
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                entry.id,
                i64::try_from(entry.timestamp).unwrap_or(0),
                audit_kind_to_str(entry.event_kind),
                audit_outcome_to_str(entry.outcome),
                entry.device_id,
                entry.device_name,
                entry.transport.map(transport_to_str),
                entry.action,
                entry.session_id,
                entry.reason_code.map(error_code_to_str),
            ],
        )
        .map_err(|err| format!("无法写入远程控制审计记录：{err}"))?;
        let _ = prune_audit(conn, i64::try_from(entry.timestamp).unwrap_or(0));
        Ok(())
    })?;
    Ok(entry)
}

pub fn list_audit(db: &Database, limit: u32) -> Result<Vec<RemoteAuditEntry>, String> {
    let capped = limit.clamp(1, MAX_AUDIT_ENTRIES as u32);
    db.with_connection(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, timestamp, event_kind, outcome, device_id, device_name,
                        transport, action, session_id, reason_code
                 FROM remote_mobile_audit
                 ORDER BY timestamp DESC, id DESC
                 LIMIT ?1",
            )
            .map_err(|err| format!("无法读取远程控制审计日志：{err}"))?;
        let rows = stmt
            .query_map(params![i64::from(capped)], |row| {
                let kind_str: String = row.get(2)?;
                let outcome_str: String = row.get(3)?;
                let transport_str: Option<String> = row.get(6)?;
                let reason_str: Option<String> = row.get(9)?;
                Ok(RemoteAuditEntry {
                    id: row.get(0)?,
                    timestamp: u64::try_from(row.get::<_, i64>(1)?).unwrap_or(0),
                    event_kind: audit_kind_from_str(&kind_str),
                    outcome: audit_outcome_from_str(&outcome_str),
                    device_id: row.get(4)?,
                    device_name: row.get(5)?,
                    transport: transport_str.as_deref().and_then(transport_from_str),
                    action: row.get(7)?,
                    session_id: row.get(8)?,
                    reason_code: reason_str.as_deref().and_then(error_code_from_str),
                })
            })
            .map_err(|err| format!("无法读取远程控制审计日志：{err}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|err| format!("无法解析远程控制审计日志：{err}"))?);
        }
        Ok(out)
    })
}
