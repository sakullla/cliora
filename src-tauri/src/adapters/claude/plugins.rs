use super::Claude;
use crate::adapters::plugins::{PluginAdapter, PluginCapability, RemotePluginInventory};
use crate::adapters::RemoteOs;
use crate::{native::adapter::Scope, resources::plugins::PluginTarget};
use serde_json::Value;
use std::path::{Path, PathBuf};
use crate::adapters::CliAdapter;

const INVENTORY_FILES: &[&str] = &["plugins/installed_plugins.json", "settings.json"];
const PROJECT_FILES: &[&str] = &[".claude/settings.json", ".claude/settings.local.json"];

fn root(home: &Path) -> PathBuf {
    PathBuf::from(Claude.native_files(Scope::Global, home, None, false)[0].path.clone()).parent().unwrap().to_path_buf()
}

impl PluginAdapter for Claude {
    fn discovery_only(&self) -> bool { true }
    fn remote_lifecycle(&self) -> bool { true }
    fn remote_lifecycle_environment(&self, home: &str) -> std::collections::BTreeMap<String, String> {
        [("CLAUDE_CONFIG_DIR".into(), crate::remote::join_remote_path(home, ".claude"))].into()
    }
    fn remote_bundled_hooks(&self) -> Option<&'static str> { Some("hooks/hooks.json") }
    fn snapshot_files(&self, home: &Path, target: &PluginTarget) -> Vec<PathBuf> {
        let root = root(home);
        let mut paths: Vec<_> = INVENTORY_FILES.iter().map(|path| root.join(path)).collect();
        if target.scope == Scope::Project {
            if let Some(project) = target.project_path.as_deref() {
                paths.extend(PROJECT_FILES.iter().map(|path| Path::new(project).join(path)));
            }
        }
        paths
    }
    fn discover(&self, home: &Path, target: &PluginTarget, _path: &Path) -> Result<Vec<crate::resources::plugins::PluginEntry>, String> {
        let mut documents = Vec::new();
        for path in self.snapshot_files(home, target) {
            documents.push(crate::native::transaction::read_native(&path)?);
            if documents.len() == 1 && documents[0].trim().is_empty() {
                return Ok(Vec::new());
            }
        }
        self.parse_remote_inventory(target, RemoteOs::current(), &documents, &[])
    }
    fn remote_inventory(&self) -> Option<RemotePluginInventory> {
        Some(RemotePluginInventory {
            global_files: &[".claude/plugins/installed_plugins.json", ".claude/settings.json"],
            project_files: PROJECT_FILES,
            directory: None,
            manifest: Some(".claude-plugin/plugin.json"),
        })
    }
    fn parse_remote_inventory(
        &self,
        target: &PluginTarget,
        os: RemoteOs,
        documents: &[String],
        _directories: &[String],
    ) -> Result<Vec<crate::resources::plugins::PluginEntry>, String> {
        let Some((contents, settings)) = documents.split_first() else { return Ok(Vec::new()); };
        if contents.trim().is_empty() { return Ok(Vec::new()); }
        let ledger: Value = serde_json::from_str(contents).map_err(|_| "Claude Code 插件索引不是有效 JSON")?;
        if ledger.get("version").and_then(Value::as_u64) != Some(2) { return Err("Claude Code 插件索引版本无法识别，请更新适配器".into()); }
        let records = ledger.get("plugins").and_then(Value::as_object).ok_or("Claude Code 插件索引缺少 plugins")?;
        let mut enabled = serde_json::Map::new();
        for text in settings {
            let parsed = crate::native::format::parse(crate::native::format::FileKind::Json, text)?;
            if let Some(value) = parsed.get("enabledPlugins") {
                enabled.extend(value.as_object().ok_or("Claude Code enabledPlugins 不是对象")?.clone());
            }
        }
        let mut rows = vec![];
        for (id, records) in records {
            for record in records.as_array().ok_or("Claude Code 插件安装记录不是数组")? {
                let mut row = record.as_object().cloned().ok_or("Claude Code 插件安装记录无效")?;
                row.insert("id".into(), serde_json::json!(id));
                let state = enabled.get(id).cloned().unwrap_or(Value::Bool(true));
                if !state.is_boolean() { return Err("Claude Code 插件启停值不是布尔值".into()); }
                row.insert("enabled".into(), state);
                let row = Value::Object(row);
                if includes_row_for(&row, target, os) {
                    rows.push(row);
                }
            }
        }
        super::super::plugins::parse_native_list_rows(self, rows.iter())
    }
    fn capability(&self) -> PluginCapability {
        let (version, sources, actions, project, detail) = (
            "2.1.287",
            "已配置市场中的 plugin@marketplace 或 package@npm",
            vec!["install", "update", "enable", "disable", "uninstall"],
            true,
            "原生命令管理插件；命令型市场需要额外原生确认，Cliora 不自动同意。重启会话后加载。",
        );
        PluginCapability {
            version,
            sources,
            actions,
            project,
            detail,
        }
    }
    fn command_args(
        &self,
        action: &str,
        source: &str,
        project: bool,
    ) -> Result<Vec<String>, String> {
        let mut args = vec![
            "plugin",
            action,
            source,
            "--scope",
            if project { "project" } else { "user" },
        ];
        if action != "uninstall" {
            args.push("--json");
        }
        Ok(args.into_iter().map(str::to_owned).collect())
    }
    fn includes_row(&self, row: &Value, target: &PluginTarget) -> bool {
        includes_row_for(row, target, RemoteOs::current())
    }
}

fn includes_row_for(row: &Value, target: &PluginTarget, os: RemoteOs) -> bool {
    let scope = row
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if target.scope == Scope::Global {
            scope == "user" || scope == "managed"
        } else {
            (scope == "project" || scope == "local")
                && row
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .zip(target.project_path.as_deref())
                    .is_some_and(|(actual, expected)| {
                        let normalize = |p: &str| {
                            let p = p.replace('\\', "/").trim_end_matches('/').to_owned();
                            if os == RemoteOs::Windows {
                                p.to_lowercase()
                            } else {
                                p
                            }
                        };
                        normalize(actual) == normalize(expected)
                    })
        }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_registry_keeps_scope_and_policy_for_native_lifecycle() {
        let documents = [
            r#"{"version":2,"plugins":{"review@market":[{"scope":"user","installPath":"/home/test/plugins/review"}],"org@market":[{"scope":"managed"}],"project@market":[{"scope":"project","projectPath":"/repo"}]}}"#.into(),
            r#"{"enabledPlugins":{"review@market":false}}"#.into(),
        ];
        let mut target = PluginTarget {
            tool_id: Claude.id().into(), scope: Scope::Global, project_path: None, context_id: None,
        };
        let global = Claude.parse_remote_inventory(&target, RemoteOs::Linux, &documents, &[]).unwrap();
        assert_eq!(global.len(), 2);
        let user = global.iter().find(|entry| entry.id == "review@market").unwrap();
        assert_eq!(user.enabled, Some(false));
        assert!(!user.read_only);
        assert!(global.iter().find(|entry| entry.id == "org@market").unwrap().read_only);
        target.scope = Scope::Project;
        target.project_path = Some("/repo".into());
        let project = Claude.parse_remote_inventory(&target, RemoteOs::Linux, &documents, &[]).unwrap();
        assert_eq!(project.len(), 1);
        assert_eq!(project[0].id, "project@market");
        assert_eq!(Claude.command_args("uninstall", &project[0].id, true).unwrap(),
            ["plugin", "uninstall", "project@market", "--scope", "project"]);
    }
}
