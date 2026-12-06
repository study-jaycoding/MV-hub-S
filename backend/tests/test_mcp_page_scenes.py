"""Page relations use scratch databases and never submit generation requests."""
import hashlib
import json
from contextlib import contextmanager
from types import SimpleNamespace
import pytest
from app import db
from app.repo import mcp_v2 as store
from app.routers import mcp_v2 as api
from test_mcp_persistent import local, configure, prepare


def test_canvas_task_reads_only_target_and_ancestors(local, monkeypatch):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    for i in range(100):
        put(client, f"unrelated-{i}")
    put(client, "grandparent")
    put(client, "parent", "grandparent")
    put(client, "child", "parent")
    statements = []
    original = store.get_connection

    @contextmanager
    def traced():
        with original() as conn:
            conn.set_trace_callback(statements.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(store, 'get_connection', traced)
    assert store.add_canvas_task(client, plan['id'], 'child', ['generation'])['status'] == 'pending'
    reads = [s for s in statements if s.startswith('SELECT') and 'FROM scene_backup' in s]
    assert len(reads) == 3
    assert all("AND scene_id=" in s for s in reads)
    assert statements.index('BEGIN IMMEDIATE') < statements.index(reads[0])


def put(client, scene_id, parent=None, *, workspace=None, copy=False, deleted=False, project="", owner=None, trash=None):
    data = {"id": scene_id, "name": scene_id, "cards": [], "edges": []}
    if parent:
        data["pageOf"] = {"parentId": parent}
    if workspace:
        data["workspace"] = {"id": workspace}
    if copy:
        data["backupForkOf"] = {"id": "original"}
    if trash is not None:
        data.update(trash)
    text = json.dumps(data)
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO scene_backup(owner_uid,project_id,scene_id,name,data,data_hash,deleted_at) VALUES(?,?,?,?,?,?,?)",
                     (owner or client["owner_uid"], project, scene_id, scene_id, text, hashlib.sha256(text.encode()).hexdigest(), "2026-12-01" if deleted else None))


@pytest.mark.parametrize("problem", ["missing", "deleted", "workspace", "bucket", "owner", "cycle"])
def test_task_rechecks_all_ancestors_under_write_lock(local, problem):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    put(client, "child", "parent")
    if problem != "missing":
        put(client, "parent", "child" if problem == "cycle" else None,
            workspace="other" if problem == "workspace" else None, deleted=problem == "deleted",
            project="other" if problem == "bucket" else "", owner="someone" if problem == "owner" else None)
    with pytest.raises(LookupError, match="page relation"):
        store.add_canvas_task(client, plan["id"], "child", ["generation"])
    assert store.canvas_tasks(client["owner_uid"], client["account_email"], {"scope": "personal"}) == []


@pytest.mark.parametrize("copy", [False, True])
def test_valid_child_and_independent_copy_are_allowed(local, copy):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    put(client, "parent")
    put(client, "child", "missing" if copy else "parent", copy=copy)
    assert store.add_canvas_task(client, plan["id"], "child", ["generation"])["status"] == "pending"
    rows = api._scenes(SimpleNamespace(owner=client["owner_uid"]), {"scope": "personal"})
    assert all("parent_id" in row for row in rows)
    assert next(row for row in rows if row["id"] == "child")["parent_id"] == (None if copy else "parent")


@pytest.mark.parametrize("mark", ["backupForkOf", "recoveredFrom", "localNotebookCopy"])
def test_common_copy_cases(mark):
    scene = {"id": "copy", "pageOf": {"parentId": "gone"}, mark: "upload_failed" if mark == "localNotebookCopy" else {"id": "old"}}
    assert store.page_relation({"copy": scene}, "copy") == (None, None)


@pytest.mark.parametrize("parent", ["__proto__", "constructor", "__defineGetter__", "__defineSetter__", "hasOwnProperty", "__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable", "toString", "toLocaleString", "valueOf", "", 0, None, {}, []])
def test_invalid_parent_id_is_top_level(parent):
    scene = {"id": "root", "pageOf": {"parentId": parent}}
    assert store.page_parent_id(scene) is None
    assert store.page_relation({"root": scene}, "root") == (None, None)


def test_common_depth_and_trim_cases():
    scenes = {str(i): {"id": str(i), "workspace": {"id": " x " if i % 2 else "x"}, **({"pageOf": {"parentId": str(i - 1)}} if i else {})} for i in range(10)}
    assert store.page_relation(scenes, "8") == ("7", None)
    assert store.page_relation(scenes, "9") == ("8", None)
    assert store.page_relation(scenes, "absent") == (None, None)
    scenes["0"]["workspace"] = {"id": "other"}
    assert store.page_relation(scenes, "9") == ("8", "workspace")


def test_imported_deep_page_can_submit_task(local):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    for i in range(10):
        put(client, str(i), str(i - 1) if i else None)
    assert store.add_canvas_task(client, plan["id"], "9", ["generation"])["status"] == "pending"


@pytest.mark.parametrize("target", ["child", "parent"])
@pytest.mark.parametrize("trash", [{"trashedAt": 1, "trashBatch": "batch", "trashRoot": "parent"}, {"trashBatch": None}])
def test_trash_is_hidden_and_cannot_receive_mcp_tasks(local, target, trash):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    put(client, "parent", trash=trash if target == "parent" else None)
    put(client, "child", "parent", trash=trash if target == "child" else None)
    put(client, "live")
    rows = api._scenes(SimpleNamespace(owner=client["owner_uid"]), {"scope": "personal"})
    assert "child" not in [row["id"] for row in rows]
    assert "live" in [row["id"] for row in rows]
    if target == "parent":
        assert "parent" not in [row["id"] for row in rows]
    with pytest.raises(LookupError, match="scene is gone"):
        store.add_canvas_task(client, plan["id"], "child", ["generation"])
    assert store.canvas_tasks(client["owner_uid"], client["account_email"], {"scope": "personal"}) == []


def test_copy_does_not_inherit_parent_trash_but_keeps_its_own_mark():
    parent = {"id": "parent", "trashBatch": "batch"}
    copy = {"id": "copy", "pageOf": {"parentId": "parent"}, "backupForkOf": {"id": "original"}}
    assert not store.scene_is_trashed({"parent": parent, "copy": copy}, "copy")
    copy["trashedAt"] = 1
    assert store.scene_is_trashed({"parent": parent, "copy": copy}, "copy")
