use std::collections::BTreeMap;

#[test]
fn turn_actions_preserve_the_selected_mode_and_accept_legacy_queue_messages() {
    for (method, params) in [
        ("acp_queue_add", serde_json::json!({"session_id": "s", "text": "test"})),
        ("acp_queue_send_now", serde_json::json!({"session_id": "s", "item_id": "i"})),
    ] {
        let mut wire = serde_json::json!({"method": method, "params": params});
        let legacy: RpcRequest = serde_json::from_value(wire.clone()).unwrap();
        assert!(serde_json::to_value(legacy).unwrap()["params"].get("action").is_none());
        for interrupt in [false, true] {
            wire["params"]["action"] = serde_json::json!({"turn_id": "turn-1", "interrupt": interrupt});
            let request: RpcRequest = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(serde_json::to_value(request).unwrap()["params"]["action"], wire["params"]["action"]);
        }
        wire["params"]["action"] = serde_json::json!({"turn_id": "turn-1"});
        assert!(serde_json::from_value::<RpcRequest>(wire).is_err());
    }
}

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use mobile_protocol::{
    authorize, classify_forbidden_raw_method, compute_relay_register_mac, constant_time_token_eq,
    derive_id_from_pubkey_bytes, derive_room_token, sanitize_notification_text,
    sort_attention_items, verify_relay_register_mac, AccessDecision, AcpCatchUpPayload,
    AcpHunkRevertOutcomePayload, AcpRevertOutcomePayload, AcpUndoOutcomePayload, ActionAckPayload,
    AttentionItem, AttentionKind, AuditEventKind, AuditOutcome, AuthzPolicy, AuthzTier,
    BatchPermissionDecision, ClientHandshake, ConnectionState, DesensitizedNotification,
    DevicePermission, DevicePlatform, ElicitationAction, EndpointCandidate, ErrorCode,
    HandshakeMessage, HostStatusPayload, HunkRange, IdentityKeyPair, LaunchCatalogPayload,
    NotifyChannelKind, NotifyEventType, OfflineOverviewCache, OverviewSnapshotPayload, PairRequest,
    PairResponse, PairingTicket, PairingTicketStore, ProtocolError, PtyGridState, PtyReplayPayload,
    PtyWidthOwner, PublicIdentity, RelayErrorCode, RelayFrame, RelayRegister, RelayRegistered,
    RelayRole, RemoteAcpAttachment, RemoteAuditEntry, RemoteEvent, RemoteLaunchInteraction,
    RemoteLaunchMode, RemoteLaunchRequest, RemoteNotifyChannelStatus, RemotePromptDocument,
    RemotePromptSummary, RewindTarget, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult,
    SecretApprovalReadonlyNotice, ServerHandshake, SessionKind, SubscribeResult, TransportKind,
    WireMessage, WorkbenchSnapshotPayload, DEFAULT_RELAY_AUTH_SKEW_SECS, MAX_FRAME_BYTES,
    MAX_PLAINTEXT_BYTES, MAX_RELAY_CONN_ID_LEN, PAIRING_URI_PREFIX, PROTOCOL_NAME,
    PROTOCOL_VERSION,
};

fn sample_endpoints() -> Vec<EndpointCandidate> {
    vec![
        EndpointCandidate::new(TransportKind::Lan, "ws://192.168.1.42:39420/ws"),
        EndpointCandidate::new(TransportKind::Tailscale, "ws://100.64.12.5:39420/ws"),
        EndpointCandidate::new(TransportKind::Tunnel, "wss://cliora-box.example.com/ws"),
        EndpointCandidate::new(TransportKind::Relay, "wss://relay.example.com/ws"),
    ]
}

#[test]
fn identity_keygen_derivation_and_signatures() {
    let kp = IdentityKeyPair::generate().expect("generate keypair");
    let secret_b64 = kp.to_secret_b64();
    let restored = IdentityKeyPair::from_secret_b64(&secret_b64).expect("restore keypair");

    let pub_a = kp.public_identity();
    let pub_b = restored.public_identity();
    assert_eq!(pub_a, pub_b);
    assert_eq!(pub_a.host_id().len(), 32);
    assert_eq!(pub_a.host_id(), pub_a.device_id());
    assert_eq!(pub_a.fingerprint().len(), 19); // XXXX-XXXX-XXXX-XXXX

    // Debug output must not leak raw secret seed base64.
    let debug_str = format!("{kp:?}");
    assert!(!debug_str.contains(secret_b64.as_str()));

    let msg = b"cliora-remote-v1-signature-test";
    let sig_b64 = kp.sign_b64(msg);
    pub_b.verify_b64(msg, &sig_b64).expect("valid signature");
    assert!(matches!(
        pub_b.verify_b64(b"tampered", &sig_b64),
        Err(ProtocolError::InvalidSignature)
    ));

    // Weak / small-order Ed25519 public keys MUST be rejected (R2 strict verification).
    let mut identity_point = [0u8; 32];
    identity_point[0] = 1; // Compressed Edwards identity point (order 1)
    assert!(matches!(
        PublicIdentity::from_bytes(identity_point),
        Err(ProtocolError::InvalidSignature)
    ));

    // Order-2 torsion point: y = -1 mod p = p - 1 = [0xec, 0xff, ..., 0xff, 0x7f]
    let mut order_two_point = [0xffu8; 32];
    order_two_point[0] = 0xec;
    order_two_point[31] = 0x7f;
    assert!(matches!(
        PublicIdentity::from_bytes(order_two_point),
        Err(ProtocolError::InvalidSignature)
    ));

    // Forged PairingTicket carrying the identity point A=[1,0..0] with R=[1,0..0], S=[0..0]
    // would validate under non-strict verify but MUST fail strict PublicIdentity checks.
    let mut forged_sig = [0u8; 64];
    forged_sig[0] = 1;
    let forged_ticket = PairingTicket {
        version: PROTOCOL_VERSION,
        ticket_id: "forged-weak-key".to_owned(),
        host_id: derive_id_from_pubkey_bytes(&identity_point),
        host_name: "WeakHost".to_owned(),
        host_pubkey_b64: B64_STD.encode(identity_point),
        pairing_secret_b64: B64_STD.encode([42u8; 32]),
        endpoints: sample_endpoints(),
        relay_room_id: None,
        relay_room_token_b64: None,
        issued_at: 1000,
        expires_at: 2000,
        host_signature_b64: B64_STD.encode(forged_sig),
    };
    let forged_uri = forged_ticket.encode_uri().unwrap();
    assert!(matches!(
        PairingTicket::decode_uri(&forged_uri, 1000),
        Err(ProtocolError::InvalidSignature)
    ));
}

#[test]
fn pairing_ticket_encode_decode_expiry_and_tamper() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let now = 1_765_000_000u64;
    let ticket = PairingTicket::issue(
        &host_kp,
        "Workstation-Linux",
        sample_endpoints(),
        Some("room-alpha".to_owned()),
        Some("dGVzdC1yb29tLXRva2Vu".to_owned()),
        now,
        300,
    )
    .expect("issue ticket");

    let uri = ticket.encode_uri().expect("encode uri");
    assert!(uri.starts_with(PAIRING_URI_PREFIX));

    // Debug output of PairingTicket and PairingTicketStore must redact secrets.
    let ticket_dbg = format!("{ticket:?}");
    assert!(!ticket_dbg.contains(&ticket.pairing_secret_b64));
    assert!(!ticket_dbg.contains("dGVzdC1yb29tLXRva2Vu"));
    assert!(ticket_dbg.contains("<redacted>"));
    let mut dbg_store = PairingTicketStore::new();
    dbg_store.insert(ticket.clone());
    let store_dbg = format!("{dbg_store:?}");
    assert!(!store_dbg.contains(&ticket.pairing_secret_b64));
    assert!(!store_dbg.contains("dGVzdC1yb29tLXRva2Vu"));

    // Valid at issuance and exact expiration boundary.
    let decoded = PairingTicket::decode_uri(&uri, now).expect("decode valid");
    assert_eq!(decoded, ticket);
    PairingTicket::decode_uri(&uri, now + 300).expect("valid at boundary");

    // Rejected after expiry.
    let err = PairingTicket::decode_uri(&uri, now + 301).expect_err("must expire");
    assert!(matches!(err, ProtocolError::PairingTicketExpired { .. }));

    // Tampered ticket fields fail Ed25519 signature verification.
    let mut tampered = ticket.clone();
    tampered.host_name = "Evil-Host".to_owned();
    let tampered_uri = tampered.encode_uri().unwrap();
    assert!(matches!(
        PairingTicket::decode_uri(&tampered_uri, now),
        Err(ProtocolError::InvalidSignature)
    ));

    // Tampered expires_at fails signature verification.
    let mut extended = ticket.clone();
    extended.expires_at += 9999;
    let extended_uri = extended.encode_uri().unwrap();
    assert!(matches!(
        PairingTicket::decode_uri(&extended_uri, now),
        Err(ProtocolError::InvalidSignature)
    ));

    // Tampered host_id fails host mismatch check.
    let mut wrong_host = ticket.clone();
    wrong_host.host_id = "00000000000000000000000000000000".to_owned();
    let wrong_host_uri = wrong_host.encode_uri().unwrap();
    assert!(matches!(
        PairingTicket::decode_uri(&wrong_host_uri, now),
        Err(ProtocolError::PairingHostMismatch)
    ));

    // Invalid prefix rejected.
    assert!(matches!(
        PairingTicket::decode_uri("https://example.com/pair", now),
        Err(ProtocolError::InvalidPairingUri(_))
    ));
}

#[test]
fn pairing_exchange_and_single_use_store() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let device_kp = IdentityKeyPair::generate().unwrap();
    let now = 1_765_000_000u64;

    let ticket = PairingTicket::issue(
        &host_kp,
        "Studio-Mac",
        sample_endpoints(),
        Some("room-1".to_owned()),
        None,
        now,
        300,
    )
    .unwrap();

    let mut store = PairingTicketStore::new();
    store.insert(ticket.clone());
    assert_eq!(store.active_count(), 1);

    let req = PairRequest::build(
        &ticket,
        &device_kp,
        &[7u8; 32],
        "iPhone 16 Pro",
        DevicePlatform::Ios,
    )
    .unwrap();

    // Tampered request fails verification (tested directly on ticket without consuming store).
    let mut tampered_req = req.clone();
    tampered_req.device_name = "Spoofed".to_owned();
    assert!(matches!(
        tampered_req.verify(&ticket, now),
        Err(ProtocolError::PairingMacMismatch)
    ));

    // First atomic consumption succeeds.
    let (consumed_ticket, verified_device) = store
        .verify_and_consume(&req, now + 10)
        .expect("first consume succeeds");
    assert_eq!(consumed_ticket.ticket_id, ticket.ticket_id);
    assert_eq!(verified_device, device_kp.public_identity());
    assert_eq!(store.active_count(), 0);

    // Replay of the exact same ticket is rejected.
    assert!(matches!(
        store.verify_and_consume(&req, now + 11),
        Err(ProtocolError::PairingTicketReplayed)
    ));

    // Host signs pairing receipt and mobile verifies it.
    let resp = PairResponse::sign(
        &host_kp,
        &ticket.ticket_id,
        "Studio-Mac",
        &verified_device,
        DevicePermission::Control,
        sample_endpoints(),
        Some("room-1".to_owned()),
        now + 10,
    );
    resp.verify(
        &host_kp.public_identity(),
        &device_kp.public_identity(),
        &ticket.ticket_id,
    )
    .expect("valid pair response");

    // Wrong host identity fails receipt verification.
    let other_host = IdentityKeyPair::generate().unwrap();
    assert!(matches!(
        resp.verify(
            &other_host.public_identity(),
            &device_kp.public_identity(),
            &ticket.ticket_id
        ),
        Err(ProtocolError::PairingHostMismatch)
    ));

    // Expired ticket in store is rejected and pruned.
    let expired_ticket =
        PairingTicket::issue(&host_kp, "Studio-Mac", vec![], None, None, now, 60).unwrap();
    let expired_req = PairRequest::build(
        &expired_ticket,
        &device_kp,
        &[9u8; 32],
        "Pixel",
        DevicePlatform::Android,
    )
    .unwrap();
    store.insert(expired_ticket);
    assert!(matches!(
        store.verify_and_consume(&expired_req, now + 61),
        Err(ProtocolError::PairingTicketExpired { .. })
    ));
    assert_eq!(store.active_count(), 0);
}

#[test]
fn web_platform_pairing_and_web_fragment_decoding() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let web_device_kp = IdentityKeyPair::generate().unwrap();
    let now = 1_765_000_100u64;

    // `DevicePlatform::Web` serializes and deserializes as `"web"`.
    assert_eq!(serde_json::to_string(&DevicePlatform::Web).unwrap(), "\"web\"");
    assert_eq!(
        serde_json::from_str::<DevicePlatform>("\"web\"").unwrap(),
        DevicePlatform::Web
    );

    let ticket = PairingTicket::issue(
        &host_kp,
        "Studio-Mac",
        sample_endpoints(),
        None,
        None,
        now,
        300,
    )
    .unwrap();

    let payload_b64 = ticket.encode_base64url().unwrap();
    let web_url = format!("https://demo.trycloudflare.com/#pair={payload_b64}&session=acp-1&kind=acp");
    let decoded_from_web = PairingTicket::decode_any(&web_url, now + 5).unwrap();
    assert_eq!(decoded_from_web, ticket);

    let uri = ticket.encode_uri().unwrap();
    let decoded_from_uri = PairingTicket::decode_any(&uri, now + 5).unwrap();
    assert_eq!(decoded_from_uri, ticket);

    // PairRequest with `DevicePlatform::Web` binds platform `"web"` into MAC + Ed25519 transcript.
    let req = PairRequest::build(
        &ticket,
        &web_device_kp,
        &[11u8; 32],
        "Safari on iPhone",
        DevicePlatform::Web,
    )
    .unwrap();
    let verified = req.verify(&ticket, now + 5).expect("valid web pair request");
    assert_eq!(verified, web_device_kp.public_identity());

    // Tampering platform from `Web` to `Ios` must fail MAC verification.
    let mut tampered = req;
    tampered.platform = DevicePlatform::Ios;
    assert!(matches!(
        tampered.verify(&ticket, now + 5),
        Err(ProtocolError::PairingMacMismatch)
    ));
}

#[test]
fn mutual_x25519_ed25519_handshake_and_mitm_rejections() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let device_kp = IdentityKeyPair::generate().unwrap();
    let now = 1_765_000_500u64;

    // 1. Happy path mutual handshake.
    let (client_hs, client_hello) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), now).unwrap();

    let (server_hs, server_hello) = ServerHandshake::respond(
        &host_kp,
        &client_hello,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();

    let (client_finish, mut client_cipher, client_outcome) =
        client_hs.process_server_hello(&server_hello).unwrap();
    let (mut server_cipher, server_outcome) =
        server_hs.verify_client_finish(&client_finish).unwrap();

    assert_eq!(
        client_outcome.session_binding_id_hex,
        server_outcome.session_binding_id_hex
    );
    assert_eq!(client_outcome.peer_id, host_kp.public_identity().host_id());
    assert_eq!(
        server_outcome.peer_id,
        device_kp.public_identity().device_id()
    );
    assert_eq!(client_outcome.permission, DevicePermission::Control);
    assert!(!client_outcome.allow_persistent_rules);

    // Bidirectional encrypted traffic works immediately.
    let ct1 = client_cipher.encrypt(b"hello desktop").unwrap();
    assert_eq!(server_cipher.decrypt(&ct1).unwrap(), b"hello desktop");
    let ct2 = server_cipher.encrypt(b"hello mobile").unwrap();
    assert_eq!(client_cipher.decrypt(&ct2).unwrap(), b"hello mobile");

    // 2. MITM modifying negotiated policy flags in ServerHello is rejected.
    let (client_hs2, client_hello2) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), now).unwrap();
    let (_server_hs2, mut server_hello2) = ServerHandshake::respond(
        &host_kp,
        &client_hello2,
        device_kp.public_identity(),
        DevicePermission::Readonly,
        false,
    )
    .unwrap();
    server_hello2.allow_persistent_rules = true;
    assert!(matches!(
        client_hs2.process_server_hello(&server_hello2),
        Err(ProtocolError::InvalidSignature)
    ));

    // 3. Impostor host is rejected by client.
    let rogue_host = IdentityKeyPair::generate().unwrap();
    let (client_hs3, client_hello3) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), now).unwrap();
    let (_rogue_hs, rogue_hello) = ServerHandshake::respond(
        &rogue_host,
        &client_hello3,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    assert!(matches!(
        client_hs3.process_server_hello(&rogue_hello),
        Err(ProtocolError::HandshakeFailed(_))
    ));

    // 4. Unauthorized device rejected by server.
    let rogue_device = IdentityKeyPair::generate().unwrap();
    let (_c_hs4, rogue_client_hello) =
        ClientHandshake::initiate(rogue_device, host_kp.public_identity(), now).unwrap();
    assert!(matches!(
        ServerHandshake::respond(
            &host_kp,
            &rogue_client_hello,
            device_kp.public_identity(),
            DevicePermission::Control,
            false,
        ),
        Err(ProtocolError::HandshakeFailed(_))
    ));

    // 5. Low-order all-zero X25519 ephemeral key rejected.
    let (_c_hs5, mut bad_eph_hello) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), now).unwrap();
    bad_eph_hello.client_ephemeral_pub_b64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_owned();
    assert!(matches!(
        ServerHandshake::respond(
            &host_kp,
            &bad_eph_hello,
            device_kp.public_identity(),
            DevicePermission::Control,
            false,
        ),
        Err(ProtocolError::HandshakeFailed(_))
    ));

    // 6. Tampered ClientFinish rejected by server.
    let (client_hs6, client_hello6) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), now).unwrap();
    let (server_hs6, server_hello6) = ServerHandshake::respond(
        &host_kp,
        &client_hello6,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    let (mut finish6, _, _) = client_hs6.process_server_hello(&server_hello6).unwrap();
    finish6.device_signature_b64 = host_kp.sign_b64(b"wrong-signer");
    assert!(matches!(
        server_hs6.verify_client_finish(&finish6),
        Err(ProtocolError::InvalidSignature)
    ));

    // 7. HandshakeMessage JSON roundtrip.
    let wire = HandshakeMessage::ClientHello(client_hello);
    let encoded = serde_json::to_string(&wire).unwrap();
    let decoded: HandshakeMessage = serde_json::from_str(&encoded).unwrap();
    assert_eq!(decoded, wire);
}

#[test]
fn directional_aead_anti_replay_reflection_and_tamper_resilience() {
    let host_kp = IdentityKeyPair::generate().unwrap();
    let device_kp = IdentityKeyPair::generate().unwrap();

    let (client_hs, client_hello) =
        ClientHandshake::initiate(device_kp.clone(), host_kp.public_identity(), 100).unwrap();
    let (server_hs, server_hello) = ServerHandshake::respond(
        &host_kp,
        &client_hello,
        device_kp.public_identity(),
        DevicePermission::Control,
        false,
    )
    .unwrap();
    let (client_finish, client_cipher, _) =
        client_hs.process_server_hello(&server_hello).unwrap();
    let (server_cipher, _) = server_hs.verify_client_finish(&client_finish).unwrap();

    let (mut client_tx, mut client_rx) = client_cipher.split();
    let (mut server_tx, mut server_rx) = server_cipher.split();

    let f0 = client_tx.encrypt(b"frame-0").unwrap();
    let f1 = client_tx.encrypt(b"frame-1").unwrap();
    let f2 = client_tx.encrypt(b"frame-2").unwrap();

    // Reflection attack: client's own ciphertext echoed back to client fails.
    assert!(matches!(
        client_rx.decrypt(&f0),
        Err(ProtocolError::CryptoFailure(_))
    ));

    // Normal decrypt of frame 0 succeeds.
    assert_eq!(server_rx.decrypt(&f0).unwrap(), b"frame-0");
    assert_eq!(server_rx.next_expected_seq(), 1);

    // Replay of frame 0 is rejected.
    assert!(matches!(
        server_rx.decrypt(&f0),
        Err(ProtocolError::NonceReplay {
            expected: 1,
            received: 0
        })
    ));

    // Out-of-order frame 2 before frame 1 is rejected and does NOT advance expected seq.
    assert!(matches!(
        server_rx.decrypt(&f2),
        Err(ProtocolError::NonceReplay {
            expected: 1,
            received: 2
        })
    ));
    assert_eq!(server_rx.next_expected_seq(), 1);

    // Tampered ciphertext on frame 1 fails AEAD and does NOT poison counter.
    let mut forged = f1.clone();
    let last = forged.len() - 1;
    forged[last] ^= 0x55;
    assert!(matches!(
        server_rx.decrypt(&forged),
        Err(ProtocolError::CryptoFailure(_))
    ));
    assert_eq!(server_rx.next_expected_seq(), 1);

    // Genuine frame 1 and frame 2 still decrypt cleanly in order.
    assert_eq!(server_rx.decrypt(&f1).unwrap(), b"frame-1");
    assert_eq!(server_rx.decrypt(&f2).unwrap(), b"frame-2");

    // Empty plaintext encrypts/decrypts cleanly.
    let f_empty = client_tx.encrypt(b"").unwrap();
    assert_eq!(server_rx.decrypt(&f_empty).unwrap(), b"");

    // Server -> Client encrypted JSON roundtrip.
    let ping = WireMessage::Ping { timestamp: 12345 };
    let enc_ping = server_tx.encrypt_json(&ping).unwrap();
    let dec_ping: WireMessage = client_rx.decrypt_json(&enc_ping).unwrap();
    assert_eq!(dec_ping, ping);

    // Oversized plaintext rejected before encryption WITHOUT advancing send_seq.
    let seq_before_oversized = client_tx.next_seq();
    let oversized = vec![0u8; MAX_PLAINTEXT_BYTES + 1];
    assert!(matches!(
        client_tx.encrypt(&oversized),
        Err(ProtocolError::FrameTooLarge { .. })
    ));
    assert_eq!(client_tx.next_seq(), seq_before_oversized);

    // Exact MAX_PLAINTEXT_BYTES boundary with incompressible high-entropy payload encrypts
    // AND fits cleanly inside RelayFrame::Forward with a max-length 128-byte conn_id
    // without exceeding MAX_FRAME_BYTES (8 MiB).
    let mut max_plaintext = vec![0u8; MAX_PLAINTEXT_BYTES];
    // Deterministic xorshift64* stream so payload is incompressible and forces raw codec (0x00).
    let mut prng = 0x9E37_79B9_7F4A_7C15u64;
    for chunk in max_plaintext.chunks_mut(8) {
        prng ^= prng >> 12;
        prng ^= prng << 25;
        prng ^= prng >> 27;
        let v = prng.wrapping_mul(0x2545_F491_4F6C_DD1D).to_le_bytes();
        chunk.copy_from_slice(&v[..chunk.len()]);
    }
    let first_byte = max_plaintext[0];
    let last_byte = max_plaintext[MAX_PLAINTEXT_BYTES - 1];
    let encrypted_max = client_tx.encrypt(&max_plaintext).expect("encrypt max plaintext");
    let max_conn_id = "c".repeat(MAX_RELAY_CONN_ID_LEN);
    let relay_frame = RelayFrame::Forward {
        conn_id: max_conn_id.clone(),
        payload: encrypted_max,
    };
    let wire_relay = relay_frame
        .encode()
        .expect("max encrypted frame must fit inside RelayFrame::Forward");
    assert_eq!(wire_relay.len(), MAX_FRAME_BYTES);
    let decoded_relay = RelayFrame::decode(&wire_relay).expect("decode max relay frame");
    match decoded_relay {
        RelayFrame::Forward { conn_id, payload } => {
            assert_eq!(conn_id, max_conn_id);
            let decrypted_max = server_rx.decrypt(&payload).expect("decrypt max frame");
            assert_eq!(decrypted_max.len(), MAX_PLAINTEXT_BYTES);
            assert_eq!(decrypted_max[0], first_byte);
            assert_eq!(decrypted_max[MAX_PLAINTEXT_BYTES - 1], last_byte);
        }
        other => panic!("unexpected decoded relay frame: {other:?}"),
    }
}

#[test]
fn relay_hmac_auth_and_frame_codecs() {
    let server_secret = b"super-secret-self-hosted-relay-key";
    let room_token_a = derive_room_token(server_secret, "room-a");
    let room_token_b = derive_room_token(server_secret, "room-b");
    assert_ne!(room_token_a.as_slice(), room_token_b.as_slice());
    assert!(constant_time_token_eq(
        room_token_a.as_slice(),
        room_token_a.as_slice()
    ));
    assert!(!constant_time_token_eq(
        room_token_a.as_slice(),
        room_token_b.as_slice()
    ));
    assert!(!constant_time_token_eq(room_token_a.as_slice(), b"short"));

    let now = 1_765_001_000u64;
    let reg = RelayRegister::build(
        room_token_a.as_slice(),
        "room-a",
        RelayRole::Host,
        Some("host-conn-1".to_owned()),
        1,
        now,
        "bm9uY2UtMTIzNDU=",
    )
    .unwrap();

    verify_relay_register_mac(
        room_token_a.as_slice(),
        &reg,
        now + 10,
        DEFAULT_RELAY_AUTH_SKEW_SECS,
    )
    .expect("valid relay register");

    // Tampering with conn_id fails HMAC verification.
    let mut swapped_conn = reg.clone();
    swapped_conn.conn_id = Some("hijacked-conn".to_owned());
    assert!(matches!(
        verify_relay_register_mac(
            room_token_a.as_slice(),
            &swapped_conn,
            now,
            DEFAULT_RELAY_AUTH_SKEW_SECS
        ),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // Tampering with session_epoch fails HMAC verification.
    let mut swapped_epoch = reg.clone();
    swapped_epoch.session_epoch = 999;
    assert!(matches!(
        verify_relay_register_mac(
            room_token_a.as_slice(),
            &swapped_epoch,
            now,
            DEFAULT_RELAY_AUTH_SKEW_SECS
        ),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // Length-prefixed transcript prevents NUL-delimited boundary ambiguity.
    let mac_a = compute_relay_register_mac(
        room_token_a.as_slice(),
        "room\0a",
        RelayRole::Client,
        None,
        0,
        now,
        "nonce",
    )
    .unwrap();
    let mac_b = compute_relay_register_mac(
        room_token_a.as_slice(),
        "room",
        RelayRole::Client,
        Some("a"),
        0,
        now,
        "nonce",
    )
    .unwrap();
    assert_ne!(mac_a, mac_b);

    // Wrong room token rejected.
    assert!(matches!(
        verify_relay_register_mac(
            room_token_b.as_slice(),
            &reg,
            now,
            DEFAULT_RELAY_AUTH_SKEW_SECS
        ),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // Clock skew exceeded rejected.
    assert!(matches!(
        verify_relay_register_mac(
            room_token_a.as_slice(),
            &reg,
            now + DEFAULT_RELAY_AUTH_SKEW_SECS + 1,
            DEFAULT_RELAY_AUTH_SKEW_SECS
        ),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // Role swap rejected.
    let mut swapped_role = reg.clone();
    swapped_role.role = RelayRole::Client;
    assert!(matches!(
        verify_relay_register_mac(
            room_token_a.as_slice(),
            &swapped_role,
            now,
            DEFAULT_RELAY_AUTH_SKEW_SECS
        ),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // Empty token rejected.
    assert!(matches!(
        compute_relay_register_mac(b"", "room-a", RelayRole::Host, None, 1, now, "nonce"),
        Err(ProtocolError::RelayAuthFailed)
    ));

    // All RelayFrame variants roundtrip cleanly.
    let frames = vec![
        RelayFrame::Register(reg),
        RelayFrame::Registered(RelayRegistered {
            room_id: "room-a".to_owned(),
            role: RelayRole::Client,
            conn_id: "client-42".to_owned(),
            host_online: true,
        }),
        RelayFrame::Forward {
            conn_id: "client-42".to_owned(),
            payload: vec![0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0xFF],
        },
        RelayFrame::HostOnline {
            room_id: "room-a".to_owned(),
        },
        RelayFrame::HostOffline {
            room_id: "room-a".to_owned(),
            reason: "host_disconnected".to_owned(),
        },
        RelayFrame::ClientConnected {
            room_id: "room-a".to_owned(),
            conn_id: "client-42".to_owned(),
        },
        RelayFrame::ClientDisconnected {
            room_id: "room-a".to_owned(),
            conn_id: "client-42".to_owned(),
            reason: "eof".to_owned(),
        },
        RelayFrame::Ping { timestamp: now },
        RelayFrame::Pong { timestamp: now },
        RelayFrame::Error {
            code: RelayErrorCode::RoomFull,
            message: "max clients reached".to_owned(),
        },
    ];

    for frame in frames {
        let encoded = frame.encode().expect("encode relay frame");
        let decoded = RelayFrame::decode(&encoded).expect("decode relay frame");
        assert_eq!(decoded, frame);
    }

    // Malformed & oversized frames rejected.
    assert!(matches!(
        RelayFrame::decode(&[]),
        Err(ProtocolError::InvalidFrame(_))
    ));
    assert!(matches!(
        RelayFrame::decode(&[0xFF]),
        Err(ProtocolError::InvalidFrame(_))
    ));
    assert!(matches!(
        RelayFrame::decode(&[0x03, 0x00]),
        Err(ProtocolError::InvalidFrame(_))
    ));
    assert!(matches!(
        RelayFrame::decode(&[0x03, 0x00, 0x05, b'a', b'b']),
        Err(ProtocolError::InvalidFrame(_))
    ));
    let oversized_frame = RelayFrame::Forward {
        conn_id: "c1".to_owned(),
        payload: vec![0u8; MAX_FRAME_BYTES],
    };
    assert!(matches!(
        oversized_frame.encode(),
        Err(ProtocolError::FrameTooLarge { .. })
    ));
}

#[test]
fn layered_authz_and_structural_redline_exclusions() {
    let readonly = AuthzPolicy::new(true, false, DevicePermission::Readonly, false);
    let control_locked = AuthzPolicy::new(true, false, DevicePermission::Control, false);
    let control_unlocked = AuthzPolicy::new(true, false, DevicePermission::Control, true);
    let revoked = AuthzPolicy::new(true, true, DevicePermission::Control, true);
    let disabled = AuthzPolicy::new(false, false, DevicePermission::Control, true);

    let read_rpc = RpcRequest::WorkbenchSnapshot;
    let write_rpc = RpcRequest::AcpSendPrompt {
        session_id: "s1".to_owned(),
        text: "fix tests".to_owned(),
        attachments: vec![],
    };
    let rule_rpc = RpcRequest::AcpAddPermissionRule {
        session_id: "s1".to_owned(),
        request_id: "perm-req-1".to_owned(),
    };
    let yolo_rpc = RpcRequest::AcpSetAutoApprove {
        session_id: "s1".to_owned(),
        enabled: true,
    };
    let yolo_launch = RpcRequest::LaunchSession {
        request: RemoteLaunchRequest {
            tool_id: "claude".to_owned(),
            interaction: RemoteLaunchInteraction::Acp,
            project_id: Some("p1".to_owned()),
            workspace_id: None,
            repository_id: None,
            directory: None,
            worktree_path: None,
            worktree_mode: None,
            worktree_base: None,
            worktree_branch: None,
            target_id: None,
            preset_id: None,
            mode: RemoteLaunchMode::Yolo,
            initial_prompt: None,
            initial_attachments: vec![],
            acp_initial_settings: vec![],
            resume_native_id: None,
        },
    };
    let normal_launch = RpcRequest::LaunchSession {
        request: RemoteLaunchRequest {
            tool_id: "claude".to_owned(),
            interaction: RemoteLaunchInteraction::Acp,
            project_id: Some("p1".to_owned()),
            workspace_id: None,
            repository_id: None,
            directory: None,
            worktree_path: None,
            worktree_mode: None,
            worktree_base: None,
            worktree_branch: None,
            target_id: None,
            preset_id: None,
            mode: RemoteLaunchMode::Normal,
            initial_prompt: None,
            initial_attachments: vec![],
            acp_initial_settings: vec![],
            resume_native_id: None,
        },
    };
    let list_dirs_rpc = RpcRequest::ListDirectories {
        target_id: None,
        path: Some("~/projects".to_owned()),
    };
    let worktree_preview_rpc = RpcRequest::WorktreeBasePreview {
        directory: "/tmp/repo".to_owned(),
        base: Some(serde_json::json!({ "kind": "default" })),
        task_text: Some("fix bug".to_owned()),
    };

    // Non-canonical whitespace-padded or arbitrary launch mode strings MUST fail deserialization.
    for bad_mode in [" yolo ", "YOLO", "auto", ""] {
        let raw_launch = serde_json::json!({
            "method": "launch_session",
            "params": {
                "request": {
                    "tool_id": "claude",
                    "interaction": "acp",
                    "mode": bad_mode,
                }
            }
        });
        assert!(
            serde_json::from_value::<RpcRequest>(raw_launch).is_err(),
            "non-canonical launch mode '{bad_mode}' must be rejected"
        );
    }

    // Disabled service blocks everything.
    assert_eq!(
        authorize(&disabled, read_rpc.authz_tier(), read_rpc.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ServiceDisabled
    );

    // Revoked device blocks everything.
    assert_eq!(
        authorize(&revoked, read_rpc.authz_tier(), read_rpc.method_name())
            .unwrap_err()
            .code,
        ErrorCode::DeviceRevoked
    );

    // Readonly allows read, blocks control & high-risk.
    authorize(&readonly, read_rpc.authz_tier(), read_rpc.method_name()).unwrap();
    assert_eq!(list_dirs_rpc.authz_tier(), AuthzTier::ReadOnly);
    assert_eq!(worktree_preview_rpc.authz_tier(), AuthzTier::ReadOnly);
    authorize(
        &readonly,
        list_dirs_rpc.authz_tier(),
        list_dirs_rpc.method_name(),
    )
    .unwrap();
    authorize(
        &readonly,
        worktree_preview_rpc.authz_tier(),
        worktree_preview_rpc.method_name(),
    )
    .unwrap();
    assert_eq!(
        authorize(
            &revoked,
            list_dirs_rpc.authz_tier(),
            list_dirs_rpc.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::DeviceRevoked
    );
    assert_eq!(
        authorize(
            &disabled,
            worktree_preview_rpc.authz_tier(),
            worktree_preview_rpc.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::ServiceDisabled
    );
    assert_eq!(classify_forbidden_raw_method("list_directories"), None);
    assert_eq!(classify_forbidden_raw_method("worktree_base_preview"), None);
    assert_eq!(
        authorize(&readonly, write_rpc.authz_tier(), write_rpc.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenReadOnly
    );
    assert_eq!(
        authorize(&readonly, rule_rpc.authz_tier(), rule_rpc.method_name())
            .unwrap_err()
            .code,
        ErrorCode::ForbiddenReadOnly
    );

    // Control with default locked policy allows normal control & normal launch, blocks persistent rules / autoApprove / yolo launch.
    authorize(
        &control_locked,
        write_rpc.authz_tier(),
        write_rpc.method_name(),
    )
    .unwrap();
    authorize(
        &control_locked,
        normal_launch.authz_tier(),
        normal_launch.method_name(),
    )
    .unwrap();
    assert_eq!(
        authorize(
            &control_locked,
            rule_rpc.authz_tier(),
            rule_rpc.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenHighRiskLocked
    );
    assert_eq!(
        authorize(
            &control_locked,
            yolo_rpc.authz_tier(),
            yolo_rpc.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenHighRiskLocked
    );
    assert_eq!(
        authorize(
            &control_locked,
            yolo_launch.authz_tier(),
            yolo_launch.method_name()
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenHighRiskLocked
    );

    // Control with desktop-unlocked persistent rules permits high-risk actions...
    authorize(
        &control_unlocked,
        rule_rpc.authz_tier(),
        rule_rpc.method_name(),
    )
    .unwrap();
    authorize(
        &control_unlocked,
        yolo_rpc.authz_tier(),
        yolo_rpc.method_name(),
    )
    .unwrap();
    authorize(
        &control_unlocked,
        yolo_launch.authz_tier(),
        yolo_launch.method_name(),
    )
    .unwrap();

    // ...yet STILL strictly forbids Prompt Secrets red line and desktop heavy-config writes!
    assert_eq!(
        authorize(
            &control_unlocked,
            AuthzTier::ForbiddenSecretRedline,
            "answer_prompt_secret_approval"
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenSecretRedline
    );
    assert_eq!(
        authorize(
            &control_unlocked,
            AuthzTier::ForbiddenHeavyConfig,
            "save_config"
        )
        .unwrap_err()
        .code,
        ErrorCode::ForbiddenUnsupportedWrite
    );

    // Structural exclusion: forbidden raw RPC methods cannot deserialize into RpcRequest
    // and are explicitly classified by classify_forbidden_raw_method.
    for forbidden_secret in [
        "answer_prompt_secret_approval",
        "read_secrets",
        "prompt_secret_approve",
        "credential_read",
    ] {
        let raw = serde_json::json!({ "method": forbidden_secret, "params": {} });
        assert!(serde_json::from_value::<RpcRequest>(raw).is_err());
        assert_eq!(
            classify_forbidden_raw_method(forbidden_secret),
            Some(AuthzTier::ForbiddenSecretRedline)
        );
    }

    for forbidden_heavy in [
        "save_config",
        "install_plugin",
        "mcp_install",
        "webdav_sync_config",
        "save_memory",
        "save_remote_target",
    ] {
        let raw = serde_json::json!({ "method": forbidden_heavy, "params": {} });
        assert!(serde_json::from_value::<RpcRequest>(raw).is_err());
        assert_eq!(
            classify_forbidden_raw_method(forbidden_heavy),
            Some(AuthzTier::ForbiddenHeavyConfig)
        );
    }
}

#[test]
fn desensitized_offline_notification_schema_and_formatters() {
    let notif = DesensitizedNotification::new_sanitized(
        NotifyEventType::SecretDesktopOnly,
        "host-1234",
        "DevBox\nInjectedLine",
        Some("sess-99".to_owned()),
        Some("Fix billing with {{cliora-secret:11111111-2222-3333-4444-555555555555}}"),
        Some("cliora\r\nproj"),
        Some("claude"),
        1_765_002_000,
        "Desktop approval needed\nDO NOT LEAK {{cliora-secret:abcdef}}",
    );

    assert!(!notif.has_unsafe_content());
    assert!(!notif.summary.contains("{{cliora-secret:"));
    assert!(notif.summary.contains("[redacted]"));
    assert!(!notif.host_name.contains('\n'));
    assert!(!notif.session_title.as_deref().unwrap().contains("11111111"));

    // JSON roundtrip.
    let json_str = serde_json::to_string(&notif).unwrap();
    assert!(!json_str.contains("approval_id"));
    assert!(!json_str.contains("{{cliora-secret:"));
    let parsed: DesensitizedNotification = serde_json::from_str(&json_str).unwrap();
    assert_eq!(parsed, notif);

    // Formatters for Webhook, ntfy, and Bark.
    let webhook = notif.to_webhook_json();
    assert_eq!(webhook["schema"], "cliora-remote-notify-v2");
    assert_eq!(webhook["event_type"], "secret_desktop_only");
    assert_eq!(webhook["event_kind"], "attention");
    assert!(webhook.get("approval_id").is_none());

    let ntfy = notif.to_ntfy_payload();
    assert_eq!(ntfy.priority, 4);
    assert_eq!(ntfy.tags, vec!["key"]);
    assert!(!ntfy.message.contains("{{cliora-secret:"));

    let bark = notif.to_bark_payload();
    assert_eq!(bark.group, "Cliora");
    assert_eq!(bark.level, "timeSensitive");
    assert!(!bark.body.contains("{{cliora-secret:"));

    // Sanitizer handles unclosed secret marker safely.
    assert_eq!(
        sanitize_notification_text("prefix {{cliora-secret:unclosed", 64),
        "prefix [redacted]"
    );

    // Channel kind enum JSON roundtrip.
    for kind in [
        NotifyChannelKind::Webhook,
        NotifyChannelKind::Ntfy,
        NotifyChannelKind::Bark,
    ] {
        let s = serde_json::to_string(&kind).unwrap();
        let back: NotifyChannelKind = serde_json::from_str(&s).unwrap();
        assert_eq!(back, kind);
    }
}

#[test]
fn rpc_event_attention_and_secret_notice_roundtrips() {
    // 1. Attention priority sorting: secret_desktop_only > approval > answer > failure.
    let mut items = vec![
        AttentionItem {
            item_id: "a-fail".to_owned(),
            kind: AttentionKind::Failure,
            session_id: Some("s4".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Build failed".to_owned(),
            project_name: Some("cliora".to_owned()),
            tool_id: Some("codex".to_owned()),
            summary: "Exit 1".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: 500,
            secret_aliases: vec![],
        },
        AttentionItem {
            item_id: "a-answer".to_owned(),
            kind: AttentionKind::Answer,
            session_id: Some("s3".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "ssh-prod".to_owned(),
            target_id: Some("t1".to_owned()),
            title: "Form prompt".to_owned(),
            project_name: Some("api".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "Elicitation waiting".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: 400,
            secret_aliases: vec![],
        },
        AttentionItem {
            item_id: "a-secret".to_owned(),
            kind: AttentionKind::SecretDesktopOnly,
            session_id: Some("s1".to_owned()),
            session_kind: SessionKind::SecretPrompt,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Desktop secret approval required".to_owned(),
            project_name: Some("cliora".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "Return to desktop".to_owned(),
            pending_count: 1,
            expires_at: Some(1_765_003_120),
            updated_at: 200,
            secret_aliases: vec!["PROD_API_KEY".to_owned()],
        },
        AttentionItem {
            item_id: "a-approval".to_owned(),
            kind: AttentionKind::Approval,
            session_id: Some("s2".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Tool permission".to_owned(),
            project_name: Some("cliora".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "Run cargo test".to_owned(),
            pending_count: 2,
            expires_at: None,
            updated_at: 300,
            secret_aliases: vec![],
        },
    ];
    sort_attention_items(&mut items);
    let ordered: Vec<AttentionKind> = items.iter().map(|i| i.kind).collect();
    assert_eq!(
        ordered,
        vec![
            AttentionKind::SecretDesktopOnly,
            AttentionKind::Approval,
            AttentionKind::Answer,
            AttentionKind::Failure,
        ]
    );

    // 2. SecretApprovalReadonlyNotice structurally excludes approval_id and secret_id.
    let secret_notice = SecretApprovalReadonlyNotice {
        aliases: vec!["GITHUB_TOKEN".to_owned()],
        source: "mcp:claude".to_owned(),
        expires_at: 1_765_003_120,
        session_id: Some("s1".to_owned()),
    };
    let secret_json = serde_json::to_value(&secret_notice).unwrap();
    assert!(secret_json.get("approval_id").is_none());
    assert!(secret_json.get("secret_id").is_none());
    assert!(secret_json.get("value").is_none());

    // 3. Comprehensive WireMessage (Request / Response / Event) JSON roundtrips.
    let mut acp_cursors = BTreeMap::new();
    acp_cursors.insert("acp-1".to_owned(), 42);
    let mut pty_offsets = BTreeMap::new();
    pty_offsets.insert("pty-1".to_owned(), 1024);

    let wire_messages = vec![
        WireMessage::Request {
            id: 1,
            request: RpcRequest::Subscribe {
                acp_cursors,
                pty_offsets,
                focused_session_id: Some("acp-1".to_owned()),
                summary_only: true,
            },
        },
        WireMessage::Request {
            id: 2,
            request: RpcRequest::AcpSendPrompt {
                session_id: "acp-1".to_owned(),
                text: "inspect screenshot".to_owned(),
                attachments: vec![RemoteAcpAttachment::Image {
                    mime_type: "image/png".to_owned(),
                    data_base64: "iVBORw0KGgo=".to_owned(),
                }],
            },
        },
        WireMessage::Request {
            id: 3,
            request: RpcRequest::AcpRespondBatchPermission {
                session_id: "acp-1".to_owned(),
                decisions: vec![BatchPermissionDecision {
                    request_id: "perm-1".to_owned(),
                    option_id: Some("allow_once".to_owned()),
                    cancelled: false,
                }],
            },
        },
        WireMessage::Request {
            id: 4,
            request: RpcRequest::AcpRespondElicitation {
                session_id: "acp-1".to_owned(),
                request_id: "elic-1".to_owned(),
                action: ElicitationAction::Accept,
                content: Some(serde_json::json!({ "env": "staging" })),
            },
        },
        WireMessage::Request {
            id: 5,
            request: RpcRequest::AcpRewindCheckpoint {
                session_id: "acp-1".to_owned(),
                target: RewindTarget::Hunk {
                    scope: "turn-3".to_owned(),
                    path: "src/main.rs".to_owned(),
                    base_ref: "abc123def".to_owned(),
                    expected_hash: "sha256-deadbeef".to_owned(),
                    hunk: HunkRange {
                        old_start: 10,
                        old_count: 3,
                        new_start: 10,
                        new_count: 5,
                    },
                },
                confirmed: true,
            },
        },
        WireMessage::Request {
            id: 51,
            request: RpcRequest::AcpRewindCheckpoint {
                session_id: "acp-1".to_owned(),
                target: RewindTarget::Turn {
                    turn_id: "turn-3".to_owned(),
                    path: Some("src/main.rs".to_owned()),
                },
                confirmed: true,
            },
        },
        WireMessage::Request {
            id: 52,
            request: RpcRequest::AcpUndoRewind {
                session_id: "acp-1".to_owned(),
                undo_id: "undo-42".to_owned(),
                confirmed: true,
            },
        },
        WireMessage::Request {
            id: 53,
            request: RpcRequest::AcpRespondAccess {
                session_id: "acp-1".to_owned(),
                request_id: "access-1".to_owned(),
                decision: AccessDecision::Session,
            },
        },
        WireMessage::Request {
            id: 54,
            request: RpcRequest::AcpGetWorktreeFileDiff {
                session_id: "acp-1".to_owned(),
                path: "src/main.rs".to_owned(),
                review_scope: Some("worktree".to_owned()),
            },
        },
        WireMessage::Request {
            id: 55,
            request: RpcRequest::AcpReviewFileDiff {
                session_id: "acp-1".to_owned(),
                scope: "turn-3".to_owned(),
                path: "src/main.rs".to_owned(),
            },
        },
        WireMessage::Request {
            id: 6,
            request: RpcRequest::PtySetWidthMode {
                session_id: "pty-1".to_owned(),
                take_control: true,
                cols: Some(64),
                rows: Some(28),
            },
        },
        WireMessage::Response {
            id: 1,
            result: RpcResult::Ok {
                data: RpcResponse::Subscribed(SubscribeResult {
                    acp_catchups: vec![AcpCatchUpPayload::Delta {
                        session_id: "acp-1".to_owned(),
                        events: vec![serde_json::json!({"seq": 43})],
                        latest_seq: 43,
                    }],
                    pty_replays: vec![PtyReplayPayload {
                        session_id: "pty-1".to_owned(),
                        data_base64: "b2sK".to_owned(),
                        start_offset: 1024,
                        end_offset: 1027,
                        cols: 120,
                        rows: 36,
                        truncated: false,
                        owner: PtyWidthOwner::Desktop,
                    }],
                    attention: items.clone(),
                    secret_notices: vec![secret_notice.clone()],
                }),
            },
        },
        WireMessage::Response {
            id: 2,
            result: RpcResult::Ok {
                data: RpcResponse::HostStatus(HostStatusPayload {
                    host_id: "abcdef0123456789abcdef0123456789".to_owned(),
                    host_name: "Desktop".to_owned(),
                    protocol: PROTOCOL_NAME.to_owned(),
                    app_version: "0.4.258".to_owned(),
                    permission: DevicePermission::Control,
                    allow_persistent_rules: false,
                    keep_awake_enabled: true,
                    transport: TransportKind::Lan,
                    server_time: 1_765_002_100,
                    features: vec!["reply_marker".to_owned(), "later_feature".to_owned()],
                }),
            },
        },
        WireMessage::Response {
            id: 3,
            result: RpcResult::Ok {
                data: RpcResponse::WorkbenchSnapshot(WorkbenchSnapshotPayload {
                    host_id: "host-1".to_owned(),
                    host_name: "Desktop".to_owned(),
                    generated_at: 1_765_002_100,
                    attention: items,
                    secret_notices: vec![secret_notice.clone()],
                    acp_sessions: vec![serde_json::json!({"id": "acp-1"})],
                    pty_sessions: vec![serde_json::json!({"id": "pty-1"})],
                    pty_grids: vec![PtyGridState {
                        session_id: "pty-1".to_owned(),
                        cols: 120,
                        rows: 36,
                        owner: PtyWidthOwner::Mobile {
                            device_id: "dev-1".to_owned(),
                        },
                    }],
                    unattached_remote_sessions: vec![],
                }),
            },
        },
        WireMessage::Response {
            id: 4,
            result: RpcResult::Ok {
                data: RpcResponse::ActionAck(ActionAckPayload {
                    settled: false,
                    already_settled: true,
                    detail: Some("settled on desktop".to_owned()),
                    batch_results: None,
                }),
            },
        },
        WireMessage::Response {
            id: 41,
            result: RpcResult::Ok {
                data: RpcResponse::AcpRevertResult(AcpRevertOutcomePayload {
                    turn_id: "turn-3".to_owned(),
                    restored: vec!["src/main.rs".to_owned()],
                    deleted: vec![],
                    undo_id: Some("undo-42".to_owned()),
                }),
            },
        },
        WireMessage::Response {
            id: 42,
            result: RpcResult::Ok {
                data: RpcResponse::AcpHunkRevertResult(AcpHunkRevertOutcomePayload {
                    status: "conflict".to_owned(),
                    reason: Some("file_changed".to_owned()),
                    path: "src/main.rs".to_owned(),
                    undo_id: None,
                }),
            },
        },
        WireMessage::Response {
            id: 43,
            result: RpcResult::Ok {
                data: RpcResponse::AcpUndoResult(AcpUndoOutcomePayload {
                    status: "restored".to_owned(),
                    reason: None,
                    paths: vec!["src/main.rs".to_owned()],
                }),
            },
        },
        WireMessage::Response {
            id: 44,
            result: RpcResult::Ok {
                data: RpcResponse::AcpWorktreeFileDiff {
                    diff: serde_json::json!({ "path": "src/main.rs", "change": "modify" }),
                    review_diff: Some(serde_json::json!({ "available": true, "hunks": [] })),
                },
            },
        },
        WireMessage::Response {
            id: 45,
            result: RpcResult::Ok {
                data: RpcResponse::AcpReviewFileDiff {
                    diff: serde_json::json!({ "available": true, "path": "src/main.rs" }),
                },
            },
        },
        WireMessage::Response {
            id: 46,
            result: RpcResult::Ok {
                data: RpcResponse::AcpPermissionRule {
                    rule: serde_json::json!({ "id": "rule-1", "label": "cargo test" }),
                },
            },
        },
        WireMessage::Response {
            id: 5,
            result: RpcResult::Ok {
                data: RpcResponse::LaunchCatalog(LaunchCatalogPayload {
                    generated_at: 1_765_002_100,
                    projects: vec![],
                    workspaces: vec![],
                    presets: vec![],
                    adapters: vec![],
                    remote_targets: vec![],
                    home_directory: Some("/Users/dev".to_owned()),
                    acp_config_catalog: vec![serde_json::json!({
                        "toolId": "claude",
                        "protocol": "auto",
                        "selectors": [{
                            "selector": "model",
                            "configId": "model",
                            "options": [{ "value": "sonnet", "name": "Sonnet" }]
                        }],
                        "updatedAt": 1_765_002_100
                    })],
                }),
            },
        },
        WireMessage::Response {
            id: 51,
            result: RpcResult::Ok {
                data: RpcResponse::Directories {
                    parent: "/Users/dev".to_owned(),
                    items: vec!["/Users/dev/app".to_owned(), "/Users/dev/docs".to_owned()],
                    truncated: false,
                    is_git_repo: true,
                    drives: Vec::new(),
                },
            },
        },
        WireMessage::Response {
            id: 52,
            result: RpcResult::Ok {
                data: RpcResponse::WorktreeBasePreview {
                    preview: serde_json::json!({
                        "kind": "default",
                        "reference": "origin/main",
                        "available": true,
                        "candidates": ["origin/main", "main"]
                    }),
                },
            },
        },
        WireMessage::Response {
            id: 6,
            result: RpcResult::Err {
                error: RpcErrorPayload::already_settled("perm-1"),
            },
        },
        WireMessage::Event {
            seq: 1,
            event: RemoteEvent::AcpWorktreeChanged {
                session_id: "acp-1".to_owned(),
                reason: "checkpoint_reverted".to_owned(),
            },
        },
        WireMessage::Event {
            seq: 2,
            event: RemoteEvent::PtyGridChanged(PtyGridState {
                session_id: "pty-1".to_owned(),
                cols: 64,
                rows: 28,
                owner: PtyWidthOwner::Mobile {
                    device_id: "dev-1".to_owned(),
                },
            }),
        },
        WireMessage::Event {
            seq: 3,
            event: RemoteEvent::SecretPendingReadonly(secret_notice),
        },
        WireMessage::Event {
            seq: 4,
            event: RemoteEvent::DevicePolicyChanged {
                permission: DevicePermission::Readonly,
                allow_persistent_rules: false,
            },
        },
    ];

    for msg in wire_messages {
        let json = serde_json::to_string(&msg).expect("serialize wire message");
        let back: WireMessage = serde_json::from_str(&json).expect("deserialize wire message");
        assert_eq!(back, msg);
    }

    // 4. OfflineOverviewCache, ConnectionState, and RemoteAuditEntry roundtrips.
    let cache = OfflineOverviewCache {
        host_id: "host-1".to_owned(),
        host_name: "Desktop".to_owned(),
        cached_at: 1_765_002_200,
        snapshot: OverviewSnapshotPayload {
            host_id: "host-1".to_owned(),
            host_name: "Desktop".to_owned(),
            synced_at: 1_765_002_190,
            adapter_catalog: serde_json::json!({ "adapters": [] }),
            quota_items: vec![serde_json::json!({ "toolId": "claude", "status": "unsupported" })],
            usage_report: serde_json::json!({ "totalSessions": 5 }),
            recent_history: vec![],
            failures: vec![],
        },
    };
    let cache_json = serde_json::to_string(&cache).unwrap();
    let cache_back: OfflineOverviewCache = serde_json::from_str(&cache_json).unwrap();
    assert_eq!(cache_back, cache);

    for state in [
        ConnectionState::Connected,
        ConnectionState::Reconnecting,
        ConnectionState::HostOffline,
        ConnectionState::SessionEnded,
    ] {
        let s = serde_json::to_string(&state).unwrap();
        let back: ConnectionState = serde_json::from_str(&s).unwrap();
        assert_eq!(back, state);
    }

    let audit = RemoteAuditEntry {
        id: "aud-1".to_owned(),
        timestamp: 1_765_002_300,
        event_kind: AuditEventKind::ForbiddenRejected,
        outcome: AuditOutcome::Denied,
        device_id: Some("dev-1".to_owned()),
        device_name: Some("iPhone".to_owned()),
        transport: Some(TransportKind::Relay),
        action: Some("answer_prompt_secret_approval".to_owned()),
        session_id: Some("acp-1".to_owned()),
        reason_code: Some(ErrorCode::ForbiddenSecretRedline),
    };
    let audit_json = serde_json::to_string(&audit).unwrap();
    let audit_back: RemoteAuditEntry = serde_json::from_str(&audit_json).unwrap();
    assert_eq!(audit_back, audit);
}

#[test]
fn rpc_method_names_match_serde_tags_for_all_variants() {
    let sample_launch = RemoteLaunchRequest {
        tool_id: "claude".to_owned(),
        interaction: RemoteLaunchInteraction::Acp,
        project_id: None,
        workspace_id: None,
        repository_id: None,
        directory: None,
        worktree_path: None,
        worktree_mode: None,
        worktree_base: None,
        worktree_branch: None,
        target_id: None,
        preset_id: None,
        mode: RemoteLaunchMode::Normal,
        initial_prompt: None,
        initial_attachments: vec![],
        acp_initial_settings: vec![],
        resume_native_id: None,
    };
    let all_requests = vec![
        RpcRequest::HostStatus,
        RpcRequest::Subscribe {
            acp_cursors: BTreeMap::new(),
            pty_offsets: BTreeMap::new(),
            focused_session_id: None,
            summary_only: false,
        },
        RpcRequest::SetFocusSession {
            session_id: Some("s".to_owned()),
        },
        RpcRequest::WorkbenchSnapshot,
        RpcRequest::WorkbenchSummary,
        RpcRequest::AttentionList,
        RpcRequest::AcpListSessions,
        RpcRequest::AcpGetSnapshot {
            session_id: "s".to_owned(),
            tail_limit: Some(50),
            before_seq: None,
        },
        RpcRequest::AcpCatchUp {
            session_id: "s".to_owned(),
            after_seq: 0,
        },
        RpcRequest::AcpGetMedia {
            session_id: "s".to_owned(),
            media_id: "m".to_owned(),
        },
        RpcRequest::AcpGetWorktreeDiff {
            session_id: "s".to_owned(),
        },
        RpcRequest::AcpGetWorktreeFileDiff {
            session_id: "s".to_owned(),
            path: "src/lib.rs".to_owned(),
            review_scope: None,
        },
        RpcRequest::AcpReviewFileDiff {
            session_id: "s".to_owned(),
            scope: "turn-1".to_owned(),
            path: "src/lib.rs".to_owned(),
        },
        RpcRequest::AcpListCheckpoints {
            session_id: "s".to_owned(),
        },
        RpcRequest::AcpPreviewRewind {
            session_id: "s".to_owned(),
            target: RewindTarget::Turn {
                turn_id: "c".to_owned(),
                path: None,
            },
        },
        RpcRequest::AcpSendPrompt {
            session_id: "s".to_owned(),
            text: "hi".to_owned(),
            attachments: vec![],
        },
        RpcRequest::AcpAttachmentUpload {
            upload_id: "upload-0001".to_owned(),
            name: "a.log".to_owned(),
            mime_type: "text/plain".to_owned(),
            total_bytes: 1,
            offset: 0,
            data_base64: "YQ==".to_owned(),
        },
        RpcRequest::AcpAttachmentDiscard {
            upload_id: "upload-0001".to_owned(),
        },
        RpcRequest::AcpStopTurn {
            session_id: "s".to_owned(),
        },
        RpcRequest::AcpRespondPermission {
            session_id: "s".to_owned(),
            request_id: "r".to_owned(),
            option_id: Some("allow".to_owned()),
            cancelled: false,
        },
        RpcRequest::AcpRespondBatchPermission {
            session_id: "s".to_owned(),
            decisions: vec![],
        },
        RpcRequest::AcpRespondAccess {
            session_id: "s".to_owned(),
            request_id: "r".to_owned(),
            decision: AccessDecision::Once,
        },
        RpcRequest::AcpRespondElicitation {
            session_id: "s".to_owned(),
            request_id: "r".to_owned(),
            action: ElicitationAction::Decline,
            content: None,
        },
        RpcRequest::AcpQueueAdd {
            session_id: "s".to_owned(),
            action: None,
            text: "q".to_owned(),
            attachments: vec![],
        },
        RpcRequest::AcpQueueUpdate {
            session_id: "s".to_owned(),
            item_id: "i".to_owned(),
            text: "q2".to_owned(),
        },
        RpcRequest::AcpQueueRemove {
            session_id: "s".to_owned(),
            item_id: "i".to_owned(),
        },
        RpcRequest::AcpQueueSetPaused {
            session_id: "s".to_owned(),
            paused: true,
        },
        RpcRequest::AcpQueueSendNow {
            session_id: "s".to_owned(),
            action: None,
            item_id: "i".to_owned(),
        },
        RpcRequest::AcpRewindCheckpoint {
            session_id: "s".to_owned(),
            target: RewindTarget::Turn {
                turn_id: "c".to_owned(),
                path: Some("src/lib.rs".to_owned()),
            },
            confirmed: true,
        },
        RpcRequest::AcpUndoRewind {
            session_id: "s".to_owned(),
            undo_id: "u1".to_owned(),
            confirmed: true,
        },
        RpcRequest::AcpAddPermissionRule {
            session_id: "s".to_owned(),
            request_id: "perm-1".to_owned(),
        },
        RpcRequest::AcpSetAutoApprove {
            session_id: "s".to_owned(),
            enabled: false,
        },
        RpcRequest::PtyListSessions,
        RpcRequest::PtyReplay {
            session_id: "p".to_owned(),
            after_offset: None,
        },
        RpcRequest::PtyWriteInput {
            session_id: "p".to_owned(),
            data_base64: "QQ==".to_owned(),
        },
        RpcRequest::PtySetWidthMode {
            session_id: "p".to_owned(),
            take_control: false,
            cols: None,
            rows: None,
        },
        RpcRequest::PtyResize {
            session_id: "p".to_owned(),
            cols: 80,
            rows: 24,
        },
        RpcRequest::PtyClose {
            session_id: "p".to_owned(),
        },
        RpcRequest::LaunchCatalog,
        RpcRequest::ListDirectories {
            target_id: None,
            path: Some("/tmp".to_owned()),
        },
        RpcRequest::WorktreeBasePreview {
            directory: "/tmp/repo".to_owned(),
            base: Some(serde_json::json!({ "kind": "head" })),
            task_text: Some("add feature".to_owned()),
        },
        RpcRequest::LaunchSession {
            request: sample_launch,
        },
        RpcRequest::AttachRemoteSession {
            target_id: "t".to_owned(),
            remote_session_id: "rs".to_owned(),
        },
        RpcRequest::OverviewSnapshot,
        RpcRequest::OverviewRefreshQuota { tool_id: None },
        RpcRequest::OverviewHistoryList {
            query: None,
            tool_id: None,
            limit: None,
            offset: None,
        },
        RpcRequest::OverviewHistoryDetail {
            session_id: "h".to_owned(),
            source: None,
        },
        RpcRequest::OverviewUsageReport { days: Some(30) },
    ];

    for req in all_requests {
        let serialized = serde_json::to_value(&req).unwrap();
        assert_eq!(
            serialized["method"].as_str(),
            Some(req.method_name()),
            "serde method tag diverged from method_name()"
        );
        let back: RpcRequest = serde_json::from_value(serialized).unwrap();
        assert_eq!(back, req);
    }
}

#[test]
fn backward_compatible_launch_catalog_and_launch_request_serde() {
    // Legacy LaunchCatalogPayload (pre-home_directory / pre-acp_config_catalog) deserializes cleanly.
    let legacy_catalog_json = serde_json::json!({
        "generated_at": 1_765_003_000u64,
        "projects": [],
        "workspaces": [],
        "presets": [],
        "adapters": [],
        "remote_targets": []
    });
    let catalog: LaunchCatalogPayload = serde_json::from_value(legacy_catalog_json).unwrap();
    assert_eq!(catalog.home_directory, None);
    assert!(catalog.acp_config_catalog.is_empty());

    // Legacy RemoteLaunchRequest (pre-worktree_mode / attachments / acp_initial_settings) deserializes cleanly.
    let legacy_launch_json = serde_json::json!({
        "tool_id": "claude",
        "interaction": "acp",
        "project_id": "p1",
        "mode": "normal"
    });
    let launch: RemoteLaunchRequest = serde_json::from_value(legacy_launch_json).unwrap();
    assert_eq!(launch.worktree_mode, None);
    assert_eq!(launch.worktree_base, None);
    assert_eq!(launch.worktree_branch, None);
    assert!(launch.initial_attachments.is_empty());
    assert!(launch.acp_initial_settings.is_empty());

    // Extended RemoteLaunchRequest roundtrips cleanly and keeps YOLO authz tier.
    let extended = RemoteLaunchRequest {
        tool_id: "claude".to_owned(),
        interaction: RemoteLaunchInteraction::Acp,
        project_id: None,
        workspace_id: Some("ws-1".to_owned()),
        repository_id: Some("repo-1".to_owned()),
        directory: Some("/tmp/repo".to_owned()),
        worktree_path: None,
        worktree_mode: Some("create".to_owned()),
        worktree_base: Some(serde_json::json!({ "kind": "reference", "reference": "origin/main" })),
        worktree_branch: Some("feat/mobile-launcher".to_owned()),
        target_id: None,
        preset_id: Some("preset-1".to_owned()),
        mode: RemoteLaunchMode::Yolo,
        initial_prompt: Some("inspect screenshot".to_owned()),
        initial_attachments: vec![RemoteAcpAttachment::Image {
            mime_type: "image/png".to_owned(),
            data_base64: "iVBORw0KGgo=".to_owned(),
        }],
        acp_initial_settings: vec![serde_json::json!({
            "selector": "model",
            "configId": "model",
            "value": "claude-sonnet-4-5"
        })],
        resume_native_id: None,
    };
    let req = RpcRequest::LaunchSession {
        request: extended.clone(),
    };
    assert_eq!(req.authz_tier(), AuthzTier::HighRiskPersistent);
    let wire = serde_json::to_value(&req).unwrap();
    let roundtrip: RpcRequest = serde_json::from_value(wire).unwrap();
    assert_eq!(roundtrip, req);

    // Legacy Directories response without is_git_repo defaults to false.
    let legacy_dirs = serde_json::json!({
        "kind": "directories",
        "payload": {
            "parent": "/srv",
            "items": ["/srv/app"],
            "truncated": false
        }
    });
    let dirs_resp: RpcResponse = serde_json::from_value(legacy_dirs).unwrap();
    assert_eq!(
        dirs_resp,
        RpcResponse::Directories {
            parent: "/srv".to_owned(),
            items: vec!["/srv/app".to_owned()],
            truncated: false,
            is_git_repo: false,
            drives: Vec::new(),
        }
    );
}

#[test]
fn incremental_r2_r5_r6_rpcs_roundtrip_authz_and_legacy_host_compat() {
    let readonly = AuthzPolicy::new(true, false, DevicePermission::Readonly, false);
    let control_locked = AuthzPolicy::new(true, false, DevicePermission::Control, false);

    // 1. ReadOnly incremental RPCs (AcpSubagentHistory, PromptsList, PromptsGet, NotifyChannelsStatus).
    let readonly_cases: Vec<(RpcRequest, &str)> = vec![
        (
            RpcRequest::AcpSubagentHistory {
                session_id: "acp-parent-1".to_owned(),
                child_session_id: "acp-child-9".to_owned(),
                offset: Some(10),
                limit: Some(50),
            },
            "acp_subagent_history",
        ),
        (
            RpcRequest::AcpSubagentHistory {
                session_id: "acp-parent-1".to_owned(),
                child_session_id: "acp-child-9".to_owned(),
                offset: None,
                limit: None,
            },
            "acp_subagent_history",
        ),
        (
            RpcRequest::PromptsList {
                query: Some("review".to_owned()),
                limit: Some(25),
            },
            "prompts_list",
        ),
        (
            RpcRequest::PromptsList {
                query: None,
                limit: None,
            },
            "prompts_list",
        ),
        (
            RpcRequest::PromptsGet {
                id: "prompt-1".to_owned(),
            },
            "prompts_get",
        ),
        (RpcRequest::NotifyChannelsStatus, "notify_channels_status"),
    ];

    for (idx, (req, expected_method)) in readonly_cases.into_iter().enumerate() {
        assert_eq!(req.method_name(), expected_method);
        assert_eq!(req.authz_tier(), AuthzTier::ReadOnly);
        assert_eq!(
            classify_forbidden_raw_method(expected_method),
            None,
            "method '{expected_method}' must never hit legacy forbidden redlines"
        );
        assert!(authorize(&readonly, req.authz_tier(), req.method_name()).is_ok());
        assert!(authorize(&control_locked, req.authz_tier(), req.method_name()).is_ok());

        let wire = WireMessage::Request {
            id: (idx + 1) as u64,
            request: req,
        };
        let encoded = serde_json::to_value(&wire).expect("serialize wire request");
        assert_eq!(encoded["request"]["method"], expected_method);
        let decoded: WireMessage =
            serde_json::from_value(encoded).expect("deserialize wire request");
        assert_eq!(decoded, wire);
    }

    // 2. NotifyChannelTest is Control tier (rejected for readonly, allowed for control).
    let notify_test = RpcRequest::NotifyChannelTest {
        channel_id: "ch-bark-1".to_owned(),
    };
    assert_eq!(notify_test.method_name(), "notify_channel_test");
    assert_eq!(notify_test.authz_tier(), AuthzTier::Control);
    assert_eq!(classify_forbidden_raw_method("notify_channel_test"), None);
    assert_eq!(
        authorize(&readonly, notify_test.authz_tier(), notify_test.method_name())
            .expect_err("readonly must not trigger test notification")
            .code,
        ErrorCode::ForbiddenReadOnly
    );
    assert!(authorize(&control_locked, notify_test.authz_tier(), notify_test.method_name()).is_ok());
    let notify_test_wire = WireMessage::Request {
        id: 77,
        request: notify_test,
    };
    let encoded_nt = serde_json::to_value(&notify_test_wire).unwrap();
    assert_eq!(encoded_nt["request"]["method"], "notify_channel_test");
    assert_eq!(
        serde_json::from_value::<WireMessage>(encoded_nt).unwrap(),
        notify_test_wire
    );

    // 3. Heavy-config probes for notify channel mutation remain structurally excluded & classified.
    for forbidden_notify_write in [
        "save_notify_channel",
        "upsert_notify_channel",
        "delete_notify_channel",
        "prompt_library_save",
    ] {
        assert!(
            serde_json::from_value::<RpcRequest>(serde_json::json!({
                "method": forbidden_notify_write,
                "params": {}
            }))
            .is_err()
        );
        assert_eq!(
            classify_forbidden_raw_method(forbidden_notify_write),
            Some(AuthzTier::ForbiddenHeavyConfig)
        );
    }

    // 4. Response wire roundtrips (including Directories with Windows drives & skip_serializing_if).
    let empty_drives = RpcResponse::Directories {
        parent: "/srv/app".to_owned(),
        items: vec!["/srv/app/src".to_owned()],
        truncated: false,
        is_git_repo: true,
        drives: Vec::new(),
    };
    let empty_drives_val = serde_json::to_value(&empty_drives).unwrap();
    assert!(
        empty_drives_val["payload"].get("drives").is_none(),
        "empty drives must be omitted for compact wire payload"
    );

    let responses = vec![
        RpcResponse::Directories {
            parent: r"C:\".to_owned(),
            items: vec![r"C:\Users".to_owned()],
            truncated: false,
            is_git_repo: false,
            drives: vec![r"C:\".to_owned(), r"D:\".to_owned()],
        },
        RpcResponse::AcpSubagentHistory(serde_json::json!({
            "sessionId": "acp-child-9",
            "items": [],
            "truncated": false,
            "totalItems": 0,
            "nextOffset": null,
            "error": null
        })),
        RpcResponse::PromptsList {
            items: vec![RemotePromptSummary {
                id: "p-1".to_owned(),
                title: "Code Review".to_owned(),
                preview: "Review diff carefully".to_owned(),
                tags: vec!["review".to_owned()],
                favorite: true,
                updated_at: 1_765_010_000,
                has_secret_refs: false,
            }],
            total: 1,
        },
        RpcResponse::PromptsGet(RemotePromptDocument {
            id: "p-2".to_owned(),
            title: "Deploy Helper".to_owned(),
            body: "Use token {{cliora-secret:11111111-1111-4111-8111-111111111111}}".to_owned(),
            tags: vec!["ops".to_owned()],
            updated_at: 1_765_010_100,
            has_secret_refs: true,
        }),
        RpcResponse::NotifyChannelsStatus {
            always_external: true,
            channels: vec![RemoteNotifyChannelStatus {
                id: "ch-1".to_owned(),
                name: "My Bark".to_owned(),
                kind: NotifyChannelKind::Bark,
                enabled: true,
                redacted_target: "https://api.day.app/<redacted>".to_owned(),
                last_sent_at: Some(1_765_010_200),
                last_status: Some("ok".to_owned()),
                last_error: None,
            }],
        },
        RpcResponse::NotifyChannelTest {
            ok: true,
            status_code: Some(200),
            error: None,
        },
    ];

    for (idx, resp) in responses.into_iter().enumerate() {
        let wire = WireMessage::Response {
            id: (idx + 200) as u64,
            result: RpcResult::Ok { data: resp },
        };
        let encoded = serde_json::to_value(&wire).expect("serialize wire response");
        let decoded: WireMessage =
            serde_json::from_value(encoded).expect("deserialize wire response");
        assert_eq!(decoded, wire);
    }
}

