"""Export는 기존 값 보정만 수행하고 실행·쓰기 부작용이 없어야 한다."""
import copy
import json
from unittest.mock import Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from app.routers import comfy
from test_comfy_run_journal import h  # noqa: F401
from test_comfy_router import dynamic_object_info


@pytest.fixture
def export_env(h, monkeypatch):
    settings = {"comfy_target": "local", "comfy_url": "http://synthetic.invalid", "comfy_api_key": ""}
    monkeypatch.setattr(comfy, "_raw_settings", lambda **kw: dict(settings))
    info = {"Node": {"input": {"required": {"text": ["STRING"], "seed": ["INT"], "amount": ["FLOAT"]}}, "output": []}}
    monkeypatch.setattr(comfy.comfy_client, "get_object_info", lambda *a, **kw: copy.deepcopy(info))
    return info


@pytest.mark.parametrize("bound", [False, True])
def test_export_reuses_run_coercion_and_preserves_unedited_numbers(export_env, bound):
    content = '{"1":{"class_type":"Node","_meta":{"title":"Title"},"inputs":{"text":"file","seed":18446744073709551615,"amount":1,"precise":0.123456789012345678901,"exponent":1e-9}}}'
    values = {"1|text": "", "1|amount": .25}
    workflow = json.loads(content)
    target = comfy.comfy_client.make_target(comfy._raw_settings())
    if bound:
        comfy._prepare_bound_workflow(workflow, values, [], target)
    else:
        comfy._inject_params(workflow, values, lambda: export_env)
    result = comfy.export_workflow(comfy.ExportReq(content=content, param_values=values, bound=bound))
    assert json.loads(result["content"]) == workflow
    for token in ("18446744073709551615", "0.123456789012345678901", "1e-9"):
        assert token in result["content"]
    assert result["node_metadata"]["Node"]["input_types"]["amount"] == "FLOAT"


def test_export_does_not_start_jobs_upload_submit_or_write(export_env, monkeypatch):
    before = copy.deepcopy(comfy._RUN_JOBS)
    for name in ("submit", "cloud_job_status", "cloud_job_detail", "upload_image", "upload_media"):
        if hasattr(comfy.comfy_client, name):
            monkeypatch.setattr(comfy.comfy_client, name, Mock(side_effect=AssertionError("forbidden")))
    for name in ("set_setting", "create_generation", "record_generation_view"):
        if hasattr(comfy.repo, name):
            monkeypatch.setattr(comfy.repo, name, Mock(side_effect=AssertionError("forbidden")))
    monkeypatch.setattr(comfy.comfy_display_metadata, "remember", Mock(side_effect=AssertionError("forbidden")))
    result = comfy.export_workflow(comfy.ExportReq(content='{"1":{"class_type":"Node","inputs":{"text":"one"}}}'))
    assert json.loads(result["content"])["1"]["inputs"]["text"] == "one"
    assert comfy._RUN_JOBS == before


@pytest.mark.parametrize("source", ['{}', '[]', '{"1":1}', 'invalid', '{"1":{"class_type":"Node","inputs":[]}}', '{"1":{"class_type":"Node","inputs":{"n":NaN}}}'])
def test_export_invalid_workflow_has_safe_error(export_env, source):
    with pytest.raises(HTTPException) as raised:
        comfy.export_workflow(comfy.ExportReq(content=source))
    assert raised.value.status_code == 400
    assert source not in str(raised.value.detail)


def test_export_provider_failure_has_no_exception_or_body(export_env, monkeypatch, caplog):
    monkeypatch.setattr(comfy.comfy_client, "get_object_info", Mock(side_effect=RuntimeError("PRIVATE_KEY PRIVATE_BODY PRIVATE_PATH")))
    with pytest.raises(HTTPException) as raised:
        comfy.export_workflow(comfy.ExportReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert raised.value.status_code == 502
    assert "PRIVATE" not in str(raised.value.detail) + caplog.text


@pytest.mark.parametrize("failure,status", [(RuntimeError("SYNTHETIC_PRIVATE"), 400), (HTTPException(409, "SYNTHETIC_PRIVATE"), 409)])
def test_export_account_capture_failure_has_safe_error(export_env, monkeypatch, failure, status):
    monkeypatch.setattr(comfy.active_account, "capture_account_pin", Mock(side_effect=failure))
    with pytest.raises(HTTPException) as raised:
        comfy.export_workflow(comfy.ExportReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert raised.value.status_code == status
    assert "SYNTHETIC_PRIVATE" not in str(raised.value.detail)


@pytest.mark.parametrize("payload", [
    {"content": {"private": "SYNTHETIC_PRIVATE"}},
    {"content": "SYNTHETIC_PRIVATE", "param_values": {"1|text": {"private": True}}},
    {"content": "SYNTHETIC_PRIVATE", "media": "SYNTHETIC_PRIVATE"},
])
def test_export_http_validation_does_not_echo_request_body(export_env, payload):
    isolated = FastAPI()
    isolated.include_router(comfy.router)
    with TestClient(isolated) as client:
        result = client.post("/api/comfy/export", json=payload)
    assert result.status_code == 400
    assert "SYNTHETIC_PRIVATE" not in result.text
    assert result.json() == {"detail": "저장할 입력이 올바르지 않습니다 — 다시 저장하세요"}


def test_export_http_returns_normalized_content_and_definitions(export_env):
    isolated = FastAPI()
    isolated.include_router(comfy.router)
    source = '{"1":{"class_type":"Node","inputs":{"text":"file","amount":1,"seed":18446744073709551615}}}'
    with TestClient(isolated) as client:
        result = client.post("/api/comfy/export", json={"content": source, "param_values": {"1|text": "", "1|amount": 0.25}, "bound": True})
    assert result.status_code == 200
    body = result.json()
    assert json.loads(body["content"])["1"]["inputs"]["text"] == ""
    assert json.loads(body["content"])["1"]["inputs"]["amount"] == 0.25
    assert "18446744073709551615" in body["content"]
    assert body["node_metadata"]["Node"]["input_types"]["amount"] == "FLOAT"


def test_export_rejects_late_account_response(export_env, monkeypatch):
    epoch = comfy.active_account.account_epoch()
    calls = iter([epoch, epoch + 1])
    monkeypatch.setattr(comfy.active_account, "account_epoch", lambda: next(calls))
    with pytest.raises(HTTPException) as raised:
        comfy.export_workflow(comfy.ExportReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert raised.value.status_code == 409


def test_export_preserves_number_marker_in_user_text(export_env):
    source = json.dumps({"1": {"class_type": "Node", "inputs": {"text": "\x00mvhub-export-number:0", "seed": 7}}})
    result = comfy.export_workflow(comfy.ExportReq(content=source))
    assert json.loads(result["content"]) == json.loads(source)


def test_export_preserves_new_override_marker_as_text(export_env):
    source = '{"1":{"class_type":"Node","inputs":{"text":"file","seed":7}}}'
    value = "\x00mvhub-export-number:0"
    result = comfy.export_workflow(comfy.ExportReq(content=source, param_values={"1|text": value}))
    assert json.loads(result["content"])["1"]["inputs"]["text"] == value


def test_export_applies_an_edited_zero_sign(export_env):
    source = '{"1":{"class_type":"Node","inputs":{"amount":-0.0}}}'
    untouched = comfy.export_workflow(comfy.ExportReq(content=source))["content"]
    changed = comfy.export_workflow(comfy.ExportReq(content=source, param_values={"1|amount": 0.0}))["content"]
    assert "-0.0" in untouched
    assert "-0.0" not in changed


def test_export_dynamic_branches_match_execution_and_discard_inactive_values(export_env, monkeypatch):
    info = dynamic_object_info()
    monkeypatch.setattr(comfy.comfy_client, "get_object_info", lambda *a, **kw: info)
    workflow = {"7": {"class_type": "ByteDance2ReferenceNodeV2", "inputs": {"model": "Seedance 2.0", "model.prompt": "file", "model.strength": 1}}}
    source = json.dumps(workflow)
    values = {"7|model": "other", "7|model.prompt": "inactive text", "7|model.strength": .25}
    comfy._prepare_bound_workflow(workflow, values, [], comfy.comfy_client.make_target(comfy._raw_settings()))
    result = comfy.export_workflow(comfy.ExportReq(content=source, param_values=values, bound=True))
    assert json.loads(result["content"]) == workflow
    assert "model.prompt" not in workflow["7"]["inputs"]
    assert "model.strength" not in workflow["7"]["inputs"]


@pytest.mark.parametrize("kind", ["IMAGE", "VIDEO", "AUDIO"])
def test_export_baked_cut_keeps_media_socket_absent_and_current_text(export_env, monkeypatch, kind):
    info = {"Sink": {"input": {"required": {"media": [kind], "text": ["STRING"]}}, "output": []}}
    monkeypatch.setattr(comfy.comfy_client, "get_object_info", lambda *a, **kw: info)
    source = '{"2":{"class_type":"Sink","inputs":{}}}'
    workflow = json.loads(source)
    comfy._prepare_bound_workflow(workflow, {"2|text": "current"}, [], comfy.comfy_client.make_target(comfy._raw_settings()))
    result = comfy.export_workflow(comfy.ExportReq(content=source, param_values={"2|text": "current"}, bound=True))
    assert json.loads(result["content"]) == workflow
    assert json.loads(result["content"])["2"]["inputs"] == {"text": "current"}


@pytest.mark.parametrize("target,source,state,refresh", [
    ("cloud", "team", "missing", True), ("cloud", "team", "available", False),
    ("cloud", "team", "stale", False), ("cloud", "personal", "missing", False),
    ("local", "team", "missing", False),
])
def test_export_refreshes_unusable_cloud_team_key_like_parse(export_env, monkeypatch, target, source, state, refresh):
    settings = {"comfy_target": target, "comfy_key_source": source, "team_key": {"state": state},
                "comfy_api_key": "synthetic-key", "comfy_url": "http://synthetic.invalid"}
    calls = []

    def raw_settings(*, fetch_team=True):
        calls.append(fetch_team)
        if fetch_team:
            settings["team_key"] = {"state": "available"}
        return copy.deepcopy(settings)

    monkeypatch.setattr(comfy, "_raw_settings", raw_settings)
    result = comfy.export_workflow(comfy.ExportReq(content='{"1":{"class_type":"Node","inputs":{"text":"file"}}}'))
    assert json.loads(result["content"])["1"]["inputs"]["text"] == "file"
    assert calls == ([False, True, False] if refresh else [False, False])
