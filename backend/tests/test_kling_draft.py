"""Kling Draft — 격리 DB와 가짜 제출 경계만 사용한다."""
import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from app import db, repo
from app.models import GenRequestIn, RegenerateIn
from app.routers import gen_requests as routes
from app.services.seedance_draft import DraftFinishConflict, finish_params, fresh_params
from app.usecases.gen_requests import GenRequestCommand, repair_canvas_generation_links, submit_gen_request

MODEL = "kling_4_5_preview"
EMAIL = "artist@example.invalid"
WORKSPACE = {"scope": "personal", "id": None, "name": None}
DRAFT = {"resolution": "480p", "draft": True, "duration": 5, "prompt_mode": "director", "aspect_ratio": "16:9"}
FINISH = {"resolution": "1080p", "draft": False, "draft_job_id": "remote", "prompt_mode": "director", "aspect_ratio": "16:9"}


@pytest.fixture
def content(tmp_path, monkeypatch):
    path = tmp_path / "content.db"
    monkeypatch.setenv("CONTENT_HUB_DB", str(path))
    db.init_db(path)
    repo.ensure_default_worker()
    yield
    db.flush_pool()


def parent(model=MODEL, params=DRAFT):
    gid = repo.create_local_generation({
        "model": model, "prompt": "fixed", "params": params,
        "references": [{"file_path": "https://example.invalid/ref.png", "type": "image", "role": "@Image1"}],
    }, "me", creator_uid="artist", workspace=WORKSPACE)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done', job_id='remote' WHERE id=?", (gid,))
    return gid


def test_fresh_params():
    assert fresh_params(MODEL, {"resolution": "480p", "draft_job_id": "old"}) == {"resolution": "480p", "draft": True}
    assert fresh_params(MODEL, FINISH) == {"resolution": "1080p", "prompt_mode": "director", "aspect_ratio": "16:9"}


@pytest.mark.parametrize("params,expected", [
    ({"resolution": "480p"}, {"resolution": "480p", "draft": True}),
    ({"resolution": "1080p", "draft": True, "draft_job_id": "old"}, {"resolution": "1080p"}),
])
def test_old_app_create(content, params, expected):
    body = GenRequestIn(kind="create", workspace=WORKSPACE, create={"model": MODEL, "prompt": "fixed", "params": params})
    with patch.object(routes, "update_in_progress", return_value=False), \
         patch.object(routes, "_require_account", return_value={"email": EMAIL, "creator_uid": "artist"}), \
         patch.object(routes, "expected_account_differs", return_value=False), \
         patch.object(routes, "AUTH_ENABLED", False), \
         patch.object(routes, "_require_generation_deployment_open", AsyncMock()), \
         patch.object(routes, "schedule_telemetry_drain"), \
         patch.object(routes, "submit_gen_request", AsyncMock(return_value={"id": "placeholder"})) as submit:
        asyncio.run(routes.create_gen_request(body, SimpleNamespace()))
    assert submit.await_args.args[0].data["params"] == expected


def test_finish_recipe(content):
    gid = parent()
    child = repo.import_generation(gid, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    recipe = repo.gen_recipe(child)
    assert recipe["params"] == FINISH
    assert recipe["prompt"] == "fixed"
    assert recipe["references"][0]["file_path"] == "https://example.invalid/ref.png"
    assert repo.gen_recipe(gid)["params"] == DRAFT
    with pytest.raises(ValueError):
        finish_params(repo.get_generation(gid), "4k")


@pytest.mark.parametrize("resolution,status,expected", [("4k", "done", 422), ("1080p", "running", 409)])
def test_finish_rejected_before_submit(content, resolution, status, expected):
    gid = parent()
    body = GenRequestIn(kind="regenerate", source_gen_id=gid, workspace=WORKSPACE,
                        regenerate=RegenerateIn(finish_draft=True, finish_resolution=resolution))
    with patch.object(routes, "update_in_progress", return_value=False), \
         patch.object(routes, "_require_account", return_value={"email": EMAIL, "creator_uid": "artist"}), \
         patch.object(routes, "expected_account_differs", return_value=False), \
         patch.object(routes, "AUTH_ENABLED", False), \
         patch.object(routes, "_require_generation_deployment_open", AsyncMock()), \
         patch.object(routes, "require_view_generation"), \
         patch.object(routes.repo, "get_generation", return_value={**repo.get_generation(gid), "status": status}), \
         patch.object(routes, "submit_gen_request", AsyncMock()) as submit:
        with pytest.raises(HTTPException) as error:
            asyncio.run(routes.create_gen_request(body, SimpleNamespace()))
    assert error.value.status_code == expected
    assert error.value.headers["X-MVHub-Submission"] == "not-started"
    submit.assert_not_called()


@pytest.mark.parametrize("reserve", [False, True])
def test_concurrent_finish(content, reserve):
    gid = parent()
    ids = [repo.reserve_idempotent_gen_request(EMAIL, "artist", "regenerate", key, {})["gen_id"]
           if reserve else None for key in ("one", "two")]
    barrier = Barrier(2)

    def finish(child):
        barrier.wait(timeout=5)
        try:
            return repo.import_generation(gid, "me", creator_uid="artist", workspace=WORKSPACE,
                                          generation_id=child, finish_draft=True)
        except DraftFinishConflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(finish, ids)).count(None) == 1


def test_orphan_child_blocks_finish(content):
    # 완성 요청 기록이 없는 옛 자식도 같은 원격 작업의 예약이다.
    child = parent(params=FINISH)
    from app.repo.generations import _reserve_draft_finish
    with db.get_connection() as conn, pytest.raises(DraftFinishConflict) as error:
        _reserve_draft_finish(conn, "artist", "remote", "1080p", "next")
    assert error.value.generation_id == child


def regenerate(gid, target=None):
    cmd = GenRequestCommand(kind="regenerate", email=EMAIL, creator_uid="artist", worker_id="me",
                            source_gen_id=gid, workspace=WORKSPACE, regenerate=RegenerateIn(model=target))
    with patch("app.usecases.gen_requests.MANAGE_ENABLED", False), \
         patch("app.usecases.gen_requests.agent_signals.signal"), \
         patch("app.usecases.gen_requests.journal_generation_event"), \
         patch("app.usecases.gen_requests._schedule_request_estimate"):
        return asyncio.run(submit_gen_request(cmd))


def submitted_params(gid):
    with db.get_connection() as conn:
        row = conn.execute("SELECT payload FROM gen_request WHERE gen_id=? AND status='pending'", (gid,)).fetchone()
    return json.loads(row["payload"])["params"]


@pytest.mark.parametrize("source,target", [("other", MODEL), (MODEL, "other")])
def test_regenerate_model_change(content, source, target):
    gid = parent(source, DRAFT if source == MODEL else {"resolution": "480p"})
    child = regenerate(gid, target)
    expected = True if target == MODEL else None
    assert child["params"].get("draft") is expected
    assert repo.claim_pending_requests(EMAIL, workspace_capable=True)[0]["params"].get("draft") is expected


@pytest.mark.parametrize("model", [MODEL, "seedance_2_5"])
def test_regenerate_finished_card_keeps_duration(content, model):
    original = parent(model, {**DRAFT, "duration": 10})
    finished = repo.import_generation(original, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done', job_id='completed' WHERE id=?", (finished,))
    child = regenerate(finished)
    expected = {"resolution": "1080p", "duration": 10, "prompt_mode": "director", "aspect_ratio": "16:9"}
    assert submitted_params(child["id"]) == child["params"] == expected
    assert repo.gen_recipe(finished)["params"] == (FINISH if model == MODEL else {**FINISH, "duration": 10})


@pytest.mark.parametrize("case", ["missing", "other_owner", "other_model", "not_draft", "ambiguous", "already_set"])
def test_regenerate_does_not_guess_or_replace_duration(content, case):
    if case != "missing":
        gid = parent("seedance_2_5" if case == "other_model" else MODEL,
                     {**DRAFT, "draft": case != "not_draft"})
        if case == "other_owner":
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET creator_uid='other' WHERE id=?", (gid,))
        elif case == "ambiguous":
            parent(params={**DRAFT, "duration": 9})
    params = {**FINISH, "duration": 7} if case == "already_set" else FINISH
    finished = parent(params=params)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET job_id='completed' WHERE id=?", (finished,))
    child = regenerate(finished)
    assert submitted_params(child["id"]) == fresh_params(MODEL, params)


def test_canvas_repair_keeps_regenerated_duration(content):
    original = parent()
    finished = repo.import_generation(original, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done', job_id='completed' WHERE id=?", (finished,))
    link = {"generation_id": "generation_1234567890", "attempt_id": "attempt_1234567890",
            "scene_id": "canvas", "card_id": "card"}
    contract = {"kind": "regenerate", "worker_id": "me", "source_gen_id": finished, "workspace": WORKSPACE,
                "create": None, "regenerate": RegenerateIn(model=MODEL).model_dump()}
    child = link["generation_id"]
    repo.reserve_canvas_gen_request(EMAIL, "artist", child, "regenerate", link, contract)
    repo.import_generation(finished, "me", creator_uid="artist", workspace=WORKSPACE, generation_id=child)
    with patch("app.usecases.gen_requests.agent_signals.signal"):
        repair_canvas_generation_links(EMAIL, "artist", [link])
    assert submitted_params(child) == repo.gen_recipe(child)["params"] == {
        "resolution": "1080p", "duration": 5, "prompt_mode": "director", "aspect_ratio": "16:9"}


@pytest.mark.parametrize("params,key,bad", [
    (DRAFT, "draft", False), (DRAFT, "resolution", "1080p"), (FINISH, "draft", True),
    (FINISH, "draft_job_id", "different"), (FINISH, "resolution", "4k"),
])
def test_begin_checks_fingerprint(content, params, key, bad):
    gid = repo.create_local_generation({"prompt": "p", "model": MODEL, "params": params}, "me")
    rid = repo.create_gen_request(EMAIL, "artist", gid, "create", {"model": MODEL, "params": params})
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET status='claimed', lease_owner='agent', "
                     "lease_expires_at=datetime('now','+5 minutes') WHERE id=?", (rid,))
    assert repo.begin_request_submission(rid, EMAIL, "agent", {"params": {**params, key: bad}}) is None
    assert repo.begin_request_submission(rid, EMAIL, "agent", {"params": params})["transitioned"]


def test_unreachable_supersedes_recent_no_match(content):
    gid = repo.create_local_generation({"prompt": "p", "model": MODEL, "params": FINISH}, "me")
    rid = repo.create_gen_request(EMAIL, "artist", gid, "regenerate", {"model": MODEL, "params": FINISH})
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET status='recovery_required', submission_fingerprint='{}' WHERE id=?", (rid,))
    assert repo.record_recovery_probe_result(rid, EMAIL, "no_match", 0)["outcome"] == "no_match"
    assert repo.record_recovery_probe_result(rid, EMAIL, "unreachable", 0)["outcome"] == "unreachable"
    assert repo.record_recovery_probe_result(rid, EMAIL, "no_match", 0)["outcome"] == "unreachable"
    assert repo.prepare_recovery_requeue(rid, EMAIL)["status"] == "probe_unreachable"
