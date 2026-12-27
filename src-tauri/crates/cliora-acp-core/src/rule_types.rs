//! Pure permission-rule DTOs referenced by ACP timeline cards and notices.

use serde::Serialize;

/// What a permission request offers to save when the user picks "always allow".
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRuleCandidate {
    pub tool_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_prefix: Option<String>,
    pub label: String,
}

/// The saved rule that auto-approved a permission request; carried on the
/// timeline notice so the user can see and manage it in place.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRuleBasis {
    pub rule_id: String,
    pub tool_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_prefix: Option<String>,
    pub label: String,
}
