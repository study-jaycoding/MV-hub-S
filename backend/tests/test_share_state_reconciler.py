"""공유/골드 reconciler의 관측→수렴 계약(설계 §8: 3·4·7·8)."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest
from fastapi import HTTPException, Request

from app import db, repo
from app.routers import _proxy, publish
from app.routers._telemetry import touch_generation_telemetry
from app.services import share_state_reconciler as reconciler
from test_shared_server_url_escape import account_hub

# 계층 경계로 reconciler 는 라우터 의존을 주입받는다(운영은 main.py lifespan 이 담당).
reconciler.configure_share_state_router_deps(
    proxy=_proxy, touch_telemetry=touch_generation_telemetry
)


@pytest.fixture
def isolated_content_db(monkeypatch, tmp_path):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content_hub.db"))
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    repo.set_setting("shared_server_url", "http://share.example.test/")
    repo.set_setting("shared_server_token", "token")
    monkeypatch.setattr(reconciler._proxy, "proxying", lambda: True)
    try:
        yield
    finally:
        db.flush_pool()


def _seed_generation(
    generation_id: str,
    job_id: str,
    *,
    shared: bool = False,
    final: bool = False,
) -> str:
    gen_id = repo.create_local_generation(
        {"model": "test-model", "prompt": "share reconciliation"},
        "me",
        generation_id=generation_id,
    )
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE generation SET status='done', job_id=? WHERE id=?",
            (job_id, gen_id),
        )
    if shared:
        repo.publish(gen_id, "me", "team")
    if final:
        repo.set_final(gen_id, True, "me")
    return gen_id


def _release(ref: dict) -> None:
    assert repo.release_share_state_intent_claim(
        ref["intent_id"], ref["intent_seq"], ref["claim_token"]
    )


@pytest.mark.parametrize("case", ["unknown", "expired", "pending", "rejected", "lost_before", "lost_during"])
def test_blocked_legacy_watch_preserves_expiry_known_results_and_claim(isolated_content_db, monkeypatch, case):
    from fastapi import HTTPException
    from app.services import share_commands
    gid = _seed_generation("legacy-local", "legacy-job")
    ref = repo.prepare_share_state_intent("http://share.example.test", job_anchor="legacy-job", local_id=gid,
        operation_kind="publish", desired_shared=True, desired_final=False, base_shared=False, base_final=False)
    assert repo.store_share_command(ref, share_commands.build_command("legacy", gid, "publish_bundle", {"share_revision": 0}))
    with db.get_connection() as conn:
        if case in ("pending", "rejected"):
            conn.execute("UPDATE share_state_intent SET status=? WHERE intent_id=?", (case, ref["intent_id"]))
        if case == "expired":
            conn.execute("UPDATE share_state_intent SET observed_state_json=? WHERE intent_id=?",
                         (json.dumps({"result_unknown": True, "unknown_since": "2000-01-01 00:00:00"}), ref["intent_id"]))
    intent = repo.get_share_state_intent(ref["intent_id"])
    frozen = intent["remote_command_json"]
    def blocked(*args):
        raise HTTPException(409, "comfy_public_republish_required")
    replay = mock.Mock(side_effect=blocked)
    monkeypatch.setattr(share_commands, "replay", replay)
    observed = {"id": gid, "shared": False, "is_final": False}
    after_release = []
    def observe(*args):
        if case == "lost_during":
            _release(ref)
            after_release.append(repo.get_share_state_intent(ref["intent_id"]))
        return dict(observed)
    monkeypatch.setattr(reconciler, "_observe_remote_state", observe)
    apply = mock.Mock(wraps=reconciler._apply_observed_local)
    monkeypatch.setattr(reconciler, "_apply_observed_local", apply)
    if case == "lost_before":
        _release(ref)
    before = repo.get_share_state_intent(ref["intent_id"])
    result = asyncio.run(reconciler._process_claimed_intent(
        intent, ref["claim_token"], "http://share.example.test", "synthetic", observed))
    saved = repo.get_share_state_intent(ref["intent_id"])
    if case.startswith("lost"):
        assert result == repo.SHARE_STATE_APPLY_CAS_LOST
        if case == "lost_during":
            before = after_release[0]
        assert saved == before
    elif case == "unknown":
        assert result == "retry" and saved["status"] == "prepared"
        assert saved["last_error_code"] == "remote_result_unknown"
        apply.assert_not_called()
    else:
        assert result == saved["status"] == "rejected"
        assert saved["last_error_code"] == "comfy_public_republish_required"
    assert saved["remote_command_json"] == frozen
    assert share_commands.request_hash(json.loads(saved["remote_command_json"])) == share_commands.request_hash(json.loads(frozen))
    if result == "rejected":
        assert repo.share_intent_outcome(ref["intent_id"], ref["intent_seq"]) == {
            "state": "failed", "reason": "comfy_public_republish_required"}
    assert replay.call_count == (0 if case == "lost_before" else 1)


@pytest.mark.parametrize("status,observed,composite,expected", [
    ("prepared", False, False, {"state": "pending"}),
    ("rejected", False, False, {"state": "failed", "reason": "comfy_public_republish_required"}),
    ("rejected", True, False, {"state": "confirmed"}),
    ("rejected", False, True, {"state": "failed", "reason": "composite_reverted"}),
])
def test_republish_outcome_keeps_observed_success_and_composite_precedence(isolated_content_db, status, observed, composite, expected):
    gid = _seed_generation("republish-local", "republish-job")
    ref = repo.prepare_share_state_intent("http://share.example.test", job_anchor="republish-job", local_id=gid,
        operation_kind="composite_finalize" if composite else "publish", desired_shared=True,
        desired_final=composite, base_shared=False, base_final=False)
    with db.get_connection() as conn:
        conn.execute("UPDATE share_state_intent SET status=?, last_error_code=?, observed_state_json=? WHERE intent_id=?",
                     (status, "comfy_public_republish_required", json.dumps({"shared": observed, "is_final": False}), ref["intent_id"]))
    assert repo.share_intent_outcome(ref["intent_id"], ref["intent_seq"]) == expected


def test_scheme_login_keeps_target_account_pending_intent(account_hub, monkeypatch):
    from app import active_account

    hub = account_hub
    with active_account.pinned_account_scope((hub.b, "batch3-uid")):
        local_id = _seed_generation("scheme-local", "scheme-job")
        ref = repo.prepare_share_state_intent(
            hub.original, job_anchor="scheme-job", local_id=local_id,
            operation_kind="publish", desired_shared=True, desired_final=False,
            base_shared=False, base_final=False,
        )
        _release(ref)
    hub.login()
    monkeypatch.setattr(reconciler._proxy, "proxying", lambda: True)
    observed = []

    def observe(origin, token, intent):
        observed.append((origin, intent["intent_id"]))
        return {"id": "scheme-job", "job_id": "scheme-job", "shared": True, "is_final": False}

    _patch_observer(monkeypatch, observe)
    counts = asyncio.run(reconciler.run_share_state_reconciliation_cycle("scheme-worker"))
    assert counts["claimed"] == counts["converged"] == 1
    assert observed == [(hub.original, ref["intent_id"])]
    assert repo.get_share_state_intent(ref["intent_id"])["status"] == "converged"
    assert repo.get_generation(local_id)["shared"] is True


def _patch_observer(monkeypatch, observer) -> None:
    monkeypatch.setattr(reconciler, "_observe_remote_state", observer)

    def observe_batch(origin, token, intents):
        return {
            str(intent["intent_id"]): observer(origin, token, intent)
            for intent in intents
        }

    monkeypatch.setattr(reconciler, "_observe_remote_states", observe_batch)


def _pending_composite(
    local_id: str,
    job_id: str,
    *,
    base_shared: bool,
) -> dict:
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor=job_id,
        local_id=local_id,
        operation_kind="composite_finalize",
        desired_shared=True,
        desired_final=True,
        base_shared=base_shared,
        base_final=False,
    )
    assert repo.transition_share_state_intent(
        ref["intent_id"],
        ref["intent_seq"],
        ref["claim_token"],
        "pending",
        observed_state={
            "shared": True,
            "is_final": False,
            "publish_confirmed": True,
        },
    )
    _release(ref)
    return ref


def test_cycle_observation_uses_one_server_batch_request():
    intents = [
        {"intent_id": "intent-1", "job_anchor": "job-1"},
        {"intent_id": "intent-2", "server_generation_id": "server-2"},
    ]
    payload = {
        "items": {
            "job-1": {"id": "job-1", "shared": True, "is_final": False},
            "server-2": {"id": "server-2", "shared": True, "is_final": True},
        },
        "missing": [],
    }
    with mock.patch.object(
        reconciler._proxy, "raw_request", return_value=(200, payload)
    ) as request:
        observed = reconciler._observe_remote_states(
            "http://share.example.test", "stored-token", intents
        )

    assert observed["intent-1"]["shared"] is True
    assert observed["intent-2"]["is_final"] is True
    request.assert_called_once_with(
        "POST",
        "http://share.example.test/api/generations/batch",
        token="stored-token",
        body={"gen_ids": ["job-1", "server-2"]},
        timeout=15,
    )


def test_restart_cycle_converges_prepared_and_waiting_local_rows(
    isolated_content_db, monkeypatch
):
    prepared_id = _seed_generation("local-prepared", "job-prepared")
    waiting_id = _seed_generation("local-waiting", "job-waiting")
    prepared = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-prepared",
        local_id=prepared_id,
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    _release(prepared)  # 크래시 뒤 재시작에서 만료 lease가 회수된 상태
    waiting = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-waiting",
        local_id=waiting_id,
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    assert repo.mark_share_state_intent_waiting_local(
        waiting["intent_id"], waiting["intent_seq"], waiting["claim_token"]
    )

    _patch_observer(
        monkeypatch,
        lambda _origin, _token, intent: {
            "id": intent["job_anchor"],
            "job_id": intent["job_anchor"],
            "shared": True,
            "is_final": False,
        },
    )

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("restart-worker")
    )

    assert counts["claimed"] == 2
    assert counts["converged"] == 2
    assert repo.get_generation(prepared_id)["shared"] is True
    assert repo.get_generation(waiting_id)["shared"] is True
    assert repo.get_share_state_intent(prepared["intent_id"])["status"] == "converged"
    assert repo.get_share_state_intent(waiting["intent_id"])["status"] == "converged"


@pytest.mark.parametrize(
    ("ledger_status", "observed", "expected_status", "expected_error", "unknown_since"),
    [
        (
            "prepared",
            {"id": "remote-only", "shared": True, "is_final": False},
            "converged",
            "local_mirror_skipped_no_target",
            None,
        ),
        (
            # '이전 상태' 관측은 지켜보는 기한이 지난 뒤에야 거절이다(아래 '결과를 모르는 요청' 시험들)
            "prepared",
            {"id": "remote-only", "shared": False, "is_final": False},
            "rejected",
            "remote_result_unknown_expired",
            "2000-01-01 00:00:00",
        ),
        (
            "pending",
            {"id": "remote-only", "shared": False, "is_final": False},
            "superseded",
            "local_target_missing",
            None,
        ),
    ],
    ids=["desired", "prepared-at-base-after-watch", "other-observation"],
)
def test_remote_only_no_target_closes_from_server_observation(
    isolated_content_db,
    monkeypatch,
    ledger_status,
    observed,
    expected_status,
    expected_error,
    unknown_since,
):
    unrelated_id = _seed_generation(
        "local-unrelated", "job-unrelated", shared=True, final=True
    )
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="remote-only",
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    if ledger_status != "prepared":
        assert repo.transition_share_state_intent(
            ref["intent_id"],
            ref["intent_seq"],
            ref["claim_token"],
            ledger_status,
        )
    if unknown_since:
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE share_state_intent SET observed_state_json=? WHERE intent_id=?",
                (
                    json.dumps({"result_unknown": True, "unknown_since": unknown_since}),
                    ref["intent_id"],
                ),
            )
    _release(ref)
    _patch_observer(monkeypatch, lambda *_args: dict(observed))

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("remote-only-worker")
    )

    assert counts[expected_status] == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert row["status"] == expected_status
    assert row["last_error_code"] == expected_error
    # 기한으로 닫은 원장은 그 표식을 관측 기록에 남긴다
    assert json.loads(row["observed_state_json"]) == observed | (
        {"unknown_watch_expired": True} if unknown_since else {}
    )
    unrelated = repo.get_generation(unrelated_id)
    assert unrelated["shared"] is True
    assert unrelated["is_final"] is True


@pytest.mark.parametrize(
    ("fail_streak", "expected_status", "expected_fail_streak"),
    [(4, "waiting_local", 5), (5, "rejected", 5)],
    ids=["retry-before-limit", "reject-at-limit"],
)
def test_lost_local_target_has_bounded_retry(
    isolated_content_db,
    monkeypatch,
    fail_streak,
    expected_status,
    expected_fail_streak,
):
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="remote-lost",
        local_id="local-lost",
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET status='waiting_local', fail_streak=? "
            "WHERE intent_id=?",
            (fail_streak, ref["intent_id"]),
        )
    _release(ref)
    observed = {
        "id": "remote-lost",
        "shared": True,
        "is_final": False,
    }
    _patch_observer(monkeypatch, lambda *_args: dict(observed))

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("lost-local-worker")
    )

    assert counts[expected_status] == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert row["status"] == expected_status
    assert row["fail_streak"] == expected_fail_streak
    assert row["last_error_code"] == "local_target_lost"
    assert json.loads(row["observed_state_json"]) == observed
    assert (row["next_retry_at"] is not None) is (expected_status == "waiting_local")


def test_apply_cas_lost_does_not_schedule_local_retry():
    intent = {"intent_id": "stale-intent", "intent_seq": 1, "fail_streak": 0}
    observed = {"id": "remote", "shared": True, "is_final": False}
    with (
        mock.patch.object(
            reconciler,
            "_apply_observed_local",
            return_value=repo.SHARE_STATE_APPLY_CAS_LOST,
        ),
        mock.patch.object(reconciler, "_mark_retry") as mark_retry,
    ):
        result = asyncio.run(
            reconciler._apply_or_retry(
                intent,
                "stale-claim",
                observed,
                status="converged",
            )
        )

    assert result == repo.SHARE_STATE_APPLY_CAS_LOST
    mark_retry.assert_not_called()


def test_remote_observation_supersedes_stale_finalize_without_blind_replay(
    isolated_content_db, monkeypatch
):
    gen_id = _seed_generation("local-final", "job-final", shared=True, final=True)
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-final",
        local_id=gen_id,
        operation_kind="finalize",
        desired_shared=True,
        desired_final=True,
        base_shared=True,
        base_final=False,
    )
    assert repo.transition_share_state_intent(
        ref["intent_id"],
        ref["intent_seq"],
        ref["claim_token"],
        "pending",
        observed_state={"shared": True, "is_final": True},
    )
    _release(ref)
    _patch_observer(
        monkeypatch,
        lambda *_args: {
            "id": "job-final",
            "job_id": "job-final",
            "shared": True,
            "is_final": False,
        },
    )
    remote_mutation = mock.Mock()
    monkeypatch.setattr(reconciler, "_unpublish_remote", remote_mutation)

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("blind-worker")
    )

    assert counts["superseded"] == 1
    assert repo.get_generation(gen_id)["shared"] is True
    assert repo.get_generation(gen_id)["is_final"] is False
    assert repo.get_share_state_intent(ref["intent_id"])["status"] == "superseded"
    remote_mutation.assert_not_called()


def test_composite_partial_without_publish_proof_defers_cleanup(
    isolated_content_db, monkeypatch
):
    new_share_id = _seed_generation("local-new-share", "job-new-share", shared=True)
    existing_share_id = _seed_generation(
        "local-existing-share", "job-existing-share", shared=True
    )
    new_share = _pending_composite(
        new_share_id, "job-new-share", base_shared=False
    )
    existing_share = _pending_composite(
        existing_share_id, "job-existing-share", base_shared=True
    )

    _patch_observer(
        monkeypatch,
        lambda _origin, _token, intent: {
            "id": intent["job_anchor"],
            "job_id": intent["job_anchor"],
            "shared": True,
            "is_final": False,
        },
    )
    cleanup_calls: list[str] = []

    def cleanup(_origin, _token, intent):
        cleanup_calls.append(intent["job_anchor"])
        return {
            "id": intent["job_anchor"],
            "shared": False,
            "is_final": False,
            "cleanup": "unpublished",
        }

    monkeypatch.setattr(reconciler, "_unpublish_remote", cleanup)

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("composite-worker")
    )

    assert counts["rejected"] == 2
    # H3: 최초 발행 revision·DB 세대가 없는 옛 합성 원장은 관측만으로 공유를 거두지 않는다.
    assert cleanup_calls == []
    assert repo.get_generation(new_share_id)["shared"] is True
    assert repo.get_generation(existing_share_id)["shared"] is True
    assert repo.get_share_state_intent(new_share["intent_id"])["status"] == "rejected"
    assert repo.get_share_state_intent(existing_share["intent_id"])["status"] == "rejected"
    assert repo.share_intent_outcome(new_share["intent_id"], new_share["intent_seq"]) == {
        "state": "failed", "reason": "share_correction_deferred"}
    assert repo.share_intent_outcome(existing_share["intent_id"], existing_share["intent_seq"]) == {
        "state": "failed", "reason": "composite_final_refused"}


def test_h3_current_revision_does_not_prove_legacy_publish(isolated_content_db, monkeypatch):
    gid = _seed_generation("local-legacy", "job-legacy", shared=False)
    ref = _pending_composite(gid, "job-legacy", base_shared=False)
    _patch_observer(monkeypatch, lambda *_: {"id": "server-legacy", "job_id": "job-legacy",
        "shared": True, "is_final": False, "share_revision": 99, "db_generation": "current-db"})
    cleanup = mock.Mock()
    monkeypatch.setattr(reconciler, "_unpublish_remote", cleanup)
    counts = asyncio.run(reconciler.run_share_state_reconciliation_cycle("legacy-worker"))
    assert counts["rejected"] == 1
    cleanup.assert_not_called()
    assert repo.get_generation(gid)["shared"] is True
    assert repo.share_intent_outcome(ref["intent_id"], ref["intent_seq"]) == {
        "state": "failed", "reason": "share_correction_deferred"}


def test_h3_modern_cleanup_without_database_generation_defers(isolated_content_db, monkeypatch):
    from app.services import share_commands
    gid = _seed_generation("local-no-generation", "job-no-generation", shared=True)
    ref = repo.prepare_share_state_intent("http://share.example.test", job_anchor="job-no-generation", local_id=gid,
        operation_kind="composite_finalize", desired_shared=True, desired_final=True, base_shared=False, base_final=False)
    command = share_commands.build_command("old-publish", "server-no-generation", "publish_bundle", {"share_revision": 1})
    assert repo.store_share_command(ref, command)
    intent = repo.get_share_state_intent(ref["intent_id"])
    replay = mock.Mock()
    monkeypatch.setattr(share_commands, "replay", replay)
    observed = {"id": "server-no-generation", "job_id": "job-no-generation", "shared": True,
                "is_final": False, "share_revision": 9, "db_generation": "current-db"}
    result = asyncio.run(reconciler._process_modern_composite_partial(
        intent, ref["claim_token"], "http://share.example.test", "fixture", observed, 2, ("job-no-generation",)))
    assert result == "rejected"
    replay.assert_not_called()
    assert repo.get_generation(gid)["shared"] is True
    assert repo.share_intent_outcome(ref["intent_id"], ref["intent_seq"]) == {
        "state": "failed", "reason": "share_correction_deferred"}


@pytest.mark.parametrize("conflict", [False, True])
def test_h3_saved_publish_proof_uses_original_revision_and_generation(isolated_content_db, monkeypatch, conflict):
    from app.services import share_commands
    gid = _seed_generation("local-proof", "job-proof", shared=True)
    ref = repo.prepare_share_state_intent("http://share.example.test", job_anchor="job-proof", local_id=gid,
        operation_kind="composite_finalize", desired_shared=True, desired_final=True, base_shared=False, base_final=False)
    command = share_commands.build_command("publish-proof", "server-proof", "publish_bundle",
        {"share_revision": 3, "db_generation": "original-db"})
    receipt = {"operation_id": command["operation_id"], "request_hash": share_commands.request_hash(command),
               "state": "completed", "result_code": "ok", "share_revision": 4}
    assert repo.store_share_command(ref, command, receipt)
    intent = repo.get_share_state_intent(ref["intent_id"])
    observed = {"id": "server-proof", "job_id": "job-proof", "shared": True, "is_final": False,
                "share_revision": 99, "db_generation": "new-db" if conflict else "original-db"}
    monkeypatch.setattr(reconciler, "_observe_remote_state", lambda *_: dict(observed))
    unconditional = mock.Mock()
    monkeypatch.setattr(reconciler, "_unpublish_remote", unconditional)
    sent = []
    def replay(_proxy, row, *_):
        cleanup = json.loads(row["remote_command_json"])
        sent.append(cleanup)
        if conflict:
            raise HTTPException(409, "share_revision_conflict")
        return {"current": {**observed, "shared": False}, "receipt": {"share_revision": 5}}
    monkeypatch.setattr(share_commands, "replay", replay)
    result = asyncio.run(reconciler._process_composite_partial(
        intent, ref["claim_token"], "http://share.example.test", "fixture", observed, ("job-proof",)))
    assert result == ("superseded" if conflict else "rejected")
    assert len(sent) == 1 and sent[0]["command_kind"] == "unpublish"
    assert sent[0]["expected_revision"] == 4
    assert sent[0]["db_generation"] == "original-db"
    assert repo.get_generation(gid)["shared"] == conflict
    unconditional.assert_not_called()


def test_claim_scopes_to_server_origin_and_avoids_starvation(isolated_content_db):
    """R5 2-A — 다른 권위 서버의 오래된 due 행이 limit 을 다 채워도 현재 origin 행이
    claim 된다(starvation 방지). 다른 서버 행은 건드리지 않는다(전환 시 재개)."""
    other_origin = "http://other.example.test"
    for index in range(4):  # limit(아래 2)보다 많은 외부 origin 행을 먼저(=더 오래된 due) 준비
        ref = repo.prepare_share_state_intent(
            other_origin,
            job_anchor=f"job-other-{index}",
            local_id=f"local-other-{index}",
            operation_kind="publish",
            desired_shared=True,
            desired_final=False,
            base_shared=False,
            base_final=False,
        )
        _release(ref)
    mine = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-mine",
        local_id="local-mine",
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    _release(mine)

    claimed = repo.claim_due_share_state_intents(
        "origin-worker",
        limit=2,
        server_origin="http://share.example.test/",  # 정규화 전 형태도 수용
    )
    assert [row["job_anchor"] for row in claimed] == ["job-mine"]
    # 외부 origin 행은 계약대로 무접촉(claim_token NULL 유지)
    with db.get_connection() as conn:
        untouched = conn.execute(
            "SELECT COUNT(*) FROM share_state_intent "
            "WHERE server_origin=? AND claim_token IS NULL",
            (repo.normalize_share_server_origin(other_origin),),
        ).fetchone()[0]
    assert untouched == 4
    # origin 미지정 호출(기존 호출자 계약)은 종전대로 전 origin due 를 본다
    legacy = repo.claim_due_share_state_intents("legacy-worker", limit=10)
    assert len(legacy) == 4

    # 코덱스 P2 — 최종 SELECT 의 origin 조건 고정: 같은 token 으로 이미 잡혀 있던 외부
    # origin 행이 있어도 origin 스코프 claim 결과에 섞여 나오면 안 된다.
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET claim_token='mixed-worker', "
            "lease_until=datetime('now','+120 seconds') "
            "WHERE server_origin=? AND job_anchor='job-other-0'",
            (repo.normalize_share_server_origin(other_origin),),
        )
    repo.release_share_state_intent_claim(mine["intent_id"], mine["intent_seq"], "origin-worker")
    mixed = repo.claim_due_share_state_intents(
        "mixed-worker", limit=10, server_origin="http://share.example.test"
    )
    assert [row["job_anchor"] for row in mixed] == ["job-mine"]  # 외부 행 미혼입


def test_lost_lease_renewal_blocks_stale_remote_cleanup(
    isolated_content_db, monkeypatch
):
    """R5 reconciler-2 — 관측 락 해제 후 lease 갱신에 진(새 intent_seq 가 이긴) stale
    worker 는 그 행을 만지지 않는다. 종전엔 낡은 관측으로 composite partial 의 원격
    unpublish 까지 실행한 뒤에야 로컬 CAS 에서 졌다."""
    gen_id = _seed_generation("local-stale", "job-stale", shared=True)
    _pending_composite(gen_id, "job-stale", base_shared=False)

    _patch_observer(
        monkeypatch,
        lambda _origin, _token, intent: {
            "id": intent["job_anchor"],
            "job_id": intent["job_anchor"],
            "shared": True,
            "is_final": False,
        },
    )
    cleanup = mock.Mock()
    monkeypatch.setattr(reconciler, "_unpublish_remote", cleanup)
    monkeypatch.setattr(
        reconciler.repo,
        "renew_share_state_intent_lease",
        lambda *args, **kwargs: False,
    )

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("stale-worker")
    )

    assert counts["claimed"] == 1
    assert counts.get("cas_lost") == 1
    cleanup.assert_not_called()  # stale worker 의 원격 정리 차단이 핵심 계약
    assert repo.get_generation(gen_id)["shared"] is True  # 로컬 상태도 불변


def test_new_request_finished_while_waiting_for_the_lock_blocks_stale_remote_cleanup(
    isolated_content_db, monkeypatch
):
    """Codex 4차 검토 — 사이클의 lease 갱신은 잠금 **전**이다. 갱신에 성공한 뒤 잠금을 기다리는 사이 같은 원장의 새 요청
    (보류)이 서버·로컬 반영까지 끝내면, 옛 작업은 잠금을 얻고도 원격 unpublish 를 보내면 안 된다(로컬 CAS 로는 못 되돌린다)."""
    gen_id = _seed_generation("local-stale", "job-stale", shared=True)
    _pending_composite(gen_id, "job-stale", base_shared=False)
    held_now = {"id": "job-stale", "job_id": "job-stale", "shared": True, "is_final": False, "is_held": True}
    _patch_observer(monkeypatch, lambda *_args: dict(held_now))
    cleanup = mock.Mock()
    monkeypatch.setattr(reconciler, "_unpublish_remote", cleanup)
    real_renew = repo.renew_share_state_intent_lease
    renewed: list[bool] = []

    def renew(intent_id, intent_seq, claim_token, **kwargs):
        ok = real_renew(intent_id, intent_seq, claim_token, **kwargs)
        renewed.append(ok)
        if len(renewed) == 1:
            # 첫 갱신(사이클 쪽) 직후 — 사용자가 같은 생성물을 보류했고 서버·로컬 반영까지 끝났다(같은 원장 · 새 seq)
            hold = repo.prepare_share_state_intent(
                "http://share.example.test",
                job_anchor="job-stale",
                local_id=gen_id,
                operation_kind="hold",
                desired_shared=True,
                desired_final=False,
                desired_held=True,
                base_shared=True,
                base_final=False,
                base_held=False,
            )
            assert (
                repo.apply_share_state_intent_local(
                    hold["intent_id"],
                    hold["intent_seq"],
                    hold["claim_token"],
                    local_id=gen_id,
                    shared=True,
                    is_final=False,
                    is_held=True,
                    observed_state={"shared": True, "is_final": False, "is_held": True},
                )
                == repo.SHARE_STATE_APPLY_APPLIED
            )
        return ok

    monkeypatch.setattr(reconciler.repo, "renew_share_state_intent_lease", renew)

    counts = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("stale-after-renew")
    )

    assert renewed == [True, False]  # 잠금 안에서 한 번 더 확인하고 진 것을 안다
    assert counts.get("cas_lost") == 1
    cleanup.assert_not_called()
    local = repo.get_generation(gen_id)
    assert (local["shared"], local["is_held"]) == (True, True)  # 방금 한 보류가 남는다


def test_auth_required_row_resumes_after_relogin_kick(
    isolated_content_db, monkeypatch
):
    gen_id = _seed_generation("local-auth", "job-auth")
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-auth",
        local_id=gen_id,
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    _release(ref)

    def auth_required(*_args):
        raise reconciler._RemoteAuthRequired()

    _patch_observer(monkeypatch, auth_required)
    first = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("auth-worker-1")
    )
    assert first["auth_required"] == 1
    assert repo.get_share_state_intent(ref["intent_id"])["status"] == "auth_required"

    with (
        mock.patch.object(
            publish,
            "_http_json",
            return_value=(
                200,
                {
                    "token": "renewed-token",
                    "account": {
                        "email": "artist@example.com",
                        "name": "Artist",
                        "global_roles": [],
                    },
                },
            ),
        ),
        mock.patch.object(publish, "_switch_account_db"),
        mock.patch.object(publish, "kick_share_state_reconciler") as kick,
    ):
        publish.shared_server_login(
            publish.SharedLoginIn(
                url="http://share.example.test",
                email="artist@example.com",
                password="password",
            ),
            # R7 0-A loopback 가드 — 로그인 라우트는 이 PC 브라우저 전용
            Request({"type": "http", "client": ("127.0.0.1", 40000), "headers": []}),
        )
    kick.assert_called_once_with()
    _patch_observer(
        monkeypatch,
        lambda *_args: {
            "id": "job-auth",
            "job_id": "job-auth",
            "shared": True,
            "is_final": False,
        },
    )

    second = asyncio.run(
        reconciler.run_share_state_reconciliation_cycle("auth-worker-2")
    )

    assert second["converged"] == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert row["status"] == "converged"
    assert json.loads(row["observed_state_json"])["shared"] is True
    assert repo.get_generation(gen_id)["shared"] is True

# ── 결과를 모르는 요청(시간 초과·응답 유실) — 2026-10-14 격리 실측(허브 → 늦은 서버) ──
#  허브가 60초에 "실패"로 답한 뒤 서버가 밀려 있던 최종 요청을 처리했다. 원장에는 서버 id 만 있어(로컬 행은 job_id 로만
#  이어진다) ① 관측이 최종이어도 내 로컬 행을 못 찾아 converged(local_mirror_skipped_no_target) ② 관측이 먼저 처리돼
#  '이전 상태'면 그 자리에서 rejected 로 닫혀, 뒤에 온 최종을 영영 놓쳤다.
#  지금: 결과 불명(prepared)은 '바라던 상태'가 보일 때까지 닫지 않고 지켜본다(기한 하루). 로컬 행은 관측의 job_id 로도 찾는다.
def _prepared_by_server_id(server_id: str, *, local_id: str | None = None) -> dict:
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        server_generation_id=server_id,
        local_id=local_id,
        operation_kind="finalize",
        desired_shared=True,
        desired_final=True,
        base_shared=True,
        base_final=False,
        desired_held=False,
        base_held=False,
    )
    _release(ref)  # 결과 불명 — 라우트가 claim 만 돌려준 상태(_record_proxy_failure)
    return ref


def _observed(
    server_id: str, job_id: str | None, *, final: bool, shared: bool = True
) -> dict:
    state = {"id": server_id, "shared": shared, "is_final": final, "is_held": False}
    if job_id is not None:
        state["job_id"] = job_id
    if final:
        state["final_by"] = "supervisor"
    return state


def _retry_now(intent_id: str) -> None:
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET next_retry_at=NULL WHERE intent_id=?",
            (intent_id,),
        )


def _set_origin(generation_id: str, origin: str, status: str = "done") -> None:
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE generation SET origin=?, status=? WHERE id=?",
            (origin, status, generation_id),
        )


def _cycle(name: str) -> dict:
    return asyncio.run(reconciler.run_share_state_reconciliation_cycle(name))


def test_late_server_apply_converges_through_observed_job_id(
    isolated_content_db, monkeypatch
):
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    other = _seed_generation("local-other", "job-other", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")

    # 첫 관측 — 서버가 아직 그 요청을 처리하지 않았다('이전 상태'). 닫지 않고 다시 본다.
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=False)
    )
    counts = _cycle("late-1")
    assert counts.get("retry") == 1
    assert "rejected" not in counts and "converged" not in counts
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["fail_streak"], row["last_error_code"]) == (
        "prepared",
        1,
        "remote_result_unknown",
    )
    assert row["next_retry_at"] is not None and row["claim_token"] is None
    noted = json.loads(row["observed_state_json"])
    assert noted["result_unknown"] is True and noted["unknown_since"]
    assert (noted["shared"], noted["is_final"], noted["job_id"]) == (True, False, "job-mine")
    assert repo.get_generation(mine)["is_final"] is False

    # 다시 볼 때 — 그사이 서버가 밀려 있던 최종을 적용했다. 관측의 job_id 로 내 로컬 행을 찾아 맞춘다.
    _retry_now(ref["intent_id"])
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    counts = _cycle("late-2")
    assert counts.get("converged") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "converged",
        mine,
        None,
    )
    assert "result_unknown" not in json.loads(row["observed_state_json"])
    assert repo.get_generation(mine)["is_final"] is True
    assert repo.get_generation(other)["is_final"] is False  # 다른 행은 건드리지 않는다


def test_observed_final_finds_local_row_by_observed_job_id_at_once(
    isolated_content_db, monkeypatch
):
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    assert _cycle("late-once").get("converged") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    # 전에는 converged(local_mirror_skipped_no_target) 로 닫히고 로컬 행은 최종이 아닌 채 남았다
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "converged",
        mine,
        None,
    )
    assert repo.get_generation(mine)["is_final"] is True


@pytest.mark.parametrize(
    "job_id", [None, "job-nowhere"], ids=["old-server-without-job-id", "no-local-row"]
)
def test_observed_job_id_never_creates_or_guesses_a_local_row(
    isolated_content_db, monkeypatch, job_id
):
    unrelated = _seed_generation("local-unrelated", "job-unrelated", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", job_id, final=True)
    )
    with db.get_connection() as conn:
        before = conn.execute("SELECT COUNT(*) FROM generation").fetchone()[0]
    _cycle("late-none")
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "converged",
        None,
        "local_mirror_skipped_no_target",
    )
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM generation").fetchone()[0] == before
    assert repo.get_generation(unrelated)["is_final"] is False


def test_observed_job_id_prefers_the_local_original_over_a_received_copy(
    isolated_content_db, monkeypatch
):
    copy = _seed_generation("received-copy", "job-mine", shared=True)
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    _set_origin(copy, "synced")
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    _cycle("late-dup")
    assert repo.get_share_state_intent(ref["intent_id"])["local_id"] == mine
    assert repo.get_generation(mine)["is_final"] is True
    assert repo.get_generation(copy)["is_final"] is False


def test_observed_job_id_skips_the_failed_request_row_kept_beside_the_real_result(
    isolated_content_db, monkeypatch
):
    # generation_sync 가 만드는 꼴: 실패로 보존한 요청 행(origin local · failed)과 실제 결과(synced · done)가 같은 job_id.
    #  로컬본 우선으로만 고르면 실패 행에 최종이 붙는다(Codex 설계 검토).
    placeholder = _seed_generation("local-placeholder", "job-mine")
    result = _seed_generation("synced-result", "job-mine", shared=True)
    _set_origin(placeholder, "local", status="failed")
    _set_origin(result, "synced")
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    _cycle("late-placeholder")
    assert repo.get_share_state_intent(ref["intent_id"])["local_id"] == result
    assert repo.get_generation(result)["is_final"] is True
    assert repo.get_generation(placeholder)["is_final"] is False


def test_observed_job_id_does_not_pick_between_equal_candidates(
    isolated_content_db, monkeypatch
):
    first = _seed_generation("synced-a", "job-mine", shared=True)
    second = _seed_generation("synced-b", "job-mine", shared=True)
    _set_origin(first, "synced")
    _set_origin(second, "synced")
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    _cycle("late-equal")
    row = repo.get_share_state_intent(ref["intent_id"])
    # 같은 급의 후보가 둘이면 어느 쪽에도 적용하지 않는다 — '대상 없음'과 구분되는 사유로 닫는다
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "converged",
        None,
        "local_target_ambiguous",
    )
    assert repo.get_generation(first)["is_final"] is False
    assert repo.get_generation(second)["is_final"] is False


def test_two_open_ledgers_of_one_generation_each_apply_a_fresh_look(
    isolated_content_db, monkeypatch
):
    # 같은 생성물에 미종결 원장이 둘 — 팀 카드 쪽(서버 id)과 내 작업 쪽(job 앵커). 원장마다 seq·claim 을 따로 보므로 한쪽의
    #  낡은 묶음 관측이 다른 쪽이 맞춘 로컬을 덮을 수 있다. 둘 다 그 생성물의 모든 이름을 잠그고 다시 본 값만 쓴다.
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    team = _prepared_by_server_id("server-uuid-1")  # 최종을 바란다
    own = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-mine",
        local_id=mine,
        operation_kind="unfinalize",  # 최종 해제를 바란다
        desired_shared=True,
        desired_final=False,
        base_shared=True,
        base_final=True,
        desired_held=False,
        base_held=False,
    )
    _release(own)
    looks: list[str] = []

    def look_again(_origin, _token, intent):
        looks.append(intent["intent_id"])
        return _observed("server-uuid-1", "job-mine", final=True)  # 서버의 지금

    monkeypatch.setattr(
        reconciler,
        "_observe_remote_states",
        lambda _origin, _token, intents: {  # 묶음 관측은 낡았다(최종이 아님)
            str(intent["intent_id"]): _observed("server-uuid-1", "job-mine", final=False)
            for intent in intents
        },
    )
    monkeypatch.setattr(reconciler, "_observe_remote_state", look_again)
    _cycle("two-ledgers")
    assert sorted(looks) == sorted([team["intent_id"], own["intent_id"]])
    assert repo.get_generation(mine)["is_final"] is True
    row = repo.get_share_state_intent(team["intent_id"])
    assert (row["status"], row["local_id"]) == ("converged", mine)
    # 내 작업 쪽 원장은 낡은 관측('최종 아님' = 바라던 상태)으로 닫히지 않는다 — 아직 안 보이므로 계속 지켜본다
    assert repo.get_share_state_intent(own["intent_id"])["status"] == "prepared"


def test_result_unknown_survives_an_auth_detour_and_other_observations(
    isolated_content_db, monkeypatch
):
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")

    # 관측이 401 — 인증 대기로 가도 '결과 불명'은 이어진다(전에는 상태 이름이 바뀌어 다음 관측에 superseded 로 닫혔다)
    def unauthorized(*_args):
        raise reconciler._RemoteAuthRequired()

    monkeypatch.setattr(reconciler, "_observe_remote_states", unauthorized)
    assert _cycle("auth-1").get("auth_required") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert row["status"] == "auth_required"
    assert json.loads(row["observed_state_json"])["result_unknown"] is True

    # 로그인 뒤 — 서버가 '이전 상태'도 '바라던 상태'도 아닌 것을 보인다(다른 사람이 공유를 풀었다). 닫지 않는다.
    _patch_observer(
        monkeypatch,
        lambda *_args: _observed("server-uuid-1", "job-mine", final=False, shared=False),
    )
    assert _cycle("auth-2").get("retry") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["last_error_code"]) == ("prepared", "remote_result_unknown")
    local = repo.get_generation(mine)
    assert (local["shared"], local["is_final"]) == (True, False)  # 지켜보는 동안 로컬은 그대로다

    # 밀려 있던 최종이 뒤늦게 적용됐다(서버의 최종은 공유를 동반한다)
    _retry_now(ref["intent_id"])
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    assert _cycle("auth-3").get("converged") == 1
    assert repo.get_generation(mine)["is_final"] is True


@pytest.mark.parametrize(
    ("unknown_since", "expected_status"),
    [("2999-01-01 00:00:00", "prepared"), ("2000-01-01 00:00:00", "rejected")],
    ids=["within-watch-keeps-watching", "after-watch-closes"],
)
def test_result_unknown_closes_only_after_the_watch_window(
    isolated_content_db, monkeypatch, unknown_since, expected_status
):
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET fail_streak=20, observed_state_json=? WHERE intent_id=?",
            (
                json.dumps({"result_unknown": True, "unknown_since": unknown_since}),
                ref["intent_id"],
            ),
        )
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=False)
    )
    counts = _cycle("late-window")
    row = repo.get_share_state_intent(ref["intent_id"])
    # 횟수(fail_streak)로는 닫지 않는다 — 기한으로만
    assert row["status"] == expected_status
    assert counts.get("retry" if expected_status == "prepared" else "rejected") == 1
    assert ("unknown_watch_expired" in json.loads(row["observed_state_json"])) is (
        expected_status == "rejected"
    )
    # 어느 쪽이든 로컬 행은 최종이 되지 않고 공유는 그대로다(서버의 지금 상태)
    local = repo.get_generation(mine)
    assert (local["shared"], local["is_final"]) == (True, False)


def test_long_watch_does_not_spend_the_lost_local_target_retries(
    isolated_content_db, monkeypatch
):
    # 오래 지켜보며 오른 횟수가 '로컬 대상 유실'의 재시도 예산(5)을 미리 써 버리면, 유실을 처음 본 순간 바로 닫힌다
    ref = _prepared_by_server_id("server-uuid-1", local_id="local-gone-for-now")
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET fail_streak=9 WHERE intent_id=?",
            (ref["intent_id"],),
        )
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", None, final=True)
    )
    assert _cycle("late-lost").get("waiting_local") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["fail_streak"], row["last_error_code"]) == (
        "waiting_local",
        1,
        "local_target_lost",
    )


def test_a_new_request_starts_a_fresh_watch(isolated_content_db):
    ref = _prepared_by_server_id("server-uuid-1")
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE share_state_intent SET fail_streak=20, observed_state_json=? WHERE intent_id=?",
            (
                json.dumps({"result_unknown": True, "unknown_since": "2000-01-01 00:00:00"}),
                ref["intent_id"],
            ),
        )
    again = _prepared_by_server_id("server-uuid-1")  # 사용자가 다시 눌렀다 — 같은 행, 새 seq
    row = repo.get_share_state_intent(ref["intent_id"])
    assert again["intent_id"] == ref["intent_id"]
    assert (row["intent_seq"], row["fail_streak"], row["status"], row["observed_state_json"]) == (
        ref["intent_seq"] + 1,
        0,
        "prepared",
        None,
    )


# ── Codex 2차 검토(2026-10-14) — 관측의 job_id 로 처음 이을 때의 경합 · 기한 만료 길 ──
def _mark_unknown_since(intent_id: str, since: str, **columns) -> None:
    assignments = "".join(f", {name}=?" for name in columns)
    with db.get_connection() as conn:
        conn.execute(
            f"UPDATE share_state_intent SET observed_state_json=?{assignments} WHERE intent_id=?",
            (
                json.dumps({"result_unknown": True, "unknown_since": since}),
                *columns.values(),
                intent_id,
            ),
        )


def test_stale_observation_cannot_undo_a_reshare_finished_on_the_job_key(
    isolated_content_db, monkeypatch
):
    # 사건 순서: 팀 카드에서 낸 공유 해제가 시간 초과 → 서버는 늦게 해제 → 묶음 관측(해제됨) → 그 직후 사용자가 내 작업
    #  쪽에서 다시 공유(job 키로 잠그는 길 · 원장은 바로 종결) → 낡은 관측을 적용하면 방금 한 공유 표식이 지워진다.
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        server_generation_id="server-uuid-1",
        operation_kind="unpublish",
        desired_shared=False,
        desired_final=False,
        base_shared=True,
        base_final=False,
        desired_held=False,
        base_held=False,
    )
    _release(ref)
    server = {"shared": False}

    def see(*_args):
        return _observed("server-uuid-1", "job-mine", final=False, shared=server["shared"])

    def batch(_origin, _token, intents):
        stale = {str(intent["intent_id"]): see() for intent in intents}
        # 묶음 관측이 끝난 직후, 항목별 처리 전에 내 작업 쪽 '다시 공유'가 끝난다
        again = repo.prepare_share_state_intent(
            "http://share.example.test",
            job_anchor="job-mine",
            local_id=mine,
            operation_kind="publish",
            desired_shared=True,
            desired_final=False,
            base_shared=True,
            base_final=False,
        )
        assert (
            repo.apply_share_state_intent_local(
                again["intent_id"],
                again["intent_seq"],
                again["claim_token"],
                local_id=mine,
                shared=True,
                is_final=False,
                observed_state={"shared": True, "is_final": False},
            )
            == repo.SHARE_STATE_APPLY_APPLIED
        )
        server["shared"] = True
        return stale

    monkeypatch.setattr(reconciler, "_observe_remote_states", batch)
    monkeypatch.setattr(reconciler, "_observe_remote_state", see)
    counts = _cycle("stale-link")
    assert repo.get_generation(mine)["shared"] is True  # 다시 한 공유가 남는다
    # 해제 요청은 '바라던 상태가 아직 아님'으로 계속 지켜본다(닫지도, 로컬을 바꾸지도 않는다)
    assert counts.get("retry") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"]) == ("prepared", None)


@pytest.mark.parametrize("ledger", ["server-id-only", "own-anchor"])
def test_looks_again_while_holding_every_name_of_the_generation(
    isolated_content_db, monkeypatch, ledger
):
    # 팀 카드 쪽 조작은 서버 id 로, 내 작업 쪽 조작은 job 앵커로 잠근다. 조정기는 어느 쪽 원장이든 두 이름을 다 쥐고 다시 본다.
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    if ledger == "server-id-only":
        ref = _prepared_by_server_id("server-uuid-1")
    else:
        ref = repo.prepare_share_state_intent(
            "http://share.example.test",
            job_anchor="job-mine",
            local_id=mine,
            operation_kind="finalize",
            desired_shared=True,
            desired_final=True,
            base_shared=True,
            base_final=False,
            desired_held=False,
            base_held=False,
        )
        _release(ref)
    held: list[bool] = []

    def look_again(origin, _token, _intent):
        # 다른 스레드(관측 호출)에서 두 키의 잠금을 잡아 본다 — 못 잡아야 reconciler 가 쥐고 있는 것이다
        for remote_id in ("server-uuid-1", "job-mine"):
            entry = repo.share_state_intents._ACTION_LOCKS.get(
                repo.share_state_identity_key(origin, job_anchor=remote_id)
            )
            free = entry is None or entry[0].acquire(blocking=False)
            if entry is not None and free:
                entry[0].release()
            held.append(not free)
        return _observed("server-uuid-1", "job-mine", final=True)

    monkeypatch.setattr(
        reconciler,
        "_observe_remote_states",
        lambda _origin, _token, intents: {
            str(intent["intent_id"]): _observed("server-uuid-1", "job-mine", final=True)
            for intent in intents
        },
    )
    monkeypatch.setattr(reconciler, "_observe_remote_state", look_again)
    assert _cycle("link-locks").get("converged") == 1
    assert held == [True, True]
    assert repo.get_share_state_intent(ref["intent_id"])["local_id"] == mine


def test_generation_with_a_single_name_does_not_look_again(isolated_content_db, monkeypatch):
    # 서버 id 와 job 앵커가 같은 생성물(이름이 하나)은 전과 같다 — 잡을 다른 키가 없고, 다시 보지도 않는다
    mine = _seed_generation("local-mine", "job-mine")
    ref = repo.prepare_share_state_intent(
        "http://share.example.test",
        job_anchor="job-mine",
        local_id=mine,
        operation_kind="publish",
        desired_shared=True,
        desired_final=False,
        base_shared=False,
        base_final=False,
    )
    _release(ref)

    def never(*_args):
        raise AssertionError("이름이 하나인 생성물은 다시 관측하지 않는다")

    monkeypatch.setattr(
        reconciler,
        "_observe_remote_states",
        lambda _origin, _token, intents: {
            str(intent["intent_id"]): _observed("job-mine", "job-mine", final=False)
            for intent in intents
        },
    )
    monkeypatch.setattr(reconciler, "_observe_remote_state", never)
    assert _cycle("single-name").get("converged") == 1
    assert repo.get_generation(mine)["shared"] is True


def test_reused_ledger_cannot_undo_what_finished_on_the_job_key(
    isolated_content_db, monkeypatch
):
    # Codex 3차 검토: 한 번 맞춘 원장은 local_id 를 기억한다(새 요청의 UPSERT 도 지우지 않는다). 그 원장의 다음 요청이
    #  시간 초과되면 — 대상을 이미 안다고 해서 내 작업 쪽 조작과 같은 키를 쥔 것은 아니다.
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    first = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    assert _cycle("reuse-1").get("converged") == 1
    assert repo.get_generation(mine)["is_final"] is True

    # 같은 팀 카드에서 '최종 해제' → 시간 초과(결과 불명). 원장은 같은 행 · 새 seq · local_id 그대로
    again = repo.prepare_share_state_intent(
        "http://share.example.test",
        server_generation_id="server-uuid-1",
        operation_kind="unfinalize",
        desired_shared=True,
        desired_final=False,
        base_shared=True,
        base_final=True,
        desired_held=False,
        base_held=False,
    )
    _release(again)
    assert (again["intent_id"], again["local_id"]) == (first["intent_id"], mine)
    server = {"final": False}  # 서버는 늦게 해제를 적용했다

    def see(*_args):
        return _observed("server-uuid-1", "job-mine", final=server["final"])

    def batch(_origin, _token, intents):
        stale = {str(intent["intent_id"]): see() for intent in intents}
        # 묶음 관측 직후 내 작업 쪽에서 다시 최종으로 올린다(job 키로 잠그는 길 · 원장은 바로 종결)
        mine_side = repo.prepare_share_state_intent(
            "http://share.example.test",
            job_anchor="job-mine",
            local_id=mine,
            operation_kind="finalize",
            desired_shared=True,
            desired_final=True,
            base_shared=True,
            base_final=False,
        )
        assert (
            repo.apply_share_state_intent_local(
                mine_side["intent_id"],
                mine_side["intent_seq"],
                mine_side["claim_token"],
                local_id=mine,
                shared=True,
                is_final=True,
                final_by="supervisor",
                observed_state={"shared": True, "is_final": True},
            )
            == repo.SHARE_STATE_APPLY_APPLIED
        )
        server["final"] = True
        return stale

    monkeypatch.setattr(reconciler, "_observe_remote_states", batch)
    monkeypatch.setattr(reconciler, "_observe_remote_state", see)
    assert _cycle("reuse-2").get("retry") == 1
    assert repo.get_generation(mine)["is_final"] is True  # 방금 올린 최종이 남는다
    assert repo.get_share_state_intent(first["intent_id"])["status"] == "prepared"


def test_observed_job_id_skips_a_row_that_belongs_to_another_job(
    isolated_content_db, monkeypatch
):
    # 로컬 id 가 우연히 그 job_id 와 같아도, 그 행의 job_id 가 다른 값이면 다른 생성물이다(내 작업 쪽은 그 job_id 로 잠근다)
    other = _seed_generation("job-mine", "job-k", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    _cycle("other-job")
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "converged",
        None,
        "local_mirror_skipped_no_target",
    )
    assert repo.get_generation(other)["is_final"] is False


def test_ledger_that_remembers_its_row_does_not_switch_to_another_by_job_id(
    isolated_content_db, monkeypatch
):
    # local_id 를 기억하는 원장은 그 행이 잠깐 없을 때 전처럼 기다린다 — 관측의 job_id 로 다른 행(받은 사본)에 옮겨 붙지 않는다
    other = _seed_generation("received-copy", "job-mine", shared=True)
    _prepared_by_server_id("server-uuid-1", local_id="local-gone-for-now")
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=True)
    )
    assert _cycle("remembered-row").get("waiting_local") == 1
    assert repo.get_generation(other)["is_final"] is False


def test_target_whose_key_is_not_held_waits_for_the_next_cycle(
    isolated_content_db, monkeypatch
):
    # 잠근 뒤 다시 보니 서버가 다른 job_id 를 말한다(있을 수 없는 일에 가깝다) — 쥐지 않은 키의 로컬 행에는 쓰지 않는다
    first = _seed_generation("local-a", "job-a", shared=True)
    second = _seed_generation("local-b", "job-b", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    monkeypatch.setattr(
        reconciler,
        "_observe_remote_states",
        lambda _origin, _token, intents: {
            str(intent["intent_id"]): _observed("server-uuid-1", "job-a", final=True)
            for intent in intents
        },
    )
    monkeypatch.setattr(
        reconciler,
        "_observe_remote_state",
        lambda *_args: _observed("server-uuid-1", "job-b", final=True),
    )
    assert _cycle("key-not-held").get("retry") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        "pending",
        None,
        "local_target_key_not_held",
    )
    assert repo.get_generation(first)["is_final"] is False
    assert repo.get_generation(second)["is_final"] is False

    # 다음에는 처음부터 그 job_id 로 잠그고 본다
    _retry_now(ref["intent_id"])
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-b", final=True)
    )
    assert _cycle("key-held").get("converged") == 1
    assert repo.get_generation(second)["is_final"] is True
    assert repo.get_generation(first)["is_final"] is False


def test_watch_expiry_gives_a_lost_local_target_its_full_retries(
    isolated_content_db, monkeypatch
):
    # 기한이 찬 순간 로컬 대상이 잠깐 없으면(계정 DB 전환 등) — 지켜보며 오른 횟수 때문에 그 자리에서 닫히면 안 된다
    ref = _prepared_by_server_id("server-uuid-1", local_id="local-gone-for-now")
    _mark_unknown_since(ref["intent_id"], "2000-01-01 00:00:00", fail_streak=9)
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", None, final=False)
    )
    assert _cycle("expired-lost").get("waiting_local") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["fail_streak"], row["last_error_code"]) == (
        "waiting_local",
        1,
        "local_target_lost",
    )

    # 로컬 대상이 돌아온 다음 사이클 — 기한으로 닫는다는 기록과 그 종결 이름('이전 상태' = rejected)을 잃지 않는다
    back = _seed_generation("local-gone-for-now", "job-mine", shared=True)
    _retry_now(ref["intent_id"])
    assert _cycle("expired-back").get("rejected") == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"]) == ("rejected", back)
    assert json.loads(row["observed_state_json"])["unknown_watch_expired"] is True
    local = repo.get_generation(back)
    assert (local["shared"], local["is_final"]) == (True, False)


@pytest.mark.parametrize(
    ("seconds_short", "expected_status"),
    [(1, "prepared"), (0, "rejected")],
    ids=["one-second-before", "exactly-at-the-limit"],
)
def test_watch_window_ends_exactly_at_its_limit(
    isolated_content_db, monkeypatch, seconds_short, expected_status
):
    _seed_generation("local-mine", "job-mine", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    _mark_unknown_since(ref["intent_id"], "2026-10-13 00:00:00")
    now = datetime(2026, 10, 14, tzinfo=timezone.utc) - timedelta(seconds=seconds_short)
    monkeypatch.setattr(reconciler, "_utc_now", lambda: now)
    _patch_observer(
        monkeypatch, lambda *_args: _observed("server-uuid-1", "job-mine", final=False)
    )
    _cycle("watch-boundary")
    assert repo.get_share_state_intent(ref["intent_id"])["status"] == expected_status


@pytest.mark.parametrize(
    ("ledger_status", "shared", "expected_status"),
    [("prepared", False, "superseded"), ("auth_required", True, "rejected")],
    ids=["another-state", "base-state-after-an-auth-detour"],
)
def test_watch_expiry_closes_by_the_old_rule_and_follows_the_server(
    isolated_content_db, monkeypatch, ledger_status, shared, expected_status
):
    # 기한이 차면 전과 같은 이름으로 닫는다 — '이전 상태'면 rejected, 그 밖이면 superseded. 인증 대기를 거쳤어도 같다.
    mine = _seed_generation("local-mine", "job-mine", shared=True)
    ref = _prepared_by_server_id("server-uuid-1")
    _mark_unknown_since(ref["intent_id"], "2000-01-01 00:00:00", status=ledger_status)
    _patch_observer(
        monkeypatch,
        lambda *_args: _observed("server-uuid-1", "job-mine", final=False, shared=shared),
    )
    assert _cycle("expired-rule").get(expected_status) == 1
    row = repo.get_share_state_intent(ref["intent_id"])
    assert (row["status"], row["local_id"], row["last_error_code"]) == (
        expected_status,
        mine,
        None,
    )
    assert json.loads(row["observed_state_json"])["unknown_watch_expired"] is True
    local = repo.get_generation(mine)
    assert (local["shared"], local["is_final"]) == (shared, False)  # 서버의 지금 상태
