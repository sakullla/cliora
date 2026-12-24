"""An attaching desktop still gets the commands its bounded replay dropped."""
import asyncio
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace


class Transport:
    """Never buffers, so the owner's backpressure check is a no-op here."""

    def get_write_buffer_limits(self):
        return (0, 0)

    def get_write_buffer_size(self):
        return 0

    def abort(self):
        pass


class Desktop:
    """The attaching desktop's socket: it keeps what the owner wrote, in order."""

    def __init__(self):
        self.frames = []
        self.transport = Transport()

    def write(self, data):
        self.frames.append(data)

    async def drain(self):
        pass

    def is_closing(self):
        return False

    def close(self):
        pass


async def attach(owner_module, published):
    """Publish `published` commands, overflow the history, then attach a desktop.

    Returns the `_cliora/live` answer and the session updates written before it.
    """
    stdout = asyncio.StreamReader(limit=owner_module.FRAME)
    agent = SimpleNamespace(stdout=stdout, stdin=SimpleNamespace(write=lambda data: None, drain=lambda: asyncio.sleep(0)))
    owner = owner_module.Owner(agent, "fixture", [])
    owner.committed = True
    owner.initialized = {"protocolVersion": 1}
    owner.native = "native-1"
    owner.setup = {"sessionId": "native-1", "configOptions": []}
    desktop_reader = asyncio.StreamReader(limit=owner_module.FRAME)
    desktop = Desktop()
    server = asyncio.create_task(owner.serve(desktop_reader, desktop))
    reader = asyncio.create_task(owner.read_agent())

    if published is not None:
        stdout.feed_data(owner_module.encode({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "native-1", "update": {
                "sessionUpdate": "available_commands_update", "availableCommands": published}}}))
    # A long session pushes the frame that carried the commands out of history.
    for index in range(12001):
        stdout.feed_data(owner_module.encode({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "native-1", "update": {
                "sessionUpdate": "agent_message_chunk", "messageId": "answer",
                "content": {"type": "text", "text": "%d " % index}}}}))
    # A request the owner holds proves every earlier frame has been read.
    stdout.feed_data(owner_module.encode({
        "jsonrpc": "2.0", "id": "held", "method": "session/request_permission",
        "params": {"sessionId": "native-1"}}))
    for _ in range(100000):
        if owner.pending:
            break
        await asyncio.sleep(0)
    assert owner.pending, "the agent reader never reached the held request"

    desktop_reader.feed_data(owner_module.encode({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}))
    desktop_reader.feed_data(owner_module.encode({"jsonrpc": "2.0", "id": 2, "method": "_cliora/attach", "params": {"sessionId": "native-1"}}))
    desktop_reader.feed_data(owner_module.encode({"jsonrpc": "2.0", "id": 3, "method": "_cliora/live", "params": {}}))
    desktop_reader.feed_data(owner_module.encode({"jsonrpc": "2.0", "id": 4, "method": "_cliora/end", "params": {}}))
    try:
        await asyncio.wait_for(server, 10)
    finally:
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)

    frames = [json.loads(data) for data in desktop.frames]
    live = next(frame for frame in frames if frame.get("id") == 3)
    replayed = [frame for frame in frames[:frames.index(live)] if frame.get("method") == "session/update"]
    return live["result"], replayed


async def run(owner_module):
    commands = [{"name": "review", "description": "审查改动", "input": {"hint": "范围"}}]
    result, replayed = await attach(owner_module, commands)
    assert result["truncated"] is True, result
    assert len(replayed) == 12001, len(replayed)
    assert all(frame["params"]["update"]["sessionUpdate"] == "agent_message_chunk" for frame in replayed[:-1])
    # The commands come last, so they also win over an older frame still replayed.
    assert replayed[-1]["params"]["sessionId"] == "native-1"
    assert replayed[-1]["params"]["update"]["sessionUpdate"] == "available_commands_update"
    assert replayed[-1]["params"]["update"]["availableCommands"] == commands

    # An agent that withdrew every command keeps an empty list, not the old one.
    result, replayed = await attach(owner_module, [])
    assert result["truncated"] is True, result
    assert len(replayed) == 12001, len(replayed)
    assert replayed[-1]["params"]["update"]["availableCommands"] == []

    # An agent that never published commands is not invented into one.
    result, replayed = await attach(owner_module, None)
    assert result["truncated"] is True, result
    assert len(replayed) == 12000, len(replayed)
    assert all(frame["params"]["update"]["sessionUpdate"] == "agent_message_chunk" for frame in replayed)


if __name__ == '__main__':
    spec = importlib.util.spec_from_file_location('acp_owner', Path(sys.argv[1]))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    asyncio.run(run(module))
    print("Clipped replay, restored commands, empty list and no list verified")
