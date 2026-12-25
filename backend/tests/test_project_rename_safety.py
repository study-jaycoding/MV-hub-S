"""프로젝트 이름 변경 1단계: 격리 DB·TestClient, 실제 서버/생성 호출 없음."""
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from threading import Event
from unittest.mock import patch

import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from app import active_account, config, db, deps, repo
from app.models import ProjectUpdate
from app.routers import _assets_access, assets, assets_metadata, generation, mcp_v2, projects
from app.services import asset_mounts
from app.usecases import project_names
from test_asset_graph_notes import insert_raw, board, memo


def test_graphnotes_project_move_and_owner_scoped_local_catchup(isolated):
    p = repo.create_project('Old')
    for owner in ('u1', 'u2'):
        insert_raw(json.dumps(board(memo(text=owner))), owner=owner, project='Old')
    update = {**p, 'name': 'New', 'former_names': ['Old']}
    assert repo.cache_projects([update], owner_uid='u1') == {}
    assert {(r['owner_uid'], r['project']) for r in rows('asset_graph_note')} == {('u1', 'New'), ('u2', 'Old')}
    # The definition is already current: the second owner's rows must still catch up.
    assert repo.cache_projects([update], owner_uid='u2') == {}
    assert {r['project'] for r in rows('asset_graph_note')} == {'New'}
    repo.update_project_identity(p['id'], name='Third')
    assert {r['project'] for r in rows('asset_graph_note')} == {'Third'}
    assert {r['owner_uid']: json.loads(r['data']) for r in rows('asset_graph_note')} == {
        owner: board(memo(text=owner)) for owner in ('u1', 'u2')}


def test_server_rename_moves_notes_of_local_note_owner_not_requester(isolated, monkeypatch):
    # 로컬 허브의 서버 이름 반영은 요청자 'me' 로 오지만, 노트는 계정 신원(user_*)으로 저장된다(배포판 이후 검토 12-05)
    monkeypatch.setattr(config, 'AUTH_ENABLED', False)
    monkeypatch.setattr(repo, 'get_my_uid', lambda: 'user_me')
    p = repo.create_project('Old')
    insert_raw(json.dumps(board(memo(text='mine'))), owner='user_me', project='Old')
    insert_raw(json.dumps(board(memo(text='other'))), owner='someone', project='Old')
    repo.set_asset_tags('Old', 'x.png', ['keep'], config.DEFAULT_WORKER_ID)
    assert project_names.cache_projects([{**p, 'name': 'New', 'former_names': ['Old']}], config.DEFAULT_WORKER_ID) == {}
    assert {(r['owner_uid'], r['project']) for r in rows('asset_graph_note')} == {('user_me', 'New'), ('someone', 'Old')}
    assert {(r['owner_uid'], r['project']) for r in rows('asset_meta')} == {(config.DEFAULT_WORKER_ID, 'New')}


@pytest.mark.parametrize('known_target', [False, True])
def test_graphnotes_rename_conflict_rolls_back_every_table(isolated, known_target):
    p = repo.create_project('Old')
    repo.set_asset_tags('Old', 'x.png', ['keep'], 'u1')
    insert_raw(json.dumps(board(memo(text='old'))), owner='u1', project='Old')
    insert_raw(json.dumps(board(memo(text='new'))), owner='u1', project='New')
    if known_target:
        with db.get_connection() as conn:
            conn.execute("INSERT INTO project_name_alias(name,project_id) VALUES('New',?)", (p['id'],))
    before = {t: rows(t) for t in ('project', 'project_name_alias', 'asset_meta', 'asset_graph_note')}
    with pytest.raises(repo.ProjectNameConflictError):
        repo.update_project_identity(p['id'], name='New')
    assert {t: rows(t) for t in before} == before
    assert p['id'] in repo.cache_projects([{**p, 'name': 'New', 'former_names': ['Old']}], owner_uid='u1')
    assert {t: rows(t) for t in before} == before


def test_graphnotes_equal_target_advances_revision_and_late_failure_rolls_back(isolated):
    p = repo.create_project('Old')
    raw = json.dumps(board(memo()))
    insert_raw(raw, owner='u1', project='Old', revision=2)
    insert_raw(raw, owner='u1', project='New', revision=7)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project_name_alias(name,project_id) VALUES('New',?)", (p['id'],))
        conn.execute("CREATE TRIGGER fail_graph_rename BEFORE UPDATE OF name ON project BEGIN SELECT RAISE(ABORT,'injected'); END")
    before = rows('asset_graph_note')
    with pytest.raises(repo.ProjectNameConflictError):
        repo.update_project_identity(p['id'], name='New')
    assert rows('asset_graph_note') == before
    with db.get_connection() as conn:
        conn.execute('DROP TRIGGER fail_graph_rename')
    repo.update_project_identity(p['id'], name='New')
    assert len(rows('asset_graph_note')) == 1
    assert rows('asset_graph_note')[0]['revision'] == 8


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content.db"))
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(active_account, "account_key", lambda: "")
    monkeypatch.setattr(assets, "ASSETS_ROOT", tmp_path / "internal")
    monkeypatch.setattr(assets, "_MOUNT_PATH_CACHE", {})
    monkeypatch.setattr(assets, "MANAGE_ENABLED", True)
    monkeypatch.setattr(assets, "AUTH_ENABLED", False)
    monkeypatch.setattr(_assets_access, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    db.flush_pool()
    db.init_db()
    yield tmp_path
    db.flush_pool()


def request(uid="u1"):
    result = Request({"type": "http", "method": "GET", "path": "/", "headers": [],
                      "client": ("127.0.0.1", 1234)})
    result.state.account = {"creator_uid": uid, "email": uid + "@example.test", "global_role": "member"}
    return result


def rows(table):
    with db.get_connection() as conn:
        return [dict(r) for r in conn.execute(f"SELECT * FROM {table}")]


def test_atomic_move_preserves_ids_read_max_and_fingerprint(isolated):
    p = repo.create_project("Old")
    repo.set_asset_tags("Old", "x.png", ["keep"], "u1")
    parent = repo.add_asset_comment("Old", "x.png", "u1", "first")
    child = repo.add_asset_comment("Old", "x.png", "u2", "reply", parent)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project_name_alias(name,project_id) VALUES('New',?)", (p["id"],))
        conn.executemany("INSERT INTO asset_comment_read VALUES('u1',?,'x.png',?)",
                         [("Old", "2026-11-20"), ("New", "2026-11-21")])
    repo.update_project_identity(p["id"], name="New")
    assert {r["id"] for r in rows("asset_comment")} == {parent, child}
    assert rows("asset_comment")[1]["parent_id"] == parent
    assert rows("asset_meta")[0]["project"] == "New"
    assert rows("asset_comment_read") == [{"worker_id": "u1", "project": "New", "path": "x.png", "read_at": "2026-11-21"}]


@pytest.mark.parametrize("known_target", [False, True])
def test_conflict_rolls_back_identity_aliases_and_every_row(isolated, known_target):
    p = repo.create_project("Old")
    repo.set_asset_tags("Old", "old.png", ["keep"], "u1")
    repo.add_asset_comment("Old", "old.png", "u1", "keep")
    with db.get_connection() as conn:
        conn.execute("INSERT INTO asset_meta(project,path,owner_uid,tags) VALUES('New',?,'u1','[\"other\"]')",
                     ("old.png" if known_target else "different.png",))
        if known_target:
            conn.execute("INSERT INTO project_name_alias(name,project_id) VALUES('New',?)", (p["id"],))
    before = {t: rows(t) for t in ("project", "project_name_alias", "asset_meta", "asset_comment")}
    with pytest.raises(repo.ProjectNameConflictError):
        repo.update_project_identity(p["id"], name="New", archived=True)
    assert {t: rows(t) for t in before} == before


def test_late_failure_rolls_back_moves_and_reservations(isolated):
    p = repo.create_project("Old")
    repo.set_asset_color("Old", "x.png", "red", "u1")
    with db.get_connection() as conn:
        conn.execute("CREATE TRIGGER fail_rename BEFORE UPDATE OF name ON project BEGIN SELECT RAISE(ABORT,'injected'); END")
    with pytest.raises(repo.ProjectNameConflictError):
        repo.update_project_identity(p["id"], name="New")
    assert rows("project_name_alias") == []
    assert rows("asset_meta")[0]["project"] == "Old"
    assert repo.get_project(p["id"])["name"] == "Old"


def test_legacy_case_and_space_metadata_move_with_name(isolated):
    p = repo.create_project("Old")
    with db.get_connection() as conn:
        conn.execute("INSERT INTO asset_meta(project,path,owner_uid,tags) VALUES(' old ','x.png','u1','[\"keep\"]')")
    repo.update_project_identity(p["id"], name="old")
    assert rows("asset_meta")[0]["project"] == "old"
    repo.update_project_identity(p["id"], name="Next")
    assert repo.get_asset_meta("Old", "u1")["x.png"]["tags"] == ["keep"]


def test_standalone_rename_protects_manual_metadata(isolated, monkeypatch):
    p = repo.create_project("Old")
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": "Old", "path": str(isolated / "offline"), "owner": "u1"}])
    repo.set_asset_tags("Old", "x.png", ["manual"], "u1", preserve_name=True)
    monkeypatch.setattr(projects, "require_global_cap", lambda *a: None)
    with pytest.raises(HTTPException) as caught:
        projects.update_project(p["id"], ProjectUpdate(name="New"), request())
    assert caught.value.status_code == 409
    assert repo.get_project(p["id"])["name"] == "Old"
    assert rows("asset_meta")[0]["project"] == "Old"


@pytest.mark.parametrize("write_first", [True, False])
@pytest.mark.parametrize("kind", ["tags", "source", "comment"])
def test_race_serializes_both_orders_without_old_rows(isolated, write_first, kind):
    p = repo.create_project("Old")
    entered, release, attempted = Event(), Event(), Event()
    write = {"tags": lambda: repo.set_asset_tags("Old", "x.png", ["keep"], "u1"),
             "source": lambda: repo.set_asset_source("Old", "x.png", "hero", True, "u1"),
             "comment": lambda: repo.add_asset_comment("Old", "x.png", "u1", "keep")}[kind]
    rename = lambda: repo.update_project_identity(p["id"], name="New")
    # Hold the first SQLite transaction at its first write; second begins on another connection.
    from contextlib import contextmanager
    original = db.get_connection
    @contextmanager
    def held():
        with original() as conn:
            def trace(sql):
                if sql == "BEGIN IMMEDIATE":
                    return
                if not entered.is_set() and conn.in_transaction:
                    entered.set()
                    assert release.wait(5)
            conn.set_trace_callback(trace)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)
    first, second = (write, rename) if write_first else (rename, write)
    module = "app.repo.assets.get_connection" if write_first else "app.repo.projects.get_connection"
    other_module = "app.repo.projects.get_connection" if write_first else "app.repo.assets.get_connection"
    @contextmanager
    def waiting():
        with original() as conn:
            conn.set_trace_callback(lambda sql: attempted.set() if sql == "BEGIN IMMEDIATE" else None)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)
    with ThreadPoolExecutor(max_workers=2) as pool:
        with patch(module, held), patch(other_module, waiting):
            one = pool.submit(first)
            assert entered.wait(5)
            two = pool.submit(second)
            try:
                assert attempted.wait(5)
                with pytest.raises(FutureTimeoutError):
                    two.result(timeout=0.1)
            finally:
                release.set()
            one.result(timeout=10)
            two.result(timeout=10)
    target = rows("asset_comment" if kind == "comment" else "asset_meta")
    assert len(target) == 1 and target[0]["project"] == "New"


@pytest.mark.parametrize("legacy", [False, True])
def test_schema_initialization_is_repeatable_and_preserves_legacy_meta(isolated, legacy):
    if legacy:
        with db.get_connection() as conn:
            conn.execute("DROP TABLE asset_meta")
            conn.execute("CREATE TABLE asset_meta(project TEXT,path TEXT,is_source INTEGER DEFAULT 0,source_name TEXT,tags TEXT,comment TEXT,color TEXT,PRIMARY KEY(project,path))")
            conn.execute("INSERT INTO asset_meta(project,path,tags) VALUES('Old','x.png','[\"keep\"]')")
    db.init_db()
    db.init_db()
    p = repo.create_project("Old")
    repo.update_project_identity(p["id"], name="New")
    assert repo.get_project_by_name("Old")["id"] == p["id"]
    if legacy:
        assert rows("asset_meta")[0]["tags"] == '["keep"]'
        assert rows("asset_meta")[0]["project"] == "New"


def test_local_catchup_preserves_partial_lists_and_other_owners(isolated):
    p = repo.create_project("A")
    q = repo.create_project("Other")
    for owner in ("u1", "u2"):
        repo.set_asset_tags("A", "x.png", [owner], owner)
        repo.add_asset_comment("A", "x.png", owner, owner, is_private=True)
        repo.mark_asset_comments_read(owner, "A", "x.png")
    repo.add_asset_comment("A", "x.png", "u1", "legacy shared")
    update = {**p, "name": "C", "former_names": ["A", "B"]}
    project_names.cache_projects([update], "u1")
    project_names.cache_projects([], "u1")
    project_names.cache_projects([update], "u1")
    project_names.cache_projects([{**update, "name": "D", "former_names": ["A", "B", "C"]}], "u1")
    assert repo.get_project(q["id"])
    assert {(r["owner_uid"], r["project"]) for r in rows("asset_meta")} == {("u1", "D"), ("u2", "A")}
    assert {(r["author"], r["project"]) for r in rows("asset_comment") if r["is_private"]} == {("u1", "D"), ("u2", "A")}
    assert next(r for r in rows("asset_comment") if not r["is_private"])["project"] == "A"
    assert {(r["worker_id"], r["project"]) for r in rows("asset_comment_read")} == {("u1", "D"), ("u2", "A")}
    assert repo.get_project_by_name("B")["id"] == p["id"]
    project_names.cache_projects([{k: v for k, v in update.items() if k != "former_names"} | {"name": "D"}], "u1")
    assert "B" in repo.get_project(p["id"])["former_names"]


@pytest.mark.parametrize("manual", ["A", "C"])
def test_local_manual_conflict_uses_registration_not_disk_and_retry(isolated, manual):
    p = repo.create_project("A")
    repo.set_asset_tags("A", "x.png", ["keep"], "u1")
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": manual, "path": str(isolated / "offline"), "owner": "u1"}])
    warnings = project_names.cache_projects([{**p, "name": "C", "former_names": ["A", "B"]}], "u1")
    assert "수동" in warnings[p["id"]]
    assert repo.get_project(p["id"])["name"] == "A" and not rows("project_name_alias")
    asset_mounts.save(asset_mounts.mounts_file(), [])
    project_names.cache_projects([{**p, "name": "C", "former_names": ["A", "B"]}], "u1")
    assert rows("asset_meta")[0]["project"] == "C"


def test_local_accounts_use_separate_databases(isolated, monkeypatch):
    p = repo.create_project("A")
    repo.set_asset_tags("A", "x.png", ["first"], "u1")
    first = isolated / "content.db"
    second = isolated / "second.db"
    db.init_db(second)
    monkeypatch.setenv("CONTENT_HUB_DB", str(second))
    repo.cache_projects([p], owner_uid="u2")
    repo.set_asset_tags("A", "x.png", ["second"], "u2")
    project_names.cache_projects([{**p, "name": "B", "former_names": ["A"]}], "u2")
    monkeypatch.setenv("CONTENT_HUB_DB", str(first))
    assert repo.get_project(p["id"])["name"] == "A"
    assert rows("asset_meta")[0]["tags"] == '["first"]'


@pytest.mark.parametrize("kwargs", [{}, {"owner_uid": None}], ids=["omitted", "none"])
def test_cache_without_owner_mirrors_definition_without_moving_name_data(isolated, kwargs):
    p = repo.create_project("A")
    for owner in ("u1", "u2"):
        repo.set_asset_tags("A", "x.png", [owner], owner)
        repo.add_asset_comment("A", "x.png", owner, owner, is_private=True)
        repo.mark_asset_comments_read(owner, "A", "x.png")
    repo.add_asset_comment("A", "x.png", "u1", "shared")
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project_name_alias(name,project_id) VALUES('Earlier',?)", (p["id"],))
        conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?)",
                     (f"project_name_pending:{p['id']}:u1", json.dumps(["A", "Earlier"])))
    before = {t: rows(t) for t in ("asset_meta", "asset_comment", "asset_comment_read",
                                  "project_name_alias", "app_setting")}
    root = str(isolated / "assets")
    assert repo.cache_projects([{**p, "name": "B", "former_names": ["A", "Earlier"],
                                 "asset_root_path": root}], manual_names=("A", "B"), **kwargs) == {}
    assert repo.get_project(p["id"])["name"] == "B"
    assert repo.get_project(p["id"])["asset_root_path"] == root
    assert {t: rows(t) for t in before} == before


@pytest.mark.parametrize("manual", ["A", "B"])
def test_completed_catchup_skips_manual_checks_without_pending_work(isolated, manual):
    p = repo.create_project("A")
    update = {**p, "name": "B", "former_names": ["A"]}
    assert project_names.cache_projects([update], "u1") == {}
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": manual, "path": str(isolated / "offline"), "owner": "u1"}])
    with patch("app.repo.projects._move_asset_names", side_effect=AssertionError("no pending rows or aliases")):
        assert project_names.cache_projects([update], "u1") == {}


def test_conflicted_project_keeps_retry_names_and_other_projects_progress(isolated):
    p, q = repo.create_project("A"), repo.create_project("Other")
    repo.set_asset_tags("A", "a.png", ["a"], "u1")
    repo.set_asset_tags("B", "b.png", ["b"], "u1")
    repo.set_asset_tags("Other", "q.png", ["q"], "u1")
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": "C", "path": str(isolated / "offline"), "owner": "u1"}])
    update = {**p, "name": "C", "former_names": ["A", "B"]}
    other = {**q, "name": "Other new", "former_names": ["Other"]}
    assert set(project_names.cache_projects([update, other], "u1")) == {p["id"]}
    assert repo.get_project(p["id"])["name"] == "A"
    assert repo.get_project(q["id"])["name"] == "Other new"
    assert not [r for r in rows("project_name_alias") if r["project_id"] == p["id"]]
    assert {(r["project"], r["tags"]) for r in rows("asset_meta")} == {("A", '["a"]'), ("B", '["b"]'), ("Other new", '["q"]')}
    asset_mounts.save(asset_mounts.mounts_file(), [])
    assert project_names.cache_projects([{k: v for k, v in update.items() if k != "former_names"}], "u1") == {}
    assert set(repo.get_asset_meta("C", "u1")) == {"a.png", "b.png"}
    assert repo.get_project_by_name("B")["id"] == p["id"]
    assert not [r for r in rows("app_setting") if r["key"].startswith("project_name_pending:")]


def test_orphan_target_conflict_is_local_warning_without_data_loss(isolated):
    p, q = repo.create_project("A"), repo.create_project("Other")
    repo.set_asset_tags("A", "a.png", ["keep"], "u1")
    repo.set_asset_tags("C", "orphan.png", ["orphan"], "u1")
    before = rows("asset_meta")
    warnings = project_names.cache_projects([{**p, "name": "C", "former_names": ["A"]}, q], "u1")
    assert "남은 자료" in warnings[p["id"]] and rows("asset_meta") == before
    assert repo.get_project(p["id"])["name"] == "A" and repo.get_project(q["id"])


def test_cache_savepoint_rolls_back_late_conflict_only_for_that_project(isolated, monkeypatch):
    from app.repo import projects as project_repo
    p, q = repo.create_project("A"), repo.create_project("Other")
    repo.set_asset_tags("A", "a.png", ["a"], "u1")
    repo.set_asset_tags("Other", "q.png", ["q"], "u1")
    move = project_repo._move_asset_names
    def conflict_after_move(conn, pid, *args, **kwargs):
        move(conn, pid, *args, **kwargs)
        if pid == p["id"]:
            raise repo.ProjectNameConflictError("late local conflict")
    monkeypatch.setattr(project_repo, "_move_asset_names", conflict_after_move)
    warnings = project_names.cache_projects([{**p, "name": "B"}, {**q, "name": "Other new"}], "u1")
    assert warnings == {p["id"]: "late local conflict"}
    assert {(r["project"], r["tags"]) for r in rows("asset_meta")} == {("A", '["a"]'), ("Other new", '["q"]')}
    assert repo.get_project(p["id"])["name"] == "A"
    assert repo.get_project(q["id"])["name"] == "Other new"


def test_project_list_assign_mcp_and_non_name_patch_survive_local_conflict(isolated, monkeypatch):
    from copy import deepcopy
    p, q = repo.create_project("A"), repo.create_project("Other")
    repo.set_asset_tags("A", "x.png", ["keep"], "u1")
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": "A", "path": str(isolated / "offline"), "owner": "u1"}])
    remote = {"projects": [{**p, "name": "B", "former_names": ["A"]}, {**q, "name": "Other new", "former_names": ["Other"]}]}
    monkeypatch.setattr(projects._proxy, "proxying", lambda: True)
    monkeypatch.setattr(projects._proxy, "proxy_get", lambda *a, **k: deepcopy(remote))
    monkeypatch.setattr(projects._proxy, "proxy_json", lambda method, *a, **k:
                        deepcopy(remote if method == "GET" else remote["projects"][0]))
    monkeypatch.setattr(projects, "drain_isolated_telemetry", lambda: None)
    monkeypatch.setattr(projects.asset_watcher, "unwatch", lambda *a: None)
    app = FastAPI()
    @app.middleware("http")
    async def actor(req, call_next):
        req.state.account = request().state.account
        return await call_next(req)
    app.include_router(projects.router)
    with TestClient(app) as client:
        listed = client.get("/api/projects")
        assert listed.status_code == 200, listed.text
        assert listed.json()["projects"][0]["local_sync_warning"]
        assert listed.json()["projects"][1]["name"] == "Other new"
        updated = client.patch(f"/api/projects/{p['id']}", json={"render_root_path": str(isolated / "render")})
        assert updated.status_code == 200, updated.text
        assert "서버 이름은 변경" not in updated.json()["local_sync_warning"]
        assigned = client.post("/api/projects/assign", json={"project_id": q["id"], "generation_ids": []})
        assert assigned.status_code == 200 and assigned.json()["ok"], assigned.text
        assert p["id"] in assigned.json()["local_sync_warnings"]
    monkeypatch.setattr(mcp_v2, "_internal", lambda *a: request())
    monkeypatch.setattr(mcp_v2, "_matches", lambda *a: True)
    assert [item["name"] for item in mcp_v2._projects(None, {"id": ""})] == ["B", "Other new"]
    assert repo.get_project(p["id"])["name"] == "A"
    assert repo.get_project(q["id"])["name"] == "Other new"


def test_http_project_name_conflict_returns_409(isolated, monkeypatch):
    def conflict(*args, **kwargs):
        raise repo.ProjectNameConflictError("test name conflict")
    monkeypatch.setattr(repo, "set_asset_tags", conflict)
    app = FastAPI()
    app.include_router(assets.router)
    with TestClient(app) as client:
        result = client.put("/api/assets/tags", json={"project": "P", "path": "x.png", "tags": ["keep"]})
    assert result.status_code == 409 and result.json()["detail"] == "test name conflict"


@pytest.mark.parametrize("invalid", [{"workspace": {"scope": "team", "id": "missing"}}, {"asset_root_path": r"..\bad"}])
def test_project_patch_invalid_workspace_or_asset_is_atomic(isolated, invalid):
    pid = repo.create_project("Old")["id"]
    before = repo.get_project(pid)
    body = ProjectUpdate(name="New", archived=True, render_root_path=r"D:\Render", **invalid)
    with pytest.raises(HTTPException) as exc:
        projects.update_project(pid, body, request())
    assert exc.value.status_code == 400
    assert repo.get_project(pid) == before


def test_project_patch_late_failure_rolls_back(isolated):
    pid = repo.create_project("Old")["id"]
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_registry(id, name) VALUES('ws','Workspace')")
        conn.execute("INSERT INTO asset_blob VALUES('cid','digest',5,'image',datetime('now'))")
        conn.execute("INSERT INTO asset_location(location_id,asset_content_id,owner_uid,project_id,storage_id,kind,path) "
                     "VALUES('loc','cid','u1',?,'s','local','p')", (pid,))
        conn.execute("INSERT INTO asset_sync_outbox(sync_id,asset_content_id,local_location_id,owner_uid,project_id,"
                     "account_key,state,storage_id,updated_at) VALUES('sync','cid','loc','u1',?,'acct','ready','s',0)", (pid,))
    tables = ("project", "project_name_alias", "asset_sync_outbox")
    before = [rows(table) for table in tables]
    req = request()
    body = ProjectUpdate(name="New", archived=True, render_root_path=" relative ", asset_root_path=r"\\server\share",
                         workspace={"scope": "team", "id": "ws"})
    with (patch("app.repo.projects._add_workspace_members_to_project", side_effect=RuntimeError("late")),
          patch.object(projects.asset_watcher, "unwatch") as unwatch,
          patch.object(projects, "journal_audit_event") as audit):
        with pytest.raises(RuntimeError, match="late"):
            projects.update_project(pid, body, req)
        assert [rows(table) for table in tables] == before
        assert not projects.team_changes(req)
        unwatch.assert_not_called()
        audit.assert_not_called()


def test_project_patch_without_target_does_not_notify(isolated):
    # 권한·존재 확인 직후에 다른 요청이 프로젝트를 없앤 경우.
    body = ProjectUpdate(name="New", render_root_path=r"D:\Render", workspace={"scope": "personal"})
    with (patch.object(repo, "get_project", side_effect=[{"id": "gone"}, None]),
          patch.object(projects.asset_watcher, "unwatch") as unwatch,
          patch.object(projects, "journal_audit_event") as audit):
        with pytest.raises(HTTPException) as exc:
            projects.update_project("gone", body, request())
        assert exc.value.status_code == 404
        unwatch.assert_not_called()
        audit.assert_not_called()


def test_project_patch_success_and_legacy_null(isolated):
    pid = repo.create_project("Old")["id"]
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_registry(id, name) VALUES('ws','Workspace')")
    repo.ensure_default_worker()
    gid = repo.create_local_generation({"model": "m", "prompt": "p", "project_id": pid}, "me")
    req = request()
    body = ProjectUpdate(name="New", render_root_path=" relative ", asset_root_path=r"\\server\share",
                         workspace={"scope": "team", "id": "ws", "name": "stale"})
    with patch.object(projects.asset_watcher, "unwatch"), patch("app.repo.manage_telemetry.mark_telemetry_dirty") as dirty:
        saved = projects.update_project(pid, body, req)
        assert (saved["name"], saved["render_root_path"], saved["workspace_name"]) == ("New", "relative", "Workspace")
        assert projects.team_changes(req) == {"team_changed"}
        assert rows("generation")[0]["workspace_id"] == "ws"
        dirty.assert_called_once_with([gid])
        assert projects.update_project(pid, ProjectUpdate(asset_root_path=None), req)["asset_root_path"] == r"\\server\share"
        projects.update_project(pid, ProjectUpdate(asset_root_path="", render_root_path=""), req)
        assert rows("project")[0]["asset_root_path"] is None and not repo.get_render_root(pid)


def test_proxy_patch_catches_up_immediately_and_reports_local_conflict(isolated, monkeypatch):
    p = repo.create_project("A")
    repo.set_asset_tags("A", "x.png", ["keep"], "u1")
    monkeypatch.setattr(projects._proxy, "proxying", lambda: True)
    monkeypatch.setattr(projects._proxy, "proxy_json", lambda *a, **k: {**p, "name": "B", "former_names": ["A"]})
    monkeypatch.setattr(projects.asset_watcher, "unwatch", lambda *a: None)
    result = projects.update_project(p["id"], ProjectUpdate(name="B"), request())
    assert result["name"] == "B" and rows("asset_meta")[0]["project"] == "B"
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": "C", "path": str(isolated / "offline"), "owner": "u1"}])
    monkeypatch.setattr(projects._proxy, "proxy_json", lambda *a, **k: {**p, "name": "C", "former_names": ["A", "B"]})
    result = projects.update_project(p["id"], ProjectUpdate(name="C"), request())
    assert "서버 이름은 변경됐지만" in result["local_sync_warning"]
    assert repo.get_project(p["id"])["name"] == "B"


@pytest.fixture
def renamed(isolated):
    from PIL import Image
    root = isolated / "media"
    root.mkdir()
    Image.new("RGB", (8, 8), "red").save(root / "x.png")
    p = repo.create_project("Old", asset_root_path=str(root))
    repo.update_project_identity(p["id"], name="New")
    return p, root


def test_old_tokens_file_thumb_tree_and_locate_keep_original_token(renamed, monkeypatch):
    p, root = renamed
    monkeypatch.setattr(assets.asset_watcher, "watch", lambda *a, **k: None)
    monkeypatch.setattr(assets, "_owner_mounts", lambda owner: [])
    app = FastAPI()
    app.include_router(assets.router)
    with TestClient(app) as client:
        assert client.get("/api/assets/file", params={"project": "Old", "path": "x.png"}).status_code == 200
        assert client.get("/api/assets/thumb", params={"project": "Old", "path": "x.png"}).status_code == 200
        tree = client.get("/api/assets/tree", params={"project": "Old"})
        assert tree.status_code == 200 and tree.json()["children"][0]["path"] == "x.png"
        token = "asset:Old|x.png"
        located = client.post("/api/assets/locate", json={"tokens": [token]})
        assert located.status_code == 200, located.text
        assert token in located.json()["open"]
        assert token not in located.json()["fixed"]
    info = assets.list_projects(request(), BackgroundTasks())
    assert info.projects == ["New"] and info.aliases == {"Old": "New"}


@pytest.mark.parametrize("state", ["archived", "deleted", "nonmember", "duplicate"])
def test_known_inaccessible_names_cannot_fall_back_to_installation(renamed, isolated, monkeypatch, state):
    p, root = renamed
    (assets.ASSETS_ROOT / "Old").mkdir(parents=True)
    if state == "archived":
        repo.update_project_identity(p["id"], archived=True)
    elif state == "deleted":
        repo.delete_project(p["id"])
    elif state == "nonmember":
        monkeypatch.setattr(assets, "AUTH_ENABLED", True)
    else:
        with db.get_connection() as conn:
            conn.execute("DROP INDEX idx_project_active_name")
            conn.execute("INSERT INTO project(id,name) VALUES('duplicate','New')")
    assert assets._safe_project_dir("Old", request()) is None
    monkeypatch.setattr(assets, "lookup_registry", lambda *args: pytest.fail("inaccessible project reached locate registry"))
    result = assets.locate_legacy_assets(assets.LocateIn(tokens=["asset:Old|x.png"]), request())
    assert result["fixed"] == [] and "asset:Old|x.png" in result["unresolved"]


def test_metadata_old_and_new_share_data_with_private_manual_boundary(renamed, isolated, monkeypatch):
    p, root = renamed
    app = FastAPI()
    @app.middleware("http")
    async def actor(req, call_next):
        req.state.account = request().state.account
        return await call_next(req)
    app.include_router(assets.router)
    with TestClient(app) as client:
        for endpoint, payload in (("tags", {"tags": ["keep"]}), ("color", {"color": "red"}),
                                  ("comment", {"comment": "personal"}), ("source", {"name": "hero", "is_source": True})):
            res = client.put("/api/assets/" + endpoint, json={"project": "Old", "path": "x.png", **payload})
            assert res.status_code == 200, res.text
        added = client.post("/api/assets/comments", json={"project": "Old", "path": "x.png", "text": "shared"})
        assert added.status_code == 200
        assert client.post("/api/assets/comments/read", json={"project": "Old", "path": "x.png"}).status_code == 200
        assert client.get("/api/assets/meta", params={"project": "Old"}).json() == client.get("/api/assets/meta", params={"project": "New"}).json()
        comments = client.get("/api/assets/comments", params={"project": "New", "path": "x.png"}).json()
        assert comments[0]["id"] == added.json()["id"]
    assert rows("asset_meta")[0]["project"] == "New"
    assert rows("asset_comment_read")[0]["project"] == "New"
    asset_mounts.save(asset_mounts.mounts_file(), [{"name": "Old", "path": str(isolated / "offline"), "owner": "u1"}])
    assets_metadata.asset_set_tags(assets_metadata.AssetTagsIn(project="Old", path="x.png", tags=["manual"]), request())
    assert repo.get_asset_meta("New", "u1")["x.png"]["tags"] == ["keep"]
    assert repo.get_asset_meta("Old", "u1", preserve_name=True)["x.png"]["tags"] == ["manual"]
    manual = assets_metadata.add_comment(assets_metadata.CommentAddIn(project="Old", path="x.png", text="private manual", private=True), request())
    listed = assets_metadata.list_comments(request(), project="Old", path="x.png")
    assert [c["id"] for c in listed] == [manual["id"]]
    assert manual["id"] not in [c["id"] for c in repo.list_asset_comments("New", "x.png", "u1")]
    assert assets.list_projects(request(), BackgroundTasks()).aliases == {}


@pytest.mark.parametrize("auth", [False, True])
def test_alias_access_follows_existing_auth_policy(renamed, monkeypatch, auth):
    p, root = renamed
    monkeypatch.setattr(_assets_access, "AUTH_ENABLED", auth)
    monkeypatch.setattr(deps, "AUTH_ENABLED", auth)
    if auth:
        with pytest.raises(HTTPException) as denied:
            _assets_access.require_asset_comment_access("Old", request(), write=True)
        assert denied.value.status_code == 403
        repo.set_project_roles(p["id"], "u1", ["creator"])
    _assets_access.require_asset_comment_access("Old", request(), write=True)
    repo.update_project_identity(p["id"], archived=True)
    if auth:
        with pytest.raises(HTTPException) as denied:
            _assets_access.require_asset_comment_access("Old", request(), write=False)
        assert denied.value.status_code == 403
    assert repo.get_project_by_name("Old") is None


def test_generation_sources_resolves_alias_without_rewriting_tokens(renamed, monkeypatch):
    repo.set_asset_source("New", "x.png", "hero", True, "u1")
    monkeypatch.setattr(generation, "_viewer_scope", lambda request: ("u1", True))
    output = generation.list_sources(request(), asset_project="Old")
    assert any(row["assets"][0]["source_url"] == "asset:New|x.png" for row in output)
