use super::*;
use crate::adapters::agents::{AgentAdapter, AgentCapability};

impl AgentAdapter for Goose {
    fn capability(&self) -> AgentCapability {
        AgentCapability {
            version: "1.64.0",
            supported: true,
            format: "markdown",
            detail: "通过 .agents/agents/*.md 管理用户或项目的委派代理，可在 Goose 中按名称引用。",
            template: "---\nname: reviewer\ndescription: Review code\n---\nCheck proposed changes for regressions.\n",
        }
    }
    fn root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Result<PathBuf, String> {
        match scope {
            Scope::Global => Ok(agents_home(home)),
            Scope::Project => Ok(project.ok_or("请选择项目")?.join(".agents")),
        }
    }
}

pub fn supported(entry: &Value) -> bool {
    matches!(entry["type"].as_str(), Some("stdio" | "streamable_http"))
}
pub fn view(entry: &Value) -> Value {
    let mut view = entry.clone();
    if let Some(map) = view.as_object_mut() {
        for (native, standard) in [("cmd", "command"), ("uri", "url"), ("envs", "env")] {
            if let Some(value) = map.remove(native) {
                map.insert(standard.into(), value);
            }
        }
    }
    view
}
pub fn document(
    definition: &McpDefinition,
    enabled: bool,
    existing: Option<&Value>,
) -> Result<Option<Value>, String> {
    let mut map = match definition.transport {
        McpTransport::Stdio => {
            // The shared retained-secret store returns canonical env keys.
            let mut base = existing.cloned().unwrap_or_else(|| json!({}));
            if let Some(env) = base.get("env").and_then(Value::as_object).cloned() {
                if base.get("envs").is_none() {
                    base["envs"] = json!({});
                }
                let native = base["envs"]
                    .as_object_mut()
                    .ok_or("Goose 扩展 envs 格式无效")?;
                for (key, value) in env {
                    native.entry(key).or_insert(value);
                }
            }
            let mut map = mcp::stdio_doc(definition, Some(&view(&base)));
            if let Some(env) = map.remove("env") {
                map.insert("envs".into(), env);
            }
            if let Some(cmd) = map.remove("command") {
                map.insert("cmd".into(), cmd);
            }
            map.insert("type".into(), json!("stdio"));
            map
        }
        McpTransport::Http => {
            let mut map = mcp::http_doc(definition, existing, "headers");
            map.remove("cmd");
            map.remove("envs");
            if let Some(url) = map.remove("url") {
                map.insert("uri".into(), url);
            }
            map.insert("type".into(), json!("streamable_http"));
            map
        }
        McpTransport::Sse => return Err("Goose 不支持 SSE 扩展，请使用 HTTP".into()),
    };
    map.insert("name".into(), json!(definition.name));
    map.insert("enabled".into(), json!(enabled));
    Ok(Some(Value::Object(map)))
}
