"""Drive the ACP owner with a burst and an initially stalled desktop socket."""
import asyncio
import importlib.util
import json
from pathlib import Path
import socket
import sys
from types import SimpleNamespace


async def run(owner_module):
    owner_module.FRAME = 512 * 1024
    server_socket, desktop_socket = socket.socketpair()
    server_socket.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 16 * 1024)
    _, writer = await asyncio.open_connection(sock=server_socket)
    desktop, desktop_writer = await asyncio.open_connection(sock=desktop_socket, limit=owner_module.FRAME)
    writer.transport.set_write_buffer_limits(high=32 * 1024, low=8 * 1024)
    stdout = asyncio.StreamReader(limit=owner_module.FRAME)
    owner = owner_module.Owner(SimpleNamespace(stdout=stdout), 'fixture', [])
    owner.live = True
    owner.client = writer
    for index in range(24):
        stdout.feed_data(owner_module.encode({
            'jsonrpc': '2.0', 'method': 'session/update',
            'params': {'update': {'index': index, 'padding': 'x' * (64 * 1024)}},
        }))
    stdout.feed_eof()

    task = asyncio.create_task(owner.read_agent())
    try:
        # Let the producer reach the socket's high-water mark before reading.
        await asyncio.sleep(0)
        assert not task.done() and not writer.is_closing()
        assert writer.transport.get_write_buffer_size() < 100 * 1024
        for index in range(24):
            received = json.loads(await asyncio.wait_for(desktop.readline(), 3))
            assert received['params']['update']['index'] == index
        await asyncio.wait_for(task, 3)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        writer.transport.abort()
        desktop_writer.close()
        await desktop_writer.wait_closed()


if __name__ == '__main__':
    spec = importlib.util.spec_from_file_location('acp_owner', Path(sys.argv[1]))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    asyncio.run(run(module))
