//! Protocol contract tests for incremental `cliora-remote-v1` ACP RPCs (R7, ADR-3).

use mobile_protocol::{
    authorize, classify_forbidden_raw_method, AuthzPolicy, AuthzTier, DevicePermission, ErrorCode,
    RemoteAcpAttachment, RemoteAcpForkPrompt, RpcRequest, RpcResponse, RpcResult, WireMessage,
};
use serde_json::json;

#[test]
fn new_acp_rpcs_roundtrip_and_method_names() {
    let cases: Vec<(RpcRequest, &str)> = vec![
        (
            RpcRequest::AcpListFiles {
                session_id: "acp-1".to_owned(),
                query: Some("src/".to_owned()),
                limit: Some(25),
            },
            "acp_list_files",
        ),
        (
            RpcRequest::AcpListFiles {
                session_id: "acp-1".to_owned(),
                query: None,
                limit: None,
            },
            "acp_list_files",
        ),
        (
            RpcRequest::AcpSetMode {
                session_id: "acp-1".to_owned(),
                mode_id: "architect".to_owned(),
            },
            "acp_set_mode",
        ),
        (
            RpcRequest::AcpSetConfig {
                session_id: "acp-1".to_owned(),
                config_id: "thought_level".to_owned(),
                value: json!("high"),
            },
            "acp_set_config",
        ),
        (
            RpcRequest::AcpSetConfig {
                session_id: "acp-1".to_owned(),
                config_id: "fast_mode".to_owned(),
                value: json!(true),
            },
            "acp_set_config",
        ),
        (
            RpcRequest::AcpForceStop {
                turn_id: None,
                session_id: "acp-1".to_owned(),
            },
            "acp_force_stop",
        ),
        (
            RpcRequest::AcpCancelWorkItem {
                session_id: "acp-1".to_owned(),
                kind: "tool".to_owned(),
                target: "call-42".to_owned(),
                subagent: Some("child-1".to_owned()),
            },
            "acp_cancel_work_item",
        ),
        (
            RpcRequest::AcpKillTerminal {
                session_id: "acp-1".to_owned(),
                terminal_id: "term-7".to_owned(),
            },
            "acp_kill_terminal",
        ),
        (
            RpcRequest::AcpReconnect {
                session_id: "acp-1".to_owned(),
            },
            "acp_reconnect",
        ),
        (
            RpcRequest::AcpResumeSession {
                session_id: "acp-1".to_owned(),
            },
            "acp_resume_session",
        ),
        (
            RpcRequest::AcpClose {
                session_id: "acp-1".to_owned(),
            },
            "acp_close",
        ),
        (
            RpcRequest::AcpForkSession {
                session_id: "acp-1".to_owned(),
                source_native_id: Some("native-9".to_owned()),
                message_id: Some("msg-3".to_owned()),
                initial_prompt: Some(RemoteAcpForkPrompt {
                    text: "Try an alternative approach".to_owned(),
                    attachments: vec![RemoteAcpAttachment::File {
                        path: "src/main.rs".to_owned(),
                    }],
                }),
            },
            "acp_fork_session",
        ),
        (
            RpcRequest::AcpForkSession {
                session_id: "acp-1".to_owned(),
                source_native_id: None,
                message_id: None,
                initial_prompt: None,
            },
            "acp_fork_session",
        ),
    ];

    for (idx, (req, expected_method)) in cases.into_iter().enumerate() {
        assert_eq!(req.method_name(), expected_method);

        let wire = WireMessage::Request {
            id: (idx + 1) as u64,
            request: req.clone(),
        };
        let encoded = serde_json::to_value(&wire).expect("serialize wire request");
        assert_eq!(encoded["type"], "request");
        assert_eq!(encoded["request"]["method"], expected_method);

        let decoded: WireMessage =
            serde_json::from_value(encoded).expect("deserialize wire request");
        assert_eq!(decoded, wire);
    }

    // Response roundtrip for `RpcResponse::AcpFiles`.
    let files_resp = WireMessage::Response {
        id: 99,
        result: RpcResult::Ok {
            data: RpcResponse::AcpFiles {
                files: json!({
                    "files": ["src/main.rs", "Cargo.toml"],
                    "truncated": false,
                    "source": "git"
                }),
            },
        },
    };
    let encoded_resp = serde_json::to_value(&files_resp).expect("serialize AcpFiles response");
    assert_eq!(encoded_resp["result"]["data"]["kind"], "acp_files");
    assert_eq!(
        encoded_resp["result"]["data"]["payload"]["files"]["source"],
        "git"
    );
    let decoded_resp: WireMessage =
        serde_json::from_value(encoded_resp).expect("deserialize AcpFiles response");
    assert_eq!(decoded_resp, files_resp);
}

#[test]
fn new_acp_rpcs_enforce_readonly_vs_control_authz_tiers() {
    let readonly = AuthzPolicy::new(true, false, DevicePermission::Readonly, false);
    let control_locked = AuthzPolicy::new(true, false, DevicePermission::Control, false);
    let revoked = AuthzPolicy::new(true, true, DevicePermission::Control, true);
    let disabled = AuthzPolicy::new(false, false, DevicePermission::Control, true);

    let list_files = RpcRequest::AcpListFiles {
        session_id: "acp-1".to_owned(),
        query: Some("Cargo".to_owned()),
        limit: Some(10),
    };
    assert_eq!(list_files.authz_tier(), AuthzTier::ReadOnly);
    assert!(authorize(&readonly, list_files.authz_tier(), list_files.method_name()).is_ok());
    assert!(authorize(&control_locked, list_files.authz_tier(), list_files.method_name()).is_ok());
    assert_eq!(
        authorize(&revoked, list_files.authz_tier(), list_files.method_name())
            .unwrap_err()
            .code,
        ErrorCode::DeviceRevoked
    );
    assert_eq!(
        authorize(&disabled, list_files.authz_tier(), list_files.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ServiceDisabled
    );

    let control_rpcs = vec![
        RpcRequest::AcpSetMode {
            session_id: "acp-1".to_owned(),
            mode_id: "code".to_owned(),
        },
        RpcRequest::AcpSetConfig {
            session_id: "acp-1".to_owned(),
            config_id: "_model".to_owned(),
            value: json!("claude-sonnet"),
        },
        RpcRequest::AcpForceStop {
            turn_id: None,
            session_id: "acp-1".to_owned(),
        },
        RpcRequest::AcpCancelWorkItem {
            session_id: "acp-1".to_owned(),
            kind: "session".to_owned(),
            target: "sub-1".to_owned(),
            subagent: None,
        },
        RpcRequest::AcpKillTerminal {
            session_id: "acp-1".to_owned(),
            terminal_id: "term-1".to_owned(),
        },
        RpcRequest::AcpReconnect {
            session_id: "acp-1".to_owned(),
        },
        RpcRequest::AcpResumeSession {
            session_id: "acp-1".to_owned(),
        },
        RpcRequest::AcpClose {
            session_id: "acp-1".to_owned(),
        },
        RpcRequest::AcpForkSession {
            session_id: "acp-1".to_owned(),
            source_native_id: None,
            message_id: None,
            initial_prompt: None,
        },
    ];

    for req in control_rpcs {
        assert_eq!(
            req.authz_tier(),
            AuthzTier::Control,
            "{} must be Control tier",
            req.method_name()
        );
        let err = authorize(&readonly, req.authz_tier(), req.method_name())
            .expect_err("readonly must be denied");
        assert_eq!(err.code, ErrorCode::ForbiddenReadOnly);
        assert!(
            authorize(&control_locked, req.authz_tier(), req.method_name()).is_ok(),
            "control device (even with persistent rules locked) must be allowed for {}",
            req.method_name()
        );
    }
}

#[test]
fn redlines_and_unknown_variant_classification_are_preserved() {
    // None of the 10 new ACP methods may falsely trip secret or heavy-config redlines.
    for method in [
        "acp_list_files",
        "acp_set_mode",
        "acp_set_config",
        "acp_force_stop",
        "acp_cancel_work_item",
        "acp_kill_terminal",
        "acp_reconnect",
        "acp_resume_session",
        "acp_close",
        "acp_fork_session",
    ] {
        assert_eq!(
            classify_forbidden_raw_method(method),
            None,
            "legitimate ACP method '{method}' must not be classified as forbidden"
        );
    }

    // Prompt Secrets and heavy-config write redlines remain strictly enforced.
    assert_eq!(
        classify_forbidden_raw_method("approve_secret"),
        Some(AuthzTier::ForbiddenSecretRedline)
    );
    assert_eq!(
        classify_forbidden_raw_method("read_credential"),
        Some(AuthzTier::ForbiddenSecretRedline)
    );
    assert_eq!(
        classify_forbidden_raw_method("keychain_dump"),
        Some(AuthzTier::ForbiddenSecretRedline)
    );
    assert_eq!(
        classify_forbidden_raw_method("save_config"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("write_config"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("mcp_write"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );
    assert_eq!(
        classify_forbidden_raw_method("install_plugin"),
        Some(AuthzTier::ForbiddenHeavyConfig)
    );

    // Unknown wire methods produce serde's `unknown variant` error so older-host fallback works.
    let unknown_wire = json!({
        "type": "request",
        "id": 7,
        "request": {
            "method": "acp_future_unsupported_rpc",
            "params": { "session_id": "acp-1" }
        }
    });
    let err = serde_json::from_value::<WireMessage>(unknown_wire)
        .expect_err("unknown variant must fail deserialization");
    assert!(
        err.to_string().contains("unknown variant"),
        "expected serde error containing 'unknown variant', got: {err}"
    );
}
