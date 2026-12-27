use super::config_dir;
use super::KimiCode;
use crate::adapters::agents::{AgentAdapter, AgentCapability};
use crate::native::adapter::Scope;
use crate::resources::agents::{self, AgentEntry};
use crate::resources::plugins::PluginTarget;
use agents::scan_directory;
use std::path::{Path, PathBuf};

impl AgentAdapter for KimiCode {
    fn capability(&self) -> AgentCapability {
        let (version, supported, format, detail, template) = (
            "0.31.1",
            true,
            "markdown",
            "Kimi Code 原生 agents/**/*.md（YAML frontmatter：name/description/whenToUse/tools 等，宽松透传）；会话以 --agent 选择，重启会话加载。",
            "---\nname: reviewer\ndescription: Review code\ntools: Read, Grep, Glob\n---\nReview code and report findings.\n",
        );
        AgentCapability {
            version,
            supported,
            format,
            detail,
            template,
        }
    }
    fn root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Result<PathBuf, String> {
        match scope {
            Scope::Project => Ok(project
                .ok_or("请选择项目")?
                .join(".kimi-code")),
            Scope::Global => Ok(config_dir(home)),
        }
    }
    fn additional_sources(
        &self,
        home: &Path,
        target: &PluginTarget,
        _root: &Path,
        entries: &mut Vec<AgentEntry>,
    ) -> Result<(), String> {
        // Kimi Code also discovers the shared `.agents/agents` compatibility
        // root; definitions there stay read-only for this tool.
        let compatible = if target.scope == Scope::Project {
            crate::resources::plugins::project(target)?
                .unwrap()
                .join(".agents/agents")
        } else {
            home.join(".agents/agents")
        };
        scan_directory(
            &target.tool_id,
            &compatible,
            "md",
            true,
            "兼容来源 .agents/agents（在对应目录管理）",
            entries,
        )?;
        Ok(())
    }
}

