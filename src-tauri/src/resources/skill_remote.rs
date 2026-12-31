//! Safe remote Skill discovery, GitHub archive import, replaceable read-only
//! public catalog index (default `skills.sh` with offline degradation), and
//! upstream update diff checking (R7).
//!
//! Security invariants:
//! - Outbound URLs enforce HTTPS and reject private/loopback/link-local IPs (SSRF).
//! - Archive extraction reuses `skills.rs` bounds (12 MiB, 256 files,
//!   `enclosed_name`, symlink rejection) and NEVER executes any script.
//! - Update checks are strictly read-only on local skill content until the user
//!   explicitly confirms the diff preview with CAS digest matching.

use std::collections::BTreeMap;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::database::Database;
use crate::resources::skill_manifest;
use crate::resources::skills::{
    self, Candidate, SkillImportPreview, SkillPackage, SkillUpstreamMeta, MAX_BYTES, MAX_FILES,
};

pub const DEFAULT_PUBLIC_SKILL_INDEX: &str = "https://skills.sh";
const REMOTE_TIMEOUT: Duration = Duration::from_secs(20);
const INDEX_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubSkillSource {
    pub owner: String,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subpath: Option<String>,
}

impl GitHubSkillSource {
    pub fn repo_slug(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }

    pub fn canonical_url(&self) -> String {
        match (&self.git_ref, &self.subpath) {
            (Some(git_ref), Some(subpath)) if !subpath.is_empty() => format!(
                "https://github.com/{}/{}/tree/{git_ref}/{subpath}",
                self.owner, self.repo
            ),
            (Some(git_ref), _) => format!(
                "https://github.com/{}/{}/tree/{git_ref}",
                self.owner, self.repo
            ),
            _ => format!("https://github.com/{}/{}", self.owner, self.repo),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillEntry {
    pub name: String,
    pub subpath: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<String>,
    pub file_count: usize,
    pub digest: String,
    pub issues: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubSkillDiscovery {
    pub repo: String,
    pub git_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    pub skills: Vec<RemoteSkillEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSkillEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subpath: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installs: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSkillSearchResult {
    pub index_url: String,
    pub entries: Vec<PublicSkillEntry>,
    pub degraded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUpdateCheck {
    pub package_id: String,
    pub name: String,
    /// `up_to_date` | `update_available` | `unsupported_source` | `error`
    pub status: &'static str,
    pub current_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_etag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<SkillImportPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub checked_at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn is_disallowed_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19); // 198.18.0.0/15
    let is_ietf_protocol = octets[0] == 192 && octets[1] == 0 && octets[2] == 0; // 192.0.0.0/24
    let is_reserved_high = octets[0] >= 240;
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        || octets[0] == 0
        || is_cgnat
        || is_benchmark
        || is_ietf_protocol
        || is_reserved_high
}

pub fn is_disallowed_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_disallowed_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    let is_unique_local = (seg0 & 0xfe00) == 0xfc00; // fc00::/7
    let is_unicast_link_local = (seg0 & 0xffc0) == 0xfe80; // fe80::/10
    let is_site_local = (seg0 & 0xffc0) == 0xfec0; // fec0::/10
    let is_documentation = seg0 == 0x2001 && ip.segments()[1] == 0x0db8;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_unique_local
        || is_unicast_link_local
        || is_site_local
        || is_documentation
}

pub fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        IpAddr::V6(v6) => is_disallowed_ipv6(v6),
    }
}

/// Validates that a remote Skill or index URL uses HTTPS, carries no embedded
/// credentials, does not target localhost/internal domains, and resolves only
/// to public unicast IP addresses (SSRF guard).
pub fn validate_public_https_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "远程来源 URL 无效".to_owned())?;
    if url.scheme() != "https" {
        return Err("远程 Skills 来源仅支持 HTTPS 地址".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("远程 URL 不允许包含用户名或密码".into());
    }
    let host = url.host().ok_or("远程 URL 缺少主机名")?;
    match host {
        url::Host::Ipv4(v4) => {
            if is_disallowed_ipv4(v4) {
                return Err("已拒绝访问私网或本机回环地址（SSRF 防护）".into());
            }
        }
        url::Host::Ipv6(v6) => {
            if is_disallowed_ipv6(v6) {
                return Err("已拒绝访问私网或本机回环地址（SSRF 防护）".into());
            }
        }
        url::Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty()
                || lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
            {
                return Err("已拒绝访问本机或内网域名（SSRF 防护）".into());
            }
            let port = url.port_or_known_default().unwrap_or(443);
            if let Ok(addrs) = (domain, port).to_socket_addrs() {
                let mut saw_any = false;
                for addr in addrs {
                    saw_any = true;
                    if is_disallowed_ip(addr.ip()) {
                        return Err("远程域名解析到私网或回环 IP，已拒绝请求（SSRF 防护）".into());
                    }
                }
                if !saw_any {
                    return Err("无法解析远程域名地址".into());
                }
            }
        }
    }
    Ok(url)
}

fn valid_github_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn valid_git_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && !value.contains("..")
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '?' | '#' | '\\'))
}

fn sanitize_subpath(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let trimmed = trimmed
        .strip_suffix("/SKILL.md")
        .or_else(|| (trimmed == "SKILL.md").then_some(""))
        .unwrap_or(trimmed)
        .trim_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let path = Path::new(trimmed);
    if path
        .components()
        .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err("Skills 子路径包含越界或无效片段".into());
    }
    Ok(Some(trimmed.to_owned()))
}

/// Parses GitHub specs in any of these forms:
/// - `owner/repo`
/// - `owner/repo@ref`
/// - `owner/repo#subpath`
/// - `https://github.com/owner/repo`
/// - `https://github.com/owner/repo/tree/<ref>/<subpath>`
/// - `https://github.com/owner/repo/blob/<ref>/<subpath>/SKILL.md`
pub fn parse_github_source(raw: &str) -> Result<GitHubSkillSource, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 GitHub 仓库（owner/repo）或完整 GitHub URL".into());
    }
    let lower_raw = trimmed.to_ascii_lowercase();
    if trimmed.contains("/../")
        || trimmed.ends_with("/..")
        || trimmed.starts_with("../")
        || trimmed.contains('\\')
        || lower_raw.contains("%2e%2e")
    {
        return Err("GitHub 来源路径包含越界片段".into());
    }

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let url = Url::parse(trimmed).map_err(|_| "GitHub URL 格式无效")?;
        if url.scheme() != "https" {
            return Err("GitHub 来源仅支持 HTTPS 地址".into());
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err("GitHub URL 不允许包含认证信息".into());
        }
        let host = url
            .host_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(host.as_str(), "github.com" | "www.github.com") {
            return Err("请输入 github.com 仓库地址".into());
        }
        let segments: Vec<&str> = url
            .path_segments()
            .map(|iter| iter.filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        if segments.len() < 2 {
            return Err("GitHub URL 缺少 owner/repo 路径".into());
        }
        let owner = segments[0];
        let repo = segments[1].strip_suffix(".git").unwrap_or(segments[1]);
        if !valid_github_segment(owner) || !valid_github_segment(repo) {
            return Err("GitHub 仓库名称无效".into());
        }
        let mut git_ref = None;
        let mut subpath = None;
        if segments.len() >= 4 && matches!(segments[2], "tree" | "blob") {
            let candidate_ref = segments[3];
            if !valid_git_ref(candidate_ref) {
                return Err("GitHub 分支或引用名称无效".into());
            }
            git_ref = Some(candidate_ref.to_owned());
            if segments.len() > 4 {
                subpath = sanitize_subpath(&segments[4..].join("/"))?;
            }
        } else if let Some(fragment) = url.fragment() {
            subpath = sanitize_subpath(fragment)?;
        }
        return Ok(GitHubSkillSource {
            owner: owner.to_owned(),
            repo: repo.to_owned(),
            git_ref,
            subpath,
        });
    }

    // Shorthand: owner/repo[@ref][#subpath]
    let (before_hash, hash_subpath) = match trimmed.split_once('#') {
        Some((left, right)) => (left, sanitize_subpath(right)?),
        None => (trimmed, None),
    };
    let (slug, git_ref) = match before_hash.split_once('@') {
        Some((left, right)) => {
            if !valid_git_ref(right) {
                return Err("GitHub 分支或引用名称无效".into());
            }
            (left, Some(right.to_owned()))
        }
        None => (before_hash, None),
    };
    let parts: Vec<&str> = slug.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() < 2 {
        return Err("请使用 owner/repo 格式或完整 GitHub URL".into());
    }
    let owner = parts[0];
    let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    if !valid_github_segment(owner) || !valid_github_segment(repo) {
        return Err("GitHub 仓库名称无效".into());
    }
    let subpath = if parts.len() > 2 {
        sanitize_subpath(&parts[2..].join("/"))?
    } else {
        hash_subpath
    };
    Ok(GitHubSkillSource {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        git_ref,
        subpath,
    })
}

enum DownloadOutcome {
    Modified {
        bytes: Vec<u8>,
        etag: Option<String>,
        resolved_ref: String,
    },
    NotModified {
        etag: Option<String>,
    },
}

fn fetch_archive_url(
    url: &str,
    if_none_match: Option<&str>,
    enforce_public_https: bool,
) -> Result<(u16, Option<String>, Vec<u8>), String> {
    let parsed = if enforce_public_https {
        validate_public_https_url(url)?
    } else {
        Url::parse(url).map_err(|_| "归档 URL 无效".to_owned())?
    };
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REMOTE_TIMEOUT)
        .user_agent(format!("Cliora/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| format!("无法建立 HTTPS 客户端：{error}"))?;
    let mut request = client.get(parsed);
    if let Some(etag) = if_none_match.filter(|s| !s.trim().is_empty()) {
        request = request.header("If-None-Match", etag.trim());
    }
    let mut response = request.send().map_err(|error| {
        if error.is_timeout() {
            "获取远程 Skills 归档超时".to_owned()
        } else {
            format!("无法连接远程 Skills 归档：{error}")
        }
    })?;
    let status = response.status().as_u16();
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if status == 304 {
        return Ok((304, etag, Vec::new()));
    }
    if (300..400).contains(&status) {
        return Err("远程 Skills 归档发生重定向，出于安全策略已中止下载".into());
    }
    if status == 429 {
        return Err("远程仓库触发频率限制（HTTP 429），请稍后重试".into());
    }
    if !(200..300).contains(&status) {
        return Ok((status, etag, Vec::new()));
    }
    let mut bytes = Vec::new();
    response
        .by_ref()
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取远程 Skills 归档失败：{error}"))?;
    if bytes.len() > MAX_BYTES {
        return Err("远程 Skills 归档超过 12 MiB 上限".into());
    }
    Ok((status, etag, bytes))
}

fn download_github_archive(
    spec: &GitHubSkillSource,
    if_none_match: Option<&str>,
) -> Result<DownloadOutcome, String> {
    let ref_candidates: Vec<(String, String)> = match &spec.git_ref {
        Some(custom) => vec![
            (
                custom.clone(),
                format!(
                    "https://codeload.github.com/{}/{}/zip/refs/heads/{custom}",
                    spec.owner, spec.repo
                ),
            ),
            (
                custom.clone(),
                format!(
                    "https://codeload.github.com/{}/{}/zip/refs/tags/{custom}",
                    spec.owner, spec.repo
                ),
            ),
            (
                custom.clone(),
                format!(
                    "https://codeload.github.com/{}/{}/zip/{custom}",
                    spec.owner, spec.repo
                ),
            ),
        ],
        None => vec![
            (
                "main".to_owned(),
                format!(
                    "https://codeload.github.com/{}/{}/zip/refs/heads/main",
                    spec.owner, spec.repo
                ),
            ),
            (
                "master".to_owned(),
                format!(
                    "https://codeload.github.com/{}/{}/zip/refs/heads/master",
                    spec.owner, spec.repo
                ),
            ),
        ],
    };

    let mut last_status = 404u16;
    for (resolved_ref, url) in ref_candidates {
        let (status, etag, bytes) = fetch_archive_url(&url, if_none_match, true)?;
        if status == 304 {
            return Ok(DownloadOutcome::NotModified { etag });
        }
        if (200..300).contains(&status) {
            return Ok(DownloadOutcome::Modified {
                bytes,
                etag,
                resolved_ref,
            });
        }
        last_status = status;
        if status != 404 {
            break;
        }
    }
    Err(match last_status {
        404 => format!(
            "未找到 GitHub 仓库或分支：{}/{}（请确认仓库公开且分支名正确）",
            spec.owner, spec.repo
        ),
        403 => "GitHub 拒绝访问（HTTP 403，可能触发限流或为私有仓库）".into(),
        code => format!("GitHub 归档拉取失败（HTTP {code}）"),
    })
}

/// Strips the single top-level `<repo>-<ref>/` wrapper directory that GitHub
/// zipballs wrap all archive entries inside.
pub(crate) fn strip_single_top_dir(
    archive_files: BTreeMap<String, Vec<u8>>,
) -> BTreeMap<String, Vec<u8>> {
    let mut top_dirs = archive_files
        .keys()
        .filter_map(|path| path.split_once('/').map(|(first, _)| first))
        .collect::<std::collections::HashSet<_>>();
    let all_nested = archive_files.keys().all(|path| path.contains('/'));
    if all_nested && top_dirs.len() == 1 {
        let prefix = format!("{}/", top_dirs.drain().next().unwrap());
        return archive_files
            .into_iter()
            .filter_map(|(path, bytes)| {
                path.strip_prefix(&prefix)
                    .filter(|rest| !rest.is_empty())
                    .map(|rest| (rest.to_owned(), bytes))
            })
            .collect();
    }
    archive_files
}

fn discover_skills_in_files(
    spec: &GitHubSkillSource,
    resolved_ref: &str,
    etag: Option<String>,
    stripped_files: &BTreeMap<String, Vec<u8>>,
) -> Result<GitHubSkillDiscovery, String> {
    let roots = skills::zip_roots(stripped_files);
    let filter_subpath = spec.subpath.as_deref();
    let matching_roots: Vec<String> = roots
        .into_iter()
        .filter(|root| match filter_subpath {
            None => true,
            Some(prefix) => root == prefix || root.starts_with(&format!("{prefix}/")),
        })
        .collect();
    if matching_roots.is_empty() {
        return Err("仓库归档（或指定子路径）中未找到包含 SKILL.md 的技能包".into());
    }

    let source_label = spec.canonical_url();
    let mut entries = Vec::new();
    for root in matching_roots {
        let candidate_source = if root.is_empty() {
            format!("{}/{}", spec.owner, spec.repo)
        } else {
            source_label.clone()
        };
        let upstream = SkillUpstreamMeta {
            source_kind: "github".into(),
            upstream_repo: Some(spec.repo_slug()),
            upstream_ref: Some(resolved_ref.to_owned()),
            upstream_subpath: (!root.is_empty()).then(|| root.clone()),
            upstream_etag: etag.clone(),
            last_checked_at: Some(now_secs()),
        };
        // Only copy the subset of files under `root` to build this candidate.
        let mut scoped = BTreeMap::new();
        for (path, bytes) in stripped_files {
            if root.is_empty() || path == &root || path.starts_with(&format!("{root}/")) {
                scoped.insert(path.clone(), bytes.clone());
            }
        }
        if let Ok(candidate) = skills::candidate_from_zip_files(
            &candidate_source,
            root.clone(),
            scoped,
            upstream,
        ) {
            let issues = candidate.manifest.issue_codes();
            entries.push(RemoteSkillEntry {
                name: candidate.name,
                subpath: root,
                description: candidate.manifest.description,
                compatibility: candidate.manifest.compatibility,
                file_count: candidate.files.len(),
                digest: candidate.digest,
                issues,
            });
        }
    }
    if entries.is_empty() {
        return Err("未找到符合命名与安全规范的 Skills 包".into());
    }
    Ok(GitHubSkillDiscovery {
        repo: spec.repo_slug(),
        git_ref: resolved_ref.to_owned(),
        etag,
        skills: entries,
    })
}

fn build_github_candidate_from_zip_bytes(
    spec: &GitHubSkillSource,
    resolved_ref: &str,
    etag: Option<String>,
    source_kind: &str,
    subpath_override: Option<&str>,
    zip_bytes: Vec<u8>,
) -> Result<Candidate, String> {
    let raw_files = skills::zip_files(zip_bytes)?;
    let stripped = strip_single_top_dir(raw_files);
    let chosen_subpath = match subpath_override.and_then(|s| sanitize_subpath(s).transpose()) {
        Some(res) => Some(res?),
        None => spec.subpath.clone(),
    };
    let prefix = match chosen_subpath {
        Some(prefix) => {
            if stripped.contains_key(&format!("{prefix}/SKILL.md")) {
                prefix
            } else {
                let nested: Vec<String> = skills::zip_roots(&stripped)
                    .into_iter()
                    .filter(|r| r == &prefix || r.starts_with(&format!("{prefix}/")))
                    .collect();
                if nested.len() == 1 {
                    nested[0].clone()
                } else {
                    return Err("指定子路径下找到零个或多个 SKILL.md，请明确选择其中一个技能目录".into());
                }
            }
        }
        None => {
            let roots = skills::zip_roots(&stripped);
            if roots.len() != 1 {
                return Err("仓库中包含多个或零个 SKILL.md，请先扫描并勾选要导入的技能目录".into());
            }
            roots[0].clone()
        }
    };

    let upstream = SkillUpstreamMeta {
        source_kind: source_kind.to_owned(),
        upstream_repo: Some(spec.repo_slug()),
        upstream_ref: Some(resolved_ref.to_owned()),
        upstream_subpath: (!prefix.is_empty()).then(|| prefix.clone()),
        upstream_etag: etag,
        last_checked_at: Some(now_secs()),
    };
    let source_base = if prefix.is_empty() {
        format!("https://github.com/{}/{}", spec.owner, spec.repo)
    } else {
        format!(
            "https://github.com/{}/{}/tree/{resolved_ref}",
            spec.owner, spec.repo
        )
    };
    let mut scoped_files = BTreeMap::new();
    for (path, bytes) in stripped {
        if prefix.is_empty() || path.starts_with(&format!("{prefix}/")) {
            if scoped_files.len() >= MAX_FILES {
                return Err("Skills 包文件数量超出上限".into());
            }
            scoped_files.insert(path, bytes);
        }
    }
    skills::candidate_from_zip_files(&source_base, prefix, scoped_files, upstream)
}

/// Inspects a GitHub repository or subpath URL and lists all valid Skill
/// directories found in its archive (strictly read-only, never executes scripts).
pub fn inspect_github_skills(source: &str) -> Result<GitHubSkillDiscovery, String> {
    let spec = parse_github_source(source)?;
    let DownloadOutcome::Modified {
        bytes,
        etag,
        resolved_ref,
    } = download_github_archive(&spec, None)?
    else {
        return Err("未获取到远程仓库归档内容".into());
    };
    let files = strip_single_top_dir(skills::zip_files(bytes)?);
    discover_skills_in_files(&spec, &resolved_ref, etag, &files)
}

/// Previews importing a single Skill from GitHub (returns full file diff + SHA-256
/// against any existing local package of the same name).
pub fn preview_github_skill(
    db: &Database,
    source: &str,
    subpath: Option<&str>,
    source_kind: Option<&str>,
) -> Result<SkillImportPreview, String> {
    let spec = parse_github_source(source)?;
    let DownloadOutcome::Modified {
        bytes,
        etag,
        resolved_ref,
    } = download_github_archive(&spec, None)?
    else {
        return Err("未获取到远程仓库归档内容".into());
    };
    let kind = source_kind.unwrap_or("github");
    let candidate =
        build_github_candidate_from_zip_bytes(&spec, &resolved_ref, etag, kind, subpath, bytes)?;
    skills::preview_candidate(db, &candidate)
}

fn import_github_spec_from_outcome(
    db: &Database,
    spec: &GitHubSkillSource,
    outcome: DownloadOutcome,
    subpath: Option<&str>,
    source_kind: Option<&str>,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    let DownloadOutcome::Modified {
        bytes,
        etag,
        resolved_ref,
    } = outcome
    else {
        return Err("未获取到远程仓库归档内容".into());
    };
    let kind = source_kind.unwrap_or("github");
    let candidate =
        build_github_candidate_from_zip_bytes(spec, &resolved_ref, etag, kind, subpath, bytes)?;
    skills::save_candidate(db, candidate, expected_new, expected_existing)
}

fn import_github_spec(
    db: &Database,
    spec: &GitHubSkillSource,
    subpath: Option<&str>,
    source_kind: Option<&str>,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    let outcome = download_github_archive(spec, None)?;
    import_github_spec_from_outcome(
        db,
        spec,
        outcome,
        subpath,
        source_kind,
        expected_new,
        expected_existing,
    )
}

fn github_spec_from_package(pkg: &SkillPackage) -> Result<GitHubSkillSource, String> {
    let repo = pkg
        .upstream_repo
        .as_deref()
        .ok_or("该 Skill 缺少上游仓库元数据")?;
    let (owner, repo_name) = repo
        .split_once('/')
        .filter(|(o, r)| valid_github_segment(o) && valid_github_segment(r))
        .ok_or("该 Skill 的上游仓库格式无效")?;
    if let Some(git_ref) = pkg.upstream_ref.as_deref() {
        if !valid_git_ref(git_ref) {
            return Err("该 Skill 的上游分支或引用名称无效".into());
        }
    }
    Ok(GitHubSkillSource {
        owner: owner.to_owned(),
        repo: repo_name.to_owned(),
        git_ref: pkg.upstream_ref.clone(),
        subpath: pkg.upstream_subpath.clone(),
    })
}

/// Imports a previewed GitHub Skill into the local library with CAS digest
/// verification and persists upstream tracking metadata.
pub fn import_github_skill(
    db: &Database,
    source: &str,
    subpath: Option<&str>,
    source_kind: Option<&str>,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    let spec = parse_github_source(source)?;
    import_github_spec(
        db,
        &spec,
        subpath,
        source_kind,
        expected_new,
        expected_existing,
    )
}

fn parse_public_index_entries(json: &Value) -> Vec<PublicSkillEntry> {
    let items = json
        .as_array()
        .or_else(|| json.get("skills").and_then(Value::as_array))
        .or_else(|| json.get("items").and_then(Value::as_array))
        .or_else(|| json.get("results").and_then(Value::as_array));
    let Some(items) = items else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items.iter().take(50) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let raw_name = obj
            .get("name")
            .or_else(|| obj.get("skillId"))
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let raw_repo = obj
            .get("repo")
            .or_else(|| obj.get("source"))
            .or_else(|| obj.get("topSource"))
            .or_else(|| obj.get("github"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if raw_name.is_empty() || raw_repo.is_empty() {
            continue;
        }
        let Ok(parsed_repo) = parse_github_source(raw_repo) else {
            continue;
        };
        let subpath = obj
            .get("subpath")
            .or_else(|| obj.get("path"))
            .and_then(Value::as_str)
            .and_then(|s| sanitize_subpath(s).ok().flatten())
            .or(parsed_repo.subpath.clone());
        let git_ref = obj
            .get("ref")
            .or_else(|| obj.get("branch"))
            .and_then(Value::as_str)
            .filter(|s| valid_git_ref(s))
            .map(str::to_owned)
            .or(parsed_repo.git_ref.clone());
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let installs = obj
            .get("installs")
            .or_else(|| obj.get("downloads"))
            .and_then(Value::as_u64);
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}/{}", parsed_repo.repo_slug(), raw_name));
        let source_url = Some(parsed_repo.canonical_url());
        let name = if skill_manifest::valid_name(raw_name) {
            raw_name.to_owned()
        } else {
            raw_name.to_ascii_lowercase().replace('_', "-")
        };
        out.push(PublicSkillEntry {
            id,
            name,
            description,
            repo: parsed_repo.repo_slug(),
            git_ref,
            subpath,
            source_url,
            installs,
        });
    }
    out
}

/// Searches a replaceable read-only public Skill directory index (defaults to
/// `https://skills.sh`). Degrades gracefully when offline, rate-limited, or
/// unreachable so local and direct GitHub imports stay unaffected.
pub fn search_public_skill_index(
    query: &str,
    index_url: Option<&str>,
) -> Result<PublicSkillSearchResult, String> {
    let base = index_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PUBLIC_SKILL_INDEX)
        .trim_end_matches('/');
    validate_public_https_url(base)?;
    search_public_skill_index_at(base, query, true)
}

fn search_public_skill_index_at(
    base: &str,
    query: &str,
    enforce_public_https: bool,
) -> Result<PublicSkillSearchResult, String> {
    let mut url = Url::parse(&format!("{base}/api/search"))
        .map_err(|_| "公共 Skill 索引地址无效".to_owned())?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("q", query.trim());
        pairs.append_pair("limit", "20");
    }
    if enforce_public_https {
        validate_public_https_url(url.as_str())?;
    }
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(INDEX_TIMEOUT)
        .user_agent(format!("Cliora/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;

    let degraded = |notice: String| {
        Ok(PublicSkillSearchResult {
            index_url: base.to_owned(),
            entries: Vec::new(),
            degraded: true,
            notice: Some(notice),
        })
    };

    let mut response = match client.get(url).send() {
        Ok(resp) => resp,
        Err(error) => {
            let reason = if error.is_timeout() {
                "公共 Skill 索引请求超时"
            } else {
                "当前处于离线状态或无法访问公共 Skill 索引"
            };
            return degraded(format!(
                "{reason}，可直接输入 GitHub 仓库（owner/repo）或本地目录导入。"
            ));
        }
    };
    let status = response.status().as_u16();
    if status == 429 {
        return degraded(
            "公共 Skill 索引当前触发频率限制（HTTP 429），请稍后再试或直接输入 GitHub 仓库地址导入。"
                .into(),
        );
    }
    if !(200..300).contains(&status) {
        return degraded(format!(
            "公共 Skill 索引返回 HTTP {status}，已降级；可直接输入 GitHub 仓库地址导入。"
        ));
    }
    let mut bytes = Vec::new();
    if response
        .by_ref()
        .take((MAX_INDEX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > MAX_INDEX_BYTES
    {
        return degraded("公共 Skill 索引响应过大或读取中断，已降级。".into());
    }
    let Ok(json) = serde_json::from_slice::<Value>(&bytes) else {
        return degraded("公共 Skill 索引响应格式变化，已降级；可直接通过 GitHub 仓库导入。".into());
    };
    let entries = parse_public_index_entries(&json);
    Ok(PublicSkillSearchResult {
        index_url: base.to_owned(),
        entries,
        degraded: false,
        notice: None,
    })
}

/// Checks whether a single remote-tracked Skill package has upstream changes.
/// Never modifies local package files; returns a full diff preview when an
/// update is available.
pub fn check_skill_updates(db: &Database, package_id: &str) -> Result<SkillUpdateCheck, String> {
    let (pkg, _files) = skills::package(db, package_id)?;
    let checked_at = now_secs();
    match pkg.source_kind.as_str() {
        "github" | "registry" => {
            let spec = match github_spec_from_package(&pkg) {
                Ok(spec) => spec,
                Err(error) => {
                    return Ok(SkillUpdateCheck {
                        package_id: pkg.id,
                        name: pkg.name,
                        status: "unsupported_source",
                        current_digest: pkg.digest,
                        upstream_digest: None,
                        upstream_etag: pkg.upstream_etag,
                        preview: None,
                        error: Some(error),
                        checked_at,
                    });
                }
            };
            match download_github_archive(&spec, pkg.upstream_etag.as_deref()) {
                Ok(DownloadOutcome::NotModified { etag }) => {
                    let _ = skills::update_last_checked(db, &pkg.id, checked_at, etag.as_deref());
                    Ok(SkillUpdateCheck {
                        package_id: pkg.id,
                        name: pkg.name,
                        status: "up_to_date",
                        current_digest: pkg.digest.clone(),
                        upstream_digest: Some(pkg.digest),
                        upstream_etag: etag.or(pkg.upstream_etag),
                        preview: None,
                        error: None,
                        checked_at,
                    })
                }
                Ok(DownloadOutcome::Modified {
                    bytes,
                    etag,
                    resolved_ref,
                }) => evaluate_update_from_archive(
                    db,
                    &pkg,
                    &spec,
                    &resolved_ref,
                    etag,
                    bytes,
                    checked_at,
                ),
                Err(error) => Ok(SkillUpdateCheck {
                    package_id: pkg.id,
                    name: pkg.name,
                    status: "error",
                    current_digest: pkg.digest,
                    upstream_digest: None,
                    upstream_etag: pkg.upstream_etag,
                    preview: None,
                    error: Some(error),
                    checked_at,
                }),
            }
        }
        "https_zip" => {
            let base_url = pkg.source.split('#').next().unwrap_or(&pkg.source);
            let subpath = pkg.source.split_once('#').map(|(_, s)| s);
            check_https_zip_update_at(db, &pkg, base_url, subpath, checked_at, true)
        }
        _ => Ok(SkillUpdateCheck {
            package_id: pkg.id,
            name: pkg.name,
            status: "unsupported_source",
            current_digest: pkg.digest,
            upstream_digest: None,
            upstream_etag: None,
            preview: None,
            error: Some("本地目录或本地 ZIP 导入的 Skill 无远程上游".into()),
            checked_at,
        }),
    }
}

fn check_https_zip_update_at(
    db: &Database,
    pkg: &SkillPackage,
    base_url: &str,
    subpath: Option<&str>,
    checked_at: u64,
    enforce_public_https: bool,
) -> Result<SkillUpdateCheck, String> {
    match fetch_archive_url(base_url, pkg.upstream_etag.as_deref(), enforce_public_https) {
        Ok((304, etag, _)) => {
            let _ = skills::update_last_checked(db, &pkg.id, checked_at, etag.as_deref());
            Ok(SkillUpdateCheck {
                package_id: pkg.id.clone(),
                name: pkg.name.clone(),
                status: "up_to_date",
                current_digest: pkg.digest.clone(),
                upstream_digest: Some(pkg.digest.clone()),
                upstream_etag: etag.or_else(|| pkg.upstream_etag.clone()),
                preview: None,
                error: None,
                checked_at,
            })
        }
        Ok((status, etag, bytes)) if (200..300).contains(&status) => {
            let archive_files = skills::zip_files(bytes)?;
            let prefix = subpath.unwrap_or("").to_owned();
            let candidate = skills::candidate_from_zip_files(
                base_url,
                prefix,
                archive_files,
                SkillUpstreamMeta::https_zip(etag.clone(), Some(checked_at)),
            )?;
            if candidate.digest == pkg.digest {
                let _ = skills::update_last_checked(db, &pkg.id, checked_at, etag.as_deref());
                Ok(SkillUpdateCheck {
                    package_id: pkg.id.clone(),
                    name: pkg.name.clone(),
                    status: "up_to_date",
                    current_digest: pkg.digest.clone(),
                    upstream_digest: Some(candidate.digest),
                    upstream_etag: etag.or_else(|| pkg.upstream_etag.clone()),
                    preview: None,
                    error: None,
                    checked_at,
                })
            } else {
                let _ = skills::update_last_checked(db, &pkg.id, checked_at, None);
                let preview = skills::preview_candidate(db, &candidate)?;
                Ok(SkillUpdateCheck {
                    package_id: pkg.id.clone(),
                    name: pkg.name.clone(),
                    status: "update_available",
                    current_digest: pkg.digest.clone(),
                    upstream_digest: Some(candidate.digest),
                    upstream_etag: etag,
                    preview: Some(preview),
                    error: None,
                    checked_at,
                })
            }
        }
        Ok((status, _, _)) => Ok(SkillUpdateCheck {
            package_id: pkg.id.clone(),
            name: pkg.name.clone(),
            status: "error",
            current_digest: pkg.digest.clone(),
            upstream_digest: None,
            upstream_etag: pkg.upstream_etag.clone(),
            preview: None,
            error: Some(format!("远程 ZIP 返回 HTTP {status}")),
            checked_at,
        }),
        Err(error) => Ok(SkillUpdateCheck {
            package_id: pkg.id.clone(),
            name: pkg.name.clone(),
            status: "error",
            current_digest: pkg.digest.clone(),
            upstream_digest: None,
            upstream_etag: pkg.upstream_etag.clone(),
            preview: None,
            error: Some(error),
            checked_at,
        }),
    }
}

fn evaluate_update_from_archive(
    db: &Database,
    pkg: &SkillPackage,
    spec: &GitHubSkillSource,
    resolved_ref: &str,
    etag: Option<String>,
    bytes: Vec<u8>,
    checked_at: u64,
) -> Result<SkillUpdateCheck, String> {
    let candidate = build_github_candidate_from_zip_bytes(
        spec,
        resolved_ref,
        etag.clone(),
        &pkg.source_kind,
        pkg.upstream_subpath.as_deref(),
        bytes,
    )?;
    // Update only `last_checked_at`; never overwrite local files or etag before user confirms.
    let _ = skills::update_last_checked(db, &pkg.id, checked_at, None);
    if candidate.digest == pkg.digest {
        let _ = skills::update_last_checked(db, &pkg.id, checked_at, etag.as_deref());
        return Ok(SkillUpdateCheck {
            package_id: pkg.id.clone(),
            name: pkg.name.clone(),
            status: "up_to_date",
            current_digest: pkg.digest.clone(),
            upstream_digest: Some(candidate.digest),
            upstream_etag: etag,
            preview: None,
            error: None,
            checked_at,
        });
    }
    let preview = skills::preview_candidate(db, &candidate)?;
    Ok(SkillUpdateCheck {
        package_id: pkg.id.clone(),
        name: pkg.name.clone(),
        status: "update_available",
        current_digest: pkg.digest.clone(),
        upstream_digest: Some(candidate.digest),
        upstream_etag: etag,
        preview: Some(preview),
        error: None,
        checked_at,
    })
}

/// Checks updates for all remote-tracked skills in the library.
pub fn check_all_skill_updates(db: &Database) -> Result<Vec<SkillUpdateCheck>, String> {
    let packages = skills::list(db)?;
    let mut results = Vec::new();
    for pkg in packages {
        if matches!(pkg.source_kind.as_str(), "github" | "registry" | "https_zip") {
            results.push(check_skill_updates(db, &pkg.id)?);
        }
    }
    Ok(results)
}

/// Applies a confirmed upstream update for a remote-tracked Skill package using
/// CAS digest verification (`expected_new` + `expected_existing`).
pub fn apply_skill_update(
    db: &Database,
    package_id: &str,
    expected_new: &str,
    expected_existing: &str,
) -> Result<SkillPackage, String> {
    let (pkg, _) = skills::package(db, package_id)?;
    match pkg.source_kind.as_str() {
        "github" | "registry" => {
            let spec = github_spec_from_package(&pkg)?;
            import_github_spec(
                db,
                &spec,
                pkg.upstream_subpath.as_deref(),
                Some(&pkg.source_kind),
                Some(expected_new),
                Some(expected_existing),
            )
        }
        "https_zip" => {
            let base_url = pkg.source.split('#').next().unwrap_or(&pkg.source);
            let subpath = pkg.source.split_once('#').map(|(_, s)| s);
            let (status, etag, bytes) = fetch_archive_url(base_url, None, true)?;
            if !(200..300).contains(&status) {
                return Err(format!("远程 ZIP 返回 HTTP {status}"));
            }
            let archive_files = skills::zip_files(bytes)?;
            let prefix = subpath.unwrap_or("").to_owned();
            let candidate = skills::candidate_from_zip_files(
                base_url,
                prefix,
                archive_files,
                SkillUpstreamMeta::https_zip(etag, Some(now_secs())),
            )?;
            skills::save_candidate(db, candidate, Some(expected_new), Some(expected_existing))
        }
        _ => Err("本地来源的 Skill 不支持远程自动更新".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, Cursor, Write};
    use std::net::TcpListener;
    use zip::write::SimpleFileOptions;

    fn make_zip(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            for (name, content, mode) in entries {
                let mut opts = SimpleFileOptions::default();
                if let Some(m) = mode {
                    opts = opts.unix_permissions(*m);
                }
                writer.start_file(*name, opts).unwrap();
                writer.write_all(content).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn ssrf_guard_rejects_private_loopback_link_local_and_non_https() {
        for bad in [
            "http://github.com/owner/repo",
            "https://127.0.0.1/archive.zip",
            "https://10.0.0.1/archive.zip",
            "https://172.16.0.1/archive.zip",
            "https://192.168.1.1/archive.zip",
            "https://169.254.169.254/latest/meta-data",
            "https://100.64.0.5/archive.zip",
            "https://[::1]/archive.zip",
            "https://[fc00::1]/archive.zip",
            "https://[::ffff:127.0.0.1]/archive.zip",
            "https://localhost/archive.zip",
            "https://foo.localhost/archive.zip",
            "https://user:pass@github.com/owner/repo",
        ] {
            assert!(
                validate_public_https_url(bad).is_err(),
                "expected SSRF guard to reject {bad}"
            );
        }
    }

    #[test]
    fn parses_github_shorthand_tree_and_blob_urls_and_rejects_traversal() {
        let simple = parse_github_source("acme/my-skills").unwrap();
        assert_eq!(simple.owner, "acme");
        assert_eq!(simple.repo, "my-skills");
        assert_eq!(simple.git_ref, None);
        assert_eq!(simple.subpath, None);

        let tree = parse_github_source(
            "https://github.com/acme/my-skills/tree/main/skills/code-review",
        )
        .unwrap();
        assert_eq!(tree.git_ref.as_deref(), Some("main"));
        assert_eq!(tree.subpath.as_deref(), Some("skills/code-review"));

        let blob = parse_github_source(
            "https://github.com/acme/my-skills/blob/v2/skills/code-review/SKILL.md",
        )
        .unwrap();
        assert_eq!(blob.git_ref.as_deref(), Some("v2"));
        assert_eq!(blob.subpath.as_deref(), Some("skills/code-review"));

        assert!(parse_github_source("https://github.com/acme/repo/tree/main/../../etc").is_err());
        assert!(parse_github_source("http://github.com/acme/repo").is_err());
    }

    #[test]
    fn github_archive_discovery_import_and_upstream_diff_check_preserve_security_bounds() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let spec = parse_github_source("acme/skills-pack").unwrap();

        // Multi-skill archive wrapped in GitHub's `<repo>-main/` top directory
        let zip_v1 = make_zip(&[
            (
                "skills-pack-main/skills/alpha-skill/SKILL.md",
                b"---\nname: alpha-skill\ndescription: Alpha v1\n---\n# Alpha\n",
                None,
            ),
            (
                "skills-pack-main/skills/alpha-skill/helper.txt",
                b"v1-asset",
                None,
            ),
            (
                "skills-pack-main/skills/beta-skill/SKILL.md",
                b"---\nname: beta-skill\ndescription: Beta v1\n---\n# Beta\n",
                None,
            ),
        ]);

        let stripped = strip_single_top_dir(skills::zip_files(zip_v1.clone()).unwrap());
        let discovered =
            discover_skills_in_files(&spec, "main", Some("\"etag-v1\"".into()), &stripped)
                .unwrap();
        assert_eq!(discovered.skills.len(), 2);
        assert!(discovered.skills.iter().any(|s| s.name == "alpha-skill"));
        assert!(discovered.skills.iter().any(|s| s.name == "beta-skill"));

        // Import alpha-skill and verify upstream columns are persisted in SQLite
        let cand_v1 = build_github_candidate_from_zip_bytes(
            &spec,
            "main",
            Some("\"etag-v1\"".into()),
            "github",
            Some("skills/alpha-skill"),
            zip_v1,
        )
        .unwrap();
        let preview = skills::preview_candidate(&db, &cand_v1).unwrap();
        let saved = skills::save_candidate(&db, cand_v1, Some(&preview.digest), None).unwrap();
        assert_eq!(saved.source_kind, "github");
        assert_eq!(saved.upstream_repo.as_deref(), Some("acme/skills-pack"));
        assert_eq!(saved.upstream_ref.as_deref(), Some("main"));
        assert_eq!(saved.upstream_subpath.as_deref(), Some("skills/alpha-skill"));
        assert_eq!(saved.upstream_etag.as_deref(), Some("\"etag-v1\""));

        // Simulate upstream v2 update: check returns update_available with diff, local DB stays v1
        let zip_v2 = make_zip(&[
            (
                "skills-pack-main/skills/alpha-skill/SKILL.md",
                b"---\nname: alpha-skill\ndescription: Alpha v2\n---\n# Alpha v2\n",
                None,
            ),
            (
                "skills-pack-main/skills/alpha-skill/helper.txt",
                b"v2-asset",
                None,
            ),
        ]);
        let check = evaluate_update_from_archive(
            &db,
            &saved,
            &spec,
            "main",
            Some("\"etag-v2\"".into()),
            zip_v2.clone(),
            now_secs(),
        )
        .unwrap();
        assert_eq!(check.status, "update_available");
        let diff_preview = check.preview.expect("diff preview");
        assert_eq!(diff_preview.changed_files.len(), 2);
        assert!(diff_preview
            .changes
            .iter()
            .all(|c| c.before_digest.is_some() && c.after_digest.is_some()));

        // Local package digest must still be v1 until confirmed
        let still_v1 = skills::list(&db).unwrap();
        assert_eq!(still_v1[0].digest, saved.digest);

        // Reject symlink archive (created with ZipWriter::add_symlink)
        let mut sym_cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut sym_cursor);
            writer
                .start_file(
                    "skills-pack-main/skills/evil/SKILL.md",
                    SimpleFileOptions::default(),
                )
                .unwrap();
            writer
                .write_all(b"---\nname: evil\ndescription: Evil\n---\n")
                .unwrap();
            writer
                .add_symlink(
                    "skills-pack-main/skills/evil/link",
                    "/etc/passwd",
                    SimpleFileOptions::default(),
                )
                .unwrap();
            writer.finish().unwrap();
        }
        assert!(skills::zip_files(sym_cursor.into_inner()).is_err());

        // Reject ZipSlip traversal archive
        let traversal_zip = make_zip(&[("../../outside.txt", b"boom", None)]);
        assert!(skills::zip_files(traversal_zip).is_err());
    }

    #[test]
    fn public_index_parses_entries_and_degrades_gracefully_on_rate_limit_or_offline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for step in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                if step == 0 {
                    let body = r#"{"skills":[{"id":"s1","name":"code-review","description":"Review PRs","source":"acme/skills","path":"skills/code-review","installs":420}]}"#;
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .unwrap();
                } else {
                    write!(
                        stream,
                        "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                }
            }
        });

        let ok = search_public_skill_index_at(&format!("http://{addr}"), "review", false).unwrap();
        assert!(!ok.degraded);
        assert_eq!(ok.entries.len(), 1);
        assert_eq!(ok.entries[0].name, "code-review");
        assert_eq!(ok.entries[0].repo, "acme/skills");
        assert_eq!(ok.entries[0].subpath.as_deref(), Some("skills/code-review"));
        assert_eq!(ok.entries[0].installs, Some(420));

        let limited =
            search_public_skill_index_at(&format!("http://{addr}"), "review", false).unwrap();
        assert!(limited.degraded);
        assert!(limited.entries.is_empty());
        assert!(limited.notice.as_deref().unwrap_or("").contains("429"));

        server.join().unwrap();
    }

    #[test]
    fn github_slash_branch_update_preserves_git_ref_without_url_roundtrip_truncation() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let spec = parse_github_source("acme/skills-pack@release/v1#skills/alpha-skill").unwrap();
        assert_eq!(spec.git_ref.as_deref(), Some("release/v1"));
        assert_eq!(spec.subpath.as_deref(), Some("skills/alpha-skill"));

        let zip_v1 = make_zip(&[(
            "skills-pack-release-v1/skills/alpha-skill/SKILL.md",
            b"---\nname: alpha-skill\ndescription: Alpha v1\n---\n# v1\n",
            None,
        )]);
        let saved = import_github_spec_from_outcome(
            &db,
            &spec,
            DownloadOutcome::Modified {
                bytes: zip_v1,
                etag: Some("\"etag-v1\"".into()),
                resolved_ref: "release/v1".into(),
            },
            spec.subpath.as_deref(),
            Some("github"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(saved.upstream_ref.as_deref(), Some("release/v1"));
        assert_eq!(saved.upstream_subpath.as_deref(), Some("skills/alpha-skill"));

        // Reconstructing spec directly from saved package must NOT truncate `release/v1`.
        let reconstructed = github_spec_from_package(&saved).unwrap();
        assert_eq!(reconstructed.git_ref.as_deref(), Some("release/v1"));
        assert_eq!(reconstructed.subpath.as_deref(), Some("skills/alpha-skill"));

        let zip_v2 = make_zip(&[(
            "skills-pack-release-v1/skills/alpha-skill/SKILL.md",
            b"---\nname: alpha-skill\ndescription: Alpha v2\n---\n# v2\n",
            None,
        )]);
        let check = evaluate_update_from_archive(
            &db,
            &saved,
            &reconstructed,
            "release/v1",
            Some("\"etag-v2\"".into()),
            zip_v2.clone(),
            now_secs(),
        )
        .unwrap();
        assert_eq!(check.status, "update_available");
        let preview = check.preview.unwrap();

        let updated = import_github_spec_from_outcome(
            &db,
            &reconstructed,
            DownloadOutcome::Modified {
                bytes: zip_v2,
                etag: Some("\"etag-v2\"".into()),
                resolved_ref: "release/v1".into(),
            },
            saved.upstream_subpath.as_deref(),
            Some(&saved.source_kind),
            Some(&preview.digest),
            Some(&saved.digest),
        )
        .unwrap();
        assert_eq!(updated.digest, preview.digest);
        assert_eq!(updated.upstream_ref.as_deref(), Some("release/v1"));
        assert_eq!(updated.upstream_etag.as_deref(), Some("\"etag-v2\""));
    }

    #[test]
    fn https_zip_check_persists_etag_when_unchanged_and_hits_304_on_next_check() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let zip_bytes = make_zip(&[(
            "gamma-skill/SKILL.md",
            b"---\nname: gamma-skill\ndescription: Gamma v1\n---\n# Gamma\n",
            None,
        )]);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}/gamma.zip");
        let zip_for_server = zip_bytes.clone();
        let server = std::thread::spawn(move || {
            for step in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut if_none_match = None;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("if-none-match") {
                            if_none_match = Some(v.trim().to_owned());
                        }
                    }
                }
                if step == 0 {
                    assert!(if_none_match.is_none());
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nETag: \"zip-v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        zip_for_server.len()
                    )
                    .unwrap();
                    stream.write_all(&zip_for_server).unwrap();
                } else {
                    assert_eq!(if_none_match.as_deref(), Some("\"zip-v1\""));
                    write!(
                        stream,
                        "HTTP/1.1 304 Not Modified\r\nETag: \"zip-v1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                }
            }
        });

        // Initial saved https_zip package without persisted etag
        let archive_files = skills::zip_files(zip_bytes).unwrap();
        let candidate = skills::candidate_from_zip_files(
            &url,
            "gamma-skill".into(),
            archive_files,
            SkillUpstreamMeta::https_zip(None, Some(now_secs())),
        )
        .unwrap();
        let saved = skills::save_candidate(&db, candidate, None, None).unwrap();
        assert_eq!(saved.upstream_etag, None);

        // First check: HTTP 200 with matching digest must persist ETag
        let check1 =
            check_https_zip_update_at(&db, &saved, &url, Some("gamma-skill"), now_secs(), false)
                .unwrap();
        assert_eq!(check1.status, "up_to_date");
        assert_eq!(check1.upstream_etag.as_deref(), Some("\"zip-v1\""));

        let (reloaded, _) = skills::package(&db, &saved.id).unwrap();
        assert_eq!(reloaded.upstream_etag.as_deref(), Some("\"zip-v1\""));

        // Second check: sends If-None-Match and receives HTTP 304
        let check2 = check_https_zip_update_at(
            &db,
            &reloaded,
            &url,
            Some("gamma-skill"),
            now_secs(),
            false,
        )
        .unwrap();
        assert_eq!(check2.status, "up_to_date");
        assert_eq!(check2.upstream_etag.as_deref(), Some("\"zip-v1\""));

        server.join().unwrap();
    }
}
