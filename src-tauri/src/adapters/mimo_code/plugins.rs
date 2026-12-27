//! MiMo Code plugin declarations.
//!
//! [src] Evidence: XiaomiMiMo/MiMo-Code 0.1.15 `packages/cli/src/config/plugin.ts`
//! — the config `plugin` key holds `Spec` entries (plain string or
//! `[string, options]` tuple) and each config directory auto-discovers
//! `{plugin,plugins}/*.{ts,js}`; `packages/cli/src/plugin/install.ts` —
//! `mimo plugin <module> [-g]` resolves the npm package and patches that same
//! array (project writes land in `<root>/.mimocode`); `packages/cli/src/plugin/
//! loader.ts` — `resolve` installs npm plugins on demand through
//! `resolvePluginTarget` before import, so a declaration alone is enough for
//! the CLI to fetch dependencies at load. Dependencies live in the config
//! directory `node_modules` (`~/.config/mimocode/package.json`).
use super::{config_dir, settings_file, MiMoCode};
use crate::adapters::plugins::{local_root, npm_metadata, PluginAdapter, PluginCapability};
use crate::native::adapter::Scope;
use crate::native::format::FileKind;
use crate::resources::plugins::{project, PluginEntry, PluginTarget};
use std::path::{Path, PathBuf};

impl PluginAdapter for MiMoCode {
    fn capability(&self) -> PluginCapability {
        PluginCapability {
            version: "0.1.15",
            sources: "npm 包@版本或 file:///绝对路径",
            actions: vec!["install", "enable", "disable", "uninstall"],
            project: true,
            detail: "维护配置文件 plugin 数组声明；npm 依赖由 CLI 在加载时按需安装，是否安装成功以原生会话为准。{plugin,plugins}/*.ts|js 自动发现目录只读。更新请卸载后安装新版本。重启会话加载。",
        }
    }
    fn command_args(
        &self,
        _action: &str,
        _source: &str,
        _project: bool,
    ) -> Result<Vec<String>, String> {
        Err("此操作使用配置事务".into())
    }
    fn package_metadata(&self, root: Option<&Path>) -> crate::adapters::plugins::PluginPackage {
        npm_metadata(root)
    }
    fn config_field(&self) -> Option<&'static str> {
        Some("plugin")
    }
    fn config_only(&self, _action: &str, _entry: Option<&PluginEntry>) -> bool {
        true
    }
    fn config_location(
        &self,
        home: &Path,
        target: &PluginTarget,
    ) -> Result<Option<(PathBuf, FileKind)>, String> {
        // Project scope never exposes a managed settings file (native_files
        // stays empty), so the plugin document must resolve directly.
        let dir = match target.scope {
            Scope::Global => config_dir(home),
            Scope::Project => project(target)?.ok_or("请选择项目")?.join(".mimocode"),
        };
        let (path, kind) = settings_file(&dir);
        Ok(Some((path, kind)))
    }
    fn resolve_root(
        &self,
        source: &str,
        base: &Path,
        home: &Path,
    ) -> Result<Option<PathBuf>, String> {
        if let Some(root) = local_root(source, base) {
            return Ok(Some(root));
        }
        let Some(name) = npm_package_name(source) else {
            return Ok(None);
        };
        let root = config_dir(home).join("node_modules").join(name);
        // A declared-but-not-yet-loaded npm plugin simply has no package on
        // disk yet; the loader installs it on demand, so this stays optional.
        Ok(root.is_dir().then_some(root))
    }
    fn discover(
        &self,
        home: &Path,
        target: &PluginTarget,
        _path: &Path,
    ) -> Result<Vec<PluginEntry>, String> {
        let dir = match target.scope {
            Scope::Global => config_dir(home),
            Scope::Project => project(target)?.ok_or("请选择项目")?.join(".mimocode"),
        };
        let mut result = Vec::new();
        for folder in ["plugin", "plugins"] {
            let dir = dir.join(folder);
            if !dir.is_dir() {
                continue;
            }
            for file in std::fs::read_dir(&dir).map_err(|_| "无法读取自动发现插件目录")? {
                let file = file.map_err(|_| "读取插件失败")?;
                let path = file.path();
                if !path.extension().is_some_and(|ext| ext == "ts" || ext == "js") {
                    continue;
                }
                let source = path.display().to_string();
                result.push(PluginEntry {
                    id: format!("auto:{source}"),
                    name: file.file_name().to_string_lossy().into(),
                    source: source.clone(),
                    version: None,
                    scope: "auto".into(),
                    enabled: Some(true),
                    state: "discovered_load_unknown".into(),
                    policy: "自动扫描文件，需在原生目录管理".into(),
                    read_only: true,
                    root: Some(source),
                    resources: vec![],
                });
            }
        }
        Ok(result)
    }
}

/// The npm package name of `pkg`, `pkg@1.2.3`, `@scope/pkg` or
/// `@scope/pkg@1.2.3`. Path-like, URL and otherwise untrusted sources never
/// resolve into `node_modules`.
fn npm_package_name(spec: &str) -> Option<&str> {
    let spec = spec.trim();
    if spec.is_empty()
        || spec.contains(':')
        || spec.starts_with('.')
        || spec.starts_with('/')
        || spec.starts_with('\\')
    {
        return None;
    }
    let name = spec
        .rfind('@')
        .filter(|index| *index > 0)
        .map(|index| &spec[..index])
        .unwrap_or(spec);
    let parts: Vec<_> = name.split('/').collect();
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"@._-/".contains(&c))
        || parts.iter().any(|part| matches!(*part, "" | "." | ".."))
        || (name.starts_with('@') && parts.len() != 2)
        || (!name.starts_with('@') && parts.len() != 1)
    {
        return None;
    }
    Some(name)
}

