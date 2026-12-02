"""Private POSIX ACP process owner. Invoked over SSH as python3 -c SOURCE MODE UUID [COMMAND]."""
import asyncio
import collections
import contextlib
import errno
import json
import os
import select
import signal
import socket
import stat
import sys
import time
import uuid

FRAME = 32 * 1024 * 1024
HISTORY = 16 * 1024 * 1024


def encode(frame):
    return (json.dumps(frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def result(request, value):
    return {"jsonrpc": "2.0", "id": request, "result": value}


def error(request, message):
    return {"jsonrpc": "2.0", "id": request, "error": {"code": -32000, "message": message}}


class Owner:
    def __init__(self, agent):
        self.agent = agent
        self.client = None
        self.live = False
        self.done = asyncio.Event()
        self.initialized = None
        self.setup = None
        self.native = None
        self.committed = False
        self.sequence = 0
        self.requests = {}
        self.pending = {}
        self.history = collections.deque()
        self.history_bytes = 0
        self.clipped = False
        self.active = False
        self.following = False

    def remember(self, frame):
        data = encode(frame)
        self.history.append(data)
        self.history_bytes += len(data)
        while self.history_bytes > HISTORY or len(self.history) > 12000:
            self.history_bytes -= len(self.history.popleft())
            self.clipped = True

    def notify(self, frame):
        if self.client and self.live:
            self.client.write(encode(frame))

    def turn(self, running, reason=None):
        self.active = running
        if self.following:
            self.notify({"jsonrpc": "2.0", "method": "_cliora/turn",
                         "params": {"running": running, "stopReason": reason}})
            if not running:
                self.following = False

    async def read_diagnostics(self):
        while chunk := await self.agent.stderr.read(4096):
            self.notify({"jsonrpc": "2.0", "method": "_cliora/diagnostic",
                         "params": {"text": chunk.decode(errors="replace")}})
            if self.client and self.client.transport.get_write_buffer_size() > FRAME:
                self.client.close()

    async def read_agent(self):
        try:
            while line := await self.agent.stdout.readline():
                try:
                    frame = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(frame, dict):
                    continue
                method = frame.get("method")
                if method is not None:
                    if not isinstance(method, str) or method.startswith("_cliora/"):
                        continue
                    params = frame.get("params") or {}
                    if "id" in frame:
                        self.pending[frame["id"]] = frame
                    elif method == "session/update":
                        self.remember(frame)
                        update = params.get("update") or {}
                        if params.get("sessionId") == self.native and update.get("sessionUpdate") == "state_update":
                            state = update.get("state")
                            name = state.get("state") if isinstance(state, dict) else state
                            if name in ("idle", "cancelled", "canceled", "failed", "error"):
                                self.active = False
                                self.following = False
                    elif method == "$/cancel_request":
                        self.pending.pop(params.get("requestId"), None)
                    self.notify(frame)
                else:
                    request = self.requests.pop(frame.get("id"), None)
                    if request is None:
                        continue
                    client, original, method, native = request
                    value = frame.get("result")
                    if isinstance(value, dict):
                        if method == "initialize":
                            self.initialized = value
                        elif method in ("session/new", "session/load", "session/resume"):
                            self.setup = value
                            self.native = value.get("sessionId") or native
                        elif method == "session/set_config_option" and self.setup is not None and "configOptions" in value:
                            self.setup["configOptions"] = value["configOptions"]
                    if method == "session/prompt" and (not self.initialized or self.initialized.get("protocolVersion") != 2 or "error" in frame):
                        self.turn(False, (value or {}).get("stopReason") if isinstance(value, dict) else "error")
                    if self.client is client:
                        self.notify(dict(frame, id=original))
                if self.client and self.client.transport.get_write_buffer_size() > FRAME:
                    self.client.close()
        finally:
            self.done.set()

    async def serve(self, reader, writer):
        if self.client is not None:
            writer.close()
            return
        self.client = writer
        self.live = not self.committed
        try:
            while line := await reader.readline():
                frame = json.loads(line)
                method = frame.get("method")
                ident = frame.get("id")
                params = frame.get("params") or {}
                if method == "_cliora/end":
                    writer.write(encode(result(ident, {})))
                    await writer.drain()
                    self.done.set()
                    break
                if method == "_cliora/commit":
                    self.committed = True
                    writer.write(encode(result(ident, {})))
                elif method == "initialize" and self.committed:
                    writer.write(encode(result(ident, self.initialized)))
                elif method == "_cliora/attach":
                    if not self.native or params.get("sessionId") != self.native:
                        writer.write(encode(error(ident, "原远端会话编号不匹配")))
                        continue
                    writer.write(encode(result(ident, self.setup)))
                elif method == "_cliora/live":
                    self.live = True
                    # Share a stable replay boundary with the agent reader. From this
                    # point new updates append to this socket after the cached frames.
                    for data in self.history:
                        writer.write(data)
                    self.following = self.active
                    if self.active:
                        self.turn(True)
                    for request in self.pending.values():
                        self.notify(request)
                    writer.write(encode(result(ident, {"truncated": self.clipped})))
                elif not self.live:
                    if ident is not None:
                        writer.write(encode(error(ident, "远端会话尚未连接")))
                else:
                    if method and ident is not None:
                        self.sequence += 1
                        self.requests[self.sequence] = (writer, ident, method, params.get("sessionId"))
                        frame["id"] = self.sequence
                        if method == "session/prompt":
                            self.active = True
                            for block in params.get("prompt", []):
                                if block.get("type") == "text":
                                    self.remember({"jsonrpc": "2.0", "method": "session/update",
                                                   "params": {"sessionId": self.native, "update": {
                                                       "sessionUpdate": "user_message_chunk", "content": block}}})
                    elif not method and ident is not None:
                        if self.pending.pop(ident, None) is None:
                            continue
                    self.agent.stdin.write(encode(frame))
                    await self.agent.stdin.drain()
                await writer.drain()
        except (ValueError, OSError, asyncio.IncompleteReadError):
            pass
        finally:
            self.live = False
            self.following = False
            self.client = None
            writer.close()
            if not self.committed:
                self.done.set()
            # A lost acknowledgement for a host operation cannot safely be retried.
            # User decisions can be presented again on the reattached desktop.
            for ident, frame in list(self.pending.items()):
                if frame["method"] not in ("session/request_permission", "elicitation/create"):
                    self.pending.pop(ident)
                    self.agent.stdin.write(encode(error(ident, "Desktop disconnected during client request")))


async def run_owner(listener, command):
    agent = await asyncio.create_subprocess_exec("sh", "-c", command, stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=FRAME,
                                                 start_new_session=True)
    owner = Owner(agent)
    try:
        async with await asyncio.start_unix_server(owner.serve, sock=listener, limit=FRAME):
            diagnostics = asyncio.create_task(owner.read_diagnostics())
            task = asyncio.create_task(owner.read_agent())
            await owner.done.wait()
            task.cancel()
            diagnostics.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(agent.pid, signal.SIGKILL)
        await agent.wait()


def bridge(sock):
    while True:
        ready, _, _ = select.select([0, sock], [], [])
        if sock in ready:
            data = sock.recv(65536)
            if not data:
                return
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                return
            sock.sendall(data)


def main():
    mode, key = sys.argv[1:3]
    key = str(uuid.UUID(key))
    os.umask(0o077)
    directory = os.path.join("/tmp", "cliora-acp-" + str(os.getuid()))
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Unsafe ACP socket directory")
    path = os.path.join(directory, key)
    if mode == "create":
        listener = socket.socket(socket.AF_UNIX)
        # A protocol downgrade can start its replacement as the previous
        # uncommitted attempt releases the same socket.
        deadline = time.monotonic() + 2
        while True:
            try:
                listener.bind(path)
                break
            except OSError as exc:
                if exc.errno != errno.EADDRINUSE or time.monotonic() >= deadline:
                    raise
                time.sleep(.025)
        listener.listen(2)
        if os.fork() == 0:
            try:
                os.setsid()
                with open(os.devnull, "r+b", buffering=0) as null:
                    for fd in (0, 1, 2):
                        os.dup2(null.fileno(), fd)
                asyncio.run(run_owner(listener, sys.argv[3]))
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(path)
                os._exit(0)
        listener.close()
    with socket.socket(socket.AF_UNIX) as sock:
        if mode == "end":
            try:
                sock.connect(path)
            except (FileNotFoundError, ConnectionRefusedError):
                return
            sock.sendall(encode({"jsonrpc": "2.0", "id": 1, "method": "_cliora/end"}))
            if json.loads(sock.makefile("rb").readline()).get("result") != {}:
                raise RuntimeError("Remote agent did not acknowledge end")
        else:
            sock.connect(path)
            bridge(sock)


if __name__ == "__main__":
    main()
