//! Shared ACP host behaviour, exercised with an in-memory agent.
//!
//! Every case runs offline: the "agent" is a scripted thread that writes
//! protocol frames into the session's reader, so framing, ordering, permission
//! and cancellation races are all reproducible without a real CLI, a model or a
//! paid inference call.
use super::*;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

/// Every event the host emitted while the tests ran. Sessions have unique ids,
/// so a test reads only its own.
static EVENTS: LazyLock<Mutex<Vec<AcpEvent>>> = LazyLock::new(|| Mutex::new(Vec::new()));

pub(super) fn record(event: &AcpEvent) {
    guard(&EVENTS).push(event.clone());
}

/// The messages of a snapshot, in timeline order.
pub(super) fn messages(snapshot: &AcpSessionSnapshot) -> Vec<AcpMessage> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Message(message) => Some(message.clone()),
            _ => None,
        })
        .collect()
}

/// The tool calls of a snapshot, in timeline order.
pub(super) fn tools(snapshot: &AcpSessionSnapshot) -> Vec<AcpToolCall> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Tool(call) => Some(call.clone()),
            _ => None,
        })
        .collect()
}

/// A reader fed by a channel: the scripted agent writes into it.
pub(super) struct ChannelReader {
    pub(super) receiver: Receiver<Vec<u8>>,
    pub(super) pending: Vec<u8>,
}

impl Read for ChannelReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.pending.is_empty() {
            match self.receiver.recv() {
                Ok(chunk) => self.pending = chunk,
                // The scripted agent dropped its writer: the connection ended.
                Err(_) => return Ok(0),
            }
        }
        let take = buffer.len().min(self.pending.len());
        buffer[..take].copy_from_slice(&self.pending[..take]);
        self.pending.drain(..take);
        Ok(take)
    }
}

struct ChannelWriter {
    sender: Sender<Vec<u8>>,
}

impl Write for ChannelWriter {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        let _ = self.sender.send(buffer.to_vec());
        Ok(buffer.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The scripted agent. It reads the host's frames from its inbox and answers
/// through its outbox.
pub(super) struct Agent {
    pub(super) inbox: Receiver<Vec<u8>>,
    pub(super) outbox: Sender<Vec<u8>>,
    pub(super) buffer: Vec<u8>,
}

impl Agent {
    pub(super) fn next_line(&mut self) -> Value {
        loop {
            if let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=position).collect();
                let text = std::str::from_utf8(&line[..line.len() - 1]).unwrap();
                return serde_json::from_str(text).expect("agent received a JSON frame");
            }
            match self.inbox.recv_timeout(Duration::from_secs(10)) {
                Ok(chunk) => self.buffer.extend_from_slice(&chunk),
                Err(_) => panic!("agent waited for a frame that never arrived"),
            }
        }
    }

    pub(super) fn send(&self, value: Value) {
        let mut text = serde_json::to_vec(&value).unwrap();
        text.push(b'\n');
        let _ = self.outbox.send(text);
    }

    /// Answer the initialize request and the session/new request.
    pub(super) fn handshake(&mut self, load_session: bool) -> Value {
        let initialize = self.next_line();
        assert_eq!(initialize["method"], "initialize");
        let id = initialize["id"].clone();
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": { "loadSession": load_session },
                "authMethods": [],
            },
        }));
        let new = self.next_line();
        assert_eq!(new["method"], "session/new");
        assert!(new["params"]["cwd"].is_string(), "会话必须带真实工作目录");
        let id = new["id"].clone();
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "sessionId": "session-1" },
        }));
        initialize
    }

    /// Stay connected until the host closes the session. A real agent keeps
    /// running after a turn; the scripted one must too, or the session would
    /// report a disconnect the test never asked for.
    pub(super) fn stay_connected(&mut self) {
        while self.inbox.recv().is_ok() {}
    }

}

pub(super) fn pair() -> (AcpIo, Agent) {
    let (host_writer, agent_inbox) = channel();
    let (agent_outbox, host_reader) = channel();
    let io = AcpIo {
        reader: Box::new(ChannelReader { receiver: host_reader, pending: Vec::new() }),
        writer: Box::new(ChannelWriter { sender: host_writer }),
        diagnostics: None,
        shutdown: None,
    };
    (io, Agent { inbox: agent_inbox, outbox: agent_outbox, buffer: Vec::new() })
}

pub(super) fn spec(directory: &Path) -> AcpStart {
    AcpStart {
        tool_id: "fixture-agent".into(),
        project_id: None,
        directory: directory.to_path_buf(),
        mode: LaunchMode::Normal,
        command: AcpCommand {
            program: PathBuf::from("acp-fixture"),
            args: vec!["serve".into()],
            environment: vec![("FIXTURE_MODE".into(), "acp".into())],
            remove_environment: vec!["FIXTURE_LEAK".into()],
            origin: "bridge",
            yolo: None,
            yolo_mode: None,
        },
        environment: Vec::new(),
        user_environment: Vec::new(),
        remove_environment: Vec::new(),
        credential: None,
        session_markers: &["CLIORA_TEST_SESSION"],
        initial_prompt: None,
        resume_native_id: None,
        timeout: Duration::from_secs(5),
        yolo_mode: None,
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        endpoint: None,
        remote_target: None,
        ssh_owner: None,
    }
}

pub(super) fn temp_dir() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

pub(super) fn snapshot_of(id: &str) -> AcpSessionSnapshot {
    snapshot(id).unwrap()
}

pub(super) fn wait_for<T>(mut probe: impl FnMut() -> Option<T>, what: &str) -> T {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(Instant::now() < deadline, "等待{what}超时");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn permission_is_bound_to_the_turn_and_answered_at_most_once() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (answer_tx, answer_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 900,
            "method": "session/request_permission",
            "params": {
                "sessionId": "session-1",
                "toolCall": { "toolCallId": "call-1", "title": "写入文件" },
                "options": [
                    { "optionId": "allow", "name": "允许一次", "kind": "allow_once" },
                    { "optionId": "reject", "name": "拒绝", "kind": "reject_once" },
                ],
            },
        }));
        // Exactly one answer must arrive for that request.
        let answer = agent.next_line();
        let _ = answer_tx.send(answer.clone());
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": prompt["id"],
            "result": { "stopReason": "end_turn" },
        }));
        agent.stay_connected();
    });

    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "请写文件").unwrap();
    let card = wait_for(|| snapshot_of(&snapshot.id).pending.into_iter().next(), "授权卡");
    assert_eq!(card, "900");
    // The card sits on the tool call it asks about, not in a separate list.
    let asked = tools(&snapshot_of(&snapshot.id));
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].call_id, "call-1");
    assert_eq!(asked[0].title, "写入文件");
    assert_eq!(asked[0].permission.as_ref().map(|request| request.request_id.as_str()), Some("900"));
    assert_eq!(snapshot_of(&snapshot.id).state, "waiting_permission");
    // An option outside the card is not an answer and keeps the card alive.
    assert!(respond_permission(&snapshot.id, "900", Some("unknown")).is_err());
    assert_eq!(snapshot_of(&snapshot.id).pending.len(), 1);
    respond_permission(&snapshot.id, "900", Some("allow")).unwrap();
    let answer = answer_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(answer["id"], 900);
    assert_eq!(answer["result"]["outcome"]["outcome"], "selected");
    assert_eq!(answer["result"]["outcome"]["optionId"], "allow");
    // A second answer is refused instead of replying twice on the wire.
    assert!(respond_permission(&snapshot.id, "900", Some("allow")).is_err());
    assert!(snapshot_of(&snapshot.id).pending.is_empty());
    assert!(tools(&snapshot_of(&snapshot.id))[0].permission.is_none(), "回答后工具项上的授权卡必须撤下");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn resume_requires_a_negotiated_load_and_never_opens_a_new_session_by_itself() {
    // Negotiated and loaded: no session/new is sent.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": initialize["id"],
            "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } },
        }));
        let load = agent.next_line();
        assert_eq!(load["method"], "session/load");
        assert_eq!(load["params"]["sessionId"], "previous-1");
        agent.send(json!({ "jsonrpc": "2.0", "id": load["id"], "result": {} }));
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-1".into());
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "loaded");
    assert_eq!(snapshot.native_session_id.as_deref(), Some("previous-1"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    // Not negotiated: nothing is created; the reason names the missing
    // capability and the table stays restorable.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": initialize["id"],
            "result": { "protocolVersion": 1, "agentCapabilities": {} },
        }));
        let mut frames = Vec::new();
        while let Ok(chunk) = agent.inbox.recv() {
            agent.buffer.extend_from_slice(&chunk);
        }
        let text = String::from_utf8(std::mem::take(&mut agent.buffer)).unwrap();
        frames.extend(text.lines().filter(|line| !line.trim().is_empty()).map(|line| serde_json::from_str::<Value>(line).unwrap()));
        frames
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-2".into());
    let error = open(start, io).expect_err("未声明恢复能力时不能新建会话");
    assert!(error.contains("不支持恢复原会话") && error.contains("明确新建会话"), "{error}");
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/new"), "未声明恢复能力时不能新建会话：{rest:?}");

    // Negotiated but the load fails: no session/new, and the agent's reason is
    // kept for the user.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": initialize["id"],
            "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } },
        }));
        let load = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": load["id"],
            "error": { "code": -32602, "message": "unknown session" },
        }));
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-3".into());
    let error = open(start, io).expect_err("恢复失败时不能自动新建会话");
    assert!(error.contains("unknown session") && error.contains("明确新建"), "{error}");
    worker.join().unwrap();
}

/// A scripted agent: the prompt "first" waits for `marker`, every other prompt
/// answers `echo:<text>` and ends its turn; "broken" fails.
#[cfg(unix)]
fn queue_fixture(marker: &Path) -> Vec<String> {
    let fixture = r#"import json, os, sys, time
from pathlib import Path
def send(frame):
    print(json.dumps(dict(jsonrpc="2.0", **frame)), flush=True)
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "initialize":
        send({"id": frame["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif method == "session/new":
        send({"id": frame["id"], "result": {"sessionId": str(os.getpid())}})
    elif method == "session/prompt":
        text = frame["params"]["prompt"][0]["text"]
        if text == "first":
            while not Path(sys.argv[1]).exists():
                time.sleep(.01)
        if text == "broken":
            send({"id": frame["id"], "error": {"code": -32603, "message": "model overloaded"}})
            continue
        send({"method": "session/update", "params": {"sessionId": str(os.getpid()), "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "echo:" + text}}}})
        send({"id": frame["id"], "result": {"stopReason": "end_turn"}})
"#;
    vec!["-c".into(), format!("exec python3 -c {} {}", crate::remote::shell_quote(fixture), crate::remote::shell_quote(&marker.to_string_lossy()))]
}

#[cfg(unix)]
fn queue_add(id: &str, text: &str) -> queue::QueueChange {
    super::queue(id, queue::QueueOp::Add { text: text.into(), attachments: vec![], labels: vec![], immediate: false }).unwrap()
}

#[cfg(unix)]
fn said(id: &str, text: &str) -> bool {
    messages(&snapshot_of(id)).iter().any(|message| message.text == text)
}

