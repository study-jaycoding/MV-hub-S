"""수정 원본 표식 — 합성 DB, 실행 작업자·공유 서버 없이 검증."""
import asyncio
import json
import sqlite3
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app import config, db, deps, repo
from app.models import EditHistoryOut, GenerationCreate, GenRequestIn, ShareCommandIn
from app.repo import trash
from app.routers import gen_requests, generation, publish
from app.services import share_commands
from app.usecases import gen_requests as requests


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    path = tmp_path / "content_hub.db"
    monkeypatch.setenv("CONTENT_HUB_DB", str(path))
    monkeypatch.setattr(config, "MANAGE_ENABLED", False)
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    yield path
    db.flush_pool()


def seed(*ids, uid="user_a", project=None):
    with db.get_connection() as conn:
        conn.executemany(
            "INSERT INTO generation(id,worker_id,creator_uid,prompt,status,created_at,project_id,job_id) "
            "VALUES(?,'me',?,?,'done','2026-12-01 00:00:00',?,?)",
            [(gid, uid, gid, project, "job-" + gid) for gid in ids],
        )


def edges():
    with db.get_connection() as conn:
        return {tuple(r) for r in conn.execute(
            "SELECT parent_gen_id, child_gen_id, relation, is_edit FROM history")}


def link(parent, child):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO history(id,parent_gen_id,child_gen_id,relation,is_edit) "
                     "VALUES(?,?,?,'reference',1)", (uuid4().hex, parent, child))


def request():
    req = Request({"type": "http", "method": "GET", "path": "/", "headers": []})
    req.state.account = {"email": "a@example.com", "creator_uid": "user_a", "global_roles": []}
    return req


def create(source, *refs):
    return dict(prompt="고침", model="model", edit_source_gen_id=source, references=[
        dict(file_path=f"/media/{i}.png", role=f"@Image{i+1}", source_gen_id=r)
        for i, r in enumerate(refs)])


def test_old_history_migrates_twice_and_one_edit_per_child():
    seed("a", "b", "c")
    repo.add_history_edge("a", "c", "reference")
    with db.get_connection() as conn:
        conn.execute("DROP INDEX idx_history_edit_parent")
        conn.execute("ALTER TABLE history DROP COLUMN is_edit")
    db.init_db()
    db.init_db()
    assert edges() == {("a", "c", "reference", 0)}
    link("b", "c")
    with pytest.raises(sqlite3.IntegrityError):
        link("c", "c")


def test_local_job_alias_multiple_refs_and_remote_only():
    seed("a", "b")
    for gid, source in (("edited", "job-a"), ("ordinary", None), ("remote", "missing")):
        repo.create_local_generation(create(source, source or "a", "b"), "me", "user_a", generation_id=gid)
    assert edges() == {
        ("a", "edited", "reference", 1), ("b", "edited", "reference", 0),
        ("a", "ordinary", "reference", 0), ("b", "ordinary", "reference", 0),
        ("b", "remote", "reference", 0),
    }
    assert "edit_source_gen_id" not in repo.gen_recipe("edited")
    assert len(repo.get_history("edited")["materials"]) == 2


@pytest.mark.parametrize("source", ["", "  ", "wrong"])
def test_mismatch_is_422_before_queue(source):
    app = FastAPI()
    app.include_router(gen_requests.router)
    with TestClient(app) as client:
        response = client.post(next(r.path for r in app.routes if r.name == "create_gen_request"),
                               json={"kind": "create", "create": create(source, "a")})
    assert response.status_code == 422
    with db.get_connection() as conn:
        assert conn.execute("SELECT count(*) FROM gen_request").fetchone()[0] == 0


@pytest.mark.parametrize("canvas", [False, True])
@pytest.mark.parametrize("edit", [False, True])
def test_old_and_edit_reservations_retry(canvas, edit):
    seed("a")
    options = ({"canvas_link": dict(attempt_id=uuid4().hex, generation_id=uuid4().hex,
                                    scene_id="scene", card_id="card")} if canvas else {"idempotency_key": str(uuid4())})
    body = GenRequestIn(kind="create", workspace={"scope": "personal"},
                        create=GenerationCreate(**create("a" if edit else None, "a")), **options)
    with patch.object(requests, "MANAGE_ENABLED", False), patch.object(requests.agent_signals, "signal"), \
            patch.object(requests, "journal_generation_event"), patch.object(gen_requests, "schedule_telemetry_drain"), \
            patch.object(gen_requests.cli_bridge, "validate_media_submission"):
        first = asyncio.run(gen_requests.create_gen_request(body, request()))
        second = asyncio.run(gen_requests.create_gen_request(body, request()))
    assert first["id"] == second["id"]
    assert edges() == {("a", first["id"], "reference", int(edit))}
    with db.get_connection() as conn:
        payload = json.loads(conn.execute("SELECT payload FROM gen_request").fetchone()[0])
    contract = payload.pop("_canvas_contract" if canvas else "_idempotency_contract")
    assert "edit_source_gen_id" not in payload
    assert "edit_state" not in contract["create"] and "edit_state_sha256" not in contract["create"]
    if edit:
        assert contract["create"]["edit_source_gen_id"] == "a"
    else:
        assert "edit_source_gen_id" not in contract["create"]


def test_edit_source_denied_returns_404_not_started_and_drops_canvas_reservation(monkeypatch):
    seed("private", uid="user_b")
    monkeypatch.setattr(gen_requests, "AUTH_ENABLED", True)
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,password_hash,creator_uid,status) "
                     "VALUES('a@example.com','x','user_a','approved')")
    app = FastAPI()
    app.include_router(gen_requests.router)

    @app.middleware("http")
    async def logged_in(req, call_next):
        req.state.account = repo.get_account("a@example.com")
        return await call_next(req)

    link = dict(attempt_id=uuid4().hex, generation_id=uuid4().hex, scene_id="scene", card_id="card")
    with TestClient(app) as client, patch.object(gen_requests.cli_bridge, "validate_media_submission"), \
            patch.object(repo, "delete_canvas_gen_request_reservation",
                         wraps=repo.delete_canvas_gen_request_reservation) as drop:
        response = client.post(next(r.path for r in app.routes if r.name == "create_gen_request"),
                               json={"kind": "create", "workspace": {"scope": "personal"},
                                     "create": create("private", "private"), "canvas_link": link})
    assert response.status_code == 404
    assert response.headers["X-MVHub-Submission"] == "not-started"
    drop.assert_called_once_with("a@example.com", link["attempt_id"], link["generation_id"])
    with db.get_connection() as conn:
        assert not conn.execute("SELECT 1 FROM gen_request WHERE canvas_attempt_id=?", (link["attempt_id"],)).fetchone()
    assert repo.get_generation(link["generation_id"]) is None


def test_detail_permissions_and_hidden_parent(monkeypatch):
    monkeypatch.setattr(generation, "AUTH_ENABLED", True)
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name,kind) VALUES('p','P','team'),('q','Q','team')")
        conn.execute("INSERT INTO project_member(project_id,creator_uid,project_role) VALUES('p','user_a','creator')")
    seed("hidden-root", uid="user_b", project="q")
    seed("shared", "private", uid="user_b", project="p")
    seed("visible")
    with db.get_connection() as conn:
        for gid in ("hidden-root", "shared"):
            conn.execute("INSERT INTO share(id,generation_id,shared_by,visibility) VALUES(?,?, 'me','team')",
                         (gid, gid))
    for gid in ("hidden-root", "private"):
        with pytest.raises(repo.EditSourceDenied):
            repo.create_local_generation(create(gid, gid), "me", "user_a", generation_id="denied")
    assert repo.get_generation("denied") is None
    link("hidden-root", "visible")
    link("visible", "private")
    link("visible", "shared")
    repo.create_local_generation(create("shared", "shared"), "me", "user_a", generation_id="mine")
    result = EditHistoryOut.model_validate(generation.get_edit_history(request(), generation.resolve_gen_ref("job-visible")))
    assert result.focus_id == "visible"
    assert {g.id for g in result.versions} == {"visible", "shared", "mine"}
    assert next(g for g in result.versions if g.id == "visible").parent_hidden
    assert "hidden-root" not in result.model_dump_json()
    with pytest.raises(HTTPException) as error:
        generation.get_edit_history(request(), generation.resolve_gen_ref("private"))
    assert error.value.status_code == 404


def test_order_branches_cycle_and_limit():
    seed("a", "c", "b", "d", "regular")
    link("a", "b")
    link("a", "c")
    link("b", "d")
    repo.add_history_edge("a", "regular", "reference")
    data = repo.get_edit_history("d", None, True)
    assert [v["id"] for v in data["versions"]] == list("abcd")
    assert not data["truncated"]
    link("d", "a")
    assert len(repo.get_edit_history("a", None, True)["versions"]) == 4
    ids = [f"x{i}" for i in range(210)]
    seed(*ids)
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO history(id,parent_gen_id,child_gen_id,relation,is_edit) "
                         "VALUES(?,'a',?,'reference',1)", [(gid, gid) for gid in ids])
    data = repo.get_edit_history("x209", None, True)
    assert data["truncated"] and len(data["versions"]) == 200
    assert "x209" in {v["id"] for v in data["versions"]}


@pytest.mark.parametrize("visible", [True, False])
def test_truncated_parent_visibility(visible):
    ids = [f"v{i}" for i in range(201)]
    seed(ids[0], uid="user_a" if visible else "user_b")
    seed(*ids[1:])
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO history(id,parent_gen_id,child_gen_id,relation,is_edit) "
                         "VALUES(?,?,?,'reference',1)", [(c, p, c) for p, c in zip(ids, ids[1:])])
    data = repo.get_edit_history(ids[-1], "user_a", False)
    assert data["truncated"] and {v["id"] for v in data["versions"]} == set(ids[1:])
    boundary = next(v for v in data["versions"] if v["id"] == ids[1])
    assert boundary["parent_hidden"] is not visible
    assert boundary["parent_gen_id"] == (ids[0] if visible else None)


def test_proxy_notice_and_protected_unlink(monkeypatch):
    monkeypatch.setattr(generation._proxy, "proxying", lambda: True)
    monkeypatch.setattr(generation._proxy, "proxy_get", lambda path, req: {"path": path})
    assert generation.get_edit_history(request(), generation.resolve_gen_ref("far")) == {
        "local_source": False, "path": "/api/generations/far/edit-history"}
    seed("a", "b")
    assert not repo.remove_history_edge("a", "b")
    repo.add_history_edge("a", "b", "derived")
    link("a", "b")
    ref = generation.resolve_gen_ref("b")
    assert generation.remove_history("a", request(), ref)["materials"][0]["id"] == "a"
    with pytest.raises(HTTPException) as error:
        generation.remove_history("a", request(), ref)
    assert error.value.status_code == 409
    assert edges() == {("a", "b", "reference", 1)}


def bundle(child="b", parent="a", marked=True):
    item = {"generation": {"id": "job-" + child, "creator_uid": "user_a", "prompt": child,
                           "status": "done", "workspace_scope": "unknown"}}
    edge = {"parent": "job-" + parent, "child": "job-" + child, "relation": "reference"}
    if marked:
        item["edit_source_gen_id"] = edge["parent"]
        edge["is_edit"] = 1
    return {"provider": {"uid": "user_a"}, "generations": [item], "history": [edge]}


@pytest.mark.parametrize("command", [False, True])
def test_share_child_before_parent_keeps_reference_until_child_reshared(monkeypatch, command):
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,password_hash,creator_uid,status) "
                     "VALUES('a@example.com','x','user_a','approved')")

    def send(data, revision=0):
        if not command:
            return repo.import_bundle_payload(data, author_uids={"user_a"})
        item = data["generations"][0]
        anchor = item["generation"]["id"]
        cmd = ShareCommandIn(operation_id=uuid4().hex, target_id=anchor, command_kind="publish_bundle",
                             workspace_scope="unknown", expected_revision=revision,
                             parameters={"item": item, "provider": data["provider"]}).as_command()
        result = publish.receive_published_bundle(publish.PublishBundleIn(bundle=data, commands=[cmd]), request())
        return result["command_results"][anchor]["current"]["share_revision"]

    revision = send(bundle())
    assert not edges()
    parent = bundle()
    parent["generations"] = bundle("a", marked=False)["generations"]
    send(parent)
    pid, cid = repo.resolve_local_id("job-a"), repo.resolve_local_id("job-b")
    assert edges() == {(pid, cid, "reference", 0)}
    send(bundle(), revision)
    assert edges() == {(pid, cid, "reference", 1)}


def test_share_old_upgrade_keep_blocked_cycle_and_other_parent():
    seed("a", "b", "c")
    seed("foreign", uid="user_b")
    def send(data):
        return repo.import_bundle_payload(data, author_uids={"user_a"})
    send(bundle(marked=False))
    assert edges() == {("a", "b", "reference", 0)}
    repo.import_bundle_payload(bundle("c"))
    ordinary = {("a", "c", "reference", 0)}
    assert edges() == ordinary | {("a", "b", "reference", 0)}
    assert send(bundle("foreign"))["blocked"] == 1
    send(bundle("b", "foreign"))
    # 옛 수신 경로처럼 양끝이 있으면 일반 참조는 남고 권한이 없으면 수정 표식만 거절된다.
    ordinary.update({("a", "foreign", "reference", 0), ("foreign", "b", "reference", 0)})
    assert edges() == ordinary | {("a", "b", "reference", 0)}
    send(bundle())
    send(bundle(marked=False))
    send(bundle("b", "c"))
    send(bundle("a", "b"))
    ordinary.update({("c", "b", "reference", 0), ("b", "a", "reference", 0)})
    assert edges() == ordinary | {("a", "b", "reference", 1)}
    exported = repo.export_bundle(gen_ids=["b"])
    assert exported["generations"][0]["edit_source_gen_id"] == "job-a"
    assert [e for e in exported["history"] if e["is_edit"]] == bundle()["history"]


def test_frozen_item_replay_without_history(monkeypatch):
    seed("a")
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,password_hash,creator_uid,status) "
                     "VALUES('a@example.com','x','user_a','approved')")
    data = bundle()
    command = ShareCommandIn(operation_id="replay", target_id="job-b", command_kind="publish_bundle",
                             workspace_scope="unknown", expected_revision=0,
                             parameters={"item": data["generations"][0], "provider": data["provider"]}).as_command()
    def receive(method, url, *, body, **kwargs):
        assert "history" not in body["bundle"]
        return 200, publish.receive_published_bundle(publish.PublishBundleIn(**body), request())
    for _ in range(2):
        share_commands.replay(SimpleNamespace(raw_request=receive), {"remote_command_json": json.dumps(command)}, "", "")
    assert edges() == {("a", repo.resolve_local_id("job-b"), "reference", 1)}


@pytest.mark.parametrize("transfer", [False, True])
@pytest.mark.parametrize("order", ["ab", "ba"])
def test_trash_both_ends(isolated, transfer, order):
    seed("a", "b")
    repo.add_history_edge("a", "b", "derived")
    link("a", "b")
    expected = edges()
    if transfer:
        trash.activate_transfer(isolated, storage_evidence="fixture", writer_evidence="fixture")
    for gid in "ab":
        assert trash.move_to_trash(gid)
    for gid in order:
        assert trash.restore_from_trash(gid)
    assert edges() == expected


def test_only_approved_reference_children_can_be_promoted():
    seed("a", "b")
    data = bundle()
    data["generations"].clear()
    repo.import_bundle_payload(data, author_uids={"user_a"})
    assert edges() == {("a", "b", "reference", 0)}
    data = bundle()
    data["generations"][0].pop("edit_source_gen_id")
    data["history"][0]["relation"] = "derived"
    repo.import_bundle_payload(data, author_uids={"user_a"})
    derived = {("a", "b", "derived", 0)}
    assert edges() == derived | {("a", "b", "reference", 0)}
    data["history"][0]["relation"] = "reference"
    repo.import_bundle_payload(data, author_uids={"user_a"}, command_handler=lambda *_: "unchanged")
    assert edges() == derived | {("a", "b", "reference", 0)}
    repo.import_bundle_payload(data, author_uids={"user_a"})
    assert edges() == derived | {("a", "b", "reference", 1)}


def test_edit_export_never_bridges_an_unshared_middle():
    seed("a", "b", "c")
    link("a", "b")
    link("b", "c")
    data = repo.export_bundle(gen_ids=["a", "c"])
    assert not any(edge["parent"] == "job-a" and edge["child"] == "job-c" for edge in data["history"])
    child = next(item for item in data["generations"] if item["generation"]["id"] == "job-c")
    assert child["edit_source_gen_id"] == "job-b"
