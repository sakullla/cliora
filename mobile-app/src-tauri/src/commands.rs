//! Tauri 2 Mobile IPC commands exposed to the companion React/TypeScript frontend (`mobile-app/src/`).

use std::collections::HashMap;

use mobile_protocol::{
    ConnectionState, DevicePlatform, EndpointCandidate, ErrorCode, OfflineOverviewCache,
    RpcRequest, RpcResponse,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::connection::{
    ClientError, ConnectionStatus, MobileConnectionManager, OverviewFetchResult, PairOutcome,
};
use crate::discovery::{apply_lan_route_update, discover_lan_hosts, DiscoveredLanHost};
use crate::storage::{
    detect_device_platform, unix_now_secs, DeviceIdentitySummary, HostListResponse,
    HostProfileSummary, MobileStorageStatus, ProfileBackupExportResult, ProfileBackupImportResult,
    StoreError,
};
use crate::sync::HostSyncCursors;
use crate::transport::{inspect_pairing_uri, PairingTicketPreview, TransportError};

/// Shared Tauri managed state wrapping [`MobileConnectionManager`].
pub struct MobileAppState {
    pub manager: MobileConnectionManager,
}

/// Structured IPC error serialized cleanly to the mobile WebView.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl From<ClientError> for CommandError {
    fn from(err: ClientError) -> Self {
        match err {
            ClientError::Rpc(payload) => Self {
                code: error_code_str(payload.code).to_owned(),
                message: payload.message,
                retryable: payload.retryable,
            },
            ClientError::Transport(TransportError::ProtocolVersionMismatch(msg)) => Self {
                code: "protocol_version_mismatch".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::Transport(TransportError::DeviceRevoked(msg)) => Self {
                code: "device_revoked".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::Transport(TransportError::HostOffline { reason, .. }) => Self {
                code: "host_offline".to_owned(),
                message: reason,
                retryable: true,
            },
            ClientError::Transport(TransportError::RelayAsTunnel) => Self {
                code: "relay_as_tunnel".to_owned(),
                message: TransportError::RelayAsTunnel.to_string(),
                retryable: false,
            },
            ClientError::Transport(TransportError::Unreachable { message, .. }) => Self {
                code: "reconnecting".to_owned(),
                message,
                retryable: true,
            },
            ClientError::Transport(TransportError::PairingRejected(payload)) => Self {
                code: error_code_str(payload.code).to_owned(),
                message: payload.message,
                retryable: false,
            },
            ClientError::Transport(TransportError::HandshakeRejected(payload)) => Self {
                code: error_code_str(payload.code).to_owned(),
                message: payload.message,
                retryable: false,
            },
            ClientError::Transport(TransportError::PairingExpired(msg)) => Self {
                code: "pairing_expired".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::Transport(TransportError::InvalidPairingUri(msg)) => Self {
                code: "pairing_invalid".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::NoActiveHost => Self {
                code: "no_active_host".to_owned(),
                message: "No paired desktop host selected".to_owned(),
                retryable: false,
            },
            ClientError::NotConnected(state) => Self {
                code: match state {
                    ConnectionState::HostOffline => "host_offline",
                    ConnectionState::SessionEnded => "session_ended",
                    _ => "reconnecting",
                }
                .to_owned(),
                message: format!("Not connected to desktop host ({state:?})"),
                retryable: true,
            },
            ClientError::RpcTimeout => Self {
                code: "rpc_timeout".to_owned(),
                message: "Desktop RPC request timed out".to_owned(),
                retryable: true,
            },
            ClientError::NoCachedOverview(host_id) => Self {
                code: "no_cached_overview".to_owned(),
                message: format!("No offline overview cache stored for host '{host_id}'"),
                retryable: false,
            },
            ClientError::Store(StoreError::InvalidEndpoints(msg)) => Self {
                code: "invalid_request".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::Store(StoreError::InvalidHostId(id)) => Self {
                code: "invalid_request".to_owned(),
                message: format!("Invalid host identifier: '{id}'"),
                retryable: false,
            },
            ClientError::Store(StoreError::HostNotFound(id)) => Self {
                code: "not_found".to_owned(),
                message: format!("Host '{id}' not found"),
                retryable: false,
            },
            ClientError::Store(StoreError::InvalidBackup(msg)) => Self {
                code: "invalid_request".to_owned(),
                message: msg,
                retryable: false,
            },
            ClientError::Store(StoreError::BackupAuthFailed(msg)) => Self {
                code: "unauthenticated".to_owned(),
                message: msg,
                retryable: false,
            },
            other => Self {
                code: "internal_error".to_owned(),
                message: other.to_string(),
                retryable: false,
            },
        }
    }
}

fn error_code_str(code: ErrorCode) -> &'static str {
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

/// Platform capability flags surfaced to the mobile companion UI for graceful degradation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCapabilities {
    pub platform: DevicePlatform,
    pub native_notifications: bool,
    pub camera_qr_scanner: bool,
    pub photo_picker: bool,
    pub lan_discovery: bool,
}

#[tauri::command]
pub fn mobile_get_device_identity(
    state: State<'_, MobileAppState>,
) -> Result<DeviceIdentitySummary, CommandError> {
    state.manager.device_identity_summary().map_err(Into::into)
}

#[tauri::command]
pub fn mobile_update_device_name(
    state: State<'_, MobileAppState>,
    name: String,
) -> Result<DeviceIdentitySummary, CommandError> {
    state
        .manager
        .store()
        .set_device_name(&name)
        .map_err(|err| CommandError::from(ClientError::Store(err)))
}

#[tauri::command]
pub fn mobile_inspect_pairing_uri(uri: String) -> Result<PairingTicketPreview, CommandError> {
    inspect_pairing_uri(&uri, unix_now_secs()).map_err(|err| {
        let code = match err {
            mobile_protocol::ProtocolError::ProtocolVersionMismatch { .. } => {
                "protocol_version_mismatch"
            }
            mobile_protocol::ProtocolError::PairingTicketExpired { .. } => "pairing_expired",
            _ => "pairing_invalid",
        };
        CommandError {
            code: code.to_owned(),
            message: err.to_string(),
            retryable: false,
        }
    })
}

#[tauri::command]
pub async fn mobile_pair_host(
    state: State<'_, MobileAppState>,
    uri: String,
    device_name: Option<String>,
) -> Result<PairOutcome, CommandError> {
    state
        .manager
        .pair_with_uri(&uri, device_name.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_list_hosts(
    state: State<'_, MobileAppState>,
) -> Result<HostListResponse, CommandError> {
    state.manager.list_hosts().map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_select_host(
    state: State<'_, MobileAppState>,
    host_id: String,
    auto_connect: Option<bool>,
) -> Result<ConnectionStatus, CommandError> {
    state
        .manager
        .select_host(&host_id, auto_connect.unwrap_or(true))
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_remove_host(
    state: State<'_, MobileAppState>,
    host_id: String,
) -> Result<HostListResponse, CommandError> {
    state
        .manager
        .remove_host(&host_id)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_update_host_endpoints(
    state: State<'_, MobileAppState>,
    host_id: String,
    endpoints: Vec<EndpointCandidate>,
) -> Result<HostProfileSummary, CommandError> {
    state
        .manager
        .update_host_endpoints(&host_id, endpoints)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_set_host_enabled(
    state: State<'_, MobileAppState>,
    host_id: String,
    enabled: bool,
) -> Result<HostProfileSummary, CommandError> {
    state
        .manager
        .set_host_enabled(&host_id, enabled)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_connect_enabled_hosts(
    state: State<'_, MobileAppState>,
) -> Result<HashMap<String, ConnectionStatus>, CommandError> {
    state
        .manager
        .connect_enabled_hosts()
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_connect(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
) -> Result<ConnectionStatus, CommandError> {
    match state.manager.connect_host(host_id.as_deref()).await {
        Ok(status) => Ok(status),
        Err(ClientError::Transport(
            TransportError::HostOffline { .. } | TransportError::Unreachable { .. },
        )) => Ok(match host_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(id) => state.manager.status_for_host(id),
            None => state.manager.status(),
        }),
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
pub async fn mobile_disconnect(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
) -> Result<ConnectionStatus, CommandError> {
    Ok(state.manager.disconnect_host(host_id.as_deref()).await)
}

#[tauri::command]
pub fn mobile_get_connection_status(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
) -> ConnectionStatus {
    match host_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => state.manager.status_for_host(id),
        None => state.manager.status(),
    }
}

#[tauri::command]
pub fn mobile_get_all_connection_statuses(
    state: State<'_, MobileAppState>,
) -> HashMap<String, ConnectionStatus> {
    state.manager.all_connection_statuses()
}

#[tauri::command]
pub fn mobile_get_session_connection_state(
    state: State<'_, MobileAppState>,
    session_id: String,
    host_id: Option<String>,
) -> Result<ConnectionState, CommandError> {
    state
        .manager
        .session_connection_state(&session_id, host_id.as_deref())
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_notify_foreground(
    state: State<'_, MobileAppState>,
) -> Result<ConnectionStatus, CommandError> {
    state.manager.notify_foreground().await.map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_send_rpc(
    state: State<'_, MobileAppState>,
    request: RpcRequest,
    host_id: Option<String>,
) -> Result<RpcResponse, CommandError> {
    state
        .manager
        .send_rpc_for_host(host_id.as_deref(), request)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_get_sync_cursors(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
) -> Result<HostSyncCursors, CommandError> {
    state
        .manager
        .sync_cursors(host_id.as_deref())
        .map_err(Into::into)
}

#[tauri::command]
pub async fn mobile_get_overview(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
    prefer_cache: Option<bool>,
) -> Result<OverviewFetchResult, CommandError> {
    state
        .manager
        .get_overview_with_cache(host_id.as_deref(), prefer_cache.unwrap_or(false))
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_get_cached_overview(
    state: State<'_, MobileAppState>,
    host_id: Option<String>,
) -> Result<Option<OfflineOverviewCache>, CommandError> {
    state
        .manager
        .get_cached_overview(host_id.as_deref())
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_set_notification_context(
    state: State<'_, MobileAppState>,
    context: crate::notifications::LocalNotificationContext,
) {
    state.manager.set_notification_context(context);
}

#[tauri::command]
pub fn mobile_dispatch_local_notification(
    state: State<'_, MobileAppState>,
    title: String,
    body: String,
    kind: Option<String>,
    session_id: Option<String>,
    session_kind: Option<String>,
    host_id: Option<String>,
) -> bool {
    state.manager.dispatch_local_notification(
        &title,
        &body,
        kind.as_deref(),
        session_id,
        session_kind.as_deref(),
        host_id.as_deref(),
    )
}

#[tauri::command]
pub fn mobile_native_capabilities() -> NativeCapabilities {
    let platform = detect_device_platform();
    let is_mobile = matches!(platform, DevicePlatform::Ios | DevicePlatform::Android);
    NativeCapabilities {
        platform,
        native_notifications: true,
        camera_qr_scanner: is_mobile,
        photo_picker: true,
        lan_discovery: true,
    }
}

#[tauri::command]
pub async fn mobile_discover_lan_hosts(
    state: State<'_, MobileAppState>,
    timeout_ms: Option<u64>,
) -> Result<Vec<DiscoveredLanHost>, CommandError> {
    let hosts = state
        .manager
        .list_hosts()
        .map_err(CommandError::from)?
        .hosts;
    tokio::task::spawn_blocking(move || discover_lan_hosts(&hosts, timeout_ms))
        .await
        .map_err(|err| CommandError {
            code: "internal_error".to_owned(),
            message: format!("LAN mDNS scan task failed: {err}"),
            retryable: true,
        })
}

#[tauri::command]
pub async fn mobile_apply_discovered_host_route(
    state: State<'_, MobileAppState>,
    host_id: String,
    ws_url: String,
) -> Result<HostProfileSummary, CommandError> {
    let list = state.manager.list_hosts().map_err(CommandError::from)?;
    let existing = list
        .hosts
        .into_iter()
        .find(|h| h.host_id == host_id)
        .ok_or_else(|| CommandError {
            code: "not_found".to_owned(),
            message: format!("Host '{host_id}' is not paired; complete QR/short-code pairing first"),
            retryable: false,
        })?;
    let updated = apply_lan_route_update(&existing.endpoints, &ws_url).map_err(|msg| CommandError {
        code: "invalid_request".to_owned(),
        message: msg,
        retryable: false,
    })?;
    state
        .manager
        .update_host_endpoints(&host_id, updated)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_export_profile_backup(
    state: State<'_, MobileAppState>,
    passphrase: String,
    preferences: Option<serde_json::Value>,
) -> Result<ProfileBackupExportResult, CommandError> {
    state
        .manager
        .store()
        .export_profile_backup_with(&passphrase, preferences)
        .map_err(|err| ClientError::Store(err).into())
}

#[tauri::command]
pub async fn mobile_import_profile_backup(
    state: State<'_, MobileAppState>,
    payload: String,
    passphrase: String,
) -> Result<ProfileBackupImportResult, CommandError> {
    state
        .manager
        .import_profile_backup(&payload, &passphrase)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub fn mobile_storage_status(
    state: State<'_, MobileAppState>,
) -> Result<MobileStorageStatus, CommandError> {
    state.manager.storage_status().map_err(Into::into)
}
