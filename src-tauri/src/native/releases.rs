//! Bounded public release queries. Adapter-owned URLs, shared transport/cache.
use std::collections::HashMap;
use std::io::Read;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use crate::adapters::CliAdapter;

type Cache = HashMap<String, (Instant, String)>;
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn parse_version(adapter: &dyn CliAdapter, bytes: &[u8]) -> Result<String, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "版本清单格式无法识别")?;
    let version = adapter.parse_latest_version(text).ok_or("版本清单缺少有效版本")?;
    let version = version.trim();
    semver::Version::parse(version.trim_start_matches('v')).map_err(|_| "版本清单缺少有效版本")?;
    Ok(version.trim_start_matches('v').to_owned())
}

fn parse_npm_latest_version(bytes: &[u8]) -> Result<String, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "版本清单格式无法识别")?;
    let json: serde_json::Value = serde_json::from_str(text).map_err(|_| "版本清单格式无法识别")?;
    let version = json
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or("版本清单缺少有效版本")?
        .trim()
        .trim_start_matches('v');
    semver::Version::parse(version).map_err(|_| "版本清单缺少有效版本")?;
    Ok(version.to_owned())
}

fn fetch_cached_version(
    url: &str,
    parse: impl FnOnce(&[u8]) -> Result<String, String>,
) -> Result<String, String> {
    if let Some((at, version)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(url) {
        if at.elapsed() < Duration::from_secs(300) {
            return Ok(version.clone());
        }
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::limited(3))
        .user_agent("Cliora release-check")
        .build()
        .map_err(|_| "无法创建版本查询")?;
    let response = client
        .get(url)
        .send()
        .map_err(|_| "版本查询连接失败，请重试")?
        .error_for_status()
        .map_err(|_| "版本查询服务暂时不可用，请重试")?;
    let mut bytes = Vec::new();
    response
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取版本清单失败")?;
    if bytes.len() > 1024 * 1024 {
        return Err("版本清单超过大小限制".into());
    }
    let version = parse(&bytes)?;
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(url.to_owned(), (Instant::now(), version.clone()));
    Ok(version)
}

/// Queries the public release of the install line selected by the identified
/// version. Unknown versions yield the adapter's own no-source error instead of
/// guessing a line.
pub fn latest_for(adapter: &dyn CliAdapter, version: Option<&str>) -> Result<String, String> {
    let url = adapter
        .latest_version_url_for_version(version)
        .ok_or("此工具尚未提供公开版本查询，请查看官方安装说明")?;
    fetch_cached_version(&url, |bytes| parse_version(adapter, bytes))
}

/// Queries the public npm latest release of an adapter's declared ACP bridge
/// dependency (`AcpDependency`). Tools with native built-in ACP (no external
/// dependency) return a clear error rather than guessing a package name.
pub fn latest_for_acp_dependency(adapter: &dyn CliAdapter) -> Result<String, String> {
    let dependency = adapter
        .acp()
        .entry
        .and_then(|entry| entry.dependency)
        .ok_or("此工具使用原生 ACP 入口，无外部桥接包可查询")?;
    let url = dependency
        .latest_version_url()
        .ok_or("此 ACP 桥接包尚未提供公开版本查询")?;
    fetch_cached_version(&url, parse_npm_latest_version)
}

