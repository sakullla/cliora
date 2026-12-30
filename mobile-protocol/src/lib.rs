//! Shared E2EE protocol, cryptography, relay framing, authorization, notification,
//! and typed RPC contracts for Cliora mobile remote control (`cliora-remote-v2`).
//!
//! Shared directly via path dependency by:
//! - `src-tauri/` (desktop remote control host)
//! - `mobile-relay/` (stateless self-hosted E2EE relay)
//! - `mobile-app/src-tauri/` (Tauri 2 Mobile companion client)

pub mod authz;
pub mod crypto;
pub mod error;
pub mod handshake;
pub mod identity;
pub mod mdns;
pub mod notify;
pub mod pairing;
pub mod relay;
pub mod rpc;

/// Wire protocol identifier negotiated during pairing, relay registration, and mutual handshake.
pub const PROTOCOL_NAME: &str = "cliora-remote-v2";

/// Numeric protocol version embedded in pairing tickets.
pub const PROTOCOL_VERSION: u32 = 2;

/// URI scheme prefix for compact text & QR pairing payloads.
pub const PAIRING_URI_PREFIX: &str = "cliora-pair://v2/";

/// Maximum binary wire frame size (8 MiB, accommodating 5 MiB attachments + encoding/AEAD overhead).
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

/// Default pairing ticket lifetime in seconds (5 minutes).
pub const DEFAULT_PAIRING_TTL_SECS: u64 = 300;

/// Default relay heartbeat interval in seconds.
pub const DEFAULT_RELAY_HEARTBEAT_SECS: u64 = 20;

/// Default relay heartbeat idle timeout in seconds.
pub const DEFAULT_RELAY_TIMEOUT_SECS: u64 = 60;

/// Bounded per-session ACP event ring buffer capacity for reconnect catch-up.
pub const ACP_EVENT_CATCHUP_CAPACITY: usize = 2048;

pub use authz::{
    authorize, AuditEventKind, AuditOutcome, AuthzPolicy, AuthzTier, DevicePermission,
    RemoteAuditEntry,
};
pub use crypto::{
    Direction, RecvCipher, SendCipher, SessionCipher, SessionRole, AEAD_TAG_LEN,
    COMPRESS_MIN_BYTES, ENCRYPTED_FRAME_OVERHEAD, ENCRYPTED_FRAME_VERSION, ENCRYPTED_HEADER_LEN,
    MAX_DECOMPRESSED_BYTES, MAX_ENCRYPTED_FRAME_BYTES, MAX_PLAINTEXT_BYTES,
    PAYLOAD_CODEC_DEFLATE_RAW, PAYLOAD_CODEC_LEN, PAYLOAD_CODEC_RAW,
};
pub use error::{ErrorCode, ProtocolError, RpcErrorPayload};
pub use handshake::{
    ClientFinish, ClientHello, ClientHandshake, HandshakeMessage, HandshakeOutcome, ServerHandshake,
    ServerHello,
};
pub use identity::{
    derive_id_from_pubkey_bytes, DevicePlatform, EndpointCandidate, IdentityKeyPair,
    PublicIdentity, TransportKind,
};
pub use mdns::{
    decode_host_announcement, encode_default_announcement, encode_host_announcement,
    encode_ptr_query, is_cliora_service_query, shorten_host_id, MdnsHostRecord, MDNS_MULTICAST_V4,
    MDNS_PORT, MDNS_SERVICE_TYPE,
};
pub use notify::{
    build_desensitized_deep_link, sanitize_notification_text, BarkPayload,
    DesensitizedNotification, NotifyChannelKind, NotifyEventType, NtfyPayload, PushEventKind,
    WebPushPayload,
};
pub use pairing::{
    extract_web_pair_fragment, PairRequest, PairResponse, PairingTicket, PairingTicketStore,
};
pub use relay::{
    compute_relay_register_mac, constant_time_token_eq, derive_room_token, encode_forward_frame,
    parse_forward_frame, verify_relay_register_mac, RelayErrorCode, RelayFrame, RelayRegister,
    RelayRegistered, RelayRole, DEFAULT_RELAY_AUTH_SKEW_SECS, MAX_RELAY_CONN_ID_LEN,
    MAX_RELAY_FORWARD_OVERHEAD,
};
pub use rpc::{
    classify_forbidden_raw_method, sort_attention_items, AccessDecision, AcpCatchUpPayload,
    AcpHunkRevertOutcomePayload, AcpReplyMarker, AcpRevertOutcomePayload, AcpSessionSummary, AcpUndoOutcomePayload,
    ActionAckPayload, AttachmentUploadPayload, AttentionItem, AttentionKind, BatchPermissionDecision,
    BatchPermissionItemResult, BatchPermissionItemStatus, ConnectionState,
    ElicitationAction, HostStatusPayload, HunkRange, LaunchCatalogPayload, OfflineOverviewCache,
    OverviewSnapshotPayload, PtyGridState, PtyReplayPayload, PtyWidthOwner, RemoteAcpAttachment,
    RemoteAcpForkPrompt, RemoteEvent, RemoteGitMergeMode, RemoteLaunchInteraction,
    RemoteLaunchMode, RemoteLaunchRequest, RemoteNotifyChannelStatus, RemotePermissionProfile,
    RemotePromptDocument, RemotePromptSummary, RewindTarget, RpcRequest, RpcResponse, RpcResult,
    SecretApprovalReadonlyNotice, SessionKind, SubscribeResult, TurnAction, WebPushPreferences,
    WebPushStatusPayload,
    WireMessage, WorkbenchSnapshotPayload, WorkbenchSummaryPayload, ATTACHMENT_CHUNK_BYTES,
    FEATURE_ATTACHMENT_UPLOAD, FEATURE_PUSH_PREFERENCES, FEATURE_REPLY_MARKER,
    MAX_ATTACHMENT_FILE_BYTES, MAX_DEVICE_UNSENT_BYTES, MAX_MESSAGE_ATTACHMENTS, MAX_MUTED_SESSIONS,
};
