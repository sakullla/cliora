use super::*;
use crate::adapters::{
    agents::{AgentAdapter, AgentCapability},
    plugins::{self, PluginAdapter, PluginCapability},
};
use crate::resources::plugins::{PluginEntry, PluginTarget};

impl AgentAdapter for Copilot {
    fn capability(&self) -> AgentCapability {
        AgentCapability {
            version: "1.0.129",
            supported: true,
            format: "markdown",
            detail: "个人和项目的 Copilot 自定义代理，使用 Markdown 与 YAML frontmatter",
            template: "---\nname: reviewer\ndescription: Review code\n---\nReview code and report findings.\n",
        }
    }
    fn required_name(&self) -> bool {
        false
    }
    fn root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Result<PathBuf, String> {
        scoped(scope, home, project).ok_or("请选择项目".into())
    }
    fn writable_definition(&self, root: &Path, name: &str) -> Result<PathBuf, String> {
        Ok(root.join("agents").join(format!("{name}.agent.md")))
    }
    fn definition_fallback(&self, path: &Path) -> Option<String> {
        path.file_stem()?
            .to_str()?
            .strip_suffix(".agent")
            .map(str::to_owned)
    }
}

impl PluginAdapter for Copilot {
    fn capability(&self) -> PluginCapability {
        PluginCapability {
            version: "1.0.129",
            sources: "name@marketplace 或 GitHub 仓库",
            actions: vec![
                "list",
                "install",
                "enable",
                "disable",
                "update",
                "uninstall",
            ],
            project: false,
            detail: "通过 copilot plugin 管理个人插件，内置插件只读",
        }
    }
    fn command_args(
        &self,
        action: &str,
        source: &str,
        project: bool,
    ) -> Result<Vec<String>, String> {
        if project
            || !matches!(
                action,
                "install" | "enable" | "disable" | "update" | "uninstall"
            )
            || source.is_empty()
            || source.starts_with('-')
            || source.chars().any(char::is_control)
        {
            return Err("Copilot 不支持此插件操作或来源".into());
        }
        Ok(vec!["plugin".into(), action.into(), source.into()])
    }
    fn parse_list(&self, value: &Value, _: &PluginTarget) -> Result<Vec<PluginEntry>, String> {
        let rows = value.as_array().ok_or("无法识别 Copilot 插件列表")?;
        let mut entries = plugins::parse_native_list_rows(self, rows.iter())?;
        for entry in &mut entries {
            if entry.source == "builtin" {
                entry.read_only = true;
                entry.policy = "内置插件".into();
            }
            entry.source = entry.id.clone();
        }
        Ok(entries)
    }
}
