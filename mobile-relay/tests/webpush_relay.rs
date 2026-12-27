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
            0,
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
        0,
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
            0,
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

#[tokio::test]
async fn webpush_relay_supports_chunked_transfer_encoding_and_rejects_oversized_or_conflicting() {
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_task = tokio::spawn(async move {
        let (mut sock, _) = mock_listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let _ = sock.read(&mut buf).await.unwrap();
        let _ = sock
            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
    });

    let token = b"chunked-webpush-token".to_vec();
    let cfg = RelayConfig::with_static_token(loopback_ephemeral(), token.clone())
        .enable_web_push(true)
        .allow_loopback_web_push(true);
    let handle = RelayServer::bind(cfg).await.unwrap();
    let addr = handle.local_addr();

    let room_id = "room-chunked";
    let ts = unix_now();
    let nonce = "chunked-nonce-1";
    let mac = compute_relay_register_mac(
        &token,
        room_id,
        RelayRole::Host,
        Some("webpush"),
        0,
        ts,
        nonce,
    )
    .unwrap();

    let json_payload = serde_json::to_vec(&serde_json::json!({
        "endpoint": format!("http://{mock_addr}/sub/chunked"),
        "authorization": "vapid t=hdr.pay.sig, k=BPubKey",
        "ciphertext_b64": B64_STD.encode([0x5Au8; 64]),
        "ttl_secs": 300,
        "urgency": "high",
    }))
    .unwrap();

    // Split payload across two HTTP/1.1 chunks.
    let mid = json_payload.len() / 2;
    let mut raw_req = format!(
        "POST /webpush/deliver HTTP/1.1\r\n\
         Host: localhost\r\n\
         Content-Type: application/json\r\n\
         Transfer-Encoding: chunked\r\n\
         Connection: close\r\n\
         X-Cliora-Room-Id: {room_id}\r\n\
         X-Cliora-Timestamp: {ts}\r\n\
         X-Cliora-Nonce: {nonce}\r\n\
         X-Cliora-Mac: {mac}\r\n\r\n"
    )
    .into_bytes();
    raw_req.extend_from_slice(format!("{:x}\r\n", mid).as_bytes());
    raw_req.extend_from_slice(&json_payload[..mid]);
    raw_req.extend_from_slice(b"\r\n");
    raw_req.extend_from_slice(format!("{:x}\r\n", json_payload.len() - mid).as_bytes());
    raw_req.extend_from_slice(&json_payload[mid..]);
    raw_req.extend_from_slice(b"\r\n0\r\n\r\n");

    let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
    sock.write_all(&raw_req).await.unwrap();
    let mut resp_bytes = Vec::new();
    sock.read_to_end(&mut resp_bytes).await.unwrap();
    let resp_str = String::from_utf8(resp_bytes).unwrap();
    assert!(resp_str.starts_with("HTTP/1.1 200 OK\r\n"), "resp={resp_str}");
    let (_, body) = resp_str.split_once("\r\n\r\n").unwrap();
    let parsed: RelayWebPushResponse = serde_json::from_str(body).unwrap();
    assert!(parsed.ok);
    assert_eq!(parsed.status_code, Some(201));
    mock_task.await.unwrap();

    // Oversized chunked payload (> 16 KiB) -> immediately returns 413 Payload Too Large
    // upon parsing the chunk-size header without buffering the full oversized body.
    let mut oversized_sock = tokio::net::TcpStream::connect(addr).await.unwrap();
    let big_req = b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4400\r\n";
    oversized_sock.write_all(big_req).await.unwrap();
    let mut big_resp = Vec::new();
    oversized_sock.read_to_end(&mut big_resp).await.unwrap();
    assert!(
        String::from_utf8_lossy(&big_resp).starts_with("HTTP/1.1 413 Payload Too Large\r\n"),
        "expected 413, got: {}",
        String::from_utf8_lossy(&big_resp)
    );

    // Conflicting Transfer-Encoding + Content-Length -> 400 Bad Request.
    let mut conflict_sock = tokio::net::TcpStream::connect(addr).await.unwrap();
    conflict_sock
        .write_all(
            b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    let mut conflict_resp = Vec::new();
    conflict_sock.read_to_end(&mut conflict_resp).await.unwrap();
    assert!(
        String::from_utf8_lossy(&conflict_resp).starts_with("HTTP/1.1 400 Bad Request\r\n"),
        "expected 400, got: {}",
        String::from_utf8_lossy(&conflict_resp)
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn webpush_relay_rejects_duplicate_content_length_composite_te_and_oversized_chunk_line() {
    let token = b"rfc9112-webpush-token".to_vec();
    let cfg = RelayConfig::with_static_token(loopback_ephemeral(), token)
        .enable_web_push(true);
    let handle = RelayServer::bind(cfg).await.unwrap();
    let addr = handle.local_addr();

    async fn send_raw(addr: SocketAddr, req: &[u8]) -> String {
        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        sock.write_all(req).await.unwrap();
        sock.flush().await.unwrap();
        let mut buf = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), sock.read_to_end(&mut buf))
            .await
            .expect("http response timeout")
            .unwrap();
        String::from_utf8(buf).unwrap()
    }

    // 1. Duplicate Content-Length headers (identical or differing) -> 400 with Connection: close.
    for dup_req in [
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}".as_slice(),
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nContent-Length: 5\r\n\r\n{}".as_slice(),
    ] {
        let resp = send_raw(addr, dup_req).await;
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request\r\n"), "resp={resp}");
        assert!(resp.contains("Connection: close\r\n"), "resp={resp}");
        assert!(resp.contains("duplicate_content_length"), "resp={resp}");
    }

    // 2. Non-digit Content-Length (signed or comma-separated) -> 400 with Connection: close.
    for bad_cl in [
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nContent-Length: +2\r\n\r\n{}".as_slice(),
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2, 2\r\n\r\n{}".as_slice(),
    ] {
        let resp = send_raw(addr, bad_cl).await;
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request\r\n"), "resp={resp}");
        assert!(resp.contains("Connection: close\r\n"), "resp={resp}");
        assert!(resp.contains("invalid_content_length"), "resp={resp}");
    }

    // 3. Composite or duplicate Transfer-Encoding -> 400 with Connection: close.
    for bad_te in [
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n".as_slice(),
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".as_slice(),
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".as_slice(),
    ] {
        let resp = send_raw(addr, bad_te).await;
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request\r\n"), "resp={resp}");
        assert!(resp.contains("Connection: close\r\n"), "resp={resp}");
        assert!(resp.contains("unsupported_transfer_encoding"), "resp={resp}");
    }

    // 4. Oversized chunk-size header line arriving in a single TCP read -> 400 with Connection: close.
    let huge_chunk_ext = "x".repeat(300);
    let oversized_line_req = format!(
        "POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n0;{huge_chunk_ext}\r\n\r\n"
    );
    let oversized_resp = send_raw(addr, oversized_line_req.as_bytes()).await;
    assert!(
        oversized_resp.starts_with("HTTP/1.1 400 Bad Request\r\n"),
        "oversized_resp={oversized_resp}"
    );
    assert!(oversized_resp.contains("Connection: close\r\n"));
    assert!(oversized_resp.contains("malformed_chunked_encoding"));

    // 5. Signed hex chunk size (+1) -> 400 with Connection: close.
    let signed_hex_resp = send_raw(
        addr,
        b"POST /webpush/deliver HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n+1\r\na\r\n0\r\n\r\n",
    )
    .await;
    assert!(
        signed_hex_resp.starts_with("HTTP/1.1 400 Bad Request\r\n"),
        "signed_hex_resp={signed_hex_resp}"
    );
    assert!(signed_hex_resp.contains("Connection: close\r\n"));
    assert!(signed_hex_resp.contains("malformed_chunked_encoding"));

    handle.shutdown().await;
}

#[tokio::test]
async fn webpush_openmetrics_counts_ok_gone_failed_and_auth_without_leaking_secrets() {
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();

    let mock_task = tokio::spawn(async move {
        for status_line in ["201 Created", "410 Gone", "502 Bad Gateway"] {
            let (mut sock, _) = mock_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await.unwrap();
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let token = b"webpush-metrics-secret-token".to_vec();
    let cfg = RelayConfig::with_static_token(loopback_ephemeral(), token.clone())
        .enable_web_push(true)
        .allow_loopback_web_push(true)
        .metrics_bind_addr(loopback_ephemeral());
    let handle = RelayServer::bind(cfg).await.unwrap();
    let relay_url = format!("http://{}/webpush/deliver", handle.local_addr());
    let metrics_url = handle.metrics_url().expect("metrics url");
    let client = reqwest::Client::new();
    let room_id = "room-wp-metrics-private";

    // 1. Missing auth -> auth_failed_total += 1
    let unauth = client
        .post(&relay_url)
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    // 2. Deliver 201 OK, 410 Gone, 502 Failed.
    let ts = unix_now();
    for idx in 1..=3 {
        let nonce = format!("wp-m-nonce-{idx}");
        let mac = compute_relay_register_mac(
            &token,
            room_id,
            RelayRole::Host,
            Some("webpush"),
            0,
            ts,
            &nonce,
        )
        .unwrap();
        let resp = client
            .post(&relay_url)
            .header("X-Cliora-Room-Id", room_id)
            .header("X-Cliora-Timestamp", ts.to_string())
            .header("X-Cliora-Nonce", &nonce)
            .header("X-Cliora-Mac", &mac)
            .json(&serde_json::json!({
                "endpoint": format!("http://{mock_addr}/sub/{idx}"),
                "authorization": "vapid t=hdr.pay.sig, k=BPubKey",
                "ciphertext_b64": B64_STD.encode([0x33u8; 64]),
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
    }

    // 3. Replayed nonce -> nonce_replayed_total += 1, auth_failed_total += 1
    let replay_mac = compute_relay_register_mac(
        &token,
        room_id,
        RelayRole::Host,
        Some("webpush"),
        0,
        ts,
        "wp-m-nonce-1",
    )
    .unwrap();
    let replay = client
        .post(&relay_url)
        .header("X-Cliora-Room-Id", room_id)
        .header("X-Cliora-Timestamp", ts.to_string())
        .header("X-Cliora-Nonce", "wp-m-nonce-1")
        .header("X-Cliora-Mac", &replay_mac)
        .json(&serde_json::json!({
            "endpoint": format!("http://{mock_addr}/sub/replay"),
            "authorization": "vapid t=hdr.pay.sig, k=BPubKey",
            "ciphertext_b64": B64_STD.encode([0x33u8; 64]),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status().as_u16(), 401);

    mock_task.await.unwrap();

    let metrics_text = client
        .get(&metrics_url)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(metrics_text.contains("cliora_relay_webpush_ok_total 1\n"), "metrics={metrics_text}");
    assert!(metrics_text.contains("cliora_relay_webpush_gone_total 1\n"), "metrics={metrics_text}");
    assert!(metrics_text.contains("cliora_relay_webpush_failed_total 1\n"), "metrics={metrics_text}");
    assert!(metrics_text.contains("cliora_relay_nonce_replayed_total 1\n"), "metrics={metrics_text}");
    assert!(metrics_text.contains("cliora_relay_auth_failed_total 2\n"), "metrics={metrics_text}");
    assert!(!metrics_text.contains(room_id));
    assert!(!metrics_text.contains("webpush-metrics-secret-token"));

    handle.shutdown().await;
}
