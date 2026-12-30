//! Comprehensive protocol & authz contract tests for Milestone M2 (R2, R3, R6, R8, R9, R14, R18-R20).

use std::net::Ipv4Addr;

use mobile_protocol::{
    authorize, build_desensitized_deep_link, classify_forbidden_raw_method,
    decode_host_announcement, encode_default_announcement, encode_ptr_query,
    is_cliora_service_query, AuthzPolicy, AuthzTier, DesensitizedNotification, DevicePermission,
    ErrorCode, MdnsHostRecord, NotifyEventType, RemoteEvent, RemoteGitMergeMode,
    RemotePermissionProfile, RpcRequest, RpcResponse, RpcResult, SessionKind,
    WebPushPreferences, WebPushStatusPayload,
    WireMessage,
};
use serde_json::json;

#[test]
fn m2_rpcs_roundtrip_and_method_names() {
    let cases: Vec<(RpcRequest, &str, AuthzTier)> = vec![
        (
            RpcRequest::GitDeliveryStatus {
                session_id: "s1".into(),
            },
            "git_delivery_status",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::GitStage {
                session_id: "s1".into(),
                paths: Some(vec!["src/main.rs".into()]),
                unstage: false,
                expected_revision: Some("revision".into()),
            },
            "git_stage",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::GitCommit {
                session_id: "s1".into(),
                title: "feat: add delivery".into(),
                body: Some("details".into()),
                stage_all: true,
                expected_revision: Some("revision".into()),
            },
            "git_commit",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::GitPush {
                session_id: "s1".into(),
                remote: Some("origin".into()),
                set_upstream: true,
            },
            "git_push",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::GitMergeWorktree {
                session_id: "s1".into(),
                mode: RemoteGitMergeMode::Squash,
                target_branch: Some("main".into()),
                keep_conflicts: false,
                squash_message: Some("squash".into()),
            },
            "git_merge_worktree",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::GitCreatePr {
                session_id: "s1".into(),
                title: "PR title".into(),
                body: None,
                base_branch: Some("main".into()),
                draft: true,
            },
            "git_create_pr",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::WorkspaceListTree {
                session_id: "s1".into(),
                relative_path: Some("src".into()),
                show_hidden: false,
                query: None,
                limit: Some(100),
            },
            "workspace_list_tree",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::WorkspaceReadFile {
                session_id: "s1".into(),
                relative_path: "src/lib.rs".into(),
                start_line: Some(1),
                max_lines: Some(200),
                max_bytes: Some(65536),
            },
            "workspace_read_file",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::AcpCompact {
                session_id: "s1".into(),
            },
            "acp_compact",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpRenameSession {
                session_id: "s1".into(),
                title: "Fix bug".into(),
            },
            "acp_rename_session",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpSetArchived {
                session_id: "s1".into(),
                archived: true,
            },
            "acp_set_archived",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpHistoryList {
                session_id: "s1".into(),
                cursor: Some("c1".into()),
            },
            "acp_history_list",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::AcpHistoryDelete {
                session_id: "s1".into(),
                native_id: "nat-9".into(),
            },
            "acp_history_delete",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpAttachmentUpload {
                upload_id: "upload-0001".into(),
                name: "日志 100%.log".into(),
                mime_type: "text/plain".into(),
                total_bytes: 3,
                offset: 0,
                data_base64: "YWJj".into(),
            },
            "acp_attachment_upload",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpAttachmentDiscard {
                upload_id: "upload-0001".into(),
            },
            "acp_attachment_discard",
            AuthzTier::Control,
        ),
        (
            RpcRequest::WebPushStatus,
            "web_push_status",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::WebPushSubscribe {
                endpoint: "https://push.example.com/sub/123".into(),
                p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U".into(),
                auth: "tBHItJI5svbpez7KI4CCXg".into(),
                label: Some("iOS Safari".into()),
            },
            "web_push_subscribe",
            AuthzTier::Control,
        ),
        (
            RpcRequest::WebPushUnsubscribe {
                endpoint: Some("https://push.example.com/sub/123".into()),
            },
            "web_push_unsubscribe",
            AuthzTier::Control,
        ),
        (
            RpcRequest::WebPushSetPreferences {
                preferences: WebPushPreferences {
                    completed: false,
                    muted_sessions: vec!["native-1".into()],
                    ..Default::default()
                },
            },
            "web_push_set_preferences",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpSetPermissionProfile {
                session_id: "s1".into(),
                profile: RemotePermissionProfile::Manual,
            },
            "acp_set_permission_profile",
            AuthzTier::Control,
        ),
        (
            RpcRequest::AcpSetPermissionProfile {
                session_id: "s1".into(),
                profile: RemotePermissionProfile::WorkspaceSafe,
            },
            "acp_set_permission_profile",
            AuthzTier::HighRiskPersistent,
        ),
        (
            RpcRequest::AcpSetPermissionProfile {
                session_id: "s1".into(),
                profile: RemotePermissionProfile::AutoYolo,
            },
            "acp_set_permission_profile",
            AuthzTier::HighRiskPersistent,
        ),
    ];

    for (idx, (req, expected_method, expected_tier)) in cases.into_iter().enumerate() {
        assert_eq!(req.method_name(), expected_method);
        assert_eq!(req.authz_tier(), expected_tier);
        assert_eq!(
            classify_forbidden_raw_method(expected_method),
            None,
            "legitimate method '{expected_method}' must never trigger forbidden classifier"
        );

        let wire = WireMessage::Request {
            id: (idx + 1) as u64,
            request: req,
        };
        let encoded = serde_json::to_value(&wire).expect("serialize wire request");
        assert_eq!(encoded["type"], "request");
        assert_eq!(encoded["request"]["method"], expected_method);

        let decoded: WireMessage = serde_json::from_value(encoded).expect("deserialize request");
        assert_eq!(decoded, wire);
    }
}

#[test]
fn authz_matrix_enforces_r2_r6_r14_and_r18_invariants() {
    let readonly = AuthzPolicy::new(true, false, DevicePermission::Readonly, true);
    let control_locked = AuthzPolicy::new(true, false, DevicePermission::Control, false);
    let control_unlocked = AuthzPolicy::new(true, false, DevicePermission::Control, true);

    // R2: GitDeliveryStatus allowed for readonly, Git write ops locked by default & never readonly.
    let git_status = RpcRequest::GitDeliveryStatus {
        session_id: "s1".into(),
    };
    assert!(authorize(&readonly, git_status.authz_tier(), git_status.method_name()).is_ok());

    let git_push = RpcRequest::GitPush {
        session_id: "s1".into(),
        remote: None,
        set_upstream: false,
    };
    assert_eq!(
        authorize(&readonly, git_push.authz_tier(), git_push.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenReadOnly
    );
    assert_eq!(
        authorize(&control_locked, git_push.authz_tier(), git_push.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenHighRiskLocked
    );
    assert!(authorize(&control_unlocked, git_push.authz_tier(), git_push.method_name()).is_ok());

    // R14: Emergency brake to Manual works under Control without HighRiskPersistent;
    // upgrades to WorkspaceSafe / AutoYolo require HighRiskPersistent; readonly blocked for all.
    let brake = RpcRequest::AcpSetPermissionProfile {
        session_id: "s1".into(),
        profile: RemotePermissionProfile::Manual,
    };
    let upgrade_ws = RpcRequest::AcpSetPermissionProfile {
        session_id: "s1".into(),
        profile: RemotePermissionProfile::WorkspaceSafe,
    };
    let upgrade_yolo = RpcRequest::AcpSetPermissionProfile {
        session_id: "s1".into(),
        profile: RemotePermissionProfile::AutoYolo,
    };

    assert_eq!(
        authorize(&readonly, brake.authz_tier(), brake.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenReadOnly
    );
    assert!(authorize(&control_locked, brake.authz_tier(), brake.method_name()).is_ok());
    assert_eq!(
        authorize(&control_locked, upgrade_ws.authz_tier(), upgrade_ws.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenHighRiskLocked
    );
    assert_eq!(
        authorize(
            &control_locked,
            upgrade_yolo.authz_tier(),
            upgrade_yolo.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenHighRiskLocked
    );
    assert!(authorize(&control_unlocked, upgrade_ws.authz_tier(), upgrade_ws.method_name()).is_ok());
    assert!(
        authorize(
            &control_unlocked,
            upgrade_yolo.authz_tier(),
            upgrade_yolo.method_name()
        )
        .is_ok()
    );

    // R18-R20 forbidden probes classified accurately.
    assert_eq!(
        classify_forbidden_raw_method("save_custom_agent"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("acp_registry_install"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("git_push_force"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("localhost_proxy"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("approve_prompt_secret"),
        Some(AuthzTier::ForbiddenSecretRedline)
    );
}

#[test]
fn m2_responses_and_events_roundtrip() {
    let responses = vec![
        RpcResponse::GitDeliveryStatus {
            status: json!({ "available": true, "branch": "main" }),
        },
        RpcResponse::GitCommitResult {
            result: json!({ "oid": "abc1234", "title": "feat: test" }),
        },
        RpcResponse::GitPushResult {
            result: json!({ "remote": "origin", "branch": "main" }),
        },
        RpcResponse::GitMergeWorktreeResult {
            result: json!({ "outcome": "conflictAborted", "aborted": true }),
        },
        RpcResponse::GitCreatePrResult {
            result: json!({ "created": false, "fallbackWebUrl": "https://github.com/org/repo/pull/new/feat" }),
        },
        RpcResponse::WorkspaceTree {
            tree: json!({ "root": "/repo", "entries": [], "truncated": false }),
        },
        RpcResponse::WorkspaceFile {
            file: json!({ "path": "src/main.rs", "status": "ok", "content": "fn main() {}" }),
        },
        RpcResponse::AcpHistoryList {
            page: json!({ "sessions": [], "nextCursor": null }),
        },
        RpcResponse::WebPushStatus(WebPushStatusPayload {
            enabled: true,
            supported: true,
            vapid_public_key: Some("BPubKey123".into()),
            subscribed: true,
            subscription_count: 1,
            companion_entry_url: Some("https://desktop.tailnet.ts.net".into()),
            relay_push_available: false,
        }),
        RpcResponse::WebPushPreferences(WebPushPreferences {
            show_session_name: true,
            ..Default::default()
        }),
        RpcResponse::AcpPermissionProfile {
            session_id: "s1".into(),
            profile: RemotePermissionProfile::WorkspaceSafe,
            locked: false,
        },
    ];

    for (idx, resp) in responses.into_iter().enumerate() {
        let msg = WireMessage::Response {
            id: idx as u64 + 1,
            result: RpcResult::Ok { data: resp },
        };
        let encoded = serde_json::to_string(&msg).expect("encode response");
        let decoded: WireMessage = serde_json::from_str(&encoded).expect("decode response");
        assert_eq!(decoded, msg);
    }

    let events = vec![
        RemoteEvent::SessionMetaUpdated {
            session_id: "s1".into(),
            custom_title: Some("Renamed".into()),
            archived: true,
        },
        RemoteEvent::AcpPermissionProfileChanged {
            session_id: "s1".into(),
            profile: RemotePermissionProfile::Manual,
            locked: false,
        },
    ];
    for (idx, event) in events.into_iter().enumerate() {
        let msg = WireMessage::Event {
            seq: idx as u64 + 1,
            event,
        };
        let encoded = serde_json::to_string(&msg).expect("encode event");
        let decoded: WireMessage = serde_json::from_str(&encoded).expect("decode event");
        assert_eq!(decoded, msg);
    }
}

#[test]
fn desensitized_deep_links_and_web_push_payload_never_leak_secrets_or_pair_fragments() {
    let url = build_desensitized_deep_link(
        "https://mac.tailnet.ts.net/#pair=SECRET_PAIR_TOKEN",
        "host-abc123",
        Some("acp-session-9"),
    )
    .expect("valid deep-link");
    assert_eq!(
        url,
        "https://mac.tailnet.ts.net/?hostId=host-abc123&sessionId=acp-session-9"
    );
    assert!(!url.contains("#pair="));
    assert!(!url.contains("SECRET_PAIR_TOKEN"));

    assert!(build_desensitized_deep_link("javascript:alert(1)", "host-1", None).is_none());

    let notif = DesensitizedNotification::new_sanitized(
        NotifyEventType::Approval,
        "host-abc123",
        "Work Mac",
        Some("acp-session-9".into()),
        Some("Refactor auth"),
        Some("cliora"),
        Some("claude"),
        1_700_000_000,
        "Approval required for {{cliora-secret:deadbeef-1234}}",
    )
    .with_companion_entry_url(Some("https://mac.tailnet.ts.net/"));

    assert!(!notif.has_unsafe_content());
    assert_eq!(
        notif.click_url.as_deref(),
        Some("https://mac.tailnet.ts.net/?hostId=host-abc123&sessionId=acp-session-9")
    );
    assert_eq!(
        notif.to_ntfy_payload().click.as_deref(),
        notif.click_url.as_deref()
    );
    assert_eq!(
        notif.to_bark_payload().url.as_deref(),
        notif.click_url.as_deref()
    );
    assert_eq!(
        notif.to_webhook_json()["click_url"].as_str(),
        notif.click_url.as_deref()
    );

    let wp = notif.to_web_push_payload(false);
    assert_eq!(wp.schema, "cliora-webpush-v2");
    assert_eq!(wp.event_kind, mobile_protocol::PushEventKind::Approval);
    assert_eq!(wp.host_id, "host-abc123");
    assert_eq!(wp.host_name, "Work Mac");
    assert_eq!(wp.session_id.as_deref(), Some("acp-session-9"));
    assert!(!wp.body.contains("deadbeef"));
    assert!(!wp.body.contains("cliora-secret"));
}

#[test]
fn web_push_payload_names_the_session_only_when_asked() {
    let notif = DesensitizedNotification::new_sanitized(
        NotifyEventType::Failure,
        "host-1",
        "Work Mac",
        Some("term-1".into()),
        Some("secret-project"),
        Some("secret-project"),
        Some("claude"),
        1_700_000_000,
        "cargo run /Users/me/secret-project",
    )
    .with_session_kind(SessionKind::Pty)
    .with_session_identity(
        Some("登录\n{{cliora-secret:abc}}改造"),
        Some("native-1".into()),
    )
    .with_companion_entry_url(Some("https://mac.tailnet.ts.net/"));

    let plain = serde_json::to_value(notif.to_web_push_payload(false)).unwrap();
    assert_eq!(plain["session_kind"], "pty");
    assert_eq!(
        plain["click_url"],
        "https://mac.tailnet.ts.net/?hostId=host-1&sessionId=term-1&sessionKind=pty"
    );
    assert!(plain.get("session_title").is_none());
    let mut named = serde_json::to_value(notif.to_web_push_payload(true)).unwrap();
    assert_eq!(named["session_title"], "登录 [redacted]改造");
    assert_eq!(named["body"], "登录 [redacted]改造");
    for payload in [&plain, &named] {
        let text = payload.to_string();
        for hidden in ["secret-project", "cargo", "claude", "native-1", "cliora-secret"] {
            assert!(!text.contains(hidden), "{hidden} leaked into {text}");
        }
    }
    // The name is all the switch adds.
    named["body"] = plain["body"].clone();
    named.as_object_mut().unwrap().remove("session_title");
    assert_eq!(named, plain);
    // Channels configured on the desktop keep what they had; the push-only fields stay inside.
    let webhook = notif.to_webhook_json().to_string();
    assert!(!webhook.contains("native-1") && !webhook.contains("登录"));
    assert!(!serde_json::to_string(&notif).unwrap().contains("native-1"));
}

#[test]
fn web_push_preferences_default_to_everything_without_names() {
    let absent: WebPushPreferences = serde_json::from_value(json!({})).unwrap();
    assert_eq!(absent, WebPushPreferences::default());
    assert!(absent.approval && absent.answer && absent.completed && absent.failure);
    assert!(!absent.show_session_name && absent.muted_sessions.is_empty());
    let newer: WebPushPreferences =
        serde_json::from_value(json!({ "completed": false, "later": 1 })).unwrap();
    assert!(!newer.completed && newer.failure);

    let mut muted: Vec<String> = (0..250).map(|n| format!("s{n}")).collect();
    muted.extend([" s249 ".into(), String::new(), "x".repeat(300)]);
    let kept = WebPushPreferences { muted_sessions: muted, ..Default::default() }.normalized();
    assert_eq!(kept.muted_sessions.len(), mobile_protocol::MAX_MUTED_SESSIONS);
    assert_eq!(kept.muted_sessions.first().unwrap(), "s50");
    assert_eq!(kept.muted_sessions.last().unwrap(), "s249");
}

#[test]
fn mdns_wire_codec_roundtrip_and_privacy() {
    let rec = MdnsHostRecord::new_sanitized(
        "0123456789abcdef0123456789abcdef",
        "Studio Mac",
        Ipv4Addr::new(192, 168, 10, 88),
        37219,
    )
    .unwrap();
    let pkt = encode_default_announcement(&rec);
    assert!(!is_cliora_service_query(&pkt));
    let query = encode_ptr_query();
    assert!(is_cliora_service_query(&query));

    let parsed = decode_host_announcement(&pkt, None).expect("parse announcement");
    assert_eq!(parsed, rec);
    assert!(parsed.matches_host_id("0123456789abcdef0123456789abcdef"));
}

/// Old and new sides read each other: fields one side does not know are ignored, fields it misses
/// fall back, and the protocol version stays the same.
#[test]
fn features_markers_and_uploads_are_optional_in_both_directions() {
    use mobile_protocol::{
        AcpSessionSummary, AttachmentUploadPayload, HostStatusPayload, RemoteAcpAttachment,
        RpcResponse, PROTOCOL_VERSION,
    };
    assert_eq!(PROTOCOL_VERSION, 2);

    let old_status = json!({
        "host_id": "h", "host_name": "Mac", "protocol": "cliora-remote-v2", "app_version": "0.4.302",
        "permission": "control", "allow_persistent_rules": false, "keep_awake_enabled": true,
        "transport": "lan", "server_time": 1
    });
    let mut status: HostStatusPayload = serde_json::from_value(old_status.clone()).unwrap();
    assert!(status.features.is_empty());
    assert_eq!(
        serde_json::to_value(&status).unwrap(),
        old_status,
        "a host without features writes what an older one wrote"
    );
    status.features = vec!["reply_marker".into(), "attachment_upload".into()];
    let mut newer = serde_json::to_value(&status).unwrap();
    assert_eq!(newer["features"], json!(["reply_marker", "attachment_upload"]));
    newer["features"] = json!(["something_newer"]);
    newer["unknown_field"] = json!({ "nested": true });
    let read: HostStatusPayload = serde_json::from_value(newer).unwrap();
    assert_eq!(read.features, ["something_newer"]);

    let old_summary = json!({
        "id": "s1", "tool_id": "codex", "directory": "/repo", "state": "ready", "seq": 4
    });
    let summary: AcpSessionSummary = serde_json::from_value(old_summary).unwrap();
    assert!(summary.reply_marker.is_none() && summary.native_id.is_none());
    let written = serde_json::to_value(&summary).unwrap();
    assert!(written.get("reply_marker").is_none() && written.get("native_id").is_none());
    let marked: AcpSessionSummary = serde_json::from_value(json!({
        "id": "s1", "tool_id": "codex", "directory": "/repo", "state": "ready", "seq": 4,
        "native_id": "n1",
        "reply_marker": { "message_id": "m1", "length": 12, "outcome": "end_turn", "later": 1 }
    }))
    .unwrap();
    let marker = marked.reply_marker.unwrap();
    assert_eq!((marker.length, marker.outcome.as_str(), marker.turn_id), (12, "end_turn", None));

    let uploaded = RemoteAcpAttachment::Uploaded { upload_id: "upload-0001".into() };
    let wire = serde_json::to_value(&uploaded).unwrap();
    assert_eq!(wire, json!({ "type": "uploaded", "upload_id": "upload-0001" }));
    assert_eq!(serde_json::from_value::<RemoteAcpAttachment>(wire).unwrap(), uploaded);
    // A path smuggled in beside the id is not part of the message.
    let smuggled: RemoteAcpAttachment = serde_json::from_value(
        json!({ "type": "uploaded", "upload_id": "upload-0001", "path": "/etc/passwd" }),
    )
    .unwrap();
    assert_eq!(smuggled, uploaded);

    let answer = RpcResponse::AcpAttachmentUpload(AttachmentUploadPayload {
        upload_id: "upload-0001".into(),
        received_bytes: 3,
        total_bytes: 3,
        complete: true,
    });
    let wire = serde_json::to_value(&answer).unwrap();
    assert_eq!(wire["kind"], "acp_attachment_upload");
    assert_eq!(serde_json::from_value::<RpcResponse>(wire).unwrap(), answer);
}
