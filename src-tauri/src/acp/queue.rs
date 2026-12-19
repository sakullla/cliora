//! Prompts waiting for a conversation's running turn to end, plus mid-turn steering (R11).
//!
//! The queue belongs to whoever owns the turn, not to a view: a local
//! conversation's queue lives in this host and is kept with the restore record,
//! so a restart brings it back; an SSH conversation's queue lives in the remote
//! session kernel (`acp_owner.py`), which sends the next prompt itself when a
//! turn ends, also while no desktop is attached. This host then only mirrors it
//! and forwards the person's edits.
//!
//! Two clear submission intents are distinguished:
//! - **Queue (`QueueIntent::Queue`)**: waits for the running turn to finish normally.
//! - **Steer (`QueueIntent::Steer`)**: mid-turn course correction. When the agent
//!   advertises native mid-turn steering (`sessionCapabilities.steer`), Cliora injects
//!   the steering prompt via `session/steer` at the next step boundary without cancelling
//!   the running turn. When unsupported, Cliora transparently performs a safe interrupt
//!   (`session/cancel`) followed immediately by sending the steering prompt.
//!
//! Safety invariant: if any permission approval, out-of-directory access approval,
//! elicitation, or `AskUserQuestion` is pending, Steer MUST NEVER bypass, withdraw,
//! cancel, or auto-approve it. The steer item stays safely parked at the head of the
//! queue until the pending approval is resolved by the user.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::prompt::AcpAttachment;
use super::protocol::WireVersion;
use super::{guard, protocol, timeline, AcpAttachmentLabel, AcpMessage, AcpTimelineItem, AcpUpdate, Session};

/// The most prompts one conversation keeps waiting.
pub const MAX_ITEMS: usize = 50;
/// The most text one waiting prompt keeps.
const MAX_TEXT: usize = 200_000;
/// The largest serialized queue: it travels as one frame to the remote kernel
/// and is stored as one restore value.
const MAX_BYTES: usize = 24 * 1024 * 1024;

/// Whether a queued prompt waits for the turn to end or steers mid-turn.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QueueIntent {
    /// Wait for the current turn to complete naturally before sending.
    #[default]
    Queue,
    /// Mid-turn steering: native step-boundary injection when supported, or safe
    /// interrupt & immediate follow-up when unsupported.
    Steer,
}

/// How mid-turn steering is delivered for this session's negotiated capabilities.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SteerMode {
    /// Agent explicitly advertised native mid-turn steering (`session/steer`).
    Native,
    /// Agent does not advertise native steering; falls back to safe interrupt & resend.
    #[default]
    InterruptFallback,
}

/// How one attachment of a waiting prompt is shown: its kind and a name.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedAttachment {
    /// image, audio or file.
    pub kind: String,
    pub name: String,
}

/// One waiting prompt with what it is sent with.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPrompt {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<AcpAttachment>,
    #[serde(default)]
    pub labels: Vec<QueuedAttachment>,
    /// "Send now" / Steer: prioritized at the head of the queue.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub immediate: bool,
    /// Explicit intent (`queue` vs `steer`). Synchronized with `immediate` for
    /// backwards compatibility with older restore records and remote kernels.
    #[serde(default)]
    pub intent: QueueIntent,
    /// Its row is open in an editor: it keeps its place and the queue waits.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub editing: bool,
}

impl QueuedPrompt {
    /// Returns true if this item represents a mid-turn steer (either via explicit
    /// `intent: Steer` or legacy `immediate: true`).
    pub fn is_steer(&self) -> bool {
        self.intent == QueueIntent::Steer || self.immediate
    }

    fn effective_intent(&self) -> QueueIntent {
        if self.is_steer() { QueueIntent::Steer } else { QueueIntent::Queue }
    }
}

/// A whole queue: the waiting prompts, whether it waits for the person, and why
/// the head could not be sent.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueState {
    #[serde(default)]
    pub items: Vec<QueuedPrompt>,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub error: String,
}

/// One waiting prompt as a view shows it: no attachment bytes, no prepared
/// parameters.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedView {
    pub id: String,
    pub text: String,
    pub attachments: Vec<QueuedAttachment>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub immediate: bool,
    pub intent: QueueIntent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steer_mode: Option<SteerMode>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub blocked_by_pending: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub editing: bool,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpQueue {
    pub items: Vec<QueuedView>,
    pub paused: bool,
    pub error: String,
}

impl QueueState {
    pub fn view(&self) -> AcpQueue {
        self.view_with(SteerMode::InterruptFallback, false)
    }

    pub fn view_with(&self, steer_mode: SteerMode, blocked_by_pending: bool) -> AcpQueue {
        AcpQueue {
            items: self
                .items
                .iter()
                .map(|item| {
                    let is_steer = item.is_steer();
                    QueuedView {
                        id: item.id.clone(),
                        text: item.text.clone(),
                        attachments: item.labels.clone(),
                        immediate: is_steer,
                        intent: item.effective_intent(),
                        steer_mode: is_steer.then_some(steer_mode),
                        blocked_by_pending: is_steer && blocked_by_pending,
                        editing: item.editing,
                    }
                })
                .collect(),
            paused: self.paused,
            error: self.error.clone(),
        }
    }

    /// A queue brought back by a restore waits for the person: the turn it
    /// waited for ended with the app, and nothing goes out unasked.
    pub fn restored(mut self) -> Self {
        for item in &mut self.items {
            item.immediate = false;
            item.intent = QueueIntent::Queue;
            item.editing = false;
        }
        if !self.items.is_empty() {
            self.paused = true;
        }
        self
    }

    fn pause(&mut self) {
        self.paused = true;
        for item in &mut self.items {
            item.immediate = false;
            item.intent = QueueIntent::Queue;
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GuidePrompt {
    Draft {
        text: String,
        #[serde(default)]
        attachments: Vec<AcpAttachment>,
        #[serde(default)]
        labels: Vec<QueuedAttachment>,
    },
    Queued { id: String },
}

/// One change the person makes to the queue.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QueueOp {
    /// The caller has selected a specific mode for this turn only.
    Guide { turn_id: String, interrupt: bool, prompt: GuidePrompt },
    /// Add a prompt at the end (Queue), or, when `immediate` is true, at the front as a Steer.
    Add {
        text: String,
        #[serde(default)]
        attachments: Vec<AcpAttachment>,
        #[serde(default)]
        labels: Vec<QueuedAttachment>,
        #[serde(default)]
        immediate: bool,
    },
    /// Add a mid-turn Steer prompt explicitly at the head of the queue.
    AddSteer {
        text: String,
        #[serde(default)]
        attachments: Vec<AcpAttachment>,
        #[serde(default)]
        labels: Vec<QueuedAttachment>,
    },
    /// Save an edited prompt's text where it stands.
    Update { id: String, text: String },
    /// Open one row's editor (closing any other), or close it with `None`.
    Edit { id: Option<String> },
    /// Move one prompt earlier (-1) or later (+1).
    Move { id: String, delta: i32 },
    /// Take one prompt out (to delete it or to edit it in the input).
    Remove { id: String },
    /// Legacy alias for promoting one prompt to head as an immediate steer.
    SendNow { id: String },
    /// Promote an existing queued prompt to mid-turn Steer at the head of the queue.
    Steer { id: String },
    Pause,
    Resume,
}

impl QueueOp {
    fn is_steer_trigger(&self) -> bool {
        match self {
            QueueOp::Add { immediate, .. } => *immediate,
            QueueOp::AddSteer { .. } | QueueOp::SendNow { .. } | QueueOp::Steer { .. } => true,
            _ => false,
        }
    }
}

/// What a queue does when a turn ends or the session falls idle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Send,
    Pause,
    Wait,
}

/// Outcome of evaluating a mid-turn Steer request against the live session state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SteerAction {
    /// A permission approval, access prompt, elicitation, or AskUserQuestion is open.
    /// NEVER bypass, cancel, or auto-approve it: keep the steer item held at the head.
    HoldForPendingApproval,
    /// Agent supports native steering and no approval is pending: inject mid-turn via
    /// `session/steer` without cancelling the running turn.
    NativeInject,
    /// Agent does not support native steering and no approval is pending: safely cancel
    /// the running turn so `after_turn("cancelled")` dispatches the steer item next.
    SafeInterruptThenSend,
    /// No turn is active and no approval is pending: dispatch as a normal turn immediately.
    DispatchIdle,
    /// Head is absent, not a steer item, or currently open for editing.
    Wait,
}

/// Pure decision function for mid-turn steering (R11).
pub fn evaluate_steer(
    state: &QueueState,
    turn_active: bool,
    has_pending_approval: bool,
    native_steer_supported: bool,
) -> SteerAction {
    let Some(head) = state.items.first() else {
        return SteerAction::Wait;
    };
    if !head.is_steer() || head.editing {
        return SteerAction::Wait;
    }
    if has_pending_approval {
        return SteerAction::HoldForPendingApproval;
    }
    if !turn_active {
        return SteerAction::DispatchIdle;
    }
    if native_steer_supported {
        SteerAction::NativeInject
    } else {
        SteerAction::SafeInterruptThenSend
    }
}

/// The rule for a turn that just ended (see the module comment).
pub fn after_turn(state: &QueueState, reason: &str) -> Decision {
    let Some(head) = state.items.first() else { return Decision::Wait };
    match reason {
        "end_turn" => ready(state),
        "cancelled" if head.is_steer() => if head.editing { Decision::Wait } else { Decision::Send },
        _ if state.paused && !head.is_steer() => Decision::Wait,
        _ => Decision::Pause,
    }
}

/// Whether an idle session sends its head now.
pub fn ready(state: &QueueState) -> Decision {
    match state.items.first() {
        Some(head) if head.editing => Decision::Wait,
        Some(head) if !state.paused || head.is_steer() => Decision::Send,
        _ => Decision::Wait,
    }
}

/// Whether an idle session with pending approval state may send its head now.
pub fn ready_with_pending(state: &QueueState, has_pending_approval: bool) -> Decision {
    if has_pending_approval {
        return Decision::Wait;
    }
    ready(state)
}

static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn new_id() -> String {
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis()).unwrap_or(0);
    format!("queued-{millis:x}-{}", NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

fn without_immediate(items: &mut [QueuedPrompt]) {
    for item in items {
        item.immediate = false;
        item.intent = QueueIntent::Queue;
    }
}

fn promote_to_steer(state: &mut QueueState, id: &str) {
    let Some(index) = state.items.iter().position(|item| item.id == id) else { return };
    let mut item = state.items.remove(index);
    item.editing = false;
    item.immediate = true;
    item.intent = QueueIntent::Steer;
    without_immediate(&mut state.items);
    state.items.insert(0, item);
}

fn validate_queued_prompt(text: &str, attachments: &[AcpAttachment]) -> Result<(), String> {
    if text.trim().is_empty() && attachments.is_empty() {
        return Err("提示词为空".into());
    }
    if text.chars().nth(MAX_TEXT).is_some() {
        return Err(format!("排队消息最多 {MAX_TEXT} 个字符，请缩短后重试"));
    }
    Ok(())
}

/// Apply one change to a queue. Returns the prompt a `Remove` took out.
pub fn apply(state: &mut QueueState, op: QueueOp) -> Result<Option<QueuedPrompt>, String> {
    match op {
        QueueOp::Guide { .. } => return Err("中途操作需要校验当前轮次".into()),
        QueueOp::Add { text, attachments, labels, immediate } => {
            validate_queued_prompt(&text, &attachments)?;
            if state.items.len() >= MAX_ITEMS {
                return Err(format!("最多排队 {MAX_ITEMS} 条消息"));
            }
            let resolved_intent = if immediate { QueueIntent::Steer } else { QueueIntent::Queue };
            let item = QueuedPrompt {
                id: new_id(),
                text,
                attachments,
                labels,
                immediate,
                intent: resolved_intent,
                editing: false,
            };
            if immediate {
                without_immediate(&mut state.items);
                state.items.insert(0, item);
            } else {
                state.items.push(item);
            }
        }
        QueueOp::AddSteer { text, attachments, labels } => {
            validate_queued_prompt(&text, &attachments)?;
            if state.items.len() >= MAX_ITEMS {
                return Err(format!("最多排队 {MAX_ITEMS} 条消息"));
            }
            let item = QueuedPrompt {
                id: new_id(),
                text,
                attachments,
                labels,
                immediate: true,
                intent: QueueIntent::Steer,
                editing: false,
            };
            without_immediate(&mut state.items);
            state.items.insert(0, item);
        }
        QueueOp::Update { id, text } => {
            let item = state.items.iter_mut().find(|item| item.id == id).ok_or("这条排队消息已不在队列中")?;
            validate_queued_prompt(&text, &item.attachments)?;
            item.text = text;
            item.editing = false;
        }
        QueueOp::Edit { id } => {
            for item in &mut state.items {
                item.editing = id.as_deref() == Some(item.id.as_str());
            }
        }
        QueueOp::Move { id, delta } => {
            let Some(index) = state.items.iter().position(|item| item.id == id) else { return Ok(None) };
            let target = index as i64 + i64::from(delta.signum());
            if target >= 0 && (target as usize) < state.items.len() {
                let item = state.items.remove(index);
                state.items.insert(target as usize, item);
            }
        }
        QueueOp::Remove { id } => {
            let Some(index) = state.items.iter().position(|item| item.id == id) else { return Ok(None) };
            let mut item = state.items.remove(index);
            item.editing = false;
            item.immediate = false;
            item.intent = QueueIntent::Queue;
            if state.items.is_empty() {
                *state = QueueState::default();
            }
            return Ok(Some(item));
        }
        QueueOp::SendNow { id } | QueueOp::Steer { id } => {
            promote_to_steer(state, &id);
        }
        QueueOp::Pause => state.pause(),
        QueueOp::Resume => {
            state.paused = false;
            state.error.clear();
        }
    }
    Ok(None)
}

fn checked_size(state: &QueueState) -> Result<(), String> {
    let size = serde_json::to_vec(state).map(|bytes| bytes.len()).unwrap_or(usize::MAX);
    if size > MAX_BYTES { Err("排队消息（含附件）过大，请减少图片或拆成多条".into()) } else { Ok(()) }
}

/// What the person may do through the view: one change, and the prompt a
/// removal took out (with its attachments, so it can go back into the input).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueChange {
    pub queue: AcpQueue,
    pub taken: Option<TakenPrompt>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakenPrompt {
    pub id: String,
    pub text: String,
    pub attachments: Vec<AcpAttachment>,
    pub labels: Vec<QueuedAttachment>,
}

type Sink = Box<dyn Fn(&str, &QueueState) + Send + Sync>;
static SINK: std::sync::OnceLock<Sink> = std::sync::OnceLock::new();

/// Where a local queue is kept between runs (the restore record).
pub fn install_sink(sink: Sink) {
    let _ = SINK.set(sink);
}

impl Session {
    fn remote_queue(&self) -> bool {
        self.ssh_owner.is_some()
    }

    fn has_pending_approval(&self) -> bool {
        !self.pending_ids().is_empty() || *guard(&self.state) == "waiting_permission"
    }

    fn native_steer_supported(&self) -> bool {
        guard(&self.agent).session_capabilities.steer
    }

    fn steer_mode(&self) -> SteerMode {
        if self.native_steer_supported() {
            SteerMode::Native
        } else {
            SteerMode::InterruptFallback
        }
    }

    pub(super) fn queue_view(&self) -> AcpQueue {
        let steer_mode = self.steer_mode();
        let blocked = self.has_pending_approval();
        let queue = guard(&self.queue).clone();
        queue.view_with(steer_mode, blocked)
    }

    /// Snapshot-safe queue view using already-read `native_steer` and `has_pending`
    /// flags so callers holding other guards never re-acquire `agent`, `state`, or
    /// pending mutexes inside a struct literal.
    pub(super) fn queue_view_for(&self, native_steer: bool, has_pending: bool) -> AcpQueue {
        let steer_mode = if native_steer { SteerMode::Native } else { SteerMode::InterruptFallback };
        let queue = guard(&self.queue).clone();
        queue.view_with(steer_mode, has_pending)
    }

    /// Emit the updated queue view while `self.order()` is already held (e.g. inside `emit_pending`).
    pub(super) fn emit_queue_view_ordered(&self) {
        let state = guard(&self.queue).clone();
        if !state.items.is_empty() {
            let steer_mode = self.steer_mode();
            let blocked = self.has_pending_approval();
            self.emit_update(AcpUpdate::Queue {
                queue: state.view_with(steer_mode, blocked),
            });
        }
    }

    fn queue_changed(&self, state: &QueueState) {
        if !self.remote_queue() {
            if let Some(sink) = SINK.get() {
                sink(&self.id, state);
            }
        }
        self.emit_update(AcpUpdate::Queue {
            queue: state.view_with(self.steer_mode(), self.has_pending_approval()),
        });
    }

    /// Replace the queue (a restore, or the remote kernel's own report).
    pub(super) fn set_queue(&self, state: QueueState) {
        let _order = self.order();
        {
            let mut queue = guard(&self.queue);
            *queue = state.clone();
        }
        self.queue_changed(&state);
    }

    /// The prepared prompt a remote kernel sends for this text and these
    /// attachments. Files are resolved now, while the person is here to approve
    /// one outside the session directory.
    fn prepared_params(&self, text: &str, attachments: &[AcpAttachment]) -> Result<Value, String> {
        self.check_attachments(attachments)?;
        let (blocks, _) = self.prompt_blocks(text, attachments)?;
        let native = guard(&self.native_session_id).clone().ok_or("会话尚未建立，请先完成登录或等待连接")?;
        Ok(match self.version() {
            WireVersion::V1 => protocol::v1::prompt(&native, &blocks),
            WireVersion::V2 => protocol::v2::prompt(&native, &blocks, None),
        })
    }

    /// One change the person made. A local queue changes here and may inject a
    /// native steer or send its head at once; a remote one is changed by its
    /// kernel, which answers with the whole queue.
    pub(super) fn queue_apply(self: &Arc<Self>, op: QueueOp) -> Result<QueueChange, String> {
        if let QueueOp::Guide { turn_id, interrupt, prompt } = op {
            return self.guide_turn(&turn_id, interrupt, prompt);
        }
        if self.remote_queue() {
            return self.remote_queue_apply(op);
        }
        let is_steer_op = op.is_steer_trigger();
        let taken = {
            let _order = self.order();
            let mut next = guard(&self.queue).clone();
            let taken = apply(&mut next, op)?;
            checked_size(&next)?;
            *guard(&self.queue) = next.clone();
            self.queue_changed(&next);
            taken
        };
        if is_steer_op {
            self.queue_handle_steer();
        } else {
            self.queue_kick();
        }
        Ok(QueueChange { queue: self.queue_view(), taken: taken.map(taken_prompt) })
    }

    fn remote_queue_apply(self: &Arc<Self>, op: QueueOp) -> Result<QueueChange, String> {
        let wire = match &op {
            QueueOp::Guide { .. } => return Err("远端会话请使用排队发送".into()),
            QueueOp::Add { text, attachments, labels, immediate } => {
                let params = self.prepared_params(text, attachments)?;
                let mut probe = guard(&self.queue).clone();
                apply(&mut probe, op.clone())?;
                checked_size(&probe)?;
                json!({ "op": "add", "item": {
                    "id": new_id(), "text": text,
                    "attachments": attachments, "labels": labels, "immediate": immediate,
                    "intent": if *immediate { "steer" } else { "queue" },
                    "params": params,
                }})
            }
            QueueOp::AddSteer { text, attachments, labels } => {
                let params = self.prepared_params(text, attachments)?;
                let mut probe = guard(&self.queue).clone();
                apply(&mut probe, op.clone())?;
                checked_size(&probe)?;
                json!({ "op": "add", "item": {
                    "id": new_id(), "text": text,
                    "attachments": attachments, "labels": labels, "immediate": true,
                    "intent": "steer",
                    "params": params,
                }})
            }
            QueueOp::Update { id, text } => {
                let attachments = guard(&self.queue).items.iter().find(|item| &item.id == id)
                    .map(|item| item.attachments.clone()).ok_or("这条排队消息已不在队列中")?;
                validate_queued_prompt(text, &attachments)?;
                let params = self.prepared_params(text, &attachments)?;
                json!({ "op": "update", "id": id, "text": text, "params": params })
            }
            QueueOp::Edit { id } => json!({ "op": "edit", "id": id }),
            QueueOp::Move { id, delta } => json!({ "op": "move", "id": id, "delta": delta.signum() }),
            QueueOp::Remove { id } => json!({ "op": "remove", "id": id }),
            QueueOp::SendNow { id } | QueueOp::Steer { id } => json!({ "op": "sendNow", "id": id }),
            QueueOp::Pause => json!({ "op": "pause" }),
            QueueOp::Resume => json!({ "op": "resume" }),
        };
        let mut reply = self.request("_cliora/queue", wire)?;
        let taken = reply.get_mut("taken").map(Value::take).filter(|value| !value.is_null())
            .and_then(|value| serde_json::from_value::<QueuedPrompt>(value).ok());
        Ok(QueueChange { queue: self.queue_view(), taken: taken.map(taken_prompt) })
    }

    /// Commit the prompt and claim the exact turn together. A second cancel IPC
    /// from a disconnected client could otherwise interrupt a later prompt.
    fn guide_turn(self: &Arc<Self>, target: &str, interrupt: bool, prompt: GuidePrompt) -> Result<QueueChange, String> {
        if self.remote_queue() {
            return Err("远端会话请使用排队发送".into());
        }
        // File resolution, decoding media and sizing the proposed queue must
        // not block turn completion, approval registration or queue edits.
        let previous = guard(&self.queue).clone();
        let mut next = previous.clone();
        let op = match prompt {
            GuidePrompt::Draft { text, attachments, labels } => {
                QueueOp::AddSteer { text, attachments, labels }
            }
            GuidePrompt::Queued { id } => {
                if !next.items.iter().any(|item| item.id == id && !item.editing) {
                    return Err("排队消息已变更，请刷新后重试".into());
                }
                QueueOp::Steer { id }
            }
        };
        apply(&mut next, op)?;
        let head = next.items.first().ok_or("找不到排队消息")?;
        validate_queued_prompt(&head.text, &head.attachments)?;
        self.preflight_guide_attachments(&head.attachments)?;
        checked_size(&next)?;
        let committed = next.clone();

        let native = {
            let _order = self.order();
            if *guard(&self.queue) != previous {
                return Err("排队消息已变更，请刷新后重试".into());
            }
            let native = guard(&self.native_session_id).clone().ok_or("会话尚未连接")?;
            let running = *guard(&self.state) == "running";
            let supports_native = self.native_steer_supported();
            {
                let mut slot = guard(&self.turn);
                let turn = slot.as_mut().ok_or("当前轮次已结束")?;
                let live = running && !turn.cancel_requested && turn.phase == super::TurnPhase::Sent;
                // Access and form requests register while holding this same
                // turn lock. Do not accept an interrupt based on an older view.
                check_guide(target, &turn.id, live, self.has_pending_approval(), supports_native, interrupt)?;
                if interrupt {
                    turn.cancel_requested = true;
                }
                *guard(&self.queue) = committed;
            }
            if interrupt {
                *guard(&self.state) = "stopping";
                *guard(&self.stopping_since) = Some(super::now_epoch_ms());
                self.publish_status();
            }
            self.queue_changed(&next);
            native
        };
        if interrupt && self.current_turn_id() == target {
            let params = match self.version() {
                WireVersion::V1 => protocol::v1::cancel(&native),
                WireVersion::V2 => protocol::v2::cancel(&native),
            };
            let frame = json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": params });
            if let Err(error) = self.write_for_turn(&frame, Some(target)) {
                // The prompt is already durable. Report the failure on the
                // queue instead of inviting a second, duplicate submission.
                let _order = self.order();
                if self.current_turn_id() != target {
                    return Ok(QueueChange { queue: self.queue_view(), taken: None });
                }
                let mut queue = guard(&self.queue);
                queue.pause();
                queue.error = error;
                let state = queue.clone();
                drop(queue);
                self.queue_changed(&state);
            }
        } else if !interrupt {
            self.queue_dispatch_native_steer(Some(target.to_owned()));
        }
        Ok(QueueChange { queue: self.queue_view(), taken: None })
    }

    /// The kernel reported its queue (it sent a prompt or paused).
    pub(super) fn remote_queue_report(&self, params: Value) -> Result<(), String> {
        let state = serde_json::from_value::<QueueState>(params)
            .map_err(|_| "远端会话内核返回的队列无法读取".to_owned())?;
        self.set_queue(state);
        Ok(())
    }

    /// A local turn ended: send the head, pause, or wait.
    pub(super) fn queue_after_turn(self: &Arc<Self>, reason: &str) {
        if self.remote_queue() {
            return;
        }
        if self.has_pending_approval() {
            return;
        }
        let decision = after_turn(&guard(&self.queue), reason);
        match decision {
            Decision::Pause => self.queue_pause(),
            Decision::Send => self.queue_dispatch(),
            Decision::Wait => {}
        }
    }

    /// A login is needed: a local queue waits for the person.
    pub(super) fn queue_pause(&self) {
        if self.remote_queue() {
            return;
        }
        let _order = self.order();
        let mut queue = guard(&self.queue);
        if queue.items.is_empty() || (queue.paused && !queue.items.iter().any(QueuedPrompt::is_steer)) {
            return;
        }
        queue.pause();
        let state = queue.clone();
        drop(queue);
        self.queue_changed(&state);
    }

    /// Evaluate and execute a pending Steer item without ever bypassing pending approvals.
    pub(super) fn queue_handle_steer(self: &Arc<Self>) {
        let turn_active = guard(&self.turn).is_some();
        let has_pending = self.has_pending_approval();
        let native_steer = self.native_steer_supported();
        let action = evaluate_steer(&guard(&self.queue), turn_active, has_pending, native_steer);
        match action {
            SteerAction::HoldForPendingApproval => {
                // Explicitly hold at head without cancelling or bypassing any pending approval.
            }
            SteerAction::NativeInject => {
                self.queue_dispatch_native_steer(None);
            }
            SteerAction::SafeInterruptThenSend => {
                // Marked at head (`immediate: true`, `intent: Steer`); the caller's
                // safe interrupt (`session/cancel`) settles the turn as `cancelled`,
                // and `after_turn("cancelled")` immediately dispatches this item without
                // emitting a duplicate `session/cancel` on the wire.
            }
            SteerAction::DispatchIdle => {
                self.queue_kick();
            }
            SteerAction::Wait => {}
        }
    }

    /// An idle local session sends its head now (only when no approvals are pending).
    fn queue_kick(self: &Arc<Self>) {
        if self.has_pending_approval() {
            return;
        }
        let idle = *guard(&self.state) == "ready" && guard(&self.turn).is_none();
        if idle && ready(&guard(&self.queue)) == Decision::Send {
            self.queue_dispatch();
        }
    }

    /// Inject a steering prompt at the next step boundary without cancelling the active turn.
    fn queue_dispatch_native_steer(self: &Arc<Self>, target: Option<String>) {
        let session = Arc::clone(self);
        std::thread::spawn(move || {
            let head = {
                let _order = session.order();
                let mut queue = guard(&session.queue);
                if session.has_pending_approval() || !session.native_steer_supported()
                    || guard(&session.turn).as_ref().is_none_or(|turn| turn.cancel_requested
                        || target.as_ref().is_some_and(|id| id != &turn.id)) {
                    return;
                }
                if evaluate_steer(&queue, true, false, true) != SteerAction::NativeInject {
                    return;
                }
                let mut head = queue.items.remove(0);
                head.immediate = false;
                head.intent = QueueIntent::Queue;
                let state = queue.clone();
                drop(queue);
                session.queue_changed(&state);
                head
            };
            if let Err(error) = session.inject_native_steer(&head.text, &head.attachments, target.as_deref()) {
                let _order = session.order();
                let mut queue = guard(&session.queue);
                let mut restored = head;
                restored.immediate = true;
                restored.intent = QueueIntent::Steer;
                queue.items.insert(0, restored);
                queue.pause();
                queue.error = error;
                let state = queue.clone();
                drop(queue);
                session.queue_changed(&state);
            }
        });
    }

    /// Send `session/steer` on the wire while keeping the active turn alive.
    fn inject_native_steer(&self, text: &str, attachments: &[AcpAttachment], target: Option<&str>) -> Result<(), String> {
        if self.has_pending_approval() {
            return Err("当前存在待处理审批或提问，中途纠偏已暂缓等待审批完成".into());
        }
        self.check_attachments(attachments)?;
        let (blocks, labels) = self.prompt_blocks(text, attachments)?;
        let native = guard(&self.native_session_id)
            .clone()
            .ok_or("会话尚未建立，请先完成登录或等待连接")?;
        let turn_id = guard(&self.turn)
            .as_ref()
            .filter(|turn| !turn.cancel_requested && target.is_none_or(|id| id == turn.id))
            .map(|turn| turn.id.clone())
            .ok_or("当前没有进行中的轮次")?;
        if self.has_pending_approval() || !self.native_steer_supported() {
            return Err("当前不能补充指导，请检查待处理请求及会话能力".into());
        }
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::session_steer(&native, &blocks),
            WireVersion::V2 => protocol::v2::session_steer(&native, &blocks),
        };
        self.request_for_turn("session/steer", params, self.timeout, Some(&turn_id))
            .map_err(|error| error.message)?;
        // Record the injected steer message in the active turn's timeline so the user sees it cleanly.
        let message_id = format!("{turn_id}-steer-{}", self.next_seq());
        let (capped, truncated) = timeline::cap(text, timeline::MAX_MESSAGE_CHARS);
        let item = AcpTimelineItem::Message(AcpMessage {
            id: message_id,
            role: "user",
            text: capped,
            truncated,
            turn_id,
            subagent: None,
            attachments: labels
                .into_iter()
                .map(|label| AcpAttachmentLabel {
                    kind: label.kind,
                    name: label.name,
                    delivery: label.delivery,
                })
                .collect(),
            sender: None,
            recipient: None,
            protocol_bound: false,
            steer_confirmed: true,
            cursor: None,
        });
        let _order = self.order();
        guard(&self.timeline).upsert(item.clone());
        self.emit_update(AcpUpdate::Item { item });
        Ok(())
    }

    /// Send the head on its own thread: a prompt may wait for an approval, and
    /// the caller may be the thread that just ended a turn.
    fn queue_dispatch(self: &Arc<Self>) {
        let session = Arc::clone(self);
        std::thread::spawn(move || {
            let head = {
                let _order = session.order();
                let mut queue = guard(&session.queue);
                if session.has_pending_approval()
                    || ready(&queue) != Decision::Send
                    || guard(&session.turn).is_some()
                    || *guard(&session.state) != "ready"
                {
                    return;
                }
                let mut head = queue.items.remove(0);
                head.immediate = false;
                head.intent = QueueIntent::Queue;
                let state = queue.clone();
                drop(queue);
                session.queue_changed(&state);
                head
            };
            if let Err(error) = session.begin_turn(&head.text, &head.attachments, None) {
                let _order = session.order();
                let mut queue = guard(&session.queue);
                queue.items.insert(0, head);
                queue.pause();
                queue.error = error;
                let state = queue.clone();
                drop(queue);
                session.queue_changed(&state);
            }
        });
    }
}

fn check_guide(target: &str, current: &str, running: bool, pending: bool, supports_native: bool, interrupt: bool) -> Result<(), String> {
    if target.is_empty() || target != current || !running {
        return Err("当前轮次已变化，请重新选择发送方式".into());
    }
    if pending {
        return Err("请先处理待审批或提问".into());
    }
    if supports_native == interrupt {
        return Err("会话能力已变化，请重新选择发送方式".into());
    }
    Ok(())
}

fn taken_prompt(item: QueuedPrompt) -> TakenPrompt {
    TakenPrompt { id: item.id, text: item.text, attachments: item.attachments, labels: item.labels }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guidance_requires_the_same_live_turn_and_explicit_mode() {
        for native in [true, false] {
            assert!(check_guide("a", "a", true, false, native, !native).is_ok());
            assert!(check_guide("a", "a", true, false, native, native).is_err());
            assert!(check_guide("a", "b", true, false, native, !native).is_err());
            assert!(check_guide("a", "a", true, true, native, !native).is_err());
            assert!(check_guide("a", "a", false, false, native, !native).is_err());
        }
    }

    fn item(id: &str) -> QueuedPrompt {
        QueuedPrompt {
            id: id.into(),
            text: id.into(),
            attachments: vec![],
            labels: vec![],
            immediate: false,
            intent: QueueIntent::Queue,
            editing: false,
        }
    }
    fn queue(ids: &[&str]) -> QueueState {
        QueueState { items: ids.iter().map(|id| item(id)).collect(), paused: false, error: String::new() }
    }

    #[test]
    fn a_normal_end_sends_and_other_ends_pause() {
        let state = queue(&["a"]);
        assert_eq!(after_turn(&state, "end_turn"), Decision::Send);
        assert_eq!(after_turn(&state, "failed"), Decision::Pause);
        assert_eq!(after_turn(&state, "disconnected"), Decision::Pause);
        assert_eq!(after_turn(&state, "cancelled"), Decision::Pause);
        assert_eq!(after_turn(&QueueState::default(), "end_turn"), Decision::Wait);
    }

    #[test]
    fn a_stop_for_send_now_sends_and_a_paused_queue_waits() {
        let mut state = queue(&["a", "b"]);
        apply(&mut state, QueueOp::SendNow { id: "b".into() }).unwrap();
        assert_eq!(state.items[0].id, "b");
        assert!(state.items[0].immediate);
        assert_eq!(state.items[0].intent, QueueIntent::Steer);
        assert_eq!(after_turn(&state, "cancelled"), Decision::Send);
        let mut paused = queue(&["a"]);
        paused.paused = true;
        assert_eq!(after_turn(&paused, "end_turn"), Decision::Wait);
        assert_eq!(after_turn(&paused, "failed"), Decision::Wait);
        assert_eq!(ready(&paused), Decision::Wait);
    }

    #[test]
    fn steer_op_promotes_existing_queued_item_and_distinguishes_queue_vs_steer() {
        let mut state = queue(&["first", "second"]);
        apply(&mut state, QueueOp::Steer { id: "second".into() }).unwrap();
        assert_eq!(state.items[0].id, "second");
        assert_eq!(state.items[0].intent, QueueIntent::Steer);
        assert!(state.items[0].immediate);
        assert_eq!(state.items[1].id, "first");
        assert_eq!(state.items[1].intent, QueueIntent::Queue);
        assert!(!state.items[1].immediate);

        // Adding an explicit Queue item appends after steer without overriding steer intent.
        apply(
            &mut state,
            QueueOp::Add {
                text: "third".into(),
                attachments: vec![],
                labels: vec![],
                immediate: false,
            },
        )
        .unwrap();
        assert_eq!(state.items[0].id, "second");
        assert_eq!(state.items[2].text, "third");
        assert_eq!(state.items[2].intent, QueueIntent::Queue);

        // AddSteer places a fresh steer item at the head and demotes previous steer to queue.
        apply(
            &mut state,
            QueueOp::AddSteer {
                text: "urgent-steer".into(),
                attachments: vec![],
                labels: vec![],
            },
        )
        .unwrap();
        assert_eq!(state.items[0].text, "urgent-steer");
        assert_eq!(state.items[0].intent, QueueIntent::Steer);
        assert_eq!(state.items[1].intent, QueueIntent::Queue);
    }

    #[test]
    fn evaluate_steer_never_bypasses_pending_approvals_or_ask_user() {
        let mut state = queue(&["a"]);
        apply(&mut state, QueueOp::Steer { id: "a".into() }).unwrap();

        // Both native-steer and fallback sessions MUST hold when a permission/AskUser is pending.
        assert_eq!(evaluate_steer(&state, true, true, true), SteerAction::HoldForPendingApproval);
        assert_eq!(evaluate_steer(&state, true, true, false), SteerAction::HoldForPendingApproval);
        assert_eq!(evaluate_steer(&state, false, true, true), SteerAction::HoldForPendingApproval);
        assert_eq!(ready_with_pending(&state, true), Decision::Wait);

        // Once pending approval clears, native steering injects without cancel; fallback safe-interrupts.
        assert_eq!(evaluate_steer(&state, true, false, true), SteerAction::NativeInject);
        assert_eq!(evaluate_steer(&state, true, false, false), SteerAction::SafeInterruptThenSend);
        assert_eq!(evaluate_steer(&state, false, false, false), SteerAction::DispatchIdle);
    }

    #[test]
    fn evaluate_steer_waits_while_head_is_editing_or_not_steer() {
        let mut state = queue(&["a"]);
        // Regular queued item does not trigger mid-turn steering.
        assert_eq!(evaluate_steer(&state, true, false, true), SteerAction::Wait);

        apply(&mut state, QueueOp::Steer { id: "a".into() }).unwrap();
        apply(&mut state, QueueOp::Edit { id: Some("a".into()) }).unwrap();
        assert_eq!(evaluate_steer(&state, true, false, true), SteerAction::Wait);
        assert_eq!(evaluate_steer(&state, true, false, false), SteerAction::Wait);
    }

    #[test]
    fn an_edited_head_holds_the_queue() {
        let mut state = queue(&["a", "b"]);
        apply(&mut state, QueueOp::Edit { id: Some("a".into()) }).unwrap();
        assert_eq!(ready(&state), Decision::Wait);
        apply(&mut state, QueueOp::Update { id: "a".into(), text: "changed".into() }).unwrap();
        assert_eq!(state.items[0].text, "changed");
        assert_eq!(ready(&state), Decision::Send);
    }

    #[test]
    fn moves_removals_and_restores_keep_order_and_wait() {
        let mut state = queue(&["a", "b", "c"]);
        apply(&mut state, QueueOp::Steer { id: "c".into() }).unwrap();
        assert_eq!(state.items[0].id, "c");
        apply(&mut state, QueueOp::Move { id: "b".into(), delta: -1 }).unwrap();
        assert_eq!(state.items.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["c", "b", "a"]);
        let taken = apply(&mut state, QueueOp::Remove { id: "c".into() }).unwrap().unwrap();
        assert_eq!(taken.id, "c");
        assert_eq!(taken.intent, QueueIntent::Queue);
        let restored = state.clone().restored();
        assert!(restored.paused);
        assert_eq!(ready(&restored), Decision::Wait);
        let mut resumed = restored;
        apply(&mut resumed, QueueOp::Resume).unwrap();
        assert_eq!(ready(&resumed), Decision::Send);
    }

    #[test]
    fn a_saved_queue_round_trips_with_its_attachments_and_steer_metadata() {
        let mut state = queue(&["a"]);
        state.items[0].attachments = vec![AcpAttachment::Image { mime_type: "image/png".into(), data_base64: "AAAA".into() }];
        state.items[0].labels = vec![QueuedAttachment { kind: "image".into(), name: "图片 1".into() }];
        state.items[0].immediate = true;
        state.items[0].intent = QueueIntent::Steer;
        let text = serde_json::to_string(&state).unwrap();
        let back: QueueState = serde_json::from_str(&text).unwrap();
        assert_eq!(back, state);
        let view = back.view_with(SteerMode::Native, true);
        assert_eq!(view.items[0].attachments[0].name, "图片 1");
        assert_eq!(view.items[0].intent, QueueIntent::Steer);
        assert_eq!(view.items[0].steer_mode, Some(SteerMode::Native));
        assert!(view.items[0].blocked_by_pending);
    }
}
