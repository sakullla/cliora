//! The v2 event and domain model (T2), exercised with the same in-memory
//! scripted agent as `acp.rs`: prompt insertion, the foreground/background
//! split, entity keys, replay, child sessions, plans/notices/compactions, tool
//! content and display terminals, and bounded media. Nothing starts a CLI,
//! calls a model or costs an inference. The wire shapes are the ones pinned in
//! `tests/fixtures/acp/v2-events.json`.
use super::tests::{events_of, messages, pair, snapshot_of, spec, temp_dir, tools, wait_for, Agent};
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

fn chunk(agent: &Agent, session: &str, kind: &str, message: &str, text: &str) {
    update(
        agent,
        session,
        json!({ "sessionUpdate": kind, "messageId": message, "content": { "type": "text", "text": text } }),
    );
}

fn roles(snapshot: &AcpSessionSnapshot) -> Vec<(String, String)> {
    messages(snapshot).into_iter().map(|message| (message.role.to_owned(), message.id)).collect()
}

/// The timeline's kinds, for a readable failure message.
fn kinds(snapshot: &AcpSessionSnapshot) -> Vec<String> {
    snapshot
        .timeline
        .iter()
        .map(|item| match item {
            AcpTimelineItem::Message(message) => format!("message:{}:{}", message.role, message.id),
            AcpTimelineItem::Tool(call) => format!("tool:{}:{}", call.call_id, call.status),
            AcpTimelineItem::Notice(notice) => format!("notice:{}:{}", notice.source, notice.code),
            AcpTimelineItem::Turn(turn) => format!("turn:{}", turn.reason),
            AcpTimelineItem::Subagent(child) => format!("subagent:{}", child.session_id),
            AcpTimelineItem::Access(access) => format!("access:{}", access.decision),
            AcpTimelineItem::Elicitation(form) => format!("elicitation:{}", form.decision),
            AcpTimelineItem::Plan(plan) => format!("plan:{}", plan.plan_id),
            AcpTimelineItem::Compaction(compaction) => format!("compaction:{}", compaction.status),
        })
        .collect()
}

#[test]
fn a_v2_prompt_answer_alone_never_settles_the_turn() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (replied_tx, replied_rx) = std::sync::mpsc::channel::<()>();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let (answer_tx, answer_rx) = std::sync::mpsc::channel::<Value>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        // A card of this turn is open while the prompt is answered: it stays
        // answerable until the agent says the turn ended.
        agent.send(json!({
            "jsonrpc": "2.0", "id": 51, "method": "session/request_permission",
            "params": {
                "sessionId": "v2-1",
                "toolCall": { "toolCallId": "c1", "title": "运行测试", "kind": "execute" },
                "options": [{ "optionId": "allow-once", "name": "允许一次", "kind": "allow_once" }],
            },
        }));
        // The answer confirms insertion only: nothing about the turn.
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        let _ = replied_tx.send(());
        // The card's answer comes whenever the person gives it.
        let answer = agent.next_line();
        let _ = answer_tx.send(answer["result"].clone());
        let _ = go_rx.recv_timeout(Duration::from_secs(30));
        // The agent's own states, long after the answer: running, then idle.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });

    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑测试", &[], None).unwrap();
    replied_rx.recv_timeout(Duration::from_secs(10)).expect("agent 已确认插入");

    // The prompt answer settles nothing. Six samples over more than the old
    // 1.2 s window — a deliberate "nothing happens" wait, because the failure this
    // guards against was a timer that settled the turn — must all find the same
    // open turn: no turn end, the card answerable, no second submission allowed.
    for sample in 0..6 {
        std::thread::sleep(Duration::from_millis(300));
        let current = snapshot_of(&snapshot.id);
        assert_eq!(current.foreground.insertion.state, "confirmed", "第 {sample} 次采样：插入已确认");
        assert_eq!(current.foreground.insertion.message_id.as_deref(), Some("u-1"));
        assert!(
            current.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))),
            "第 {sample} 次采样：没有 state_update 就不能生成轮次结束：{:?}",
            kinds(&current)
        );
        assert_ne!(current.state, "ready", "第 {sample} 次采样：不能回到可再提交");
        assert_eq!(current.pending.len(), 1, "第 {sample} 次采样：挂起卡仍可答");
        assert_eq!(current.foreground.state, "unknown", "没有前台状态时前台仍是未知");
        let refused = prompt_with(&snapshot.id, "再发一次", &[], None).unwrap_err();
        assert!(refused.contains("轮次"), "第 {sample} 次采样：不能重复提交（{refused}）");
    }

    // The card that was open all along is still answerable.
    let request = snapshot_of(&snapshot.id).pending[0].clone();
    respond_permission(&snapshot.id, &request, Some("allow-once")).expect("挂起卡仍可作答");
    let answer = answer_rx.recv_timeout(Duration::from_secs(10)).expect("卡已应答");
    // The original option id travels back to the agent, in whichever outcome
    // envelope this version uses (the v2 envelope itself is T3's subject).
    let sent = answer.to_string();
    assert!(sent.contains("selected") && sent.contains("allow-once"), "按原选项编号回传：{sent}");

    // Only the agent's own idle settles the turn.
    go_tx.send(()).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let idle = snapshot_of(&snapshot.id);
    assert_eq!(idle.foreground.state, "idle");
    assert_eq!(idle.last_turn_reason, "end_turn");
    assert!(idle.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Turn(turn) if turn.reason == "end_turn")));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn the_first_state_update_after_the_answer_keeps_the_turn_open_until_idle() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        assert!(prompt["params"].get("idempotencyKey").is_none(), "普通提交不带幂等键");
        // The agent confirms the insertion under its own message id and says
        // nothing about the turn.
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        // The first state arrives right after the answer, as a real v2 agent
        // does: it says "running", which settles nothing.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        chunk(&agent, "v2-1", "agent_message_chunk", "a-1", "先跑测试");
        // A background job the agent started, listed while the foreground runs.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "state_update",
                "state": "running",
                "background": [{ "kind": "terminal", "id": "term-9", "title": "npm test", "state": "running" }],
            }),
        );
        // The turn is held open until the test has read the confirmation and the
        // running state: nothing but the agent's own state may end it.
        let _ = held_tx.send(());
        let _ = go_rx.recv_timeout(Duration::from_secs(10));
        // The foreground goes idle; the background job is still running.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "state_update",
                "state": "idle",
                "stopReason": "end_turn",
                "background": [{ "kind": "terminal", "id": "term-9", "title": "npm test", "state": "running" }],
            }),
        );
        agent.stay_connected();
    });

    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    assert_eq!(snapshot.foreground.insertion.state, "none");
    prompt_with(&snapshot.id, "跑测试", &[], None).unwrap();
    held_rx.recv_timeout(Duration::from_secs(10)).expect("agent 已确认插入并报告运行");

    // "was my message taken": confirmed, under the agent's own id, in place.
    let running = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.foreground.insertion.state == "confirmed"
                && current.foreground.state == "running"
                && !current.background.items.is_empty())
                .then_some(current)
        },
        "插入确认与运行中的前台",
    );
    assert_eq!(running.foreground.insertion.message_id.as_deref(), Some("u-1"));
    let user = messages(&running).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.id, "u-1", "确认后用户消息按 agent 的消息编号归位");
    assert!(
        running.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))),
        "prompt 返回不结束轮次：{:?}",
        kinds(&running)
    );
    assert_eq!(running.state, "running", "前台仍在运行");
    assert!(running.background.known);
    assert_eq!(running.background.items[0].id, "term-9");
    assert_eq!(running.background.items[0].kind, "terminal");
    assert_eq!(running.background.items[0].state, "running");

    go_tx.send(()).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let idle = snapshot_of(&snapshot.id);
    assert_eq!(idle.foreground.state, "idle");
    assert_eq!(idle.foreground.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(idle.last_turn_reason, "end_turn");
    assert_eq!(idle.background.items.len(), 1, "前台空闲不带走后台任务");
    assert!(idle.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Turn(turn) if turn.reason == "end_turn")));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_background_list_that_was_never_reported_is_not_an_empty_list() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        // A state update with no background field: the agent reported nothing
        // about background work at all.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        let next = agent.next_line();
        // Now it reports the list, explicitly empty.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running", "background": [] }));
        reply(&agent, &next, json!({ "messageId": "u-2" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "一", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let unknown = snapshot_of(&snapshot.id);
    assert!(!unknown.background.known, "没有报告过就没有列表");
    assert!(unknown.background.items.is_empty());

    prompt_with(&snapshot.id, "二", &[], None).unwrap();
    let known = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            current.background.known.then_some(current)
        },
        "显式空列表",
    );
    assert!(known.background.items.is_empty(), "报告为空与没报告不同");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// The agent may read the prompt and report the turn's end before the write
/// returns on the prompting thread. On a loaded machine that happened in CI and
/// the idle was dropped, so the turn never ended. The pause holds that window
/// open on this thread only, so the race is reproduced every time.
#[test]
fn an_idle_that_arrives_before_the_prompt_write_returns_still_ends_the_turn() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    test_hooks::set_pause_after_prompt_write(Some(Duration::from_millis(400)));
    let prompted = prompt_with(&snapshot.id, "一", &[], None);
    test_hooks::set_pause_after_prompt_write(None);
    prompted.unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let settled = snapshot_of(&snapshot.id);
    assert_eq!(settled.last_turn_reason, "end_turn", "轮次以 agent 自己的结束原因结算");
    assert_eq!(settled.foreground.state, "idle");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_turn_ends_on_the_agents_idle_state_not_on_the_prompt_answer() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        // The answer even carries a stop reason; the turn still stays open until
        // the agent reports its own state.
        reply(&agent, &prompt, json!({ "messageId": "u-1", "stopReason": "end_turn" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "requires_action" }));
        let _ = held_tx.send(());
        let _ = go_rx.recv_timeout(Duration::from_secs(10));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "max_tokens" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "继续", &[], None).unwrap();
    held_rx.recv_timeout(Duration::from_secs(10)).expect("agent 已报告等待操作");
    wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.foreground.insertion.state == "confirmed").then_some(current)
        },
        "插入确认",
    );
    let waiting = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.foreground.state == "requires_action").then_some(current)
        },
        "等待操作的前台状态",
    );
    assert_eq!(waiting.foreground.insertion.state, "confirmed");
    assert_eq!(waiting.state, "running", "等待操作期间轮次仍然开着");
    assert!(
        waiting.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))),
        "prompt 结果没有结束轮次：{:?}",
        kinds(&waiting)
    );
    go_tx.send(()).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let ended = snapshot_of(&snapshot.id);
    assert_eq!(ended.last_turn_reason, "limit", "轮次理由来自 idle 状态");
    assert_eq!(ended.foreground.stop_reason.as_deref(), Some("max_tokens"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn an_unknown_state_settles_nothing() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        // States this host does not define: they are reported as unknown and end
        // nothing — the turn stays open until the agent says something the host
        // understands.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "paused" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "waiting_for_human" }));
        let _ = held_tx.send(());
        let _ = go_rx.recv_timeout(Duration::from_secs(10));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑", &[], None).unwrap();
    held_rx.recv_timeout(Duration::from_secs(10)).expect("agent 已报告两个未知状态");

    // Give the reader time to apply both, then check they settled nothing.
    let unknown = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.foreground.state == "unknown" && current.foreground.insertion.state == "confirmed")
                .then_some(current)
        },
        "未知状态的前台",
    );
    assert_eq!(unknown.foreground.state, "unknown");
    assert!(
        unknown.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))),
        "未知状态不能结束轮次：{:?}",
        kinds(&unknown)
    );
    assert_ne!(unknown.state, "ready", "未知状态不能回到可再提交");
    assert!(prompt_with(&snapshot.id, "再来", &[], None).is_err(), "未知状态不能重复提交");

    go_tx.send(()).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let idle = snapshot_of(&snapshot.id);
    assert_eq!(idle.foreground.state, "idle");
    assert_eq!(idle.last_turn_reason, "end_turn");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_disconnect_before_the_confirmation_leaves_the_result_unknown() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let _prompt = agent.next_line();
        // The agent stops talking without answering: the connection ends.
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "看一下", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(10)).unwrap();
    let current = wait_for(
        || {
            let s = snapshot_of(&snapshot.id);
            let has_turn = s.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Turn(_)));
            (has_turn && s.foreground.insertion.state != "sent").then_some(s)
        },
        "断线后的轮次与插入状态收敛",
    );
    assert_eq!(current.foreground.insertion.state, "unknown", "断线不能标成已插入");
    assert_eq!(current.last_turn_reason, "disconnected");
    assert_ne!(current.foreground.state, "idle", "断线不是空闲");
    let ends: Vec<&str> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Turn(turn) => Some(turn.reason),
            _ => None,
        })
        .collect();
    assert_eq!(ends, vec!["disconnected"], "只有断线带来的结束，且理由明确：{:?}", kinds(&current));
    // Nothing was sent twice: the turn is over and no prompt was re-issued.
    assert!(prompt_with(&snapshot.id, "再看一次", &[], None).is_err(), "连接已断，不能自动重发");
    worker.join().unwrap();
}

#[test]
fn one_message_id_never_merges_two_entity_types() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        chunk(&agent, "v2-1", "agent_message_chunk", "m1", "回复");
        chunk(&agent, "v2-1", "agent_thought_chunk", "m1", "想法");
        chunk(&agent, "v2-1", "user_message_chunk", "m1", "用户");
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "session_message",
                "messageId": "m1",
                "senderSessionId": "child-1",
                "recipientSessionId": "v2-1",
                "content": [{ "type": "text", "text": "会话间消息" }],
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "你好", &[], None).unwrap();
    let current = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (messages(&current).len() >= 5).then_some(current)
        },
        "四种消息并存",
    );
    let by_id: Vec<(String, String)> = roles(&current);
    let four: Vec<&(String, String)> = by_id
        .iter()
        .filter(|(_, id)| id.starts_with("m1"))
        .collect();
    assert_eq!(four.len(), 4, "相同 messageId 的四种消息互不合并：{by_id:?}");
    let roles_of: Vec<&str> = four.iter().map(|(role, _)| role.as_str()).collect();
    assert_eq!(roles_of, vec!["agent", "thought", "user", "session"]);
    let session_message = messages(&current).into_iter().find(|message| message.role == "session").unwrap();
    assert_eq!(session_message.sender.as_deref(), Some("child-1"));
    assert_eq!(session_message.recipient.as_deref(), Some("v2-1"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_tool_update_keeps_clears_or_replaces_each_field_and_appends_chunks() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        // The first update creates the call.
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "title": "运行测试", "kind": "execute", "status": "in_progress" }),
        );
        // An update that names some fields leaves the others alone.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "c1",
                "title": "运行集成测试",
                "content": [{ "type": "content", "content": { "type": "text", "text": "第一段" } }],
                "locations": [{ "path": "/work/a.rs", "line": 3 }],
            }),
        );
        // A content chunk appends to the content the update replaced.
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "c1", "content": { "type": "content", "content": { "type": "text", "text": "第二段" } } }),
        );
        // `null` clears: content and locations go, the title stays.
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "content": null, "locations": null }),
        );
        // A chunk naming an unknown call creates it.
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "c2", "content": { "type": "content", "content": { "type": "text", "text": "先到的片段" } } }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c2", "status": "paused" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c2", "status": "cancelled" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let calls = tools(&current);
    let first = calls.iter().find(|call| call.call_id == "c1").unwrap();
    assert_eq!(first.title, "运行集成测试", "字段被替换后保留");
    assert!(first.content.is_empty(), "null 清空内容数组");
    assert!(first.locations.is_empty(), "null 清空位置数组");
    let second = calls.iter().find(|call| call.call_id == "c2").unwrap();
    assert_eq!(second.content.len(), 1, "未见过编号的片段创建调用");
    assert_eq!(second.status, "cancelled", "取消是这一调用自己的终局");
    assert_eq!(calls.iter().filter(|call| call.call_id == "c1").count(), 1, "更新原位合并");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_content_chunk_survives_a_later_full_replacement() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "title": "读文件", "kind": "read" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "c1", "content": { "type": "content", "content": { "type": "text", "text": "片段一" } } }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "c1", "content": { "type": "content", "content": { "type": "text", "text": "片段二" } } }));
        // A full content array replaces what the chunks built.
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "content": [{ "type": "content", "content": { "type": "text", "text": "全量" } }] }),
        );
        // And a later chunk appends after that replacement.
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "c1", "content": { "type": "content", "content": { "type": "text", "text": "再追加" } } }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "读", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let call = tools(&snapshot_of(&snapshot.id)).into_iter().find(|call| call.call_id == "c1").unwrap();
    let texts: Vec<&str> = call
        .content
        .iter()
        .filter_map(|content| match content {
            AcpToolContent::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, vec!["全量", "再追加"], "全量替换后再追加");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn every_diff_kind_is_told_apart() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "c1",
                "title": "改文件",
                "kind": "edit",
                "content": [
                    { "type": "diff", "path": "added-empty.ts", "newText": "" },
                    { "type": "diff", "path": "changed.ts", "oldText": "一", "newText": "二" },
                    { "type": "diff", "path": "gone.ts", "oldText": "一" },
                    { "type": "diff", "path": "new-name.ts", "oldPath": "old-name.ts", "oldText": "一", "newText": "一" },
                    { "type": "diff", "path": "copy.ts", "oldPath": "source.ts", "copied": true, "oldText": "一", "newText": "一" },
                    { "type": "diff", "path": "logo.png", "isBinary": true, "newText": "" },
                    { "type": "diff", "path": "hunk.ts", "oldText": "一", "newText": "二", "hunks": [{ "start": 4 }] },
                ],
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "改", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let call = tools(&snapshot_of(&snapshot.id)).into_iter().find(|call| call.call_id == "c1").unwrap();
    let diffs: Vec<(String, &'static str, bool, bool)> = call
        .content
        .iter()
        .filter_map(|content| match content {
            AcpToolContent::Diff { change, is_binary, partial, path, .. } => Some((path.clone(), *change, *is_binary, *partial)),
            _ => None,
        })
        .collect();
    assert_eq!(
        diffs,
        vec![
            ("added-empty.ts".to_owned(), "add", false, false),
            ("changed.ts".to_owned(), "modify", false, false),
            ("gone.ts".to_owned(), "delete", false, false),
            ("new-name.ts".to_owned(), "rename", false, false),
            ("copy.ts".to_owned(), "copy", false, false),
            ("logo.png".to_owned(), "binary", true, false),
            ("hunk.ts".to_owned(), "patch", false, true),
        ]
    );
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn plans_are_kept_per_id_and_removed_without_moving_the_others() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(&agent, "v2-1", json!({ "sessionUpdate": "plan_update", "planId": "p1", "entries": [{ "content": "第一份", "priority": "high", "status": "pending" }] }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "plan_update", "planId": "p2", "entries": [{ "content": "第二份", "priority": "low", "status": "pending" }] }));
        // Updating the first plan leaves it where it first appeared.
        update(&agent, "v2-1", json!({ "sessionUpdate": "plan_update", "planId": "p1", "markdown": "- [x] 第一份", "entries": [{ "content": "第一份已改", "priority": "high", "status": "completed" }] }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "plan_removed", "planId": "p2" }));
        chunk(&agent, "v2-1", "agent_message_chunk", "a-1", "计划已更新");
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "计划", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let plans = &current.plans;
    assert_eq!(plans.len(), 1, "移除后只剩一份计划");
    assert_eq!(plans[0].plan_id, "p1");
    assert_eq!(plans[0].entries[0].content, "第一份已改");
    assert_eq!(plans[0].markdown.as_deref(), Some("- [x] 第一份"));
    assert_eq!(current.plan.len(), 1, "旧字段跟随最新计划");
    // Its timeline place is the one it first took, before the turn's reply.
    let order: Vec<&str> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Plan(plan) => Some(plan.plan_id.as_str()),
            AcpTimelineItem::Message(message) => Some(message.role),
            _ => None,
        })
        .collect();
    assert_eq!(order, vec!["user", "p1", "agent"], "计划的位置在首次出现处固定：{order:?}");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn an_agent_notice_keeps_its_source_and_a_compaction_merges_its_summary() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(&agent, "v2-1", json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "running", "progress": 1200 }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "compaction_summary_chunk", "compactionId": "c1", "content": { "type": "text", "text": "要点一。" } }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "compaction_summary_chunk", "compactionId": "c1", "content": { "type": "text", "text": "要点二。" } }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "notice", "level": "warning", "code": "rate_limited", "text": "请求过快，稍后重试" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "failed" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "压一下", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let compactions: Vec<&AcpCompaction> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Compaction(compaction) => Some(compaction),
            _ => None,
        })
        .collect();
    assert_eq!(compactions.len(), 1, "分块按 compactionId 合并");
    assert_eq!(compactions[0].summary, "要点一。要点二。");
    assert_eq!(compactions[0].status, "failed");
    assert_eq!(compactions[0].progress, Some(1200));
    let notices: Vec<&AcpNotice> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) => Some(notice),
            _ => None,
        })
        .collect();
    let agent_notice = notices.iter().find(|notice| notice.source == "agent").expect("agent 通知保留来源");
    assert_eq!(agent_notice.code, "rate_limited");
    assert_eq!(agent_notice.level, "warning");
    // The host's own notices are marked as such, never as the agent's.
    assert!(notices.iter().filter(|notice| notice.source == "host").all(|notice| notice.code != "rate_limited"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_child_session_patches_its_own_fields_and_never_moves() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(&agent, "v2-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "title": "排查失败用例", "cwd": "/work/tests", "capabilities": ["cancel"] }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "state": "running", "additionalDirectories": null, "description": "只读排查" }));
        // A later update that names another parent is ignored: the owner is fixed.
        update(&agent, "v2-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "parentSessionId": "child-2", "title": "改名" }));
        // A child of the child, and a child that claims itself.
        update(&agent, "child-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-2", "title": "孙级" }));
        update(&agent, "child-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "title": "自环" }));
        // The child's own plan and usage stay with the child; its commands never
        // become this conversation's commands.
        update(&agent, "child-1", json!({ "sessionUpdate": "plan", "entries": [{ "content": "子计划", "priority": "low", "status": "pending" }] }));
        update(&agent, "child-1", json!({ "sessionUpdate": "usage_update", "used": 120, "size": 2000 }));
        update(&agent, "child-1", json!({ "sessionUpdate": "available_commands_update", "availableCommands": [{ "name": "child-only", "description": "x" }] }));
        // The same call id in the parent and in the child are two calls.
        update(&agent, "child-1", json!({ "sessionUpdate": "tool_call", "toolCallId": "call-1", "title": "子调用", "kind": "execute" }));
        // The child's own foreground state and its stop reason stay on the
        // child's record; they never settle this conversation's turn.
        update(&agent, "child-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "tool_call", "toolCallId": "call-1", "title": "父调用", "kind": "other" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "排查", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let children: Vec<&AcpSubagent> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Subagent(child) => Some(child),
            _ => None,
        })
        .collect();
    let child = children.iter().find(|child| child.session_id == "child-1").unwrap();
    assert_eq!(child.parent, None, "父会话登记的子会话没有更上层的父");
    assert_eq!(child.title.as_deref(), Some("改名"), "省略的字段保留，命名的字段替换");
    assert_eq!(child.description.as_deref(), Some("只读排查"));
    assert_eq!(child.cwd.as_deref(), Some("/work/tests"));
    assert_eq!(child.additional_directories, Some(Vec::new()), "null 清空附加目录：{child:?}");
    assert_eq!(child.capabilities, vec!["cancel".to_owned()]);
    assert_eq!(child.plan.len(), 1, "子会话的计划归子会话");
    assert_eq!(child.usage.as_ref().map(|usage| usage.used), Some(120));
    assert_eq!(child.state.as_deref(), Some("idle"), "子会话自己的前台状态：{child:?}");
    assert_eq!(child.stop_reason.as_deref(), Some("end_turn"), "子会话的 stopReason 不被丢弃：{child:?}");
    assert_eq!(current.last_turn_reason, "end_turn", "父会话的轮次按自己的 idle 结算");
    assert_eq!(current.foreground.stop_reason.as_deref(), Some("end_turn"));
    let grandchild = children
        .iter()
        .find(|child| child.session_id == "child-2")
        .map(|_child| children.iter().find(|other| other.session_id == "child-2"));
    assert!(grandchild.is_some(), "孙级子会话被登记");
    let nested = current.timeline.iter().filter_map(|item| match item {
        AcpTimelineItem::Subagent(child) if child.session_id == "child-2" => Some(child),
        _ => None,
    });
    for nested in nested {
        assert_eq!(nested.parent.as_deref(), Some("child-1"), "孙级挂在子会话下");
    }
    assert!(current.commands.is_empty(), "子会话的命令不进入父会话：{:?}", current.commands);
    let calls = tools(&current);
    assert_eq!(calls.len(), 2, "父子相同的调用编号是两次调用：{calls:?}");
    assert!(calls.iter().any(|call| call.title == "父调用" && call.subagent.is_none()));
    assert!(calls.iter().any(|call| call.title == "子调用" && call.subagent.as_deref() == Some("child-1")));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_resume_replays_history_once_and_the_replay_end_is_not_an_idle_turn() {
    let directory = temp_dir();
    let mut start = v2_spec(directory.path());
    start.resume_native_id = Some("native-9".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 2,
                "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                "capabilities": v2_capabilities(),
            }),
        );
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        assert_eq!(resume["params"]["replayFrom"], json!({ "type": "start" }), "整段回放");
        reply(&agent, &resume, json!({ "sessionId": "native-9" }));
        // History: one message, one card that can no longer be answered, one
        // notice that is history too.
        chunk(&agent, "native-9", "agent_message_chunk", "m1", "历史回复");
        agent.send(json!({
            "jsonrpc": "2.0", "id": 71, "method": "session/request_permission",
            "params": {
                "sessionId": "native-9",
                "toolCall": { "toolCallId": "old-call" },
                "options": [{ "optionId": "allow-once", "name": "允许一次", "kind": "allow_once" }],
            },
        }));
        let answer = agent.next_line();
        let (answered, result) = (answer.clone(), answer["result"].clone());
        assert_eq!(answered["id"], 71);
        update(&agent, "native-9", json!({ "sessionUpdate": "notice", "level": "info", "code": "old", "text": "历史通知" }));
        update(&agent, "native-9", json!({ "sessionUpdate": "replay_complete" }));
        // Live output repeats the same message id: it must merge, not duplicate.
        chunk(&agent, "native-9", "agent_message_chunk", "m1", "，接着实时");
        // And a live notice is shown.
        update(&agent, "native-9", json!({ "sessionUpdate": "notice", "level": "info", "code": "live", "text": "现在" }));
        agent.stay_connected();
        result
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.version, 2);
    let replayed = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (messages(&current).iter().any(|message| message.text.contains("接着实时"))).then_some(current)
        },
        "回放后的实时输出",
    );
    let replies: Vec<AcpMessage> = messages(&replayed).into_iter().filter(|message| message.role == "agent").collect();
    assert_eq!(replies.len(), 1, "实时与回放按实体键去重：{replies:?}");
    assert_eq!(replies[0].text, "历史回复，接着实时");
    assert!(replayed.pending.is_empty(), "历史授权卡不可再答");
    assert!(replayed.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))), "回放结束不伪造轮次结束");
    let notices: Vec<String> = replayed
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) => Some(notice.code.to_owned()),
            _ => None,
        })
        .collect();
    assert!(!notices.contains(&"old".to_owned()), "历史通知不回放");
    assert!(notices.contains(&"live".to_owned()), "实时通知照常显示：{notices:?}");
    assert_eq!(replayed.resume, "resumed");
    assert_eq!(replayed.foreground.state, "unknown", "回放结束不是空闲");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_display_terminal_shows_bytes_across_a_character_boundary_and_never_runs_anything() {
    let directory = temp_dir();
    let marker = directory.path().join("cliora-should-not-exist");
    let (io, mut agent) = pair();
    let worker_marker = marker.clone();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "terminal_update",
                "terminalId": "term-9",
                "command": format!("touch {}", worker_marker.display()),
                "cwd": "/work",
            }),
        );
        // "终端" in UTF-8, split in the middle of its first character.
        let bytes = "终端".as_bytes();
        let (head, tail) = bytes.split_at(1);
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "terminal_output_chunk", "terminalId": "term-9", "dataBase64": base64::engine::general_purpose::STANDARD.encode(head) }),
        );
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "terminal_output_chunk", "terminalId": "term-9", "dataBase64": base64::engine::general_purpose::STANDARD.encode(tail) }),
        );
        // ACP v2 `terminal_output_chunk.data` carries RFC 4648 base64 bytes (`contentEncoding: "base64"`),
        // matching real Codex ACP v2 output chunks such as `DQo=` (`\r\n`).
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "terminal_output_chunk",
                "terminalId": "term-9",
                "data": base64::engine::general_purpose::STANDARD.encode("输出完成\r\n".as_bytes()),
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "terminal_update", "terminalId": "term-9", "exitStatus": { "exitCode": 0, "signal": null } }));
        // Authoritative `terminal_update.output.data` base64 snapshot replaces a display terminal's text.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "terminal_update",
                "terminalId": "term-snap",
                "command": "rg foo",
                "cwd": "/work",
                "output": {
                    "data": base64::engine::general_purpose::STANDARD.encode("snapshot line\r\n".as_bytes()),
                    "truncated": true,
                },
                "exitStatus": { "exitCode": 1, "signal": null },
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑", &[], None).unwrap();
    let done = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.terminals.iter().any(|terminal| terminal.terminal_id == "term-9" && terminal.exit_status.is_some())
                && current.terminals.iter().any(|terminal| terminal.terminal_id == "term-snap" && terminal.exit_status.is_some()))
                .then_some(current)
        },
        "展示终端的退出",
    );
    let terminal = done.terminals.iter().find(|terminal| terminal.terminal_id == "term-9").unwrap();
    assert_eq!(terminal.output, "终端输出完成\r\n", "跨字符边界的字节与 base64 data 字段正确解码");
    assert!(terminal.agent_owned, "展示终端归 agent，不能操作");
    assert_eq!(terminal.exit_status.as_ref().and_then(|exit| exit.exit_code), Some(0));
    assert!(terminal.released);
    let snap = done.terminals.iter().find(|terminal| terminal.terminal_id == "term-snap").unwrap();
    assert_eq!(snap.output, "snapshot line\r\n", "terminal_update.output.data 快照按 base64 解码");
    assert!(snap.truncated);
    assert_eq!(snap.exit_status.as_ref().and_then(|exit| exit.exit_code), Some(1));
    assert!(!marker.exists(), "v2 展示事件不在本机执行命令");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let term9_full_events = events_of(&snapshot.id)
        .into_iter()
        .filter(|event| matches!(&event.update, AcpUpdate::Terminal { terminal } if terminal.terminal_id == "term-9"))
        .count();
    assert_eq!(term9_full_events, 1, "展示终端仅在首次打开时下发完整 Terminal 对象，后续输出块只发增量");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn media_records_are_bounded_and_readable_by_id() {
    let directory = temp_dir();
    let png: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    let encoded = base64::engine::general_purpose::STANDARD.encode(png);
    let expected = encoded.clone();
    let attachment = AcpAttachment::Image { mime_type: "image/png".into(), data_base64: encoded.clone() };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        // The agent sends a picture back, then a tool returns one.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "agent_message_chunk",
                "messageId": "a-1",
                "content": { "type": "image", "mimeType": "image/png", "data": encoded.clone() },
            }),
        );
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "c1",
                "title": "截图",
                "content": [{ "type": "content", "content": { "type": "image", "mimeType": "image/png", "data": encoded.clone() } }],
            }),
        );
        // An unknown format keeps its identity and says why.
        update(
            &agent,
            "v2-1",
            json!({
                "sessionUpdate": "tool_call_content_chunk",
                "toolCallId": "c1",
                "content": { "type": "content", "content": { "type": "image", "mimeType": "image/tiff", "data": "AAAA" } },
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "看图", &[attachment], None).unwrap();
    let current = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            let user_bound = current.media.iter().any(|record| {
                record.source == "user" && record.message_id.as_deref() == Some("u-1")
            });
            (current.media.len() >= 4 && user_bound).then_some(current)
        },
        "媒体记录",
    );
    let user_media = current.media.iter().find(|record| record.source == "user").unwrap();
    assert_eq!(user_media.message_id.as_deref(), Some("u-1"), "用户图片绑定确认后的消息编号");
    assert!(user_media.available);
    let blob = media_blob(&snapshot.id, &user_media.id).expect("原始字节按编号可取");
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(blob.data_base64).unwrap(), png);
    let inbound = current.media.iter().find(|record| record.source == "inbound").unwrap();
    assert_eq!(inbound.message_id.as_deref(), Some("a-1"));
    let tool_media = current.media.iter().find(|record| record.source == "tool").unwrap();
    assert_eq!(tool_media.tool_call_id.as_deref(), Some("c1"));
    let unsupported = current.media.iter().find(|record| record.reason == Some("unsupported")).unwrap();
    assert!(!unsupported.available);
    assert!(media_blob(&snapshot.id, &unsupported.id).unwrap_err().contains("无法预览"));
    // The tool call names the media records it produced, never the bytes.
    let call = tools(&current).into_iter().find(|call| call.call_id == "c1").unwrap();
    let ids: Vec<Option<String>> = call
        .content
        .iter()
        .filter_map(|content| match content {
            AcpToolContent::Image { media_id, .. } => Some(media_id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(ids.len(), 2, "工具图片没有被丢弃");
    assert!(ids.iter().all(|id| id.is_some()), "工具图片按媒体记录给出编号");
    assert!(!serde_json::to_string(&current).unwrap().contains(&expected), "快照不携带图片数据");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_replayed_session_keeps_the_restore_notice_once() {
    let directory = temp_dir();
    let mut start = v2_spec(directory.path());
    start.resume_native_id = Some("native-9".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 2,
                "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                "capabilities": v2_capabilities(),
            }),
        );
        let resume = agent.next_line();
        reply(&agent, &resume, json!({ "sessionId": "native-9" }));
        chunk(&agent, "native-9", "agent_message_chunk", "m1", "历史");
        update(&agent, "native-9", json!({ "sessionUpdate": "replay_complete" }));
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    host_notice(&snapshot.id, "info", "restored", "已恢复上次的原生会话");
    let current = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (messages(&current).iter().any(|message| message.text == "历史")).then_some(current)
        },
        "回放完成",
    );
    let restored = current
        .timeline
        .iter()
        .filter(|item| matches!(item, AcpTimelineItem::Notice(notice) if notice.code == "restored"))
        .count();
    assert_eq!(restored, 1, "恢复提示只出现一次：{:?}", kinds(&current));
    assert_eq!(current.resume, "resumed");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// The pinned v2 event fixture, read at compile time: the frames the tests below
/// drive the host with are the frames the fixture documents, so a wire change is
/// a deliberate fixture change and a test change.
const V2_EVENTS: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/acp/v2-events.json"));

fn fixture() -> Value {
    serde_json::from_str(V2_EVENTS).expect("v2-events.json 是合法 JSON")
}

/// One `sessionUpdate` from the fixture, addressed to the given session.
fn fixture_update(agent: &Agent, session: &str, path: &[&str]) {
    let mut value = fixture();
    for key in path {
        value = value.get(*key).cloned().unwrap_or(Value::Null);
    }
    assert!(value.is_object(), "夹具缺少 {}", path.join("."));
    update(agent, session, value);
}

#[test]
fn a_v2_stop_without_any_state_update_stays_stopping_until_the_session_ends() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (stopped_tx, stopped_rx) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        // The agent answers the stop request but never reports its own state: it
        // is exactly the peer this host cannot settle for.
        let cancel = agent.next_line();
        assert_eq!(cancel["method"], "session/cancel");
        let _ = stopped_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑", &[], None).unwrap();
    wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.foreground.insertion.state == "confirmed").then_some(current)
        },
        "插入确认",
    );
    cancel(&snapshot.id).unwrap();
    stopped_rx.recv_timeout(Duration::from_secs(10)).expect("agent 收到会话取消");

    // A deliberate "nothing happens" window: the stop was asked for and the agent
    // said nothing about its turn, so it must stay stopping — no invented reason,
    // no ready, no second submission.
    for sample in 0..4 {
        std::thread::sleep(Duration::from_millis(250));
        let current = snapshot_of(&snapshot.id);
        assert_eq!(current.state, "stopping", "第 {sample} 次采样：停止等待确认");
        assert_eq!(current.foreground.state, "unknown", "第 {sample} 次采样：前台仍未上报");
        assert!(
            current.timeline.iter().all(|item| !matches!(item, AcpTimelineItem::Turn(_))),
            "第 {sample} 次采样：没有 agent 的确认就不生成轮次结束：{:?}",
            kinds(&current)
        );
        assert!(prompt_with(&snapshot.id, "再来", &[], None).is_err(), "第 {sample} 次采样：不能重复提交");
    }
    // Only ending the conversation settles it; nothing claimed success, and the
    // host never invented the agent's confirmation.
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn the_pinned_v2_event_fixture_is_what_the_host_accepts() {
    // Every section the fixture documents is used here, so none of it can drift
    // away from what the host reads.
    let document = fixture();
    for section in [
        "state_update",
        "promptResult",
        "toolCallUpdate",
        "toolCallContentChunk",
        "diffChanges",
        "plans",
        "notice",
        "compaction",
        "terminal",
        "subagent",
        "subagentStateUpdate",
        "sessionMessage",
        "replayComplete",
    ] {
        assert!(document.get(section).is_some(), "夹具缺少 {section}");
    }
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        let mut result = fixture();
        result = std::mem::take(&mut result["promptResult"]["inserted"]);
        reply(&agent, &prompt, result);
        fixture_update(&agent, "v2-1", &["state_update", "withBackground"]);
        // A tool created by an update, patched, extended by a chunk, then cleared.
        fixture_update(&agent, "v2-1", &["toolCallUpdate", "creates"]);
        fixture_update(&agent, "v2-1", &["toolCallUpdate", "patches"]);
        fixture_update(&agent, "v2-1", &["toolCallContentChunk"]);
        fixture_update(&agent, "v2-1", &["toolCallUpdate", "clears"]);
        // Every diff kind the fixture documents.
        let mut diffs = fixture();
        let list = std::mem::take(&mut diffs["diffChanges"]);
        update(
            &agent,
            "v2-1",
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c9", "title": "改文件", "kind": "edit",
                "content": list.as_object().map(|map| map.values().cloned().collect::<Vec<_>>()).unwrap_or_default() }),
        );
        // The plan is first written with Markdown, then updated without it: the
        // Markdown is kept (an omitted field is unchanged), the entries replaced.
        fixture_update(&agent, "v2-1", &["plans", "updateWithMarkdown"]);
        fixture_update(&agent, "v2-1", &["plans", "update"]);
        fixture_update(&agent, "v2-1", &["plans", "removed"]);
        fixture_update(&agent, "v2-1", &["notice"]);
        fixture_update(&agent, "v2-1", &["compaction", "update"]);
        fixture_update(&agent, "v2-1", &["compaction", "summaryChunk"]);
        fixture_update(&agent, "v2-1", &["compaction", "failed"]);
        fixture_update(&agent, "v2-1", &["terminal", "update"]);
        fixture_update(&agent, "v2-1", &["terminal", "outputChunkBytes"]);
        fixture_update(&agent, "v2-1", &["terminal", "exit"]);
        fixture_update(&agent, "v2-1", &["subagent", "first"]);
        // A patch and a usage report arrive through the conversation that owns the
        // child; a child naming itself as a child is refused (see the subagent
        // test), so this is how a real parent reports one.
        fixture_update(&agent, "v2-1", &["subagent", "patch"]);
        // The child reports its own foreground state, stop reason included: that
        // reason belongs to the child's record, not to this conversation's turn.
        fixture_update(&agent, "child-1", &["subagentStateUpdate", "idle"]);
        fixture_update(&agent, "v2-1", &["subagent", "usage"]);
        fixture_update(&agent, "v2-1", &["sessionMessage"]);
        fixture_update(&agent, "v2-1", &["state_update", "explicitlyEmptyBackground"]);
        fixture_update(&agent, "v2-1", &["state_update", "foregroundWithReason"]);
        fixture_update(&agent, "v2-1", &["replayComplete"]);
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "按夹具走一遍", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);

    // The prompt answer confirmed insertion, and the idle state settled it.
    assert_eq!(current.foreground.insertion.state, "confirmed");
    assert_eq!(current.foreground.state, "idle");
    assert_eq!(current.last_turn_reason, "end_turn");
    assert!(current.background.known && current.background.items.is_empty(), "夹具的显式空列表");
    // The tool call from the fixture: created by an update, patched, chunked, then
    // cleared by `null`.
    let call = tools(&current).into_iter().find(|call| call.call_id == "call-1").unwrap();
    assert_eq!(call.title, "运行集成测试");
    assert!(call.content.is_empty(), "null 清空内容");
    assert!(call.locations.is_empty(), "null 清空位置");
    // Every documented diff kind is told apart.
    let kinds_seen: Vec<&str> = tools(&current)
        .into_iter()
        .find(|call| call.call_id == "c9")
        .unwrap()
        .content
        .iter()
        .filter_map(|content| match content {
            AcpToolContent::Diff { change, .. } => Some(*change),
            _ => None,
        })
        .collect();
    assert!(kinds_seen.contains(&"add") && kinds_seen.contains(&"delete") && kinds_seen.contains(&"binary"), "{kinds_seen:?}");
    // One plan stays (p2 was removed) and keeps its first place.
    assert_eq!(current.plans.len(), 1);
    assert_eq!(current.plans[0].plan_id, "p1");
    assert_eq!(current.plans[0].entries.len(), 1, "后一条更新替换条目");
    assert_eq!(current.plans[0].entries[0].content, "读代码");
    assert_eq!(current.plans[0].markdown.as_deref(), Some("- [x] 读代码"), "省略 markdown 的更新保留它");
    // The compaction merged its chunks and ended failed; the notice keeps its source.
    let compaction = current
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Compaction(compaction) => Some(compaction),
            _ => None,
        })
        .expect("压缩条目");
    assert_eq!(compaction.status, "failed");
    assert_eq!(compaction.summary, "要点一");
    assert!(current.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Notice(notice) if notice.source == "agent" && notice.code == "rate_limited")));
    // The display terminal decoded its byte chunk and its exit.
    let terminal = current.terminals.iter().find(|terminal| terminal.terminal_id == "term-9").expect("展示终端");
    assert_eq!(terminal.output, "终");
    assert_eq!(terminal.exit_status.as_ref().and_then(|exit| exit.exit_code), Some(0));
    // The child session keeps its own state and the stop reason it reported, and
    // neither leaks into this conversation's turn.
    let child = current
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(child) if child.session_id == "child-1" => Some(child),
            _ => None,
        })
        .expect("子会话");
    assert_eq!(child.additional_directories, Some(Vec::new()), "null 清空附加目录：{child:?}");
    assert_eq!(child.title.as_deref(), Some("排查失败用例"), "未被 patch 的标题保留");
    assert_eq!(child.state.as_deref(), Some("idle"), "子会话自己的前台状态：{child:?}");
    assert_eq!(child.stop_reason.as_deref(), Some("end_turn"), "子会话的 stopReason 归子会话：{child:?}");
    assert_eq!(child.usage.as_ref().map(|usage| usage.used), Some(120));
    // The session message kept both ends.
    let relayed = messages(&current).into_iter().find(|message| message.role == "session").expect("会话间消息");
    assert_eq!(relayed.sender.as_deref(), Some("child-1"));
    assert_eq!(relayed.recipient.as_deref(), Some("session-1"));
    // A replay end that arrives outside a replay changes nothing.
    assert_eq!(current.foreground.state, "idle");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn an_idempotency_key_travels_only_with_the_retry_that_asked_for_it() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let first = agent.next_line();
        let first_type = first["params"].get("idempotencyKey").cloned();
        reply(&agent, &first, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        let retried = agent.next_line();
        let retried_type = retried["params"].get("idempotencyKey").cloned();
        reply(&agent, &retried, json!({ "messageId": "u-2" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        let plain = agent.next_line();
        let plain_type = plain["params"].get("idempotencyKey").cloned();
        reply(&agent, &plain, json!({ "messageId": "u-3" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
        (first_type, retried_type, plain_type)
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "一", &[], Some("submit-1")).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    prompt_with(&snapshot.id, "二", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    prompt_with(&snapshot.id, "三", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    let (first, retried, plain) = worker.join().unwrap();
    assert_eq!(first, Some(json!("submit-1")), "显式提交携带幂等键");
    assert_eq!(retried, None, "键只属于那一次提交");
    assert_eq!(plain, None);
    let _ = events_of(&snapshot.id);
}

#[test]
fn audio_is_sent_only_when_the_agent_declared_it() {
    let directory = temp_dir();
    let mut wav = b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec();
    wav.extend_from_slice(&[0u8; 16]);
    let encoded = base64::engine::general_purpose::STANDARD.encode(&wav);
    let recording = AcpAttachment::Audio { mime_type: "audio/wav".into(), data_base64: encoded.clone() };

    // An agent that declared no audio: the attachment is refused before a turn.
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 2,
                "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                "capabilities": { "session": { "prompt": { "image": {} } } },
            }),
        );
        let created = agent.next_line();
        reply(&agent, &created, json!({ "sessionId": "v2-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    let refused = prompt_with(&snapshot.id, "听一下", std::slice::from_ref(&recording), None).unwrap_err();
    assert!(refused.contains("音频"), "{refused}");
    assert!(messages(&snapshot_of(&snapshot.id)).is_empty(), "被拒绝的附件没有开出一轮");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    // An agent that declared audio: the block is sent, and the recording is kept
    // as media of this conversation, bound to the confirmed message.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        let blocks = prompt["params"]["prompt"].clone();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
        blocks
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "听一下", &[recording], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    wait_for(
        || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
        "音频消息完成插入确认并重绑定媒体 ID",
    );
    let current = snapshot_of(&snapshot.id);
    let audio = current.media.iter().find(|record| record.kind == "audio").expect("音频有媒体记录");
    assert_eq!(audio.source, "user");
    assert_eq!(audio.message_id.as_deref(), Some("u-1"));
    assert_eq!(audio.mime_type, "audio/wav");
    let blob = media_blob(&snapshot.id, &audio.id).unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(blob.data_base64).unwrap(), wav);
    let label = messages(&current)
        .into_iter()
        .find(|message| message.role == "user")
        .and_then(|message| message.attachments.first().cloned())
        .expect("用户消息带音频标签");
    assert_eq!(label.kind, "audio");
    close(&snapshot.id).unwrap();
    let blocks = worker.join().unwrap();
    assert_eq!(blocks[1]["type"], "audio");
    assert_eq!(blocks[1]["mimeType"], "audio/wav");
    assert_eq!(blocks[1]["data"], json!(encoded));
}

#[test]
fn a_child_configuration_stays_with_the_child() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        update(&agent, "v2-1", json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "title": "排查" }));
        // The child declares its own configuration; the conversation keeps its
        // own (which the create answer left empty).
        update(
            &agent,
            "child-1",
            json!({
                "sessionUpdate": "config_option_update",
                "configOptions": [{ "configId": "model", "type": "select", "name": "子模型", "currentValue": "m1",
                    "options": [{ "value": "m1", "name": "模型一" }] }],
            }),
        );
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "排查", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert!(current.config.options.is_empty(), "子会话的配置不替换父会话的控件");
    let child = current
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(child) if child.session_id == "child-1" => Some(child),
            _ => None,
        })
        .expect("子会话已登记");
    assert_eq!(child.config.len(), 1);
    assert_eq!(child.config[0].id, "model");
    assert_eq!(child.config[0].name, "子模型");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_background_report_publishes_the_run_state_without_the_history() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        chunk(&agent, "v2-1", "agent_message_chunk", "a-1", "先跑两个命令");
        let _ = go_rx.recv_timeout(Duration::from_secs(10));
        // Codex re-reports its state each time a background command starts or ends.
        for background in [
            json!([{ "kind": "terminal", "id": "term-1", "title": "npm test", "state": "running" }]),
            json!([
                { "kind": "terminal", "id": "term-1", "title": "npm test", "state": "running" },
                { "kind": "terminal", "id": "term-2", "title": "npm run build", "state": "running" },
            ]),
            json!([]),
        ] {
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running", "background": background }));
        }
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "跑命令", &[], None).unwrap();
    wait_for(
        || messages(&snapshot_of(&snapshot.id)).iter().any(|message| message.id == "a-1").then_some(()),
        "回复开始",
    );
    go_tx.send(()).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();

    let events = events_of(&snapshot.id);
    let statuses: Vec<&AcpStatus> = events
        .iter()
        .filter_map(|event| match &event.update {
            AcpUpdate::Status { status } => Some(status),
            _ => None,
        })
        .collect();
    let lists: Vec<Vec<&str>> = statuses
        .iter()
        .map(|status| status.background.items.iter().map(|item| item.id.as_str()).collect())
        .collect();
    assert!(lists.contains(&vec!["term-1", "term-2"]), "每次后台报告都以状态事件发出：{lists:?}");
    assert!(statuses.iter().all(|status| status.state == "running" || status.state == "ready"));
    // No full conversation was published for a background report.
    let carried = events.iter().any(|event| match &event.update {
        AcpUpdate::Snapshot { snapshot } => snapshot.background.items.iter().any(|item| item.id == "term-2"),
        _ => false,
    });
    assert!(!carried, "后台报告不发布整段会话");
    let idle = snapshot_of(&snapshot.id);
    assert!(idle.background.known && idle.background.items.is_empty());
    assert_eq!(messages(&idle).iter().filter(|message| message.id == "a-1").count(), 1, "历史不受状态事件影响");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn v2_idle_with_error_stop_reason_and_idle_cancel_heal_state_cleanly() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-err-1");
        let sent = agent.next_line();
        assert_eq!(sent["method"], "session/prompt");
        reply(&agent, &sent, json!({ "messageId": "u-1" }));
        update(&agent, "v2-err-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
        update(&agent, "v2-err-1", json!({
            "sessionUpdate": "state_update",
            "state": "idle",
            "stopReason": "error",
            "error": { "code": -32603, "message": "API rate limit reached" },
        }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt_with(&snapshot.id, "排查一下", &[], None).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();

    let settled = snapshot_of(&snapshot.id);
    assert_eq!(settled.state, "ready");
    assert_eq!(settled.last_turn_reason, "failed", "ACP v2 stopReason=error 映射为 failed 而非 unknown");
    assert!(
        settled.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Notice(notice) if notice.code == "prompt_failed" && notice.text.contains("API rate limit reached"))),
        "error.message 应作为轮次失败提示呈现：{:?}",
        settled.timeline
    );

    // Calling cancel when no turn is active still returns the expected error AND
    // republishes a fresh ready snapshot to heal any stale client view.
    let seq_before = settled.seq;
    let err = cancel(&snapshot.id).expect_err("空闲时取消应返回无进行中轮次");
    assert!(err.contains("当前没有进行中的轮次"), "{err}");
    let healed = events_of(&snapshot.id).into_iter().any(|event| {
        event.seq > seq_before
            && matches!(event.update, AcpUpdate::Snapshot { snapshot } if snapshot.state == "ready")
    });
    assert!(healed, "空闲时取消必须重发最新 ready 快照以修复前端状态不同步");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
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

#[test]
fn v2_subagent_terminal_state_withdraws_only_its_own_pending_and_registers_session_content_and_codex_tools() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (cancel_tx, cancel_rx) = std::sync::mpsc::channel::<Value>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-multi-root");
        let p = agent.next_line();
        reply(&agent, &p, json!({ "messageId": "u-1" }));

        // 1) Tool call emitting content: [{ type: "session", sessionId: "child-from-content" }]
        update(
            &agent,
            "v2-multi-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-spawn-content",
                "title": "委托子会话",
                "kind": "other",
                "status": "in_progress",
                "content": [{ "type": "session", "sessionId": "child-from-content" }]
            }),
        );
        // 2) Codex collabAgentToolCall (spawnAgent with receiverThreadIds) + subAgentActivity
        update(
            &agent,
            "v2-multi-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-codex-collab",
                "title": "collabAgentToolCall",
                "status": "completed",
                "rawInput": {
                    "tool": "spawnAgent",
                    "prompt": "Audit auth",
                    "receiverThreadIds": ["child-codex-collab"],
                    "agentsStates": { "child-codex-collab": { "status": "running" } }
                }
            }),
        );
        update(
            &agent,
            "v2-multi-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-codex-activity",
                "title": "subAgentActivity",
                "status": "in_progress",
                "rawInput": {
                    "agentThreadId": "child-codex-collab",
                    "agentPath": "/root/auth-auditor",
                    "status": "running",
                    "summary": "Checking middleware"
                }
            }),
        );

        // Both registered children send permission requests (must route to Scope::Child, NOT Scope::Foreign!).
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 911,
            "method": "session/request_permission",
            "params": {
                "sessionId": "child-from-content",
                "subject": { "toolCall": { "toolCallId": "c1-perm", "kind": "execute", "title": "echo child1" } },
                "options": [{ "optionId": "ok", "name": "允许", "kind": "allow_once" }]
            }
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 912,
            "method": "session/request_permission",
            "params": {
                "sessionId": "child-codex-collab",
                "subject": { "toolCall": { "toolCallId": "c2-perm", "kind": "execute", "title": "echo child2" } },
                "options": [{ "optionId": "ok", "name": "允许", "kind": "allow_once" }]
            }
        }));

        // Child 1 enters terminal failed via child-scoped subagent_state_update -> withdraws ONLY 911!
        update(
            &agent,
            "child-from-content",
            json!({ "sessionUpdate": "subagent_state_update", "state": "failed" }),
        );
        let withdrawn = agent.next_line();
        let _ = cancel_tx.send(withdrawn);

        // Child 2's permission 912 stays open until answered.
        let answered = agent.next_line();
        assert_eq!(answered["id"], 912);
        assert_eq!(answered["result"]["outcome"]["outcome"], "selected");

        update(&agent, "child-codex-collab", json!({ "sessionUpdate": "state_update", "state": "idle" }));
        update(&agent, "v2-multi-root", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });

    let mut start = v2_spec(directory.path());
    start.tool_id = "codex".into();
    let snapshot = open(start, io).unwrap();
    prompt_with(&snapshot.id, "并行子任务", &[], None).unwrap();

    // Child 1's permission 911 is automatically withdrawn when child-from-content fails.
    let withdrawn = cancel_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(withdrawn["id"], 911);
    assert_eq!(withdrawn["result"]["outcome"]["outcome"], "cancelled");

    // Child 2's permission 912 MUST still be pending and answerable!
    let c2_req_id = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            tools(&current)
                .into_iter()
                .find(|t| t.subagent.as_deref() == Some("child-codex-collab") && t.call_id == "c2-perm")
                .and_then(|t| t.permission.map(|p| p.request_id))
        },
        "child-codex-collab 的待答授权未被误撤",
    );
    respond_permission(&snapshot.id, &c2_req_id, Some("ok")).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();

    let final_snap = snapshot_of(&snapshot.id);
    assert!(
        !final_snap.diagnostics.iter().any(|d| d.contains("收到其他会话的授权请求")),
        "所有子会话均应路由至 Scope::Child，不得报 Foreign：{:?}",
        final_snap.diagnostics
    );
    let collab_sub = final_snap
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(s) if s.session_id == "child-codex-collab" => Some(s.clone()),
            _ => None,
        })
        .expect("collab subagent card present");
    assert_eq!(collab_sub.title.as_deref(), Some("auth-auditor"));
    assert_eq!(collab_sub.state.as_deref(), Some("idle"));

    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn v2_codex_sparse_collab_completion_keeps_subagent_running_and_child_scoped_state_update_with_session_id_settles() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (perm1_tx, perm1_rx) = std::sync::mpsc::channel::<Value>();
    let (perm2_tx, perm2_rx) = std::sync::mpsc::channel::<Value>();
    let worker = std::thread::spawn(move || {
        v2_open(&mut agent, "v2-sparse-root");
        let p = agent.next_line();
        reply(&agent, &p, json!({ "messageId": "u-1" }));

        // 1) spawnAgent starts in_progress with receiverThreadIds and no agentsStates.
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-spawn-sparse",
                "title": "collabAgentToolCall",
                "status": "in_progress",
                "_meta": { "codex": { "toolName": "collabAgentToolCall" } },
                "rawInput": {
                    "tool": "spawnAgent",
                    "prompt": "Run checks",
                    "receiverThreadIds": ["child-sparse-1"]
                }
            }),
        );

        // 2) Child opens a v2 permission request BEFORE sparse completion arrives.
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 931,
            "method": "session/request_permission",
            "params": {
                "sessionId": "child-sparse-1",
                "subject": { "toolCall": { "toolCallId": "sparse-perm-1", "kind": "execute", "title": "cargo check" } },
                "options": [{ "optionId": "allow", "name": "允许", "kind": "allow_once" }]
            }
        }));

        // 3) Sparse tool_call_update(status=completed) omits rawInput and agentsStates.
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-spawn-sparse",
                "status": "completed"
            }),
        );
        // 4) Completed sendInput without agentsStates and completed subAgentActivity without explicit state.
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-send-input",
                "title": "collabAgentToolCall",
                "status": "completed",
                "rawInput": {
                    "tool": "sendInput",
                    "receiverThreadIds": ["child-sparse-1"],
                    "message": "Continue checking"
                }
            }),
        );
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-act-sparse",
                "title": "subAgentActivity",
                "status": "completed",
                "rawInput": {
                    "agentThreadId": "child-sparse-1",
                    "agentPath": "/root/checker",
                    "summary": "Finished step 1"
                }
            }),
        );

        // 5) Provisional spawnAgent (no receiverThreadIds initially) migrating on sparse completed update.
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-spawn-prov",
                "title": "collabAgentToolCall",
                "status": "in_progress",
                "rawInput": {
                    "tool": "spawnAgent",
                    "prompt": "Background lint"
                }
            }),
        );
        update(
            &agent,
            "v2-sparse-root",
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-spawn-prov",
                "status": "completed",
                "rawOutput": {
                    "receiverThreadIds": ["child-migrated-1"]
                }
            }),
        );

        // Permission 931 MUST stay open until explicitly answered by user (NOT cancelled!).
        let ans1 = agent.next_line();
        let _ = perm1_tx.send(ans1);

        // Child opens a second permission, then terminates via child-scoped subagent_state_update
        // that ALSO repeats sessionId = "child-sparse-1" in the payload.
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 932,
            "method": "session/request_permission",
            "params": {
                "sessionId": "child-sparse-1",
                "subject": { "toolCall": { "toolCallId": "sparse-perm-2", "kind": "execute", "title": "cargo clippy" } },
                "options": [{ "optionId": "allow", "name": "允许", "kind": "allow_once" }]
            }
        }));
        update(
            &agent,
            "child-sparse-1",
            json!({
                "sessionUpdate": "subagent_state_update",
                "sessionId": "child-sparse-1",
                "state": "failed",
                "stopReason": "error"
            }),
        );
        let ans2 = agent.next_line();
        let _ = perm2_tx.send(ans2);

        update(&agent, "child-migrated-1", json!({ "sessionUpdate": "state_update", "state": "idle" }));
        update(&agent, "v2-sparse-root", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        agent.stay_connected();
    });

    let mut start = v2_spec(directory.path());
    start.tool_id = "codex".into();
    let snapshot = open(start, io).unwrap();
    prompt_with(&snapshot.id, "验证稀疏协作完成与子会话自身状态更新", &[], None).unwrap();

    // Wait until all sparse updates + migrated child are processed, and verify
    // child-sparse-1 is STILL running with permission 931 still pending!
    let (snap_mid, perm1_req_id) = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            let migrated_ok = current.timeline.iter().any(|item| {
                matches!(
                    item,
                    AcpTimelineItem::Subagent(s)
                        if s.session_id == "child-migrated-1" && s.state.as_deref() == Some("running")
                )
            });
            let sub1 = current.timeline.iter().find_map(|item| match item {
                AcpTimelineItem::Subagent(s) if s.session_id == "child-sparse-1" => Some(s),
                _ => None,
            })?;
            let req_id = tools(&current)
                .into_iter()
                .find(|t| t.subagent.as_deref() == Some("child-sparse-1") && t.call_id == "sparse-perm-1")
                .and_then(|t| t.permission.map(|p| p.request_id))?;
            if migrated_ok
                && sub1.title.as_deref() == Some("checker")
                && sub1.description.as_deref() == Some("Continue checking")
            {
                Some((current, req_id))
            } else {
                None
            }
        },
        "稀疏完成更新后子任务仍保持 running 且待答权限未被撤回",
    );
    let sub1_mid = snap_mid
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(s) if s.session_id == "child-sparse-1" => Some(s),
            _ => None,
        })
        .unwrap();
    assert_eq!(sub1_mid.state.as_deref(), Some("running"), "稀疏 collab/sendInput/activity 完成不得误置 idle");

    // Answer permission 931 -> agent receives selected allow (proving it was never withdrawn).
    respond_permission(&snapshot.id, &perm1_req_id, Some("allow")).unwrap();
    let ans1 = perm1_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(ans1["id"], 931);
    assert_eq!(ans1["result"]["outcome"]["outcome"], "selected");

    // Child-scoped subagent_state_update with sessionId="child-sparse-1" must settle it to failed
    // and automatically withdraw permission 932!
    let ans2 = perm2_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(ans2["id"], 932);
    assert_eq!(ans2["result"]["outcome"]["outcome"], "cancelled");

    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let final_snap = snapshot_of(&snapshot.id);
    assert!(
        !final_snap.diagnostics.iter().any(|d| d.contains("子会话更新指向会话自身")),
        "子会话作用域下携带自身 sessionId 的 subagent_state_update 不得被当作自环丢弃：{:?}",
        final_snap.diagnostics
    );
    let sub1_final = final_snap
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Subagent(s) if s.session_id == "child-sparse-1" => Some(s),
            _ => None,
        })
        .unwrap();
    assert_eq!(sub1_final.state.as_deref(), Some("failed"));
    assert_eq!(sub1_final.stop_reason.as_deref(), Some("error"));

    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}
