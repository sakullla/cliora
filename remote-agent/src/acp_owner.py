"""POSIX protocol replay and approval handling for a kernel-owned ACP process."""
import asyncio
import collections
import contextlib
import errno
import json
import os
import subprocess
import signal
import socket
import stat
import sys
import time
import uuid

FRAME = 32 * 1024 * 1024
HISTORY = 16 * 1024 * 1024
QUEUE_ITEMS = 50
DESKTOP_WRITE_TIMEOUT = 15


def encode(frame):
    return (json.dumps(frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def result(request, value):
    return {"jsonrpc": "2.0", "id": request, "result": value}


def error(request, message):
    return {"jsonrpc": "2.0", "id": request, "error": {"code": -32000, "message": message}}


class Owner:
    def __init__(self, agent, key, metadata):
        self.key = key
        self.metadata = metadata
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
        # The agent's latest command list, kept outside the bounded history. An
        # agent publishes it once, right after the session exists, so a long
        # session's replay no longer holds the frame that carried it.
        self.commands = None
        self.active = False
        self.following = False
        # Prompts waiting for the running turn to end. The kernel sends the next one
        # itself, also while no desktop is attached (see src-tauri/src/acp/queue.rs).
        self.queue = {"items": [], "paused": False, "error": ""}
        # Synthetic user_message_chunk texts already recorded for v1 replay so an
        # agent that also echoes user_message_chunk never stores the prompt twice.
        self.synthetic_user_echo = collections.deque(maxlen=16)

    def remember_synthetic_user(self, block):
        """Record a prompt block for replay on v1 agents; v2 agents echo their own."""
        if bool(self.initialized) and self.initialized.get("protocolVersion") == 2:
            return None
        frame = {"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": self.native, "update": {"sessionUpdate": "user_message_chunk", "content": block}}}
        self.remember(encode(frame))
        if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"]:
            self.synthetic_user_echo.append(block["text"].replace("\r\n", "\n").strip())
        return frame

    def consumes_synthetic_user(self, update):
        if update.get("sessionUpdate") != "user_message_chunk" or not self.synthetic_user_echo:
            return False
        content = update.get("content")
        if not isinstance(content, dict) or content.get("type") != "text":
            return False
        text = content.get("text")
        if not isinstance(text, str):
            return False
        norm = text.replace("\r\n", "\n").strip()
        if norm and self.synthetic_user_echo[0] == norm:
            self.synthetic_user_echo.popleft()
            return True
        return False

    def remember(self, data):
        self.history.append(data)
        self.history_bytes += len(data)
        while self.history_bytes > HISTORY or len(self.history) > 12000:
            self.history_bytes -= len(self.history.popleft())
            self.clipped = True

    def notify(self, frame, data=None):
        if self.client and self.live and not self.client.is_closing():
            self.client.write(data if data is not None else encode(frame))

    @staticmethod
    async def drain_desktop(writer):
        # A slow SSH reader should backpressure the producer. A desktop that
        # stops reading altogether must eventually release the owner again.
        _, high = writer.transport.get_write_buffer_limits()
        buffered = writer.transport.get_write_buffer_size()
        while buffered > high:
            try:
                await asyncio.wait_for(writer.drain(), DESKTOP_WRITE_TIMEOUT)
                return
            except asyncio.TimeoutError:
                remaining = writer.transport.get_write_buffer_size()
                if remaining < buffered:
                    buffered = remaining
                    continue
            except OSError:
                pass
            if not writer.is_closing():
                writer.transport.abort()
            return

    @staticmethod
    def queued_for_desktop(item):
        return {key: value for key, value in item.items() if key != "params"}

    def queue_view(self):
        return dict(self.queue, items=[self.queued_for_desktop(item) for item in self.queue["items"]])

    def turn(self, running, reason=None):
        was = self.active
        self.active = running
        if self.following:
            self.notify({"jsonrpc": "2.0", "method": "_cliora/turn",
                         "params": {"running": running, "stopReason": reason}})
            if not running:
                self.following = False
        if was and not running:
            self.after_turn(reason)

    def queue_changed(self):
        self.notify({"jsonrpc": "2.0", "method": "_cliora/queue", "params": self.queue_view()})

    def pause_queue(self):
        self.queue["paused"] = True
        for item in self.queue["items"]:
            item.pop("immediate", None)

    async def force_stop(self):
        """Force-clear a stuck turn on the remote kernel and drive/pause the queue (ADR-12)."""
        self.active = False
        self.following = False
        for req_id, (_, _, req_method, _) in list(self.requests.items()):
            if req_method == "session/prompt":
                self.requests.pop(req_id, None)
        if self.native:
            cancel_frame = {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": self.native}}
            try:
                self.agent.stdin.write(encode(cancel_frame))
                await self.agent.stdin.drain()
            except (OSError, RuntimeError):
                pass
        self.after_turn("cancelled")

    def after_turn(self, reason):
        """The same rule as the desktop host: a normal end sends the head, a stop
        for "send now" sends it, any other end pauses the queue."""
        items = self.queue["items"]
        if not items:
            return
        head = items[0]
        if reason == "end_turn":
            self.dispatch_soon()
        elif reason in ("cancelled", "canceled") and head.get("immediate"):
            self.dispatch_soon()
        elif not self.queue["paused"] or head.get("immediate"):
            self.pause_queue()
            self.queue_changed()

    def dispatch_soon(self):
        asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.dispatch()))

    async def dispatch(self):
        items = self.queue["items"]
        if self.active or not self.native or not items:
            return
        head = items[0]
        if head.get("editing") or (self.queue["paused"] and not head.get("immediate")):
            return
        params = head.get("params")
        if not isinstance(params, dict):
            self.pause_queue()
            self.queue["error"] = "排队消息缺少发送内容"
            self.queue_changed()
            return
        items.pop(0)
        params = dict(params, sessionId=self.native)
        self.sequence += 1
        ident = self.sequence
        self.requests[ident] = (None, None, "session/prompt", self.native)
        self.active = True
        for block in params.get("prompt", []):
            if isinstance(block, dict) and block.get("type") in ("text", "image"):
                frame = self.remember_synthetic_user(block)
                # A v2 agent echoes the user's message itself.
                if frame is not None:
                    self.notify(frame)
        self.following = True
        self.turn(True)
        self.queue_changed()
        try:
            self.agent.stdin.write(encode({"jsonrpc": "2.0", "id": ident, "method": "session/prompt", "params": params}))
            await self.agent.stdin.drain()
        except (OSError, RuntimeError) as exc:
            self.requests.pop(ident, None)
            self.active = False
            self.following = False
            items.insert(0, head)
            self.pause_queue()
            self.queue["error"] = str(exc)
            self.queue_changed()

    def apply_queue(self, params):
        """One change the desktop forwarded. Returns the prompt a removal took out."""
        op = params.get("op")
        items = self.queue["items"]
        index = next((i for i, item in enumerate(items) if item.get("id") == params.get("id")), -1)
        taken = None
        if op == "add":
            item = params.get("item")
            if not isinstance(item, dict) or not isinstance(item.get("params"), dict):
                raise ValueError("排队消息无效")
            if len(items) >= QUEUE_ITEMS:
                raise ValueError("最多排队 %d 条消息" % QUEUE_ITEMS)
            item = {key: value for key, value in item.items() if value not in (None, False)}
            if item.get("immediate"):
                for other in items:
                    other.pop("immediate", None)
                items.insert(0, item)
            else:
                items.append(item)
        elif op == "update" and index >= 0:
            items[index]["text"] = params.get("text", "")
            items[index]["params"] = params.get("params")
            items[index].pop("editing", None)
        elif op == "edit":
            for item in items:
                if item.get("id") == params.get("id"):
                    item["editing"] = True
                else:
                    item.pop("editing", None)
        elif op == "move" and index >= 0:
            target = index + (1 if params.get("delta", 0) > 0 else -1)
            if 0 <= target < len(items):
                items.insert(target, items.pop(index))
        elif op == "remove" and index >= 0:
            taken = items.pop(index)
            if not items:
                self.queue = {"items": [], "paused": False, "error": ""}
        elif op == "sendNow" and index >= 0:
            item = items.pop(index)
            item.pop("editing", None)
            for other in items:
                other.pop("immediate", None)
            item["immediate"] = True
            items.insert(0, item)
        elif op == "pause":
            self.pause_queue()
        elif op == "resume":
            self.queue["paused"] = False
            self.queue["error"] = ""
        # Idle and not paused, the head goes out at once.
        if not self.active:
            self.dispatch_soon()
        return taken

    async def read_diagnostics(self):
        while chunk := await self.agent.stderr.read(4096):
            self.notify({"jsonrpc": "2.0", "method": "_cliora/diagnostic",
                         "params": {"text": chunk.decode(errors="replace")}})
            if self.client:
                await self.drain_desktop(self.client)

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
                    data = None
                    if "id" in frame:
                        self.pending[frame["id"]] = frame
                    elif method == "session/update":
                        update = params.get("update") or {}
                        # The same scope rule the desktop applies: before the
                        # session id is known every frame is this session's, and
                        # a child's commands are never this session's.
                        if update.get("sessionUpdate") == "available_commands_update" and \
                                (self.native is None or params.get("sessionId") == self.native):
                            listed = update.get("availableCommands")
                            if isinstance(listed, list):
                                self.commands = listed
                        if not (params.get("sessionId") == self.native and self.consumes_synthetic_user(update)):
                            data = encode(frame)
                            self.remember(data)
                        if params.get("sessionId") == self.native and update.get("sessionUpdate") == "state_update":
                            state = update.get("state")
                            if isinstance(state, dict):
                                name = state.get("state")
                                stop_reason = state.get("stopReason") or update.get("stopReason")
                            else:
                                name = state
                                stop_reason = update.get("stopReason")
                            if name in ("idle", "cancelled", "canceled", "failed", "error") and self.active:
                                self.active = False
                                self.following = False
                                if name == "idle":
                                    reason = stop_reason if isinstance(stop_reason, str) and stop_reason else "end_turn"
                                else:
                                    reason = name
                                if reason == "canceled":
                                    reason = "cancelled"
                                self.after_turn(reason)
                    elif method == "$/cancel_request":
                        self.pending.pop(params.get("requestId"), None)
                    self.notify(frame, data)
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
                    if client is not None and self.client is client:
                        self.notify(dict(frame, id=original))
                if self.client:
                    await self.drain_desktop(self.client)
        finally:
            self.done.set()

    async def serve(self, reader, writer):
        if self.client is not None:
            previous = self.client
            previous.close()
            for _ in range(40):
                if self.client is None:
                    break
                await asyncio.sleep(0.05)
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
                    bind = await asyncio.create_subprocess_exec(os.environ["CLIORA_SESSION_KERNEL"], "--session", "acp", "bind",
                                                                self.key, self.native, *self.metadata,
                                                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
                    if await bind.wait():
                        writer.write(encode(error(ident, "Unable to save the remote session")))
                        await writer.drain()
                        break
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
                    # The command list survives a clipped replay: it is written
                    # after the cached frames, so it also wins over an older one
                    # the replay still carries. Nothing is written when the agent
                    # never published commands, and an empty list the agent
                    # published stays empty.
                    if self.commands is not None:
                        writer.write(encode({"jsonrpc": "2.0", "method": "session/update", "params": {
                            "sessionId": self.native,
                            "update": {"sessionUpdate": "available_commands_update",
                                       "availableCommands": self.commands}}}))
                    self.following = self.active
                    if self.active:
                        self.turn(True)
                    for request in self.pending.values():
                        self.notify(request)
                    writer.write(encode(result(ident, {"truncated": self.clipped, "queue": self.queue_view()})))
                elif method == "_cliora/force_stop" and self.live:
                    await self.force_stop()
                    writer.write(encode(result(ident, {})))
                elif method == "_cliora/queue" and self.live:
                    try:
                        taken = self.apply_queue(params)
                        writer.write(encode(result(ident, {"queue": self.queue_view(), "taken": self.queued_for_desktop(taken) if taken else None})))
                    except (ValueError, TypeError) as exc:
                        writer.write(encode(error(ident, str(exc))))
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
                                if isinstance(block, dict) and block.get("type") == "text":
                                    self.remember_synthetic_user(block)
                    elif not method and ident is not None:
                        if self.pending.pop(ident, None) is None:
                            continue
                    self.agent.stdin.write(encode(frame))
                    await self.agent.stdin.drain()
                await self.drain_desktop(writer)
                if writer.is_closing():
                    break
        except (ValueError, OSError, asyncio.IncompleteReadError):
            pass
        finally:
            self.live = False
            self.following = False
            self.client = None
            writer.close()
            if not self.committed:
                self.done.set()
            # Requests that affect the owner's state may still finish while it
            # is detached. Their replies no longer need the old socket writer.
            for ident, (client, _, method, native) in list(self.requests.items()):
                if client is not writer:
                    continue
                if method in ("initialize", "session/new", "session/load", "session/resume", "session/set_config_option", "session/prompt"):
                    self.requests[ident] = (None, None, method, native)
                else:
                    del self.requests[ident]
            # A lost acknowledgement for a host operation cannot safely be retried.
            # User decisions can be presented again on the reattached desktop.
            for ident, frame in list(self.pending.items()):
                if frame["method"] not in ("session/request_permission", "elicitation/create"):
                    self.pending.pop(ident)
                    self.agent.stdin.write(encode(error(ident, "Desktop disconnected during client request")))


async def run_owner(listener, command, key, metadata):
    agent = await asyncio.create_subprocess_exec("sh", "-c", command, stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=FRAME,
                                                 start_new_session=True)
    owner = Owner(agent, key, metadata)
    try:
        # The socket is the liveness marker. Remove it only after reaping the
        # agent, including on Python 3.13+ which otherwise unlinks it on close.
        options = {"cleanup_socket": False} if sys.version_info >= (3, 13) else {}
        async with await asyncio.start_unix_server(owner.serve, sock=listener, limit=FRAME, **options):
            print("ready", flush=True)
            sys.stdout.close()
            diagnostics = asyncio.create_task(owner.read_diagnostics())
            task = asyncio.create_task(owner.read_agent())
            # Reap an unclaimed launch if the creating transport died before connecting.
            def reap_unclaimed():
                if owner.client is None and not owner.committed:
                    owner.done.set()
            timer = asyncio.get_running_loop().call_later(30, reap_unclaimed)
            try:
                await owner.done.wait()
            finally:
                timer.cancel()
            task.cancel()
            diagnostics.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(agent.pid, signal.SIGKILL)
        await agent.wait()


def main():
    key = str(uuid.UUID(sys.argv[2]))
    request = json.load(sys.stdin)
    os.umask(0o077)
    directory = os.path.join("/tmp", "cliora-acp-" + str(os.getuid()))
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Unsafe ACP socket directory")
    path = os.path.join(directory, key)
    with socket.socket(socket.AF_UNIX) as listener:
        deadline = time.monotonic() + 2
        while True:
            try:
                listener.bind(path)
                break
            except OSError as exc:
                if exc.errno != errno.EADDRINUSE or time.monotonic() >= deadline:
                    raise
                time.sleep(.025)
        try:
            listener.listen(2)
            asyncio.run(run_owner(listener, request["command"], key, request["metadata"]))
        finally:
            os.unlink(path)


if __name__ == "__main__":
    main()
