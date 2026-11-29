//! Client services per target (ADR-7): what this host can honestly do for the
//! agent *on the machine the conversation runs on*.
//!
//! A v1 agent asks the client for two things: file access (`fs/*`) and
//! terminals (`terminal/*`). Only a target this host can reach with a verified
//! channel publishes them:
//!
//! - **local**: the session's own directory through the shared `safe_fs` rules
//!   and the terminal module — the behaviour that already existed;
//! - **ssh**: a POSIX target over the strict SSH channel. When that channel
//!   answered for this attempt, the target's own fixed scripts serve the reads,
//!   writes and commands, so v1 is offered them and `for_ssh` publishes them —
//!   the answer a published request receives is the target's. A target that did
//!   not verify publishes nothing and states the reason; a local `safe_fs`
//!   check would validate the wrong machine's paths, and a local terminal would
//!   run on the wrong side, so neither is ever used as a stand-in;
//! - **endpoint**: an HTTP or WebSocket URL. It reaches an agent, not a host:
//!   its address grants no local and no target file system, terminal or `@`
//!   listing.
//!
//! The same boundary decides the `@` file list: it is offered only where the
//! target-side read channel exists, and otherwise answers with the fact.
//!
//! `refuse` asks what was published, never which kind of target it is: a
//! request is refused only when the capability in question was not offered.

use serde::Serialize;

/// The machine a conversation runs on, as this host can reach it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetKind {
    /// This machine, through the session directory.
    Local,
    /// A POSIX target over SSH (the agent runs there).
    Ssh,
    /// An HTTP or WebSocket endpoint that names no host this host may touch.
    Endpoint,
}

impl TargetKind {
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Ssh => "remote",
            Self::Endpoint => "endpoint",
        }
    }

    /// Stable identifiers the view translates; never a sentence in one
    /// language (the snapshot stays language-neutral).
    pub(crate) fn unavailable_reason(self) -> Option<&'static str> {
        match self {
            Self::Local => None,
            Self::Ssh => Some(REASON_SSH_UNVERIFIED),
            Self::Endpoint => Some(REASON_ENDPOINT),
        }
    }
}

/// The SSH channel did not verify for this attempt, so no per-request file and
/// terminal service on the target was published.
pub(crate) const REASON_SSH_UNVERIFIED: &str = "sshTargetChannelUnverified";
/// An endpoint names an agent, not a host this client may read or run on.
pub(crate) const REASON_ENDPOINT: &str = "endpointTransportNoTargetAccess";

/// What this host publishes to the agent and offers in the composer, for one
/// target.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpClientServices {
    /// local, remote or endpoint.
    pub kind: &'static str,
    /// `fs/read_text_file` and `fs/write_text_file` (v1 only).
    pub fs: bool,
    /// `terminal/*` (v1 only).
    pub terminal: bool,
    /// The composer's `@` file list.
    pub files: bool,
    /// Why nothing above is published, when nothing is.
    pub reason: Option<&'static str>,
}

impl AcpClientServices {
    pub(crate) fn for_target(target: TargetKind) -> Self {
        let local = target == TargetKind::Local;
        Self {
            kind: target.key(),
            fs: local,
            terminal: local,
            files: local,
            reason: target.unavailable_reason(),
        }
    }

    /// An SSH target whose channel answered for this attempt: the file and
    /// terminal services run *there*, through the target's own scripts, so v1
    /// may be offered them.
    pub(crate) fn for_ssh() -> Self {
        Self { kind: "remote", fs: true, terminal: true, files: true, reason: None }
    }

    /// The refusal a file or terminal request is answered with, naming the
    /// reason instead of pretending the request was never asked. A published
    /// capability is never refused: on a verified SSH channel the request is
    /// served by the target, so only an unpublished one receives the reason.
    pub(crate) fn refuse(&self) -> Option<String> {
        if self.fs || self.terminal {
            return None;
        }
        match self.kind {
            "local" => None,
            "remote" => Some("远程 ACP 会话不提供本机文件和终端能力；该 SSH 目标尚无经目标侧验证的文件与执行通道".into()),
            _ => Some("HTTP/WebSocket 端点不提供本机或目标的文件、终端与 @ 列表".into()),
        }
    }

    /// The `@` list refusal, or `None` when the target-side read channel
    /// exists.
    pub(crate) fn files_refusal(&self) -> Option<String> {
        if self.files {
            return None;
        }
        match self.kind {
            "remote" => Some("远程 ACP 会话不索引本机文件；该 SSH 目标尚无经目标侧验证的读取通道".into()),
            _ => Some("HTTP/WebSocket 端点没有目标侧读取通道，无法列出文件".into()),
        }
    }
}
