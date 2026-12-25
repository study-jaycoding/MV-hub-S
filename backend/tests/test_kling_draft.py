"""Kling Draft — 격리 DB와 가짜 제출 경계만 사용한다."""
import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException, Request

from app import db, repo
from app.models import GenRequestIn, RegenerateIn
from app.routers import gen_requests as routes
from app.services.seedance_draft import DraftFinishConflict, finish_params, fresh_params
from app.usecases.gen_requests import GenRequestCommand, repair_canvas_generation_links, submit_gen_request

MODEL = "kling_4_5_preview"
EMAIL = "artist@example.invalid"
WORKSPACE = {"scope": "personal", "id": None, "name": None}
DRAFT = {"resolution": "480p", "draft": True, "duration": 5, "prompt_mode": "director", "aspect_ratio": "16:9"}
FINISH = {"resolution": "1080p", "draft": False, "draft_job_id": "remote"}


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
    assert fresh_params(MODEL, FINISH) == {"resolution": "1080p"}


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


def test_finish_agent_fingerprint_is_accepted_and_recovers_unique_result(content):
    from test_agent_contracts import _kling_finish_submission, _load_agent

    agent = _load_agent()
    gid = repo.import_generation(parent(), "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    recipe = repo.gen_recipe(gid)
    rid = repo.create_gen_request(EMAIL, "artist", gid, "regenerate", recipe)
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET status='claimed', lease_owner='agent', "
                     "lease_expires_at=datetime('now','+5 minutes') WHERE id=?", (rid,))
    request, tracked, fingerprint, _ = _kling_finish_submission(agent, recipe["params"], recipe["prompt"])
    assert repo.begin_request_submission(rid, EMAIL, "agent", fingerprint)["transitioned"]
    with db.get_connection() as conn:
        row = conn.execute("SELECT submission_fingerprint FROM gen_request WHERE id=?", (rid,)).fetchone()
    probe = {"id": rid, "submission_started_at": "2026-12-18 00:00:00",
             "fingerprint": json.loads(row["submission_fingerprint"])}
    probe["submission_token"] = probe["fingerprint"].pop("submission_token")
    job = {"id": tracked["job_id"], "job_type": MODEL, "created_at": "2026-12-18T00:00:01Z",
           "params": {**FINISH, "aspect_ratio": "16:9", "duration": 3, "height": 1080, "width": 1920,
                      "medias": [], "prompt": request["prompt"], "prompt_mode": "director"}}
    with patch.object(agent, "_read_generate_json", return_value=[job]), \
         patch.object(agent, "_report_recovery_probe", return_value={"outcome": "unique", "job_id": job["id"]}) as report, \
         patch.object(agent, "_anchor") as anchor:
        agent.recovery_probe_pass("hub", "token", "fake", prefetched=(200, {"requests": [probe]}))
    report.assert_called_once_with("hub", "token", rid, "unique", 1, job["id"], submission_token=probe["submission_token"])
    anchor.assert_called_once()
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET job_id=? WHERE id=?", (job["id"], gid))
    assert repo.record_reference_observation(rid, job, account_email=EMAIL)["status"] == "matched"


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
    assert repo.gen_recipe(finished)["params"] == (FINISH if model == MODEL else {**DRAFT, **FINISH, "duration": 10})


@pytest.mark.parametrize("canvas", [False, True])
def test_completed_finish_reuses_synced_options_after_draft_deletion(content, canvas):
    from app.repo.generation_delete import delete_generation_rows

    original = parent()
    finished = repo.import_generation(original, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    synced = {**FINISH, "duration": 3, "aspect_ratio": "16:9", "prompt_mode": "director"}
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done', job_id='completed', params=? WHERE id=?",
                     (json.dumps(synced), finished))
    if canvas:
        # 자식 저장과 캔버스 복구 사이에 원본만 사라진 경우를 따로 검증한다.
        child = "generation_1234567890"
        link = {"generation_id": child, "attempt_id": "attempt_1234567890",
                "scene_id": "canvas", "card_id": "card"}
        contract = {"kind": "regenerate", "source_gen_id": finished, "regenerate": {}}
        repo.reserve_canvas_gen_request(EMAIL, "artist", child, "regenerate", link, contract)
        repo.import_generation(finished, "me", creator_uid="artist", workspace=WORKSPACE, generation_id=child)
    with db.get_connection() as conn:
        delete_generation_rows(conn, original)
    assert not repo.get_generation(original)
    if canvas:
        with patch("app.usecases.gen_requests.agent_signals.signal"):
            repair_canvas_generation_links(EMAIL, "artist", [link])
        assert repo.get_generation(child)["status"] == "pending"
    else:
        child = regenerate(finished)["id"]
    assert submitted_params(child) == repo.gen_recipe(child)["params"] == {
        "resolution": "1080p", "duration": 3, "aspect_ratio": "16:9", "prompt_mode": "director"}


@pytest.mark.parametrize("existing", [{}, {"duration": 7}])
def test_regenerate_failed_finish_restores_only_missing_options(content, existing):
    parent(params={**DRAFT, "generate_audio": False})
    finished = parent(params={**FINISH, **existing})
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='failed', job_id=NULL WHERE id=?", (finished,))
    child = regenerate(finished)
    assert submitted_params(child["id"]) == child["params"] == {
        "resolution": "1080p", "duration": 5, "aspect_ratio": "16:9", "prompt_mode": "director",
        "generate_audio": False, **existing}


@pytest.mark.parametrize("case", ["missing", "other_owner", "other_model", "not_draft", "ambiguous"])
def test_regenerate_without_unique_draft_is_not_started(content, case):
    if case != "missing":
        gid = parent("seedance_2_5" if case == "other_model" else MODEL,
                     {**DRAFT, "draft": case != "not_draft"})
        if case == "other_owner":
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET creator_uid='other' WHERE id=?", (gid,))
        elif case == "ambiguous":
            parent(params={**DRAFT, "duration": 9})
    finished = parent(params=FINISH)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='failed', job_id=NULL WHERE id=?", (finished,))
    body = GenRequestIn(kind="regenerate", source_gen_id=finished, workspace=WORKSPACE)
    with patch.object(routes, "update_in_progress", return_value=False), \
         patch.object(routes, "_require_account", return_value={"email": EMAIL, "creator_uid": "artist"}), \
         patch.object(routes, "expected_account_differs", return_value=False), \
         patch.object(routes, "AUTH_ENABLED", False), patch.object(routes, "require_view_generation"), \
         patch.object(routes, "_require_generation_deployment_open", AsyncMock()), \
         patch.object(routes, "schedule_telemetry_drain"), \
         patch("app.usecases.gen_requests.MANAGE_ENABLED", False), \
         patch("app.usecases.gen_requests.agent_signals.signal"), \
         patch("app.usecases.gen_requests.journal_generation_event"), \
         patch("app.usecases.gen_requests._schedule_request_estimate"), pytest.raises(HTTPException) as error:
        asyncio.run(routes.create_gen_request(body, SimpleNamespace()))
    assert error.value.status_code == 409
    assert error.value.headers["X-MVHub-Submission"] == "not-started"
    with db.get_connection() as conn:
        assert not conn.execute("SELECT 1 FROM gen_request WHERE status='pending'").fetchone()


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("reserved", [False, True])
def test_canvas_repair_requires_original_draft_options(content, missing, reserved):
    original = parent()
    finished = repo.import_generation(original, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='failed', job_id=NULL, params=? WHERE id=?", (json.dumps(FINISH), finished))
    link = {"generation_id": "generation_1234567890", "attempt_id": "attempt_1234567890",
            "scene_id": "canvas", "card_id": "card"}
    contract = {"kind": "regenerate", "worker_id": "me", "source_gen_id": finished, "workspace": WORKSPACE,
                "create": None, "regenerate": RegenerateIn(model=MODEL).model_dump()}
    child = link["generation_id"]
    if reserved:
        repo.reserve_canvas_gen_request(EMAIL, "artist", child, "regenerate", link, contract)
    repo.import_generation(finished, "me", creator_uid="artist", workspace=WORKSPACE, generation_id=child)
    with db.get_connection() as conn:
        # 이전 버전이 옵션 복원 전에 남긴 자식으로 복구한다.
        conn.execute("UPDATE generation SET params=? WHERE id=?", (json.dumps({"resolution": "1080p"}), child))
        if missing:
            conn.execute("UPDATE generation SET job_id=NULL WHERE id=?", (original,))
    with patch("app.usecases.gen_requests.agent_signals.signal"):
        repair_canvas_generation_links(EMAIL, "artist", [link])
    if missing:
        assert repo.get_generation(child)["status"] == "failed"
        assert not repo.claim_pending_requests(EMAIL, workspace_capable=True)
        return
    assert submitted_params(child) == repo.gen_recipe(child)["params"] == {
        "resolution": "1080p", "duration": 5, "prompt_mode": "director", "aspect_ratio": "16:9"}


@pytest.mark.parametrize("canvas", [False, True])
def test_reserved_regenerate_retry_restores_options_before_activation(content, canvas):
    parent()
    finished = parent(params=FINISH)
    contract = {"kind": "regenerate", "source_gen_id": finished, "regenerate": {}}
    key = "attempt_1234567890"
    if canvas:
        child = "generation_1234567890"
        link = {"generation_id": child, "attempt_id": key, "scene_id": "canvas", "card_id": "card"}
        repo.reserve_canvas_gen_request(EMAIL, "artist", child, "regenerate", link, contract)
        activate = repo.activate_canvas_gen_request
    else:
        child = repo.reserve_idempotent_gen_request(EMAIL, "artist", "regenerate", key, contract)["gen_id"]
        activate = repo.activate_idempotent_gen_request
    repo.import_generation(finished, "me", creator_uid="artist", workspace=WORKSPACE, generation_id=child)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET params=? WHERE id=?", (json.dumps({"resolution": "1080p"}), child))
    payload = {**repo.gen_recipe(child), "source_gen_id": finished}
    assert activate(EMAIL, key, child, payload, contract)["activated"]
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


OLD_CAPS = "workspace,submission-stage,asset-content,media-v2,audio-models-v1,video-voice-v1"


def _agent_routes():
    from contextlib import ExitStack
    stack = ExitStack()
    stack.enter_context(patch.object(routes, "_require_account", return_value={"email": EMAIL, "creator_uid": "artist"}))
    stack.enter_context(patch.object(routes, "realtime_scope", return_value="acct:" + EMAIL))
    stack.enter_context(patch.object(routes, "schedule_telemetry_drain"))
    stack.enter_context(patch.object(routes.manager, "broadcast", new_callable=AsyncMock))
    return stack


def test_kling_requests_need_kling_agent_capability(content):
    """배포 1218d 리뷰 B-01·F-02 — kling-45-v2 를 알리지 않는 에이전트는 Kling 4.5 요청을 대기 확인·집기에서 못 보고,
    begin 에서도 409. 다른 모델 요청은 그대로 받는다."""
    payload = {"model": MODEL, "prompt": "fixed", "params": {"resolution": "1080p", "duration": 5}}  # Draft 는 begin 에 지문이 따로 필요하다
    rid = repo.create_gen_request(EMAIL, "artist", repo.create_local_generation(payload, "me", creator_uid="artist"), "create", payload)
    request = Request({"type": "http", "headers": [(b"x-mvhub-hf-email", EMAIL.encode())]})
    with _agent_routes():
        assert asyncio.run(routes.pending_gen_requests_exist(object(), capability=OLD_CAPS, agent_id="old")) == {"pending": False}
        assert asyncio.run(routes.pending_gen_requests(request, capability=OLD_CAPS, agent_id="old")) == []
        # Kling 과 다른 모델이 함께 대기하면 옛 에이전트는 다른 모델만 집고 Kling 은 대기로 남는다
        mixed = {"model": "seedance_2_5", "prompt": "fixed", "params": {"resolution": "1080p"}}
        mixed_rid = repo.create_gen_request(EMAIL, "artist", repo.create_local_generation(mixed, "me", creator_uid="artist"), "create", mixed)
        assert asyncio.run(routes.pending_gen_requests_exist(object(), capability=OLD_CAPS, agent_id="old")) == {"pending": True}
        assert [item["id"] for item in asyncio.run(routes.pending_gen_requests(request, capability=OLD_CAPS, agent_id="old"))] == [mixed_rid]
        assert repo.get_gen_request(rid)["status"] == "pending"
        new_caps = OLD_CAPS + ",kling-45-v2"
        assert asyncio.run(routes.pending_gen_requests_exist(object(), capability=new_caps, agent_id="new")) == {"pending": True}
        assert [item["id"] for item in asyncio.run(routes.pending_gen_requests(request, capability=new_caps, agent_id="new"))] == [rid]
        # 정상으로 집은 같은 소유자라도 begin 에 표식이 없으면 막는다(상태 검사가 아니라 표식 검사로 409)
        with pytest.raises(HTTPException) as error:
            asyncio.run(routes.begin_gen_request_submission(rid, request, agent_id="new", capability=OLD_CAPS))
        assert error.value.status_code == 409 and "Kling" in error.value.detail
        assert repo.get_gen_request(rid)["status"] == "claimed"
        assert asyncio.run(routes.begin_gen_request_submission(rid, request, agent_id="new", capability=new_caps))["applied"] is True
        # 다른 모델 요청은 표식 없는 에이전트도 그대로 받는다
        other = {"model": "seedance_2_5", "prompt": "fixed", "params": {"resolution": "1080p"}}
        other_rid = repo.create_gen_request(EMAIL, "artist", repo.create_local_generation(other, "me", creator_uid="artist"), "create", other)
        assert [item["id"] for item in asyncio.run(routes.pending_gen_requests(request, capability=OLD_CAPS, agent_id="new"))] == [other_rid]


def test_kling_recovery_probe_needs_kling_agent_capability(content):
    """배포 1218d 리뷰 B-01 — 옛 대조 규칙의 no_match 로 재제출 문이 열리지 않게, 표식 없는 에이전트에는 Kling 4.5 복구를 맡기지 않는다."""
    payload = {"model": MODEL, "prompt": "fixed", "params": FINISH}
    gid = repo.create_local_generation(payload, "me", creator_uid="artist")
    rid = repo.create_gen_request(EMAIL, "artist", gid, "create", payload)
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET status='recovery_required', submission_fingerprint=? WHERE id=?",
                     (json.dumps({"model": MODEL, "params": FINISH}), rid))
    with _agent_routes():
        assert routes.recovery_probe_requests(object())["requests"] == []
        assert routes.recovery_probe_requests(object(), capability="other")["requests"] == []
        with pytest.raises(HTTPException) as error:
            routes.record_recovery_probe(rid, routes.RecoveryProbeResultIn(outcome="no_match", candidate_count=0), object())
        assert error.value.status_code == 409
        assert repo.get_gen_request(rid)["status"] == "recovery_required"
        assert [item["id"] for item in routes.recovery_probe_requests(object(), capability="kling-45-v2")["requests"]] == [rid]
        recorded = routes.record_recovery_probe(rid, routes.RecoveryProbeResultIn(outcome="unreachable", candidate_count=0),
                                                object(), capability="kling-45-v2")
        assert recorded["applied"] is True


def _image(role):
    return {"file_path": "https://example.invalid/a.png", "type": "image", "role": role}


@pytest.mark.parametrize("model,prompt,refs,message", [
    (MODEL, "go", [{"file_path": "https://example.invalid/a.mp4", "type": "video", "role": "@Video1"}], "영상·오디오"),
    (MODEL, "go", [{"file_path": "https://example.invalid/a.mp4", "role": "@Video1"}], "영상·오디오"),  # type 없이 역할만(에이전트와 같은 판정)
    (MODEL, "go", [{"file_path": "https://example.invalid/a.mp3", "role": "@Audio1"}], "영상·오디오"),
    (MODEL, "(no text)", [_image("@Image1")], "참고 이미지"),
    (MODEL, "go", [_image("@Start"), _image("@Start")], "한 장씩"),
    (MODEL, "go", [_image("@End"), _image("@End")], "한 장씩"),
    ("muse_image_2_0", "(no text)", [_image("@Image1")], "프롬프트 글"),
    ("muse_video_2_0", "(no text)", [], "프롬프트 글"),
])
def test_create_rejects_kling_and_muse_rule_breaks(model, prompt, refs, message):
    """배포 1218d 리뷰 B-06·F-03 — 새 생성 접수(화면·캔버스·MCP 실행)가 에이전트와 같은 규칙으로 422."""
    from pydantic import ValidationError
    with pytest.raises(ValidationError, match=message):
        GenRequestIn(kind="create", workspace=WORKSPACE, create={"model": model, "prompt": prompt, "params": {}, "references": refs})
    for ok_refs in ([_image("@Start"), _image("@End")], [_image("@End")]):  # 프레임만이면 글 선택·끝 단독 허용
        GenRequestIn(kind="create", workspace=WORKSPACE, create={"model": MODEL, "prompt": "(no text)", "params": {}, "references": ok_refs})


@pytest.mark.parametrize("status", ["failed", "done"])
@pytest.mark.parametrize("blank", [None, ""])
def test_regenerate_blank_options_do_not_override_original(content, status, blank):
    """배포 1218d 리뷰 B-07 — 완성 카드의 None·"" 옵션은 없는 값이라 원본 Draft 값으로 채우고, False 는 값이라 그대로 둔다."""
    parent(params={**DRAFT, "generate_audio": True})
    finished = parent(params={**FINISH, "duration": blank, "generate_audio": False})
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status=?, job_id=? WHERE id=?",
                     (status, "completed" if status == "done" else None, finished))
    child = regenerate(finished)
    assert submitted_params(child["id"])["duration"] == child["params"]["duration"] == 5
    assert child["params"]["generate_audio"] is False

@pytest.mark.parametrize("reserved", [False, True])
def test_worker_refill_fills_only_blank_options_and_keeps_false_and_zero(content, reserved):
    """배포 1218d 리뷰 B-07 — 작업자 되채우기(_restore_regeneration_options)는 자식의 None·"" 만 원본 값으로 채우고 False·0 은 그대로 둔다."""
    original = parent(params={**DRAFT, "generate_audio": True, "seed": 15})
    finished = repo.import_generation(original, "me", creator_uid="artist", workspace=WORKSPACE, finish_draft=True)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='failed', job_id=NULL, params=? WHERE id=?", (json.dumps(FINISH), finished))
    link = {"generation_id": "generation_1234567890", "attempt_id": "attempt_1234567890", "scene_id": "canvas", "card_id": "card"}
    contract = {"kind": "regenerate", "worker_id": "me", "source_gen_id": finished, "workspace": WORKSPACE,
                "create": None, "regenerate": RegenerateIn(model=MODEL).model_dump()}
    child = link["generation_id"]
    if reserved:
        repo.reserve_canvas_gen_request(EMAIL, "artist", child, "regenerate", link, contract)
    repo.import_generation(finished, "me", creator_uid="artist", workspace=WORKSPACE, generation_id=child)
    blank = {"resolution": "1080p", "duration": None, "aspect_ratio": "", "generate_audio": False, "seed": 0}
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET params=? WHERE id=?", (json.dumps(blank), child))
    with patch("app.usecases.gen_requests.agent_signals.signal"):
        repair_canvas_generation_links(EMAIL, "artist", [link])
    assert submitted_params(child) == repo.gen_recipe(child)["params"] == {
        "resolution": "1080p", "duration": 5, "aspect_ratio": "16:9", "prompt_mode": "director",
        "generate_audio": False, "seed": 0}
