#[cfg(unix)]
#[test]
fn two_desktops_share_the_remote_owner() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/launch/ssh_owner.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn the_remote_owner_sends_queued_prompts_while_detached() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/launch/ssh_owner_queue.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn a_slow_desktop_receives_the_full_acp_burst() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(root.join("../tests/launch/ssh_owner_backpressure.py"))
        .arg(root.join("src/acp_owner.py"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn an_attaching_desktop_gets_the_commands_its_replay_dropped() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(root.join("../tests/launch/acp_owner_commands.py"))
        .arg(root.join("src/acp_owner.py"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn terminal_survives_client_exit_on_tmux_hosts() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/launch/hosted_posix_terminal.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}

fn python_command() -> &'static str {
    if cfg!(windows) {
        "python"
    } else {
        "python3"
    }
}

#[test]
fn acp_owner_v2_state_update_cancelled_and_force_stop_recover_turn_and_queue() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let owner_path = root.join("src/acp_owner.py");
    let script = r#"
import asyncio, importlib.util, json, sys
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("acp_owner", Path(sys.argv[1]))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Transport:
    def get_write_buffer_limits(self): return (0, 0)
    def get_write_buffer_size(self): return 0
    def abort(self): pass

class Desktop:
    def __init__(self):
        self.frames = []
        self.transport = Transport()
    def write(self, data): self.frames.append(data)
    async def drain(self): pass
    def is_closing(self): return False
    def close(self): pass

class AgentStdin:
    def __init__(self): self.frames = []
    def write(self, data): self.frames.append(json.loads(data))
    async def drain(self): pass

def make_owner(version=2):
    stdout = asyncio.StreamReader(limit=mod.FRAME)
    stdin = AgentStdin()
    agent = SimpleNamespace(stdout=stdout, stdin=stdin)
    owner = mod.Owner(agent, "fixture", [])
    owner.committed = True
    owner.initialized = {"protocolVersion": version}
    owner.native = "native-1"
    owner.setup = {"sessionId": "native-1", "configOptions": []}
    return owner, stdout, stdin

async def wait_until(pred, msg):
    for _ in range(500):
        if pred():
            return
        await asyncio.sleep(0.005)
    raise AssertionError(msg)

async def test_v2_state_update_cancelled_pauses_normal_and_sends_immediate():
    # 1) Normal queued prompt pauses when v2 state_update reports idle + stopReason=cancelled.
    owner, stdout, stdin = make_owner(2)
    desktop_reader = asyncio.StreamReader(limit=mod.FRAME)
    desktop = Desktop()
    server = asyncio.create_task(owner.serve(desktop_reader, desktop))
    reader = asyncio.create_task(owner.read_agent())
    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 1, "method": "_cliora/live", "params": {}}))
    await wait_until(lambda: owner.live, "owner live")
    owner.active = True
    owner.queue = {
        "items": [{"id": "q1", "text": "normal", "params": {"sessionId": "native-1", "prompt": [{"type": "text", "text": "normal"}]}}],
        "paused": False, "error": "",
    }
    stdout.feed_data(mod.encode({
        "jsonrpc": "2.0", "method": "session/update",
        "params": {"sessionId": "native-1", "update": {"sessionUpdate": "state_update", "state": "idle", "stopReason": "cancelled"}},
    }))
    await wait_until(lambda: not owner.active and owner.queue["paused"], "normal queue must pause on idle/cancelled")
    assert not any(f.get("method") == "session/prompt" for f in stdin.frames), stdin.frames

    # 2) Nested state object with stopReason=cancelled dispatches immediate head.
    owner.active = True
    owner.queue = {
        "items": [{"id": "q2", "text": "now", "immediate": True, "params": {"sessionId": "native-1", "prompt": [{"type": "text", "text": "now"}]}}],
        "paused": False, "error": "",
    }
    stdout.feed_data(mod.encode({
        "jsonrpc": "2.0", "method": "session/update",
        "params": {"sessionId": "native-1", "update": {"sessionUpdate": "state_update", "state": {"state": "idle", "stopReason": "cancelled"}}},
    }))
    await wait_until(lambda: any(f.get("method") == "session/prompt" for f in stdin.frames), "immediate head must dispatch on idle/cancelled")
    assert owner.queue["items"] == []
    assert owner.active is True

    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 2, "method": "_cliora/end", "params": {}}))
    await asyncio.wait_for(server, 5)
    reader.cancel()
    await asyncio.gather(reader, return_exceptions=True)

async def test_force_stop_clears_state_requests_and_drives_queue():
    # Case A: normal queue pauses, stuck session/prompt is removed, non-prompt request survives, session/cancel forwarded.
    owner, stdout, stdin = make_owner(1)
    desktop_reader = asyncio.StreamReader(limit=mod.FRAME)
    desktop = Desktop()
    server = asyncio.create_task(owner.serve(desktop_reader, desktop))
    reader = asyncio.create_task(owner.read_agent())
    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 1, "method": "_cliora/live", "params": {}}))
    await wait_until(lambda: owner.live, "owner live")
    owner.active = True
    owner.following = True
    owner.requests[10] = (desktop, 10, "session/prompt", "native-1")
    owner.requests[11] = (desktop, 11, "session/list", "native-1")
    owner.queue = {
        "items": [{"id": "q1", "text": "queued", "params": {"sessionId": "native-1", "prompt": [{"type": "text", "text": "queued"}]}}],
        "paused": False, "error": "",
    }
    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 20, "method": "_cliora/force_stop", "params": {}}))
    await wait_until(lambda: any(json.loads(d).get("id") == 20 for d in desktop.frames), "force_stop response")
    reply = next(json.loads(d) for d in desktop.frames if json.loads(d).get("id") == 20)
    assert reply["result"] == {}, reply
    assert owner.active is False
    assert owner.following is False
    assert 10 not in owner.requests
    assert 11 in owner.requests
    assert any(f.get("method") == "session/cancel" and f["params"]["sessionId"] == "native-1" for f in stdin.frames), stdin.frames
    assert owner.queue["paused"] is True

    # Late reply to the cleared prompt id is ignored, and a new prompt works.
    stdout.feed_data(mod.encode({"jsonrpc": "2.0", "id": 10, "result": {"stopReason": "end_turn"}}))
    await asyncio.sleep(0.02)
    assert owner.active is False

    # Case B: immediate item dispatches after _cliora/force_stop.
    owner.active = True
    owner.following = True
    owner.requests[12] = (desktop, 12, "session/prompt", "native-1")
    owner.queue = {
        "items": [{"id": "q2", "text": "urgent", "immediate": True, "params": {"sessionId": "native-1", "prompt": [{"type": "text", "text": "urgent"}]}}],
        "paused": False, "error": "",
    }
    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 21, "method": "_cliora/force_stop", "params": {}}))
    await wait_until(lambda: any(f.get("method") == "session/prompt" for f in stdin.frames), "immediate item must dispatch after force_stop")
    assert 12 not in owner.requests
    assert owner.queue["items"] == []
    assert owner.active is True

    desktop_reader.feed_data(mod.encode({"jsonrpc": "2.0", "id": 22, "method": "_cliora/end", "params": {}}))
    await asyncio.wait_for(server, 5)
    reader.cancel()
    await asyncio.gather(reader, return_exceptions=True)

async def main():
    await test_v2_state_update_cancelled_pauses_normal_and_sends_immediate()
    await test_force_stop_clears_state_requests_and_drives_queue()

asyncio.run(main())
"#;
    let output = std::process::Command::new(python_command())
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg("-c")
        .arg(script)
        .arg(owner_path)
        .output()
        .expect("python must be available to run acp_owner unit tests");
    assert!(
        output.status.success(),
        "acp_owner python test failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
