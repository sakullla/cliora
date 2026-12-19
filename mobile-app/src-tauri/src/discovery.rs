//! Native mobile LAN mDNS discovery & paired-host IP-drift route update (R8, R18).
//!
//! Security invariants:
//! - Listens for `_cliora-remote._tcp.local.` announcements carrying ONLY desensitized
//!   `hostName`, short `hostId`, LAN IPv4, and port.
//! - Matches discovered hosts strictly against ALREADY paired `HostProfileSummary` records
//!   by `hostId` fingerprint prefix so IP-drift can be repaired with 1-click.
//! - Unpaired/unknown hosts are surfaced as `isPaired: false` and can NEVER bypass QR/short-code
//!   cryptographic pairing.
//! - Silently returns an empty list if LAN multicast is unavailable or blocked.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::time::{Duration, Instant};

use mobile_protocol::{
    decode_host_announcement, encode_ptr_query, EndpointCandidate, MdnsHostRecord, TransportKind,
    MDNS_MULTICAST_V4, MDNS_PORT,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};

use crate::storage::HostProfileSummary;

const DEFAULT_DISCOVERY_TIMEOUT_MS: u64 = 1000;
const MIN_DISCOVERY_TIMEOUT_MS: u64 = 200;
const MAX_DISCOVERY_TIMEOUT_MS: u64 = 2500;

/// One Cliora desktop host discovered on the local network via mDNS (R8).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanHost {
    pub host_id: String,
    pub host_name: String,
    pub ip: String,
    pub port: u16,
    pub ws_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_host_id: Option<String>,
    pub is_paired: bool,
    pub ip_changed: bool,
}

/// Match raw mDNS records against already-paired hosts to flag IP-drift candidates.
///
/// Unknown hosts always return `is_paired: false`, `matched_host_id: None`, `ip_changed: false`.
pub fn match_discovered_hosts(
    records: Vec<MdnsHostRecord>,
    paired_hosts: &[HostProfileSummary],
) -> Vec<DiscoveredLanHost> {
    let mut dedup: BTreeMap<(String, String, u16), MdnsHostRecord> = BTreeMap::new();
    for rec in records {
        let key = (rec.short_host_id.clone(), rec.ip.to_string(), rec.port);
        dedup.entry(key).or_insert(rec);
    }

    let mut out = Vec::with_capacity(dedup.len());
    for rec in dedup.into_values() {
        let ws_url = format!("ws://{}:{}/ws", rec.ip, rec.port);
        let matched = paired_hosts
            .iter()
            .find(|host| rec.matches_host_id(&host.host_id));
        let (matched_host_id, is_paired, ip_changed) = match matched {
            Some(host) => {
                let already_has_route = host.endpoints.iter().any(|ep| ep.url == ws_url);
                (Some(host.host_id.clone()), true, !already_has_route)
            }
            None => (None, false, false),
        };
        out.push(DiscoveredLanHost {
            host_id: rec.short_host_id,
            host_name: rec.host_name,
            ip: rec.ip.to_string(),
            port: rec.port,
            ws_url,
            matched_host_id,
            is_paired,
            ip_changed,
        });
    }

    // Paired hosts with drifted IP first, then paired unchanged, then unpaired.
    out.sort_by_key(|item| (!item.is_paired, !item.ip_changed, item.host_name.clone()));
    out
}

/// Build an updated endpoint list for an already-paired host with the newly discovered LAN URL
/// prioritized first while preserving existing Tailscale/Tunnel/Relay routes.
pub fn apply_lan_route_update(
    existing: &[EndpointCandidate],
    new_ws_url: &str,
) -> Result<Vec<EndpointCandidate>, String> {
    let trimmed = new_ws_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "无效的 LAN WebSocket 地址".to_owned())?;
    if !matches!(parsed.scheme(), "ws" | "wss") {
        return Err("LAN 端点必须使用 ws:// 或 wss:// 协议".to_owned());
    }
    let Some(host) = parsed.host_str() else {
        return Err("LAN 端点缺少主机地址".to_owned());
    };
    if host == "127.0.0.1" || host == "localhost" || host == "::1" {
        return Err("拒绝将回环地址作为局域网路由".to_owned());
    }
    let normalized = parsed.to_string();

    let mut next = Vec::with_capacity(existing.len() + 1);
    next.push(EndpointCandidate::new(TransportKind::Lan, normalized.clone()));
    for ep in existing {
        if ep.url != normalized {
            next.push(ep.clone());
        }
    }
    Ok(next)
}

fn bind_discovery_socket() -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(all(unix, not(target_os = "solaris"), not(target_os = "illumos")))]
    {
        let _ = socket.set_reuse_port(true);
    }
    // Bind port 5353 if available; fall back to an ephemeral UDP port for unicast/multicast replies.
    let bind_5353 = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, MDNS_PORT);
    if socket.bind(&SocketAddr::V4(bind_5353).into()).is_err() {
        let ephemeral = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0);
        socket.bind(&SocketAddr::V4(ephemeral).into())?;
    }
    let udp: UdpSocket = socket.into();
    let _ = udp.join_multicast_v4(&MDNS_MULTICAST_V4, &Ipv4Addr::UNSPECIFIED);
    let _ = udp.set_multicast_loop_v4(true);
    udp.set_read_timeout(Some(Duration::from_millis(120)))?;
    Ok(udp)
}

/// Actively query `_cliora-remote._tcp.local.` on the LAN and return matched/unpaired desktop hosts.
///
/// Silently returns an empty list if LAN multicast is unavailable or blocked.
pub fn discover_lan_hosts(
    paired_hosts: &[HostProfileSummary],
    timeout_ms: Option<u64>,
) -> Vec<DiscoveredLanHost> {
    let clamped_ms = timeout_ms
        .unwrap_or(DEFAULT_DISCOVERY_TIMEOUT_MS)
        .clamp(MIN_DISCOVERY_TIMEOUT_MS, MAX_DISCOVERY_TIMEOUT_MS);
    let Ok(udp) = bind_discovery_socket() else {
        return Vec::new();
    };

    let dest = SocketAddrV4::new(MDNS_MULTICAST_V4, MDNS_PORT);
    let query = encode_ptr_query();
    let _ = udp.send_to(&query, dest);

    let deadline = Instant::now() + Duration::from_millis(clamped_ms);
    let mut buf = [0u8; 2048];
    let mut records = Vec::new();

    while Instant::now() < deadline {
        match udp.recv_from(&mut buf) {
            Ok((len, peer)) if len > 0 => {
                let sender_v4 = match peer {
                    SocketAddr::V4(v4) => Some(*v4.ip()),
                    SocketAddr::V6(_) => None,
                };
                if let Some(rec) = decode_host_announcement(&buf[..len], sender_v4) {
                    records.push(rec);
                }
            }
            _ => {}
        }
    }

    match_discovered_hosts(records, paired_hosts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mobile_protocol::DevicePermission;

    fn sample_paired_host(host_id: &str, lan_url: &str) -> HostProfileSummary {
        HostProfileSummary {
            host_id: host_id.to_owned(),
            host_name: "Work Mac".to_owned(),
            host_pubkey_b64: "pub".to_owned(),
            host_fingerprint: "fp".to_owned(),
            permission: DevicePermission::Control,
            allow_persistent_rules: false,
            endpoints: vec![
                EndpointCandidate::new(TransportKind::Lan, lan_url),
                EndpointCandidate::new(TransportKind::Tailscale, "ws://100.88.1.2:37219/ws"),
            ],
            relay_room_id: None,
            has_relay_token: false,
            paired_at: 100,
            last_connected_at: Some(200),
            last_transport: Some(TransportKind::Lan),
            enabled: true,
        }
    }

    #[test]
    fn matches_paired_host_ip_drift_and_keeps_unknown_hosts_unpaired() {
        let paired = vec![sample_paired_host(
            "abcdef0123456789fedcba9876543210",
            "ws://192.168.1.10:37219/ws",
        )];

        let drifted = MdnsHostRecord::new_sanitized(
            "abcdef0123456789",
            "Work Mac",
            Ipv4Addr::new(192, 168, 1, 55),
            37219,
        )
        .unwrap();
        let unknown = MdnsHostRecord::new_sanitized(
            "9999888877776666",
            "Stranger Desktop",
            Ipv4Addr::new(192, 168, 1, 99),
            37219,
        )
        .unwrap();

        let results = match_discovered_hosts(vec![unknown, drifted], &paired);
        assert_eq!(results.len(), 2);

        // Paired drifted host is sorted first.
        assert!(results[0].is_paired);
        assert!(results[0].ip_changed);
        assert_eq!(
            results[0].matched_host_id.as_deref(),
            Some("abcdef0123456789fedcba9876543210")
        );
        assert_eq!(results[0].ws_url, "ws://192.168.1.55:37219/ws");

        // Unknown host NEVER matches or bypasses pairing.
        assert!(!results[1].is_paired);
        assert!(!results[1].ip_changed);
        assert_eq!(results[1].matched_host_id, None);
    }

    #[test]
    fn apply_lan_route_update_prepends_new_lan_and_preserves_other_transports() {
        let existing = vec![
            EndpointCandidate::new(TransportKind::Lan, "ws://192.168.1.10:37219/ws"),
            EndpointCandidate::new(TransportKind::Tailscale, "ws://100.88.1.2:37219/ws"),
        ];
        let updated = apply_lan_route_update(&existing, "ws://192.168.1.55:37219/ws").unwrap();
        assert_eq!(updated.len(), 3);
        assert_eq!(updated[0].url, "ws://192.168.1.55:37219/ws");
        assert_eq!(updated[0].kind, TransportKind::Lan);
        assert!(updated.iter().any(|e| e.kind == TransportKind::Tailscale));

        // Rejects loopback & non-ws schemes.
        assert!(apply_lan_route_update(&existing, "ws://127.0.0.1:37219/ws").is_err());
        assert!(apply_lan_route_update(&existing, "http://192.168.1.55:37219/ws").is_err());
    }
}
