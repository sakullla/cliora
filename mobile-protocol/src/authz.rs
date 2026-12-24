//! Layered authorization policy, permission tiers, and closed-set audit entries (R10/R11).

use serde::{Deserialize, Serialize};

use crate::error::{ErrorCode, RpcErrorPayload};
use crate::identity::TransportKind;

/// Per-device permission level configured on the desktop host (R10).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DevicePermission {
    /// Read-only monitoring: observe sessions, diffs, PTY replay, and read-only overview.
    #[default]
    Readonly,
    /// Full control: send prompts, approve Layer-1 requests, rewind checkpoints, write PTY, launch sessions.
    Control,
}

/// Effective host-side authorization state evaluated for every incoming RPC.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AuthzPolicy {
    pub service_enabled: bool,
    pub device_revoked: bool,
    pub permission: DevicePermission,
    /// Defaults to `false` (R10): locks `acp_add_permission_rule` and `acp_set_auto_approve`.
    pub allow_mobile_persistent_rules: bool,
}

impl AuthzPolicy {
    pub fn new(
        service_enabled: bool,
        device_revoked: bool,
        permission: DevicePermission,
        allow_mobile_persistent_rules: bool,
    ) -> Self {
        Self {
            service_enabled,
            device_revoked,
            permission,
            allow_mobile_persistent_rules,
        }
    }
}

/// Security tier assigned to every RPC operation.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthzTier {
    /// Allowed for both `readonly` and `control` paired devices.
    ReadOnly,
    /// Allowed only for `control` devices.
    Control,
    /// Allowed only for `control` devices when desktop explicitly unlocked persistent rules / `autoApprove`.
    HighRiskPersistent,
    /// Always forbidden for mobile: Prompt Secrets approval or raw secret read (R10/R11 red line).
    ForbiddenSecretRedline,
    /// Always forbidden for mobile: desktop heavy-config write operations excluded by R11.
    ForbiddenHeavyConfig,
}

/// Enforce the layered authorization gate in strict precedence order.
pub fn authorize(
    policy: &AuthzPolicy,
    tier: AuthzTier,
    action: &str,
) -> Result<(), RpcErrorPayload> {
    if !policy.service_enabled {
        return Err(RpcErrorPayload::service_disabled());
    }
    if policy.device_revoked {
        return Err(RpcErrorPayload::device_revoked());
    }
    match tier {
        AuthzTier::ForbiddenSecretRedline => Err(RpcErrorPayload::forbidden_secret_redline()),
        AuthzTier::ForbiddenHeavyConfig => Err(RpcErrorPayload::forbidden_unsupported_write(action)),
        AuthzTier::ReadOnly => Ok(()),
        AuthzTier::Control => match policy.permission {
            DevicePermission::Control => Ok(()),
            DevicePermission::Readonly => Err(RpcErrorPayload::forbidden_readonly(action)),
        },
        AuthzTier::HighRiskPersistent => match policy.permission {
            DevicePermission::Readonly => Err(RpcErrorPayload::forbidden_readonly(action)),
            DevicePermission::Control if policy.allow_mobile_persistent_rules => Ok(()),
            DevicePermission::Control => Err(RpcErrorPayload::forbidden_high_risk_locked(action)),
        },
    }
}

/// Closed-set remote control audit event kinds (ADR-6, R10).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditEventKind {
    Paired,
    PairRejected,
    Connected,
    Disconnected,
    PermissionChanged,
    Revoked,
    ApprovalSubmitted,
    CheckpointReverted,
    HighRiskAction,
    ForbiddenRejected,
}

/// Closed-set audit outcome.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditOutcome {
    Allowed,
    Denied,
    Failed,
}

/// Sanitized remote control audit entry (never carries prompt text, code diffs, or secret values).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemoteAuditEntry {
    pub id: String,
    pub timestamp: u64,
    pub event_kind: AuditEventKind,
    pub outcome: AuditOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<TransportKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<ErrorCode>,
}
