//! The v2 event and domain model (T2), exercised with the same in-memory
//! scripted agent as `acp.rs`: prompt insertion, the foreground/background
//! split, entity keys, replay, child sessions, plans/notices/compactions, tool
//! content and display terminals, and bounded media. Nothing starts a CLI,
//! calls a model or costs an inference. The wire shapes are the ones pinned in
//! `tests/fixtures/acp/v2-events.json`.
use super::tests::{pair, snapshot_of, spec, temp_dir, tools, wait_for, Agent};
use super::*;
use std::path::Path;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

fn update(agent: &Agent, session: &str, update: Value) {
    agent.send(json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": { "sessionId": session, "update": update },
    }));
}

/// A launch that asks for v2 first.
fn v2_spec(directory: &Path) -> AcpStart {
    let mut start = spec(directory);
    start.protocol = ProtocolPreference::Auto;
    start
}

fn v2_capabilities() -> Value {
    json!({
        "session": {
            "prompt": { "image": {}, "audio": {} },
            "delete": {},
            "additionalDirectories": {},
            "mcp": { "stdio": {}, "http": {} },
            "systemPrompt": { "mode": { "override": {} } },
        },
    })
}

/// Answer initialize and session/new with the v2 shapes; returns the frames the
/// host sent so a test can check them.
fn v2_open(agent: &mut Agent, native: &str) -> (Value, Value) {
    let initialize = agent.next_line();
    assert_eq!(initialize["method"], "initialize");
    assert_eq!(initialize["params"]["protocolVersion"], 2);
    reply(
        agent,
        &initialize,
        json!({
            "protocolVersion": 2,
            "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
            "capabilities": v2_capabilities(),
        }),
    );
    let created = agent.next_line();
    assert_eq!(created["method"], "session/new");
    reply(agent, &created, json!({ "sessionId": native }));
    (initialize, created)
}

#[test]
fn v2_subagent_permission_unpacks_subject_tool_call_survives_parent_turn_and_withdraws_cancel_on_null() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (answer_tx, answer_rx) = std::sync::mpsc::channel::<Value>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-sub-root");
        let p = agent.next_line();
        assert_eq!(p["method"], "session/prompt");
        reply(&agent, &p, json!({ "messageId": "u-1" }));

        // Spawn child via subagent_spawned with cancel capability, then update title via child session_info_update.
        update(
            &agent,
            "v2-sub-root",
            json!({
                "sessionUpdate": "subagent_spawned",
                "sessionId": "sub-codex-1",
                "capabilities": { "cancel": {} }
            }),
        );
        update(
            &agent,
            "sub-codex-1",
            json!({
                "sessionUpdate": "session_info_update",
                "title": "子任务：跑后端单测"
            }),
        );

        // Child asks for v2 permission with nested subject.toolCall (no top-level toolCall).
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 901,
            "method": "session/request_permission",
            "params": {
                "sessionId": "sub-codex-1",
                "description": "需要执行测试命令",
                "subject": {
                    "type": "tool_call",
                    "toolCall": {
                        "toolCallId": "sub-exec-42",
                        "kind": "execute",
                        "title": "cargo test --lib acp",
                        "rawInput": { "command": "cargo test --lib acp" },
                        "locations": [{ "path": "src-tauri/src/acp/mod.rs", "line": 120 }]
                    }
                },
                "options": [
                    { "optionId": "allow-once", "name": "允许一次", "kind": "allow_once" },
                    { "optionId": "reject-once", "name": "拒绝", "kind": "reject_once" }
                ]
            }
        }));

        // Parent turn ends BEFORE user answers the child permission!
        update(
            &agent,
            "v2-sub-root",
            json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }),
        );

        // The child's permission MUST NOT be cancelled by parent finish_turn; it receives the user's answer.
        let answer = agent.next_line();
        let _ = answer_tx.send(answer);

        // Child withdraws cancel via {"cancel": null} and enters terminal idle via subagent_state_update.
        update(
            &agent,
            "v2-sub-root",
            json!({
                "sessionUpdate": "subagent_update",
                "sessionId": "sub-codex-1",
                "capabilities": { "cancel": null }
            }),
        );
        update(
            &agent,
            "v2-sub-root",
            json!({
                "sessionUpdate": "subagent_state_update",
                "sessionId": "sub-codex-1",
                "state": "idle",
                "stopReason": "end_turn"
            }),
        );
        agent.stay_connected();
    });

    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "派生子任务执行测试", &[], None).unwrap();

    // Wait until parent turn ended AND child permission card is still pending!
    let waiting = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            let turn_ended = current.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Turn(_)));
            let sub_tool = tools(&current)
                .into_iter()
                .find(|call| call.subagent.as_deref() == Some("sub-codex-1") && call.permission.is_some());
            if turn_ended {
                sub_tool.map(|call| (current, call))
            } else {
                None
            }
        },
        "父轮次结束后子任务权限卡仍保持待答",
    );
    let (snap_waiting, call) = waiting;
    assert_eq!(snap_waiting.state, "waiting_permission");
    assert_eq!(call.call_id, "sub-exec-42", "嵌套 subject.toolCall.toolCallId 必须解包");
    assert_eq!(call.tool_kind, "execute", "嵌套 subject.toolCall.kind 必须保留为 execute");
    assert_eq!(call.title, "cargo test --lib acp", "嵌套 subject.toolCall.title 必须保留");
    assert!(
        call.raw_input.as_deref().unwrap_or("").contains("cargo test --lib acp"),
        "嵌套 subject.toolCall.rawInput 必须保留：{:?}",
        call.raw_input
    );
    assert_eq!(call.locations.len(), 1);
    assert_eq!(call.locations[0].path, "src-tauri/src/acp/mod.rs");

    // Verify subagent card received title from child session_info_update & cancel capability.
    let sub_before = snap_waiting
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(s) if s.session_id == "sub-codex-1" => Some(s.clone()),
            _ => None,
        })
        .expect("subagent card must exist");
    assert_eq!(sub_before.title.as_deref(), Some("子任务：跑后端单测"));
    assert_eq!(sub_before.capabilities, vec!["cancel".to_owned()]);
    assert!(snap_waiting.info.title.is_none(), "子会话标题不得污染父会话标题");

    // Answer the child permission -> agent receives selected allow-once (NOT cancelled!).
    let req_id = call.permission.unwrap().request_id;
    respond_permission(&snapshot.id, &req_id, Some("allow-once")).unwrap();
    let wire_answer = answer_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(wire_answer["id"], 901);
    assert_eq!(wire_answer["result"]["outcome"]["outcome"], "selected");
    assert_eq!(wire_answer["result"]["outcome"]["optionId"], "allow-once");

    // Wait for child terminal state and cancel withdrawal.
    let settled = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            let sub = current.timeline.iter().find_map(|item| match item {
                AcpTimelineItem::Subagent(s) if s.session_id == "sub-codex-1" => Some(s.clone()),
                _ => None,
            })?;
            (sub.state.as_deref() == Some("idle") && sub.capabilities.is_empty()).then_some(sub)
        },
        "子任务撤回 cancel 能力并进入终态",
    );
    assert!(settled.capabilities.is_empty(), "capabilities: {{\"cancel\": null}} 必须撤回 cancel");
    assert_eq!(snapshot_of(&snapshot.id).state, "ready");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

