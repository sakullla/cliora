//! Goose exposes plugin install/update but no list command. Read Open Plugins
//! manifests locally and leave manually placed directories read-only.
use super::*;
use crate::adapters::plugins::{self, PluginAdapter, PluginCapability};
use crate::resources::plugins::{PluginEntry, PluginTarget};
use std::fs;

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['-', '.'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

impl PluginAdapter for Goose {
    fn capability(&self) -> PluginCapability {
        PluginCapability {
            version: "1.64.0",
            sources: "HTTPS Git 仓库 URL",
            actions: vec!["list", "install", "update"],
            project: false,
            detail: "查看用户目录中的 Open Plugins 插件。通过 goose plugin 安装和更新，手动放置的插件只读。",
        }
    }
    fn discovery_only(&self) -> bool {
        true
    }
    fn command_args(
        &self,
        action: &str,
        source: &str,
        project: bool,
    ) -> Result<Vec<String>, String> {
        if project {
            return Err("Goose 只能管理用户级插件".into());
        }
        match action {
            "install"
                if url::Url::parse(source).is_ok_and(|u| {
                    u.scheme() == "https"
                        && u.host_str().is_some()
                        && u.username().is_empty()
                        && u.password().is_none()
                        && u.query().is_none()
                        && u.fragment().is_none()
                }) => {}
            "update" if valid_name(source) => {}
            _ => return Err("请使用不含凭据的 HTTPS Git 仓库地址或已安装插件名".into()),
        }
        Ok(vec!["plugin".into(), action.into(), source.into()])
    }
    fn discover(
        &self,
        home: &Path,
        target: &PluginTarget,
        _: &Path,
    ) -> Result<Vec<PluginEntry>, String> {
        if target.scope != Scope::Global {
            return Err("Goose 仅支持用户级插件管理".into());
        }
        let root = agents_home(home).join("plugins");
        crate::accounts::context::check_path(&root)?;
        let dirs = match fs::read_dir(&root) {
            Ok(d) => d,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(_) => return Err("无法读取 Goose 插件目录".into()),
        };
        let mut rows = Vec::new();
        for (i, dir) in dirs.enumerate() {
            if i >= 512 {
                return Err("Goose 插件目录过大，请检查用户插件目录".into());
            }
            let dir = dir.map_err(|_| "无法读取 Goose 插件")?.path();
            let Some(name) = dir
                .file_name()
                .and_then(|v| v.to_str())
                .filter(|s| valid_name(s))
            else {
                continue;
            };
            let manifest = dir.join("plugin.json");
            crate::accounts::context::check_path(&manifest)?;
            if !manifest.is_file() {
                continue;
            }
            let data = crate::adapters::native_settings::read_metadata(&manifest, FileKind::Json)?;
            let metadata = dir.join(".goose-plugin-install.json");
            crate::accounts::context::check_path(&metadata)?;
            let managed = metadata.is_file() && data["name"] == name;
            let mut entry = PluginEntry {
                id: name.into(),
                name: name.into(),
                source: name.into(),
                scope: "user".into(),
                version: data["version"]
                    .as_str()
                    .filter(|s| semver::Version::parse(s).is_ok())
                    .map(str::to_owned),
                enabled: None,
                state: "installed_load_unknown".into(),
                read_only: !managed,
                policy: if managed {
                    "Goose Git 插件"
                } else {
                    "本地插件，只读"
                }
                .into(),
                root: Some(dir.display().to_string()),
                resources: vec![],
            };
            plugins::owned_resources(&mut entry);
            rows.push(entry);
        }
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(rows)
    }
}
