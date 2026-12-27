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
