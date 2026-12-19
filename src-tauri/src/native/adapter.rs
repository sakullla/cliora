use std::collections::HashMap;
use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::adapters::{self, CliAdapter, Registry};
use crate::domain::CliId;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub path: String,
    pub version: Option<String>,
    pub source: &'static str,
    pub status: &'static str,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dependency {
    pub name: &'static str,
    pub status: &'static str,
    pub detail: &'static str,
    pub help_url: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub base_url: &'static str,
    pub interface_format: &'static str,
    pub source_url: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFile {
    pub role: &'static str,
    pub path: String,
    pub format: &'static str,
    pub writable: bool,
    pub reason: Option<&'static str>,
    pub sensitive: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capability {
    pub state: &'static str,
    pub reason: &'static str,
    pub evidence: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFacet {
    pub state: &'static str,
    pub reason: &'static str,
}

/// Scope-loaded connection contract shared with `src/types/native.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionPolicy {
    pub api_key: ConnectionFacet,
    pub provider_address: ConnectionFacet,
    pub projection: &'static str,
}

pub fn api_key_writable() -> ConnectionFacet {
    ConnectionFacet { state: "writable", reason: "" }
}

pub fn api_key_scope_denied(reason: &'static str) -> ConnectionFacet {
    ConnectionFacet { state: "scope_denied", reason }
}

pub fn api_key_unsupported(reason: &'static str) -> ConnectionFacet {
    ConnectionFacet { state: "unsupported", reason }
}

pub fn address_configurable() -> ConnectionFacet {
    ConnectionFacet { state: "configurable", reason: "" }
}

pub fn address_unsupported(reason: &'static str) -> ConnectionFacet {
    ConnectionFacet { state: "unsupported", reason }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProbe {
    pub latest_version_supported: bool,
    pub tool: String,
    pub installations: Vec<Installation>,
    pub selected_path: Option<String>,
    pub native_files: Vec<NativeFile>,
    pub native_writes: Capability,
    pub interface_formats: Vec<&'static str>,
    pub install_url: &'static str,
    pub upgrade_hint: &'static str,
    pub dependencies: Vec<Dependency>,
    pub install_command: Option<String>,
    pub upgrade_command: Option<String>,
    pub major_upgrade: Option<crate::adapters::MajorUpgradeAction>,
    pub native_install_command: Option<String>,
    pub npm_install_command: Option<String>,
    pub provider_presets: Vec<ProviderPreset>,
    pub connection_policy: ConnectionPolicy,
}

fn provider_presets(adapter: &dyn CliAdapter, known: bool) -> Vec<ProviderPreset> {
    let formats = if known {
        adapter.interface_formats().to_vec()
    } else {
        Vec::new()
    };
    let mut presets = Vec::new();
    if formats.contains(&"openai_responses") {
        presets.push(ProviderPreset {
            id: "openai",
            label: "OpenAI",
            base_url: "https://api.openai.com/v1",
            interface_format: "openai_responses",
            source_url: "https://developers.openai.com/api/docs",
        });
        presets.push(ProviderPreset {
            id: "xai",
            label: "xAI",
            base_url: "https://api.x.ai/v1",
            interface_format: "openai_responses",
            source_url: "https://docs.x.ai/overview",
        });
    }
    if formats.contains(&"anthropic_messages") {
        presets.push(ProviderPreset {
            id: "anthropic",
            label: "Anthropic API",
            base_url: adapter.anthropic_base_url(),
            interface_format: "anthropic_messages",
            source_url: "https://platform.claude.com/docs/en/api/overview",
        });
    }
    presets
}

fn source_of(path: &Path, adapter: &dyn CliAdapter) -> &'static str {
    // Official prefix launchers can mention node_modules while living in the
    // adapter's install directory. That directory is the native channel, so
    // an npm global reinstall must not be offered for it.
    if adapter.recognizes_native_install_path(path) {
        return "native";
    }
    // Every declared install line contributes its own package identity, so a
    // 2.x shim is recognized exactly like a 1.x shim without ID branching.
    let packages = adapter.npm_packages();
    #[cfg(target_os = "macos")]
    if packages.iter().any(|package| path.canonicalize().is_ok_and(|target| {
        target.to_string_lossy().contains(&format!("/node_modules/{package}/"))
    })) {
        return "npm_shim";
    }
    let ext = path.extension().and_then(|v| v.to_str()).unwrap_or("");
    if ext.eq_ignore_ascii_case("ps1") || ext.eq_ignore_ascii_case("cmd") {
        if let Ok(file) = std::fs::File::open(path) {
            let mut bytes = Vec::new();
            if file.take(16_384).read_to_end(&mut bytes).is_err() {
                return "unknown";
            }
            let sample = String::from_utf8_lossy(&bytes).replace('\\', "/");
            if sample.contains("node_modules/") && packages.iter().any(|package| sample.contains(package)) {
                return "npm_shim";
            }
        }
    }
    // Unix npm links the global binary to the package inside node_modules.
    if !cfg!(windows) && !packages.is_empty() {
        if let Ok(real) = path.canonicalize() {
            let sample = real.to_string_lossy().replace('\\', "/");
            if sample.contains("node_modules/") && packages.iter().any(|package| sample.contains(package)) {
                return "npm_shim";
            }
        }
    }
    // Adapter-owned verified channel (for example Bun's global bin). Applied
    // after npm so existing shim detection is unchanged, and before the unknown
    // fallback so shared services never have to branch on a CLI id.
    if let Some(source) = adapter.installation_source(path) {
        return source;
    }
    "unknown"
}

fn on_path(name: &str) -> bool {
    crate::process_environment::directories()
        .into_iter()
        .any(|dir| {
            if cfg!(windows) {
                dir.join(format!("{name}.exe")).is_file()
                    || dir.join(format!("{name}.cmd")).is_file()
            } else {
                dir.join(name).is_file()
            }
        })
}

fn parse_node_version(output: &str) -> Option<(u32, u32, u32)> {
    let mut parts = output.trim().trim_start_matches('v').split('.');
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn node_version() -> Option<(u32, u32, u32)> {
    // All CLI pages ask about the same runtime. Share overlapping probes and
    // invalidate when PATH or the executable changes (including failed probes).
    type NodeVersion = Option<(u32, u32, u32)>;
    type NodeEvidence = Option<(Instant, String, NodeVersion)>;
    static CACHE: Mutex<NodeEvidence> = Mutex::new(None);
    let path = crate::process_environment::directories().into_iter()
        .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" })).find(|path| path.is_file());
    let stamp = format!("{:?}:{:?}:{:?}", env::var_os("PATH"), path, path.as_ref().and_then(|path| std::fs::metadata(path).ok()).map(|meta| (meta.len(), meta.modified().ok())));
    let mut cache = CACHE.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((at, previous, version)) = cache.as_ref() {
        if previous == &stamp && at.elapsed() < Duration::from_secs(if version.is_some() { 60 } else { 5 }) { return *version; }
    }
    let version = node_version_uncached();
    *cache = Some((Instant::now(), stamp, version));
    version
}

fn node_version_uncached() -> Option<(u32, u32, u32)> {
    if !on_path("node") {
        return None;
    }
    let mut child = crate::background_process::command("node")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    parse_node_version(&String::from_utf8_lossy(&output.stdout))
}

fn node_dependency_status(
    adapter: &dyn CliAdapter,
    version: Option<(u32, u32, u32)>,
) -> &'static str {
    match version {
        None => "missing",
        Some(version)
            if adapter
                .minimum_node_version()
                .is_some_and(|minimum| version < minimum) =>
        {
            "outdated"
        }
        Some(_) => "found",
    }
}

fn dependencies(adapter: &dyn CliAdapter, source: &str, installed: bool, home: &Path, no_candidates: bool) -> Vec<Dependency> {
    // Adapter-owned runtime first: e.g. a Bun-based CLI must not be told to
    // install Node/npm. An empty declaration keeps the historical panel.
    let owned = adapter.runtime_dependencies(source, installed, home);
    if !owned.is_empty() {
        return owned;
    }
    let mut result = Vec::new();
    let needs_npm = source == "npm_shim" || (no_candidates && adapter.node_required_when_missing());
    if needs_npm {
        let version = node_version();
        result.push(Dependency {
            name: "Node.js",
            status: node_dependency_status(adapter, version),
            detail: adapter.node_dependency_detail(),
            help_url: "https://nodejs.org/en/download",
        });
        result.push(Dependency {
            name: "npm",
            status: if on_path("npm") { "found" } else { "missing" },
            detail: "升级 npm 安装需要 npm",
            help_url: "https://nodejs.org/en/download",
        });
    }
    if cfg!(windows) && adapter.requires_windows_bash() {
        let bash = on_path("bash")
            || env::var_os("ProgramFiles")
                .is_some_and(|dir| PathBuf::from(dir).join("Git/bin/bash.exe").is_file());
        result.push(Dependency {
            name: "Bash",
            status: if bash { "found" } else { "missing" },
            detail: "Pi 在 Windows 使用 Bash 执行 shell 工具",
            help_url: "https://git-scm.com/download/win",
        });
    }
    result
}

#[cfg(test)]
fn shim_key(path: &str) -> Option<(String, String)> {
    let path = Path::new(path);
    Some((
        path.parent()?.to_string_lossy().replace('\\', "/").to_ascii_lowercase(),
        path.file_stem()?.to_string_lossy().to_ascii_lowercase(),
    ))
}

#[cfg(test)]
fn shim_rank(item: &Installation) -> u8 {
    let ext = Path::new(&item.path)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext_rank = match ext.as_str() {
        "exe" => 0,
        "cmd" => 1,
        "ps1" => 2,
        _ => 3,
    };
    if item.status == "available" { ext_rank } else { 10 + ext_rank }
}

#[cfg(test)]
fn collapse_sibling_shims(items: Vec<Installation>) -> Vec<Installation> {
    if !cfg!(windows) {
        return items;
    }
    let mut kept = Vec::new();
    for item in items {
        let Some(key) = shim_key(&item.path) else {
            kept.push(item);
            continue;
        };
        if let Some(existing) = kept.iter_mut().find(|old| shim_key(&old.path) == Some(key.clone())) {
            if shim_rank(&item) < shim_rank(existing) {
                *existing = item;
            }
            continue;
        }
        kept.push(item);
    }
    kept
}

fn install_command(adapter: &dyn CliAdapter) -> Option<String> {
    adapter.install_command()
}

fn upgrade_command(adapter: &dyn CliAdapter, source: &str, version: Option<&str>) -> Option<String> {
    // Source-aware: the adapter owns which channel's update command applies.
    adapter.source_upgrade_command(source, version)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Global,
    Project,
}

/// Unix npm keeps global binaries next to the Node executable, because its default
/// prefix is the Node installation prefix. That directory is not always on PATH — a
/// distribution or hand-installed Node often lives in its own tree — so the app
/// would install a CLI through npm and then fail to find it again.
fn npm_global_bin_dirs(node: Option<PathBuf>, home: Option<PathBuf>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let node_dir = node
        .and_then(|candidate| candidate.canonicalize().ok())
        .and_then(|real| real.parent().map(Path::to_path_buf));
    if let Some(dir) = node_dir {
        dirs.push(dir);
    }
    if let Some(home) = home {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".npm-global/bin"));
        dirs.push(home.join(".local/share/pnpm"));
        dirs.push(home.join(".bun/bin"));
    }
    dirs
}

fn candidates(adapter: &dyn CliAdapter, home: &Path) -> Vec<PathBuf> {
    let name = adapter.command();
    let mut paths = Vec::new();
    // Windows npm publishes name, name.cmd and name.ps1 together. The extensionless file is a
    // Unix shim and fails as a Win32 image (os error 193), so it is not a separate installation.
    let suffixes: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".ps1"]
    } else {
        &[""]
    };
    let mut directories = crate::process_environment::directories();
    let node = directories.iter().map(|dir| dir.join("node")).find(|candidate| candidate.is_file());
    directories.extend(npm_global_bin_dirs(node, Some(home.to_path_buf())));
    directories.extend(adapter.native_binary_directories(home));
    for dir in directories {
        for suffix in suffixes {
            let candidate = dir.join(format!("{name}{suffix}"));
            if candidate.is_file() && !paths.contains(&candidate) {
                paths.push(candidate);
            }
        }
    }
    for candidate in adapter.extra_binary_candidates(home) {
        if candidate.is_file() && !paths.contains(&candidate) { paths.push(candidate); }
    }
    paths
}

/// Fast, non-spawning installation presence check used by launch catalog queries.
/// Checks any user-selected custom binary path, desktop native installations for
/// `LaunchForm::Desktop`, and PATH / standard install binary candidates without
/// spawning `--version` subprocesses.
pub fn has_installation_fast(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
) -> bool {
    let Some(adapter) = registry.get(id) else {
        return false;
    };
    if custom_path.is_some_and(Path::is_file) {
        return true;
    }
    if adapter.launch_form() == adapters::LaunchForm::Desktop {
        return !adapter.native_installations(home).is_empty();
    }
    !candidates(adapter, home).is_empty()
}

pub(crate) fn version_from_output(adapter: &dyn CliAdapter, path: &Path, output: &str) -> Option<String> {
    let basename = path.file_stem()?.to_str()?.to_ascii_lowercase();
    let lower = output.to_ascii_lowercase();
    let identity = adapter.version_identity(&basename, &lower);
    if !identity {
        return None;
    }
    let output = adapter.version_text(output);
    if let Some(version) = output.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')))
        .map(|token| token.trim_start_matches('v'))
        .find(|token| semver::Version::parse(token).is_ok())
    {
        return Some(version.to_owned());
    }
    output
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .find(|part| {
            part.matches('.').count() >= 2 && part.split('.').all(|piece| !piece.is_empty())
        })
        .map(str::to_string)
}

type VersionEntry = Option<(Instant, String, Installation)>;
type VersionCache = HashMap<(String, PathBuf), std::sync::Arc<Mutex<VersionEntry>>>;
static VERSION_CACHE: std::sync::LazyLock<Mutex<VersionCache>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Version processes are independent of account, scope and page. Share their
/// evidence across full/summary reads and coalesce concurrent cold requests.
/// Every lookup revalidates the binary's size/mtime stamp, so a changed or
/// replaced CLI re-probes immediately; the TTL only bounds how long an
/// unchanged success is trusted without spawning again. Slow CLIs (MiMo takes
/// seconds for `--version`) would otherwise re-pay that cost on every cold
/// workspace load after a single idle minute.
fn run_version(path: &Path, adapter: &dyn CliAdapter) -> Installation {
    let stamp = std::fs::metadata(path).map(|m| format!("{}:{:?}", m.len(), m.modified().ok())).unwrap_or_default();
    let entry = VERSION_CACHE.lock().unwrap_or_else(|e| e.into_inner())
        .entry((adapter.id().to_owned(), path.to_path_buf())).or_default().clone();
    let mut entry = entry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, previous, installation)) = entry.as_ref() {
        let ttl = if installation.status == "available" { 600 } else { 8 };
        if previous == &stamp && at.elapsed() < Duration::from_secs(ttl) { return installation.clone(); }
    }
    let installation = run_version_uncached(path, adapter);
    *entry = Some((Instant::now(), stamp, installation.clone()));
    installation
}

pub(crate) fn invalidate_probe_cache(id: &str) {
    VERSION_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|(tool, _), _| tool != id);
    #[cfg(not(test))]
    for cache in [summary_cache(), installation_cache()] {
        cache.lock().unwrap_or_else(|e| e.into_inner()).retain(|key, _| !key.starts_with(&format!("{id}|")));
    }
}

fn run_version_uncached(path: &Path, adapter: &dyn CliAdapter) -> Installation {
    run_version_controlled(path, adapter, &|| false)
}

fn run_version_controlled(path: &Path, adapter: &dyn CliAdapter, cancelled: &dyn Fn() -> bool) -> Installation {
    if adapter.launch_form() == adapters::LaunchForm::Desktop {
        let home = dirs::home_dir().unwrap_or_default();
        return adapter.native_installations(&home).into_iter().find(|item| {
            Path::new(&item.path) == path || Path::new(&item.path).canonicalize().ok()
                .zip(path.canonicalize().ok()).is_some_and(|(a, b)| a == b)
        }).unwrap_or_else(|| Installation {
            path: path.display().to_string(), version: None, source: "unknown",
            status: "probe_failed", detail: Some("路径未匹配桌面应用的安装记录".into()),
        });
    }
    let source = source_of(path, adapter);
    let mut command = if cfg!(windows)
        && path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("ps1"))
    {
        let mut cmd = crate::background_process::command("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(path);
        cmd
    } else {
        crate::background_process::command(path)
    };
    #[cfg(unix)] { use std::os::unix::process::CommandExt; command.process_group(0); }
    let spawned = command
        .envs(adapter.version_probe_environment().iter().copied())
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            return Installation {
                path: path.display().to_string(),
                version: None,
                source,
                status: "probe_failed",
                detail: Some(format!("无法运行版本命令：{error}")),
            }
        }
    };
    // Drain both streams during execution, retaining only bounded version output.
    // Waiting first deadlocks when Node warnings or a broken CLI fill a pipe.
    let (sender, receiver) = std::sync::mpsc::channel();
    let streams: Vec<Box<dyn Read + Send>> = vec![Box::new(child.stdout.take().unwrap()), Box::new(child.stderr.take().unwrap())];
    for (index, mut stream) in streams.into_iter().enumerate() {
        let sender = sender.clone();
        std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut buffer = [0; 4096];
            while let Ok(count) = stream.read(&mut buffer) {
                if count == 0 { break; }
                let retain = count.min((16 * 1024usize).saturating_sub(kept.len()));
                kept.extend_from_slice(&buffer[..retain]);
            }
            let _ = sender.send((index, kept));
        });
    }
    drop(sender);
    let failed = |detail: &str| Installation {
        path: path.display().to_string(), version: None, source,
        status: "probe_failed", detail: Some(detail.into()),
    };
    let deadline = Instant::now() + Duration::from_secs(4);
    let status = loop {
        if cancelled() || Instant::now() >= deadline {
            crate::background_process::terminate(&mut child);
            return failed(if cancelled() { "版本验证已取消" } else { "版本命令超时" });
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => {
                crate::background_process::terminate(&mut child);
                return failed("无法读取版本结果");
            }
        }
    };
    let mut output = [Vec::new(), Vec::new()];
    for _ in 0..2 {
        match receiver.recv_timeout(Duration::from_millis(250)) {
            Ok((index, bytes)) => output[index] = bytes,
            Err(_) => {
                crate::background_process::terminate(&mut child);
                return failed("版本输出未结束，请重新检查");
            }
        }
    }
    let version = status.success().then(|| {
        // A warning on stderr must not invalidate a bare semver on stdout.
        output.iter().find_map(|bytes| version_from_output(adapter, path, &String::from_utf8_lossy(bytes)))
    }).flatten();
    let status_text = if version.is_some() {
        "available"
    } else {
        "probe_failed"
    };
    Installation {
        path: path.display().to_string(),
        version,
        source,
        status: status_text,
        detail: if status_text == "available" {
            None
        } else {
            Some(probe_failure_detail(status.success(), status.code(), &output[1], &output[0]))
        },
    }
}

const PROBE_REASON_CHARS: usize = 300;

/// A failed `--version` must say why. The output is otherwise discarded, and a
/// shim whose platform binary is missing (an npm optional dependency that was
/// never published, for example) looks exactly like a locked or corrupt file.
fn probe_failure_detail(success: bool, code: Option<i32>, stderr: &[u8], stdout: &[u8]) -> String {
    let head = if success {
        "版本命令失败或工具身份无法确认".to_owned()
    } else {
        match code {
            Some(code) => format!("版本命令失败（退出码 {code}）"),
            None => "版本命令失败".to_owned(),
        }
    };
    match probe_failure_reason(stderr, stdout) {
        Some(reason) => format!("{head}：{reason}"),
        None => head,
    }
}

fn probe_failure_reason(stderr: &[u8], stdout: &[u8]) -> Option<String> {
    let lines: Vec<String> = [stderr, stdout]
        .iter()
        .flat_map(|bytes| strip_ansi(&String::from_utf8_lossy(bytes)).lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect::<Vec<_>>())
        .collect();
    let is_error = |line: &str| {
        let lower = line.to_ascii_lowercase();
        !lower.starts_with("at ")
            && (lower.contains("error") || lower.contains("exception") || line.contains("错误") || lower.starts_with("fatal"))
    };
    // `Error: message`, `TypeError: ...`, `error: ...`, `fatal: ...` state the cause;
    // a source excerpt such as `throw new Error(` only mentions it.
    let is_labelled = |line: &str| line.split_once([':', '：']).is_some_and(|(label, rest)| {
        let label = label.trim().to_ascii_lowercase();
        !rest.trim().is_empty() && !label.contains(' ')
            && (label.ends_with("error") || label.ends_with("exception") || label == "fatal" || label.ends_with("错误"))
    });
    let line = lines.iter().find(|line| is_labelled(line)).or_else(|| lines.iter().find(|line| is_error(line))).or_else(|| lines.iter().rev().find(|line| !line.to_ascii_lowercase().starts_with("at ")))?;
    let mut reason: String = line.chars().take(PROBE_REASON_CHARS).collect();
    if line.chars().count() > PROBE_REASON_CHARS { reason.push('…'); }
    Some(reason)
}

fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' { out.push(c); continue; }
        if chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() { if ('@'..='~').contains(&next) { break; } }
        }
    }
    out
}

/// Verify the channel that was actually installed, without probing unrelated
/// copies or resolving native configuration. `expected_source` is the source
/// selected before maintenance; `None` accepts any identified (non-`unknown`)
/// channel, which covers a first install whose channel the adapter chose.
/// Cancellation remains effective.
pub(crate) fn verify_installation(registry: &Registry, id: &str, home: &Path, expected_source: Option<&str>, cancelled: &dyn Fn() -> bool) -> Result<Installation, String> {
    let adapter = registry.get(id).ok_or("未注册的 CLI 适配器")?;
    let mut first_failure: Option<Installation> = None;
    for group in group_probe_paths(candidates(adapter, home)) {
        for path in group {
            if cancelled() { return Err("安装验证已取消，请重新检查后重试".into()); }
            let source = source_of(&path, adapter);
            let matches = match expected_source {
                Some(expected) => source == expected,
                None => source != "unknown",
            };
            if !matches { continue; }
            let installation = run_version_controlled(&path, adapter, cancelled);
            if installation.status == "available" { return Ok(installation); }
            first_failure.get_or_insert(installation);
        }
    }
    Err(match first_failure.and_then(|failed| failed.detail.map(|detail| (failed.path, detail))) {
        Some((path, detail)) => format!("安装命令已结束，但安装后的命令无法运行。{path}：{detail}。请按上述原因处理，或检查日志、安装来源目录及文件占用后重试"),
        None => "安装命令已结束，但未在安装来源目录找到可运行的命令。请检查日志、安装来源目录及文件占用后重试".into(),
    })
}

pub fn probe_path(tool: CliId, path: &Path) -> Installation {
    run_version(path, adapters::known(tool))
}

pub fn probe_registered_path(
    registry: &Registry,
    id: &str,
    path: &Path,
) -> Result<Installation, String> {
    Ok(run_version(
        path,
        registry.get(id).ok_or("未注册的 CLI 适配器，不能探测")?,
    ))
}

pub fn native_files(
    tool: CliId,
    scope: Scope,
    home: &Path,
    project: Option<&Path>,
    known_version: bool,
) -> Vec<NativeFile> {
    adapters::known(tool).native_files(scope, home, project, known_version)
}

pub fn interface_formats(tool: CliId, known: bool) -> Vec<&'static str> {
    if known {
        adapters::known(tool).interface_formats().to_vec()
    } else {
        Vec::new()
    }
}

fn probe_path_rank(path: &Path) -> u8 {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "exe" => 0,
        "cmd" => 1,
        "ps1" => 2,
        _ => 3,
    }
}

fn path_group_key(path: &Path) -> Option<(String, String)> {
    Some((
        path.parent()?.to_string_lossy().replace('\\', "/").to_ascii_lowercase(),
        path.file_stem()?.to_string_lossy().to_ascii_lowercase(),
    ))
}

/// Windows npm publishes the same command as `.exe`, `.cmd` and `.ps1`. Running all three
/// starts the CLI two extra times. Keep one group per directory and try the fastest file first.
fn group_probe_paths(paths: Vec<PathBuf>) -> Vec<Vec<PathBuf>> {
    if !cfg!(windows) {
        return paths.into_iter().map(|path| vec![path]).collect();
    }
    let mut groups: Vec<Vec<PathBuf>> = Vec::new();
    let mut keys: Vec<Option<(String, String)>> = Vec::new();
    for path in paths {
        let key = path_group_key(&path);
        if key.is_some() {
            if let Some(index) = keys.iter().position(|old| old == &key) {
                groups[index].push(path);
                continue;
            }
        }
        keys.push(key);
        groups.push(vec![path]);
    }
    for group in &mut groups {
        group.sort_by_key(|path| probe_path_rank(path));
    }
    groups
}

fn probe_group(paths: Vec<PathBuf>, adapter: &dyn CliAdapter) -> Installation {
    let mut fallback = None;
    for path in paths {
        let item = run_version(&path, adapter);
        if item.status == "available" {
            return item;
        }
        if fallback.is_none() {
            fallback = Some(item);
        }
    }
    fallback.expect("版本探测分组不会是空的")
}

fn probe_installations(paths: Vec<PathBuf>, adapter: &dyn CliAdapter, stop_at_first: bool) -> Vec<Installation> {
    let mut installations = Vec::new();
    let groups = group_probe_paths(paths);
    if !stop_at_first {
        // Independent installations may each take seconds to answer. Keep
        // deterministic precedence while bounding simultaneous processes.
        for batch in groups.chunks(4) {
            std::thread::scope(|scope| {
                let handles: Vec<_> = batch.iter().map(|group| scope.spawn(move || probe_group(group.clone(), adapter))).collect();
                for handle in handles { installations.push(handle.join().expect("版本探测线程中断")); }
            });
        }
        return installations;
    }
    for group in groups {
        let item = probe_group(group, adapter);
        let found = item.status == "available";
        installations.push(item);
        if stop_at_first && found {
            break;
        }
    }
    installations
}

#[cfg(not(test))]
struct SummaryCacheEntry {
    at: Instant,
    probe: ToolProbe,
}

#[cfg(not(test))]
fn summary_cache() -> &'static Mutex<HashMap<String, SummaryCacheEntry>> {
    static CACHE: std::sync::LazyLock<Mutex<HashMap<String, SummaryCacheEntry>>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
    &CACHE
}

#[cfg(not(test))]
fn summary_cache_key(id: &str, custom_path: Option<&Path>, home: &Path, scope: Scope, project: Option<&Path>) -> String {
    format!(
        "{id}|{}|{}|{}|{}|{}",
        home.display(),
        crate::accounts::selection::current(id).map(|ctx|ctx.id).unwrap_or_default(),
        custom_path.map(|path| path.to_string_lossy().to_string()).unwrap_or_default(),
        match scope {
            Scope::Global => "global",
            Scope::Project => "project",
        },
        project.map(|path| path.to_string_lossy().to_string()).unwrap_or_default(),
    )
}

#[cfg(not(test))]
fn cached_probe(cache: &Mutex<HashMap<String, SummaryCacheEntry>>, key: &str) -> Option<ToolProbe> {
    let cache = cache.lock().unwrap_or_else(|error| error.into_inner());
    let entry = cache.get(key)?;
    let ttl = if entry.probe.selected_path.is_some() {
        Duration::from_secs(60)
    } else {
        Duration::from_secs(8)
    };
    (entry.at.elapsed() < ttl).then(|| entry.probe.clone())
}

#[cfg(not(test))]
fn store_probe(cache: &Mutex<HashMap<String, SummaryCacheEntry>>, key: String, probe: &ToolProbe) {
    let mut cache = cache.lock().unwrap_or_else(|error| error.into_inner());
    cache.retain(|_, entry| entry.at.elapsed() < Duration::from_secs(60));
    cache.insert(key, SummaryCacheEntry { at: Instant::now(), probe: probe.clone() });
}

#[cfg(not(test))]
fn installation_cache() -> &'static Mutex<HashMap<String, SummaryCacheEntry>> {
    static CACHE: std::sync::LazyLock<Mutex<HashMap<String, SummaryCacheEntry>>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
    &CACHE
}

#[cfg(test)]
pub fn probe_registered_summary(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
) -> Result<ToolProbe, String> {
    probe_registered_summary_cached(registry, id, custom_path, home, project, scope, false)
}

pub fn probe_registered_summary_cached(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
    fresh: bool,
) -> Result<ToolProbe, String> {
    if fresh { invalidate_probe_cache(id); }
    #[cfg(not(test))]
    let key = summary_cache_key(id, custom_path, home, scope, project);
    #[cfg(not(test))]
    if !fresh {
        if let Some(probe) = cached_probe(summary_cache(), &key) {
            return Ok(probe);
        }
    }
    let probe = finish_probe(registry, id, custom_path, home, project, scope, ProbeMode::Identity)?;
    #[cfg(not(test))]
    store_probe(summary_cache(), key, &probe);
    Ok(probe)
}

/// Full installation probe, reused for a short time so switching CLIs does not
/// start every version command again. `fresh` replaces the cached result.
pub fn probe_registered_cached(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
    fresh: bool,
) -> Result<ToolProbe, String> {
    if fresh { invalidate_probe_cache(id); }
    #[cfg(not(test))]
    let key = summary_cache_key(id, custom_path, home, scope, project);
    #[cfg(not(test))]
    if !fresh {
        if let Some(mut probe) = cached_probe(installation_cache(), &key) {
            // Only installation evidence is cached. Adapters may select paths
            // by file existence, so resolve native documents on every read.
            let adapter = registry.get(id).ok_or("未注册的 CLI 适配器")?;
            probe.native_files = adapter.native_files(scope, home, project, probe.native_writes.state == "supported");
            return Ok(probe);
        }
    }
    let probe = probe_registered(registry, id, custom_path, home, project, scope)?;
    #[cfg(not(test))]
    store_probe(installation_cache(), key, &probe);
    Ok(probe)
}

pub fn probe_registered(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
) -> Result<ToolProbe, String> {
    finish_probe(registry, id, custom_path, home, project, scope, ProbeMode::Full)
}

enum ProbeMode {
    Identity,
    Full,
}

fn finish_probe(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
    mode: ProbeMode,
) -> Result<ToolProbe, String> {
    let adapter = registry
        .get(id)
        .ok_or("未注册的 CLI 适配器，不能探测或写入")?;
    let stop_at_first = matches!(mode, ProbeMode::Identity);
    let include_native_files = matches!(mode, ProbeMode::Full);
    let installations = registered_installations(registry, id, custom_path, home, stop_at_first)?;
    finish_installation_probe(adapter, id, installations, home, project, scope, include_native_files)
}

/// Launch needs only executable identity/version. Keep dependency processes,
/// native configuration and install/upgrade metadata off the launch path. The
/// version cache is shared with page probes, but rechecks the executable stamp
/// on every click, independently of project or account scope.
pub(crate) fn probe_registered_launch(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
) -> Result<Option<Installation>, String> {
    Ok(registered_installations(registry, id, custom_path, home, true)?
        .into_iter().find(|item| item.status == "available"))
}

fn registered_installations(
    registry: &Registry,
    id: &str,
    custom_path: Option<&Path>,
    home: &Path,
    stop_at_first: bool,
) -> Result<Vec<Installation>, String> {
    let adapter = registry.get(id).ok_or("未注册的 CLI 适配器，不能探测或写入")?;
    let markers = adapter.native_installations(home);
    let mut paths = if adapter.launch_form() == adapters::LaunchForm::Desktop {
        markers.iter().map(|item| PathBuf::from(&item.path)).collect()
    } else {
        candidates(adapter, home)
    };
    if let Some(path) = custom_path {
        paths.retain(|candidate| candidate != path);
        paths.insert(0, path.to_path_buf());
    }
    let discover = || {
        if adapter.launch_form() == adapters::LaunchForm::Desktop {
            // Marker discovery is performed once, without spawning the app.
            paths.iter().map(|path| markers.iter().find(|item| Path::new(&item.path) == path || Path::new(&item.path).canonicalize().ok().zip(path.canonicalize().ok()).is_some_and(|(a, b)| a == b))
                .cloned().unwrap_or_else(|| Installation {
                    path: path.display().to_string(), version: None, source: "unknown",
                    status: "probe_failed", detail: Some("路径未匹配桌面应用的安装记录".into()),
                })).collect()
        } else {
            probe_installations(paths.clone(), adapter, stop_at_first)
        }
    };
    Ok({
        #[cfg(test)]
        {
            if let Some(fixture) = registry.fixture_installations.get(id).cloned() {
                collapse_sibling_shims(fixture)
            } else {
                discover()
            }
        }
        #[cfg(not(test))]
        {
            discover()
        }
    })
}

fn finish_installation_probe(
    adapter: &dyn CliAdapter,
    id: &str,
    installations: Vec<Installation>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
    include_native_files: bool,
) -> Result<ToolProbe, String> {
    let selected = installations.iter().find(|item| item.status == "available");
    let writable = selected
        .and_then(|item| item.version.as_deref())
        .is_some_and(|version| !adapter.explicitly_incompatible_native_version(version));
    let native_writes = if writable {
        Capability {
            state: "supported",
            reason: "已确认 CLI 身份，原生配置可编辑",
            evidence: "cli_identity_and_format",
        }
    } else if selected.is_some() {
        Capability {
            state: "unsupported",
            reason: "此 CLI 版本的原生配置格式已确认不兼容",
            evidence: "adapter_incompatibility",
        }
    } else {
        Capability {
            state: "unknown",
            reason: "未发现可确认身份的 CLI",
            evidence: "version_probe",
        }
    };
    let (install_url, upgrade_hint) = adapter.install_guidance();
    let source = selected.map(|item| item.source).unwrap_or("unknown");
    // The identified version selects the install line every command follows.
    let selected_version = selected.and_then(|item| item.version.clone());
    let no_candidates = installations.is_empty();
    let runnable = selected.is_some();
    Ok(ToolProbe {
        latest_version_supported: adapter.latest_version_url().is_some(),
        tool: id.to_owned(),
        selected_path: selected.map(|item| item.path.clone()),
        installations,
        native_files: if include_native_files { adapter.native_files(scope, home, project, writable) } else { Default::default() },
        native_writes,
        interface_formats: if writable {
            adapter.interface_formats().to_vec()
        } else {
            Vec::new()
        },
        install_url,
        upgrade_hint,
        dependencies: dependencies(adapter, source, runnable, home, no_candidates),
        install_command: if runnable {
            None
        } else {
            install_command(adapter)
        },
        upgrade_command: upgrade_command(adapter, source, selected_version.as_deref()),
        major_upgrade: adapter.major_upgrade(source, selected_version.as_deref()),
        native_install_command: adapter.native_install_command(),
        npm_install_command: adapter.npm_install_command(),
        provider_presets: provider_presets(adapter, writable),
        connection_policy: adapter.connection_policy(scope),
    })
}

pub fn probe(
    tool: CliId,
    custom_path: Option<&Path>,
    home: &Path,
    project: Option<&Path>,
    scope: Scope,
) -> ToolProbe {
    probe_registered(
        &Registry::builtins(),
        adapters::legacy_id(tool),
        custom_path,
        home,
        project,
        scope,
    )
    .expect("built-in adapter registered")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn version_probe_drains_noisy_stderr_and_honors_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("kimi.ps1");
        std::fs::write(&path, "[Console]::Error.Write(('warning' * 20000)); Write-Output '2.1.1'\n").unwrap();
        assert_eq!(run_version_uncached(&path, &adapters::KIMI_CODE).version.as_deref(), Some("2.1.1"));
        std::fs::write(&path, "Start-Sleep -Seconds 30\n").unwrap();
        let started = Instant::now();
        let result = run_version_controlled(&path, &adapters::KIMI_CODE, &|| started.elapsed() > Duration::from_millis(300));
        assert!(result.detail.unwrap().contains("取消"));
        // The probe also stops itself at 4s. Wall time includes PowerShell
        // startup while the full suite runs in parallel, and must stay
        // below the 30s sleep that runs only when cancellation is ignored.
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn version_probe_preserves_prerelease_identity() {
        assert_eq!(version_from_output(&adapters::CODEX, Path::new("codex.cmd"), "codex-cli 0.162.0-rc.2+build.3"), Some("0.162.0-rc.2+build.3".into()));
    }

    #[test]
    fn opencode_both_major_lines_resolve_from_native_version_output() {
        // The 2.x line was probed natively (`opencode v2.0.29` from @opencode/cli);
        // the 1.x line keeps printing a bare version.
        assert_eq!(
            version_from_output(&adapters::OPENCODE, Path::new("opencode.cmd"), "opencode v2.0.29\n"),
            Some("2.0.29".into())
        );
        assert_eq!(
            version_from_output(&adapters::OPENCODE, Path::new("opencode.exe"), "2.0.29"),
            Some("2.0.29".into())
        );
        assert_eq!(
            version_from_output(&adapters::OPENCODE, Path::new("opencode.ps1"), "1.19.0"),
            Some("1.19.0".into())
        );
        assert_eq!(
            version_from_output(&adapters::OPENCODE, Path::new("opencode.ps1"), "claude 1.19.0"),
            None
        );
    }

    #[test]
    fn opencode_install_lines_drive_source_update_and_major_upgrade() {
        let temp = tempfile::tempdir().unwrap();
        let opencode = adapters::known(CliId::OpenCode);

        // npm shims are recognized per declared line.
        let shim_v2 = temp.path().join("opencode.ps1");
        std::fs::write(&shim_v2, "$basedir/node_modules/@opencode/cli/bin/opencode.exe").unwrap();
        assert_eq!(source_of(&shim_v2, opencode), "npm_shim");
        let shim_v1 = temp.path().join("opencode.cmd");
        std::fs::write(&shim_v1, "@\"%~dp0\\node_modules\\opencode-ai\\bin\\opencode.exe\" %*").unwrap();
        assert_eq!(source_of(&shim_v1, opencode), "npm_shim");
        // Both lines install into the adapter's native launcher directory.
        assert_eq!(source_of(&temp.path().join(".opencode/bin/opencode.exe"), opencode), "native");
        std::fs::write(&shim_v2, "unrelated launcher").unwrap();
        assert_eq!(source_of(&shim_v2, opencode), "unknown");

        // Regular updates stay inside the identified line.
        let update_v2 = upgrade_command(opencode, "npm_shim", Some("2.0.29")).unwrap();
        assert!(update_v2.contains("@opencode/cli@latest"), "{update_v2}");
        assert!(!update_v2.contains("opencode-ai@latest"), "{update_v2}");
        let update_v1 = upgrade_command(opencode, "npm_shim", Some("1.19.0")).unwrap();
        assert!(update_v1.contains("opencode-ai@latest"), "{update_v1}");
        assert!(!update_v1.contains("@opencode/cli"), "{update_v1}");
        // Unknown versions and unknown sources never produce an update command.
        assert_eq!(upgrade_command(opencode, "npm_shim", None), None);
        assert_eq!(upgrade_command(opencode, "npm_shim", Some("3.0.0")), None);
        assert_eq!(upgrade_command(opencode, "unknown", Some("2.0.29")), None);
        assert_eq!(
            opencode.npm_uninstall_command_for_version(Some("2.0.29")).as_deref(),
            Some("npm uninstall -g @opencode/cli")
        );
        assert_eq!(
            opencode.npm_uninstall_command_for_version(Some("1.19.0")).as_deref(),
            Some("npm uninstall -g opencode-ai")
        );

        // The explicit major upgrade follows the official 1.19.0 path only.
        let action = opencode.major_upgrade("npm_shim", Some("1.19.0")).unwrap();
        assert_eq!(action.label, "升级到 OpenCode 2");
        assert_eq!(action.command.as_deref(), Some("opencode upgrade --major"));
        assert_eq!(action.guidance, None);
        assert_eq!(
            opencode.major_upgrade("native", Some("1.19.0")).unwrap().command.as_deref(),
            Some("opencode upgrade --major")
        );
        let guidance = opencode.major_upgrade("npm_shim", Some("1.18.34")).unwrap();
        assert_eq!(guidance.command, None);
        assert!(guidance.guidance.unwrap().contains("1.19.0"));
        assert_eq!(opencode.major_upgrade("npm_shim", Some("2.0.29")), None);
        assert_eq!(opencode.major_upgrade("unknown", Some("1.19.0")), None);
        assert_eq!(opencode.major_upgrade("npm_shim", None), None);
    }

    #[test]
    #[cfg(windows)]
    fn opencode_probe_exposes_line_scoped_update_and_major_upgrade_actions() {
        let registry = Registry::builtins();
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let executable = home.join("opencode.ps1");
        std::fs::write(
            &executable,
            "# node_modules/opencode-ai/bin/opencode.exe\nWrite-Output 'opencode 1.19.0'\n",
        )
        .unwrap();
        let probe = probe_registered_summary(&registry, "open_code", Some(&executable), home, None, Scope::Global).unwrap();
        assert_eq!(probe.installations[0].source, "npm_shim");
        assert_eq!(probe.installations[0].version.as_deref(), Some("1.19.0"));
        assert!(probe.upgrade_command.as_deref().unwrap().contains("opencode-ai@latest"));
        let action = probe.major_upgrade.as_ref().unwrap();
        assert_eq!(action.label, "升级到 OpenCode 2");
        assert_eq!(action.command.as_deref(), Some("opencode upgrade --major"));
    }

    #[test]
    #[cfg(windows)]
    fn version_reads_coalesce_and_recheck_replaced_shims() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("kimi.cmd");
        let counter = temp.path().join("calls.txt");
        let write = |version: &str| std::fs::write(&path, format!("@echo off\r\necho call>>\"%~dp0calls.txt\"\r\necho {version}\r\n")).unwrap();
        write("2.1.1");
        let registry = Registry::builtins();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let installation = probe_registered_launch(&registry, "kimi_code", Some(&path), temp.path()).unwrap().unwrap();
                    assert_eq!(installation.path, path.display().to_string());
                    assert_eq!(installation.version.as_deref(), Some("2.1.1"));
                });
            }
        });
        let page = probe_registered_summary(&registry, "kimi_code", Some(&path), temp.path(), None, Scope::Global).unwrap();
        assert_eq!(page.selected_path.as_deref(), path.to_str());
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1);
        write("2.1.123");
        assert_eq!(probe_registered_launch(&registry, "kimi_code", Some(&path), temp.path()).unwrap().unwrap().version.as_deref(), Some("2.1.123"));
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 2);
    }

    #[test]
    #[ignore = "read-only local launch probe benchmark; requires installed CLI"]
    fn performance_launch_probe() {
        let registry = Registry::builtins();
        let home = dirs::home_dir().unwrap();
        let tool = std::env::var("CLIORA_BENCH_TOOL").unwrap_or_else(|_| "codex".into());
        let page = probe_registered_summary(&registry, &tool, None, &home, None, Scope::Global).unwrap();
        assert!(page.selected_path.is_some(), "install the benchmark CLI first");
        let mut summary_ms = Vec::new();
        let mut launch_ms = Vec::new();
        for _ in 0..7 {
            // Before: a directory-scoped launch misses the home page's summary
            // cache, but shares the already verified executable/version.
            let start = Instant::now();
            let before = probe_registered_summary(&registry, &tool, None, &home, Some(&home), Scope::Project).unwrap();
            summary_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            let start = Instant::now();
            let after = probe_registered_launch(&registry, &tool, None, &home).unwrap().unwrap();
            launch_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(before.selected_path.as_deref(), Some(after.path.as_str()));
        }
        summary_ms.sort_by(f64::total_cmp);
        launch_ms.sort_by(f64::total_cmp);
        eprintln!("launch probe {tool}: before_median_ms={:.2} after_median_ms={:.2}", summary_ms[3], launch_ms[3]);
    }

    #[test]
    #[ignore = "read-only local CLI version benchmark"]
    fn performance_registered_versions() {
        let registry = Registry::builtins();
        let home = dirs::home_dir().unwrap();
        for adapter in registry.iter() {
            invalidate_probe_cache(adapter.id());
            for pass in ["cold", "warm"] {
                let start = Instant::now();
                let probe = probe_registered(&registry, adapter.id(), None, &home, None, Scope::Global).unwrap();
                eprintln!("probe {} {pass}: {}ms available={}", adapter.id(), start.elapsed().as_millis(), probe.selected_path.is_some());
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn npm_globals_beside_a_symlinked_node_are_searched_even_when_off_path() {
        // A hand-installed Node keeps npm's global binaries in the directory holding the
        // node executable, which is reached through a symlink on PATH. Searching only
        // PATH would miss a CLI that npm had just installed.
        let temp = tempfile::tempdir().unwrap();
        let real_bin = temp.path().join("lib/nodejs/bin");
        std::fs::create_dir_all(&real_bin).unwrap();
        std::fs::write(real_bin.join("node"), "#!/bin/sh\n").unwrap();
        let linked_dir = temp.path().join("bin");
        std::fs::create_dir_all(&linked_dir).unwrap();
        std::os::unix::fs::symlink(real_bin.join("node"), linked_dir.join("node")).unwrap();

        let dirs = npm_global_bin_dirs(Some(linked_dir.join("node")), None);

        let expected = real_bin.canonicalize().unwrap();
        assert_eq!(dirs.first(), Some(&expected), "{dirs:?}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_npm_symlink_is_recognized_without_confusing_another_package() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("lib/node_modules/@openai/codex/bin/codex.js");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "#!/usr/bin/env node\n").unwrap();
        let link = temp.path().join("codex");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(source_of(&link, adapters::known(CliId::Codex)), "npm_shim");
        assert_eq!(source_of(&link, adapters::known(CliId::ClaudeCode)), "unknown");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_discovers_native_cli_outside_the_gui_path() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        for (tool, directory, output) in [
            (CliId::Grok, ".grok/bin", "grok 1.0.0"),
            (CliId::OpenCode, ".opencode/bin", "opencode 1.18.0"),
        ] {
            let adapter = adapters::known(tool);
            let executable = home.path().join(directory).join(adapter.command());
            std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
            std::fs::write(&executable, format!("#!/bin/sh\nprintf '%s\\n' '{output}'\n")).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(candidates(adapter, home.path()).contains(&executable));
            assert_eq!(probe_path(tool, &executable).status, "available");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires locally installed Codex, Claude Code and Grok; only runs version probes"]
    fn live_macos_probe_recovers_cli_and_node_from_finder_environment() {
        let home = dirs::home_dir().unwrap();
        for tool in [CliId::Codex, CliId::ClaudeCode, CliId::Grok] {
            let result = probe(tool, None, &home, None, Scope::Global);
            assert!(result.selected_path.is_some(), "{}: {:?}", tool.name(), result.installations);
            for dependency in &result.dependencies {
                assert_eq!(dependency.status, "found", "{}: {}", tool.name(), dependency.name);
            }
            eprintln!("{}: {} ({})", tool.name(), result.selected_path.unwrap(), result.installations.iter().find(|item| item.status == "available").unwrap().version.as_deref().unwrap());
        }
        assert!(on_path("node"));
        assert!(on_path("npm"));
        assert!(node_version().is_some());
    }

    #[test]
    fn recognized_newer_minor_version_is_not_rejected_for_native_editing() {
        assert!(!adapters::known(CliId::Codex).explicitly_incompatible_native_version("0.159.0"));
        assert!(adapters::plan_launch(
            &adapters::Registry::builtins(),
            "codex",
            "0.159.0",
            None,
            false,
            adapters::LaunchMode::Normal
        )
        .is_ok());
        assert_eq!(
            version_from_output(
                adapters::known(CliId::Codex),
                Path::new("codex.ps1"),
                "codex-cli 0.158.0"
            ),
            Some("0.158.0".into())
        );
        assert_eq!(
            version_from_output(
                adapters::known(CliId::Codex),
                Path::new("renamed.exe"),
                "codex-cli 0.158.0"
            ),
            Some("0.158.0".into())
        );
        assert_eq!(
            version_from_output(
                adapters::known(CliId::Codex),
                Path::new("codex.ps1"),
                "claude 0.158.0"
            ),
            None
        );
        let temp = tempfile::tempdir().unwrap();
        let executable = if cfg!(windows) {
            temp.path().join("codex.ps1")
        } else {
            temp.path().join("codex")
        };
        if cfg!(windows) {
            std::fs::write(&executable, "Write-Output 'codex-cli 0.159.0'\n").unwrap();
        } else {
            std::fs::write(&executable, "#!/bin/sh\necho 'codex-cli 0.159.0'\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700))
                    .unwrap();
            }
        }
        let result = probe_registered(
            &Registry::builtins(),
            "codex",
            Some(&executable),
            temp.path(),
            None,
            Scope::Global,
        )
        .unwrap();
        assert_eq!(result.installations[0].version.as_deref(), Some("0.159.0"));
        assert_eq!(result.native_writes.state, "supported");
        assert!(result.native_files[0].writable);
        assert_eq!(result.native_files[0].reason, None);
    }

    #[test]
    fn version_probe_groups_sibling_shims_and_keeps_other_directories() {
        let command = PathBuf::from("C:/npm/codex.cmd");
        let script = PathBuf::from("C:/npm/codex.ps1");
        let executable = PathBuf::from("C:/npm/codex.exe");
        let other = PathBuf::from("D:/native/codex.exe");
        let grouped = group_probe_paths(vec![command.clone(), script.clone(), executable.clone(), other.clone()]);
        if cfg!(windows) {
            assert_eq!(grouped.len(), 2);
            assert_eq!(grouped[0], vec![executable, command, script]);
            assert_eq!(grouped[1], vec![other]);
        } else {
            assert_eq!(grouped.len(), 4);
        }
    }

    #[test]
    fn npm_source_requires_package_evidence_and_unknown_source_gets_no_upgrade_command() {
        let temp = tempfile::tempdir().unwrap();
        let shim = temp.path().join("grok.ps1");
        std::fs::write(&shim, "$basedir/node_modules/@xai-official/grok/bin/grok").unwrap();
        assert_eq!(source_of(&shim, adapters::known(CliId::Grok)), "npm_shim");
        assert_eq!(
            upgrade_command(
                adapters::known(CliId::Grok),
                source_of(&shim, adapters::known(CliId::Grok)),
                None
            )
            .as_deref(),
            Some("npm install -g @xai-official/grok@latest --include=optional --ignore-scripts=false --foreground-scripts --allow-scripts=@xai-official/grok --no-audit --no-fund --fetch-retries=3 --fetch-timeout=60000 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000")
        );
        std::fs::write(&shim, "unrelated launcher").unwrap();
        assert_eq!(source_of(&shim, adapters::known(CliId::Grok)), "unknown");
        assert_eq!(
            upgrade_command(adapters::known(CliId::Grok), "unknown", None),
            None
        );

        let pi_shim = temp.path().join("pi.ps1");
        std::fs::write(
            &pi_shim,
            "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
        )
        .unwrap();
        assert_eq!(source_of(&pi_shim, adapters::known(CliId::Pi)), "npm_shim");
        assert_eq!(
            install_command(adapters::known(CliId::Pi)).as_deref(),
            Some("npm install -g @earendil-works/pi-coding-agent@latest --include=optional --ignore-scripts=false --foreground-scripts --allow-scripts=@earendil-works/pi-coding-agent,esbuild,@google/genai,protobufjs --no-audit --no-fund --fetch-retries=3 --fetch-timeout=60000 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000")
        );
        assert_eq!(
            upgrade_command(adapters::known(CliId::Pi), "npm_shim", None).as_deref(),
            Some("npm install -g @earendil-works/pi-coding-agent@latest --include=optional --ignore-scripts=false --foreground-scripts --allow-scripts=@earendil-works/pi-coding-agent,esbuild,@google/genai,protobufjs --no-audit --no-fund --fetch-retries=3 --fetch-timeout=60000 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000")
        );
        assert_eq!(parse_node_version("v22.18.9"), Some((22, 18, 9)));
        assert_eq!(parse_node_version("v22.19.0"), Some((22, 19, 0)));
        assert!(parse_node_version("not a version").is_none());
        assert_eq!(
            node_dependency_status(adapters::known(CliId::Pi), Some((22, 18, 9))),
            "outdated"
        );
        assert_eq!(
            node_dependency_status(adapters::known(CliId::Pi), Some((22, 19, 0))),
            "found"
        );

        let prefix = temp.path().join(".minimax-code");
        std::fs::create_dir_all(&prefix).unwrap();
        let official = prefix.join("mcode.cmd");
        std::fs::write(&official, "@\"%~dp0node_modules\\@minimax-ai\\code\\cli.js\" %*\r\n").unwrap();
        assert_eq!(source_of(&official, &adapters::MINIMAX_CODE), "native");
        assert_eq!(
            adapters::MINIMAX_CODE.upgrade_command("native").as_deref(),
            Some("mcode update")
        );
        let npm_dir = temp.path().join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        let npm = npm_dir.join("mcode.cmd");
        std::fs::write(&npm, "@\"%dp0%\\node_modules\\@minimax-ai\\code\\cli.js\" %*\r\n").unwrap();
        assert_eq!(source_of(&npm, &adapters::MINIMAX_CODE), "npm_shim");
        let npm_upgrade = adapters::MINIMAX_CODE.upgrade_command("npm_shim").unwrap();
        assert!(npm_upgrade.contains("@minimax-ai/code@latest"));
        assert!(npm_upgrade.contains("better-sqlite3"));
    }

    #[test]
    fn windows_npm_shims_collapse_to_the_runnable_file_and_native_stays_separate() {
        let failed = Installation {
            path: r"C:\Users\me\AppData\Roaming\npm\codex".into(),
            version: None,
            source: "unknown",
            status: "probe_failed",
            detail: Some("os error 193".into()),
        };
        let cmd = Installation {
            path: r"C:\Users\me\AppData\Roaming\npm\codex.cmd".into(),
            version: Some("0.159.3".into()),
            source: "npm_shim",
            status: "available",
            detail: None,
        };
        let ps1 = Installation {
            path: r"C:\Users\me\AppData\Roaming\npm\codex.ps1".into(),
            version: Some("0.159.3".into()),
            source: "npm_shim",
            status: "available",
            detail: None,
        };
        let native = Installation {
            path: r"C:\Users\me\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe".into(),
            version: Some("0.160.0".into()),
            source: "native",
            status: "available",
            detail: None,
        };
        let collapsed = collapse_sibling_shims(vec![failed, ps1, cmd.clone(), native.clone()]);
        if cfg!(windows) {
            assert_eq!(collapsed.len(), 2);
            assert_eq!(collapsed[0].path, cmd.path);
            assert_eq!(collapsed[1].path, native.path);
        } else {
            assert_eq!(collapsed.len(), 4);
        }
        let codex = adapters::known(CliId::Codex);
        assert!(codex.recognizes_native_install_path(Path::new(&native.path)));
        assert!(!codex.recognizes_native_install_path(Path::new(&cmd.path)));
        let install = codex.install_command().unwrap();
        assert!(install.contains(if cfg!(windows) { "install.ps1" } else { "install.sh" }));
        assert_eq!(
            codex.upgrade_command("npm_shim").as_deref(),
            Some("npm install -g @openai/codex@latest --include=optional --ignore-scripts=false --foreground-scripts --allow-scripts=@openai/codex --no-audit --no-fund --fetch-retries=3 --fetch-timeout=60000 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000")
        );
        assert_eq!(codex.upgrade_command("native"), codex.native_install_command());
        assert_eq!(
            codex.npm_install_command().as_deref(),
            Some("npm install -g @openai/codex@latest --include=optional --ignore-scripts=false --foreground-scripts --allow-scripts=@openai/codex --no-audit --no-fund --fetch-retries=3 --fetch-timeout=60000 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000")
        );
        assert_eq!(
            codex.npm_uninstall_command().as_deref(),
            Some("npm uninstall -g @openai/codex")
        );
        assert_eq!(
            adapters::known(CliId::ClaudeCode).npm_uninstall_command().as_deref(),
            Some("npm uninstall -g @anthropic-ai/claude-code")
        );
    }

    #[test]
    fn presets_only_offer_documented_addresses_in_tool_supported_formats() {
        assert!(provider_presets(adapters::known(CliId::Codex), false).is_empty());
        let codex = provider_presets(adapters::known(CliId::Codex), true);
        assert_eq!(codex.len(), 2);
        assert!(codex
            .iter()
            .all(|item| item.interface_format == "openai_responses"
                && item.base_url.starts_with("https://")));
        let claude = provider_presets(adapters::known(CliId::ClaudeCode), true);
        assert_eq!(claude.len(), 1);
        assert_eq!(claude[0].base_url, "https://api.anthropic.com");
    }

    #[test]
    fn distinct_native_roles_and_project_paths() {
        let home = Path::new("/home/example");
        let project = Path::new("/work/project");
        let pi = native_files(CliId::Pi, Scope::Global, home, None, true);
        assert_eq!(pi.len(), 3);
        assert!(
            pi.iter()
                .find(|item| item.role == "auth")
                .unwrap()
                .sensitive
        );
        assert!(!pi.iter().find(|item| item.role == "auth").unwrap().writable);
        let codex = native_files(CliId::Codex, Scope::Project, home, Some(project), true);
        assert_eq!(codex.len(), 1);
        assert!(
            codex[0].path.ends_with(".codex/config.toml")
                || codex[0].path.ends_with(".codex\\config.toml")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "requires the five installed CLI shims on the local Windows host"]
    fn live_windows_probe_reports_real_versions_without_reading_user_configs() {
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap();
        for tool in CliId::ALL {
            let result = probe(tool, None, &home, None, Scope::Global);
            assert!(
                result.selected_path.is_some(),
                "{}: {:?}",
                tool.name(),
                result.installations
            );
            assert_eq!(
                result.native_writes.state,
                "supported",
                "{}: {:?}",
                tool.name(),
                result.installations
            );
        }
    }

    #[test]
    fn scope_loaded_connection_policy_reuses_adapter_reasons() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let cases = [
            ("codex", "writable", "scope_denied", "Codex 项目层不能写入供应商密钥；请使用全局配置", "configurable", "", "current_model"),
            ("claude_code", "writable", "writable", "", "configurable", "", "single_connection"),
            ("grok", "writable", "scope_denied", "Grok 项目层不能写入供应商密钥；请使用全局配置", "configurable", "", "single_connection"),
            ("pi", "writable", "scope_denied", "Pi 项目层不能写入供应商密钥；请使用全局配置", "configurable", "", "provider_models"),
            ("open_code", "writable", "scope_denied", "OpenCode 项目共享配置不能写入明文密钥；请使用全局配置或原生登录", "configurable", "", "provider_models"),
            ("kimi_code", "writable", "scope_denied", "Kimi Code 密钥只在用户级 config.toml 管理", "configurable", "", "single_connection"),
            ("codebuddy", "writable", "writable", "", "unsupported", "CodeBuddy 此版本不提供第三方供应商接口接入；模型经官方网关访问", "single_connection"),
            ("zcode", "unsupported", "unsupported", "ZCode 凭据由产品加密保管（credentials.json），不提供凭据管理", "unsupported", "ZCode 桌面端经产品内账号登录；setting.json 无文档化 API 连接字段", "single_connection"),
            ("qoder_cn", "unsupported", "unsupported", "Qoder CN 凭据由产品登录态管理，Cliora 不读取或复制账号令牌", "unsupported", "Qoder 通过官方账号认证，settings.json 没有文档化的供应商连接字段", "single_connection"),
            ("deepseek", "unsupported", "unsupported", "DeepSeek Harness 凭据管理不交付：.credentials.yaml 由官方 dsh-credentials-local 插件管理，适配器不读取也不改写", "unsupported", "DeepSeek Harness 原生连接写入不交付：凭据由官方插件经 .credentials.yaml 管理（UI 只写），适配器不触碰", "single_connection"),
            ("devin", "unsupported", "unsupported", "Devin 无托管连接通道：登录凭据由 credentials.toml 保管，Cliora 绝不读写", "unsupported", "Devin 固定走官方服务，config.json 无文档化的供应商连接字段", "single_connection"),
            ("cline", "unsupported", "unsupported", "Cline 密钥存于系统 keychain 与明文 providers.json，Cliora 绝不写入", "unsupported", "Cline 连接与凭据由产品登录态（keychain 与 providers.json）保管，Cliora 不接管", "single_connection"),
            ("antigravity", "unsupported", "unsupported", "Antigravity 不向 settings.json 写入密钥；headless GEMINI_API_KEY 只在启动时注入，Cliora 暂不接管", "unsupported", "Antigravity 连接编辑面暂不交付：settings.json 以原生 JSON 编辑", "single_connection"),
        ];
        for (id, global_key, project_key, key_reason, address, address_reason, projection) in cases {
            let registry = Registry::builtins().with_fixture_installation(id, "1.0.0");
            for scope in [Scope::Global, Scope::Project] {
                let policy = probe_registered(&registry, id, None, temp.path(), Some(&project), scope)
                    .unwrap()
                    .connection_policy;
                let (state, reason) = if scope == Scope::Global {
                    (global_key, if global_key == "writable" { "" } else { key_reason })
                } else {
                    (project_key, if project_key == "writable" { "" } else { key_reason })
                };
                assert_eq!(policy.api_key.state, state, "{id} {scope:?}");
                assert_eq!(policy.api_key.reason, reason, "{id} {scope:?}");
                assert_eq!(policy.provider_address.state, address, "{id}");
                assert_eq!(policy.provider_address.reason, address_reason, "{id}");
                assert_eq!(policy.projection, projection, "{id}");
            }
        }
    }

    /// Adapter-owned source and dependency hooks must reach shared services
    /// without any CLI-id branch. Defaults keep the historical behaviour.
    #[test]
    fn adapter_owned_source_and_runtime_dependency_hooks_replace_the_unknown_fallback() {        struct Declared;
        impl CliAdapter for Declared {
            fn id(&self) -> &'static str { "fixture_declared_source" }
            fn name(&self) -> &'static str { "Fixture declared source" }
            fn command(&self) -> &'static str { "fixture-declared" }
            fn npm_package(&self) -> &'static str { "" }
            fn version_identity(&self, _: &str, _: &str) -> bool { false }
            fn native_files(&self, _: Scope, _: &Path, _: Option<&Path>, _: bool) -> Vec<NativeFile> { Vec::new() }
            fn interface_formats(&self) -> &'static [&'static str] { &[] }
            fn file_kind(&self, _: &str) -> Result<crate::native::format::FileKind, String> { Err("none".into()) }
            fn connection_documents(&self, _: &crate::native::profile::Connection, _: Scope) -> Result<std::collections::BTreeMap<String, serde_json::Value>, String> { Ok(Default::default()) }
            fn write_connection_secret(&self, _: &crate::native::profile::RegisteredProfile, _: Scope, _: &dyn crate::credentials::CredentialStore, _: &mut crate::native::apply::NativeSecrets) -> Result<(), String> { Ok(()) }
            fn has_native_secret(&self, _: &str, _: &serde_json::Value) -> bool { false }
            fn inspect_values(&self, _: &serde_json::Value, _: &serde_json::Value, _: &serde_json::Value) -> adapters::InspectionFields { Default::default() }
            fn launch_args(&self, _: Option<&str>, _: adapters::LaunchMode) -> Result<Vec<String>, String> { Ok(Vec::new()) }
            fn install_guidance(&self) -> (&'static str, &'static str) { ("", "") }
            fn installation_source(&self, _: &Path) -> Option<&'static str> { Some("bun") }
            fn runtime_dependencies(&self, _: &str, _: bool, _: &Path) -> Vec<Dependency> {
                vec![Dependency { name: "Bun", status: "found", detail: "fixture runtime", help_url: "https://bun.sh/docs/installation" }]
            }
        }
        let path = Path::new("/opt/fixture/omp");
        assert_eq!(source_of(path, &Declared), "bun", "适配器来源在 unknown 之前生效");
        assert_eq!(source_of(path, &adapters::PI), "unknown", "默认适配器行为不变");
        let declared = dependencies(&Declared, "unknown", false, Path::new("/home/example"), true);
        assert_eq!(declared.len(), 1);
        assert_eq!(declared[0].name, "Bun");
        assert!(!declared.iter().any(|item| item.name == "Node.js"));
        // Without a declaration the historical Node/npm panel still applies.
        let legacy = dependencies(&adapters::OPENCODE, "npm_shim", true, Path::new("/home/example"), false);
        assert!(legacy.iter().any(|item| item.name == "npm"));
    }

    /// A shim whose platform binary is missing (codex 0.169.1 shipped without
    /// `win32-x64`) exits non-zero with a Node stack trace. The reason must reach
    /// the user instead of a generic "could not verify".
    #[test]
    fn failed_version_probe_reports_the_cli_error_line() {
        let stderr = "file:///C:/npm/node_modules/@openai/codex/bin/codex.js:108\n  throw new Error(\n        ^\n\n\u{1b}[31mError: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest\u{1b}[0m\n    at findCodexExecutable (file:///C:/npm/codex.js:108:9)\n\nNode.js v26.4.0\n";
        let detail = probe_failure_detail(false, Some(1), stderr.as_bytes(), b"");
        assert_eq!(detail, "版本命令失败（退出码 1）：Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest");
        // OMP 18.22.1 under npm without its `pi-natives-win32-x64` optional package (Bun output).
        let omp = "1044 | \tthrow new Error(\n                  ^\nerror: Failed to load pi_natives native addon for win32-x64 (modern).\n\nTried:\n- C:\\Users\\example\\.omp\\natives\\18.22.1\\pi_natives.win32-x64-modern.node: Cannot find module\n\nBun v1.4.4 (Windows x64)\n";
        assert_eq!(probe_failure_detail(false, Some(1), omp.as_bytes(), b""), "版本命令失败（退出码 1）：error: Failed to load pi_natives native addon for win32-x64 (modern).");
        // Without an error-looking line the last meaningful line is kept, bounded.
        let long = "x".repeat(PROBE_REASON_CHARS + 50);
        let detail = probe_failure_detail(false, Some(2), b"", long.as_bytes());
        assert!(detail.ends_with('…') && detail.chars().count() < PROBE_REASON_CHARS + 20, "{detail}");
        assert_eq!(probe_failure_detail(false, None, b"", b""), "版本命令失败");
        assert_eq!(probe_failure_detail(true, Some(0), b"", b"\n"), "版本命令失败或工具身份无法确认");
    }

    /// PATH is searched before the fixture home on purpose, so a real `omp` on this
    /// machine's PATH would answer instead of the fixture. Those hosts skip the check.
    fn host_omp_on_path() -> Option<PathBuf> {
        let names: &[&str] = if cfg!(windows) { &["omp.exe", "omp.cmd", "omp.ps1"] } else { &["omp"] };
        crate::process_environment::directories()
            .into_iter()
            .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
            .find(|path| path.is_file())
    }

    #[test]
    fn verification_failure_names_the_command_and_its_error() {
        if let Some(host) = host_omp_on_path() {
            eprintln!("skipped: host omp on PATH ({})", host.display());
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join(".bun/bin");
        std::fs::create_dir_all(&bin).unwrap();
        #[cfg(windows)]
        std::fs::write(bin.join("omp.ps1"), "[Console]::Error.WriteLine('Error: Missing optional dependency fixture-platform'); exit 1\n").unwrap();
        #[cfg(unix)]
        {
            let path = bin.join("omp");
            std::fs::write(&path, "#!/bin/sh\necho 'Error: Missing optional dependency fixture-platform' >&2\nexit 1\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = verify_installation(&Registry::builtins(), "omp", temp.path(), Some("bun"), &|| false).unwrap_err();
        assert!(error.contains("Missing optional dependency fixture-platform"), "{error}");
        assert!(error.contains("退出码 1"), "{error}");
    }

    /// Post-maintenance verification follows the adapter-declared source. The
    /// old implementation guessed the channel from the command prefix, which
    /// broke every non-npm channel.
    #[test]
    fn verification_requires_the_expected_adapter_source() {
        if let Some(host) = host_omp_on_path() {
            eprintln!("skipped: host omp on PATH ({})", host.display());
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join(".bun/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let executable = {
            #[cfg(windows)]
            {
                let path = bin.join("omp.ps1");
                std::fs::write(&path, "Write-Output 'omp/18.20.2'\n").unwrap();
                path
            }
            #[cfg(unix)]
            {
                let path = bin.join("omp");
                std::fs::write(&path, "#!/bin/sh\necho 'omp/18.20.2'\n").unwrap();
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
                path
            }
        };
        assert!(executable.is_file());
        let registry = Registry::builtins();
        let installation = verify_installation(&registry, "omp", temp.path(), Some("bun"), &|| false).unwrap();
        assert_eq!(installation.source, "bun");
        assert_eq!(installation.version.as_deref(), Some("18.20.2"));
        // A different expected source is never accepted by inference. A real
        // host install of that channel on PATH may match; the Bun fixture never.
        for other in ["native", "npm_shim"] {
            if let Ok(found) = verify_installation(&registry, "omp", temp.path(), Some(other), &|| false) {
                assert_eq!(found.source, other);
                assert_ne!(Path::new(&found.path), executable.as_path(), "{other}");
            }
        }
    }
}
