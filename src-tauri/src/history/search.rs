//! Excerpts for the visible results of a local history search. The ordinary session list
//! only reads metadata. This separate read never scans a log, parses usage, or opens a CLI.
use std::borrow::Cow;
use std::collections::HashSet;

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use super::{Database, HistoryMessageKind};

const MAX_RESULTS: usize = 48;
const BEFORE: usize = 10;
const AFTER: usize = 48;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySearchPreview {
    pub session_id: String,
    pub message_id: String,
    pub before: String,
    pub hit: String,
    pub after: String,
}

// Message text is usually borrowed straight from the SQLite row. Escaped strings need decoding.
#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow)]
    text: Cow<'a, str>,
    #[serde(borrow)]
    role: Cow<'a, str>,
    #[serde(default)]
    kind: HistoryMessageKind,
}

fn preview(id: &str, json: &[u8], needle: &str) -> Option<HistorySearchPreview> {
    let messages: Vec<Message<'_>> = serde_json::from_slice(json).ok()?;
    messages.into_iter().find_map(|message| {
        // Only the visible exchange may appear beside the title. In particular, never unfold
        // injected instructions, environment snapshots or tool output into a list preview.
        if message.kind != HistoryMessageKind::Conversation
            || !matches!(message.role.as_ref(), "assistant" | "user")
        {
            return None;
        }
        // SQLite's LIKE folds ASCII. Folding it here preserves UTF-8 byte offsets.
        let text = message.text.as_ref();
        let at = if needle.bytes().any(|byte| byte.is_ascii_alphabetic()) {
            text.to_ascii_lowercase().find(needle)?
        } else {
            text.find(needle)?
        };
        let end = at + needle.len();
        let start = text[..at]
            .char_indices()
            .rev()
            .nth(BEFORE - 1)
            .map_or(0, |(offset, _)| offset);
        let stop = text[end..]
            .char_indices()
            .nth(AFTER)
            .map_or(text.len(), |(offset, _)| end + offset);
        Some(HistorySearchPreview {
            session_id: id.to_owned(),
            message_id: message.id.into_owned(),
            before: format!("{}{}", if start > 0 { "…" } else { "" }, &text[start..at]),
            hit: text[at..end].to_owned(),
            after: format!(
                "{}{}",
                &text[end..stop],
                if stop < text.len() { "…" } else { "" }
            ),
        })
    })
}

pub fn search_previews(
    db: &Database,
    ids: &[String],
    query: &str,
) -> Result<Vec<HistorySearchPreview>, String> {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() || needle.chars().count() > 160 || ids.is_empty() {
        return Ok(Vec::new());
    }
    db.with_read_connection(|connection| {
        let mut read = connection
            .prepare_cached("SELECT messages_json FROM history_sessions WHERE id = ?1")
            .map_err(|error| error.to_string())?;
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        for id in ids.iter().take(MAX_RESULTS) {
            if !seen.insert(id) {
                continue;
            }
            let result = read
                .query_row([id], |row| {
                    let body = row.get_ref(0)?;
                    Ok(body
                        .as_bytes()
                        .ok()
                        .and_then(|json| preview(id, json, &needle)))
                })
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some(Some(hit)) = result {
                results.push(hit);
            }
        }
        Ok(results)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpts_decode_the_text_and_leave_context_and_tool_output_folded() {
        let messages = serde_json::json!([
            {"id":"a", "role":"user", "kind":"environment_context", "text":"hidden: deploy"},
            {"id":"b", "role":"tool", "text":"internal deploy"},
            {"id":"c", "role":"assistant", "text":"意外🚀这是很长的一段文字\n在这里 DePloY 已完成 🏁"},
        ]);
        let data = serde_json::to_vec(&messages).unwrap();
        let result = preview("s", &data, "deploy").unwrap();
        assert_eq!(result.session_id, "s");
        assert_eq!(result.message_id, "c");
        assert_eq!(result.hit, "DePloY");
        assert!(result.before.starts_with('…'));
        assert_eq!(result.before.chars().count(), BEFORE + 1);
        assert_eq!(result.after, " 已完成 🏁");
        assert!(preview("s", &data, "hidden").is_none());
        assert!(preview("s", &data, "internal").is_none());
        assert!(preview("s", b"damaged", "damaged").is_none());
    }

    #[test]
    fn literal_matches_keep_both_ends_on_character_boundaries() {
        let text = format!("{}{}{}", "🟢".repeat(20), "导出%_\\文件", "中".repeat(120));
        let data =
            serde_json::to_vec(&serde_json::json!([{"id":"0","role":"user","text":text}])).unwrap();
        let hit = preview("s", &data, "导出%_\\文件").unwrap();
        assert_eq!(hit.before, format!("…{}", "🟢".repeat(BEFORE)));
        assert_eq!(hit.hit, "导出%_\\文件");
        assert_eq!(hit.after, format!("{}…", "中".repeat(AFTER)));
    }
}
