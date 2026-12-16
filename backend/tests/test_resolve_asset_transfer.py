"""어셋 직접 전송. HTTP는 앱 안에서, 파일은 임시 폴더에서, Resolve는 대역으로만 실행한다."""

import asyncio
import os
import threading
from contextlib import asynccontextmanager
from unittest.mock import Mock

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import config, repo
from app.routers import assets, resolve_integration as routes
from app.services import request_guards, resolve_transfer
from app.services.path_safety import extended_path
from app.services.resolve_transfer import active_transfer_count
from app.services.resolve_transfer_gate import ResolveTransferGateBusy, ResolveTransferGateError


URL = "/api/resolve/asset-transfers"
BODY = {"project": "팀 작업", "paths": ["a.mp4"], "resolve_project_id": "rp1", "resolve_project_name": "편집"}


@pytest.fixture
def api(tmp_path, monkeypatch):
    root = tmp_path / "assets"
    root.mkdir()
    (root / "a.mp4").write_bytes(b"video")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(assets, "ASSETS_ROOT", root)
    monkeypatch.setattr(assets, "_owner_mounts", lambda owner: [{"name": "팀 작업"}])
    monkeypatch.setattr(assets, "_mount_dir", lambda name, owner: root)
    monkeypatch.setattr(assets, "_restore_state", lambda: {})
    monkeypatch.setattr(assets, "actor_id", lambda request: "test")
    monkeypatch.setattr(routes, "_capture_account_pin", lambda: ("test", "uid"))
    monkeypatch.setattr(routes, "launch_window_active", lambda: False)
    monkeypatch.setattr(routes, "update_in_progress", lambda: False)
    monkeypatch.setattr(request_guards, "local_machine_hosts", lambda: frozenset({"127.0.0.1"}))
    suspended = False

    @asynccontextmanager
    async def suspend():
        nonlocal suspended
        suspended = True
        try:
            yield
        finally:
            suspended = False

    def fake_import(manifest):
        assert suspended and active_transfer_count() == 1
        return {"status": "complete", "imported": len(manifest["items"])}

    bridge = Mock(side_effect=fake_import)
    monkeypatch.setattr(routes, "run_resolve_import_isolated", bridge)
    monkeypatch.setattr(routes.resolve_selection_monitor, "suspended", suspend)
    app = FastAPI()
    app.include_router(routes.router)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 5101)) as client:
        yield client, root, bridge
    assert not suspended and active_transfer_count() == 0


@pytest.mark.parametrize("count", [1, 500])
def test_prepare_all_in_order_without_copy_manifest_or_catalog(api, count, monkeypatch):
    client, root, bridge = api
    paths = [f"선택 {n}.mp4" for n in range(count)]
    for path in paths:
        (root / path).write_bytes(b"original")
    forbidden = Mock(side_effect=AssertionError("생성 보내기 경로 사용"))
    for module, name in [(routes, "transfer_generations"), (routes, "save_manifest"),
                         (resolve_transfer, "resolve_transfer_roots"), (resolve_transfer, "_update_folder_catalog")]:
        monkeypatch.setattr(module, name, forbidden)
    before = set(root.parent.rglob("*"))
    response = client.post(URL, json={**BODY, "paths": paths})
    assert response.status_code == 200
    result = response.json()
    assert result.pop("resolve_import") == {"status": "complete", "imported": count}
    bridge.assert_called_once_with(result)
    items = result.pop("items")
    assert result == {
        "format": "mvhub.resolve-asset-transfer", "version": 1,
        "project_id": "", "project_name": "팀 작업", "project_former_names": [],
        "resolve_target": {"project_id": "rp1", "project_name": "편집"},
        "manifest_root": str(config.DATA_DIR / "resolve-asset-transfers"),
        "status": "complete", "total": count, "downloaded": 0, "skipped": count, "error_count": 0,
    }
    assert items == [
        {"generation_id": "", "filename": path, "folder_path": "", "media_type": "video",
         "local_path": str(root / path), "status": "skipped", "error": None} for path in paths
    ]
    forbidden.assert_not_called()
    assert set(root.parent.rglob("*")) == before


@pytest.mark.parametrize("changes", [
    {"paths": []}, {"paths": ["a.mp4"] * 501}, {"paths": [None]}, {"paths": "a.mp4"},
    {"paths": ["a" * 4097]}, {"project": ""}, {"project": "p" * 201},
])
def test_invalid_body(api, changes):
    client, _, bridge = api
    assert client.post(URL, json={**BODY, **changes}).status_code == 422
    bridge.assert_not_called()


def test_reject_whole_batch_before_import(api):
    client, root, bridge = api
    (root / "empty.wav").touch()
    (root / "other.txt").write_bytes(b"unsupported")
    (root / "folder.jpg").mkdir()
    for bad in ["", "/", "a.mp4/", "a.mp4\\", "a/../a.mp4", "../assets/a.mp4", "C:a.mp4",
                r"\\host\share\a.mp4", str(root / "a.mp4"), "missing.png", "empty.wav", "other.txt", "folder.jpg"]:
        response = client.post(URL, json={**BODY, "paths": ["a.mp4", bad]})
        assert response.status_code == 400, bad
        if not bad or bad.endswith(("/", "\\")):
            assert "이름이 비어" in response.json()["detail"]
    bridge.assert_not_called()


def test_project_and_target_checked_before_lookup(api, monkeypatch):
    client, _, bridge = api
    lookup = Mock(return_value=None)
    monkeypatch.setattr(assets, "_safe_project_dir", lookup)
    for name in ["../assets", r"imp\cap", "team/sub", "C:team", "team/", "/", ".."]:
        assert client.post(URL, json={**BODY, "project": name}).status_code == 400
    assert client.post(URL, json={**BODY, "resolve_project_id": " ", "resolve_project_name": ""}).status_code == 400
    lookup.assert_not_called()
    assert client.post(URL, json=BODY).status_code == 404
    lookup.side_effect = repo.ProjectNameConflictError("이름 충돌")
    assert client.post(URL, json=BODY).status_code == 409
    bridge.assert_not_called()


def test_junction_outside_project(api):
    client, root, bridge = api
    elsewhere = root.parent / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "a.mp4").write_bytes(b"video")
    link = root / "link"
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(elsewhere), str(link))
    else:
        link.symlink_to(elsewhere, target_is_directory=True)
    try:
        assert client.post(URL, json={**BODY, "paths": ["a.mp4", "link/a.mp4"]}).status_code == 400
        bridge.assert_not_called()
    finally:
        if os.name == "nt":
            link.rmdir()
        else:
            link.unlink()


def test_audio_long_paths_and_first_occurrence(api):
    client, root, _ = api
    folder = "/".join(["하위 폴더" * 10] * 5)
    audio = f"{folder}/한 글.wav"
    extended_path(root / folder).mkdir(parents=True)
    extended_path(root / audio).write_bytes(b"audio")
    paths = [audio, "a.mp4", audio.replace("/", "\\"), "a.mp4"]
    if os.name == "nt":
        paths.append("A.MP4")
    response = client.post(URL, json={**BODY, "paths": paths, "resolve_project_name": ""})
    assert response.status_code == 200
    result = response.json()
    assert result["total"] == 2
    first, second = result["items"]
    assert first["media_type"] == "audio" and first["folder_path"] == folder
    assert first["local_path"] == str(root / audio) and len(first["local_path"]) > 260
    assert second["local_path"] == str(root / "a.mp4")


def test_combined_internal_only_admits_imports_and_captures(api):
    client, root, bridge = api
    for name in ["imports", "captures", "private"]:
        (root / name).mkdir()
        (root / name / "a.png").write_bytes(b"image")
    body = {**BODY, "project": "imp/cap", "resolve_project_id": ""}
    for bad in ["a.mp4", "private/a.png", "imports/../private/a.png"]:
        assert client.post(URL, json={**body, "paths": [bad]}).status_code == 400
    bridge.assert_not_called()
    response = client.post(URL, json={**body, "paths": ["imports/a.png", "captures/a.png"]})
    assert response.status_code == 200
    assert response.json()["project_name"] == "imp_cap"
    assert [item["folder_path"] for item in response.json()["items"]] == ["imports", "captures"]


def test_local_launch_and_update_gates_in_order(api, monkeypatch):
    client, _, bridge = api
    seen = []
    monkeypatch.setattr(routes, "launch_window_active", lambda: True)
    monkeypatch.setattr(routes, "update_in_progress", lambda: seen.append(active_transfer_count()) or True)
    assert client.post(URL, json=BODY, headers={"X-Forwarded-For": "192.0.2.1"}).status_code == 403
    assert client.post(URL, json=BODY).status_code == 503
    assert seen == []
    monkeypatch.setattr(routes, "launch_window_active", lambda: False)
    assert client.post(URL, json=BODY).status_code == 409
    assert seen == [1]
    monkeypatch.setattr(routes, "update_in_progress", lambda: False)
    monkeypatch.setattr(routes._assets_access, "require_local_assets", Mock(side_effect=routes.HTTPException(403)))
    assert client.post(URL, json=BODY).status_code == 403
    bridge.assert_not_called()


@pytest.mark.parametrize("error,status", [(ResolveTransferGateBusy, 409), (ResolveTransferGateError, 503)])
def test_transfer_gate_failure(api, monkeypatch, error, status):
    client, _, bridge = api
    monkeypatch.setattr(resolve_transfer, "transfer_lease", Mock(side_effect=error("blocked")))
    assert client.post(URL, json=BODY).status_code == status
    bridge.assert_not_called()


@pytest.mark.parametrize("state,code,status", [
    ("unavailable", "resolve_busy", 503), ("unavailable", "launching", 503),
    ("unavailable", "transfer_guard_failed", 503), ("unavailable", "update_in_progress", 409),
    ("unavailable", "project_changed", 200), ("unavailable", "child_crashed", 200),
    ("unavailable", "invalid_child_result", 200), ("partial", "media_import_failed", 200),
    ("failed", "media_import_failed", 200),
])
def test_child_result_mapping(api, state, code, status):
    client, _, bridge = api
    bridge.side_effect = None
    bridge.return_value = {"status": state, "error_code": code, "error": "reason"}
    response = client.post(URL, json=BODY)
    assert response.status_code == status
    if status == 200:
        assert response.json()["resolve_import"] == bridge.return_value
    else:
        assert response.json()["detail"] == "reason"


def test_cancelled_request_stays_tracked_until_import_finishes(api):
    _, _, bridge = api
    request = Request({"type": "http", "client": ("127.0.0.1", 1), "headers": [(b"host", b"127.0.0.1")]})

    async def run():
        started = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()

        def wait_for_release(manifest):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return {"status": "complete"}

        bridge.side_effect = wait_for_release
        task = asyncio.create_task(routes.create_resolve_asset_transfer(routes.ResolveAssetTransferIn(**BODY), request))
        try:
            await asyncio.wait_for(started.wait(), 3)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done() and active_transfer_count() == 1
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert active_transfer_count() == 0

    asyncio.run(run())


def test_asset_parent_aliases_rejected_before_bridge(api):
    client, root, bridge = api
    paths = [".ref/a/one.png", "ref/b/two.png"]
    for path in paths:
        (root/path).parent.mkdir(parents=True)
        (root/path).write_bytes(b"data")
    response = client.post(URL, json={**BODY, "paths": paths})
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "asset_bin_collision" not in detail
    assert "‘.ref’" in detail and "‘ref’" in detail
    assert response.json()["error_code"] == "asset_bin_collision"
    bridge.assert_not_called()
