"""Isolated result export: fake drag worker and authenticated remote responses only."""
import asyncio
import json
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
from app.services import asset_sync, media_cache, shared_connection, windows_drag, mvboard_connection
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
    monkeypatch.setattr(windows_drag, "ready", lambda: True)
    monkeypatch.setattr(mvboard_connection, "identity", lambda account=None: {"hub_id": "fixturehub", "account_id": ""})
    monkeypatch.setattr(windows_drag, "capture_source", lambda: (1, 2, 3))
    rows = {}
    monkeypatch.setattr(repo, "get_generations_batch", lambda ids: {gid: rows[gid] for gid in ids if gid in rows})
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
    assert formats[:2] == [("application/x-ch-genlist", "g"), ("application/x-ch-gen", "g")]
    assert [kind for kind, _ in formats] == ['application/x-ch-genlist', 'application/x-ch-gen',
        'application/x-mvhub-items', 'application/x-mvhub-drag-origin']
    assert dict(formats)['application/x-mvhub-drag-origin'] == 'fixturehub'
    assert len(dict(formats)) == len(formats)
    assert json.loads(dict(formats)['application/x-mvhub-items'])['items'] == [
        {'kind': 'generation', 'generation_id': 'g', 'file_path': '/media/' + name, 'type': 'image', 'name': name}
        for name in ('one.png', 'two.jpg')]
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
    assert formats[:2] == [('application/x-ch-genlist','empty,first,second'), ('application/x-ch-gen',representative)]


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
    remote.return_value = {"items": {"g": gen}}
    remote.side_effect = None
    # A remote /media path must never accidentally match a local file of that name.
    assert run(body(prepare=True))["ready"] is False
    remote.assert_called_once_with("POST", "/api/generations/batch", body={"gen_ids": ["g"], "authority": "team"})
    remote.side_effect = HTTPException(403, "permission revoked")
    assert run()["reason"] == "unavailable"
    assert remote.call_count == 2
    drag.assert_not_called()


def test_server_only_generation_and_external_source_cache(env, monkeypatch):
    media, _, remote, drag = env
    (media / "cache.png").write_bytes(b"cached")
    remote.side_effect = None
    remote.return_value = {"items": {"remote": {"id": "remote", "creator_uid": "other", "shared": True,
        "assets": [{"type": "image", "file_path": "/media/server.png", "source_url": "https://cdn.invalid/image"}]}}}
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


@pytest.mark.parametrize("path", ["/media/../secret.png", "C:/private.png", "/media/x.part", "/media/x.txt"])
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


def test_prepare_over_limit_stops_new_downloads_and_drains_started_workers(env, monkeypatch):
    gen = generation(env, paths=tuple(f'{i}.png' for i in range(150)))
    gen['assets'] = [{'type': 'image', 'file_path': f'asset-sync:{i:032x}'} for i in range(150)]
    release, reached = threading.Event(), threading.Event()
    started, finished = [], []
    def cached(location, *args, **kwargs):
        index = int(location, 16)
        assert kwargs['prepare'] is True
        started.append(index)
        try:
            if index < 7:
                assert release.wait(5)
            if index == 107:
                reached.set()  # Seven held workers plus 101 completed unique paths.
            return env[0] / f'{index}.png', None
        finally:
            finished.append(index)
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(prepare=True), request()))
        try:
            assert await asyncio.to_thread(reached.wait, 3)
            assert not task.done()  # Cancellation must still drain the seven held threads.
        finally:
            release.set()
            with pytest.raises(HTTPException) as caught:
                await task
        assert caught.value.status_code == 422
        assert caught.value.detail == '한 번에 100개까지 끌어낼 수 있습니다'
        assert 101 <= len(started) <= 108
        assert sorted(started) == sorted(finished)
        assert not [job for job in asyncio.all_tasks() if job is not asyncio.current_task() and not job.done()]
    asyncio.run(check())
    env[3].assert_not_called()


def test_completed_path_limit_ignores_missing_and_casefold_duplicates(env, monkeypatch):
    gen = generation(env, paths=('one.png',))
    gen['assets'] = [{'type': 'image', 'file_path': f'asset-sync:{i:032x}'} for i in range(150)]
    monkeypatch.setattr(asset_sync, 'remote_cached_file', lambda location, *a, **kw:
        (None if int(location, 16) % 3 == 0 else env[0] / 'one.png', None))
    keys = iter(['C:/fixture/One.png', 'c:/FIXTURE/one.PNG'] * 50)
    monkeypatch.setattr(assets, 'path_comparison_key', lambda path: next(keys))
    result = run(body(prepare=True))
    assert result['files'] == 1 and result['generation_ids'] == ['g']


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
    assert marker(env)['items'][0]['name'] == 'original.png'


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
        return {"g": gen}
    monkeypatch.setattr(repo, "get_generations_batch", changed)
    with pytest.raises(HTTPException) as error:
        run(body(prepare=True))
    assert error.value.status_code == 409
    env[3].assert_not_called()


@pytest.mark.parametrize("ending", ["cancel", "disconnect", "account"])
def test_worker_finishes_before_lock_released(env, ending):
    generation(env)
    entered, finish, seen, disconnected = [threading.Event() for _ in range(4)]
    def worker(paths, payload, started, cancelled, source, *, before_drop=None):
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


@pytest.mark.parametrize('prepare', [False, True])
def test_shared_batch_lookup_is_bounded_and_ordered(env, monkeypatch, prepare):
    media, _, remote, drag = env
    ids = [f'g{i}' for i in range(50)]
    remote.side_effect = None
    remote.return_value = {'items': {gid: {'id': gid, 'shared': True, 'assets': [
        {'type': 'image', 'file_path': f'asset-sync:{i:032x}'}]} for i, gid in enumerate(ids)}}
    local = Mock(return_value={})
    monkeypatch.setattr(repo, 'get_generations_batch', local)
    calls, active, maximum = [], 0, 0
    lock = threading.Lock()
    for i in range(50):
        (media / f'{i}.png').write_bytes(b'cached')
    def cached(location, *args, **kwargs):
        nonlocal active, maximum
        with lock:
            calls.append(location); active += 1; maximum = max(maximum, active)
        try:
            time.sleep(.02)  # Synthetic location latency specified by the contract.
            return media / f'{int(location, 16)}.png', None
        finally:
            with lock: active -= 1
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    started = time.monotonic()
    result = run(body(ids, prepare=prepare))
    assert time.monotonic() - started < 1
    local.assert_called_once_with(ids)
    remote.assert_called_once_with('POST', '/api/generations/batch', body={'gen_ids': ids, 'authority': 'team'})
    assert len(calls) == 50 and 1 < maximum <= 8 and active == 0
    if prepare:
        assert result['generation_ids'] == ids and result['files'] == 50
    else:
        assert drag.call_args.args[0] == [str(media / f'{i}.png') for i in range(50)]
        assert drag.call_args.args[1][0][1] == ','.join(ids)


def test_duplicate_locations_are_resolved_once_per_request(env, monkeypatch):
    gen = generation(env)
    gen['assets'] = [{'type': 'image', 'file_path': 'asset-sync:' + 'a' * 32,
                      'source_url': f'https://cdn.invalid/{i}.png'} for i in range(3)]
    cached = Mock(return_value=(env[0] / 'one.png', None))
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    assert run(body(prepare=True))['files'] == 1
    assert run()['dropped']
    assert cached.call_count == 2  # Prepare never lends its authorization to the later drag.


@pytest.mark.parametrize('patch', [{'id': 'other'}, {'shared': False}, {'deleted': True}, {'deleted_at': 'now'}])
def test_shared_batch_rejects_mismatched_or_revoked_rows(env, patch):
    row = generation(env, owner='other')
    env[2].side_effect = None
    env[2].return_value = {'items': {'g': {**row, **patch}}}
    assert run(body(prepare=True))['generation_ids'] == []


def test_context_watch_limits_setting_reads(env, monkeypatch):
    reads = []
    monkeypatch.setattr(shared_connection, 'base_url', lambda: reads.append('url') or 'http://shared.invalid')
    monkeypatch.setattr(shared_connection, 'token', lambda: reads.append('token') or 'fixture')
    async def check():
        async with assets._generation_request(request()):
            reads.clear()  # Capture/boundary checks are outside the watcher budget.
            await asyncio.sleep(1.01)
            assert len(reads) <= 8
    asyncio.run(check())


def test_slow_connection_read_does_not_delay_account_cancel(env, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    async def check():
        async with assets._generation_request(request()) as (cancelled, _):
            def slow():
                entered.set()
                assert release.wait(3)
                return 'http://shared.invalid'
            monkeypatch.setattr(shared_connection, 'base_url', slow)
            try:
                assert await asyncio.to_thread(entered.wait, 1)
                active_account.bump_account_epoch()
                assert await asyncio.to_thread(cancelled.wait, .3)
            finally:
                release.set()
    asyncio.run(check())


@pytest.mark.parametrize('setting', ['base_url', 'token'])
def test_connection_change_before_drop_returns_409(env, monkeypatch, setting):
    generation(env)
    acknowledgements = []
    def worker(*args, before_drop):
        monkeypatch.setattr(shared_connection, setting, lambda: 'changed')
        before_drop()
        acknowledgements.append(True)
    env[3].side_effect = worker
    with pytest.raises(HTTPException) as caught:
        run()
    assert caught.value.status_code == 409 and not acknowledgements
    assert not assets._native_drag_lock.locked()


def test_failed_parallel_resolution_drains_started_workers(env, monkeypatch):
    gen = generation(env)
    gen['assets'] = [{'type': 'image', 'file_path': 'asset-sync:' + value * 32} for value in ('a', 'b')]
    entered, failed, release, finished = [threading.Event() for _ in range(4)]
    def cached(location, *args, **kwargs):
        if location.startswith('a'):
            entered.set()
            assert release.wait(3)
            finished.set()
            return None, None
        assert entered.wait(1)
        active_account.bump_account_epoch()
        failed.set()
        kwargs['check_operation']()
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(prepare=True), request()))
        try:
            assert await asyncio.to_thread(failed.wait, 1)
            assert not task.done()
        finally:
            release.set()
            with pytest.raises(HTTPException): await task
        assert finished.is_set()
    asyncio.run(check())


# --- 고른 파일·레퍼런스 어셋/주소 (MVBoard_Hub끌어오기_늘되게_2026-12-11) ---

def test_inputs_need_one_and_only_http_urls():
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(started_at_ms=0)
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(urls=['file:///C:/secret.png'], started_at_ms=0)
    with pytest.raises(ValidationError):  # 누른 채 기다리기는 D안으로 빠졌다(12-12)
        assets.NativeGenerationDragIn(generation_ids=['g'], started_at_ms=0, wait_while_held=True)


def test_generation_assets_send_only_the_picked_file(env):
    media, rows, _, drag = env
    gen = generation(env, paths=('one.png', 'two.png'))
    gen['assets'][1]['source_url'] = 'https://cdn.invalid/two.png'
    pick = lambda path: assets.NativeDragPickIn(generation_id='g', file_path=path)
    assert run(assets.NativeGenerationDragIn(generation_assets=[pick('/media/two.png')],
                                             started_at_ms=int(time.time() * 1000))) == {'dropped': True}
    assert drag.call_args.args[0] == [str((media / 'two.png').resolve())]
    assert drag.call_args.args[1][:2] == [('application/x-ch-genlist', 'g'), ('application/x-ch-gen', 'g')]
    # 레퍼런스는 원본 주소로 담겨 있을 수 있다
    plan = run(assets.NativeGenerationDragIn(generation_assets=[pick('https://cdn.invalid/two.png')], prepare=True, started_at_ms=0))
    assert plan['files'] == 1
    # 그 결과에 없는 파일·권한 없는 결과는 싣지 않는다
    assert run(assets.NativeGenerationDragIn(generation_assets=[pick('/media/other.png')], prepare=True, started_at_ms=0))['files'] == 0
    generation(env, gid='theirs', paths=('three.png',), owner='other')
    other = assets.NativeDragPickIn(generation_id='theirs', file_path='/media/three.png')
    assert run(assets.NativeGenerationDragIn(generation_assets=[other], prepare=True, started_at_ms=0))['files'] == 0


@pytest.fixture
def project(tmp_path, monkeypatch):
    folder = tmp_path / 'project'
    folder.mkdir()
    (folder / 'ref.png').write_bytes(b'reference')
    (folder / 'note.txt').write_bytes(b'text')
    monkeypatch.setattr(assets, '_safe_project_dir', lambda name, req: folder if name == 'P' else None)
    return folder


def asset(path, project='P'):
    return assets.NativeDragAssetIn(project=project, path=path)


def test_reference_assets_carry_asset_marker_and_refuse_outside_or_non_media(env, project):
    drag = env[3]
    value = assets.NativeGenerationDragIn(assets=[asset('ref.png'), asset('../escape.png'), asset('note.txt'),
                                                  asset('ref.png', 'Other'), asset('ref.png')],
                                          started_at_ms=int(time.time() * 1000))
    assert run(value) == {'dropped': True}
    paths, payload = drag.call_args.args[:2]
    assert paths == [str((project / 'ref.png').resolve())]
    (mime, text), marker, origin = payload
    assert mime == 'application/x-ch-asset'
    assert json.loads(text) == [{'project': 'P', 'path': 'ref.png', 'name': 'ref.png', 'type': 'image'}]


def test_mixed_reference_kinds_carry_files_and_d_marker(env, project, monkeypatch):
    media, rows, _, drag = env
    generation(env)
    (media / 'web.png').write_bytes(b'web')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url: '/media/web.png')
    for extra in ({'generation_ids': ['g']}, {'urls': ['https://cdn.invalid/web.png']}):
        drag.reset_mock()
        value = assets.NativeGenerationDragIn(assets=[asset('ref.png')], started_at_ms=int(time.time() * 1000), **extra)
        assert run(value) == {'dropped': True}
        assert len(drag.call_args.args[0]) == 2
        assert [pair[0] for pair in drag.call_args.args[1]] == ['application/x-mvhub-items', 'application/x-mvhub-drag-origin']
    drag.reset_mock()
    assert run(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/web.png'], started_at_ms=int(time.time() * 1000))) == {'dropped': True}
    assert drag.call_args.args[0] == [str((media / 'web.png').resolve())]
    assert [pair[0] for pair in drag.call_args.args[1]] == ['application/x-mvhub-items', 'application/x-mvhub-drag-origin']


def test_all_kinds_together_stop_at_one_hundred_files(env, project):
    for i in range(100):
        (project / f'{i}.png').write_bytes(b'x')
    generation(env)  # 결과 1개 + 어셋 100개 = 101개
    with pytest.raises(HTTPException) as error:
        run(assets.NativeGenerationDragIn(assets=[asset(f'{i}.png') for i in range(100)],
                                          generation_ids=['g'], started_at_ms=int(time.time() * 1000)))
    assert error.value.status_code == 422
    env[3].assert_not_called()


def marker(env):
    return json.loads(dict(env[3].call_args.args[1])['application/x-mvhub-items'])


def test_not_ready_fails_before_reading_generations_or_downloading(env, monkeypatch):
    monkeypatch.setattr(windows_drag, 'ready', lambda: False)
    lookup = Mock(side_effect=AssertionError('late preparation'))
    monkeypatch.setattr(repo, 'get_generations_batch', lookup)
    assert run()['reason'] == 'not_ready'
    lookup.assert_not_called()
    env[2].assert_not_called()
    env[3].assert_not_called()


def test_marker_only_generation_never_downloads_and_keeps_selected_file(env, monkeypatch):
    from unittest.mock import AsyncMock
    media, rows, _, drag = env
    rows['g'] = {'id': 'g', 'creator_uid': 'mine', 'assets': [
        {'type': 'video', 'file_path': '/media/missing.mp4'},
        {'type': 'image', 'file_path': '/media/other.png'}]}
    download = AsyncMock(side_effect=AssertionError('download on drag'))
    monkeypatch.setattr(media_cache, 'cache_url', download)
    result = run(assets.NativeGenerationDragIn(generation_assets=[
        assets.NativeDragPickIn(generation_id='g', file_path='/media/missing.mp4')],
        started_at_ms=int(time.time() * 1000)))
    assert result['dropped'] and result['missing'] == 1
    assert '폴더로는' in result['message']
    assert drag.call_args.args[0] == []
    assert marker(env)['items'] == [{'kind': 'generation', 'generation_id': 'g',
        'file_path': '/media/missing.mp4', 'type': 'video', 'name': 'missing.mp4'}]
    download.assert_not_called()


def test_mixed_marker_and_files_follow_original_selection_order(env, project, monkeypatch):
    generation(env, paths=('one.png', 'two.png'))
    (env[0] / 'web.png').write_bytes(b'web')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url: '/media/web.png')
    order = [{'kind': 'url', 'url': 'https://cdn.invalid/web.png'},
             {'kind': 'asset', 'project': 'P', 'path': 'ref.png'},
             {'kind': 'generation', 'generation_id': 'g', 'file_path': '/media/two.png'}]
    value = assets.NativeGenerationDragIn(assets=[asset('ref.png')], urls=['https://cdn.invalid/web.png'],
        generation_assets=[assets.NativeDragPickIn(generation_id='g', file_path='/media/two.png')],
        ordered_items=order, started_at_ms=int(time.time() * 1000))
    assert run(value) == {'dropped': True}
    assert [it['kind'] for it in marker(env)['items']] == ['url', 'asset', 'generation']
    assert [Path(path).name for path in env[3].call_args.args[0]] == ['web.png', 'ref.png', 'two.png']
    assert [pair[0] for pair in env[3].call_args.args[1]] == ['application/x-mvhub-items', 'application/x-mvhub-drag-origin']
    assert all('_file' not in item for item in marker(env)['items'])


def test_source_url_pick_is_preserved_in_generation_marker(env):
    gen = generation(env, paths=('one.png',))
    gen['assets'][0]['source_url'] = 'https://cdn.invalid/picked.png'
    run(assets.NativeGenerationDragIn(generation_assets=[assets.NativeDragPickIn(
        generation_id='g', file_path='https://cdn.invalid/picked.png')], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['file_path'] == 'https://cdn.invalid/picked.png'


def test_duplicate_cached_file_is_not_reported_missing(env):
    generation(env, gid='g')
    generation(env, gid='second')
    assert run(body(['g', 'second'])) == {'dropped': True}
    assert len(env[3].call_args.args[0]) == 1 and len(marker(env)['items']) == 2


def test_no_hub_identity_omits_d_but_keeps_existing_formats_and_notice(env, monkeypatch):
    generation(env)
    monkeypatch.setattr(mvboard_connection, 'identity', lambda account=None: {'hub_id': '', 'account_id': ''})
    result = run()
    assert result['dropped'] and '식별자' in result['message']
    assert [pair[0] for pair in env[3].call_args.args[1]] == ['application/x-ch-genlist', 'application/x-ch-gen']


@pytest.mark.parametrize('items', [
    [{'kind': 'asset', 'project': 'P', 'path': 'a.png', 'type': 'image', 'name': 'a.png'}] * 101,
    [{'kind': 'asset', 'project': 'P', 'path': '가' * 3000 + '.png', 'type': 'image', 'name': 'a.png'}] * 100,
])
def test_marker_limits_omit_d_with_notice(env, items):
    pair, message = assets._drag_marker(items, request())
    assert pair is None and '표시' in message
    assert assets._drag_marker_formats(pair) == []


def test_missing_local_reference_can_travel_as_marker(env, project):
    value = assets.NativeGenerationDragIn(assets=[asset('missing.png')], started_at_ms=int(time.time() * 1000))
    result = run(value)
    assert result['dropped'] and result['missing'] == 1
    assert env[3].call_args.args[0] == []
    assert marker(env)['items'][0]['path'] == 'missing.png'


def test_zero_byte_output_is_marker_only_and_reports_unavailable_file(env):
    media, rows, _, drag = env
    (media / 'zero.png').write_bytes(b'')
    rows['g'] = {'id':'g', 'creator_uid':'mine', 'assets':[{'type':'image','file_path':'/media/zero.png'}]}
    result = run()
    assert result['dropped'] and result['missing'] == 1 and drag.call_args.args[0] == []
    assert marker(env)['items'][0]['file_path'] == '/media/zero.png'


def test_ready_helper_dying_before_dispatch_gets_short_retry_notice(env):
    generation(env)
    env[3].side_effect = windows_drag.NotReadyError('not ready')
    assert run()['reason'] == 'not_ready'


@pytest.mark.parametrize('hint', [{'kind':'x'*4097}, {'k'*33:'value'}, {str(i):'value' for i in range(6)}])
def test_order_hint_cannot_bypass_input_size_limits(hint):
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(generation_ids=['g'], ordered_items=[hint], started_at_ms=0)


@pytest.fixture
def stored_url(env, tmp_path, monkeypatch):
    path = db.init_db(tmp_path / 'url-types.db')
    url = 'https://cdn.invalid/media-without-extension'
    monkeypatch.setattr('app.repo.generations_query.get_connection', lambda: db.get_connection(path))
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda value: None)
    def store(source='reference', owner='mine', deleted=False):
        with db.get_connection(path) as conn:
            conn.execute("INSERT INTO worker(id,name) VALUES('typed-worker','fixture')")
            conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid,deleted_at) VALUES('typed','typed-worker','',?,?)",
                         (owner, 'deleted' if deleted else None))
            if source == 'reference':
                conn.execute("INSERT INTO reference(id,type,file_path,source_url) VALUES('typed-ref','video','/media/local.mp4',?)", (url,))
                conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role) VALUES('typed','typed-ref','')")
            else:
                conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('typed-asset','typed','video',?)", (url,))
        return url
    return store


def test_extensionless_url_uses_owned_stored_media_type_without_network(env, stored_url):
    url = stored_url('asset')
    result = run(assets.NativeGenerationDragIn(urls=[url], started_at_ms=int(time.time() * 1000)))
    assert result['dropped'] and result['missing'] == 1
    assert marker(env)['items'][0]['type'] == 'video'
    env[2].assert_not_called()


@pytest.mark.parametrize('owner,deleted', [('other', False), ('mine', True)])
def test_url_type_does_not_use_foreign_deleted_or_client_claimed_type(env, stored_url, owner, deleted):
    url = stored_url('asset', owner=owner, deleted=deleted)
    result = run(assets.NativeGenerationDragIn(urls=[url], ordered_items=[{'kind': 'url', 'url': url, 'type': 'video'}],
                                              started_at_ms=int(time.time() * 1000)))
    assert result['dropped']
    assert marker(env)['items'][0]['type'] == 'image'  # 미확인 URL의 기존 폴백.
    env[2].assert_not_called()


def test_unknown_url_type_and_asset_sync_name_keep_existing_fallback(env, monkeypatch):
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url: None)
    run(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/unknown'], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0] == {'kind': 'url', 'url': 'https://cdn.invalid/unknown', 'type': 'image', 'name': 'unknown'}
    row = generation(env)
    row['assets'][0]['file_path'] = 'asset-sync:' + 'a' * 32
    monkeypatch.setattr(asset_sync, 'remote_cached_file', lambda *args, **kwargs: (None, None))
    run()
    assert marker(env)['items'][0]['name'] == 'a' * 32


def test_extensionless_url_reuses_existing_cache_media_type(env, monkeypatch):
    (env[0] / 'cached.mp4').write_bytes(b'video')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url: '/media/cached.mp4')
    run(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/uncatalogued'], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['type'] == 'video'
    env[2].assert_not_called()


def test_extensionless_url_reuses_already_authorized_selected_reference_type(env, monkeypatch):
    url = 'https://cdn.invalid/selected-video-without-extension'
    row = generation(env)
    row['references'] = [{'file_path': '/media/ref.mp4', 'source_url': url, 'type': 'video'}]
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda value: None)
    run(assets.NativeGenerationDragIn(generation_ids=['g'], urls=[url], started_at_ms=int(time.time() * 1000)))
    assert next(it for it in marker(env)['items'] if it['kind'] == 'url')['type'] == 'video'
    env[2].assert_not_called()


def test_unselected_stored_reference_does_not_require_a_full_scan(env, stored_url):
    url = stored_url('reference')
    assert repo.get_owned_asset_url_types([url], {'mine'}) == {}
    run(assets.NativeGenerationDragIn(urls=[url], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['type'] == 'image'


def test_hundred_url_metadata_uses_one_indexed_asset_query(env, stored_url, monkeypatch):
    from contextlib import contextmanager
    from app.repo import generations_query
    url = stored_url('asset')
    original = generations_query.get_connection
    statements, plan = [], []
    @contextmanager
    def traced():
        with original() as conn:
            conn.set_trace_callback(statements.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)
                for statement in statements:
                    if statement.startswith('SELECT a.type'):
                        plan.extend(row[3] for row in conn.execute('EXPLAIN QUERY PLAN ' + statement))
    monkeypatch.setattr(generations_query, 'get_connection', traced)
    urls = [url, *(f'https://cdn.invalid/{i}' for i in range(99))]
    assert repo.get_owned_asset_url_types(urls, {'mine'}) == {url: 'video'}
    assert len([s for s in statements if s.startswith('SELECT a.type')]) == 1
    assert any('idx_asset_file_path' in step for step in plan)
    assert any('idx_asset_source_url' in step for step in plan)
    assert not any(step.startswith('SCAN') for step in plan)


def test_blank_owner_cannot_claim_unattributed_shared_asset_type(env, stored_url):
    url = stored_url('asset', owner='')
    from app.repo import generations_query
    with generations_query.get_connection() as conn:
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('typed-share','typed','typed-worker')")
    assert repo.get_owned_asset_url_types([url], {'mine', ''}) == {}


def test_unprepared_asset_sync_marker_uses_already_authorized_original_name(env, monkeypatch):
    from app.services import asset_sync_cache
    row = generation(env)
    row['assets'][0]['file_path'] = 'asset-sync:' + 'a'*32
    env[2].side_effect = None
    env[2].return_value = {'name': 'original image.png'}
    def not_cached(info, **kwargs):
        kwargs['check_context']()
        return kwargs['download']('unused')
    monkeypatch.setattr(asset_sync_cache, 'cached_file', not_cached)
    download = Mock(side_effect=AssertionError('download on drag'))
    monkeypatch.setattr(_proxy, 'stream_download', download)
    result = run()
    assert result['dropped'] and result['missing'] == 1
    assert marker(env)['items'][0]['name'] == 'original image.png'
    assert env[2].call_count == 1
    download.assert_not_called()
