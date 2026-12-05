"""Isolated result export: fake drag worker and authenticated remote responses only."""
import asyncio
from pathlib import Path
import threading
import time
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from starlette.requests import Request

from app import active_account, config, db, repo
from app.routers import assets, _proxy
from app.services import asset_sync, media_cache, shared_connection, windows_drag
from app.mutation_notify import _ASSET_NO_CHANGE_PATHS


def request(client="127.0.0.1", expected="local", origin="http://127.0.0.1:5300", disconnected=None):
    async def receive():
        return {"type": "http.disconnect"} if disconnected and disconnected.is_set() else {
            "type": "http.request", "body": b"", "more_body": False}
    return Request({"type": "http", "method": "POST", "path": "/api/assets/native-drag-generations",
                    "client": (client, 1234), "headers": [(b"host", b"127.0.0.1:8030"),
                    (b"origin", origin.encode()), (b"x-mvhub-expect-account", expected.encode())]}, receive)


def body(ids=("g",), prepare=False, started=None):
    return assets.NativeGenerationDragIn(generation_ids=list(ids), prepare=prepare,
        started_at_ms=int(time.time() * 1000) if started is None else started)


@pytest.fixture
def env(tmp_path, monkeypatch):
    media = tmp_path / "media"
    media.mkdir()
    monkeypatch.setattr(config, "MEDIA_DIR", media)
    monkeypatch.setattr(assets, "AUTH_ENABLED", False)
    monkeypatch.setattr(assets, "_native_drag_lock", threading.Lock())
    monkeypatch.setattr(active_account, "capture_account_pin", lambda: ("", "mine"))
    monkeypatch.setattr(repo, "get_my_uid", lambda: "mine")
    monkeypatch.setattr(shared_connection, "base_url", lambda: "http://shared.invalid")
    monkeypatch.setattr(shared_connection, "token", lambda: "fixture")
    monkeypatch.setattr(shared_connection, "is_shared_team_server", lambda: False)
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(windows_drag, "available", lambda: True)
    monkeypatch.setattr(windows_drag, "capture_source", lambda: (1, 2, 3))
    rows = {}
    monkeypatch.setattr(repo, "get_generation", lambda gid: rows.get(gid))
    remote = Mock(side_effect=HTTPException(404, "private"))
    monkeypatch.setattr(_proxy, "proxy_json", remote)
    async def no_download(*args, **kwargs):
        return None
    monkeypatch.setattr(media_cache, "cache_url", no_download)
    drag = Mock(return_value=True)
    monkeypatch.setattr(windows_drag, "drag_files", drag)
    return media, rows, remote, drag


def generation(env, gid="g", paths=("one.png",), owner="mine"):
    media, rows, _, _ = env
    for path in paths:
        (media / path).write_bytes(b"original")
    rows[gid] = {"id": gid, "creator_uid": owner, "shared": owner != "mine", "assets": [
        {"file_path": "/media/" + path, "type": "image"} for path in paths]}
    return rows[gid]


def run(value=None, req=None):
    return asyncio.run(assets.native_drag_generations(value or body(), req or request()))


def test_prepare_and_export_originals_with_two_result_formats(env):
    media, _, remote, drag = env
    generation(env, paths=("one.png", "two.jpg"))
    assert run(body(prepare=True))["files"] == 2
    drag.assert_not_called()
    assert run() == {"dropped": True}
    paths, formats = drag.call_args.args[:2]
    assert paths == [str((media / name).resolve()) for name in ("one.png", "two.jpg")]
    assert formats == [("application/x-ch-genlist", "g"), ("application/x-ch-gen", "g")]
    remote.assert_not_called()
    assert "/api/assets/native-drag-generations" in _ASSET_NO_CHANGE_PATHS


@pytest.mark.parametrize('prepare', [False, True])
def test_cache_only_does_not_download_lock_capture_or_expire(env, monkeypatch, prepare):
    from unittest.mock import AsyncMock
    media, rows, remote, drag = env
    generation(env)
    rows['external'] = {'id': 'external', 'creator_uid': 'mine', 'assets': [
        {'type': 'video', 'file_path': 'https://example.invalid/video.mp4'}]}
    rows['sync'] = {'id': 'sync', 'creator_uid': 'mine', 'assets': [
        {'type': 'image', 'file_path': 'asset-sync:' + 'a' * 32}]}
    download = AsyncMock(); monkeypatch.setattr(media_cache, 'cache_url', download)
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url: None)
    cached = Mock(return_value=(None, None)); monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    capture = Mock(); monkeypatch.setattr(windows_drag, 'capture_source', capture)
    assets._native_drag_lock.acquire()
    try:
        result = run(assets.NativeGenerationDragIn(generation_ids=['g', 'external', 'sync', 'private'],
            grabbed_id='g', cache_only=True, prepare=prepare, started_at_ms=0))
        assert assets._native_drag_lock.locked()
    finally:
        assets._native_drag_lock.release()
    assert result['ready'] and result['files'] == 1
    assert result['generation_ids'] == ['g', 'external', 'sync']
    assert [item['generation_id'] for item in result['items']] == ['g', 'external', 'sync']
    download.assert_not_called(); capture.assert_not_called(); drag.assert_not_called()
    assert cached.call_args.kwargs['prepare'] is False


@pytest.mark.parametrize('grabbed,representative', [('second','second'), ('private','empty')])
def test_library_ids_keep_authorized_selection_without_files_or_with_duplicate_files(env, grabbed, representative):
    generation(env, gid='first'); generation(env, gid='second')
    generation(env, gid='empty', paths=())
    generation(env, gid='deleted')['deleted'] = True
    value = assets.NativeGenerationDragIn(generation_ids=['empty','first','second','private','deleted'],
        grabbed_id=grabbed, started_at_ms=int(time.time()*1000))
    assert run(value) == {'dropped': True}
    paths, formats = env[3].call_args.args[:2]
    assert len(paths) == 1
    assert formats == [('application/x-ch-genlist','empty,first,second'), ('application/x-ch-gen',representative)]


@pytest.mark.parametrize("args,status", [({"client": "192.0.2.3"}, 403),
    ({"origin": "https://evil.invalid"}, 403), ({"expected": ""}, 409),
    ({"expected": "acct:other@invalid"}, 409)])
def test_browser_and_account_guards(env, args, status):
    with pytest.raises(HTTPException) as error:
        run(req=request(**args))
    assert error.value.status_code == status
    env[3].assert_not_called()


def test_shared_server_refused_even_from_loopback(env, monkeypatch):
    monkeypatch.setattr(shared_connection, "is_shared_team_server", lambda: True)
    with pytest.raises(HTTPException) as error:
        run()
    assert error.value.status_code == 403


def test_schema_refuses_paths_and_more_than_100_ids():
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(generation_ids=["g"], started_at_ms=0, paths=["private"])
    with pytest.raises(ValidationError):
        body([str(i) for i in range(101)])
    with pytest.raises(ValidationError):
        body([])


def test_shared_permission_is_rechecked_with_auth_disabled(env):
    media, _, remote, drag = env
    gen = generation(env, owner="someone-else")
    gen["assets"][0]["source_url"] = "https://cdn.invalid/one.png"
    remote.return_value = gen
    remote.side_effect = None
    # A remote /media path must never accidentally match a local file of that name.
    assert run(body(prepare=True))["ready"] is False
    remote.assert_called_once_with("GET", "/api/generations/g")
    remote.side_effect = HTTPException(403, "permission revoked")
    assert run()["reason"] == "unavailable"
    assert remote.call_count == 2
    drag.assert_not_called()


def test_server_only_generation_and_external_source_cache(env, monkeypatch):
    media, _, remote, drag = env
    (media / "cache.png").write_bytes(b"cached")
    remote.side_effect = None
    remote.return_value = {"id": "remote", "creator_uid": "other", "shared": True,
        "assets": [{"type": "image", "file_path": "/media/server.png", "source_url": "https://cdn.invalid/image"}]}
    downloads = []
    async def cache(url, **kwargs):
        downloads.append(url)
        return "/media/cache.png"
    monkeypatch.setattr(media_cache, "cache_url", cache)
    monkeypatch.setattr(media_cache, "cached_rel_for", lambda url: "/media/cache.png")
    assert run(body(["remote"], prepare=True))["ready"]
    assert run(body(["remote"]))["dropped"]
    assert downloads == ["https://cdn.invalid/image"]
    assert drag.call_args.args[1][0][1] == "remote"
    assert remote.call_count == 2


@pytest.mark.parametrize("path", ["/media/../secret.png", "C:/private.png", "/media/zero.png", "/media/x.part", "/media/x.txt"])
def test_unusable_outputs_are_excluded(env, path):
    media, rows, _, drag = env
    (media.parent / "secret.png").write_bytes(b"secret")
    (media / "zero.png").touch()
    rows["g"] = {"id": "g", "creator_uid": "mine", "assets": [{"type": "image", "file_path": path}]}
    assert run()["reason"] == "unavailable"
    drag.assert_not_called()


def test_deduplicates_paths_and_only_exports_ids_with_files(env):
    generation(env, paths=("one.png", "one.png"))
    generation(env, gid="empty", paths=())
    assert run(body(["empty", "g", "g"]))["dropped"]
    assert len(env[3].call_args.args[0]) == 1
    assert env[3].call_args.args[1][0][1] == "g"


def test_total_output_limit_refuses_whole_drag(env):
    generation(env, paths=tuple(f"{i}.png" for i in range(101)))
    with pytest.raises(HTTPException) as error:
        run(body(prepare=True))
    assert error.value.status_code == 422
    env[3].assert_not_called()


def test_asset_sync_uses_verified_cache_for_both_stages(env, monkeypatch):
    media, rows, _, drag = env
    cache = media.parent / "verified.png"
    cache.write_bytes(b"verified")
    rows["g"] = {"id": "g", "creator_uid": "mine", "assets": [{"type": "image", "file_path": "asset-sync:" + "a" * 32}]}
    calls = []
    def cached(location, req, *, proxy, owner_for, prepare, check_operation):
        assert proxy is _proxy
        check_operation()
        calls.append((location, prepare))
        return cache, "original.png"
    monkeypatch.setattr(asset_sync, "remote_cached_file", cached)
    assert run(body(prepare=True))["ready"]
    assert run()["dropped"]
    assert calls == [("a" * 32, True), ("a" * 32, False)]
    assert Path(drag.call_args.args[0][0]) == cache


def test_prepare_does_not_take_drag_lock_but_execute_shares_it(env):
    generation(env)
    assets._native_drag_lock.acquire()
    try:
        assert run(body(prepare=True))["ready"]
        with pytest.raises(HTTPException) as error:
            run()
        assert error.value.status_code == 409
    finally:
        assets._native_drag_lock.release()
    assert run(body(started=0)) == {"dropped": False, "reason": "expired"}
    env[3].assert_not_called()


@pytest.mark.parametrize("change", ["account", "server", "database"])
def test_context_switch_during_preparation_stops_export(env, monkeypatch, change):
    gen = generation(env)
    def changed(gid):
        if change == "account":
            active_account.bump_account_epoch()
        elif change == "server":
            monkeypatch.setattr(shared_connection, "base_url", lambda: "http://changed.invalid")
        else:
            monkeypatch.setattr(db, "require_share_operation_epoch", lambda **kw: (_ for _ in ()).throw(db.DatabaseEpochChanged()))
        return gen
    monkeypatch.setattr(repo, "get_generation", changed)
    with pytest.raises(HTTPException) as error:
        run(body(prepare=True))
    assert error.value.status_code == 409
    env[3].assert_not_called()


@pytest.mark.parametrize("ending", ["cancel", "disconnect", "account"])
def test_worker_finishes_before_lock_released(env, ending):
    generation(env)
    entered, finish, seen, disconnected = [threading.Event() for _ in range(4)]
    def worker(paths, payload, started, cancelled, source):
        entered.set()
        if cancelled.wait(3): seen.set()
        assert finish.wait(3)
        return False
    env[3].side_effect = worker
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(), request(disconnected=disconnected)))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            if ending == "cancel": task.cancel()
            elif ending == "disconnect": disconnected.set()
            else: active_account.bump_account_epoch()
            assert await asyncio.to_thread(seen.wait, 3)
            assert assets._native_drag_lock.locked()
        finally:
            finish.set()
            with pytest.raises(asyncio.CancelledError if ending == "cancel" else HTTPException):
                await task
        assert not assets._native_drag_lock.locked()
    asyncio.run(check())


def test_drag_worker_timeout_returns_expired_and_releases_lock(env):
    generation(env)
    env[3].side_effect = TimeoutError("Drag gesture expired")
    try:
        assert run() == {"dropped": False, "reason": "expired"}
    finally:
        assert not assets._native_drag_lock.locked()
    env[3].assert_called_once()


def test_errors_do_not_expose_paths(env):
    generation(env)
    env[3].side_effect = OSError("C:/private/secret.png")
    with pytest.raises(HTTPException) as error:
        run()
    assert error.value.status_code == 503 and "private" not in error.value.detail
    assert not assets._native_drag_lock.locked()
