import asyncio
import threading
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from app.routers import mvboard, _proxy
from app.services import mvboard_install as service
from mvboard_helpers import board, installed, package, publish


def request(method, path, body=None, headers=None, client="127.0.0.1", proxy=False):
    app = FastAPI()
    app.include_router(mvboard.router)
    if proxy:
        app.middleware("http")(_proxy.data_proxy_middleware)
    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(client, 100)), base_url="http://127.0.0.1") as connection:
            return await connection.request(method, "/api/mvboard/" + path, json=body, headers=headers)
    return asyncio.run(run())


@pytest.mark.parametrize("method,path,body", [("GET", "status", None), ("POST", "install", {"manifest_sha256": "a" * 64, "expect_current": None}), ("POST", "rollback", {"expect_current": "1.0.0"}), ("POST", "launch", {})])
@pytest.mark.parametrize("client,headers", [("192.0.2.2", {}), ("127.0.0.1", {"Host": "evil.test"}), ("127.0.0.1", {"Origin": "https://evil.test"}), ("127.0.0.1", {"Sec-Fetch-Site": "cross-site"}), ("127.0.0.1", {"X-Forwarded-For": "192.0.2.2"})])
def test_all_routes_reject_external_browser_without_work(board, monkeypatch, method, path, body, client, headers):
    for name in ("status", "install", "rollback", "launch"):
        monkeypatch.setattr(service, name, lambda *a: pytest.fail("guard allowed work"))
    assert request(method, path, body, headers, client).status_code == 403


@pytest.mark.parametrize("operation", ["install", "rollback"])
@pytest.mark.parametrize("persistent", [False, True])
def test_committed_registration_cleanup_lock_keeps_success(board, monkeypatch, operation, persistent):
    installed(board)
    if operation == "rollback":
        installed(board, "1.1.0")
        body = {"expect_current": "1.1.0"}
        expected = "1.0.0"
    else:
        selected = package(board, "1.1.0")
        publish(board, selected)
        body = {"manifest_sha256": selected["manifest_sha256"], "expect_current": "1.0.0"}
        expected = "1.1.0"

    monkeypatch.setattr(service.integrate, "snapshot", lambda: {}, raising=False)
    monkeypatch.setattr(service.integrate, "restore", lambda _: pytest.fail("committed"), raising=False)
    pending = board.home / ".registration-pending.json"
    unlink = Path.unlink
    attempts = 0

    def locked(path, *args, **kwargs):
        nonlocal attempts
        if path == pending:
            attempts += 1
            if persistent or attempts == 1:
                raise PermissionError("locked")
        return unlink(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", locked)
        response = request("POST", operation, body)
    assert board.core.current(board.home)["version"] == expected
    assert response.status_code == 200 and response.json() == {"ok": True}
    assert attempts > 1 and pending.exists() == persistent
    assert request("POST", "rollback", {"expect_current": expected}).status_code == 200
    assert not pending.exists()


def test_proxy_mode_never_forwards_mvboard(board, monkeypatch):
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    forward, stream = AsyncMock(side_effect=AssertionError("remote transfer")), AsyncMock(side_effect=AssertionError("remote stream"))
    monkeypatch.setattr(_proxy, "_forward", forward)
    monkeypatch.setattr(_proxy, "_forward_stream", stream)
    selected = package(board)
    publish(board, selected)
    monkeypatch.setattr(service, "launch", lambda **kwargs: {"ok": True})
    for method, path, body in [("GET", "status", None), ("POST", "install", {"manifest_sha256": selected["manifest_sha256"], "expect_current": None}), ("POST", "launch", {}), ("POST", "rollback", {"expect_current": "1.0.0"})]:
        response = request(method, path, body, proxy=True)
        assert response.status_code in (200, 409)
    assert forward.await_count == stream.await_count == 0


def test_route_thread_boundaries_and_strict_request_bodies(board, monkeypatch):
    installed(board)
    owner = threading.get_ident()
    threads = []
    def capture(*args, **kwargs):
        threads.append(threading.get_ident())
        return {"ok": True}
    for name in ("status", "install", "rollback", "launch"):
        monkeypatch.setattr(service, name, capture)
    assert request("GET", "status").status_code == 200
    assert request("POST", "install", {"manifest_sha256": "a" * 64, "expect_current": "1.0.0"}).status_code == 200
    assert request("POST", "rollback", {"expect_current": "1.0.0"}).status_code == 200
    assert request("POST", "launch", {}).status_code == 200
    assert len(threads) == 4 and all(value != owner for value in threads)
    assert request("POST", "launch", {"exe": "C:/evil.exe", "args": []}).status_code == 422
    assert request("POST", "install", {"manifest_sha256": "bad", "expect_current": None}).status_code == 422
    assert request("POST", "install", {"manifest_sha256": "a" * 64, "expect_current": None, "source": "C:/evil"}).status_code == 422
    assert request("POST", "rollback", {}).status_code == 422


def test_install_failure_is_conflict_not_activation(board):
    assert request("POST", "install", {"manifest_sha256": "a" * 64, "expect_current": None}).status_code == 409
    assert not (board.home / "current.json").exists()


def test_cancelled_http_work_holds_lock_until_worker_finishes(board, monkeypatch):
    started, finish = threading.Event(), threading.Event()
    def work(*args):
        with board.core.exclusive_lock(board.home / "install.lock"):
            started.set()
            assert finish.wait(5)
        return {"ok": True}
    async def run():
        task = asyncio.create_task(mvboard.call(work, mutate=True))
        await asyncio.to_thread(started.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        with pytest.raises(ValueError):
            with board.core.exclusive_lock(board.home / "install.lock"):
                pass
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    try:
        asyncio.run(run())
    finally:
        finish.set()


def test_cancelled_install_does_not_activate_after_worker_finishes(board, monkeypatch):
    installed(board)
    selected = package(board, "1.1.0")
    publish(board, selected)
    started, finish = threading.Event(), threading.Event()
    integrate = service.integrate
    def pause_integration(entry):
        if entry["version"] == "1.1.0":
            started.set()
            assert finish.wait(5)
        integrate(entry)
    monkeypatch.setattr(service, "integrate", pause_integration)
    async def run():
        task = asyncio.create_task(mvboard.install(mvboard.InstallIn(manifest_sha256=selected["manifest_sha256"], expect_current="1.0.0")))
        assert await asyncio.to_thread(started.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    try:
        asyncio.run(run())
    finally:
        finish.set()
    assert board.core.current(board.home)["version"] == "1.0.0"


@pytest.mark.parametrize("config", ["missing", "empty"])
def test_missing_or_empty_source_keeps_local_install_available(board, monkeypatch, tmp_path, config):
    installed(board)
    root = tmp_path / "no-source"
    root.mkdir()
    if config == "empty":
        (root / "INSTALL_SOURCE.txt").write_bytes(b"\n")
    monkeypatch.delenv("MVHUB_MVBOARD_SOURCE")
    monkeypatch.setattr(service, "ROOT", root)
    response = request("GET", "status")
    assert response.status_code == 200
    assert response.json()["state"] == "unavailable" and response.json()["local"]["version"] == "1.0.0"
    monkeypatch.setattr(service, "launch", lambda **kwargs: {"ok": True})
    assert request("POST", "launch", {}).status_code == 200


def test_process_timeout_is_unknown_not_damaged_or_500(board, monkeypatch):
    import subprocess
    installed(board)
    def timeout():
        raise subprocess.TimeoutExpired("powershell", 15)
    monkeypatch.setattr(service, "running_exes", timeout)
    response = request("GET", "status")
    assert response.status_code == 200
    value = response.json()
    assert value["state"] == "up_to_date" and value["running"] is None and value["local"]


def test_integration_timeout_is_conflict_and_keeps_previous_pointer(board, monkeypatch):
    import subprocess
    installed(board)
    selected = package(board, "1.1.0")
    publish(board, selected)
    before = (board.home / "current.json").read_bytes()
    monkeypatch.setattr(service, "integrate", lambda *a: (_ for _ in ()).throw(subprocess.TimeoutExpired("shortcut", 30)))
    response = request("POST", "install", {"manifest_sha256": selected["manifest_sha256"], "expect_current": "1.0.0"})
    assert response.status_code == 409
    assert (board.home / "current.json").read_bytes() == before


def test_local_status_route_bypasses_slow_source_and_powershell(board, monkeypatch):
    installed(board)
    monkeypatch.setattr(service, "source", lambda: pytest.fail("NAS query"))
    monkeypatch.setattr(service, "running_exes", lambda: pytest.fail("PowerShell query"))
    response = request("GET", "status?scope=local")
    assert response.status_code == 200 and response.json()["local"]["version"] == "1.0.0"
    assert request("GET", "status?scope=remote").status_code == 422


def test_shared_cancellation_helper_signals_before_waiting_for_worker(board):
    from app.services.async_tools import to_thread_non_abandon
    started, cancelled, finished = threading.Event(), threading.Event(), threading.Event()
    def work():
        started.set()
        assert cancelled.wait(3)
        finished.set()
    async def run():
        task = asyncio.create_task(to_thread_non_abandon(work, on_cancel=cancelled.set))
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(run())
    assert cancelled.is_set() and finished.is_set()


def test_breakaway_access_denial_is_a_visible_launch_error(board, monkeypatch):
    from unittest.mock import Mock
    installed(board)
    spawn = Mock(side_effect=PermissionError("breakaway denied"))
    monkeypatch.setattr(service.subprocess, "Popen", spawn)
    assert request("POST", "launch", {}).status_code == 409
    assert spawn.call_count == 1


def test_source_route_keeps_loopback_guard_and_returns_publication(board, monkeypatch):
    selected = package(board)
    publish(board, selected)
    monkeypatch.setattr(service, "running_exes", lambda: pytest.fail("source process query"))
    monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("source package hash"))
    response = request("GET", "status?scope=source")
    assert response.status_code == 200 and response.json()["server"] == selected
    assert request("GET", "status?scope=source", client="192.0.2.2").status_code == 403
    assert request("GET", "status?scope=source", headers={"Origin": "https://evil.test"}).status_code == 403


def test_slow_source_request_does_not_delay_local_status(board, monkeypatch):
    installed(board)
    entered, release = threading.Event(), threading.Event()
    source = board.source
    def slow_source():
        entered.set()
        assert release.wait(5)
        return source
    monkeypatch.setattr(service, "source", slow_source)
    app = FastAPI()
    app.include_router(mvboard.router)
    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 100)), base_url="http://127.0.0.1") as client:
            pending = asyncio.create_task(client.get("/api/mvboard/status?scope=source"))
            try:
                assert await asyncio.to_thread(entered.wait, 2)
                local = await asyncio.wait_for(client.get("/api/mvboard/status?scope=local"), 2)
                assert local.status_code == 200 and local.json()["local"]["version"] == "1.0.0"
                assert not pending.done()
            finally:
                release.set()
            assert (await pending).status_code == 200
    asyncio.run(run())


def test_indicator_is_local_display_only(board, monkeypatch):
    installed(board)
    monkeypatch.setattr(service, "process_ids", lambda name: {3})
    monkeypatch.setattr(service.app_windows, "visible_windows_by_exe", lambda name: [])
    local = request("GET", "status?scope=local").json()
    assert local["running"] is True and "window_visible" not in local
    indicator = request("GET", "status?scope=local&indicator=true").json()
    assert indicator["running"] is None and indicator["window_visible"] is False
    assert indicator["local"] == local["local"]
    assert request("GET", "status?scope=local&indicator=true", client="192.0.2.1").status_code == 403
