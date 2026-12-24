"""Use separate SSH bridge processes and a real Windows ConPTY with an isolated user catalog."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid
from ssh_owner import catalog, rpc


def wait_until(check):
    deadline = time.monotonic() + 20
    while not check():
        if time.monotonic() > deadline:
            raise RuntimeError("Timed out waiting for terminal state")
        time.sleep(.05)


def run(binary):
    with tempfile.TemporaryDirectory() as work:
        env = {**os.environ, "HOME":work, "USERPROFILE":work}
        session = "cliora-" + uuid.uuid4().hex
        root = Path(work)
        script = root / "fixture.py"
        script.write_text("import time\nfrom pathlib import Path\nPath('started').touch()\nprint('ready-for-input',flush=True)\nwhile not Path('release').exists(): time.sleep(.05)\nprint('output-while-detached',flush=True)\nPath('progress').touch()\nwhile True: time.sleep(1)\n")
        request = dict(session=session, directory=work, executable="python", args=["-u",str(script)],environment={})
        packed = base64.b64encode(json.dumps(request).encode()).decode()
        def bridge(action, args=()):
            request = base64.b64encode(json.dumps(["terminal", action, session, *args]).encode()).decode()
            return subprocess.Popen([binary, "--session-request", request], env=env,
                                    stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        def presence():
            return rpc(binary, work, "session.presence", {"ids": [session]})[session]
        assert presence() == "absent"
        first=bridge("create",["fixture",work,"normal",packed])
        try:
            wait_until(lambda: first.poll() is not None or len(catalog(binary,work)) == 1)
            assert first.poll() is None, first.stderr.read()
            assert catalog(binary,work)[0]["controlled"]
            assert bridge("attach").wait(timeout=5) != 0
            wait_until(lambda: (root/"started").exists() or first.poll() is not None)
            assert (root/"started").exists(), first.stdout.read()
            first.stdin.close()
            assert first.wait(timeout=5) == 0
            assert presence() == "present"
            (root/"release").touch()
            wait_until(lambda:(root/"progress").exists())
            second=bridge("attach")
            try:
                wait_until(lambda:catalog(binary,work)[0]["controlled"])
                import threading
                output=bytearray()
                def read():
                    while data:=os.read(second.stdout.fileno(),4096):
                        output.extend(data)
                reader=threading.Thread(target=read,daemon=True)
                reader.start()
                wait_until(lambda:b"output-while-detached" in output)
                end=bridge("end")
                assert end.wait(timeout=10)==0, end.stderr.read()
                assert second.wait(timeout=6)==0
                assert catalog(binary,work)==[]
                assert presence() == "absent"
            finally:
                second.kill()
        finally:
            first.kill()
            bridge("end").wait(timeout=10)


if __name__ == "__main__":
    run(sys.argv[1])
