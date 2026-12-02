"""Exercise the remote kernel against a real tmux server in a private socket directory."""
import fcntl
import os
import struct
import termios
import pty
import select
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from ssh_owner import catalog


def run(binary):
    if not shutil.which("tmux"):
        print("tmux unavailable on this host")
        return
    signal.alarm(35)
    with tempfile.TemporaryDirectory(dir="/tmp") as work:
        root = Path(work)
        key = "cliora-" + uuid.uuid4().hex
        env = {**os.environ, "HOME": work, "TMUX_TMPDIR": work, "TERM": "xterm-256color"}
        env.pop("TMUX", None)
        old = os.environ.get("TMUX_TMPDIR")
        os.environ["TMUX_TMPDIR"] = work
        args = [binary, "--session", "terminal"]
        def bridge(action, *data):
            pid, fd = pty.fork()
            if pid == 0:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
                os.execve(binary, args + [action, key, *data], env)
            return pid, fd

        def observe(fd, check):
            data = b""
            stop = time.monotonic() + 8
            while time.monotonic() < stop:
                if check(data):
                    return
                if select.select([fd], [], [], .05)[0]:
                    data += os.read(fd, 32768)
            raise AssertionError("terminal did not reach expected state: " + repr(data[-300:]))

        fixture = root / "conversation.py"
        fixture.write_text("import time\nfrom pathlib import Path\nPath('started').touch()\nwhile not Path('go').exists(): time.sleep(.05)\nprint('continued-offline', flush=True)\nPath('progress').touch()\nwhile True: time.sleep(1)\n")
        try:
            first, fd = bridge("create", "fixture", work, "normal", shlex.join([sys.executable, str(fixture)]))
            observe(fd, lambda _: (root / "started").exists())
            assert catalog(binary, work)[0]["controlled"]
            denied = subprocess.run(args + ["attach", key], env=env, capture_output=True, timeout=4)
            assert denied.returncode != 0
            os.write(fd, b"\x02d")
            assert os.waitpid(first, 0)[1] == 0
            os.close(fd)
            (root / "go").touch()
            deadline = time.monotonic() + 5
            while not (root / "progress").exists() and time.monotonic() < deadline:
                time.sleep(.05)
            assert (root / "progress").exists()
            assert not catalog(binary, work)[0]["controlled"]
            second, fd = bridge("attach")
            observe(fd, lambda data: b"continued-offline" in data)
            ended = subprocess.run(args + ["end", key], env=env, capture_output=True, timeout=7)
            assert ended.returncode == 0 and key.encode() in ended.stdout
            assert os.waitpid(second, 0)[1] == 0
            os.close(fd)
            assert catalog(binary, work) == []
        finally:
            subprocess.run(["tmux", "kill-server"], env=env, capture_output=True)
            if old is None:
                os.environ.pop("TMUX_TMPDIR", None)
            else:
                os.environ["TMUX_TMPDIR"] = old


if __name__ == "__main__":
    run(sys.argv[1])
