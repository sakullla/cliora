//! Central backend-authoritative authorization gate and audit logger (R10, R11, ADR-6).
//!
//! Enforces:
//! - Service disabled / device revoked -> immediate rejection + audit
//! - `readonly` device -> read-only RPCs only; all writes rejected + audited
//! - `control` device -> workbench controls allowed; persistent rules / `autoApprove` / YOLO
//!   locked by default until desktop explicitly enables `allow_persistent_rules`
//! - Prompt Secrets approval/read & heavy-config writes -> structurally excluded from `RpcRequest`,
//!   and raw tampered probes are classified and rejected with `ForbiddenSecretRedline` /
//!   `ForbiddenUnsupportedWrite` + audit entry.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use mobile_protocol::{
    authorize, classify_forbidden_raw_method, AuditEventKind, AuditOutcome, AuthzPolicy, AuthzTier,
    DevicePermission, ErrorCode, RpcErrorPayload, RpcRequest, TransportKind, WireMessage,
};
use serde_json::Value;

use crate::database::Database;
use crate::mobile_remote::storage::{get_device, load_config, record_audit};

static AUTHZ_POLICY_EPOCH: AtomicU64 = AtomicU64::new(1);

/// Invalidate all in-memory `AuthzCache` entries immediately whenever remote config or paired
/// device state changes (revocation, permission change, service toggle, pairing).
pub fn invalidate_policy_cache() {
    AUTHZ_POLICY_EPOCH.fetch_add(1, Ordering::Release);
}

#[derive(Clone)]
struct CachedPolicyEntry {
    epoch: u64,
    policy: AuthzPolicy,
    device_name: Option<String>,
}

/// Process-local in-memory authorization policy cache (R6).
///
/// Eliminates per-frame SQLite reads on high-frequency encrypted traffic (keystrokes, heartbeats,
/// streaming RPCs) while guaranteeing immediate invalidation via `invalidate_policy_cache()`.
#[derive(Default)]
pub struct AuthzCache {
    entries: Mutex<HashMap<String, CachedPolicyEntry>>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl AuthzCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get_or_load(
        &self,
        db: &Database,
        device_id: &str,
    ) -> Result<(AuthzPolicy, Option<String>), RpcErrorPayload> {
        let current_epoch = AUTHZ_POLICY_EPOCH.load(Ordering::Acquire);
        if let Ok(guard) = self.entries.lock() {
            if let Some(entry) = guard.get(device_id) {
                if entry.epoch == current_epoch {
                    self.hits.fetch_add(1, Ordering::Relaxed);
                    return Ok((entry.policy, entry.device_name.clone()));
                }
            }
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let (policy, device_name) = load_policy(db, device_id)?;
        let post_epoch = AUTHZ_POLICY_EPOCH.load(Ordering::Acquire);
        if post_epoch == current_epoch {
            if let Ok(mut guard) = self.entries.lock() {
                if guard.len() > 256 {
                    guard.retain(|_, v| v.epoch == post_epoch);
                }
                guard.insert(
                    device_id.to_owned(),
                    CachedPolicyEntry {
                        epoch: post_epoch,
                        policy,
                        device_name: device_name.clone(),
                    },
                );
            }
        }
        Ok((policy, device_name))
    }

    pub fn invalidate_all(&self) {
        invalidate_policy_cache();
        if let Ok(mut guard) = self.entries.lock() {
            guard.clear();
        }
    }

    pub fn invalidate_device(&self, device_id: &str) {
        invalidate_policy_cache();
        if let Ok(mut guard) = self.entries.lock() {
            guard.remove(device_id);
        }
    }

    #[cfg(test)]
    pub fn stats(&self) -> (u64, u64) {
        (
            self.hits.load(Ordering::Relaxed),
            self.misses.load(Ordering::Relaxed),
        )
    }
}

/// Result of parsing and authorizing a decrypted client wire frame.
pub enum AuthorizedWireMessage {
    Ping { timestamp: u64 },
    Pong { timestamp: u64 },
    Request { id: u64, request: Box<RpcRequest> },
}

/// Failure from parsing or authorizing a decrypted client wire frame.
pub struct AuthzRejection {
    pub request_id: u64,
    pub error: RpcErrorPayload,
    pub disconnect: bool,
}

/// Evaluate current DB policy for `device_id`.
pub fn load_policy(
    db: &Database,
    device_id: &str,
) -> Result<(AuthzPolicy, Option<String>), RpcErrorPayload> {
    let config = load_config(db).map_err(|_| {
        RpcErrorPayload::new(ErrorCode::InternalError, "Failed to read remote config")
    })?;
    let device = get_device(db, device_id).map_err(|_| {
        RpcErrorPayload::new(ErrorCode::InternalError, "Failed to read paired device")
    })?;
    let Some(device) = device else {
        return Ok((
            AuthzPolicy::new(config.enabled, true, DevicePermission::Readonly, false),
            None,
        ));
    };
    Ok((
        AuthzPolicy::new(
            config.enabled,
            device.revoked_at.is_some(),
            device.permission,
            config.allow_persistent_rules,
        ),
        Some(device.name),
    ))
}

/// Parse raw decrypted JSON bytes from an authenticated device and enforce the layered authz gate.
pub fn parse_and_authorize(
    db: &Database,
    device_id: &str,
    transport: TransportKind,
    plaintext: &[u8],
) -> Result<AuthorizedWireMessage, AuthzRejection> {
    let (policy, device_name) = load_policy(db, device_id).map_err(|error| AuthzRejection {
        request_id: 0,
        error,
        disconnect: false,
    })?;
    parse_and_authorize_with_policy(db, device_id, transport, plaintext, policy, device_name)
}

/// Fast-path authorization using an in-memory `AuthzCache` (zero SQLite reads on steady-state frames).
pub fn parse_and_authorize_cached(
    cache: &AuthzCache,
    db: &Database,
    device_id: &str,
    transport: TransportKind,
    plaintext: &[u8],
) -> Result<AuthorizedWireMessage, AuthzRejection> {
    let (policy, device_name) = cache.get_or_load(db, device_id).map_err(|error| AuthzRejection {
        request_id: 0,
        error,
        disconnect: false,
    })?;
    parse_and_authorize_with_policy(db, device_id, transport, plaintext, policy, device_name)
}

fn parse_and_authorize_with_policy(
    db: &Database,
    device_id: &str,
    transport: TransportKind,
    plaintext: &[u8],
    policy: AuthzPolicy,
    device_name: Option<String>,
) -> Result<AuthorizedWireMessage, AuthzRejection> {

    // Check global service & revocation status first regardless of payload shape.
    if !policy.service_enabled {
        return Err(AuthzRejection {
            request_id: extract_request_id(plaintext),
            error: RpcErrorPayload::service_disabled(),
            disconnect: true,
        });
    }
    if policy.device_revoked {
        let _ = record_audit(
            db,
            AuditEventKind::ForbiddenRejected,
            AuditOutcome::Denied,
            Some(device_id),
            device_name.as_deref(),
            Some(transport),
            Some("revoked_session_frame"),
            None,
            Some(ErrorCode::DeviceRevoked),
        );
        return Err(AuthzRejection {
            request_id: extract_request_id(plaintext),
            error: RpcErrorPayload::device_revoked(),
            disconnect: true,
        });
    }

    match serde_json::from_slice::<WireMessage>(plaintext) {
        Ok(WireMessage::Ping { timestamp }) => Ok(AuthorizedWireMessage::Ping { timestamp }),
        Ok(WireMessage::Pong { timestamp }) => Ok(AuthorizedWireMessage::Pong { timestamp }),
        Ok(WireMessage::Request { id, request }) => {
            let tier = request.authz_tier();
            let action = request.method_name();
            if let Err(err) = authorize(&policy, tier, action) {
                let _ = record_audit(
                    db,
                    AuditEventKind::ForbiddenRejected,
                    AuditOutcome::Denied,
                    Some(device_id),
                    device_name.as_deref(),
                    Some(transport),
                    Some(action),
                    extract_session_id(&request),
                    Some(err.code),
                );
                let disconnect = matches!(
                    err.code,
                    ErrorCode::DeviceRevoked | ErrorCode::ServiceDisabled
                );
                return Err(AuthzRejection {
                    request_id: id,
                    error: err,
                    disconnect,
                });
            }
            Ok(AuthorizedWireMessage::Request {
                id,
                request: Box::new(request),
            })
        }
        Ok(_) => Err(AuthzRejection {
            request_id: 0,
            error: RpcErrorPayload::new(
                ErrorCode::InvalidRequest,
                "Unexpected wire message type from client",
            ),
            disconnect: false,
        }),
        Err(parse_err) => {
            // Defense-in-depth: classify tampered/crafted method probes against Prompt Secrets
            // or forbidden heavy-config writes so exact red-line error codes and audit logs fire.
            let request_id = extract_request_id(plaintext);
            if let Some(raw_method) = extract_raw_method(plaintext) {
                if let Some(forbidden_tier) = classify_forbidden_raw_method(&raw_method) {
                    let err = match forbidden_tier {
                        AuthzTier::ForbiddenSecretRedline => {
                            RpcErrorPayload::forbidden_secret_redline()
                        }
                        AuthzTier::ForbiddenHeavyConfig => {
                            RpcErrorPayload::forbidden_unsupported_write(&raw_method)
                        }
                        _ => RpcErrorPayload::new(
                            ErrorCode::InvalidRequest,
                            format!("Unknown RPC method '{raw_method}'"),
                        ),
                    };
                    let _ = record_audit(
                        db,
                        AuditEventKind::ForbiddenRejected,
                        AuditOutcome::Denied,
                        Some(device_id),
                        device_name.as_deref(),
                        Some(transport),
                        Some(&raw_method),
                        None,
                        Some(err.code),
                    );
                    return Err(AuthzRejection {
                        request_id,
                        error: err,
                        disconnect: false,
                    });
                }
            }
            Err(AuthzRejection {
                request_id,
                error: RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    format!("Invalid wire request payload: {parse_err}"),
                ),
                disconnect: false,
            })
        }
    }
}

fn extract_request_id(plaintext: &[u8]) -> u64 {
    serde_json::from_slice::<Value>(plaintext)
        .ok()
        .and_then(|v| v.get("id").and_then(Value::as_u64))
        .unwrap_or(0)
}

fn extract_raw_method(plaintext: &[u8]) -> Option<String> {
    let val = serde_json::from_slice::<Value>(plaintext).ok()?;
    val.get("request")
        .and_then(|req| req.get("method"))
        .and_then(Value::as_str)
        .or_else(|| val.get("method").and_then(Value::as_str))
        .map(str::to_owned)
}

pub fn extract_session_id(request: &RpcRequest) -> Option<&str> {
    match request {
        RpcRequest::SetFocusSession { session_id } => session_id.as_deref(),
        RpcRequest::AcpGetSnapshot { session_id, .. }
        | RpcRequest::AcpCatchUp { session_id, .. }
        | RpcRequest::AcpGetMedia { session_id, .. }
        | RpcRequest::AcpGetWorktreeDiff { session_id }
        | RpcRequest::AcpGetWorktreeFileDiff { session_id, .. }
        | RpcRequest::AcpReviewFileDiff { session_id, .. }
        | RpcRequest::AcpListCheckpoints { session_id }
        | RpcRequest::AcpPreviewRewind { session_id, .. }
        | RpcRequest::AcpListFiles { session_id, .. }
        | RpcRequest::AcpSubagentHistory { session_id, .. }
        | RpcRequest::AcpSendPrompt { session_id, .. }
        | RpcRequest::AcpStopTurn { session_id }
        | RpcRequest::AcpForceStop { session_id, .. }
        | RpcRequest::AcpSetMode { session_id, .. }
        | RpcRequest::AcpSetConfig { session_id, .. }
        | RpcRequest::AcpCancelWorkItem { session_id, .. }
        | RpcRequest::AcpKillTerminal { session_id, .. }
        | RpcRequest::AcpReconnect { session_id }
        | RpcRequest::AcpResumeSession { session_id }
        | RpcRequest::AcpClose { session_id }
        | RpcRequest::AcpForkSession { session_id, .. }
        | RpcRequest::AcpRespondPermission { session_id, .. }
        | RpcRequest::AcpRespondBatchPermission { session_id, .. }
        | RpcRequest::AcpRespondAccess { session_id, .. }
        | RpcRequest::AcpRespondElicitation { session_id, .. }
        | RpcRequest::AcpQueueAdd { session_id, .. }
        | RpcRequest::AcpQueueUpdate { session_id, .. }
        | RpcRequest::AcpQueueRemove { session_id, .. }
        | RpcRequest::AcpQueueSetPaused { session_id, .. }
        | RpcRequest::AcpQueueSendNow { session_id, .. }
        | RpcRequest::AcpQueueReorder { session_id, .. }
        | RpcRequest::AcpRewindCheckpoint { session_id, .. }
        | RpcRequest::AcpUndoRewind { session_id, .. }
        | RpcRequest::AcpAddPermissionRule { session_id, .. }
        | RpcRequest::AcpSetAutoApprove { session_id, .. }
        | RpcRequest::GitDeliveryStatus { session_id }
        | RpcRequest::GitStage { session_id, .. }
        | RpcRequest::GitCommit { session_id, .. }
        | RpcRequest::GitPush { session_id, .. }
        | RpcRequest::GitMergeWorktree { session_id, .. }
        | RpcRequest::GitCreatePr { session_id, .. }
        | RpcRequest::WorkspaceListTree { session_id, .. }
        | RpcRequest::WorkspaceReadFile { session_id, .. }
        | RpcRequest::AcpCompact { session_id }
        | RpcRequest::AcpRenameSession { session_id, .. }
        | RpcRequest::AcpSetArchived { session_id, .. }
        | RpcRequest::AcpHistoryList { session_id, .. }
        | RpcRequest::AcpHistoryDelete { session_id, .. }
        | RpcRequest::AcpSetPermissionProfile { session_id, .. }
        | RpcRequest::PtyReplay { session_id, .. }
        | RpcRequest::PtyWriteInput { session_id, .. }
        | RpcRequest::PtySetWidthMode { session_id, .. }
        | RpcRequest::PtyResize { session_id, .. }
        | RpcRequest::PtyClose { session_id } => Some(session_id.as_str()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use crate::credentials::CredentialStore;
    use crate::mobile_remote::storage::{
        save_config, set_device_permission, upsert_paired_device, MobileRemoteConfigUpdate,
        PairedDeviceRecord,
    };
    use mobile_protocol::{DevicePlatform, IdentityKeyPair};

    #[derive(Default)]
    struct DummyCreds(Mutex<HashMap<String, String>>);
    impl CredentialStore for DummyCreds {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0.lock().unwrap().get(id).cloned().ok_or_else(|| "missing".into())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    #[test]
    fn authz_cache_hits_and_invalidates_immediately_on_policy_change() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let creds = DummyCreds::default();
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                ..Default::default()
            },
        )
        .unwrap();

        let dev = IdentityKeyPair::generate().unwrap().public_identity();
        let dev_id = dev.device_id();
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: dev_id.clone(),
                name: "Test Phone".into(),
                platform: DevicePlatform::Ios,
                pubkey_b64: dev.to_b64(),
                permission: DevicePermission::Readonly,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Lan),
                revoked_at: None,
            },
        )
        .unwrap();

        let cache = AuthzCache::new();
        let (p1, name1) = cache.get_or_load(&db, &dev_id).unwrap();
        assert_eq!(p1.permission, DevicePermission::Readonly);
        assert_eq!(name1.as_deref(), Some("Test Phone"));
        assert_eq!(cache.misses.load(Ordering::Relaxed), 1);
        assert_eq!(cache.hits.load(Ordering::Relaxed), 0);

        // Second lookup hits in-memory cache with zero SQLite reload.
        let (p2, _) = cache.get_or_load(&db, &dev_id).unwrap();
        assert_eq!(p2.permission, DevicePermission::Readonly);
        assert_eq!(cache.hits.load(Ordering::Relaxed), 1);
        assert_eq!(cache.misses.load(Ordering::Relaxed), 1);

        // Changing device permission bumps AUTHZ_POLICY_EPOCH -> next lookup refreshes immediately.
        set_device_permission(&db, &dev_id, DevicePermission::Control).unwrap();
        let (p3, _) = cache.get_or_load(&db, &dev_id).unwrap();
        assert_eq!(p3.permission, DevicePermission::Control);
        assert_eq!(cache.misses.load(Ordering::Relaxed), 2);
    }
}
