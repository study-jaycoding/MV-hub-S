"""모호한 제출 조사 결론 'unreachable' — HTTP 입구(models 허용값·router 개수 검사)부터 거치는 계약 (2026-11-26).

저장소 함수 시험(test_generation_state_engine)은 repo 를 직접 부르고 에이전트 시험은 보고 함수를 가짜로 바꾼다 —
models 의 허용값이나 router 검사가 빠지면 실제 서버가 unreachable 을 422 로 거절해 에이전트가 매 패스 다시 조사하는
옛 증상이 그대로 남는데, 그 시험들은 모두 통과한다(Claude 합의 검토 중간 1). 이 파일이 그 입구를 고정한다.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import db, repo
from app.deps import resolve_agent_account
from app.main import app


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


def _recovery_request() -> tuple[str, str]:
    """라우터가 쓰는 바로 그 신원(AUTH off 폴백)으로 지문을 가진 recovery_required 요청을 만든다."""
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
    repo.begin_request_submission(rid, email, "agent-1", fingerprint)
    repo.mark_request_recovery_required(rid, email)
    return rid, gen_id


def test_unreachable_goes_through_the_http_entry_and_blocks_requeue(client):
    rid, gen_id = _recovery_request()
    url = f"/api/gen-requests/{rid}/recovery-probe"
    probes = "/api/gen-requests/recovery-probes"
    assert [r["id"] for r in client.get(probes).json()["requests"]] == [rid]

    assert client.post(url, json={"outcome": "unreachable", "candidate_count": 1}).status_code == 400
    assert client.post(url, json={"outcome": "out_of_window", "candidate_count": 0}).status_code == 422

    res = client.post(url, json={"outcome": "unreachable", "candidate_count": 0})
    assert res.status_code == 200
    assert res.json()["applied"] is True and res.json()["outcome"] == "unreachable"
    assert client.get(probes).json()["requests"] == []  # 자동 조사에서 빠진다

    # 옛·새 에이전트가 늦게 보낸 no_match 는 실패가 아니라 200 + 현재 결론 — 반복 실패 기록이 없게
    late = client.post(url, json={"outcome": "no_match", "candidate_count": 0})
    assert late.status_code == 200 and late.json()["outcome"] == "unreachable"

    blocked = client.post(
        f"/api/gen-requests/by-generation/{gen_id}/confirm-not-submitted",
        json={"confirmed_not_submitted": True},
    )
    assert blocked.status_code == 409
    assert "자동으로 확인할 수 없습니다" in blocked.json()["detail"]
    assert repo.get_gen_request(rid)["status"] == "recovery_required"  # 재큐 안 됨
