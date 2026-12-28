//! Multi-path E2EE transport, QR/text pairing client, and route failover engine
//! (`LAN -> Tailscale -> Tunnel -> Self-Hosted Relay`) (R1, R2, ADR-2, ADR-3).

use std::collections::HashSet;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    ClientHandshake, DevicePlatform, EndpointCandidate, ErrorCode, HandshakeMessage,
    HandshakeOutcome, IdentityKeyPair, PairRequest, PairingTicket, ProtocolError, PublicIdentity,
    RelayErrorCode, RelayFrame, RelayRegister, RelayRole, RpcErrorPayload, SessionCipher,
    TransportKind, DEFAULT_RELAY_HEARTBEAT_SECS, MAX_FRAME_BYTES,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use x25519_dalek::{EphemeralSecret, PublicKey as X25519PublicKey};
use zeroize::Zeroizing;

use crate::storage::{unix_now_secs, StoredHostProfile};

const TRANSPORT_QUEUE_CAPACITY: usize = 256;
/// Happy Eyeballs staggered head-start for the sticky / primary LAN route before racing
/// remaining routes concurrently (R5).
pub const HAPPY_EYEBALLS_HEAD_START: Duration = Duration::from_millis(250);

/// Tunable timeouts for route probing, pairing, handshake, and relay heartbeats.
#[derive(Clone, Debug)]
pub struct TransportConfig {
    pub direct_connect_timeout: Duration,
    pub relay_connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub relay_heartbeat_interval: Duration,
}

impl Default for TransportConfig {
    fn default() -> Self {
        Self {
            direct_connect_timeout: Duration::from_secs(3),
            relay_connect_timeout: Duration::from_secs(8),
            handshake_timeout: Duration::from_secs(10),
            relay_heartbeat_interval: Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS),
        }
    }
}

/// Diagnostic summary of one attempted route during pairing or connection failover.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteAttemptSummary {
    pub kind: TransportKind,
    pub url: String,
    /// `connected` | `host_offline` | `failed` | `skipped`
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Safe public preview of a decoded & verified pairing ticket (omits secrets).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingTicketPreview {
    pub ticket_id: String,
    pub host_id: String,
    pub host_name: String,
    pub host_fingerprint: String,
    pub endpoints: Vec<EndpointCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_id: Option<String>,
    pub has_relay_token: bool,
    pub issued_at: u64,
    pub expires_at: u64,
}

/// Errors produced by pairing, route failover, relay registration, or mutual E2EE handshake.
#[derive(Debug, Error)]
pub enum TransportError {
    #[error("invalid pairing URI: {0}")]
    InvalidPairingUri(String),

    #[error("pairing ticket expired: {0}")]
    PairingExpired(String),

    #[error("Tunnel endpoint expects relay registration")]
    RelayAsTunnel,

    #[error("pairing rejected ({:?}): {}", .0.code, .0.message)]
    PairingRejected(RpcErrorPayload),

    #[error("pairing receipt verification failed: {0}")]
    PairingVerificationFailed(String),

    #[error("protocol version mismatch: {0}")]
    ProtocolVersionMismatch(String),

    #[error("device credentials revoked: {0}")]
    DeviceRevoked(String),

    #[error("handshake rejected ({:?}): {}", .0.code, .0.message)]
    HandshakeRejected(RpcErrorPayload),

    #[error("handshake failed: {0}")]
    HandshakeFailed(String),

    #[error("desktop host is offline: {reason}")]
    HostOffline {
        reason: String,
        attempts: Vec<RouteAttemptSummary>,
    },

    #[error("all routes unreachable: {message}")]
    Unreachable {
        message: String,
        attempts: Vec<RouteAttemptSummary>,
    },

    #[error("relay error ({code:?}): {message}")]
    RelayError {
        code: RelayErrorCode,
        message: String,
    },

    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),

    #[error("transport closed unexpectedly")]
    Closed,
}

/// Inbound events emitted by a [`LogicalTransport`] (direct WS or relayed WS).
#[derive(Clone, Debug)]
pub enum TransportFrame {
    /// Raw handshake JSON bytes (before cipher activation) or encrypted `SessionCipher` frame.
    Payload(Vec<u8>),
    /// Explicit signal from `cliora-mobile-relay` that the desktop host is offline.
    HostOffline(String),
    /// Explicit signal from `cliora-mobile-relay` that the desktop host came online.
    HostOnline,
    /// Underlying WebSocket closed or errored without an explicit `host_offline` signal.
    Closed(Option<String>),
}

/// Unified logical binary frame channel abstracting direct WS and `cliora-mobile-relay`.
pub struct LogicalTransport {
    kind: TransportKind,
    endpoint_url: String,
    inbound_rx: mpsc::Receiver<TransportFrame>,
    outbound_tx: mpsc::Sender<Vec<u8>>,
    shutdown_tx: Option<watch::Sender<bool>>,
    driver_task: Option<JoinHandle<()>>,
}

impl LogicalTransport {
    pub fn kind(&self) -> TransportKind {
        self.kind
    }

    pub fn endpoint_url(&self) -> &str {
        &self.endpoint_url
    }

    pub async fn send(&self, payload: Vec<u8>) -> Result<(), TransportError> {
        self.outbound_tx
            .send(payload)
            .await
            .map_err(|_| TransportError::Closed)
    }

    pub async fn recv(&mut self) -> Option<TransportFrame> {
        self.inbound_rx.recv().await
    }

    /// Split into independent send/receive halves plus a guard that shuts down the WS driver on drop.
    pub fn split(
        mut self,
    ) -> (
        TransportKind,
        String,
        mpsc::Sender<Vec<u8>>,
        mpsc::Receiver<TransportFrame>,
        TransportShutdownGuard,
    ) {
        let kind = self.kind;
        let endpoint_url = self.endpoint_url.clone();
        let outbound_tx = self.outbound_tx.clone();
        // Swap out inbound_rx by taking ownership via Option-less move using a dummy channel.
        let (_dummy_tx, dummy_rx) = mpsc::channel(1);
        let inbound_rx = std::mem::replace(&mut self.inbound_rx, dummy_rx);
        let guard = TransportShutdownGuard {
            shutdown_tx: self.shutdown_tx.take(),
            driver_task: self.driver_task.take(),
        };
        (kind, endpoint_url, outbound_tx, inbound_rx, guard)
    }

    /// Reassemble a previously split transport (e.g. returning an open Relay socket into the
    /// waiting room when `HostOffline` arrives so `HostOnline` resumes instantly without polling).
    pub fn from_split(
        kind: TransportKind,
        endpoint_url: String,
        outbound_tx: mpsc::Sender<Vec<u8>>,
        inbound_rx: mpsc::Receiver<TransportFrame>,
        mut guard: TransportShutdownGuard,
    ) -> Self {
        Self {
            kind,
            endpoint_url,
            inbound_rx,
            outbound_tx,
            shutdown_tx: guard.shutdown_tx.take(),
            driver_task: guard.driver_task.take(),
        }
    }

    pub async fn close(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.driver_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(1), task).await;
        }
    }
}

impl Drop for LogicalTransport {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.driver_task.take() {
            task.abort();
        }
    }
}

/// RAII handle keeping a split [`LogicalTransport`] WebSocket driver alive until dropped.
pub struct TransportShutdownGuard {
    shutdown_tx: Option<watch::Sender<bool>>,
    driver_task: Option<JoinHandle<()>>,
}

impl TransportShutdownGuard {
    pub fn shutdown_now(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.driver_task.take() {
            task.abort();
        }
    }
}

impl Drop for TransportShutdownGuard {
    fn drop(&mut self) {
        self.shutdown_now();
    }
}

/// Established, mutually authenticated E2EE session returned by [`connect_and_handshake`].
pub struct EstablishedSession {
    pub transport: LogicalTransport,
    pub cipher: SessionCipher,
    pub outcome: HandshakeOutcome,
    pub attempts: Vec<RouteAttemptSummary>,
}

/// Outcome of a Happy Eyeballs connect attempt when Relay waiting-room mode is enabled (R5).
pub enum ConnectOutcome {
    Established(EstablishedSession),
    /// Direct routes failed, but the stateless Relay socket is open and registered; staying in
    /// the waiting room lets `HostOnline` trigger an instant E2EE handshake with zero polling.
    WaitingRoom {
        transport: LogicalTransport,
        reason: String,
        attempts: Vec<RouteAttemptSummary>,
    },
}

/// Sort and deduplicate endpoint candidates in strict ADR-3 route preference order:
/// `LAN -> Tailscale -> Tunnel -> Self-Hosted Relay`.
pub fn prioritize_endpoints(endpoints: &[EndpointCandidate]) -> Vec<EndpointCandidate> {
    prioritize_endpoints_with_sticky(endpoints, None)
}

/// Sort endpoints with an optional sticky last-working URL promoted to index 0 among direct
/// routes (`LAN` / `Tailscale` / `Tunnel`) so Happy Eyeballs gives the last known good direct
/// route (or primary `LAN` route) an immediate 250ms head-start while still preferring live `LAN`
/// over `Relay` whenever local connectivity returns (R5).
pub fn prioritize_endpoints_with_sticky(
    endpoints: &[EndpointCandidate],
    sticky_url: Option<&str>,
) -> Vec<EndpointCandidate> {
    let sticky_trimmed = sticky_url.map(str::trim).filter(|s| !s.is_empty());
    let mut indexed: Vec<(usize, EndpointCandidate)> =
        endpoints.iter().cloned().enumerate().collect();
    indexed.sort_by_key(|(idx, ep)| {
        let is_sticky_direct = ep.kind != TransportKind::Relay
            && sticky_trimmed.is_some_and(|s| s == ep.url.trim());
        (!is_sticky_direct, ep.kind, ep.priority, *idx)
    });

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(indexed.len());
    for (_, ep) in indexed {
        let trimmed = ep.url.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert((ep.kind, trimmed.to_owned())) {
            out.push(EndpointCandidate {
                kind: ep.kind,
                url: trimmed.to_owned(),
                priority: ep.priority,
            });
        }
    }
    out
}

/// Validate a QR / text pairing URI (`cliora-pair://v2/...` or Web `#pair=...`) and return safe preview metadata.
pub fn inspect_pairing_uri(uri: &str, now: u64) -> Result<PairingTicketPreview, ProtocolError> {
    let ticket = PairingTicket::decode_any(uri, now)?;
    let host_pub = ticket.host_public_identity()?;
    Ok(PairingTicketPreview {
        ticket_id: ticket.ticket_id,
        host_id: ticket.host_id,
        host_name: ticket.host_name,
        host_fingerprint: host_pub.fingerprint(),
        endpoints: prioritize_endpoints(&ticket.endpoints),
        relay_room_id: ticket.relay_room_id,
        has_relay_token: ticket
            .relay_room_token_b64
            .as_deref()
            .is_some_and(|t| !t.trim().is_empty()),
        issued_at: ticket.issued_at,
        expires_at: ticket.expires_at,
    })
}

/// Perform single-use authenticated QR/text pairing across prioritized routes and verify the
/// desktop host's signed [`PairResponse`] receipt (R1, ADR-2).
pub async fn pair_with_uri(
    uri: &str,
    device_identity: &IdentityKeyPair,
    device_name: &str,
    platform: DevicePlatform,
    now: u64,
    config: &TransportConfig,
) -> Result<(StoredHostProfile, TransportKind, Vec<RouteAttemptSummary>), TransportError> {
    let ticket = PairingTicket::decode_any(uri, now).map_err(|err| match err {
        ProtocolError::ProtocolVersionMismatch { .. } => {
            TransportError::ProtocolVersionMismatch(err.to_string())
        }
        ProtocolError::PairingTicketExpired { .. } => {
            TransportError::PairingExpired(err.to_string())
        }
        other => TransportError::InvalidPairingUri(other.to_string()),
    })?;
    let host_pub = ticket
        .host_public_identity()
        .map_err(|err| TransportError::InvalidPairingUri(err.to_string()))?;

    let device_ephemeral = EphemeralSecret::random();
    let device_ephemeral_pub = X25519PublicKey::from(&device_ephemeral).to_bytes();
    let pair_request = PairRequest::build(
        &ticket,
        device_identity,
        &device_ephemeral_pub,
        device_name,
        platform,
    )?;

    let relay_token = decode_optional_relay_token(ticket.relay_room_token_b64.as_deref())?;
    let candidates = prioritize_endpoints(&ticket.endpoints);
    if candidates.is_empty() {
        return Err(TransportError::Unreachable {
            message: "pairing ticket contains no endpoint candidates".to_owned(),
            attempts: Vec::new(),
        });
    }

    let mut attempts = Vec::with_capacity(candidates.len());
    let mut confirmed_host_offline: Option<String> = None;
    let mut relay_as_tunnel = false;

    for candidate in &candidates {
        let mut transport = match open_route(
            candidate,
            ticket.relay_room_id.as_deref(),
            relay_token.as_deref().map(Vec::as_slice),
            config,
            false,
        )
        .await
        {
            Ok((t, _)) => t,
            Err(RouteOpenError::ProtocolVersionMismatch(msg)) => {
                return Err(TransportError::ProtocolVersionMismatch(msg));
            }
            Err(RouteOpenError::Skipped(reason)) => {
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "skipped".to_owned(),
                    detail: Some(reason),
                });
                continue;
            }
            Err(RouteOpenError::HostOffline(reason)) => {
                confirmed_host_offline = Some(reason.clone());
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "host_offline".to_owned(),
                    detail: Some(reason),
                });
                continue;
            }
            Err(RouteOpenError::Failed(reason)) => {
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "failed".to_owned(),
                    detail: Some(reason),
                });
                continue;
            }
        };

        let request_bytes = serde_json::to_vec(&HandshakeMessage::PairRequest(pair_request.clone()))
            .map_err(ProtocolError::from)?;
        if transport.send(request_bytes).await.is_err() {
            attempts.push(RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url.clone(),
                outcome: "failed".to_owned(),
                detail: Some("failed to send pair_request".to_owned()),
            });
            continue;
        }

        let response = match recv_handshake_message(&mut transport, config.handshake_timeout).await
        {
            Ok(msg) => msg,
            Err(HandshakeRecvError::RelayAsTunnel) => {
                relay_as_tunnel = true;
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "failed".to_owned(),
                    detail: Some(TransportError::RelayAsTunnel.to_string()),
                });
                continue;
            }
            Err(HandshakeRecvError::HostOffline(reason)) => {
                confirmed_host_offline = Some(reason.clone());
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "host_offline".to_owned(),
                    detail: Some(reason),
                });
                continue;
            }
            Err(HandshakeRecvError::Failed(reason)) => {
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "failed".to_owned(),
                    detail: Some(reason),
                });
                continue;
            }
        };

        match response {
            HandshakeMessage::PairResponse(pair_resp) => {
                let device_pub = device_identity.public_identity();
                pair_resp
                    .verify(&host_pub, &device_pub, &ticket.ticket_id)
                    .map_err(|err| TransportError::PairingVerificationFailed(err.to_string()))?;

                let merged_endpoints =
                    merge_paired_endpoints(&pair_resp.endpoints, &ticket.endpoints, candidate);
                let relay_room_id = pair_resp.relay_room_id.or(ticket.relay_room_id.clone());

                let profile = StoredHostProfile {
                    host_id: host_pub.host_id(),
                    host_name: pair_resp.host_name,
                    host_pubkey_b64: host_pub.to_b64(),
                    host_fingerprint: host_pub.fingerprint(),
                    permission: pair_resp.permission,
                    allow_persistent_rules: false,
                    endpoints: merged_endpoints,
                    relay_room_id,
                    relay_room_token_b64: ticket.relay_room_token_b64.clone(),
                    paired_at: pair_resp.paired_at,
                    last_connected_at: Some(now),
                    last_transport: Some(candidate.kind),
                    enabled: true,
                };
                attempts.push(RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url.clone(),
                    outcome: "connected".to_owned(),
                    detail: None,
                });
                transport.close().await;
                return Ok((profile, candidate.kind, attempts));
            }
            HandshakeMessage::Reject { error } => {
                transport.close().await;
                if error.code == ErrorCode::ServiceDisabled {
                    attempts.push(RouteAttemptSummary {
                        kind: candidate.kind,
                        url: candidate.url.clone(),
                        outcome: "host_offline".to_owned(),
                        detail: Some(error.message.clone()),
                    });
                    return Err(TransportError::HostOffline {
                        reason: error.message,
                        attempts,
                    });
                }
                return Err(TransportError::PairingRejected(error));
            }
            other => {
                transport.close().await;
                return Err(TransportError::PairingVerificationFailed(format!(
                    "unexpected pairing stage response: {other:?}"
                )));
            }
        }
    }

    if let Some(reason) = confirmed_host_offline {
        Err(TransportError::HostOffline { reason, attempts })
    } else if relay_as_tunnel {
        Err(TransportError::RelayAsTunnel)
    } else {
        Err(TransportError::Unreachable {
            message: "unable to reach desktop host on any advertised route".to_owned(),
            attempts,
        })
    }
}

/// Connect to a paired desktop host using Happy Eyeballs parallel route racing (`LAN -> Tailscale
/// -> Tunnel -> Relay` with optional sticky route priority) and complete the mutual X25519 + Ed25519
/// authenticated E2EE handshake (R2, R5, ADR-2, ADR-3).
pub async fn connect_and_handshake(
    host: &StoredHostProfile,
    device_identity: &IdentityKeyPair,
    now: u64,
    config: &TransportConfig,
) -> Result<EstablishedSession, TransportError> {
    match connect_and_handshake_with_options(host, device_identity, now, config, None, false).await?
    {
        ConnectOutcome::Established(session) => Ok(session),
        ConnectOutcome::WaitingRoom {
            transport,
            reason,
            attempts,
        } => {
            transport.close().await;
            Err(TransportError::HostOffline { reason, attempts })
        }
    }
}

/// Complete an E2EE mutual handshake on an already-open `LogicalTransport` (used when resuming
/// from the Relay waiting room upon `HostOnline`).
pub async fn handshake_existing_transport(
    transport: &mut LogicalTransport,
    device_identity: &IdentityKeyPair,
    expected_host_pubkey: &PublicIdentity,
    now: u64,
    timeout: Duration,
) -> Result<(SessionCipher, HandshakeOutcome), TransportError> {
    match perform_client_handshake(transport, device_identity, expected_host_pubkey, now, timeout)
        .await
    {
        Ok(pair) => Ok(pair),
        Err(HandshakeStepError::HostOffline(reason)) => Err(TransportError::HostOffline {
            reason,
            attempts: Vec::new(),
        }),
        Err(HandshakeStepError::DeviceRevoked(msg)) => Err(TransportError::DeviceRevoked(msg)),
        Err(HandshakeStepError::ProtocolVersionMismatch(msg)) => {
            Err(TransportError::ProtocolVersionMismatch(msg))
        }
        Err(HandshakeStepError::Rejected(err)) => Err(TransportError::HandshakeRejected(err)),
        Err(HandshakeStepError::CryptoFailed(msg)) => Err(TransportError::HandshakeFailed(msg)),
        Err(HandshakeStepError::Transient(msg)) => Err(TransportError::Unreachable {
            message: msg,
            attempts: Vec::new(),
        }),
    }
}

/// Probe direct local routes (`LAN` / `Tailscale`) in the background for smooth Relay -> LAN
/// upgrade without disrupting an active Relay session (R5).
pub async fn probe_direct_upgrade(
    host: &StoredHostProfile,
    device_identity: &IdentityKeyPair,
    now: u64,
    config: &TransportConfig,
) -> Option<EstablishedSession> {
    let direct_endpoints: Vec<EndpointCandidate> = prioritize_endpoints(&host.endpoints)
        .into_iter()
        .filter(|ep| matches!(ep.kind, TransportKind::Lan | TransportKind::Tailscale))
        .collect();
    if direct_endpoints.is_empty() {
        return None;
    }
    let mut probe_host = host.clone();
    probe_host.endpoints = direct_endpoints;
    connect_and_handshake(&probe_host, device_identity, now, config)
        .await
        .ok()
}

enum CandidateRaceResult {
    Established(EstablishedSession),
    WaitingRoom {
        transport: LogicalTransport,
        reason: String,
        attempt: RouteAttemptSummary,
    },
    HostOffline {
        reason: String,
        attempt: RouteAttemptSummary,
    },
    ProtocolVersionMismatch(String),
    DeviceRevoked(String),
    Rejected(RpcErrorPayload),
    CryptoFailed(String),
    Failed(RouteAttemptSummary),
}

#[allow(clippy::too_many_arguments)]
async fn attempt_single_candidate(
    candidate: EndpointCandidate,
    relay_room_id: Option<String>,
    relay_token: Option<Zeroizing<Vec<u8>>>,
    device_identity: IdentityKeyPair,
    host_pub: PublicIdentity,
    now: u64,
    config: TransportConfig,
    allow_waiting_room: bool,
) -> CandidateRaceResult {
    let (mut transport, host_online) = match open_route(
        &candidate,
        relay_room_id.as_deref(),
        relay_token.as_deref().map(Vec::as_slice),
        &config,
        allow_waiting_room,
    )
    .await
    {
        Ok(pair) => pair,
        Err(RouteOpenError::ProtocolVersionMismatch(msg)) => {
            return CandidateRaceResult::ProtocolVersionMismatch(msg);
        }
        Err(RouteOpenError::Skipped(reason)) => {
            return CandidateRaceResult::Failed(RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url,
                outcome: "skipped".to_owned(),
                detail: Some(reason),
            });
        }
        Err(RouteOpenError::HostOffline(reason)) => {
            return CandidateRaceResult::HostOffline {
                reason: reason.clone(),
                attempt: RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url,
                    outcome: "host_offline".to_owned(),
                    detail: Some(reason),
                },
            };
        }
        Err(RouteOpenError::Failed(reason)) => {
            return CandidateRaceResult::Failed(RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url,
                outcome: "failed".to_owned(),
                detail: Some(reason),
            });
        }
    };

    if !host_online && candidate.kind == TransportKind::Relay && allow_waiting_room {
        let reason = "desktop host is not connected to the relay room".to_owned();
        return CandidateRaceResult::WaitingRoom {
            transport,
            reason: reason.clone(),
            attempt: RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url,
                outcome: "host_offline".to_owned(),
                detail: Some(reason),
            },
        };
    }

    match perform_client_handshake(
        &mut transport,
        &device_identity,
        &host_pub,
        now,
        config.handshake_timeout,
    )
    .await
    {
        Ok((cipher, outcome)) => {
            let attempt = RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url,
                outcome: "connected".to_owned(),
                detail: None,
            };
            CandidateRaceResult::Established(EstablishedSession {
                transport,
                cipher,
                outcome,
                attempts: vec![attempt],
            })
        }
        Err(HandshakeStepError::HostOffline(reason)) => {
            if candidate.kind == TransportKind::Relay && allow_waiting_room {
                return CandidateRaceResult::WaitingRoom {
                    transport,
                    reason: reason.clone(),
                    attempt: RouteAttemptSummary {
                        kind: candidate.kind,
                        url: candidate.url,
                        outcome: "host_offline".to_owned(),
                        detail: Some(reason),
                    },
                };
            }
            transport.close().await;
            CandidateRaceResult::HostOffline {
                reason: reason.clone(),
                attempt: RouteAttemptSummary {
                    kind: candidate.kind,
                    url: candidate.url,
                    outcome: "host_offline".to_owned(),
                    detail: Some(reason),
                },
            }
        }
        Err(HandshakeStepError::ProtocolVersionMismatch(msg)) => {
            transport.close().await;
            CandidateRaceResult::ProtocolVersionMismatch(msg)
        }
        Err(HandshakeStepError::DeviceRevoked(msg)) => {
            transport.close().await;
            CandidateRaceResult::DeviceRevoked(msg)
        }
        Err(HandshakeStepError::Rejected(err)) => {
            transport.close().await;
            CandidateRaceResult::Rejected(err)
        }
        Err(HandshakeStepError::CryptoFailed(msg)) => {
            transport.close().await;
            CandidateRaceResult::CryptoFailed(msg)
        }
        Err(HandshakeStepError::Transient(reason)) => {
            transport.close().await;
            CandidateRaceResult::Failed(RouteAttemptSummary {
                kind: candidate.kind,
                url: candidate.url,
                outcome: "failed".to_owned(),
                detail: Some(reason),
            })
        }
    }
}

/// Happy Eyeballs parallel route racing with sticky route head-start and optional Relay waiting room (R5).
pub async fn connect_and_handshake_with_options(
    host: &StoredHostProfile,
    device_identity: &IdentityKeyPair,
    now: u64,
    config: &TransportConfig,
    sticky_url: Option<&str>,
    allow_waiting_room: bool,
) -> Result<ConnectOutcome, TransportError> {
    let host_pub = host
        .public_identity()
        .map_err(|err| TransportError::HandshakeFailed(err.to_string()))?;
    let relay_token = host
        .relay_room_token_bytes()
        .map_err(|err| TransportError::HandshakeFailed(err.to_string()))?;

    let candidates = prioritize_endpoints_with_sticky(&host.endpoints, sticky_url);
    if candidates.is_empty() {
        return Err(TransportError::Unreachable {
            message: "host profile has no configured endpoints".to_owned(),
            attempts: Vec::new(),
        });
    }

    let mut race_set: JoinSet<CandidateRaceResult> = JoinSet::new();
    let mut iter = candidates.into_iter();
    let primary = iter.next().expect("non-empty candidates");
    let rest: Vec<EndpointCandidate> = iter.collect();

    race_set.spawn(attempt_single_candidate(
        primary,
        host.relay_room_id.clone(),
        relay_token.clone(),
        device_identity.clone(),
        host_pub.clone(),
        now,
        config.clone(),
        allow_waiting_room,
    ));

    let mut attempts = Vec::new();
    let mut confirmed_host_offline: Option<String> = None;
    let mut waiting_room: Option<(LogicalTransport, String)> = None;
    let mut spawned_rest = rest.is_empty();
    let stagger = tokio::time::sleep(HAPPY_EYEBALLS_HEAD_START);
    tokio::pin!(stagger);

    let spawn_remaining = |set: &mut JoinSet<CandidateRaceResult>, remaining: Vec<EndpointCandidate>| {
        for cand in remaining {
            set.spawn(attempt_single_candidate(
                cand,
                host.relay_room_id.clone(),
                relay_token.clone(),
                device_identity.clone(),
                host_pub.clone(),
                now,
                config.clone(),
                allow_waiting_room,
            ));
        }
    };
    let mut remaining_opt = Some(rest);

    loop {
        if race_set.is_empty() {
            if !spawned_rest {
                spawned_rest = true;
                if let Some(remaining) = remaining_opt.take() {
                    spawn_remaining(&mut race_set, remaining);
                }
                if race_set.is_empty() {
                    break;
                }
            } else {
                break;
            }
        }

        let outcome = if !spawned_rest {
            tokio::select! {
                _ = &mut stagger => {
                    spawned_rest = true;
                    if let Some(remaining) = remaining_opt.take() {
                        spawn_remaining(&mut race_set, remaining);
                    }
                    continue;
                }
                res = race_set.join_next() => res,
            }
        } else {
            race_set.join_next().await
        };

        let Some(joined) = outcome else {
            break;
        };
        let Ok(race_result) = joined else {
            continue;
        };

        match race_result {
            CandidateRaceResult::Established(mut session) => {
                // Cancel all losing route attempts immediately and close any waiting room socket.
                race_set.abort_all();
                if let Some((wt, _)) = waiting_room.take() {
                    wt.close().await;
                }
                let mut all_attempts = attempts;
                all_attempts.append(&mut session.attempts);
                all_attempts.sort_by_key(|a| a.kind);
                session.attempts = all_attempts;
                return Ok(ConnectOutcome::Established(session));
            }
            CandidateRaceResult::WaitingRoom {
                transport,
                reason,
                attempt,
            } => {
                attempts.push(attempt);
                confirmed_host_offline = Some(reason.clone());
                if let Some((prev_wt, _)) = waiting_room.replace((transport, reason)) {
                    prev_wt.close().await;
                }
            }
            CandidateRaceResult::HostOffline { reason, attempt } => {
                attempts.push(attempt);
                confirmed_host_offline = Some(reason);
                if !spawned_rest {
                    spawned_rest = true;
                    if let Some(remaining) = remaining_opt.take() {
                        spawn_remaining(&mut race_set, remaining);
                    }
                }
            }
            CandidateRaceResult::Failed(attempt) => {
                attempts.push(attempt);
                if !spawned_rest {
                    // Primary failed fast -> immediately launch remaining routes without waiting 250ms.
                    spawned_rest = true;
                    if let Some(remaining) = remaining_opt.take() {
                        spawn_remaining(&mut race_set, remaining);
                    }
                }
            }
            CandidateRaceResult::ProtocolVersionMismatch(msg) => {
                race_set.abort_all();
                if let Some((wt, _)) = waiting_room.take() {
                    wt.close().await;
                }
                return Err(TransportError::ProtocolVersionMismatch(msg));
            }
            CandidateRaceResult::DeviceRevoked(msg) => {
                race_set.abort_all();
                if let Some((wt, _)) = waiting_room.take() {
                    wt.close().await;
                }
                return Err(TransportError::DeviceRevoked(msg));
            }
            CandidateRaceResult::Rejected(err) => {
                race_set.abort_all();
                if let Some((wt, _)) = waiting_room.take() {
                    wt.close().await;
                }
                return Err(TransportError::HandshakeRejected(err));
            }
            CandidateRaceResult::CryptoFailed(msg) => {
                race_set.abort_all();
                if let Some((wt, _)) = waiting_room.take() {
                    wt.close().await;
                }
                return Err(TransportError::HandshakeFailed(msg));
            }
        }
    }

    if let Some((transport, reason)) = waiting_room {
        return Ok(ConnectOutcome::WaitingRoom {
            transport,
            reason,
            attempts,
        });
    }

    if let Some(reason) = confirmed_host_offline {
        Err(TransportError::HostOffline { reason, attempts })
    } else {
        Err(TransportError::Unreachable {
            message: "unable to reach desktop host on any configured route".to_owned(),
            attempts,
        })
    }
}

#[derive(Debug)]
enum RouteOpenError {
    Skipped(String),
    HostOffline(String),
    ProtocolVersionMismatch(String),
    Failed(String),
}

enum HandshakeRecvError {
    RelayAsTunnel,
    HostOffline(String),
    Failed(String),
}

enum HandshakeStepError {
    HostOffline(String),
    ProtocolVersionMismatch(String),
    DeviceRevoked(String),
    Rejected(RpcErrorPayload),
    CryptoFailed(String),
    Transient(String),
}

async fn open_route(
    candidate: &EndpointCandidate,
    relay_room_id: Option<&str>,
    relay_room_token: Option<&[u8]>,
    config: &TransportConfig,
    keep_relay_waiting: bool,
) -> Result<(LogicalTransport, bool), RouteOpenError> {
    match candidate.kind {
        TransportKind::Lan | TransportKind::Tailscale | TransportKind::Tunnel => {
            let t = open_direct_ws(candidate.kind, &candidate.url, config.direct_connect_timeout)
                .await?;
            Ok((t, true))
        }
        TransportKind::Relay => {
            let Some(room_id) = relay_room_id.filter(|s| !s.trim().is_empty()) else {
                return Err(RouteOpenError::Skipped(
                    "relay route skipped: missing relay_room_id".to_owned(),
                ));
            };
            let Some(room_token) = relay_room_token.filter(|b| !b.is_empty()) else {
                return Err(RouteOpenError::Skipped(
                    "relay route skipped: missing relay room token".to_owned(),
                ));
            };
            open_relay_ws(
                &candidate.url,
                room_id,
                room_token,
                config.relay_connect_timeout,
                config.relay_heartbeat_interval,
                keep_relay_waiting,
            )
            .await
        }
    }
}

async fn open_direct_ws(
    kind: TransportKind,
    url: &str,
    connect_timeout: Duration,
) -> Result<LogicalTransport, RouteOpenError> {
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));

    let (ws_stream, _) = tokio::time::timeout(
        connect_timeout,
        tokio_tungstenite::connect_async_with_config(url, Some(ws_config), true),
    )
    .await
    .map_err(|_| RouteOpenError::Failed(format!("connect timeout after {connect_timeout:?}")))?
    .map_err(|err| RouteOpenError::Failed(err.to_string()))?;

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (inbound_tx, inbound_rx) = mpsc::channel::<TransportFrame>(TRANSPORT_QUEUE_CAPACITY);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Vec<u8>>(TRANSPORT_QUEUE_CAPACITY);
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let driver_task = tokio::spawn(async move {
        let mut close_reason: Option<String> = None;
        loop {
            tokio::select! {
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = ws_sink.send(Message::Close(None)).await;
                        break;
                    }
                }
                maybe_out = outbound_rx.recv() => {
                    let Some(bytes) = maybe_out else {
                        let _ = ws_sink.send(Message::Close(None)).await;
                        break;
                    };
                    if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                        close_reason = Some("websocket write failed".to_owned());
                        // Drain any already-buffered inbound frames (e.g. `HostShuttingDown`)
                        // that the peer transmitted right before closing the socket.
                        for _ in 0..16 {
                            match tokio::time::timeout(Duration::from_millis(25), ws_source.next()).await {
                                Ok(Some(Ok(Message::Binary(data)))) if data.len() <= MAX_FRAME_BYTES => {
                                    if inbound_tx.send(TransportFrame::Payload(data.to_vec())).await.is_err() {
                                        break;
                                    }
                                }
                                _ => break,
                            }
                        }
                        break;
                    }
                }
                maybe_in = ws_source.next() => {
                    match maybe_in {
                        Some(Ok(Message::Binary(data))) => {
                            if data.len() > MAX_FRAME_BYTES {
                                close_reason = Some("incoming frame exceeds 8 MiB limit".to_owned());
                                break;
                            }
                            if inbound_tx.send(TransportFrame::Payload(data.to_vec())).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Text(_))) => {
                            // Strictly binary-only framing: reject plaintext downgrade attempts.
                            close_reason = Some("unexpected text frame on binary E2EE transport".to_owned());
                            break;
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            if ws_sink.send(Message::Pong(payload)).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Pong(_))) => {}
                        Some(Ok(Message::Close(_))) | None => {
                            break;
                        }
                        Some(Err(err)) => {
                            close_reason = Some(err.to_string());
                            break;
                        }
                        Some(Ok(_)) => {}
                    }
                }
            }
        }
        let _ = inbound_tx.send(TransportFrame::Closed(close_reason)).await;
    });

    Ok(LogicalTransport {
        kind,
        endpoint_url: url.to_owned(),
        inbound_rx,
        outbound_tx,
        shutdown_tx: Some(shutdown_tx),
        driver_task: Some(driver_task),
    })
}

async fn open_relay_ws(
    url: &str,
    room_id: &str,
    room_token: &[u8],
    connect_timeout: Duration,
    heartbeat_interval: Duration,
    keep_waiting: bool,
) -> Result<(LogicalTransport, bool), RouteOpenError> {
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));

    let (ws_stream, _) = tokio::time::timeout(
        connect_timeout,
        tokio_tungstenite::connect_async_with_config(url, Some(ws_config), true),
    )
    .await
    .map_err(|_| RouteOpenError::Failed(format!("relay connect timeout after {connect_timeout:?}")))?
    .map_err(|err| RouteOpenError::Failed(err.to_string()))?;

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    // Authenticate into the stateless relay room as `RelayRole::Client`.
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce)
        .map_err(|err| RouteOpenError::Failed(format!("rng failure: {err}")))?;
    let register = RelayRegister::build(
        room_token,
        room_id,
        RelayRole::Client,
        None,
        0,
        unix_now_secs(),
        B64_STD.encode(nonce),
    )
    .map_err(|err| RouteOpenError::Failed(format!("relay register build failed: {err}")))?;
    let register_bytes = RelayFrame::Register(register)
        .encode()
        .map_err(|err| RouteOpenError::Failed(format!("relay register encode failed: {err}")))?;

    tokio::time::timeout(
        connect_timeout,
        ws_sink.send(Message::Binary(register_bytes.into())),
    )
    .await
    .map_err(|_| RouteOpenError::Failed("relay register send timed out".to_owned()))?
    .map_err(|err| RouteOpenError::Failed(format!("relay register send failed: {err}")))?;

    let reg_deadline = tokio::time::Instant::now() + connect_timeout;
    let registered = loop {
        match tokio::time::timeout_at(reg_deadline, ws_source.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => {
                break RelayFrame::decode(&bytes)
                    .map_err(|err| RouteOpenError::Failed(err.to_string()))?;
            }
            Ok(Some(Ok(Message::Ping(payload)))) => {
                let _ =
                    tokio::time::timeout_at(reg_deadline, ws_sink.send(Message::Pong(payload)))
                        .await;
            }
            Ok(Some(Ok(Message::Pong(_) | Message::Frame(_)))) => {}
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => {
                return Err(RouteOpenError::Failed(
                    "relay closed connection before registration confirmation".to_owned(),
                ));
            }
            Ok(Some(Err(err))) => {
                return Err(RouteOpenError::Failed(format!(
                    "relay registration read failed: {err}"
                )));
            }
            Ok(Some(Ok(_))) => {
                return Err(RouteOpenError::Failed(
                    "relay returned non-binary registration response".to_owned(),
                ));
            }
            Err(_) => {
                return Err(RouteOpenError::Failed(
                    "relay registration timed out".to_owned(),
                ));
            }
        }
    };

    let (assigned_conn_id, host_online) = match registered {
        RelayFrame::Registered(reg) => {
            if !reg.host_online && !keep_waiting {
                let _ = ws_sink.send(Message::Close(None)).await;
                return Err(RouteOpenError::HostOffline(
                    "desktop host is not connected to the relay room".to_owned(),
                ));
            }
            (reg.conn_id, reg.host_online)
        }
        RelayFrame::Error {
            code: RelayErrorCode::ProtocolVersionMismatch,
            message,
        } => {
            let _ = ws_sink.send(Message::Close(None)).await;
            return Err(RouteOpenError::ProtocolVersionMismatch(message));
        }
        RelayFrame::Error {
            code: RelayErrorCode::HostOffline,
            message,
        } => {
            let _ = ws_sink.send(Message::Close(None)).await;
            return Err(RouteOpenError::HostOffline(message));
        }
        RelayFrame::Error { code, message } => {
            let _ = ws_sink.send(Message::Close(None)).await;
            return Err(RouteOpenError::Failed(format!(
                "relay rejected client ({code:?}): {message}"
            )));
        }
        other => {
            let _ = ws_sink.send(Message::Close(None)).await;
            return Err(RouteOpenError::Failed(format!(
                "unexpected first relay frame: {other:?}"
            )));
        }
    };

    let (inbound_tx, inbound_rx) = mpsc::channel::<TransportFrame>(TRANSPORT_QUEUE_CAPACITY);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Vec<u8>>(TRANSPORT_QUEUE_CAPACITY);
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    const MAX_UNANSWERED_RELAY_PINGS: u32 = 2;
    let write_timeout = connect_timeout.clamp(Duration::from_secs(1), Duration::from_secs(10));

    let driver_task = tokio::spawn(async move {
        let mut heartbeat = tokio::time::interval(heartbeat_interval);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        heartbeat.tick().await; // consume immediate tick

        let mut sent_terminal = false;
        let mut close_reason: Option<String> = None;
        let mut unanswered_relay_pings: u32 = 0;

        loop {
            tokio::select! {
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = tokio::time::timeout(
                            Duration::from_millis(250),
                            ws_sink.send(Message::Close(None)),
                        )
                        .await;
                        break;
                    }
                }
                _ = heartbeat.tick() => {
                    if unanswered_relay_pings >= MAX_UNANSWERED_RELAY_PINGS {
                        close_reason = Some("relay heartbeat timeout".to_owned());
                        let _ = tokio::time::timeout(
                            Duration::from_millis(250),
                            ws_sink.send(Message::Close(None)),
                        )
                        .await;
                        break;
                    }
                    unanswered_relay_pings = unanswered_relay_pings.saturating_add(1);
                    let ping = RelayFrame::Ping { timestamp: unix_now_secs() };
                    if let Ok(encoded) = ping.encode() {
                        if !matches!(
                            tokio::time::timeout(
                                write_timeout,
                                ws_sink.send(Message::Binary(encoded.into())),
                            )
                            .await,
                            Ok(Ok(()))
                        ) {
                            close_reason = Some("relay heartbeat send failed".to_owned());
                            break;
                        }
                    }
                }
                maybe_out = outbound_rx.recv() => {
                    let Some(payload) = maybe_out else {
                        let _ = tokio::time::timeout(
                            Duration::from_millis(250),
                            ws_sink.send(Message::Close(None)),
                        )
                        .await;
                        break;
                    };
                    let forward = RelayFrame::Forward {
                        conn_id: assigned_conn_id.clone(),
                        payload,
                    };
                    match forward.encode() {
                        Ok(encoded) => {
                            if !matches!(
                                tokio::time::timeout(
                                    write_timeout,
                                    ws_sink.send(Message::Binary(encoded.into())),
                                )
                                .await,
                                Ok(Ok(()))
                            ) {
                                close_reason = Some("relay forward write failed".to_owned());
                                for _ in 0..16 {
                                    match tokio::time::timeout(Duration::from_millis(25), ws_source.next()).await {
                                        Ok(Some(Ok(Message::Binary(data)))) => {
                                            match RelayFrame::decode(&data) {
                                                Ok(RelayFrame::Forward { payload, .. }) => {
                                                    if inbound_tx.send(TransportFrame::Payload(payload)).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                Ok(RelayFrame::HostOffline { reason, .. })
                                                | Ok(RelayFrame::Error {
                                                    code: RelayErrorCode::HostOffline,
                                                    message: reason,
                                                }) => {
                                                    let _ = inbound_tx.send(TransportFrame::HostOffline(reason)).await;
                                                    sent_terminal = true;
                                                    break;
                                                }
                                                _ => {}
                                            }
                                        }
                                        _ => break,
                                    }
                                }
                                break;
                            }
                        }
                        Err(err) => {
                            close_reason = Some(err.to_string());
                            break;
                        }
                    }
                }
                maybe_in = ws_source.next() => {
                    match maybe_in {
                        Some(Ok(Message::Binary(data))) => {
                            match RelayFrame::decode(&data) {
                                Ok(frame) => {
                                    unanswered_relay_pings = 0;
                                    match frame {
                                        RelayFrame::Forward { payload, .. } => {
                                            if inbound_tx.send(TransportFrame::Payload(payload)).await.is_err() {
                                                break;
                                            }
                                        }
                                        RelayFrame::HostOffline { reason, .. } => {
                                            if inbound_tx.send(TransportFrame::HostOffline(reason)).await.is_err() {
                                                break;
                                            }
                                            if !keep_waiting {
                                                sent_terminal = true;
                                                break;
                                            }
                                        }
                                        RelayFrame::HostOnline { .. } => {
                                            if inbound_tx.send(TransportFrame::HostOnline).await.is_err() {
                                                break;
                                            }
                                        }
                                        RelayFrame::Ping { timestamp } => {
                                            if let Ok(pong) = (RelayFrame::Pong { timestamp }).encode() {
                                                if !matches!(
                                                    tokio::time::timeout(
                                                        write_timeout,
                                                        ws_sink.send(Message::Binary(pong.into())),
                                                    )
                                                    .await,
                                                    Ok(Ok(()))
                                                ) {
                                                    break;
                                                }
                                            }
                                        }
                                        RelayFrame::Pong { .. } => {}
                                        RelayFrame::Error { code: RelayErrorCode::HostOffline, message } => {
                                            if inbound_tx.send(TransportFrame::HostOffline(message)).await.is_err() {
                                                break;
                                            }
                                            if !keep_waiting {
                                                sent_terminal = true;
                                                break;
                                            }
                                        }
                                        RelayFrame::Error { code, message } => {
                                            close_reason = Some(format!("relay error ({code:?}): {message}"));
                                            break;
                                        }
                                        _ => {}
                                    }
                                }
                                Err(err) => {
                                    close_reason = Some(format!("malformed relay frame: {err}"));
                                    break;
                                }
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            if !matches!(
                                tokio::time::timeout(
                                    write_timeout,
                                    ws_sink.send(Message::Pong(payload)),
                                )
                                .await,
                                Ok(Ok(()))
                            ) {
                                break;
                            }
                        }
                        Some(Ok(Message::Pong(_))) => {}
                        Some(Ok(Message::Close(_))) | None => {
                            break;
                        }
                        Some(Err(err)) => {
                            close_reason = Some(err.to_string());
                            break;
                        }
                        Some(Ok(_)) => {}
                    }
                }
            }
        }

        if !sent_terminal {
            let _ = inbound_tx.send(TransportFrame::Closed(close_reason)).await;
        }
    });

    Ok((
        LogicalTransport {
            kind: TransportKind::Relay,
            endpoint_url: url.to_owned(),
            inbound_rx,
            outbound_tx,
            shutdown_tx: Some(shutdown_tx),
            driver_task: Some(driver_task),
        },
        host_online,
    ))
}

async fn recv_handshake_message(
    transport: &mut LogicalTransport,
    timeout: Duration,
) -> Result<HandshakeMessage, HandshakeRecvError> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let frame = tokio::time::timeout_at(deadline, transport.recv())
            .await
            .map_err(|_| HandshakeRecvError::Failed("handshake response timeout".to_owned()))?;
        match frame {
            Some(TransportFrame::Payload(bytes)) => {
                if transport.kind() == TransportKind::Tunnel
                    && matches!(
                        RelayFrame::decode(&bytes),
                        Ok(RelayFrame::Error {
                            code: RelayErrorCode::ProtocolError,
                            ..
                        })
                    )
                {
                    return Err(HandshakeRecvError::RelayAsTunnel);
                }
                let msg = serde_json::from_slice::<HandshakeMessage>(&bytes).map_err(|err| {
                    HandshakeRecvError::Failed(format!("invalid handshake JSON: {err}"))
                })?;
                return Ok(msg);
            }
            Some(TransportFrame::HostOffline(reason)) => {
                return Err(HandshakeRecvError::HostOffline(reason));
            }
            Some(TransportFrame::HostOnline) => continue,
            Some(TransportFrame::Closed(reason)) => {
                return Err(HandshakeRecvError::Failed(
                    reason.unwrap_or_else(|| "transport closed during handshake".to_owned()),
                ));
            }
            None => {
                return Err(HandshakeRecvError::Failed(
                    "transport channel closed during handshake".to_owned(),
                ));
            }
        }
    }
}

async fn perform_client_handshake(
    transport: &mut LogicalTransport,
    device_identity: &IdentityKeyPair,
    expected_host_pubkey: &PublicIdentity,
    now: u64,
    timeout: Duration,
) -> Result<(SessionCipher, HandshakeOutcome), HandshakeStepError> {
    let (client_hs, client_hello) =
        ClientHandshake::initiate(device_identity.clone(), expected_host_pubkey.clone(), now)
            .map_err(|err| HandshakeStepError::CryptoFailed(err.to_string()))?;

    let hello_bytes = serde_json::to_vec(&HandshakeMessage::ClientHello(client_hello))
        .map_err(|err| HandshakeStepError::CryptoFailed(err.to_string()))?;
    transport
        .send(hello_bytes)
        .await
        .map_err(|err| HandshakeStepError::Transient(err.to_string()))?;

    let reply = match recv_handshake_message(transport, timeout).await {
        Ok(msg) => msg,
        Err(HandshakeRecvError::RelayAsTunnel) => {
            return Err(HandshakeStepError::Transient(
                TransportError::RelayAsTunnel.to_string(),
            ));
        }
        Err(HandshakeRecvError::HostOffline(reason)) => {
            return Err(HandshakeStepError::HostOffline(reason));
        }
        Err(HandshakeRecvError::Failed(reason)) => {
            return Err(HandshakeStepError::Transient(reason));
        }
    };

    match reply {
        HandshakeMessage::ServerHello(server_hello) => {
            let (client_finish, cipher, outcome) = client_hs
                .process_server_hello(&server_hello)
                .map_err(|err| match err {
                    ProtocolError::ProtocolVersionMismatch { .. } => {
                        HandshakeStepError::ProtocolVersionMismatch(err.to_string())
                    }
                    other => HandshakeStepError::CryptoFailed(other.to_string()),
                })?;
            let finish_bytes = serde_json::to_vec(&HandshakeMessage::ClientFinish(client_finish))
                .map_err(|err| HandshakeStepError::CryptoFailed(err.to_string()))?;
            transport
                .send(finish_bytes)
                .await
                .map_err(|err| HandshakeStepError::Transient(err.to_string()))?;
            Ok((cipher, outcome))
        }
        HandshakeMessage::Reject { error } => match error.code {
            ErrorCode::ProtocolVersionMismatch => {
                Err(HandshakeStepError::ProtocolVersionMismatch(error.message))
            }
            ErrorCode::ServiceDisabled => Err(HandshakeStepError::HostOffline(error.message)),
            ErrorCode::DeviceRevoked => Err(HandshakeStepError::DeviceRevoked(error.message)),
            _ => Err(HandshakeStepError::Rejected(error)),
        },
        other => Err(HandshakeStepError::CryptoFailed(format!(
            "unexpected handshake reply: {other:?}"
        ))),
    }
}

fn decode_optional_relay_token(
    token_b64: Option<&str>,
) -> Result<Option<Zeroizing<Vec<u8>>>, TransportError> {
    let Some(raw) = token_b64 else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bytes = B64_STD
        .decode(trimmed)
        .map_err(|err| TransportError::InvalidPairingUri(format!("invalid relay token: {err}")))?;
    Ok(Some(Zeroizing::new(bytes)))
}

fn merge_paired_endpoints(
    response_endpoints: &[EndpointCandidate],
    ticket_endpoints: &[EndpointCandidate],
    working_candidate: &EndpointCandidate,
) -> Vec<EndpointCandidate> {
    let mut combined = if response_endpoints.is_empty() {
        ticket_endpoints.to_vec()
    } else {
        response_endpoints.to_vec()
    };
    if !combined
        .iter()
        .any(|ep| ep.kind == working_candidate.kind && ep.url == working_candidate.url)
    {
        combined.push(working_candidate.clone());
    }
    // Preserve any relay endpoint advertised in the ticket if response omitted it.
    for ep in ticket_endpoints {
        if ep.kind == TransportKind::Relay
            && !combined
                .iter()
                .any(|existing| existing.kind == TransportKind::Relay && existing.url == ep.url)
        {
            combined.push(ep.clone());
        }
    }
    prioritize_endpoints(&combined)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prioritizes_endpoints_lan_tailscale_tunnel_relay_and_deduplicates() {
        let input = vec![
            EndpointCandidate::new(TransportKind::Relay, "wss://relay.example.com/ws"),
            EndpointCandidate::new(TransportKind::Tunnel, "wss://cliora.example.com/ws"),
            EndpointCandidate::new(TransportKind::Tailscale, "ws://100.88.1.2:37219/ws"),
            EndpointCandidate::new(TransportKind::Lan, "ws://192.168.1.50:37219/ws"),
            EndpointCandidate::new(TransportKind::Lan, "ws://192.168.1.50:37219/ws"),
        ];
        let ordered = prioritize_endpoints(&input);
        let kinds: Vec<TransportKind> = ordered.iter().map(|ep| ep.kind).collect();
        assert_eq!(
            kinds,
            vec![
                TransportKind::Lan,
                TransportKind::Tailscale,
                TransportKind::Tunnel,
                TransportKind::Relay,
            ]
        );
    }

    #[test]
    fn inspect_pairing_uri_accepts_both_native_uri_and_web_hash_url() {
        let host_kp = IdentityKeyPair::generate().expect("host identity");
        let now = 1_700_000_000;
        let ticket = PairingTicket::issue(
            &host_kp,
            "Studio Desktop",
            vec![EndpointCandidate::new(
                TransportKind::Lan,
                "ws://192.168.1.50:37219/ws",
            )],
            None,
            None,
            now,
            300,
        )
        .expect("issue ticket");

        let native_uri = ticket.encode_uri().expect("encode uri");
        let payload = ticket.encode_base64url().expect("encode base64url");
        let web_url = format!(
            "https://studio.trycloudflare.com/#pair={payload}&session=acp-123&kind=acp"
        );

        let native_preview = inspect_pairing_uri(&native_uri, now + 10).expect("inspect native");
        let web_preview = inspect_pairing_uri(&web_url, now + 10).expect("inspect web");
        assert_eq!(native_preview, web_preview);
        assert_eq!(web_preview.host_name, "Studio Desktop");
        assert_eq!(web_preview.ticket_id, ticket.ticket_id);
    }

    #[tokio::test]
    async fn open_relay_ws_skips_register_ws_ping_and_closes_on_unanswered_pings_in_waiting_room() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock relay");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "native-wait-room";
        let token = b"native-relay-secret-token-32bytes";

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let mut ws = tokio_tungstenite::accept_async(stream).await.expect("ws");

            // Consume Register frame.
            let Some(Ok(Message::Binary(reg_bytes))) = ws.next().await else {
                panic!("expected Register");
            };
            assert!(matches!(
                RelayFrame::decode(&reg_bytes).expect("decode Register"),
                RelayFrame::Register(_)
            ));

            // Send WS Ping + Pong before Registered (host_online = false -> waiting room).
            ws.send(Message::Ping(vec![7, 8].into())).await.unwrap();
            ws.send(Message::Pong(vec![9].into())).await.unwrap();
            let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                room_id: room_id.to_owned(),
                role: RelayRole::Client,
                conn_id: "client-wait-1".to_owned(),
                host_online: false,
            });
            ws.send(Message::Binary(ack.encode().unwrap().into()))
                .await
                .unwrap();

            // Answer the 1st RelayFrame::Ping with Pong (resets counter), then silently blackhole
            // subsequent Pings (even while sending WS-level Ping frames) until client closes.
            let mut answered_first_ping = false;
            let mut ws_ping_tick = tokio::time::interval(Duration::from_millis(20));
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            let mut received_pings = 0usize;
            while tokio::time::Instant::now() < deadline {
                tokio::select! {
                    _ = ws_ping_tick.tick() => {
                        if ws.send(Message::Ping(vec![1].into())).await.is_err() {
                            break;
                        }
                    }
                    msg = ws.next() => {
                        match msg {
                            Some(Ok(Message::Binary(bytes))) => {
                                if let Ok(RelayFrame::Ping { timestamp }) = RelayFrame::decode(&bytes) {
                                    received_pings += 1;
                                    if !answered_first_ping {
                                        answered_first_ping = true;
                                        let pong = RelayFrame::Pong { timestamp }.encode().unwrap();
                                        let _ = ws.send(Message::Binary(pong.into())).await;
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            _ => {}
                        }
                    }
                }
            }
            received_pings
        });

        let (mut transport, host_online) = open_relay_ws(
            &ws_url,
            room_id,
            token,
            Duration::from_secs(2),
            Duration::from_millis(45),
            true,
        )
        .await
        .expect("open_relay_ws in waiting room should succeed despite pre-register WS Ping");
        assert!(!host_online);

        // First ping gets Pong -> stays alive; next two pings are unanswered -> closes with timeout.
        let closed = tokio::time::timeout(Duration::from_secs(2), transport.recv())
            .await
            .expect("waiting room transport must detect dead relay via Pong timeout");
        match closed {
            Some(TransportFrame::Closed(Some(reason))) => {
                assert_eq!(reason, "relay heartbeat timeout");
            }
            other => panic!("expected Closed(relay heartbeat timeout), got {other:?}"),
        }

        let ping_count = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server join timeout")
            .expect("server panicked");
        assert!(
            ping_count >= 3,
            "expected at least 3 pings (1 answered + 2 unanswered), got {ping_count}"
        );
    }
}
