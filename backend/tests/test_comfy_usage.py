"""3B contracts: synthetic events and isolated SQLite only."""
import io
import http.client
import json
import threading
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app import db, repo
from app.mutation_notify import notification_domains
from app.repo import comfy_run_records as records
from app.routers import comfy
from app.services import comfy_client, comfy_usage as usage
from app.usecases import comfy_usage as flow
from test_comfy_run_journal import h  # noqa: F401


def event(id="e1", job="p", amount=3, model="Flux.1"):
    return dict(event_id=id, event_type="api_usage_completed",
                params=dict(job_id=job, credits_used=amount, model=model))


def envelope(events, page=1, pages=1, total=None):
    return dict(events=events, page=page, limit=100, total=len(events) if total is None else total, totalPages=pages)


def respond(monkeypatch, pages):
    calls = []
    def open_(request, timeout):
        calls.append((request, timeout))
        data = pages[len(calls) - 1]
        if isinstance(data, Exception):
            raise data
        return io.BytesIO(json.dumps(data).encode())
    monkeypatch.setattr(usage, "_open", open_)
    return calls


def test_protocol_committed_live_switch_is_off():
    assert usage.USAGE_LOOKUP_LIVE is False


def test_protocol_fixed_url_headers_pages_exact_job_and_dedup(monkeypatch):
    calls = respond(monkeypatch, [envelope([event(), event(job="other", amount="bad")], pages=2, total=3),
                                 envelope([event()], page=2, pages=2, total=3)])
    result = usage.lookup("synthetic", "p", 1000, {})
    assert result["amount"] == 3 and result["by_model"] == [{"model": "Flux.1", "credits": 3}]
    from urllib.parse import urlsplit, parse_qs
    for index, (req, timeout) in enumerate(calls, 1):
        assert urlsplit(req.full_url)._replace(query="").geturl() == "https://api.comfy.org/customers/events"
        assert req.get_header("X-api-key") == "synthetic" and 0 < timeout <= 5
        query = parse_qs(urlsplit(req.full_url).query)
        assert query == dict(page=[str(index)], limit=["100"], filter=["api_usage_completed"], start_date=["1970-01-01T00:16:40Z"])


@pytest.mark.parametrize("bad", ["3", -1, float("nan"), float("inf"), True])
def test_protocol_rejects_invalid_matching_amount(monkeypatch, bad):
    respond(monkeypatch, [envelope([event(amount=bad)])])
    with pytest.raises(usage.UsageError, match="malformed"):
        usage.lookup("synthetic", "p", 0, {})


@pytest.mark.parametrize("events,reason", [([event(id="")], "malformed"),
    ([event(), event(amount=4)], "changed"),
    ([event(amount=1e308), event(id="e2", amount=1e308)], "malformed")])
def test_protocol_rejects_missing_conflicting_ids_and_sum_overflow(monkeypatch, events, reason):
    respond(monkeypatch, [envelope(events)])
    with pytest.raises(usage.UsageError, match=reason):
        usage.lookup("synthetic", "p", 0, {})


@pytest.mark.parametrize("patch,reason", [({"page": 2}, "malformed"), ({"totalPages": 21}, "too_many_pages"),
    ({"limit": "100"}, "malformed"), ({"events": {}}, "malformed"), ({"total": -1}, "malformed")])
def test_protocol_rejects_invalid_envelope(monkeypatch, patch, reason):
    respond(monkeypatch, [{**envelope([event()]), **patch}])
    with pytest.raises(usage.UsageError, match=reason):
        usage.lookup("synthetic", "p", 0, {})


@pytest.mark.parametrize("patch,reason", [({"total": 3}, "changed"), ({"totalPages": 3}, "changed"), ({"page": 1}, "malformed")])
def test_protocol_rejects_changing_pagination(monkeypatch, patch, reason):
    respond(monkeypatch, [envelope([event()], pages=2, total=2),
        {**envelope([event(id="e2")], page=2, pages=2, total=2), **patch}])
    with pytest.raises(usage.UsageError, match=reason):
        usage.lookup("synthetic", "p", 0, {})


def test_protocol_received_count_mismatch_is_changed(monkeypatch):
    respond(monkeypatch, [envelope([event()], total=2)])
    with pytest.raises(usage.UsageError, match="changed"):
        usage.lookup("synthetic", "p", 0, {})


@pytest.mark.parametrize("code,reason", [(302, "redirect_blocked"), (401, "auth_rejected"), (503, "http_error")])
def test_protocol_http_errors_never_include_body(monkeypatch, code, reason):
    respond(monkeypatch, [urllib.error.HTTPError("https://synthetic.invalid", code, "secret body", {}, None)])
    with pytest.raises(usage.UsageError) as err:
        usage.lookup("synthetic", "p", 0, {})
    assert str(err.value) == reason
    assert comfy_client._NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.invalid") is None


def test_protocol_non_json_and_timeout_are_safe(monkeypatch):
    monkeypatch.setattr(usage, "_open", lambda *args, **kwargs: io.BytesIO(b"not json private content"))
    with pytest.raises(usage.UsageError, match="^malformed$"): usage.lookup("synthetic", "p", 0, {})
    def slow(*args, **kwargs): raise TimeoutError("private content")
    monkeypatch.setattr(usage, "_open", slow)
    with pytest.raises(usage.UsageError, match="^timeout$"): usage.lookup("synthetic", "p", 0, {})


def test_protocol_incomplete_http_body_is_safe_retryable_connection_error(monkeypatch):
    class BrokenResponse(io.BytesIO):
        def read1(self, size): raise http.client.IncompleteRead(b"synthetic private body")
    monkeypatch.setattr(usage, "_open", lambda *args, **kwargs: BrokenResponse())
    with pytest.raises(usage.UsageError, match="^connection_error$"):
        usage.lookup("synthetic", "p", 0, {})


def test_protocol_whole_query_budget_discards_all_pages(monkeypatch):
    clock = [0.0]; monkeypatch.setattr(usage.time, "monotonic", lambda: clock[0])
    pages = [envelope([event()], pages=2, total=2), envelope([event(id="e2")], page=2, pages=2, total=2)]
    calls = []
    def open_(*args, **kwargs):
        calls.append(1); clock[0] += 3
        return io.BytesIO(json.dumps(pages[len(calls) - 1]).encode())
    monkeypatch.setattr(usage, "_open", open_)
    with pytest.raises(usage.UsageError, match="^timeout$"): usage.lookup("synthetic", "p", 0, {})
    assert len(calls) == 2


@pytest.mark.parametrize("nodes,expected", [
    ({"1": {"api_node": True}, "2": {"api_node": False}}, "1"),
    ({"1": {"api_node": True}, "2": {"api_node": None}}, None),
    ({"1": {"api_node": True, "models": ["Flux.1"]}, "2": {"api_node": True, "models": ["Other"]}}, "1"),
    ({"1": {"api_node": True, "models": ["Flux.1"]}, "2": {"api_node": True, "models": ["Flux.1"]}}, None),
    ({}, None),
])
def test_display_node_attribution_requires_known_flags_and_unique_model(monkeypatch, nodes, expected):
    respond(monkeypatch, [envelope([event()])])
    row = usage.lookup("synthetic", "p", 0, {"api_nodes": nodes})["by_model"][0]
    assert row.get("node_id") == expected


@pytest.mark.parametrize("field", ["account_key", "account_uid", "database_id", "hub_id", "device_id"])
def test_display_internal_identity_in_model_is_unknown(monkeypatch, field):
    respond(monkeypatch, [envelope([event(model="Flux.internal-marker")])])
    assert usage.lookup("synthetic", "p", 0, {field: "internal-marker"})["by_model"][0]["model"] == "모름"


@pytest.mark.parametrize("model", ["comfyui-abc", "SK-abc", "a" * 20, "C:\\private", "../path", "my-hub-model", None])
def test_display_sanitizes_model_before_publication(monkeypatch, model):
    respond(monkeypatch, [envelope([event(model=model)])])
    assert usage.lookup("synthetic", "p", 0, {"hub_id": "my-hub"})["by_model"][0]["model"] == "모름"


@pytest.fixture
def saved(h, monkeypatch):
    h.successful(2)
    monkeypatch.setattr(comfy, "_raw_settings", lambda **kwargs: dict(h.settings))
    monkeypatch.setattr(comfy, "_usage_object_info", lambda target: {"SaveImage": {"api_node": True}})
    job = h.start(); h.drain()
    outputs = comfy.list_unresolved_runs(h.request())["runs"][0]["outputs"]
    result = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=outputs[0]["url"], kind="image")]), h.request())
    gid = result["saved"][0]["generation_id"]
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", True)
    return h, job, gid, outputs


def summary(gid):
    raw = repo.get_generation(gid)["params"]
    return (json.loads(raw) if isinstance(raw, str) else raw)["comfy_run"]


def refresh(saved):
    h, _, gid, _ = saved
    return comfy.usage_refresh(gid, h.request())


def change_origin(job, **patch):
    origin = repo.get_comfy_run_origin(job)
    origin.update(patch)
    repo.set_setting(records.ORIGIN_PREFIX + job, json.dumps(origin))


@pytest.mark.parametrize("patch,reason", [({"account_key": "other"}, "account_mismatch"),
    ({"account_uid": "other"}, "account_mismatch"), ({"device_id": "other"}, "other_device"),
    ({"hub_id": "other"}, "other_device"), ({"key_source": "team"}, "key_source_changed"),
    ({"credential_fp": "other"}, "credential_changed"), ({"credential_fp": None}, "no_credential"),
    ({"database_id": "other"}, "database_changed")])
def test_identity_mismatch_does_not_open_network(saved, patch, reason):
    change_origin(saved[1], **patch)
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == reason


def test_identity_missing_origin_and_missing_current_key(saved):
    h, job, gid, _ = saved
    h.settings["comfy_api_key"] = ""
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "no_credential"
    with db.get_connection() as conn:
        conn.execute("DELETE FROM app_setting WHERE key=?", (records.ORIGIN_PREFIX + job,))
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "origin_missing"


def test_identity_team_key_requires_same_source_and_fingerprint(saved, monkeypatch):
    saved[0].settings["comfy_key_source"] = "team"
    origin = repo.get_comfy_run_origin(saved[1])
    origin["comfy_run"]["key_source"] = "team"
    change_origin(saved[1], key_source="team", comfy_run=origin["comfy_run"])
    calls = respond(monkeypatch, [envelope([])])
    refresh(saved)
    assert len(calls) == 1


def test_identity_missing_key_and_fingerprint_are_not_a_match(saved):
    saved[0].settings["comfy_api_key"] = ""
    change_origin(saved[1], credential_fp=None)
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "no_credential"


def test_lifecycle_disabled_consumes_no_attempt_then_refresh_is_first(saved, monkeypatch):
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", False)
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "usage_lookup_disabled"
    assert not repo.get_comfy_run_origin(saved[1]).get("usage", {}).get("attempts")
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", True)
    calls = respond(monkeypatch, [envelope([])])
    result = refresh(saved)
    assert len(calls) == 1 and result["next_refresh_in"] == 2
    state = repo.get_comfy_run_origin(saved[1])["usage"]
    assert state["attempts"] == 1 and state["t0"] == 1000


def test_lifecycle_disabled_reason_also_when_current_credential_is_missing(saved, monkeypatch):
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", False)
    saved[0].settings["comfy_api_key"] = ""
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "usage_lookup_disabled"
    assert not repo.get_comfy_run_origin(saved[1]).get("usage", {}).get("attempts")


@pytest.mark.parametrize("entrypoint", ["refresh", "initial"])
def test_lifecycle_already_disabled_refresh_and_initial_skip_writes_and_revision(saved, monkeypatch, entrypoint):
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", False)
    original = records.apply_usage
    writes = []
    def apply(*args):
        writes.append(True)
        return original(*args)
    monkeypatch.setattr(records, "apply_usage", apply)
    first = refresh(saved)
    assert len(writes) == 1 and first["comfy_run"]["credit"]["reason"] == "usage_lookup_disabled"
    before = repo.get_comfy_run_origin(saved[1])
    writes.clear()
    if entrypoint == "refresh":
        assert refresh(saved) == first
    else:
        identity = comfy._RUN_JOBS[saved[1]]["identity"]
        flow._initial_worker(saved[1], identity.pin, lambda: comfy._usage_context(identity), comfy._JOB_TIMEOUT)
    assert writes == []
    assert repo.get_comfy_run_origin(saved[1]) == before
    assert summary(saved[2]) == first["comfy_run"]


def test_lifecycle_schedule_skips_old_rounds_and_stops_after_last(saved, monkeypatch):
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    calls = respond(monkeypatch, [envelope([])] * 4)
    assert refresh(saved)["next_refresh_in"] == 2
    assert refresh(saved)["next_refresh_in"] == 2 and len(calls) == 1
    now[0] += 31
    assert refresh(saved)["next_refresh_in"] == 89 and len(calls) == 2
    assert repo.get_comfy_run_origin(saved[1])["usage"]["attempts"] == 4
    now[0] += 570
    assert refresh(saved)["next_refresh_in"] is None and len(calls) == 3
    refresh(saved); assert len(calls) == 3


def test_lifecycle_http_crossing_last_deadline_does_not_consume_unqueried_last_round(saved, monkeypatch):
    clock = [1000.0]; monkeypatch.setattr(flow, "now", lambda: clock[0])
    calls = []
    def lookup(*args):
        calls.append(clock[0])
        clock[0] += 5
        return dict(amount=None, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    assert refresh(saved)["next_refresh_in"] == 2  # t0 is 1005, not the request's start.
    clock[0] = 1604
    assert refresh(saved)["next_refresh_in"] == 0
    assert repo.get_comfy_run_origin(saved[1])["usage"]["attempts"] == 5
    assert refresh(saved)["next_refresh_in"] is None
    assert len(calls) == 3 and calls[-1] >= 1605
    assert repo.get_comfy_run_origin(saved[1])["usage"]["attempts"] == 6


def test_lifecycle_atomic_all_outputs_late_save_and_deleted_output(saved, monkeypatch):
    h, job, gid, outputs = saved
    respond(monkeypatch, [envelope([event(job="synthetic-prompt")])])
    result = refresh(saved)["comfy_run"]
    assert result["v"] == 2 and result["credit"]["amount"] == 3
    assert result["credit"]["complete"] is False and result["credit"]["state"] == "partial"
    assert result == summary(gid)
    second = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=outputs[1]["url"], kind="image")],
        params={"comfy_run": {"credit": {"amount": 9999999}}}), h.request())
    gid2 = second["saved"][0]["generation_id"]
    assert summary(gid2) == result
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET deleted_at=datetime('now') WHERE id=?", (gid,))
    assert repo.get_comfy_run_origin(job)["generation_ids"] == [gid2]
    assert not any(key in result["credit"] for key in ("attempts", "t0", "next_at"))


def test_lifecycle_output_saved_during_http_receives_same_latest_summary(saved, monkeypatch):
    h, job, gid, outputs = saved
    added = []
    def lookup(*args):
        result = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=outputs[1]["url"], kind="image")]), h.request())
        added.append(result["saved"][0]["generation_id"])
        return dict(amount=9, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    refresh(saved)
    assert summary(gid) == summary(added[0])
    assert summary(gid)["credit"]["amount"] == 9


def test_lifecycle_delete_during_http_does_not_update_or_resurrect_output(saved, monkeypatch):
    gid = saved[2]
    def lookup(*args):
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET deleted_at=datetime('now') WHERE id=?", (gid,))
        return dict(amount=9, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    refresh(saved)
    with db.get_connection() as conn:
        row = conn.execute("SELECT deleted_at,params FROM generation WHERE id=?", (gid,)).fetchone()
    assert row[0] is not None and json.loads(row[1])["comfy_run"]["credit"]["amount"] is None


def test_lifecycle_restart_uses_persisted_rounds(saved, monkeypatch):
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    calls = respond(monkeypatch, [envelope([])] * 2)
    refresh(saved)
    comfy._RUN_JOBS.clear(); flow._inflight.clear()
    now[0] += 11
    assert refresh(saved)["next_refresh_in"] == 19 and len(calls) == 2
    assert repo.get_comfy_run_origin(saved[1])["usage"]["attempts"] == 3


def test_lifecycle_concurrent_refresh_coalesces_and_network_has_no_db_lock(saved, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    calls = []
    def lookup(*args):
        calls.append(1); entered.set(); assert release.wait(3)
        return dict(amount=4, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(refresh, saved); assert entered.wait(3)
        second = pool.submit(refresh, saved)
        with db.get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE"); conn.execute("COMMIT")
        release.set(); first.result(); second.result()
    assert len(calls) == 1


def test_lifecycle_follower_claim_after_leader_finished_reads_latest_round(saved, monkeypatch):
    leader_entered, release_leader = threading.Event(), threading.Event()
    follower_waiting, release_follower = threading.Event(), threading.Event()
    lock = flow._guard
    class DelayedFollower:
        def __enter__(self):
            if threading.current_thread().name == "usage-follower":
                follower_waiting.set(); assert release_follower.wait(5)
            lock.acquire()
        def __exit__(self, *args): lock.release()
    monkeypatch.setattr(flow, "_guard", DelayedFollower())
    calls, errors = [], []
    def lookup(*args):
        calls.append(1); leader_entered.set(); assert release_leader.wait(5)
        return dict(amount=None, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    def run():
        try: refresh(saved)
        except BaseException as error: errors.append(error)
    leader = threading.Thread(target=run)
    follower = threading.Thread(target=run, name="usage-follower")
    leader.start(); assert leader_entered.wait(5)
    follower.start(); assert follower_waiting.wait(5)
    release_leader.set(); leader.join(5)
    release_follower.set(); follower.join(5)
    assert not leader.is_alive() and not follower.is_alive() and not errors
    assert len(calls) == 1


@pytest.mark.parametrize("change", ["key", "source", "database", "revision"])
def test_identity_rechecked_before_apply_discards_stale_response(saved, monkeypatch, change):
    def lookup(*args):
        if change == "key": saved[0].settings["comfy_api_key"] = "different"
        if change == "source": saved[0].settings["comfy_key_source"] = "team"
        if change == "database":
            with db.get_connection() as conn: conn.execute("UPDATE schema_meta SET database_id=?", (str(uuid4()),))
        if change == "revision":
            origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["credit"]["revision"] += 1
            repo.set_setting(records.ORIGIN_PREFIX + saved[1], json.dumps(origin))
        return dict(amount=77, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    refresh(saved)
    assert summary(saved[2])["credit"]["amount"] is None


def test_identity_database_epoch_change_discards_even_same_database_id(saved, monkeypatch):
    def lookup(*args):
        db.flush_pool()
        return dict(amount=77, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "database_changed"
    assert summary(saved[2])["credit"]["amount"] is None


def test_lifecycle_failure_preserves_confirmed_amount_and_auth_stops(saved, monkeypatch):
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    respond(monkeypatch, [envelope([event(job="synthetic-prompt")]),
        urllib.error.HTTPError("https://synthetic.invalid", 503, "private", {}, None),
        urllib.error.HTTPError("https://synthetic.invalid", 401, "private", {}, None)])
    refresh(saved); now[0] += 2
    assert refresh(saved)["comfy_run"]["credit"]["amount"] == 3
    now[0] += 8
    result = refresh(saved)
    assert result["comfy_run"]["credit"]["reason"] == "auth_rejected" and result["next_refresh_in"] is None


@pytest.mark.parametrize("incomplete", [False, True])
def test_lifecycle_empty_or_incomplete_lookup_preserves_confirmed_amount(saved, monkeypatch, incomplete):
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    pages = [envelope([event(job="synthetic-prompt")])]
    pages += [envelope([event(job="synthetic-prompt", amount=99)], pages=2, total=2),
              envelope([], page=2, pages=2, total=3)] if incomplete else [envelope([])]
    respond(monkeypatch, pages)
    refresh(saved); now[0] += 2
    result = refresh(saved)
    assert result["comfy_run"]["credit"]["amount"] == 3
    assert result["comfy_run"]["credit"]["reason"] == ("changed" if incomplete else "no_events")


@pytest.mark.parametrize("kind", ["pagination", "received_count", "event_conflict", "malformed"])
def test_lifecycle_changed_keeps_retry_but_malformed_stops(saved, monkeypatch, kind):
    now = [1000.0]; monkeypatch.setattr(flow, "now", lambda: now[0])
    if kind == "pagination":
        pages = [envelope([event(id=str(index), job="synthetic-prompt") for index in range(100)], pages=2, total=150),
                 envelope([event(id=str(index), job="synthetic-prompt") for index in range(100, 150)], page=2, pages=2, total=151)]
    elif kind == "received_count":
        pages = [envelope([event(job="synthetic-prompt")], total=2)]
    elif kind == "event_conflict":
        pages = [envelope([event(job="synthetic-prompt"), event(job="synthetic-prompt", amount=4)])]
    else:
        pages = [{**envelope([]), "events": {}}]
    calls = respond(monkeypatch, pages + [envelope([])])
    result = refresh(saved)
    assert result["comfy_run"]["credit"]["reason"] == ("malformed" if kind == "malformed" else "changed")
    assert result["comfy_run"]["credit"]["amount"] is None
    assert result["next_refresh_in"] == (None if kind == "malformed" else 2)
    now[0] += 2
    refresh(saved)
    assert len(calls) == len(pages) + (kind != "malformed")


def test_display_public_credit_allowlist_never_publishes_private_query_state():
    value = records.public_comfy_run({"run_id": "r", "target": "cloud", "key_source": "personal",
        "credit": {"state": "partial", "amount": 3, "complete": True, "reason": "partial", "revision": 4,
                   "attempts": 8, "next_at": 10, "credential_fp": "synthetic-private",
                   "by_model": [{"model": "Flux.1", "credits": 3, "credential_fp": "synthetic-private"}]}})
    assert set(value["credit"]) == {"state", "reason", "amount", "by_model", "complete", "checked_at", "revision"}
    assert value["credit"]["complete"] is False and "synthetic-private" not in json.dumps(value)


@pytest.mark.parametrize("keyless", [False, True])
def test_display_local_zero_only_when_all_api_flags_false(saved, monkeypatch, keyless):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    change_origin(saved[1], comfy_run=origin["comfy_run"], api_nodes={"1": {"api_node": False, "models": []}})
    if keyless:
        saved[0].settings.update(comfy_api_key="", comfy_key_source=origin["key_source"])
        change_origin(saved[1], credential_fp=None)
    calls = respond(monkeypatch, [])
    credit = refresh(saved)["comfy_run"]["credit"]
    assert (credit["state"], credit["amount"], credit["reason"]) == ("zero", 0, "local_no_api_nodes")
    assert calls == []


@pytest.mark.parametrize("target,flags", [
    ("cloud", {"1": {"api_node": False}}), ("local", {}), ("local", None),
    ("local", {"1": {}}), ("local", {"1": {"api_node": None}}),
    ("local", {"1": {"api_node": False}, "2": {"api_node": True}}),
    ("local", {"1": {"api_node": False}, "2": {"api_node": None}}),
])
def test_keyless_zero_requires_internal_local_and_explicit_false_flags(saved, monkeypatch, target, flags):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = target
    saved[0].settings.update(comfy_api_key="", comfy_key_source=origin["key_source"])
    change_origin(saved[1], credential_fp=None, comfy_run=origin["comfy_run"], api_nodes=flags)
    # The public generation cannot turn a Cloud/unknown origin into a verified local run.
    public = {**origin["comfy_run"], "target": "local"}
    calls = respond(monkeypatch, [])
    reply = flow.refresh(public, lambda: comfy._usage_context(comfy._RUN_JOBS[saved[1]]["identity"]), job_timeout=comfy._JOB_TIMEOUT)
    assert reply["comfy_run"]["credit"]["reason"] == "no_credential"
    assert summary(saved[2])["credit"]["amount"] is None and calls == []


@pytest.mark.parametrize("patch,reason", [
    ({"account_key": "other"}, "account_mismatch"), ({"account_uid": "other"}, "account_mismatch"),
    ({"database_id": "other"}, "database_changed"), ({"hub_id": "other"}, "other_device"),
    ({"device_id": "other"}, "other_device"), ({"key_source": "team"}, "key_source_changed"),
])
def test_keyless_local_zero_preserves_identity_checks(saved, monkeypatch, patch, reason):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    saved[0].settings.update(comfy_api_key="", comfy_key_source=origin["key_source"])
    change_origin(saved[1], credential_fp=None, comfy_run=origin["comfy_run"],
                  api_nodes={"1": {"api_node": False}}, **patch)
    calls = respond(monkeypatch, [])
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == reason
    assert summary(saved[2])["credit"]["amount"] is None and calls == []


@pytest.mark.parametrize("missing", ["current", "origin"])
def test_local_zero_blocks_only_one_side_missing_key(saved, monkeypatch, missing):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    change_origin(saved[1], comfy_run=origin["comfy_run"], api_nodes={"1": {"api_node": False}})
    if missing == "current":
        saved[0].settings["comfy_api_key"] = ""
    else:
        change_origin(saved[1], credential_fp=None)
    calls = respond(monkeypatch, [])
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "no_credential"
    assert summary(saved[2])["credit"]["amount"] is None and calls == []


def test_keyless_local_zero_disabled_still_reports_usage_lookup_disabled(saved, monkeypatch):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    saved[0].settings.update(comfy_api_key="", comfy_key_source=origin["key_source"])
    change_origin(saved[1], credential_fp=None, comfy_run=origin["comfy_run"], api_nodes={"1": {"api_node": False}})
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", False)
    calls = respond(monkeypatch, [])
    before = repo.get_comfy_run_origin(saved[1])
    assert refresh(saved)["comfy_run"]["credit"]["reason"] == "usage_lookup_disabled"
    assert repo.get_comfy_run_origin(saved[1]) == before
    assert not repo.get_comfy_run_origin(saved[1]).get("usage", {}).get("attempts")
    assert summary(saved[2])["credit"]["amount"] is None and calls == []


@pytest.mark.parametrize("change", ["key", "source", "account", "hub", "device", "database", "origin"])
def test_keyless_local_zero_rechecks_identity_before_apply(saved, monkeypatch, change):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    saved[0].settings.update(comfy_api_key="", comfy_key_source=origin["key_source"])
    change_origin(saved[1], credential_fp=None, comfy_run=origin["comfy_run"], api_nodes={"1": {"api_node": False}})
    identity = comfy._RUN_JOBS[saved[1]]["identity"]
    current = comfy._usage_context(identity)
    count = 0
    def context():
        nonlocal count
        count += 1
        if count == 2:
            if change == "database":
                with db.get_connection() as conn:
                    conn.execute("UPDATE schema_meta SET database_id=?", (str(uuid4()),))
            elif change == "origin":
                latest = repo.get_comfy_run_origin(saved[1]); latest["comfy_run"]["target"] = "cloud"
                change_origin(saved[1], comfy_run=latest["comfy_run"])
            else:
                current.update({"key": {"key": "synthetic-new"}, "source": {"key_source": "team"},
                                "account": {"pin": ("other", None)}, "hub": {"hub_id": "other"},
                                "device": {"device_id": "other"}}[change])
        return dict(current)
    calls = respond(monkeypatch, [])
    flow.refresh(summary(saved[2]), context, job_timeout=comfy._JOB_TIMEOUT)
    assert count == 2
    assert summary(saved[2])["credit"]["amount"] is None and calls == []


@pytest.mark.parametrize("flags", [None, {"1": {"api_node": None}}, {"1": {"api_node": False}, "2": {"api_node": None}}])
def test_display_local_unknown_flags_never_invent_zero(saved, monkeypatch, flags):
    origin = repo.get_comfy_run_origin(saved[1]); origin["comfy_run"]["target"] = "local"
    change_origin(saved[1], comfy_run=origin["comfy_run"], api_nodes=flags)
    respond(monkeypatch, [envelope([])])
    assert refresh(saved)["comfy_run"]["credit"]["amount"] is None


@pytest.mark.parametrize("source", ["submitted", "timing", "created"])
def test_lifecycle_start_date_survives_ack_and_legacy_fallbacks(saved, monkeypatch, source):
    origin = repo.get_comfy_run_origin(saved[1])
    if source == "submitted":
        origin["submitted_at"] = 2000
        expected = 1400
    else:
        origin.pop("submitted_at", None)
        origin["comfy_run"]["timing"]["start"] = 3000 if source == "timing" else None
        expected = 2400 if source == "timing" else 4000 - comfy._JOB_TIMEOUT - 600
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET created_at=datetime(4000,'unixepoch') WHERE id=?", (saved[2],))
    repo.set_setting(records.ORIGIN_PREFIX + saved[1], json.dumps(origin))
    calls = []
    def lookup(key, prompt, start, origin):
        calls.append(start); return dict(amount=None, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    refresh(saved)
    assert calls == [expected]


def test_lifecycle_start_date_keeps_earliest_connected_output_after_soft_delete(saved, monkeypatch):
    h, job, gid, outputs = saved
    second = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=outputs[1]["url"], kind="image")]), h.request())
    gid2 = second["saved"][0]["generation_id"]
    origin = repo.get_comfy_run_origin(job)
    origin.pop("submitted_at", None)
    repo.set_setting(records.ORIGIN_PREFIX + job, json.dumps(origin))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET created_at=datetime(4000,'unixepoch'),deleted_at=datetime('now') WHERE id=?", (gid,))
        conn.execute("UPDATE generation SET created_at=datetime(9000,'unixepoch') WHERE id=?", (gid2,))
    dates = []
    def lookup(key, prompt, start, origin):
        dates.append(start); return dict(amount=None, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    comfy.usage_refresh(gid2, h.request())
    assert dates == [4000 - comfy._JOB_TIMEOUT - 600]


def test_lifecycle_api_metadata_failure_does_not_fail_execution(h, monkeypatch, block_live_comfy_usage):
    h.successful()
    monkeypatch.setattr(comfy, "_usage_object_info", block_live_comfy_usage["object_info"])
    def fail(*args, **kwargs): raise RuntimeError("synthetic metadata failure")
    monkeypatch.setattr(comfy_client, "get_object_info", fail)
    job = h.start(); h.drain()
    assert comfy._RUN_JOBS[job]["state"] == comfy._RUN_DONE
    assert h.rows()[0]["run_origin"]["api_nodes"]["1"]["api_node"] is None


@pytest.mark.parametrize("canvas", [False, True])
def test_lifecycle_initial_lookup_after_first_save_and_slot_release_in_pinned_account(h, monkeypatch, block_live_comfy_usage, canvas):
    from types import SimpleNamespace
    from app import active_account
    from test_comfy_canvas_runs import descriptor

    h.successful(2)
    monkeypatch.setattr(comfy, "_raw_settings", lambda **kwargs: dict(h.settings))
    monkeypatch.setattr(usage, "USAGE_LOOKUP_LIVE", True)
    monkeypatch.setattr(flow, "schedule_initial", block_live_comfy_usage["schedule_initial"])
    class ImmediateThread:
        def __init__(self, *, target, args, **kwargs): self.target, self.args = target, args
        def start(self): self.target(*self.args)
    monkeypatch.setattr(flow, "threading", SimpleNamespace(Thread=ImmediateThread))
    calls = []
    def lookup(*args):
        assert comfy._RUN_SLOTS_ACTIVE == 0
        assert active_account.capture_account_pin() == ("a@example.invalid", None)
        origin = args[-1]
        assert origin["generation_ids"]
        calls.append(1)
        return dict(amount=7, by_model=[])
    monkeypatch.setattr(usage, "lookup", lookup)
    kwargs = {"canvas_run": json.dumps(descriptor()), "save_meta": "{}"} if canvas else {}
    job = comfy.run(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                    param_values="{}", media_meta="[]", media=[], **kwargs)["job_id"]
    h.drain()
    if not canvas:
        assert calls == []
        outputs = comfy.list_unresolved_runs(h.request())["runs"][0]["outputs"]
        comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=out["url"], kind="image") for out in outputs]), h.request())
    assert calls == [1]
    origin = repo.get_comfy_run_origin(job)
    assert origin["usage"]["attempts"] == 1
    assert all(summary(gid)["credit"]["amount"] == 7 for gid in origin["generation_ids"])


def test_lifecycle_initial_lookup_exception_never_changes_successful_result(saved, monkeypatch):
    h, job, gid, _ = saved
    def fail(*args): raise RuntimeError("synthetic usage failure")
    monkeypatch.setattr(usage, "lookup", fail)
    identity = comfy._RUN_JOBS[job]["identity"]
    flow._initial_worker(job, identity.pin, lambda: comfy._usage_context(identity), comfy._JOB_TIMEOUT)
    assert repo.get_generation(gid)["status"] == "done"
    assert comfy._RUN_JOBS[job]["state"] == comfy._RUN_DONE
    h.mocks["cloud_cancel_pending"].assert_not_called()


def test_lifecycle_refresh_has_generation_access_check_and_no_notification(saved, monkeypatch):
    monkeypatch.setattr(comfy, "can_view_generation_with_member_projects", lambda *args: False)
    with pytest.raises(HTTPException) as error: refresh(saved)
    assert error.value.status_code == 404
    assert notification_domains("POST", "/api/comfy/generations/g/usage-refresh", 200) == ()
