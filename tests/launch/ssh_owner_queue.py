"""The remote kernel sends a queued prompt when a turn ends, also with no desktop attached."""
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

from ssh_owner import wait_owner_exit


def run(binary):
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
    faulthandler.dump_traceback_later(28, exit=True)
    signal.alarm(30)
    key = str(uuid.uuid4())
    with tempfile.TemporaryDirectory() as work:
        marker = Path(work) / "release"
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
        text = msg["params"]["prompt"][0]["text"]
        if text == "first":
            while not Path(sys.argv[1]).exists():
                time.sleep(.01)
        if text == "broken":
            send({"id":msg["id"],"error":{"code":-32000,"message":"no"}})
            continue
        send({"method":"session/update","params":{"sessionId":str(os.getpid()),"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"echo:" + text}}}})
        send({"id":msg["id"],"result":{"stopReason":"end_turn"}})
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
            while True:
                msg = read(proc)
                if msg.get("id") == ident:
                    assert "error" not in msg, msg
                    return msg["result"]

        def item(ident, text, pid):
            return {"id": ident, "text": text, "attachments": [], "labels": [],
                    "params": {"sessionId": pid, "prompt": [{"type": "text", "text": text}]}}

        first = second = None
        try:
            first = connect("create")
            ask(first, 1, "initialize")
            pid = ask(first, 2, "session/new")["sessionId"]
            ask(first, 3, "_cliora/commit")
            send(first, id=4, method="session/prompt", params={"sessionId": pid, "prompt": [{"type": "text", "text": "first"}]})
            # While the turn runs the prompt waits; the desktop then goes away.
            queued = ask(first, 5, "_cliora/queue", op="add", item=item("q1", "second", pid))["queue"]
            assert [entry["text"] for entry in queued["items"]] == ["second"], queued
            first.stdin.close()
            assert first.wait() == 0
            marker.touch()

            second = connect("attach")
            ask(second, 1, "initialize")
            ask(second, 2, "_cliora/attach", sessionId=pid)
            deadline = time.monotonic() + 10
            while True:
                send(second, id=3, method="_cliora/live")
                messages = []
                while not any(msg.get("id") == 3 for msg in messages):
                    messages.append(read(second))
                live = next(msg for msg in messages if msg.get("id") == 3)["result"]
                texts = [m["params"]["update"]["content"]["text"] for m in messages if m.get("method") == "session/update"]
                if "echo:second" in texts:
                    break
                assert time.monotonic() < deadline, texts
                second.stdin.close()
                second.wait()
                time.sleep(.05)
                second = connect("attach")
                ask(second, 1, "initialize")
                ask(second, 2, "_cliora/attach", sessionId=pid)
            # The queued prompt went out with no desktop attached, after the first turn.
            assert texts.index("second") > texts.index("echo:first"), texts
            assert live["queue"]["items"] == [], live

            # A failed turn pauses the queue; continuing sends the head.
            ask(second, 4, "_cliora/queue", op="pause")
            ask(second, 5, "_cliora/queue", op="add", item=item("q2", "broken", pid))
            ask(second, 6, "_cliora/queue", op="add", item=item("q3", "third", pid))
            ask(second, 7, "_cliora/queue", op="add", item=item("q4", "fourth", pid))
            state = ask(second, 8, "_cliora/queue", op="move", id="q4", delta=-1)["queue"]
            assert [entry["id"] for entry in state["items"]] == ["q2", "q4", "q3"], state
            taken = ask(second, 9, "_cliora/queue", op="remove", id="q3")["taken"]
            assert taken["text"] == "third", taken
            ask(second, 11, "_cliora/queue", op="resume")
            reports = []
            while not (reports and reports[-1]["paused"]):
                msg = read(second)
                if msg.get("method") == "_cliora/queue":
                    reports.append(msg["params"])
            assert [entry["id"] for entry in reports[-1]["items"]] == ["q4"], reports
            ask(second, 10, "_cliora/end")
            assert second.wait(timeout=5) == 0
        finally:
            for client in (first, second):
                if client is not None and client.poll() is None:
                    client.kill()
                    client.wait(timeout=3)
            subprocess.run([binary, "--session", "acp", "end", key], env={**os.environ, "HOME": work},
                           stdout=subprocess.DEVNULL, timeout=7)
            wait_owner_exit(key)
            faulthandler.cancel_dump_traceback_later()
    print("Queued prompt sent while detached; pause, move, remove and resume verified")


if __name__ == "__main__":
    run(sys.argv[1])
