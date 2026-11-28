"""3A contract: isolated SQLite, synthetic provider, no paid requests."""
import copy
import hashlib
import json
import sqlite3
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app import db, repo
from app.repo import comfy_canvas_runs as runs
from app.routers import comfy, gen_requests
from app.services import comfy_client, comfy_run_journal as journal, db_scrub
from test_comfy_run_journal import h  # noqa: F401
from test_comfy_canvas_runs import descriptor, resolve, restart, start


WORKFLOW = {"1": {"class_type": "CLIPTextEncode", "inputs": {"text": "synthetic prompt"}},
            "2": {"class_type": "SaveImage", "inputs": {}}}
TEAM = {"scope": "team", "id": "synthetic-team", "name": "Captured team"}
CREDIT = dict(state="unknown", reason="usage_lookup_not_available", amount=None,
              by_model=[], complete=False, checked_at=None, revision=0)


def begin(h, **changes):
    args = dict(request=h.request(), content=json.dumps(WORKFLOW), param_values='{"1|text":"edited"}',
                media_meta="[]", media=[], workspace=json.dumps(TEAM), comfy_edited_keys='["1|text"]')
    return comfy.run(**{**args, **changes})["job_id"]


def params(gid):
    value = repo.get_generation(gid)["params"]
    return json.loads(value) if isinstance(value, str) else value


def history():
    return {"messages": [["execution_start", {"prompt_id": "synthetic-prompt", "timestamp": 1000}],
                         ["execution_cached", {"prompt_id": "synthetic-prompt", "nodes": []}],
                         ["execution_success", {"prompt_id": "synthetic-prompt", "timestamp": 3500}]],
            "completed": True}


@pytest.mark.parametrize("canvas", [False, True])
def test_run_record_workspace_origin_survive_ack(h, canvas):
    h.successful(2)
    h.settings["comfy_key_source"] = "personal"
    attempt = descriptor()
    job = begin(h, **({"canvas_run": json.dumps(attempt), "save_meta": '{"name":"Workflow"}'} if canvas else {}))
    h.drain()
    if canvas:
        result = resolve(h, attempt)
        gids = [out["generation_id"] for out in result["outputs"]]
    else:
        row = h.rows()[0]
        before = copy.deepcopy(row["comfy_run"])
        saved = comfy.save_to_library(comfy.SaveToLibraryReq(
            outputs=[dict(url="/media/" + out["rel"], kind="image") for out in row["outputs"]],
            params={"comfy_run": {"v": 999, "token": "synthetic-forgery"}}), h.request())
        gids = [item["generation_id"] for item in saved["saved"]]
        assert params(gids[0])["comfy_run"] == before
    assert not h.rows()
    records = [params(gid)["comfy_run"] for gid in gids]
    assert records[0] == records[1]
    record = records[0]
    assert set(record) == {"v", "run_id", "target", "prompt_id", "key_source", "timing", "cache", "edited_keys", "credit"}
    assert record["run_id"] == job and record["prompt_id"] == "synthetic-prompt"
    assert record["edited_keys"] == ["1|text"] and record["credit"] == CREDIT
    assert record["key_source"] == "personal" and record["cache"]["state"] == "unknown"
    for gid in gids:
        gen = repo.get_generation(gid)
        assert gen["workspace_scope"] == "team" and gen["workspace_id"] == TEAM["id"]
        assert gen["job_id"] is None
    origin = repo.get_comfy_run_origin(job)
    assert set(origin["generation_ids"]) == set(gids)
    assert origin["account_key"] == "a@example.invalid"
    assert origin["credential_fp"] == hashlib.sha256(b"mvhub-comfy-credential-v1\0synthetic-key").hexdigest()
    assert "synthetic-key" not in json.dumps(origin)
    assert not any(key in json.dumps(record) for key in ("credential_fp", "account_key", "target_base", "synthetic-key"))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET deleted_at=datetime('now') WHERE id=?", (gids[0],))
    assert repo.get_comfy_run_origin(job)["generation_ids"] == [gids[1]]
    with db.get_connection() as conn:
        conn.execute("UPDATE schema_meta SET database_id=?", (str(uuid4()),))
    assert repo.get_comfy_run_origin(job) is None


@pytest.mark.parametrize("workspace,registered,auth,expected", [
    ({"scope": "personal"}, None, False, "personal"),
    (TEAM, {"name": "Official"}, False, "Official"),
    (TEAM, None, False, "Captured team"),
    ({"scope": "team", "id": "synthetic-team"}, None, False, 409),
    (TEAM, {"id": "synthetic-team", "name": "Accessible"}, True, "Accessible"),
    (TEAM, None, True, 409),
    (None, None, False, "unknown"),
    ({"scope": "unknown"}, None, False, "unknown"),
    ({"scope": "team"}, None, False, 400),
    ({"scope": "personal", "id": "bad"}, None, False, 400),
    ({"scope": "made-up"}, None, False, 400),
    ({"scope": "personal", "unexpected": "x"}, None, False, 400),
])
def test_workspace_validation_before_claim(h, monkeypatch, workspace, registered, auth, expected):
    h.successful()
    monkeypatch.setattr(comfy, "AUTH_ENABLED", auth)
    monkeypatch.setattr(gen_requests, "AUTH_ENABLED", auth)
    monkeypatch.setattr(repo, "get_registry_workspace", lambda _id: registered)
    monkeypatch.setattr(repo, "list_workspace_registry", lambda *a, **k: [registered] if registered else [])
    if auth:
        monkeypatch.setattr(comfy, "require_agent_account", lambda req: {"email": "a@example.invalid"})
        monkeypatch.setattr(comfy, "account_actor_uid", lambda req: None)
    kwargs = {"workspace": json.dumps(workspace) if workspace is not None else ""}
    if isinstance(expected, int):
        with pytest.raises(HTTPException) as error:
            begin(h, **kwargs)
        assert error.value.status_code == expected
        assert not h.starts
    else:
        job = begin(h, **kwargs)
        h.drain()
        context = comfy._RUN_JOBS[job]["journal_record"]["workspace"]
        assert (context["name"] if context["scope"] == "team" else context["scope"]) == expected


@pytest.mark.parametrize("keys", ["{}", '["missing|text"]', '["1|missing"]', '["1|text|extra"]',
                                  '[1]', 'invalid', json.dumps(["1|text"] * 201)])
def test_run_record_invalid_edited_keys_before_claim_and_upload(h, monkeypatch, keys):
    monkeypatch.setattr(comfy, "_stage_media_uploads", lambda _: pytest.fail("must reject before staging"))
    with pytest.raises(HTTPException) as error:
        begin(h, comfy_edited_keys=keys)
    assert error.value.status_code == 400
    assert not h.starts


def test_run_record_active_param_not_in_inputs_is_accepted(h, monkeypatch):
    h.successful()
    monkeypatch.setattr(comfy_client, "get_object_info", lambda _target: {
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {"multiline": True}]}},
                           "output": ["CONDITIONING"], "output_name": ["CONDITIONING"]},
    })
    content = copy.deepcopy(WORKFLOW)
    content["1"]["inputs"] = {}
    begin(h, content=json.dumps(content), input_binding_version="1")
    h.drain()
    assert h.rows()[0]["comfy_run"]["edited_keys"] == ["1|text"]
    assert h.mocks["submit"].call_args.args[1]["1"]["inputs"]["text"] == "edited"


def test_run_record_later_details_do_not_change_the_first_saved_summary(h):
    h.successful(2)
    job = begin(h)
    h.drain()
    record = copy.deepcopy(h.rows()[0])
    outputs = record["outputs"]
    first = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[dict(url="/media/" + outputs[0]["rel"], kind="image")]), h.request())
    original = params(first["saved"][0]["generation_id"])["comfy_run"]
    with journal.edit("a@example.invalid", False) as rows:
        rows[0]["comfy_run"]["timing"] = dict(start=1, end=3, source="history.status.messages", checked_at=4, reason=None)
        rows[0]["comfy_run"]["cache"] = dict(state="confirmed", nodes=[])
    second = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[dict(url="/media/" + outputs[1]["rel"], kind="image")]), h.request())
    assert params(second["saved"][0]["generation_id"])["comfy_run"] == original
    assert repo.get_comfy_run_origin(job)["comfy_run"] == original


@pytest.mark.parametrize("canvas", [False, True])
def test_workspace_and_edited_keys_are_part_of_both_request_fingerprints(h, canvas):
    attempt = descriptor()
    kwargs = {"canvas_run": json.dumps(attempt)} if canvas else {"run_key": str(uuid4())}
    first = begin(h, **kwargs)
    assert begin(h, workspace=json.dumps({**TEAM, "name": "Renamed"}), **kwargs) == first
    for change in ({"workspace": '{"scope":"personal"}'}, {"comfy_edited_keys": "[]"}):
        with pytest.raises(HTTPException) as error:
            begin(h, **kwargs, **change)
        assert error.value.status_code == 409
    assert len(h.starts) == 1


@pytest.mark.parametrize("case", ["normal", "missing", "other", "reversed", "nan", "cloud", "empty-cache"])
def test_timing_cache_uses_only_same_prompt_valid_evidence(h, case):
    entry = {"status": history()}
    if case == "missing":
        entry = {}
    elif case == "other":
        entry["status"]["messages"][0][1]["prompt_id"] = "other"
        entry["status"]["messages"][1][1]["prompt_id"] = "other"
    elif case == "reversed":
        entry["status"]["messages"][0][1]["timestamp"] = 4000
    elif case == "nan":
        entry["status"]["messages"][0][1]["timestamp"] = float("nan")
    if case == "normal":
        entry["status"]["messages"][1][1]["nodes"] = ["1"]
    details = comfy_client.execution_details(entry, "synthetic-prompt", cloud=case == "cloud")
    valid = case in ("normal", "empty-cache")
    assert details["timing"]["start"] == (1 if valid else None)
    assert details["timing"]["end"] == (3.5 if valid else None)
    assert (details["timing"]["checked_at"] is not None) == valid
    confirmed = case not in ("cloud", "missing", "other")
    assert details["cache"]["state"] == ("confirmed" if confirmed else "unknown")
    if confirmed:
        assert details["cache"]["nodes"] == (["1"] if case == "normal" else [])


def test_combined_cut_workspace_partial_save_restart_collect_keeps_record(h, monkeypatch):
    entry = h.successful(2)
    entry["status"] = history()
    h.settings["comfy_target"] = "local"
    h.mocks["get_history"].side_effect = None
    h.mocks["get_history"].return_value = entry
    h.settings["comfy_key_source"] = "team"
    attempt = descriptor()
    original = repo.create_comfy_generation
    calls = []

    def fail_second(**kwargs):
        calls.append(kwargs)
        if len(calls) >= 2:
            raise RuntimeError("synthetic partial save")
        return original(**kwargs)

    monkeypatch.setattr(repo, "create_comfy_generation", fail_second)
    source = copy.deepcopy(WORKFLOW)
    source["2"]["inputs"]["images"] = ["1", 0]
    submitted = copy.deepcopy(source)
    del submitted["2"]["inputs"]["images"]
    job = begin(h, content=json.dumps(submitted), canvas_run=json.dumps(attempt), input_binding_version="1")
    h.drain()
    first = resolve(h, attempt)
    gid = next(out["generation_id"] for out in first["outputs"] if out.get("generation_id"))
    public = params(gid)["comfy_run"]
    assert public["timing"]["start"] == 1 and public["cache"] == {"state": "confirmed", "nodes": []}
    assert source["2"]["inputs"]["images"] == ["1", 0]
    assert "images" not in params(gid)["comfy_workflow"]["2"]["inputs"]
    assert params(gid)["comfy_workflow"] == h.mocks["submit"].call_args.args[1]
    assert public["credit"] == CREDIT and public["edited_keys"] == ["1|text"]
    restart(h)
    # Recover a context that already has execution_snapshot but lost the new fields.
    with db.get_connection() as conn:
        context = runs.get(attempt["attempt_id"])["context"]
        for key in ("comfy_run", "workspace", "run_origin"):
            context.pop(key, None)
        conn.execute("UPDATE comfy_canvas_run SET context_json=? WHERE attempt_id=?", (json.dumps(context), attempt["attempt_id"]))
    h.settings["comfy_api_key"] = "synthetic-replacement"
    entry.pop("status")  # sparse recovery must not erase confirmed evidence
    monkeypatch.setattr(repo, "create_comfy_generation", original)
    comfy.collect_unresolved_run(job, h.request())
    h.drain()
    final = resolve(h, attempt)
    assert final["state"] == "saved"
    gids = [out["generation_id"] for out in final["outputs"]]
    assert all(params(item)["comfy_run"] == public for item in gids)
    assert all(repo.get_generation(item)["workspace_id"] == TEAM["id"] for item in gids)
    assert all(params(item)["comfy_workflow"] == h.mocks["submit"].call_args.args[1] for item in gids)
    assert public["run_id"] == job and h.mocks["submit"].call_count == 1
    assert len(repo.get_comfy_run_origin(job)["generation_ids"]) == 2


def test_run_record_post_submit_context_lock_does_not_cancel_or_fail(h, monkeypatch):
    h.successful()
    attempt = descriptor()
    original = runs.record_context
    failures = []

    def locked_once(attempt_id, context):
        if context.get("comfy_run", {}).get("prompt_id") and not failures:
            failures.append(True)
            raise sqlite3.OperationalError("database is locked")
        return original(attempt_id, context)

    monkeypatch.setattr(runs, "record_context", locked_once)
    job = begin(h, canvas_run=json.dumps(attempt))
    h.drain()
    assert failures == [True]
    assert h.mocks["cloud_cancel_pending"].call_count == 0
    assert comfy._RUN_JOBS[job]["state"] == "done"
    assert resolve(h, attempt)["state"] == "saved"
    assert runs.get(attempt["attempt_id"])["context"]["comfy_run"]["prompt_id"] == "synthetic-prompt"


def test_run_record_reconcile_fills_missing_and_null_context_without_overwriting(h, monkeypatch):
    h.successful()
    attempt = descriptor()
    job = begin(h, canvas_run=json.dumps(attempt))
    def save_later(**_kwargs):
        raise RuntimeError("synthetic save pending")
    monkeypatch.setattr(repo, "create_comfy_generation", save_later)
    h.drain()
    record = copy.deepcopy(h.rows()[0])
    record.update(execution_snapshot={"workflow": WORKFLOW}, workspace=TEAM,
                  comfy_run={"prompt_id": "old-prompt", "target": "cloud",
                             "timing": {"start": None, "end": None},
                             "cache": {"state": "unknown", "nodes": []}})
    journal.admit(record, False)
    newer = {"workspace": {**TEAM, "name": "Confirmed team"},
             "comfy_run": {"prompt_id": "confirmed-prompt", "target": None,
                           "timing": {"start": 1, "end": 3.5},
                           "cache": {"state": "confirmed", "nodes": ["1"]}}}
    runs.record_context(attempt["attempt_id"], newer)
    with db.get_connection() as conn:
        context = runs.get(attempt["attempt_id"])["context"]
        context.pop("execution_snapshot")
        conn.execute("UPDATE comfy_canvas_run SET context_json=? WHERE attempt_id=?", (json.dumps(context), attempt["attempt_id"]))
    restart(h)
    resolve(h, attempt)
    context = runs.get(attempt["attempt_id"])["context"]
    assert context["execution_snapshot"] == record["execution_snapshot"]
    assert context["workspace"] == newer["workspace"]
    assert context["comfy_run"] == newer["comfy_run"]


@pytest.mark.parametrize("different", ["run_id", "prompt_id"])
def test_recovery_does_not_borrow_another_execution_summary(different):
    current = {"run_id": "run", "prompt_id": "prompt", "target": None,
               "timing": {"start": None}, "cache": {"state": "unknown"}}
    recovered = {**current, different: "other", "target": "local",
                 "timing": {"start": 1, "end": 3, "source": "history.status.messages", "checked_at": 4},
                 "cache": {"state": "confirmed", "nodes": ["1"]}}
    assert comfy._fill_missing_context({"comfy_run": current}, {"comfy_run": recovered})["comfy_run"] == current


@pytest.mark.parametrize("current_prompt,recovered_prompt", [(None, "prompt"), ("prompt", None), (None, None)])
def test_recovery_fills_same_run_with_unknown_prompt_id(current_prompt, recovered_prompt):
    current = {"run_id": "run", "prompt_id": current_prompt, "target": None,
               "timing": {"start": None}, "cache": {"state": "unknown"}}
    recovered = {"run_id": "run", "prompt_id": recovered_prompt, "target": "local",
                 "timing": {"start": 1, "end": 3, "source": "history.status.messages", "checked_at": 4},
                 "cache": {"state": "confirmed", "nodes": ["1"]}}
    merged = comfy._fill_missing_context({"comfy_run": current}, {"comfy_run": recovered})["comfy_run"]
    assert merged == {**recovered, "prompt_id": current_prompt or recovered_prompt}


@pytest.mark.parametrize("current_run,recovered_run", [(None, None), (None, "run"), ("run", None), ("run", "other")])
def test_recovery_requires_matching_known_run_id(current_run, recovered_run):
    current = {"run_id": current_run, "prompt_id": "prompt", "target": None}
    recovered = {"run_id": recovered_run, "prompt_id": "prompt", "target": "local"}
    assert comfy._fill_missing_context({"comfy_run": current}, {"comfy_run": recovered})["comfy_run"] == current


@pytest.mark.parametrize("timing_confirmed,cache_confirmed", [(False, False), (True, False), (False, True), (True, True)])
def test_recovery_selects_whole_timing_and_cache_bundles(timing_confirmed, cache_confirmed):
    timing = {"start": 10, "end": 12, "source": "history.status.messages", "checked_at": 13, "reason": None}
    unknown_timing = {"start": None, "end": 99, "source": None, "checked_at": None, "reason": "unverified"}
    cache = {"state": "confirmed", "nodes": ["current"]}
    current = {"run_id": "run", "prompt_id": "prompt", "credit": {"amount": 7, "revision": 2},
               "timing": timing if timing_confirmed else unknown_timing,
               "cache": cache if cache_confirmed else {"state": "unknown", "nodes": None}}
    recovered = {"run_id": "run", "prompt_id": "prompt", "credit": {"amount": 1, "revision": 1},
                 "timing": {**timing, "start": 1, "end": 3, "checked_at": 4},
                 "cache": {"state": "confirmed", "nodes": ["recovered"]}}
    before = copy.deepcopy((current, recovered))
    merged = comfy._fill_missing_context({"comfy_run": current}, {"comfy_run": recovered})["comfy_run"]
    assert merged["timing"] == (current if timing_confirmed else recovered)["timing"]
    assert merged["cache"] == (current if cache_confirmed else recovered)["cache"]
    assert merged["credit"] == current["credit"]
    assert (current, recovered) == before


def test_recovery_keeps_unverified_bundles_without_confirmed_replacement():
    current = {"run_id": "run", "prompt_id": "prompt", "timing": {"start": 1, "end": None},
               "cache": {"state": "unknown", "nodes": None}}
    recovered = {**current, "timing": {"start": None, "end": 3}, "cache": {"state": "unknown", "nodes": []}}
    assert comfy._fill_missing_context({"comfy_run": current}, {"comfy_run": recovered})["comfy_run"] == current


def test_run_record_legacy_browser_forgery_and_secret_named_fields(h):
    h.successful()
    begin(h)
    h.drain()
    row = h.rows()[0]
    with journal.edit("a@example.invalid", False) as rows:
        rows[0]["comfy_run"]["token"] = "synthetic-secret"
        rows[0]["comfy_run"]["timing"]["api_key"] = "synthetic-secret"
        rows[0]["comfy_run"]["edited_keys"] = ["1|text", {"before": "synthetic-secret"}]
    saved = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[dict(url="/media/" + row["outputs"][0]["rel"], kind="image")]), h.request())
    assert "synthetic-secret" not in json.dumps(params(saved["saved"][0]["generation_id"])["comfy_run"])
    legacy = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[dict(url="/media/legacy.png", kind="image")],
        params={"comfy_run": {"v": 1, "token": "synthetic-forgery"}}), h.request())
    assert "comfy_run" not in params(legacy["saved"][0]["generation_id"])
    with pytest.raises(Exception):
        comfy.CanvasSaveMeta.model_validate({"name": "x", "workspace": TEAM})
    assert json.loads(repo.get_setting(journal.KEY))["v"] == 1


@pytest.mark.parametrize("profile", ["transfer", "snapshot"])
def test_run_origin_scrubbed_from_db_copies(h, profile):
    repo.set_setting("comfy_run_origin:synthetic", '{"credential_fp":"synthetic-fingerprint"}')
    repo.set_setting("keep-this", "yes")
    attempt = descriptor()
    start(h, attempt)
    runs.record_context(attempt["attempt_id"], {"run_origin": {"credential_fp": "synthetic-fingerprint"}})
    repo.set_setting(journal.KEY, json.dumps({"v": 1, "runs": [{"job_id": "synthetic",
                     "run_origin": {"credential_fp": "synthetic-fingerprint"}}]}))
    with db.get_connection() as conn:
        path = conn.execute("PRAGMA database_list").fetchone()[2]
    if profile == "transfer":
        db_scrub.strip_transfer_secrets(path)
    else:
        db_scrub.scrub_test_snapshot_db(path, create_test_admin=False)
    assert repo.get_setting("comfy_run_origin:synthetic") is None
    assert repo.get_setting("keep-this") == "yes"
    assert "run_origin" not in json.loads(repo.get_setting(journal.KEY))["runs"][0]
    assert "run_origin" not in runs.get(attempt["attempt_id"])["context"]
    from pathlib import Path
    assert b"synthetic-fingerprint" not in Path(path).read_bytes()


def test_run_origin_generation_and_internal_link_roll_back_together(h, monkeypatch):
    from app.repo import generations
    h.successful()
    job = begin(h)
    h.drain()
    row = h.rows()[0]

    def failed_link(*args):
        raise RuntimeError("synthetic link failure")

    monkeypatch.setattr(generations, "link_comfy_run_origin", failed_link)
    with pytest.raises(RuntimeError, match="synthetic link failure"):
        comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[dict(url="/media/" + row["outputs"][0]["rel"], kind="image")]), h.request())
    with db.get_connection() as conn:
        assert conn.execute("SELECT count(*) FROM generation WHERE generator='comfy'").fetchone()[0] == 0
    assert repo.get_comfy_run_origin(job) is None
    assert not h.rows()[0]["outputs"][0]["acked"]


def test_info_workflow_endpoint_access_missing_and_lossless_integer(h, monkeypatch):
    h.successful()
    content = copy.deepcopy(WORKFLOW)
    content["1"]["inputs"]["seed"] = 9007199254740993
    attempt = descriptor()
    begin(h, canvas_run=json.dumps(attempt), content=json.dumps(content))
    h.drain()
    gid = resolve(h, attempt)["outputs"][0]["generation_id"]
    response = comfy.generation_workflow(gid, h.request())
    assert '9007199254740993' in response["workflow"]
    assert json.loads(response["workflow"]) == params(gid)["comfy_workflow"]
    monkeypatch.setattr(comfy, "can_view_generation_with_member_projects", lambda *a: False)
    with pytest.raises(HTTPException) as error:
        comfy.generation_workflow(gid, h.request())
    assert error.value.status_code == 404
    monkeypatch.setattr(comfy, "can_view_generation_with_member_projects", lambda *a: True)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET params='{}' WHERE id=?", (gid,))
    assert comfy.generation_workflow(gid, h.request()) == {"workflow": None}
    with pytest.raises(HTTPException) as error:
        comfy.generation_workflow("missing", h.request())
    assert error.value.status_code == 404
