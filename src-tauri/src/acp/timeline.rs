//! The ordered conversation timeline.
//!
//! Every visible thing a conversation produces — a message, a tool call, a host
//! notice, the end of a turn, a subagent, a plan, a context compaction — is one
//! item with a stable id. An item's place is fixed when it first appears; later
//! chunks and tool updates merge into it in place instead of appending a second
//! copy, so a reply, a tool, another reply and the tool's update read in the
//! order they arrived.
//!
//! # Entity identity
//!
//! One rule names every item: **session + entity type + id**. The session is the
//! conversation itself or a child session it registered; the type is the kind of
//! thing the id belongs to. So:
//!
//! - A user message, an agent reply, a thought and a session-to-session message
//!   are four different entities even when the agent reuses one `messageId` for
//!   them: the first one that claims an id keeps it, and a later one of another
//!   role is addressed as `<id>#<role>`.
//! - A `toolCallId` is unique within its own session only: the same id in a
//!   parent and in a child are two calls.
//! - Plans and compactions are keyed by their own `planId`/`compactionId` within
//!   their session.
//!
//! Ids are derived, never stored separately, so a replay through the same merge
//! path lands on the same entity as the live stream did.
//!
//! The timeline is bounded: past its character budget the oldest items of
//! finished turns are dropped down to a low-water mark and one notice says so.
//! Trimming below the budget, not just under it, keeps the full-snapshot
//! republish that a trim causes rare: the next one waits until the timeline
//! has grown by a quarter of the budget again (or a turn has ended).

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{json, Value};

use super::capabilities::{AcpConfigOption, AcpPlanEntry, AcpUsage};

/// Total retained characters across the timeline.
pub const MAX_TIMELINE_CHARS: usize = 2_000_000;
/// Bound history made up of many small or empty protocol items as well as text.
const MAX_TIMELINE_ITEMS: usize = 12_000;
/// A trim drops history until the timeline holds at most this share of its
/// budget, in percent.
pub const TRIM_LOW_WATER_PERCENT: usize = 75;
/// Retained text per message. Longer output is truncated once and reported.
pub const MAX_MESSAGE_CHARS: usize = 200_000;
/// Retained characters for each side of a diff.
pub const MAX_DIFF_CHARS: usize = 256_000;
/// Retained characters of the tool input summary.
pub const MAX_RAW_INPUT_CHARS: usize = 4_000;
/// Retained characters of the readable tool result taken from `rawOutput`.
/// Results such as a page snapshot can run to megabytes and a turn may make
/// dozens of calls: every call's result is held in the session's history
/// budget and sent with each snapshot, so only the head a reader needs is kept.
pub const MAX_RAW_OUTPUT_CHARS: usize = 16_000;
/// Text read from a `rawOutput` before it is cut: bounds the work of joining
/// or pretty-printing a huge result whose tail would be dropped anyway.
const MAX_RAW_OUTPUT_SCAN: usize = MAX_RAW_OUTPUT_CHARS * 4;
/// Retained characters of a subagent summary.
const MAX_SUMMARY_CHARS: usize = 400;
/// Retained content entries and locations per tool call.
const MAX_TOOL_ENTRIES: usize = 64;
/// Background work items one report may list.
pub const MAX_BACKGROUND_ITEMS: usize = 64;
/// Distinct notice codes this session keeps as stable words.
pub const MAX_AGENT_NOTICE_CODES: usize = 32;

/// The id of the one notice that reports dropped history.
pub const TRIMMED_NOTICE_ID: &str = "notice-trimmed";

/// Trim retained text to a budget, reporting whether it was cut.
pub fn cap(text: &str, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text.to_owned(), false);
    }
    match text.char_indices().nth(limit) {
        Some((index, _)) => (text[..index].to_owned(), true),
        None => (text.to_owned(), false),
    }
}

fn chars(text: &str) -> usize {
    text.chars().count()
}

/// One retained message. `role` is user, agent, thought or session (a message
/// another session sent, reported through a subagent's transcript).
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpMessage {
    pub id: String,
    pub role: &'static str,
    pub text: String,
    /// Output past the retained budget was dropped, not silently shortened.
    pub truncated: bool,
    pub turn_id: String,
    /// The child session this message belongs to; none for the conversation's own.
    pub subagent: Option<String>,
    /// What the user attached to a prompt, as labels only: the image data and
    /// the file contents never enter the timeline. Omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AcpAttachmentLabel>,
    /// The session that sent a session-to-session message, as the protocol
    /// named it. Never inferred from a shared message id.
    pub sender: Option<String>,
    /// The session it was addressed to.
    pub recipient: Option<String>,
    /// A root user message whose id the agent itself named (a message id it
    /// sent or confirmed), so the id may be handed back to it, e.g. as the
    /// `session/fork` point. A host-made id (`turn-N-user`, a replay order) is
    /// never one the agent knows. Omitted when false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub protocol_bound: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub steer_confirmed: bool,
    /// Upstream cursor anchor attached via `cursor_update`, sent back on
    /// `session/fork` when available for exact history branching.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

/// One attachment of a user prompt, as the timeline shows it.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAttachmentLabel {
    /// image, audio or file.
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// The file's path relative to the session directory (or as given), or
    /// the image's or audio's media type.
    pub name: String,
    /// How a file reached the agent: embedded (its text), link (a reference)
    /// or none for an image or a recording.
    pub delivery: Option<&'static str>,
}

/// A structured question the agent asked through `elicitation/create` (form
/// mode). The schema is kept as the agent sent it (bounded) so the view can
/// build the form; the answer itself is never retained.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpElicitation {
    pub id: String,
    /// form (the fields below hold a schema) or url (the agent asks the user to
    /// open an external page and reports completion later).
    pub mode: &'static str,
    pub message: String,
    /// The flat object schema of the requested fields; empty for a url request.
    pub requested_schema: Value,
    /// The tool call this question belongs to, when the agent named one.
    pub tool_call_id: Option<String>,
    /// url mode: the connection's id for this request, matched by
    /// `elicitation/complete`. Never shown as a credential channel.
    pub elicitation_id: Option<String>,
    /// url mode: the address without query or fragment, so a callback token in
    /// it never reaches the timeline, an export or a log.
    pub url: Option<String>,
    /// url mode: the host the page belongs to, shown before anything opens.
    pub site: Option<String>,
    /// Why an accepted page could not be opened (or the last completion
    /// diagnostic). Bounded; carries no URL.
    pub detail: Option<String>,
    /// pending, accepted (the page is open, waiting for the agent's
    /// `elicitation/complete`), completed, declined, cancelled, open_failed or
    /// withdrawn (a stop, the turn end or the session end took the request away).
    pub decision: &'static str,
    /// The id to answer with while pending; none once decided.
    pub request_id: Option<String>,
    pub turn_id: String,
    pub subagent: Option<String>,
}

/// One piece of tool output, as the protocol typed it.
///
/// A `diff` keeps the shape the view already renders (`path`, `oldText`,
/// `newText`) and adds what R13 needs to tell the cases apart: `change` says
/// whether the file was added, modified, deleted, renamed, copied, replaced as
/// a whole binary file, or only partly described by a patch; `oldPath` is the
/// source of a rename or copy; `isBinary` marks a file this host keeps no text
/// for. An added empty file is `change: "add"` with an empty `newText`, which a
/// deletion (`change: "delete"`, no `newText`) never looks like.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AcpToolContent {
    /// Text, including the text of an embedded resource.
    Text { text: String, truncated: bool },
    /// A file change, typed so the view can tell one case from another.
    Diff { path: String, old_text: Option<String>, new_text: String, truncated: bool, change: &'static str, old_path: Option<String>, is_binary: bool, partial: bool },
    /// A terminal the agent created; its output belongs to the terminal.
    Terminal { terminal_id: String },
    /// An image. The bytes live in the session's bounded media records, named by
    /// `media_id`; the timeline itself never carries them.
    Image { mime_type: String, media_id: Option<String> },
    /// Audio the agent returned. Played only when the view can, never from a
    /// restored transcript on its own.
    Audio { mime_type: String, media_id: Option<String> },
    /// A display-only reference to another session, such as a subagent.
    Session { session_id: String },
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolLocation {
    pub path: String,
    pub line: Option<u64>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    /// The protocol's option kind, kept as the agent sent it.
    pub kind: String,
}

/// An open authorization request, attached to the tool call it asks about. It
/// is valid only while the request, its session and the connection that asked
/// for it are alive, and it is answered at most once.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionRequest {
    pub user_question: bool,
    pub request_id: String,
    pub turn_id: String,
    pub options: Vec<AcpPermissionOption>,
    /// v2's own description of what the request is about, shown with the
    /// options. The title already belongs to the tool call it addresses.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// v2's `subject`: the object the request names, as the agent described it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// The "always allow" rule this request could be covered by from now on
    /// (ADR-9). Present only when its scope reads reliably and it has exactly
    /// one allow-once option.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_candidate: Option<super::permission_rules::AcpRuleCandidate>,
}

/// One tool call, merged by its call id within its session.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCall {
    pub id: String,
    pub call_id: String,
    pub title: String,
    /// read, edit, delete, move, search, execute, think, fetch, switch_mode or
    /// other. Named apart from the timeline's own `kind` tag.
    pub tool_kind: &'static str,
    /// pending, in_progress, completed, failed, paused or cancelled. A paused or
    /// cancelled call is settled: only its own status ends it, never the turn's.
    pub status: &'static str,
    pub content: Vec<AcpToolContent>,
    pub locations: Vec<AcpToolLocation>,
    /// A bounded JSON summary of the tool input.
    pub raw_input: Option<String>,
    /// The result the agent reported in `rawOutput`, as readable text. Some
    /// agents report a tool's result only there (an MCP call's result), with no
    /// `content` at all; without it the call would show nothing it returned.
    pub output: Option<AcpToolOutput>,
    /// The operations the object itself published (most recently reported
    /// list). `cancel` is what makes stopping this one call available; a later
    /// update that drops it takes the action away at once.
    pub capabilities: Vec<String>,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub permission: Option<AcpPermissionRequest>,
    /// Set when Cliora's tiered permission profile auto-approved this call
    /// without prompting (R14).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_allowed: Option<super::permission_profile::AcpProfileBasis>,
}

/// A tool result read from `rawOutput`. `error` marks a result the tool itself
/// reported as failed (an MCP `error`, or a result with `isError`).
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolOutput {
    pub text: String,
    pub error: bool,
    pub truncated: bool,
}

/// A notice in the conversation: something the user should know that is not
/// conversation. `source` keeps apart what the agent itself announced
/// (`agent`, through a protocol notice update) from what this host reports
/// (`host`), so a local error never reads as the agent's own words.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpNotice {
    pub id: String,
    /// info, warning or error.
    pub level: &'static str,
    /// A stable code the view can word itself; empty for a free-text notice.
    pub code: &'static str,
    pub text: String,
    pub turn_id: String,
    /// agent (announced by the agent) or host (reported here).
    pub source: &'static str,
    /// The child session that announced it, when one did.
    pub subagent: Option<String>,
    /// The stored rule a `rule_allowed` notice was allowed by.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<super::permission_rules::AcpRuleBasis>,
    /// The tiered permission profile basis on a `profile_allowed` or `yolo_allowed` notice (R14).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<super::permission_profile::AcpProfileBasis>,
}

/// The end of one turn and its reason, from the closed set the host reports.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpTurnEnd {
    pub id: String,
    pub turn_id: String,
    pub reason: &'static str,
}

/// A child session the agent announced. Its own messages, tools, plans, forms
/// and usage carry its session id in their `subagent` field.
///
/// The first announcement fixes the child's owner. A later update patches the
/// fields it names (an omitted field is unchanged, `null` clears it) and can
/// never move the child under another parent or make it its own parent.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSubagent {
    pub id: String,
    pub session_id: String,
    /// The session that owns this child: the conversation itself or another child.
    pub parent: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    /// running, requires_action, idle, unknown, or a value the agent defined.
    pub state: Option<String>,
    pub stop_reason: Option<String>,
    /// The tail of the child's latest reply.
    pub summary: String,
    /// The directory the child works in, as the agent reported it.
    pub cwd: Option<String>,
    /// Extra directories the agent reported for the child; `Some([])` is an
    /// explicit empty list, `None` was never reported.
    pub additional_directories: Option<Vec<String>>,
    /// Capability names the child published (`cancel` and the like).
    pub capabilities: Vec<String>,
    /// The child's own plan, as far as it reported one.
    pub plan: Vec<AcpPlanEntry>,
    /// The child's own configuration options, as far as it reported them.
    pub config: Vec<AcpConfigOption>,
    /// The child's own usage, as far as it reported one.
    pub usage: Option<AcpUsage>,
    pub turn_id: String,
    /// Role label reported by a reference-backed subagent tool (e.g. `Role`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Agent type / category (e.g. `TypeName` or `subagent_type`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    /// Model selected for this child agent, when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Workspace directory reported for this child agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// Child session/conversation identifier usable with lazy `session/load`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference_session_id: Option<String>,
    /// Lazy history load state: `idle`, `loading`, `loaded`, `error`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_state: Option<String>,
}

/// One plan of a conversation or a child session, keyed by its `planId` inside
/// that session. Its place is fixed the first time it appears; a later update
/// replaces its entries in place and a removal takes the entry away.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPlanItem {
    pub id: String,
    /// The protocol's plan id; empty for a v1 plan, which has none.
    pub plan_id: String,
    pub entries: Vec<AcpPlanEntry>,
    /// A Markdown rendering of the plan, when the agent sent one.
    pub markdown: Option<String>,
    pub turn_id: String,
    pub subagent: Option<String>,
}

/// One context compaction the agent reported. Progress and summary chunks merge
/// in place by `compactionId`, so a chunked summary keeps one timeline place.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpCompaction {
    pub id: String,
    pub compaction_id: String,
    /// running, completed, failed, cancelled or unknown.
    pub status: &'static str,
    /// The summary text as far as it has arrived.
    pub summary: String,
    pub truncated: bool,
    /// How many source tokens or messages the agent said it compacted, when it did.
    pub progress: Option<u64>,
    pub turn_id: String,
    pub subagent: Option<String>,
}

/// A file change the host made for the agent, kept for the record.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpFileDiff {
    pub path: String,
    /// The previous text; none for a new file or when it could not be kept.
    pub old_text: Option<String>,
    pub new_text: String,
    /// One side was cut to the retained budget.
    pub truncated: bool,
    /// The file existed but its previous content was too large or not text.
    pub previous_omitted: bool,
}

/// One file or command access the host served for the agent: an approval card
/// while it waits, then the record of how it was decided.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAccess {
    pub id: String,
    /// read, write or execute. Named apart from the timeline's own `kind` tag.
    pub access_kind: &'static str,
    /// The file, or the working directory of a command, as the user knows it.
    pub path: String,
    /// The command line of an execute access.
    pub detail: Option<String>,
    /// pending (a card waiting for the user), allowed_once, allowed_session,
    /// granted (an earlier "allow for this session"), yolo, inside (within the
    /// session directory), denied or withdrawn.
    pub decision: &'static str,
    /// The id to answer while the card is pending; none once decided.
    pub request_id: Option<String>,
    /// The change a write made.
    pub diff: Option<AcpFileDiff>,
    pub turn_id: String,
    pub subagent: Option<String>,
    /// Set only for a card the user's own action raised (an image dropped on
    /// the composer): the path as the user gave it. Such a card belongs to no
    /// turn, does not hold the session in waiting_permission, and is answered
    /// only once or denied — it never grants the agent anything.
    pub user_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AcpTimelineItem {
    Message(AcpMessage),
    Tool(AcpToolCall),
    Notice(AcpNotice),
    Turn(AcpTurnEnd),
    Subagent(AcpSubagent),
    Access(AcpAccess),
    Elicitation(AcpElicitation),
    Plan(AcpPlanItem),
    Compaction(AcpCompaction),
}

impl AcpTimelineItem {
    pub fn id(&self) -> &str {
        match self {
            Self::Message(item) => &item.id,
            Self::Tool(item) => &item.id,
            Self::Notice(item) => &item.id,
            Self::Turn(item) => &item.id,
            Self::Subagent(item) => &item.id,
            Self::Access(item) => &item.id,
            Self::Elicitation(item) => &item.id,
            Self::Plan(item) => &item.id,
            Self::Compaction(item) => &item.id,
        }
    }

    fn turn_id(&self) -> &str {
        match self {
            Self::Message(item) => &item.turn_id,
            Self::Tool(item) => &item.turn_id,
            Self::Notice(item) => &item.turn_id,
            Self::Turn(item) => &item.turn_id,
            Self::Subagent(item) => &item.turn_id,
            Self::Access(item) => &item.turn_id,
            Self::Elicitation(item) => &item.turn_id,
            Self::Plan(item) => &item.turn_id,
            Self::Compaction(item) => &item.turn_id,
        }
    }

    fn turn_id_mut(&mut self) -> &mut String {
        match self {
            Self::Message(item) => &mut item.turn_id,
            Self::Tool(item) => &mut item.turn_id,
            Self::Notice(item) => &mut item.turn_id,
            Self::Turn(item) => &mut item.turn_id,
            Self::Subagent(item) => &mut item.turn_id,
            Self::Access(item) => &mut item.turn_id,
            Self::Elicitation(item) => &mut item.turn_id,
            Self::Plan(item) => &mut item.turn_id,
            Self::Compaction(item) => &mut item.turn_id,
        }
    }

    /// Characters this item holds against the timeline budget.
    fn weight(&self) -> usize {
        match self {
            Self::Message(item) => {
                chars(&item.text)
                    + item.attachments.iter().map(|label| chars(&label.name)).sum::<usize>()
                    + item.cursor.as_deref().map(chars).unwrap_or(0)
            }
            Self::Elicitation(item) => {
                chars(&item.message)
                    + item.requested_schema.to_string().len()
                    + item.url.as_deref().map(chars).unwrap_or(0)
                    + item.site.as_deref().map(chars).unwrap_or(0)
                    + item.detail.as_deref().map(chars).unwrap_or(0)
            }
            Self::Tool(item) => {
                chars(&item.title)
                    + item.raw_input.as_deref().map(chars).unwrap_or(0)
                    + item.output.as_ref().map(|output| chars(&output.text)).unwrap_or(0)
                    + item
                        .content
                        .iter()
                        .map(|content| match content {
                            AcpToolContent::Text { text, .. } => chars(text),
                            AcpToolContent::Diff { path, old_text, new_text, old_path, .. } => {
                                chars(path)
                                    + old_text.as_deref().map(chars).unwrap_or(0)
                                    + chars(new_text)
                                    + old_path.as_deref().map(chars).unwrap_or(0)
                            }
                            AcpToolContent::Terminal { terminal_id } => chars(terminal_id),
                            AcpToolContent::Image { mime_type, .. } | AcpToolContent::Audio { mime_type, .. } => chars(mime_type),
                            AcpToolContent::Session { session_id } => chars(session_id),
                        })
                        .sum::<usize>()
                    + item.locations.iter().map(|location| chars(&location.path)).sum::<usize>()
            }
            Self::Notice(item) => chars(&item.text),
            Self::Turn(_) => 0,
            Self::Subagent(item) => {
                chars(&item.summary)
                    + item.title.as_deref().map(chars).unwrap_or(0)
                    + item.description.as_deref().map(chars).unwrap_or(0)
                    + item.cwd.as_deref().map(chars).unwrap_or(0)
                    + item.additional_directories.as_ref().map(|list| list.iter().map(|item| chars(item)).sum()).unwrap_or(0)
                    + item.capabilities.iter().map(|item| chars(item)).sum::<usize>()
                    + item.plan.iter().map(|entry| chars(&entry.content)).sum::<usize>()
                    + item.role.as_deref().map(chars).unwrap_or(0)
                    + item.agent_type.as_deref().map(chars).unwrap_or(0)
                    + item.model.as_deref().map(chars).unwrap_or(0)
                    + item.workspace.as_deref().map(chars).unwrap_or(0)
                    + item.reference_session_id.as_deref().map(chars).unwrap_or(0)
            }
            Self::Plan(item) => {
                item.entries.iter().map(|entry| chars(&entry.content)).sum::<usize>() + item.markdown.as_deref().map(chars).unwrap_or(0)
            }
            Self::Compaction(item) => chars(&item.summary),
            Self::Access(item) => {
                chars(&item.path)
                    + item.detail.as_deref().map(chars).unwrap_or(0)
                    + item
                        .diff
                        .as_ref()
                        .map(|diff| diff.old_text.as_deref().map(chars).unwrap_or(0) + chars(&diff.new_text))
                        .unwrap_or(0)
            }
        }
    }
}

/// What one appended chunk did, for the chunk event.
#[derive(Clone, Debug, PartialEq)]
pub struct ChunkOutcome {
    pub id: String,
    pub role: &'static str,
    /// The text actually appended; empty when the message was already full or deduplicated.
    pub text: String,
    pub truncated: bool,
    pub subagent: Option<String>,
    pub turn_id: String,
    /// True when a multi-chunk duplicate agent reply completed an exact match
    /// against an earlier agent reply in the same round and was removed.
    pub collapsed_duplicate: bool,
}

/// Whether trimmed agent text looks like a real prose or structured reply rather
/// than a short token or repeated-character filler (`"aaa..."`, `"----"`).
fn is_substantive_reply(trimmed: &str) -> bool {
    let count = trimmed.chars().take(24).count();
    if !(count == 24 || (count >= 12 && trimmed.contains('\n'))) {
        return false;
    }
    let mut seen = [0u32; 6];
    let mut unique = 0usize;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            continue;
        }
        let code = ch as u32;
        if !seen[..unique].contains(&code) {
            seen[unique] = code;
            unique += 1;
            if unique == seen.len() {
                return true;
            }
        }
    }
    false
}

/// Whether `id` was generated by `Timeline::auto_id` for `role` and `subagent`.
fn is_auto_message_id(id: &str, role: &str, subagent: Option<&str>) -> bool {
    let base = match subagent {
        Some(child) => id.strip_prefix(child).and_then(|rest| rest.strip_prefix("::")).unwrap_or(id),
        None => id,
    };
    base.starts_with(&format!("{role}-")) || base.starts_with(&format!("replay-{role}-"))
}

pub struct Timeline {
    items: Vec<AcpTimelineItem>,
    /// O(1) lookup from item id to index in `items`.
    id_index: HashMap<String, usize>,
    /// Agent message ids seen since the latest user message per subagent scope,
    /// used to short-circuit duplicate detection in O(1) during streaming.
    round_agents: HashMap<Option<String>, Vec<String>>,
    weight: usize,
    budget: usize,
    trimmed: usize,
    next_auto: u64,
}

impl Default for Timeline {
    fn default() -> Self {
        Self::new(MAX_TIMELINE_CHARS)
    }
}

/// The id a message chunk lands under. A child's ids live in the child's own
/// namespace: its "m1" is not the conversation's "m1".
fn scoped(subagent: Option<&str>, id: &str) -> String {
    match subagent {
        Some(child) => format!("{child}::{id}"),
        None => id.to_owned(),
    }
}

/// A message entity of another type that the same protocol id already claimed:
/// user, agent, thought and session messages never merge with each other even
/// when the agent reuses one `messageId` for them.
fn typed_message_id(base: &str, role: &str) -> String {
    format!("{base}#{role}")
}

pub fn tool_item_id(subagent: Option<&str>, call_id: &str) -> String {
    format!("tool:{}", scoped(subagent, call_id))
}

pub fn subagent_item_id(session_id: &str) -> String {
    format!("subagent:{session_id}")
}

/// A plan's timeline id: one item per plan id within its session. A v1 plan has
/// no id, so it uses the empty one.
pub fn plan_item_id(subagent: Option<&str>, plan_id: &str) -> String {
    format!("plan:{}", scoped(subagent, plan_id))
}

pub fn compaction_item_id(subagent: Option<&str>, compaction_id: &str) -> String {
    format!("compaction:{}", scoped(subagent, compaction_id))
}

fn tool_kind(kind: &str) -> &'static str {
    match kind {
        "read" => "read",
        "edit" => "edit",
        "delete" => "delete",
        "move" => "move",
        "search" => "search",
        "execute" => "execute",
        "think" => "think",
        "fetch" => "fetch",
        "switch_mode" => "switch_mode",
        _ => "other",
    }
}

/// A tool call's status. Every value the agent may send keeps its own meaning:
/// `paused` and `cancelled` are settled states of that call, not a running one.
pub fn tool_status(status: &str) -> &'static str {
    match status {
        "completed" => "completed",
        "failed" => "failed",
        "pending" => "pending",
        "paused" => "paused",
        "cancelled" | "canceled" => "cancelled",
        _ => "in_progress",
    }
}

/// A diff's kind, from what the update describes.
fn diff_change(item: &Value) -> &'static str {
    if let Some(change) = item.get("change").and_then(Value::as_str) {
        return match change {
            "add" | "new" => "add",
            "modify" | "edit" | "update" => "modify",
            "delete" | "remove" => "delete",
            "rename" | "move" => "rename",
            "copy" => "copy",
            "binary" => "binary",
            "patch" | "partial" => "patch",
            _ => "modify",
        };
    }
    let old_path = item.get("oldPath").and_then(Value::as_str).filter(|path| !path.is_empty());
    let path = item.get("path").and_then(Value::as_str).unwrap_or_default();
    if item.get("isBinary").and_then(Value::as_bool) == Some(true) {
        return "binary";
    }
    if old_path.is_some_and(|old| old != path) {
        // A rename or copy tells the two apart by which side keeps the text.
        return if item.get("copied").and_then(Value::as_bool) == Some(true) { "copy" } else { "rename" };
    }
    if item.get("newText").is_none() && !item.get("newText").is_some_and(Value::is_string) {
        return "delete";
    }
    if item.get("oldText").is_none() {
        return "add";
    }
    if item.get("patch").is_some() || item.get("hunks").is_some() {
        return "patch";
    }
    "modify"
}

/// The text a content block contributes to a message or a text entry.
pub fn block_text(block: &Value) -> Option<String> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") | None => block.get("text").and_then(Value::as_str).map(ToOwned::to_owned),
        Some("resource") => block
            .get("resource")
            .and_then(|resource| resource.get("text"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        Some("resource_link") => block
            .get("uri")
            .and_then(Value::as_str)
            .map(|uri| {
                let name = block.get("name").and_then(Value::as_str).unwrap_or(uri);
                format!("[{name}]({uri})")
            }),
        _ => None,
    }
}

/// When an edit touches a large file whose full before/after text exceeds
/// `MAX_DIFF_CHARS`, focus on the changed line window (plus 3 lines of context)
/// instead of blindly cutting both sides at the front of the file.
fn focus_large_diff(old: &str, new: &str) -> (String, String, bool, bool) {
    if old.len() <= MAX_DIFF_CHARS && new.len() <= MAX_DIFF_CHARS {
        return (old.to_owned(), new.to_owned(), false, false);
    }
    if old.chars().count() <= MAX_DIFF_CHARS && new.chars().count() <= MAX_DIFF_CHARS {
        return (old.to_owned(), new.to_owned(), false, false);
    }
    let old_lines: Vec<&str> = old.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = new.split_inclusive('\n').collect();
    let mut prefix = 0;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < old_lines.len() - prefix
        && suffix < new_lines.len() - prefix
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    if prefix == 0 && suffix == 0 {
        let (old_text, old_cut) = cap(old, MAX_DIFF_CHARS);
        let (new_text, new_cut) = cap(new, MAX_DIFF_CHARS);
        return (old_text, new_text, old_cut || new_cut, false);
    }
    const CONTEXT: usize = 3;
    let start = prefix.saturating_sub(CONTEXT);
    let old_end = (old_lines.len() - suffix + CONTEXT).min(old_lines.len());
    let new_end = (new_lines.len() - suffix + CONTEXT).min(new_lines.len());
    let old_focused: String = old_lines[start..old_end].concat();
    let new_focused: String = new_lines[start..new_end].concat();
    let (old_text, old_cut) = cap(&old_focused, MAX_DIFF_CHARS);
    let (new_text, new_cut) = cap(&new_focused, MAX_DIFF_CHARS);
    let trimmed = start > 0 || old_end < old_lines.len() || new_end < new_lines.len();
    (old_text, new_text, old_cut || new_cut, trimmed)
}

fn parse_diff(item: &Value) -> Option<AcpToolContent> {
    let path = item.get("path").and_then(Value::as_str)?;
    let raw_new = item.get("newText").and_then(Value::as_str).unwrap_or_default();
    let (old_text, new_text, truncated, focused_partial) = match item.get("oldText").and_then(Value::as_str) {
        Some(raw_old) => {
            let (old_text, new_text, cut, trimmed) = focus_large_diff(raw_old, raw_new);
            (Some(old_text), new_text, cut, trimmed)
        }
        None => {
            let (new_text, new_cut) = cap(raw_new, MAX_DIFF_CHARS);
            (None, new_text, new_cut, false)
        }
    };
    let change = diff_change(item);
    Some(AcpToolContent::Diff {
        path: cap(path, 4_096).0,
        old_text,
        new_text,
        truncated,
        change,
        old_path: item.get("oldPath").and_then(Value::as_str).filter(|old| !old.is_empty()).map(|old| cap(old, 4_096).0),
        is_binary: change == "binary",
        partial: focused_partial || change == "patch" || item.get("partial").and_then(Value::as_bool) == Some(true),
    })
}

/// One content entry, of any block type the protocol may put in a tool result.
/// `media` names a bounded media record for an image or audio block: the bytes
/// never enter the timeline.
fn parse_content_item(item: &Value, media: &mut dyn FnMut(&str, &str) -> Option<String>) -> Option<AcpToolContent> {
    match item.get("type").and_then(Value::as_str) {
        Some("content") => {
            let block = item.get("content")?;
            match block.get("type").and_then(Value::as_str) {
                Some("image") => {
                    let mime_type = cap(block.get("mimeType").and_then(Value::as_str).unwrap_or("image"), 100).0;
                    let media_id = media("image", &mime_type);
                    Some(AcpToolContent::Image { mime_type, media_id })
                }
                Some("audio") => {
                    let mime_type = cap(block.get("mimeType").and_then(Value::as_str).unwrap_or("audio"), 100).0;
                    let media_id = media("audio", &mime_type);
                    Some(AcpToolContent::Audio { mime_type, media_id })
                }
                _ => block_text(block).map(|text| {
                    let (text, truncated) = cap(&text, MAX_MESSAGE_CHARS);
                    AcpToolContent::Text { text, truncated }
                }),
            }
        }
        Some("diff") => parse_diff(item),
        Some("terminal") => item
            .get("terminalId")
            .and_then(Value::as_str)
            .map(|id| AcpToolContent::Terminal { terminal_id: cap(id, 200).0 }),
        Some("session") => item
            .get("sessionId")
            .and_then(Value::as_str)
            .map(|id| AcpToolContent::Session { session_id: cap(id, 200).0 }),
        _ => None,
    }
}

fn parse_content(items: &[Value]) -> Vec<AcpToolContent> {
    parse_content_with(items, &mut |_, _| None)
}

/// Parse a whole content array, asking `media` for the record id of each image
/// or audio block it holds: the bytes never enter the timeline, only the id of
/// the bounded record that keeps them.
fn parse_content_with(items: &[Value], media: &mut dyn FnMut(&str, &str) -> Option<String>) -> Vec<AcpToolContent> {
    let mut content = Vec::new();
    for item in items.iter().take(MAX_TOOL_ENTRIES) {
        if let Some(entry) = parse_content_item(item, media) {
            content.push(entry);
        }
    }
    content
}

fn parse_locations(items: &[Value]) -> Vec<AcpToolLocation> {
    items
        .iter()
        .take(MAX_TOOL_ENTRIES)
        .filter_map(|item| {
            Some(AcpToolLocation {
                path: cap(item.get("path").and_then(Value::as_str)?, 4_096).0,
                line: item.get("line").and_then(Value::as_u64),
            })
        })
        .collect()
}

fn raw_input(value: &Value) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let text = value.to_string();
    let (mut text, cut) = cap(&text, MAX_RAW_INPUT_CHARS);
    if cut {
        text.push('…');
    }
    Some(text)
}

/// One MCP content block as text: text as written, a resource by its text or
/// address, anything else (an image, audio) by its type.
fn output_block_text(block: &Value) -> Option<String> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => block.get("text").and_then(Value::as_str).map(ToOwned::to_owned),
        Some("resource") => {
            let resource = block.get("resource")?;
            resource
                .get("text")
                .and_then(Value::as_str)
                .or_else(|| resource.get("uri").and_then(Value::as_str))
                .map(ToOwned::to_owned)
        }
        Some("resource_link") => block.get("uri").and_then(Value::as_str).map(ToOwned::to_owned),
        Some(kind) => {
            let mime = block.get("mimeType").and_then(Value::as_str).unwrap_or("");
            Some(if mime.is_empty() { format!("[{kind}]") } else { format!("[{kind} {mime}]") })
        }
        None => None,
    }
}

/// A JSON value as a person reads it: a string as written, anything else
/// pretty-printed. Printing stops past the scan bound, so a huge structured
/// result costs no more than the part that is kept.
fn readable_json(value: &Value) -> String {
    struct Bounded(Vec<u8>);
    impl std::io::Write for Bounded {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if self.0.len() > MAX_RAW_OUTPUT_SCAN {
                return Err(std::io::Error::other("bounded"));
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    match value {
        Value::String(text) => cap(text, MAX_RAW_OUTPUT_SCAN).0,
        other => {
            let mut out = Bounded(Vec::new());
            let _ = serde_json::to_writer_pretty(&mut out, other);
            String::from_utf8_lossy(&out.0).into_owned()
        }
    }
}

/// The text of an MCP `CallToolResult`: its content blocks, or its structured
/// content when it has no text. `None` when it holds neither.
fn call_tool_result_text(result: &Value) -> Option<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut length = 0;
    for text in result
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_TOOL_ENTRIES)
        .filter_map(output_block_text)
        .filter(|text| !text.is_empty())
    {
        length += text.len();
        blocks.push(text);
        if length > MAX_RAW_OUTPUT_SCAN {
            break;
        }
    }
    if !blocks.is_empty() {
        return Some(blocks.join("\n\n"));
    }
    result
        .get("structuredContent")
        .filter(|value| !value.is_null())
        .map(readable_json)
}

/// The readable result of a tool from its `rawOutput`. An MCP result
/// (`{ result, error }` or a bare `CallToolResult`) reads as its content;
/// any other value reads as JSON.
fn tool_output(value: &Value) -> Option<AcpToolOutput> {
    if value.is_null() {
        return None;
    }
    let (text, error) = if let Some(map) = value.as_object().filter(|map| map.contains_key("result") || map.contains_key("error")) {
        match map.get("error").filter(|error| !error.is_null()) {
            Some(error) => {
                let message = error.get("message").and_then(Value::as_str).map(ToOwned::to_owned);
                (message.unwrap_or_else(|| readable_json(error)), true)
            }
            None => {
                let result = map.get("result").unwrap_or(&Value::Null);
                if result.is_null() {
                    return None;
                }
                let failed = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
                (call_tool_result_text(result).unwrap_or_else(|| readable_json(result)), failed)
            }
        }
    } else if value.get("content").and_then(Value::as_array).is_some() {
        let failed = value.get("isError").and_then(Value::as_bool).unwrap_or(false);
        (call_tool_result_text(value).unwrap_or_else(|| readable_json(value)), failed)
    } else {
        (readable_json(value), false)
    };
    if text.trim().is_empty() {
        return None;
    }
    let (text, truncated) = cap(&text, MAX_RAW_OUTPUT_CHARS);
    Some(AcpToolOutput { text, error, truncated })
}

/// A call whose own content already carries its text or terminal output keeps
/// no second copy from `rawOutput`: the view shows the content, and the copy
/// would only spend the history budget (a command's rawOutput repeats its output).
fn drop_duplicate_output(call: &mut AcpToolCall) {
    if call.output.is_some()
        && call
            .content
            .iter()
            .any(|content| matches!(content, AcpToolContent::Text { .. } | AcpToolContent::Terminal { .. }))
    {
        call.output = None;
    }
}

/// Merge one protocol tool update into a call: a field the update carries
/// replaces the stored value as a whole, a field it omits (or sends as null)
/// stays as it was.
fn merge_tool(call: &mut AcpToolCall, update: &Value) {
    if let Some(title) = update.get("title").and_then(Value::as_str) {
        call.title = cap(title, 1_000).0;
    }
    if let Some(kind) = update.get("kind").and_then(Value::as_str) {
        call.tool_kind = tool_kind(kind);
    }
    if let Some(status) = update.get("status").and_then(Value::as_str) {
        call.status = tool_status(status);
    }
    if let Some(items) = update.get("content").and_then(Value::as_array) {
        call.content = parse_content(items);
    }
    if let Some(items) = update.get("locations").and_then(Value::as_array) {
        call.locations = parse_locations(items);
    }
    if let Some(input) = update.get("rawInput").filter(|value| !value.is_null()) {
        call.raw_input = raw_input(input);
    }
    if let Some(output) = update.get("rawOutput").filter(|value| !value.is_null()) {
        call.output = tool_output(output);
    }
    drop_duplicate_output(call);
    if let Some(names) = capabilities_of(update) {
        call.capabilities = names;
    }
}

/// The operations an object publishes under `capabilities`, as a bounded list
/// of names. An array lists them; an object publishes the marker names it holds.
/// `None` when the frame says nothing about them (unchanged).
pub fn capabilities_of(update: &Value) -> Option<Vec<String>> {
    match update.get("capabilities") {
        None => None,
        Some(Value::Array(list)) => Some(
            list.iter()
                .filter_map(Value::as_str)
                .take(MAX_TOOL_ENTRIES)
                .map(|name| cap(name, 100).0)
                .collect(),
        ),
        Some(Value::Object(map)) => Some(
            map.iter()
                .filter(|(_, value)| !value.is_null() && *value != &Value::Bool(false))
                .take(MAX_TOOL_ENTRIES)
                .map(|(name, _)| cap(name, 100).0)
                .collect(),
        ),
        // A withdrawn capability list is the empty list.
        Some(Value::Null) => Some(Vec::new()),
        Some(_) => None,
    }
}

/// One field of a v2 patch: absent, explicitly cleared, or a new value.
enum Patch<'a> {
    Missing,
    Clear,
    Value(&'a Value),
}

fn patch<'a>(update: &'a Value, key: &str) -> Patch<'a> {
    match update.get(key) {
        None => Patch::Missing,
        Some(value) if value.is_null() => Patch::Clear,
        Some(value) => Patch::Value(value),
    }
}

/// Merge one v2 tool update: omitted keeps, `null` clears, a value replaces.
fn merge_tool_v2(call: &mut AcpToolCall, update: &Value, media: &mut dyn FnMut(&str, &str) -> Option<String>) {
    match patch(update, "title") {
        Patch::Missing => {}
        Patch::Clear => call.title = String::new(),
        Patch::Value(value) => {
            if let Some(title) = value.as_str() {
                call.title = cap(title, 1_000).0;
            }
        }
    }
    match patch(update, "kind") {
        Patch::Missing => {}
        Patch::Clear => call.tool_kind = "other",
        Patch::Value(value) => {
            if let Some(kind) = value.as_str() {
                call.tool_kind = tool_kind(kind);
            }
        }
    }
    match patch(update, "status") {
        Patch::Missing | Patch::Clear => {}
        Patch::Value(value) => {
            if let Some(status) = value.as_str() {
                call.status = tool_status(status);
            }
        }
    }
    match patch(update, "content") {
        Patch::Missing => {}
        Patch::Clear => call.content.clear(),
        Patch::Value(value) => {
            // An array replaces the whole list; an object appends one block, so
            // a chunk that arrives as `content` is not dropped.
            if let Some(items) = value.as_array() {
                call.content = parse_content_with(items, media);
            } else if call.content.len() < MAX_TOOL_ENTRIES {
                if let Some(entry) = parse_content_item(value, media) {
                    call.content.push(entry);
                }
            }
        }
    }
    match patch(update, "locations") {
        Patch::Missing => {}
        Patch::Clear => call.locations.clear(),
        Patch::Value(value) => {
            if let Some(items) = value.as_array() {
                call.locations = parse_locations(items);
            }
        }
    }
    match patch(update, "rawInput") {
        Patch::Missing => {}
        Patch::Clear => call.raw_input = None,
        Patch::Value(value) => call.raw_input = raw_input(value),
    }
    match patch(update, "rawOutput") {
        Patch::Missing => {}
        Patch::Clear => call.output = None,
        Patch::Value(value) => call.output = tool_output(value),
    }
    drop_duplicate_output(call);
    match patch(update, "capabilities") {
        Patch::Missing => {}
        Patch::Clear => call.capabilities.clear(),
        Patch::Value(_) => {
            if let Some(names) = capabilities_of(update) {
                call.capabilities = names;
            }
        }
    }
}

impl Timeline {
    pub fn new(budget: usize) -> Self {
        Self {
            items: Vec::new(),
            id_index: HashMap::new(),
            round_agents: HashMap::new(),
            weight: 0,
            budget,
            trimmed: 0,
            next_auto: 0,
        }
    }

    pub fn items(&self) -> &[AcpTimelineItem] {
        &self.items
    }

    pub fn weight(&self) -> usize {
        self.weight
    }

    fn rebuild_index(&mut self) {
        self.id_index.clear();
        self.id_index.reserve(self.items.len());
        for (index, item) in self.items.iter().enumerate() {
            self.id_index.insert(item.id().to_owned(), index);
        }
    }

    fn rebuild_index_from(&mut self, start: usize) {
        for index in start..self.items.len() {
            self.id_index.insert(self.items[index].id().to_owned(), index);
        }
    }

    fn track_round_message(&mut self, item: &AcpTimelineItem) {
        if let AcpTimelineItem::Message(message) = item {
            if message.role == "user" {
                self.round_agents.remove(&message.subagent);
            } else if message.role == "agent" {
                let ids = self.round_agents.entry(message.subagent.clone()).or_default();
                if !ids.iter().any(|existing| existing == &message.id) {
                    ids.push(message.id.clone());
                }
            }
        }
    }

    fn remove_at(&mut self, index: usize) -> AcpTimelineItem {
        let item = self.items.remove(index);
        self.id_index.remove(item.id());
        self.rebuild_index_from(index);
        self.weight = self.weight.saturating_sub(item.weight());
        item
    }

    fn position(&self, id: &str) -> Option<usize> {
        if let Some(&index) = self.id_index.get(id) {
            if self.items.get(index).is_some_and(|item| item.id() == id) {
                return Some(index);
            }
        }
        // Only possible if a unit test directly mutated `self.items`.
        if self.id_index.len() != self.items.len() {
            return self.items.iter().rposition(|item| item.id() == id);
        }
        None
    }

    pub fn get(&self, id: &str) -> Option<&AcpTimelineItem> {
        self.position(id).map(|index| &self.items[index])
    }

    /// Whether a message of `role` is already held under the protocol id
    /// `message_id` (in `subagent`'s scope).
    pub fn has_message(&self, role: &str, message_id: &str, subagent: Option<&str>) -> bool {
        let id = self.message_target(&scoped(subagent, message_id), role);
        matches!(self.get(&id), Some(AcpTimelineItem::Message(message)) if message.role == role)
    }

    /// Insert a new item at the end, or replace the item with the same id where
    /// it already stands.
    pub fn upsert(&mut self, item: AcpTimelineItem) {
        let weight = item.weight();
        match self.position(item.id()) {
            Some(index) => {
                self.weight = self.weight.saturating_sub(self.items[index].weight()) + weight;
                self.items[index] = item;
            }
            None => {
                self.track_round_message(&item);
                self.weight += weight;
                let index = self.items.len();
                let id = item.id().to_owned();
                self.items.push(item);
                self.id_index.insert(id, index);
            }
        }
    }

    /// Drop one item. Returns whether it was there.
    pub fn remove(&mut self, id: &str) -> bool {
        match self.position(id) {
            Some(index) => {
                self.remove_at(index);
                true
            }
            None => false,
        }
    }

    /// A fresh id for an item the protocol does not name.
    pub fn auto_id(&mut self, prefix: &str) -> String {
        self.next_auto += 1;
        format!("{prefix}-{}", self.next_auto)
    }

    /// The id a message of `role` lands under: the base id when no other entity
    /// type claimed it, else a type-qualified id. A user message, an agent
    /// reply, a thought and a session message are therefore never merged even
    /// when the agent reuses one `messageId` for them.
    fn message_target(&self, base: &str, role: &str) -> String {
        match self.get(base) {
            Some(AcpTimelineItem::Message(message)) if message.role == role => base.to_owned(),
            Some(_) => typed_message_id(base, role),
            None => base.to_owned(),
        }
    }

    /// Look back within the same assistant response (stopping at any user prompt
    /// of the same session/subagent) for a prior `agent` message whose trimmed text
    /// matches `candidate`. Returns the prior index when `candidate` is a substantive
    /// reply (or an adjacent auto-ID'd reply separated only by turn-end markers).
    fn find_duplicate_agent_message(
        &self,
        before_index: usize,
        subagent: Option<&str>,
        candidate: &str,
        allow_short_adjacent: bool,
    ) -> Option<usize> {
        let target = candidate.trim();
        if target.is_empty() {
            return None;
        }
        let substantive = is_substantive_reply(target);
        if !substantive && !allow_short_adjacent {
            return None;
        }
        let mut adjacent = true;
        for index in (0..before_index).rev() {
            let item = &self.items[index];
            if matches!(item, AcpTimelineItem::Turn(_)) {
                continue;
            }
            let item_subagent = match item {
                AcpTimelineItem::Message(m) => m.subagent.as_deref(),
                AcpTimelineItem::Tool(t) => t.subagent.as_deref(),
                AcpTimelineItem::Notice(n) => n.subagent.as_deref(),
                AcpTimelineItem::Turn(_) | AcpTimelineItem::Subagent(_) => None,
                AcpTimelineItem::Access(a) => a.subagent.as_deref(),
                AcpTimelineItem::Elicitation(e) => e.subagent.as_deref(),
                AcpTimelineItem::Plan(p) => p.subagent.as_deref(),
                AcpTimelineItem::Compaction(c) => c.subagent.as_deref(),
            };
            if item_subagent != subagent {
                continue;
            }
            if let AcpTimelineItem::Message(message) = item {
                if message.role == "user" {
                    break;
                }
                if message.role == "agent" {
                    if message.text.trim() == target && (substantive || (adjacent && allow_short_adjacent)) {
                        return Some(index);
                    }
                    adjacent = false;
                    continue;
                }
            }
            adjacent = false;
        }
        None
    }

    /// Fast O(1)-amortized pre-check: whether any prior `agent` message in the
    /// same round has the exact same trimmed byte length as `trimmed_len`.
    fn has_prior_agent_matching_len(&self, before_index: usize, subagent: Option<&str>, trimmed_len: usize) -> bool {
        if trimmed_len == 0 {
            return false;
        }
        let key = subagent.map(ToOwned::to_owned);
        let Some(ids) = self.round_agents.get(&key) else {
            return false;
        };
        if ids.len() <= 1 {
            return false;
        }
        ids.iter().any(|prior_id| {
            self.position(prior_id).is_some_and(|prior_index| {
                prior_index < before_index
                    && matches!(
                        &self.items[prior_index],
                        AcpTimelineItem::Message(message)
                            if message.role == "agent" && message.text.trim().len() == trimmed_len
                    )
            })
        })
    }

    /// Collapse any duplicate `agent` replies within the current round (since
    /// the latest user message of `subagent`). Called once at turn end so
    /// streaming continuations never pay per-chunk full-text scans.
    pub fn collapse_round_duplicates(&mut self, subagent: Option<&str>) -> bool {
        let key = subagent.map(ToOwned::to_owned);
        let candidate_ids: Vec<String> = match self.round_agents.get(&key) {
            Some(ids) if ids.len() > 1 => ids.clone(),
            _ => return false,
        };
        let mut collapsed = false;
        for candidate_id in candidate_ids {
            let Some(index) = self.position(&candidate_id) else {
                continue;
            };
            let is_dup = match self.items.get(index) {
                Some(AcpTimelineItem::Message(message))
                    if message.role == "agent"
                        && message.subagent.as_deref() == subagent
                        && message.attachments.is_empty() =>
                {
                    let allow_short = is_auto_message_id(&message.id, "agent", subagent);
                    self.find_duplicate_agent_message(index, subagent, &message.text, allow_short)
                        .is_some()
                }
                _ => false,
            };
            if is_dup {
                self.remove_at(index);
                collapsed = true;
            }
        }
        if collapsed {
            if let Some(ids) = self.round_agents.get_mut(&key) {
                ids.retain(|id| self.id_index.contains_key(id));
            }
        }
        collapsed
    }

    /// Collapse duplicate `agent` replies across every active round scope (root
    /// plus any child subagents). Called at root turn settlement.
    pub fn collapse_all_round_duplicates(&mut self) -> bool {
        let scopes: Vec<Option<String>> = self.round_agents.keys().cloned().collect();
        let mut collapsed = false;
        for scope in scopes {
            collapsed |= self.collapse_round_duplicates(scope.as_deref());
        }
        collapsed
    }

    /// If a whole-message update arrives with a protocol `message_id` that does
    /// not yet exist in the timeline, adopt a preceding auto-generated message of
    /// the same `(role, subagent)` in the current round whose text equals or
    /// prefixes the whole message, so streaming chunks followed by a named whole
    /// message update in place instead of producing a duplicate bubble.
    pub fn adopt_auto_message(
        &mut self,
        role: &'static str,
        message_id: &str,
        subagent: Option<&str>,
        text: Option<&str>,
    ) -> Option<String> {
        let target_id = self.message_target(&scoped(subagent, message_id), role);
        if self.position(&target_id).is_some() {
            return None;
        }
        let next_trimmed = text.unwrap_or_default().trim();
        if next_trimmed.is_empty() {
            return None;
        }
        for index in (0..self.items.len()).rev() {
            let item = &self.items[index];
            if matches!(item, AcpTimelineItem::Turn(_)) {
                continue;
            }
            let AcpTimelineItem::Message(message) = item else {
                continue;
            };
            if message.subagent.as_deref() != subagent {
                continue;
            }
            if message.role == "user" {
                break;
            }
            if message.role != role {
                continue;
            }
            let existing = message.text.trim();
            if is_auto_message_id(&message.id, role, subagent)
                && !existing.is_empty()
                && (existing == next_trimmed || next_trimmed.starts_with(existing))
            {
                let old_id = message.id.clone();
                if self.rekey(&old_id, &target_id) == target_id {
                    return Some(old_id);
                }
            }
            break;
        }
        None
    }

    /// Append one message chunk. A chunk with a message id merges into that
    /// message wherever it stands. A chunk without one continues the latest
    /// item when that item is a message of the same role, session and turn;
    /// otherwise it starts a new message, so a reply that resumes after a tool
    /// call is placed after that tool. A chunk naming an id this timeline has
    /// not seen creates that message.
    pub fn append_chunk(
        &mut self,
        role: &'static str,
        message_id: Option<&str>,
        subagent: Option<&str>,
        turn_id: &str,
        text: &str,
    ) -> ChunkOutcome {
        let id = match message_id {
            Some(id) => self.message_target(&scoped(subagent, id), role),
            None => match self.items.last() {
                Some(AcpTimelineItem::Message(last))
                    if last.role == role
                        && last.subagent.as_deref() == subagent
                        && last.turn_id == turn_id =>
                {
                    last.id.clone()
                }
                _ => {
                    let prefix = scoped(subagent, &format!("{role}-{turn_id}"));
                    self.auto_id(&prefix)
                }
            },
        };
        match self.position(&id) {
            Some(index) => {
                let (role_val, subagent_val, turn_val, truncated_val, duplicated_same, attachments_empty) = {
                    let AcpTimelineItem::Message(message) = &mut self.items[index] else {
                        // The id names something that is not a message: keep that
                        // item and file the chunk under its own message.
                        let fresh = self.auto_id(&format!("{id}-message"));
                        return self.start_message(fresh, role, subagent, turn_id, text);
                    };
                    if message.truncated {
                        return ChunkOutcome {
                            id,
                            role: message.role,
                            text: String::new(),
                            truncated: true,
                            subagent: message.subagent.clone(),
                            turn_id: message.turn_id.clone(),
                            collapsed_duplicate: false,
                        };
                    }
                    // Ignore a verbatim re-delivery of the whole message into an un-ID'd message.
                    if role == "agent"
                        && message_id.is_none()
                        && text.trim() == message.text.trim()
                        && is_substantive_reply(text.trim())
                    {
                        return ChunkOutcome {
                            id,
                            role: message.role,
                            text: String::new(),
                            truncated: message.truncated,
                            subagent: message.subagent.clone(),
                            turn_id: message.turn_id.clone(),
                            collapsed_duplicate: false,
                        };
                    }
                    let (appended, cut) = if message.text.len().saturating_add(text.len()) <= MAX_MESSAGE_CHARS {
                        (text.to_owned(), false)
                    } else {
                        let room = MAX_MESSAGE_CHARS.saturating_sub(chars(&message.text));
                        cap(text, room)
                    };
                    message.text.push_str(&appended);
                    message.truncated = cut;
                    self.weight += chars(&appended);
                    (
                        message.role,
                        message.subagent.clone(),
                        message.turn_id.clone(),
                        cut,
                        appended,
                        message.attachments.is_empty(),
                    )
                };
                // Active-turn streaming continuations skip per-chunk full-text
                // duplicate scanning; `collapse_round_duplicates` settles them
                // once at turn end. For out-of-turn (`turn_id == ""`) replays
                // where no turn-end will follow, short-circuit in O(1) unless a
                // prior agent reply in the round has the exact trimmed length.
                let is_dup = role == "agent"
                    && attachments_empty
                    && turn_id.is_empty()
                    && match self.items.get(index) {
                        Some(AcpTimelineItem::Message(message)) => {
                            let trimmed_len = message.text.trim().len();
                            self.has_prior_agent_matching_len(index, subagent, trimmed_len)
                                && self
                                    .find_duplicate_agent_message(index, subagent, &message.text, message_id.is_none())
                                    .is_some()
                        }
                        _ => false,
                    };
                if is_dup {
                    self.remove_at(index);
                    return ChunkOutcome {
                        id,
                        role: role_val,
                        text: String::new(),
                        truncated: truncated_val,
                        subagent: subagent_val,
                        turn_id: turn_val,
                        collapsed_duplicate: true,
                    };
                }
                ChunkOutcome {
                    id,
                    role: role_val,
                    text: duplicated_same,
                    truncated: truncated_val,
                    subagent: subagent_val,
                    turn_id: turn_val,
                    collapsed_duplicate: false,
                }
            }
            None => {
                if role == "agent" {
                    if let Some(dup_index) =
                        self.find_duplicate_agent_message(self.items.len(), subagent, text, message_id.is_none())
                    {
                        if let AcpTimelineItem::Message(existing) = &self.items[dup_index] {
                            return ChunkOutcome {
                                id: existing.id.clone(),
                                role: existing.role,
                                text: String::new(),
                                truncated: existing.truncated,
                                subagent: existing.subagent.clone(),
                                turn_id: existing.turn_id.clone(),
                                collapsed_duplicate: false,
                            };
                        }
                    }
                }
                self.start_message(id, role, subagent, turn_id, text)
            }
        }
    }

    fn start_message(
        &mut self,
        id: String,
        role: &'static str,
        subagent: Option<&str>,
        turn_id: &str,
        text: &str,
    ) -> ChunkOutcome {
        let (text, truncated) = cap(text, MAX_MESSAGE_CHARS);
        self.upsert(AcpTimelineItem::Message(AcpMessage {
            id: id.clone(),
            role,
            text: text.clone(),
            truncated,
            turn_id: turn_id.to_owned(),
            subagent: subagent.map(ToOwned::to_owned),
            attachments: Vec::new(),
            sender: None,
            recipient: None,
            protocol_bound: false,
            steer_confirmed: false,
            cursor: None,
        }));
        ChunkOutcome {
            id,
            role,
            text,
            truncated,
            subagent: subagent.map(ToOwned::to_owned),
            turn_id: turn_id.to_owned(),
            collapsed_duplicate: false,
        }
    }

    /// Replace a message's whole text (a session message's content is a
    /// replacement, not an increment). `null` content clears it. A
    /// session-to-session message keeps the sender and recipient the protocol
    /// named independently, which are what tie it to the other session — never
    /// a shared id.
    #[allow(clippy::too_many_arguments)]
    pub fn set_message(
        &mut self,
        role: &'static str,
        message_id: &str,
        subagent: Option<&str>,
        turn_id: &str,
        text: Option<&str>,
        sender: Option<&str>,
        recipient: Option<&str>,
    ) -> AcpTimelineItem {
        let id = self.message_target(&scoped(subagent, message_id), role);
        let (text, truncated) = cap(text.unwrap_or_default(), MAX_MESSAGE_CHARS);
        let clipped = |value: Option<&str>| {
            value
                .filter(|value| !value.is_empty())
                .map(|value| cap(value, 200).0)
        };
        let item = match self.get(&id) {
            Some(AcpTimelineItem::Message(existing)) => AcpTimelineItem::Message(AcpMessage {
                text,
                truncated,
                sender: clipped(sender).or_else(|| existing.sender.clone()),
                recipient: clipped(recipient).or_else(|| existing.recipient.clone()),
                ..existing.clone()
            }),
            _ => {
                if role == "agent" && sender.is_none() && recipient.is_none() {
                    if let Some(dup_index) = self.find_duplicate_agent_message(self.items.len(), subagent, &text, false) {
                        return self.items[dup_index].clone();
                    }
                }
                AcpTimelineItem::Message(AcpMessage {
                    id,
                    role,
                    text,
                    truncated,
                    turn_id: turn_id.to_owned(),
                    subagent: subagent.map(ToOwned::to_owned),
                    attachments: Vec::new(),
                    sender: clipped(sender),
                    recipient: clipped(recipient),
                    protocol_bound: false,
                    steer_confirmed: false,
                    cursor: None,
                })
            }
        };
        self.upsert(item.clone());
        item
    }

    /// Rename one item in place: a message the agent confirmed under its own id
    /// keeps its place and starts answering to that id. The rename is skipped
    /// when another item already holds the new id, so nothing is ever merged
    /// across two entities. Returns the id the item answers to now.
    pub fn rekey(&mut self, from: &str, to: &str) -> String {
        if from == to || self.position(to).is_some() {
            return from.to_owned();
        }
        let Some(index) = self.position(from) else { return from.to_owned() };
        let subagent = match &mut self.items[index] {
            AcpTimelineItem::Message(message) => {
                message.id = to.to_owned();
                (message.role == "agent").then(|| message.subagent.clone())
            }
            _ => return from.to_owned(),
        };
        self.id_index.remove(from);
        self.id_index.insert(to.to_owned(), index);
        if let Some(sub) = subagent {
            if let Some(ids) = self.round_agents.get_mut(&sub) {
                for entry in ids.iter_mut() {
                    if entry == from {
                        *entry = to.to_owned();
                    }
                }
            }
        }
        to.to_owned()
    }

    /// Mark the root user message `id` as one the agent named itself (see
    /// `AcpMessage::protocol_bound`). Returns the message when this changed it,
    /// so the caller can publish it; nothing for another item, a child
    /// session's message or a message already marked.
    pub fn bind_user_message(&mut self, id: &str) -> Option<AcpTimelineItem> {
        let index = self.position(id)?;
        match &mut self.items[index] {
            AcpTimelineItem::Message(message)
                if message.role == "user" && message.subagent.is_none() && !message.protocol_bound =>
            {
                message.protocol_bound = true;
                Some(self.items[index].clone())
            }
            _ => None,
        }
    }

    /// Rename a local root user message `from` to the confirmed protocol id `to`.
    /// When an echoed root user message already exists under `to`, merge them
    /// in place into one user message (preserving local attachments and text)
    /// instead of leaving two user bubbles. Never merges across non-user items
    /// or child sessions. Returns `(final_id, changed)`.
    pub fn rekey_user_message(&mut self, from: &str, to: &str) -> (String, bool) {
        if from == to {
            return (from.to_owned(), false);
        }
        let Some(to_index) = self.position(to) else {
            let renamed = self.rekey(from, to);
            let changed = renamed != from;
            return (renamed, changed);
        };
        let Some(echo) = (match &self.items[to_index] {
            AcpTimelineItem::Message(message) if message.role == "user" && message.subagent.is_none() => {
                Some(message.clone())
            }
            _ => None,
        }) else {
            return (from.to_owned(), false);
        };
        let Some(mut from_index) = self.position(from) else {
            return (to.to_owned(), false);
        };
        let Some(local) = (match &self.items[from_index] {
            AcpTimelineItem::Message(message) if message.role == "user" && message.subagent.is_none() => {
                Some(message.clone())
            }
            _ => None,
        }) else {
            return (from.to_owned(), false);
        };
        let (text, truncated) = if !local.text.is_empty() {
            (local.text, local.truncated)
        } else {
            (echo.text, echo.truncated)
        };
        let attachments = if !local.attachments.is_empty() {
            local.attachments
        } else {
            echo.attachments
        };
        let merged = AcpTimelineItem::Message(AcpMessage {
            id: to.to_owned(),
            role: "user",
            text,
            truncated,
            turn_id: local.turn_id,
            subagent: None,
            attachments,
            sender: local.sender.or(echo.sender),
            recipient: local.recipient.or(echo.recipient),
            // `to` is the id the agent confirmed.
            protocol_bound: true,
            steer_confirmed: false,
            cursor: local.cursor.or(echo.cursor),
        });
        let removed = self.items.remove(to_index);
        self.weight = self.weight.saturating_sub(removed.weight());
        let rebuild_start = to_index.min(from_index);
        if to_index < from_index {
            from_index -= 1;
        }
        let old_weight = self.items[from_index].weight();
        self.weight = self.weight.saturating_sub(old_weight) + merged.weight();
        self.items[from_index] = merged;
        self.id_index.remove(from);
        self.id_index.remove(to);
        self.rebuild_index_from(rebuild_start);
        (to.to_owned(), true)
    }

    /// Bind an upstream cursor anchor from `cursor_update` onto the referenced
    /// root message (or the latest root user message of the active/latest turn).
    /// Returns the updated item when the cursor actually changed.
    pub fn attach_cursor(
        &mut self,
        message_id: Option<&str>,
        turn_id: &str,
        cursor: &str,
    ) -> Option<AcpTimelineItem> {
        let bounded = cap(cursor.trim(), 500).0;
        if bounded.is_empty() {
            return None;
        }
        let target_index = if let Some(id) = message_id.map(str::trim).filter(|id| !id.is_empty()) {
            self.position(id)
        } else {
            self.items
                .iter()
                .rposition(|item| {
                    matches!(
                        item,
                        AcpTimelineItem::Message(message)
                            if message.role == "user"
                                && message.subagent.is_none()
                                && (turn_id.is_empty() || message.turn_id == turn_id)
                    )
                })
                .or_else(|| {
                    self.items.iter().rposition(|item| {
                        matches!(
                            item,
                            AcpTimelineItem::Message(message)
                                if message.role == "user" && message.subagent.is_none()
                        )
                    })
                })
        }?;
        let AcpTimelineItem::Message(message) = &mut self.items[target_index] else {
            return None;
        };
        if message.subagent.is_some() || message.cursor.as_deref() == Some(bounded.as_str()) {
            return None;
        }
        let old_weight = message.cursor.as_deref().map(chars).unwrap_or(0);
        self.weight = self.weight.saturating_sub(old_weight) + chars(&bounded);
        message.cursor = Some(bounded);
        Some(self.items[target_index].clone())
    }

    /// Look up the cursor anchor retained for one root message id.
    pub fn message_cursor(&self, message_id: &str) -> Option<String> {
        match self.get(message_id) {
            Some(AcpTimelineItem::Message(message)) if message.subagent.is_none() => message.cursor.clone(),
            _ => None,
        }
    }

    /// Apply adapter-normalized tool metadata (such as `toolSummary` title or
    /// inferred file locations) onto an existing tool call in place.
    pub fn apply_tool_patch(
        &mut self,
        subagent: Option<&str>,
        call_id: &str,
        title: Option<&str>,
        tool_kind_override: Option<&'static str>,
        locations: &[AcpToolLocation],
    ) -> Option<AcpToolCall> {
        let id = tool_item_id(subagent, call_id);
        let AcpTimelineItem::Tool(existing) = self.get(&id)? else {
            return None;
        };
        let mut call = existing.clone();
        let mut changed = false;
        if let Some(next_title) = title.map(str::trim).filter(|t| !t.is_empty()) {
            let capped = cap(next_title, 1_000).0;
            if call.title != capped {
                call.title = capped;
                changed = true;
            }
        }
        if let Some(kind) = tool_kind_override {
            if call.tool_kind != kind {
                call.tool_kind = kind;
                changed = true;
            }
        }
        if call.locations.is_empty() && !locations.is_empty() {
            call.locations = locations.iter().take(MAX_TOOL_ENTRIES).cloned().collect();
            changed = true;
        }
        if changed {
            self.upsert(AcpTimelineItem::Tool(call.clone()));
            Some(call)
        } else {
            None
        }
    }

    /// Create or merge one tool call. A call first seen through an update (or
    /// through a permission request's toolCall) is created from it.
    pub fn upsert_tool(&mut self, subagent: Option<&str>, turn_id: &str, update: &Value, fallback_title: &str) -> Option<AcpToolCall> {
        let call_id = update.get("toolCallId").and_then(Value::as_str)?;
        let id = tool_item_id(subagent, call_id);
        let mut call = match self.get(&id) {
            Some(AcpTimelineItem::Tool(existing)) => existing.clone(),
            _ => AcpToolCall {
                id: id.clone(),
                call_id: cap(call_id, 500).0,
                title: fallback_title.to_owned(),
                tool_kind: "other",
                status: "pending",
                content: Vec::new(),
                locations: Vec::new(),
                raw_input: None,
                output: None,
                turn_id: turn_id.to_owned(),
                subagent: subagent.map(ToOwned::to_owned),
                capabilities: Vec::new(),
                permission: None,
                auto_allowed: None,
            },
        };
        merge_tool(&mut call, update);
        self.upsert(AcpTimelineItem::Tool(call.clone()));
        Some(call)
    }

    /// Create or merge one v2 tool call. v2 updates are upserts with three
    /// cases: an omitted field keeps its value, `null` clears it and a value
    /// replaces it. `content` and `locations` are replaced whole (`null` or an
    /// empty array clears them); a content chunk appends instead.
    pub fn upsert_tool_v2(
        &mut self,
        subagent: Option<&str>,
        turn_id: &str,
        update: &Value,
        fallback_title: &str,
        media: &mut dyn FnMut(&str, &str) -> Option<String>,
    ) -> Option<AcpToolCall> {
        let call_id = update.get("toolCallId").and_then(Value::as_str)?;
        let id = tool_item_id(subagent, call_id);
        let mut call = match self.get(&id) {
            Some(AcpTimelineItem::Tool(existing)) => existing.clone(),
            _ => AcpToolCall {
                id: id.clone(),
                call_id: cap(call_id, 500).0,
                title: fallback_title.to_owned(),
                tool_kind: "other",
                status: "pending",
                content: Vec::new(),
                locations: Vec::new(),
                raw_input: None,
                output: None,
                turn_id: turn_id.to_owned(),
                subagent: subagent.map(ToOwned::to_owned),
                capabilities: Vec::new(),
                permission: None,
                auto_allowed: None,
            },
        };
        merge_tool_v2(&mut call, update, media);
        self.upsert(AcpTimelineItem::Tool(call.clone()));
        Some(call)
    }

    /// Append one content block to a tool call (v2 `tool_call_content_chunk`).
    /// A chunk naming a call this timeline has not seen creates it, so a chunk
    /// that arrives before its first update is not lost.
    pub fn append_tool_content(
        &mut self,
        subagent: Option<&str>,
        turn_id: &str,
        update: &Value,
        media: &mut dyn FnMut(&str, &str) -> Option<String>,
    ) -> Option<AcpToolCall> {
        let call_id = update.get("toolCallId").and_then(Value::as_str)?;
        let id = tool_item_id(subagent, call_id);
        let mut call = match self.get(&id) {
            Some(AcpTimelineItem::Tool(existing)) => existing.clone(),
            _ => AcpToolCall {
                id: id.clone(),
                call_id: cap(call_id, 500).0,
                title: "工具调用".to_owned(),
                tool_kind: "other",
                status: "in_progress",
                content: Vec::new(),
                locations: Vec::new(),
                raw_input: None,
                output: None,
                turn_id: turn_id.to_owned(),
                subagent: subagent.map(ToOwned::to_owned),
                capabilities: Vec::new(),
                permission: None,
                auto_allowed: None,
            },
        };
        let block = update.get("content").filter(|value| !value.is_null());
        if let Some(block) = block {
            if call.content.len() < MAX_TOOL_ENTRIES {
                if let Some(entry) = parse_content_item(block, media) {
                    call.content.push(entry);
                }
            }
        }
        self.upsert(AcpTimelineItem::Tool(call.clone()));
        Some(call)
    }

    /// Create or replace one plan in place. A plan is addressed by its
    /// `planId` inside its session; the first appearance fixes its place, and a
    /// later update replaces its entries there. An empty entry list keeps the
    /// item (an empty plan is a plan that says nothing), a removal takes it away.
    /// `markdown` is a patch: not named keeps what the plan had, `Some(None)`
    /// clears it, `Some(Some(text))` replaces it.
    pub fn upsert_plan(
        &mut self,
        subagent: Option<&str>,
        turn_id: &str,
        plan_id: &str,
        entries: Vec<AcpPlanEntry>,
        markdown: Option<Option<String>>,
    ) -> AcpPlanItem {
        let id = plan_item_id(subagent, plan_id);
        let item = match self.get(&id) {
            Some(AcpTimelineItem::Plan(existing)) => AcpPlanItem {
                entries,
                markdown: markdown.unwrap_or_else(|| existing.markdown.clone()),
                ..existing.clone()
            },
            _ => AcpPlanItem {
                id,
                plan_id: cap(plan_id, 200).0,
                entries,
                markdown: markdown.flatten(),
                turn_id: turn_id.to_owned(),
                subagent: subagent.map(ToOwned::to_owned),
            },
        };
        self.upsert(AcpTimelineItem::Plan(item.clone()));
        item
    }

    /// Take one plan away (v2 `plan_removed`). Returns the id it had, when it
    /// was there.
    pub fn remove_plan(&mut self, subagent: Option<&str>, plan_id: &str) -> Option<String> {
        let id = plan_item_id(subagent, plan_id);
        self.remove(&id).then_some(id)
    }

    /// Every plan the timeline holds, in their fixed order.
    pub fn plans(&self) -> Vec<AcpPlanItem> {
        self.items
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Plan(plan) => Some(plan.clone()),
                _ => None,
            })
            .collect()
    }

    /// Merge one compaction update or summary chunk by `compactionId`. An
    /// update that names a status replaces it; a summary chunk appends; both
    /// keep the item where it first appeared.
    pub fn upsert_compaction(
        &mut self,
        subagent: Option<&str>,
        turn_id: &str,
        compaction_id: &str,
        status: Option<&str>,
        summary: Option<&str>,
        progress: Option<u64>,
    ) -> AcpCompaction {
        let id = compaction_item_id(subagent, compaction_id);
        let mut item = match self.get(&id) {
            Some(AcpTimelineItem::Compaction(existing)) => existing.clone(),
            _ => AcpCompaction {
                id,
                compaction_id: cap(compaction_id, 200).0,
                status: "running",
                summary: String::new(),
                truncated: false,
                progress: None,
                turn_id: turn_id.to_owned(),
                subagent: subagent.map(ToOwned::to_owned),
            },
        };
        if let Some(status) = status {
            item.status = match status {
                "completed" | "done" => "completed",
                "failed" | "error" => "failed",
                "cancelled" | "canceled" => "cancelled",
                "unknown" => "unknown",
                _ => "running",
            };
        }
        if let Some(progress) = progress {
            item.progress = Some(progress);
        }
        if let Some(summary) = summary {
            if !item.truncated {
                let room = MAX_MESSAGE_CHARS.saturating_sub(chars(&item.summary));
                let (appended, cut) = cap(summary, room);
                item.summary.push_str(&appended);
                item.truncated = cut;
            }
        }
        self.upsert(AcpTimelineItem::Compaction(item.clone()));
        item
    }

    /// Whether any compaction in `subagent` scope (`None` for the root session)
    /// is currently still in `"running"` status.
    pub fn has_running_compaction(&self, subagent: Option<&str>) -> bool {
        self.items.iter().any(|item| {
            matches!(
                item,
                AcpTimelineItem::Compaction(compaction)
                    if compaction.status == "running" && compaction.subagent.as_deref() == subagent
            )
        })
    }

    /// Settle all `"running"` compaction items in the given `subagent` scope to
    /// `target_status`, returning the updated items so callers can emit deltas.
    pub fn settle_running_compactions(
        &mut self,
        subagent: Option<&str>,
        target_status: &'static str,
    ) -> Vec<AcpCompaction> {
        let normalized = match target_status {
            "completed" | "done" => "completed",
            "failed" | "error" => "failed",
            "cancelled" | "canceled" => "cancelled",
            "unknown" => "unknown",
            _ => "completed",
        };
        let mut updated = Vec::new();
        for item in &mut self.items {
            if let AcpTimelineItem::Compaction(compaction) = item {
                if compaction.status == "running" && compaction.subagent.as_deref() == subagent {
                    compaction.status = normalized;
                    updated.push(compaction.clone());
                }
            }
        }
        updated
    }

    /// Settle every `"running"` compaction item across both root and child
    /// scopes (used when the entire conversation exits or fails).
    pub fn settle_all_running_compactions(&mut self, target_status: &'static str) -> Vec<AcpCompaction> {
        let normalized = match target_status {
            "completed" | "done" => "completed",
            "failed" | "error" => "failed",
            "cancelled" | "canceled" => "cancelled",
            "unknown" => "unknown",
            _ => "completed",
        };
        let mut updated = Vec::new();
        for item in &mut self.items {
            if let AcpTimelineItem::Compaction(compaction) = item {
                if compaction.status == "running" {
                    compaction.status = normalized;
                    updated.push(compaction.clone());
                }
            }
        }
        updated
    }

    /// Rename a provisional subagent item in place from `from_session_id` to
    /// `to_session_id`, preserving its timeline position and metadata. Returns
    /// `false` if `to_session_id` already exists or `from_session_id` is absent.
    pub fn rekey_subagent(&mut self, from_session_id: &str, to_session_id: &str) -> bool {
        if from_session_id == to_session_id {
            return false;
        }
        let from_id = subagent_item_id(from_session_id);
        let to_id = subagent_item_id(to_session_id);
        if self.position(&to_id).is_some() {
            return false;
        }
        let Some(index) = self.position(&from_id) else {
            return false;
        };
        match &mut self.items[index] {
            AcpTimelineItem::Subagent(sub) => {
                sub.id = to_id.clone();
                sub.session_id = to_session_id.to_owned();
            }
            _ => return false,
        }
        self.id_index.remove(&from_id);
        self.id_index.insert(to_id, index);
        true
    }

    /// Register or patch a child session. The first announcement fixes its
    /// owner; a later update patches only the fields it names, and never moves
    /// the child or makes it its own parent.
    pub fn patch_subagent(&mut self, session_id: &str, owner: Option<&str>, turn_id: &str, update: &Value) -> AcpSubagent {
        let id = subagent_item_id(session_id);
        let mut entry = match self.get(&id) {
            Some(AcpTimelineItem::Subagent(existing)) => existing.clone(),
            _ => AcpSubagent {
                id,
                session_id: session_id.to_owned(),
                parent: owner.map(ToOwned::to_owned),
                title: None,
                description: None,
                state: None,
                stop_reason: None,
                summary: String::new(),
                cwd: None,
                additional_directories: None,
                capabilities: Vec::new(),
                plan: Vec::new(),
                config: Vec::new(),
                usage: None,
                turn_id: turn_id.to_owned(),
                role: None,
                agent_type: None,
                model: None,
                workspace: None,
                reference_session_id: None,
                load_state: None,
            },
        };
        let text = |value: &Value| value.as_str().map(|text| cap(text, 1_000).0);
        match patch(update, "title") {
            Patch::Missing => {}
            Patch::Clear => entry.title = None,
            Patch::Value(value) => entry.title = text(value),
        }
        match patch(update, "description") {
            Patch::Missing => {}
            Patch::Clear => entry.description = None,
            Patch::Value(value) => entry.description = text(value),
        }
        match patch(update, "role") {
            Patch::Missing => {}
            Patch::Clear => entry.role = None,
            Patch::Value(value) => entry.role = value.as_str().map(|s| cap(s, 200).0),
        }
        match patch(update, "agentType") {
            Patch::Missing => {}
            Patch::Clear => entry.agent_type = None,
            Patch::Value(value) => entry.agent_type = value.as_str().map(|s| cap(s, 200).0),
        }
        match patch(update, "model") {
            Patch::Missing => {}
            Patch::Clear => entry.model = None,
            Patch::Value(value) => entry.model = value.as_str().map(|s| cap(s, 200).0),
        }
        match patch(update, "workspace") {
            Patch::Missing => {}
            Patch::Clear => entry.workspace = None,
            Patch::Value(value) => entry.workspace = value.as_str().map(|s| cap(s, 4_096).0),
        }
        match patch(update, "referenceSessionId") {
            Patch::Missing => {}
            Patch::Clear => entry.reference_session_id = None,
            Patch::Value(value) => entry.reference_session_id = value.as_str().map(|s| cap(s, 500).0),
        }
        match patch(update, "loadState") {
            Patch::Missing => {}
            Patch::Clear => entry.load_state = None,
            Patch::Value(value) => entry.load_state = value.as_str().map(|s| cap(s, 64).0),
        }
        match patch(update, "summary") {
            Patch::Missing => {}
            Patch::Clear => entry.summary.clear(),
            Patch::Value(value) => {
                if let Some(raw) = value.as_str() {
                    entry.summary = Self::clip_summary(raw);
                }
            }
        }
        match patch(update, "state") {
            Patch::Missing => {}
            Patch::Clear => {
                entry.state = None;
                entry.stop_reason = None;
            }
            Patch::Value(value) => {
                // v1 and the newest v2 both write a string; a state_update may
                // also carry the stop reason beside it, and an object keeps the
                // older shape working.
                let (state, stop) = match value {
                    Value::String(text) => (Some(text.as_str()), update.get("stopReason").and_then(Value::as_str)),
                    other => (
                        other.get("state").and_then(Value::as_str),
                        other.get("stopReason").and_then(Value::as_str),
                    ),
                };
                entry.state = state.map(|state| {
                    let normalized = match state.trim() {
                        "requiresAction" => "requires_action",
                        "canceled" => "cancelled",
                        "error" => "failed",
                        other => other,
                    };
                    cap(normalized, 100).0
                });
                if stop.is_some() || value.is_string() {
                    entry.stop_reason = stop.map(|stop| cap(stop, 100).0);
                }
            }
        }
        match patch(update, "cwd") {
            Patch::Missing => {}
            Patch::Clear => entry.cwd = None,
            Patch::Value(value) => entry.cwd = text(value),
        }
        match patch(update, "additionalDirectories") {
            Patch::Missing => {}
            Patch::Clear => entry.additional_directories = Some(Vec::new()),
            Patch::Value(value) => {
                if let Some(list) = value.as_array() {
                    entry.additional_directories = Some(
                        list.iter()
                            .take(MAX_TOOL_ENTRIES)
                            .filter_map(Value::as_str)
                            .map(|path| cap(path, 4_096).0)
                            .collect(),
                    );
                }
            }
        }
        // A capability list is replaced whole; a withdrawal publishes a shorter
        // list (or an empty one), which is how an operation disappears.
        match patch(update, "capabilities") {
            Patch::Missing => {}
            Patch::Clear => entry.capabilities.clear(),
            Patch::Value(value) => {
                let names: Vec<String> = match value {
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|name| cap(name, 100).0)
                        .collect(),
                    // An object publishes the marker names whose value is active
                    // (non-null, non-false); e.g. `{"cancel": null}` withdraws cancel.
                    Value::Object(map) => map
                        .iter()
                        .filter(|(_, val)| !val.is_null() && *val != &Value::Bool(false))
                        .take(MAX_TOOL_ENTRIES)
                        .map(|(key, _)| cap(key, 100).0)
                        .collect(),
                    _ => entry.capabilities.clone(),
                };
                entry.capabilities = names;
            }
        }
        match patch(update, "plan") {
            Patch::Missing => {}
            Patch::Clear => entry.plan.clear(),
            Patch::Value(value) => {
                if let Some(entries) = value.as_array() {
                    entry.plan = super::capabilities::parse_plan(&json!({ "entries": entries }));
                }
            }
        }
        match patch(update, "usage") {
            Patch::Missing => {}
            Patch::Clear => entry.usage = None,
            Patch::Value(value) => entry.usage = super::capabilities::parse_usage(value),
        }
        let derived_summary = self.subagent_summary_for(session_id, entry.state.as_deref());
        if !derived_summary.is_empty() {
            entry.summary = derived_summary;
        }
        self.upsert(AcpTimelineItem::Subagent(entry.clone()));
        entry
    }

    /// Refresh an existing child session's live summary from its latest active
    /// tool call or agent reply. Returns the updated item only when its summary
    /// actually changed, so callers can emit targeted delta updates.
    pub fn refresh_subagent_summary(&mut self, session_id: &str) -> Option<AcpSubagent> {
        let id = subagent_item_id(session_id);
        let existing = match self.get(&id) {
            Some(AcpTimelineItem::Subagent(entry)) => entry.clone(),
            _ => return None,
        };
        let summary = self.subagent_summary_for(session_id, existing.state.as_deref());
        if summary.is_empty() || summary == existing.summary {
            return None;
        }
        let mut updated = existing;
        updated.summary = summary;
        self.upsert(AcpTimelineItem::Subagent(updated.clone()));
        Some(updated)
    }

    /// Synchronize a child session's `AcpSubagent.plan` from all timeline plans
    /// currently belonging to that child session (e.g. after v2 `plan_update`
    /// or `plan_removed`).
    pub fn sync_subagent_plan(&mut self, session_id: &str, owner: Option<&str>, turn_id: &str) -> AcpSubagent {
        let entries: Vec<AcpPlanEntry> = self
            .plans()
            .into_iter()
            .filter(|plan| plan.subagent.as_deref() == Some(session_id))
            .flat_map(|plan| plan.entries)
            .collect();
        let mut entry = self.patch_subagent(session_id, owner, turn_id, &json!({}));
        entry.plan = entries;
        self.upsert(AcpTimelineItem::Subagent(entry.clone()));
        entry
    }

    /// Attach or clear the open authorization request on a tool call.
    pub fn set_permission(&mut self, id: &str, permission: Option<AcpPermissionRequest>) -> Option<AcpToolCall> {
        let index = self.position(id)?;
        let AcpTimelineItem::Tool(call) = &mut self.items[index] else { return None };
        call.permission = permission;
        Some(call.clone())
    }

    pub fn set_tool_auto_allowed(
        &mut self,
        id: &str,
        basis: Option<super::permission_profile::AcpProfileBasis>,
    ) -> Option<AcpToolCall> {
        let index = self.position(id)?;
        let AcpTimelineItem::Tool(call) = &mut self.items[index] else { return None };
        call.auto_allowed = basis;
        Some(call.clone())
    }

    /// Pi UI questions are synthetic tool calls with no later completion event.
    pub fn finish_permission(&mut self, id: &str, answer: Option<&str>) -> Option<AcpToolCall> {
        let AcpTimelineItem::Tool(call) = self.get(id)? else { return None };
        if !call.permission.as_ref().is_some_and(|request| request.user_question) {
            return self.set_permission(id, None);
        }
        let mut call = call.clone();
        call.permission = None;
        call.status = if answer.is_some() { "completed" } else { "failed" };
        let (text, truncated) = cap(answer.unwrap_or("已取消"), MAX_RAW_INPUT_CHARS);
        call.content = vec![AcpToolContent::Text { text, truncated }];
        self.upsert(AcpTimelineItem::Tool(call.clone()));
        Some(call)
    }

    fn clip_summary(text: &str) -> String {
        let trimmed = text.trim();
        let count = chars(trimmed);
        if count <= MAX_SUMMARY_CHARS {
            trimmed.to_owned()
        } else {
            let tail: String = trimmed.chars().skip(count - MAX_SUMMARY_CHARS).collect();
            format!("…{tail}")
        }
    }

    fn subagent_summary_for(&self, session_id: &str, state: Option<&str>) -> String {
        let active = matches!(state, None | Some("running") | Some("requires_action"));
        let latest_reply = || {
            self.items.iter().rev().find_map(|item| match item {
                AcpTimelineItem::Message(message)
                    if message.role == "agent"
                        && message.subagent.as_deref() == Some(session_id)
                        && !message.text.trim().is_empty() =>
                {
                    Some(message.text.as_str())
                }
                _ => None,
            })
        };
        let latest_tool = || {
            self.items.iter().rev().find_map(|item| match item {
                AcpTimelineItem::Tool(call)
                    if call.subagent.as_deref() == Some(session_id) && !call.title.trim().is_empty() =>
                {
                    Some(call.title.as_str())
                }
                _ => None,
            })
        };
        let chosen = if active {
            self.items
                .iter()
                .rev()
                .find_map(|item| match item {
                    AcpTimelineItem::Tool(call)
                        if call.subagent.as_deref() == Some(session_id)
                            && matches!(call.status, "in_progress" | "pending")
                            && !call.title.trim().is_empty() =>
                    {
                        Some(call.title.as_str())
                    }
                    AcpTimelineItem::Message(message)
                        if message.role == "agent"
                            && message.subagent.as_deref() == Some(session_id)
                            && !message.text.trim().is_empty() =>
                    {
                        Some(message.text.as_str())
                    }
                    _ => None,
                })
                .or_else(latest_tool)
        } else {
            latest_reply().or_else(latest_tool)
        };
        chosen.map(Self::clip_summary).unwrap_or_default()
    }

    /// The live summary of a child session: while active, the latest active
    /// tool title or agent reply tail; once settled, the latest reply tail
    /// (falling back to the latest tool title when there was no reply).
    pub fn subagent_summary(&self, session_id: &str) -> String {
        let state = match self.get(&subagent_item_id(session_id)) {
            Some(AcpTimelineItem::Subagent(entry)) => entry.state.as_deref(),
            _ => None,
        };
        self.subagent_summary_for(session_id, state)
    }

    /// Once the timeline is over its budget, drop the oldest items of finished
    /// turns until it is back at the low-water mark. Items of the active turn
    /// are never dropped; when they alone keep the timeline over budget, later
    /// calls find nothing to drop and return false until that turn ends.
    /// Returns whether anything was dropped; the caller then republishes the
    /// whole snapshot.
    pub fn trim(&mut self, active_turn: Option<&str>) -> bool {
        if self.weight <= self.budget && self.items.len() <= MAX_TIMELINE_ITEMS {
            return false;
        }
        let low_water = if self.weight > self.budget {
            self.budget / 100 * TRIM_LOW_WATER_PERCENT + self.budget % 100 * TRIM_LOW_WATER_PERCENT / 100
        } else {
            self.weight
        };
        let max_items = if self.items.len() > MAX_TIMELINE_ITEMS {
            MAX_TIMELINE_ITEMS * TRIM_LOW_WATER_PERCENT / 100
        } else {
            self.items.len()
        };
        // Keep approvals in place. Find the removable prefix first so an
        // oversized active turn costs only a check at its first item.
        let protected = |item: &AcpTimelineItem| {
            item.id() == TRIMMED_NOTICE_ID
                || matches!(item, AcpTimelineItem::Tool(call) if call.permission.is_some())
                || matches!(item, AcpTimelineItem::Access(access) if access.request_id.is_some())
                || matches!(item, AcpTimelineItem::Elicitation(form) if form.request_id.is_some())
        };
        let mut end = 0;
        let mut weight = self.weight;
        let mut dropped = 0;
        for item in &self.items {
            if (weight <= low_water && self.items.len() - dropped <= max_items) || (item.id() != TRIMMED_NOTICE_ID
                && active_turn.is_some_and(|turn| !turn.is_empty() && item.turn_id() == turn))
            {
                break;
            }
            end += 1;
            if !protected(item) {
                weight = weight.saturating_sub(item.weight());
                dropped += 1;
            }
        }
        if dropped == 0 {
            return false;
        }
        self.trimmed += self.items.extract_if(..end, |item| !protected(item)).count();
        self.weight = weight;
        let notice = AcpTimelineItem::Notice(AcpNotice {
            id: TRIMMED_NOTICE_ID.to_owned(),
            level: "info",
            code: "trimmed",
            text: format!("较早的 {} 项对话内容已省略", self.trimmed),
            turn_id: String::new(),
            source: "host",
            subagent: None,
            rule: None,
            profile: None,
        });
        if let Some(position) = self.items.iter().rposition(|item| item.id() == TRIMMED_NOTICE_ID) {
            self.weight = self.weight.saturating_sub(self.items[position].weight());
            self.items.remove(position);
        }
        self.weight += notice.weight();
        self.items.insert(0, notice);
        self.rebuild_index();
        self.round_agents.retain(|_, ids| {
            ids.retain(|id| self.id_index.contains_key(id));
            !ids.is_empty()
        });
        true
    }

    /// When a reattached SSH-hosted session replays history frames (`turn_id == ""`) right
    /// before `_cliora/turn { running: true }` opens a live turn id, stamp the trailing
    /// open user round's empty-turn items with that turn id so the process groups cleanly.
    pub fn adopt_trailing_empty_turn(&mut self, turn_id: &str) -> bool {
        if turn_id.is_empty() {
            return false;
        }
        let mut start: Option<usize> = None;
        for (index, item) in self.items.iter().enumerate().rev() {
            if matches!(item, AcpTimelineItem::Turn(_)) {
                break;
            }
            if matches!(item, AcpTimelineItem::Message(msg) if msg.role == "user" && msg.subagent.is_none()) {
                if item.turn_id().is_empty() {
                    start = Some(index);
                }
                break;
            }
        }
        let Some(from) = start else {
            return false;
        };
        let mut changed = false;
        for item in &mut self.items[from..] {
            if item.turn_id().is_empty() {
                *item.turn_id_mut() = turn_id.to_owned();
                changed = true;
            }
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_turn_markers_count_toward_the_history_budget() {
        let mut timeline = Timeline::default();
        timeline.items.extend((0..MAX_TIMELINE_ITEMS + 10).map(|index| {
            AcpTimelineItem::Turn(AcpTurnEnd {
                id: format!("end-{index}"),
                turn_id: format!("turn-{index}"),
                reason: "end_turn",
            })
        }));
        timeline.append_chunk("agent", Some("reply"), None, "running", "still streaming");
        assert!(timeline.trim(Some("running")));
        assert!(timeline.items().len() <= MAX_TIMELINE_ITEMS * TRIM_LOW_WATER_PERCENT / 100 + 1);
        assert_eq!(timeline.items().last().unwrap().id(), "reply");
        assert_eq!(timeline.items().first().unwrap().id(), TRIMMED_NOTICE_ID);
        assert!(!timeline.trim(Some("running")));
    }

    #[test]
    fn subagent_summary_tracks_active_tool_and_reply_and_settles_to_reply() {
        let mut timeline = Timeline::default();
        timeline.patch_subagent("child-1", None, "t1", &json!({ "title": "排查", "state": "running" }));
        assert!(timeline.refresh_subagent_summary("child-1").is_none());

        timeline.upsert_tool(
            Some("child-1"),
            "t1",
            &json!({ "toolCallId": "c1", "title": "读取日志", "kind": "read", "status": "in_progress" }),
            "工具调用",
        );
        let updated = timeline.refresh_subagent_summary("child-1").expect("运行中工具刷新摘要");
        assert_eq!(updated.summary, "读取日志");

        timeline.append_chunk("agent", Some("m1"), Some("child-1"), "t1", "已找到 2 处告警");
        let updated = timeline.refresh_subagent_summary("child-1").expect("子会话输出刷新摘要");
        assert_eq!(updated.summary, "已找到 2 处告警");

        timeline.upsert_tool(
            Some("child-1"),
            "t1",
            &json!({ "toolCallId": "c2", "title": "运行回归测试", "kind": "execute", "status": "in_progress" }),
            "工具调用",
        );
        let updated = timeline.refresh_subagent_summary("child-1").expect("新进行中工具刷新摘要");
        assert_eq!(updated.summary, "运行回归测试");

        // When settled to idle, summary prefers the latest agent reply over an unclosed tool.
        let settled = timeline.patch_subagent("child-1", None, "t1", &json!({ "state": "idle", "stopReason": "end_turn" }));
        assert_eq!(settled.summary, "已找到 2 处告警");
    }

    #[test]
    fn mcp_result_reported_only_in_raw_output_reads_as_the_call_output() {
        let mut timeline = Timeline::default();
        // Codex reports an MCP call's result only in `rawOutput`, with no `content`.
        timeline.upsert_tool(
            None,
            "t1",
            &json!({ "toolCallId": "m1", "title": "mcp.db.execute_sql", "kind": "execute", "status": "in_progress",
                "rawInput": { "server": "db", "tool": "execute_sql", "arguments": { "sql": "SELECT 1" } } }),
            "工具调用",
        );
        let call = timeline.upsert_tool(
            None,
            "t1",
            &json!({ "toolCallId": "m1", "status": "completed", "rawOutput": { "result": {
                "content": [{ "type": "text", "text": "id\n1" }, { "type": "image", "mimeType": "image/png", "data": "AAAA" }] }, "error": null } }),
            "工具调用",
        ).unwrap();
        assert!(call.content.is_empty());
        assert_eq!(call.output, Some(AcpToolOutput { text: "id\n1\n\n[image image/png]".into(), error: false, truncated: false }));

        // A failed MCP call reads as its error message; a tool-reported failure is marked too.
        let failed = timeline.upsert_tool_v2(
            None,
            "t1",
            &json!({ "toolCallId": "m2", "status": "failed", "rawOutput": { "result": null, "error": { "message": "unable to execute query" } } }),
            "工具调用",
            &mut |_, _| None,
        ).unwrap();
        assert_eq!(failed.output, Some(AcpToolOutput { text: "unable to execute query".into(), error: true, truncated: false }));
        let refused = timeline.upsert_tool(
            None,
            "t1",
            &json!({ "toolCallId": "m3", "rawOutput": { "content": [{ "type": "text", "text": "denied" }], "isError": true } }),
            "工具调用",
        ).unwrap();
        assert_eq!(refused.output.map(|output| (output.text, output.error)), Some(("denied".into(), true)));

        // Structured content without text, and any other value, read as JSON; v2 `null` clears.
        let structured = timeline.upsert_tool(
            None,
            "t1",
            &json!({ "toolCallId": "m4", "rawOutput": { "result": { "content": [], "structuredContent": { "rows": 2 } }, "error": null } }),
            "工具调用",
        ).unwrap();
        assert_eq!(structured.output.unwrap().text, "{\n  \"rows\": 2\n}");
        let cleared = timeline.upsert_tool_v2(None, "t1", &json!({ "toolCallId": "m4", "rawOutput": null }), "工具调用", &mut |_, _| None).unwrap();
        assert_eq!(cleared.output, None);
        let plain = timeline.upsert_tool(None, "t1", &json!({ "toolCallId": "m5", "rawOutput": "exit 0" }), "工具调用").unwrap();
        assert_eq!(plain.output.unwrap().text, "exit 0");
    }

    #[test]
    fn raw_output_is_bounded_and_not_kept_beside_the_calls_own_output() {
        let mut timeline = Timeline::default();
        // A page snapshot of megabytes keeps only its head, and says it was cut.
        let huge = "x".repeat(MAX_RAW_OUTPUT_CHARS * 50);
        let snapshot = timeline.upsert_tool(None, "t1", &json!({ "toolCallId": "s1", "rawOutput": { "result": { "content": [{ "type": "text", "text": huge }] }, "error": null } }), "工具调用").unwrap();
        let output = snapshot.output.unwrap();
        assert_eq!(output.text.chars().count(), MAX_RAW_OUTPUT_CHARS);
        assert!(output.truncated);
        let structured = timeline.upsert_tool(None, "t1", &json!({ "toolCallId": "s2", "rawOutput": { "rows": vec![json!({ "id": 1, "name": "row" }); 20_000] } }), "工具调用").unwrap();
        assert!(structured.output.unwrap().truncated);

        // A command whose content already holds its output keeps no second copy.
        let command = timeline.upsert_tool(None, "t1", &json!({ "toolCallId": "c1", "content": [{ "type": "content", "content": { "type": "text", "text": "built" } }], "rawOutput": { "stdout": "built", "exit_code": 0 } }), "工具调用").unwrap();
        assert!(!command.content.is_empty());
        assert_eq!(command.output, None);
        let terminal = timeline.upsert_tool_v2(None, "t1", &json!({ "toolCallId": "c2", "content": [{ "type": "terminal", "terminalId": "term-1" }], "rawOutput": { "exit_code": 0 } }), "工具调用", &mut |_, _| None).unwrap();
        assert_eq!(terminal.output, None);
    }

    #[test]
    fn set_message_keeps_sender_and_recipient_independently() {
        let mut timeline = Timeline::default();
        let sender_only = timeline.set_message("session", "s1", None, "t1", Some("发给子代理"), Some("root-1"), None);
        let AcpTimelineItem::Message(sender_only) = sender_only else { panic!("expected message") };
        assert_eq!(sender_only.sender.as_deref(), Some("root-1"));
        assert_eq!(sender_only.recipient, None);

        let recipient_only = timeline.set_message("session", "s2", None, "t1", Some("仅接收方"), None, Some("child-1"));
        let AcpTimelineItem::Message(recipient_only) = recipient_only else { panic!("expected message") };
        assert_eq!(recipient_only.sender, None);
        assert_eq!(recipient_only.recipient.as_deref(), Some("child-1"));

        // Later update adding recipient preserves the earlier sender.
        let merged = timeline.set_message("session", "s1", None, "t1", Some("更新正文"), None, Some("child-2"));
        let AcpTimelineItem::Message(merged) = merged else { panic!("expected message") };
        assert_eq!(merged.sender.as_deref(), Some("root-1"));
        assert_eq!(merged.recipient.as_deref(), Some("child-2"));
    }

    #[test]
    fn rekey_user_message_merges_existing_echo_and_preserves_attachments_and_weight() {
        let mut timeline = Timeline::default();
        timeline.upsert(AcpTimelineItem::Message(AcpMessage {
            id: "turn-1-user".into(),
            role: "user",
            text: "请看图".into(),
            truncated: false,
            turn_id: "turn-1".into(),
            subagent: None,
            attachments: vec![AcpAttachmentLabel { kind: "image", name: "image/png".into(), delivery: None }],
            sender: None,
            recipient: None,
            protocol_bound: false,
            steer_confirmed: false,
            cursor: None,
        }));
        timeline.append_chunk("user", Some("u-1"), None, "turn-1", "请看图（回显）");
        assert_eq!(timeline.items().len(), 2);

        let (final_id, changed) = timeline.rekey_user_message("turn-1-user", "u-1");
        assert_eq!(final_id, "u-1");
        assert!(changed);
        assert_eq!(timeline.items().len(), 1);
        let AcpTimelineItem::Message(user) = &timeline.items()[0] else { panic!("expected user message") };
        assert_eq!(user.id, "u-1");
        assert_eq!(user.text, "请看图");
        assert_eq!(user.attachments.len(), 1);
        assert_eq!(timeline.weight(), timeline.items()[0].weight());

        // Must never merge a user message into a non-user item sharing the target id.
        timeline.append_chunk("agent", Some("a-1"), None, "turn-2", "回复");
        timeline.upsert(AcpTimelineItem::Message(AcpMessage {
            id: "turn-2-user".into(),
            role: "user",
            text: "第二问".into(),
            truncated: false,
            turn_id: "turn-2".into(),
            subagent: None,
            attachments: Vec::new(),
            sender: None,
            recipient: None,
            protocol_bound: false,
            steer_confirmed: false,
            cursor: None,
        }));
        let (kept, changed) = timeline.rekey_user_message("turn-2-user", "a-1");
        assert_eq!(kept, "turn-2-user");
        assert!(!changed);
        assert_eq!(timeline.items().len(), 3);
    }

    #[test]
    fn duplicate_agent_replies_in_same_round_deduplicate_without_merging_distinct_turns() {
        let mut timeline = Timeline::default();
        let questions = "关于「零存留」的具体行为，您希望采用哪种模式？\n- [1] (Recommended) 仅内存保留\n- [2] 立即清理";
        timeline.append_chunk("user", Some("u1"), None, "turn-1", "请帮我梳理方案");
        let first = timeline.append_chunk("agent", None, None, "turn-1", questions);
        assert_eq!(first.text, questions);

        // 1) Verbatim re-delivery onto the exact same auto-ID message does not double the text.
        let same_msg_dup = timeline.append_chunk("agent", None, None, "turn-1", questions);
        assert!(same_msg_dup.text.is_empty());
        assert!(!same_msg_dup.collapsed_duplicate);

        // 2) Turn end followed by a single-chunk out-of-turn duplicate is ignored at ingestion.
        timeline.upsert(AcpTimelineItem::Turn(AcpTurnEnd {
            id: "turn-1-end".into(),
            turn_id: "turn-1".into(),
            reason: "end_turn",
        }));
        let single_after_end = timeline.append_chunk("agent", None, None, "", questions);
        assert!(single_after_end.text.is_empty());
        assert!(!single_after_end.collapsed_duplicate);
        assert_eq!(
            timeline.items().iter().filter(|item| matches!(item, AcpTimelineItem::Message(m) if m.role == "agent")).count(),
            1
        );

        // 3) Multi-chunk streamed duplicate collapses once its full text matches the prior reply.
        let split_at = questions.find('\n').unwrap();
        let part1 = timeline.append_chunk("agent", Some("dup-stream"), None, "", &questions[..split_at]);
        assert!(!part1.text.is_empty());
        let part2 = timeline.append_chunk("agent", Some("dup-stream"), None, "", &questions[split_at..]);
        assert!(part2.text.is_empty());
        assert!(part2.collapsed_duplicate);
        assert_eq!(
            timeline.items().iter().filter(|item| matches!(item, AcpTimelineItem::Message(m) if m.role == "agent")).count(),
            1
        );

        // 4) A new user turn resets the round, so an identical reply in turn 2 is preserved.
        timeline.append_chunk("user", Some("u2"), None, "turn-2", "再说一遍");
        let second_turn = timeline.append_chunk("agent", None, None, "turn-2", questions);
        assert_eq!(second_turn.text, questions);
        assert_eq!(
            timeline.items().iter().filter(|item| matches!(item, AcpTimelineItem::Message(m) if m.role == "agent")).count(),
            2
        );
    }

    #[test]
    fn adopt_auto_message_merges_named_whole_message_in_place() {
        let mut timeline = Timeline::default();
        timeline.append_chunk("user", Some("u1"), None, "turn-1", "你好");
        let streamed = timeline.append_chunk("agent", None, None, "turn-1", "前半段");
        let adopted = timeline.adopt_auto_message("agent", "srv-msg-1", None, Some("前半段，以及完整后半段"));
        assert_eq!(adopted.as_deref(), Some(streamed.id.as_str()));
        let replaced = timeline.set_message("agent", "srv-msg-1", None, "turn-1", Some("前半段，以及完整后半段"), None, None);
        assert_eq!(replaced.id(), "srv-msg-1");
        let agents: Vec<_> = timeline
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Message(m) if m.role == "agent" => Some(m),
                _ => None,
            })
            .collect();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "srv-msg-1");
        assert_eq!(agents[0].text, "前半段，以及完整后半段");
    }

    #[test]
    fn settle_running_compactions_respects_scope_and_preserves_terminal_states() {
        let mut timeline = Timeline::default();
        timeline.upsert_compaction(None, "turn-1", "c-root-run", Some("running"), None, Some(1200));
        timeline.upsert_compaction(None, "turn-1", "c-root-fail", Some("failed"), Some("boom"), None);
        timeline.upsert_compaction(Some("child-1"), "turn-1", "c-child-run", Some("running"), None, Some(400));

        assert!(timeline.has_running_compaction(None));
        assert!(timeline.has_running_compaction(Some("child-1")));

        let root_settled = timeline.settle_running_compactions(None, "completed");
        assert_eq!(root_settled.len(), 1);
        assert_eq!(root_settled[0].compaction_id, "c-root-run");
        assert_eq!(root_settled[0].status, "completed");
        assert_eq!(root_settled[0].progress, Some(1200));
        assert!(!timeline.has_running_compaction(None));
        // Already-failed root item and child running item must stay untouched.
        assert!(timeline.has_running_compaction(Some("child-1")));
        assert!(timeline.items().iter().any(|item| matches!(
            item,
            AcpTimelineItem::Compaction(c) if c.compaction_id == "c-root-fail" && c.status == "failed"
        )));

        // Re-running on root is a no-op.
        assert!(timeline.settle_running_compactions(None, "cancelled").is_empty());

        // Settle-all finishes remaining child compactions.
        let all_settled = timeline.settle_all_running_compactions("cancelled");
        assert_eq!(all_settled.len(), 1);
        assert_eq!(all_settled[0].compaction_id, "c-child-run");
        assert_eq!(all_settled[0].status, "cancelled");
        assert!(!timeline.has_running_compaction(Some("child-1")));
    }

    #[test]
    fn id_index_stays_exact_across_upsert_remove_rekey_and_trim() {
        let mut timeline = Timeline::new(200);
        for i in 0..40 {
            timeline.upsert(AcpTimelineItem::Message(AcpMessage {
                id: format!("m-{i}"),
                role: if i % 2 == 0 { "user" } else { "agent" },
                text: format!("payload-{i}-abcdef"),
                truncated: false,
                turn_id: format!("t-{}", i / 2),
                subagent: None,
                attachments: Vec::new(),
                sender: None,
                recipient: None,
                protocol_bound: false,
                steer_confirmed: false,
                cursor: None,
            }));
        }
        assert_eq!(timeline.id_index.len(), timeline.items().len());
        assert_eq!(timeline.position("m-15"), Some(15));
        assert!(timeline.remove("m-10"));
        assert_eq!(timeline.id_index.len(), timeline.items().len());
        assert_eq!(timeline.position("m-10"), None);
        assert_eq!(timeline.position("m-15"), Some(14));
        assert_eq!(timeline.rekey("m-15", "m-15-renamed"), "m-15-renamed");
        assert_eq!(timeline.position("m-15"), None);
        assert_eq!(timeline.position("m-15-renamed"), Some(14));
        assert!(timeline.trim(Some("t-19")));
        assert_eq!(timeline.id_index.len(), timeline.items().len());
        for (idx, item) in timeline.items().iter().enumerate() {
            assert_eq!(timeline.id_index.get(item.id()), Some(&idx));
        }
    }

    #[test]
    fn active_turn_streaming_skips_mid_stream_dup_scan_and_collapses_at_turn_end() {
        let mut timeline = Timeline::default();
        let reply = "这是一段足够长的实质性回复内容，用于验证流式续写跳过逐分片扫描并在轮次收口去重。";
        timeline.append_chunk("user", Some("u1"), None, "turn-1", "请总结");
        let first = timeline.append_chunk("agent", Some("a1"), None, "turn-1", reply);
        assert_eq!(first.text, reply);

        // During active turn-1, a second streamed agent message with a different id
        // does not scan/collapse on continuation chunks mid-stream.
        let split = reply.char_indices().nth(12).unwrap().0;
        let c1 = timeline.append_chunk("agent", Some("a2"), None, "turn-1", &reply[..split]);
        assert!(!c1.collapsed_duplicate);
        let c2 = timeline.append_chunk("agent", Some("a2"), None, "turn-1", &reply[split..]);
        assert!(!c2.collapsed_duplicate);
        assert_eq!(
            timeline.items().iter().filter(|item| matches!(item, AcpTimelineItem::Message(m) if m.role == "agent")).count(),
            2
        );

        // Turn-end settlement collapses the duplicate once while keeping order and the original reply.
        assert!(timeline.collapse_round_duplicates(None));
        assert!(!timeline.collapse_round_duplicates(None));
        let agents: Vec<_> = timeline
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Message(m) if m.role == "agent" => Some(m.id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(agents, vec!["a1"]);
        assert_eq!(timeline.id_index.len(), timeline.items().len());
    }

    #[test]
    fn subagent_multi_chunk_duplicate_during_active_turn_collapses_at_settlement() {
        let mut timeline = Timeline::default();
        let reply = "子代理分析完成：已在 src/main.rs 定位到 2 处潜在竞态并给出修复建议。";
        timeline.append_chunk("user", Some("u1"), None, "turn-1", "检查竞态");
        timeline.append_chunk("agent", Some("sub-a1"), Some("child-1"), "turn-1", reply);
        let split = reply.char_indices().nth(10).unwrap().0;
        timeline.append_chunk("agent", Some("sub-a2"), Some("child-1"), "turn-1", &reply[..split]);
        timeline.append_chunk("agent", Some("sub-a2"), Some("child-1"), "turn-1", &reply[split..]);
        assert!(timeline.collapse_round_duplicates(Some("child-1")));
        let sub_agents: Vec<_> = timeline
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Message(m) if m.role == "agent" && m.subagent.as_deref() == Some("child-1") => {
                    Some(m.id.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(sub_agents, vec!["child-1::sub-a1"]);
    }
}
