"""Exercise the real POSIX owner and two independent desktop transports."""
import faulthandler
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import uuid


def rpc(binary, home, method, params):
    import struct
    helper = subprocess.Popen([binary, "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              env={**os.environ, "HOME": home, "USERPROFILE":home})
    def call(kind,data,seq):
        helper.stdin.write(struct.pack(">IBQ",len(data),kind,seq)+data)
        helper.stdin.flush()
        size, kind, _ = struct.unpack(">IBQ",helper.stdout.read(13))
        assert kind != 5
        return helper.stdout.read(size)
    call(1,b'{"protocol":1}',1)
    meta = json.dumps({"method": method, "params": params}).encode()
    response=call(3,struct.pack(">I",len(meta))+meta,2)
    helper.stdin.close()
    assert helper.wait(timeout=5)==0
    return json.loads(response[4:4+struct.unpack(">I",response[:4])[0]])


def catalog(binary, home):
    return rpc(binary, home, "session.list", {})


def wait_owner_exit(key):
    """The owner removes its catalog record after its socket. Deleting HOME before it exits races that write."""
    deadline = time.monotonic() + 5
    while f"--session acp owner {key}" in subprocess.run(["ps", "-A", "-ww", "-o", "args="], capture_output=True, text=True, check=True).stdout:
        assert time.monotonic() < deadline, "the session owner is still running after End"
        time.sleep(.01)


def run(binary):
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
    faulthandler.dump_traceback_later(28, exit=True)
    signal.alarm(30)
    key = str(uuid.uuid4())
    with tempfile.TemporaryDirectory() as work:
        marker = Path(work) / "detached"
        fixture = """
import json, os, sys, time
from pathlib import Path
def send(frame):
    print(json.dumps(dict(jsonrpc="2.0", **frame)), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"id":msg["id"],"result":{"protocolVersion":1}})
    elif method == "session/new":
        send({"id":msg["id"],"result":{"sessionId":str(os.getpid())}})
    elif method == "session/prompt":
        prompt = msg["id"]
        while not Path(sys.argv[1]).exists():
            time.sleep(.01)
        send({"method":"session/update","params":{"sessionId":str(os.getpid()),"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ran while detached"}}}})
        send({"method":"session/request_permission","id":"approval","params":{"sessionId":str(os.getpid())}})
    elif msg.get("id") == "approval" and "result" in msg:
        send({"id":prompt,"result":{"stopReason":"end_turn"}})
"""
        entry = "exec " + shlex.join([sys.executable, "-c", fixture, str(marker)])

        def connect(mode):
            args = [binary, "--session", "acp", mode, key]
            if mode == "create":
                args += ["fixture", work, "normal", entry]
            return subprocess.Popen(args, env={**os.environ, "HOME": work},
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

        def send(proc, **frame):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **frame)) + "\n")
            proc.stdin.flush()

        def read(proc):
            return json.loads(proc.stdout.readline())

        def ask(proc, ident, method, **params):
            send(proc, id=ident, method=method, params=params)
            return read(proc)["result"]

        first = second = None
        try:
            first = connect("create")
            assert ask(first, 1, "initialize")["protocolVersion"] == 1
            pid = ask(first, 2, "session/new")["sessionId"]
            ask(first, 3, "_cliora/commit")
            assert catalog(binary, work)[0]["nativeId"] == pid
            competitor = connect("attach")
            assert competitor.wait(timeout=5) != 0
            assert catalog(binary, work)[0]["controlled"]
            send(first, id=4, method="session/prompt", params={"sessionId":pid,"prompt":[{"type":"text","text":"one turn"}]})
            first.stdin.close()
            assert first.wait() == 0
            marker.touch()
            assert not catalog(binary, work)[0]["controlled"]
            second = connect("attach")
            assert ask(second, 1, "initialize")["protocolVersion"] == 1
            assert ask(second, 2, "_cliora/attach", sessionId=pid)["sessionId"] == pid
            send(second, id=3, method="_cliora/live")
            messages = []
            while not (any(msg.get("id") == "approval" for msg in messages)
                       and any(msg.get("id") == 3 for msg in messages)):
                messages.append(read(second))
            assert any(msg.get("method") == "_cliora/turn" and msg["params"]["running"] for msg in messages)
            assert [m["params"]["update"]["content"]["text"] for m in messages if m.get("method") == "session/update"] == ["one turn", "ran while detached"]
            send(second, id="approval", result={"outcome":{"outcome":"cancelled"}})
            assert read(second)["params"]["stopReason"] == "end_turn"
            ask(second, 4, "_cliora/end")
            assert second.wait() == 0
            owner_socket = Path("/tmp") / ("cliora-acp-" + str(os.getuid())) / key
            while owner_socket.exists():
                time.sleep(.01)
            try:
                os.kill(int(pid), 0)
            except ProcessLookupError:
                pass
            else:
                raise AssertionError("explicit End did not reap the agent")
        finally:
            for client in (first, second):
                if client is not None and client.poll() is None:
                    client.kill()
                    client.wait(timeout=3)
            subprocess.run([binary, "--session", "acp", "end", key], env={**os.environ, "HOME": work},
                           stdout=subprocess.DEVNULL, timeout=7)
            wait_owner_exit(key)
            faulthandler.cancel_dump_traceback_later()
    print("Detached turn, replay, permission, identity and exit verified")


if __name__ == "__main__":
    run(sys.argv[1])
