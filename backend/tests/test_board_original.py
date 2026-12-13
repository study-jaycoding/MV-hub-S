"""격리 ASGI 전송: 실제 서버·Board·유료 생성은 실행하지 않는다."""
import asyncio
import hashlib
import json
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import unquote

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from app import active_account, config, db, deps, main, repo
from app.routers import assets, board_original, mvboard, _proxy
from app.services import asset_sync, media_cache, mvboard_connection as connection, mvboard_install, shared_connection
from mvboard_helpers import board, installed


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "hub.db"))
    monkeypatch.setattr(active_account, "_cache", [True, None])
    monkeypatch.setattr(active_account, "_POINTER", tmp_path / "active.json")
    for module in (config, deps, assets, main):
        monkeypatch.setattr(module, "AUTH_ENABLED", False)
    db.init_db()
    media = tmp_path / "media"
    media.mkdir()
    monkeypatch.setattr(config, "MEDIA_DIR", media)
    monkeypatch.setattr(assets, "ASSETS_ROOT", tmp_path / "assets")
    (assets.ASSETS_ROOT / "imports").mkdir(parents=True)
    state = ["http://shared.invalid", "fixture-token"]
    monkeypatch.setattr(shared_connection, "base_url", lambda: state[0])
    monkeypatch.setattr(shared_connection, "token", lambda: state[1])
    monkeypatch.setattr(shared_connection, "is_shared_team_server", lambda: False)
    monkeypatch.setattr(_proxy, "proxying", lambda: False)
    monkeypatch.setattr(_proxy, "_forward", AsyncMock(side_effect=AssertionError("unexpected data proxy")))
    monkeypatch.setattr(_proxy, "_forward_stream", AsyncMock(side_effect=AssertionError("unexpected streaming proxy")))
    monkeypatch.setattr(_proxy, "proxy_json", Mock(side_effect=AssertionError("unexpected upstream request")))
    monkeypatch.setattr(repo, "get_my_uid", lambda: "mine")
    rows = {"g": {"id": "g", "creator_uid": "mine", "assets": [
        {"type": "image", "file_path": "/media/원본.png"}]}}
    (media / "원본.png").write_bytes(b"original-bytes")
    monkeypatch.setattr(repo, "get_generations_batch", lambda ids: {key: rows[key] for key in ids if key in rows})
    cache = AsyncMock(return_value=None)
    monkeypatch.setattr(media_cache, "cache_url", cache)
    connection.reset()
    app = FastAPI()
    app.include_router(board_original.router)
    app.include_router(mvboard.router)
    app.middleware("http")(main.auth_enforcement)
    app.middleware("http")(_proxy.data_proxy_middleware)
    env = connection.issue("http://127.0.0.1:8037")
    yield SimpleNamespace(app=app, env=env, rows=rows, media=media, state=state, cache=cache, root=tmp_path)
    connection.reset()


def fetch(hub, body=None, *, key=True, headers=None, client="127.0.0.1", path=connection.ORIGINAL_PATH, raw=None):
    actual = {"X-MVBoard-Key": hub.env["MVHUB_BOARD_KEY"]} if key is True else {} if key is False else {"X-MVBoard-Key": key}
    actual.update(headers or {})
    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app, client=(client, 100)),
                                     base_url="http://127.0.0.1:8037") as http:
            values = {"content": raw} if raw is not None else {"json": body if body is not None else {"kind": "generation", "generation_id": "g"}}
            return await http.post(path, headers=actual, **values)
    return asyncio.run(run())


@pytest.mark.parametrize("key", [False, "wrong", "z" * 43])
def test_missing_or_wrong_key(hub, key):
    assert fetch(hub, key=key).status_code == 401


@pytest.mark.parametrize("change", ["restart", "logout", "account", "url", "token", "db"])
def test_expired_keys(hub, change):
    if change == "restart":
        connection.reset()
    elif change == "logout":
        active_account.clear_active()
    elif change == "account":
        active_account.set_active("other@example.invalid", "other")
    elif change in ("url", "token"):
        hub.state[change == "token"] += "changed"
    else:
        db.flush_pool()
    assert fetch(hub).status_code in (401, 403)


@pytest.mark.parametrize("body", [[], {}, {"kind": "unknown"}, {"kind": "generation", "generation_id": 3},
    {"kind": "generation", "generation_id": "g", "file_path": "../outside.png"},
    {"kind": "asset", "project": "imports", "path": "C:/outside.png"},
    {"kind": "asset", "project": "imports", "path": "\\\\server\\outside.png"},
    {"kind": "url", "url": "file:///outside.png"}, {"kind": "url", "url": "https://x.invalid:bad/a"},
    {"kind": "generation", "generation_id": "g", "account_id": "other"},
    {"kind": "generation", "generation_id": "g", "name": "x" * (256 * 1024)}])
def test_invalid_item(hub, body):
    assert fetch(hub, body).status_code == 422


def test_malformed_json_and_duplicate_key_headers(hub):
    assert fetch(hub, raw=b'{').status_code == 422
    async def duplicate():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app, client=("127.0.0.1", 100)),
                                     base_url="http://127.0.0.1:8037") as http:
            return await http.post(connection.ORIGINAL_PATH, content=b'{}', headers=[
                ("X-MVBoard-Key", hub.env["MVHUB_BOARD_KEY"]), ("X-MVBoard-Key", hub.env["MVHUB_BOARD_KEY"])])
    assert asyncio.run(duplicate()).status_code == 401


def test_observed_connection_change_cannot_revive_old_key(hub):
    before = hub.state[1]
    hub.state[1] = "changed-token"
    assert fetch(hub).status_code == 401
    hub.state[1] = before
    assert fetch(hub).status_code == 401


@pytest.mark.parametrize("headers,client", [({}, "192.0.2.2"), ({"Host": "evil.invalid"}, "127.0.0.1"),
    ({"Origin": "https://evil.invalid"}, "127.0.0.1"), ({"X-Forwarded-For": "192.0.2.2"}, "127.0.0.1")])
def test_local_only(hub, headers, client):
    assert fetch(hub, headers=headers, client=client).status_code == 403


def test_original_bytes_headers_and_ignored_display_values(hub):
    response = fetch(hub, {"kind": "generation", "generation_id": "g", "name": "fake.exe", "type": "fake"},
                     headers={"Range": "bytes=0-1", "X-MVHub-Expect-Account": "acct:other"})
    assert response.status_code == 200 and response.content == b"original-bytes"
    assert int(response.headers["Content-Length"]) == len(response.content)
    assert response.headers["Content-Type"] == "image/png"
    assert unquote(response.headers["X-MVBoard-Name"]) == "원본.png"
    source = json.loads(unquote(response.headers["X-MVBoard-Source"]))
    assert source == {"kind": "generation", "generation_id": "g", "local_path": str((hub.media / "원본.png").resolve())}
    assert hub.env["MVHUB_BOARD_KEY"] not in response.text + repr(dict(response.headers))
    hub.cache.assert_not_awaited()


def test_single_pick_and_ambiguous_results(hub):
    (hub.media / "two.png").write_bytes(b"two")
    hub.rows["g"]["assets"].append({"file_path": "/media/two.png", "type": "image"})
    assert fetch(hub).status_code == 409
    assert fetch(hub, {"kind": "generation", "generation_id": "g", "file_path": "/media/two.png"}).content == b"two"
    assert fetch(hub, {"kind": "generation", "generation_id": "missing"}).status_code == 404


@pytest.mark.parametrize("change", ["private", "deleted", "root", "missing"])
def test_unreadable_generation(hub, change):
    row = hub.rows["g"]
    if change == "private":
        row["creator_uid"] = "other"
    elif change == "deleted":
        row["deleted"] = True
    elif change == "root":
        row["assets"][0]["file_path"] = "/media/../outside.png"
        (hub.root / "outside.png").write_bytes(b"private")
    else:
        (hub.media / "원본.png").unlink()
    assert fetch(hub).status_code == (403 if change in ("private", "root") else 404)


def test_asset_uses_existing_root_and_acl(hub, monkeypatch):
    path = assets.ASSETS_ROOT / "imports" / "asset.wav"
    path.write_bytes(b"wave")
    response = fetch(hub, {"kind": "asset", "project": "imports", "path": "asset.wav"})
    assert response.status_code == 200 and response.content == b"wave" and response.headers["Content-Type"] == "audio/wav"
    monkeypatch.setattr(assets, "_safe_project_dir", lambda *args: None)
    assert fetch(hub, {"kind": "asset", "project": "imports", "path": "asset.wav"}).status_code == 403


def test_url_uses_cache_and_failure_is_502(hub):
    item = {"kind": "url", "url": "https://cdn.invalid/source.png"}
    assert fetch(hub, item).status_code == 502
    hub.cache.return_value = "/media/원본.png"
    assert fetch(hub, item).content == b"original-bytes"
    assert hub.cache.call_args.args == (item["url"],)
    assert callable(hub.cache.call_args.kwargs["before_download"])


def test_asset_sync_uses_existing_authorized_cache(hub, monkeypatch):
    hub.rows["g"]["assets"][0]["file_path"] = "asset-sync:" + "a" * 32
    cached = Mock(return_value=(hub.media / "원본.png", "원본.png"))
    monkeypatch.setattr(asset_sync, "remote_cached_file", cached)
    assert fetch(hub).content == b"original-bytes"
    assert cached.call_args.kwargs["prepare"] is True
    cached.side_effect = HTTPException(403, "denied")
    assert fetch(hub).status_code == 403


def test_remote_generation_rechecks_shared_acl(hub, monkeypatch):
    hub.rows["g"]["creator_uid"] = "other"
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    remote = Mock(side_effect=HTTPException(403, "denied"))
    monkeypatch.setattr(_proxy, "proxy_json", remote)
    assert fetch(hub).status_code == 403
    remote.side_effect = None
    remote.return_value = {"items": {"g": {"id": "g", "shared": True, "assets": [
        {"file_path": "https://cdn.invalid/remote.png", "type": "image"}]}}}
    hub.cache.return_value = "/media/원본.png"
    assert fetch(hub).content == b"original-bytes"
    assert remote.call_args.kwargs["body"] == {"gen_ids": ["g"], "authority": "team"}


def test_key_only_authentication_and_other_routes_stay_protected(hub, monkeypatch):
    for module in (config, deps, assets, main):
        monkeypatch.setattr(module, "AUTH_ENABLED", True)
    account = {"email": "a@example.invalid", "creator_uid": "mine", "status": "approved", "global_roles": []}
    monkeypatch.setattr(repo, "get_account", lambda email: account if email == account["email"] else None)
    hub.env = connection.issue("http://127.0.0.1:8037", account)
    assert fetch(hub).status_code == 200
    assert fetch(hub, key=False, headers={"Authorization": "Bearer unrelated"}).status_code == 401
    assert fetch(hub, path="/api/board/other").status_code == 401
    assert fetch(hub, path="/api/board/original/other").status_code == 401
    assert fetch(hub, path="/api/assets/native-drag-generations").status_code == 401
    account["status"] = "blocked"
    assert fetch(hub).status_code == 403


def test_launch_uses_backend_socket_port_and_captures_active_account(hub, monkeypatch):
    from starlette.requests import Request
    active_account.set_active("a@example.invalid", "mine")
    launch = Mock(return_value={"ok": True})
    monkeypatch.setattr(mvboard_install, "launch", launch)
    scope = {"type": "http", "method": "POST", "path": "/api/mvboard/launch", "scheme": "http",
             "server": ("127.0.0.1", 8042), "headers": [(b"host", b"127.0.0.1:5173")], "query_string": b""}
    asyncio.run(mvboard.launch(mvboard.LaunchIn(), Request(scope)))
    assert launch.call_args.kwargs["hub_url"] == "http://127.0.0.1:8042"
    hub.env = connection.issue("http://127.0.0.1:8042")
    assert hub.env["MVHUB_BOARD_ACCOUNT"] == "a@example.invalid"
    assert connection.identity()["account_id"] == "a@example.invalid"
    assert fetch(hub).status_code == 200


def test_launch_environment_rotation_status_and_no_secret_files(hub, board, monkeypatch, caplog):
    installed(board)
    spawn = Mock()
    monkeypatch.setattr(mvboard_install.subprocess, "Popen", spawn)
    response = fetch(hub, {}, path="/api/mvboard/launch")
    assert response.status_code == 200 and response.json() == {"ok": True}
    env = spawn.call_args.kwargs["env"]
    assert env["MVHUB_BOARD_URL"] == "http://127.0.0.1:8037"
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", env["MVHUB_BOARD_KEY"])
    assert env["MVHUB_BOARD_HUB_ID"] == connection.HUB_ID and env["MVHUB_BOARD_ACCOUNT"] == ""
    assert fetch(hub).status_code == 401
    hub.env = env
    assert fetch(hub).status_code == 200
    assert list(connection._keys) == [hashlib.sha256(env["MVHUB_BOARD_KEY"].encode()).digest()]
    async def status():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app, client=("127.0.0.1", 100)),
                                     base_url="http://127.0.0.1:8037") as http:
            return await http.get("/api/mvboard/status?scope=local")
    result = asyncio.run(status()).json()
    assert result["hub_id"] == connection.HUB_ID and result["account_id"] == ""
    secret = env["MVHUB_BOARD_KEY"].encode()
    assert secret.decode() not in caplog.text + repr(result) + repr(connection._keys)
    assert not any(secret in file.read_bytes() for file in hub.root.rglob("*") if file.is_file())


@pytest.mark.parametrize("change", ["account", "connection", "disconnect"])
def test_context_lives_until_last_byte_and_aborts_blocked_send(hub, change):
    (hub.media / "원본.png").write_bytes(b"x" * 200000)
    async def run():
        body = json.dumps({"kind": "generation", "generation_id": "g"}).encode()
        received = False
        disconnected = asyncio.Event()
        messages = []
        async def receive():
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": body, "more_body": False}
            await disconnected.wait()
            return {"type": "http.disconnect"}
        async def send(message):
            messages.append(message)
            if message["type"] == "http.response.body" and message.get("body"):
                if change == "account":
                    active_account.bump_account_epoch()
                elif change == "connection":
                    hub.state[1] = "new-token"
                else:
                    disconnected.set()
                await asyncio.Event().wait()
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
            "method": "POST", "path": connection.ORIGINAL_PATH, "raw_path": connection.ORIGINAL_PATH.encode(),
            "scheme": "http", "query_string": b"", "client": ("127.0.0.1", 100), "server": ("127.0.0.1", 8037),
            "headers": [(b"host", b"127.0.0.1:8037"), (b"x-mvboard-key", hub.env["MVHUB_BOARD_KEY"].encode())],
            "extensions": {"http.response.pathsend": {}}}
        app = FastAPI()
        app.include_router(board_original.router)
        with pytest.raises(RuntimeError):
            await asyncio.wait_for(app(scope, receive, send), 3)
        start = next(item for item in messages if item["type"] == "http.response.start")
        assert start["status"] == 200
        assert sum(len(item.get("body", b"")) for item in messages) < 200000
        assert not any(item["type"] == "http.response.body" and not item.get("more_body", False) for item in messages)
    asyncio.run(run())
