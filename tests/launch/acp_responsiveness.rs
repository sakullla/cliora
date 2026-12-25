//! An agent that stops answering must not take the rest of the window with it.
#[cfg(unix)]
use super::tests::wait_for;
use super::tests::{pair, spec, temp_dir};
use super::*;
use std::sync::mpsc::channel;

/// Runs `action` on its own thread and fails when it does not come back in time: the
/// failure of these cases is a call that never returns.
fn returns_within<T: Send + 'static>(limit: Duration, what: &str, action: impl FnOnce() -> T + Send + 'static) -> T {
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        let _ = sender.send(action());
    });
    receiver.recv_timeout(limit).unwrap_or_else(|_| panic!("{what}没有在 {limit:?} 内返回"))
}

/// A real process that finishes the handshake and then never reads its input again.
#[cfg(unix)]
fn deaf_agent(directory: &Path) -> AcpStart {
    use std::os::unix::fs::PermissionsExt;
    let script = directory.join("deaf-agent.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\nIFS= read -r line\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{},\"authMethods\":[]}}'\nIFS= read -r line\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"native-deaf\"}}'\nexec sleep 600\n",
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut start = spec(directory);
    start.command.program = script;
    start.command.args = Vec::new();
    start
}

/// The prompt does not fit the pipe, so its write waits for a reader that never comes.
#[cfg(unix)]
fn block_on_a_prompt(id: &str) -> std::thread::JoinHandle<Result<(), String>> {
    let target = id.to_owned();
    let prompting = std::thread::spawn(move || prompt(&target, &"x".repeat(190_000)));
    let session = lookup(id).unwrap();
    wait_for(|| session.writer.try_lock().is_err().then_some(()), "写入被阻塞");
    prompting
}

#[cfg(unix)]
#[test]
fn closing_a_conversation_whose_agent_stopped_reading_ends_it() {
    let directory = temp_dir();
    let id = start(deaf_agent(directory.path()), None, None).unwrap().id;
    let prompting = block_on_a_prompt(&id);
    let listed = id.clone();
    returns_within(Duration::from_secs(2), "列出会话", move || assert!(list().iter().any(|item| item.id == listed)));
    let closing = id.clone();
    returns_within(Duration::from_secs(10), "关闭会话", move || close(&closing).unwrap());
    assert!(lookup(&id).is_err());
    returns_within(Duration::from_secs(5), "被阻塞的提交", move || assert!(prompting.join().unwrap().is_err()));
}

#[test]
fn a_turn_end_that_waits_for_git_does_not_block_other_conversations() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    let id = open(spec(directory.path()), io).unwrap().id;
    let session = lookup(&id).unwrap();
    let (release, held) = channel::<()>();
    // The snapshot after the previous turn is still running, as in a large repository.
    *guard(&session.checkpoint_after_worker) = Some(std::thread::spawn(move || {
        let _ = held.recv();
    }));
    let ending = Arc::clone(&session);
    let ended = std::thread::spawn(move || ending.finish_turn("turn-slow", "end_turn"));
    returns_within(Duration::from_secs(2), "轮次结束", move || ended.join().unwrap());
    let own = id.clone();
    returns_within(Duration::from_secs(2), "列出会话", move || assert!(list().iter().any(|item| item.id == own)));
    // Whoever reads checkpoints still waits for the captures, in order.
    let reading = Arc::clone(&session);
    let (sender, read) = channel();
    std::thread::spawn(move || {
        reading.join_pending_checkpoint_worker();
        let _ = sender.send(());
    });
    assert!(read.recv_timeout(Duration::from_millis(100)).is_err());
    release.send(()).unwrap();
    read.recv_timeout(Duration::from_secs(5)).unwrap();
    close(&id).unwrap();
    worker.join().unwrap();
}

#[cfg(unix)]
#[test]
fn an_exited_process_with_a_blocked_prompt_still_ends_its_conversation() {
    let directory = temp_dir();
    let id = start(deaf_agent(directory.path()), None, None).unwrap().id;
    let prompting = block_on_a_prompt(&id);
    let session = lookup(&id).unwrap();
    returns_within(Duration::from_secs(10), "连接结束", move || session.exited(None, "exited"));
    assert_eq!(snapshot(&id).unwrap().state, "closed");
    assert_eq!(snapshot(&id).unwrap().end_reason, "exited");
    returns_within(Duration::from_secs(5), "被阻塞的提交", move || assert!(prompting.join().unwrap().is_err()));
    close(&id).unwrap();
}

#[test]
fn a_window_only_reads_the_conversations_it_does_not_hold() {
    let directory = temp_dir();
    let mut agents = Vec::new();
    let mut open_one = || {
        let (io, mut agent) = pair();
        agents.push(std::thread::spawn(move || {
            agent.handshake(false);
            agent.stay_connected();
        }));
        open(spec(directory.path()), io).unwrap().id
    };
    let ids = [open_one(), open_one()];
    // Other tests hold conversations too: only these two are looked at.
    let ask = |known: &HashMap<String, u64>| -> Vec<AcpSessionSnapshot> {
        let mut known = known.clone();
        for id in list_ids().into_iter().filter(|id| !ids.contains(id)) {
            known.insert(id, u64::MAX);
        }
        list_changed(&known).into_iter().filter(|item| ids.contains(&item.id)).collect()
    };
    let mut known = HashMap::new();
    let first = ask(&known);
    assert_eq!(first.len(), 2);
    known.extend(first.iter().map(|item| (item.id.clone(), item.seq)));
    assert!(ask(&known).is_empty());

    lookup(&ids[0]).unwrap().notice("info", "test", "one more");
    let changed = ask(&known);
    assert_eq!(changed.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), [ids[0].as_str()]);
    assert!(changed[0].seq > known[&ids[0]]);

    // Long conversations come one answer at a time, the unknown one first.
    for id in &ids {
        let session = lookup(id).unwrap();
        let mut timeline = guard(&session.timeline);
        for part in 0..4 {
            timeline.append_chunk("agent", Some(&format!("long-{part}")), None, "", &"x".repeat(190_000));
        }
    }
    known.remove(&ids[1]);
    known.insert(ids[0].clone(), 0);
    let long = ask(&known);
    assert_eq!(long.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), [ids[1].as_str()]);
    for id in &ids { close(id).unwrap(); }
    for agent in agents { agent.join().unwrap(); }
}

#[test]
fn a_snapshot_of_a_streaming_conversation_is_not_joined_with_what_follows_it() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    let id = open(spec(directory.path()), io).unwrap().id;
    let session = lookup(&id).unwrap();
    let say = |text: &str| session.append_chunk("agent", &json!({ "messageId": "reply", "content": { "type": "text", "text": text } }), None);
    let text = |snapshot: &AcpSessionSnapshot| super::tests::messages(snapshot).iter().map(|message| message.text.clone()).collect::<String>();
    say("1;");
    say("2;");
    let read = snapshot(&id).unwrap();
    assert_eq!(text(&read), "1;2;");
    say("3;");
    // Read again by the list: the boundary of the first snapshot still holds.
    let listed = list().into_iter().find(|item| item.id == id).unwrap();
    say("4;");
    let events = guard(&OUTBOX).join(super::tests::events_of(&id));
    for held in [&read, &listed] {
        let mut seen = text(held);
        for event in events.iter().filter(|event| event.seq > held.seq) {
            if let AcpUpdate::Chunk { text, .. } = &event.update {
                seen.push_str(text);
            }
        }
        assert_eq!(seen, "1;2;3;4;");
    }
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn snapshots_updates_and_the_outbox_do_not_wait_for_each_other_forever() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    let id = open(spec(directory.path()), io).unwrap().id;
    let session = lookup(&id).unwrap();
    returns_within(Duration::from_secs(30), "并发读取快照与输出", move || {
        std::thread::scope(|scope| {
            scope.spawn(|| (0..200).for_each(|_| session.append_chunk("agent", &json!({ "messageId": "reply", "content": { "type": "text", "text": "x" } }), None)));
            scope.spawn(|| (0..200).for_each(|_| drop(session.snapshot())));
            scope.spawn(|| (0..200).for_each(|_| session.publish()));
            scope.spawn(|| (0..200).for_each(|_| drop(list_changed(&HashMap::from([(session.id.clone(), 0)])))));
            scope.spawn(|| {
                (0..200).for_each(|turn| {
                    let joined = guard(&OUTBOX).join(Vec::new());
                    guard(&OUTBOX).add(joined);
                    confirm_events(turn);
                });
            });
        });
    });
    close(&id).unwrap();
    worker.join().unwrap();
}
