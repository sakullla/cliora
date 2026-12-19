use super::*;
use crate::history::{
    discover_jsonl_controlled_in, read_jsonl_controlled, timestamp, valid_native_id, UsageEvent,
};

pub fn sources(home: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    let base = root(home).join("session-state");
    discover_jsonl_controlled_in(
        &base,
        |path| path.file_name().is_some_and(|name| name == "events.jsonl"),
        cancelled,
        |dir| {
            dir.parent() == Some(&base)
                && dir
                    .file_name()
                    .and_then(|v| v.to_str())
                    .is_some_and(valid_native_id)
        },
    )
}
pub fn parse(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut parsed = ParsedSession::new();
    let mut invalid = false;
    let partial = read_jsonl_controlled(source, cancelled, |line, event| {
        let data = &event["data"];
        let time = timestamp(&event["timestamp"]);
        let id = event["id"]
            .as_str()
            .filter(|v| valid_native_id(v))
            .map(str::to_owned)
            .unwrap_or_else(|| line.to_string());
        match event["type"].as_str() {
            Some("session.start") => {
                let session = data["sessionId"].as_str().filter(|v| valid_native_id(v));
                if parsed.native_id.is_some() || session.is_none() {
                    invalid = true;
                    return;
                }
                parsed.native_id = session.map(str::to_owned);
                parsed.cwd = data["context"]["cwd"].as_str().map(str::to_owned);
                parsed.started_at = time.or_else(|| timestamp(&data["startTime"]));
                parsed.model = data["selectedModel"].as_str().map(str::to_owned);
            }
            Some("session.model_change") => {
                if let Some(model) = data["newModel"].as_str() {
                    parsed.model = Some(model.into());
                }
            }
            Some("user.message" | "assistant.message") => {
                let role = if event["type"] == "user.message" {
                    "user"
                } else {
                    "assistant"
                };
                if let Some(text) = data["content"].as_str().filter(|s| !s.trim().is_empty()) {
                    parsed.add_message(id, role, text.into(), time);
                }
            }
            Some("assistant.usage") => {
                let Some(sid) = &parsed.native_id else { return };
                let input = data["inputTokens"].as_u64();
                let output = data["outputTokens"].as_u64();
                if input.is_none() && output.is_none() {
                    return;
                }
                parsed.usage.push(UsageEvent {
                    id: format!("{sid}:{id}"),
                    model: data["model"]
                        .as_str()
                        .map(str::to_owned)
                        .or_else(|| parsed.model.clone()),
                    timestamp: time,
                    input,
                    output,
                    cache_read: data["cacheReadTokens"].as_u64(),
                    cache_write: data["cacheWriteTokens"].as_u64(),
                    input_includes_cache: false,
                    native_cost_usd: None,
                    native_usage: None,
                    request_count: Some(1),
                    attributions: vec![],
                });
            }
            _ => {}
        }
    })?;
    if parsed.native_id.is_none() || invalid {
        return Err("Copilot 会话标识缺失或无效".into());
    }
    parsed.partial |= partial;
    parsed.finish(source)
}
