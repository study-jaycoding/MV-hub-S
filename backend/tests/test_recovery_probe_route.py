"""모호한 제출 조사 결론 'unreachable' — HTTP 입구(models 허용값·router 개수 검사)부터 거치는 계약 (2026-11-26).

저장소 함수 시험(test_generation_state_engine)은 repo 를 직접 부르고 에이전트 시험은 보고 함수를 가짜로 바꾼다 —
models 의 허용값이나 router 검사가 빠지면 실제 서버가 unreachable 을 422 로 거절해 에이전트가 매 패스 다시 조사하는
옛 증상이 그대로 남는데, 그 시험들은 모두 통과한다(Claude 합의 검토 중간 1). 이 파일이 그 입구를 고정한다.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config, db, repo
from app.deps import resolve_agent_account
from app.main import app
from app.repo import trash
from app.services import trash_transfer


@pytest.fixture()
def client(monkeypatch):
    with tempfile.TemporaryDirectory() as tmp:
        old = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = str(Path(tmp) / "content_hub.db")
        db.flush_pool()
        try:
            monkeypatch.setattr(db, "_POOL_ENABLED", False)
            db.init_db()
            repo.ensure_default_worker()
            yield TestClient(app, client=("127.0.0.1", 50000))
        finally:
            db.flush_pool()
            if old is None:
                os.environ.pop("CONTENT_HUB_DB", None)
            else:
                os.environ["CONTENT_HUB_DB"] = old


def _recovery_request(*, submitting=False, image_sha=None) -> tuple[str, str]:
    """라우터가 쓰는 바로 그 신원(AUTH off 폴백)으로 지문을 가진 요청을 만든다."""
    account = resolve_agent_account(None)
    email, uid = account["email"], account.get("creator_uid") or repo.get_my_uid()
    gen_id = repo.create_local_generation(
        {"prompt": "창 밖 요청", "model": "nano_banana_pro", "params": {"prompt": "창 밖 요청"}},
        "me",
        creator_uid=uid,
    )
    rid = repo.create_gen_request(email, uid, gen_id, "create", repo.gen_recipe(gen_id))
    repo.claim_pending_requests(email, limit=1, lease_owner="agent-1", submission_stage_capable=True)
    fingerprint = {"version": 1, "model": "nano_banana_pro", "prompt_sha256": "e" * 64,
                   "params": {}, "reference_roles": []}
    if image_sha:
        fingerprint["reference_roles"] = ["image"]
        fingerprint["submitted_refs"] = [{"type": "image", "role": "image", "sha256": image_sha}]
    repo.begin_request_submission(rid, email, "agent-1", fingerprint)
    if not submitting:
        repo.mark_request_recovery_required(rid, email)
    return rid, gen_id


def _token(rid):
    return json.loads(repo.get_gen_request(rid)["submission_fingerprint"]).get("submission_token")


def test_unreachable_goes_through_the_http_entry_and_blocks_requeue(client):
    rid, gen_id = _recovery_request()
    url = f"/api/gen-requests/{rid}/recovery-probe"
    probes = "/api/gen-requests/recovery-probes"
    assert [r["id"] for r in client.get(probes).json()["requests"]] == [rid]

    assert client.post(url, json={"outcome": "unreachable", "candidate_count": 1}).status_code == 400
    assert client.post(url, json={"outcome": "out_of_window", "candidate_count": 0}).status_code == 422

    res = client.post(url, json={"outcome": "unreachable", "candidate_count": 0, "submission_token": _token(rid)})
    assert res.status_code == 200
    assert res.json()["applied"] is True and res.json()["outcome"] == "unreachable"
    assert client.get(probes).json()["requests"] == []  # 자동 조사에서 빠진다

    late = client.post(url, json={"outcome": "no_match", "candidate_count": 0, "submission_token": _token(rid)})
    assert late.status_code == 200 and late.json()["outcome"] == "unreachable"

    blocked = client.post(
        f"/api/gen-requests/by-generation/{gen_id}/confirm-not-submitted",
        json={"confirmed_not_submitted": True},
    )
    assert blocked.status_code == 409
    assert "자동으로 확인할 수 없습니다" in blocked.json()["detail"]
    assert repo.get_gen_request(rid)["status"] == "recovery_required"  # 재큐 안 됨


def _probe(client, rid, job_id="found", **extra):
    body = {"outcome": "unique", "candidate_count": 1, "job_id": job_id} if job_id else {
        "outcome": "no_match", "candidate_count": 0,
    }
    response = client.post(f"/api/gen-requests/{rid}/recovery-probe",
                           json={**body, "submission_token": _token(rid), **extra})
    assert response.status_code == 200
    return response.json()


def _anchor(client, rid, job_id="found", **extra):
    return client.post(f"/api/gen-requests/{rid}/anchor", params={"job_id": job_id},
                       json={"from_probe": True, "submission_token": _token(rid), **extra})


@pytest.mark.parametrize("owner", ["local", "legacy", "received", "deleted", "trash", "moving"])
def test_probe_rejects_owned_trashed_and_received_job(client, owner, monkeypatch):
    rid, gid = _recovery_request()
    email = resolve_agent_account(None)["email"]
    assert _probe(client, rid, None)["outcome"] == "no_match"
    other = repo.create_local_generation({"prompt": "other"}, "me", creator_uid="other")
    with db.get_connection() as conn:
        origin = {"received": "synced", "deleted": "synced", "legacy": None}.get(owner, "local")
        conn.execute("UPDATE generation SET job_id='found', origin=?, deleted_at=? WHERE id=?",
                     (origin, "2026-01-01" if owner == "deleted" else None, other))
        if owner == "deleted":
            conn.execute("UPDATE generation SET creator_uid=NULL WHERE id=?", (other,))
    if owner == "trash":
        assert repo.move_to_trash(other)
    if owner == "moving":
        def interrupt(phase):
            if phase == "D2":
                raise RuntimeError("interrupted")

        trash.activate_transfer(db.get_db_path(), storage_evidence="fixture", writer_evidence="fixture")
        with monkeypatch.context() as mp:
            mp.setattr(trash_transfer, "checkpoint", interrupt)
            with pytest.raises(RuntimeError, match="interrupted"):
                repo.move_to_trash(other)
        with trash._with_trash() as conn:
            conn.execute("BEGIN IMMEDIATE")
            assert trash.tombstoned_among(conn, ["found"]) == {"found"}
        with pytest.raises(sqlite3.IntegrityError, match="transfer_writer_or_pending_guard"):
            repo.record_recovery_probe_result(rid, email, "unique", 1, "found", submission_token=_token(rid))
        assert not repo.get_generation(gid)["job_id"]
        db.init_db()
    assert _probe(client, rid) == {"ok": True, "applied": True, "outcome": "unreachable",
                                   "candidate_count": 0, "job_id": None}
    assert _probe(client, rid, None)["outcome"] == "unreachable"
    assert _anchor(client, rid).status_code == 409
    assert not repo.get_generation(gid)["job_id"]
    assert repo.prepare_recovery_requeue(rid, email)["status"] == "probe_unreachable"
    assert not repo.list_recovery_probe_requests(email)


@pytest.mark.parametrize("roles,outcome", [
    ('["imagereferences","startimage"]', "deferred"),  # 표기만 다른 같은 요청
    ('["image1","image2"]', "unique"),  # 시작 프레임이 참고 그림인 다른 요청
])
def test_same_request_written_with_other_role_names_defers(client, roles, outcome):
    rid, _ = _recovery_request()
    other, _ = _recovery_request()
    with db.get_connection() as conn:
        for key, value in ((rid, '["image1","start"]'), (other, roles)):
            conn.execute("UPDATE gen_request SET submission_fingerprint=json_set("
                         "submission_fingerprint,'$.reference_roles',json(?)) WHERE id=?", (value, key))
    assert _probe(client, rid)["outcome"] == outcome


@pytest.mark.parametrize("mode,outcome", [("video_edit", "deferred"), ("video_extend", "unique")])
def test_edits_that_differ_only_in_duration_compete_for_one_job(client, mode, outcome):
    """작업자가 수정의 길이를 안 보므로 서버도 안 본다 — 어긋나면 남의 결과가 붙는다(Codex 리뷰 12-29)."""
    rid, _ = _recovery_request()
    other, _ = _recovery_request()
    with db.get_connection() as conn:
        for key, duration in ((rid, 2), (other, 3)):
            conn.execute("UPDATE gen_request SET submission_fingerprint=json_set(submission_fingerprint,"
                         "'$.params',json(?)) WHERE id=?", (json.dumps({"mode": mode, "duration": duration}), key))
    assert _probe(client, rid)["outcome"] == outcome


@pytest.mark.parametrize("resolved", [True, False])
def test_equal_fingerprint_defers_once_and_blocks_requeue(client, resolved):
    rid, gid = _recovery_request()
    other, other_gid = _recovery_request()
    email = resolve_agent_account(None)["email"]
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET submission_fingerprint=json_set(submission_fingerprint,"
                     "'$.reference_roles',json(?),'$.arg_order',json(?)) WHERE id=?",
                     ('["first","last"]', '[0,1]', rid))
        conn.execute("UPDATE gen_request SET status='blocked', submission_fingerprint=json_set("
                     "submission_fingerprint,'$.reference_roles',json(?)) WHERE id=?",
                     ('["last","first"]', other))
    assert _probe(client, rid) == {"ok": True, "applied": True, "outcome": "deferred",
                                   "candidate_count": 1, "job_id": None}
    _probe(client, rid, None)
    saved = repo.list_recovery_probe_requests(email)[0]
    assert (saved["recovery_probe_status"], saved["recovery_probe_job_id"]) == ("unique", "found")
    assert repo.prepare_recovery_requeue(rid, email)["status"] == "candidate_found"
    if resolved:
        assert repo.apply_local_anchor(other_gid, other, "created", verifying=False)
        assert _anchor(client, rid).json()["applied"]
        assert repo.get_generation(gid)["job_id"] == "found"
    else:
        assert _anchor(client, rid).status_code == 409
        assert repo.prepare_recovery_requeue(rid, email)["status"] == "probe_unreachable"
        assert not repo.list_recovery_probe_requests(email)


def test_saved_unique_conflict_stops_future_probes(client):
    rid, gid = _recovery_request()
    assert _probe(client, rid)["outcome"] == "unique"
    other, _ = _recovery_request()
    assert client.post(f"/api/gen-requests/{other}/anchor?job_id=found&verifying=true").json()["applied"]
    assert _anchor(client, rid).status_code == 409
    assert not repo.get_generation(gid)["job_id"]
    assert repo.get_gen_request(rid)["recovery_probe_status"] == "unreachable"
    assert client.get("/api/gen-requests/recovery-probes").json()["requests"] == []


def test_probe_only_anchors_saved_job_and_merges_own_sync(client):
    rid, gid = _recovery_request()
    assert _probe(client, rid)["outcome"] == "unique"
    assert _anchor(client, rid, "wrong").status_code == 409
    synced = repo.create_local_generation({"prompt": "same"}, "me", creator_uid="artist")
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid='artist' WHERE id=?", (gid,))
        conn.execute("UPDATE generation SET origin='synced', job_id='found' WHERE id=?", (synced,))
    assert _anchor(client, rid).json()["applied"]
    assert repo.get_generation(synced) is None
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET recovery_probe_job_id='wrong' WHERE id=?", (rid,))
    assert _anchor(client, rid, "wrong").status_code == 409
    assert repo.get_generation(gid)["job_id"] == "found"


def test_stale_probe_and_anchor_cannot_cross_submission(client):
    rid, gid = _recovery_request()
    email = resolve_agent_account(None)["email"]
    assert _probe(client, rid, None, submission_token="previous") == {
        "ok": True, "applied": False, "outcome": "stale", "candidate_count": 0, "job_id": None,
    }
    assert repo.prepare_recovery_requeue(rid, email)["status"] == "probe_required"
    current = repo.list_recovery_probe_requests(email)[0]["submission_token"]
    assert _probe(client, rid, submission_token=current)["outcome"] == "unique"
    assert not _probe(client, rid, submission_token="previous")["applied"]
    stale = _anchor(client, rid, submission_token="previous")
    assert stale.status_code == 200 and stale.json()["outcome"] == "stale" and not stale.json()["applied"]
    assert not repo.get_generation(gid)["job_id"]
    assert _anchor(client, rid, submission_token=current).json()["applied"]


@pytest.mark.parametrize("action", ["report", "anchor"])
def test_missing_token_is_stale_for_new_submission(client, action):
    rid, gid = _recovery_request()
    if action == "anchor":
        assert _probe(client, rid)["outcome"] == "unique"
        url, body = "anchor?job_id=found", {"from_probe": True}
    else:
        url, body = "recovery-probe", {"outcome": "no_match", "candidate_count": 0}
    before = repo.get_gen_request(rid)
    response = client.post(f"/api/gen-requests/{rid}/{url}", json=body)
    assert response.status_code == 200
    assert response.json() == {"ok": True, "applied": False, "outcome": "stale",
                               "candidate_count": 0, "job_id": None}
    assert repo.get_gen_request(rid) == before
    assert not repo.get_generation(gid)["job_id"]


@pytest.mark.parametrize("learned,auth,expected", [
    ("user_X", False, "unique"), ("user_Y", False, "unreachable"), ("user_X", True, "unreachable"),
])
def test_probe_missing_creator_uses_only_local_learned_uid(client, monkeypatch, learned, auth, expected):
    rid, gid = _recovery_request()
    email = resolve_agent_account(None)["email"]
    synced = repo.create_local_generation({"prompt": "same"}, "me", creator_uid="user_X")
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid=NULL WHERE id=?", (gid,))
        conn.execute("UPDATE generation SET origin='synced', job_id='found' WHERE id=?", (synced,))
    repo.set_setting("my_creator_uid", learned)
    monkeypatch.setattr(config, "AUTH_ENABLED", auth)
    token = _token(rid)
    result = repo.record_recovery_probe_result(rid, email, "unique", 1, "found", submission_token=token)
    assert result["outcome"] == expected
    assert repo.apply_local_anchor(gid, rid, "found", from_probe=True, submission_token=token) is (expected == "unique")
    assert (repo.get_generation(synced) is None) == (expected == "unique")


@pytest.mark.parametrize("case,expected", [
    ("trash", "deferred"), ("purged", "deferred"), ("canceled", "deferred"),
    ("anchored", "unique"), ("expired", "unique"), ("no_start", "unique"),
])
def test_deleted_submission_competes_without_job_in_window(client, case, expected):
    other, other_gid = _recovery_request()
    rid, _ = _recovery_request()
    if case == "anchored":
        assert repo.apply_local_anchor(other_gid, other, "different")
    assert repo.move_to_trash(other_gid)
    assert repo.get_generation(other_gid) is None
    if case == "purged":
        assert trash.purge_trashed_item(other_gid)
        assert repo.get_gen_request(other)["status"] == "canceled"
    elif case != "trash":
        with db.get_connection() as conn:
            conn.execute("UPDATE gen_request SET status='canceled', terminal_at=datetime('now') WHERE id=?", (other,))
            if case == "expired":
                conn.execute("UPDATE gen_request SET submission_started_at=datetime('now','-2 hours'), "
                             "terminal_at=datetime('now','-1 hour') WHERE id=?", (other,))
            if case == "no_start":
                conn.execute("UPDATE gen_request SET submission_started_at=NULL WHERE id=?", (other,))
    assert _probe(client, rid)["outcome"] == expected


@pytest.mark.parametrize("age,expected", [("-4 minutes", "deferred"), ("-2 days", "unique")])
def test_trashed_submitting_competes_until_lease_window_ends(client, age, expected):
    other, gid = _recovery_request(submitting=True)
    assert repo.move_to_trash(gid)
    rid, _ = _recovery_request()
    start = repo.get_gen_request(rid)["submission_started_at"]
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET submission_started_at=datetime(?,?,'-30 minutes'), "
                     "updated_at=datetime(?,?,'-30 minutes'), lease_expires_at=datetime(?,?) WHERE id=?",
                     (start, age, start, age, start, age, other))
    repo.sweep_expired_generation_claims()
    assert repo.get_gen_request(other)["status"] == "submitting"
    assert _probe(client, rid)["outcome"] == expected


def test_same_role_different_reference_images_still_compete(client):
    rid, _ = _recovery_request(image_sha="a" * 64)
    other, _ = _recovery_request(image_sha="b" * 64)
    assert [json.loads(repo.get_gen_request(key)["submission_fingerprint"])["submitted_refs"][0]["sha256"]
            for key in (rid, other)] == ["a" * 64, "b" * 64]
    assert _probe(client, rid)["outcome"] == "deferred"


def test_simultaneous_probe_anchors_assign_job_once(client):
    requests = [_recovery_request(), _recovery_request()]
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET submission_fingerprint=json_set(submission_fingerprint,"
                     "'$.prompt_sha256',?) WHERE id=?", ("b" * 64, requests[1][0]))
    for rid, _ in requests:
        assert _probe(client, rid)["outcome"] == "unique"
    barrier = threading.Barrier(2, timeout=10)

    def anchor(pair):
        rid, gid = pair
        token = _token(rid)
        barrier.wait()
        return repo.apply_local_anchor(gid, rid, "found", from_probe=True, submission_token=token)

    with ThreadPoolExecutor(max_workers=2) as pool:
        applied = list(pool.map(anchor, requests))
    assert sorted(applied) == [False, True]
    for (rid, gid), won in zip(requests, applied):
        assert repo.get_generation(gid)["job_id"] == ("found" if won else None)
        if not won:
            assert repo.get_gen_request(rid)["recovery_probe_status"] == "unreachable"


def test_competitor_after_unique_rejects_first_anchor(client):
    rid, gid = _recovery_request()
    assert _probe(client, rid)["outcome"] == "unique"
    _recovery_request()
    assert _anchor(client, rid).status_code == 409
    assert repo.get_gen_request(rid)["recovery_probe_status"] == "unreachable"
    assert not repo.get_generation(gid)["job_id"]


def test_no_revive_outbox_is_settled(client):
    rid, gid = _recovery_request()
    assert repo.apply_local_anchor(gid, rid, "paid", verifying=False)
    assert repo.apply_reconcile(gid, "paid", asset_type="image", asset_path=None, asset_thumb=None,
                                created_at=None, sort_ts=None, status="done", error=None,
                                force_fail_reason="invalid references")
    response = client.post(f"/api/gen-requests/{rid}/anchor?job_id=paid&verifying=true")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "applied": False, "request_status": "failed"}
    assert repo.get_generation(gid)["status"] == "failed"
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET status='tracking' WHERE id=?", (rid,))
    assert client.post(f"/api/gen-requests/{rid}/anchor?job_id=paid&verifying=true").status_code == 409
    assert repo.get_generation(gid)["status"] == "failed"


def test_legacy_probe_with_disjoint_window_and_existing_copy(client):
    older, old_gid = _recovery_request()
    rid, gid = _recovery_request()
    with db.get_connection() as conn:
        conn.execute("UPDATE gen_request SET updated_at=datetime('now','-1 hour'), "
                     "submission_started_at=datetime('now','-2 hours') WHERE id=?", (older,))
        conn.execute("UPDATE gen_request SET submission_fingerprint=json_remove(submission_fingerprint,"
                     "'$.submission_token') WHERE id=?", (rid,))
    assert _probe(client, rid, submission_token="ignored")["outcome"] == "unique"
    assert _anchor(client, rid, submission_token="ignored").json()["applied"]
    assert repo.apply_local_anchor(old_gid, older, "found", verifying=False)
    assert _anchor(client, rid).json()["applied"]
    assert repo.get_generation(gid)["job_id"] == repo.get_generation(old_gid)["job_id"] == "found"
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='failed', error='ordinary' WHERE id=?", (gid,))
        conn.execute("UPDATE gen_request SET status='failed' WHERE id=?", (rid,))
    assert _anchor(client, rid).json()["applied"]
    assert repo.get_generation(gid)["status"] == "running"
    assert repo.get_gen_request(rid)["status"] == "verifying"
    child = repo.import_generation(gid, "me", creator_uid="artist")
    assert not repo.get_generation(child)["job_id"]
