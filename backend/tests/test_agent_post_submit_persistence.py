"""Post-submit local I/O failures must preserve paid jobs without another create.

All CLI/HTTP boundaries are synthetic. SQLite lives only under pytest tmp_path.
The new retry limit is per due job in _poll_active_jobs; existing outbox replay
has its own budget and is intentionally not counted as the same attempt.
"""

from __future__ import annotations

import importlib.util
import io
import json
import sqlite3
import urllib.error
from concurrent.futures import Future
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.parse import urlsplit

import pytest


SERVER = "http://synthetic.invalid:9"
ACCOUNT = "synthetic@example.invalid"
TOKEN = "synthetic-token-sentinel"
JOB_IDS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]


class InlineExecutor:
    """Exercise the real harvest loop deterministically without worker threads."""

    def __init__(self, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def submit(self, function, *args):
        future = Future()
        try:
            future.set_result(function(*args))
        except Exception as exc:
            future.set_exception(exc)
        return future


@pytest.fixture
def harness(tmp_path, monkeypatch):
    path = Path(__file__).resolve().parents[2] / "agent_push.py"
    spec = importlib.util.spec_from_file_location("agent_post_submit_target", path)
    agent = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(agent)
    state_path = tmp_path / "agent-state.db"
    assert state_path.resolve().is_relative_to(tmp_path.resolve())
    monkeypatch.setattr(agent, "_agent_state_path", lambda: str(state_path))
    clock = SimpleNamespace(now=100.0)
    agent.time = SimpleNamespace(monotonic=lambda: clock.now, time=lambda: 1000.0 + clock.now)
    agent.ThreadPoolExecutor = InlineExecutor
    agent._cli_account_email = Mock(return_value=ACCOUNT)
    credentials = tmp_path / "credentials.json"
    credentials.write_bytes(b"stable")
    monkeypatch.setenv("HIGGSFIELD_CREDENTIALS_PATH", str(credentials))
    agent._load_upload_cache = lambda account: {}
    agent._allowed_params = lambda cli, model: set()
    agent._ensure_request_workspace = lambda cli, workspace: ("synthetic-workspace", None)
    agent._retry_pause = Mock()
    agent._print_cli_issue = Mock()
    agent._resolve_ref = Mock(side_effect=AssertionError("Unmocked reference"))
    agent._poll_active_jobs_original = agent._poll_active_jobs
    agent._poll_active_jobs = Mock(return_value=0)
    agent._cli_json = Mock(side_effect=AssertionError("Unmocked CLI boundary"))
    requests = [{"id": f"rid-{i}", "model": "nano-banana", "references": [],
                 "prompt": "synthetic prompt", "claim_phase": "claimed"} for i in range(2)]
    creates = []

    def cli_run(cli, *args, **kwargs):
        assert args[:2] == ("generate", "create")
        creates.append(args)
        return [JOB_IDS[len(creates) - 1]], None

    agent._run_cli_json = Mock(side_effect=cli_run)
    calls = []
    replies = {"anchor": (200, {"applied": True})}

    headers = []
    def open_response(request, **kwargs):
        assert urlsplit(request.full_url).hostname == "synthetic.invalid"
        action = urlsplit(request.full_url).path.rsplit("/", 1)[-1]
        calls.append(action)
        headers.append((action, request.get_header("X-mvhub-hf-email")))
        assert "@" not in request.full_url
        status, body = replies.get(action, (200, {"applied": True, "outcome": "applied", "asset_saved": True}))
        response = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode())
        response.status = status
        response.headers = {"X-MVHub-HF-Check": check[0]} if check[0] else {}
        return response

    monkeypatch.setattr(agent.urllib.request, "urlopen", open_response)
    monkeypatch.setattr(agent._LOCAL_OPENER, "open", open_response)  # 인증 요청은 리다이렉트 거절 통신기로 나간다

    def execute(count=1):
        agent._claim_pending = Mock(side_effect=[(200, requests[:count]), (200, [])])
        return agent.execute_pending(SERVER, TOKEN, "synthetic-cli")

    def active():
        return agent._runtime_active(SERVER, ACCOUNT)

    def poll(*, budget_end=None):
        return agent._poll_active_jobs_original(SERVER, TOKEN, "synthetic-cli", active(), ACCOUNT, budget_end)

    check = ["ok"]
    return SimpleNamespace(agent=agent, clock=clock, calls=calls, replies=replies,
                           headers=headers, check=check, requests=requests,
                           creates=creates, execute=execute, active=active, poll=poll, path=state_path)


@pytest.mark.parametrize("unknown", [False, True])
def test_hf_account_recovers_and_submits_once(harness, unknown):
    h = harness
    agent = h.agent
    agent._cli_account_email.side_effect = [OSError() if unknown else "other@example.invalid", ACCOUNT]
    h.check[0] = "unknown" if unknown else "mismatch"
    h.replies["pending"] = 200, []
    agent.tracking_pass = Mock()
    agent.push_once = Mock()
    agent._restore_update_checkpoint = Mock()
    agent._initial_cycle(SERVER, TOKEN, "cli", 1, False)
    agent.tracking_pass.assert_called_once()
    agent.push_once.assert_called_once()
    assert not h.creates and h.headers == [("pending", "" if unknown else "other@example.invalid")]
    assert agent._next_wait_seconds() == agent._DIRECT_CHECK_INTERVAL_SECONDS
    agent._begin_account_cycle()
    agent._execute_pending_for_watch_cycle(SERVER, TOKEN, "cli", {"gen-request"})
    assert h.calls == ["pending"]
    h.check[0] = "ok"
    h.replies["pending"] = 200, h.requests[:1]
    h.clock.now += agent._DIRECT_CHECK_INTERVAL_SECONDS
    agent._begin_account_cycle()
    agent._execute_pending_for_watch_cycle(SERVER, TOKEN, "cli", set())
    assert len(h.creates) == 1
    assert ("pending", ACCOUNT) in h.headers and ("begin-submission", ACCOUNT) in h.headers
    assert agent._cli_account_email.call_count == 2


def test_hf_hold_retries_after_outage_even_when_queue_is_empty(harness):
    h = harness
    agent = h.agent
    h.check[0] = "mismatch"
    h.replies["pending"] = 200, []
    agent.execute_pending(SERVER, TOKEN, "cli")
    for status in (503, 200):
        h.clock.now += agent._DIRECT_CHECK_INTERVAL_SECONDS
        agent._begin_account_cycle()
        h.check[0] = None if status == 503 else "ok"
        h.replies["pending"] = status, []
        agent._execute_pending_for_watch_cycle(SERVER, TOKEN, "cli", set())
        assert agent._next_wait_seconds() == (15 if status == 503 else None)
    assert h.calls == ["pending"] * 3
    assert not h.creates


def test_hf_standalone_sends_empty_header_on_both_requests(harness):
    h = harness
    h.agent._cli_account_email.return_value = None
    h.check[0] = "standalone"
    h.replies["pending"] = 200, h.requests[:1]
    h.agent.execute_pending(SERVER, TOKEN, "cli")
    assert h.headers[:2] == [("pending", ""), ("begin-submission", "")]
    assert len(h.creates) == 1


@pytest.mark.parametrize("status,reason,held", [
    (409, None, False), (500, None, False), (409, "other", False),
    (409, "mismatch", True), (409, "unknown", True),
])
def test_hf_begin_refusal_scope(harness, monkeypatch, status, reason, held):
    h = harness
    agent = h.agent
    original = agent._LOCAL_OPENER.open
    refused = []

    def respond(request, **kwargs):
        if "/rid-0/begin-submission" in request.full_url:
            refused.append(request)
            headers = {"X-MVHub-HF-Check": reason} if reason else {}
            raise urllib.error.HTTPError(request.full_url, status, "refused", headers, io.BytesIO(b"{}"))
        return original(request, **kwargs)

    monkeypatch.setattr(agent._LOCAL_OPENER, "open", respond)
    agent._SUBMIT_WORKERS = 2  # 꽉 찬 묶음도 방금 반환한 건을 즉시 재선점하지 않는다.
    assert h.execute(2) == 2
    assert agent._claim_pending.call_count == 1
    assert len(refused) == (3 if status == 500 else 1)
    assert h.calls.count("release-claim") == (2 if held else 1)
    assert len(h.creates) == (0 if held else 1)
    if not held:
        assert h.active()[JOB_IDS[0]]["rid"] == "rid-1"
    assert agent._next_wait_seconds() == (agent._DIRECT_CHECK_INTERVAL_SECONDS if held else None)


def test_cancelled_claim_refills_slot_before_other_submit_finishes(harness, monkeypatch):
    h = harness
    agent = h.agent
    slow = Future()
    fresh = dict(h.requests[0], id="rid-2")
    original = agent._LOCAL_OPENER.open

    def respond(request, **kwargs):
        if "/rid-0/" in request.full_url:  # 취소돼 제출 승인과 반환이 모두 거절된다.
            raise urllib.error.HTTPError(request.full_url, 409, "cancelled", {}, io.BytesIO(b"{}"))
        return original(request, **kwargs)

    class BusyExecutor(InlineExecutor):
        def submit(self, function, *args):
            if args[0] is h.requests[1]:
                return slow
            return super().submit(function, *args)

    def finish_slow(*args, **kwargs):
        assert [job["rid"] for job in h.active().values()] == [fresh["id"]]
        slow.set_result(None)

    monkeypatch.setattr(agent._LOCAL_OPENER, "open", respond)
    agent.ThreadPoolExecutor = BusyExecutor
    agent.futures_wait = finish_slow
    agent._SUBMIT_WORKERS = 2
    agent._claim_pending = Mock(side_effect=[(200, h.requests), (200, [fresh]), (200, [])])
    assert agent.execute_pending(SERVER, TOKEN, "cli") == 3
    assert agent._claim_pending.call_args_list[1].args[2] == 1
    assert len(h.creates) == 1


@pytest.mark.parametrize("stage", ["upload", "create"])
@pytest.mark.parametrize("new_email,reason", [(None, "unknown"), ("other@example.invalid", "mismatch")])
def test_hf_missing_credentials_rechecks_before_each_call(harness, tmp_path, stage, new_email, reason):
    h = harness
    agent = h.agent
    (tmp_path / "credentials.json").unlink()
    if stage == "upload":
        h.requests[0].update(model="seedance_2_5", references=[
            {"file_path": "ref", "type": "image", "role": "@Image1"}])
        def resolve(*args):
            agent._cli_account_email.return_value = new_email
            return "resolved", None
        agent._resolve_ref = resolve
    else:
        original = agent._begin_submission
        def begin(*args):
            result = original(*args)
            agent._cli_account_email.return_value = new_email
            return result
        agent._begin_submission = begin
    h.execute()
    assert agent._hf_hold_reason == reason
    assert h.calls.count("release-claim") == 1
    assert ("begin-submission" in h.calls) == (stage == "create")
    assert not h.creates
    agent._cli_json.assert_not_called()


def test_hf_missing_credentials_never_shares_a_previous_check(harness, tmp_path):
    agent = harness.agent
    (tmp_path / "credentials.json").unlink()
    harness.execute(2)
    assert len(harness.creates) == 2
    # 최초 조회 한 번 + 각 요청의 공간 확인 전후와 생성 직전
    assert agent._cli_account_email.call_count == 1 + 2 * 3


def test_hf_recheck_when_credentials_reappear(harness, tmp_path):
    agent = harness.agent
    path = tmp_path / "credentials.json"
    path.write_bytes(b"first")
    agent._cli_account_email.side_effect = [ACCOUNT, ACCOUNT, ACCOUNT, None]
    account = agent._SubmissionAccount(agent._cycle_account_email("cli"))
    path.unlink()
    account.check("cli")
    account.check("cli")
    assert agent._cli_account_email.call_count == 3
    path.write_bytes(b"second")
    with pytest.raises(agent._AccountChanged):
        account.check("cli")


def test_hf_logs_only_when_hold_changes(harness, capsys):
    h = harness
    h.replies["pending"] = 200, []
    for reason in ("mismatch", "mismatch", "unknown", "unknown", "ok", "unknown"):
        h.check[0] = reason
        h.agent._begin_account_cycle()
        h.agent.execute_pending(SERVER, TOKEN, "cli")
        h.clock.now += h.agent._DIRECT_CHECK_INTERVAL_SECONDS
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 3
    assert lines[0] != lines[1] == lines[2]
    assert all("@" not in line for line in lines)


def test_hf_old_hub_does_not_authorize_submission(harness, capsys):
    h = harness
    h.check[0] = None
    h.replies["pending"] = 200, h.requests[:1]
    h.agent.execute_pending(SERVER, TOKEN, "cli")
    assert not h.creates and h.calls == ["pending", "release-claim"]
    h.agent._begin_account_cycle()
    h.agent.execute_pending(SERVER, TOKEN, "cli")
    output = capsys.readouterr().out
    assert output.count("허브가 계정을 확인하지 못하는 옛 판입니다. 허브를 다시 시작하세요") == 1
    assert "@" not in output


@pytest.mark.parametrize("stage", ["upload", "begin", "refresh", "missing", "missing_same", "unchanged"])
def test_hf_switch_before_upload_or_create_releases_claim(harness, tmp_path, stage):
    h = harness
    agent = h.agent
    path = tmp_path / "credentials.json"
    path.write_bytes(b"first")
    if stage == "upload":
        h.requests[0].update(model="seedance_2_5", references=[
            {"file_path": "ref", "type": "image", "role": "@Image1"}])
        def resolve(*args):
            path.write_bytes(b"second")
            return "resolved", None
        agent._resolve_ref = resolve
    original = agent._begin_submission
    def begin(*args, **kwargs):
        result = original(*args, **kwargs)
        if stage in ("begin", "refresh") and path.stat().st_size == len(b"first"):
            path.write_bytes(b"second")
        if stage in ("missing", "missing_same"):
            path.unlink()
        return result
    agent._begin_submission = begin
    same = stage in ("refresh", "missing_same")
    agent._cli_account_email.side_effect = [ACCOUNT, ACCOUNT if same else "other@example.invalid"]
    agent._SUBMIT_WORKERS = 1 if stage == "upload" else 2
    h.execute(2 if stage in ("refresh", "unchanged") else 1)
    agent._cli_json.assert_not_called()
    if stage in ("upload", "begin", "missing"):
        assert not h.creates
        assert h.calls.count("release-claim") == 1
        assert agent._claim_pending.call_count == 1
        assert "recovery-required" not in h.calls
    else:
        assert len(h.creates) == (1 if stage == "missing_same" else 2)
    assert agent._cli_account_email.call_count == (1 if stage == "unchanged" else 2)


def checkpoint(job_id=JOB_IDS[0], account=ACCOUNT):
    return {"rid": "rid-checkpoint", "gen_id": "gen", "job_id": job_id, "account_email": account,
            "workspace": {"scope": "personal"}, "hub_id": "hub", "server_key": SERVER,
            "saved_at": "2026-10-28T00:00:00Z", "expected_image_inputs": 1}


def test_checkpoint_restores_only_current_account_and_keeps_existing_tracker(harness):
    h = harness
    h.replies["update-recovery"] = (200, {"candidates": [checkpoint(), checkpoint(account="other@example.invalid")]})
    assert h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT) == 1
    tracked = h.active()[JOB_IDS[0]]
    assert tracked["expected_image_inputs"] == 1
    tracked["check_failures"] = 7
    assert h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT) == 0
    assert h.active()[JOB_IDS[0]]["check_failures"] == 7
    h.agent._ACTIVE_BY_SCOPE.clear()
    assert JOB_IDS[0] in h.active()  # 재시작을 모의해도 SQLite의 같은 작업을 복원한다.
    assert h.creates == []


def test_checkpoint_keeps_expected_inputs_up_to_the_reference_cap(harness):
    """레퍼런스 합계 상한(70)까지는 입력 이미지 개수를 그대로 이어받는다 — Happy Wan 이미지 50장 작업의 사후 부착 검증이 꺼지지 않게."""
    h = harness
    h.replies["update-recovery"] = (200, {"candidates": [{**checkpoint(), "expected_image_inputs": 50},
                                                         {**checkpoint(JOB_IDS[1]), "expected_image_inputs": 71}]})
    assert h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT) == 2
    assert h.active()[JOB_IDS[0]]["expected_image_inputs"] == 50
    assert h.active()[JOB_IDS[1]]["expected_image_inputs"] == 0
    assert h.creates == []


def test_checkpoint_failure_keeps_existing_tracker_and_never_submits(harness):
    h = harness
    h.replies["update-recovery"] = (200, {"candidates": [checkpoint()]})
    h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT)
    h.replies["update-recovery"] = (503, {})
    assert h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT) == 0
    assert set(h.active()) == {JOB_IDS[0]}
    assert h.creates == []


def test_checkpoint_disk_failure_retains_memory_and_server_checkpoint(harness, monkeypatch):
    h = harness
    h.replies["update-recovery"] = (200, {"candidates": [checkpoint()]})
    monkeypatch.setattr(h.agent, "_tracked_save", Mock(side_effect=OSError("synthetic disk failure")))
    assert h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT) == 1
    assert h.active()[JOB_IDS[0]]["persist_pending"] is True
    assert "update-recovery" in h.calls and "reconcile" not in h.calls
    assert h.creates == []


def test_startup_checks_saved_work_before_new_claims(harness, monkeypatch):
    h = harness
    order = []
    h.replies["update-recovery"] = (200, {"candidates": [checkpoint()]})
    monkeypatch.setattr(h.agent, "tracking_pass", lambda *_: order.append(("tracking", set(h.active()))))
    monkeypatch.setattr(h.agent, "execute_pending", lambda *_: order.append(("claim", set(h.active()))))
    monkeypatch.setattr(h.agent, "push_once", Mock())
    h.agent._initial_cycle(SERVER, TOKEN, "fake-cli", 100, True)
    assert order == [("tracking", {JOB_IDS[0]}), ("claim", {JOB_IDS[0]})]
    assert h.creates == []


def test_recovered_checkpoint_polls_only_saved_job(harness, monkeypatch):
    h = harness
    h.replies["update-recovery"] = (200, {"candidates": [checkpoint()]})
    h.agent._restore_update_checkpoint(SERVER, TOKEN, ACCOUNT)
    reads = []
    def read(cli, *args, **kwargs):
        reads.append(args)
        assert args == ("generate", "get", JOB_IDS[0])
        return {"id": JOB_IDS[0], "status": "running"}, None
    monkeypatch.setattr(h.agent, "_run_cli_json", read)
    assert h.poll() == 0
    assert reads == [("generate", "get", JOB_IDS[0])]
    assert h.creates == []


@pytest.mark.parametrize("fault", ["normal", "outbox_add_sqlite", "outbox_add_os", "outbox_remove_sqlite",
                                  "outbox_remove_os", "anchor_json", "anchor_utf8", "disk_and_ack"])
def test_known_job_survives_post_submit_fault_and_reanchors_same_id(harness, monkeypatch, fault):
    h, agent = harness, harness.agent
    original_add, original_remove = agent._outbox_add, agent._outbox_remove
    if fault.startswith("outbox_add") or fault == "disk_and_ack":
        error = OSError if fault.endswith("os") else sqlite3.OperationalError
        monkeypatch.setattr(agent, "_outbox_add", Mock(side_effect=error("synthetic local failure")))
    if fault.startswith("outbox_remove"):
        error = OSError if fault.endswith("os") else sqlite3.OperationalError
        monkeypatch.setattr(agent, "_outbox_remove", Mock(side_effect=error("synthetic local failure")))
    if fault in {"anchor_json", "anchor_utf8", "disk_and_ack"}:
        h.replies["anchor"] = (200, b"{" if fault == "anchor_json" else b"\xff") if fault != "disk_and_ack" else (503, {})

    assert h.execute() == 1
    assert list(h.active()) == [JOB_IDS[0]]
    assert len(h.creates) == 1
    assert "fail" not in h.calls and "recovery-required" not in h.calls
    pending = fault in {"outbox_remove_sqlite", "outbox_remove_os", "anchor_json", "anchor_utf8", "disk_and_ack"}
    assert bool(h.active()[JOB_IDS[0]].get("anchor_pending")) is pending
    assert len(agent._tracked_load(SERVER, ACCOUNT)) == 1

    monkeypatch.setattr(agent, "_outbox_add", original_add)
    monkeypatch.setattr(agent, "_outbox_remove", original_remove)
    h.replies["anchor"] = (200, {"applied": True})
    before = h.calls.count("anchor")
    agent._run_cli_json = Mock(return_value=({"id": JOB_IDS[0], "status": "processing"}, None))
    assert h.poll() == 0
    assert h.calls.count("anchor") - before == int(pending)
    assert not h.active()[JOB_IDS[0]].get("anchor_pending")
    assert agent._outbox_load(SERVER, ACCOUNT) == []
    assert len(h.creates) == 1
    assert agent._run_cli_json.call_args.args[1:3] == ("generate", "get")


@pytest.mark.parametrize("error", [sqlite3.OperationalError, OSError])
def test_harvest_registers_all_jobs_before_failed_save_and_retries(harness, monkeypatch, error):
    h, agent = harness, harness.agent
    original_save = agent._tracked_save

    def fail_save(server, account, tracked):
        assert h.active()[tracked["job_id"]] is tracked
        raise error("synthetic write failure")

    save = Mock(side_effect=fail_save)
    monkeypatch.setattr(agent, "_tracked_save", save)
    assert h.execute(2) == 2
    assert list(h.active()) == JOB_IDS
    assert all(item.get("persist_pending") for item in h.active().values())
    assert save.call_count == 2
    assert agent._tracked_load(SERVER, ACCOUNT) == {}
    assert "fail" not in h.calls and "recovery-required" not in h.calls
    monkeypatch.setattr(agent, "_tracked_save", original_save)
    agent._run_cli_json = Mock(side_effect=lambda cli, _generate, _get, jid, **kw: ({"id": jid, "status": "processing"}, None))
    assert h.poll() == 0
    assert set(agent._tracked_load(SERVER, ACCOUNT)) == set(JOB_IDS)
    assert all(not item.get("persist_pending") for item in h.active().values())
    assert len(h.creates) == 2


@pytest.mark.parametrize("branch", ["lookup_failure", "id_mismatch", "processing", "terminal_not_ready"])
@pytest.mark.parametrize("error", [sqlite3.OperationalError, OSError])
@pytest.mark.parametrize("already_pending", [False, True])
def test_each_poll_checkpoint_survives_save_failure_once_per_due_job(harness, monkeypatch, branch, error, already_pending):
    h, agent = harness, harness.agent
    assert h.execute(2) == 2
    for tracked in h.active().values():
        tracked["persist_pending"] = already_pending
    save = Mock(side_effect=error("synthetic write failure"))
    monkeypatch.setattr(agent, "_tracked_save", save)

    def lookup(cli, _generate, _get, jid, **kwargs):
        if branch == "lookup_failure":
            return None, "synthetic lookup failure"
        if branch == "id_mismatch":
            return {"id": "another-job", "status": "processing"}, None
        status = "completed" if branch == "terminal_not_ready" else "processing"
        return {"id": jid, "status": status}, None

    agent._run_cli_json = Mock(side_effect=lookup)
    h.replies["reconcile"] = (200, {"outcome": "not_ready", "asset_saved": False})
    assert h.poll() == 0
    assert agent._run_cli_json.call_count == 2
    assert save.call_count == 2  # A failed pending retry must not be repeated at the checkpoint.
    assert all(item.get("persist_pending") for item in h.active().values())
    assert list(h.active()) == JOB_IDS
    assert "fail" not in h.calls


@pytest.mark.parametrize("error", [sqlite3.OperationalError, OSError])
def test_terminal_remove_failure_does_not_stop_other_jobs_and_replay_is_idempotent(harness, monkeypatch, error):
    h, agent = harness, harness.agent
    assert h.execute(2) == 2
    original_remove = agent._tracked_remove
    remove = Mock(side_effect=error("synthetic delete failure"))
    monkeypatch.setattr(agent, "_tracked_remove", remove)
    agent._run_cli_json = Mock(side_effect=lambda cli, _generate, _get, jid, **kw: (
        {"id": jid, "status": "completed", "result_url": "https://synthetic.invalid/result"}, None))
    assert h.poll() == 2
    assert h.active() == {}
    assert remove.call_count == 2
    assert set(agent._tracked_load(SERVER, ACCOUNT)) == set(JOB_IDS)
    h.active().update(agent._tracked_load(SERVER, ACCOUNT))
    monkeypatch.setattr(agent, "_tracked_remove", original_remove)
    h.replies["reconcile"] = (200, {"outcome": "already_final_same_job", "asset_saved": True})
    assert h.poll() == 2
    assert h.active() == {} and agent._tracked_load(SERVER, ACCOUNT) == {}
    assert len(h.creates) == 2 and "fail" not in h.calls


def test_pending_retries_obey_due_time_budget_and_do_not_persist_flags(harness, monkeypatch):
    h, agent = harness, harness.agent
    assert h.execute() == 1
    tracked = h.active()[JOB_IDS[0]]
    tracked.update(anchor_pending=True, persist_pending=True)
    with agent._state_db() as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(tracked_job)")}
    assert not {"anchor_pending", "persist_pending"} & columns
    assert not {"anchor_pending", "persist_pending"} & agent._tracked_load(SERVER, ACCOUNT)[JOB_IDS[0]].keys()
    save = Mock(side_effect=sqlite3.OperationalError("synthetic write failure"))
    monkeypatch.setattr(agent, "_tracked_save", save)
    h.replies["anchor"] = (503, {})
    agent._run_cli_json = Mock(return_value=({"id": JOB_IDS[0], "status": "processing"}, None))
    before = h.calls.count("anchor")
    assert h.poll(budget_end=h.clock.now) == 0
    assert h.calls.count("anchor") == before and save.call_count == 0
    assert agent._run_cli_json.call_count == 0
    assert h.poll() == 0
    assert h.calls.count("anchor") - before == 1 and save.call_count == 1
    assert tracked["anchor_pending"] and tracked["persist_pending"]
    assert h.poll() == 0  # Not due: no tight retry loop.
    assert h.calls.count("anchor") - before == 1 and save.call_count == 1
    h.clock.now += 31
    assert h.poll() == 0
    assert h.calls.count("anchor") - before == 2 and save.call_count == 2
    assert len(h.creates) == 1


def test_anchor_retry_consuming_budget_does_not_start_new_lookup(harness, monkeypatch):
    h, agent = harness, harness.agent
    assert h.execute() == 1
    h.active()[JOB_IDS[0]]["anchor_pending"] = True

    def slow_anchor(*args, **kwargs):
        assert kwargs["attempts"] == 1
        h.clock.now += 20
        return False

    monkeypatch.setattr(agent, "_anchor_with_retry", slow_anchor)
    agent._run_cli_json = Mock(side_effect=AssertionError("No budget for a new lookup"))
    assert h.poll(budget_end=h.clock.now + 2) == 0
    agent._run_cli_json.assert_not_called()
    assert h.active()[JOB_IDS[0]]["next_direct_check"] == 0.0


@pytest.mark.parametrize("body", [b"{", b"\xff"])
@pytest.mark.parametrize("caller", ["fail", "recovery-required", "reconcile"])
def test_http_decode_failures_are_unconfirmed_for_all_reporters(harness, body, caller):
    h, agent = harness, harness.agent
    h.replies[caller] = (200, body)
    if caller == "fail":
        agent._fail(SERVER, TOKEN, "rid-0", "synthetic pre-submit failure")
        assert h.calls == [caller]
    elif caller == "recovery-required":
        assert agent._require_submission_recovery(SERVER, TOKEN, "rid-0", "synthetic ambiguity") is False
        assert h.calls == [caller] * 3
    else:
        status, _ = agent._report_reconcile(SERVER, TOKEN, "rid-0", {"id": JOB_IDS[0]})
        assert status == 0 and h.calls == [caller]


def test_reclaimed_request_during_reference_download_creates_once(harness, tmp_path):
    import threading
    from concurrent.futures import ThreadPoolExecutor, wait

    h, agent = harness, harness.agent
    agent.ThreadPoolExecutor = ThreadPoolExecutor
    agent._SUBMIT_WORKERS = 2
    agent._MAX_IN_FLIGHT_JOBS = 2
    request = h.requests[0]
    request["references"] = [{"file_path": "ref", "type": "image", "role": "@Image1"}]
    reference = tmp_path / "ref.png"
    reference.write_bytes(b"synthetic reference")
    downloading, resume = threading.Event(), threading.Event()
    claims, waits = [], []

    def resolve(*args):
        downloading.set()
        if not resume.wait(5):
            raise TimeoutError
        return str(reference), None

    def claim(server, token, limit, agent_id, account):
        claims.append((limit, agent_id))
        if len(claims) == 2:
            h.clock.now += 4  # 응답이 3초보다 늦어도 중복을 받은 직후 다시 선점하지 않는다.
        return 200, [dict(request)] if len(claims) <= 2 else []

    def wait_for_submit(futures, timeout, return_when):
        waits.append(timeout)
        if len(claims) == 1:
            assert downloading.wait(2)
            h.clock.now += 1801  # 첫 선점이 만료된 뒤 같은 agent_id가 다시 선점한다.
            return
        resume.set()
        return wait(futures, timeout=3, return_when=return_when)

    agent._resolve_ref = Mock(side_effect=resolve)
    agent._claim_pending = claim
    agent.futures_wait = wait_for_submit
    total = agent.execute_pending(SERVER, TOKEN, "synthetic-cli")
    assert len(h.creates) == 1
    assert total == 1 and agent._resolve_ref.call_count == 1
    assert "fail" not in h.calls and "release-claim" not in h.calls
    assert "recovery-required" not in h.calls
    assert claims == [(2, claims[0][1]), (1, claims[0][1])]
    assert waits == [3.0, 3.0]


@pytest.mark.parametrize("stop", [False, True])
def test_reference_preparation_never_enters_paid_recovery(harness, stop):
    h, agent = harness, harness.agent
    h.requests[0]["references"] = [{"file_path": "ref", "type": "image", "role": "@Image1"}]

    def prepare(*args, **kwargs):
        if stop:
            agent._claim_pending.call_args.args[-1].hold("mismatch")
            return {"ref": "resolved"}, []
        raise OSError("preparation failed")

    agent._resolve_refs_for = prepare
    assert h.execute() == 1
    assert h.calls == (["release-claim"] if stop else ["fail"])
    assert not h.creates and not h.active()


@pytest.mark.parametrize("stop", [True, False])
def test_pre_submit_report_exception_does_not_require_recovery(harness, stop):
    h, agent = harness, harness.agent

    def prepare(*args, **kwargs):
        if stop:
            agent._claim_pending.call_args.args[-1].hold("mismatch")
        raise OSError("preparation failed")

    agent._resolve_refs_for = prepare
    report = Mock(side_effect=OSError("report failed"))
    if stop:
        agent._release_claim = report
    else:
        agent._fail = report
    assert h.execute() == 1
    report.assert_called_once()
    assert not h.creates and not h.active()
    assert "recovery-required" not in h.calls


@pytest.mark.parametrize("stage", ["known_pre_submit", "future_before_create", "future_during_create", "missing_job_id"])
def test_unknown_future_failure_is_recovery_but_known_validation_stays_fail(harness, monkeypatch, stage):
    h, agent = harness, harness.agent
    if stage == "known_pre_submit":
        monkeypatch.setattr(agent, "_ensure_request_workspace", lambda *args: (None, "synthetic invalid workspace"))
        h.replies["fail"] = (200, b"{")
    elif stage == "future_before_create":
        monkeypatch.setattr(agent, "_allowed_params", Mock(side_effect=RuntimeError("synthetic unexpected bug")))
    elif stage == "future_during_create":
        agent._run_cli_json = Mock(side_effect=RuntimeError("synthetic interrupted response"))
    else:
        agent._run_cli_json = Mock(return_value=(None, "synthetic ambiguous response"))
    assert h.execute() == 1
    assert h.active() == {}
    if stage == "known_pre_submit":
        assert h.calls.count("fail") == 1 and "recovery-required" not in h.calls
        assert agent._run_cli_json.call_count == 0
    else:
        assert h.calls.count("recovery-required") == 1 and "fail" not in h.calls
        assert agent._run_cli_json.call_count == int(stage != "future_before_create")


def test_disk_and_server_failure_keep_memory_only_then_recover_without_create(harness, monkeypatch):
    h, agent = harness, harness.agent
    original_add, original_save = agent._outbox_add, agent._tracked_save
    monkeypatch.setattr(agent, "_outbox_add", Mock(side_effect=OSError("synthetic disk failure")))
    monkeypatch.setattr(agent, "_tracked_save", Mock(side_effect=OSError("synthetic disk failure")))
    h.replies["anchor"] = (503, {})
    assert h.execute() == 1
    tracked = h.active()[JOB_IDS[0]]
    assert tracked["anchor_pending"] and tracked["persist_pending"]
    assert agent._tracked_load(SERVER, ACCOUNT) == {} and agent._outbox_load(SERVER, ACCOUNT) == []
    assert "fail" not in h.calls and len(h.creates) == 1
    # No on-disk recovery source exists here: do not claim crash durability.
    monkeypatch.setattr(agent, "_outbox_add", original_add)
    monkeypatch.setattr(agent, "_tracked_save", original_save)
    h.replies["anchor"] = (200, {"applied": True})
    agent._run_cli_json = Mock(return_value=({"id": JOB_IDS[0], "status": "processing"}, None))
    before = h.calls.count("anchor")
    assert h.poll() == 0
    assert h.calls.count("anchor") - before == 1
    assert not tracked.get("anchor_pending") and not tracked.get("persist_pending")
    assert list(agent._tracked_load(SERVER, ACCOUNT)) == [JOB_IDS[0]]
    assert len(h.creates) == 1


def test_tracking_pass_shares_memory_and_existing_replay_has_its_own_budget(harness):
    h, agent = harness, harness.agent
    h.replies["anchor"] = (503, {})
    assert h.execute() == 1
    tracked = h.active()[JOB_IDS[0]]
    assert tracked["anchor_pending"]
    agent._poll_active_jobs = agent._poll_active_jobs_original
    agent._run_cli_json = Mock(return_value=({"id": JOB_IDS[0], "status": "processing"}, None))
    agent.recovery_probe_pass = Mock()
    agent._list_reconcile_candidates = Mock(return_value=(200, {"candidates": []}))
    before = h.calls.count("anchor")
    pauses = agent._retry_pause.call_count
    assert agent.tracking_pass(SERVER, TOKEN, "synthetic-cli") == 0
    assert h.active()[JOB_IDS[0]] is tracked
    # One new due retry plus one pre-existing outbox replay, not one per whole pass.
    assert h.calls.count("anchor") - before == 2
    assert agent._retry_pause.call_count == pauses
    assert tracked["anchor_pending"] and len(agent._outbox_load(SERVER, ACCOUNT)) == 1
    assert len(h.creates) == 1 and agent._run_cli_json.call_count == 1


def test_malformed_recovery_ack_does_not_stop_harvesting_other_submission(harness):
    h, agent = harness, harness.agent
    agent._allowed_params = Mock(side_effect=[RuntimeError("synthetic preparation bug"), set()])
    h.replies["recovery-required"] = (200, b"{")
    assert h.execute(2) == 2
    assert h.calls.count("recovery-required") == 3
    assert "fail" not in h.calls
    assert list(h.active()) == [JOB_IDS[0]]
    assert h.active()[JOB_IDS[0]]["rid"] == "rid-1"
    assert len(h.creates) == 1
