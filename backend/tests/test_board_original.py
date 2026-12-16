"""격리 ASGI 전송: 실제 서버·Board·유료 생성은 실행하지 않는다."""
import asyncio
from contextlib import asynccontextmanager
import hashlib
import json
import logging
import re
import sqlite3
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import unquote

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from app import active_account, config, db, deps, main, repo
from app.routers import assets, board_original, mvboard, _proxy
from app.services import auth, asset_sync, media_cache, mvboard_connection as connection, mvboard_install, shared_connection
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


@pytest.mark.parametrize("kind", ["generation", "url"])
def test_board_original_download_uses_web_lane(hub, monkeypatch, kind):
    url = "https://fixture.invalid/original.png"
    hub.rows["g"]["assets"] = [{"type": "image", "file_path": url}]
    lanes = []
    async def cache(source, *, before_download):
        assert source == url
        before_download()
        lanes.append(media_cache._WEB_DOWNLOAD.get())
        await asyncio.sleep(0)
        assert media_cache._WEB_DOWNLOAD.get() is True
        return "/media/원본.png"
    monkeypatch.setattr(media_cache, "cache_url", cache)
    item = {"kind": "generation", "generation_id": "g"} if kind == "generation" else {"kind": "url", "url": url}
    result = fetch(hub, item)
    assert result.status_code == 200 and result.content == b"original-bytes"
    assert lanes == [True]
    assert media_cache._WEB_DOWNLOAD.get() is None


def get_status(hub, *, client="127.0.0.1", headers=None):
    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app, client=(client, 100)),
                                     base_url="http://127.0.0.1:8037") as http:
            return await http.get("/api/mvboard/status?scope=local", headers=headers)
    return asyncio.run(run())


def assert_error(response, status):
    assert response.status_code == status
    assert response.headers["Content-Type"].startswith("application/json")
    value = response.json()
    assert set(value) == {"detail"}
    assert isinstance(value["detail"], str) and re.search("[가-힣]", value["detail"])
    assert "\n" not in value["detail"] and "\r" not in value["detail"]


@pytest.mark.parametrize("auth", [False, True])
def test_mixed_case_account_is_normalized_in_key_status_and_pointer_check(hub, monkeypatch, auth):
    email = "Mixed.User@Example.Invalid"
    if auth:
        for module in (config, deps, assets, main):
            monkeypatch.setattr(module, "AUTH_ENABLED", True)
        account = {"email": email, "creator_uid": "mine", "status": "approved", "global_roles": []}
        monkeypatch.setattr(repo, "get_account", lambda value: account if value.lower() == email.lower() else None)
        monkeypatch.setattr(main.auth_svc, "verify_token", lambda *args, **kwargs: email)
        headers = {"Authorization": "Bearer fixture-session"}
    else:
        active_account.set_active(email, "mine")
        account, headers = None, None
    hub.env = connection.issue("http://127.0.0.1:8037", account)
    assert hub.env["MVHUB_BOARD_ACCOUNT"] == email.lower()
    assert connection.identity(account)["account_id"] == email.lower()
    if not auth:
        active_account._cache[1]["email"] = email.swapcase()
    assert fetch(hub).status_code == 200
    monkeypatch.setattr(mvboard_install, "status", lambda scope: {"state": "installed"})
    result = get_status(hub, headers=headers)
    assert result.status_code == 200 and result.json()["account_id"] == email.lower()


def test_status_after_restart_keeps_identity_revokes_key_and_requires_login(hub, monkeypatch):
    monkeypatch.setattr(mvboard_install, "status", lambda scope: {"state": "installed"})
    before = get_status(hub).json()
    assert before["hub_id"] == hub.env["MVHUB_BOARD_HUB_ID"] and before["account_id"] == ""
    connection.reset()
    monkeypatch.setattr(auth, "_secret_cache", None)
    after = get_status(hub).json()
    assert after["hub_id"] == auth.hub_id() == before["hub_id"]
    assert_error(fetch(hub), 401)
    assert_error(get_status(hub, client="192.0.2.2"), 403)
    monkeypatch.setattr(main, "AUTH_ENABLED", True)
    assert_error(get_status(hub), 401)


@pytest.mark.parametrize("failure", [auth.AuthSecretUnavailable, sqlite3.OperationalError])
def test_hub_id_failure_blocks_launch_and_hides_status(hub, board, monkeypatch, failure):
    installed(board)
    hub.env = connection.issue("http://127.0.0.1:8037")
    spawn = Mock()
    monkeypatch.setattr(mvboard_install.subprocess, "Popen", spawn)
    monkeypatch.setattr(mvboard_install, "status", lambda scope: {"state": "installed"})
    monkeypatch.setattr(auth, "hub_id", Mock(side_effect=failure("fixture identity unavailable")))
    assert_error(fetch(hub, {}, path="/api/mvboard/launch"), 409)
    spawn.assert_not_called()
    result = get_status(hub)
    assert result.status_code == 200 and result.json()["hub_id"] == ""
    assert fetch(hub).status_code == 200


def test_check_reuses_issued_identity_until_database_epoch_changes(hub, monkeypatch):
    calculate = Mock(side_effect=AssertionError("hub identity must not be recalculated during checks"))
    monkeypatch.setattr(auth, "hub_id", calculate)
    assert fetch(hub).status_code == 200
    db.flush_pool()
    assert_error(fetch(hub), 401)
    assert not connection._keys
    calculate.assert_not_called()


def test_slow_launch_releases_transition_lock_without_reversing_lock_order(hub, board):
    installed(board)
    hub.env = connection.issue("http://127.0.0.1:8037")
    binding = connection.authenticate(hub.env["MVHUB_BOARD_KEY"])
    entered, release, acquired = threading.Event(), threading.Event(), threading.Event()
    environment, errors, denied = {}, [], []
    def spawn(*args, **kwargs):
        environment.update(kwargs["env"])
        entered.set()
        assert release.wait(3)
    def launch():
        try:
            mvboard_install.launch(spawn=spawn, hub_url="http://127.0.0.1:8037")
        except BaseException as exc:
            errors.append(type(exc).__name__)
    def change_and_check():
        with active_account.transition_lock:
            active_account.bump_account_epoch()
            acquired.set()
            try:
                connection.check(binding)
            except HTTPException as exc:
                denied.append(exc.status_code)
    launcher = threading.Thread(target=launch, daemon=True)
    changer = threading.Thread(target=change_and_check, daemon=True)
    launcher.start()
    try:
        assert entered.wait(3)
        free = connection._lock.acquire(blocking=False)
        if free:
            connection._lock.release()
        assert not free
        changer.start()
        assert acquired.wait(1), "slow spawn held the account transition lock"
    finally:
        release.set()
        launcher.join(3)
        if changer.ident is not None:
            changer.join(3)
    assert not launcher.is_alive() and not changer.is_alive() and not errors
    assert denied == [401]
    assert_error(fetch(hub, key=environment["MVHUB_BOARD_KEY"]), 401)


@pytest.mark.parametrize("change", ["account", "url", "token", "db"])
def test_cancelled_monitor_rechecks_context_before_headers(hub, monkeypatch, change):
    cancelled = threading.Event()
    @asynccontextmanager
    async def guard(request):
        yield cancelled, lambda: None
    async def before_start(*args):
        if change == "account":
            active_account.bump_account_epoch()
        elif change in ("url", "token"):
            hub.state[change == "token"] += "changed"
        else:
            db.flush_pool()
        cancelled.set()
        await asyncio.Event().wait()
    monkeypatch.setattr(assets, "_generation_request", guard)
    monkeypatch.setattr(board_original.FileResponse, "__call__", before_start)
    response = fetch(hub)
    assert response.status_code in (401, 403)
    assert_error(response, response.status_code)
    assert not connection._keys


def test_fixed_error_debug_log_has_only_exception_type_status_and_kind(hub, monkeypatch, caplog):
    url = "https://cdn.invalid/private.png"
    secret = hub.env["MVHUB_BOARD_KEY"]
    message = f"{secret} {hub.root} private@example.invalid {url}"
    monkeypatch.setattr(media_cache, "cache_url", AsyncMock(side_effect=RuntimeError(message)))
    with caplog.at_level(logging.DEBUG, logger=board_original.__name__):
        assert_error(fetch(hub, {"kind": "url", "url": url}), 502)
    records = [record for record in caplog.records if record.name == board_original.__name__]
    assert len(records) == 1
    assert records[0].args == ("RuntimeError", 502, "url")
    assert records[0].exc_info is None and records[0].stack_info is None
    assert all(value not in records[0].getMessage() for value in (secret, str(hub.root), "private@example.invalid", url))


@pytest.mark.parametrize("status", [401, 403, 404, 409, 422, 502])
def test_error_statuses_have_one_korean_detail(hub, status):
    body, key = {"kind": "generation", "generation_id": "g"}, True
    if status == 401:
        key = False
    elif status == 403:
        hub.rows["g"]["creator_uid"] = "other"
    elif status == 404:
        body["generation_id"] = "missing"
    elif status == 409:
        (hub.media / "second.png").write_bytes(b"second")
        hub.rows["g"]["assets"].append({"file_path": "/media/second.png", "type": "image"})
    elif status == 422:
        body = {}
    else:
        body = {"kind": "url", "url": "https://cdn.invalid/missing.png"}
    assert_error(fetch(hub, body, key=key), status)


@pytest.mark.parametrize("change", ["account", "url", "token", "db"])
def test_preparation_context_change_revokes_key_before_headers(hub, monkeypatch, change):
    before_pointer = active_account._cache[1]
    before_epoch = active_account.account_epoch()
    before_db_epoch = db.pool_epoch()
    before_state = hub.state.copy()
    async def cache(url, **kwargs):
        if change == "account":
            active_account.set_active("other@example.invalid", "other")
        elif change in ("url", "token"):
            hub.state[change == "token"] += "changed"
        else:
            db.flush_pool()
        await asyncio.sleep(0.03)
        return "/media/원본.png"
    monkeypatch.setattr(media_cache, "cache_url", cache)
    response = fetch(hub, {"kind": "url", "url": "https://cdn.invalid/source.png"})
    assert response.status_code in (401, 403)
    assert_error(response, response.status_code)
    assert not connection._keys
    # 문맥 값을 시험 안에서 되돌려도 관측한 옛 열쇠는 되살아나지 않아야 한다.
    active_account._cache[1] = before_pointer
    active_account._epoch[0] = before_epoch
    monkeypatch.setattr(db, "_pool_epoch", before_db_epoch)
    hub.state[:] = before_state
    assert_error(fetch(hub), 401)


@pytest.mark.parametrize("failure", ["missing_project", "preparation_io", "authenticate_db", "before_headers"])
def test_original_failure_mapping(hub, monkeypatch, failure):
    if failure == "missing_project":
        monkeypatch.setattr(assets, "_safe_project_dir", lambda *args: None)
        response = fetch(hub, {"kind": "asset", "project": "missing", "path": "image.png"})
        expected = 404
    elif failure == "preparation_io":
        monkeypatch.setattr(repo, "get_generations_batch", Mock(side_effect=OSError("fixture read failure")))
        response, expected = fetch(hub), 502
    elif failure == "authenticate_db":
        monkeypatch.setattr(db, "require_share_operation_epoch", Mock(side_effect=db.DatabaseEpochChanged()))
        response, expected = fetch(hub), 401
        assert not connection._keys
    else:
        cancelled = threading.Event()
        @asynccontextmanager
        async def guard(request):
            yield cancelled, lambda: None
        async def before_start(*args):
            cancelled.set()
            await asyncio.Event().wait()
        monkeypatch.setattr(assets, "_generation_request", guard)
        monkeypatch.setattr(board_original.FileResponse, "__call__", before_start)
        response, expected = fetch(hub), 502
    assert_error(response, expected)


def test_failed_launch_preserves_old_key_and_never_registers_candidate(hub, board):
    installed(board)
    hub.env = connection.issue("http://127.0.0.1:8037")
    failed = Mock(side_effect=OSError("fixture spawn denied"))
    with pytest.raises(OSError):
        mvboard_install.launch(spawn=failed, hub_url="http://127.0.0.1:8037")
    assert fetch(hub).status_code == 200
    assert_error(fetch(hub, key=failed.call_args.kwargs["env"]["MVHUB_BOARD_KEY"]), 401)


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
    assert not {"accept-ranges", "etag", "last-modified"} & set(response.headers)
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
    assert fetch(hub, {"kind": "asset", "project": "imports", "path": "asset.wav"}).status_code == 404
    monkeypatch.setattr(assets, "_safe_project_dir", Mock(side_effect=HTTPException(403, "denied")))
    assert_error(fetch(hub, {"kind": "asset", "project": "imports", "path": "asset.wav"}), 403)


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
    assert env["MVHUB_BOARD_HUB_ID"] == auth.hub_id() == main.health()["mcp_bridge"]["hub_id"]
    assert env["MVHUB_BOARD_ACCOUNT"] == ""
    assert fetch(hub).status_code == 401
    hub.env = env
    assert fetch(hub).status_code == 200
    assert list(connection._keys) == [hashlib.sha256(env["MVHUB_BOARD_KEY"].encode()).digest()]
    async def status():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app, client=("127.0.0.1", 100)),
                                     base_url="http://127.0.0.1:8037") as http:
            return await http.get("/api/mvboard/status?scope=local")
    result = asyncio.run(status()).json()
    assert result["hub_id"] == env["MVHUB_BOARD_HUB_ID"] and result["account_id"] == ""
    secret = env["MVHUB_BOARD_KEY"].encode()
    assert secret.decode() not in caplog.text + repr(result) + repr(connection._keys)
    assert not any(secret in file.read_bytes() for file in hub.root.rglob("*") if file.is_file())


@pytest.mark.parametrize("change,middleware", [("account", False), ("connection", False), ("disconnect", False),
                                               ("account", True), ("relaunch", True)])
def test_context_lives_until_last_byte_and_aborts_blocked_send(hub, board, change, middleware):
    hub.env = connection.issue("http://127.0.0.1:8037")
    (hub.media / "원본.png").write_bytes(b"x" * 200000)
    if change == "relaunch":
        installed(board)
    async def run():
        body = json.dumps({"kind": "generation", "generation_id": "g"}).encode()
        received = False
        disconnected = asyncio.Event()
        messages = []
        new_env = None
        changed = False
        async def receive():
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": body, "more_body": False}
            await disconnected.wait()
            return {"type": "http.disconnect"}
        async def send(message):
            nonlocal changed, new_env
            messages.append(message)
            if message["type"] == "http.response.body" and message.get("body") and not changed:
                changed = True
                if change == "account":
                    active_account.bump_account_epoch()
                elif change == "connection":
                    hub.state[1] = "new-token"
                elif change == "relaunch":
                    spawn = Mock()
                    await asyncio.to_thread(mvboard_install.launch, spawn=spawn, hub_url="http://127.0.0.1:8037")
                    new_env = spawn.call_args.kwargs["env"]
                else:
                    disconnected.set()
                if middleware:
                    await asyncio.sleep(0.08)
                else:
                    await asyncio.Event().wait()
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
            "method": "POST", "path": connection.ORIGINAL_PATH, "raw_path": connection.ORIGINAL_PATH.encode(),
            "scheme": "http", "query_string": b"", "client": ("127.0.0.1", 100), "server": ("127.0.0.1", 8037),
            "headers": [(b"host", b"127.0.0.1:8037"), (b"x-mvboard-key", hub.env["MVHUB_BOARD_KEY"].encode())],
            "extensions": {"http.response.pathsend": {}}}
        app = hub.app if middleware else FastAPI()
        if not middleware:
            app.include_router(board_original.router)
        if change == "relaunch":
            await asyncio.wait_for(app(scope, receive, send), 3)
        else:
            with pytest.raises(RuntimeError):
                await asyncio.wait_for(app(scope, receive, send), 3)
        start = next(item for item in messages if item["type"] == "http.response.start")
        assert start["status"] == 200
        length = int(dict(start["headers"])[b"content-length"])
        size = sum(len(item.get("body", b"")) for item in messages)
        if change == "relaunch":
            assert size == length == 200000
            assert b"".join(item.get("body", b"") for item in messages) == b"x" * 200000
            assert any(item["type"] == "http.response.body" and not item.get("more_body", False) for item in messages)
        else:
            assert size < length == 200000
            if not middleware:
                assert not any(item["type"] == "http.response.body" and not item.get("more_body", False) for item in messages)
        return new_env
    new_env = asyncio.run(run())
    if change == "relaunch":
        assert_error(fetch(hub), 401)
        hub.env = new_env
        assert fetch(hub).status_code == 200


@pytest.mark.parametrize("path", ["/media/missing.png", "/media/원본.png"])
def test_multiple_media_require_pick_before_resolution(hub, path):
    hub.rows["g"]["assets"].append({"file_path": path, "type": "image"})
    assert fetch(hub).status_code == 409
    hub.cache.assert_not_awaited()
    hub.rows["g"]["creator_uid"] = "other"
    assert fetch(hub).status_code == 403
