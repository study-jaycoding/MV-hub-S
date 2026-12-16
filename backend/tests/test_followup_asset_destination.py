import hashlib
from pathlib import Path

import pytest

from app import db, schema_compat
from app.services import asset_destination as destination
from test_asset_sync import PNG, storage
from test_generation_asset_destinations import setup, worker


def register(conn, base, monkeypatch, *, folder="selected", owner="user_a", approved=True):
    root = base / "assets"
    (root / folder).mkdir(parents=True, exist_ok=True)
    source = base / "local.png"
    source.write_bytes(PNG)
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: "user_a")
    monkeypatch.setattr(destination.active_account, "account_key", lambda: "")
    monkeypatch.setattr(destination.shared_connection, "base_url", lambda: "http://sync.invalid")
    receipt = destination.register(conn, path=source, file_path="asset:imports|local.png",
        digest=hashlib.sha256(PNG).hexdigest(), size=len(PNG), media_type="image", owner=owner,
        destination={"kind": "project", "root_path": str(root), "project_name": "Project",
                     "project_id": "p", "relative_dir": folder}, name="original.png")
    if approved:
        # Worker fixtures explicitly represent a previously approved request.
        conn.execute("UPDATE asset_destination_outbox SET state='queued' WHERE sync_id=?", (receipt['sync_id'],))
    return receipt


def test_folder_destination_is_distinct_from_imp_cap_and_idempotent(storage, monkeypatch):
    conn, base = storage
    queued = register(conn, base, monkeypatch)
    assert conn.execute("SELECT count(*) FROM asset_sync_outbox").fetchone()[0] == 0
    assert destination.process_one()
    assert (base / "assets/selected/original.png").read_bytes() == PNG
    assert not (base / "assets/imp_cap").exists()
    register(conn, base, monkeypatch)
    assert destination.process_one()
    assert len(list((base / "assets/selected").iterdir())) == 1
    assert destination.status(conn, "user_a")[0]["sync_id"] == queued["sync_id"]
    assert not destination.process_one()


@pytest.mark.parametrize("mapped_root", [False, True])
def test_rename_reuses_pending_destination_and_old_upload_name(storage, monkeypatch, mapped_root):
    import asyncio
    import io
    from fastapi import UploadFile
    from starlette.requests import Request
    from app import repo
    from app.routers import assets
    from app.services import asset_mounts
    import json

    conn, base = storage
    queued = register(conn, base, monkeypatch)
    monkeypatch.setattr(destination.config, "DATA_DIR", base)
    conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?)", (asset_mounts.restore_key(),
        json.dumps({"id": "restore-one", "confirmed": [{"name": "Project", "path": str(base / "assets")}]})))
    repo.update_project_identity("p", name="Renamed")
    if mapped_root:
        conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'", (r"Z:\mapped-assets",))
        canonical = asset_mounts.canonical_path
        monkeypatch.setattr(asset_mounts, "canonical_path", lambda path:
            canonical(base / "assets") if str(path) == r"Z:\mapped-assets" else canonical(path))
    assert destination.process_one()
    assert (base / "assets/selected/original.png").read_bytes() == PNG
    monkeypatch.setattr(assets, "ASSETS_ROOT", base / "local-assets")
    monkeypatch.setattr(assets, "_owner_mounts", lambda owner: [])
    monkeypatch.setattr(assets, "_auto_project_mounts", lambda *a, **k: [
        {"name": "Renamed", "project_id": "p", "path": str(base / "assets")}])
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": [], "client": ("127.0.0.1", 1)})
    result = asyncio.run(assets.upload_assets(request, project="Project", dir="selected",
        files=[UploadFile(io.BytesIO(PNG), filename="original.png")]))
    assert result["queued"][0]["sync_id"] == queued["sync_id"]
    assert conn.execute("SELECT count(*) FROM asset_destination_outbox").fetchone()[0] == 1
    assert conn.execute("SELECT project_name FROM asset_destination_outbox").fetchone()[0] == "Project"


@pytest.mark.parametrize("renamed", [False, True])
def test_restored_upload_admission_resolves_mapped_auto_mount(storage, monkeypatch, renamed):
    import asyncio
    import io
    import json
    from fastapi import UploadFile
    from starlette.requests import Request
    from app import repo
    from app.routers import assets
    from app.services import asset_mounts

    conn, base = storage
    root = base / "assets"
    (root / "selected").mkdir(parents=True)
    monkeypatch.setattr(destination.config, "DATA_DIR", base)
    conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?)", (asset_mounts.restore_key(),
        json.dumps({"id": "restore-admission", "confirmed": [{"name": "Project", "path": str(root)}]})))
    if renamed:
        repo.update_project_identity("p", name="Renamed")
    monkeypatch.setattr(assets, "ASSETS_ROOT", base / "local-assets")
    monkeypatch.setattr(assets, "_owner_mounts", lambda owner: [])
    monkeypatch.setattr(assets, "_auto_project_mounts", lambda *a, **k: [
        {"name": "Renamed" if renamed else "Project", "project_id": "p", "path": r"Z:\mapped-assets"}])
    resolved = []
    def resolve(path):
        resolved.append(path)
        assert path == r"Z:\mapped-assets"
        return root
    monkeypatch.setattr(assets, "_resolve_mount_path", resolve)
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": [], "client": ("127.0.0.1", 1)})
    result = asyncio.run(assets.upload_assets(request, project="Project", dir="selected",
        files=[UploadFile(io.BytesIO(PNG), filename="mapped.png")]))
    assert result["queued"] and resolved
    row = conn.execute("SELECT root_path,project_name FROM asset_destination_outbox").fetchone()
    assert asset_mounts.normalized_path(row["root_path"]) == asset_mounts.normalized_path(root)
    assert row["project_name"] == ("Renamed" if renamed else "Project")


def test_folder_conflict_never_overwrites_and_different_folder_has_own_intent(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    existing = base / "assets/selected/original.png"
    existing.write_bytes(b"user original")
    assert destination.process_one()
    assert existing.read_bytes() == b"user original"
    assert (existing.parent / "original_2.png").read_bytes() == PNG
    register(conn, base, monkeypatch, folder="other")
    assert destination.process_one()
    assert (base / "assets/other/original.png").read_bytes() == PNG


def test_changed_root_and_account_are_not_written(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: "other")
    assert not destination.process_one()
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: "user_a")
    conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'", (str(base / "different"),))
    assert destination.process_one()
    assert not (base / "assets/selected/original.png").exists()
    assert destination.status(conn, "user_a")[0]["last_error_code"] == "asset_destination_changed"


def test_destination_migration_replays_without_changing_existing_component(storage):
    conn, base = storage
    before = conn.execute("SELECT checksum FROM schema_migrations WHERE migration_id='content_asset_sync.v1'").fetchone()[0]
    db.init_db(base / "content.db")
    assert conn.execute("SELECT checksum FROM schema_migrations WHERE migration_id='content_asset_sync.v1'").fetchone()[0] == before
    assert "content_asset_destination" in schema_compat.inspect_schema(conn, "content").components


def test_folder_upload_returns_local_receipt_before_touching_destination(storage, monkeypatch):
    import asyncio
    import io
    from starlette.requests import Request
    from fastapi import UploadFile
    from app.routers import assets
    conn, base = storage
    monkeypatch.setattr(assets, "ASSETS_ROOT", base / "local-assets")
    monkeypatch.setattr(assets, "_owner_mounts", lambda owner: [{"name": "Offline", "path": str(base / "unavailable"), "owner": owner}])
    monkeypatch.setattr(assets, "_safe_project_dir", lambda *args: (_ for _ in ()).throw(AssertionError("destination IO during admission")))
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: "user_a")
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": [], "client": ("127.0.0.1", 5000)})
    result = asyncio.run(assets.upload_assets(request, project="Offline", dir="selected",
        files=[UploadFile(io.BytesIO(PNG), filename="input.png")]))
    assert result["saved"] == []
    assert result["queued"][0]["sync_state"] == "held"
    assert result["queued"][0]["asset_content_id"] == "sha256:" + hashlib.sha256(PNG).hexdigest()
    assert (base / "local-assets/imports/input.png").read_bytes() == PNG
    assert not (base / "unavailable").exists()


@pytest.mark.parametrize("value", ["../outside", "a/../../x", "/absolute", r"C:\outside", "NUL.png", "a/trailing."])
def test_destination_rejects_windows_unsafe_paths(value):
    with pytest.raises(ValueError, match="unsafe_asset_destination"):
        destination.validate_relative(value)


def test_permission_revoked_before_copy_leaves_source(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    monkeypatch.setattr(destination.config, "AUTH_ENABLED", True)
    assert destination.process_one()
    assert destination.status(conn, "user_a")[0]["last_error_code"] == "asset_destination_changed"
    assert (base / "local.png").read_bytes() == PNG
    assert not (base / "assets/selected/original.png").exists()


def test_status_does_not_mix_different_server_or_reveal_absolute_paths(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    status = destination.status(conn, "user_a")
    assert "root_path" not in status[0] and "path" not in status[0]
    monkeypatch.setattr(destination.shared_connection, "base_url", lambda: "http://other.invalid")
    assert destination.status(conn, "user_a") == []


def test_standalone_without_active_account_uses_same_default_owner(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch, owner=destination.config.DEFAULT_WORKER_ID)
    monkeypatch.setattr(destination.config, "AUTH_ENABLED", False)
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: None)
    assert destination.process_one()
    assert destination.status(conn, destination.config.DEFAULT_WORKER_ID)[0]["state"] == "ready"
    assert (base / "assets/selected/original.png").read_bytes() == PNG


@pytest.mark.parametrize("authorized", [True, False])
def test_authenticated_server_uses_queued_owner_and_rechecks_permission(storage, monkeypatch, authorized):
    conn, base = storage
    register(conn, base, monkeypatch)
    monkeypatch.setattr(destination.config, "AUTH_ENABLED", True)
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: None)
    if authorized:
        conn.execute("INSERT INTO project_member VALUES('p','user_a','creator')")
    assert destination.process_one()
    assert destination.status(conn, "user_a")[0]["state"] == ("ready" if authorized else "retrying")
    assert (base / "assets/selected/original.png").exists() is authorized


def test_authenticated_server_does_not_claim_another_account_queue(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    monkeypatch.setattr(destination.config, "AUTH_ENABLED", True)
    monkeypatch.setattr(destination.active_account, "active_uid", lambda: None)
    monkeypatch.setattr(destination.active_account, "account_key", lambda: "other")
    assert not destination.process_one()
    assert not (base / "assets/selected/original.png").exists()
def test_upload_and_generation_commit_same_bytes_concurrently_without_overwrite(worker, monkeypatch):
    import asyncio
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from test_generation_asset_destinations import finish, queue_uploaded_result
    service, _, conn, base = worker
    finish(worker)
    queue_uploaded_result(worker)
    conn.execute("UPDATE asset_destination_outbox SET state='queued'")
    barrier = threading.Barrier(2)
    original_link = destination.os.link

    def link(source, target):
        if source.name.startswith('.asset-destination-') and target == base / 'assets/first/one.png':
            barrier.wait(timeout=5)
        return original_link(source, target)

    monkeypatch.setattr(destination.os, 'link', link)
    with ThreadPoolExecutor(max_workers=1) as pool:
        upload = pool.submit(destination.process_one)
        assert asyncio.run(service.process_one())
        assert upload.result(timeout=5)
    assert conn.execute('SELECT state FROM asset_destination_outbox').fetchone()[0] == 'ready'
    assert conn.execute("SELECT state FROM generation_asset_destination WHERE relative_dir='first'").fetchone()[0] == 'ready'
    assert (base / 'assets/first/one.png').read_bytes() == (base / 'media/one.png').read_bytes()
    assert not list((base / 'assets/first').glob('one_*.png'))
    assert not list((base / 'assets/first').glob('*.part'))
