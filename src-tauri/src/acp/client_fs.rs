//! The ACP file-system capability: `fs/read_text_file` and
//! `fs/write_text_file`, served through the shared `safe_fs` primitives.
//!
//! A path inside the session directory is served directly. A path outside goes
//! through the access rules (YOLO, a session grant, or an approval card).
//! Cliora's own data directories, devices and non-regular files are refused
//! whatever was granted. Every write is recorded in the timeline with its
//! diff; reads inside the directory stay quiet.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::access::AccessKind;
use super::timeline::{cap, AcpFileDiff, MAX_DIFF_CHARS};
use super::Session;
use crate::safe_fs::{self, Expect, Resolved};

/// The largest text a single write accepts.
pub const MAX_WRITE_BYTES: usize = 8 * 1024 * 1024;

fn param_path(params: &Value) -> Result<PathBuf, String> {
    params
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "缺少参数 path".to_string())
}

/// The requested path exactly as the agent sent it. A target path is the
/// target's own string: it is never parsed as a path on this machine.
fn param_path_text(params: &Value) -> Result<String, String> {
    params
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| "缺少参数 path".to_string())
}

/// The 1-based `line`/`limit` window of a whole text, as v1 defines it.
fn window(text: &str, params: &Value) -> String {
    let line = params.get("line").and_then(Value::as_u64);
    let limit = params.get("limit").and_then(Value::as_u64);
    if line.is_none() && limit.is_none() {
        return text.to_owned();
    }
    let start = line.unwrap_or(1).max(1) as usize - 1;
    text.lines()
        .skip(start)
        .take(limit.map_or(usize::MAX, |count| count as usize))
        .collect::<Vec<_>>()
        .join("\n")
}

impl Session {
    /// Classify a requested path and, when it is outside the session
    /// directory, obtain the user's (or YOLO's, or a grant's) consent. The path
    /// is resolved again after a wait: a target that moved while the card was
    /// open is refused instead of served. A target of the wrong kind (a device,
    /// a pipe, a directory) is refused before anyone is asked.
    pub(super) fn approve_path(
        &self,
        kind: AccessKind,
        expect: Expect,
        subagent: Option<&str>,
        requested: &Path,
        rpc_id: Option<&Value>,
    ) -> Result<(PathBuf, Option<String>), String> {
        self.approve(expect, requested, |path| self.authorize_outside(kind, subagent, path, None, rpc_id))
    }

    /// `approve_path` for the user's own action (a dropped image): YOLO or an
    /// existing grant still approves it, otherwise a card that belongs to no
    /// turn and offers only allow once or deny. `user_path` is the path as the
    /// user gave it.
    pub(super) fn approve_user_path(
        &self,
        kind: AccessKind,
        expect: Expect,
        requested: &Path,
        user_path: &str,
    ) -> Result<(PathBuf, Option<String>), String> {
        self.approve(expect, requested, |path| self.authorize_outside_for_user(kind, path, user_path))
    }

    /// Approve reading an absolute local file for a remote SSH or endpoint
    /// session that has no local session root: every target is treated as
    /// outside and goes through `authorize_outside_for_user` plus a post-wait
    /// canonical target re-check.
    pub(super) fn approve_local_user_path(
        &self,
        kind: AccessKind,
        expect: Expect,
        requested: &Path,
        user_path: &str,
    ) -> Result<(PathBuf, Option<String>), String> {
        let path = safe_fs::resolve_local_target(requested, expect)?;
        let record = self.authorize_outside_for_user(kind, &safe_fs::display(&path), user_path)?;
        let again = safe_fs::resolve_local_target(requested, expect)?;
        if again != path {
            return Err("审批期间路径指向发生变化，已拒绝".into());
        }
        Ok((path, Some(record)))
    }

    fn approve(
        &self,
        expect: Expect,
        requested: &Path,
        authorize: impl FnOnce(&str) -> Result<String, String>,
    ) -> Result<(PathBuf, Option<String>), String> {
        match safe_fs::resolve_target(&self.directory, requested, expect)? {
            Resolved::Inside(path) => Ok((path, None)),
            Resolved::Outside(path) => {
                let record = authorize(&safe_fs::display(&path))?;
                let again = safe_fs::resolve_target(&self.directory, requested, expect)?;
                if again.path() != path {
                    return Err("审批期间路径指向发生变化，已拒绝".into());
                }
                Ok((path, Some(record)))
            }
        }
    }

    /// fs/read_text_file: the text, optionally from a 1-based line and for a
    /// number of lines. On an SSH target the path is resolved and read *there*,
    /// through the target's own script; a local `safe_fs` call is never used to
    /// stand in for it.
    pub(super) fn read_text_file(&self, subagent: Option<&str>, params: &Value, rpc_id: Option<&Value>) -> Result<Value, String> {
        let line = params.get("line").and_then(Value::as_u64);
        let limit = params.get("limit").and_then(Value::as_u64);
        if let Some(channel) = self.channel() {
            let requested = param_path_text(params)?;
            let resolved = channel.resolve(&requested)?;
            if !resolved.inside {
                self.authorize_outside(AccessKind::Read, subagent, &resolved.path, None, rpc_id)?;
                let again = channel.resolve(&requested)?;
                if again.path != resolved.path {
                    return Err("审批期间路径指向发生变化，已拒绝".into());
                }
            }
            let (text, _truncated) = channel.read_text(&resolved.path)?;
            let _ = (line, limit);
            return Ok(json!({ "content": window(&text, params) }));
        }
        let requested = param_path(params)?;
        let (path, _) = self.approve_path(AccessKind::Read, Expect::File, subagent, &requested, rpc_id)?;
        let content = safe_fs::read_text(&path, line, limit, safe_fs::MAX_READ_BYTES)?;
        Ok(json!({ "content": content }))
    }

    /// fs/write_text_file: an atomic replacement, recorded with its diff. On an
    /// SSH target the replacement happens *there* and the old content is read
    /// from the target for the diff.
    pub(super) fn write_text_file(&self, subagent: Option<&str>, params: &Value, rpc_id: Option<&Value>) -> Result<Value, String> {
        let content = params.get("content").and_then(Value::as_str).ok_or("缺少参数 content")?;
        if content.len() > MAX_WRITE_BYTES {
            return Err(format!("写入内容超过 {} MiB 上限", MAX_WRITE_BYTES / (1024 * 1024)));
        }
        if let Some(channel) = self.channel() {
            let requested = param_path_text(params)?;
            let resolved = channel.resolve(&requested)?;
            let record = if resolved.inside {
                self.record_inside(AccessKind::Write, subagent, &resolved.path, None)
            } else {
                self.authorize_outside(AccessKind::Write, subagent, &resolved.path, None, rpc_id)?;
                let again = channel.resolve(&requested)?;
                if again.path != resolved.path {
                    return Err("审批期间路径指向发生变化，已拒绝".into());
                }
                resolved.path.clone()
            };
            let previous = channel.read_text(&resolved.path).ok().map(|(text, _)| text);
            channel.write_text(&resolved.path, content)?;
            let (old_text, old_cut) = match previous.as_deref() {
                Some(old) => {
                    let (text, cut) = cap(old, MAX_DIFF_CHARS);
                    (Some(text), cut)
                }
                None => (None, false),
            };
            let (new_text, new_cut) = cap(content, MAX_DIFF_CHARS);
            self.attach_diff(
                &record,
                AcpFileDiff {
                    path: resolved.path,
                    old_text,
                    new_text,
                    truncated: old_cut || new_cut,
                    previous_omitted: previous.is_none(),
                },
            );
            return Ok(json!({}));
        }
        let requested = param_path(params)?;
        let (path, record) = self.approve_path(AccessKind::Write, Expect::FileOrNew, subagent, &requested, rpc_id)?;
        let outcome = safe_fs::write_text_atomic(&path, content)?;
        let display = safe_fs::display(&path);
        let record = match record {
            Some(record) => record,
            None => self.record_inside(AccessKind::Write, subagent, &display, None),
        };
        let (old_text, old_cut) = match outcome.old.as_deref() {
            Some(old) => {
                let (text, cut) = cap(old, MAX_DIFF_CHARS);
                (Some(text), cut)
            }
            None => (None, false),
        };
        let (new_text, new_cut) = cap(content, MAX_DIFF_CHARS);
        self.attach_diff(
            &record,
            AcpFileDiff {
                path: display,
                old_text,
                new_text,
                truncated: old_cut || new_cut,
                previous_omitted: outcome.old_omitted,
            },
        );
        Ok(json!({}))
    }
}
