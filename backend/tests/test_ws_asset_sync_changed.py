import asyncio
from unittest.mock import AsyncMock

import pytest

from app.services import asset_sync as sync
from app.ws import manager
from test_asset_sync import storage, PNG


@pytest.mark.parametrize("auth,changed", [(False, False), (False, True), (True, True)])
def test_only_changed_local_step_wakes(monkeypatch, auth, changed):
    monkeypatch.setattr(sync.config, "AUTH_ENABLED", auth)
    monkeypatch.setattr(manager, "broadcast", AsyncMock())
    monkeypatch.setattr(manager, "broadcast_all", AsyncMock())

    def step(flags):
        if changed:
            flags.append(True)
        return True

    assert asyncio.run(sync._run_local_step(step))
    manager.broadcast_all.assert_not_called()
    if changed and not auth:
        manager.broadcast.assert_awaited_once_with({"type": "asset_sync_changed"})
    else:
        manager.broadcast.assert_not_called()


@pytest.mark.parametrize("lost", ["lease", "account", "connection"])
def test_late_transfer_cannot_signal(storage, monkeypatch, lost):
    import hashlib
    conn, base = storage
    source = base / "local.png"
    source.write_bytes(PNG)
    monkeypatch.setattr(sync.active_account, "active_uid", lambda: "user_a")
    monkeypatch.setattr(sync.active_account, "account_key", lambda: "")
    monkeypatch.setattr(sync.shared_connection, "base_url", lambda: "http://sync.invalid")
    monkeypatch.setattr(sync.shared_connection, "token", lambda: "fake")
    item = sync.register_local(source, "asset:imports|a.png", hashlib.sha256(PNG).hexdigest(),
                               len(PNG), "image", "user_a", "p")

    def call(*args):
        if lost == "lease":
            conn.execute("UPDATE asset_sync_outbox SET lease_token=NULL")
        elif lost == "account":
            monkeypatch.setattr(sync.active_account, "active_uid", lambda: "user_b")
        else:
            monkeypatch.setattr(sync.shared_connection, "token", lambda: "other")
        return dict(owner_uid="user_a", project_id="p", asset_content_id=item["asset_content_id"],
                    storage_id="s", root_revision="r", location_id="a"*32, state="ready",
                    file_path="asset-sync:"+"a"*32)

    monkeypatch.setattr(sync, "_json_call", call)
    changed = []
    assert sync.process_one(changed)
    assert not changed


def test_late_reverification_rejects_replaced_receipt(storage, monkeypatch):
    import hashlib
    import json
    from test_asset_sync import prep, upload
    conn, base = storage
    source = base / "local.png"
    source.write_bytes(PNG)
    monkeypatch.setattr(sync.active_account, "active_uid", lambda: "user_a")
    monkeypatch.setattr(sync.active_account, "account_key", lambda: "")
    monkeypatch.setattr(sync.shared_connection, "base_url", lambda: "http://sync.invalid")
    monkeypatch.setattr(sync.shared_connection, "token", lambda: "fake")
    sync.register_local(source, "asset:imports|a.png", hashlib.sha256(PNG).hexdigest(),
                        len(PNG), "image", "user_a", "p")
    receipt = upload(conn, base, prep(conn))
    conn.execute("UPDATE asset_sync_outbox SET state='ready',receipt_json=?,storage_id=?,root_revision=?",
                 (json.dumps(receipt), receipt["storage_id"], receipt["root_revision"]))

    def verify(origin, token, path, body):
        conn.execute("UPDATE asset_sync_outbox SET receipt_json='{}'")
        return {**body, "owner_uid": "user_a", "state": "deleted"}

    monkeypatch.setattr(sync, "_json_call", verify)
    changed = []
    assert sync.verify_one(changed) and not changed
    assert conn.execute("SELECT state FROM asset_sync_outbox").fetchone()[0] == "ready"
