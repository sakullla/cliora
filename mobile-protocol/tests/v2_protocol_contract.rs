//! Contract & security tests for `cliora-remote-v2` upgrades (R5, R6, ADR-1).

use std::collections::BTreeMap;
use std::io::Write;

use flate2::write::DeflateEncoder;
use flate2::Compression;
use mobile_protocol::{
    authorize, classify_forbidden_raw_method, encode_forward_frame, parse_forward_frame,
    verify_relay_register_mac, AcpSessionSummary, ActionAckPayload, AuthzPolicy, AuthzTier,
    BatchPermissionItemResult, BatchPermissionItemStatus, ClientHandshake,
    DesensitizedNotification, DevicePermission, ErrorCode, IdentityKeyPair, NotifyEventType,
    PairingTicket, ProtocolError, PushEventKind, RelayErrorCode, RelayFrame, RemoteEvent,
    RemotePermissionProfile, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult, ServerHandshake,
    WireMessage, WorkbenchSummaryPayload, ACP_EVENT_CATCHUP_CAPACITY, COMPRESS_MIN_BYTES,
    ENCRYPTED_FRAME_OVERHEAD, ENCRYPTED_FRAME_VERSION, MAX_DECOMPRESSED_BYTES, PAIRING_URI_PREFIX,
    PAYLOAD_CODEC_DEFLATE_RAW, PAYLOAD_CODEC_RAW, PROTOCOL_NAME, PROTOCOL_VERSION,
};
use serde_json::json;

#[test]
fn protocol_v2_constants_and_explicit_version_mismatch_errors() {
    assert_eq!(PROTOCOL_NAME, "cliora-remote-v2");
    assert_eq!(PROTOCOL_VERSION, 2);
    assert_eq!(PAIRING_URI_PREFIX, "cliora-pair://v2/");
    assert_eq!(ENCRYPTED_FRAME_VERSION, 0x02);
    assert_eq!(ACP_EVENT_CATCHUP_CAPACITY, 2048);

    // Explicit error codes serialize to canonical snake_case.
    assert_eq!(
        serde_json::to_string(&ErrorCode::ProtocolVersionMismatch).unwrap(),
        "\"protocol_version_mismatch\""
    );
    assert_eq!(
        serde_json::to_string(&RelayErrorCode::ProtocolVersionMismatch).unwrap(),
        "\"protocol_version_mismatch\""
    );
    assert_eq!(
        serde_json::to_string(&RelayErrorCode::HostReplaced).unwrap(),
        "\"host_replaced\""
    );
    assert_eq!(
        serde_json::to_string(&RelayErrorCode::RateLimited).unwrap(),
        "\"rate_limited\""
    );

    let err_payload = RpcErrorPayload::protocol_version_mismatch(PROTOCOL_NAME, "cliora-remote-v1");
    assert_eq!(err_payload.code, ErrorCode::ProtocolVersionMismatch);
    assert!(err_payload.message.contains("cliora-remote-v2"));
    assert!(err_payload.message.contains("cliora-remote-v1"));

    // Legacy v1 pairing URI prefix yields explicit ProtocolVersionMismatch.
    assert!(matches!(
        PairingTicket::decode_uri("cliora-pair://v1/e30", 1_700_000_000),
        Err(ProtocolError::ProtocolVersionMismatch { ref expected, ref actual })
            if expected == "2" && actual == "1"
    ));
    assert!(matches!(
        PairingTicket::decode_any("cliora-pair://v1/e30", 1_700_000_000),
        Err(ProtocolError::ProtocolVersionMismatch { ref expected, ref actual })
            if expected == "2" && actual == "1"
    ));

    // Legacy v1 RelayRegister JSON (omitting session_epoch) decodes cleanly and triggers
    // explicit ProtocolVersionMismatch instead of a generic JSON error.
    let v1_reg_json = json!({
        "protocol": "cliora-remote-v1",
        "room_id": "room-1",
        "role": "host",
        "conn_id": "h1",
        "timestamp": 1_700_000_000u64,
        "nonce_b64": "bm9uY2U=",
        "auth_mac_b64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    });
    let mut raw_v1 = vec![0x01u8];
    raw_v1.extend_from_slice(&serde_json::to_vec(&v1_reg_json).unwrap());
    let decoded = RelayFrame::decode(&raw_v1).expect("legacy register decodes for version check");
    let RelayFrame::Register(reg) = decoded else {
        panic!("expected Register");
    };
    assert_eq!(reg.session_epoch, 0);
    assert!(matches!(
        verify_relay_register_mac(b"room-secret", &reg, 1_700_000_000, 300),
        Err(ProtocolError::ProtocolVersionMismatch { ref expected, ref actual })
            if expected == "cliora-remote-v2" && actual == "cliora-remote-v1"
    ));
}

#[test]
fn aead_v2_deflate_raw_compression_incompressible_fallback_and_zip_bomb_defense() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let device_kp = IdentityKeyPair::generate().unwrap();
    let (c_hs, c_hello) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), 100).unwrap();
    let (s_hs, s_hello) = ServerHandshake::respond(
        &host_kp,
        &c_hello,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    let (c_fin, client_cipher, _) = c_hs.process_server_hello(&s_hello).unwrap();
    let (server_cipher, _) = s_hs.verify_client_finish(&c_fin).unwrap();

    let (mut c_tx, _c_rx) = client_cipher.split();
    let (_s_tx, mut s_rx) = server_cipher.split();

    // 1. Small payload (< 1024 B) is stored uncompressed (frame len == plaintext + 27B overhead).
    let small = vec![b'A'; COMPRESS_MIN_BYTES - 1];
    let enc_small = c_tx.encrypt(&small).unwrap();
    assert_eq!(enc_small[0], ENCRYPTED_FRAME_VERSION);
    assert_eq!(enc_small.len(), small.len() + ENCRYPTED_FRAME_OVERHEAD);
    assert_eq!(s_rx.decrypt(&enc_small).unwrap(), small);

    // 2. Large compressible JSON (>= 1024 B) is compressed with deflate-raw, shrinking wire size dramatically.
    let big_json = serde_json::to_vec(&json!({
        "type": "event",
        "seq": 99,
        "lines": vec!["pub fn handle_request() -> Result<(), Error> { Ok(()) }"; 200],
    }))
    .unwrap();
    assert!(big_json.len() > 8000);
    let enc_big = c_tx.encrypt(&big_json).unwrap();
    assert!(
        enc_big.len() < big_json.len() / 5,
        "expected strong deflate-raw compression: raw={} wire={}",
        big_json.len(),
        enc_big.len()
    );
    assert_eq!(s_rx.decrypt(&enc_big).unwrap(), big_json);

    // 3. Large incompressible random-like payload falls back to PAYLOAD_CODEC_RAW (0x00).
    let mut prng = 0x1234_5678_9ABC_DEF0u64;
    let mut incompressible = vec![0u8; 4096];
    for chunk in incompressible.chunks_mut(8) {
        prng ^= prng >> 12;
        prng ^= prng << 25;
        prng ^= prng >> 27;
        let v = prng.wrapping_mul(0x2545_F491_4F6C_DD1D).to_le_bytes();
        chunk.copy_from_slice(&v[..chunk.len()]);
    }
    let enc_raw = c_tx.encrypt(&incompressible).unwrap();
    assert_eq!(enc_raw.len(), incompressible.len() + ENCRYPTED_FRAME_OVERHEAD);
    assert_eq!(s_rx.decrypt(&enc_raw).unwrap(), incompressible);

    // 4. Legacy v1 header version (0x01) is rejected with ProtocolVersionMismatch.
    let mut v1_frame = enc_small.clone();
    v1_frame[0] = 0x01;
    assert!(matches!(
        s_rx.decrypt(&v1_frame),
        Err(ProtocolError::ProtocolVersionMismatch { ref expected, ref actual })
            if expected == "0x02" && actual == "0x01"
    ));

    // 5. Zip bomb expanding beyond MAX_DECOMPRESSED_BYTES is rejected cleanly without advancing seq.
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    let zeros = vec![0u8; 64 * 1024];
    let mut written = 0usize;
    while written <= MAX_DECOMPRESSED_BYTES + 64 * 1024 {
        encoder.write_all(&zeros).unwrap();
        written += zeros.len();
    }
    let bomb_compressed = encoder.finish().unwrap();
    assert!(bomb_compressed.len() < 32 * 1024, "bomb must fit easily in one frame");
    let mut bomb_inner = Vec::with_capacity(1 + bomb_compressed.len());
    bomb_inner.push(PAYLOAD_CODEC_DEFLATE_RAW);
    bomb_inner.extend_from_slice(&bomb_compressed);
    let bomb_frame = c_tx.encrypt_raw_inner(&bomb_inner).unwrap();
    let seq_before_bomb = s_rx.next_expected_seq();
    assert!(matches!(
        s_rx.decrypt(&bomb_frame),
        Err(ProtocolError::FrameTooLarge { max, .. }) if max == MAX_DECOMPRESSED_BYTES
    ));
    assert_eq!(s_rx.next_expected_seq(), seq_before_bomb);

    // 6. Unknown codec byte is rejected cleanly.
    // Re-sync a fresh pair for unknown codec + empty inner payload tests.
    let (c_hs2, c_hello2) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), 101).unwrap();
    let (s_hs2, s_hello2) = ServerHandshake::respond(
        &host_kp,
        &c_hello2,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    let (c_fin2, client_cipher2, _) = c_hs2.process_server_hello(&s_hello2).unwrap();
    let (server_cipher2, _) = s_hs2.verify_client_finish(&c_fin2).unwrap();
    let (mut c_tx2, _) = client_cipher2.split();
    let (_, mut s_rx2) = server_cipher2.split();

    let unknown_codec_frame = c_tx2.encrypt_raw_inner(&[0x7F, b'{', b'}']).unwrap();
    assert!(matches!(
        s_rx2.decrypt(&unknown_codec_frame),
        Err(ProtocolError::InvalidFrame(_))
    ));

    // Valid raw inner frame using explicit PAYLOAD_CODEC_RAW still succeeds.
    let (c_hs3, c_hello3) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), 102).unwrap();
    let (s_hs3, s_hello3) = ServerHandshake::respond(
        &host_kp,
        &c_hello3,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    let (c_fin3, client_cipher3, _) = c_hs3.process_server_hello(&s_hello3).unwrap();
    let (server_cipher3, _) = s_hs3.verify_client_finish(&c_fin3).unwrap();
    let (mut c_tx3, _) = client_cipher3.split();
    let (_, mut s_rx3) = server_cipher3.split();
    let raw_explicit = c_tx3.encrypt_raw_inner(&[PAYLOAD_CODEC_RAW, b'o', b'k']).unwrap();
    assert_eq!(s_rx3.decrypt(&raw_explicit).unwrap(), b"ok");
}

#[test]
fn relay_zero_copy_forward_parser_and_encoder_roundtrip() {
    let encoded = encode_forward_frame("client-9", b"opaque-e2ee-bytes").unwrap();
    let parsed = parse_forward_frame(&encoded).unwrap().expect("forward frame");
    assert_eq!(parsed, ("client-9", b"opaque-e2ee-bytes".as_slice()));

    // Non-forward frames return Ok(None) so callers fall back to RelayFrame::decode.
    let ping_bytes = RelayFrame::Ping { timestamp: 42 }.encode().unwrap();
    assert_eq!(parse_forward_frame(&ping_bytes).unwrap(), None);
}

#[test]
fn v2_rpcs_events_authz_and_desensitized_push_fields_roundtrip() {
    let readonly = AuthzPolicy::new(true, false, DevicePermission::Readonly, false);
    let control = AuthzPolicy::new(true, false, DevicePermission::Control, false);

    let cases: Vec<(RpcRequest, &str, AuthzTier)> = vec![
        (
            RpcRequest::Subscribe {
                acp_cursors: BTreeMap::from([("s1".to_owned(), 10)]),
                pty_offsets: BTreeMap::new(),
                focused_session_id: Some("s1".to_owned()),
                summary_only: true,
            },
            "subscribe",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::SetFocusSession {
                session_id: Some("s2".to_owned()),
            },
            "set_focus_session",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::SetFocusSession { session_id: None },
            "set_focus_session",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::WorkbenchSummary,
            "workbench_summary",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::AcpGetSnapshot {
                session_id: "s1".to_owned(),
                tail_limit: Some(80),
                before_seq: Some(120),
            },
            "acp_get_snapshot",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::AcpGetWorktreeFileDiff {
                session_id: "s1".to_owned(),
                path: "src/main.rs".to_owned(),
                review_scope: Some("worktree".to_owned()),
            },
            "acp_get_worktree_file_diff",
            AuthzTier::ReadOnly,
        ),
        (
            RpcRequest::AcpQueueReorder {
                session_id: "s1".to_owned(),
                item_id: "q-3".to_owned(),
                delta: -1,
            },
            "acp_queue_reorder",
            AuthzTier::Control,
        ),
    ];

    for (idx, (req, expected_name, expected_tier)) in cases.into_iter().enumerate() {
        assert_eq!(req.method_name(), expected_name);
        assert_eq!(req.authz_tier(), expected_tier);
        assert_eq!(classify_forbidden_raw_method(expected_name), None);

        match expected_tier {
            AuthzTier::ReadOnly => {
                assert!(authorize(&readonly, expected_tier, expected_name).is_ok());
            }
            AuthzTier::Control => {
                assert_eq!(
                    authorize(&readonly, expected_tier, expected_name)
                        .unwrap_err()
                        .code,
                    ErrorCode::ForbiddenReadOnly
                );
                assert!(authorize(&control, expected_tier, expected_name).is_ok());
            }
            _ => unreachable!(),
        }

        let wire = WireMessage::Request {
            id: idx as u64 + 1,
            request: req,
        };
        let json_val = serde_json::to_value(&wire).unwrap();
        let decoded: WireMessage = serde_json::from_value(json_val).unwrap();
        assert_eq!(decoded, wire);
    }

    // WorkbenchSummary + windowed AcpSnapshot + merged AcpWorktreeFileDiff responses roundtrip.
    let responses = vec![
        RpcResponse::WorkbenchSummary(WorkbenchSummaryPayload {
            host_id: "host-1".to_owned(),
            host_name: "Studio Mac".to_owned(),
            generated_at: 1_765_000_000,
            attention: vec![],
            secret_notices: vec![],
            acp_sessions: vec![AcpSessionSummary {
                id: "acp-1".to_owned(),
                tool_id: "claude".to_owned(),
                project_id: Some("proj-1".to_owned()),
                directory: "/repo".to_owned(),
                state: "running".to_owned(),
                title: Some("Refactor relay".to_owned()),
                custom_title: None,
                archived: false,
                pending_count: 1,
                timeline_count: 42,
                last_message_preview: Some("Working on hub.rs".to_owned()),
                seq: 108,
                updated_at: 1_765_000_000,
                has_ssh_owner: false,
                end_reason: String::new(),
                permission_profile: RemotePermissionProfile::Manual,
                permission_profile_locked: false,
                native_id: Some("native-1".to_owned()),
                reply_marker: Some(mobile_protocol::AcpReplyMarker {
                    message_id: Some("message-7".to_owned()),
                    length: 17,
                    outcome: "end_turn".to_owned(),
                    turn_id: Some("turn-6".to_owned()),
                }),
            }],
            pty_sessions: vec![],
            pty_grids: vec![],
            unattached_remote_sessions: vec![],
        }),
        RpcResponse::AcpSnapshot {
            session: json!({ "id": "acp-1", "timeline": [] }),
            has_more_history: true,
            oldest_seq: Some(40),
            total_items: Some(120),
        },
        RpcResponse::AcpWorktreeFileDiff {
            diff: json!({ "path": "src/lib.rs", "change": "modify" }),
            review_diff: Some(json!({ "scope": "worktree", "hunks": [] })),
        },
        RpcResponse::ActionAck(ActionAckPayload {
            settled: true,
            already_settled: false,
            detail: Some("partial batch".to_owned()),
            batch_results: Some(vec![
                BatchPermissionItemResult {
                    request_id: "perm-1".to_owned(),
                    status: BatchPermissionItemStatus::Settled,
                    error: None,
                },
                BatchPermissionItemResult {
                    request_id: "perm-2".to_owned(),
                    status: BatchPermissionItemStatus::AlreadySettled,
                    error: None,
                },
                BatchPermissionItemResult {
                    request_id: "perm-3".to_owned(),
                    status: BatchPermissionItemStatus::Failed,
                    error: Some("option not allowed".to_owned()),
                },
            ]),
        }),
    ];
    for (idx, resp) in responses.into_iter().enumerate() {
        let msg = WireMessage::Response {
            id: idx as u64 + 1,
            result: RpcResult::Ok { data: resp },
        };
        let encoded = serde_json::to_string(&msg).unwrap();
        let decoded: WireMessage = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, msg);
    }

    // StreamLagged event roundtrip.
    let lagged = WireMessage::Event {
        seq: 77,
        event: RemoteEvent::StreamLagged {
            session_id: Some("acp-1".to_owned()),
            dropped: 14,
        },
    };
    let enc_lagged = serde_json::to_string(&lagged).unwrap();
    let dec_lagged: WireMessage = serde_json::from_str(&enc_lagged).unwrap();
    assert_eq!(dec_lagged, lagged);

    // Desensitized Web Push event_kind mapping & host_name sanitization.
    for (event_type, expected_kind) in [
        (NotifyEventType::Approval, PushEventKind::Approval),
        (NotifyEventType::Answer, PushEventKind::Answer),
        (NotifyEventType::Failure, PushEventKind::Failure),
        (NotifyEventType::Completed, PushEventKind::Completed),
        (NotifyEventType::SecretDesktopOnly, PushEventKind::Attention),
        (NotifyEventType::Test, PushEventKind::Attention),
    ] {
        let notif = DesensitizedNotification::new_sanitized(
            event_type,
            "host-9",
            "MacBook\n{{cliora-secret:abc}}",
            Some("acp-1".to_owned()),
            None,
            None,
            None,
            1_765_000_000,
            "Waiting",
        );
        let wp = notif.to_web_push_payload(true);
        assert_eq!(wp.event_kind, expected_kind);
        assert_eq!(wp.host_name, "MacBook [redacted]");
        assert!(!wp.host_name.contains('\n'));
        assert!(!wp.host_name.contains("cliora-secret"));
    }
}
