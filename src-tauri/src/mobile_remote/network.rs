//! Local network endpoint discovery and route candidate builder (R1, R2, ADR-3).
//!
//! Prioritizes direct LAN -> Tailscale (`100.64.0.0/10`) -> custom external Tunnel -> Self-Hosted Relay.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read as _;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex,
};
use std::time::{Duration, Instant};

use mobile_protocol::{
    encode_default_announcement, encode_host_announcement, is_cliora_service_query,
    EndpointCandidate, MdnsHostRecord, TransportKind, MDNS_MULTICAST_V4, MDNS_PORT,
    MDNS_SERVICE_TYPE,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};

use crate::mobile_remote::storage::MobileRemoteConfig;

const LAN_PRIORITY_PRIMARY: u8 = 10;
const LAN_PRIORITY_SECONDARY: u8 = 12;
const LAN_PRIORITY_VIRTUAL_GATEWAY: u8 = 14;
const LAN_PRIORITY_VIRTUAL_HOST_ONLY: u8 = 22;

#[derive(Clone, Debug, Eq, PartialEq)]
struct LocalIpv4Candidate {
    kind: TransportKind,
    ip: Ipv4Addr,
    has_gateway: bool,
    is_virtual: bool,
    from_outbound_probe: bool,
    metric: u32,
}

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

#[cfg_attr(not(any(windows, target_os = "macos", test)), allow(dead_code))]
fn is_virtual_interface_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const VIRTUAL_MARKERS: &[&str] = &[
        "vethernet",
        "hyper-v",
        "wsl",
        "docker",
        "vmware",
        "vmnet",
        "vmenet",
        "virtualbox",
        "vbox",
        "host-only",
        "virtual",
        "loopback",
        "npcap",
        "tailscale",
        "wintun",
        "wireguard",
        "zerotier",
        "tap-",
        "utun",
        "virbr",
        "br-",
        "podman",
        "cni",
        "veth",
        "bridge",
        "awdl",
        "llw",
        "anpi",
        "clash",
        "mihomo",
        "sing-box",
    ];
    VIRTUAL_MARKERS.iter().any(|marker| lower.contains(marker))
}

fn lan_range_rank(ip: Ipv4Addr) -> u8 {
    let octets = ip.octets();
    if octets[0] == 192 && octets[1] == 168 {
        0
    } else if octets[0] == 10 {
        1
    } else if octets[0] == 172 && (16..=31).contains(&octets[1]) {
        2
    } else {
        3
    }
}

fn candidate_priority(candidate: &LocalIpv4Candidate) -> u8 {
    match candidate.kind {
        TransportKind::Lan => {
            if !candidate.is_virtual && (candidate.has_gateway || candidate.from_outbound_probe) {
                LAN_PRIORITY_PRIMARY
            } else if !candidate.is_virtual {
                LAN_PRIORITY_SECONDARY
            } else if candidate.has_gateway {
                LAN_PRIORITY_VIRTUAL_GATEWAY
            } else {
                LAN_PRIORITY_VIRTUAL_HOST_ONLY
            }
        }
        kind => kind.default_priority(),
    }
}

fn rank_and_dedupe_candidates(
    os_candidates: Vec<LocalIpv4Candidate>,
    outbound_probe_ips: Vec<(TransportKind, Ipv4Addr)>,
) -> Vec<(TransportKind, Ipv4Addr, u8)> {
    let mut merged: BTreeMap<(TransportKind, Ipv4Addr), LocalIpv4Candidate> = BTreeMap::new();

    for candidate in os_candidates {
        let key = (candidate.kind, candidate.ip);
        merged
            .entry(key)
            .and_modify(|existing| {
                existing.has_gateway |= candidate.has_gateway;
                existing.is_virtual &= candidate.is_virtual;
                existing.from_outbound_probe |= candidate.from_outbound_probe;
                existing.metric = existing.metric.min(candidate.metric);
            })
            .or_insert(candidate);
    }

    for (kind, ip) in outbound_probe_ips {
        let key = (kind, ip);
        merged
            .entry(key)
            .and_modify(|existing| {
                existing.from_outbound_probe = true;
            })
            .or_insert(LocalIpv4Candidate {
                kind,
                ip,
                has_gateway: true,
                is_virtual: false,
                from_outbound_probe: true,
                metric: 0,
            });
    }

    let mut ranked: Vec<(LocalIpv4Candidate, u8)> = merged
        .into_values()
        .map(|candidate| {
            let priority = candidate_priority(&candidate);
            (candidate, priority)
        })
        .collect();

    ranked.sort_by_key(|(candidate, priority)| {
        (
            *priority,
            !candidate.from_outbound_probe,
            candidate.metric,
            lan_range_rank(candidate.ip),
            candidate.ip,
        )
    });

    ranked
        .into_iter()
        .map(|(candidate, priority)| (candidate.kind, candidate.ip, priority))
        .collect()
}

fn discover_outbound_probe_ipv4s() -> Vec<(TransportKind, Ipv4Addr)> {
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

    found.into_iter().collect()
}

#[cfg(windows)]
unsafe fn pwstr_to_string(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    String::from_utf16_lossy(slice)
}

#[cfg(windows)]
fn discover_os_ipv4_candidates() -> Vec<LocalIpv4Candidate> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, IF_TYPE_ETHERNET_CSMACD,
        IF_TYPE_IEEE80211, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{IpDadStatePreferred, AF_INET, SOCKADDR_IN};

    let flags = GAA_FLAG_INCLUDE_GATEWAYS;
    let mut buf_len: u32 = 16 * 1024;
    let mut aligned_buf: Vec<u64>;

    // Retry with the kernel-reported size if the adapter list grows between calls.
    let mut attempts = 0;
    loop {
        aligned_buf = vec![0u64; (buf_len as usize).div_ceil(std::mem::size_of::<u64>())];
        let mut out_len = (aligned_buf.len() * std::mem::size_of::<u64>()) as u32;
        let status = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                null(),
                aligned_buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>(),
                &mut out_len,
            )
        };
        if status == ERROR_SUCCESS {
            break;
        }
        if status == ERROR_BUFFER_OVERFLOW && attempts < 3 && out_len > buf_len {
            buf_len = out_len;
            attempts += 1;
            continue;
        }
        return Vec::new();
    }

    let mut candidates = Vec::new();
    let mut adapter_ptr = aligned_buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();

    while !adapter_ptr.is_null() {
        let adapter = unsafe { &*adapter_ptr };
        adapter_ptr = adapter.Next;

        if adapter.OperStatus != IfOperStatusUp || adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK {
            continue;
        }

        let friendly = unsafe { pwstr_to_string(adapter.FriendlyName) };
        let description = unsafe { pwstr_to_string(adapter.Description) };
        let is_physical_media =
            adapter.IfType == IF_TYPE_ETHERNET_CSMACD || adapter.IfType == IF_TYPE_IEEE80211;
        let is_virtual = !is_physical_media
            || is_virtual_interface_name(&friendly)
            || is_virtual_interface_name(&description);

        let mut has_gateway = false;
        let mut gw_ptr = adapter.FirstGatewayAddress;
        while !gw_ptr.is_null() {
            let gw = unsafe { &*gw_ptr };
            gw_ptr = gw.Next;
            if !gw.Address.lpSockaddr.is_null()
                && (gw.Address.iSockaddrLength as usize) >= std::mem::size_of::<SOCKADDR_IN>()
            {
                let sockaddr = unsafe { &*gw.Address.lpSockaddr.cast::<SOCKADDR_IN>() };
                if sockaddr.sin_family == AF_INET {
                    let b = unsafe { sockaddr.sin_addr.S_un.S_un_b };
                    let gw_ip = Ipv4Addr::new(b.s_b1, b.s_b2, b.s_b3, b.s_b4);
                    if !gw_ip.is_unspecified() {
                        has_gateway = true;
                        break;
                    }
                }
            }
        }

        let mut unicast_ptr = adapter.FirstUnicastAddress;
        while !unicast_ptr.is_null() {
            let unicast = unsafe { &*unicast_ptr };
            unicast_ptr = unicast.Next;

            if unicast.DadState != IpDadStatePreferred {
                continue;
            }
            if unicast.Address.lpSockaddr.is_null()
                || (unicast.Address.iSockaddrLength as usize) < std::mem::size_of::<SOCKADDR_IN>()
            {
                continue;
            }
            let sockaddr = unsafe { &*unicast.Address.lpSockaddr.cast::<SOCKADDR_IN>() };
            if sockaddr.sin_family != AF_INET {
                continue;
            }
            let b = unsafe { sockaddr.sin_addr.S_un.S_un_b };
            let ip = Ipv4Addr::new(b.s_b1, b.s_b2, b.s_b3, b.s_b4);
            if let Some(kind) = classify_ipv4(ip) {
                candidates.push(LocalIpv4Candidate {
                    kind,
                    ip,
                    has_gateway,
                    is_virtual,
                    from_outbound_probe: false,
                    metric: adapter.Ipv4Metric,
                });
            }
        }
    }

    candidates
}

#[cfg(target_os = "macos")]
fn discover_os_ipv4_candidates() -> Vec<LocalIpv4Candidate> {
    use std::ffi::CStr;
    use std::ptr::null_mut;

    let mut addrs: *mut libc::ifaddrs = null_mut();
    if unsafe { libc::getifaddrs(&mut addrs) } != 0 || addrs.is_null() {
        return Vec::new();
    }

    let mut candidates = Vec::new();
    let mut cur = addrs;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        let flags = ifa.ifa_flags as i32;
        if (flags & libc::IFF_UP) == 0
            || (flags & libc::IFF_RUNNING) == 0
            || (flags & libc::IFF_LOOPBACK) != 0
        {
            continue;
        }
        if ifa.ifa_addr.is_null() || unsafe { (*ifa.ifa_addr).sa_family as i32 } != libc::AF_INET {
            continue;
        }

        let name = if ifa.ifa_name.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(ifa.ifa_name) }
                .to_string_lossy()
                .into_owned()
        };
        let sockaddr = unsafe { &*ifa.ifa_addr.cast::<libc::sockaddr_in>() };
        let ip = Ipv4Addr::from(u32::from_be(sockaddr.sin_addr.s_addr));
        if let Some(kind) = classify_ipv4(ip) {
            let is_en = name.starts_with("en");
            let is_virtual = !is_en || is_virtual_interface_name(&name);
            let metric = name
                .strip_prefix("en")
                .and_then(|suffix| suffix.parse::<u32>().ok())
                .unwrap_or(100);
            candidates.push(LocalIpv4Candidate {
                kind,
                ip,
                has_gateway: is_en,
                is_virtual,
                from_outbound_probe: false,
                metric,
            });
        }
    }

    unsafe {
        libc::freeifaddrs(addrs);
    }

    candidates
}

#[cfg(target_os = "linux")]
fn discover_os_ipv4_candidates() -> Vec<LocalIpv4Candidate> {
    let mut candidates = Vec::new();
    if let Ok(content) = std::fs::read_to_string("/proc/net/fib_trie") {
        let mut prev_ip: Option<Ipv4Addr> = None;
        for line in content.lines() {
            let trimmed = line.trim();
            if let Some(ip_str) = trimmed.strip_prefix("|-- ") {
                prev_ip = ip_str.trim().parse::<Ipv4Addr>().ok();
            } else if trimmed.contains("/32 host LOCAL") {
                if let Some(ip) = prev_ip.take() {
                    if let Some(kind) = classify_ipv4(ip) {
                        candidates.push(LocalIpv4Candidate {
                            kind,
                            ip,
                            has_gateway: false,
                            is_virtual: false,
                            from_outbound_probe: false,
                            metric: 50,
                        });
                    }
                }
            }
        }
    }
    candidates
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn discover_os_ipv4_candidates() -> Vec<LocalIpv4Candidate> {
    Vec::new()
}

fn discover_local_ipv4_candidates() -> Vec<(TransportKind, Ipv4Addr, u8)> {
    rank_and_dedupe_candidates(discover_os_ipv4_candidates(), discover_outbound_probe_ipv4s())
}

/// Detect local LAN and Tailscale IPv4 addresses available on this desktop machine,
/// ordered with physical default-gateway LAN interfaces ahead of virtual/host-only adapters.
pub fn discover_local_ipv4s() -> Vec<(TransportKind, Ipv4Addr)> {
    discover_local_ipv4_candidates()
        .into_iter()
        .map(|(kind, ip, _)| (kind, ip))
        .collect()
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
    build_endpoint_candidates_with_topology(config, bound_port, quick_tunnel_url, None)
}

/// Build the prioritized endpoint candidate list, merging optional active `cloudflared` quick tunnel
/// and detected Tailscale MagicDNS / Serve HTTPS endpoints (R8).
pub fn build_endpoint_candidates_with_topology(
    config: &MobileRemoteConfig,
    bound_port: Option<u16>,
    quick_tunnel_url: Option<&str>,
    tailscale: Option<&TailscaleInfo>,
) -> Vec<EndpointCandidate> {
    let port = bound_port.unwrap_or(config.bind_port);
    let mut endpoints = Vec::new();
    let mut seen = BTreeSet::new();

    for (kind, ip, priority) in discover_local_ipv4_candidates() {
        let url = format!("ws://{ip}:{port}/ws");
        if seen.insert(url.clone()) {
            endpoints.push(EndpointCandidate {
                kind,
                url,
                priority,
            });
        }
    }

    if let Some(ts) = tailscale.filter(|info| info.running) {
        if let Some(serve_https) = ts.serve_https_url.as_deref().and_then(normalize_ws_url) {
            if seen.insert(serve_https.clone()) {
                endpoints.push(EndpointCandidate {
                    kind: TransportKind::Tailscale,
                    url: serve_https,
                    priority: TransportKind::Tailscale.default_priority().saturating_sub(2),
                });
            }
        }
        if let Some(dns) = ts.magic_dns_host.as_deref().filter(|h| !h.trim().is_empty()) {
            let ws_url = format!("ws://{}:{port}/ws", dns.trim().trim_end_matches('.'));
            if seen.insert(ws_url.clone()) {
                endpoints.push(EndpointCandidate {
                    kind: TransportKind::Tailscale,
                    url: ws_url,
                    priority: TransportKind::Tailscale.default_priority().saturating_sub(1),
                });
            }
        }
        if let Some(ip) = ts.ip.as_deref().filter(|s| !s.trim().is_empty()) {
            let ws_url = format!("ws://{}:{port}/ws", ip.trim());
            if seen.insert(ws_url.clone()) {
                endpoints.push(EndpointCandidate {
                    kind: TransportKind::Tailscale,
                    url: ws_url,
                    priority: TransportKind::Tailscale.default_priority(),
                });
            }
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

    // Stable sort preserves the OS/metric ranking within the same priority tier.
    endpoints.sort_by_key(|ep| ep.priority);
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
/// 3. Primary non-loopback LAN endpoint (physical or bridged gateway adapter, priority < Tailscale)
/// 4. Tailscale endpoint (`http://<tailscale-ip>:<port>`)
/// 5. Any remaining non-loopback LAN endpoint (e.g. host-only virtual switch fallback)
/// 6. Any other configured tunnel endpoint
/// 7. Self-hosted Relay origin (if configured)
/// 8. `http://127.0.0.1:<port>` fallback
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
        .filter(|ep| ep.kind == TransportKind::Tailscale && ep.url.starts_with("wss://"))
        .find_map(|ep| ws_url_to_http_base(&ep.url))
    {
        return base;
    }
    let tailscale_prio = TransportKind::Tailscale.default_priority();
    if let Some(base) = endpoints
        .iter()
        .filter(|ep| {
            ep.kind == TransportKind::Lan
                && ep.priority < tailscale_prio
                && !is_loopback_endpoint(&ep.url)
        })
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
        .filter(|ep| ep.kind == TransportKind::Lan && !is_loopback_endpoint(&ep.url))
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

// --- R8 Tailscale (`*.ts.net` / Tailscale Serve HTTPS) Detection ---

/// Detected local Tailscale network & HTTPS Serve status surfaced to desktop Settings & pairing (R8).
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleInfo {
    pub available: bool,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub magic_dns_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serve_https_url: Option<String>,
    pub serve_https_active: bool,
}

/// Pure parser for `tailscale status --json` output (unit-testable without CLI).
pub fn parse_tailscale_status_json(raw: &str) -> TailscaleInfo {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return TailscaleInfo::default();
    };
    let backend_state = val
        .get("BackendState")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let running = backend_state.eq_ignore_ascii_case("Running");
    let self_node = val.get("Self");

    let ip = self_node
        .and_then(|s| s.get("TailscaleIPs"))
        .and_then(serde_json::Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .filter_map(serde_json::Value::as_str)
                .find(|ip_str| ip_str.parse::<Ipv4Addr>().is_ok())
                .map(str::to_owned)
        });

    let magic_dns_host = self_node
        .and_then(|s| s.get("DNSName"))
        .and_then(serde_json::Value::as_str)
        .map(|s| s.trim().trim_end_matches('.').to_owned())
        .filter(|s| !s.is_empty() && s.contains('.'));

    TailscaleInfo {
        available: true,
        running,
        ip,
        magic_dns_host,
        serve_https_url: None,
        serve_https_active: false,
    }
}

/// Pure parser for `tailscale serve status --json` output to detect whether `bound_port` is
/// currently served over HTTPS (`https://<magic_dns_host>`).
pub fn parse_tailscale_serve_json(
    raw: &str,
    bound_port: u16,
    magic_dns_host: Option<&str>,
) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let web = val.get("Web")?.as_object()?;
    let port_needle = format!(":{bound_port}");
    for (host_port, site) in web {
        let Some(handlers) = site.get("Handlers").and_then(serde_json::Value::as_object) else {
            continue;
        };
        for (mount_path, handler) in handlers {
            let proxy = handler
                .get("Proxy")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            if proxy.contains(&port_needle) {
                let host = host_port
                    .split(':')
                    .next()
                    .filter(|h| !h.is_empty())
                    .or(magic_dns_host)?;
                let port_suffix = host_port
                    .split_once(':')
                    .and_then(|(_, p)| p.parse::<u16>().ok())
                    .filter(|&p| p != 443)
                    .map(|p| format!(":{p}"))
                    .unwrap_or_default();
                let clean_mount = mount_path.trim_end_matches('/');
                return Some(format!("https://{host}{port_suffix}{clean_mount}"));
            }
        }
    }
    None
}

const TAILSCALE_CACHE_TTL: Duration = Duration::from_secs(30);
const TAILSCALE_CMD_TIMEOUT: Duration = Duration::from_secs(2);

static TAILSCALE_CACHE: LazyLock<Mutex<HashMap<u16, (Instant, TailscaleInfo)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Clear cached Tailscale CLI probe results (e.g. after system wake or network interface change).
pub fn invalidate_tailscale_cache() {
    if let Ok(mut guard) = TAILSCALE_CACHE.lock() {
        guard.clear();
    }
}

/// Run a short diagnostic CLI command with a strict wall-clock deadline so a hung daemon
/// never stalls status queries or pairing dialogs (R6).
fn run_command_bounded(bin: &str, args: &[&str], timeout: Duration) -> Option<(bool, Vec<u8>)> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.by_ref().take(512 * 1024).read_to_end(&mut bytes);
        bytes
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let bytes = reader.join().unwrap_or_default();
                return Some((status.success(), bytes));
            }
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(Duration::from_millis(15));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Probe local Tailscale CLI (`tailscale status --json` & `tailscale serve status --json`)
/// with a 30s in-memory TTL cache and strict 2s subprocess timeout (R6, R8).
pub fn detect_tailscale_info(bound_port: u16) -> TailscaleInfo {
    if let Ok(guard) = TAILSCALE_CACHE.lock() {
        if let Some((captured_at, cached)) = guard.get(&bound_port) {
            if captured_at.elapsed() < TAILSCALE_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let fresh = detect_tailscale_info_uncached(bound_port);
    if let Ok(mut guard) = TAILSCALE_CACHE.lock() {
        if guard.len() > 8 {
            guard.clear();
        }
        guard.insert(bound_port, (Instant::now(), fresh.clone()));
    }
    fresh
}

fn detect_tailscale_info_uncached(bound_port: u16) -> TailscaleInfo {
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &[
            "tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            "/usr/local/bin/tailscale",
            "/opt/homebrew/bin/tailscale",
        ]
    } else {
        &["tailscale"]
    };

    for bin in candidates {
        let Some((success, stdout_bytes)) =
            run_command_bounded(bin, &["status", "--json"], TAILSCALE_CMD_TIMEOUT)
        else {
            continue;
        };
        if !success {
            // CLI exists but daemon might be stopped; parse JSON if any, else mark available=true, running=false.
            let stdout = String::from_utf8_lossy(&stdout_bytes);
            let mut info = parse_tailscale_status_json(&stdout);
            info.available = true;
            return info;
        }
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let mut info = parse_tailscale_status_json(&stdout);
        if info.running {
            if let Some((serve_ok, serve_bytes)) =
                run_command_bounded(bin, &["serve", "status", "--json"], TAILSCALE_CMD_TIMEOUT)
            {
                if serve_ok {
                    let serve_stdout = String::from_utf8_lossy(&serve_bytes);
                    if let Some(url) = parse_tailscale_serve_json(
                        &serve_stdout,
                        bound_port,
                        info.magic_dns_host.as_deref(),
                    ) {
                        info.serve_https_active = true;
                        info.serve_https_url = Some(url);
                    }
                }
            }
        }
        return info;
    }

    // Fallback: if a Tailscale 100.64.0.0/10 interface IP exists without CLI in PATH, surface IP cleanly.
    if let Some((_, ip)) = discover_local_ipv4s()
        .into_iter()
        .find(|(kind, _)| *kind == TransportKind::Tailscale)
    {
        return TailscaleInfo {
            available: true,
            running: true,
            ip: Some(ip.to_string()),
            magic_dns_host: None,
            serve_https_url: None,
            serve_https_active: false,
        };
    }

    TailscaleInfo::default()
}

// --- R8 LAN mDNS / Bonjour Service Advertiser ---

/// Runtime status of LAN mDNS advertisement (`_cliora-remote._tcp.local.`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MdnsStatus {
    pub active: bool,
    pub service_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub advertised_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

impl Default for MdnsStatus {
    fn default() -> Self {
        Self {
            active: false,
            service_type: format!("{MDNS_SERVICE_TYPE}."),
            advertised_ip: None,
            port: None,
        }
    }
}

/// Handle controlling the background LAN mDNS responder thread.
pub struct MdnsAdvertiserHandle {
    stop: Arc<AtomicBool>,
    status: MdnsStatus,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MdnsAdvertiserHandle {
    pub fn status(&self) -> MdnsStatus {
        self.status.clone()
    }

    pub fn stop_nonblocking(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.thread.take();
    }
}

impl Drop for MdnsAdvertiserHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn bind_mdns_socket() -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(all(unix, not(target_os = "solaris"), not(target_os = "illumos")))]
    {
        let _ = socket.set_reuse_port(true);
    }
    let bind_addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, MDNS_PORT);
    socket.bind(&SocketAddr::V4(bind_addr).into())?;
    let udp: UdpSocket = socket.into();
    udp.join_multicast_v4(&MDNS_MULTICAST_V4, &Ipv4Addr::UNSPECIFIED)?;
    let _ = udp.set_multicast_loop_v4(true);
    let _ = udp.set_multicast_ttl_v4(255);
    udp.set_read_timeout(Some(Duration::from_millis(500)))?;
    Ok(udp)
}

/// Start LAN mDNS advertisement for `_cliora-remote._tcp.local.` exposing ONLY desensitized
/// host name, short `hostId`, LAN IPv4, and port. Silently returns `None` if multicast is
/// unavailable or blocked by firewall/sandbox (R8).
pub fn start_mdns_advertiser(
    host_id: &str,
    host_name: &str,
    port: u16,
) -> Option<MdnsAdvertiserHandle> {
    let lan_ip = discover_local_ipv4s()
        .into_iter()
        .find(|(kind, _)| *kind == TransportKind::Lan)
        .map(|(_, ip)| ip)?;
    let record = MdnsHostRecord::new_sanitized(host_id, host_name, lan_ip, port)?;
    let udp = bind_mdns_socket().ok()?;

    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let status = MdnsStatus {
        active: true,
        service_type: format!("{MDNS_SERVICE_TYPE}."),
        advertised_ip: Some(lan_ip.to_string()),
        port: Some(port),
    };

    let thread = std::thread::Builder::new()
        .name("cliora-mdns-advertiser".to_owned())
        .spawn(move || {
            let mcast_dest = SocketAddrV4::new(MDNS_MULTICAST_V4, MDNS_PORT);
            let announce_pkt = encode_default_announcement(&record);
            let _ = udp.send_to(&announce_pkt, mcast_dest);
            let mut last_announce = Instant::now();
            let mut buf = [0u8; 2048];

            while !thread_stop.load(Ordering::Relaxed) {
                if last_announce.elapsed() >= Duration::from_secs(60) {
                    let _ = udp.send_to(&announce_pkt, mcast_dest);
                    last_announce = Instant::now();
                }
                match udp.recv_from(&mut buf) {
                    Ok((len, _peer)) if len > 0 && is_cliora_service_query(&buf[..len]) => {
                        let _ = udp.send_to(&announce_pkt, mcast_dest);
                    }
                    _ => {}
                }
            }

            // Send RFC 6762 goodbye packet (TTL = 0) on clean shutdown.
            let goodbye = encode_host_announcement(&record, 0);
            let _ = udp.send_to(&goodbye, mcast_dest);
        })
        .ok()?;

    Some(MdnsAdvertiserHandle {
        stop,
        status,
        thread: Some(thread),
    })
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
        // Fake-IP / TUN proxy benchmarking range (198.18.0.0/15) must never be advertised as LAN.
        assert_eq!(classify_ipv4(Ipv4Addr::new(198, 18, 0, 1)), None);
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
    fn ranks_physical_gateway_lan_ahead_of_virtual_switches_even_without_outbound_probe() {
        // Simulates Windows with TUN proxy active (outbound probe yields nothing because default
        // route points to 198.18.0.1), plus Hyper-V vEthernet (172.29.64.1) and Ethernet (192.168.0.103).
        let ranked = rank_and_dedupe_candidates(
            vec![
                LocalIpv4Candidate {
                    kind: TransportKind::Lan,
                    ip: Ipv4Addr::new(172, 29, 64, 1),
                    has_gateway: false,
                    is_virtual: true,
                    from_outbound_probe: false,
                    metric: 15,
                },
                LocalIpv4Candidate {
                    kind: TransportKind::Lan,
                    ip: Ipv4Addr::new(192, 168, 0, 103),
                    has_gateway: true,
                    is_virtual: false,
                    from_outbound_probe: false,
                    metric: 25,
                },
            ],
            vec![],
        );
        assert_eq!(
            ranked,
            vec![
                (
                    TransportKind::Lan,
                    Ipv4Addr::new(192, 168, 0, 103),
                    LAN_PRIORITY_PRIMARY
                ),
                (
                    TransportKind::Lan,
                    Ipv4Addr::new(172, 29, 64, 1),
                    LAN_PRIORITY_VIRTUAL_HOST_ONLY
                ),
            ]
        );

        let endpoints: Vec<EndpointCandidate> = ranked
            .into_iter()
            .map(|(kind, ip, priority)| EndpointCandidate {
                kind,
                url: format!("ws://{ip}:37219/ws"),
                priority,
            })
            .collect();
        assert_eq!(
            select_best_web_base_url(&endpoints, 37219, None),
            "http://192.168.0.103:37219"
        );
    }

    #[test]
    fn tailscale_beats_host_only_virtual_switch_but_not_bridged_gateway_vm() {
        let virtual_only_and_ts = vec![
            EndpointCandidate {
                kind: TransportKind::Tailscale,
                url: "ws://100.88.1.2:37219/ws".into(),
                priority: TransportKind::Tailscale.default_priority(),
            },
            EndpointCandidate {
                kind: TransportKind::Lan,
                url: "ws://172.29.64.1:37219/ws".into(),
                priority: LAN_PRIORITY_VIRTUAL_HOST_ONLY,
            },
        ];
        assert_eq!(
            select_best_web_base_url(&virtual_only_and_ts, 37219, None),
            "http://100.88.1.2:37219"
        );

        let bridged_vm_and_ts = vec![
            EndpointCandidate {
                kind: TransportKind::Lan,
                url: "ws://192.168.50.12:37219/ws".into(),
                priority: LAN_PRIORITY_VIRTUAL_GATEWAY,
            },
            EndpointCandidate {
                kind: TransportKind::Tailscale,
                url: "ws://100.88.1.2:37219/ws".into(),
                priority: TransportKind::Tailscale.default_priority(),
            },
        ];
        assert_eq!(
            select_best_web_base_url(&bridged_vm_and_ts, 37219, None),
            "http://192.168.50.12:37219"
        );
    }

    #[test]
    fn detects_virtual_adapter_markers() {
        assert!(is_virtual_interface_name("vEthernet (Default Switch)"));
        assert!(is_virtual_interface_name("Hyper-V Virtual Ethernet Adapter"));
        assert!(is_virtual_interface_name("VMware Virtual Ethernet Adapter for VMnet8"));
        assert!(is_virtual_interface_name("docker0"));
        assert!(!is_virtual_interface_name("以太网 2"));
        assert!(!is_virtual_interface_name("Realtek Gaming USB 2.5GbE Family Controller"));
        assert!(!is_virtual_interface_name("en0"));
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

    #[test]
    fn parses_tailscale_status_and_serve_https_json() {
        let status_json = r#"{
            "BackendState": "Running",
            "Self": {
                "DNSName": "studio-mac.tail12345.ts.net.",
                "TailscaleIPs": ["100.100.42.7", "fd7a:115c:a1e0::1"]
            }
        }"#;
        let info = parse_tailscale_status_json(status_json);
        assert!(info.available);
        assert!(info.running);
        assert_eq!(info.ip.as_deref(), Some("100.100.42.7"));
        assert_eq!(info.magic_dns_host.as_deref(), Some("studio-mac.tail12345.ts.net"));

        let serve_json = r#"{
            "Web": {
                "studio-mac.tail12345.ts.net:443": {
                    "Handlers": {
                        "/": { "Proxy": "http://127.0.0.1:37219" }
                    }
                }
            }
        }"#;
        let url = parse_tailscale_serve_json(serve_json, 37219, info.magic_dns_host.as_deref());
        assert_eq!(url.as_deref(), Some("https://studio-mac.tail12345.ts.net"));

        // Non-matching port returns None.
        assert_eq!(
            parse_tailscale_serve_json(serve_json, 9999, info.magic_dns_host.as_deref()),
            None
        );

        // Tailscale Serve HTTPS beats plain LAN HTTP for Web/PWA base URL.
        let mut ts_with_serve = info;
        ts_with_serve.serve_https_active = true;
        ts_with_serve.serve_https_url = url;
        let cfg = MobileRemoteConfig::default();
        let eps = build_endpoint_candidates_with_topology(&cfg, Some(37219), None, Some(&ts_with_serve));
        assert!(eps.iter().any(|ep| ep.url == "wss://studio-mac.tail12345.ts.net/ws"));
        assert_eq!(
            select_best_web_base_url(&eps, 37219, None),
            "https://studio-mac.tail12345.ts.net"
        );
    }
}
