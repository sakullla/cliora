//! Multi-path connectivity self-check for desktop Mobile Remote Control (R4, ADR-4).
//!
//! Actively probes:
//! - Local listener (`http://127.0.0.1:<port>/healthz`)
//! - LAN interface discovery (RFC 1918 IPv4)
//! - Tailscale interface discovery (`100.64.0.0/10`)
//! - Optional `cloudflared` quick tunnel reachability
//! - Custom external tunnel reachability (`/healthz`)
//! - Self-hosted `cliora-mobile-relay` `/healthz` + real HMAC-SHA256 room authentication via `RelayRole::Client`

use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    RelayErrorCode, RelayFrame, RelayRegister, RelayRole, TransportKind, MAX_FRAME_BYTES,
};
use rand::Rng;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticStage {
    RelayHealth,
    RelayRoom,
    RelayHost,
    RelayWeb,
    TunnelWeb,
    QuickWeb,
    RelayDevice,
}
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

use crate::mobile_remote::network::{discover_local_ipv4s, normalize_ws_url, ws_url_to_http_base};
use crate::mobile_remote::notify::redact_url_for_error;
use crate::mobile_remote::storage::{unix_now_secs, MobileRemoteConfig};
use crate::mobile_remote::tunnel::QuickTunnelStatus;

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// One path's connectivity check outcome returned by `mobile_remote_diagnose`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRemoteDiagnosticCheck {
    /// `listener` | `lan` | `tailscale` | `quick_tunnel` | `custom_tunnel` | `relay`
    pub path: String,
    /// `ok` | `warn` | `error` | `unconfigured`
    pub status: String,
    /// Machine-readable diagnostic code for localized UI rendering & remediation actions.
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Complete multi-path diagnosis report returned by `mobile_remote_diagnose`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRemoteDiagnosis {
    pub checked_at: u64,
    pub service_enabled: bool,
    pub checks: Vec<MobileRemoteDiagnosticCheck>,
}

/// Returns true when `raw_url` targets a local loopback host (`127.0.0.1`, `localhost`, `::1`),
/// which must bypass `HTTP_PROXY` / `ALL_PROXY` environment settings.
fn is_loopback_http_url(raw_url: &str) -> bool {
    url::Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .is_some_and(|host| matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]"))
}

/// Build a `reqwest::Client` that honors Cliora's detected system proxy (`crate::remote::proxy`)
/// including its bypass list, matching outbound relay WebSocket connections (R5).
pub(crate) fn build_system_proxy_http_client(timeout: Duration) -> Option<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout);
    if let Some(settings) = crate::remote::proxy::detect() {
        let scheme = match settings.endpoint.kind {
            crate::remote::proxy::Kind::Http => "http",
            crate::remote::proxy::Kind::Socks5 => "socks5h",
        };
        let proxy_url = format!("{scheme}://{}:{}", settings.endpoint.host, settings.endpoint.port);
        builder = builder.no_proxy().proxy(reqwest::Proxy::custom(move |url| {
            let host = url.host_str()?;
            if settings.bypassed(host) {
                None
            } else {
                Some(proxy_url.clone())
            }
        }));
    }
    builder.build().ok()
}

/// Run real multi-path diagnostics against the current runtime config, bound port, tunnel, and relay.
pub async fn run_diagnosis(
    config: &MobileRemoteConfig,
    bound_port: Option<u16>,
    listen_error: Option<&str>,
    quick_tunnel: &QuickTunnelStatus,
    relay_token: Option<&[u8]>,
    stage: Option<DiagnosticStage>,
) -> MobileRemoteDiagnosis {
    // Dedicated no-proxy client for loopback listener / local-host probes so `HTTP_PROXY` /
    // `ALL_PROXY` never causes false failures on `127.0.0.1`.
    let loopback_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .ok();
    let remote_client = build_system_proxy_http_client(PROBE_TIMEOUT);
    if let Some(stage) = stage {
        let check = match stage {
            DiagnosticStage::RelayWeb | DiagnosticStage::TunnelWeb | DiagnosticStage::QuickWeb => {
                let url = match stage {
                    DiagnosticStage::TunnelWeb => &config.tunnel_url,
                    DiagnosticStage::QuickWeb => {
                        quick_tunnel.public_url.as_deref().unwrap_or_default()
                    }
                    _ => &config.relay_url,
                };
                let client = if is_loopback_http_url(url) {
                    &loopback_client
                } else {
                    &remote_client
                };
                probe_companion(client.as_ref(), url).await
            }
            DiagnosticStage::RelayDevice => {
                stage_check("relay_device", "warn", "relay_device_waiting")
            }
            _ => {
                probe_relay(
                    loopback_client.as_ref(),
                    remote_client.as_ref(),
                    config,
                    relay_token,
                    Some(stage),
                )
                .await
            }
        };
        return MobileRemoteDiagnosis {
            checked_at: unix_now_secs(),
            service_enabled: config.enabled,
            checks: vec![check],
        };
    }
    let effective_port = bound_port.unwrap_or(config.bind_port);

    let (listener_check, quick_tunnel_check, custom_tunnel_check, relay_check) = tokio::join!(
        probe_listener(loopback_client.as_ref(), config, bound_port, listen_error),
        probe_quick_tunnel(remote_client.as_ref(), quick_tunnel),
        probe_custom_tunnel(
            loopback_client.as_ref(),
            remote_client.as_ref(),
            &config.tunnel_url
        ),
        probe_relay(
            loopback_client.as_ref(),
            remote_client.as_ref(),
            config,
            relay_token,
            None,
        ),
    );

    let local_ips = discover_local_ipv4s();
    let lan_check = build_lan_check(&local_ips, effective_port);
    let tailscale_check = build_tailscale_check(&local_ips, effective_port);

    MobileRemoteDiagnosis {
        checked_at: unix_now_secs(),
        service_enabled: config.enabled,
        checks: vec![
            listener_check,
            lan_check,
            tailscale_check,
            quick_tunnel_check,
            custom_tunnel_check,
            relay_check,
        ],
    }
}

async fn probe_listener(
    client: Option<&reqwest::Client>,
    config: &MobileRemoteConfig,
    bound_port: Option<u16>,
    listen_error: Option<&str>,
) -> MobileRemoteDiagnosticCheck {
    if !config.enabled {
        return MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "warn".to_owned(),
            code: "service_disabled".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        };
    }
    if let Some(err) = listen_error {
        return MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "error".to_owned(),
            code: "listener_failed".to_owned(),
            url: None,
            latency_ms: None,
            detail: Some(err.to_owned()),
        };
    }
    let Some(port) = bound_port else {
        return MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "error".to_owned(),
            code: "listener_failed".to_owned(),
            url: None,
            latency_ms: None,
            detail: Some("本地监听端口尚未就绪".to_owned()),
        };
    };
    let base_url = format!("http://127.0.0.1:{port}");
    let health_url = format!("{base_url}/healthz");
    let Some(client) = client else {
        return MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "ok".to_owned(),
            code: "listener_ok".to_owned(),
            url: Some(base_url),
            latency_ms: None,
            detail: None,
        };
    };

    let started = Instant::now();
    match client
        .get(&health_url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "ok".to_owned(),
            code: "listener_ok".to_owned(),
            url: Some(base_url),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: None,
        },
        Ok(resp) => MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "error".to_owned(),
            code: "listener_failed".to_owned(),
            url: Some(base_url),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(format!("HTTP {}", resp.status().as_u16())),
        },
        Err(_) => MobileRemoteDiagnosticCheck {
            path: "listener".to_owned(),
            status: "error".to_owned(),
            code: "listener_failed".to_owned(),
            url: Some(base_url),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some("本地环回自检无响应".to_owned()),
        },
    }
}

fn build_lan_check(
    local_ips: &[(TransportKind, std::net::Ipv4Addr)],
    port: u16,
) -> MobileRemoteDiagnosticCheck {
    let lan_ips: Vec<String> = local_ips
        .iter()
        .filter(|(kind, _)| *kind == TransportKind::Lan)
        .map(|(_, ip)| ip.to_string())
        .collect();
    if let Some(first) = lan_ips.first() {
        MobileRemoteDiagnosticCheck {
            path: "lan".to_owned(),
            status: "ok".to_owned(),
            code: "lan_ready".to_owned(),
            url: Some(format!("http://{first}:{port}")),
            latency_ms: None,
            detail: (lan_ips.len() > 1).then(|| lan_ips.join(", ")),
        }
    } else {
        MobileRemoteDiagnosticCheck {
            path: "lan".to_owned(),
            status: "warn".to_owned(),
            code: "lan_no_interface".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        }
    }
}

fn build_tailscale_check(
    local_ips: &[(TransportKind, std::net::Ipv4Addr)],
    port: u16,
) -> MobileRemoteDiagnosticCheck {
    let ts_ip = local_ips
        .iter()
        .find(|(kind, _)| *kind == TransportKind::Tailscale)
        .map(|(_, ip)| ip.to_string());
    if let Some(ip) = ts_ip {
        MobileRemoteDiagnosticCheck {
            path: "tailscale".to_owned(),
            status: "ok".to_owned(),
            code: "tailscale_ready".to_owned(),
            url: Some(format!("http://{ip}:{port}")),
            latency_ms: None,
            detail: None,
        }
    } else {
        MobileRemoteDiagnosticCheck {
            path: "tailscale".to_owned(),
            status: "unconfigured".to_owned(),
            code: "tailscale_not_detected".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        }
    }
}

async fn probe_quick_tunnel(
    client: Option<&reqwest::Client>,
    quick_tunnel: &QuickTunnelStatus,
) -> MobileRemoteDiagnosticCheck {
    if !quick_tunnel.available {
        return MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "unconfigured".to_owned(),
            code: "quick_tunnel_not_installed".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        };
    }
    if quick_tunnel.state == "error" {
        return MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "error".to_owned(),
            code: "quick_tunnel_error".to_owned(),
            url: None,
            latency_ms: None,
            detail: quick_tunnel.error.clone(),
        };
    }
    let Some(public_url) = quick_tunnel
        .public_url
        .as_deref()
        .filter(|_| quick_tunnel.state == "running")
    else {
        return MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "unconfigured".to_owned(),
            code: "quick_tunnel_idle".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        };
    };

    let Some(client) = client else {
        return MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "ok".to_owned(),
            code: "quick_tunnel_running".to_owned(),
            url: Some(public_url.to_owned()),
            latency_ms: None,
            detail: None,
        };
    };

    let health_url = format!("{}/healthz", public_url.trim_end_matches('/'));
    let started = Instant::now();
    match client.get(&health_url).timeout(PROBE_TIMEOUT).send().await {
        Ok(resp) if resp.status().is_success() => MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "ok".to_owned(),
            code: "quick_tunnel_running".to_owned(),
            url: Some(public_url.to_owned()),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: None,
        },
        Ok(resp) => MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "warn".to_owned(),
            code: "quick_tunnel_unreachable".to_owned(),
            url: Some(public_url.to_owned()),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(format!("HTTP {}", resp.status().as_u16())),
        },
        Err(_) => MobileRemoteDiagnosticCheck {
            path: "quick_tunnel".to_owned(),
            status: "warn".to_owned(),
            code: "quick_tunnel_unreachable".to_owned(),
            url: Some(public_url.to_owned()),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some("快捷隧道公网地址暂未就绪或 DNS 仍在生效".to_owned()),
        },
    }
}

async fn probe_custom_tunnel(
    loopback_client: Option<&reqwest::Client>,
    remote_client: Option<&reqwest::Client>,
    raw_tunnel_url: &str,
) -> MobileRemoteDiagnosticCheck {
    let trimmed = raw_tunnel_url.trim();
    if trimmed.is_empty() {
        return MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "unconfigured".to_owned(),
            code: "tunnel_unconfigured".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        };
    }

    let Some(http_base) = ws_url_to_http_base(trimmed) else {
        return MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "error".to_owned(),
            code: "tunnel_invalid_url".to_owned(),
            url: None,
            latency_ms: None,
            detail: Some("隧道地址必须为合法的 http(s):// 或 ws(s):// URL".to_owned()),
        };
    };

    let client = if is_loopback_http_url(&http_base) {
        loopback_client
    } else {
        remote_client
    };
    let Some(client) = client else {
        return MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "error".to_owned(),
            code: "tunnel_unreachable".to_owned(),
            url: Some(http_base),
            latency_ms: None,
            detail: Some("HTTP 探测客户端初始化失败".to_owned()),
        };
    };

    let health_url = format!("{http_base}/healthz");
    let started = Instant::now();
    match client.get(&health_url).timeout(PROBE_TIMEOUT).send().await {
        Ok(resp) if resp.status().is_success() => MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "ok".to_owned(),
            code: "tunnel_ok".to_owned(),
            url: Some(http_base),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: None,
        },
        Ok(resp) => MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "warn".to_owned(),
            code: "tunnel_http_error".to_owned(),
            url: Some(http_base),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(format!("HTTP {}", resp.status().as_u16())),
        },
        Err(_) => MobileRemoteDiagnosticCheck {
            path: "custom_tunnel".to_owned(),
            status: "error".to_owned(),
            code: "tunnel_unreachable".to_owned(),
            url: Some(http_base.clone()),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(format!(
                "无法访问隧道入口：{}",
                redact_url_for_error(&http_base)
            )),
        },
    }
}

pub(super) fn stage_check(path: &str, status: &str, code: &str) -> MobileRemoteDiagnosticCheck {
    MobileRemoteDiagnosticCheck {
        path: path.into(),
        status: status.into(),
        code: code.into(),
        url: None,
        latency_ms: None,
        detail: None,
    }
}

async fn read_small(mut response: reqwest::Response) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

fn companion_entry(html: &str) -> Option<&str> {
    if !html.contains("<title>Cliora Mobile</title>") || !html.contains("/manifest.webmanifest") {
        return None;
    }
    let path = html.split_once("src=\"/assets/")?.1.split_once('"')?.0;
    (path.ends_with(".js")
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
    .then_some(path)
}

// Probe only a configured origin. Never send a pairing URL, credential or fragment,
// execute page content, or follow a redirect to another website.
async fn probe_companion(
    client: Option<&reqwest::Client>,
    raw: &str,
) -> MobileRemoteDiagnosticCheck {
    let warn = |code| stage_check("relay_web", "warn", code);
    let (Some(client), Some(base)) = (client, ws_url_to_http_base(raw)) else {
        return warn("web_unverified");
    };
    let Ok(parsed) = url::Url::parse(&base) else {
        return warn("web_unverified");
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return warn("web_unverified");
    }
    let Ok(response) = client.get(format!("{base}/")).send().await else {
        return warn("web_unverified");
    };
    if !response.status().is_success() {
        return warn(if response.status().as_u16() == 404 {
            "web_absent"
        } else {
            "web_unverified"
        });
    }
    let Some(body) = read_small(response).await else {
        return warn("web_unverified");
    };
    let Some(entry) = std::str::from_utf8(&body).ok().and_then(companion_entry) else {
        return warn("web_unrecognized");
    };
    let Ok(asset) = client
        .head(format!(
            "{}/assets/{entry}",
            parsed.origin().ascii_serialization()
        ))
        .send()
        .await
    else {
        return warn("web_unverified");
    };
    if !asset.status().is_success()
        || !asset
            .headers()
            .get("content-type")
            .and_then(|t| t.to_str().ok())
            .is_some_and(|t| t.contains("javascript"))
    {
        return warn("web_stale");
    }
    let mut result = stage_check("relay_web", "ok", "web_available");
    result.url = Some(base);
    result
}

async fn probe_relay(
    loopback_client: Option<&reqwest::Client>,
    remote_client: Option<&reqwest::Client>,
    config: &MobileRemoteConfig,
    relay_token: Option<&[u8]>,
    stage: Option<DiagnosticStage>,
) -> MobileRemoteDiagnosticCheck {
    let raw_url = config.relay_url.trim();
    let room_id = config.relay_room_id.trim();
    let has_any = !raw_url.is_empty() || !room_id.is_empty() || config.has_relay_token;
    if !has_any {
        return MobileRemoteDiagnosticCheck {
            path: "relay".to_owned(),
            status: "unconfigured".to_owned(),
            code: "relay_unconfigured".to_owned(),
            url: None,
            latency_ms: None,
            detail: None,
        };
    }

    if raw_url.is_empty()
        || (stage != Some(DiagnosticStage::RelayHealth)
            && (room_id.is_empty() || relay_token.is_none()))
    {
        return MobileRemoteDiagnosticCheck {
            path: "relay".to_owned(),
            status: "error".to_owned(),
            code: "relay_incomplete_config".to_owned(),
            url: (!raw_url.is_empty()).then(|| raw_url.to_owned()),
            latency_ms: None,
            detail: Some("请完整填写中继地址、房间 ID 与房间密钥".to_owned()),
        };
    }

    let (Some(http_base), Some(ws_url)) = (ws_url_to_http_base(raw_url), normalize_ws_url(raw_url))
    else {
        return MobileRemoteDiagnosticCheck {
            path: "relay".to_owned(),
            status: "error".to_owned(),
            code: "relay_invalid_url".to_owned(),
            url: None,
            latency_ms: None,
            detail: Some("中继地址必须为合法的 http(s):// 或 ws(s):// URL".to_owned()),
        };
    };

    let started = Instant::now();

    // Step 1: verify HTTP `/healthz` (bypass proxy for loopback self-hosted relay targets).
    let client = if is_loopback_http_url(&http_base) {
        loopback_client
    } else {
        remote_client
    };
    if !matches!(
        stage,
        Some(DiagnosticStage::RelayRoom | DiagnosticStage::RelayHost)
    ) {
        let Some(client) = client else {
            return stage_check("relay", "error", "relay_healthz_failed");
        };
        let health_url = format!("{http_base}/healthz");
        match client.get(&health_url).timeout(PROBE_TIMEOUT).send().await {
            Ok(resp) if resp.status().is_success() => {
                let health = read_small(resp)
                    .await
                    .and_then(|body| serde_json::from_slice::<serde_json::Value>(&body).ok());
                if let Some(enabled) = health
                    .as_ref()
                    .and_then(|h| h.get("web_push_relay_enabled").and_then(serde_json::Value::as_bool))
                {
                    crate::mobile_remote::webpush::record_relay_push_capability(&http_base, enabled);
                }
                let protocol = health.as_ref().and_then(|h| h["protocol"].as_str());
                if protocol.is_some_and(|name| name != mobile_protocol::PROTOCOL_NAME) {
                    return stage_check("relay", "error", "relay_protocol_mismatch");
                }
                if stage == Some(DiagnosticStage::RelayHealth) {
                    return match health {
                        Some(h)
                            if h["status"] == "ok"
                                && h["protocol"] == mobile_protocol::PROTOCOL_NAME =>
                        {
                            if h["max_connections"].as_u64().is_some_and(|limit| {
                                h["active_connections"]
                                    .as_u64()
                                    .is_some_and(|active| active >= limit)
                            }) {
                                stage_check("relay", "warn", "relay_capacity")
                            } else {
                                stage_check("relay", "ok", "relay_health_ok")
                            }
                        }
                        _ => stage_check("relay", "warn", "relay_health_unknown"),
                    };
                }
            }
            Ok(resp) => {
                return MobileRemoteDiagnosticCheck {
                    path: "relay".to_owned(),
                    status: "error".to_owned(),
                    code: "relay_healthz_failed".to_owned(),
                    url: Some(http_base),
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    detail: Some(format!(
                        "中继 /healthz 返回 HTTP {}",
                        resp.status().as_u16()
                    )),
                };
            }
            Err(_) => {
                return MobileRemoteDiagnosticCheck {
                    path: "relay".to_owned(),
                    status: "error".to_owned(),
                    code: "relay_healthz_failed".to_owned(),
                    url: Some(http_base.clone()),
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    detail: Some(format!(
                        "无法连接中继健康检查接口：{}",
                        redact_url_for_error(&http_base)
                    )),
                };
            }
        }
    }

    // Step 2: real WebSocket room HMAC-SHA256 authentication probe using `RelayRole::Client`
    // so an active desktop `RelayRole::Host` connection is never displaced.
    let token = relay_token.unwrap_or_default();
    match probe_relay_ws_auth(&ws_url, room_id, token).await {
        Ok(online) => MobileRemoteDiagnosticCheck {
            path: "relay".to_owned(),
            status: if online || stage == Some(DiagnosticStage::RelayRoom) {
                "ok"
            } else {
                "warn"
            }
            .to_owned(),
            code: if stage == Some(DiagnosticStage::RelayRoom) {
                "relay_room_ok"
            } else if online {
                "relay_host_online"
            } else {
                "relay_host_offline"
            }
            .to_owned(),
            url: Some(http_base),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: None,
        },
        Err((code, detail)) => MobileRemoteDiagnosticCheck {
            path: "relay".to_owned(),
            status: "error".to_owned(),
            code: code.to_owned(),
            url: Some(http_base),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(detail),
        },
    }
}

pub(super) fn upgrade_error(err: &tungstenite::Error) -> &'static str {
    match err {
        tungstenite::Error::Http(resp) if resp.status().as_u16() == 503 => "relay_busy",
        tungstenite::Error::Http(_) => "relay_ws_failed",
        tungstenite::Error::Tls(_) => "relay_tls_failed",
        _ => "relay_disconnected",
    }
}

async fn probe_relay_ws_auth(
    relay_ws_url: &str,
    room_id: &str,
    room_token: &[u8],
) -> Result<bool, (&'static str, String)> {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let ws_stream = crate::mobile_remote::relay_client::connect_ws_with_system_proxy(
        relay_ws_url,
        ws_config,
        PROBE_TIMEOUT,
    )
    .await
    .map_err(|code| (code, String::new()))?;

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let mut nonce = [0u8; 16];
    rand::rng().fill_bytes(&mut nonce);
    let register = RelayRegister::build(
        room_token,
        room_id,
        RelayRole::Client,
        None,
        0,
        unix_now_secs(),
        B64_STD.encode(nonce),
    )
    .map_err(|_| ("relay_auth_failed", String::new()))?;
    let register_bytes = RelayFrame::Register(register)
        .encode()
        .map_err(|_| ("relay_ws_failed", String::new()))?;

    tokio::time::timeout(
        PROBE_TIMEOUT,
        ws_sink.send(Message::Binary(register_bytes.into())),
    )
    .await
    .map_err(|_| ("relay_timeout", String::new()))?
    .map_err(|_| ("relay_disconnected", String::new()))?;
    let reply = tokio::time::timeout(PROBE_TIMEOUT, ws_source.next())
        .await
        .map_err(|_| ("relay_timeout", String::new()))?;
    let _ = tokio::time::timeout(PROBE_TIMEOUT, ws_sink.send(Message::Close(None))).await;

    let Some(Ok(Message::Binary(frame_bytes))) = reply else {
        return Err(("relay_disconnected", String::new()));
    };
    match RelayFrame::decode(&frame_bytes) {
        Ok(RelayFrame::Registered(reply))
            if reply.room_id == room_id && reply.role == RelayRole::Client =>
        {
            Ok(reply.host_online)
        }
        Ok(RelayFrame::Error { code, .. }) => {
            let reason = match code {
                RelayErrorCode::ProtocolVersionMismatch => "relay_protocol_mismatch",
                RelayErrorCode::AuthFailed => "relay_auth_failed",
                RelayErrorCode::RoomFull => "relay_room_full",
                RelayErrorCode::RateLimited => "relay_rate_limited",
                RelayErrorCode::Timeout => "relay_timeout",
                _ => "relay_disconnected",
            };
            Err((reason, String::new()))
        }
        _ => Err(("relay_incompatible", String::new())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn companion_probe_requires_the_application_shell_and_a_local_asset() {
        let index = r#"<title>Cliora Mobile</title><link href="/manifest.webmanifest"><script src="/assets/index-123.js">"#;
        assert_eq!(companion_entry(index), Some("index-123.js"));
        assert!(companion_entry(&index.replace("Cliora Mobile", "Other")).is_none());
        assert!(companion_entry(&index.replace("index-123.js", "../other.js")).is_none());
        assert!(
            companion_entry(&index.replace("/assets/", "https://example.org/assets/")).is_none()
        );
    }

    #[test]
    fn unavailable_upgrade_is_distinct_from_a_proxy_failure() {
        let response = tungstenite::http::Response::builder()
            .status(503)
            .body(None)
            .unwrap();
        assert_eq!(
            upgrade_error(&tungstenite::Error::Http(Box::new(response))),
            "relay_busy"
        );
    }
}
