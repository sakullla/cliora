//! Prompts waiting for a conversation's running turn to end (R11).
//!
//! The queue belongs to whoever owns the turn, not to a view: a local
//! conversation's queue lives in this host and is kept with the restore record,
//! so a restart brings it back; an SSH conversation's queue lives in the remote
//! session kernel (`acp_owner.py`), which sends the next prompt itself when a
//! turn ends, also while no desktop is attached. This host then only mirrors it
//! and forwards the person's edits.
//!
//! The rules are the same on both sides:
//!
//! - a turn that ended normally sends the head, unless the queue is paused;
//! - a cancelled turn sends the head only when it is the prompt the person asked
//!   to send now; otherwise the stop pauses the queue;
//! - any other end (failed, refused, limit, disconnected, unknown) pauses it;
//! - a login pauses it (local only: the kernel cannot see a login);
//! - the head waits while its row is being edited;
//! - idle and not paused, the head goes out at once.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::prompt::AcpAttachment;
use super::protocol::WireVersion;
use super::{guard, protocol, AcpUpdate, Session};

/// The most prompts one conversation keeps waiting.
pub const MAX_ITEMS: usize = 50;
/// The most text one waiting prompt keeps.
const MAX_TEXT: usize = 200_000;
/// The largest serialized queue: it travels as one frame to the remote kernel
/// and is stored as one restore value.
const MAX_BYTES: usize = 24 * 1024 * 1024;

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
    /// "Send now": the running turn is being stopped so this prompt goes next.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub immediate: bool,
    /// Its row is open in an editor: it keeps its place and the queue waits.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub editing: bool,
    /// The prepared `session/prompt` parameters a remote kernel sends as they
    /// are. A local queue builds the prompt when it goes out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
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
        AcpQueue {
            items: self.items.iter().map(|item| QueuedView {
                id: item.id.clone(),
                text: item.text.clone(),
                attachments: item.labels.clone(),
                immediate: item.immediate,
                editing: item.editing,
            }).collect(),
            paused: self.paused,
            error: self.error.clone(),
        }
    }

    /// A queue brought back by a restore waits for the person: the turn it
    /// waited for ended with the app, and nothing goes out unasked.
    pub fn restored(mut self) -> Self {
        for item in &mut self.items {
            item.immediate = false;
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
        }
    }
}

/// One change the person makes to the queue.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QueueOp {
    /// Add a prompt at the end, or, sent now, at the front.
    Add {
        text: String,
        #[serde(default)]
        attachments: Vec<AcpAttachment>,
        #[serde(default)]
        labels: Vec<QueuedAttachment>,
        #[serde(default)]
        immediate: bool,
    },
    /// Save an edited prompt's text where it stands.
    Update { id: String, text: String },
    /// Open one row's editor (closing any other), or close it with `None`.
    Edit { id: Option<String> },
    /// Move one prompt earlier (-1) or later (+1).
    Move { id: String, delta: i32 },
    /// Take one prompt out (to delete it or to edit it in the input).
    Remove { id: String },
    /// Make one prompt the next to go, once the running turn stops.
    SendNow { id: String },
    Pause,
    Resume,
}

/// What a queue does when a turn ends or the session falls idle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Send,
    Pause,
    Wait,
}

/// The rule for a turn that just ended (see the module comment).
pub fn after_turn(state: &QueueState, reason: &str) -> Decision {
    let Some(head) = state.items.first() else { return Decision::Wait };
    match reason {
        "end_turn" => ready(state),
        "cancelled" if head.immediate => if head.editing { Decision::Wait } else { Decision::Send },
        _ if state.paused && !head.immediate => Decision::Wait,
        _ => Decision::Pause,
    }
}

/// Whether an idle session sends its head now.
pub fn ready(state: &QueueState) -> Decision {
    match state.items.first() {
        Some(head) if head.editing => Decision::Wait,
        Some(head) if !state.paused || head.immediate => Decision::Send,
        _ => Decision::Wait,
    }
}

static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn new_id() -> String {
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis()).unwrap_or(0);
    format!("queued-{millis:x}-{}", NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

fn without_immediate(items: &mut [QueuedPrompt]) {
    for item in items {
        item.immediate = false;
    }
}

/// Apply one change to a queue. Returns the prompt a `Remove` took out.
pub fn apply(state: &mut QueueState, op: QueueOp) -> Result<Option<QueuedPrompt>, String> {
    match op {
        QueueOp::Add { text, attachments, labels, immediate } => {
            if text.trim().is_empty() && attachments.is_empty() {
                return Err("提示词为空".into());
            }
            if state.items.len() >= MAX_ITEMS {
                return Err(format!("最多排队 {MAX_ITEMS} 条消息"));
            }
            let text: String = text.chars().take(MAX_TEXT).collect();
            let item = QueuedPrompt { id: new_id(), text, attachments, labels, immediate, editing: false, params: None };
            if immediate {
                without_immediate(&mut state.items);
                state.items.insert(0, item);
            } else {
                state.items.push(item);
            }
        }
        QueueOp::Update { id, text } => {
            let item = state.items.iter_mut().find(|item| item.id == id).ok_or("这条排队消息已不在队列中")?;
            item.text = text.chars().take(MAX_TEXT).collect();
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
            item.params = None;
            if state.items.is_empty() {
                *state = QueueState::default();
            }
            return Ok(Some(item));
        }
        QueueOp::SendNow { id } => {
            let Some(index) = state.items.iter().position(|item| item.id == id) else { return Ok(None) };
            let mut item = state.items.remove(index);
            item.editing = false;
            item.immediate = true;
            without_immediate(&mut state.items);
            state.items.insert(0, item);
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

    pub(super) fn queue_view(&self) -> AcpQueue {
        guard(&self.queue).view()
    }

    fn queue_changed(&self, state: &QueueState) {
        if !self.remote_queue() {
            if let Some(sink) = SINK.get() {
                sink(&self.id, state);
            }
        }
        self.emit_update(AcpUpdate::Queue { queue: state.view() });
    }

    /// Replace the queue (a restore, or the remote kernel's own report).
    pub(super) fn set_queue(&self, state: QueueState) {
        let _order = self.order();
        *guard(&self.queue) = state.clone();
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

    /// One change the person made. A local queue changes here and may send its
    /// head at once; a remote one is changed by its kernel, which answers with
    /// the whole queue.
    pub(super) fn queue_apply(self: &Arc<Self>, op: QueueOp) -> Result<QueueChange, String> {
        if self.remote_queue() {
            return self.remote_queue_apply(op);
        }
        let taken = {
            let _order = self.order();
            let mut next = guard(&self.queue).clone();
            let taken = apply(&mut next, op)?;
            checked_size(&next)?;
            *guard(&self.queue) = next.clone();
            self.queue_changed(&next);
            taken
        };
        self.queue_kick();
        Ok(QueueChange { queue: self.queue_view(), taken: taken.map(taken_prompt) })
    }

    fn remote_queue_apply(self: &Arc<Self>, op: QueueOp) -> Result<QueueChange, String> {
        let wire = match &op {
            QueueOp::Add { text, attachments, labels, immediate } => {
                let params = self.prepared_params(text, attachments)?;
                let mut probe = guard(&self.queue).clone();
                apply(&mut probe, op.clone())?;
                checked_size(&probe)?;
                json!({ "op": "add", "item": {
                    "id": new_id(), "text": text.chars().take(MAX_TEXT).collect::<String>(),
                    "attachments": attachments, "labels": labels, "immediate": immediate, "params": params,
                }})
            }
            QueueOp::Update { id, text } => {
                let attachments = guard(&self.queue).items.iter().find(|item| &item.id == id)
                    .map(|item| item.attachments.clone()).ok_or("这条排队消息已不在队列中")?;
                let params = self.prepared_params(text, &attachments)?;
                json!({ "op": "update", "id": id, "text": text.chars().take(MAX_TEXT).collect::<String>(), "params": params })
            }
            QueueOp::Edit { id } => json!({ "op": "edit", "id": id }),
            QueueOp::Move { id, delta } => json!({ "op": "move", "id": id, "delta": delta.signum() }),
            QueueOp::Remove { id } => json!({ "op": "remove", "id": id }),
            QueueOp::SendNow { id } => json!({ "op": "sendNow", "id": id }),
            QueueOp::Pause => json!({ "op": "pause" }),
            QueueOp::Resume => json!({ "op": "resume" }),
        };
        let reply = self.request("_cliora/queue", wire)?;
        let state: QueueState = serde_json::from_value(reply.get("queue").cloned().unwrap_or(Value::Null))
            .map_err(|_| "远端会话内核返回的队列无法读取".to_owned())?;
        let taken = reply.get("taken").filter(|value| !value.is_null()).cloned()
            .and_then(|value| serde_json::from_value::<QueuedPrompt>(value).ok());
        self.set_queue(state);
        Ok(QueueChange { queue: self.queue_view(), taken: taken.map(taken_prompt) })
    }

    /// The kernel reported its queue (it sent a prompt or paused).
    pub(super) fn remote_queue_report(&self, params: &Value) {
        if let Ok(state) = serde_json::from_value::<QueueState>(params.clone()) {
            self.set_queue(state);
        }
    }

    /// A local turn ended: send the head, pause, or wait.
    pub(super) fn queue_after_turn(self: &Arc<Self>, reason: &str) {
        if self.remote_queue() {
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
        if queue.items.is_empty() || (queue.paused && !queue.items.iter().any(|item| item.immediate)) {
            return;
        }
        queue.pause();
        let state = queue.clone();
        drop(queue);
        self.queue_changed(&state);
    }

    /// An idle local session sends its head now.
    fn queue_kick(self: &Arc<Self>) {
        let idle = *guard(&self.state) == "ready" && guard(&self.turn).is_none();
        if idle && ready(&guard(&self.queue)) == Decision::Send {
            self.queue_dispatch();
        }
    }

    /// Send the head on its own thread: a prompt may wait for an approval, and
    /// the caller may be the thread that just ended a turn.
    fn queue_dispatch(self: &Arc<Self>) {
        let session = Arc::clone(self);
        std::thread::spawn(move || {
            let head = {
                let _order = session.order();
                let mut queue = guard(&session.queue);
                if ready(&queue) != Decision::Send || guard(&session.turn).is_some() || *guard(&session.state) != "ready" {
                    return;
                }
                let mut head = queue.items.remove(0);
                head.immediate = false;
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

fn taken_prompt(item: QueuedPrompt) -> TakenPrompt {
    TakenPrompt { id: item.id, text: item.text, attachments: item.attachments, labels: item.labels }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str) -> QueuedPrompt {
        QueuedPrompt { id: id.into(), text: id.into(), attachments: vec![], labels: vec![], immediate: false, editing: false, params: None }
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
        assert_eq!(after_turn(&state, "cancelled"), Decision::Send);
        let mut paused = queue(&["a"]);
        paused.paused = true;
        assert_eq!(after_turn(&paused, "end_turn"), Decision::Wait);
        assert_eq!(after_turn(&paused, "failed"), Decision::Wait);
        assert_eq!(ready(&paused), Decision::Wait);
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
        apply(&mut state, QueueOp::Move { id: "c".into(), delta: -1 }).unwrap();
        assert_eq!(state.items.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["a", "c", "b"]);
        let taken = apply(&mut state, QueueOp::Remove { id: "a".into() }).unwrap().unwrap();
        assert_eq!(taken.id, "a");
        let restored = state.clone().restored();
        assert!(restored.paused);
        assert_eq!(ready(&restored), Decision::Wait);
        let mut resumed = restored;
        apply(&mut resumed, QueueOp::Resume).unwrap();
        assert_eq!(ready(&resumed), Decision::Send);
    }

    #[test]
    fn a_saved_queue_round_trips_with_its_attachments() {
        let mut state = queue(&["a"]);
        state.items[0].attachments = vec![AcpAttachment::Image { mime_type: "image/png".into(), data_base64: "AAAA".into() }];
        state.items[0].labels = vec![QueuedAttachment { kind: "image".into(), name: "图片 1".into() }];
        let text = serde_json::to_string(&state).unwrap();
        let back: QueueState = serde_json::from_str(&text).unwrap();
        assert_eq!(back, state);
        assert_eq!(back.view().items[0].attachments[0].name, "图片 1");
    }
}
