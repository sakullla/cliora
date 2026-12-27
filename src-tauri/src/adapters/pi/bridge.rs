//! Optional version-specific patch for the installed `pi-acp` bridge.
//!
//! Upstream `pi-acp` 0.0.35 answers an `input`/`editor` extension UI request by
//! telling the user it is unsupported and replying `{id, cancelled: true}`. The
//! text a Pi extension asked for therefore never reaches Pi, and no ACP client
//! can repair it: the decision is taken inside the bridge before any ACP frame
//! exists. This module applies Cliora's reviewed patch to a **private copy** of
//! the bridge and starts that copy. The user's global installation is only ever
//! read.
//!
//! The copy is produced only when every check passes:
//!
//! 1. the installed package is exactly the recorded version (`package.json`);
//! 2. `dist/index.js` has the recorded upstream SHA-256;
//! 3. every patch anchor occurs exactly once and the result has the recorded
//!    patched SHA-256.
//!
//! Other installed releases run directly. For the patch target, a failed
//! integrity check still prevents use of the private copy.
//!
//! The patch itself is [`patch.json`](patch/patch.json), the same file the Node
//! fixture test applies, so the two cannot drift: Rust compiles it in and the
//! test reads it from disk.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::adapters::AcpIssue;

/// The reviewed patch, compiled in. One anchor listed twice, a missing anchor,
/// or a changed result is a mismatch, never a silent partial patch.
const PATCH_MANIFEST: &str = include_str!("bridge/patch.json");

/// Packages the patched copy imports. They are linked from the installation the
/// bridge came from, so the private copy never carries a second copy of them.
const REQUIRED_PACKAGES: [&str; 2] = ["@agentclientprotocol/sdk", "cross-spawn"];

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Manifest {
    pub version: String,
    pub upstream: FileDigest,
    pub patched: FileDigest,
    pub patches: Vec<Anchor>,
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct FileDigest {
    /// Path inside the repository fixture. `dist/` is a build output directory
    /// here, so the fixture keeps the bundle under `bundle/`.
    pub path: String,
    /// Path inside an installed package. Absent means the same as `path`.
    #[serde(default)]
    pub install_path: Option<String>,
    pub sha256: String,
}

impl FileDigest {
    /// The path the installed package really has. Real npm installations keep
    /// the entry at `dist/index.js`; only the repository fixture moved.
    pub(crate) fn install_path(&self) -> &str {
        self.install_path.as_deref().unwrap_or(&self.path)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Anchor {
    pub name: String,
    pub find: String,
    pub replace: String,
}

/// The parsed patch. Parsing cannot fail at runtime: the manifest is a build
/// artifact compiled in from this repository, and the `manifest_is_well_formed`
/// test parses it from the fixture.
pub(crate) fn manifest() -> Manifest {
    serde_json::from_str(PATCH_MANIFEST).expect("Pi 桥补丁清单必须是本仓库内的有效 JSON")
}

/// A verified, materialized private bridge.
#[derive(Clone, Debug)]
pub(crate) struct PrivateBridge {
    /// The `node` program that runs the copy.
    pub node: PathBuf,
    /// The patched entry script inside Cliora's private directory.
    pub script: PathBuf,
}

/// One checked installation, before anything is written. Every recorded digest
/// has been compared and the patch anchors matched exactly once.
#[derive(Clone, Debug)]
pub(crate) struct Verification {
    pub package_dir: PathBuf,
    pub version: String,
    /// Recorded for the verification entry points and tests; the patched digest
    /// is what the private copy is keyed on.
    #[allow(dead_code)]
    pub upstream_sha256: String,
    pub patched_sha256: String,
    pub patched: String,
}

/// Only the patch target needs a private copy. Other versions keep their own entry point.
fn verify(bridge_program: &Path) -> Result<Option<Verification>, AcpIssue> {
    let manifest = manifest();
    let package_dir = package_dir(bridge_program).ok_or_else(|| AcpIssue {
        code: "identity-unresolved",
        reason: format!(
            "无法从 {} 定位 pi-acp 包目录，请重装 pi-acp 或改用终端启动",
            bridge_program.display()
        ),
        help: "https://github.com/svkozak/pi-acp",
    })?;
    let installed = installed_version(&package_dir).ok_or_else(|| AcpIssue {
        code: "identity-unresolved",
        reason: format!(
            "{} 不是可识别的 pi-acp 安装（缺少可读的 package.json），请重装 pi-acp 或改用终端启动",
            package_dir.display()
        ),
        help: "https://github.com/svkozak/pi-acp",
    })?;
    if installed != manifest.version {
        return Ok(None);
    }
    // An installed package keeps its entry at `dist/index.js`; only the
    // repository fixture moved that file, so the install path is recorded
    // separately and this read stays on the npm layout.
    let install_entry = manifest.upstream.install_path();
    let upstream_bytes = std::fs::read(package_dir.join(install_entry)).map_err(|error| AcpIssue {
        code: "identity-unresolved",
        reason: format!(
            "无法读取 pi-acp {} 的 {}：{error}；私有不复制未校验文件，请重装 pi-acp@{}",
            installed, install_entry, manifest.version
        ),
        help: "https://github.com/svkozak/pi-acp",
    })?;
    let upstream_sha = sha256_hex(&upstream_bytes);
    if !upstream_sha.eq_ignore_ascii_case(&manifest.upstream.sha256) {
        return Err(AcpIssue {
            code: "identity-unresolved",
            reason: format!(
                "pi-acp {installed} 的 {install_entry} 摘要与已核对版本不一致（期望 {}，实际 {upstream_sha}）；Cliora 不修改该安装，也不猜测补丁位置。请重装 pi-acp@{}，或改用终端启动",
                manifest.upstream.sha256, manifest.version
            ),
            help: "https://github.com/svkozak/pi-acp",
        });
    }
    // A JavaScript bundle is UTF-8. Reading it lossily would change bytes the
    // digest just approved, so a non-UTF-8 file is refused outright.
    let upstream_text = std::str::from_utf8(&upstream_bytes).map_err(|_| AcpIssue {
        code: "identity-unresolved",
        reason: format!(
            "pi-acp {installed} 的 {install_entry} 不是 UTF-8 文本，与已核对版本不符；请重装 pi-acp@{}，或改用终端启动",
            manifest.version
        ),
        help: "https://github.com/svkozak/pi-acp",
    })?;
    let patched = apply(upstream_text, &manifest.patches).map_err(|reason| AcpIssue {
        code: "identity-unresolved",
        reason: format!(
            "pi-acp {installed} 的补丁锚点不匹配：{reason}；Cliora 不会部分应用补丁，请升级 pi-acp 或改用终端启动"
        ),
        help: "https://github.com/svkozak/pi-acp",
    })?;
    let patched_sha = sha256_hex(patched.as_bytes());
    if !patched_sha.eq_ignore_ascii_case(&manifest.patched.sha256) {
        return Err(AcpIssue {
            code: "identity-unresolved",
            reason: format!(
                "pi-acp {installed} 补丁后摘要与已核对结果不一致（期望 {}，实际 {patched_sha}）；Cliora 不会运行未核对的桥，请升级 pi-acp 或改用终端启动",
                manifest.patched.sha256
            ),
            help: "https://github.com/svkozak/pi-acp",
        });
    }
    Ok(Some(Verification { package_dir, version: installed, upstream_sha256: upstream_sha, patched_sha256: patched_sha, patched }))
}

/// Verify, then materialize the private copy and return the command to run.
pub(crate) fn prepare(home: &Path, bridge_program: &Path) -> Result<Option<PrivateBridge>, AcpIssue> {
    let Some(checked) = verify(bridge_program)? else {
        return Ok(None);
    };
    let node = find_node().ok_or_else(|| AcpIssue {
        code: "dependency-missing",
        reason: "Cliora 私有桥需要 Node.js 运行（pi-acp 也依赖它）；请安装 Node.js 22.19 或更新版本，或改用终端启动".into(),
        help: "https://nodejs.org/",
    })?;
    let script = materialize(home, &checked).map_err(|reason| AcpIssue {
        code: "identity-unresolved",
        reason,
        help: "https://github.com/svkozak/pi-acp",
    })?;
    Ok(Some(PrivateBridge { node, script }))
}

#[test]
fn newer_pi_acp_runs_as_installed_without_applying_the_legacy_patch() {
    let dir = tempfile::tempdir().unwrap();
    let entry = dir.path().join("dist/index.js");
    std::fs::create_dir(dir.path().join("dist")).unwrap();
    std::fs::write(&entry, "// synthetic bridge").unwrap();
    let package = dir.path().join("package.json");
    std::fs::write(&package, r#"{"name":"pi-acp","version":"0.0.36"}"#).unwrap();
    assert!(prepare(dir.path(), &entry).unwrap().is_none());
    assert!(!dir.path().join(".cliora").exists());
    std::fs::write(&package, r#"{"name":"pi-acp","version":"0.0.35"}"#).unwrap();
    assert_eq!(prepare(dir.path(), &entry).unwrap_err().code, "identity-unresolved");
}

/// Apply every anchor, requiring exactly one occurrence each and the patched
/// digest published by the manifest. Returns the patched text or the reason.
pub(crate) fn apply(upstream: &str, patches: &[Anchor]) -> Result<String, String> {
    let mut out = upstream.to_owned();
    for patch in patches {
        let count = out.matches(patch.find.as_str()).count();
        if count != 1 {
            return Err(format!("锚点 {} 出现 {count} 次（期望 1 次）", patch.name));
        }
        out = out.replacen(patch.find.as_str(), patch.replace.as_str(), 1);
    }
    Ok(out)
}

/// The package name this bridge verifies.
const PACKAGE_NAME: &str = "pi-acp";

/// The package directory a `pi-acp` program belongs to.
///
/// npm installs `bin/pi-acp` either as a symlink to `dist/index.js` or as a
/// shim beside `lib/node_modules`, so both shapes are covered: the nearest
/// ancestor that carries a matching `package.json` first, then npm's global
/// layout below the program's prefix.
pub(crate) fn package_dir(program: &Path) -> Option<PathBuf> {
    let resolved = std::fs::canonicalize(program).unwrap_or_else(|_| program.to_path_buf());
    let start = if resolved.is_dir() { resolved } else { resolved.parent()?.to_path_buf() };
    if let Some(dir) = start.ancestors().find(|dir| package_name(dir).as_deref() == Some(PACKAGE_NAME)) {
        return Some(dir.to_path_buf());
    }
    start.ancestors().find_map(|prefix| {
        [prefix.join("lib/node_modules").join(PACKAGE_NAME), prefix.join("node_modules").join(PACKAGE_NAME)]
            .into_iter()
            .find(|candidate| package_name(candidate).as_deref() == Some(PACKAGE_NAME))
    })
}

fn package_name(dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("name")?.as_str().map(str::to_owned)
}

fn installed_version(package_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(package_dir.join("package.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if value.get("name")?.as_str()? != PACKAGE_NAME {
        return None;
    }
    value.get("version")?.as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned)
}

/// Write the patched bridge and its dependency links into
/// `<home>/.cliora/pi-bridge/pi-acp-<version>-<digest>`, reusing an existing
/// copy whose content still matches.
fn materialize(home: &Path, checked: &Verification) -> Result<PathBuf, String> {
    let manifest = manifest();
    let patched = checked.patched.as_str();
    let sha = checked.patched_sha256.as_str();
    let root = home
        .join(".cliora")
        .join("pi-bridge")
        .join(format!("pi-acp-{}-{}", checked.version, &sha[..16]));
    let script = root.join(&manifest.patched.path);
    let current = std::fs::read(&script).ok().map(|bytes| sha256_hex(&bytes));
    if current.as_deref() != Some(sha) {
        std::fs::create_dir_all(root.join("node_modules")).map_err(|error| {
            format!("无法创建 Pi 私有桥目录 {}：{error}；请检查磁盘权限或改用终端启动", root.display())
        })?;
        std::fs::write(&script, patched).map_err(|error| {
            format!("无法写入 Pi 私有桥 {}：{error}；请检查磁盘权限或改用终端启动", script.display())
        })?;
    }
    link_dependencies(&checked.package_dir, &root.join("node_modules"))?;
    Ok(script)
}

/// Link each package the patched entry imports. A link keeps the dependency
/// resolved at its real location, so its own dependencies keep resolving.
fn link_dependencies(package_dir: &Path, node_modules: &Path) -> Result<(), String> {
    for name in REQUIRED_PACKAGES {
        let target = node_modules.join(name);
        if target.exists() {
            continue;
        }
        let source = package_dir
            .ancestors()
            .map(|dir| dir.join("node_modules").join(name))
            .find(|candidate| candidate.join("package.json").is_file())
            .ok_or_else(|| {
                format!(
                    "已安装 pi-acp 的依赖 {name} 不可解析；Cliora 不复制未核对的依赖，请重装 pi-acp 或改用终端启动"
                )
            })?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                format!("无法创建 {}：{error}；请检查磁盘权限或改用终端启动", parent.display())
            })?;
        }
        symlink_dir(&source, &target)?;
    }
    Ok(())
}

#[cfg(unix)]
fn symlink_dir(source: &Path, target: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(source, target)
        .map_err(|error| format!("无法链接 {} → {}：{error}；请改用终端启动", source.display(), target.display()))
}

#[cfg(windows)]
fn symlink_dir(source: &Path, target: &Path) -> Result<(), String> {
    std::os::windows::fs::symlink_dir(source, target).map_err(|error| {
        format!(
            "无法为 Pi 私有桥创建目录链接 {} → {}：{error}；Windows 需要开发者模式或等价权限，请启用后重试或改用终端启动",
            source.display(),
            target.display()
        )
    })
}

/// `node` on PATH. The bridge is an ES module that needs a real Node.js.
fn find_node() -> Option<PathBuf> {
    #[cfg(windows)]
    let suffixes: &[&str] = crate::process_environment::windows_spawn_suffixes();
    #[cfg(not(windows))]
    let suffixes: &[&str] = &[""];
    for directory in crate::process_environment::directories() {
        for suffix in suffixes {
            let candidate = directory.join(format!("node{suffix}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
