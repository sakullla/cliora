//! agy independent Agent definitions (1.5.9 remote evidence run).
//!
//! Verified on the authorized remote 1.5.9 machine
//! (`docs/verification/remote-workflow/agy-1.5.9/evidence/agents.json`,
//! sanitized samples `tests/fixtures/native/antigravity-cli-1.5.9/agents/
//! {global-main,workspace-main,workspace-subagent}/agent.md`): one directory
//! per agent holding `agent.md` — workspace `<project>/.agents/agents/{name}/
//! agent.md` (the project must be a committed git repo; roster discovery
//! needs no trust grant or sign-in) and global
//! `~/.gemini/config/agents/{name}/agent.md`. Frontmatter: `name` and
//! `description` are required; `mainAgent` (true or omitted = main),
//! `subagent`, `hidden`, `model` and `tools` (native tool names) plus
//! `agents`/`skills`/`plugins`/`rules`/`hooks` path lists are supported by
//! the native contract. The `--agent` launch roster holds main agents only —
//! `subagent: true` (+ `mainAgent: false`) entries are in-session
//! invocations and never appear in the roster; an unknown headless agent
//! exits 1 while enumerating the available roster.
//!
//! Plugin agents (`plugins/<name>/agents/<agent>.md`) join the same roster
//! when `mainAgent`; they are owned by the shared plugin scan
//! (`resources/agents.rs`, owner `插件：{id}`, read-only) and are NOT
//! re-implemented here. Validation covers only the verified frontmatter
//! contract above; other fields the CLI may add are preserved verbatim by
//! the shared save path (markdown content is never rewritten field-wise).

use super::Antigravity;
use crate::adapters::agents::AgentAdapter;
use crate::adapters::agents::AgentCapability;
use crate::native::adapter::Scope;
use crate::resources::agents::AgentEntry;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Verified reference line for this contract (the remote evidence install).
pub(crate) const EVIDENCE_VERSION: &str = "1.5.9";

/// Frontmatter object of a markdown definition, when it parses.
fn frontmatter(text: &str) -> Option<Value> {
    let normalized = text.replace("\r\n", "\n");
    let tail = normalized.strip_prefix("---\n")?;
    let (yaml, _) = tail.split_once("\n---\n")?;
    serde_yaml::from_str::<Value>(yaml).ok()
}

fn boolean_flag(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

/// Roster rule from the 1.5.9 evidence: `mainAgent: true` or omitted is a
/// main (launch-selectable) agent; `subagent: true` and `mainAgent: false`
/// entries never appear in the `--agent` roster. Unverified combinations
/// stay conservative (not launch-selectable) instead of guessed.
fn is_main_agent(value: &Value) -> bool {
    boolean_flag(value, "mainAgent") != Some(false) && boolean_flag(value, "subagent") != Some(true)
}

impl AgentAdapter for Antigravity {
    fn capability(&self) -> AgentCapability {
        AgentCapability {
            version: EVIDENCE_VERSION,
            supported: true,
            format: "markdown",
            detail: "独立 Agent 为每目录一个 agent.md：工作区 <project>/.agents/agents/{name}/ 与全局 ~/.gemini/config/agents/{name}/。frontmatter 的 name 必须与目录一致，description 必填；mainAgent（true 或省缺）为主 Agent，可经 --agent 启动选择，subagent:true 仅会话内调用。工具授权为原生工具名数组，保存完整保留未知字段。插件 Agent 随插件管理（只读）。",
            template: "---\nname: reviewer\ndescription: Review code and report findings\nmainAgent: true\ntools:\n  - read_file\n  - edit_file\n---\n# Reviewer\n\nReview the change and report findings.\n",
        }
    }
    fn root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Result<PathBuf, String> {
        Ok(match scope {
            // The verified global definition root is the config tree itself;
            // the shared scan appends the `agents` definition directory.
            Scope::Global => super::gemini_root(home).join("config"),
            Scope::Project => project.ok_or("请选择项目")?.join(".agents"),
        })
    }
    fn definition_dirs(&self) -> &'static [&'static str] {
        &["agents"]
    }
    fn directory_name_matches_definition(&self) -> bool {
        true
    }
    fn writable_definition(&self, root: &Path, name: &str) -> Result<PathBuf, String> {
        Ok(root.join("agents").join(name).join("agent.md"))
    }
    fn definition_fallback(&self, path: &Path) -> Option<String> {
        // The file is always `agent.md`; the agent name is the parent directory.
        if path.file_name().is_some_and(|name| name == "agent.md") {
            path.parent()
                .and_then(|parent| parent.file_name())
                .and_then(|name| name.to_str())
                .map(str::to_owned)
        } else {
            None
        }
    }
    fn validate_fields(&self, value: &Value) -> Result<(), String> {
        // Only the verified frontmatter contract is checked; fields the CLI
        // knows beyond it stay valid input and are preserved on save.
        for key in ["mainAgent", "subagent", "hidden"] {
            if value.get(key).is_some_and(|v| !v.is_boolean()) {
                return Err(format!("{key} 必须是布尔值"));
            }
        }
        if let Some(tools) = value.get("tools") {
            if !tools
                .as_array()
                .is_some_and(|items| items.iter().all(Value::is_string))
            {
                return Err("tools 必须是原生工具名数组".into());
            }
        }
        for key in ["agents", "skills", "plugins", "rules", "hooks"] {
            if let Some(list) = value.get(key) {
                if !list
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string))
                {
                    return Err(format!("{key} 必须是路径数组"));
                }
            }
        }
        Ok(())
    }
    fn annotate_entry(&self, entry: &mut AgentEntry) {
        if entry.format != "markdown" {
            return;
        }
        let Some(value) = frontmatter(&entry.content) else {
            return;
        };
        // A broken flag already failed validation; do not type a definition
        // whose frontmatter the contract cannot read.
        for key in ["mainAgent", "subagent"] {
            if value.get(key).is_some_and(|v| !v.is_boolean()) {
                return;
            }
        }
        let main = is_main_agent(&value);
        entry.launchable = Some(main);
        entry.detail.push_str(if main {
            " · 主 Agent（--agent 启动名单可选）"
        } else {
            " · 子代理（不在 --agent 启动名单，仅会话内调用）"
        });
    }
}

