//! Local network endpoint discovery and route candidate builder (R1, R2, ADR-3).
//!
//! Prioritizes direct LAN -> Tailscale (`100.64.0.0/10`) -> custom external Tunnel -> Self-Hosted Relay.

use std::collections::BTreeSet;
use std::net::{Ipv4Addr, UdpSocket};

use mobile_protocol::{EndpointCandidate, TransportKind};

use crate::mobile_remote::storage::MobileRemoteConfig;

/// Classify an IPv4 address as Tailscale/CGNAT (`100.64.0.0/10`), private LAN (RFC 1918), or ignored.
pub fn classify_ipv4(ip: Ipv4Addr) -> Option<TransportKind> {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() {
        return None;
    }
    let octets = ip.octets();
    // Tailscale / CGNAT range: 100.64.0.0/10 (100.64.0.0 – 100.127.255.255)
    if octets[0] == 100 && (64..=127).contains(&octets[1]) {
        return Some(TransportKind::Tailscale);
    }
    // RFC 1918 private LAN ranges
    if octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
    {
        return Some(TransportKind::Lan);
    }
    None
}

/// Detect local LAN and Tailscale IPv4 addresses available on this desktop machine.
pub fn discover_local_ipv4s() -> Vec<(TransportKind, Ipv4Addr)> {
    let mut found = BTreeSet::new();

    // Primary outbound route probe (no packets sent; kernel selects source interface IP).
    for target in [
        "192.0.2.1:80",
        "100.100.100.100:80",
        "100.64.0.1:80",
        "10.255.255.1:80",
    ] {
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
            if socket.connect(target).is_ok() {
                if let Ok(std::net::SocketAddr::V4(addr)) = socket.local_addr() {
                    let ip = *addr.ip();
                    if let Some(kind) = classify_ipv4(ip) {
                        found.insert((kind, ip));
                    }
                }
            }
        }
    }

    // Linux `/proc/net/fib_trie` local host addresses (captures both LAN and Tailscale interfaces).
    #[cfg(target_os = "linux")]
    if let Ok(content) = std::fs::read_to_string("/proc/net/fib_trie") {
        let mut prev_ip: Option<Ipv4Addr> = None;
        for line in content.lines() {
            let trimmed = line.trim();
            if let Some(ip_str) = trimmed.strip_prefix("|-- ") {
                prev_ip = ip_str.trim().parse::<Ipv4Addr>().ok();
            } else if trimmed.contains("/32 host LOCAL") {
                if let Some(ip) = prev_ip.take() {
                    if let Some(kind) = classify_ipv4(ip) {
                        found.insert((kind, ip));
                    }
                }
            }
        }
    }

    found.into_iter().collect()
}

/// Normalize a user-supplied HTTP/HTTPS/WS/WSS URL to a WebSocket endpoint ending in `/ws` if path is empty.
pub fn normalize_ws_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    let target_scheme = match parsed.scheme() {
        "http" => "ws",
        "https" => "wss",
        "ws" => "ws",
        "wss" => "wss",
        _ => return None,
    };
    let _ = parsed.set_scheme(target_scheme);
    if parsed.path().is_empty() || parsed.path() == "/" {
        parsed.set_path("/ws");
    }
    Some(parsed.to_string())
}

/// Convert an HTTP/HTTPS/WS/WSS endpoint URL into its normalized HTTP(S) base origin/path
/// suitable for Web/PWA QR URLs and `/healthz` probes (strips trailing `/ws` and `/`).
pub fn ws_url_to_http_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    let target_scheme = match parsed.scheme() {
        "ws" | "http" => "http",
        "wss" | "https" => "https",
        _ => return None,
    };
    let _ = parsed.set_scheme(target_scheme);
    parsed.set_query(None);
    parsed.set_fragment(None);
    let stripped = parsed
        .path()
        .trim_end_matches('/')
        .strip_suffix("/ws")
        .unwrap_or_else(|| parsed.path().trim_end_matches('/'))
        .to_owned();
    if stripped.is_empty() {
        parsed.set_path("");
    } else {
        parsed.set_path(&stripped);
    }
    Some(parsed.to_string().trim_end_matches('/').to_owned())
}

/// Build the prioritized endpoint candidate list advertised in pairing tickets and desktop status.
pub fn build_endpoint_candidates(
    config: &MobileRemoteConfig,
    bound_port: Option<u16>,
) -> Vec<EndpointCandidate> {
    build_endpoint_candidates_with_tunnel(config, bound_port, None)
}

/// Build the prioritized endpoint candidate list, merging an optional active `cloudflared` quick tunnel.
pub fn build_endpoint_candidates_with_tunnel(
    config: &MobileRemoteConfig,
    bound_port: Option<u16>,
    quick_tunnel_url: Option<&str>,
) -> Vec<EndpointCandidate> {
    let port = bound_port.unwrap_or(config.bind_port);
    let mut endpoints = Vec::new();
    let mut seen = BTreeSet::new();

    for (kind, ip) in discover_local_ipv4s() {
        let url = format!("ws://{ip}:{port}/ws");
        if seen.insert(url.clone()) {
            endpoints.push(EndpointCandidate::new(kind, url));
        }
    }

    // Always include localhost fallback if no LAN/Tailscale IP was discovered (e.g., isolated VM/CI).
    if endpoints.is_empty() {
        let url = format!("ws://127.0.0.1:{port}/ws");
        seen.insert(url.clone());
        endpoints.push(EndpointCandidate::new(TransportKind::Lan, url));
    }

    if let Some(qt_url) = quick_tunnel_url.and_then(normalize_ws_url) {
        if seen.insert(qt_url.clone()) {
            endpoints.push(EndpointCandidate {
                kind: TransportKind::Tunnel,
                url: qt_url,
                priority: TransportKind::Tunnel.default_priority().saturating_sub(2),
            });
        }
    }

    if let Some(tunnel_ws) = normalize_ws_url(&config.tunnel_url) {
        if seen.insert(tunnel_ws.clone()) {
            endpoints.push(EndpointCandidate::new(TransportKind::Tunnel, tunnel_ws));
        }
    }

    if config.has_relay_token && !config.relay_room_id.trim().is_empty() {
        if let Some(relay_ws) = normalize_ws_url(&config.relay_url) {
            if seen.insert(relay_ws.clone()) {
                endpoints.push(EndpointCandidate::new(TransportKind::Relay, relay_ws));
            }
        }
    }

    endpoints.sort_by_key(|ep| (ep.priority, ep.url.clone()));
    endpoints
}

fn is_loopback_endpoint(url_str: &str) -> bool {
    url::Url::parse(url_str)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .is_some_and(|host| host == "127.0.0.1" || host == "localhost" || host == "::1")
}

/// Choose the most user-reachable HTTP(S) base URL for the phone camera Web/PWA `#pair=...` QR code.
///
/// Priority:
/// 1. Active `cloudflared` quick tunnel (`https://*.trycloudflare.com`)
/// 2. Configured HTTPS tunnel (`wss://...` -> `https://...`)
/// 3. Non-loopback LAN endpoint (`http://<lan-ip>:<port>`)
/// 4. Tailscale endpoint (`http://<tailscale-ip>:<port>`)
/// 5. Any other configured tunnel endpoint
/// 6. Self-hosted Relay origin (if configured)
/// 7. `http://127.0.0.1:<port>` fallback
pub fn select_best_web_base_url(
    endpoints: &[EndpointCandidate],
    bound_port: u16,
    quick_tunnel_url: Option<&str>,
) -> String {
    if let Some(base) = quick_tunnel_url.and_then(ws_url_to_http_base) {
        return base;
    }
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| ep.kind == TransportKind::Tunnel && ep.url.starts_with("wss://"))
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| ep.kind == TransportKind::Lan && !is_loopback_endpoint(&ep.url))
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| ep.kind == TransportKind::Tailscale)
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| ep.kind == TransportKind::Tunnel)
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| ep.kind == TransportKind::Relay)
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    format!("http://127.0.0.1:{bound_port}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_lan_tailscale_and_rejects_loopback() {
        assert_eq!(
            classify_ipv4(Ipv4Addr::new(192, 168, 1, 20)),
            Some(TransportKind::Lan)
        );
        assert_eq!(
            classify_ipv4(Ipv4Addr::new(10, 0, 0, 5)),
            Some(TransportKind::Lan)
        );
        assert_eq!(
            classify_ipv4(Ipv4Addr::new(100, 101, 22, 9)),
            Some(TransportKind::Tailscale)
        );
        assert_eq!(classify_ipv4(Ipv4Addr::LOCALHOST), None);
        assert_eq!(classify_ipv4(Ipv4Addr::new(8, 8, 8, 8)), None);
    }

    #[test]
    fn normalizes_http_urls_to_ws_endpoints() {
        assert_eq!(
            normalize_ws_url("https://relay.example.com"),
            Some("wss://relay.example.com/ws".to_owned())
        );
        assert_eq!(
            normalize_ws_url("http://127.0.0.1:8787/custom"),
            Some("ws://127.0.0.1:8787/custom".to_owned())
        );
        assert_eq!(normalize_ws_url("ftp://bad"), None);
    }

    #[test]
    fn converts_ws_to_http_base_and_selects_best_web_origin() {
        assert_eq!(
            ws_url_to_http_base("ws://192.168.1.20:37219/ws"),
            Some("http://192.168.1.20:37219".to_owned())
        );
        assert_eq!(
            ws_url_to_http_base("wss://demo.trycloudflare.com/ws"),
            Some("https://demo.trycloudflare.com".to_owned())
        );
        assert_eq!(
            ws_url_to_http_base("https://relay.example.com/sub/ws"),
            Some("https://relay.example.com/sub".to_owned())
        );

        let lan_only = vec![EndpointCandidate::new(
            TransportKind::Lan,
            "ws://192.168.1.50:37219/ws",
        )];
        assert_eq!(
            select_best_web_base_url(&lan_only, 37219, None),
            "http://192.168.1.50:37219"
        );
        assert_eq!(
            select_best_web_base_url(&lan_only, 37219, Some("https://qt.trycloudflare.com")),
            "https://qt.trycloudflare.com"
        );

        let loopback_and_ts = vec![
            EndpointCandidate::new(TransportKind::Lan, "ws://127.0.0.1:37219/ws"),
            EndpointCandidate::new(TransportKind::Tailscale, "ws://100.88.1.2:37219/ws"),
        ];
        assert_eq!(
            select_best_web_base_url(&loopback_and_ts, 37219, None),
            "http://100.88.1.2:37219"
        );
    }
}
