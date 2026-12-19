//! Integration tests for optional stateless VAPID Web Push ciphertext forwarding on `cliora-mobile-relay` (R9, R19).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use cliora_mobile_relay::{RelayConfig, RelayServer, RelayWebPushResponse};
use mobile_protocol::{compute_relay_register_mac, derive_room_token, RelayRole};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

#[tokio::test]
async fn webpush_endpoint_is_disabled_by_default_and_refuses_unauthenticated_or_ssrf() {
    let secret = b"relay-master-secret-for-test".to_vec();
    let cfg = RelayConfig::with_server_secret(loopback_ephemeral(), secret.clone());
    let handle = RelayServer::bind(cfg).await.unwrap();
    let base = format!("http://{}", handle.local_addr());

    let client = reqwest::Client::new();
    let health: serde_json::Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["web_push_relay_enabled"], false);

    // Disabled by default -> 404
    let res = client
        .post(format!("{base}/webpush/deliver"))
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 404);
    handle.shutdown().await;

    // Now enable web push (without loopback opt-in) and verify HMAC auth & SSRF protection.
    let cfg_enabled = RelayConfig::with_server_secret(loopback_ephemeral(), secret.clone())
        .enable_web_push(true);
    let handle = RelayServer::bind(cfg_enabled).await.unwrap();
    let base = format!("http://{}", handle.local_addr());

    let health2: serde_json::Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health2["web_push_relay_enabled"], true);

    // Missing HMAC -> 401
    let unauth = client
        .post(format!("{base}/webpush/deliver"))
        .json(&serde_json::json!({
            "endpoint": "https://push.example.com/sub",
            "authorization": "vapid t=a.b.c, k=pub",
            "ciphertext_b64": B64_STD.encode([7u8; 64]),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    // Valid HMAC but SSRF private IPv4 and IPv6/IPv4-mapped endpoints -> 400
    let room_id = "room-ssrf-test";
    let token = derive_room_token(&secret, room_id);
    let ts = unix_now();
    for (idx, bad_endpoint) in [
        "https://192.168.1.1/admin",
        "https://[::1]/admin",
        "https://[::ffff:127.0.0.1]/admin",
        "https://[fc00::1]/admin",
    ]
    .into_iter()
    .enumerate()
    {
        let nonce = format!("nonce-ssrf-{idx}");
        let mac = compute_relay_register_mac(
            token.as_slice(),
            room_id,
            RelayRole::Host,
            Some("webpush"),
            ts,
            &nonce,
        )
        .unwrap();
        let ssrf = client
            .post(format!("{base}/webpush/deliver"))
            .header("X-Cliora-Room-Id", room_id)
            .header("X-Cliora-Timestamp", ts.to_string())
            .header("X-Cliora-Nonce", &nonce)
            .header("X-Cliora-Mac", &mac)
            .json(&serde_json::json!({
                "endpoint": bad_endpoint,
                "authorization": "vapid t=a.b.c, k=pub",
                "ciphertext_b64": B64_STD.encode([7u8; 64]),
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ssrf.status().as_u16(), 400, "SSRF must be blocked for {bad_endpoint}");
    }

    // Replayed nonce -> 401
    let nonce = "nonce-ssrf-0";
    let mac = compute_relay_register_mac(
        token.as_slice(),
        room_id,
        RelayRole::Host,
        Some("webpush"),
        ts,
        nonce,
    )
    .unwrap();
    let replay = client
        .post(format!("{base}/webpush/deliver"))
        .header("X-Cliora-Room-Id", room_id)
        .header("X-Cliora-Timestamp", ts.to_string())
        .header("X-Cliora-Nonce", nonce)
        .header("X-Cliora-Mac", &mac)
        .json(&serde_json::json!({
            "endpoint": "https://push.example.com/sub",
            "authorization": "vapid t=a.b.c, k=pub",
            "ciphertext_b64": B64_STD.encode([7u8; 64]),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status().as_u16(), 401);

    handle.shutdown().await;
}

#[tokio::test]
async fn webpush_relay_forwards_opaque_ciphertext_and_reports_410_gone() {
    // Mock push provider accepting two requests: first 201 Created, second 410 Gone.
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let received_bodies = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
    let recv_clone = Arc::clone(&received_bodies);

    let mock_task = tokio::spawn(async move {
        for status_line in ["201 Created", "410 Gone"] {
            let (mut sock, _) = mock_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            recv_clone.lock().unwrap().push(buf[..n].to_vec());
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let token = b"static-token-for-webpush-relay-test".to_vec();
    let cfg = RelayConfig::with_static_token(loopback_ephemeral(), token.clone())
        .enable_web_push(true)
        .allow_loopback_web_push(true);
    let handle = RelayServer::bind(cfg).await.unwrap();
    let relay_url = format!("http://{}/webpush/deliver", handle.local_addr());

    let client = reqwest::Client::new();
    let opaque_ct = vec![0xA5u8; 96];
    let room_id = "room-wp-1";

    for (idx, expect_ok, expect_code, expect_gone) in [(1, true, 201, false), (2, false, 410, true)]
    {
        let ts = unix_now();
        let nonce = format!("wp-nonce-{idx}");
        let mac = compute_relay_register_mac(
            &token,
            room_id,
            RelayRole::Host,
            Some("webpush"),
            ts,
            &nonce,
        )
        .unwrap();
        let resp: RelayWebPushResponse = client
            .post(&relay_url)
            .header("X-Cliora-Room-Id", room_id)
            .header("X-Cliora-Timestamp", ts.to_string())
            .header("X-Cliora-Nonce", &nonce)
            .header("X-Cliora-Mac", &mac)
            .json(&serde_json::json!({
                "endpoint": format!("http://{mock_addr}/sub/{idx}"),
                "authorization": "vapid t=hdr.pay.sig, k=BPubKey",
                "ciphertext_b64": B64_STD.encode(&opaque_ct),
                "ttl_secs": 300,
                "urgency": "high",
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(resp.ok, expect_ok);
        assert_eq!(resp.status_code, Some(expect_code));
        assert_eq!(resp.gone, expect_gone);
    }

    mock_task.await.unwrap();
    handle.shutdown().await;

    let captured = received_bodies.lock().unwrap();
    assert_eq!(captured.len(), 2);
    let first_str = String::from_utf8_lossy(&captured[0]);
    assert!(first_str.to_ascii_lowercase().contains("content-encoding: aes128gcm"));
    assert!(first_str.to_ascii_lowercase().contains("authorization: vapid t=hdr.pay.sig, k=bpubkey"));
    // Verify opaque ciphertext bytes were forwarded intact.
    assert!(captured[0].windows(opaque_ct.len()).any(|w| w == opaque_ct.as_slice()));
}
