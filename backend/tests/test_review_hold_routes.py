"""공유 검토 보류의 권한·원장·세 축 수렴 계약. 임시 DB만 사용한다."""
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, call as mock_call

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app import db, repo, rbac
from app.models import FinalReviewIn
from app.routers import share
from app.services import share_state_reconciler as reconciler


@pytest.fixture
def item(monkeypatch, tmp_path):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content.db"))
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    repo.set_setting("shared_server_url", "http://review.example.test/")
    repo.set_setting("shared_server_token", "fixture-token")
    gid = repo.create_local_generation({"model": "test", "prompt": "fixture"}, "me", generation_id="local-review")
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done', job_id='remote-review' WHERE id=?", (gid,))
    repo.publish(gid, "me", "team")
    monkeypatch.setattr(share._proxy, "proxying", lambda: False)
    monkeypatch.setattr(share, "require_edit_generation", Mock())
    monkeypatch.setattr(share, "_touch_telemetry", Mock())
    monkeypatch.setattr(share, "journal_audit_event", Mock())
    monkeypatch.setattr(share, "kick_share_state_reconciler", Mock())
    yield gid
    db.flush_pool()


def assert_proxy_write(call, *args, **kwargs):
    assert call.call_args_list == [mock_call("GET", "/api/share/capabilities"), mock_call(*args, **kwargs)]


def req():
    return SimpleNamespace(state=SimpleNamespace(account=None))


def intent(gid, *, operation="hold", desired=True, base=False, final=False):
    return repo.prepare_share_state_intent(
        "http://review.example.test/", job_anchor="remote-review", local_id=gid,
        operation_kind=operation, desired_shared=True, desired_final=final,
        base_shared=True, base_final=False, desired_held=desired, base_held=base,
    )


def apply(ref, gid, *, held=None, final=False, shared=True):
    return repo.apply_share_state_intent_local(
        ref["intent_id"], ref["intent_seq"], ref["claim_token"], local_id=gid,
        shared=shared, is_final=final, is_held=held,
    )


def test_hold_and_return_keep_shared_without_final(item):
    held = share.hold_generation(item, req())
    assert held["shared"] and held["is_held"] and not held["is_final"]
    restored = share.unhold_generation(item, req())
    assert restored["shared"] and not restored["is_held"] and not restored["is_final"]
    assert share.journal_audit_event.call_count == 2


@pytest.mark.parametrize("field,value,code", [
    ("status", "running", 409), ("deleted_at", "2026-01-01", 409), ("is_final", 1, 409),
])
def test_hold_rechecks_invalid_state(item, field, value, code):
    with db.get_connection() as conn:
        conn.execute(f"UPDATE generation SET {field}=? WHERE id=?", (value, item))
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == code
    assert not repo.get_generation(item)["is_held"]


def test_hold_does_not_publish_private_item(item):
    repo.unpublish(item)
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == 409
    assert not repo.get_generation(item)["shared"]


def test_hold_project_requires_review_role_not_owner_shortcut(item, monkeypatch):
    original = repo.get_generation
    monkeypatch.setattr(repo, "get_generation", lambda gid: {**original(gid), "project_id": "project-review"})
    monkeypatch.setattr(share, "account_global_roles", lambda request: set())
    permission = Mock(side_effect=HTTPException(403, "denied"))
    monkeypatch.setattr(share, "require_project_role", permission)
    request = req()
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, request)
    assert error.value.status_code == 403
    permission.assert_called_once_with(request, "project-review", *rbac.REVIEW_ROLES)
    assert not original(item)["is_held"]


def test_proxy_hold_mirrors_server_held_axis(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = {**repo.get_generation(item), "id": "remote-review", "is_held": True}
    call = Mock(return_value=remote)
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    out = share.hold_generation(item, req())
    assert out == remote
    assert_proxy_write(call, "POST", "/api/generations/remote-review/hold")
    assert repo.get_generation(item)["is_held"]
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["desired_held"] == 1 and saved["status"] == "converged"


def test_proxy_mirror_failure_keeps_server_success_and_pending_intent(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = {**repo.get_generation(item), "is_held": True}
    call = Mock(return_value=remote)
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    monkeypatch.setattr(repo, "apply_share_state_intent_local", Mock(side_effect=OSError("fixture")))
    out = share.hold_generation(item, req())
    assert isinstance(out, JSONResponse) and out.status_code == 200
    assert b'"mirror_pending":true' in out.body
    assert call.call_count == 2 and call.call_args_list[0] == mock_call("GET", "/api/share/capabilities")  # 서버 판정을 되돌리는 요청 없음


def test_prepare_failure_prevents_remote_write(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    monkeypatch.setattr(repo, "prepare_share_state_intent", Mock(side_effect=OSError("fixture")))
    call = Mock()
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == 503
    call.assert_not_called()


def test_old_server_response_is_not_false_success(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = dict(repo.get_generation(item))
    remote.pop("is_held")
    monkeypatch.setattr(share._proxy, "proxy_json", Mock(return_value=remote))
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == 503
    assert not repo.get_generation(item)["is_held"]


def test_old_server_missing_route_requires_update(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    monkeypatch.setattr(share._proxy, "proxy_json", Mock(side_effect=HTTPException(404, "Not Found")))
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == 409 and "업데이트" in error.value.detail


def test_new_final_intent_supersedes_old_hold_without_leaving_hold(item):
    old = intent(item)
    new = intent(item, operation="finalize", desired=False, final=True)
    assert apply(old, item, held=True) == repo.SHARE_STATE_APPLY_CAS_LOST
    assert apply(new, item, held=True, final=True) == repo.SHARE_STATE_APPLY_APPLIED
    result = repo.get_generation(item)
    assert result["shared"] and result["is_final"] and not result["is_held"]


def test_unknown_axis_preserves_existing_but_known_false_clears(item):
    repo.set_generation_hold(item, True)
    ref = intent(item, operation="publish", desired=None, base=None)
    assert apply(ref, item) == repo.SHARE_STATE_APPLY_APPLIED
    assert repo.get_generation(item)["is_held"]
    ref = intent(item, operation="unhold", desired=False, base=True)
    apply(ref, item, held=False)
    assert not repo.get_generation(item)["is_held"]


def test_unshared_observation_always_clears_hold(item):
    repo.set_generation_hold(item, True)
    ref = intent(item, operation="publish", desired=None, base=None)
    apply(ref, item, held=True, shared=False)
    result = repo.get_generation(item)
    assert not result["shared"] and not result["is_held"]


def test_reconciler_never_invents_missing_held_axis():
    observed = reconciler._normalize_observed({"shared": True, "is_final": False}, "x")
    assert "is_held" not in observed
    with pytest.raises(reconciler._RemoteObservationError, match="remote_review_state_unsupported"):
        reconciler._terminal_status({"desired_shared": 1, "desired_final": 0, "desired_held": 1}, observed)
    assert reconciler._terminal_status({"desired_shared": 1, "desired_final": 0}, observed) == "converged"


def test_hold_rejected_without_replay_when_server_still_at_base():
    status = reconciler._terminal_status(
        {"status": "prepared", "desired_shared": 1, "desired_final": 0, "desired_held": 1,
         "base_shared": 1, "base_final": 0, "base_held": 0},
        {"shared": True, "is_final": False, "is_held": False},
    )
    assert status == "rejected"


def test_missing_remote_generation_confirms_no_held_axis(monkeypatch):
    monkeypatch.setattr(reconciler, "_proxy", SimpleNamespace(raw_request=Mock(return_value=(200, {"items": {}, "missing": ["x"]}))))
    saved = {"intent_id": "i", "server_generation_id": "x", "desired_shared": 0,
             "desired_final": 0, "desired_held": 0}
    observed = reconciler._observe_remote_states("http://review.example.test", "fixture", [saved])["i"]
    assert observed["is_held"] is False
    assert reconciler._terminal_status(saved, observed) == "converged"


@pytest.mark.parametrize("response", [(200, {}), (404, {"detail": "generation 없음"})])
def test_composite_cleanup_clears_held_axis_even_without_response_field(monkeypatch, response):
    monkeypatch.setattr(reconciler, "_proxy", SimpleNamespace(raw_request=Mock(return_value=response)))
    observed = reconciler._unpublish_remote("http://review.example.test", "fixture", {"server_generation_id": "x"})
    assert not observed["shared"] and not observed["is_final"] and observed["is_held"] is False


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_final_review_atomic_result_and_audit(item, target):
    repo.set_final(item, True, "reviewer")
    result = share.final_review(item, FinalReviewIn(state=target), req())
    assert result["shared"] == (target != "unshared")
    assert not result["is_final"] and result["is_held"] == (target == "held")
    assert result["final_by"] is None
    events = [call.args[0] for call in share.journal_audit_event.call_args_list]
    expected = ["generation.unfinalized"]
    if target == "unshared":
        expected.append("generation.unpublished")
    if target == "held":
        expected.append("generation.held")
    assert events == expected


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_final_review_project_requires_review_role_for_every_target(item, monkeypatch, target):
    repo.set_final(item, True)
    original = repo.get_generation
    monkeypatch.setattr(repo, "get_generation", lambda gid: {**original(gid), "project_id": "project-review"})
    monkeypatch.setattr(share, "account_global_roles", lambda request: set())
    permission = Mock(side_effect=HTTPException(403, "denied"))
    monkeypatch.setattr(share, "require_project_role", permission)
    with pytest.raises(HTTPException) as error:
        share.final_review(item, FinalReviewIn(state=target), req())
    assert error.value.status_code == 403 and original(item)["is_final"]
    share.require_edit_generation.assert_not_called()
    share.journal_audit_event.assert_not_called()


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_final_review_rejects_stale_menu_without_changes(item, target):
    before = repo.get_generation(item)
    with pytest.raises(HTTPException) as error:
        share.final_review(item, FinalReviewIn(state=target), req())
    assert error.value.status_code == 409 and "새로고침" in error.value.detail
    assert repo.get_generation(item) == before
    share.journal_audit_event.assert_not_called()


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_proxy_final_review_single_write_and_three_axis_intent(item, monkeypatch, target):
    # 로컬은 아직 일반 공유여도 실제 최종 판정은 서버 권위다. 선차단하지 않는다.
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = {**repo.get_generation(item), "id": "remote-review", "shared": target != "unshared",
              "is_final": False, "is_held": target == "held"}
    call = Mock(return_value=remote)
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    assert share.final_review(item, FinalReviewIn(state=target), req()) == remote
    assert_proxy_write(call, "POST", "/api/generations/remote-review/final-review", body={"state": target})
    local = repo.get_generation(item)
    assert local["shared"] == remote["shared"] and local["is_held"] == remote["is_held"]
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["operation_kind"] == "final_review" and saved["status"] == "converged"
    assert saved["desired_shared"] == int(target != "unshared")
    assert saved["desired_held"] == int(target == "held")


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_proxy_final_review_missing_route_never_falls_back_to_two_writes(item, monkeypatch, target):
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    call = Mock(side_effect=HTTPException(404, "Not Found"))
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    with pytest.raises(HTTPException) as error:
        share.final_review(item, FinalReviewIn(state=target), req())
    assert error.value.status_code == 409 and "업데이트" in error.value.detail
    assert call.call_count == 2 and call.call_args_list[0] == mock_call("GET", "/api/share/capabilities") and repo.get_generation(item)["is_final"]


@pytest.mark.parametrize("target", ["unshared", "shared", "held"])
def test_proxy_final_review_remote_missing_is_distinct_from_missing_route(item, monkeypatch, target):
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    monkeypatch.setattr(share._proxy, "proxy_json", Mock(side_effect=HTTPException(404, "generation 없음")))
    if target == "unshared":
        result = share.final_review(item, FinalReviewIn(state=target), req())
        assert not any(result[k] for k in ("shared", "is_final", "is_held"))
        assert not repo.get_generation(item)["is_final"]
    else:
        with pytest.raises(HTTPException) as error:
            share.final_review(item, FinalReviewIn(state=target), req())
        assert error.value.status_code == 404 and "업데이트" not in error.value.detail
        assert repo.get_generation(item)["is_final"]


def test_final_review_mirror_failure_does_not_undo_server(item, monkeypatch):
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = {**repo.get_generation(item), "is_final": False, "is_held": True}
    call = Mock(return_value=remote)
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    monkeypatch.setattr(repo, "apply_share_state_intent_local", Mock(side_effect=OSError("fixture")))
    result = share.final_review(item, FinalReviewIn(state="held"), req())
    assert isinstance(result, JSONResponse) and b'"mirror_pending":true' in result.body
    assert call.call_count == 2 and call.call_args_list[0] == mock_call("GET", "/api/share/capabilities")


def test_final_review_http_request_and_response_contract(item):
    app = FastAPI()
    app.include_router(share.router)
    repo.set_final(item, True)
    with TestClient(app) as client:
        response = client.post(f"/api/generations/{item}/final-review", json={"state": "bad"})
        assert response.status_code == 422 and repo.get_generation(item)["is_final"]
        response = client.post(f"/api/generations/{item}/final-review", json={"state": "held"})
        assert response.status_code == 200, response.text
        assert response.json()["is_held"] is True and response.json()["is_final"] is False


def test_legacy_unfinalize_missing_held_does_not_converge(item, monkeypatch):
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = {**repo.get_generation(item), "is_final": False}
    remote.pop("is_held")
    monkeypatch.setattr(share._proxy, "proxy_json", Mock(return_value=remote))
    with pytest.raises(HTTPException) as error:
        share.unfinalize(item, req())
    assert error.value.status_code == 503 and "업데이트" in error.value.detail
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["status"] == "prepared" and saved["claim_token"] is None
    assert repo.get_generation(item)["is_final"]


def test_different_review_response_mirrors_truth_but_does_not_claim_success(item, monkeypatch):
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    # 다른 사용자가 그 사이 복귀시켰다면 응답의 현재 서버값을 유지한다.
    monkeypatch.setattr(share._proxy, "proxy_json", Mock(return_value=repo.get_generation(item)))
    with pytest.raises(HTTPException) as error:
        share.hold_generation(item, req())
    assert error.value.status_code == 409 and not repo.get_generation(item)["is_held"]
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["status"] == "superseded"


# ── 최종을 해제하면 원래의 보류로(Jay 2026-10-14) — 표식(restore_held)이 있을 때만 ─────────────────────────────
def _make_final(gid):
    repo.finalize_generation_with_share(gid, "me", "reviewer")


def _events():
    return [(call.args[0], call.kwargs.get("details")) for call in share.journal_audit_event.call_args_list]


@pytest.mark.parametrize("held,restore,expected", [(True, True, True), (True, False, False), (False, True, False)])
def test_unfinalize_restores_the_hold_it_had_only_when_asked(item, held, restore, expected):
    if held:
        share.hold_generation(item, req())
    _make_final(item)
    state = repo.get_generation(item)
    assert state["is_final"] and not state["is_held"]  # 최종이면 보류가 아니다(불변식) — 기억은 다른 칸에 있다
    share.journal_audit_event.reset_mock()
    out = share.unfinalize(item, req(), restore_held=restore)
    assert out["shared"] and not out["is_final"] and out["is_held"] is expected and out["final_by"] is None
    assert _events() == [("generation.unfinalized", {"is_final": False})] + (
        [("generation.held", {"is_held": True, "restored": True})] if expected else [])
    with db.get_connection() as conn:  # 해제하면 기억은 지워진다
        assert conn.execute("SELECT held_before_final FROM generation WHERE id=?", (item,)).fetchone()[0] == 0


def test_unfinalize_restore_changes_nothing_on_a_row_that_is_not_final(item):
    """같은 해제가 다시 와도(재시도 · 두 번 누름) 그사이에 정해진 보류 상태를 건드리지 않는다 — 기록도 남기지 않는다."""
    share.hold_generation(item, req())
    _make_final(item)
    assert share.unfinalize(item, req(), restore_held=True)["is_held"] is True
    share.unhold_generation(item, req())  # 그사이 누가 보류를 풀었다
    share.journal_audit_event.reset_mock()
    again = share.unfinalize(item, req(), restore_held=True)
    assert again["shared"] and not again["is_final"] and again["is_held"] is False  # 되살아나지 않는다(기억은 이미 썼다)
    share.hold_generation(item, req())  # 그사이 누가 다시 보류했다
    share.journal_audit_event.reset_mock()
    assert share.unfinalize(item, req(), restore_held=True)["is_held"] is True  # 풀리지 않는다
    assert share.journal_audit_event.call_count == 0
    # 표식이 없으면 전과 같다 — 최종이 아닌 행의 보류도 지운다(옛 앱의 원장이 해제 뒤의 보류를 False 로 기대한다)
    assert share.unfinalize(item, req())["is_held"] is False
    assert _events() == [("generation.unfinalized", {"is_final": False})]


def test_refinalize_keeps_the_memory_and_a_chosen_transition_clears_it(item):
    share.hold_generation(item, req())
    _make_final(item)
    _make_final(item)  # 이미 최종인 행에 또 온 최종 지정 — 그때의 is_held 는 0 이지만 기억을 덮지 않는다
    assert share.unfinalize(item, req(), restore_held=True)["is_held"] is True
    _make_final(item)  # 보류 → 최종
    assert share.final_review(item, FinalReviewIn(state="shared"), req())["is_held"] is False  # 고른 전환은 고른 대로다
    # 고른 전환이 기억도 지운다 — 다음의 최종 지정(새 코드)이 어차피 새로 적지만, 이 칸을 모르는 옛 서버 코드가 그 사이에 최종을 주면
    #  낡은 기억이 그대로 되살아난다(되돌려 확인: 이 단언이 없으면 지우는 줄을 빼도 통과했다).
    with db.get_connection() as conn:
        assert conn.execute("SELECT held_before_final FROM generation WHERE id=?", (item,)).fetchone()[0] == 0
    _make_final(item)  # 공유 → 최종: 옛 기억(보류)이 남아 되살아나면 안 된다
    assert share.unfinalize(item, req(), restore_held=True)["is_held"] is False


def test_unfinalize_restore_never_holds_what_is_not_shared(item):
    share.hold_generation(item, req())
    _make_final(item)
    repo.unpublish(item)  # 레거시 드리프트: 최종인데 공유가 없다
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1, held_before_final=1 WHERE id=?", (item,))
    out = share.unfinalize(item, req(), restore_held=True)
    assert not out["shared"] and not out["is_final"] and out["is_held"] is False


def test_concurrent_restore_unfinalize_applies_once(item):
    share.hold_generation(item, req())
    _make_final(item)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = [future.result(timeout=10) for future in [
            pool.submit(repo.release_final, item, restore_held=True) for _ in range(4)]]
    assert sorted(results, key=str) == [None, None, None, True]  # 한 번만 바꾼다 — 나머지는 바꾼 것이 없다
    state = repo.get_generation(item)
    assert state["is_held"] and state["shared"] and not state["is_final"]


def test_unfinalize_http_query_contract(item):
    app = FastAPI()
    app.include_router(share.router)
    share.hold_generation(item, req())
    _make_final(item)
    with TestClient(app) as client:
        response = client.post(f"/api/generations/{item}/unfinalize?restore_held=1")
        assert response.status_code == 200, response.text
        assert response.json()["is_held"] is True and response.json()["is_final"] is False
        assert "held_before_final" not in response.json()  # 기억은 밖으로 내보내지 않는다(화면이 쓰지 않는다)
        _make_final(item)  # 보류 → 최종
        response = client.post(f"/api/generations/{item}/unfinalize")  # 옛 앱 — 표식이 없다
        assert response.status_code == 200 and response.json()["is_held"] is False


def _remote_after_unfinalize(item, *, held):
    return {**repo.get_generation(item), "id": "remote-review", "is_final": False, "is_held": held,
            "final_by": None, "final_at": None}


def test_proxy_unfinalize_restore_forwards_the_flag_and_does_not_claim_the_held_axis(item, monkeypatch):
    """허브: 표식을 서버로 넘기고, 원장은 보류 축을 주장하지 않는다(NULL) — 서버가 보류로 되살린 답이 409 가 되지 않는다."""
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    remote = _remote_after_unfinalize(item, held=True)
    call = Mock(return_value=remote)
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    out = share.unfinalize(item, req(), restore_held=True)
    assert out == remote
    assert_proxy_write(call, "POST", "/api/generations/remote-review/unfinalize", params={"restore_held": 1})
    local = repo.get_generation(item)
    assert local["is_held"] and local["shared"] and not local["is_final"]  # 응답의 보류가 이 PC 에 미러된다
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["desired_held"] is None and saved["operation_kind"] == "unfinalize" and saved["status"] == "converged"


@pytest.mark.parametrize("held,status", [(False, "converged"), (True, "superseded")])
def test_proxy_unfinalize_without_the_flag_still_claims_not_held(item, monkeypatch, held, status):
    """표식이 없으면 전과 같다 — 쿼리를 붙이지 않고, 원장이 '보류 아님'을 주장한다(보류로 온 답은 다른 작업의 결과다)."""
    repo.set_final(item, True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    call = Mock(return_value=_remote_after_unfinalize(item, held=held))
    monkeypatch.setattr(share._proxy, "proxy_json", call)
    if held:
        with pytest.raises(HTTPException) as error:
            share.unfinalize(item, req())
        assert error.value.status_code == 409
    else:
        share.unfinalize(item, req())
    assert_proxy_write(call, "POST", "/api/generations/remote-review/unfinalize")
    with db.get_connection() as conn:
        saved = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
    assert saved["desired_held"] == 0 and saved["status"] == status


def test_late_restore_observation_converges_and_mirrors_the_restored_hold(item):
    """응답을 잃은 되살리는 해제 — 조정기가 서버를 다시 보면 보류로 되살아난 것이 '맞게 끝난 것'이고, 그 보류가 미러된다."""
    repo.set_final(item, True)
    ref = repo.prepare_share_state_intent(
        "http://review.example.test/", job_anchor="remote-review", local_id=item, operation_kind="unfinalize",
        desired_shared=True, desired_final=False, base_shared=True, base_final=True,
    )
    saved = repo.get_share_state_intent(ref["intent_id"])
    assert saved["desired_held"] is None
    for held in (True, False):
        assert reconciler._terminal_status(saved, {"shared": True, "is_final": False, "is_held": held}) == "converged"
    assert reconciler._terminal_status(saved, {"shared": True, "is_final": True, "is_held": False}) == "rejected"  # 서버에 닿지 않았다
    assert apply(ref, item, held=True) == repo.SHARE_STATE_APPLY_APPLIED
    local = repo.get_generation(item)
    assert local["is_held"] and local["shared"] and not local["is_final"]
