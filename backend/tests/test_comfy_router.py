"""comfy 라우터/파서 방어 로직 회귀 테스트 — 코드 리뷰(2026-07-27)에서 고친 항목 고정.

 · malformed 워크플로(inputs 가 list, _meta 가 문자열)여도 500(AttributeError) 나지 않음
 · 영상 경로모드 파일명이 mvhub 폴더 밖으로 탈출하지 못함(경로 탈출 방어)
 · 동시 실행 게이트가 설정한 슬롯 수만큼만 동시 진입 허용
"""

import json
import hashlib
import io
import threading
import time
import unittest
import pytest
from contextlib import nullcontext
from fastapi import Request
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from app.routers import comfy
from app.services import comfy_workflow
import copy

from test_comfy_run_journal import h  # noqa: F401


@pytest.mark.parametrize('cloud', [False, True])
@pytest.mark.parametrize('failures', [1, 4])
def test_result_detail_invalid_json_retries_without_exposing_body(monkeypatch, cloud, failures):
    target = {'base': 'http://result.invalid', 'prefix': '/api' if cloud else '', 'headers': {}, 'cloud': cloud}
    expected = {'outputs': {}}
    body = json.dumps(expected if cloud else {'p': expected}).encode()
    request = mock.Mock(side_effect=[(200, b'PRIVATE_BODY invalid json')] * failures + [(200, body)])
    sleep = mock.Mock()
    monkeypatch.setattr(comfy.comfy_client, '_request', request)
    monkeypatch.setattr(comfy.time, 'sleep', sleep)
    action = lambda: (comfy.comfy_client.cloud_job_detail(target, 'p') if cloud else comfy.comfy_client.get_history(target, 'p'))
    if failures == 4:
        with pytest.raises(comfy.comfy_client.ComfyError) as error:
            comfy._retry_result(action, None, time.monotonic() + 60)
        assert error.value.cause_kind == 'invalid_json'
        assert 'PRIVATE_BODY' not in str(error.value)
    else:
        assert comfy._retry_result(action, None, time.monotonic() + 60) == expected
    assert request.call_count == min(failures + 1, 4)
    assert sleep.call_args_list == [mock.call(2.0 ** (attempt + 1)) for attempt in range(min(failures, 3))]


@pytest.mark.parametrize('target,source,state,key,cause,code,expected', [
    ('cloud', 'team', state, '', 'http_4xx', 401, 'team_key_' + state)
    for state in ('unreachable', 'none', 'undecryptable', 'off')
] + [
    ('cloud', 'personal', None, '', 'http_4xx', 401, 'personal_key_missing'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'http_4xx', 401, 'cloud_key_rejected'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'http_4xx', 403, 'cloud_key_rejected'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'http_4xx', 402, 'cloud_error'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'http_4xx', 429, 'cloud_error'),
    ('local', 'personal', None, '', 'http_5xx', 500, 'local_error'),
    ('local', 'personal', None, '', 'http_4xx', 401, 'local_error'),
    ('local', 'personal', None, '', 'transport', None, 'local_unreachable'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'timeout', None, 'cloud_unreachable'),
    ('cloud', 'personal', None, 'PRIVATE_KEY', 'invalid_json', None, 'invalid_response'),
    ('local', 'personal', None, '', 'body_shape', None, 'invalid_response'),
    ('local', 'personal', None, '', 'scheme', None, 'error'),
])
def test_parse_metadata_status_is_safe_and_missing_key_beats_cloud_401(h, monkeypatch, caplog, target, source, state, key, cause, code, expected):
    settings = {'comfy_target': target, 'comfy_key_source': source, 'comfy_api_key': key,
                'team_key': {'state': state}, 'comfy_url': 'http://u:p@host.invalid:8188/PRIVATE_PATH'}
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kw: dict(settings))
    error = comfy.comfy_client.ComfyError('PRIVATE_EXCEPTION PRIVATE_BODY PRIVATE_KEY', cause_kind=cause, status_code=code)
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', mock.Mock(side_effect=error))
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['metadata_status'] == {'reason': expected, 'target': target, **({'address': 'host.invalid:8188'} if target == 'local' else {})}
    for forbidden in ('PRIVATE_EXCEPTION', 'PRIVATE_BODY', 'PRIVATE_KEY', 'PRIVATE_PATH', 'u:p@', 'settings'):
        assert forbidden not in json.dumps(result) + caplog.text


@pytest.mark.parametrize('url,address', [
    ('http://u:p@h:1/x', 'h:1'), ('http://u:p@[::1]:8188/x', '[::1]:8188'),
    ('http://[::1]/x', '[::1]'), ('https://HOST.invalid/path', 'host.invalid'),
    ('http://h:bad/x', None), ('http://h:65536/x', None), ('http://[bad/x', None),
    ('not-a-url', None), ('http://h:-1', None),
])
def test_parse_metadata_address_uses_only_parsed_host_and_valid_port(h, monkeypatch, url, address):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kw: {'comfy_target': 'local', 'comfy_url': url})
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *a, **kw: {})
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    status = result['metadata_status']
    assert status['reason'] == 'ok'
    assert status.get('address') == address
    assert ('address' in status) == (address is not None)


@pytest.mark.parametrize('info,expected', [
    ({'Other': {'input': {}, 'output': []}}, 'ok'),
    ({'Node': {'input': {}, 'output': []}}, 'ok'),
    ([], 'invalid_response'), ({'Node': []}, 'invalid_response'),
    ({'Node': [], 'Other': {'input': {}, 'output': []}}, 'invalid_response'),
    ({'Node': {'input': {'required': {'field': ['UNKNOWN_COMPLEX', {'bad': {}}]}}}}, 'ok'),
    ({'Node': {'input': {'required': {'field': 'bad'}}}, 'Other': {'input': {}, 'output': []}}, 'invalid_response'),
])
def test_parse_missing_classes_and_partial_or_invalid_metadata(h, monkeypatch, info, expected):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kw: {'comfy_target': 'local', 'comfy_url': 'http://shape.invalid'})
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *a, **kw: info)
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}},"2":{"class_type":"Other","inputs":{}}}'))
    assert result['metadata_status']['reason'] == expected
    if expected == 'invalid_response' and isinstance(info, dict) and 'Other' in info:
        assert result['node_metadata']['Other']['incomplete'] is False
        assert result['node_metadata'].get('Node', {}).get('incomplete', True) is True


def test_parse_unexpected_exception_is_error_without_exception_text(h, monkeypatch, caplog):
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', mock.Mock(side_effect=RuntimeError('PRIVATE_EXCEPTION')))
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['metadata_status']['reason'] == 'error'
    assert 'PRIVATE_EXCEPTION' not in json.dumps(result) + caplog.text


def test_parse_ignores_invalid_unused_class(h, monkeypatch):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kw: {'comfy_target': 'local', 'comfy_url': 'http://unused.invalid'})
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *a, **kw: {'Node': {'input': {}, 'output': []}, 'Unused': []})
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['metadata_status']['reason'] == 'ok'
    assert result['node_metadata']['Node']['incomplete'] is False


@pytest.mark.parametrize('limit', ['_CLASS_BYTES', '_TOTAL_BYTES'])
def test_parse_display_byte_limit_is_not_an_invalid_response(h, monkeypatch, limit):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kw: {'comfy_target': 'local', 'comfy_url': 'http://bounded.invalid'})
    monkeypatch.setattr(comfy_workflow, limit, 200)
    info = {'Node': {'input': {'required': {'field': [['large' * 100]]}}, 'output': []}}
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *a, **kw: info)
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['metadata_status']['reason'] == 'ok'
    assert result['node_metadata']['Node']['incomplete'] is True


@pytest.mark.parametrize("protocol", [None, "", "1", "3", "2.0", " 2"])
def test_old_client_stops_before_run_start(h, monkeypatch, protocol):
    from fastapi import HTTPException
    headers = [] if protocol is None else [(b"x-mvhub-comfy-protocol", protocol.encode())]
    request = Request({"type": "http", "headers": headers})
    calls = {}
    for name in ("_start_run", "_stage_media_uploads", "_create_run_job", "_comfy_request_scope"):
        calls[name] = mock.Mock(side_effect=AssertionError(name))
        monkeypatch.setattr(comfy, name, calls[name])
    claim = mock.Mock(side_effect=AssertionError("claim"))
    monkeypatch.setattr(comfy.canvas_runs, "claim", claim)
    monkeypatch.setattr(comfy.comfy_run_keys, "claim", claim)
    before = h.rows()
    with pytest.raises(HTTPException) as error:
        comfy.run(request=request, content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                  param_values="{}", media_meta="[]", media=[], run_key="invalid")
    assert error.value.status_code == 409
    assert "모든 MV Hub 앱 창을 새로 고친 뒤" in error.value.detail
    for call in [*calls.values(), claim, *h.mocks.values()]:
        call.assert_not_called()
    assert comfy._RUN_JOBS == {} and h.starts == [] and h.rows() == before


def test_current_client_preserves_run_contract(h):
    h.successful()
    job = h.start()
    h.drain()
    assert comfy.run_status(job, h.request())["outputs"]
    assert len(h.rows()) == 1
    h.mocks["submit"].assert_called_once()


def test_h4_parse_remembers_display_only_and_refresh_bypasses_cache(h, monkeypatch):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: {'comfy_target': 'local', 'comfy_url': 'http://h4.invalid'})
    info = {'Node': {'input': {'required': {'sampling': [['a', 'b'], {'default': 'PRIVATE_DEFAULT'}]}}, 'output': ['IMAGE'], 'output_name': ['picture']}}
    get_info = mock.Mock(return_value=info)
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', get_info)
    content = json.dumps({'1': {'class_type': 'Node', 'inputs': {'sampling': 'a'}}})
    result = comfy.parse(comfy.ParseReq(content=content, force_refresh=True))
    assert get_info.call_args.kwargs['use_cache'] is False
    assert result['display_metadata']['metadata']['Node']['outputs'][0]['name'] == 'picture'
    assert result['display_metadata']['sources']['Node']['source'] != 'memory'
    get_info.side_effect = OSError('offline')
    offline = comfy.parse(comfy.ParseReq(content=content))
    assert offline['node_metadata'] == {}
    assert offline['display_metadata']['metadata'] == result['display_metadata']['metadata']
    assert offline['display_metadata']['sources']['Node']['source'] == 'memory'
    assert 'PRIVATE_DEFAULT' not in json.dumps(offline)
    assert offline['display_metadata']['scope']


def test_h4_old_parse_refresh_then_restart_uses_new_display(h, monkeypatch):
    from app.services import comfy_display_metadata
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: {'comfy_target': 'local', 'comfy_url': 'http://h4-order.invalid'})
    old_started, release = threading.Event(), threading.Event()
    def info(name):
        return {'Node': {'input': {'required': {'sampling': [[name], {}]}}, 'output': ['IMAGE'], 'output_name': [name]}}
    def fetch(*args, **kwargs):
        return info('old' if not old_started.is_set() else 'new')
    extract = comfy.comfy_workflow.extract_node_metadata
    def delayed_extract(full, classes):
        # H5 P3: delay processing after receipt; the original observation must survive cache replacement.
        if not old_started.is_set():
            old_started.set()
            assert release.wait(3)
        return extract(full, classes)
    monkeypatch.setattr(comfy.comfy_client, '_get_json', fetch)
    monkeypatch.setattr(comfy.comfy_workflow, 'extract_node_metadata', delayed_extract)
    content = json.dumps({'1': {'class_type': 'Node', 'inputs': {'sampling': 'new'}}})
    results = []
    thread = threading.Thread(target=lambda: results.append(comfy.parse(comfy.ParseReq(content=content))))
    thread.start()
    try:
        assert old_started.wait(3)
        refreshed = comfy.parse(comfy.ParseReq(content=content, force_refresh=True))
    finally:
        release.set()
        thread.join(3)
    assert len(results) == 1
    assert refreshed['node_metadata']['Node']['outputs'][0]['name'] == 'new'
    assert results[0]['metadata_checked_at'] < refreshed['metadata_checked_at']
    assert results[0]['display_metadata']['sources']['Node']['checked_at'] == results[0]['metadata_checked_at']
    comfy.comfy_client._OBJECT_INFO_CACHE.clear()
    comfy_display_metadata._applied.clear()
    monkeypatch.setattr(comfy.comfy_client, '_get_json', mock.Mock(side_effect=OSError('offline')))
    restarted = comfy.parse(comfy.ParseReq(content=content))
    assert restarted['node_metadata'] == {}
    assert restarted['display_metadata']['metadata']['Node']['outputs'][0]['name'] == 'new'
    assert restarted['metadata_checked_at'] is None
    assert restarted['display_metadata']['sources']['Node']['checked_at'] == refreshed['metadata_checked_at']


def test_h5_forced_parse_started_first_beats_later_cached_parse_and_keeps_original_times(h, monkeypatch):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: {'comfy_target': 'local', 'comfy_url': 'http://h5-force-first.invalid'})
    started, release = threading.Event(), threading.Event()
    info = lambda name: {'Node': {'input': {'required': {}}, 'output': ['IMAGE'], 'output_name': [name]}}
    monkeypatch.setattr(comfy.comfy_client, '_get_json', lambda *args, **kwargs: info('old'))
    content = json.dumps({'1': {'class_type': 'Node', 'inputs': {}}})
    seed = comfy.parse(comfy.ParseReq(content=content))
    def fresh(*args, **kwargs):
        started.set()
        assert release.wait(3)
        return info('fresh')
    monkeypatch.setattr(comfy.comfy_client, '_get_json', fresh)
    results = []
    thread = threading.Thread(target=lambda: results.append(comfy.parse(comfy.ParseReq(content=content, force_refresh=True))))
    thread.start()
    try:
        assert started.wait(3)
        cached = comfy.parse(comfy.ParseReq(content=content))
        assert cached['metadata_checked_at'] == seed['metadata_checked_at']
    finally:
        release.set()
        thread.join(3)
    assert len(results) == 1
    assert results[0]['metadata_checked_at'] > cached['metadata_checked_at']
    assert results[0]['node_metadata']['Node']['outputs'][0]['name'] == 'fresh'
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', mock.Mock(side_effect=OSError('offline')))
    recalled = comfy.parse(comfy.ParseReq(content=content))
    assert recalled['display_metadata']['metadata']['Node']['outputs'][0]['name'] == 'fresh'
    assert recalled['display_metadata']['sources']['Node']['checked_at'] == results[0]['metadata_checked_at']


def test_h4_changed_credential_during_query_discards_response(h, monkeypatch):
    import pytest
    from fastapi import HTTPException
    settings = {'comfy_target': 'cloud', 'comfy_key_source': 'personal', 'comfy_api_key': 'SYNTHETIC_OLD'}
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: dict(settings))
    def changed(*args, **kwargs):
        settings['comfy_api_key'] = 'SYNTHETIC_NEW'
        return {'Node': {'input': {}, 'output': ['IMAGE']}}
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', changed)
    with pytest.raises(HTTPException) as error:
        comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert error.value.status_code == 409
    with comfy.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM app_setting WHERE key GLOB 'comfy_display_metadata:*'").fetchone()[0] == 0


def test_h4_offline_parse_recalls_without_a_write_lock(h, monkeypatch):
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: {'comfy_target': 'local', 'comfy_url': 'http://h4.invalid'})
    info = {'Node': {'input': {}, 'output': ['IMAGE']}}
    get_info = mock.Mock(return_value=info)
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', get_info)
    req = comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}')
    expected = comfy.parse(req)['display_metadata']['metadata']
    remember = mock.Mock(wraps=comfy.comfy_display_metadata.remember)
    monkeypatch.setattr(comfy.comfy_display_metadata, 'remember', remember)
    get_info.side_effect = OSError('synthetic offline')
    assert comfy.parse(req)['display_metadata']['metadata'] == expected
    remember.assert_not_called()


@pytest.mark.parametrize('stage', ['settings', 'target', 'first_scope', 'latest_settings', 'latest_target', 'latest_scope'])
def test_h4_memory_setup_failure_does_not_fail_workflow_parse(h, monkeypatch, stage):
    settings = {'comfy_target': 'local', 'comfy_url': 'http://h4.invalid'}
    raw = mock.Mock(return_value=settings)
    target = mock.Mock(wraps=comfy.comfy_client.make_target)
    scope = mock.Mock(wraps=comfy.comfy_display_metadata.scope_key)
    if stage == 'settings':
        raw.side_effect = OSError('synthetic settings failure')
    elif stage == 'target':
        target.side_effect = ValueError('synthetic target failure')
    elif stage == 'first_scope':
        scope.side_effect = OSError('synthetic scope failure')
    elif stage == 'latest_settings':
        raw.side_effect = [settings, OSError('synthetic settings failure')]
    elif stage == 'latest_target':
        target.side_effect = [comfy.comfy_client.make_target(settings), ValueError('synthetic target failure')]
    else:
        scope.side_effect = ['synthetic-scope', ValueError('synthetic scope failure')]
    monkeypatch.setattr(comfy, '_raw_settings', raw)
    monkeypatch.setattr(comfy.comfy_client, 'make_target', target)
    monkeypatch.setattr(comfy.comfy_display_metadata, 'scope_key', scope)
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *args, **kwargs: {'Node': {'input': {}, 'output': []}})
    remember = mock.Mock(wraps=comfy.comfy_display_metadata.remember)
    monkeypatch.setattr(comfy.comfy_display_metadata, 'remember', remember)
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['node_count'] == 1
    assert result['display_metadata']['scope'] == ''
    remember.assert_not_called()


def test_h4_shared_server_parse_never_reads_or_writes_private_memory(h, monkeypatch):
    monkeypatch.delenv('CONTENT_HUB_NO_PROXY', raising=False)
    monkeypatch.setattr(comfy.shared_connection, 'AUTH_ENABLED', True)
    monkeypatch.setattr(comfy, '_raw_settings', lambda **kwargs: {'comfy_target': 'local', 'comfy_url': 'http://h4.invalid'})
    monkeypatch.setattr(comfy.comfy_client, 'get_object_info', lambda *args, **kwargs: {'Node': {'input': {}, 'output': []}})
    remember, recall = mock.Mock(), mock.Mock()
    monkeypatch.setattr(comfy.comfy_display_metadata, 'remember', remember)
    monkeypatch.setattr(comfy.comfy_display_metadata, 'recall', recall)
    result = comfy.parse(comfy.ParseReq(content='{"1":{"class_type":"Node","inputs":{}}}'))
    assert result['node_count'] == 1
    assert result['display_metadata']['scope'] == ''
    remember.assert_not_called()
    recall.assert_not_called()
    with comfy.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM app_setting WHERE key GLOB 'comfy_display_metadata:*'").fetchone()[0] == 0


def test_set_destination_validation_and_request_conflict(h, monkeypatch):
    import pytest
    from fastapi import HTTPException
    from app import repo
    args = dict(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                param_values="{}", media_meta="[]", media=[], tags="[]")
    for folder in (12, "../x", "a/../b", "C:\\x", "\\\\srv\\x", "/abs", "./x", "a\n/x", "x" * 256):
        with pytest.raises(HTTPException) as error:
            comfy.run(**args, folder_path=folder)
        assert error.value.status_code == 400
    for tags in ('{}', '[1]', '["' + 'x' * 101 + '"]', json.dumps(["t"] * 101)):
        with pytest.raises(HTTPException) as error:
            comfy.run(**{**args, "tags": tags}, folder_path="ok")
        assert error.value.status_code == 400
    assert not h.starts
    project = repo.create_project("SET team", workspace={"scope": "team", "id": "team-a", "name": "A"})
    # unknown·SET 없음·빈 SET은 확인된 불일치가 아니다.
    comfy.run(**args, project_id=project["id"], folder_path="ok")
    comfy.run(**{**args, "tags": None}, project_id=project["id"], workspace='{"scope":"personal"}')
    comfy.run(**args, workspace='{"scope":"personal"}')
    with pytest.raises(HTTPException) as mismatch:
        comfy.run(**args, project_id=project["id"], folder_path="ok", workspace='{"scope":"personal"}')
    assert mismatch.value.status_code == 409
    with pytest.raises(HTTPException) as missing:
        comfy.run(**args, project_id="missing", folder_path="ok")
    assert missing.value.status_code == 404
    from dataclasses import replace
    with comfy._comfy_request_scope(h.request()) as identity:
        protected = replace(identity, auth_enabled=True)
    monkeypatch.setattr(comfy, "_comfy_request_scope", lambda request: nullcontext(protected))
    def denied(*args, **kwargs):
        raise HTTPException(403, "synthetic project permission")
    monkeypatch.setattr(comfy, "require_project_role", denied)
    before = len(h.starts)
    with pytest.raises(HTTPException) as forbidden:
        comfy.run(**args, project_id=project["id"], folder_path="ok")
    assert forbidden.value.status_code == 403 and len(h.starts) == before
    h.mocks["submit"].assert_not_called()


def test_set_destination_capability(h):
    from app.routers import auth
    assert "comfy_set_destination_v1" in auth.auth_config()["features"]


def test_set_destination_validation_and_request_conflict_fallback_project(h):
    import pytest
    from fastapi import HTTPException
    from app import repo
    project = repo.create_project("Current project", workspace={"scope": "team", "id": "other", "name": "Other"})
    args = dict(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                param_values="{}", media_meta="[]", media=[], project_id=project["id"],
                folder_path="", tags="[]", workspace='{"scope":"personal"}')
    job = comfy.run(**args, project_from_set="false")["job_id"]
    assert comfy._RUN_JOBS[job]["set_destination"] == {
        "project_id": project["id"], "folder_path": None, "tags": [], "project_from_set": False}
    with pytest.raises(HTTPException) as mismatch:
        comfy.run(**args, project_from_set="true")
    assert mismatch.value.status_code == 409
    with pytest.raises(HTTPException) as malformed:
        comfy.run(**args, project_from_set="invalid")
    assert malformed.value.status_code == 400


def test_set_destination_validation_and_request_conflict_write_permission(h, monkeypatch):
    import pytest
    from dataclasses import replace
    from fastapi import HTTPException
    from app import deps, rbac, repo
    project = repo.create_project("SET write boundary")
    with comfy._comfy_request_scope(h.request()) as identity:
        protected = replace(identity, auth_enabled=True)
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    monkeypatch.setattr(deps, "project_roles_of", lambda *args: set())
    monkeypatch.setattr(deps, "account_global_roles", lambda *args: {rbac.ADMIN})
    with pytest.raises(HTTPException) as error:
        comfy._require_set_destination({"project_id": project["id"]}, None, protected, h.request())
    assert error.value.status_code == 403


def dynamic_object_info():
    def grow(kind, names, required=True):
        return ["COMFY_AUTOGROW_V3", {"template": {"input": {"required" if required else "optional": {"item": [kind, {"forceInput": True}]}}, "names": names, "min": 0}}]
    def branch(images, videos, audios):
        return {"required": {"prompt": ["STRING", {}],
                             "reference_images": grow("IMAGE", [f"image_{i}" for i in range(1, images + 1)]),
                             "reference_videos": grow("VIDEO", [f"video_{i}" for i in range(1, videos + 1)]),
                             "reference_audios": grow("AUDIO", [f"audio_{i}" for i in range(1, audios + 1)]),
                             "reference_assets": grow("STRING", [f"asset_{i}" for i in range(1, images + 1)])},
                "optional": {"strength": ["FLOAT", {"min": 0, "max": 1}]}}
    info = {"ByteDance2ReferenceNodeV2": {"input": {"required": {"model": ["COMFY_DYNAMICCOMBO_V3", {"options": [
        {"key": "Seedance 2.0", "inputs": branch(9, 3, 3)},
        {"key": "Seedance 2.5", "inputs": branch(30, 10, 10)},
        {"key": "other", "inputs": {"optional": {"first_frame": ["IMAGE", {}]}}},
    ]}]}}, "output": ["VIDEO"]},
        "MiniMaxH3ReferenceToVideo": {"input": {"required": {
            "ref_images": ["COMFY_AUTOGROW_V3", {"template": {"prefix": "ref_image_", "min": 0, "max": 9,
                "input": {"optional": {"item": ["IMAGE", {}]}}}}],
            "ref_videos": grow("IMAGE", ["video_0", "video_1"])}}},
        "MiniMaxH3ImageToVideo": {"input": {"optional": {"first_frame": ["IMAGE", {}], "video": ["VIDEO", {}], "audio": ["AUDIO", {}]}}}}
    for kind, cls, field in (("IMAGE", "LoadImage", "image"), ("VIDEO", "LoadVideo", "file"), ("AUDIO", "LoadAudio", "audio")):
        info[cls] = {"input": {"required": {field: [["private-file"], {kind.lower() + "_upload": True}]}}, "output": [kind]}
    return info


class DynamicInputTests(unittest.TestCase):
    def setUp(self):
        self.info = dynamic_object_info()
        self.get_info = mock.patch.object(comfy.comfy_client, "get_object_info", return_value=self.info).start()
        self.addCleanup(mock.patch.stopall)

    def workflow(self):
        return {"7": {"class_type": "ByteDance2ReferenceNodeV2", "inputs": {"model": "Seedance 2.0", "model.prompt": "file"}}}

    def entry(self, group, kind="image"):
        return {"type": kind, "target": {"node_id": "7", "group": group}}

    def plan(self, wf, entries):
        return comfy._validate_media_targets(wf, entries, len(entries), {"cloud": False}, "")

    def inject(self, wf, entries, job_id="job-full-identifier"):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "in.bin"
            source.write_bytes(b"content")
            with mock.patch.object(comfy.comfy_client, "upload_file", side_effect=lambda _target, name, _source: "returned/" + name) as upload:
                result = comfy._inject_media_files({"cloud": False}, wf, entries, [comfy._MediaUpload("in.bin", source, 7)] * len(entries), "", job_id, 1)
            return result, upload.call_args_list

    def test_seedance_25_flash_reference_images_are_injectable_on_v2_only(self):
        # Jay 11-27 — Flash 모델에서 그림 묶음 Multimodal 이 흐렸다. Flash 는 V2 에만 있는 옵션이다.
        flash = (("model", "Seedance 2.5 Flash"),)
        self.assertTrue(comfy_workflow.image_group_supported("ByteDance2ReferenceNodeV2", "model.reference_images", flash))
        self.assertFalse(comfy_workflow.image_group_supported("ByteDance2ReferenceNode", "model.reference_images", flash))

    def test_dynamic_combo_metadata_preserves_option_branches_and_limits(self):
        meta = comfy_workflow.extract_node_metadata(self.info, ["ByteDance2ReferenceNodeV2"])["ByteDance2ReferenceNodeV2"]
        options = meta["input_definitions"][0]["options"]
        self.assertFalse(meta["incomplete"])
        for option, maximum in zip(options, (9, 30)):
            definition = option["inputs"][1]
            self.assertEqual(definition["autogrow"]["names"], [f"image_{i}" for i in range(1, maximum + 1)])
            self.assertEqual(definition["autogrow"]["min"], 0)
            self.assertTrue(definition["autogrow"]["template_required"])
            self.assertTrue(definition["autogrow"]["injectable"])
        self.assertTrue(options[0]["inputs"][0]["widget"])
        self.assertEqual(options[0]["inputs"][2]["autogrow"]["type"], "VIDEO")
        self.assertFalse(options[0]["inputs"][4]["autogrow"]["injectable"])

    def test_dynamic_metadata_budget_is_explicit_and_hides_upload_choices(self):
        meta = comfy_workflow.extract_node_metadata(self.info, ["LoadImage"])["LoadImage"]
        self.assertNotIn("private-file", json.dumps(meta))
        self.info["LoadImage"]["input"]["required"]["image"][1] = {}
        self.assertNotIn("private-file", json.dumps(comfy_workflow.extract_node_metadata(self.info, ["LoadImage"])))
        self.info["LoadImage"]["input"]["hidden"] = {"token": ["STRING", {"default": "private"}]}
        self.info["LoadImage"]["input"]["optional"] = {"api_key": ["STRING", {"default": "private-credential"}]}
        self.assertNotIn("token", json.dumps(comfy_workflow.extract_node_metadata(self.info, ["LoadImage"])))
        self.assertNotIn("private-credential", json.dumps(comfy_workflow.extract_node_metadata(self.info, ["LoadImage"])))
        self.assertNotIn("api_key", json.dumps(comfy_workflow.extract_node_metadata(self.info, ["LoadImage"])))
        for limit in ("_DEFINITION_LIMIT", "_CLASS_BYTES", "_TOTAL_BYTES"):
            with mock.patch.object(comfy_workflow, limit, 1):
                meta = comfy_workflow.extract_node_metadata(self.info, ["ByteDance2ReferenceNodeV2"])["ByteDance2ReferenceNodeV2"]
            self.assertTrue(meta["incomplete"])
            self.assertEqual(meta["input_definitions"], [])
        nested = {"optional": {"end": ["IMAGE", {}]}}
        for i in range(10):
            nested = {"required": {"choice": ["COMFY_DYNAMICCOMBO_V3", {"options": [{"key": str(i), "inputs": nested}]}]}}
        self.info["Deep"] = {"input": nested}
        self.assertTrue(comfy_workflow.extract_node_metadata(self.info, ["Deep"])["Deep"]["incomplete"])

    def test_dynamic_targets_use_effective_values_before_validation(self):
        wf = self.workflow()
        comfy._prepare_bound_workflow(wf, {"7|model": "Seedance 2.5", "7|model.prompt": "linked", "7|model.strength": .25}, [], {"cloud": False})
        self.assertEqual(wf["7"]["inputs"], {"model": "Seedance 2.5", "model.prompt": "linked", "model.strength": .25})
        for value in ("missing", ["3", 0], None):
            wf = self.workflow(); wf["7"]["inputs"]["model"] = value
            with self.assertRaises(comfy.HTTPException):
                comfy._prepare_bound_workflow(wf, {}, [], {"cloud": False})
        for value in ("bad", 2):
            with self.assertRaises(comfy.HTTPException):
                comfy._prepare_bound_workflow(self.workflow(), {"7|model.strength": value}, [], {"cloud": False})

    def test_inactive_option_links_are_not_submitted(self):
        original = self.workflow()
        original["7"]["inputs"].update({"model.reference_images.image_1": ["1", 0], "unknown.path": ["missing", 0]})
        wf = copy.deepcopy(original)
        comfy._prepare_bound_workflow(wf, {"7|model": "other"}, [], {"cloud": False})
        self.assertNotIn("model.reference_images.image_1", wf["7"]["inputs"])
        self.assertIn("unknown.path", wf["7"]["inputs"])
        self.assertIn("model.reference_images.image_1", original["7"]["inputs"])
        with self.assertRaises(comfy.HTTPException):
            self.plan(wf, [self.entry("model.reference_images")])

    def test_empty_wire_binding_preserves_existing_links_and_loader_slots(self):
        entry = {"type": "image", "target": {"node_id": "7", "field": "first_frame"}}
        wf = {"7": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {}}}
        self.inject(wf, [entry])
        loader_id = wf["7"]["inputs"]["first_frame"][0]
        self.assertEqual(wf[loader_id]["class_type"], "LoadImage")
        for value in (None, "value", ["9", 0], 0):
            blocked = {"7": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {"first_frame": value}}}
            with self.assertRaises(comfy.HTTPException): self.plan(blocked, [entry])
            self.assertEqual(blocked["7"]["inputs"]["first_frame"], value)
        counts, _ = self.inject(wf, [{"type": "image", "target": {"node_id": loader_id, "field": "image"}}])
        self.assertEqual(counts["images"], 1)
        self.assertEqual(wf["7"]["inputs"]["first_frame"], [loader_id, 0])

    def test_nested_autogrow_creates_matching_media_loaders(self):
        wf = self.workflow()
        entries = [self.entry("model.reference_images")] * 2 + [self.entry("model.reference_videos", "video"), self.entry("model.reference_audios", "audio")]
        counts, uploads = self.inject(wf, entries)
        self.assertEqual((counts["images"], counts["videos"], counts["audios"]), (2, 1, 1))
        for path, loader, field in (("model.reference_images.image_1", "LoadImage", "image"), ("model.reference_images.image_2", "LoadImage", "image"),
                                    ("model.reference_videos.video_1", "LoadVideo", "file"), ("model.reference_audios.audio_1", "LoadAudio", "audio")):
            node_id, output = wf["7"]["inputs"][path]
            self.assertEqual(output, 0)
            self.assertEqual(wf[node_id]["class_type"], loader)
            self.assertTrue(wf[node_id]["inputs"][field].startswith("returned/"))
        self.assertEqual(len(uploads), 4)

    def test_missing_loader_file_never_becomes_a_new_general_input(self):
        for cls, kind, field in (("LoadImage", "image", "image"), ("LoadAudio", "audio", "audio"),
                                 ("LoadVideo", "video", "file")):
            for value in ({}, {field: None}, {field: ["old", 0]}, {field: 3}):
                wf = {"7": {"class_type": cls, "inputs": value}}
                entry = {"type": kind, "target": {"node_id": "7", "field": field}}
                with self.subTest(cls=cls, value=value), mock.patch.object(comfy.comfy_client, "upload_file") as upload:
                    with self.assertRaises(comfy.HTTPException):
                        self.plan(wf, [entry])
                    self.assertEqual(wf, {"7": {"class_type": cls, "inputs": value}})
                    upload.assert_not_called()
        self.get_info.assert_not_called()

    def test_blank_general_media_requires_an_absent_key_of_the_active_kind(self):
        for field, kind in (("first_frame", "image"), ("video", "video"), ("audio", "audio")):
            entry = {"type": kind, "target": {"node_id": "7", "field": field}}
            wf = {"7": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {}}}
            self.assertEqual(self.plan(wf, [entry])[0]["destination"]["field"], field)
            for value in (None, "file", ["9", 0], 0, {}, False):
                wf["7"]["inputs"] = {field: value}
                with self.subTest(field=field, value=value), self.assertRaises(comfy.HTTPException):
                    self.plan(wf, [entry])
            wf["7"]["inputs"] = {}
            with self.assertRaises(comfy.HTTPException):
                self.plan(wf, [{**entry, "type": "video" if kind == "image" else "image"}])

    def test_bound_worker_uses_the_admitted_copy_without_reapplying_values(self):
        wf = {"7": {"class_type": "Custom", "inputs": {"value": "admitted"}}}
        settings = {"comfy_target": "local", "comfy_url": "http://example.invalid", "comfy_input_dir": "", "comfy_api_key": "", "_input_binding_version": 1}
        with mock.patch.object(comfy, "_inject_params") as inject_params, \
             mock.patch.object(comfy, "_inject_media_files", side_effect=comfy.HTTPException(400, "stop before submission")), \
             mock.patch.object(comfy.comfy_client, "submit") as submit:
            with self.assertRaises(comfy.HTTPException):
                comfy._run_comfy_job_impl("job", wf, {"7|value": "unvalidated"}, [], [], settings)
        inject_params.assert_not_called()
        submit.assert_not_called()
        self.assertEqual(wf["7"]["inputs"]["value"], "admitted")

    def test_autogrow_metadata_prefix_names_and_requiredness(self):
        meta = comfy_workflow.extract_node_metadata(self.info, ["MiniMaxH3ReferenceToVideo"])["MiniMaxH3ReferenceToVideo"]
        grow = meta["input_definitions"][0]["autogrow"]
        self.assertEqual(grow["names"], [f"ref_image_{i}" for i in range(9)])
        self.assertFalse(grow["template_required"])
        self.assertTrue(grow["injectable"])
        broken = copy.deepcopy(self.info)
        broken["MiniMaxH3ReferenceToVideo"]["input"]["required"]["ref_images"][1]["template"]["max"] = 101
        self.assertTrue(comfy_workflow.extract_node_metadata(broken, ["MiniMaxH3ReferenceToVideo"])["MiniMaxH3ReferenceToVideo"]["incomplete"])
        broken = copy.deepcopy(self.info)
        template = broken["MiniMaxH3ReferenceToVideo"]["input"]["required"]["ref_images"][1]["template"]
        template["names"] = [f"image_{i}" for i in range(101)]
        self.assertTrue(comfy_workflow.extract_node_metadata(broken, ["MiniMaxH3ReferenceToVideo"])["MiniMaxH3ReferenceToVideo"]["incomplete"])

    def test_autogrow_append_preserves_sparse_input_order(self):
        wf = {"7": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {"ref_images.ref_image_0": ["a", 0], "ref_images.ref_image_2": None}}}
        plan = self.plan(wf, [self.entry("ref_images")])
        self.assertEqual(plan[0]["destination"]["field"], "ref_images.ref_image_3")
        self.inject(wf, [self.entry("ref_images")])
        self.assertEqual(list(wf["7"]["inputs"]), ["ref_images.ref_image_0", "ref_images.ref_image_2", "ref_images.ref_image_3"])

    def test_autogrow_rejects_invalid_plan_before_remote_upload(self):
        entries = ([self.entry("model.reference_assets")], [self.entry("model.reference_images", "video")],
                   [self.entry("model.reference_images")] * 10, [{"type": "image", "target": {"node_id": "7", "field": "model.reference_images.image_99"}}],
                   [self.entry("model.reference_images"), {**self.entry("model.reference_images"), "source_url": {}}])
        for batch in entries:
            with self.subTest(batch=batch), mock.patch.object(comfy.comfy_client, "upload_file") as upload:
                with TemporaryDirectory() as directory:
                    source = Path(directory) / "i.png"; source.write_bytes(b"x")
                    with self.assertRaises(comfy.HTTPException):
                        comfy._inject_media_files({"cloud": False}, self.workflow(), batch, [comfy._MediaUpload("i.png", source, 1)] * len(batch), "", "job", 1)
                upload.assert_not_called()

    def test_cut_group_physical_hole_is_filled_before_append_without_mutating_plan_input(self):
        wf = self.workflow()
        wf["7"]["inputs"]["model.reference_images.image_2"] = ["old", 0]
        physical = {"type": "image", "target": {"node_id": "7", "field": "model.reference_images.image_1"}}
        before = copy.deepcopy(wf)
        entries = [physical, self.entry("model.reference_images"), self.entry("model.reference_images")]
        self.assertEqual([slot["destination"]["field"] for slot in self.plan(wf, entries)],
                         ["model.reference_images.image_1", "model.reference_images.image_3", "model.reference_images.image_4"])
        self.assertEqual(wf, before)
        counts, uploads = self.inject(wf, entries)
        self.assertEqual(counts["images"], 3)
        self.assertEqual(len(uploads), 3)
        self.assertEqual(wf["7"]["inputs"]["model.reference_images.image_2"], ["old", 0])
        self.assertEqual(wf[wf["7"]["inputs"]["model.reference_images.image_1"][0]]["class_type"], "LoadImage")

    def test_cut_group_physical_target_checks_names_kind_absence_duplicates_and_capacity_before_upload(self):
        physical = {"type": "image", "target": {"node_id": "7", "field": "model.reference_images.image_1"}}
        occupied = self.workflow()
        occupied["7"]["inputs"]["model.reference_images.image_1"] = ["old", 0]
        inactive = self.workflow(); inactive["7"]["inputs"]["model"] = "other"
        last = {**physical, "target": {"node_id": "7", "field": "model.reference_images.image_9"}}
        cases = [(self.workflow(), [physical, physical]), (occupied, [physical]), (inactive, [physical]),
                 (self.workflow(), [{**physical, "type": "video"}]),
                 (self.workflow(), [last, self.entry("model.reference_images")]),
                 (self.workflow(), [self.entry("model.reference_images"), physical])]
        for wf, entries in cases:
            with self.subTest(entries=entries), mock.patch.object(comfy.comfy_client, "upload_file") as upload:
                with TemporaryDirectory() as directory:
                    source = Path(directory) / "input.bin"
                    source.write_bytes(b"x")
                    with self.assertRaises(comfy.HTTPException) as failure:
                        comfy._inject_media_files({"cloud": False}, wf, entries,
                                                  [comfy._MediaUpload("input.bin", source, 1)] * len(entries), "", "cut-job", 1)
                self.assertEqual(failure.exception.status_code, 400)
                upload.assert_not_called()

    def test_cut_group_physical_field_rejects_subgraphs_and_noninjectable_groups_before_upload(self):
        self.info["CustomReference"] = copy.deepcopy(self.info["ByteDance2ReferenceNodeV2"])
        for node_id, class_type in (("parent:7", "ByteDance2ReferenceNodeV2"), ("7", "CustomReference")):
            wf = {node_id: {"class_type": class_type, "inputs": {"model": "Seedance 2.0", "model.prompt": "file"}}}
            for target_key, path in (("field", "model.reference_images.image_1"), ("group", "model.reference_images")):
                entry = {"type": "image", "target": {"node_id": node_id, target_key: path}}
                with self.subTest(node_id=node_id, target_key=target_key), TemporaryDirectory() as directory, \
                     mock.patch.object(comfy.comfy_client, "upload_file") as upload:
                    source = Path(directory) / "input.bin"
                    source.write_bytes(b"synthetic")
                    with self.assertRaises(comfy.HTTPException) as failure:
                        comfy._inject_media_files({"cloud": False}, wf, [entry], [comfy._MediaUpload("input.bin", source, 9)], "", "cut-job", 1)
                    self.assertEqual(failure.exception.status_code, 400)
                    upload.assert_not_called()

    def test_existing_subgraph_loader_file_replacement_preserves_legacy_support(self):
        wf = {"12:5": {"class_type": "LoadImage", "inputs": {"image": "old.png"}},
              "7": {"class_type": "SaveImage", "inputs": {"images": ["12:5", 0]}}}
        entries = [{"type": "image", "target": {"node_id": "12:5", "field": "image"}}]
        self.assertEqual(len(self.plan(wf, entries)), 1)
        counts, uploads = self.inject(wf, entries)
        self.assertEqual(counts["images"], 1)
        self.assertEqual(len(uploads), 1)
        self.assertNotEqual(wf["12:5"]["inputs"]["image"], "old.png")
        self.assertEqual(wf["7"]["inputs"]["images"], ["12:5", 0])

    def test_autogrow_ids_avoid_nodes_links_and_reserved_ids(self):
        wf = self.workflow()
        wf.update({"1": {"class_type": "Custom", "inputs": {"x": ["2", 0], "y": ["999999999999999999", 0]}},
                   "name:3": {"class_type": "Custom", "inputs": {}}, "text": {"class_type": "Custom", "inputs": {}}})
        plan = self.plan(wf, [self.entry("model.reference_images")] * 2 + [self.entry("model.reference_videos", "video")])
        self.assertEqual([slot["node_id"] for slot in plan], ["3", "4", "5"])

    def test_autogrow_upload_names_are_unique_per_job_and_item(self):
        names = []
        for job in ("a" * 12 + "first", "a" * 12 + "second"):
            _, calls = self.inject(self.workflow(), [self.entry("model.reference_images")] * 2, job)
            names.extend(call.args[1] for call in calls)
        self.assertEqual(len(set(names)), 4)
        self.assertTrue(all("first" in name or "second" in name for name in names))

    def test_autogrow_partial_upload_failure_does_not_submit(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "i.png"; source.write_bytes(b"x")
            with mock.patch.object(comfy.comfy_client, "upload_file", side_effect=["uploaded", comfy.comfy_client.ComfyError("fail")]), \
                 mock.patch.object(comfy.comfy_client, "submit") as submit:
                with self.assertRaises(comfy.comfy_client.ComfyError):
                    comfy._inject_media_files({"cloud": False}, self.workflow(), [self.entry("model.reference_images")] * 2,
                                              [comfy._MediaUpload("i.png", source, 1)] * 2, "", "job", 1)
                submit.assert_not_called()
                self.assertTrue(source.exists())  # worker owns cleanup, archive is not deleted by injection

    def test_dynamic_malformed_targets_and_colliding_paths_are_rejected(self):
        identity = mock.Mock(settings={"comfy_target": "local", "comfy_url": "http://example.invalid", "comfy_input_dir": "", "comfy_api_key": ""})
        for target in ({"node_id": [], "group": "x"}, {"node_id": "7", "field": "a", "group": "b"}, {"node_id": "7", "group": None}):
            with self.assertRaises(comfy.HTTPException) as error:
                comfy._start_run(json.dumps(self.workflow()), "{}", json.dumps([{"type": "image", "target": target}]), [mock.Mock()], identity, input_binding_version="1")
            self.assertEqual(error.exception.status_code, 400)
        self.get_info.assert_not_called()
        branch = self.info["ByteDance2ReferenceNodeV2"]["input"]["required"]["model"][1]["options"][0]["inputs"]
        branch["optional"]["reference_images.image_1"] = ["IMAGE", {}]
        with self.assertRaises(comfy.HTTPException, msg="group and literal dotted path collide"):
            self.plan(self.workflow(), [self.entry("model.reference_images")])

    def test_dynamic_malformed_inputs_and_ambiguous_templates_are_rejected(self):
        for inputs in ([], "bad", None):
            wf = self.workflow()
            wf["7"]["inputs"] = inputs
            with self.subTest(inputs=inputs), self.assertRaises(comfy.HTTPException) as error:
                comfy._prepare_bound_workflow(wf, {}, [self.entry("model.reference_images")], {"cloud": False})
            self.assertEqual(error.exception.status_code, 400)
        template = self.info["MiniMaxH3ReferenceToVideo"]["input"]["required"]["ref_images"][1]["template"]
        template["input"]["optional"]["other"] = ["VIDEO", {}]
        self.assertTrue(comfy_workflow.extract_node_metadata(self.info, ["MiniMaxH3ReferenceToVideo"])["MiniMaxH3ReferenceToVideo"]["incomplete"])

    def test_request_metadata_cannot_supply_an_archived_source_path(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "input.png"; source.write_bytes(b"selected")
            entry = {**self.entry("model.reference_images"), "_archived_source": "synthetic-unselected-path"}
            with mock.patch.object(comfy.comfy_client, "upload_file", return_value="uploaded") as upload:
                comfy._inject_media_files({"cloud": False}, self.workflow(), [entry], [comfy._MediaUpload("input.png", source, 8)], "", "job", 1)
            self.assertEqual(upload.call_args.args[2], source)

    def test_existing_loader_binding_with_model_wire_keeps_legacy_param_rules_without_schema_lookup(self):
        wf = {"1": {"class_type": "LoadImage", "inputs": {"image": "original.png"}},
              "8": {"class_type": "KSampler", "inputs": {"model": ["9", 0], "steps": 20}},
              "9": {"class_type": "Model", "inputs": {}}}
        comfy._prepare_bound_workflow(wf, {"8|steps": "25"}, [{"type": "image", "target": {"node_id": "1", "field": "image"}}], {"cloud": False})
        self.get_info.assert_not_called()
        self.assertEqual(wf["8"]["inputs"]["steps"], 25)

    def test_schema_preparation_keeps_existing_values_without_complete_node_information(self):
        for node_info in (None, {"input": {"optional": {"broken": []}}}):
            wf = self.workflow()
            wf["8"] = {"class_type": "Unlisted", "inputs": {"steps": 20, "enabled": False, "title": "old"}}
            if node_info is not None:
                self.info["Unlisted"] = node_info  # an explicit incomplete schema, not merely a missing class
            with self.subTest(node_info=node_info):
                comfy._prepare_bound_workflow(wf, {"8|steps": "25", "8|enabled": "true", "8|title": "new"}, [], {"cloud": False})
                self.assertEqual(wf["8"]["inputs"], {"steps": 25, "enabled": True, "title": "new"})

    def test_schema_preparation_applies_upload_and_unlisted_existing_scalar_overrides(self):
        self.info["LoadImageOutput"] = {"input": {"required": {"image": [["old.png"], {"image_upload": True}]}}}
        self.info["Partial"] = {"input": {"required": {"steps": ["INT", {}]}}}
        wf = self.workflow()
        wf["8"] = {"class_type": "LoadImageOutput", "inputs": {"image": "old.png"}}
        wf["9"] = {"class_type": "Partial", "inputs": {"steps": 20, "scale": .5}}
        comfy._prepare_bound_workflow(wf, {"8|image": "new.png", "9|steps": 25, "9|scale": "0.75"}, [], {"cloud": False})
        self.assertEqual(wf["8"]["inputs"]["image"], "new.png")
        self.assertEqual(wf["9"]["inputs"], {"steps": 25, "scale": .75})

    def test_v1_existing_loader_and_legacy_values_survive_schema_preparation_together(self):
        wf = self.workflow()
        wf["1"] = {"class_type": "LoadImage", "inputs": {"image": "file.png"}}
        wf["8"] = {"class_type": "KSampler", "inputs": {"model": ["9", 0], "steps": 20}}
        wf["9"] = {"class_type": "Model", "inputs": {}}
        entry = {"type": "image", "target": {"node_id": "1", "field": "image"}}
        # v1's old scalar coercion still applies when another node requires option metadata.
        comfy._prepare_bound_workflow(wf, {"8|steps": "25", "1|image": "manual-is-not-a-media-source.png"}, [entry], {"cloud": False})
        self.assertEqual(wf["8"]["inputs"]["steps"], 25)
        self.assertEqual(wf["8"]["inputs"]["model"], ["9", 0])
        self.assertEqual(wf["1"]["inputs"]["image"], "file.png")
        self.assertEqual(self.plan(wf, [entry])[0]["node_id"], "1")

    def test_unhandled_override_must_apply_to_an_existing_scalar_or_fail(self):
        for key, value in (("8|missing", "new"), ("missing|text", "new"), ("8|wire", "new"), ("8|structure", "new"),
                           ("8|text", ["9", 0]), ("8|text", {"new": True})):
            wf = self.workflow()
            wf["8"] = {"class_type": "Unlisted", "inputs": {"wire": ["9", 0], "structure": {"keep": True}, "text": "old"}}
            before = copy.deepcopy(wf["8"])
            with self.subTest(key=key), self.assertRaises(comfy.HTTPException) as error:
                comfy._prepare_bound_workflow(wf, {key: value}, [], {"cloud": False})
            self.assertEqual(error.exception.status_code, 400)
            self.assertEqual(wf["8"], before)

    def test_fallback_overrides_do_not_restore_inactive_option_values_or_links(self):
        wf = self.workflow()
        wf["7"]["inputs"]["model.reference_images.image_1"] = ["1", 0]
        wf["8"] = {"class_type": "Unlisted", "inputs": {"steps": 20}}
        comfy._prepare_bound_workflow(wf, {"7|model": "other", "7|model.prompt": "saved inactive prompt", "8|steps": "25"}, [], {"cloud": False})
        self.assertEqual(wf["7"]["inputs"], {"model": "other"})
        self.assertEqual(wf["8"]["inputs"]["steps"], 25)

    def test_fallback_rejects_numbers_that_legacy_coercion_would_silently_ignore(self):
        for original, value in ((42, "bad"), (42, 25.5), (42, "25.5"), (.5, "bad"),
                                (.5, "nan"), (42, "inf"), (.5, float("inf")), (42, 10 ** 400),
                                ("text", float("nan"))):
            wf = self.workflow()
            wf["8"] = {"class_type": "Unlisted", "inputs": {"value": original}}
            with self.subTest(original=original, value=value), self.assertRaises(comfy.HTTPException) as error:
                comfy._prepare_bound_workflow(wf, {"8|value": value}, [], {"cloud": False})
            self.assertEqual(error.exception.status_code, 400)
            self.assertEqual(wf["8"]["inputs"]["value"], original)

    def test_fallback_keeps_integer_file_values_declared_as_float(self):
        self.info["UploadedFloat"] = {"input": {"required": {"value": ["FLOAT", {"file_upload": True}]}}}
        wf = self.workflow()
        wf["8"] = {"class_type": "UploadedFloat", "inputs": {"value": 1}}
        comfy._prepare_bound_workflow(wf, {"8|value": .25}, [], {"cloud": False})
        self.assertEqual(wf["8"]["inputs"]["value"], .25)

    def test_inactive_links_still_reserve_ids_and_do_not_accept_loader_binding(self):
        wf = self.workflow()
        wf["7"]["inputs"]["model.reference_images.image_1"] = ["1", 0]
        wf["1"] = {"class_type": "LoadImage", "inputs": {"image": "original.png"}}
        reserved = comfy._workflow_reserved_ids(wf)
        with self.assertRaises(comfy.HTTPException, msg="inactive-only loader"):
            comfy._prepare_bound_workflow(copy.deepcopy(wf), {"7|model": "other"}, [{"type": "image", "target": {"node_id": "1", "field": "image"}}], {"cloud": False})
        del wf["1"]  # dangling original link must also reserve 1
        comfy._prepare_bound_workflow(wf, {"7|model": "other"}, [], {"cloud": False})
        plan = comfy._validate_media_targets(wf, [{"type": "image", "target": {"node_id": "7", "field": "model.first_frame"}}], 1, {"cloud": False}, "", reserved)
        self.assertEqual(plan[0]["node_id"], "2")
        chain = self.workflow()
        chain["7"]["inputs"]["model.reference_images.image_1"] = ["pass", 0]
        chain["pass"] = {"class_type": "Pass", "inputs": {"image": ["1", 0]}}
        chain["1"] = {"class_type": "LoadImage", "inputs": {"image": "original.png"}}
        target = [{"type": "image", "target": {"node_id": "1", "field": "image"}}]
        with self.assertRaises(comfy.HTTPException, msg="inactive branch through intermediate node"):
            comfy._prepare_bound_workflow(copy.deepcopy(chain), {"7|model": "other"}, target, {"cloud": False})
        chain["keep"] = {"class_type": "Keep", "inputs": {"image": ["1", 0]}}
        comfy._prepare_bound_workflow(chain, {"7|model": "other"}, target, {"cloud": False})
        self.assertEqual(self.plan(chain, target)[0]["node_id"], "1")


class _TrackingStream(io.BytesIO):
    def __init__(self, data: bytes):
        super().__init__(data)
        self.max_requested = 0

    def read(self, size=-1):
        self.max_requested = max(self.max_requested, size)
        return super().read(size)


class MalformedWorkflowTests(unittest.TestCase):
    def test_non_dict_inputs_and_meta_do_not_crash(self):
        # inputs 가 list, _meta 가 문자열이어도 AttributeError(→500) 없이 파싱된다.
        wf = {
            "1": {"class_type": "KSampler", "inputs": [], "_meta": "bad"},
            "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "hi"},
                  "_meta": {"title": "T"}},
        }
        slots = comfy_workflow.detect_slots(wf, {"2|text"})
        self.assertEqual(slots["node_count"], 2)
        # 노출한 2|text 는 파라미터로 잡히고, 깨진 1번(inputs=[])은 조용히 건너뛴다.
        param_keys = {(p["node_id"], f["field"]) for p in slots["params"] for f in p["fields"]}
        self.assertIn(("2", "text"), param_keys)
        # 후보 수집도 예외 없이 동작.
        cands = comfy_workflow.param_candidates(wf, set())
        self.assertIn(("2", "text"), {(c["node_id"], c["field"]) for c in cands})

    def test_non_api_format_raises_valueerror_not_500(self):
        with self.assertRaises(ValueError):
            comfy_workflow.detect_slots({}, set())               # 빈 JSON
        with self.assertRaises(ValueError):
            comfy_workflow.detect_slots({"1": {"inputs": {}}}, set())  # class_type 없음


class ParseMetadataTests(unittest.TestCase):
    def test_parse_returns_only_used_class_socket_metadata_and_choices(self):
        wf = {"1": {"class_type": "Source", "inputs": {}},
              "2": {"class_type": "Sink", "inputs": {"image": ["1", 0], "mode": "a"}},
              "3": {"class_type": "Unknown", "inputs": {}}}
        info = {
            "Source": {"input": {}, "output": ["IMAGE", "MASK"], "output_name": ["picture"],
                       "api_node": False, "description": "not sent"},
            "Sink": {"input": {"required": {"image": ["IMAGE"], "mode": [["a", "b"]]},
                               "optional": {"steps": ["INT", {"default": 20}]}},
                     "output": [], "api_node": True},
            "Unknown": {"output": ["STRING"]},
            "Unused": {"output": ["SECRET"], "api_node": True},
        }
        with mock.patch.object(comfy, "_raw_settings", return_value={}), \
             mock.patch.object(comfy.comfy_client, "make_target", return_value={}), \
             mock.patch.object(comfy.comfy_client, "get_object_info", return_value=info) as get_info:
            result = comfy.parse(comfy.ParseReq(content=json.dumps(wf)))
        get_info.assert_called_once()
        self.assertEqual(result["node_count"], 3)
        self.assertEqual(set(result["node_metadata"]), {"Source", "Sink", "Unknown"})
        self.assertEqual({key: result["node_metadata"]["Source"][key] for key in ("input_types", "outputs", "api_node")}, {
            "input_types": {}, "outputs": [{"index": 0, "name": "picture", "type": "IMAGE"},
                                           {"index": 1, "name": None, "type": "MASK"}], "api_node": False})
        self.assertEqual({key: result["node_metadata"]["Sink"][key] for key in ("input_types", "outputs", "api_node")}, {
            "input_types": {"image": "IMAGE", "mode": "COMBO", "steps": "INT"}, "outputs": [], "api_node": True})
        self.assertIsNone(result["node_metadata"]["Unknown"]["api_node"])
        self.assertEqual(result["candidates"][0]["choices"], ["a", "b"])

    def test_dynamic_input_types_are_flattened_with_bounded_option_definitions(self):
        info = {"API": {"input": {"required": {"model": ["DYNAMICCOMBO", {"options": [
            {"key": "a", "inputs": {"required": {"prompt": ["STRING"], "size": [["small", "large"]]}}},
            {"key": "b", "inputs": {"required": {"prompt": ["STRING"], "size": ["INT"]}}},
        ]}]}}, "output": ["IMAGE"], "api_node": "yes"}}
        metadata = comfy_workflow.extract_node_metadata(info, ["API"])["API"]
        self.assertEqual(metadata["input_types"], {"model": "DYNAMICCOMBO", "model.prompt": "STRING", "model.size": None})
        # C2 exposes bounded option schemas while keeping the legacy type union.
        self.assertEqual([option["key"] for option in metadata["input_definitions"][0]["options"]], ["a", "b"])
        self.assertIsNone(metadata["api_node"])

    def test_parse_succeeds_with_empty_metadata_when_comfy_is_down(self):
        wf = {"1": {"class_type": "Source", "inputs": {}}}
        with mock.patch.object(comfy, "_raw_settings", return_value={}), \
             mock.patch.object(comfy.comfy_client, "make_target", return_value={}), \
             mock.patch.object(comfy.comfy_client, "get_object_info", side_effect=OSError("offline")):
            result = comfy.parse(comfy.ParseReq(content=json.dumps(wf)))
        self.assertEqual(result["node_count"], 1)
        self.assertEqual(result["node_metadata"], {})


class VideoPathSanitizeTests(unittest.TestCase):
    def test_path_mode_filename_cannot_escape_mvhub(self):
        wf = {"1": {"class_type": "VHS_LoadVideoPath", "inputs": {"video": "x.mp4"}}}
        slots = comfy_workflow.detect_slots(wf, set())
        target = {"cloud": False, "base": "http://127.0.0.1:8188", "prefix": "", "headers": {}}
        with TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            source.write_bytes(b"data")
            comfy._fill_videos(target, wf, slots["video_slots"],
                               [comfy._MediaUpload("../../evil.mp4", source, 4)], d)
            written = Path(wf["1"]["inputs"]["video"]).resolve()
            mvhub = (Path(d) / "mvhub").resolve()
            # mvhub 안의 실제 바이트 지문 이름으로만 저장(상위 탈출/동명 덮어쓰기 금지).
            self.assertEqual(written.name, hashlib.sha256(b"data").hexdigest() + ".mp4")
            self.assertTrue(str(written).startswith(str(mvhub)))
            self.assertTrue(written.exists())


class UploadNameCollisionTests(unittest.TestCase):
    """병렬 배치에서 잡 간 업로드 파일명 충돌 방지 — 잡 uuid 접두로 유일화.

    프론트가 주는 이름은 image1.png 식이라, 잡 B 의 업로드(overwrite=true)가 잡 A 의
    input/mvhub/image1.png 를 덮어써 A 가 B 의 이미지로 실행되는 무오류 오답이 났다."""

    def _run_inject(self, job_id: str) -> list[str]:
        wf = {"1": {"class_type": "LoadImage", "inputs": {"image": "x.png"}}}
        uploaded: list[str] = []
        orig = comfy.comfy_client.upload_file

        def fake_upload(target, fname, path, subfolder="mvhub"):
            uploaded.append(fname)
            self.assertTrue(Path(path).is_file())
            return f"mvhub/{fname}"

        comfy.comfy_client.upload_file = fake_upload
        with TemporaryDirectory() as d:
            path = Path(d) / "image1.png"
            path.write_bytes(b"a")
            try:
                target = {"cloud": False, "base": "http://x", "prefix": "", "headers": {}}
                comfy._inject_media_files(
                    target,
                    wf,
                    [{"type": "image"}],
                    [comfy._MediaUpload("image1.png", path, 1)],
                    "",
                    job_id,
                )
            finally:
                comfy.comfy_client.upload_file = orig
        # 노드 입력에도 업로드된(접두 붙은) 이름이 그대로 주입된다.
        self.assertEqual(wf["1"]["inputs"]["image"], f"mvhub/{uploaded[0]}")
        return uploaded

    def test_two_jobs_upload_distinct_names(self):
        a = self._run_inject("aaaaaaaaaaaa1111")
        b = self._run_inject("bbbbbbbbbbbb2222")
        self.assertNotEqual(a[0], b[0])
        self.assertTrue(a[0].startswith("aaaaaaaaaaaa1111-0-"))
        self.assertTrue(a[0].endswith("image1.png"))

    def test_equal_prefix_jobs_without_targets_also_stay_distinct(self):
        self.assertNotEqual(self._run_inject("aaaaaaaaaaaa1111")[0], self._run_inject("aaaaaaaaaaaa2222")[0])

    def test_same_filename_twice_in_one_job_stays_distinct(self):
        # 한 잡 안에서 같은 원본 이름 2개(두 슬롯) — 순번 접두가 없으면 둘 다 같은 이름이 돼
        # overwrite=true 로 두 번째가 첫 번째를 덮는다(코덱스 P1).
        wf = {
            "1": {"class_type": "LoadImage", "inputs": {"image": "x.png"}},
            "2": {"class_type": "LoadImage", "inputs": {"image": "y.png"}},
        }
        uploaded: list[str] = []
        orig = comfy.comfy_client.upload_file

        def fake_upload(target, fname, path, subfolder="mvhub"):
            uploaded.append(fname)
            return f"mvhub/{fname}"

        comfy.comfy_client.upload_file = fake_upload
        with TemporaryDirectory() as d:
            first = Path(d) / "first.png"
            second = Path(d) / "second.png"
            first.write_bytes(b"a")
            second.write_bytes(b"b")
            try:
                target = {"cloud": False, "base": "http://x", "prefix": "", "headers": {}}
                comfy._inject_media_files(
                    target, wf,
                    [{"type": "image"}, {"type": "image"}],
                    [
                        comfy._MediaUpload("image1.png", first, 1),
                        comfy._MediaUpload("image1.png", second, 1),
                    ],
                    "", "cccccccccccc3333",
                )
            finally:
                comfy.comfy_client.upload_file = orig
        self.assertEqual(len(uploaded), 2)
        self.assertNotEqual(uploaded[0], uploaded[1])

    def test_without_job_id_keeps_original_name(self):
        # 하위 호환 — job_id 없이 호출되면 기존 이름 유지.
        uploaded = self._run_inject("")
        self.assertEqual(uploaded[0], "image1.png")


class InputBindingTests(unittest.TestCase):
    def test_auth_config_advertises_input_binding_feature(self):
        # 화면은 허브가 이 표식을 알릴 때만 버전 1 요청(목적 칸 target)을 보낸다(2A-1 합의 지적).
        from app.routers import auth
        with mock.patch.object(auth.repo, "count_accounts", return_value=1):
            self.assertIn("comfy_input_binding_v1", auth.auth_config()["features"])

    def test_auth_config_advertises_one_dynamic_input_contract(self):
        from app.routers import auth
        with mock.patch.object(auth.repo, "count_accounts", return_value=1):
            features = auth.auth_config()["features"]
        self.assertIn("comfy_dynamic_inputs_v1", features)
        self.assertNotIn("comfy_autogrow_image_v1", features)

    def test_load_audio_detection_upload_injection_and_evidence_keep_other_slots(self):
        wf = self.workflow()
        wf["6"] = {"class_type": "LoadAudio", "inputs": {"audio": "original.wav"}}
        wf["7"] = {"class_type": "LoadAudio", "inputs": {"audio": "untouched.wav"}}
        slots = comfy.comfy_workflow.detect_slots(wf, {"6|audio"})
        self.assertEqual([(slot["node_id"], slot["field"]) for slot in slots["audio_slots"]], [("6", "audio"), ("7", "audio")])
        self.assertNotIn("6|audio", [param["key"] for param in slots["params"]])
        self.assertNotIn("6|audio", [param["key"] for param in comfy.comfy_workflow.param_candidates(wf)])
        with TemporaryDirectory() as directory:
            source = Path(directory) / "voice.wav"
            source.write_bytes(b"audio bytes")
            with mock.patch.object(comfy.comfy_client, "upload_file", return_value="mvhub/voice.wav") as upload, \
                 mock.patch.object(comfy, "_archive_input", return_value=source) as archive, \
                 mock.patch.object(comfy, "_prune_node") as prune:
                result = comfy._inject_media_files({"cloud": False}, wf, [self.entry("6", "audio", "audio")],
                                                  [comfy._MediaUpload("voice.wav", source, 11)], "", "full-audio-job-id", 1)
            self.assertEqual(upload.call_args.args[1], "full-audio-job-id-0-voice.wav")
            self.assertEqual(archive.call_args.args[2], "audio")
            self.assertEqual(archive.call_args.args[3]["node_id"], "6")
            self.assertEqual(wf["6"]["inputs"]["audio"], "mvhub/voice.wav")
            self.assertEqual(wf["7"]["inputs"]["audio"], "untouched.wav")
            self.assertEqual(result["audios"], 1)
            self.assertEqual(result["audio_slots"], 2)
            self.assertEqual(wf["1"], self.workflow()["1"])
            prune.assert_not_called()

    def test_audio_cloud_and_wrong_kind_rejected_before_any_upload(self):
        wf = self.workflow()
        wf["6"] = {"class_type": "LoadAudio", "inputs": {"audio": "original.wav"}}
        for cloud, kind in ((True, "audio"), (False, "image")):
            with self.subTest(cloud=cloud, kind=kind), mock.patch.object(comfy.comfy_client, "upload_file") as upload, \
                 self.assertRaises(comfy.HTTPException) as error:
                comfy._validate_media_targets(wf, [self.entry("1"), self.entry("6", "audio", kind)], 2, {"cloud": cloud}, "")
            self.assertEqual(error.exception.status_code, 400)
            upload.assert_not_called()

    def test_audio_unverified_only_untouched_and_legacy_excludes_audio(self):
        for bound in (True, False):
            wf = self.workflow()
            wf["6"] = {"class_type": "LoadAudio", "inputs": {"audio": "injected.wav"}}
            wf["7"] = {"class_type": "LoadAudio", "inputs": {"audio": "original.wav"}}
            evidence = [{"slot": {"node_id": "6", "field": "audio"}, "type": "audio"}]
            settings = {"comfy_target": "local", "comfy_url": "http://127.0.0.1:8188", "comfy_input_dir": "", "comfy_api_key": ""}
            if bound:
                settings["_input_binding_version"] = 1
            identity = comfy._ComfyIdentity(("", None), "local", None, "1" * 32, "2" * 16, settings, False)
            with mock.patch.dict(comfy._RUN_JOBS, {"job": {"identity": identity, "input_evidence": evidence}}, clear=True), \
                 mock.patch.object(comfy, "get_connection"), mock.patch.object(comfy, "storage_id", return_value="synthetic-db"), \
                 mock.patch.object(comfy, "hub_id", return_value="synthetic-hub"), \
                 mock.patch.object(comfy, "_inject_media_files"), mock.patch.object(comfy, "_new_run_record", return_value={}), \
                 mock.patch.object(comfy.run_journal, "admit", side_effect=OSError("stop before submit")) as admit, \
                 self.assertRaises(comfy.HTTPException):
                comfy._run_comfy_job_impl("job", wf, {}, [], [], settings)
            audio = [slot for slot in admit.call_args.args[0]["comfy_unverified_input_slots"] if slot["type"] == "audio"]
            self.assertEqual(audio, [{"node_id": "7", "field": "audio", "type": "audio"}] if bound else [])

    def workflow(self):
        return {
            "1": {"class_type": "LoadImage", "inputs": {"image": "original-1.png"}},
            "2": {"class_type": "LoadImage", "inputs": {"image": "original-2.png"}},
            "3": {"class_type": "VHS_LoadVideo", "inputs": {"video": "original-3.mp4"}},
            "4": {"class_type": "LoadVideo", "inputs": {"file": "original-4.mp4"}},
            "5": {"class_type": "Sink", "inputs": {"image_1": ["1", 0], "image_2": ["2", 0],
                                                        "video_1": ["3", 0], "video_2": ["4", 0]}},
        }

    def entry(self, node="2", field="image", kind="image"):
        return {"type": kind, "target": {"node_id": node, "field": field}}

    def test_zero_partial_and_all_inputs_keep_other_nodes_and_links(self):
        selections = [[], [self.entry(), self.entry("4", "file", "video")],
                      [self.entry("2"), self.entry("1"), self.entry("4", "file", "video"), self.entry("3", "video", "video")]]
        for meta in selections:
            with self.subTest(count=len(meta)), TemporaryDirectory() as directory:
                wf = self.workflow()
                source = Path(directory) / "input.bin"
                source.write_bytes(b"actual input")
                uploads = [comfy._MediaUpload("same.bin", source, 12) for _ in meta]
                with mock.patch.object(comfy.comfy_client, "upload_file", side_effect=lambda target, name, path: "mvhub/" + name) as upload, \
                     mock.patch.object(comfy, "_archive_input", side_effect=lambda job, item, kind, slot, *rest: item.path) as archive, \
                     mock.patch.object(comfy, "_prune_node") as prune:
                    counts = comfy._inject_media_files({"cloud": False}, wf, meta, uploads, "", "a" * 32, 1)
                self.assertEqual(len(wf), 5)
                self.assertEqual(wf["5"], self.workflow()["5"])
                prune.assert_not_called()
                for index, entry in enumerate(meta):
                    target = entry["target"]
                    self.assertEqual(wf[target["node_id"]]["inputs"][target["field"]], f"mvhub/{'a' * 32}-{index}-same.bin")
                    self.assertEqual(archive.call_args_list[index].args[3]["node_id"], target["node_id"])
                    self.assertEqual(archive.call_args_list[index].args[3]["field"], target["field"])
                for node, field in (("1", "image"), ("2", "image"), ("3", "video"), ("4", "file")):
                    if not any(entry["target"] == {"node_id": node, "field": field} for entry in meta):
                        self.assertEqual(wf[node], self.workflow()[node])
                self.assertEqual(upload.call_count, len(meta))
                self.assertEqual(counts["images"], sum(entry["type"] == "image" for entry in meta))

    def test_invalid_batch_is_rejected_before_any_upload(self):
        invalid = [self.entry("missing"), self.entry("2", "missing"), self.entry("2", "image", "video"),
                   {"type": "image"}, {"type": "image", "target": []},
                   {"type": "image", "target": {"node_id": 2, "field": "image"}},
                   {**self.entry(), "source_index": True}]
        with TemporaryDirectory() as directory:
            path = Path(directory) / "input.png"
            path.write_bytes(b"x")
            for bad in invalid:
                with self.subTest(bad=bad), mock.patch.object(comfy.comfy_client, "upload_file") as upload:
                    with self.assertRaises(comfy.HTTPException) as error:
                        comfy._inject_media_files({"cloud": False}, self.workflow(), [self.entry("1"), bad],
                                                  [comfy._MediaUpload("a.png", path, 1)] * 2, "", "job", 1)
                    self.assertEqual(error.exception.status_code, 400)
                    upload.assert_not_called()
            for meta, uploads in (([self.entry(), self.entry()], [comfy._MediaUpload("a.png", path, 1)] * 2),
                                  ([self.entry()], [])):
                with mock.patch.object(comfy.comfy_client, "upload_file") as upload, self.assertRaises(comfy.HTTPException) as error:
                    comfy._inject_media_files({"cloud": False}, self.workflow(), meta, uploads, "", "job", 1)
                self.assertEqual(error.exception.status_code, 400)
                upload.assert_not_called()

    def test_path_video_and_malformed_image_are_rejected_before_first_upload(self):
        for cloud, image_inputs in ((True, {"image": "original.png"}), (False, [])):
            wf = self.workflow()
            wf["2"]["inputs"] = image_inputs
            wf["4"] = {"class_type": "VHS_LoadVideoPath", "inputs": {"video": "original.mp4"}}
            with mock.patch.object(comfy.comfy_client, "upload_file") as upload, self.assertRaises(comfy.HTTPException) as error:
                comfy._validate_media_targets(wf, [self.entry("1"), self.entry(), self.entry("4", "video", "video")], 3, {"cloud": cloud}, "")
            self.assertEqual(error.exception.status_code, 400)
            upload.assert_not_called()

    def test_full_job_id_prevents_equal_prefix_collision(self):
        names = []
        with TemporaryDirectory() as directory:
            source = Path(directory) / "a.png"
            source.write_bytes(b"a")
            with mock.patch.object(comfy.comfy_client, "upload_file", side_effect=lambda target, name, path: names.append(name) or name):
                for job in ("a" * 12 + "1" * 20, "a" * 12 + "2" * 20):
                    comfy._inject_media_files({"cloud": False}, self.workflow(), [self.entry()], [comfy._MediaUpload("a.png", source, 1)], "", job, 1)
        self.assertNotEqual(*names)
        self.assertTrue(names[0].startswith("a" * 12 + "1" * 20 + "-0-"))

    def test_run_validation_returns_400_before_staging_or_starting_thread(self):
        identity = comfy._ComfyIdentity(("", None), "local", None, "1" * 32, "2" * 16,
                                       {"comfy_target": "local", "comfy_url": "http://127.0.0.1:8188", "comfy_input_dir": "", "comfy_api_key": ""}, False)
        with mock.patch.object(comfy, "_stage_media_uploads") as stage, \
             mock.patch.object(comfy.threading.Thread, "start") as start, self.assertRaises(comfy.HTTPException) as error:
            comfy._start_run(json.dumps(self.workflow()), "{}", json.dumps([self.entry("missing")]), [mock.Mock()], identity, input_binding_version="1")
        self.assertEqual(error.exception.status_code, 400)
        stage.assert_not_called()
        start.assert_not_called()

        with mock.patch.object(comfy, "_stage_media_uploads") as stage, self.assertRaises(comfy.HTTPException) as error:
            comfy._start_run(json.dumps(self.workflow()), "{}", "{}", [], identity, input_binding_version="1")
        self.assertEqual(error.exception.status_code, 400)
        self.assertIn("media_meta", error.exception.detail)
        stage.assert_not_called()

    def test_record_marks_only_untouched_slots_unverified(self):
        wf = self.workflow()
        evidence = [{"slot": {"node_id": "2", "field": "image"}}]
        settings = {"comfy_target": "local", "comfy_url": "http://127.0.0.1:8188", "comfy_input_dir": "", "comfy_api_key": "", "_input_binding_version": 1}
        identity = comfy._ComfyIdentity(("", None), "local", None, "1" * 32, "2" * 16, settings, False)
        jobs = {"job": {"identity": identity, "input_evidence": evidence}}
        with mock.patch.dict(comfy._RUN_JOBS, jobs, clear=True), \
             mock.patch.object(comfy, "get_connection"), mock.patch.object(comfy, "storage_id", return_value="synthetic-db"), \
             mock.patch.object(comfy, "hub_id", return_value="synthetic-hub"), \
             mock.patch.object(comfy, "_inject_media_files"), mock.patch.object(comfy, "_new_run_record", return_value={}), \
             mock.patch.object(comfy.run_journal, "admit", side_effect=OSError("stop before submit")) as admit, \
             self.assertRaises(comfy.HTTPException):
            comfy._run_comfy_job_impl("job", wf, {}, [], [], settings)
        record = admit.call_args.args[0]
        self.assertEqual(record["input_evidence"], evidence)
        self.assertEqual(record["comfy_unverified_input_slots"], [
            {"node_id": "1", "field": "image", "type": "image"},
            {"node_id": "3", "field": "video", "type": "video"},
            {"node_id": "4", "field": "file", "type": "video"},
        ])

    def test_legacy_requests_keep_type_order_and_prune(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "a.png"
            source.write_bytes(b"a")
            wf = self.workflow()
            with mock.patch.object(comfy.comfy_client, "upload_file", return_value="uploaded.png"):
                comfy._inject_media_files({"cloud": False}, wf, [{"type": "image"}], [comfy._MediaUpload("a.png", source, 1)], "", "job")
            self.assertEqual(wf["1"]["inputs"]["image"], "uploaded.png")
            self.assertNotIn("2", wf)
            self.assertNotIn("image_2", wf["5"]["inputs"])
            self.assertEqual(wf["3"], self.workflow()["3"])


class MediaStagingTests(unittest.TestCase):
    def test_stage_uses_bounded_copy_and_cleanup(self):
        from starlette.datastructures import UploadFile

        stream = _TrackingStream(b"x" * (2 * 1024 * 1024 + 17))
        upload = UploadFile(stream, filename="large.png")
        staged = comfy._stage_media_uploads([upload])
        try:
            self.assertEqual(len(staged), 1)
            self.assertEqual(staged[0].size, 2 * 1024 * 1024 + 17)
            self.assertEqual(staged[0].path.stat().st_size, staged[0].size)
            self.assertLessEqual(stream.max_requested, 1024 * 1024)
        finally:
            paths = [item.path for item in staged]
            comfy._cleanup_media_uploads(staged)
        self.assertTrue(all(not path.exists() for path in paths))

    def test_run_impl_cleans_staging_when_injection_fails(self):
        with TemporaryDirectory() as d:
            path = Path(d) / "staged.part"
            path.write_bytes(b"x")
            upload = comfy._MediaUpload("x.png", path, 1)
            settings = {
                "comfy_target": "local",
                "comfy_url": "http://127.0.0.1:8188",
                "comfy_api_key": "",
                "comfy_input_dir": "",
            }
            with mock.patch.object(
                comfy, "_inject_media_files", side_effect=ValueError("bad workflow")
            ):
                with self.assertRaises(comfy.HTTPException) as cm:
                    comfy._run_comfy_job_impl("job", {"1": {}}, {}, [], [upload], settings)
            self.assertEqual(cm.exception.status_code, 400)
            self.assertFalse(path.exists())

    def test_run_cleans_staging_when_thread_start_fails(self):
        with TemporaryDirectory() as d:
            path = Path(d) / "staged.part"
            path.write_bytes(b"x")
            staged = [comfy._MediaUpload("x.png", path, 1)]
            identity = comfy._ComfyIdentity(("", None), "local", None, "1" * 32, "2" * 16, {}, False)
            with mock.patch.object(comfy, "_stage_media_uploads", return_value=staged), \
                 mock.patch.object(comfy, "_comfy_request_scope", return_value=nullcontext(identity)), \
                 mock.patch.object(comfy.run_journal, "read", return_value=[]), \
                 mock.patch.object(comfy, "_raw_settings", return_value={}), \
                 mock.patch.object(comfy, "_create_run_job", return_value="job"), \
                 mock.patch.object(comfy, "_fail_run_job"), \
                 mock.patch.object(comfy.threading.Thread, "start", side_effect=OSError("no thread")):
                with self.assertRaises(comfy.HTTPException) as cm:
                    comfy.run(
                        request=Request({"type": "http", "headers": [(b"x-mvhub-comfy-protocol", b"2")], "client": ("127.0.0.1", 1)}),
                        content='{"1":{"class_type":"LoadImage","inputs":{}}}',
                        param_values="{}",
                        media_meta='[{"type":"image"}]',
                        media=[mock.Mock()],
                    )
            self.assertEqual(cm.exception.status_code, 500)
            self.assertFalse(path.exists())


class RunGateTests(unittest.TestCase):
    def tearDown(self):
        # 게이트 카운터를 다른 테스트에 안 넘기도록 0 으로 되돌린다.
        with comfy._RUN_GATE:
            comfy._RUN_SLOTS_ACTIVE = 0
            comfy._RUN_GATE.notify_all()

    def test_gate_limits_active_slots(self):
        comfy._acquire_run_slot(2)
        comfy._acquire_run_slot(2)
        self.assertEqual(comfy._RUN_SLOTS_ACTIVE, 2)
        entered = threading.Event()

        def third():
            comfy._acquire_run_slot(2)
            entered.set()

        threading.Thread(target=third, daemon=True).start()
        self.assertFalse(entered.wait(0.2))   # 슬롯 없어 0.2s 안에 못 들어옴(블록)
        comfy._release_run_slot()             # 하나 반납 → 대기하던 3번째 진입
        self.assertTrue(entered.wait(1.0))
        self.assertEqual(comfy._RUN_SLOTS_ACTIVE, 2)

    def test_release_wakes_mixed_capacity_waiters(self):
        # active=3 에 cap 2/3 대기자가 함께 있으면, 한 슬롯 반납(active=2) 뒤에는 cap=3만
        # 들어갈 수 있다. notify()가 먼저 온 cap=2만 깨우면 cap=3은 30초 wait timeout까지
        # 잠든다. notify_all()은 둘을 깨워 cap=3이 즉시 진행하게 한다.
        low_entered = threading.Event()
        high_entered = threading.Event()

        def low_cap_waiter():
            comfy._acquire_run_slot(2)
            low_entered.set()

        def high_cap_waiter():
            comfy._acquire_run_slot(3)
            high_entered.set()

        def wait_for_waiters(count: int) -> None:
            until = time.monotonic() + 1.0
            while time.monotonic() < until:
                with comfy._RUN_GATE:
                    if len(comfy._RUN_GATE._waiters) >= count:  # Condition 내부 대기열(테스트 동기화용)
                        return
                time.sleep(0.01)
            self.fail(f"게이트 대기자 {count}명이 준비되지 않았습니다")

        with comfy._RUN_GATE:
            comfy._RUN_SLOTS_ACTIVE = 3
        threading.Thread(target=low_cap_waiter, daemon=True).start()
        wait_for_waiters(1)  # 낮은 cap을 먼저 대기열에 넣어 기존 notify() 결함도 재현 가능하게 한다.
        threading.Thread(target=high_cap_waiter, daemon=True).start()
        wait_for_waiters(2)

        comfy._release_run_slot()  # active=2 → cap=3 대기자가 즉시 들어가야 한다.
        self.assertTrue(high_entered.wait(0.5))
        self.assertFalse(low_entered.is_set())
        # 남은 가상 슬롯 두 개를 반납하면 cap=2 대기자도 끝까지 진행한다.
        comfy._release_run_slot()
        comfy._release_run_slot()
        self.assertTrue(low_entered.wait(0.5))


class WaitResilienceTests(unittest.TestCase):
    def test_local_poll_transient_errors_below_limit_survive(self):
        # N-1회의 일시 연결 오류 뒤 실제 완료 history를 받으면, 전체 30분 잡을 502로 끝내지 않는다.
        errors = [comfy.comfy_client.ComfyError("temporary") for _ in range(2)]
        history = {"status": {"completed": True}, "outputs": {}}
        target = {"cloud": False, "base": "http://x", "prefix": "", "headers": {}}
        with mock.patch.object(comfy, "_POLL_ERROR_RETRY_LIMIT", 3), \
             mock.patch.object(comfy.comfy_client, "get_history", side_effect=[*errors, history]) as get_history, \
             mock.patch.object(comfy.time, "sleep", lambda _s: None):
            self.assertEqual(comfy._wait(target, "pid"), history)
        self.assertEqual(get_history.call_count, 3)

    def test_cloud_poll_transient_errors_below_limit_survive(self):
        errors = [comfy.comfy_client.ComfyError("temporary") for _ in range(2)]
        target = {"cloud": True, "base": "https://cloud.comfy.org", "prefix": "/api", "headers": {}}
        with mock.patch.object(comfy, "_POLL_ERROR_RETRY_LIMIT", 3), \
             mock.patch.object(comfy.comfy_client, "cloud_job_status",
                               side_effect=[*errors, "completed"]), \
             mock.patch.object(comfy.comfy_client, "cloud_job_detail", return_value={"outputs": {}}), \
             mock.patch.object(comfy.time, "sleep", lambda _s: None):
            self.assertEqual(comfy._wait(target, "pid"), {"outputs": {}})


class InflightRunPersistenceTests(unittest.TestCase):
    def test_submitted_run_is_persisted_then_removed_on_finish(self):
        values: dict[str, str] = {}

        def get_setting(key, default=None):
            return values.get(key, default)

        def set_setting(key, value):
            values[key] = value

        identity = comfy._ComfyIdentity(("local", None), "local", None, "device", "scope", {}, False)
        record = {"job_id": "job-1", "owner": "local", "phase": "submitting", "created_at": 1,
                  "collect_job_id": "job-1", "collect_seq": 0, "outputs": []}
        with mock.patch.object(comfy.repo, "get_setting", get_setting), \
             mock.patch.object(comfy.repo, "set_setting", set_setting), \
             mock.patch.object(comfy.run_journal, "_JOURNAL_BOOTSTRAPPED", set()), \
             mock.patch.object(comfy, "_RUN_JOBS", {"job-1": {"identity": identity, "journal_record": record}}):
            comfy.run_journal.admit(record, False)
            comfy._track_inflight_run("job-1", "prompt-1", "cloud")
            rows = json.loads(values[comfy.run_journal.KEY])["runs"]
            self.assertEqual(rows[0]["job_id"], "job-1")
            self.assertEqual(rows[0]["prompt_id"], "prompt-1")
            self.assertIn("created_at", rows[0])
            comfy._patch_run_record("job-1", terminal_kind="success", phase="collected")
            comfy._forget_inflight_run("job-1")
            self.assertEqual(len(json.loads(values[comfy.run_journal.KEY])["runs"]), 1)  # ACK 전 보존.
            comfy._patch_run_record("job-1", terminal_kind="failure", phase="failed")
            comfy._forget_inflight_run("job-1")
        self.assertEqual(json.loads(values[comfy.run_journal.KEY])["runs"], [])
        self.assertNotIn(comfy.run_journal.LEGACY_KEY, values)

    def test_restart_logs_cloud_job_cancels_and_clears_store(self):
        values = {
            comfy.run_journal.LEGACY_KEY: (
                '[{"job_id":"job-1","prompt_id":"cloud-prompt","target":"cloud","created_at":1},'
                '{"job_id":"job-2","prompt_id":"local-prompt","target":"local","created_at":2}]'
            )
        }

        def get_setting(key, default=None):
            return values.get(key, default)

        def set_setting(key, value):
            values[key] = value

        with mock.patch.object(comfy.repo, "get_setting", get_setting), \
             mock.patch.object(comfy.repo, "set_setting", set_setting), \
             mock.patch.object(comfy.run_journal, "_JOURNAL_BOOTSTRAPPED", set()), \
             mock.patch.object(comfy, "AUTH_ENABLED", False), \
             mock.patch.object(comfy, "EXTERNAL_RECOVERY_ENABLED", True), \
             mock.patch.object(comfy, "_raw_settings", return_value={"comfy_api_key": "key"}), \
             mock.patch.object(comfy.comfy_client, "cloud_cancel_pending") as cancel:
            comfy.recover_interrupted_run_jobs()
        cancel.assert_not_called()  # legacy에는 기기/대상 신원 증거가 없어 자동 취소하지 않는다.
        rows = json.loads(values[comfy.run_journal.KEY])["runs"]
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(row["evidence_incomplete"] and row["phase"] == "orphaned" for row in rows))
        self.assertEqual(len(json.loads(values[comfy.run_journal.LEGACY_KEY])), 2)

    def test_restart_skips_cloud_cancel_when_external_recovery_disabled(self):
        """복원 드릴(격리 서버) 계약 — 사본 DB의 키로 라이브 Cloud 잡을 취소하면 안 된다.

        CONTENT_HUB_EXTERNAL_RECOVERY=0이면 취소 없이 v1으로 로컬 복원하고 원본은 보존한다.
        """
        values = {
            comfy.run_journal.LEGACY_KEY: (
                '[{"job_id":"job-1","prompt_id":"cloud-prompt","target":"cloud","created_at":1}]'
            )
        }

        def get_setting(key, default=None):
            return values.get(key, default)

        def set_setting(key, value):
            values[key] = value

        with mock.patch.object(comfy.repo, "get_setting", get_setting), \
             mock.patch.object(comfy.repo, "set_setting", set_setting), \
             mock.patch.object(comfy.run_journal, "_JOURNAL_BOOTSTRAPPED", set()), \
             mock.patch.object(comfy, "AUTH_ENABLED", False), \
             mock.patch.object(comfy, "EXTERNAL_RECOVERY_ENABLED", False), \
             mock.patch.object(comfy, "_raw_settings") as raw_settings, \
             mock.patch.object(comfy.comfy_client, "cloud_cancel_pending") as cancel:
            comfy.recover_interrupted_run_jobs()
        cancel.assert_not_called()
        raw_settings.assert_not_called()  # 설정(키) 접근 자체가 없어야 한다
        self.assertEqual(len(json.loads(values[comfy.run_journal.LEGACY_KEY])), 1)
        self.assertEqual(len(json.loads(values[comfy.run_journal.KEY])["runs"]), 1)


class ComboChoiceTests(unittest.TestCase):
    """ComfyUI /object_info 의 COMBO 위젯 후보를 dropdown 선택지로 자동 채우는 로직."""

    def test_extract_picks_only_list_widgets(self):
        oi = {"GeminiImage": {"input": {"required": {
            "resolution": [["1K", "2K", "4K"], {"default": "1K"}],   # COMBO → 후보
            "model": [["gemini-3-pro-image-preview", "gemini-2"], {}],  # COMBO → 후보
            "seed": ["INT", {"default": 0}],                          # 스칼라 → 후보 없음
            "text": ["STRING", {"multiline": True}],                  # 스칼라 → 후보 없음
        }}}}
        self.assertEqual(
            comfy_workflow.extract_combo_choices(oi, "GeminiImage"),
            {"resolution": ["1K", "2K", "4K"],
             "model": ["gemini-3-pro-image-preview", "gemini-2"]},
        )

    def test_extract_new_combo_format(self):
        # 신형 표기: 첫 원소 "COMBO", 후보는 opts.options (현재 ComfyUI 다수 API 노드).
        oi = {"GeminiImage2Node": {"input": {"required": {
            "resolution": ["COMBO", {"default": "1K", "options": ["1K", "2K", "4K"]}],
            "model": ["COMBO", {"options": ["gemini-3-pro-image-preview", "nano-banana-2"]}],
            "seed": ["INT", {"default": 0}],           # options 없음 → 후보 없음
            "prompt": ["STRING", {"multiline": True}],  # options 없음 → 후보 없음
        }}}}
        self.assertEqual(
            comfy_workflow.extract_combo_choices(oi, "GeminiImage2Node"),
            {"resolution": ["1K", "2K", "4K"],
             "model": ["gemini-3-pro-image-preview", "nano-banana-2"]},
        )

    def test_extract_malformed_is_safe(self):
        self.assertEqual(comfy_workflow.extract_combo_choices({}, "X"), {})
        self.assertEqual(comfy_workflow.extract_combo_choices({"X": "bad"}, "X"), {})

    def _patch(self, get_object_info):
        """make_target/_raw_settings/get_object_info 를 임시 교체(DB·네트워크 없이 테스트)."""
        self._orig = (comfy._raw_settings, comfy.comfy_client.make_target,
                      comfy.comfy_client.get_object_info)
        comfy._raw_settings = lambda **_kw: {}  # fetch_team=False 로 불린다(파싱은 팀 키 캐시 값만)
        comfy.comfy_client.make_target = lambda s: {
            "cloud": False, "base": "http://x", "prefix": "", "headers": {}}
        comfy.comfy_client.get_object_info = get_object_info
        self.addCleanup(self._restore)

    def _restore(self):
        (comfy._raw_settings, comfy.comfy_client.make_target,
         comfy.comfy_client.get_object_info) = self._orig

    def test_enrich_fills_choices_and_skips_missing(self):
        # get_object_info 는 전체 object_info 를 1회 반환(cloud 는 개별 조회 불가) → 클래스별 추출.
        full = {"GeminiImage2Node": {"input": {"required": {
            "resolution": ["COMBO", {"options": ["1K", "2K", "4K"]}],
            "model": ["COMBO", {"options": ["gemini-3-pro-image-preview"]}],
        }}}}
        self._patch(lambda target, **kw: full)
        candidates = [
            {"class_type": "GeminiImage2Node", "field": "resolution", "type": "text", "choices": None},
            {"class_type": "GeminiImage2Node", "field": "model", "type": "text", "choices": None},
            {"class_type": "KSampler", "field": "seed", "type": "number", "choices": None},
        ]
        comfy._enrich_choices(candidates)
        by = {c["field"]: c["choices"] for c in candidates}
        self.assertEqual(by["resolution"], ["1K", "2K", "4K"])
        self.assertEqual(by["model"], ["gemini-3-pro-image-preview"])
        self.assertIsNone(by["seed"])   # object_info 에 없는 노드 → 그대로(텍스트/숫자)

    def test_enrich_survives_server_down(self):
        def boom(target, **kw):
            raise comfy.comfy_client.ComfyError("server down")

        self._patch(boom)
        candidates = [{"class_type": "X", "field": "f", "type": "text", "choices": None}]
        comfy._enrich_choices(candidates)   # 예외 없이 통과
        self.assertIsNone(candidates[0]["choices"])

    def test_enrich_keeps_existing_curated_choices(self):
        # 이미 CURATED choices 가 있으면 object_info 조회 자체를 하지 않는다(need 비어 있음).
        def must_not_call(target, **kw):
            raise AssertionError("이미 choices 있으면 조회하면 안 됨")

        self._patch(must_not_call)
        candidates = [{"class_type": "ImpactSwitch", "field": "select",
                       "type": "number", "choices": [1, 2]}]
        comfy._enrich_choices(candidates)
        self.assertEqual(candidates[0]["choices"], [1, 2])


class MediaKindTests(unittest.TestCase):
    """출력 파일 확장자 → 미디어 종류 판정. 비미디어(.txt 등)는 None(image 로 잘못 저장 방지)."""

    def test_only_image_video_extensions(self):
        self.assertEqual(comfy._media_kind("a.png"), "image")
        self.assertEqual(comfy._media_kind("A.JPG"), "image")
        self.assertEqual(comfy._media_kind("clip.MP4"), "video")
        self.assertIsNone(comfy._media_kind("note.txt"))   # SaveText 출력 → 미디어 아님
        self.assertIsNone(comfy._media_kind("noext"))
        self.assertIsNone(comfy._media_kind(""))


class ObjectInfoCacheTests(unittest.TestCase):
    """object_info 캐시가 api_key 까지 키로 삼아 키/워크스페이스 변경을 구분하는지."""

    def test_cache_keyed_by_api_key(self):
        calls = []
        orig = comfy.comfy_client._get_json
        comfy.comfy_client._get_json = lambda target, route, **kw: (calls.append(route), {"X": {"input": {}}})[1]
        try:
            comfy.comfy_client._OBJECT_INFO_CACHE.clear()
            t1 = {"base": "https://cloud.comfy.org", "prefix": "/api", "headers": {"X-API-Key": "k1"}, "cloud": True}
            t2 = {"base": "https://cloud.comfy.org", "prefix": "/api", "headers": {"X-API-Key": "k2"}, "cloud": True}
            comfy.comfy_client.get_object_info(t1)
            comfy.comfy_client.get_object_info(t1)  # 같은 키 → 캐시 히트(재조회 없음)
            comfy.comfy_client.get_object_info(t2)  # 다른 api_key → 새 조회
            self.assertEqual(len(calls), 2)
        finally:
            comfy.comfy_client._get_json = orig


class SubscriptionTierTests(unittest.TestCase):
    """Comfy Cloud 구독 등급 추출(크레딧 표시용) — /workspaces 응답 파싱."""

    def test_extracts_tier_from_workspaces(self):
        orig = comfy.comfy_client._get_json
        comfy.comfy_client._get_json = lambda target, route, **kw: {
            "workspaces": [{"id": "w-1", "subscription_tier": "PRO"}]}
        try:
            comfy.comfy_client._SUBSCRIPTION_CACHE.clear()
            t = {"base": "https://cloud.comfy.org", "prefix": "/api", "headers": {}, "cloud": True}
            self.assertEqual(comfy.comfy_client.get_subscription_tier(t, use_cache=False), "PRO")
        finally:
            comfy.comfy_client._get_json = orig

    def test_missing_tier_returns_none(self):
        orig = comfy.comfy_client._get_json
        comfy.comfy_client._get_json = lambda target, route, **kw: {"workspaces": [{"id": "w-1"}]}
        try:
            comfy.comfy_client._SUBSCRIPTION_CACHE.clear()
            t = {"base": "http://x", "prefix": "", "headers": {}, "cloud": True}
            self.assertIsNone(comfy.comfy_client.get_subscription_tier(t, use_cache=False))
        finally:
            comfy.comfy_client._get_json = orig

    def test_fetch_error_returns_none(self):
        orig = comfy.comfy_client._get_json

        def boom(target, route, **kw):
            raise comfy.comfy_client.ComfyError("down")

        comfy.comfy_client._get_json = boom
        try:
            comfy.comfy_client._SUBSCRIPTION_CACHE.clear()
            t = {"base": "http://x", "prefix": "", "headers": {}, "cloud": True}
            self.assertIsNone(comfy.comfy_client.get_subscription_tier(t, use_cache=False))
        finally:
            comfy.comfy_client._get_json = orig


class InjectParamsFloatTests(unittest.TestCase):
    """API 내보내기가 denoise: 1 처럼 정수로 적은 FLOAT 칸에도 안에서 고친 소수가 실행에 들어간다."""

    INFO = {"KSampler": {"input": {"required": {"denoise": ["FLOAT", {}], "steps": ["INT", {}]}}}}

    def _wf(self):
        return {"3": {"class_type": "KSampler", "inputs": {"denoise": 1, "steps": 20, "model": ["4", 0]}}}

    def test_float_field_with_integer_file_value_takes_fraction(self):
        wf = self._wf()
        comfy._inject_params(wf, {"3|denoise": 0.6, "3|steps": 25.5}, lambda: self.INFO)
        self.assertEqual(wf["3"]["inputs"]["denoise"], 0.6)
        self.assertEqual(wf["3"]["inputs"]["steps"], 20)  # 진짜 INT 칸은 예전처럼 원값 유지

    def test_unknown_type_or_lookup_failure_keeps_old_rule(self):
        def down():
            raise comfy.comfy_client.ComfyError("down")
        for lookup in (down, lambda: {}, None):
            wf = self._wf()
            comfy._inject_params(wf, {"3|denoise": 0.6}, lookup)
            self.assertEqual(wf["3"]["inputs"]["denoise"], 1)

    def test_lookup_only_when_an_integer_field_gets_a_fraction(self):
        calls = []
        wf = self._wf()
        comfy._inject_params(wf, {"3|denoise": 2, "3|steps": "30"}, lambda: calls.append(1) or self.INFO)
        self.assertEqual((wf["3"]["inputs"]["denoise"], wf["3"]["inputs"]["steps"], calls), (2, 30, []))

    def test_huge_integer_does_not_crash_and_keeps_file_value(self):
        calls = []
        wf = self._wf()
        comfy._inject_params(wf, {"3|steps": 10 ** 400, "3|denoise": 10 ** 400}, lambda: calls.append(1) or self.INFO)
        self.assertEqual((wf["3"]["inputs"]["steps"], wf["3"]["inputs"]["denoise"], calls), (20, 1, []))


if __name__ == "__main__":
    unittest.main()
