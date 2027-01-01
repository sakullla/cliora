//! Pure ACP (Agent Client Protocol) core: wire protocol v1/v2, capabilities,
//! timeline, media, permission profiles, client services, and HTTP/WS transport.
//!
//! Zero dependency on `tauri`, `rusqlite`, or CLI adapters.

pub mod capabilities;
pub mod io;
pub mod media;
pub mod permission_profile;
pub mod protocol;
pub mod rule_types;
pub mod services;
pub mod timeline;
pub mod transport;

pub use capabilities::{
    AcpAgentDescriptor, AcpAuthMethod, AcpAvailableCommand, AcpConfigChoice, AcpConfigOption,
    AcpCost, AcpImplementation, AcpMode, AcpModel, AcpModelUsage, AcpModels, AcpModes,
    AcpPlanEntry, AcpPromptCapabilities, AcpPromptSuggestion, AcpSessionCapabilities,
    AcpSessionConfig, AcpSessionInfo, AcpSystemPromptSupport, AcpUsage, AcpUsageMeta,
    LEGACY_MODEL_CONFIG_ID,
};
pub use io::{redact, AcpIo, MAX_DIAGNOSTIC_CHARS};
pub use media::{AcpMediaBlob, AcpMediaRecord};
pub use permission_profile::{AcpPermissionProfile, AcpProfileBasis};
pub use protocol::{
    sanitize_initial_settings, AcpConnectionDescriptor, AcpDowngradeReason, AcpInitialSetting,
    InitialSettingSelector, McpServerSpec, McpTransportKind, ProtocolPreference,
    SessionEnvironment, SystemPromptMode, SystemPromptSpec, WireVersion,
};
pub use rule_types::{AcpRuleBasis, AcpRuleCandidate};
pub use services::AcpClientServices;
pub use timeline::{
    AcpAccess, AcpAttachmentLabel, AcpCompaction, AcpElicitation, AcpEnvVariable, AcpFileDiff, AcpMessage,
    AcpNotice, AcpPermissionOption, AcpPermissionRequest, AcpPlanItem, AcpSubagent,
    AcpTimelineItem, AcpToolCall, AcpToolContent, AcpToolLocation, AcpTurnEnd, Timeline,
};
pub use transport::{
    AcpEndpointSettings, EndpointAuthMode, EndpointKind, EndpointSummary, TransportError,
    TransportStatus,
};
