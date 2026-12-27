//! agy Plugins port (1.5.9 remote evidence run).
//!
//! Verified on the authorized remote 1.5.9 machine
//! (`docs/verification/remote-workflow/agy-1.5.9/evidence/plugins.json`,
//! sanitized package sample `tests/fixtures/native/antigravity-cli-1.5.9/
//! plugin/`, ledger entry `tests/fixtures/plugins/sources.json`
//! `antigravity_2026_11_16`):
//!
//! * **Storage**: installs are directories under `~/.gemini/config/plugins/
//!   <name>/` (`agy plugin install <local-dir>` copies the tree there);
//!   enable/disable state is a separate ledger inside `~/.gemini/config/
//!   config.json` — `{"plugins":{"<dir>":{"enabled":false|true}}}`. Toggles
//!   never touch the plugin tree (2026-11-17 spot-check: plugin files stay
//!   byte-identical across a full disable/enable/uninstall/reinstall cycle),
//!   a fresh install writes no ledger row, and `plugin uninstall` removes
//!   the directory, the listing row and the ledger row natively.
//!   `plugin list --json` reports `{name,enabled,version,source,path,
//!   skills[],agents[],rules[],mcpServers[],hooks[]}`; both directions of a
//!   toggle keep the row listed.
//! * **Listing** is file-backed (directories + ledger); Cliora never starts
//!   a CLI process for the snapshot. The isolated probe listing contained
//!   only the probe plugin; the builtin `swarm` plugin is evidenced solely
//!   by the real machine's ledger entry, so ledger rows without an install
//!   directory surface read-only (builtin uninstall protection is native,
//!   documented in the embedded changelog).
//! * **Detail resources** follow the verified layout: `skills/`, `agents/`,
//!   `rules/` directories plus the root `hooks.json` (hooks live at the
//!   plugin root; the nested `hooks/hooks.json` form is only staged on
//!   gemini/claude import) and the root `mcp_config.json` (plugin MCP
//!   servers are namespaced `<plugin>_<server>` on collision — native
//!   behavior, not reproduced here).
//! * **Lifecycle**: install/uninstall stay native commands (`agy plugin
//!   install <dir>` / `agy plugin uninstall <name>`) spawned through the
//!   shared native command channel; enable/disable are ledger writes planned
//!   as one field change and applied by the shared config transaction
//!   (baseline conflict detection + encrypted backup). The plugin tree is
//!   never rewritten by Cliora.
//!
//! The contract is verified on the 1.5 line only — the 1.3.x `agy plugin`
//! storage is undocumented in every evidence class — so all mutating
//! operations are gated to `>=1.5.0, <2.0.0` through the version policy
//! while the read-only listing keeps working on any install.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::Antigravity;
use crate::adapters::plugins::{text, PluginAdapter, PluginCapability, RemotePluginInventory};
use crate::adapters::RemoteOs;
use crate::adapters::version::VersionPolicy;
use crate::native::adapter::Scope;
use crate::native::format::{self, FileKind};
use crate::native::transaction::{FieldChange, read_native};
use crate::resources::plugins::{PluginEntry, PluginRequest, PluginResource, PluginTarget};

/// Upper bound on listed plugin rows (directories + ledger keys).
const MAX_PLUGINS: usize = 128;
/// Manifest size cap while resolving installed packages.
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

/// The `~/.gemini/config` tree shared by the plugins directory and the ledger.
fn config_dir(home: &Path) -> PathBuf {
    super::gemini_root(home).join("config")
}

fn ledger_path(home: &Path) -> PathBuf {
    config_dir(home).join("config.json")
}

fn plugins_root(home: &Path) -> PathBuf {
    config_dir(home).join("plugins")
}

/// A name the native plugin surface can address: non-empty, no path
/// separators, no control characters. The CLI additionally rejects "unsafe"
/// names (embedded changelog); this checks only the subset Cliora needs to
/// build a filesystem child and a JSON field name — native validation stays
/// authoritative for the rest.
fn valid_plugin_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.starts_with('-')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

/// Parse one package manifest. The native loader accepts JSONC
/// (`plugin.json` parses as JSONC, 1.5.9 evidence); every failure mode is
/// reported as a diagnosable reason, never as a silently missing manifest.
fn read_manifest(root: &Path) -> Result<Value, String> {
    let path = root.join("plugin.json");
    let meta = std::fs::metadata(&path)
        .map_err(|_| "缺少 plugin.json 清单（agy plugin validate 需要 manifest；未猜测内容）".to_owned())?;
    if !meta.is_file() {
        return Err("plugin.json 不是普通文件；请在原生 CLI 复核".into());
    }
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err("plugin.json 超过 256 KiB 读取上限".into());
    }
    let body = std::fs::read_to_string(&path).map_err(|_| "无法读取 plugin.json".to_owned())?;
    parse_manifest(&body)
}

fn parse_manifest(body: &str) -> Result<Value, String> {
    format::parse(FileKind::Jsonc, body).map_err(|_| "plugin.json 不是有效 JSON/JSONC".into())
}

fn apply_manifest(entry: &mut PluginEntry, manifest: Result<Value, String>) {
    match manifest.and_then(|manifest| Ok((manifest_name(&manifest)?, text(&manifest, &["version"])))) {
        Ok((name, version)) => {
            entry.name = name;
            entry.version = version;
        }
        Err(error) => {
            entry.read_only = true;
            entry.policy.push_str(&format!(" · {error}"));
        }
    }
}

fn inventory(
    ledger_text: &str,
    mut installed: std::collections::BTreeMap<String, String>,
) -> Result<Vec<PluginEntry>, String> {
    let ledger = format::parse(FileKind::Json, ledger_text)
        .map_err(|_| "config.json 不是有效 JSON；启停分类账无法读取，请用 agy plugin 复核")?;
    let empty = serde_json::Map::new();
    let records = match ledger.get("plugins") {
        None | Some(Value::Null) => &empty,
        Some(value) => value.as_object().ok_or("config.json 的 plugins 字段不是对象")?,
    };
    let names: std::collections::BTreeSet<_> = records.keys().chain(installed.keys()).cloned().collect();
    if names.len() > MAX_PLUGINS {
        return Err("插件目录/分类账条目超过 128 条上限；请在原生 CLI 管理".into());
    }
    Ok(names.into_iter().map(|name| {
        let (enabled, note) = match records.get(&name).and_then(|value| value.get("enabled")) {
            None => (Some(true), None),
            Some(Value::Bool(value)) => (Some(*value), None),
            Some(_) => (None, Some("分类账 enabled 字段不是布尔值")),
        };
        let valid = valid_plugin_name(&name);
        let root = valid.then(|| installed.remove(&name)).flatten();
        let mut policy = if !valid {
            "名称不是有效的原生插件目录名，只读呈现；请在原生 CLI 复核"
        } else if root.is_none() {
            "config.json 分类账条目没有对应安装目录（内置插件或已删除的安装），只读呈现；内置插件不可卸载"
        } else {
            "原生启停分类账 config.json plugins.<目录名>.enabled（目录名即原生身份）"
        }.to_owned();
        if let Some(note) = note {
            policy.push_str(&format!(" · {note}"));
        }
        PluginEntry {
            id: name.clone(), name, source: "antigravity".into(), version: None,
            scope: "user".into(), enabled, state: "installed_load_unknown".into(),
            policy, read_only: root.is_none(), root, resources: Vec::new(),
        }
    }).collect())
}

/// The manifest `name` install copies the tree under. Invalid or unsafe
/// values are refused instead of guessed (`agy plugin install` derives the
/// target directory from this field).
fn manifest_name(manifest: &Value) -> Result<String, String> {
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or("plugin.json 缺少有效的 name 字段")?;
    if !valid_plugin_name(name) {
        return Err(format!("plugin.json 的 name「{name}」不是安全的插件目录名"));
    }
    Ok(name.to_owned())
}

/// Install sources verified by the evidence: a local directory given as an
/// absolute path (the probe form) or a `file:` URL. Relative paths would be
/// resolved by the native CLI against its working directory — an unverified
/// contract — so they are refused with guidance instead.
fn install_source_root(source: &str) -> Option<PathBuf> {
    if source.starts_with("file:") {
        return url::Url::parse(source).ok()?.to_file_path().ok();
    }
    Path::new(source)
        .is_absolute()
        .then(|| PathBuf::from(source))
}

impl PluginAdapter for Antigravity {
    fn remote_inventory(&self) -> Option<RemotePluginInventory> {
        Some(RemotePluginInventory {
            global_files: &[".gemini/config/config.json"],
            project_files: &[],
            directory: Some(".gemini/config/plugins"),
            manifest: Some("plugin.json"),
        })
    }

    fn parse_remote_inventory(
        &self,
        _target: &PluginTarget,
        _os: RemoteOs,
        documents: &[String],
        directories: &[String],
    ) -> Result<Vec<PluginEntry>, String> {
        let installed = directories.iter().filter_map(|path| {
            let name = path.rsplit(['/', '\\']).next()?;
            Some((name.to_owned(), path.clone()))
        }).collect();
        inventory(documents.first().map_or("", String::as_str), installed)
    }

    fn apply_remote_manifest(&self, entry: &mut PluginEntry, text: Result<&str, String>) {
        apply_manifest(entry, text.and_then(parse_manifest));
    }

    /// Listing is directory- and ledger-backed; a snapshot never starts a CLI
    /// process (the same file-only basis drives the agents plugin scan).
    fn discovery_only(&self) -> bool {
        true
    }

    fn capability(&self) -> PluginCapability {
        PluginCapability {
            version: "1.5.9",
            sources: "本机插件目录的绝对路径（agy plugin install <目录>，1.5.9 实证：复制到 ~/.gemini/config/plugins/<name>/）",
            actions: vec!["list", "install", "enable", "disable", "uninstall"],
            project: false,
            detail: "安装落点 ~/.gemini/config/plugins/<name>/ 与启停分类账 config.json 的 plugins.<目录>.enabled 均为 1.5.9 实测（启停只写分类账、不改写插件文件；卸载由原生命令连同分类账行一并移除）。install/uninstall 走原生命令 agy plugin install|uninstall，失败以退出码如实上报；enable/disable 写分类账。内置插件只读呈现、不提供卸载。仅验证 1.5+：更早安装线的插件存储无证据，写入被拒绝。",
        }
    }

    /// The plugin contract is evidenced on the 1.5 line only. The 1.3.x
    /// `agy plugin` command exists but its storage is undocumented, so the
    /// accepted range stays inside the verified minor line instead of the
    /// whole major.
    fn version_policy(&self) -> VersionPolicy {
        VersionPolicy {
            requirements: vec![">=1.5.0, <2.0.0".into()],
            excluded: &[],
        }
    }

    fn command_args(
        &self,
        action: &str,
        source: &str,
        _project: bool,
    ) -> Result<Vec<String>, String> {
        let args: Vec<&str> = match action {
            "install" => vec!["plugin", "install", source],
            "uninstall" => vec!["plugin", "uninstall", source],
            _ => {
                return Err(
                    "Antigravity 插件启停走分类账事务；原生命令只有 install/uninstall".into(),
                )
            }
        };
        Ok(args.into_iter().map(str::to_owned).collect())
    }

    /// The enable/disable ledger lives in the config-root `config.json`, not
    /// in the settings file; the shared transaction owns reading and writing
    /// it.
    fn config_location(
        &self,
        home: &Path,
        _target: &PluginTarget,
    ) -> Result<Option<(PathBuf, FileKind)>, String> {
        Ok(Some((ledger_path(home), FileKind::Json)))
    }

    /// Ledger writes follow the verified install line: the shared service
    /// probes the version and refuses an unverified or too-old line before
    /// any write (`declaration_field` consults the version policy above).
    fn config_requires_version(&self) -> bool {
        true
    }

    /// The ledger field exists on the verified 1.5 line only. The version
    /// policy already refused everything else; this keeps the refusal local
    /// if the policy is ever widened.
    fn config_field_for_version(&self, version: Option<&str>) -> Option<&'static str> {
        let parsed = version
            .and_then(|text| semver::Version::parse(text.trim().trim_start_matches('v')).ok())?;
        (parsed.major == 1 && parsed.minor >= 5).then_some("plugins")
    }

    fn config_only(&self, action: &str, _entry: Option<&PluginEntry>) -> bool {
        matches!(action, "enable" | "disable")
    }

    /// One planned leaf write per toggle. Native semantics (1.5.9): both
    /// `plugin disable` and `plugin enable` leave an explicit
    /// `{"plugins":{"<dir>":{"enabled":<bool>}}}` record in config.json, so
    /// both directions are plain field writes and no app_settings recovery
    /// record is needed — the flag itself is the persistent native state.
    fn config_changes(
        &self,
        _parsed: &Value,
        _saved: &mut serde_json::Map<String, Value>,
        request: &PluginRequest,
    ) -> Result<Vec<FieldChange>, String> {
        if !matches!(request.action.as_str(), "enable" | "disable") {
            return Err("Antigravity 插件配置操作只有 enable/disable".into());
        }
        if !valid_plugin_name(&request.source) {
            return Err("插件目录名无效；未写入启停分类账".into());
        }
        Ok(vec![FieldChange {
            path: vec!["plugins".into(), request.source.clone(), "enabled".into()],
            value: Some(json!(request.action == "enable")),
        }])
    }

    fn validate_operation(
        &self,
        request: &PluginRequest,
        _entry: Option<&PluginEntry>,
    ) -> Result<(), String> {
        match request.action.as_str() {
            // Pre-flight the diagnosable failures before any native command
            // runs: missing source, missing manifest, invalid fields.
            "install" => {
                let root = install_source_root(&request.source)
                    .ok_or("安装来源须是本机插件目录的绝对路径（或 file: URL）")?;
                if !root.is_dir() {
                    return Err(format!("安装来源目录不存在：{}", root.display()));
                }
                let manifest = read_manifest(&root)?;
                manifest_name(&manifest)?;
                Ok(())
            }
            "enable" | "disable" | "uninstall" => {
                if !valid_plugin_name(&request.source) {
                    return Err("插件目录名无效".into());
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn discover(
        &self,
        home: &Path,
        target: &PluginTarget,
        _path: &Path,
    ) -> Result<Vec<PluginEntry>, String> {
        if target.scope != Scope::Global {
            return Err("Antigravity 插件只有用户级安装（~/.gemini/config/plugins），没有项目级插件面".into());
        }
        let ledger_text = read_native(&ledger_path(home))?;
        let installed = plugins_root(home);
        let mut directories = std::collections::BTreeMap::new();
        if installed.is_dir() {
            let rows = std::fs::read_dir(&installed)
                .map_err(|_| "无法读取 ~/.gemini/config/plugins 目录")?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| "无法读取 ~/.gemini/config/plugins 目录")?;
            for row in rows {
                let name = row.file_name();
                let Some(name) = name.to_str() else {
                    continue;
                };
                // Only directories are installs; hidden entries are not
                // plugin surfaces.
                if !name.starts_with('.') && row.path().is_dir() {
                    directories.insert(name.to_owned(), row.path().display().to_string());
                }
            }
        }
        let mut entries = inventory(&ledger_text, directories)?;
        for entry in &mut entries {
            if let Some(root) = entry.root.as_deref() {
                apply_manifest(entry, read_manifest(Path::new(root)));
                self.resources(entry, None)?;
            }
        }
        Ok(entries)
    }

    fn resources(&self, entry: &mut PluginEntry, _manifest: Option<&Value>) -> Result<(), String> {
        let Some(root) = entry.root.as_deref().map(Path::new) else {
            return Ok(());
        };
        for &(kind, relative) in self.bundled_directories().iter().chain([
            ("rules", "rules"),
            ("hooks", "hooks.json"),
            ("mcp", "mcp_config.json"),
        ].iter()) {
            let path = root.join(relative);
            if path.exists() {
                entry.resources.push(PluginResource {
                    kind: kind.into(),
                    path: path.display().to_string(),
                    owner_id: entry.id.clone(),
                });
            }
        }
        Ok(())
    }
    /// The plugin-root hooks document is the agy named-hooks schema (1.5.9
    /// evidence): one row per hook with its events and enable state. The
    /// generic `{"hooks": {...}}` wrapper never applies here; a document
    /// that is not a JSON object keeps the generic fallback.
    fn hooks_items(
        &self,
        document: &Value,
        path: &str,
    ) -> Option<Vec<crate::resources::plugin_contents::PluginItem>> {
        let object = document.as_object()?;
        if object.contains_key("hooks") {
            // A Claude-style `{"hooks": {...}}` wrapper is not this schema;
            // keep the shared generic parser for it.
            return None;
        }
        Some(super::hooks::detail_items(document, path))
    }

    /// Only the plugin-root `hooks.json` is editable in place: the file is
    /// package content under the verified 1.5 line, its schema is owned here,
    /// and every other bundled resource stays read-only.
    fn editable_resource_kinds(&self) -> &'static [&'static str] {
        &["hooks"]
    }

    /// Strict JSON plus the named-hooks contract (see [`super::hooks`]).
    /// Rejected before any write; the original file is unchanged.
    fn validate_resource_text(&self, kind: &str, text: &str) -> Result<(), String> {
        if kind != "hooks" {
            return Err("Antigravity 插件包内只有根 hooks.json 可编辑".into());
        }
        let value: Value = serde_json::from_str(text)
            .map_err(|error| format!("hooks.json 不是有效 JSON：{error}"))?;
        super::hooks::validate_document(&value)
    }
}

