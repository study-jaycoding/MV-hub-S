"""로컬 수정 상태 계약. 합성 DB·메모리 HTTP만 사용한다."""
import hashlib
import json
import sqlite3
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import config, db, deps, repo
from app.repo import trash
from app.routers import auth, gen_requests, generation
from app.services import shared_connection
from app.usecases import gen_requests as flow


MARKER = "private-edit-text"
POINT = {"x": 10.5, "y": 20}
PEN = dict(kind="pen", erase=False, points=[POINT], color="#FA1212", size=5)
REGION = dict(kind="region", n=1, x=2, y=3, w=44, h=55,
              ops=[dict(id=8, kind="color", color="#345678"), dict(id=15, kind="edit", text="꽃")])
STATE = dict(v=1, kind="image", w=500, h=400, prompt=MARKER, items=[
    PEN, REGION, dict(kind="text", at=POINT, text="별", color="#abcdef", size=12, rot=-30),
    {"kind": "shape", "shape": "rect", "from": POINT, "to": {"x": 0, "y": 0}, "size": 1, "color": "#000000"},
])
URL = "/api/gen-requests"


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "hub.db"))
    monkeypatch.setattr(config, "MANAGE_ENABLED", False)
    monkeypatch.setattr(flow, "MANAGE_ENABLED", False)
    monkeypatch.setattr(flow, "_schedule_request_estimate", Mock())
    monkeypatch.setattr(flow.agent_signals, "signal", Mock())
    monkeypatch.setattr(flow, "journal_generation_event", Mock())
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", Mock())
    monkeypatch.setattr(gen_requests.cli_bridge, "validate_media_submission", AsyncMock())
    for module in (gen_requests, generation, deps):
        monkeypatch.setattr(module, "AUTH_ENABLED", True)
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,password_hash,creator_uid,status) VALUES('a@example.com','x','user_a','approved')")
        conn.execute("INSERT INTO generation(id,worker_id,creator_uid,prompt,status,job_id,sort_ts,origin) "
                     "VALUES('a','me','user_a','original','done','job-a',1,'local'),"
                     "('hidden','me','user_b','hidden','done','job-b',2,'local')")
    app = FastAPI()
    app.include_router(gen_requests.router)
    app.include_router(generation.router)

    @app.middleware("http")
    async def account(req, call_next):
        req.state.account = repo.get_account("a@example.com")
        return await call_next(req)

    with TestClient(app) as http:
        yield http
    db.flush_pool()


def body(state=STATE, source="a", **options):
    create = dict(model="nano_banana_3", prompt="public", params={"resolution": "2k"},
                  references=[dict(file_path="/media/frame.png", role="@Image1", source_gen_id=source)],
                  edit_source_gen_id=source, edit_state=state)
    return dict(kind="create", workspace={"scope": "personal"}, create=create, **options)


def rows(sql):
    with db.get_connection() as conn:
        return [tuple(r) for r in conn.execute(sql)]


def submit(client, data):
    response = client.post(URL, json=data)
    assert response.status_code == 201, response.text
    assert MARKER not in response.text
    return response.json()["id"]


def test_migration_twice(client):
    with db.get_connection() as conn:
        conn.execute("DROP TABLE edit_state")
    before = rows("SELECT * FROM generation ORDER BY id")
    for _ in range(2):
        db.init_db()
        assert rows("SELECT * FROM edit_state") == []
        assert rows("SELECT * FROM generation ORDER BY id") == before
        assert rows("PRAGMA integrity_check") == [("ok",)]


def test_legacy_edit_history_checks_remote_target_before_omitting_state(client, monkeypatch):
    target = dict(repo.get_generation("a"), id="remote", job_id="job-remote", parent_gen_id="derived")
    proxy = Mock(side_effect=[HTTPException(404, "Not Found"), {"target": target}])
    monkeypatch.setattr(generation._proxy, "proxying", lambda: True)
    monkeypatch.setattr(generation._proxy, "proxy_get", proxy)

    def edit(source):
        history = client.get(f"/api/generations/{source}/edit-history")
        data = body(source=source)
        if history.is_success and history.json().get("local_source") is False:
            del data["create"]["edit_state"]
        return history, submit(client, data)

    local, saved = edit("job-a")
    assert local.json()["local_source"] is True
    proxy.assert_not_called()
    remote, unsaved = edit("job-remote")
    assert remote.json()["local_source"] is False
    assert remote.json()["focus_id"] == "remote"
    assert [v["parent_gen_id"] for v in remote.json()["versions"]] == [None]
    assert [c.args[0] for c in proxy.call_args_list] == [
        "/api/generations/job-remote/edit-history", "/api/generations/job-remote/history"]
    assert rows("SELECT gen_id FROM edit_state") == [(saved,)]
    assert rows("SELECT child_gen_id FROM history WHERE is_edit=1") == [(saved,)]
    assert saved != unsaved and rows("SELECT count(*) FROM gen_request") == [(2,)]


@pytest.mark.parametrize("first, check, expected", [
    (403, None, 403), (404, HTTPException(403), 403), (404, HTTPException(404), 404),
    (404, {"target": {"id": "remote", "deleted": True}}, 404),
    (404, {"target": {"id": "other"}}, 404),
])
def test_legacy_edit_history_denied_or_missing(client, monkeypatch, first, check, expected):
    proxy = Mock(side_effect=[HTTPException(first), check])
    monkeypatch.setattr(generation._proxy, "proxying", lambda: True)
    monkeypatch.setattr(generation._proxy, "proxy_get", proxy)
    history = client.get("/api/generations/remote/edit-history")
    assert history.status_code == expected
    assert proxy.call_count == (1 if first == 403 else 2)
    assert client.post(URL, json=body(source="remote")).status_code == 404
    assert not rows("SELECT * FROM gen_request")


def test_atomic_create_and_rollback(client):
    child = submit(client, body())
    state = dict(STATE, model="nano_banana_3", params={"resolution": "2k"})
    assert client.get(f"/api/generations/{child}/edit-state").json() == {"state": state, "parent_gen_id": "a"}
    assert rows("SELECT parent_gen_id,child_gen_id,is_edit FROM history") == [("a", child, 1)]
    with db.get_connection() as conn:
        conn.execute("CREATE TRIGGER fail_state BEFORE INSERT ON edit_state BEGIN SELECT RAISE(ABORT,'rollback'); END")
    with pytest.raises(sqlite3.IntegrityError, match="rollback"):
        repo.create_local_generation(body()["create"], "me", "user_a", generation_id="failed", edit_state_json="{}")
    assert rows("SELECT count(*) FROM generation") == [(3,)]
    for table in ("history", "gen_reference", "edit_state", "gen_request"):
        assert rows(f"SELECT count(*) FROM {table}") == [(1,)]


def test_invalid_and_oversize_before_queue(client, monkeypatch):
    def reject(data, code="invalid_edit_state", status=422):
        response = client.post(URL, json=data)
        assert response.status_code == status
        assert response.headers["X-MVHub-Submission"] == "not-started"
        assert response.json() == {"detail": code}
        assert MARKER not in response.text

    for change in (dict(v=True), dict(v=2), dict(w=0), dict(h=0.5), dict(sheets=[]), dict(extractRegionN=2),
                   dict(items=[PEN] * 501), dict(items=[dict(PEN, points=[POINT] * 5001)]),
                   dict(items=[dict(PEN, points=[])]), dict(items=[dict(PEN, color="bad")]),
                   dict(items=[dict(REGION, ops=[dict(kind="x", id=1)])]), dict(items=[REGION, REGION]),
                   dict(items=[dict(PEN, size="nan")]), dict(items=[{"kind": "bad"}])):
        reject(body(dict(STATE, **change)))
    mismatch = body()
    mismatch["create"]["references"][0]["source_gen_id"] = "other"
    reject(mismatch)
    reject(body(source=None))
    large = body(dict(STATE, prompt="한" * 87000))
    large["create"]["params"]["large"] = "가" * 500
    reject(large, "edit_state_too_large")
    sheet = dict(timeSec=1, items=[PEN])
    video = body(dict(v=1, kind="video", w=320, h=240, frameTime=0, prompt=MARKER, sheets=[sheet, sheet]))
    video["create"]["references"] = [
        dict(type="video", role="video", file_path="movie", source_gen_id="a"),
        dict(type="image", role="image_references", file_path="frame", source_gen_id="a"),
        dict(type="image", role="image_references", file_path="extra"),
    ]
    reject(video)
    video["create"]["edit_state"]["sheets"] = [sheet, dict(sheet, timeSec=2)]
    reject(video)
    reject(body(source="gone"), "edit_source_not_found", 404)
    reject(body(source="hidden"), "edit_source_not_found", 404)
    assert "edit_state_v1" in auth.auth_config()["features"]
    with monkeypatch.context() as patch:
        patch.setattr(shared_connection, "is_shared_team_server", lambda: True)
        patch.setattr(auth, "is_shared_team_server", lambda: True)
        assert "edit_state_v1" not in auth.auth_config()["features"]
        reject(body(), "edit_state_local_only")
    assert not rows("SELECT * FROM gen_request")
    flow.agent_signals.signal.assert_not_called()
    video["create"]["edit_state"]["sheets"] = [sheet]
    submit(client, video)


@pytest.mark.parametrize("canvas", [False, True])
def test_retry_and_canvas_state_digest(client, canvas):
    opts = ({"canvas_link": dict(attempt_id=uuid4().hex, generation_id=uuid4().hex, scene_id="s", card_id="c")}
            if canvas else {"idempotency_key": str(uuid4())})
    child = submit(client, body(**opts))
    assert submit(client, body(dict(reversed(list(STATE.items()))), **opts)) == child
    assert client.post(URL, json=body(dict(STATE, prompt="changed"), **opts)).status_code == 409
    [(state,)] = rows("SELECT state FROM edit_state")
    [(payload,)] = rows("SELECT payload FROM gen_request")
    assert MARKER not in payload
    create = json.loads(payload)["_canvas_contract" if canvas else "_idempotency_contract"]["create"]
    assert "edit_state" not in create
    assert create["edit_state_sha256"] == hashlib.sha256(state.encode()).hexdigest()


def test_private_state_not_exported_or_claimed(client, monkeypatch):
    child = submit(client, body(idempotency_key=str(uuid4())))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET job_id='job-child',status='done' WHERE id=?", (child,))
    history = client.get(f"/api/generations/{child}/edit-history").json()
    assert {g["id"]: g["has_edit_state"] for g in history["versions"]} == {"a": False, child: True}
    claimed = repo.claim_pending_requests("a@example.com", workspace_capable=True)
    assert claimed and claimed[0]["gen_id"] == child
    exported = repo.export_bundle(gen_ids=[child])
    assert exported["generations"]
    for value in (exported, claimed, repo.gen_recipe(child), repo.list_generations(account_uid="user_a"),
                  repo.get_generation(child), history, flow._schedule_request_estimate.call_args.args,
                  gen_requests.cli_bridge.validate_media_submission.call_args.args):
        assert MARKER not in str(value) and "'edit_state'" not in str(value)
    monkeypatch.setattr(generation._proxy, "proxying", lambda: True)
    monkeypatch.setattr(generation._proxy, "proxy_get", Mock(side_effect=AssertionError))
    assert client.get("/api/generations/remote/edit-state").status_code == 404


def test_hidden_parent_and_trash_restore(client):
    child = submit(client, body())
    url = f"/api/generations/{child}/edit-state"
    before = client.get(url).json()
    assert before["state"]["prompt"] == MARKER
    for gid in ("a", child):
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET creator_uid='user_b' WHERE id=?", (gid,))
        assert client.get(url).status_code == 404
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET creator_uid='user_a' WHERE id=?", (gid,))
    assert trash.move_to_trash("a")
    assert rows("SELECT gen_id FROM edit_state") == [(child,)]
    assert client.get(url).status_code == 404
    assert trash.restore_from_trash("a")
    assert client.get(url).json() == before
    assert trash.move_to_trash(child)
    assert not rows("SELECT * FROM edit_state")
    assert trash.restore_from_trash(child)
    assert client.get(url).json() == before
