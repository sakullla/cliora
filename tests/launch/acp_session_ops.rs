//! Session operations an ACP conversation offers beyond a turn: login
//! (`authenticate`), structured questions (`elicitation/create`), prompts with
//! attachments, the project file list for `@` references, the agent's own
//! session history (list, resume, load, delete) and the restore record fixes.
//! The agent is the same in-memory script as `acp.rs`; files are real, in
//! temporary directories, so nothing here starts a CLI or calls a model.
use super::tests::{messages, pair, snapshot_of, spec, temp_dir, wait_for, Agent};
use super::*;
use base64::Engine;
use std::sync::mpsc::channel;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

/// Answer initialize with the given result.
fn initialize(agent: &mut Agent, result: Value) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "initialize");
    reply(agent, &frame, result);
    frame
}

/// Answer the next session/new with a session id.
fn create(agent: &mut Agent, native: &str) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "session/new", "{frame}");
    reply(agent, &frame, json!({ "sessionId": native }));
    frame
}

/// Every frame the host still writes until it closes the connection.
fn drain(agent: &mut Agent) -> Vec<Value> {
    while let Ok(chunk) = agent.inbox.recv() {
        agent.buffer.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(std::mem::take(&mut agent.buffer)).unwrap();
    text.lines().filter(|line| !line.trim().is_empty()).map(|line| serde_json::from_str(line).unwrap()).collect()
}

// ---------------------------------------------------------------- login

// ---------------------------------------------------------------- elicitation

// ---------------------------------------------------------------- attachments

fn png() -> String {
    base64::engine::general_purpose::STANDARD.encode([0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
}

fn image(mime: &str, data: String) -> AcpAttachment {
    AcpAttachment::Image { mime_type: mime.into(), data_base64: data }
}

fn file(path: impl Into<String>) -> AcpAttachment {
    AcpAttachment::File { path: path.into() }
}

#[test]
fn files_inside_are_embedded_or_linked_and_files_outside_need_approval() {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("notes.md"), "# 标题\n正文\n").unwrap();
    std::fs::write(directory.join("big.log"), "a".repeat(600 * 1024)).unwrap();
    std::fs::write(directory.join("binary.bin"), [0xff, 0xfe, 0x00, 0x01]).unwrap();
    let outside = temp.path().join("outside.txt");
    std::fs::write(&outside, "目录外的内容").unwrap();
    let (io, mut agent) = pair();
    let (prompts_tx, prompts_rx) = channel();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": false, "embeddedContext": true } } }),
        );
        create(&mut agent, "session-1");
        for _ in 0..2 {
            let prompt = agent.next_line();
            assert_eq!(prompt["method"], "session/prompt");
            let _ = prompts_tx.send(prompt.clone());
            reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        }
        drain(&mut agent)
    });
    let snapshot = open(spec(&std::fs::canonicalize(&directory).unwrap()), io).unwrap();
    let id = snapshot.id.clone();

    // No image capability: refused before a turn exists.
    let refused = prompt_with(&id, "看图", &[image("image/png", png())], None).unwrap_err();
    assert!(refused.contains("图片"), "{refused}");
    assert!(messages(&snapshot_of(&id)).is_empty(), "被拒绝的提示不进入时间线");
    assert_eq!(snapshot_of(&id).state, "ready");

    let big = directory.join("big.log").display().to_string();
    prompt_with(&id, "看看这些", &[file("notes.md"), file(big), file("binary.bin")], None).unwrap();
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let blocks = sent["params"]["prompt"].as_array().unwrap().clone();
    assert_eq!(blocks.len(), 4, "{blocks:?}");
    assert_eq!(blocks[0], json!({ "type": "text", "text": "看看这些" }));
    assert_eq!(blocks[1]["type"], "resource", "小文本文件在 embeddedContext 下内嵌");
    assert_eq!(blocks[1]["resource"]["text"], "# 标题\n正文\n");
    assert_eq!(blocks[1]["resource"]["mimeType"], "text/markdown");
    assert!(blocks[1]["resource"]["uri"].as_str().unwrap().starts_with("file:///"));
    assert!(blocks[1]["resource"]["uri"].as_str().unwrap().ends_with("/project/notes.md"));
    assert_eq!(blocks[2]["type"], "resource_link", "超过 512 KiB 的文件只发送引用");
    assert_eq!(blocks[2]["name"], "big.log");
    assert_eq!(blocks[2]["size"], 600 * 1024);
    assert_eq!(blocks[3]["type"], "resource_link", "非文本文件只发送引用");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let user = messages(&snapshot_of(&id)).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.text, "看看这些");
    let labels: Vec<(&str, &str, Option<&str>)> =
        user.attachments.iter().map(|label| (label.kind, label.name.as_str(), label.delivery)).collect();
    assert_eq!(
        labels,
        [("file", "notes.md", Some("embedded")), ("file", "big.log", Some("link")), ("file", "binary.bin", Some("link"))]
    );
    let serialized = serde_json::to_string(&snapshot_of(&id)).unwrap();
    assert!(!serialized.contains("aaaaaaaaaaaaaaaa"), "附件内容不进入快照");

    // Outside the directory: the user approves once, then the prompt is sent.
    let outside_text = outside.display().to_string();
    let (done_tx, done_rx) = channel();
    let session = id.clone();
    let path = outside_text.clone();
    std::thread::spawn(move || {
        let _ = done_tx.send(prompt_with(&session, "", &[file(path)], None));
    });
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "目录外附件的审批卡");
    respond_access(&id, &card, "once").unwrap();
    done_rx.recv_timeout(Duration::from_secs(8)).unwrap().unwrap();
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let blocks = sent["params"]["prompt"].as_array().unwrap().clone();
    assert_eq!(blocks.len(), 1, "空文本不发送文本块");
    assert_eq!(blocks[0]["resource"]["text"], "目录外的内容");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();

    // Denied: nothing is sent and the turn never starts.
    let (done_tx, done_rx) = channel();
    let session = id.clone();
    std::thread::spawn(move || {
        let _ = done_tx.send(prompt_with(&session, "再看一次", &[file(outside_text)], None));
    });
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "第二张审批卡");
    respond_access(&id, &card, "deny").unwrap();
    let denied = done_rx.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err();
    assert!(denied.contains("拒绝"), "{denied}");
    let after = snapshot_of(&id);
    assert_eq!(after.state, "ready");
    assert!(!messages(&after).iter().any(|message| message.text == "再看一次"));
    close(&id).unwrap();
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "被拒绝的附件不发出提示");
}

// ---------------------------------------------------------------- files

// ---------------------------------------------------------------- history

// ---------------------------------------------------------------- restore records

// ---------------------------------------------------------------- publication order

// ---------------------------------------------------------- initial settings

// ---------------------------------------------------------------- edit and resend (ADR-4)

// ---- Auto-approval switched while running and "always allow" rules (ADR-9) ----

// ---------------------------------------------------------------- stop recovery (ADR-12)

// ---------------------------------------------------------------- fork & auxiliary session release (R8)

