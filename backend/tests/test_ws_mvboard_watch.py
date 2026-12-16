import asyncio

from starlette.websockets import WebSocket
from fastapi.testclient import TestClient

from app import ws
from app.services import app_windows, mvboard_watch


def test_watch_subscription_and_close(monkeypatch):
    from app import main
    monkeypatch.setattr(main, "AUTH_ENABLED", False)
    monkeypatch.setattr(app_windows, "visible_windows_by_exe", lambda name: [])
    client = TestClient(main.app, base_url="http://127.0.0.1", client=("127.0.0.1", 4000))
    with client.websocket_connect("ws://127.0.0.1/ws", headers={"origin": "http://localhost"}) as socket:
        socket.send_text("ping")
        socket.send_json({"type": "mvboard_watch", "enabled": True})
        data = socket.receive_json()
        assert data == {"type": "mvboard_running_changed", "running": False, "seq": data["seq"]}
        thread = ws.watch._thread
    thread.join(1)
    assert not thread.is_alive()


def test_only_local_browser_subscription_can_receive(monkeypatch):
    monkeypatch.setattr(app_windows, "visible_windows_by_exe", lambda name: [])
    watcher = mvboard_watch.BoardWatch()
    monkeypatch.setattr(ws, "watch", watcher)
    async def run():
        manager = ws.ConnectionManager()
        manager.bind_loop(asyncio.get_running_loop())
        def connect(host="127.0.0.1", origin=b"http://localhost", extra=()):
            headers = [(b"host", b"localhost"), *extra]
            if origin:
                headers.append((b"origin", origin))
            socket = WebSocket({"type": "websocket", "client": (host, 4000), "headers": headers}, None, None)
            client = ws._Client(socket, None)
            manager._track_unlocked(client)
            return client
        ordinary = connect()
        local = connect()
        blocked = [connect("10.0.0.2"), connect(origin=b"http://example.org"), connect(origin=None),
                   connect(extra=[(b"x-forwarded-for", b"10.0.0.2")])]
        for client in [local, *blocked]:
            manager.watch_board(client.ws, True)
        await asyncio.wait_for(local.wakeup.wait(), timeout=1)
        await manager.broadcast_all({"type": "mvboard_running_changed", "running": True})
        assert len(local.queue) == 1 and not any(c.queue or c.board_listener for c in [ordinary, *blocked])
        manager.watch_board(local.ws, False)
        assert not local.queue and not watcher._listeners
        manager.watch_board(local.ws, True)
        manager.unbind_loop(asyncio.get_running_loop())
        assert watcher._thread is None
    asyncio.run(run())
