//! Lightweight pure-Rust mDNS / DNS-SD (RFC 6762 / RFC 6763) wire codec for LAN discovery (R8).
//!
//! Service type: `_cliora-remote._tcp.local.`
//!
//! Privacy invariant (R8, R18):
//! - Advertisements carry ONLY:
//!   - `v=1` (schema version)
//!   - `hid=<short_host_id>` (first 16 hex chars of the public Ed25519 host fingerprint; never secret)
//!   - `name=<desensitized_host_name>` (stripped of control chars, <= 48 chars)
//!   - SRV target/port & IPv4 A record
//! - NEVER includes pairing secrets, short codes, relay tokens, or session data.

use std::net::Ipv4Addr;

use crate::notify::sanitize_notification_text;

/// Standard mDNS multicast IPv4 group (`224.0.0.251`).
pub const MDNS_MULTICAST_V4: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);

/// Standard mDNS UDP port (`5353`).
pub const MDNS_PORT: u16 = 5353;

/// DNS-SD service type advertised by Cliora desktop remote hosts.
pub const MDNS_SERVICE_TYPE: &str = "_cliora-remote._tcp.local";

/// Maximum length of the short `host_id` prefix broadcast in mDNS TXT records.
pub const MDNS_SHORT_HOST_ID_LEN: usize = 16;

const TYPE_A: u16 = 1;
const TYPE_PTR: u16 = 12;
const TYPE_TXT: u16 = 16;
const TYPE_SRV: u16 = 33;
const CLASS_IN: u16 = 1;
const CLASS_IN_CACHE_FLUSH: u16 = 0x8001;
const DEFAULT_TTL_SECS: u32 = 120;

/// Desensitized mDNS service advertisement / discovery record for a Cliora desktop host.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MdnsHostRecord {
    /// Short public host identifier prefix (<= 16 lowercase ASCII hex/alnum chars).
    pub short_host_id: String,
    /// Desensitized display name of the desktop host (<= 48 chars, no control chars or secret markers).
    pub host_name: String,
    /// Advertised LAN IPv4 address.
    pub ip: Ipv4Addr,
    /// Direct WebSocket listening port.
    pub port: u16,
}

impl MdnsHostRecord {
    /// Construct a strictly desensitized mDNS host record.
    pub fn new_sanitized(host_id: &str, host_name: &str, ip: Ipv4Addr, port: u16) -> Option<Self> {
        let short_host_id = shorten_host_id(host_id);
        if short_host_id.is_empty() || port == 0 {
            return None;
        }
        let clean_name = sanitize_notification_text(host_name, 48);
        let host_name = if clean_name.is_empty() {
            "Cliora Desktop".to_owned()
        } else {
            clean_name
        };
        Some(Self {
            short_host_id,
            host_name,
            ip,
            port,
        })
    }

    /// Returns `true` if `full_host_id` matches this record's short public host identifier.
    ///
    /// Matching requires at least 12 characters of prefix agreement so random collisions are
    /// impossible while supporting both 16-char short IDs and full 32-char `host_id`s.
    pub fn matches_host_id(&self, full_host_id: &str) -> bool {
        let short = shorten_host_id(full_host_id);
        if short.len() < 12 || self.short_host_id.len() < 12 {
            return false;
        }
        let min_len = short.len().min(self.short_host_id.len());
        short[..min_len] == self.short_host_id[..min_len]
    }
}

/// Normalize and truncate a `host_id` to its short public LAN mDNS prefix (<= 16 safe ASCII chars).
pub fn shorten_host_id(host_id: &str) -> String {
    host_id
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .take(MDNS_SHORT_HOST_ID_LEN)
        .collect()
}

/// Encode a standard mDNS PTR query packet for `_cliora-remote._tcp.local.`.
pub fn encode_ptr_query() -> Vec<u8> {
    let mut buf = Vec::with_capacity(64);
    // DNS header: ID=0, Flags=0 (standard query), QDCOUNT=1, AN/NS/AR=0.
    buf.extend_from_slice(&[0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    write_dns_name(&mut buf, MDNS_SERVICE_TYPE);
    buf.extend_from_slice(&TYPE_PTR.to_be_bytes());
    buf.extend_from_slice(&CLASS_IN.to_be_bytes());
    buf
}

/// Encode an unsolicited mDNS announcement/response packet advertising one Cliora host.
///
/// Pass `ttl_secs = 0` for a goodbye packet when shutting down the service.
pub fn encode_host_announcement(record: &MdnsHostRecord, ttl_secs: u32) -> Vec<u8> {
    let ttl = if ttl_secs == 0 { 0 } else { ttl_secs.min(600) };
    let instance_label = format!("cliora-{}", record.short_host_id);
    let instance_fqdn = format!("{instance_label}.{MDNS_SERVICE_TYPE}");
    let host_fqdn = format!("{instance_label}.local");

    let mut buf = Vec::with_capacity(256);
    // Header: ID=0, Flags=0x8400 (QR=1, AA=1), QDCOUNT=0, ANCOUNT=4 (PTR, SRV, TXT, A).
    buf.extend_from_slice(&[0, 0, 0x84, 0x00, 0, 0, 0, 4, 0, 0, 0, 0]);

    // 1. PTR: _cliora-remote._tcp.local -> <instance>._cliora-remote._tcp.local
    let mut ptr_rdata = Vec::new();
    write_dns_name(&mut ptr_rdata, &instance_fqdn);
    write_rr(&mut buf, MDNS_SERVICE_TYPE, TYPE_PTR, CLASS_IN, ttl, &ptr_rdata);

    // 2. SRV: <instance>._cliora-remote._tcp.local -> priority=0, weight=0, port, target
    let mut srv_rdata = Vec::with_capacity(64);
    srv_rdata.extend_from_slice(&0u16.to_be_bytes());
    srv_rdata.extend_from_slice(&0u16.to_be_bytes());
    srv_rdata.extend_from_slice(&record.port.to_be_bytes());
    write_dns_name(&mut srv_rdata, &host_fqdn);
    write_rr(
        &mut buf,
        &instance_fqdn,
        TYPE_SRV,
        CLASS_IN_CACHE_FLUSH,
        ttl,
        &srv_rdata,
    );

    // 3. TXT: strictly desensitized key/value entries only (`v=1`, `hid=...`, `name=...`)
    let mut txt_rdata = Vec::with_capacity(96);
    write_txt_entry(&mut txt_rdata, "v=1");
    write_txt_entry(&mut txt_rdata, &format!("hid={}", record.short_host_id));
    let safe_name = sanitize_notification_text(&record.host_name, 48);
    write_txt_entry(&mut txt_rdata, &format!("name={safe_name}"));
    write_rr(
        &mut buf,
        &instance_fqdn,
        TYPE_TXT,
        CLASS_IN_CACHE_FLUSH,
        ttl,
        &txt_rdata,
    );

    // 4. A: <instance>.local -> IPv4
    write_rr(
        &mut buf,
        &host_fqdn,
        TYPE_A,
        CLASS_IN_CACHE_FLUSH,
        ttl,
        &record.ip.octets(),
    );

    buf
}

/// Convenience helper encoding a normal mDNS announcement with default 120s TTL.
pub fn encode_default_announcement(record: &MdnsHostRecord) -> Vec<u8> {
    encode_host_announcement(record, DEFAULT_TTL_SECS)
}

/// Returns `true` if `packet` is a DNS query asking for `_cliora-remote._tcp.local.` (PTR or ANY).
pub fn is_cliora_service_query(packet: &[u8]) -> bool {
    if packet.len() < 12 {
        return false;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    // QR bit (0x8000) must be 0 for a query.
    if (flags & 0x8000) != 0 {
        return false;
    }
    let qdcount = u16::from_be_bytes([packet[4], packet[5]]) as usize;
    let mut pos = 12;
    for _ in 0..qdcount.min(32) {
        let Some((name, next)) = read_dns_name(packet, pos) else {
            return false;
        };
        if next + 4 > packet.len() {
            return false;
        }
        let qtype = u16::from_be_bytes([packet[next], packet[next + 1]]);
        pos = next + 4;
        if name.eq_ignore_ascii_case(MDNS_SERVICE_TYPE) && (qtype == TYPE_PTR || qtype == 255) {
            return true;
        }
    }
    false
}

/// Parse an mDNS response packet and extract a Cliora host record if present and valid.
///
/// If the packet contains a goodbye record (`TTL == 0`), returns `None`.
/// Falls back to `sender_ip` if the packet omits an A record for the SRV target.
pub fn decode_host_announcement(
    packet: &[u8],
    sender_ip: Option<Ipv4Addr>,
) -> Option<MdnsHostRecord> {
    if packet.len() < 12 {
        return None;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    // QR bit must be 1 for a response.
    if (flags & 0x8000) == 0 {
        return None;
    }
    let qdcount = u16::from_be_bytes([packet[4], packet[5]]) as usize;
    let ancount = u16::from_be_bytes([packet[6], packet[7]]) as usize;
    let nscount = u16::from_be_bytes([packet[8], packet[9]]) as usize;
    let arcount = u16::from_be_bytes([packet[10], packet[11]]) as usize;
    let total_rrs = ancount.saturating_add(nscount).saturating_add(arcount);
    if total_rrs == 0 || total_rrs > 64 {
        return None;
    }

    let mut pos = 12;
    for _ in 0..qdcount.min(32) {
        let (_, next) = read_dns_name(packet, pos)?;
        if next + 4 > packet.len() {
            return None;
        }
        pos = next + 4;
    }

    let mut service_instance: Option<String> = None;
    let mut srv_port: Option<u16> = None;
    let mut srv_target: Option<String> = None;
    let mut txt_hid: Option<String> = None;
    let mut txt_name: Option<String> = None;
    let mut txt_version_ok = false;
    let mut a_records: Vec<(String, Ipv4Addr)> = Vec::new();
    let mut goodbye = false;

    for _ in 0..total_rrs {
        let (rr_name, next) = read_dns_name(packet, pos)?;
        if next + 10 > packet.len() {
            return None;
        }
        let rtype = u16::from_be_bytes([packet[next], packet[next + 1]]);
        let _rclass = u16::from_be_bytes([packet[next + 2], packet[next + 3]]);
        let ttl = u32::from_be_bytes([
            packet[next + 4],
            packet[next + 5],
            packet[next + 6],
            packet[next + 7],
        ]);
        let rdlength = u16::from_be_bytes([packet[next + 8], packet[next + 9]]) as usize;
        let rdata_start = next + 10;
        let rdata_end = rdata_start.checked_add(rdlength)?;
        if rdata_end > packet.len() {
            return None;
        }
        let rdata = &packet[rdata_start..rdata_end];
        pos = rdata_end;

        match rtype {
            TYPE_PTR if rr_name.eq_ignore_ascii_case(MDNS_SERVICE_TYPE) => {
                if ttl == 0 {
                    goodbye = true;
                } else if let Some((target, _)) = read_dns_name(packet, rdata_start) {
                    service_instance = Some(target);
                }
            }
            TYPE_SRV if is_cliora_instance(&rr_name) => {
                if ttl == 0 {
                    goodbye = true;
                } else if rdata.len() >= 6 {
                    let port = u16::from_be_bytes([rdata[4], rdata[5]]);
                    if let Some((target, _)) = read_dns_name(packet, rdata_start + 6) {
                        srv_port = Some(port);
                        srv_target = Some(target);
                        if service_instance.is_none() {
                            service_instance = Some(rr_name);
                        }
                    }
                }
            }
            TYPE_TXT if is_cliora_instance(&rr_name) => {
                if ttl == 0 {
                    goodbye = true;
                } else {
                    for entry in parse_txt_entries(rdata) {
                        if entry == "v=1" {
                            txt_version_ok = true;
                        } else if let Some(val) = entry.strip_prefix("hid=") {
                            txt_hid = Some(val.to_owned());
                        } else if let Some(val) = entry.strip_prefix("name=") {
                            txt_name = Some(val.to_owned());
                        }
                    }
                }
            }
            TYPE_A if rdata.len() == 4 && ttl > 0 => {
                let ip = Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]);
                if !ip.is_unspecified() && !ip.is_loopback() && !ip.is_multicast() {
                    a_records.push((rr_name, ip));
                }
            }
            _ => {}
        }
    }

    if goodbye || !txt_version_ok {
        return None;
    }

    let _instance = service_instance?;
    let port = srv_port.filter(|p| *p > 0)?;
    let host_id = txt_hid?;
    let host_name = txt_name.unwrap_or_else(|| "Cliora Desktop".to_owned());
    let ip = srv_target
        .as_deref()
        .and_then(|target| {
            a_records
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(target))
                .map(|(_, ip)| *ip)
        })
        .or_else(|| a_records.first().map(|(_, ip)| *ip))
        .or(sender_ip)?;

    MdnsHostRecord::new_sanitized(&host_id, &host_name, ip, port)
}

fn is_cliora_instance(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let suffix = format!(".{MDNS_SERVICE_TYPE}");
    lower.ends_with(&suffix) && lower.len() > suffix.len()
}

fn write_rr(buf: &mut Vec<u8>, name: &str, rtype: u16, rclass: u16, ttl: u32, rdata: &[u8]) {
    write_dns_name(buf, name);
    buf.extend_from_slice(&rtype.to_be_bytes());
    buf.extend_from_slice(&rclass.to_be_bytes());
    buf.extend_from_slice(&ttl.to_be_bytes());
    buf.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
    buf.extend_from_slice(rdata);
}

fn write_dns_name(buf: &mut Vec<u8>, name: &str) {
    for label in name.trim_end_matches('.').split('.') {
        let bytes = label.as_bytes();
        let len = bytes.len().min(63);
        if len == 0 {
            continue;
        }
        buf.push(len as u8);
        buf.extend_from_slice(&bytes[..len]);
    }
    buf.push(0);
}

fn write_txt_entry(buf: &mut Vec<u8>, entry: &str) {
    let bytes = entry.as_bytes();
    let len = bytes.len().min(255);
    buf.push(len as u8);
    buf.extend_from_slice(&bytes[..len]);
}

fn parse_txt_entries(rdata: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut idx = 0usize;
    while idx < rdata.len() {
        let len = rdata[idx] as usize;
        idx += 1;
        if len == 0 || idx + len > rdata.len() {
            break;
        }
        if let Ok(s) = std::str::from_utf8(&rdata[idx..idx + len]) {
            out.push(s.to_owned());
        }
        idx += len;
    }
    out
}

fn read_dns_name(packet: &[u8], start: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut pos = start;
    let mut end_pos: Option<usize> = None;
    let mut jumps = 0u8;

    loop {
        if pos >= packet.len() {
            return None;
        }
        let len = packet[pos];
        if len == 0 {
            let final_pos = end_pos.unwrap_or(pos + 1);
            return Some((labels.join("."), final_pos));
        }
        if (len & 0xC0) == 0xC0 {
            if pos + 1 >= packet.len() || jumps >= 8 {
                return None;
            }
            let offset = (((len & 0x3F) as usize) << 8) | (packet[pos + 1] as usize);
            if offset >= packet.len() {
                return None;
            }
            if end_pos.is_none() {
                end_pos = Some(pos + 2);
            }
            pos = offset;
            jumps += 1;
            continue;
        }
        if (len & 0xC0) != 0 {
            return None;
        }
        let label_len = len as usize;
        let label_start = pos + 1;
        let label_end = label_start.checked_add(label_len)?;
        if label_end > packet.len() {
            return None;
        }
        let label = std::str::from_utf8(&packet[label_start..label_end]).ok()?;
        labels.push(label.to_owned());
        pos = label_end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_decodes_cliora_mdns_announcement() {
        let rec = MdnsHostRecord::new_sanitized(
            "abcdef0123456789fedcba9876543210",
            "My MacBook\n{{cliora-secret:1234}}",
            Ipv4Addr::new(192, 168, 1, 42),
            37219,
        )
        .expect("valid record");
        assert_eq!(rec.short_host_id, "abcdef0123456789");
        assert!(!rec.host_name.contains("cliora-secret"));
        assert!(!rec.host_name.contains('\n'));
        assert!(rec.matches_host_id("abcdef0123456789fedcba9876543210"));
        assert!(!rec.matches_host_id("0000000000000000fedcba9876543210"));

        let packet = encode_default_announcement(&rec);
        assert!(!is_cliora_service_query(&packet));
        let decoded = decode_host_announcement(&packet, None).expect("decoded announcement");
        assert_eq!(decoded, rec);
    }

    #[test]
    fn ptr_query_detection_and_goodbye_suppression() {
        let query = encode_ptr_query();
        assert!(is_cliora_service_query(&query));
        assert_eq!(decode_host_announcement(&query, None), None);

        let rec = MdnsHostRecord::new_sanitized(
            "11223344556677889900aabbccddeeff",
            "Workstation",
            Ipv4Addr::new(10, 0, 0, 12),
            37219,
        )
        .unwrap();
        let goodbye = encode_host_announcement(&rec, 0);
        assert_eq!(decode_host_announcement(&goodbye, None), None);
    }
}
