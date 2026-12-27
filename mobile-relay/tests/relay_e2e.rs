//! End-to-end integration tests for `cliora-mobile-relay` (T2).
//!
//! Verifies:
//! - `GET /healthz` and HTTP routing without leaking room/client PII
//! - Real X25519+Ed25519+ChaCha20-Poly1305 opaque ciphertext forwarding (1 host <-> N clients)
//! - Client `conn_id` anti-spoofing and cross-room isolation
//! - HMAC room-token authentication, timestamp skew, replay rejection, and duplicate host rejection
//! - Explicit `HostOnline` / `HostOffline` and `ClientConnected` / `ClientDisconnected` signaling
//! - 8 MiB and custom frame-size limit enforcement (`FrameTooLarge`)
//! - Global connection limit (`503` on `/ws`, `/healthz` unaffected), per-room client limit, and room limit
//! - Heartbeat `Ping`/`Pong` liveness and idle timeout eviction
//! - CLI argument/config fail-closed validation and secret redaction

use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use cliora_mobile_relay::config::{LogFormat, LogLevel, TrustedProxySet};
use cliora_mobile_relay::{
    derive_room_token_b64, parse_cli_args, CliCommand, HealthzPayload, RelayAuth, RelayConfig,
    RelayHandle, RelayServer, DEFAULT_OUTBOUND_QUEUE_CAPACITY,
};
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    derive_room_token, ClientHandshake, DevicePermission, HandshakeMessage, IdentityKeyPair,
    RelayErrorCode, RelayFrame, RelayRegister, RelayRole, ServerHandshake, WireMessage,
    MAX_FRAME_BYTES, MAX_PLAINTEXT_BYTES, PROTOCOL_NAME,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{client_async_with_config, WebSocketStream};

type ClientWs = WebSocketStream<TcpStream>;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn loopback_addr() -> SocketAddr {
    "127.0.0.1:0".parse().expect("valid loopback addr")
}

async fn connect_ws_result(
    handle: &RelayHandle,
) -> Result<ClientWs, tokio_tungstenite::tungstenite::Error> {
    // Allow slightly larger frames on the test client side so we can deliberately transmit
    // oversized frames to test server-side enforcement.
    let ws_cfg = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES + 1024 * 1024))
        .max_frame_size(Some(MAX_FRAME_BYTES + 1024 * 1024));
    let stream = TcpStream::connect(handle.local_addr())
        .await
        .expect("connect tcp for ws");
    let (ws, _resp) = client_async_with_config(handle.ws_url(), stream, Some(ws_cfg)).await?;
    Ok(ws)
}

async fn connect_ws(handle: &RelayHandle) -> ClientWs {
    connect_ws_result(handle)
        .await
        .expect("connect websocket")
}

async fn send_frame(ws: &mut ClientWs, frame: &RelayFrame) {
    let encoded = frame.encode().expect("encode relay frame");
    ws.send(Message::Binary(encoded.into()))
        .await
        .expect("send binary relay frame");
}

async fn recv_frame(ws: &mut ClientWs) -> RelayFrame {
    let deadline = Duration::from_secs(5);
    tokio::time::timeout(deadline, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Binary(bytes))) => {
                    return RelayFrame::decode(&bytes).expect("decode binary relay frame");
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                other => panic!("expected binary RelayFrame, got: {other:?}"),
            }
        }
    })
    .await
    .expect("timed out waiting for RelayFrame")
}

#[allow(clippy::too_many_arguments)]
async fn register_peer_with_epoch(
    handle: &RelayHandle,
    room_token: &[u8],
    room_id: &str,
    role: RelayRole,
    conn_id: Option<&str>,
    session_epoch: u64,
    timestamp: u64,
    nonce: &str,
) -> (ClientWs, RelayFrame) {
    let mut ws = connect_ws(handle).await;
    let reg = RelayRegister::build(
        room_token,
        room_id,
        role,
        conn_id.map(str::to_owned),
        session_epoch,
        timestamp,
        nonce,
    )
    .expect("build register");
    send_frame(&mut ws, &RelayFrame::Register(reg)).await;
    let reply = recv_frame(&mut ws).await;
    (ws, reply)
}

async fn register_peer(
    handle: &RelayHandle,
    room_token: &[u8],
    room_id: &str,
    role: RelayRole,
    conn_id: Option<&str>,
    nonce: &str,
) -> (ClientWs, RelayFrame) {
    register_peer_with_epoch(handle, room_token, room_id, role, conn_id, 1, now_secs(), nonce).await
}

async fn raw_http_request(addr: SocketAddr, request: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write http request");
    stream.flush().await.expect("flush http request");
    let mut buf = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut buf))
        .await
        .expect("read http response timeout")
        .expect("read http response");
    String::from_utf8(buf).expect("valid utf8 http response")
}

async fn wait_until_stats(
    handle: &RelayHandle,
    expected_rooms: usize,
    expected_conns: usize,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let stats = handle.stats();
        if stats.active_rooms == expected_rooms && stats.active_connections == expected_conns {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "stats did not converge to rooms={expected_rooms}, conns={expected_conns}; last={stats:?}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[tokio::test]
async fn healthz_and_http_routing() {
    let config = RelayConfig::with_server_secret(loopback_addr(), b"healthz-test-secret".to_vec());
    let handle = RelayServer::bind(config).await.expect("bind relay");
    let addr = handle.local_addr();

    // GET /healthz returns 200 JSON without leaking secrets or room details.
    let resp = raw_http_request(
        addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"), "resp={resp}");
    assert!(resp.contains("Content-Type: application/json\r\n"));
    let (_, body) = resp.split_once("\r\n\r\n").expect("http header/body split");
    assert!(!body.contains("healthz-test-secret"));
    let health: HealthzPayload = serde_json::from_str(body).expect("parse healthz json");
    assert_eq!(health.status, "ok");
    assert_eq!(health.protocol, PROTOCOL_NAME);
    assert_eq!(health.active_rooms, 0);
    assert_eq!(health.active_connections, 0);
    assert_eq!(health.max_frame_bytes, MAX_FRAME_BYTES);

    // HEAD /healthz returns 200 with empty body.
    let head_resp = raw_http_request(
        addr,
        "HEAD /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(head_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    let (_, head_body) = head_resp.split_once("\r\n\r\n").expect("split");
    assert!(head_body.is_empty());

    // POST /healthz returns 405.
    let post_resp = raw_http_request(
        addr,
        "POST /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(post_resp.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"));

    // Unknown path (including `/` when `--web-dir` is not configured) returns 404.
    let root_not_found = raw_http_request(
        addr,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(root_not_found.starts_with("HTTP/1.1 404 Not Found\r\n"));

    let not_found = raw_http_request(
        addr,
        "GET /does-not-exist HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(not_found.starts_with("HTTP/1.1 404 Not Found\r\n"));

    handle.shutdown().await;
}

#[tokio::test]
async fn e2ee_opaque_ciphertext_forwarding_host_to_multiple_clients() {
    let secret = b"relay-master-secret-e2ee-test";
    let config = RelayConfig::with_server_secret(loopback_addr(), secret.to_vec());
    let handle = RelayServer::bind(config).await.expect("bind relay");

    let room_a = "room-studio";
    let token_a = derive_room_token(secret, room_a);
    let room_b = "room-other";
    let token_b = derive_room_token(secret, room_b);

    // Register host in room-studio.
    let (mut host_ws, host_reg) = register_peer(
        &handle,
        token_a.as_slice(),
        room_a,
        RelayRole::Host,
        Some("desktop-main"),
        "nonce-host-1",
    )
    .await;
    match host_reg {
        RelayFrame::Registered(reg) => {
            assert_eq!(reg.room_id, room_a);
            assert_eq!(reg.role, RelayRole::Host);
            assert_eq!(reg.conn_id, "desktop-main");
            assert!(reg.host_online);
        }
        other => panic!("unexpected host registration reply: {other:?}"),
    }

    // Register two mobile clients in room-studio and a third host in isolated room-other.
    let (mut client1_ws, c1_reg) = register_peer(
        &handle,
        token_a.as_slice(),
        room_a,
        RelayRole::Client,
        Some("mobile-1"),
        "nonce-c1",
    )
    .await;
    assert!(matches!(
        c1_reg,
        RelayFrame::Registered(ref r) if r.conn_id == "mobile-1" && r.host_online
    ));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_a.to_owned(),
            conn_id: "mobile-1".to_owned(),
        }
    );

    let (mut client2_ws, c2_reg) = register_peer(
        &handle,
        token_a.as_slice(),
        room_a,
        RelayRole::Client,
        Some("mobile-2"),
        "nonce-c2",
    )
    .await;
    assert!(matches!(
        c2_reg,
        RelayFrame::Registered(ref r) if r.conn_id == "mobile-2" && r.host_online
    ));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_a.to_owned(),
            conn_id: "mobile-2".to_owned(),
        }
    );

    let (_other_host_ws, other_reg) = register_peer(
        &handle,
        token_b.as_slice(),
        room_b,
        RelayRole::Host,
        Some("other-host"),
        "nonce-other",
    )
    .await;
    assert!(matches!(other_reg, RelayFrame::Registered(_)));
    assert_eq!(handle.stats().active_rooms, 2);
    assert_eq!(handle.stats().active_connections, 4);

    // Perform full mutual X25519+Ed25519 handshakes through the stateless relay for BOTH clients!
    let host_kp = IdentityKeyPair::generate().expect("host kp");
    let dev1_kp = IdentityKeyPair::generate().expect("dev1 kp");
    let dev2_kp = IdentityKeyPair::generate().expect("dev2 kp");
    let now = now_secs();

    let run_handshake = |client_id: &'static str,
                         dev_kp: IdentityKeyPair,
                         perm: DevicePermission| {
        let host_kp = host_kp.clone();
        async move {
            let (c_hs, c_hello) =
                ClientHandshake::initiate(dev_kp.clone(), host_kp.public_identity(), now)
                    .expect("client initiate");
            let c_hello_bytes =
                serde_json::to_vec(&HandshakeMessage::ClientHello(c_hello)).expect("ser hello");
            (client_id, dev_kp, perm, c_hs, c_hello_bytes)
        }
    };

    let (id1, dev1_kp, perm1, c1_hs, c1_hello_bytes) =
        run_handshake("mobile-1", dev1_kp, DevicePermission::Control).await;
    let (id2, dev2_kp, perm2, c2_hs, c2_hello_bytes) =
        run_handshake("mobile-2", dev2_kp, DevicePermission::Readonly).await;

    // Client 1 intentionally puts a spoofed conn_id ("mobile-2") in its Forward frame;
    // the relay MUST overwrite it with Client 1's authenticated conn_id ("mobile-1")!
    send_frame(
        &mut client1_ws,
        &RelayFrame::Forward {
            conn_id: "mobile-2".to_owned(),
            payload: c1_hello_bytes,
        },
    )
    .await;
    send_frame(
        &mut client2_ws,
        &RelayFrame::Forward {
            conn_id: id2.to_owned(),
            payload: c2_hello_bytes,
        },
    )
    .await;

    // Host receives both ClientHellos with authentic conn_ids and responds with ServerHellos.
    let mut pending_hs = HashMap::new();
    for _ in 0..2 {
        match recv_frame(&mut host_ws).await {
            RelayFrame::Forward { conn_id, payload } => {
                let HandshakeMessage::ClientHello(hello) =
                    serde_json::from_slice(&payload).expect("parse client hello")
                else {
                    panic!("expected ClientHello");
                };
                let (dev_pub, perm) = if conn_id == id1 {
                    (dev1_kp.public_identity(), perm1)
                } else if conn_id == id2 {
                    (dev2_kp.public_identity(), perm2)
                } else {
                    panic!("unexpected conn_id: {conn_id}");
                };
                let (s_hs, s_hello) =
                    ServerHandshake::respond(&host_kp, &hello, dev_pub, perm, false)
                        .expect("server respond");
                let s_hello_bytes =
                    serde_json::to_vec(&HandshakeMessage::ServerHello(s_hello)).expect("ser sh");
                send_frame(
                    &mut host_ws,
                    &RelayFrame::Forward {
                        conn_id: conn_id.clone(),
                        payload: s_hello_bytes,
                    },
                )
                .await;
                pending_hs.insert(conn_id, s_hs);
            }
            other => panic!("expected Forward on host, got {other:?}"),
        }
    }

    // Both clients verify ServerHello, derive directional ChaCha20-Poly1305 keys, and send ClientFinish.
    async fn complete_client(
        ws: &mut ClientWs,
        hs: ClientHandshake,
        expected_id: &str,
    ) -> mobile_protocol::SessionCipher {
        match recv_frame(ws).await {
            RelayFrame::Forward { conn_id, payload } => {
                assert_eq!(conn_id, expected_id);
                let HandshakeMessage::ServerHello(sh) =
                    serde_json::from_slice(&payload).expect("parse server hello")
                else {
                    panic!("expected ServerHello");
                };
                let (finish, cipher, _outcome) =
                    hs.process_server_hello(&sh).expect("process server hello");
                let finish_bytes = serde_json::to_vec(&HandshakeMessage::ClientFinish(finish))
                    .expect("ser finish");
                send_frame(
                    ws,
                    &RelayFrame::Forward {
                        conn_id: expected_id.to_owned(),
                        payload: finish_bytes,
                    },
                )
                .await;
                cipher
            }
            other => panic!("expected Forward ServerHello, got {other:?}"),
        }
    }

    let mut c1_cipher = complete_client(&mut client1_ws, c1_hs, id1).await;
    let mut c2_cipher = complete_client(&mut client2_ws, c2_hs, id2).await;

    let mut server_ciphers = HashMap::new();
    for _ in 0..2 {
        match recv_frame(&mut host_ws).await {
            RelayFrame::Forward { conn_id, payload } => {
                let HandshakeMessage::ClientFinish(fin) =
                    serde_json::from_slice(&payload).expect("parse finish")
                else {
                    panic!("expected ClientFinish");
                };
                let s_hs = pending_hs.remove(&conn_id).expect("pending hs");
                let (cipher, _outcome) = s_hs.verify_client_finish(&fin).expect("verify finish");
                server_ciphers.insert(conn_id, cipher);
            }
            other => panic!("expected Forward ClientFinish, got {other:?}"),
        }
    }

    // Now send real ChaCha20-Poly1305 encrypted messages from both clients to host and back!
    let msg1 = WireMessage::Ping { timestamp: 1111 };
    let ct1 = c1_cipher.encrypt_json(&msg1).expect("encrypt msg1");
    let msg2 = WireMessage::Ping { timestamp: 2222 };
    let ct2 = c2_cipher.encrypt_json(&msg2).expect("encrypt msg2");

    send_frame(
        &mut client1_ws,
        &RelayFrame::Forward {
            conn_id: id1.to_owned(),
            payload: ct1,
        },
    )
    .await;
    send_frame(
        &mut client2_ws,
        &RelayFrame::Forward {
            conn_id: id2.to_owned(),
            payload: ct2,
        },
    )
    .await;

    for _ in 0..2 {
        match recv_frame(&mut host_ws).await {
            RelayFrame::Forward { conn_id, payload } => {
                let cipher = server_ciphers.get_mut(&conn_id).expect("server cipher");
                let decoded: WireMessage = cipher.decrypt_json(&payload).expect("decrypt");
                if conn_id == id1 {
                    assert_eq!(decoded, msg1);
                    let reply = cipher
                        .encrypt_json(&WireMessage::Pong { timestamp: 1111 })
                        .expect("enc reply1");
                    send_frame(
                        &mut host_ws,
                        &RelayFrame::Forward {
                            conn_id,
                            payload: reply,
                        },
                    )
                    .await;
                } else {
                    assert_eq!(decoded, msg2);
                    let reply = cipher
                        .encrypt_json(&WireMessage::Pong { timestamp: 2222 })
                        .expect("enc reply2");
                    send_frame(
                        &mut host_ws,
                        &RelayFrame::Forward {
                            conn_id,
                            payload: reply,
                        },
                    )
                    .await;
                }
            }
            other => panic!("expected Forward ciphertext, got {other:?}"),
        }
    }

    // Verify each client receives ONLY its own encrypted reply and decrypts it cleanly.
    match recv_frame(&mut client1_ws).await {
        RelayFrame::Forward { conn_id, payload } => {
            assert_eq!(conn_id, id1);
            let dec: WireMessage = c1_cipher.decrypt_json(&payload).expect("c1 decrypt");
            assert_eq!(dec, WireMessage::Pong { timestamp: 1111 });
        }
        other => panic!("unexpected frame on client1: {other:?}"),
    }
    match recv_frame(&mut client2_ws).await {
        RelayFrame::Forward { conn_id, payload } => {
            assert_eq!(conn_id, id2);
            let dec: WireMessage = c2_cipher.decrypt_json(&payload).expect("c2 decrypt");
            assert_eq!(dec, WireMessage::Pong { timestamp: 2222 });
        }
        other => panic!("unexpected frame on client2: {other:?}"),
    }

    // Disconnect client2 -> host receives explicit ClientDisconnected signal.
    let _ = client2_ws.close(None).await;
    drop(client2_ws);
    match recv_frame(&mut host_ws).await {
        RelayFrame::ClientDisconnected {
            room_id, conn_id, ..
        } => {
            assert_eq!(room_id, room_a);
            assert_eq!(conn_id, id2);
        }
        other => panic!("expected ClientDisconnected, got {other:?}"),
    }

    // Host attempting to forward to already-disconnected client2 receives ClientNotFound error.
    send_frame(
        &mut host_ws,
        &RelayFrame::Forward {
            conn_id: id2.to_owned(),
            payload: vec![1, 2, 3, 4],
        },
    )
    .await;
    match recv_frame(&mut host_ws).await {
        RelayFrame::Error { code, .. } => assert_eq!(code, RelayErrorCode::ClientNotFound),
        other => panic!("expected ClientNotFound error, got {other:?}"),
    }

    handle.shutdown().await;
}

#[tokio::test]
async fn room_auth_rejection_replay_and_duplicate_host() {
    let secret = b"strict-relay-secret";
    let config = RelayConfig::with_server_secret(loopback_addr(), secret.to_vec());
    let handle = RelayServer::bind(config).await.expect("bind relay");

    let room_id = "room-auth";
    let valid_token = derive_room_token(secret, room_id);
    let wrong_token = derive_room_token(b"wrong-secret", room_id);

    // 1. Wrong room token -> AuthFailed.
    let (_ws_bad, bad_reply) = register_peer(
        &handle,
        wrong_token.as_slice(),
        room_id,
        RelayRole::Client,
        None,
        "nonce-bad-token",
    )
    .await;
    assert!(matches!(
        bad_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    // 2. Expired timestamp beyond skew -> AuthFailed.
    let mut ws_skew = connect_ws(&handle).await;
    let stale_reg = RelayRegister::build(
        valid_token.as_slice(),
        room_id,
        RelayRole::Client,
        None,
        0,
        now_secs().saturating_sub(600),
        "nonce-stale",
    )
    .expect("build stale reg");
    send_frame(&mut ws_skew, &RelayFrame::Register(stale_reg)).await;
    assert!(matches!(
        recv_frame(&mut ws_skew).await,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    // 3. Protocol version mismatch -> explicit ProtocolVersionMismatch.
    let mut ws_proto = connect_ws(&handle).await;
    let mut wrong_proto = RelayRegister::build(
        valid_token.as_slice(),
        room_id,
        RelayRole::Client,
        None,
        0,
        now_secs(),
        "nonce-proto",
    )
    .expect("build proto reg");
    wrong_proto.protocol = "cliora-remote-v1".to_owned();
    send_frame(&mut ws_proto, &RelayFrame::Register(wrong_proto)).await;
    assert!(matches!(
        recv_frame(&mut ws_proto).await,
        RelayFrame::Error {
            code: RelayErrorCode::ProtocolVersionMismatch,
            ..
        }
    ));

    // 4. First frame not Register -> ProtocolError.
    let mut ws_non_reg = connect_ws(&handle).await;
    send_frame(
        &mut ws_non_reg,
        &RelayFrame::Forward {
            conn_id: "x".to_owned(),
            payload: vec![0xDE, 0xAD],
        },
    )
    .await;
    assert!(matches!(
        recv_frame(&mut ws_non_reg).await,
        RelayFrame::Error {
            code: RelayErrorCode::ProtocolError,
            ..
        }
    ));

    // 5. Valid host registration succeeds; replaying the exact same signed Register frame fails!
    let signed_host_reg = RelayRegister::build(
        valid_token.as_slice(),
        room_id,
        RelayRole::Host,
        Some("host-a".to_owned()),
        5,
        now_secs(),
        "nonce-unique-1",
    )
    .expect("build host reg");

    let mut host1_ws = connect_ws(&handle).await;
    send_frame(&mut host1_ws, &RelayFrame::Register(signed_host_reg.clone())).await;
    assert!(matches!(recv_frame(&mut host1_ws).await, RelayFrame::Registered(_)));

    let mut replay_ws = connect_ws(&handle).await;
    send_frame(&mut replay_ws, &RelayFrame::Register(signed_host_reg)).await;
    assert!(matches!(
        recv_frame(&mut replay_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    // 6. Second host with stale session_epoch rejected with HostAlreadyConnected.
    let (_host2_ws, host2_reply) = register_peer_with_epoch(
        &handle,
        valid_token.as_slice(),
        room_id,
        RelayRole::Host,
        Some("host-b"),
        4,
        now_secs(),
        "nonce-unique-2",
    )
    .await;
    assert!(matches!(
        host2_reply,
        RelayFrame::Error {
            code: RelayErrorCode::HostAlreadyConnected,
            ..
        }
    ));

    handle.shutdown().await;

    // 7. StaticToken and RoomTokens modes also enforce strict auth.
    let mut allowlist = HashMap::new();
    allowlist.insert("allowed-room".to_owned(), b"room-specific-key".to_vec());
    let allow_handle = RelayServer::bind(RelayConfig::with_room_tokens(loopback_addr(), allowlist))
        .await
        .expect("bind allowlist relay");

    let (_denied_ws, denied_reply) = register_peer(
        &allow_handle,
        b"room-specific-key",
        "unlisted-room",
        RelayRole::Client,
        None,
        "nonce-unlisted",
    )
    .await;
    assert!(matches!(
        denied_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    let (_ok_ws, ok_reply) = register_peer(
        &allow_handle,
        b"room-specific-key",
        "allowed-room",
        RelayRole::Host,
        None,
        "nonce-allowed",
    )
    .await;
    assert!(matches!(ok_reply, RelayFrame::Registered(_)));

    allow_handle.shutdown().await;
}

#[tokio::test]
async fn host_offline_and_host_online_signaling() {
    let token = b"static-room-token-for-lifecycle";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec());
    let handle = RelayServer::bind(config).await.expect("bind relay");
    let room_id = "room-lifecycle";

    // Client connects BEFORE host is online -> Registered { host_online: false }.
    let (mut client1_ws, c1_reg) = register_peer(
        &handle,
        token,
        room_id,
        RelayRole::Client,
        Some("c1"),
        "n-c1",
    )
    .await;
    assert!(matches!(
        c1_reg,
        RelayFrame::Registered(ref r) if !r.host_online && r.conn_id == "c1"
    ));

    // Forwarding while host is offline returns HostOffline error immediately.
    send_frame(
        &mut client1_ws,
        &RelayFrame::Forward {
            conn_id: "c1".to_owned(),
            payload: vec![0xAA, 0xBB],
        },
    )
    .await;
    assert!(matches!(
        recv_frame(&mut client1_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::HostOffline,
            ..
        }
    ));

    // Now host joins -> host gets Registered + ClientConnected(c1), and client1 gets HostOnline!
    let (mut host_ws, host_reg) = register_peer(
        &handle,
        token,
        room_id,
        RelayRole::Host,
        Some("h1"),
        "n-h1",
    )
    .await;
    assert!(matches!(host_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "c1".to_owned(),
        }
    );
    assert_eq!(
        recv_frame(&mut client1_ws).await,
        RelayFrame::HostOnline {
            room_id: room_id.to_owned(),
        }
    );

    // Second client joins while host is online.
    let (mut client2_ws, c2_reg) = register_peer(
        &handle,
        token,
        room_id,
        RelayRole::Client,
        Some("c2"),
        "n-c2",
    )
    .await;
    assert!(matches!(c2_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "c2".to_owned(),
        }
    );

    // Host disconnects -> BOTH clients immediately receive explicit HostOffline notification!
    drop(host_ws);
    match recv_frame(&mut client1_ws).await {
        RelayFrame::HostOffline {
            room_id: r, reason, ..
        } => {
            assert_eq!(r, room_id);
            assert!(!reason.is_empty());
        }
        other => panic!("client1 expected HostOffline, got {other:?}"),
    }
    match recv_frame(&mut client2_ws).await {
        RelayFrame::HostOffline {
            room_id: r, reason, ..
        } => {
            assert_eq!(r, room_id);
            assert!(!reason.is_empty());
        }
        other => panic!("client2 expected HostOffline, got {other:?}"),
    }

    // Drop remaining clients -> room and connection counters return cleanly to zero (stateless).
    drop(client1_ws);
    drop(client2_ws);
    wait_until_stats(&handle, 0, 0).await;

    handle.shutdown().await;
}

#[tokio::test]
async fn frame_size_limit_enforcement_custom_and_8mib() {
    // 1. Custom 4 KiB cap verifies FrameTooLarge error and clean peer isolation.
    let token = b"frame-limit-token";
    let custom_limit = 4096usize;
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec())
        .max_frame_bytes(custom_limit);
    let handle = RelayServer::bind(config).await.expect("bind relay");
    let room_id = "room-limit";

    let (mut host_ws, _) = register_peer(
        &handle,
        token,
        room_id,
        RelayRole::Host,
        Some("h"),
        "n-h",
    )
    .await;
    let (mut client_ws, _) = register_peer(
        &handle,
        token,
        room_id,
        RelayRole::Client,
        Some("c"),
        "n-c",
    )
    .await;
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected { .. }
    ));

    // Exact 4096-byte encoded Forward frame succeeds (`1B tag + 2B len + 1B "c" + 4092B payload`).
    let exact_payload = vec![0x5Au8; custom_limit - 4];
    let exact_frame = RelayFrame::Forward {
        conn_id: "c".to_owned(),
        payload: exact_payload.clone(),
    };
    assert_eq!(exact_frame.encode().unwrap().len(), custom_limit);
    send_frame(&mut client_ws, &exact_frame).await;
    match recv_frame(&mut host_ws).await {
        RelayFrame::Forward { conn_id, payload } => {
            assert_eq!(conn_id, "c");
            assert_eq!(payload, exact_payload);
        }
        other => panic!("expected exact-limit Forward, got {other:?}"),
    }

    // Client sends a Forward frame with empty conn_id that fits within 4096B on the wire,
    // but exceeds 4096B once the relay stamps the client's authenticated conn_id ("c") -> FrameTooLarge!
    let stamped_overflow = RelayFrame::Forward {
        conn_id: String::new(),
        payload: vec![0x77u8; custom_limit - 3],
    };
    assert_eq!(stamped_overflow.encode().unwrap().len(), custom_limit);
    send_frame(&mut client_ws, &stamped_overflow).await;
    assert!(matches!(
        recv_frame(&mut client_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::FrameTooLarge,
            ..
        }
    ));

    // 4097-byte binary frame exceeds limit -> client receives FrameTooLarge and is disconnected.
    let oversized_frame = RelayFrame::Forward {
        conn_id: "c".to_owned(),
        payload: vec![0x99u8; custom_limit - 3],
    };
    let oversized_wire = oversized_frame.encode().expect("within 8MiB protocol max");
    assert_eq!(oversized_wire.len(), custom_limit + 1);
    client_ws
        .send(Message::Binary(oversized_wire.into()))
        .await
        .expect("send oversized");

    let err_reply = recv_frame(&mut client_ws).await;
    assert!(matches!(
        err_reply,
        RelayFrame::Error {
            code: RelayErrorCode::FrameTooLarge,
            ..
        }
    ));

    // Host stays healthy and receives ClientDisconnected for the evicted oversized sender.
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientDisconnected {
            ref conn_id,
            ref reason,
            ..
        } if conn_id == "c" && reason == "frame_too_large"
    ));
    handle.shutdown().await;

    // 2. Default 8 MiB boundary accepts max encrypted payload and rejects 8 MiB + 1 byte.
    let handle_8m = RelayServer::bind(RelayConfig::with_static_token(
        loopback_addr(),
        token.to_vec(),
    ))
    .await
    .expect("bind 8m relay");

    let (mut h8, _) = register_peer(&handle_8m, token, "r8", RelayRole::Host, Some("h"), "nh8").await;
    let (mut c8, _) =
        register_peer(&handle_8m, token, "r8", RelayRole::Client, Some("c"), "nc8").await;
    assert!(matches!(
        recv_frame(&mut h8).await,
        RelayFrame::ClientConnected { .. }
    ));

    let max_payload = vec![0x33u8; MAX_PLAINTEXT_BYTES];
    send_frame(
        &mut c8,
        &RelayFrame::Forward {
            conn_id: "c".to_owned(),
            payload: max_payload.clone(),
        },
    )
    .await;
    match recv_frame(&mut h8).await {
        RelayFrame::Forward { conn_id, payload } => {
            assert_eq!(conn_id, "c");
            assert_eq!(payload.len(), MAX_PLAINTEXT_BYTES);
            assert_eq!(payload[0], 0x33);
            assert_eq!(payload[MAX_PLAINTEXT_BYTES - 1], 0x33);
        }
        other => panic!("expected 8MiB-bounded Forward, got {other:?}"),
    }

    // Send 8 MiB + 1 raw binary message while reading concurrently on `c8_rx`:
    // the relay rejects the frame immediately upon parsing the 14-byte WebSocket header
    // (before draining the remaining 8 MiB body), so the kernel may RST the write mid-flight.
    let (mut c8_sink, mut c8_rx) = c8.split();
    let reader_task = tokio::spawn(async move {
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(item) = c8_rx.next().await {
                match item {
                    Ok(Message::Binary(bytes)) => {
                        let frame = RelayFrame::decode(&bytes).expect("decode error frame");
                        return Ok(Some(frame));
                    }
                    Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                    Ok(Message::Close(_)) => return Ok(None),
                    Err(err) => return Err(err),
                    other => panic!("unexpected ws message on c8_rx: {other:?}"),
                }
            }
            Ok(None)
        })
        .await
        .expect("timed out reading c8_rx")
    });

    let over_8m = vec![0x03u8; MAX_FRAME_BYTES + 1];
    match c8_sink.send(Message::Binary(over_8m.into())).await {
        Ok(()) => {}
        Err(tokio_tungstenite::tungstenite::Error::Io(ref io_err))
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::UnexpectedEof
            ) => {}
        Err(
            tokio_tungstenite::tungstenite::Error::ConnectionClosed
            | tokio_tungstenite::tungstenite::Error::AlreadyClosed,
        ) => {}
        Err(other) => panic!("unexpected send error on over-8m frame: {other:?}"),
    }

    // Client observes either the explicit FrameTooLarge error frame or an early close/RST from the
    // server aborting the oversized 8 MiB+1 transfer.
    match reader_task.await.expect("join c8 reader") {
        Ok(Some(RelayFrame::Error {
            code: RelayErrorCode::FrameTooLarge,
            ..
        })) => {}
        Ok(None) => {}
        Err(tokio_tungstenite::tungstenite::Error::Io(ref io_err))
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::UnexpectedEof
            ) => {}
        Err(
            tokio_tungstenite::tungstenite::Error::ConnectionClosed
            | tokio_tungstenite::tungstenite::Error::Protocol(_),
        ) => {}
        other => panic!("unexpected c8_rx outcome for over-8m frame: {other:?}"),
    }

    // Host deterministically observes the server's exact `frame_too_large` eviction reason.
    match recv_frame(&mut h8).await {
        RelayFrame::ClientDisconnected {
            room_id,
            conn_id,
            reason,
        } => {
            assert_eq!(room_id, "r8");
            assert_eq!(conn_id, "c");
            assert_eq!(reason, "frame_too_large");
        }
        other => panic!("expected ClientDisconnected(frame_too_large) on h8, got {other:?}"),
    }

    handle_8m.shutdown().await;
}

#[tokio::test]
async fn connection_room_and_client_limits_enforced() {
    let token = b"limits-token";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec())
        .max_connections(3)
        .max_rooms(1)
        .max_clients_per_room(1);
    let handle = RelayServer::bind(config).await.expect("bind relay");

    // 1 host + 1 client fill the single room's client cap (2 of 3 global conns).
    let (mut host_ws, h_reg) =
        register_peer(&handle, token, "r1", RelayRole::Host, Some("h1"), "nh1").await;
    assert!(matches!(h_reg, RelayFrame::Registered(_)));
    let (client1_ws, c1_reg) =
        register_peer(&handle, token, "r1", RelayRole::Client, Some("c1"), "nc1").await;
    assert!(matches!(c1_reg, RelayFrame::Registered(_)));
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected { .. }
    ));

    // Second client in same room hits max_clients_per_room -> RoomFull.
    let (_c2_ws, c2_reply) =
        register_peer(&handle, token, "r1", RelayRole::Client, Some("c2"), "nc2").await;
    assert!(matches!(
        c2_reply,
        RelayFrame::Error {
            code: RelayErrorCode::RoomFull,
            ..
        }
    ));

    // Wait briefly for rejected c2 connection permit to drop before testing room cap.
    wait_until_stats(&handle, 1, 2).await;

    // Peer attempting to open a 2nd room hits max_rooms -> RoomFull.
    let (_r2_ws, r2_reply) =
        register_peer(&handle, token, "r2", RelayRole::Host, Some("h2"), "nh2").await;
    assert!(matches!(
        r2_reply,
        RelayFrame::Error {
            code: RelayErrorCode::RoomFull,
            ..
        }
    ));
    wait_until_stats(&handle, 1, 2).await;

    // Open a 3rd WebSocket (unregistered yet) to reach global max_connections=3.
    let third_ws = connect_ws(&handle).await;
    wait_until_stats(&handle, 1, 3).await;

    // 4th /ws upgrade is rejected with HTTP 503 Service Unavailable!
    let err = connect_ws_result(&handle)
        .await
        .expect_err("4th websocket must fail with 503");
    let err_str = err.to_string();
    assert!(
        err_str.contains("503"),
        "expected HTTP 503 on connection limit, got: {err_str}"
    );

    // Meanwhile GET /healthz STILL responds 200 OK while WS capacity is saturated!
    let health_resp = raw_http_request(
        handle.local_addr(),
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(health_resp.starts_with("HTTP/1.1 200 OK\r\n"));

    // Dropping the 3rd WS frees a slot.
    drop(third_ws);
    wait_until_stats(&handle, 1, 2).await;
    let recovered_ws = connect_ws(&handle).await;
    drop(recovered_ws);
    drop(client1_ws);
    drop(host_ws);
    wait_until_stats(&handle, 0, 0).await;

    handle.shutdown().await;
}

#[tokio::test]
async fn heartbeat_liveness_and_idle_timeout_eviction() {
    let token = b"heartbeat-token";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec())
        .heartbeat(Duration::from_millis(80), Duration::from_millis(240));
    let handle = RelayServer::bind(config).await.expect("bind relay");

    let (mut host_ws, _) =
        register_peer(&handle, token, "hb-room", RelayRole::Host, Some("h"), "nh").await;
    let (mut silent_client_ws, _) = register_peer(
        &handle,
        token,
        "hb-room",
        RelayRole::Client,
        Some("silent"),
        "nc",
    )
    .await;
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected { .. }
    ));

    // Host actively answers relay Pings until the silent client is evicted for heartbeat timeout.
    let mut saw_host_ping = false;
    let mut saw_client_timeout_disconnect = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);

    while tokio::time::Instant::now() < deadline && !saw_client_timeout_disconnect {
        match recv_frame(&mut host_ws).await {
            RelayFrame::Ping { timestamp } => {
                saw_host_ping = true;
                send_frame(&mut host_ws, &RelayFrame::Pong { timestamp }).await;
            }
            RelayFrame::ClientDisconnected {
                conn_id, reason, ..
            } => {
                assert_eq!(conn_id, "silent");
                assert_eq!(reason, "heartbeat_timeout");
                saw_client_timeout_disconnect = true;
            }
            other => panic!("unexpected frame on host: {other:?}"),
        }
    }
    assert!(saw_host_ping, "host should have received relay Ping frames");
    assert!(
        saw_client_timeout_disconnect,
        "host should have been notified of silent client's heartbeat timeout"
    );

    // Silent client should have received Ping(s) followed by Error(Timeout).
    let mut saw_timeout_err = false;
    for _ in 0..8 {
        match recv_frame(&mut silent_client_ws).await {
            RelayFrame::Ping { .. } => continue,
            RelayFrame::Error {
                code: RelayErrorCode::Timeout,
                ..
            } => {
                saw_timeout_err = true;
                break;
            }
            other => panic!("unexpected frame on silent client: {other:?}"),
        }
    }
    assert!(saw_timeout_err, "silent client must receive Timeout error");

    // Host itself is still alive and responsive to client-initiated Ping -> Pong.
    send_frame(&mut host_ws, &RelayFrame::Ping { timestamp: 98765 }).await;
    loop {
        match recv_frame(&mut host_ws).await {
            RelayFrame::Ping { timestamp } => {
                send_frame(&mut host_ws, &RelayFrame::Pong { timestamp }).await;
            }
            RelayFrame::Pong { timestamp } => {
                assert_eq!(timestamp, 98765);
                break;
            }
            other => panic!("expected Pong on alive host, got {other:?}"),
        }
    }

    // Now attach an active client and let the HOST go silent -> client receives HostOffline(heartbeat_timeout)!
    let (mut active_client_ws, c2_reg) = register_peer(
        &handle,
        token,
        "hb-room",
        RelayRole::Client,
        Some("active-client"),
        "nc-active",
    )
    .await;
    assert!(matches!(c2_reg, RelayFrame::Registered(ref r) if r.host_online));

    let mut saw_host_offline_timeout = false;
    let host_timeout_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < host_timeout_deadline && !saw_host_offline_timeout {
        match recv_frame(&mut active_client_ws).await {
            RelayFrame::Ping { timestamp } => {
                send_frame(&mut active_client_ws, &RelayFrame::Pong { timestamp }).await;
            }
            RelayFrame::HostOffline {
                room_id, reason, ..
            } => {
                assert_eq!(room_id, "hb-room");
                assert_eq!(reason, "heartbeat_timeout");
                saw_host_offline_timeout = true;
            }
            other => panic!("unexpected frame on active client: {other:?}"),
        }
    }
    assert!(
        saw_host_offline_timeout,
        "active client must receive HostOffline when silent host times out"
    );

    handle.shutdown().await;
}

#[test]
fn cli_validation_secret_redaction_and_derive_token() {
    // Fails closed with no secret/token.
    assert!(parse_cli_args(&[], |_| None).is_err());

    // Fails closed if both --secret and --token are set.
    let both = vec![
        "--secret".to_owned(),
        "s".to_owned(),
        "--token".to_owned(),
        "t".to_owned(),
    ];
    assert!(parse_cli_args(&both, |_| None).is_err());

    // Debug formatting redacts secrets.
    let cfg = RelayConfig::with_server_secret(loopback_addr(), b"top-secret-value-xyz".to_vec());
    let dbg = format!("{cfg:?}");
    assert!(!dbg.contains("top-secret-value-xyz"));
    assert!(dbg.contains("[REDACTED]"));

    let auth_tok = RelayAuth::StaticToken(zeroize::Zeroizing::new(b"static-secret-abc".to_vec()));
    let auth_dbg = format!("{auth_tok:?}");
    assert!(!auth_dbg.contains("static-secret-abc"));
    assert!(auth_dbg.contains("[REDACTED]"));

    // derive-token CLI matches mobile_protocol::derive_room_token.
    let derive_args = vec![
        "derive-token".to_owned(),
        "--room-id".to_owned(),
        "desk-01".to_owned(),
        "--secret".to_owned(),
        "master-secret".to_owned(),
    ];
    match parse_cli_args(&derive_args, |_| None).expect("parse derive-token") {
        CliCommand::DeriveToken {
            room_id,
            server_secret,
        } => {
            let b64 = derive_room_token_b64(server_secret.as_slice(), &room_id).expect("derive");
            let expected = B64.encode(derive_room_token(b"master-secret", "desk-01").as_slice());
            assert_eq!(b64, expected);
        }
        other => panic!("expected DeriveToken, got {other:?}"),
    }

    // CLI auth flags override opposite auth env vars cleanly.
    let cli_secret_over_env_token = parse_cli_args(
        &["--secret".to_owned(), "cli-master".to_owned()],
        |key| match key {
            "CLIORA_RELAY_TOKEN" => Some("env-token".to_owned()),
            _ => None,
        },
    )
    .expect("CLI --secret must override CLIORA_RELAY_TOKEN");
    assert!(matches!(
        cli_secret_over_env_token,
        CliCommand::Serve(cfg) if matches!(cfg.auth, RelayAuth::ServerSecret(_))
    ));

    let cli_token_over_env_secret = parse_cli_args(
        &["--token".to_owned(), "cli-tok".to_owned()],
        |key| match key {
            "CLIORA_RELAY_SECRET" => Some("env-secret".to_owned()),
            _ => None,
        },
    )
    .expect("CLI --token must override CLIORA_RELAY_SECRET");
    assert!(matches!(
        cli_token_over_env_secret,
        CliCommand::Serve(cfg) if matches!(cfg.auth, RelayAuth::StaticToken(_))
    ));

    // Empty env vars are treated as unset (no spurious conflict).
    let empty_secret_env = parse_cli_args(&[], |key| match key {
        "CLIORA_RELAY_SECRET" => Some(String::new()),
        "CLIORA_RELAY_SECRET_FILE" => Some(String::new()),
        "CLIORA_RELAY_TOKEN" => Some("env-only-token".to_owned()),
        _ => None,
    })
    .expect("empty CLIORA_RELAY_SECRET must be ignored");
    assert!(matches!(
        empty_secret_env,
        CliCommand::Serve(cfg) if matches!(cfg.auth, RelayAuth::StaticToken(_))
    ));

    // Both non-empty env auth vars without CLI override still fail closed.
    assert!(parse_cli_args(&[], |key| match key {
        "CLIORA_RELAY_SECRET" => Some("env-sec".to_owned()),
        "CLIORA_RELAY_TOKEN" => Some("env-tok".to_owned()),
        _ => None,
    })
    .is_err());

    // outbound_queue_capacity <= max_clients_per_room is rejected by validate().
    let bad_queue_cfg = RelayConfig::with_static_token(loopback_addr(), b"tok".to_vec())
        .max_clients_per_room(8)
        .outbound_queue_capacity(8);
    assert!(bad_queue_cfg.validate().is_err());
}

#[tokio::test]
async fn room_token_byte_contract_interoperates_across_secret_and_static_modes() {
    // 1. ServerSecret mode: accepts BOTH `derive_room_token_b64` UTF-8 bytes AND raw 32-byte key.
    let master_secret = b"relay-master-contract-secret";
    let secret_handle = RelayServer::bind(RelayConfig::with_server_secret(
        loopback_addr(),
        master_secret.to_vec(),
    ))
    .await
    .expect("bind secret relay");

    let room_id = "studio-mac";
    let derived_b64 = derive_room_token_b64(master_secret, room_id).expect("derive b64");
    let derived_raw = derive_room_token(master_secret, room_id);

    // Host authenticates with the exact UTF-8 output string of `cliora-mobile-relay derive-token`.
    let (mut host_ws, host_reply) = register_peer(
        &secret_handle,
        derived_b64.as_bytes(),
        room_id,
        RelayRole::Host,
        Some("host-b64"),
        "n-contract-h1",
    )
    .await;
    assert!(matches!(host_reply, RelayFrame::Registered(_)));

    // Client authenticates with the 32 raw bytes from `derive_room_token` (or Base64-decoded
    // `PairingTicket.relay_room_token_b64`).
    let (mut client_ws, client_reply) = register_peer(
        &secret_handle,
        derived_raw.as_slice(),
        room_id,
        RelayRole::Client,
        Some("client-raw"),
        "n-contract-c1",
    )
    .await;
    assert!(matches!(
        client_reply,
        RelayFrame::Registered(ref r) if r.host_online && r.conn_id == "client-raw"
    ));
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected { ref conn_id, .. } if conn_id == "client-raw"
    ));

    // Bidirectional forwarding works seamlessly between them.
    send_frame(
        &mut client_ws,
        &RelayFrame::Forward {
            conn_id: "client-raw".to_owned(),
            payload: vec![1, 2, 3],
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::Forward {
            conn_id: "client-raw".to_owned(),
            payload: vec![1, 2, 3],
        }
    );

    // Oversized nonce (> 128 bytes) is rejected even when signed with a valid room token.
    let huge_nonce = "a".repeat(256);
    let (_ws_huge_nonce, huge_reply) = register_peer(
        &secret_handle,
        derived_raw.as_slice(),
        room_id,
        RelayRole::Client,
        None,
        &huge_nonce,
    )
    .await;
    assert!(matches!(
        huge_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    secret_handle.shutdown().await;

    // 2. StaticToken mode configured with a 44-char standard Base64 token (like `openssl rand -base64 32`):
    // accepts BOTH raw UTF-8 string bytes AND Base64-decoded 32 raw bytes!
    let raw_32 = [0x42u8; 32];
    let static_b64 = B64.encode(raw_32);
    let static_handle = RelayServer::bind(RelayConfig::with_static_token(
        loopback_addr(),
        static_b64.as_bytes().to_vec(),
    ))
    .await
    .expect("bind static b64 relay");

    let (_h_ws, h_reply) = register_peer(
        &static_handle,
        static_b64.as_bytes(),
        "room-static",
        RelayRole::Host,
        Some("h-utf8"),
        "n-st-h",
    )
    .await;
    assert!(matches!(h_reply, RelayFrame::Registered(_)));

    let (_c_ws, c_reply) = register_peer(
        &static_handle,
        &raw_32,
        "room-static",
        RelayRole::Client,
        Some("c-decoded"),
        "n-st-c",
    )
    .await;
    assert!(matches!(
        c_reply,
        RelayFrame::Registered(ref r) if r.host_online
    ));

    let (_bad_ws, bad_reply) = register_peer(
        &static_handle,
        &[0x99u8; 32],
        "room-static",
        RelayRole::Client,
        None,
        "n-st-bad",
    )
    .await;
    assert!(matches!(
        bad_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    static_handle.shutdown().await;
}

#[tokio::test]
async fn slow_consumer_disconnect_aborts_writer_and_reclaims_connection_slot() {
    let token = b"backpressure-token";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec())
        .max_connections(2)
        .max_clients_per_room(2)
        .outbound_queue_capacity(3);
    let handle = RelayServer::bind(config).await.expect("bind relay");

    let (mut host_ws, _) = register_peer(
        &handle,
        token,
        "bp-room",
        RelayRole::Host,
        Some("host"),
        "n-bp-h",
    )
    .await;
    let (_stalled_client_ws, _) = register_peer(
        &handle,
        token,
        "bp-room",
        RelayRole::Client,
        Some("stalled"),
        "n-bp-c1",
    )
    .await;
    assert!(matches!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected { .. }
    ));

    // Flood large frames toward the non-reading client while concurrently draining host_ws
    // so host_ws itself stays responsive and receives `ClientDisconnected` as soon as the
    // stalled client's TCP send buffer + bounded 3-slot outbound queue saturate.
    let (mut host_sink, mut host_rx) = host_ws.split();
    let chunk = vec![0xABu8; 256 * 1024];
    let encoded_chunk = RelayFrame::Forward {
        conn_id: "stalled".to_owned(),
        payload: chunk,
    }
    .encode()
    .expect("encode chunk");

    let stop_flood = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_flood_worker = std::sync::Arc::clone(&stop_flood);
    let flood_task = tokio::spawn(async move {
        for _ in 0..128 {
            if stop_flood_worker.load(std::sync::atomic::Ordering::Relaxed) {
                break;
            }
            if host_sink
                .send(Message::Binary(encoded_chunk.clone().into()))
                .await
                .is_err()
            {
                break;
            }
            // Pace bursts slightly so `host_rx` can receive `ClientDisconnected` and stop
            // before >3 in-flight frames trigger `ClientNotFound` replies into host's 3-slot queue.
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        host_sink
    });

    let mut saw_disconnected = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut flood_task = std::pin::pin!(flood_task);
    let mut host_sink_opt = None;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if saw_disconnected {
            // Keep draining trailing `ClientNotFound` replies for frames already in flight
            // while `flood_task` exits, so `host_ws` itself never fills its 3-slot outbound queue.
            if host_sink_opt.is_none() {
                tokio::select! {
                    res = &mut flood_task => {
                        host_sink_opt = Some(res.expect("flood task did not panic"));
                    }
                    msg = tokio::time::timeout(remaining, host_rx.next()) => {
                        match msg {
                            Ok(Some(Ok(Message::Binary(bytes)))) => match RelayFrame::decode(&bytes).unwrap() {
                                RelayFrame::Error { code: RelayErrorCode::ClientNotFound, .. } => continue,
                                other => panic!("unexpected frame on host after disconnect: {other:?}"),
                            },
                            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
                            other => panic!("unexpected host stream result after disconnect: {other:?}"),
                        }
                    }
                }
                continue;
            }
            // Drain any remaining already-queued `ClientNotFound` replies briefly before proceeding.
            match tokio::time::timeout(Duration::from_millis(50), host_rx.next()).await {
                Ok(Some(Ok(Message::Binary(bytes)))) => match RelayFrame::decode(&bytes).unwrap() {
                    RelayFrame::Error { code: RelayErrorCode::ClientNotFound, .. } => continue,
                    other => panic!("unexpected trailing frame on host: {other:?}"),
                },
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
                Err(_) => break,
                other => panic!("unexpected host stream result while draining: {other:?}"),
            }
        }
        match tokio::time::timeout(remaining, host_rx.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => match RelayFrame::decode(&bytes).unwrap() {
                RelayFrame::ClientDisconnected {
                    conn_id, reason, ..
                } => {
                    assert_eq!(conn_id, "stalled");
                    assert_eq!(reason, "slow_consumer_or_write_error");
                    saw_disconnected = true;
                    stop_flood.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                RelayFrame::Error {
                    code: RelayErrorCode::ClientNotFound,
                    ..
                } => continue,
                other => panic!("unexpected frame on host: {other:?}"),
            },
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            other => panic!("unexpected host stream result: {other:?}"),
        }
    }
    assert!(saw_disconnected, "stalled client must be evicted promptly");
    assert_eq!(
        handle.metrics().slow_consumer_disconnects_total,
        1,
        "slow consumer disconnect metric must increment once for the evicted stalled client"
    );
    let _host_sink = match host_sink_opt {
        Some(sink) => sink,
        None => tokio::time::timeout(Duration::from_secs(3), flood_task)
            .await
            .expect("flood task exits promptly after stop signal")
            .expect("flood task did not panic"),
    };

    // Connection slot is reclaimed cleanly (down to 1) so a healthy replacement client can connect
    // immediately under `max_connections = 2`.
    wait_until_stats(&handle, 1, 1).await;
    let (_healthy_client_ws, c2_reply) = register_peer(
        &handle,
        token,
        "bp-room",
        RelayRole::Client,
        Some("healthy"),
        "n-bp-c2",
    )
    .await;
    assert!(matches!(c2_reply, RelayFrame::Registered(_)));
    drop(host_rx);

    handle.shutdown().await;
}

#[tokio::test]
async fn host_joining_multiple_waiting_clients_receives_all_client_connected_notices() {
    let token = b"multi-wait-token";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec())
        .max_clients_per_room(3)
        .outbound_queue_capacity(4);
    let handle = RelayServer::bind(config).await.expect("bind relay");

    let mut clients = Vec::new();
    for i in 1..=3 {
        let cid = format!("wait-{i}");
        let nonce = format!("n-w-{i}");
        let (ws, reply) = register_peer(
            &handle,
            token,
            "wait-room",
            RelayRole::Client,
            Some(&cid),
            &nonce,
        )
        .await;
        assert!(matches!(reply, RelayFrame::Registered(ref r) if !r.host_online));
        clients.push(ws);
    }

    let (mut host_ws, host_reg) = register_peer(
        &handle,
        token,
        "wait-room",
        RelayRole::Host,
        Some("late-host"),
        "n-late-host",
    )
    .await;
    assert!(matches!(host_reg, RelayFrame::Registered(ref r) if r.host_online));

    let mut seen_ids = Vec::new();
    for _ in 0..3 {
        match recv_frame(&mut host_ws).await {
            RelayFrame::ClientConnected { room_id, conn_id } => {
                assert_eq!(room_id, "wait-room");
                seen_ids.push(conn_id);
            }
            other => panic!("expected ClientConnected, got {other:?}"),
        }
    }
    assert_eq!(seen_ids, vec!["wait-1", "wait-2", "wait-3"]);

    for ws in &mut clients {
        assert_eq!(
            recv_frame(ws).await,
            RelayFrame::HostOnline {
                room_id: "wait-room".to_owned()
            }
        );
    }

    handle.shutdown().await;
}

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cliora-relay-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn static_web_hosting_traversal_rejection_and_ws_healthz_regression() {
    let sandbox = TempDirGuard::new("static-web");
    let outside_secret = sandbox.path().join("outside-secret.txt");
    std::fs::write(&outside_secret, "TOP-SECRET-OUTSIDE-WEB-ROOT").expect("write outside secret");

    let web_dir = sandbox.path().join("dist");
    std::fs::create_dir_all(web_dir.join("assets")).expect("create assets dir");
    std::fs::create_dir_all(web_dir.join("icons")).expect("create icons dir");

    let index_html = "<!doctype html><html><body>Cliora Mobile Web Companion</body></html>";
    let manifest_json = r#"{"name":"Cliora Mobile","display":"standalone"}"#;
    let app_js = "export const version = 'cliora-remote-v1';";
    let app_css = "body { background: #14171a; }";
    let logo_svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";

    std::fs::write(web_dir.join("index.html"), index_html).expect("write index.html");
    std::fs::write(web_dir.join("manifest.webmanifest"), manifest_json).expect("write manifest");
    std::fs::write(web_dir.join("assets/app-deadbeef.js"), app_js).expect("write app js");
    std::fs::write(web_dir.join("assets/style-123456.css"), app_css).expect("write app css");
    std::fs::write(web_dir.join("icons/logo.svg"), logo_svg).expect("write logo svg");

    // Decoy files matching reserved endpoints must NEVER shadow `/healthz` or `/ws`.
    std::fs::write(web_dir.join("healthz"), "DECOY-HEALTHZ").expect("write decoy healthz");
    std::fs::write(web_dir.join("ws"), "DECOY-WS").expect("write decoy ws");

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside_secret, web_dir.join("escape-link")).expect("symlink escape-link");
        symlink(&outside_secret, web_dir.join("escape.txt")).expect("symlink escape.txt");
        symlink(
            sandbox.path().join("does-not-exist-outside"),
            web_dir.join("dangling-escape"),
        )
        .expect("symlink dangling-escape");
    }

    let token = b"static-web-relay-token";
    let config = RelayConfig::with_static_token(loopback_addr(), token.to_vec()).web_dir(&web_dir);
    let handle = RelayServer::bind(config).await.expect("bind relay with web_dir");
    let addr = handle.local_addr();

    // 1. Root `/` and `/index.html` return HTML with `no-store` and security headers.
    for target in ["/", "/index.html"] {
        let resp = raw_http_request(
            addr,
            &format!("GET {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
        )
        .await;
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"), "target={target} resp={resp}");
        assert!(resp.contains("Content-Type: text/html; charset=utf-8\r\n"));
        assert!(resp.contains("Cache-Control: no-store\r\n"));
        assert!(resp.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(resp.contains("Referrer-Policy: no-referrer\r\n"));
        let (_, body) = resp.split_once("\r\n\r\n").expect("split");
        assert_eq!(body, index_html);
    }

    // 2. HEAD returns 200 with accurate Content-Length and empty body.
    let head_resp = raw_http_request(
        addr,
        "HEAD /index.html HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(head_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(head_resp.contains(&format!("Content-Length: {}\r\n", index_html.len())));
    let (_, head_body) = head_resp.split_once("\r\n\r\n").expect("split");
    assert!(head_body.is_empty());

    // 3. PWA manifest, hashed Vite assets, and icons return exact MIME & caching headers.
    let manifest_resp = raw_http_request(
        addr,
        "GET /manifest.webmanifest HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(manifest_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(manifest_resp.contains("Content-Type: application/manifest+json; charset=utf-8\r\n"));
    assert!(manifest_resp.contains("Cache-Control: no-cache\r\n"));
    assert!(manifest_resp.contains("X-Content-Type-Options: nosniff\r\n"));
    assert_eq!(manifest_resp.split_once("\r\n\r\n").unwrap().1, manifest_json);

    let js_resp = raw_http_request(
        addr,
        "GET /assets/app-deadbeef.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(js_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(js_resp.contains("Content-Type: text/javascript; charset=utf-8\r\n"));
    assert!(js_resp.contains("Cache-Control: public, max-age=31536000, immutable\r\n"));
    assert_eq!(js_resp.split_once("\r\n\r\n").unwrap().1, app_js);

    let css_resp = raw_http_request(
        addr,
        "GET /assets/style-123456.css HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(css_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(css_resp.contains("Content-Type: text/css; charset=utf-8\r\n"));
    assert!(css_resp.contains("Cache-Control: public, max-age=31536000, immutable\r\n"));
    assert_eq!(css_resp.split_once("\r\n\r\n").unwrap().1, app_css);

    let svg_resp = raw_http_request(
        addr,
        "GET /icons/logo.svg HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(svg_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(svg_resp.contains("Content-Type: image/svg+xml\r\n"));
    assert!(svg_resp.contains("Cache-Control: public, max-age=3600\r\n"));
    assert_eq!(svg_resp.split_once("\r\n\r\n").unwrap().1, logo_svg);

    // 4. Clean SPA routes fall back to `index.html`; missing asset files return 404.
    for spa_route in ["/sessions/abc-123", "/hosts?view=relay", "/overview/"] {
        let resp = raw_http_request(
            addr,
            &format!("GET {spa_route} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
        )
        .await;
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"), "route={spa_route} resp={resp}");
        assert!(resp.contains("Content-Type: text/html; charset=utf-8\r\n"));
        assert!(resp.contains("Cache-Control: no-store\r\n"));
        assert_eq!(resp.split_once("\r\n\r\n").unwrap().1, index_html);
    }

    for missing_asset in ["/assets/missing.js", "/assets/nope", "/favicon.ico"] {
        let resp = raw_http_request(
            addr,
            &format!(
                "GET {missing_asset} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(
            resp.starts_with("HTTP/1.1 404 Not Found\r\n"),
            "missing_asset={missing_asset} resp={resp}"
        );
    }

    // 5. Non-GET/HEAD methods are rejected with 405.
    let post_resp = raw_http_request(
        addr,
        "POST / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(post_resp.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"));
    assert!(post_resp.contains("Allow: GET, HEAD\r\n"));

    // 6. Path traversal, malformed escapes, NUL bytes, backslashes, and symlink escapes ALL return 404
    //    and NEVER fall back to `index.html` or leak outside files.
    let traversal_targets = [
        "/../outside-secret.txt",
        "/../outside-secret",
        "/%2e%2e/outside-secret.txt",
        "/%2e%2e%2foutside-secret.txt",
        "/assets/../../outside-secret.txt",
        "/..%5coutside-secret.txt",
        "/..\\outside-secret.txt",
        "/index.html%00.png",
        "/%ZZ",
        "/%2",
        "/.",
        "/..",
    ];
    for target in traversal_targets {
        let resp = raw_http_request(
            addr,
            &format!("GET {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
        )
        .await;
        assert!(
            resp.starts_with("HTTP/1.1 404 Not Found\r\n"),
            "traversal target={target} must return 404, got: {resp}"
        );
        assert!(!resp.contains("TOP-SECRET-OUTSIDE-WEB-ROOT"));
        assert!(!resp.contains("Cliora Mobile Web Companion"));
    }

    #[cfg(unix)]
    for symlink_target in ["/escape-link", "/escape.txt", "/dangling-escape"] {
        let resp = raw_http_request(
            addr,
            &format!(
                "GET {symlink_target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(
            resp.starts_with("HTTP/1.1 404 Not Found\r\n"),
            "symlink target={symlink_target} must return 404, got: {resp}"
        );
        assert!(!resp.contains("TOP-SECRET-OUTSIDE-WEB-ROOT"));
        assert!(!resp.contains("Cliora Mobile Web Companion"));
    }

    // 7. `/healthz` and binary `/ws` remain completely unaffected and take precedence over decoy files.
    let health_resp = raw_http_request(
        addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(health_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    let (_, health_body) = health_resp.split_once("\r\n\r\n").expect("split");
    assert!(!health_body.contains("DECOY-HEALTHZ"));
    let health: HealthzPayload = serde_json::from_str(health_body).expect("parse healthz json");
    assert_eq!(health.status, "ok");
    assert_eq!(health.active_connections, 0);

    let (mut host_ws, host_reg) = register_peer(
        &handle,
        token,
        "web-coexist-room",
        RelayRole::Host,
        Some("host-web"),
        "n-web-host",
    )
    .await;
    assert!(matches!(host_reg, RelayFrame::Registered(ref r) if r.host_online));

    let (mut client_ws, client_reg) = register_peer(
        &handle,
        token,
        "web-coexist-room",
        RelayRole::Client,
        Some("client-web"),
        "n-web-client",
    )
    .await;
    assert!(matches!(client_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: "web-coexist-room".to_owned(),
            conn_id: "client-web".to_owned(),
        }
    );

    let opaque_ciphertext = vec![0x01, 0x00, 0xDE, 0xAD, 0xBE, 0xEF];
    send_frame(
        &mut client_ws,
        &RelayFrame::Forward {
            conn_id: "client-web".to_owned(),
            payload: opaque_ciphertext.clone(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::Forward {
            conn_id: "client-web".to_owned(),
            payload: opaque_ciphertext,
        }
    );

    drop(client_ws);
    drop(host_ws);
    handle.shutdown().await;
}

#[test]
fn cli_web_dir_flag_env_and_validation() {
    let sandbox = TempDirGuard::new("cli-web-dir");
    let env_dir = sandbox.path().join("from-env");
    let cli_dir = sandbox.path().join("from-cli");
    let regular_file = sandbox.path().join("not-a-dir.txt");
    std::fs::create_dir_all(&env_dir).expect("create env_dir");
    std::fs::create_dir_all(&cli_dir).expect("create cli_dir");
    std::fs::write(&regular_file, "file").expect("write file");

    // Unset by default.
    let default_cmd = parse_cli_args(&["--token".to_owned(), "tok".to_owned()], |_| None)
        .expect("parse default");
    assert!(matches!(
        default_cmd,
        CliCommand::Serve(cfg) if cfg.web_dir.is_none()
    ));

    // Empty env var is treated as unset (allows disabling container defaults with CLIORA_RELAY_WEB_DIR="").
    let empty_env_cmd = parse_cli_args(&["--token".to_owned(), "tok".to_owned()], |key| match key {
        "CLIORA_RELAY_WEB_DIR" => Some(String::new()),
        _ => None,
    })
    .expect("parse empty CLIORA_RELAY_WEB_DIR");
    assert!(matches!(
        empty_env_cmd,
        CliCommand::Serve(cfg) if cfg.web_dir.is_none()
    ));

    // CLIORA_RELAY_WEB_DIR configures web_dir.
    let env_dir_str = env_dir.to_string_lossy().into_owned();
    let from_env_cmd = parse_cli_args(&["--token".to_owned(), "tok".to_owned()], |key| match key {
        "CLIORA_RELAY_WEB_DIR" => Some(env_dir_str.clone()),
        _ => None,
    })
    .expect("parse CLIORA_RELAY_WEB_DIR");
    assert!(matches!(
        from_env_cmd,
        CliCommand::Serve(cfg) if cfg.web_dir.as_deref() == Some(env_dir.as_path())
    ));

    // CLI `--web-dir` overrides `CLIORA_RELAY_WEB_DIR`.
    let cli_dir_str = cli_dir.to_string_lossy().into_owned();
    let override_cmd = parse_cli_args(
        &[
            "--token".to_owned(),
            "tok".to_owned(),
            "--web-dir".to_owned(),
            cli_dir_str,
        ],
        |key| match key {
            "CLIORA_RELAY_WEB_DIR" => Some(env_dir_str.clone()),
            _ => None,
        },
    )
    .expect("parse --web-dir override");
    assert!(matches!(
        override_cmd,
        CliCommand::Serve(cfg) if cfg.web_dir.as_deref() == Some(cli_dir.as_path())
    ));

    // Missing directory, file path, and empty CLI flag fail closed.
    let missing_path = sandbox.path().join("missing-dir").to_string_lossy().into_owned();
    assert!(parse_cli_args(
        &[
            "--token".to_owned(),
            "tok".to_owned(),
            "--web-dir".to_owned(),
            missing_path,
        ],
        |_| None,
    )
    .is_err());

    let file_path = regular_file.to_string_lossy().into_owned();
    assert!(parse_cli_args(
        &[
            "--token".to_owned(),
            "tok".to_owned(),
            "--web-dir".to_owned(),
            file_path,
        ],
        |_| None,
    )
    .is_err());

    assert!(parse_cli_args(
        &[
            "--token".to_owned(),
            "tok".to_owned(),
            "--web-dir".to_owned(),
            String::new(),
        ],
        |_| None,
    )
    .is_err());

    // Help text documents both `--web-dir` and `CLIORA_RELAY_WEB_DIR`.
    assert!(cliora_mobile_relay::CLI_USAGE.contains("--web-dir"));
    assert!(cliora_mobile_relay::CLI_USAGE.contains("CLIORA_RELAY_WEB_DIR"));
}

#[tokio::test]
async fn atomic_host_preemption_evicts_stale_host_preserves_clients_and_rejects_stale_epoch() {
    let token = b"preemption-room-token".to_vec();
    let config = RelayConfig::with_static_token(loopback_addr(), token.clone());
    let handle = RelayServer::bind(config).await.expect("bind relay");
    let room_id = "room-preempt";
    let base_ts = now_secs();

    // 1. Host 1 connects with session_epoch = 10.
    let (mut host1_ws, h1_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-old"),
        10,
        base_ts,
        "nonce-h1",
    )
    .await;
    assert!(matches!(h1_reg, RelayFrame::Registered(ref r) if r.host_online));

    // 2. Two mobile clients connect and stay active.
    let (mut c1_ws, c1_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("client-a"),
        0,
        base_ts,
        "nonce-c1",
    )
    .await;
    assert!(matches!(c1_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host1_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-a".to_owned(),
        }
    );

    let (mut c2_ws, c2_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("client-b"),
        0,
        base_ts,
        "nonce-c2",
    )
    .await;
    assert!(matches!(c2_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host1_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-b".to_owned(),
        }
    );

    // 3. Stale host (epoch 9, or equal epoch 10 with same/older timestamp) is rejected cleanly.
    let (_stale_ws, stale_reply) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-stale"),
        9,
        base_ts + 5,
        "nonce-stale-epoch",
    )
    .await;
    assert!(matches!(
        stale_reply,
        RelayFrame::Error {
            code: RelayErrorCode::HostAlreadyConnected,
            ..
        }
    ));
    let (_same_ts_ws, same_ts_reply) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-same-ts"),
        10,
        base_ts,
        "nonce-same-ts",
    )
    .await;
    assert!(matches!(
        same_ts_reply,
        RelayFrame::Error {
            code: RelayErrorCode::HostAlreadyConnected,
            ..
        }
    ));

    // 4. Newer host (epoch 11) atomically preempts Host 1 while preserving both clients!
    let (mut host2_ws, h2_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-new"),
        11,
        base_ts,
        "nonce-h2",
    )
    .await;
    assert!(matches!(h2_reg, RelayFrame::Registered(ref r) if r.host_online));

    // New host receives sorted ClientConnected notices for all preserved clients.
    assert_eq!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-a".to_owned(),
        }
    );
    assert_eq!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-b".to_owned(),
        }
    );

    // Evicted Host 1 receives explicit HostReplaced error frame!
    assert!(matches!(
        recv_frame(&mut host1_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::HostReplaced,
            ..
        }
    ));
    drop(host1_ws);

    // Both preserved clients receive HostOnline (and NEVER a spurious HostOffline).
    assert_eq!(
        recv_frame(&mut c1_ws).await,
        RelayFrame::HostOnline {
            room_id: room_id.to_owned(),
        }
    );
    assert_eq!(
        recv_frame(&mut c2_ws).await,
        RelayFrame::HostOnline {
            room_id: room_id.to_owned(),
        }
    );

    // Zero-copy opaque forwarding immediately works between preserved clients and Host 2.
    send_frame(
        &mut c1_ws,
        &RelayFrame::Forward {
            conn_id: "client-a".to_owned(),
            payload: b"hello-new-host".to_vec(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::Forward {
            conn_id: "client-a".to_owned(),
            payload: b"hello-new-host".to_vec(),
        }
    );
    send_frame(
        &mut host2_ws,
        &RelayFrame::Forward {
            conn_id: "client-b".to_owned(),
            payload: b"reply-from-new-host".to_vec(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut c2_ws).await,
        RelayFrame::Forward {
            conn_id: "client-b".to_owned(),
            payload: b"reply-from-new-host".to_vec(),
        }
    );

    // 5. Equal epoch with strictly newer timestamp also preempts cleanly (e.g. same-epoch restart).
    let (mut host3_ws, h3_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-ts-newer"),
        11,
        base_ts + 2,
        "nonce-h3",
    )
    .await;
    assert!(matches!(h3_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert!(matches!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::HostReplaced,
            ..
        }
    ));
    assert_eq!(
        recv_frame(&mut host3_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-a".to_owned(),
        }
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn pre_auth_per_ip_rate_limit_and_unauthenticated_cap_protect_relay() {
    let token = b"rate-limit-test-token".to_vec();
    // Tight per-IP burst = 2, refill = 1/sec.
    let cfg = RelayConfig::with_static_token(loopback_addr(), token.clone())
        .rate_limit_per_ip(2, 1);
    let handle = RelayServer::bind(cfg).await.expect("bind rate-limited relay");
    let addr = handle.local_addr();

    // First two non-healthz HTTP requests consume the burst (404 when web_dir unset).
    for _ in 0..2 {
        let resp = raw_http_request(
            addr,
            "GET /missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp.starts_with("HTTP/1.1 404 Not Found\r\n"), "resp={resp}");
    }
    // Third rapid request hits per-IP rate limit -> 429 Too Many Requests.
    let limited = raw_http_request(
        addr,
        "GET /missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        limited.starts_with("HTTP/1.1 429 Too Many Requests\r\n"),
        "expected 429, got: {limited}"
    );
    assert!(limited.contains("Retry-After: 1\r\n"));
    // `/healthz` remains reachable even while rate limited.
    let health = raw_http_request(
        addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(health.starts_with("HTTP/1.1 200 OK\r\n"));
    handle.shutdown().await;

    // Pre-auth unauthenticated WS concurrency cap = 1 (global max_connections = 4).
    let unauth_cfg = RelayConfig::with_static_token(loopback_addr(), token.clone())
        .max_connections(4)
        .max_unauthenticated_connections(1);
    let unauth_handle = RelayServer::bind(unauth_cfg).await.expect("bind unauth relay");

    // Hold 1 unauthenticated WebSocket open without sending Register.
    let mut held_ws = connect_ws(&unauth_handle).await;
    // Second concurrent unauthenticated WS upgrade is rejected with HTTP 429.
    let rejected = connect_ws_result(&unauth_handle).await;
    assert!(rejected.is_err(), "second concurrent unauth WS must be rejected");

    // Once the first WS authenticates, the unauth slot is released and a second WS succeeds!
    let reg = RelayRegister::build(
        &token,
        "room-unauth",
        RelayRole::Host,
        Some("h1".to_owned()),
        1,
        now_secs(),
        "nonce-auth-ok",
    )
    .unwrap();
    send_frame(&mut held_ws, &RelayFrame::Register(reg)).await;
    assert!(matches!(recv_frame(&mut held_ws).await, RelayFrame::Registered(_)));

    let (_c1_ws, c1_reply) = register_peer(
        &unauth_handle,
        &token,
        "room-unauth",
        RelayRole::Client,
        Some("c1"),
        "nonce-c1-ok",
    )
    .await;
    assert!(matches!(c1_reply, RelayFrame::Registered(_)));

    unauth_handle.shutdown().await;
}

#[tokio::test]
async fn static_web_supports_http11_keep_alive_etag_304_and_gzip() {
    use std::io::Read;

    let sandbox = TempDirGuard::new("keepalive-etag-gzip");
    std::fs::create_dir_all(sandbox.path().join("assets")).expect("mkdir assets");
    let js_body = "export function renderCompanion() { return 'cliora-remote-v2'; }\n".repeat(40);
    std::fs::write(sandbox.path().join("index.html"), b"<!doctype html><html></html>").unwrap();
    std::fs::write(sandbox.path().join("assets/main-abc.js"), js_body.as_bytes()).unwrap();

    let cfg = RelayConfig::with_static_token(loopback_addr(), b"static-tok".to_vec())
        .web_dir(sandbox.path().to_path_buf());
    let handle = RelayServer::bind(cfg).await.expect("bind web relay");
    let addr = handle.local_addr();

    // Open ONE TCP socket and issue 3 sequential HTTP/1.1 requests over keep-alive.
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");

    async fn read_one_http_response(stream: &mut TcpStream, buf: &mut Vec<u8>) -> (String, Vec<u8>) {
        loop {
            if let Some(sep) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let header_str = std::str::from_utf8(&buf[..sep]).unwrap().to_owned();
                let mut content_len = 0usize;
                for line in header_str.split("\r\n").skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let total = sep + 4 + content_len;
                while buf.len() < total {
                    let mut tmp = [0u8; 4096];
                    let n = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut tmp))
                        .await
                        .expect("read body timeout")
                        .expect("read body");
                    assert!(n > 0, "unexpected EOF while reading response body");
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = buf[sep + 4..total].to_vec();
                buf.drain(..total);
                return (header_str, body);
            }
            let mut tmp = [0u8; 4096];
            let n = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut tmp))
                .await
                .expect("read header timeout")
                .expect("read header");
            assert!(n > 0, "unexpected EOF while reading response header");
            buf.extend_from_slice(&tmp[..n]);
        }
    }

    let mut rx_buf = Vec::new();

    // Request 1: GET /assets/main-abc.js with Accept-Encoding: gzip (keep-alive default in HTTP/1.1).
    stream
        .write_all(b"GET /assets/main-abc.js HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip\r\n\r\n")
        .await
        .unwrap();
    let (hdr1, body1) = read_one_http_response(&mut stream, &mut rx_buf).await;
    assert!(hdr1.starts_with("HTTP/1.1 200 OK\r\n"), "hdr1={hdr1}");
    assert!(hdr1.contains("Connection: keep-alive\r\n"), "hdr1={hdr1}");
    assert!(hdr1.contains("Content-Encoding: gzip\r\n"), "hdr1={hdr1}");
    assert!(hdr1.contains("Vary: Accept-Encoding\r\n"), "hdr1={hdr1}");
    let etag = hdr1
        .lines()
        .find_map(|l| l.strip_prefix("ETag: "))
        .expect("missing ETag header")
        .trim()
        .to_owned();
    assert!(body1.len() < js_body.len() / 3);
    let mut gunzipped = String::new();
    flate2::read::GzDecoder::new(body1.as_slice())
        .read_to_string(&mut gunzipped)
        .expect("gunzip static js");
    assert_eq!(gunzipped, js_body);

    // Request 2 on the SAME socket: conditional GET with If-None-Match -> 304 Not Modified!
    let req2 = format!(
        "GET /assets/main-abc.js HTTP/1.1\r\nHost: localhost\r\nIf-None-Match: {etag}\r\nAccept-Encoding: gzip\r\n\r\n"
    );
    stream.write_all(req2.as_bytes()).await.unwrap();
    let (hdr2, body2) = read_one_http_response(&mut stream, &mut rx_buf).await;
    assert!(hdr2.starts_with("HTTP/1.1 304 Not Modified\r\n"), "hdr2={hdr2}");
    assert!(hdr2.contains("Connection: keep-alive\r\n"), "hdr2={hdr2}");
    assert!(hdr2.contains(&format!("ETag: {etag}")), "hdr2={hdr2}");
    assert!(body2.is_empty());

    // Request 3 on the SAME socket: GET /healthz with Connection: close.
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let (hdr3, body3) = read_one_http_response(&mut stream, &mut rx_buf).await;
    assert!(hdr3.starts_with("HTTP/1.1 200 OK\r\n"), "hdr3={hdr3}");
    assert!(hdr3.contains("Connection: close\r\n"), "hdr3={hdr3}");
    let health: HealthzPayload = serde_json::from_slice(&body3).expect("parse healthz");
    assert_eq!(health.protocol, PROTOCOL_NAME);

    handle.shutdown().await;
}

#[tokio::test]
async fn evicted_host_cannot_inject_forward_frames_after_preemption() {
    let token = b"preempt-isolation-token".to_vec();
    let config = RelayConfig::with_static_token(loopback_addr(), token.clone());
    let handle = RelayServer::bind(config).await.expect("bind relay");
    let room_id = "room-preempt-isolation";
    let ts = now_secs();

    let (mut host1_ws, h1_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-1"),
        1,
        ts,
        "nonce-iso-h1",
    )
    .await;
    assert!(matches!(h1_reg, RelayFrame::Registered(ref r) if r.host_online));

    let (mut client_ws, c_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("client-1"),
        0,
        ts,
        "nonce-iso-c1",
    )
    .await;
    assert!(matches!(c_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host1_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-1".to_owned(),
        }
    );

    // Preempt Host 1 with Host 2 (newer epoch).
    let (mut host2_ws, h2_reg) = register_peer_with_epoch(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("host-2"),
        2,
        ts,
        "nonce-iso-h2",
    )
    .await;
    assert!(matches!(h2_reg, RelayFrame::Registered(ref r) if r.host_online));
    assert_eq!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "client-1".to_owned(),
        }
    );
    assert_eq!(
        recv_frame(&mut client_ws).await,
        RelayFrame::HostOnline {
            room_id: room_id.to_owned(),
        }
    );

    // Attempt to inject stale frames from the evicted Host 1 socket right after preemption.
    for idx in 0..4u8 {
        let stale = RelayFrame::Forward {
            conn_id: "client-1".to_owned(),
            payload: vec![0xDE, 0xAD, idx],
        }
        .encode()
        .expect("encode stale forward");
        if host1_ws.send(Message::Binary(stale.into())).await.is_err() {
            break;
        }
    }

    // Replacement Host 2 sends a legitimate frame; client MUST receive ONLY Host 2's frame.
    send_frame(
        &mut host2_ws,
        &RelayFrame::Forward {
            conn_id: "client-1".to_owned(),
            payload: b"legit-host-2".to_vec(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut client_ws).await,
        RelayFrame::Forward {
            conn_id: "client-1".to_owned(),
            payload: b"legit-host-2".to_vec(),
        }
    );

    // Evicted Host 1 receives HostReplaced and closes cleanly.
    assert!(matches!(
        recv_frame(&mut host1_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::HostReplaced,
            ..
        }
    ));
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(item) = host1_ws.next().await {
            if matches!(item, Ok(Message::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .expect("evicted host socket closes promptly");
    assert!(closed);

    handle.shutdown().await;
}

#[tokio::test]
async fn http_keep_alive_closes_connections_with_unconsumed_body_on_non_webpush_routes() {
    // 1. Relay without static_web: POST /unknown with smuggled GET /healthz body must return 404
    //    with `Connection: close` and close immediately so the unread body cannot be smuggled.
    let cfg = RelayConfig::with_static_token(loopback_addr(), b"ka-guard-tok".to_vec());
    let handle = RelayServer::bind(cfg).await.expect("bind relay");
    let addr = handle.local_addr();

    let smuggled = "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    let post_404_req = format!(
        "POST /unknown HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{smuggled}",
        smuggled.len()
    );
    let post_404_resp = raw_http_request(addr, &post_404_req).await;
    assert!(
        post_404_resp.starts_with("HTTP/1.1 404 Not Found\r\n"),
        "post_404_resp={post_404_resp}"
    );
    assert!(
        post_404_resp.contains("Connection: close\r\n"),
        "POST 404 must force Connection: close, got: {post_404_resp}"
    );
    assert_eq!(
        post_404_resp.matches("HTTP/1.1 ").count(),
        1,
        "smuggled body must never produce a second HTTP response: {post_404_resp}"
    );

    // 2. GET /healthz with non-zero Content-Length or Transfer-Encoding forces Connection: close.
    let cl_health_resp = raw_http_request(
        addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhello",
    )
    .await;
    assert!(cl_health_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(
        cl_health_resp.contains("Connection: close\r\n"),
        "GET /healthz with non-zero Content-Length must close: {cl_health_resp}"
    );

    let te_health_resp = raw_http_request(
        addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    )
    .await;
    assert!(te_health_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(
        te_health_resp.contains("Connection: close\r\n"),
        "GET /healthz with Transfer-Encoding must close: {te_health_resp}"
    );

    handle.shutdown().await;

    // 3. Static web GET with non-zero Content-Length closes, while Content-Length: 0 stays keep-alive.
    let sandbox = TempDirGuard::new("ka-static-guard");
    std::fs::write(sandbox.path().join("index.html"), b"<html>ok</html>").unwrap();
    let web_cfg = RelayConfig::with_static_token(loopback_addr(), b"ka-web-tok".to_vec())
        .web_dir(sandbox.path().to_path_buf());
    let web_handle = RelayServer::bind(web_cfg).await.expect("bind web relay");
    let web_addr = web_handle.local_addr();

    let static_with_body = raw_http_request(
        web_addr,
        "GET /index.html HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhello",
    )
    .await;
    assert!(static_with_body.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(
        static_with_body.contains("Connection: close\r\n"),
        "static GET with body must close: {static_with_body}"
    );

    // Content-Length: 0 carries no unread bytes and keeps HTTP/1.1 keep-alive working.
    let mut stream = TcpStream::connect(web_addr).await.expect("connect web tcp");
    stream
        .write_all(
            b"GET /index.html HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n\
              GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    let mut combined = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut combined))
        .await
        .expect("read combined keep-alive responses")
        .unwrap();
    let combined_str = String::from_utf8(combined).unwrap();
    assert_eq!(combined_str.matches("HTTP/1.1 200 OK\r\n").count(), 2);
    assert!(combined_str.contains("Connection: keep-alive\r\n"));

    web_handle.shutdown().await;
}

#[tokio::test]
async fn trusted_proxies_rate_limit_isolates_real_clients_and_ignores_untrusted_xff() {
    let token = b"xff-rate-limit-token".to_vec();

    // 1. With trusted proxies configured (127.0.0.1/32, 10.0.0.0/8), requests arriving via
    //    127.0.0.1 are rate-limited per real client IP extracted right-to-left from merged XFF headers.
    let trusted = TrustedProxySet::parse_list("127.0.0.1/32, 10.0.0.0/8").unwrap();
    let cfg = RelayConfig::with_static_token(loopback_addr(), token.clone())
        .trusted_proxies(trusted)
        .rate_limit_per_ip(2, 1);
    let handle = RelayServer::bind(cfg).await.expect("bind trusted-proxy relay");
    let addr = handle.local_addr();

    // Client A exhausts its 2-request burst using multi-line X-Forwarded-For through trusted hop 10.0.0.5.
    let client_a_req = "GET /missing HTTP/1.1\r\n\
        Host: localhost\r\n\
        X-Forwarded-For: 203.0.113.10\r\n\
        X-Forwarded-For: 10.0.0.5\r\n\
        Connection: close\r\n\r\n";
    for _ in 0..2 {
        let resp = raw_http_request(addr, client_a_req).await;
        assert!(resp.starts_with("HTTP/1.1 404 Not Found\r\n"), "resp={resp}");
    }
    let a_limited = raw_http_request(addr, client_a_req).await;
    assert!(
        a_limited.starts_with("HTTP/1.1 429 Too Many Requests\r\n"),
        "client A must hit 429: {a_limited}"
    );

    // Client A cannot bypass rate limit by prepending a spoofed leftmost IP.
    let a_spoof_prefix = "GET /missing HTTP/1.1\r\n\
        Host: localhost\r\n\
        X-Forwarded-For: 192.0.2.99, 203.0.113.10, 10.0.0.5\r\n\
        Connection: close\r\n\r\n";
    let a_still_limited = raw_http_request(addr, a_spoof_prefix).await;
    assert!(
        a_still_limited.starts_with("HTTP/1.1 429 Too Many Requests\r\n"),
        "spoofed leftmost XFF must not bypass rate limit: {a_still_limited}"
    );

    // Client B behind the same 127.0.0.1 reverse proxy has its own independent bucket!
    let client_b_req = "GET /missing HTTP/1.1\r\n\
        Host: localhost\r\n\
        X-Forwarded-For: 198.51.100.20\r\n\
        Connection: close\r\n\r\n";
    let b_ok = raw_http_request(addr, client_b_req).await;
    assert!(
        b_ok.starts_with("HTTP/1.1 404 Not Found\r\n"),
        "client B must NOT be rate limited by client A: {b_ok}"
    );
    assert!(handle.metrics().rate_limited_total >= 2);
    handle.shutdown().await;

    // 2. Without --trusted-proxies (default empty), forged X-Forwarded-For headers are ignored
    //    and all requests from 127.0.0.1 share the peer_addr bucket.
    let untrusted_cfg = RelayConfig::with_static_token(loopback_addr(), token)
        .rate_limit_per_ip(2, 1);
    let untrusted_handle = RelayServer::bind(untrusted_cfg).await.expect("bind untrusted relay");
    let untrusted_addr = untrusted_handle.local_addr();

    for ip in ["203.0.113.1", "203.0.113.2"] {
        let req = format!(
            "GET /missing HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: {ip}\r\nConnection: close\r\n\r\n"
        );
        let resp = raw_http_request(untrusted_addr, &req).await;
        assert!(resp.starts_with("HTTP/1.1 404 Not Found\r\n"), "resp={resp}");
    }
    let forged_third = raw_http_request(
        untrusted_addr,
        "GET /missing HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: 203.0.113.3\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        forged_third.starts_with("HTTP/1.1 429 Too Many Requests\r\n"),
        "untrusted peer spoofing XFF must still be limited by peer_addr: {forged_third}"
    );
    untrusted_handle.shutdown().await;
}

#[tokio::test]
async fn openmetrics_endpoint_reports_all_counters_without_leaking_room_or_secret() {
    assert_eq!(DEFAULT_OUTBOUND_QUEUE_CAPACITY, 512);

    let secret = b"super-secret-metrics-key-do-not-leak".to_vec();
    let room_id = "room-sensitive-metrics-identifier";
    let token = derive_room_token(&secret, room_id);

    let cfg = RelayConfig::with_server_secret(loopback_addr(), secret.clone())
        .metrics_bind_addr(loopback_addr())
        .log_format(LogFormat::Json)
        .log_level(LogLevel::Error)
        .rate_limit_per_ip(8, 1);
    let handle = RelayServer::bind(cfg).await.expect("bind metrics relay");
    let metrics_addr = handle.metrics_addr().expect("metrics listener bound");
    assert!(handle.metrics_url().unwrap().ends_with("/metrics"));

    // 1. Trigger auth failure (wrong token).
    let (_bad_ws, bad_reply) = register_peer(
        &handle,
        b"wrong-room-token-bytes-0000000000",
        room_id,
        RelayRole::Client,
        Some("bad-client"),
        "nonce-bad-auth",
    )
    .await;
    assert!(matches!(
        bad_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    // 2. Valid host + valid client registrations.
    let ts = now_secs();
    let (mut host1_ws, h1_reg) = register_peer_with_epoch(
        &handle,
        token.as_slice(),
        room_id,
        RelayRole::Host,
        Some("host-m1"),
        1,
        ts,
        "nonce-m-h1",
    )
    .await;
    assert!(matches!(h1_reg, RelayFrame::Registered(_)));

    let (mut client_ws, c1_reg) = register_peer_with_epoch(
        &handle,
        token.as_slice(),
        room_id,
        RelayRole::Client,
        Some("client-m1"),
        0,
        ts,
        "nonce-m-c1",
    )
    .await;
    assert!(matches!(c1_reg, RelayFrame::Registered(_)));
    let _ = recv_frame(&mut host1_ws).await; // ClientConnected

    // 3. Replayed nonce triggers both nonce_replayed_total and auth_failed_total.
    let (_replay_ws, replay_reply) = register_peer_with_epoch(
        &handle,
        token.as_slice(),
        room_id,
        RelayRole::Client,
        Some("client-replay"),
        0,
        ts,
        "nonce-m-c1",
    )
    .await;
    assert!(matches!(
        replay_reply,
        RelayFrame::Error {
            code: RelayErrorCode::AuthFailed,
            ..
        }
    ));

    // 4. Host preemption increments host_preemptions_total.
    let (mut host2_ws, h2_reg) = register_peer_with_epoch(
        &handle,
        token.as_slice(),
        room_id,
        RelayRole::Host,
        Some("host-m2"),
        2,
        ts,
        "nonce-m-h2",
    )
    .await;
    assert!(matches!(h2_reg, RelayFrame::Registered(_)));
    let _ = recv_frame(&mut host2_ws).await; // ClientConnected
    let _ = recv_frame(&mut client_ws).await; // HostOnline
    let _ = recv_frame(&mut host1_ws).await; // HostReplaced
    drop(host1_ws);

    // 5. Forward one frame and verify frame & byte counters.
    let opaque_payload = b"opaque-ciphertext-32-bytes-len!!";
    send_frame(
        &mut client_ws,
        &RelayFrame::Forward {
            conn_id: "client-m1".to_owned(),
            payload: opaque_payload.to_vec(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut host2_ws).await,
        RelayFrame::Forward {
            conn_id: "client-m1".to_owned(),
            payload: opaque_payload.to_vec(),
        }
    );

    // 6. Exhaust burst to trigger rate_limited_total >= 1.
    let mut saw_429 = false;
    for _ in 0..12 {
        let resp = raw_http_request(
            handle.local_addr(),
            "GET /missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        if resp.starts_with("HTTP/1.1 429 ") {
            saw_429 = true;
            break;
        }
    }
    assert!(saw_429, "expected 429 rate limit to trigger");

    // 7. Scrape GET /metrics on dedicated metrics listener.
    let metrics_resp = raw_http_request(
        metrics_addr,
        "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        metrics_resp.starts_with("HTTP/1.1 200 OK\r\n"),
        "metrics_resp={metrics_resp}"
    );
    assert!(
        metrics_resp.contains("Content-Type: text/plain; version=0.0.4; charset=utf-8\r\n"),
        "metrics_resp={metrics_resp}"
    );
    let (_, body) = metrics_resp.split_once("\r\n\r\n").unwrap();
    assert!(body.contains("cliora_relay_active_rooms 1\n"), "body={body}");
    assert!(body.contains("cliora_relay_auth_ok_total 3\n"), "body={body}");
    assert!(body.contains("cliora_relay_auth_failed_total 2\n"), "body={body}");
    assert!(body.contains("cliora_relay_nonce_replayed_total 1\n"), "body={body}");
    assert!(body.contains("cliora_relay_host_preemptions_total 1\n"), "body={body}");
    assert!(body.contains("cliora_relay_forwarded_frames_total 1\n"), "body={body}");
    assert!(
        body.contains(&format!(
            "cliora_relay_forwarded_bytes_total {}\n",
            opaque_payload.len()
        )),
        "body={body}"
    );
    assert!(body.contains("cliora_relay_rate_limited_total 1\n"), "body={body}");
    assert!(body.contains("cliora_relay_slow_consumer_disconnects_total 0\n"), "body={body}");
    assert!(body.contains("cliora_relay_webpush_ok_total 0\n"), "body={body}");
    assert!(body.contains("cliora_relay_webpush_failed_total 0\n"), "body={body}");
    assert!(body.contains("cliora_relay_webpush_gone_total 0\n"), "body={body}");

    // Strict zero-leakage invariant: no room_id, conn_id, or secret ever appears in /metrics!
    assert!(!body.contains(room_id));
    assert!(!body.contains("client-m1"));
    assert!(!body.contains("host-m2"));
    assert!(!body.contains("super-secret-metrics-key"));

    // HEAD /metrics -> 200 empty body; POST /metrics -> 405; GET /other -> 404.
    let head_resp = raw_http_request(
        metrics_addr,
        "HEAD /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(head_resp.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(head_resp.split_once("\r\n\r\n").unwrap().1.is_empty());

    let post_resp = raw_http_request(
        metrics_addr,
        "POST /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(post_resp.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"));

    let not_found_resp = raw_http_request(
        metrics_addr,
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(not_found_resp.starts_with("HTTP/1.1 404 Not Found\r\n"));

    drop(client_ws);
    drop(host2_ws);
    handle.shutdown().await;
}

#[tokio::test]
async fn static_web_sends_x_frame_options_and_pwa_csp_on_200_and_304() {
    let sandbox = TempDirGuard::new("security-headers-csp");
    std::fs::write(sandbox.path().join("index.html"), b"<!doctype html><html>ok</html>").unwrap();

    let cfg = RelayConfig::with_static_token(loopback_addr(), b"csp-tok".to_vec())
        .web_dir(sandbox.path().to_path_buf());
    let handle = RelayServer::bind(cfg).await.expect("bind static web relay");
    let addr = handle.local_addr();

    let resp_200 = raw_http_request(
        addr,
        "GET /index.html HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(resp_200.starts_with("HTTP/1.1 200 OK\r\n"), "resp_200={resp_200}");
    assert!(resp_200.contains("X-Frame-Options: DENY\r\n"), "resp_200={resp_200}");
    assert!(resp_200.contains("X-Content-Type-Options: nosniff\r\n"));
    assert!(resp_200.contains("Referrer-Policy: no-referrer\r\n"));
    let csp_line = resp_200
        .lines()
        .find(|line| line.starts_with("Content-Security-Policy: "))
        .expect("missing Content-Security-Policy on 200");
    for directive in [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss: http: https:",
        "worker-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
    ] {
        assert!(
            csp_line.contains(directive),
            "CSP missing '{directive}': {csp_line}"
        );
    }

    let etag = resp_200
        .lines()
        .find_map(|line| line.strip_prefix("ETag: "))
        .expect("missing ETag")
        .trim()
        .to_owned();

    let resp_304 = raw_http_request(
        addr,
        &format!(
            "GET /index.html HTTP/1.1\r\nHost: localhost\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(
        resp_304.starts_with("HTTP/1.1 304 Not Modified\r\n"),
        "resp_304={resp_304}"
    );
    assert!(resp_304.contains("X-Frame-Options: DENY\r\n"), "resp_304={resp_304}");
    assert!(
        resp_304.contains("Content-Security-Policy: "),
        "304 must also include CSP: {resp_304}"
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn host_directed_client_disconnected_closes_only_target_client() {
    let token = b"directed-kick-token".to_vec();
    let cfg = RelayConfig::with_static_token(loopback_addr(), token.clone());
    let handle = RelayServer::bind(cfg).await.expect("bind relay");
    let room_id = "room-directed-kick";

    let (mut host_ws, h_reg) = register_peer(
        &handle,
        &token,
        room_id,
        RelayRole::Host,
        Some("desktop-host"),
        "nonce-dk-h",
    )
    .await;
    assert!(matches!(h_reg, RelayFrame::Registered(_)));

    let (mut client_a_ws, ca_reg) = register_peer(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("phone-a"),
        "nonce-dk-ca",
    )
    .await;
    assert!(matches!(ca_reg, RelayFrame::Registered(_)));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "phone-a".to_owned(),
        }
    );

    let (mut client_b_ws, cb_reg) = register_peer(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("phone-b"),
        "nonce-dk-cb",
    )
    .await;
    assert!(matches!(cb_reg, RelayFrame::Registered(_)));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "phone-b".to_owned(),
        }
    );

    // Host sends a final encrypted goodbye frame to phone-a, then directs relay to close ONLY phone-a.
    send_frame(
        &mut host_ws,
        &RelayFrame::Forward {
            conn_id: "phone-a".to_owned(),
            payload: b"encrypted-goodbye".to_vec(),
        },
    )
    .await;
    send_frame(
        &mut host_ws,
        &RelayFrame::ClientDisconnected {
            room_id: room_id.to_owned(),
            conn_id: "phone-a".to_owned(),
            reason: "slow_consumer".to_owned(),
        },
    )
    .await;

    // phone-a receives the drained goodbye frame followed by WebSocket Close.
    assert_eq!(
        recv_frame(&mut client_a_ws).await,
        RelayFrame::Forward {
            conn_id: "phone-a".to_owned(),
            payload: b"encrypted-goodbye".to_vec(),
        }
    );
    let a_closed = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(item) = client_a_ws.next().await {
            if matches!(item, Ok(Message::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .expect("phone-a must close promptly after host-directed disconnect");
    assert!(a_closed);

    // Host AND phone-b remain completely healthy and keep exchanging opaque frames.
    send_frame(
        &mut host_ws,
        &RelayFrame::Forward {
            conn_id: "phone-b".to_owned(),
            payload: b"still-alive-for-b".to_vec(),
        },
    )
    .await;
    assert_eq!(
        recv_frame(&mut client_b_ws).await,
        RelayFrame::Forward {
            conn_id: "phone-b".to_owned(),
            payload: b"still-alive-for-b".to_vec(),
        }
    );

    // phone-a can immediately reconnect with the same conn_id without conflict.
    let (_client_a_reconnected, ca_re_reg) = register_peer(
        &handle,
        &token,
        room_id,
        RelayRole::Client,
        Some("phone-a"),
        "nonce-dk-ca-2",
    )
    .await;
    assert!(matches!(ca_re_reg, RelayFrame::Registered(_)));
    assert_eq!(
        recv_frame(&mut host_ws).await,
        RelayFrame::ClientConnected {
            room_id: room_id.to_owned(),
            conn_id: "phone-a".to_owned(),
        }
    );

    // A mobile client MUST NOT be allowed to send ClientDisconnected (rejected with ProtocolError).
    send_frame(
        &mut client_b_ws,
        &RelayFrame::ClientDisconnected {
            room_id: room_id.to_owned(),
            conn_id: "phone-a".to_owned(),
            reason: "malicious_kick".to_owned(),
        },
    )
    .await;
    assert!(matches!(
        recv_frame(&mut client_b_ws).await,
        RelayFrame::Error {
            code: RelayErrorCode::ProtocolError,
            ..
        }
    ));

    handle.shutdown().await;
}
