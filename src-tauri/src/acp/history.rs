//! The agent's own session history: `session/list` and `session/delete`,
//! asked over an open conversation's connection.
//!
//! Each call is made only when the agent declared the matching session
//! capability; otherwise it is refused with the reason. Continuing a listed
//! session is a new launch (`resumeNativeId`), not something done here, so the
//! open conversation is never replaced underneath its view.

use serde::Serialize;
use serde_json::Value;

use super::timeline::{cap, AcpTimelineItem};
use super::{guard, protocol, Session, WireVersion};

/// The most sessions one page keeps.
const MAX_SESSIONS: usize = 200;
/// Maximum timeline items retained when lazily loading a subagent session.
pub(crate) const MAX_SUBAGENT_HISTORY_ITEMS: usize = 200;
/// Maximum retained characters when lazily loading a subagent session.
pub(crate) const MAX_SUBAGENT_HISTORY_CHARS: usize = 256_000;
/// Default page size returned to the view on each lazy history request.
pub(crate) const DEFAULT_SUBAGENT_HISTORY_PAGE: usize = 50;
/// Maximum distinct child sessions cached in memory per parent session.
pub(crate) const MAX_CACHED_SUBAGENTS: usize = 16;

/// Bounded read-only history loaded on demand for a reference-backed subagent.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSubagentHistory {
    pub session_id: String,
    pub items: Vec<AcpTimelineItem>,
    pub truncated: bool,
    pub total_items: usize,
    pub next_offset: Option<usize>,
    pub error: Option<String>,
}

pub(crate) fn page_subagent_history(
    session_id: &str,
    all_items: &[AcpTimelineItem],
    truncated: bool,
    offset: Option<usize>,
    limit: Option<usize>,
    error: Option<String>,
) -> AcpSubagentHistory {
    let total_items = all_items.len();
    let start = offset.unwrap_or(0).min(total_items);
    let page_size = limit.unwrap_or(DEFAULT_SUBAGENT_HISTORY_PAGE).clamp(1, MAX_SUBAGENT_HISTORY_ITEMS);
    let end = start.saturating_add(page_size).min(total_items);
    let next_offset = (end < total_items).then_some(end);
    AcpSubagentHistory {
        session_id: session_id.to_owned(),
        items: all_items[start..end].to_vec(),
        truncated,
        total_items,
        next_offset,
        error,
    }
}

/// One session the agent knows about.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpNativeSession {
    /// The agent's own session id: what `resumeNativeId` continues.
    pub native_id: String,
    pub title: Option<String>,
    /// ISO 8601, as the agent reported it.
    pub updated_at: Option<String>,
    pub cwd: Option<String>,
    /// This is the conversation the list was asked from.
    pub current: bool,
}

/// One page of the agent's session history.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpNativeSessionPage {
    pub sessions: Vec<AcpNativeSession>,
    /// Pass back to fetch the next page; none at the end.
    pub next_cursor: Option<String>,
}

fn text(value: Option<&Value>, limit: usize) -> Option<String> {
    value.and_then(Value::as_str).map(|text| cap(text, limit).0)
}

/// Read a `session/list` answer, keeping only well-formed entries.
pub(crate) fn parse_page(result: &Value, current: Option<&str>) -> AcpNativeSessionPage {
    let sessions = result
        .get("sessions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let native_id = text(item.get("sessionId"), 500)?;
                    Some(AcpNativeSession {
                        current: current == Some(native_id.as_str()),
                        native_id,
                        title: text(item.get("title"), 300),
                        updated_at: text(item.get("updatedAt"), 100),
                        cwd: text(item.get("cwd"), 4_096),
                    })
                })
                .take(MAX_SESSIONS)
                .collect()
        })
        .unwrap_or_default();
    AcpNativeSessionPage {
        sessions,
        next_cursor: text(result.get("nextCursor"), 4_096).filter(|cursor| !cursor.is_empty()),
    }
}

impl Session {
    /// `session/list` for this session's directory, one page at a time.
    pub(super) fn native_sessions(&self, cursor: Option<&str>) -> Result<AcpNativeSessionPage, String> {
        if !guard(&self.agent).session_capabilities.list {
            return Err("该 agent 没有声明会话列表能力（sessionCapabilities.list），无法列出历史会话".into());
        }
        let cwd = crate::launch::terminal_path(&self.directory)?;
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::session_list(&cwd, cursor),
            WireVersion::V2 => protocol::v2::session_list(&cwd, cursor),
        };
        let result = self.request("session/list", params).map_err(|error| format!("无法列出历史会话：{error}"))?;
        let current = guard(&self.native_session_id).clone();
        Ok(parse_page(&result, current.as_deref()))
    }

    /// `session/delete` for one listed session. The conversation's own
    /// session is not deleted from under it. A "not found" answer means it is
    /// already gone, which is what the user asked for.
    pub(super) fn delete_native_session(&self, native_id: &str) -> Result<(), String> {
        if !guard(&self.agent).session_capabilities.delete {
            return Err("该 agent 没有声明删除会话能力（sessionCapabilities.delete），无法删除".into());
        }
        if native_id.trim().is_empty() {
            return Err("缺少要删除的会话编号".into());
        }
        if guard(&self.native_session_id).as_deref() == Some(native_id) {
            return Err("不能删除当前正在使用的会话".into());
        }
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::session_delete(native_id),
            WireVersion::V2 => protocol::v2::session_delete(native_id),
        };
        match self.request_raw("session/delete", params, self.timeout) {
            Ok(_) => Ok(()),
            Err(error) if error.code == Some(-32002) => Ok(()),
            Err(error) => Err(format!("删除历史会话失败：{}", error.message)),
        }
    }

    /// `session/fork`: branch an existing native session into a new native
    /// session id, strictly gated by `sessionCapabilities.fork`.
    pub(super) fn fork_native_session(
        &self,
        source_native_id: Option<&str>,
        message_id: Option<&str>,
    ) -> Result<String, String> {
        if !guard(&self.agent).session_capabilities.fork {
            return Err("该 agent 没有声明会话分叉能力（sessionCapabilities.fork），无法执行协议分叉".into());
        }
        let current_native = guard(&self.native_session_id).clone();
        let target_native = source_native_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| current_native.clone())
            .ok_or_else(|| "当前会话尚未分配协议会话编号，无法分叉".to_string())?;
        let cwd = crate::launch::terminal_path(&self.directory)?;
        let plan = self.environment_plan();
        if plan.failed() {
            let message = plan
                .blocking
                .iter()
                .map(protocol::EnvironmentIssue::text)
                .collect::<Vec<_>>()
                .join("；");
            return Err(format!("会话环境无法发送：{message}"));
        }
        let forking_current = current_native.as_deref() == Some(target_native.as_str());
        let cursor = if forking_current {
            match message_id.map(str::trim).filter(|id| !id.is_empty()) {
                Some(id) => guard(&self.timeline).message_cursor(id),
                None => guard(&self.last_cursor).clone(),
            }
        } else {
            None
        };
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::session_fork(&target_native, &cwd, &plan.wire, message_id, cursor.as_deref()),
            WireVersion::V2 => protocol::v2::session_fork(&target_native, &cwd, &plan.wire, message_id, cursor.as_deref()),
        };
        let result = self
            .request("session/fork", params)
            .map_err(|error| format!("分叉会话失败：{error}"))?;
        result
            .get("sessionId")
            .or_else(|| result.get("forkedSessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| "agent 未返回分叉后的会话编号".into())
    }
}
