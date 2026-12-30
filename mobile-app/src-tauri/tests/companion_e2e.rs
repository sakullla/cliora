//! Live end-to-end integration tests for `cliora-mobile` (`mobile-app/src-tauri/`):
//! - Encrypted pairing and RPC roundtrip through a real `cliora-mobile-relay` server
//! - Multi-path route failover (`LAN -> Tailscale -> Tunnel -> Relay`) and direct LAN preference
//! - Explicit three-state distinction (`reconnecting` vs `host_offline` vs `session_ended`)
//! - ACP `seq` catch-up and PTY replay offset tracking across reconnects
//! - Multi-host data isolation and per-host offline read-only overview caching with timestamps
//! - Desensitized local notification dispatch hook verification

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use cliora_mobile_relay::{RelayAuth, RelayConfig, RelayHandle, RelayServer};
use cliora_mobile_lib::connection::{
    ClientError, CompanionEvent, ConnectionConfig, MobileConnectionManager,
};
use cliora_mobile_lib::notifications::RecordingNotificationDispatcher;
use cliora_mobile_lib::storage::{unix_now_secs, MobileStore, StoredHostProfile};
use cliora_mobile_lib::transport::{inspect_pairing_uri, TransportConfig, TransportError};
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    AcpCatchUpPayload, AttentionItem, AttentionKind, ConnectionState, DevicePermission,
    EndpointCandidate, ErrorCode, HandshakeMessage, HostStatusPayload, IdentityKeyPair,
    OverviewSnapshotPayload, PairResponse, PairingTicket, PairingTicketStore, ProtocolError,
    PtyGridState, PtyReplayPayload, PtyWidthOwner, PublicIdentity, RelayFrame, RelayRegister,
    RelayRole, RemoteEvent, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult,
    SecretApprovalReadonlyNotice, ServerHandshake, SessionKind, SubscribeResult, TransportKind,
    WireMessage, WorkbenchSnapshotPayload, MAX_FRAME_BYTES, PROTOCOL_NAME,
};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

type SubscribeEntry = (HashMap<String, u64>, HashMap<String, u64>);

struct MockHostState {
    identity: IdentityKeyPair,
    host_name: String,
    endpoints: Mutex<Vec<EndpointCandidate>>,
    relay_room_id: Option<String>,
    tickets: Mutex<PairingTicketStore>,
    paired_devices: Mutex<HashMap<String, (PublicIdentity, DevicePermission)>>,
    subscribe_log: Mutex<Vec<SubscribeEntry>>,
    catchup_acp_latest: Mutex<u64>,
    catchup_pty_end: Mutex<u64>,
    push_tx: Mutex<Vec<mpsc::UnboundedSender<RemoteEvent>>>,
}

impl MockHostState {
    fn new(host_name: &str, relay_room_id: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            identity: IdentityKeyPair::generate().expect("host keypair"),
            host_name: host_name.to_owned(),
            endpoints: Mutex::new(Vec::new()),
            relay_room_id,
            tickets: Mutex::new(PairingTicketStore::new()),
            paired_devices: Mutex::new(HashMap::new()),
            subscribe_log: Mutex::new(Vec::new()),
            catchup_acp_latest: Mutex::new(5),
            catchup_pty_end: Mutex::new(12),
            push_tx: Mutex::new(Vec::new()),
        })
    }

    fn host_id(&self) -> String {
        self.identity.public_identity().host_id()
    }

    fn set_endpoints(&self, eps: Vec<EndpointCandidate>) {
        *self.endpoints.lock().unwrap() = eps;
    }

    fn authorize_device(&self, pubkey: PublicIdentity, permission: DevicePermission) {
        self.paired_devices
            .lock()
            .unwrap()
            .insert(pubkey.device_id(), (pubkey, permission));
    }

    fn issue_pairing_uri(&self, relay_room_token_b64: Option<String>) -> String {
        let now = unix_now_secs();
        let eps = self.endpoints.lock().unwrap().clone();
        let ticket = PairingTicket::issue(
            &self.identity,
            self.host_name.clone(),
            eps,
            self.relay_room_id.clone(),
            relay_room_token_b64,
            now,
            300,
        )
        .expect("issue ticket");
        let uri = ticket.encode_uri().expect("encode uri");
        self.tickets.lock().unwrap().insert(ticket);
        uri
    }

    fn push_event(&self, event: RemoteEvent) {
        let mut senders = self.push_tx.lock().unwrap();
        senders.retain(|tx| tx.send(event.clone()).is_ok());
    }

    fn take_subscribe_log(&self) -> Vec<SubscribeEntry> {
        std::mem::take(&mut *self.subscribe_log.lock().unwrap())
    }
}

async fn run_mock_peer_session(
    host: Arc<MockHostState>,
    transport: TransportKind,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::Sender<Vec<u8>>,
) {
    let cipher = loop {
        let Some(raw) = inbound_rx.recv().await else {
            return;
        };
        let Ok(msg) = serde_json::from_slice::<HandshakeMessage>(&raw) else {
            return;
        };
        match msg {
            HandshakeMessage::PairRequest(req) => {
                let now = unix_now_secs();
                let res = host.tickets.lock().unwrap().verify_and_consume(&req, now);
                match res {
                    Ok((ticket, device_pub)) => {
                        host.authorize_device(device_pub.clone(), DevicePermission::Control);
                        let endpoints = host.endpoints.lock().unwrap().clone();
                        let resp = PairResponse::sign(
                            &host.identity,
                            ticket.ticket_id,
                            host.host_name.clone(),
                            &device_pub,
                            DevicePermission::Control,
                            endpoints,
                            host.relay_room_id.clone(),
                            now,
                        );
                        let bytes =
                            serde_json::to_vec(&HandshakeMessage::PairResponse(resp)).unwrap();
                        let _ = outbound_tx.send(bytes).await;
                        continue;
                    }
                    Err(err) => {
                        let code = match err {
                            ProtocolError::PairingTicketExpired { .. } => ErrorCode::PairingExpired,
                            ProtocolError::PairingTicketReplayed => ErrorCode::PairingReplayed,
                            _ => ErrorCode::PairingInvalid,
                        };
                        let bytes = serde_json::to_vec(&HandshakeMessage::Reject {
                            error: RpcErrorPayload::new(code, err.to_string()),
                        })
                        .unwrap();
                        let _ = outbound_tx.send(bytes).await;
                        return;
                    }
                }
            }
            HandshakeMessage::ClientHello(hello) => {
                let device_entry = host
                    .paired_devices
                    .lock()
                    .unwrap()
                    .get(&hello.device_id)
                    .cloned();
                let Some((device_pub, perm)) = device_entry else {
                    let bytes = serde_json::to_vec(&HandshakeMessage::Reject {
                        error: RpcErrorPayload::new(ErrorCode::Unauthenticated, "unknown device"),
                    })
                    .unwrap();
                    let _ = outbound_tx.send(bytes).await;
                    return;
                };
                let Ok((server_hs, server_hello)) =
                    ServerHandshake::respond(&host.identity, &hello, device_pub, perm, false)
                else {
                    return;
                };
                let bytes =
                    serde_json::to_vec(&HandshakeMessage::ServerHello(server_hello)).unwrap();
                if outbound_tx.send(bytes).await.is_err() {
                    return;
                }
                let Some(finish_raw) = inbound_rx.recv().await else {
                    return;
                };
                let Ok(HandshakeMessage::ClientFinish(finish)) =
                    serde_json::from_slice::<HandshakeMessage>(&finish_raw)
                else {
                    return;
                };
                let Ok((cipher, _outcome)) = server_hs.verify_client_finish(&finish) else {
                    return;
                };
                break cipher;
            }
            _ => return,
        }
    };

    let (mut send_cipher, mut recv_cipher) = cipher.split();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<RemoteEvent>();
    host.push_tx.lock().unwrap().push(ev_tx);
    let mut seq = 0u64;

    loop {
        tokio::select! {
            maybe_in = inbound_rx.recv() => {
                let Some(frame) = maybe_in else { break };
                let Ok(wire) = recv_cipher.decrypt_json::<WireMessage>(&frame) else { break };
                match wire {
                    WireMessage::Ping { timestamp } => {
                        if let Ok(enc) = send_cipher.encrypt_json(&WireMessage::Pong { timestamp }) {
                            if outbound_tx.send(enc).await.is_err() { break; }
                        }
                    }
                    WireMessage::Request { id, request } => {
                        let result = handle_mock_rpc(&host, transport, request);
                        let resp = WireMessage::Response { id, result };
                        if let Ok(enc) = send_cipher.encrypt_json(&resp) {
                            if outbound_tx.send(enc).await.is_err() { break; }
                        }
                    }
                    _ => {}
                }
            }
            maybe_ev = ev_rx.recv() => {
                let Some(event) = maybe_ev else { break };
                seq += 1;
                let wire = WireMessage::Event { seq, event };
                if let Ok(enc) = send_cipher.encrypt_json(&wire) {
                    if outbound_tx.send(enc).await.is_err() { break; }
                }
            }
        }
    }
}

fn handle_mock_rpc(
    host: &Arc<MockHostState>,
    transport: TransportKind,
    request: RpcRequest,
) -> RpcResult {
    let now = unix_now_secs();
    let host_id = host.host_id();
    let host_name = host.host_name.clone();

    match request {
        RpcRequest::HostStatus => RpcResult::Ok {
            data: RpcResponse::HostStatus(HostStatusPayload {
                host_id,
                host_name,
                protocol: PROTOCOL_NAME.to_owned(),
                app_version: "0.4.258".to_owned(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                keep_awake_enabled: true,
                transport,
                server_time: now,
                features: vec!["attachment_upload".to_owned()],
            }),
        },
        RpcRequest::Subscribe {
            acp_cursors,
            pty_offsets,
            ..
        } => {
            host.subscribe_log.lock().unwrap().push((
                acp_cursors.clone().into_iter().collect(),
                pty_offsets.clone().into_iter().collect(),
            ));
            let acp_latest = *host.catchup_acp_latest.lock().unwrap();
            let pty_end = *host.catchup_pty_end.lock().unwrap();
            let mut acp_catchups = Vec::new();
            for (sid, after) in acp_cursors {
                if acp_latest > after {
                    let events: Vec<_> = ((after + 1)..=acp_latest)
                        .map(|s| {
                            json!({
                                "sessionId": sid,
                                "seq": s,
                                "kind": "status",
                                "status": { "state": "running" }
                            })
                        })
                        .collect();
                    acp_catchups.push(AcpCatchUpPayload::Delta {
                        session_id: sid,
                        events,
                        latest_seq: acp_latest,
                    });
                }
            }
            let mut pty_replays = Vec::new();
            for (sid, after) in pty_offsets {
                if pty_end > after {
                    let missing_len = (pty_end - after) as usize;
                    let bytes = vec![b'x'; missing_len];
                    pty_replays.push(PtyReplayPayload {
                        session_id: sid,
                        data_base64: B64_STD.encode(bytes),
                        start_offset: after,
                        end_offset: pty_end,
                        cols: 120,
                        rows: 36,
                        truncated: false,
                        owner: PtyWidthOwner::Desktop,
                    });
                }
            }
            RpcResult::Ok {
                data: RpcResponse::Subscribed(SubscribeResult {
                    acp_catchups,
                    pty_replays,
                    attention: vec![],
                    secret_notices: vec![],
                }),
            }
        }
        RpcRequest::AcpGetSnapshot { session_id, .. } => RpcResult::Ok {
            data: RpcResponse::AcpSnapshot {
                session: json!({
                    "id": session_id,
                    "seq": 9,
                    "state": "closed",
                    "endReason": "completed"
                }),
                has_more_history: false,
                oldest_seq: None,
                total_items: Some(0),
            },
        },
        RpcRequest::WorkbenchSnapshot => RpcResult::Ok {
            data: RpcResponse::WorkbenchSnapshot(WorkbenchSnapshotPayload {
                host_id,
                host_name,
                generated_at: now,
                attention: vec![],
                secret_notices: vec![],
                acp_sessions: vec![
                    json!({ "id": "acp-1", "seq": 1, "state": "running" }),
                    json!({ "id": "acp-ended-wb", "seq": 4, "state": "failed" }),
                ],
                pty_sessions: vec![
                    json!({ "id": "pty-1", "running": true }),
                    json!({ "id": "pty-ended-wb", "running": false, "exitCode": 1, "exitReason": "exited" }),
                ],
                pty_grids: vec![PtyGridState {
                    session_id: "pty-1".to_owned(),
                    cols: 120,
                    rows: 36,
                    owner: PtyWidthOwner::Desktop,
                }],
                unattached_remote_sessions: vec![],
            }),
        },
        RpcRequest::OverviewSnapshot => RpcResult::Ok {
            data: RpcResponse::OverviewSnapshot(OverviewSnapshotPayload {
                host_id: host_id.clone(),
                host_name: host_name.clone(),
                synced_at: now,
                adapter_catalog: json!({ "host": host_name, "adapters": ["claude", "codex"] }),
                quota_items: vec![json!({ "toolId": "claude", "host": host_id })],
                usage_report: json!({ "host": host_name, "tokens": 9001 }),
                recent_history: vec![json!({ "id": format!("hist-{host_id}"), "title": host_name })],
                failures: vec![],
            }),
        },
        RpcRequest::LaunchCatalog => RpcResult::Ok {
            data: RpcResponse::LaunchCatalog(mobile_protocol::LaunchCatalogPayload {
                generated_at: now,
                projects: vec![],
                workspaces: vec![json!({ "id": "ws-1", "name": "Demo Workspace", "repositories": [] })],
                presets: vec![],
                adapters: vec![json!({
                    "id": "claude_code",
                    "name": "Claude Code",
                    "installed": true,
                    "acpSupported": true,
                    "yoloSupported": true,
                    "launchSupported": true
                })],
                remote_targets: vec![],
                home_directory: Some("/Users/dev".to_owned()),
                acp_config_catalog: vec![json!({
                    "toolId": "claude_code",
                    "protocol": "auto",
                    "selectors": [{
                        "selector": "model",
                        "configId": "model",
                        "options": [{ "value": "sonnet", "name": "Sonnet" }]
                    }],
                    "updatedAt": now
                })],
            }),
        },
        RpcRequest::ListDirectories { target_id, path } => RpcResult::Ok {
            data: RpcResponse::Directories {
                parent: path.unwrap_or_else(|| "/Users/dev".to_owned()),
                items: vec!["/Users/dev/app".to_owned(), "/Users/dev/cliora".to_owned()],
                truncated: false,
                is_git_repo: target_id.is_none(),
                drives: if target_id.is_none() {
                    vec!["C:\\".to_owned(), "D:\\".to_owned()]
                } else {
                    vec![]
                },
            },
        },
        RpcRequest::AcpSubagentHistory {
            session_id,
            child_session_id,
            offset,
            limit,
        } => RpcResult::Ok {
            data: RpcResponse::AcpSubagentHistory(json!({
                "sessionId": child_session_id,
                "parentSessionId": session_id,
                "items": [{ "kind": "message", "id": "sub-1", "role": "agent", "text": "done" }],
                "truncated": false,
                "totalItems": 1,
                "nextOffset": offset.unwrap_or(0) + limit.unwrap_or(1).min(1),
                "error": null
            })),
        },
        RpcRequest::AcpAttachmentUpload {
            upload_id,
            total_bytes,
            offset,
            data_base64,
            ..
        } => {
            use base64::Engine;
            let chunk = base64::engine::general_purpose::STANDARD
                .decode(data_base64)
                .expect("chunk is base64");
            let received_bytes = offset + chunk.len() as u64;
            RpcResult::Ok {
                data: RpcResponse::AcpAttachmentUpload(mobile_protocol::AttachmentUploadPayload {
                    upload_id,
                    received_bytes,
                    total_bytes,
                    complete: received_bytes == total_bytes,
                }),
            }
        }
        RpcRequest::PromptsList { query, limit } => {
            let q = query.unwrap_or_default().to_ascii_lowercase();
            let mut items = vec![mobile_protocol::RemotePromptSummary {
                id: "prompt-1".to_owned(),
                title: "Code Review".to_owned(),
                preview: "Review diff for regressions".to_owned(),
                tags: vec!["review".to_owned()],
                favorite: true,
                updated_at: now,
                has_secret_refs: false,
            }];
            if !q.is_empty() {
                items.retain(|p| p.title.to_ascii_lowercase().contains(&q));
            }
            if let Some(lim) = limit {
                items.truncate(lim);
            }
            let total = items.len();
            RpcResult::Ok {
                data: RpcResponse::PromptsList { items, total },
            }
        }
        RpcRequest::PromptsGet { id } => RpcResult::Ok {
            data: RpcResponse::PromptsGet(mobile_protocol::RemotePromptDocument {
                id,
                title: "Code Review".to_owned(),
                body: "Please review this diff carefully.".to_owned(),
                tags: vec!["review".to_owned()],
                updated_at: now,
                has_secret_refs: false,
            }),
        },
        RpcRequest::NotifyChannelsStatus => RpcResult::Ok {
            data: RpcResponse::NotifyChannelsStatus {
                always_external: true,
                channels: vec![mobile_protocol::RemoteNotifyChannelStatus {
                    id: "ch-1".to_owned(),
                    name: "Ntfy Alerts".to_owned(),
                    kind: mobile_protocol::NotifyChannelKind::Ntfy,
                    enabled: true,
                    redacted_target: "https://ntfy.sh/<redacted>".to_owned(),
                    last_sent_at: Some(now),
                    last_status: Some("ok".to_owned()),
                    last_error: None,
                }],
            },
        },
        RpcRequest::NotifyChannelTest { channel_id } => RpcResult::Ok {
            data: RpcResponse::NotifyChannelTest {
                ok: channel_id == "ch-1",
                status_code: Some(200),
                error: if channel_id == "ch-1" {
                    None
                } else {
                    Some("unknown channel".to_owned())
                },
            },
        },
        RpcRequest::WorktreeBasePreview {
            directory,
            base: _,
            task_text,
        } => RpcResult::Ok {
            data: RpcResponse::WorktreeBasePreview {
                preview: json!({
                    "kind": "default",
                    "reference": "origin/main",
                    "shortCommit": "abc1234",
                    "proposedBranch": task_text.unwrap_or_else(|| "cliora/task".to_owned()),
                    "candidates": ["origin/main", "main"],
                    "available": !directory.is_empty(),
                    "reason": null
                }),
            },
        },
        _ => RpcResult::Err {
            error: RpcErrorPayload::new(ErrorCode::NotFound, "mock rpc not implemented"),
        },
    }
}

struct MockDirectServer {
    addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl MockDirectServer {
    async fn start(host: Arc<MockHostState>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind direct");
        let addr = listener.local_addr().unwrap();
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() { break; }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let h = Arc::clone(&host);
                        let mut conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let ws_cfg = WebSocketConfig::default()
                                .max_message_size(Some(MAX_FRAME_BYTES))
                                .max_frame_size(Some(MAX_FRAME_BYTES));
                            let Ok(ws) = tokio_tungstenite::accept_async_with_config(stream, Some(ws_cfg)).await else { return };
                            let (mut sink, mut src) = ws.split();
                            let (in_tx, in_rx) = mpsc::channel(64);
                            let (out_tx, mut out_rx) = mpsc::channel(64);
                            let peer = tokio::spawn(run_mock_peer_session(h, TransportKind::Lan, in_rx, out_tx));
                            loop {
                                tokio::select! {
                                    _ = conn_shutdown.changed() => {
                                        if *conn_shutdown.borrow() { break; }
                                    }
                                    Some(bytes) = out_rx.recv() => {
                                        if sink.send(Message::Binary(bytes.into())).await.is_err() { break; }
                                    }
                                    msg = src.next() => {
                                        match msg {
                                            Some(Ok(Message::Binary(data))) => {
                                                if in_tx.send(data.to_vec()).await.is_err() { break; }
                                            }
                                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                            _ => {}
                                        }
                                    }
                                }
                            }
                            drop(in_tx);
                            let _ = peer.await;
                        });
                    }
                }
            }
        });

        Self {
            addr,
            shutdown_tx,
            task,
        }
    }

    fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        self.task.abort();
        let _ = self.task.await;
    }
}

struct MockRelayHostBridge {
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl MockRelayHostBridge {
    async fn start(
        relay_ws_url: &str,
        room_id: &str,
        room_token: &[u8],
        host: Arc<MockHostState>,
    ) -> Self {
        Self::start_with_epoch(relay_ws_url, room_id, room_token, host, 1).await
    }

    async fn start_with_epoch(
        relay_ws_url: &str,
        room_id: &str,
        room_token: &[u8],
        host: Arc<MockHostState>,
        session_epoch: u64,
    ) -> Self {
        let ws_cfg = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME_BYTES))
            .max_frame_size(Some(MAX_FRAME_BYTES));
        let (ws, _) = tokio_tungstenite::connect_async_with_config(relay_ws_url, Some(ws_cfg), true)
            .await
            .expect("host connect to relay");
        let (mut sink, mut src) = ws.split();

        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).unwrap();
        let reg = RelayRegister::build(
            room_token,
            room_id,
            RelayRole::Host,
            None,
            session_epoch,
            unix_now_secs(),
            B64_STD.encode(nonce),
        )
        .unwrap();
        sink.send(Message::Binary(RelayFrame::Register(reg).encode().unwrap().into()))
            .await
            .unwrap();

        let Some(Ok(Message::Binary(ack))) = src.next().await else {
            panic!("relay did not confirm host registration");
        };
        assert!(matches!(RelayFrame::decode(&ack).unwrap(), RelayFrame::Registered(_)));

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let task = tokio::spawn(async move {
            let mut clients: HashMap<String, mpsc::Sender<Vec<u8>>> = HashMap::new();
            let (out_tx, mut out_rx) = mpsc::channel::<RelayFrame>(128);
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    }
                    Some(frame) = out_rx.recv() => {
                        if sink.send(Message::Binary(frame.encode().unwrap().into())).await.is_err() {
                            break;
                        }
                    }
                    msg = src.next() => {
                        match msg {
                            Some(Ok(Message::Binary(data))) => {
                                match RelayFrame::decode(&data) {
                                    Ok(RelayFrame::Forward { conn_id, payload }) => {
                                        let tx = clients.entry(conn_id.clone()).or_insert_with(|| {
                                            spawn_relayed_mock_peer(Arc::clone(&host), conn_id.clone(), out_tx.clone())
                                        }).clone();
                                        let _ = tx.send(payload).await;
                                    }
                                    Ok(RelayFrame::ClientConnected { conn_id, .. }) => {
                                        clients.entry(conn_id.clone()).or_insert_with(|| {
                                            spawn_relayed_mock_peer(Arc::clone(&host), conn_id, out_tx.clone())
                                        });
                                    }
                                    Ok(RelayFrame::ClientDisconnected { conn_id, .. }) => {
                                        clients.remove(&conn_id);
                                    }
                                    Ok(RelayFrame::Ping { timestamp }) => {
                                        let _ = out_tx.try_send(RelayFrame::Pong { timestamp });
                                    }
                                    _ => {}
                                }
                            }
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        }
                    }
                }
            }
        });

        Self { shutdown_tx, task }
    }

    async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.task).await;
    }
}

fn spawn_relayed_mock_peer(
    host: Arc<MockHostState>,
    conn_id: String,
    relay_out_tx: mpsc::Sender<RelayFrame>,
) -> mpsc::Sender<Vec<u8>> {
    let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);
    tokio::spawn(async move {
        while let Some(payload) = out_rx.recv().await {
            if relay_out_tx
                .send(RelayFrame::Forward {
                    conn_id: conn_id.clone(),
                    payload,
                })
                .await
                .is_err()
            {
                break;
            }
        }
    });
    tokio::spawn(run_mock_peer_session(host, TransportKind::Relay, in_rx, out_tx));
    in_tx
}

async fn start_test_relay(room_id: &str, room_token: &[u8]) -> RelayHandle {
    let mut tokens = HashMap::new();
    tokens.insert(room_id.to_owned(), room_token.to_vec().into());
    let mut cfg = RelayConfig::new("127.0.0.1:0".parse().unwrap(), RelayAuth::RoomTokens(tokens));
    cfg.heartbeat_interval = Duration::from_secs(10);
    cfg.heartbeat_timeout = Duration::from_secs(30);
    RelayServer::bind(cfg).await.expect("bind test relay")
}

fn fast_config(auto_reconnect: bool) -> ConnectionConfig {
    ConnectionConfig {
        transport: TransportConfig {
            direct_connect_timeout: Duration::from_millis(400),
            relay_connect_timeout: Duration::from_secs(3),
            handshake_timeout: Duration::from_secs(3),
            relay_heartbeat_interval: Duration::from_secs(10),
        },
        rpc_timeout: Duration::from_secs(3),
        heartbeat_interval: Duration::from_secs(15),
        reconnect_initial_backoff: Duration::from_millis(120),
        reconnect_max_backoff: Duration::from_millis(500),
        auto_reconnect,
    }
}

async fn unused_local_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    port
}

#[tokio::test]
async fn pairing_reports_relay_as_tunnel_only_after_trying_other_routes() {
    let room_id = "room-tunnel-mismatch";
    let token = b"cliora-e2e-relay-secret-token-01";
    let relay = start_test_relay(room_id, token).await;
    let host = MockHostState::new("Studio", Some(room_id.to_owned()));
    let tunnel = EndpointCandidate::new(TransportKind::Tunnel, relay.ws_url());
    host.set_endpoints(vec![tunnel.clone()]);
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let manager = MobileConnectionManager::new(
        store,
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );
    let uri = host.issue_pairing_uri(Some(B64_STD.encode(token)));
    let err = manager.pair_with_uri(&uri, None).await.unwrap_err();
    let error = cliora_mobile_lib::commands::CommandError::from(err);
    assert_eq!(error.code, "relay_as_tunnel");
    assert!(!error.retryable);

    host.set_endpoints(vec![
        tunnel,
        EndpointCandidate::new(TransportKind::Relay, relay.ws_url()),
    ]);
    let bridge = MockRelayHostBridge::start(&relay.ws_url(), room_id, token, host.clone()).await;
    let uri = host.issue_pairing_uri(Some(B64_STD.encode(token)));
    let paired = manager.pair_with_uri(&uri, None).await.unwrap();
    assert_eq!(paired.transport, TransportKind::Relay);
    bridge.stop().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn encrypted_pairing_and_rpc_roundtrip_through_live_relay() {
    let room_id = "room-e2e-pair";
    let room_token = b"cliora-e2e-relay-secret-token-01";
    let room_token_b64 = B64_STD.encode(room_token);
    let relay = start_test_relay(room_id, room_token).await;

    let host = MockHostState::new("Studio Mac", Some(room_id.to_owned()));
    host.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Relay,
        relay.ws_url(),
    )]);
    let host_bridge = MockRelayHostBridge::start(&relay.ws_url(), room_id, room_token, host.clone()).await;

    let uri = host.issue_pairing_uri(Some(room_token_b64));
    let preview = inspect_pairing_uri(&uri, unix_now_secs()).expect("preview ticket");
    assert_eq!(preview.host_name, "Studio Mac");
    assert!(preview.has_relay_token);
    // Preview JSON must never leak raw pairing secrets or relay tokens.
    let preview_json = serde_json::to_string(&preview).unwrap();
    assert!(!preview_json.contains("cliora-e2e-relay-secret-token"));

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let notifier = Arc::new(RecordingNotificationDispatcher::new());
    let manager = MobileConnectionManager::new(store, notifier.clone(), fast_config(false));

    // Pair through the live `cliora-mobile-relay`.
    let pair_outcome = manager
        .pair_with_uri(&uri, Some("iPhone 16 Pro"))
        .await
        .expect("pair through relay");
    assert_eq!(pair_outcome.transport, TransportKind::Relay);
    assert_eq!(pair_outcome.host.host_name, "Studio Mac");
    assert_eq!(pair_outcome.host.permission, DevicePermission::Control);

    // Replaying the exact same single-use pairing URI MUST be rejected.
    let replay_err = manager
        .pair_with_uri(&uri, None)
        .await
        .expect_err("replayed ticket must fail");
    assert!(matches!(
        replay_err,
        ClientError::Transport(TransportError::PairingRejected(ref err))
            if err.code == ErrorCode::PairingReplayed
    ));

    // Connect over E2EE through `cliora-mobile-relay`.
    let status = manager.connect_host(None).await.expect("connect via relay");
    assert_eq!(status.state, ConnectionState::Connected);
    assert_eq!(status.active_transport, Some(TransportKind::Relay));
    assert!(status.session_binding_id.is_some());

    // Execute encrypted RPCs through relay.
    let host_status = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("host_status rpc");
    match host_status {
        RpcResponse::HostStatus(payload) => {
            assert_eq!(payload.host_name, "Studio Mac");
            assert_eq!(payload.transport, TransportKind::Relay);
            assert_eq!(payload.features, ["attachment_upload"]);
        }
        other => panic!("unexpected response: {other:?}"),
    }

    // Push a read-only Prompt Secrets notice and Attention item from host and verify local notification hook.
    host.push_event(RemoteEvent::SecretPendingReadonly(SecretApprovalReadonlyNotice {
        aliases: vec!["ANTHROPIC_API_KEY".to_owned()],
        source: "mcp".to_owned(),
        expires_at: unix_now_secs() + 120,
        session_id: Some("acp-1".to_owned()),
    }));
    host.push_event(RemoteEvent::AttentionUpdated {
        items: vec![AttentionItem {
            item_id: "attn-42".to_owned(),
            kind: AttentionKind::Approval,
            session_id: Some("acp-1".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Run cargo test".to_owned(),
            project_name: Some("cliora".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "raw secret=SHOULD_NOT_APPEAR".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: unix_now_secs(),
            secret_aliases: vec![],
        }],
        secret_notices: vec![],
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if notifier.snapshot().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("received both local notifications");

    let notes = notifier.take_all();
    assert!(notes.iter().any(|n| n.kind == "secret_desktop_only"
        && n.session_kind.as_deref() == Some("secret_prompt")
        && n.body.contains("ANTHROPIC_API_KEY")));
    assert!(notes.iter().any(|n| n.kind == "approval"
        && n.session_kind.as_deref() == Some("acp")
        && !n.body.contains("SHOULD_NOT_APPEAR")));

    manager.disconnect().await;
    host_bridge.stop().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn route_failover_lan_tailscale_tunnel_to_relay_and_lan_preference() {
    let room_id = "room-failover";
    let room_token = b"failover-room-secret-token";
    let relay = start_test_relay(room_id, room_token).await;

    let host = MockHostState::new("Workstation", Some(room_id.to_owned()));
    let host_bridge = MockRelayHostBridge::start(&relay.ws_url(), room_id, room_token, host.clone()).await;

    // Explicitly reject each direct handshake. Windows can retry a closed TCP port
    // until after the relay wins, when unfinished probes are correctly cancelled.
    let reject = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rejected_url = format!("ws://{}/ws", reject.local_addr().unwrap());
    let reject_direct = tokio::spawn(async move {
        for _ in 0..3 {
            let (socket, _) = reject.accept().await.unwrap();
            drop(socket);
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let device_pub = store.device_identity().unwrap().public_identity();
    host.authorize_device(device_pub, DevicePermission::Control);

    // Intentionally provide endpoints in reverse order to verify strict LAN -> Tailscale -> Tunnel -> Relay ordering.
    let host_pub = host.identity.public_identity();
    let profile = StoredHostProfile {
        host_id: host_pub.host_id(),
        host_name: "Workstation".to_owned(),
        host_pubkey_b64: host_pub.to_b64(),
        host_fingerprint: host_pub.fingerprint(),
        permission: DevicePermission::Control,
        allow_persistent_rules: false,
        endpoints: vec![
            EndpointCandidate::new(TransportKind::Relay, relay.ws_url()),
            EndpointCandidate::new(TransportKind::Tunnel, rejected_url.clone()),
            EndpointCandidate::new(TransportKind::Tailscale, rejected_url.clone()),
            EndpointCandidate::new(TransportKind::Lan, rejected_url),
        ],
        relay_room_id: Some(room_id.to_owned()),
        relay_room_token_b64: Some(B64_STD.encode(room_token)),
        paired_at: unix_now_secs(),
        last_connected_at: None,
        last_transport: None,
        enabled: true,
    };
    store.upsert_host(profile, true).unwrap();

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );

    let status = manager.connect_host(None).await.expect("failover to relay");
    assert_eq!(status.state, ConnectionState::Connected);
    assert_eq!(status.active_transport, Some(TransportKind::Relay));
    let tried_kinds: Vec<TransportKind> = status.route_attempts.iter().map(|a| a.kind).collect();
    assert_eq!(
        tried_kinds,
        vec![
            TransportKind::Lan,
            TransportKind::Tailscale,
            TransportKind::Tunnel,
            TransportKind::Relay,
        ]
    );
    assert_eq!(status.route_attempts[0].outcome, "failed");
    assert_eq!(status.route_attempts[1].outcome, "failed");
    assert_eq!(status.route_attempts[2].outcome, "failed");
    assert_eq!(status.route_attempts[3].outcome, "connected");
    reject_direct.await.unwrap();
    manager.disconnect().await;

    // Now start a live direct LAN listener alongside Relay and verify LAN is chosen first.
    let direct = MockDirectServer::start(host.clone()).await;
    store
        .update_host_endpoints(
            &host.host_id(),
            vec![
                EndpointCandidate::new(TransportKind::Relay, relay.ws_url()),
                EndpointCandidate::new(TransportKind::Lan, direct.ws_url()),
            ],
        )
        .unwrap();

    let lan_status = manager.connect_host(None).await.expect("prefer direct LAN");
    assert_eq!(lan_status.state, ConnectionState::Connected);
    assert_eq!(lan_status.active_transport, Some(TransportKind::Lan));
    assert_eq!(lan_status.route_attempts.len(), 1);
    assert_eq!(lan_status.route_attempts[0].kind, TransportKind::Lan);

    manager.disconnect().await;
    direct.stop().await;
    host_bridge.stop().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn distinguishes_host_offline_reconnecting_and_session_ended_states() {
    let room_id = "room-three-state";
    let room_token = b"three-state-secret-token";
    let relay = start_test_relay(room_id, room_token).await;

    let host = MockHostState::new("Office Desktop", Some(room_id.to_owned()));
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let notifier = Arc::new(RecordingNotificationDispatcher::new());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );

    let host_pub = host.identity.public_identity();
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Office Desktop".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(TransportKind::Relay, relay.ws_url())],
                relay_room_id: Some(room_id.to_owned()),
                relay_room_token_b64: Some(B64_STD.encode(room_token)),
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        notifier.clone(),
        fast_config(false),
    );
    let mut events = manager.subscribe_events();

    // 1. Relay is up but host is NOT connected -> explicit `HostOffline` (NOT `Reconnecting`).
    let offline_err = manager.connect_host(None).await.expect_err("host offline");
    assert!(matches!(
        offline_err,
        ClientError::Transport(TransportError::HostOffline { .. })
    ));
    assert_eq!(manager.status().state, ConnectionState::HostOffline);

    // 2. Host joins relay -> mobile connects (`Connected`), then PTY exits (`SessionEnded` for that session only).
    let host_bridge = MockRelayHostBridge::start(&relay.ws_url(), room_id, room_token, host.clone()).await;
    let connected = manager.connect_host(None).await.expect("connected via relay");
    assert_eq!(connected.state, ConnectionState::Connected);

    host.push_event(RemoteEvent::PtyExit {
        session_id: "pty-ended".to_owned(),
        exit_code: Some(137),
        state_revision: Some(2),
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(CompanionEvent::SessionEnded { info, .. }) = events.recv().await {
                if info.session_id == "pty-ended" {
                    assert_eq!(info.exit_code, Some(137));
                    break;
                }
            }
        }
    })
    .await
    .expect("received SessionEnded event");

    assert_eq!(
        manager.session_connection_state("pty-ended", None).unwrap(),
        ConnectionState::SessionEnded
    );
    assert_eq!(
        manager.session_connection_state("pty-running", None).unwrap(),
        ConnectionState::Connected
    );
    assert!(notifier
        .take_all()
        .iter()
        .any(|n| n.kind == "failure" && n.session_id.as_deref() == Some("pty-ended")));

    // 3. Host disconnects from relay mid-session -> relay pushes `HostOffline` -> explicit `HostOffline`.
    host_bridge.stop().await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status().state == ConnectionState::HostOffline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("transitioned to HostOffline when relay host disconnected");

    // 4. Direct socket abrupt drop without `HostShuttingDown` -> explicit `Reconnecting`.
    let direct = MockDirectServer::start(host.clone()).await;
    store
        .update_host_endpoints(
            &host.host_id(),
            vec![EndpointCandidate::new(TransportKind::Lan, direct.ws_url())],
        )
        .unwrap();
    let lan_connected = manager.connect_host(None).await.expect("connect direct LAN");
    assert_eq!(lan_connected.state, ConnectionState::Connected);

    direct.stop().await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status().state == ConnectionState::Reconnecting {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("transitioned to Reconnecting on abrupt direct transport drop");

    manager.disconnect().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn tracks_acp_seq_and_pty_replay_offsets_across_reconnect() {
    let host = MockHostState::new("Dev Box", None);
    let direct = MockDirectServer::start(host.clone()).await;

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );
    let host_pub = host.identity.public_identity();
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Dev Box".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(TransportKind::Lan, direct.ws_url())],
                relay_room_id: None,
                relay_room_token_b64: None,
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );
    let mut events = manager.subscribe_events();

    manager.connect_host(None).await.expect("initial connect");
    let _ = host.take_subscribe_log();

    // Stream live flattened desktop ACP events (seq 1..=3) and PTY output (offset 0 + 5 bytes = 5).
    for seq in 1..=3u64 {
        host.push_event(RemoteEvent::AcpEvent {
            session_id: "acp-1".to_owned(),
            seq,
            payload: json!({
                "sessionId": "acp-1",
                "seq": seq,
                "kind": "status",
                "status": { "state": "running" }
            }),
        });
    }
    host.push_event(RemoteEvent::PtyOutput {
        session_id: "pty-1".to_owned(),
        offset: 0,
        data_base64: B64_STD.encode(b"hello"),
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let cursors = manager.sync_cursors(None).unwrap();
            if cursors.acp_cursors.get("acp-1") == Some(&3)
                && cursors.pty_offsets.get("pty-1") == Some(&5)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("live ACP seq and PTY offset recorded");

    // Reconnect and verify Subscribe carries exact cursors and catches up to latest (5 and 12).
    manager.disconnect().await;
    manager.connect_host(None).await.expect("reconnect");

    let subs = host.take_subscribe_log();
    assert!(!subs.is_empty());
    let (sent_acp, sent_pty) = &subs[0];
    assert_eq!(sent_acp.get("acp-1"), Some(&3));
    assert_eq!(sent_pty.get("pty-1"), Some(&5));

    // Verify catch-up responses advanced local cursors to 5 and 12.
    let updated = manager.sync_cursors(None).unwrap();
    assert_eq!(updated.acp_cursors.get("acp-1"), Some(&5));
    assert_eq!(updated.pty_offsets.get("pty-1"), Some(&12));

    // Also ensure Subscribed event was broadcast with catch-up payloads.
    let mut saw_subscribed = false;
    while let Ok(ev) = events.try_recv() {
        if let CompanionEvent::Subscribed { result, .. } = ev {
            if !result.acp_catchups.is_empty() && !result.pty_replays.is_empty() {
                saw_subscribed = true;
            }
        }
    }
    assert!(saw_subscribed);

    manager.disconnect().await;
    direct.stop().await;
}

#[tokio::test]
async fn isolates_multi_host_data_and_serves_offline_overview_cache_with_timestamps() {
    let host_a = MockHostState::new("Alpha Mac", None);
    let host_b = MockHostState::new("Beta Linux", None);
    let srv_a = MockDirectServer::start(host_a.clone()).await;
    let srv_b = MockDirectServer::start(host_b.clone()).await;

    host_a.set_endpoints(vec![EndpointCandidate::new(TransportKind::Lan, srv_a.ws_url())]);
    host_b.set_endpoints(vec![EndpointCandidate::new(TransportKind::Lan, srv_b.ws_url())]);

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );

    // Pair Host Alpha and Host Beta through real pairing tickets.
    let uri_a = host_a.issue_pairing_uri(None);
    let uri_b = host_b.issue_pairing_uri(None);
    let paired_a = manager.pair_with_uri(&uri_a, None).await.expect("pair A");
    let paired_b = manager.pair_with_uri(&uri_b, None).await.expect("pair B");
    let id_a = paired_a.host.host_id.clone();
    let id_b = paired_b.host.host_id.clone();
    assert_ne!(id_a, id_b);

    // Connect to Alpha -> fetch live overview (cached automatically) + track Alpha cursor.
    manager.select_host(&id_a, true).await.expect("select A");
    let live_a = manager
        .get_overview_with_cache(Some(&id_a), false)
        .await
        .expect("live overview A");
    assert!(!live_a.from_cache);
    assert_eq!(live_a.host_name, "Alpha Mac");
    assert!(live_a.cached_at > 0);
    host_a.push_event(RemoteEvent::AcpEvent {
        session_id: "shared-id".to_owned(),
        seq: 11,
        payload: json!({ "seq": 11 }),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.sync_cursors(Some(&id_a)).unwrap().acp_cursors.get("shared-id") == Some(&11) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Alpha cursor recorded");

    // Switch to Beta -> fetch live overview + track distinct Beta cursor for same session_id.
    manager.select_host(&id_b, true).await.expect("select B");
    let live_b = manager
        .get_overview_with_cache(Some(&id_b), false)
        .await
        .expect("live overview B");
    assert!(!live_b.from_cache);
    assert_eq!(live_b.host_name, "Beta Linux");
    host_b.push_event(RemoteEvent::AcpEvent {
        session_id: "shared-id".to_owned(),
        seq: 77,
        payload: json!({ "seq": 77 }),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.sync_cursors(Some(&id_b)).unwrap().acp_cursors.get("shared-id") == Some(&77) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Beta cursor recorded");

    // Take both hosts offline.
    manager.disconnect().await;
    srv_a.stop().await;
    srv_b.stop().await;

    // Both hosts must serve their own isolated cached overviews with timestamps while offline.
    let cached_a = manager
        .get_overview_with_cache(Some(&id_a), false)
        .await
        .expect("offline cache A");
    let cached_b = manager
        .get_overview_with_cache(Some(&id_b), false)
        .await
        .expect("offline cache B");

    assert!(cached_a.from_cache);
    assert_eq!(cached_a.host_id, id_a);
    assert_eq!(cached_a.snapshot.host_name, "Alpha Mac");
    assert!(cached_a.cached_at > 0);

    assert!(cached_b.from_cache);
    assert_eq!(cached_b.host_id, id_b);
    assert_eq!(cached_b.snapshot.host_name, "Beta Linux");
    assert!(cached_b.cached_at > 0);

    // Cursors remain strictly isolated per host.
    assert_eq!(
        manager.sync_cursors(Some(&id_a)).unwrap().acp_cursors.get("shared-id"),
        Some(&11)
    );
    assert_eq!(
        manager.sync_cursors(Some(&id_b)).unwrap().acp_cursors.get("shared-id"),
        Some(&77)
    );

    // Removing Host Alpha purges Alpha's cache/cursors while keeping Host Beta intact.
    let remaining = manager.remove_host(&id_a).await.expect("remove A");
    assert_eq!(remaining.hosts.len(), 1);
    assert_eq!(remaining.active_host_id.as_deref(), Some(id_b.as_str()));
    assert!(manager.get_cached_overview(Some(&id_a)).unwrap().is_none());
    assert!(manager.get_cached_overview(Some(&id_b)).unwrap().is_some());
}

#[tokio::test]
async fn auto_reconnects_from_host_offline_and_persists_live_policy_changes() {
    let room_id = "room-auto-reconnect";
    let room_token = b"auto-reconnect-secret-token";
    let relay = start_test_relay(room_id, room_token).await;

    let host = MockHostState::new("AutoReconnect Mac", Some(room_id.to_owned()));
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );

    let host_pub = host.identity.public_identity();
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "AutoReconnect Mac".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(TransportKind::Relay, relay.ws_url())],
                relay_room_id: Some(room_id.to_owned()),
                relay_room_token_b64: Some(B64_STD.encode(room_token)),
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(true),
    );

    // Initial connect sees explicit `HostOffline` and starts background retry loop.
    let err = manager.connect_host(None).await.expect_err("initially offline");
    assert!(matches!(
        err,
        ClientError::Transport(TransportError::HostOffline { .. })
    ));
    assert_eq!(manager.status().state, ConnectionState::HostOffline);

    // Now bring the desktop host online on the relay; mobile should auto-recover to `Connected`.
    let host_bridge = MockRelayHostBridge::start(&relay.ws_url(), room_id, room_token, host.clone()).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if manager.status().state == ConnectionState::Connected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("auto-reconnected once desktop host joined relay");

    // Verify encrypted RPC roundtrip succeeds on the auto-reconnected session (also guarantees
    // the host has processed ClientFinish and entered its event loop before pushing events).
    let status_resp = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("rpc works immediately after auto-reconnect");
    assert!(matches!(status_resp, RpcResponse::HostStatus(_)));

    // Live policy downgrade from desktop updates both in-memory status and persisted store.
    host.push_event(RemoteEvent::DevicePolicyChanged {
        permission: DevicePermission::Readonly,
        allow_persistent_rules: false,
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status().permission == Some(DevicePermission::Readonly) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("live policy change applied");
    let persisted = store.get_host(&host.host_id()).unwrap().unwrap();
    assert_eq!(persisted.permission, DevicePermission::Readonly);

    // Explicit `HostShuttingDown { reason: "device_revoked" }` transitions to `HostOffline`.
    host.push_event(RemoteEvent::HostShuttingDown {
        reason: "device_revoked".to_owned(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status().state == ConnectionState::HostOffline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("revocation shutdown transitioned to HostOffline");

    manager.disconnect().await;
    host_bridge.stop().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn direct_lan_service_disabled_stays_host_offline_under_auto_reconnect() {
    let host = MockHostState::new("Direct LAN Desktop", None);
    let direct = MockDirectServer::start(host.clone()).await;

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );
    let host_pub = host.identity.public_identity();
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Direct LAN Desktop".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(TransportKind::Lan, direct.ws_url())],
                relay_room_id: None,
                relay_room_token_b64: None,
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    // Use default-like `auto_reconnect: true` with fast retry backoff (80ms) to verify
    // multiple reconnect ticks NEVER clobber confirmed `HostOffline` back to `Reconnecting`.
    let mut cfg = fast_config(true);
    cfg.reconnect_initial_backoff = Duration::from_millis(80);
    cfg.reconnect_max_backoff = Duration::from_millis(120);

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        cfg,
    );
    let mut events = manager.subscribe_events();

    let status = manager.connect_host(None).await.expect("connect direct LAN");
    assert_eq!(status.state, ConnectionState::Connected);
    let _ = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("rpc ready");

    // Simulate desktop disabling remote control: pushes `HostShuttingDown("service_disabled")`
    // and stops its TCP listener (so retries get connection refused -> TransportError::Unreachable).
    host.push_event(RemoteEvent::HostShuttingDown {
        reason: "service_disabled".to_owned(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status().state == ConnectionState::HostOffline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("received HostShuttingDown -> HostOffline");
    direct.stop().await;

    // Wait through at least 3 background retry attempts and verify state remains strictly `HostOffline`.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let st = manager.status();
            assert_eq!(
                st.state,
                ConnectionState::HostOffline,
                "confirmed HostOffline must NOT flip back to Reconnecting on retry tick"
            );
            assert_eq!(st.reason.as_deref(), Some("service_disabled"));
            if st.attempt_count >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("completed >= 3 retry attempts while preserving HostOffline");

    // Confirm no `ConnectionStatusChanged(Reconnecting)` event was emitted after `HostOffline`.
    let mut saw_offline = false;
    while let Ok(ev) = events.try_recv() {
        if let CompanionEvent::ConnectionStatusChanged(st) = ev {
            if st.state == ConnectionState::HostOffline {
                saw_offline = true;
            } else if saw_offline {
                assert_ne!(
                    st.state,
                    ConnectionState::Reconnecting,
                    "must not emit Reconnecting after confirmed HostOffline"
                );
            }
        }
    }
    assert!(saw_offline);

    manager.disconnect().await;
}

#[tokio::test]
async fn detects_flattened_acp_ended_events_and_disconnects_old_host_when_pairing_new_host() {
    let host_a = MockHostState::new("Host Alpha", None);
    let host_b = MockHostState::new("Host Beta", None);
    let srv_a = MockDirectServer::start(host_a.clone()).await;
    let srv_b = MockDirectServer::start(host_b.clone()).await;

    host_a.set_endpoints(vec![EndpointCandidate::new(TransportKind::Lan, srv_a.ws_url())]);
    host_b.set_endpoints(vec![EndpointCandidate::new(TransportKind::Lan, srv_b.ws_url())]);

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(true),
    );
    let mut events = manager.subscribe_events();

    // Pair and connect to Host Alpha.
    let uri_a = host_a.issue_pairing_uri(None);
    let paired_a = manager.pair_with_uri(&uri_a, None).await.expect("pair A");
    manager
        .connect_host(Some(&paired_a.host.host_id))
        .await
        .expect("connect A");

    // WorkbenchSnapshot seeds already-ended ACP (`acp-ended-wb`) and PTY (`pty-ended-wb`) sessions.
    let _ = manager
        .send_rpc(RpcRequest::WorkbenchSnapshot)
        .await
        .expect("workbench snapshot");
    assert_eq!(
        manager.session_connection_state("acp-ended-wb", None).unwrap(),
        ConnectionState::SessionEnded
    );
    assert_eq!(
        manager.session_connection_state("pty-ended-wb", None).unwrap(),
        ConnectionState::SessionEnded
    );
    assert_eq!(
        manager.session_connection_state("acp-1", None).unwrap(),
        ConnectionState::Connected
    );

    // RpcResponse::AcpSnapshot records ended state (`closed`).
    let _ = manager
        .send_rpc(RpcRequest::AcpGetSnapshot {
            session_id: "acp-snap-closed".to_owned(),
            tail_limit: None,
            before_seq: None,
        })
        .await
        .expect("acp snapshot");
    assert_eq!(
        manager
            .session_connection_state("acp-snap-closed", None)
            .unwrap(),
        ConnectionState::SessionEnded
    );

    // Real flattened desktop `AcpEvent` with `kind: "status", status: { state: "closed" }`
    // transitions live session `acp-1` to `SessionEnded` and emits `CompanionEvent::SessionEnded`.
    host_a.push_event(RemoteEvent::AcpEvent {
        session_id: "acp-1".to_owned(),
        seq: 10,
        payload: json!({
            "sessionId": "acp-1",
            "seq": 10,
            "kind": "status",
            "status": {
                "state": "closed",
                "endReason": "user_closed"
            }
        }),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(CompanionEvent::SessionEnded { info, .. }) = events.recv().await {
                if info.session_id == "acp-1" {
                    assert_eq!(info.reason, "acp_user_closed");
                    break;
                }
            }
        }
    })
    .await
    .expect("flattened ACP status event emitted SessionEnded");
    assert_eq!(
        manager.session_connection_state("acp-1", None).unwrap(),
        ConnectionState::SessionEnded
    );

    // Pairing Host Beta while actively connected to Host Alpha MUST disconnect Host Alpha first!
    let uri_b = host_b.issue_pairing_uri(None);
    let paired_b = manager.pair_with_uri(&uri_b, None).await.expect("pair B");
    assert_eq!(
        manager.status().host_id.as_deref(),
        Some(paired_b.host.host_id.as_str())
    );
    assert_eq!(manager.status().state, ConnectionState::HostOffline);

    // Subsequent RPCs must NOT route to old Host Alpha.
    let err = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect_err("must not route RPC to old host after pairing new host");
    assert!(matches!(err, ClientError::NotConnected(_)));

    // Locally expired pairing ticket maps to `TransportError::PairingExpired` -> `CommandError(pairing_expired)`.
    let expired_ticket = PairingTicket::issue(
        &host_b.identity,
        "Host Beta",
        vec![EndpointCandidate::new(TransportKind::Lan, srv_b.ws_url())],
        None,
        None,
        1_000_000,
        60,
    )
    .unwrap();
    let expired_uri = expired_ticket.encode_uri().unwrap();
    let expired_err = manager
        .pair_with_uri(&expired_uri, None)
        .await
        .expect_err("expired ticket must fail");
    assert!(matches!(
        expired_err,
        ClientError::Transport(TransportError::PairingExpired(_))
    ));
    let cmd_err = cliora_mobile_lib::commands::CommandError::from(expired_err);
    assert_eq!(cmd_err.code, "pairing_expired");

    manager.disconnect().await;
    srv_a.stop().await;
    srv_b.stop().await;
}

#[tokio::test]
async fn connect_host_does_not_deadlock_when_peer_closes_or_shuts_down_immediately_after_client_finish() {
    #[derive(Clone, Copy)]
    enum ImmediateAction {
        ShutdownAndClose,
        AbruptDrop,
    }

    async fn spawn_immediate_exit_server(
        host_identity: IdentityKeyPair,
        device_pub: PublicIdentity,
        action: ImmediateAction,
    ) -> (String, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let ws_cfg = WebSocketConfig::default()
                .max_message_size(Some(MAX_FRAME_BYTES))
                .max_frame_size(Some(MAX_FRAME_BYTES));
            let Ok(mut ws) = tokio_tungstenite::accept_async_with_config(stream, Some(ws_cfg)).await
            else {
                return;
            };
            let Some(Ok(Message::Binary(hello_raw))) = ws.next().await else {
                return;
            };
            let Ok(HandshakeMessage::ClientHello(hello)) =
                serde_json::from_slice::<HandshakeMessage>(&hello_raw)
            else {
                return;
            };
            let Ok((server_hs, server_hello)) = ServerHandshake::respond(
                &host_identity,
                &hello,
                device_pub,
                DevicePermission::Control,
                false,
            ) else {
                return;
            };
            let sh_bytes = serde_json::to_vec(&HandshakeMessage::ServerHello(server_hello)).unwrap();
            if ws.send(Message::Binary(sh_bytes.into())).await.is_err() {
                return;
            }
            let Some(Ok(Message::Binary(finish_raw))) = ws.next().await else {
                return;
            };
            let Ok(HandshakeMessage::ClientFinish(finish)) =
                serde_json::from_slice::<HandshakeMessage>(&finish_raw)
            else {
                return;
            };
            let Ok((mut cipher, _)) = server_hs.verify_client_finish(&finish) else {
                return;
            };
            match action {
                ImmediateAction::ShutdownAndClose => {
                    let frame = cipher
                        .encrypt_json(&WireMessage::Event {
                            seq: 1,
                            event: RemoteEvent::HostShuttingDown {
                                reason: "service_disabled".to_owned(),
                            },
                        })
                        .unwrap();
                    let _ = ws.send(Message::Binary(frame.into())).await;
                    let _ = ws.close(None).await;
                }
                ImmediateAction::AbruptDrop => {
                    drop(ws);
                }
            }
        });
        (format!("ws://{addr}/ws"), task)
    }

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let device_pub = store.device_identity().unwrap().public_identity();
    let host_identity = IdentityKeyPair::generate().unwrap();
    let host_pub = host_identity.public_identity();

    // Configure a long 10-second `rpc_timeout` so any `connect_gate` self-deadlock would
    // fail the 1.5-second completion bound immediately.
    let mut cfg = fast_config(false);
    cfg.rpc_timeout = Duration::from_secs(10);

    // Case A: Server sends `HostShuttingDown` and closes right after `ClientFinish`.
    let (url_a, srv_a) = spawn_immediate_exit_server(
        host_identity.clone(),
        device_pub.clone(),
        ImmediateAction::ShutdownAndClose,
    )
    .await;
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Immediate Exit Host".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(TransportKind::Lan, url_a)],
                relay_room_id: None,
                relay_room_token_b64: None,
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        cfg.clone(),
    );

    let start = std::time::Instant::now();
    let _status = tokio::time::timeout(Duration::from_millis(1500), manager.connect_host(None))
        .await
        .expect("connect_host must not stall on connect_gate")
        .expect("connect_host returns updated status");
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "connect_host took {:?} (expected well below 10s rpc_timeout)",
        start.elapsed()
    );
    let deadline_res = tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if manager.status().state == ConnectionState::HostOffline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await;
    assert!(
        deadline_res.is_ok(),
        "expected HostOffline, got {:?}",
        manager.status()
    );
    let _ = srv_a.await;

    // Case B: Server abruptly drops connection right after `ClientFinish`.
    let (url_b, srv_b) = spawn_immediate_exit_server(
        host_identity,
        device_pub,
        ImmediateAction::AbruptDrop,
    )
    .await;
    store
        .update_host_endpoints(
            &host_pub.host_id(),
            vec![EndpointCandidate::new(TransportKind::Lan, url_b)],
        )
        .unwrap();

    let start = std::time::Instant::now();
    let _status = tokio::time::timeout(Duration::from_millis(1500), manager.connect_host(None))
        .await
        .expect("connect_host must not stall on abrupt drop after ClientFinish")
        .expect("connect_host returns updated status");
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "connect_host took {:?} (expected well below 10s rpc_timeout)",
        start.elapsed()
    );
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if manager.status().state == ConnectionState::Reconnecting {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("transitioned promptly to Reconnecting");
    let _ = srv_b.await;

    manager.disconnect().await;
}

#[tokio::test]
async fn e2e_launcher_catalog_directories_and_worktree_preview_roundtrip() {
    let host = MockHostState::new("LauncherDesktop", None);
    let direct = MockDirectServer::start(Arc::clone(&host)).await;
    host.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Lan,
        direct.ws_url(),
    )]);

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );

    let uri = host.issue_pairing_uri(None);
    let paired = manager
        .pair_with_uri(&uri, Some("LauncherPhone"))
        .await
        .expect("pair host");
    assert_eq!(paired.transport, TransportKind::Lan);
    manager
        .connect_host(Some(&paired.host.host_id))
        .await
        .expect("connect host");

    // 1. LaunchCatalog returns enriched home_directory, workspaces, adapters, and acp_config_catalog.
    let catalog = manager
        .send_rpc(RpcRequest::LaunchCatalog)
        .await
        .expect("launch_catalog over E2EE");
    match catalog {
        RpcResponse::LaunchCatalog(payload) => {
            assert_eq!(payload.home_directory.as_deref(), Some("/Users/dev"));
            assert_eq!(payload.acp_config_catalog.len(), 1);
            assert_eq!(payload.adapters[0]["acpSupported"], true);
            assert_eq!(payload.workspaces[0]["name"], "Demo Workspace");
        }
        other => panic!("expected LaunchCatalog, got {other:?}"),
    }

    // 2. ListDirectories roundtrips cleanly over E2EE.
    let dirs = manager
        .send_rpc(RpcRequest::ListDirectories {
            target_id: None,
            path: Some("/Users/dev".to_owned()),
        })
        .await
        .expect("list_directories over E2EE");
    match dirs {
        RpcResponse::Directories {
            parent,
            items,
            truncated,
            is_git_repo,
            drives,
        } => {
            assert_eq!(parent, "/Users/dev");
            assert_eq!(items.len(), 2);
            assert!(!truncated);
            assert!(is_git_repo);
            assert_eq!(drives, vec!["C:\\".to_owned(), "D:\\".to_owned()]);
        }
        other => panic!("expected Directories, got {other:?}"),
    }

    // 3. WorktreeBasePreview roundtrips cleanly over E2EE.
    let preview = manager
        .send_rpc(RpcRequest::WorktreeBasePreview {
            directory: "/Users/dev/cliora".to_owned(),
            base: Some(json!({ "kind": "default" })),
            task_text: Some("feat-preview".to_owned()),
        })
        .await
        .expect("worktree_base_preview over E2EE");
    match preview {
        RpcResponse::WorktreeBasePreview { preview } => {
            assert_eq!(preview["available"], true);
            assert_eq!(preview["proposedBranch"], "feat-preview");
        }
        other => panic!("expected WorktreeBasePreview, got {other:?}"),
    }

    // 4. New T2 RPCs (AcpSubagentHistory, PromptsList/Get, NotifyChannelsStatus/Test) roundtrip.
    let sub_hist = manager
        .send_rpc(RpcRequest::AcpSubagentHistory {
            session_id: "acp-parent".to_owned(),
            child_session_id: "child-42".to_owned(),
            offset: Some(0),
            limit: Some(25),
        })
        .await
        .expect("acp_subagent_history over E2EE");
    match sub_hist {
        RpcResponse::AcpSubagentHistory(val) => {
            assert_eq!(val["sessionId"], "child-42");
            assert_eq!(val["totalItems"], 1);
        }
        other => panic!("expected AcpSubagentHistory, got {other:?}"),
    }

    // A file chunk of the largest size, requested by the page as JSON like every other RPC.
    let request: RpcRequest = serde_json::from_value(json!({
        "method": "acp_attachment_upload",
        "params": {
            "upload_id": "upload-01", "name": "日志 1.log", "mime_type": "text/plain",
            "total_bytes": mobile_protocol::ATTACHMENT_CHUNK_BYTES, "offset": 0,
            "data_base64": "AAAA".repeat(mobile_protocol::ATTACHMENT_CHUNK_BYTES / 3) + "AA==",
        }
    }))
    .expect("the page's request is understood");
    let progress = manager
        .send_rpc(request)
        .await
        .expect("acp_attachment_upload over E2EE");
    assert_eq!(
        serde_json::to_value(&progress).unwrap(),
        json!({ "kind": "acp_attachment_upload", "payload": {
            "upload_id": "upload-01", "received_bytes": 262144, "total_bytes": 262144, "complete": true
        }})
    );

    let prompts = manager
        .send_rpc(RpcRequest::PromptsList {
            query: Some("review".to_owned()),
            limit: Some(10),
        })
        .await
        .expect("prompts_list over E2EE");
    match prompts {
        RpcResponse::PromptsList { items, total } => {
            assert_eq!(total, 1);
            assert_eq!(items[0].id, "prompt-1");
            assert!(!items[0].has_secret_refs);
        }
        other => panic!("expected PromptsList, got {other:?}"),
    }

    let prompt_doc = manager
        .send_rpc(RpcRequest::PromptsGet {
            id: "prompt-1".to_owned(),
        })
        .await
        .expect("prompts_get over E2EE");
    match prompt_doc {
        RpcResponse::PromptsGet(doc) => {
            assert_eq!(doc.id, "prompt-1");
            assert!(doc.body.contains("review"));
        }
        other => panic!("expected PromptsGet, got {other:?}"),
    }

    let notify_status = manager
        .send_rpc(RpcRequest::NotifyChannelsStatus)
        .await
        .expect("notify_channels_status over E2EE");
    match notify_status {
        RpcResponse::NotifyChannelsStatus {
            always_external,
            channels,
        } => {
            assert!(always_external);
            assert_eq!(channels.len(), 1);
            assert_eq!(channels[0].redacted_target, "https://ntfy.sh/<redacted>");
        }
        other => panic!("expected NotifyChannelsStatus, got {other:?}"),
    }

    let notify_test = manager
        .send_rpc(RpcRequest::NotifyChannelTest {
            channel_id: "ch-1".to_owned(),
        })
        .await
        .expect("notify_channel_test over E2EE");
    match notify_test {
        RpcResponse::NotifyChannelTest {
            ok,
            status_code,
            error,
        } => {
            assert!(ok);
            assert_eq!(status_code, Some(200));
            assert!(error.is_none());
        }
        other => panic!("expected NotifyChannelTest, got {other:?}"),
    }

    manager.disconnect().await;
    direct.stop().await;
}

#[tokio::test]
async fn e2e_multi_host_concurrent_pool_isolation_endpoint_reconnect_and_bounds() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let notifier = Arc::new(RecordingNotificationDispatcher::new());
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        notifier.clone(),
        fast_config(false),
    );

    // Verify NativeCapabilities no longer advertises voiceDictation (R1).
    let caps_json =
        serde_json::to_string(&cliora_mobile_lib::commands::mobile_native_capabilities()).unwrap();
    assert!(
        !caps_json.contains("voiceDictation"),
        "NativeCapabilities must omit voiceDictation: {caps_json}"
    );

    let host_a = MockHostState::new("Host Alpha", None);
    let host_b = MockHostState::new("Host Beta", None);
    let srv_a = MockDirectServer::start(host_a.clone()).await;
    let srv_b = MockDirectServer::start(host_b.clone()).await;
    host_a.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Lan,
        srv_a.ws_url(),
    )]);
    host_b.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Lan,
        srv_b.ws_url(),
    )]);

    let paired_a = manager
        .pair_with_uri(&host_a.issue_pairing_uri(None), Some("MultiHostPhone"))
        .await
        .expect("pair A");
    let paired_b = manager
        .pair_with_uri(&host_b.issue_pairing_uri(None), None)
        .await
        .expect("pair B");

    // Concurrently connect all enabled hosts (both Alpha & Beta).
    let statuses = manager
        .connect_enabled_hosts()
        .await
        .expect("connect enabled hosts");
    assert_eq!(
        statuses.get(&paired_a.host.host_id).map(|s| s.state),
        Some(ConnectionState::Connected)
    );
    assert_eq!(
        statuses.get(&paired_b.host.host_id).map(|s| s.state),
        Some(ConnectionState::Connected)
    );

    // Switching active host to Alpha MUST NOT disconnect Beta.
    let active_status = manager
        .select_host(&paired_a.host.host_id, true)
        .await
        .expect("select A");
    assert_eq!(active_status.state, ConnectionState::Connected);
    assert_eq!(
        manager.status_for_host(&paired_b.host.host_id).state,
        ConnectionState::Connected
    );

    // Background Host Beta emits AttentionUpdated -> local notification carries Beta's hostId/hostName!
    host_b.push_event(RemoteEvent::AttentionUpdated {
        items: vec![AttentionItem {
            item_id: "beta-attn-1".to_owned(),
            kind: AttentionKind::Approval,
            session_id: Some("acp-beta-1".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Run cargo test".to_owned(),
            project_name: Some("beta-proj".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "needs approval".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: unix_now_secs(),
            secret_aliases: vec![],
        }],
        secret_notices: vec![],
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let notes = notifier.snapshot();
            if notes
                .iter()
                .any(|n| n.host_id == paired_b.host.host_id && n.session_id.as_deref() == Some("acp-beta-1"))
            {
                assert!(notes
                    .iter()
                    .any(|n| n.host_id == paired_b.host.host_id && n.host_name == "Host Beta"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("background host Beta notification delivered with Beta host_id");

    // Explicit host_id RPC routing targets Beta while Alpha remains active.
    let beta_status_rpc = manager
        .send_rpc_for_host(Some(&paired_b.host.host_id), RpcRequest::HostStatus)
        .await
        .expect("explicit RPC to Beta");
    match beta_status_rpc {
        RpcResponse::HostStatus(st) => assert_eq!(st.host_name, "Host Beta"),
        other => panic!("expected HostStatus for Beta, got {other:?}"),
    }

    // Host Beta shuts down -> Alpha stays completely unaffected!
    host_b.push_event(RemoteEvent::HostShuttingDown {
        reason: "host_stopped".to_owned(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if manager.status_for_host(&paired_b.host.host_id).state == ConnectionState::HostOffline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Beta transitioned to HostOffline");
    assert_eq!(
        manager.status_for_host(&paired_a.host.host_id).state,
        ConnectionState::Connected
    );
    let alpha_still_ok = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("Alpha unaffected by Beta shutdown");
    assert!(matches!(alpha_still_ok, RpcResponse::HostStatus(_)));

    // Updating Beta's endpoints to a new live direct server immediately triggers reconnect!
    srv_b.stop().await;
    let srv_b2 = MockDirectServer::start(host_b.clone()).await;
    let updated = manager
        .update_host_endpoints(
            &paired_b.host.host_id,
            vec![EndpointCandidate::new(TransportKind::Lan, srv_b2.ws_url())],
        )
        .await
        .expect("update Beta endpoints and reconnect");
    assert_eq!(updated.endpoints[0].url, srv_b2.ws_url());
    assert_eq!(
        manager.status_for_host(&paired_b.host.host_id).state,
        ConnectionState::Connected
    );

    // Invalid endpoints are rejected without disturbing existing connection.
    assert!(manager
        .update_host_endpoints(
            &paired_b.host.host_id,
            vec![EndpointCandidate::new(TransportKind::Lan, "http://bad")],
        )
        .await
        .is_err());
    assert_eq!(
        manager.status_for_host(&paired_b.host.host_id).state,
        ConnectionState::Connected
    );

    // Disabling Beta disconnects Beta while keeping Alpha connected.
    let disabled_b = manager
        .set_host_enabled(&paired_b.host.host_id, false)
        .await
        .expect("disable Beta");
    assert!(!disabled_b.enabled);
    assert_eq!(
        manager.status_for_host(&paired_b.host.host_id).state,
        ConnectionState::HostOffline
    );
    assert_eq!(
        manager.status_for_host(&paired_a.host.host_id).state,
        ConnectionState::Connected
    );

    // Re-enabling Beta reconnects Beta automatically.
    let reenabled_b = manager
        .set_host_enabled(&paired_b.host.host_id, true)
        .await
        .expect("re-enable Beta");
    assert!(reenabled_b.enabled);
    assert_eq!(
        manager.status_for_host(&paired_b.host.host_id).state,
        ConnectionState::Connected
    );

    // Pool concurrency bound: connect 5 more hosts (total 7) -> at most MAX_CONCURRENT_HOSTS (6) live.
    let mut extra_servers = Vec::new();
    for idx in 0..5 {
        let h = MockHostState::new(&format!("Extra-{idx}"), None);
        let srv = MockDirectServer::start(h.clone()).await;
        h.set_endpoints(vec![EndpointCandidate::new(
            TransportKind::Lan,
            srv.ws_url(),
        )]);
        let p = manager
            .pair_with_uri(&h.issue_pairing_uri(None), None)
            .await
            .expect("pair extra");
        manager
            .connect_host(Some(&p.host.host_id))
            .await
            .expect("connect extra");
        extra_servers.push(srv);
    }
    let connected_count = manager
        .all_connection_statuses()
        .values()
        .filter(|st| st.state == ConnectionState::Connected)
        .count();
    assert!(
        connected_count <= cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS,
        "expected <= {} concurrent connected hosts, got {}",
        cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS,
        connected_count
    );

    manager.disconnect_all().await;
    for srv in extra_servers {
        srv.stop().await;
    }
    srv_a.stop().await;
    srv_b2.stop().await;
}

#[tokio::test]
async fn e2e_pool_bounds_preserve_live_hosts_on_offline_sibling_and_serialize_parallel_connects() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(false),
    );

    // 1. Pair and connect MAX_CONCURRENT_HOSTS (6) healthy hosts.
    let mut live_servers = Vec::new();
    let mut live_host_ids = Vec::new();
    for idx in 0..cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS {
        let host = MockHostState::new(&format!("Healthy-{idx}"), None);
        let srv = MockDirectServer::start(host.clone()).await;
        host.set_endpoints(vec![EndpointCandidate::new(
            TransportKind::Lan,
            srv.ws_url(),
        )]);
        let paired = manager
            .pair_with_uri(&host.issue_pairing_uri(None), None)
            .await
            .expect("pair healthy host");
        let st = manager
            .connect_host(Some(&paired.host.host_id))
            .await
            .expect("connect healthy host");
        assert_eq!(st.state, ConnectionState::Connected);
        live_host_ids.push(paired.host.host_id);
        live_servers.push((host, srv));
    }

    // 2. Pair a 7th host, then shut down its server so dialing it fails.
    let offline_host = MockHostState::new("Offline-7th", None);
    let offline_srv = MockDirectServer::start(offline_host.clone()).await;
    offline_host.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Lan,
        offline_srv.ws_url(),
    )]);
    let paired_offline = manager
        .pair_with_uri(&offline_host.issue_pairing_uri(None), None)
        .await
        .expect("pair 7th host");
    let offline_id = paired_offline.host.host_id.clone();
    offline_srv.stop().await;

    // Select a healthy host as active and dial/enable/update the offline 7th host.
    manager
        .select_host(&live_host_ids[0], true)
        .await
        .expect("select healthy host");

    assert!(manager.connect_host(Some(&offline_id)).await.is_err());

    let dead_port = unused_local_port().await;
    let _ = manager
        .update_host_endpoints(
            &offline_id,
            vec![EndpointCandidate::new(
                TransportKind::Lan,
                format!("ws://127.0.0.1:{dead_port}/ws"),
            )],
        )
        .await
        .expect("update offline host endpoints persists even if reconnect fails");

    let _ = manager
        .set_host_enabled(&offline_id, false)
        .await
        .expect("disable offline host");
    let _ = manager
        .set_host_enabled(&offline_id, true)
        .await
        .expect("re-enable offline host");

    // ALL 6 healthy siblings must remain connected with ZERO concurrency_limit_evicted evictions!
    let statuses_after_offline = manager.all_connection_statuses();
    for hid in &live_host_ids {
        let st = statuses_after_offline
            .get(hid)
            .expect("healthy host status present");
        assert_eq!(
            st.state,
            ConnectionState::Connected,
            "offline 7th host must NOT evict healthy host {hid}: {st:?}"
        );
        assert_ne!(st.reason.as_deref(), Some("concurrency_limit_evicted"));
    }

    // 3. Bring 7th host back online AND add an 8th live host, then connect all 8 in parallel!
    let offline_srv_back = MockDirectServer::start(offline_host.clone()).await;
    store
        .update_host_endpoints(
            &offline_id,
            vec![EndpointCandidate::new(
                TransportKind::Lan,
                offline_srv_back.ws_url(),
            )],
        )
        .unwrap();

    let eighth_host = MockHostState::new("Live-8th", None);
    let eighth_srv = MockDirectServer::start(eighth_host.clone()).await;
    eighth_host.set_endpoints(vec![EndpointCandidate::new(
        TransportKind::Lan,
        eighth_srv.ws_url(),
    )]);
    let paired_eighth = manager
        .pair_with_uri(&eighth_host.issue_pairing_uri(None), None)
        .await
        .expect("pair 8th host");
    let eighth_id = paired_eighth.host.host_id.clone();

    manager.disconnect_all().await;

    let mut all_ids = live_host_ids.clone();
    all_ids.push(offline_id.clone());
    all_ids.push(eighth_id.clone());
    assert_eq!(
        all_ids.len(),
        cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS + 2
    );

    let futs = all_ids
        .iter()
        .map(|hid| manager.connect_host(Some(hid.as_str())));
    let _ = futures_util::future::join_all(futs).await;

    let parallel_statuses = manager.all_connection_statuses();
    let parallel_live = parallel_statuses
        .values()
        .filter(|st| st.state == ConnectionState::Connected)
        .count();
    let parallel_evicted = parallel_statuses
        .values()
        .filter(|st| st.reason.as_deref() == Some("concurrency_limit_evicted"))
        .count();
    assert_eq!(
        parallel_live,
        cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS,
        "parallel connects must strictly cap live sessions at MAX_CONCURRENT_HOSTS: {parallel_statuses:?}"
    );
    assert_eq!(
        parallel_evicted, 2,
        "expected exactly 2 evicted hosts from 8 parallel connects"
    );

    // 4. connect_enabled_hosts when a non-top-6 host is already live must also preserve the cap.
    manager.disconnect_all().await;
    manager
        .connect_host(Some(&eighth_id))
        .await
        .expect("connect 8th host first");
    let after_bulk = manager
        .connect_enabled_hosts()
        .await
        .expect("connect_enabled_hosts");
    let bulk_live = after_bulk
        .values()
        .filter(|st| st.state == ConnectionState::Connected)
        .count();
    assert!(
        bulk_live <= cliora_mobile_lib::connection::MAX_CONCURRENT_HOSTS,
        "connect_enabled_hosts exceeded MAX_CONCURRENT_HOSTS: {bulk_live}"
    );

    manager.disconnect_all().await;
    for (_, srv) in live_servers {
        srv.stop().await;
    }
    offline_srv_back.stop().await;
    eighth_srv.stop().await;
}

#[tokio::test]
async fn relay_waiting_room_keeps_socket_open_and_resumes_immediately_on_host_online() {
    let room_id = "room-waiting-e2e";
    let room_token = b"waiting-room-e2e-secret-token-32";
    let room_token_b64 = B64_STD.encode(room_token);
    let relay = start_test_relay(room_id, room_token).await;

    let relay_ws_url = relay.ws_url();
    let host = MockHostState::new("Sleepy Desktop", Some(room_id.to_owned()));
    let host_pub = host.identity.public_identity();

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Sleepy Desktop".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(
                    TransportKind::Relay,
                    relay_ws_url.clone(),
                )],
                relay_room_id: Some(room_id.to_owned()),
                relay_room_token_b64: Some(room_token_b64),
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    // Auto-reconnect enabled so the Relay waiting room parks on the open socket when host is offline.
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        fast_config(true),
    );

    // 1. Connect while Desktop host is offline -> enters Relay waiting room (`HostOffline`, retry_at = None).
    let connect_res = manager.connect_host(None).await;
    assert!(
        connect_res.is_err(),
        "initial connect while host offline should report host_offline"
    );
    let waiting_status = manager.status();
    assert_eq!(waiting_status.state, ConnectionState::HostOffline);
    assert_eq!(
        waiting_status.retry_at, None,
        "waiting room should park on open relay socket without polling retry timer"
    );

    // 2. Desktop wakes up and attaches to the relay room -> Relay pushes HostOnline on the parked socket!
    let relay_bridge =
        MockRelayHostBridge::start(&relay_ws_url, room_id, room_token, host.clone()).await;

    // 3. Mobile client completes E2EE handshake immediately via HostOnline without waiting for backoff!
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if manager.status().state == ConnectionState::Connected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("waiting room resumed immediately to Connected upon HostOnline");

    let live_status = manager.status();
    assert_eq!(live_status.state, ConnectionState::Connected);
    assert_eq!(live_status.active_transport, Some(TransportKind::Relay));

    manager.disconnect().await;
    relay_bridge.stop().await;
    relay.shutdown().await;
}

#[tokio::test]
async fn relay_atomic_host_preemption_resumes_active_client_immediately_on_host_online() {
    let room_id = "room-preempt-e2e";
    let room_token = b"preemption-e2e-secret-token-32!!";
    let room_token_b64 = B64_STD.encode(room_token);
    let relay = start_test_relay(room_id, room_token).await;

    let relay_ws_url = relay.ws_url();
    let host = MockHostState::new("Sleep-Wake Desktop", Some(room_id.to_owned()));
    let host_pub = host.identity.public_identity();

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap());
    host.authorize_device(
        store.device_identity().unwrap().public_identity(),
        DevicePermission::Control,
    );
    store
        .upsert_host(
            StoredHostProfile {
                host_id: host_pub.host_id(),
                host_name: "Sleep-Wake Desktop".to_owned(),
                host_pubkey_b64: host_pub.to_b64(),
                host_fingerprint: host_pub.fingerprint(),
                permission: DevicePermission::Control,
                allow_persistent_rules: false,
                endpoints: vec![EndpointCandidate::new(
                    TransportKind::Relay,
                    relay_ws_url.clone(),
                )],
                relay_room_id: Some(room_id.to_owned()),
                relay_room_token_b64: Some(room_token_b64),
                paired_at: unix_now_secs(),
                last_connected_at: None,
                last_transport: None,
                enabled: true,
            },
            true,
        )
        .unwrap();

    // Use a long heartbeat interval (30s) so recovery MUST be driven immediately by Relay's
    // atomic preemption `HostOnline` push rather than waiting for a heartbeat timeout.
    let mut cfg = fast_config(true);
    cfg.heartbeat_interval = Duration::from_secs(30);
    let manager = MobileConnectionManager::new(
        Arc::clone(&store),
        Arc::new(RecordingNotificationDispatcher::new()),
        cfg,
    );

    // 1. Host v1 (session_epoch = 1) attaches; mobile client connects over Relay.
    let bridge_v1 =
        MockRelayHostBridge::start_with_epoch(&relay_ws_url, room_id, room_token, host.clone(), 1)
            .await;

    let status_v1 = manager.connect_host(None).await.expect("connect via relay");
    assert_eq!(status_v1.state, ConnectionState::Connected);
    assert_eq!(status_v1.active_transport, Some(TransportKind::Relay));
    let binding_v1 = status_v1
        .session_binding_id
        .clone()
        .expect("v1 session binding id");
    assert_eq!(host.take_subscribe_log().len(), 1);

    // Verify RPC works on v1.
    let resp_v1 = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("v1 HostStatus RPC");
    assert!(matches!(resp_v1, RpcResponse::HostStatus(_)));

    // 2. Host v2 (session_epoch = 2) atomically preempts Host v1 WITHOUT closing v1 first!
    //    `mobile-relay` sends `HostReplaced` to v1, `ClientConnected` to v2, and `HostOnline`
    //    (without `HostOffline`) directly to the already-connected mobile client.
    let bridge_v2 =
        MockRelayHostBridge::start_with_epoch(&relay_ws_url, room_id, room_token, host.clone(), 2)
            .await;

    // 3. Mobile client must re-handshake on the open relay socket almost immediately,
    //    establishing a brand new E2EE session binding and running Subscribe catch-up on v2.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let st = manager.status();
            if st.state == ConnectionState::Connected
                && st.session_binding_id.as_deref() != Some(binding_v1.as_str())
                && st.session_binding_id.is_some()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("active relay client must immediately re-handshake on atomic host preemption HostOnline");

    let status_v2 = manager.status();
    assert_eq!(status_v2.state, ConnectionState::Connected);
    assert_eq!(status_v2.active_transport, Some(TransportKind::Relay));
    assert_ne!(status_v2.session_binding_id.as_deref(), Some(binding_v1.as_str()));

    // Wait briefly for Subscribe catch-up to register on v2 and verify live RPC works on v2.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !host.take_subscribe_log().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Subscribe catch-up must run after atomic preemption re-handshake");

    let resp_v2 = manager
        .send_rpc(RpcRequest::HostStatus)
        .await
        .expect("v2 HostStatus RPC after preemption");
    assert!(matches!(resp_v2, RpcResponse::HostStatus(_)));

    manager.disconnect().await;
    bridge_v2.stop().await;
    bridge_v1.stop().await;
    relay.shutdown().await;
}
