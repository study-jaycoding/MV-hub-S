"""단일 파일 에이전트와 서버 사이의 배포·HTTP 계약 회귀 테스트."""

from __future__ import annotations

import ast
import hashlib
import http.client
import importlib.util
import io
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlsplit

import pytest

from app.models import PendingRequestOut
from app.services import cli_bridge
from app.services.test_snapshot import (
    SNAPSHOT_STAGING_ENV,
    SNAPSHOT_TOKEN_HEADER,
    create_test_snapshot_archive,
)


from test_shared_transport import transport_server


AGENT_PATH = Path(__file__).resolve().parents[2] / "agent_push.py"
REFRESH_TOOL_PATH = Path(__file__).resolve().parents[2] / "tools" / "refresh_pm_test_data.py"
ROOT_DIR = AGENT_PATH.parent


@pytest.mark.parametrize('server', ['http://192.0.2.1:54321', 'http://localhost.attacker.invalid',
                                  'http://127.0.0.1@attacker.invalid', 'ftp://localhost',
                                  'http://localhost:bad'])
def test_agent_refuses_remote_server_before_login(server, monkeypatch):
    agent = _load_agent()
    monkeypatch.setattr(agent, '_open_agent_log', lambda: None)
    monkeypatch.setattr(sys, 'argv', ['agent_push.py', '--server', server, '--pair-secret', 'synthetic'])
    monkeypatch.setattr(agent, '_cli', lambda: pytest.fail('must refuse before CLI or credentials'))
    with pytest.raises(SystemExit) as caught:
        agent.main()
    assert caught.value.code == 2


@pytest.mark.parametrize('server', ['http://127.0.0.1:54321', 'http://[::1]:54321', 'http://localhost:54321'])
def test_agent_allows_loopback_server(server):
    _load_agent()._require_loopback_server(server)


def test_agent_loopback_redirect_does_not_leak_credentials():
    agent = _load_agent()
    with transport_server() as (target, leaked):
        with transport_server(status=302, location=target + '/target') as (base, seen):
            status, _ = agent._http('POST', base + '/login', token='synthetic', body={'pair_secret': 'synthetic'})
            assert status == 302
            assert len(seen) == 1 and not leaked
    with transport_server(body=b'{"ok":true}') as (base, seen):
        assert agent._http('GET', base + '/health', token='synthetic') == (200, {'ok': True})


def test_agent_public_reference_keeps_redirect_but_authenticated_reference_refuses():
    agent = _load_agent()
    with transport_server(body=b'public-image') as (target, seen):
        with transport_server(status=302, location=target + '/image') as (base, _):
            assert agent._download_ref(base, 'synthetic', base + '/ref', '.png') is None
            assert not seen
            path = agent._download_ref(base, 'synthetic', base + '/ref', '.png', auth=False)
            try:
                assert Path(path).read_bytes() == b'public-image'
                assert 'Authorization' not in seen[0][1]
            finally:
                if path:
                    Path(path).unlink()


def _load_agent():
    spec = importlib.util.spec_from_file_location("mvhub_agent_contract_target", AGENT_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # _submit_one 을 직접 부르는 시험이 자격 파일 없음(매번 CLI 확인)에 걸리지 않게 그대로인 파일을 흉내 낸다.
    module._credentials_stamp = lambda: ("synthetic", 1, 1)
    module._ACCT_CYCLE["credentials"] = module._credentials_stamp()
    return module


@pytest.mark.parametrize("auth", [False, True])
@pytest.mark.parametrize("failure", ["short", "io", "incomplete", "exact", "compressed", "chunked", "missing", "invalid"])
def test_download_ref_short_body_and_partial_error_cleanup(tmp_path, monkeypatch, auth, failure):
    agent = _load_agent()
    monkeypatch.setattr(agent.tempfile, "tempdir", str(tmp_path))
    response = io.BytesIO(b"abc")
    response.headers = {"Content-Length": "4"}
    if failure == "missing":
        response.headers.clear()
    elif failure == "compressed":
        response.headers["Content-Encoding"] = "gzip"
    elif failure == "chunked":
        response.headers["Transfer-Encoding"] = "chunked"
    elif failure in ("exact", "invalid"):
        response.headers["Content-Length"] = "3" if failure == "exact" else "bad"
    elif failure in ("io", "incomplete"):
        error = OSError() if failure == "io" else http.client.IncompleteRead(b"b", 2)
        response.read = MagicMock(side_effect=[b"a", error])
    target, method = (agent._LOCAL_OPENER, "open") if auth else (agent.urllib.request, "urlopen")
    with patch.object(target, method, return_value=response):
        path = agent._download_ref("http://hub", "test", "http://hub/item", ".png", auth=auth)
    assert response.closed
    if failure in ("short", "io", "incomplete"):
        assert path is None
        assert not list(tmp_path.iterdir())
    else:
        assert Path(path).read_bytes() == b"abc"


def test_agent_parameter_names_refresh_after_ttl_and_preserve_on_empty_schema():
    agent = _load_agent()
    with patch.object(agent.time, "monotonic", return_value=10000), patch.object(
        agent, "_cli_json", side_effect=[{"params": [{"name": "old"}]}, {"params": []}, {"params": [{"name": "new"}]}]
    ) as lookup:
        assert agent._allowed_params("hf", "model") == {"old"}
        agent._MODEL_PARAMS_SAVED_AT["model"] = 1
        assert agent._allowed_params("hf", "model") == {"old"}
        assert agent._MODEL_PARAMS_SAVED_AT["model"] == 1
        agent._MODEL_PARAMS_FAIL_AT.clear()
        assert agent._allowed_params("hf", "model") == {"new"}
        assert lookup.call_count == 3


def _load_refresh_tool():
    spec = importlib.util.spec_from_file_location(
        "mvhub_refresh_tool_contract_target", REFRESH_TOOL_PATH
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    tool_dir = str(REFRESH_TOOL_PATH.parent)
    added = tool_dir not in sys.path
    if added:
        sys.path.insert(0, tool_dir)
    try:
        spec.loader.exec_module(module)
    finally:
        if added:
            sys.path.remove(tool_dir)
    return module


def test_agent_remains_single_file_standard_library_only():
    tree = ast.parse(AGENT_PATH.read_text(encoding="utf-8"), filename=str(AGENT_PATH))
    imported_roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported_roots.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported_roots.add(node.module.split(".")[0])

    non_stdlib = sorted(
        name for name in imported_roots if name != "__future__" and name not in sys.stdlib_module_names
    )
    assert non_stdlib == []


def test_agent_and_server_share_provider_status_classification_contract():
    """에이전트와 서버 상태표가 달라져 완료를 한쪽만 놓치는 회귀를 막는다."""
    agent = _load_agent()
    assert agent._SUCCESS_RAW == cli_bridge._PROVIDER_SUCCESS
    assert agent._FAILURE_RAW == cli_bridge._PROVIDER_FAILURE
    assert agent._PROCESSING_RAW == cli_bridge._PROVIDER_PROCESSING
    assert agent._ACTION_REQUIRED_RAW == cli_bridge._PROVIDER_ACTION_REQUIRED


def test_agent_error_logs_hide_prompt_text_and_signed_url_queries():
    """실패 로그·실패 사유의 비밀값 계약 — 프롬프트는 길이만, 서명 URL 은 경로만 남는다."""
    agent = _load_agent()
    shown = agent._args_for_log(
        ["generate", "create", "seedance-2.5", "--prompt", "긴 프롬프트 원문", "--duration", "8"]
    )
    assert "긴 프롬프트 원문" not in shown
    assert "<프롬프트 9자>" in shown
    assert "--duration 8" in shown  # 다른 인자는 진단용으로 그대로

    signed = "https://cdn.example.com/a.png?Policy=AAA&Signature=BBB&Key-Pair-Id=CCC"
    assert agent._safe_ref_label(signed) == "https://cdn.example.com/a.png"
    # URL 아닌 레퍼런스 값(asset:/상대경로)은 진단성을 위해 그대로
    assert agent._safe_ref_label("asset:proj|cut01.png") == "asset:proj|cut01.png"
    assert agent._safe_ref_label("/api/media/1.png") == "/api/media/1.png"


def _make_sink(agent, tmp_path, threshold):
    return agent._AgentLogSink(str(tmp_path / "agent.log"), threshold=threshold)


def test_log_sink_rotates_midrun_at_line_boundary(tmp_path):
    """실행 중 1MB(테스트: 소형 threshold) 초과 시 .1 교대 — 줄 끝 write 에서만."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=10)
    sink.write("abcdefghijkl")  # 12B > 10B 지만 줄 미완 — 교대 금지
    assert not (tmp_path / "agent.log.1").exists()
    sink.write("end\n")  # 줄 완성 → 교대
    sink.close()
    archived = (tmp_path / "agent.log.1").read_text(encoding="utf-8")
    assert archived == "abcdefghijklend\n"  # 줄이 반토막 나지 않고 통째로 보관
    active = (tmp_path / "agent.log").read_text(encoding="utf-8")
    assert "로그 교대" in active  # 새 파일은 교대 마커로 시작


def test_log_sink_counts_utf8_bytes_not_chars(tmp_path):
    """한글 3바이트 계상 — 문자 수가 아니라 UTF-8 바이트로 임계값을 판정한다."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=100)
    line = "가" * 40 + "\n"  # 41자, 121바이트
    sink.write(line)
    sink.close()
    archived = (tmp_path / "agent.log.1").read_bytes()
    assert archived.decode("utf-8") == line  # strict 디코드 — UTF-8 절단 없음


def test_log_sink_survives_rotation_failure_and_retries(tmp_path, monkeypatch):
    """교대 실패(리더 점유 등) → 같은 파일에 계속 쓰고, 쿨다운 후 재시도에 성공."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=10)

    def deny_replace(*_a, **_k):
        raise PermissionError("file is busy")

    monkeypatch.setattr(agent.os, "replace", deny_replace)
    sink.write("0123456789ab\n")  # 교대 시도 → 실패 → 무예외
    sink.write("more lines\n")  # 로깅은 계속된다
    assert not (tmp_path / "agent.log.1").exists()
    monkeypatch.undo()
    sink._retry_at = 0.0  # 쿨다운 해제(테스트 가속)
    sink.write("retry ok\n")  # 재시도 → 교대 성공
    sink.close()
    assert (tmp_path / "agent.log.1").exists()
    archived = (tmp_path / "agent.log.1").read_text(encoding="utf-8")
    assert "more lines" in archived and "retry ok" in archived


def test_log_sink_recovers_when_new_active_open_fails_after_rename(tmp_path):
    """rename 성공 + 새 active 열기 실패 → 후속 write 의 lazy reopen 으로 복구.
    (threshold=100: 밀린 교대 마커 44B 가 복구 write 에서 재교대를 유발하지 않게 —
    실제 1MB threshold 에선 마커 크기가 무시된다)"""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=100)
    orig_open = sink._open_handle
    state = {"fail_next": True}

    def flaky_open():
        if state["fail_next"]:
            state["fail_next"] = False
            sink._fh = None
            sink._retry_at = agent.time.monotonic() + sink._RETRY_COOLDOWN
            return False
        return orig_open()

    sink._open_handle = flaky_open
    sink.write("x" * 100 + "\n")  # 교대: rename 성공, 새 파일 열기 실패
    assert sink._fh is None
    sink._retry_at = 0.0
    sink.write("recovered\n")  # lazy reopen → 기록 재개
    sink.close()
    assert "recovered" in (tmp_path / "agent.log").read_text(encoding="utf-8")
    assert (tmp_path / "agent.log.1").exists()


def test_log_sink_concurrent_writers_lose_nothing_across_one_rotation(tmp_path):
    """2스레드 동시 쓰기 — 총량을 threshold~2×threshold 로 묶어 교대 정확히 1회,
    active+.1 전체에서 레코드 유실·절단이 없어야 한다."""
    import threading

    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=5_000)
    per_thread = 300  # 15B × 600 = 9,000B (5,000 < 총량 < 10,000)

    def writer(tid):
        for i in range(per_thread):
            sink.write(f"T{tid}-{i:06d}-xxxx\n")

    threads = [threading.Thread(target=writer, args=(t,)) for t in (0, 1)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    sink.close()
    combined = (tmp_path / "agent.log.1").read_text(encoding="utf-8") + (
        tmp_path / "agent.log"
    ).read_text(encoding="utf-8")
    records = [ln for ln in combined.splitlines() if ln.startswith("T")]
    assert len(records) == per_thread * 2
    expected = {f"T{t}-{i:06d}-xxxx" for t in (0, 1) for i in range(per_thread)}
    assert set(records) == expected  # 유실·중복·줄 절단 없음


def test_log_sink_pending_marker_survives_open_failure(tmp_path):
    """이중 장애(rename 성공 + 새 파일 열기 실패) — 교대 마커가 유실되지 않고
    lazy reopen 때 본문보다 먼저 쓰인다(pending 마커 계약)."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=100)
    orig_open = sink._open_handle
    state = {"fail_next": True}

    def flaky_open():
        if state["fail_next"]:
            state["fail_next"] = False
            sink._fh = None
            sink._retry_at = agent.time.monotonic() + sink._RETRY_COOLDOWN
            return False
        return orig_open()

    sink._open_handle = flaky_open
    sink.write("x" * 100 + "\n")  # 교대: rename 성공, 새 파일 열기 실패 → 마커 pending
    assert sink._pending_marker is not None
    sink._retry_at = 0.0
    sink.write("recovered\n")  # lazy reopen → 마커 먼저, 본문 다음
    sink.close()
    active = (tmp_path / "agent.log").read_text(encoding="utf-8")
    assert "로그 교대" in active and "recovered" in active
    assert active.index("로그 교대") < active.index("recovered")


def test_log_sink_rotation_failure_marker_only_once_per_streak(tmp_path, monkeypatch):
    """교대 실패 마커는 연속 실패의 첫 회만 — 5초 재시도마다 반복되면 스팸이 된다."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=10)

    def deny_replace(*_a, **_k):
        raise PermissionError("file is busy")

    monkeypatch.setattr(agent.os, "replace", deny_replace)
    sink.write("0123456789ab\n")  # 1차 실패 — 실패 마커 1회
    sink._retry_at = 0.0
    sink.write("0123456789cd\n")  # 2차 실패 — 마커 추가 금지
    sink._retry_at = 0.0
    sink.write("0123456789ef\n")  # 3차 실패
    sink.close()
    active = (tmp_path / "agent.log").read_text(encoding="utf-8")
    assert active.count("교대 실패") == 1


def test_log_sink_marks_startup_rotation(tmp_path):
    """시작 시 교대(기존 파일 > threshold)도 새 파일에 마커를 남긴다."""
    agent = _load_agent()
    p = tmp_path / "agent.log"
    p.write_text("x" * 20, encoding="utf-8")
    sink = agent._AgentLogSink(str(p), threshold=10)
    sink.close()
    assert "로그 교대(시작)" in p.read_text(encoding="utf-8")
    assert (tmp_path / "agent.log.1").exists()


def test_mask_prompt_echo_covers_truncated_and_escaped_json():
    """CLI echo 오류문구 속 prompt 계열 값 마스킹 — 이스케이프·다중 필드·절단(EOF-safe)."""
    agent = _load_agent()
    m = agent._mask_prompt_echo
    out = m('{"job_type":"x","prompt":"secret words","negative_prompt":"bad stuff"}')
    assert "secret words" not in out and "bad stuff" not in out
    assert out.count("<프롬프트") == 2
    # 이스케이프된 따옴표 포함 값 — 값 전체가 가려지고 구조는 유지
    out2 = m('{"prompt": "a \\"b\\" c", "seed": 1}')
    assert '"b"' not in out2 and '"seed": 1' in out2
    # 절단으로 닫는 따옴표가 사라진 JSON — 문자열 끝까지 마스킹
    out3 = m('{"prompt": "cut off in the midd')
    assert "cut off" not in out3 and "<프롬프트" in out3
    # display_prompt 도 같은 민감 필드
    assert "shown" not in m('{"display_prompt":"shown"}')
    # prompt 필드가 없으면 원문 그대로
    assert m("plain error text") == "plain error text"


def test_sanitize_diagnostic_hides_credentials_but_keeps_context():
    agent = _load_agent()
    for raw, secret, marker in (
        ("Bearer FAKE_REVIEW_TOKEN", "FAKE_REVIEW_TOKEN", "<자격값 숨김>"),
        ("basic FAKE_BASIC_VALUE==", "FAKE_BASIC_VALUE", "<자격값 숨김>"),
        ("Authorization: Bearer FAKE_AUTH_VALUE", "FAKE_AUTH_VALUE", "<인증정보 숨김>"),
        ("authorization=Basic FAKE_AUTH_VALUE", "FAKE_AUTH_VALUE", "<인증정보 숨김>"),
        ('{"Authorization": "Custom FAKE_AUTH_VALUE", "status": 401}', "FAKE_AUTH_VALUE", "<인증정보 숨김>"),
        ("api_key=FAKE_API_VALUE", "FAKE_API_VALUE", "<API 키 숨김>"),
        ("X-API-Key: FAKE_API_VALUE", "FAKE_API_VALUE", "<API 키 숨김>"),
        ("HIGGSFIELD_API_KEY=FAKE_API_VALUE", "FAKE_API_VALUE", "<API 키 숨김>"),
        ("accessToken='FAKE_TOKEN_VALUE with spaces'", "FAKE_TOKEN_VALUE", "<토큰 숨김>"),
        ('{"refresh_token":"FAKE_TOKEN_VALUE","status":401}', "FAKE_TOKEN_VALUE", "<토큰 숨김>"),
        ('password="FAKE_PASSWORD_VALUE with spaces"', "FAKE_PASSWORD_VALUE", "<비밀번호 숨김>"),
        ("client_secret=FAKE_SECRET_VALUE", "FAKE_SECRET_VALUE", "<비밀값 숨김>"),
        ("cookie=FAKE_COOKIE_VALUE", "FAKE_COOKIE_VALUE", "<쿠키 숨김>"),
        ("Cookie: sid=FAKE_COOKIE_VALUE; other=FAKE_COOKIE_VALUE", "FAKE_COOKIE_VALUE", "<쿠키 숨김>"),
        ("Set-Cookie: sid=FAKE_COOKIE_VALUE; HttpOnly", "FAKE_COOKIE_VALUE", "<쿠키 숨김>"),
        ('Cookie: sid="FAKE_COOKIE_VALUE"; other=FAKE_COOKIE_VALUE', "FAKE_COOKIE_VALUE", "<쿠키 숨김>"),
        ('Authorization: Digest username="FAKE_AUTH_VALUE", nonce="FAKE_AUTH_VALUE"', "FAKE_AUTH_VALUE", "<인증정보 숨김>"),
        ("api key=FAKE_API_VALUE", "FAKE_API_VALUE", "<API 키 숨김>"),
        ('token="FAKE_TOKEN_VALUE without closing quote', "FAKE_TOKEN_VALUE", "<토큰 숨김>"),
    ):
        shown = agent._sanitize_diagnostic("request failed\n" + raw + "\nstatus 401")
        assert secret not in shown
        assert marker in shown
        assert shown.startswith("request failed\n")
        if "without closing" not in raw:
            assert shown.endswith("\nstatus 401")
    # 길이/모양만으로 가리지 않는다. 정상 진단, 숫자, 식별자와 CLI 안내는 유지한다.
    for raw in (
        "Error: higgsfield: request failed (no response received) | Hint: Run: hf auth login",
        "Error: No workspace selected. | Hint: Run: hf workspace set <workspace_id>",
        "request_id=" + "a" * 64 + " status=429 token_count=100",
    ):
        assert agent._sanitize_diagnostic(raw) == raw


def test_sanitize_diagnostic_url_keeps_endpoint_and_masks_every_query_key():
    agent = _load_agent()
    url = "https://cdn.example.com:8443/jobs/asset.png"
    signed = url + "?Policy=FAKE_POLICY&Signature=FAKE_SIGNATURE&new_key=FAKE_NEW_VALUE"
    assert agent._sanitize_diagnostic("failed (" + signed + ").") == (
        "failed (" + url + "?<URL 쿼리 숨김>)."
    )
    assert agent._sanitize_diagnostic(url + "?page=2") == url + "?<URL 쿼리 숨김>"
    assert agent._sanitize_diagnostic('{"url":"' + signed + '","status":403}') == (
        '{"url":"' + url + '?<URL 쿼리 숨김>","status":403}'
    )
    assert agent._sanitize_diagnostic(url) == url
    assert agent._sanitize_diagnostic(
        "https://FAKE_USER:FAKE_PASSWORD@cdn.example.com/a?x=FAKE_QUERY#FAKE_FRAGMENT"
    ) == (
        "https://<URL 자격정보 숨김>@cdn.example.com/a?<URL 쿼리 숨김>#<URL fragment 숨김>"
    )
    assert agent._sanitize_diagnostic("http://[::1]:8012/jobs?x=FAKE_QUERY") == (
        "http://[::1]:8012/jobs?<URL 쿼리 숨김>"
    )


@pytest.mark.parametrize("raw, expected", [
    ("https://cdn.example/a?Signature=FAKE_SIGNATURE", "https://cdn.example/a?<URL 쿼리 숨김>"),
    ("https://cdn.example/a#FAKE_FRAGMENT", "https://cdn.example/a#<URL fragment 숨김>"),
    ("https://FAKE_USER:FAKE_PASSWORD@cdn.example/a", "https://<URL 자격정보 숨김>@cdn.example/a"),
    (
        'failed (https://FAKE_USER:FAKE_PASSWORD@cdn.example/a?x=FAKE_QUERY#FAKE_FRAGMENT). '
        '{"prompt":"private words","token":"FAKE_TOKEN"}',
        'failed (https://<URL 자격정보 숨김>@cdn.example/a?<URL 쿼리 숨김>#<URL fragment 숨김>). '
        '{"prompt":"<프롬프트 13자>","token":<토큰 숨김>}',
    ),
])
def test_k2_sanitize_diagnostic_is_idempotent(raw, expected):
    agent = _load_agent()
    shown = agent._sanitize_diagnostic(raw)
    assert shown == expected
    for _ in range(3):
        shown = agent._sanitize_diagnostic(shown)
        assert shown == expected


def test_sanitize_diagnostic_preserves_prompt_masking_contract():
    agent = _load_agent()
    for raw in (
        '{"prompt":"secret words","negative_prompt":"bad stuff","display_prompt":"shown"}',
        '{"prompt": "a \\"b\\" c", "seed": 1}',
        '{"prompt": "cut off in the midd',
        '{"prompt": "trailing backslash' + "\\",
        "plain error text",
    ):
        assert agent._sanitize_diagnostic(raw) == agent._mask_prompt_echo(raw)


def test_sanitize_diagnostic_removes_ansi_and_controls_before_matching_secrets():
    agent = _load_agent()
    raw = (
        "\x1b[31mError\x1b[0m\r\n"
        "Bear\x00er\tFAKE\x1b[32m_TOKEN\x1b[0m\n"
        "api_\x7fkey=FAKE_API\x1b[0m\n"
        "\x1b]8;;https://example.com/?token=FAKE_LINK\x1b\\endpoint\x1b]8;;\x07"
        "\x9b31m\x01\x85"
    )
    shown = agent._sanitize_diagnostic(raw)
    assert shown == "Error\nBearer <자격값 숨김>\napi_key=<API 키 숨김>\nendpoint"
    assert not any(ord(ch) < 32 and ch != "\n" or 127 <= ord(ch) <= 159 for ch in shown)


def test_sanitize_diagnostic_keeps_uuid_for_created_job_recovery():
    agent = _load_agent()
    job_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    for raw in (
        f"Created job: {job_id}\nBearer FAKE_REVIEW_TOKEN",
        f"download https://cdn.example.com/jobs/{job_id}/output?Signature=FAKE_SIGNATURE",
        '{"job_id":"' + job_id + '","token":"FAKE_REVIEW_TOKEN","prompt":"private"}',
    ):
        shown = agent._sanitize_diagnostic(raw)
        assert job_id in shown
        for prefix in (agent._TIMEOUT_PREFIX, agent._PARSE_FAIL_PREFIX):
            assert agent._extract_created_id(None, prefix + shown) == job_id
        assert agent._extract_created_id(None, "CLI 실패: " + shown) is None


def test_run_cli_sanitizes_existing_error_paths_before_truncation():
    agent = _load_agent()
    job_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    private = "PRIVATE_PROMPT " * 100 + "END"
    raw = (
        'diagnostic {"prompt":"' + private + '","job_id":"' + job_id + '"}\n'
        "Authorization: Bearer FAKE_AUTH\n"
        "api_key=FAKE_API\n"
        "https://cdn.example.com/jobs?Signature=FAKE_SIGNATURE\n"
        '{"display_prompt":"' + private
    )
    # stdout 우선/비어 있을 때 stderr(진단만, job id 복구 안 함): 기존 세 호출부의 실제 분기를 전부 고정한다.
    for mode, use_stderr in (
        ("timeout", False), ("timeout", True), ("parse", False), ("parse", True), ("failure", False),
    ):
        stdout, stderr = ("", raw) if use_stderr else (raw, "")
        if mode == "timeout":
            options = {"side_effect": subprocess.TimeoutExpired(
                "hf", 120, output=stdout.encode(), stderr=stderr.encode(),
            )}
            prefix = agent._TIMEOUT_STDERR_PREFIX if use_stderr else agent._TIMEOUT_PREFIX
        else:
            options = {"return_value": subprocess.CompletedProcess(
                [], int(mode == "failure"), stdout=stdout, stderr=stderr,
            )}
            prefix = "CLI 실패: "
            if mode == "parse":
                prefix = agent._PARSE_FAIL_STDERR_PREFIX if use_stderr else agent._PARSE_FAIL_PREFIX
        with patch.object(agent, "_run_with_tree_kill", **options):
            data, error = agent._run_cli_json("hf", "generate", "create")
        assert data is None and error.startswith(prefix)
        assert "PRIVATE" not in error and "FAKE" not in error
        assert error.count(f"<프롬프트 {len(private)}자>") == 2
        assert "https://cdn.example.com/jobs?<URL 쿼리 숨김>" in error
        assert job_id in error
        if mode != "failure":
            assert agent._extract_created_id(data, error) == (None if use_stderr else job_id)
        if mode == "timeout":
            assert agent._classify_cli_error(error) == "network_timeout"


def test_sanitize_diagnostic_accepts_unexpected_inputs_without_raising():
    agent = _load_agent()

    class Unprintable:
        def __str__(self):
            raise ValueError("must not stringify unexpected input")

    for raw in (
        None, b"\xffBearer FAKE_BYTES", 123, {}, [], Unprintable(), "",
        "".join(chr(i) for i in range(256)), "\ud800\udfff",
        "https://[broken?signature=FAKE_QUERY", "\x1b]unfinished ANSI",
        'token="' + "\\" * 1001, "x" * 10000,
    ):
        shown = agent._sanitize_diagnostic(raw)
        assert isinstance(shown, str)
        assert "FAKE" not in shown
    assert agent._sanitize_diagnostic(None) == ""
    assert agent._sanitize_diagnostic(b"Bearer FAKE_BYTES") == "Bearer <자격값 숨김>"


def test_run_cli_failure_keeps_both_streams_without_duplicates_or_blank_lines():
    agent = _load_agent()
    for stderr, stdout, expected in (
        ("warning on stderr", "actual failure on stdout", "warning on stderr\nactual failure on stdout"),
        ("  same failure\n", "same failure", "same failure"),
        (" \n", "stdout failure", "stdout failure"),
        ("stderr failure", " \n", "stderr failure"),
        (None, "stdout failure", "stdout failure"),
        ("stderr failure", None, "stderr failure"),
        (None, None, ""),
    ):
        result = subprocess.CompletedProcess([], 1, stdout=stdout, stderr=stderr)
        with patch.object(agent, "_run_with_tree_kill", return_value=result):
            data, error = agent._run_cli_json("hf", "generate", "get", "job-1")
        assert data is None
        assert error == f"CLI 실패: {expected} — cmd: generate get job-1"


def test_run_cli_failure_masks_combined_output_before_the_600_character_cut():
    agent = _load_agent()
    stdout = '{"prompt":"' + "private prompt " * 100 + '","error":"quota exceeded"}'
    stderr = '{"negative_prompt":"private negative","display_prompt":"private display"}'
    result = subprocess.CompletedProcess([], 1, stdout=stdout, stderr=stderr)
    with patch.object(agent, "_run_with_tree_kill", return_value=result):
        data, error = agent._run_cli_json("hf", "generate", "create", "--prompt", "private argument")
    assert data is None
    assert "private" not in error
    assert "quota exceeded" in error  # 먼저 절단하면 긴 prompt 뒤의 실제 사유를 잃는다.
    assert error.index('"negative_prompt"') < error.index('"prompt"')
    assert error.index("quota exceeded") < error.index(" — cmd:")

    # 긴 출력도 기존 본문 600자 상한과 오류 우선·명령 후순위를 유지한다.
    result = subprocess.CompletedProcess([], 1, stdout="x" * 900, stderr="root cause")
    with patch.object(agent, "_run_with_tree_kill", return_value=result):
        _, error = agent._run_cli_json("hf", "generate", "get", "job-1")
    assert error == "CLI 실패: root cause\n" + "x" * 589 + " — cmd: generate get job-1"


def test_run_cli_failure_output_uuid_is_not_recovered_as_a_created_job():
    agent = _load_agent()
    reference_id = "11111111-2222-4333-8444-555555555555"
    result = subprocess.CompletedProcess([], 1, stdout=f"reference: {reference_id}", stderr="warning")
    with patch.object(agent, "_run_with_tree_kill", return_value=result):
        data, error = agent._run_cli_json("hf", "generate", "create")
    assert reference_id in error
    assert agent._extract_created_id(data, error) is None


def test_parse_failure_without_output_does_not_recover_a_uuid_from_the_arguments():
    agent = _load_agent()
    reference_id = "11111111-2222-4333-8444-555555555555"
    result = subprocess.CompletedProcess([], 0, stdout="", stderr="")
    with patch.object(agent, "_run_with_tree_kill", return_value=result):
        data, error = agent._run_cli_json("hf", "generate", "create", "--input", reference_id)
    assert error.startswith(agent._PARSE_FAIL_STDERR_PREFIX) and reference_id in error
    assert agent._extract_created_id(data, error) is None


def test_timeout_and_parse_failure_keep_stdout_job_recovery_priority():
    """④의 병합을 복구 경로에 확대하면 stderr의 마지막 참조 UUID를 잡으로 잘못 고른다."""
    agent = _load_agent()
    job_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    reference_id = "11111111-2222-4333-8444-555555555555"
    stdout = f"Created job: {job_id}"
    stderr = f"reference: {reference_id}"
    with patch.object(
        agent, "_run_with_tree_kill",
        side_effect=subprocess.TimeoutExpired("hf", 120, output=stdout.encode(), stderr=stderr.encode()),
    ):
        data, error = agent._run_cli_json("hf", "generate", "create")
    assert error.startswith(agent._TIMEOUT_PREFIX)
    assert reference_id not in error
    assert agent._extract_created_id(data, error) == job_id

    result = subprocess.CompletedProcess([], 0, stdout=stdout, stderr=stderr)
    with patch.object(agent, "_run_with_tree_kill", return_value=result):
        data, error = agent._run_cli_json("hf", "generate", "create")
    assert error.startswith(agent._PARSE_FAIL_PREFIX)
    assert reference_id not in error
    assert agent._extract_created_id(data, error) == job_id


def test_log_sink_close_is_final_and_silent(tmp_path):
    """close 후 write/flush 는 무예외 no-op — 재열기도 하지 않는다."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=10_000)
    sink.write("before\n")
    sink.close()
    before = (tmp_path / "agent.log").read_bytes()
    sink._retry_at = 0.0
    sink.write("after close\n")
    sink.flush()
    sink.close()  # idempotent
    assert (tmp_path / "agent.log").read_bytes() == before
    assert sink._fh is None


def test_log_sink_write_failure_drops_handle_then_lazy_reopens(tmp_path):
    """쓰기 자체 실패 → 핸들 폐기·쿨다운, 이후 write 에서 자동 복구(카운터 재동기화)."""
    agent = _load_agent()
    sink = _make_sink(agent, tmp_path, threshold=10_000)

    class Dead:
        def write(self, _):
            raise OSError("handle died")

        def close(self):
            pass

    sink._fh = Dead()
    sink.write("lost line\n")  # 실패 — 무예외, 핸들 폐기
    assert sink._fh is None
    sink._retry_at = 0.0
    sink.write("revived\n")
    sink.close()
    text = (tmp_path / "agent.log").read_text(encoding="utf-8")
    assert "revived" in text and "lost line" not in text


def test_masked_password_input_never_writes_plaintext():
    agent = _load_agent()
    keys = iter(["s", "e", "c", "r", "e", "t", "\r"])
    stream = io.StringIO()

    password = agent._masked_password_input(
        "Password: ", _read_key=lambda: next(keys), _stream=stream
    )

    assert password == "secret"
    assert stream.getvalue() == "Password: ******\n"
    assert "secret" not in stream.getvalue()


def test_masked_password_input_handles_backspace_without_exposing_text():
    agent = _load_agent()
    keys = iter(["a", "x", "\b", "b", "\r"])
    stream = io.StringIO()

    password = agent._masked_password_input(
        "Password: ", _read_key=lambda: next(keys), _stream=stream
    )

    assert password == "ab"
    assert stream.getvalue() == "Password: **\b \b*\n"
    assert "ab" not in stream.getvalue()


def test_pull_db_snapshot_code_input_is_masked_too():
    tool = _load_refresh_tool()
    keys = iter(["s", "3", "c", "r", "3", "t", "\r"])
    stream = io.StringIO()

    snapshot_code = tool.masked_password_input(
        "One-time snapshot code: ", _read_key=lambda: next(keys), _stream=stream
    )

    assert snapshot_code == "s3cr3t"
    assert stream.getvalue() == "One-time snapshot code: ******\n"
    assert "s3cr3t" not in stream.getvalue()


def test_agent_requests_browser_pair_without_credentials():
    agent = _load_agent()
    with patch.object(
        agent,
        "_http",
        return_value=(200, {"email": "worker@example.com", "token": "session-token"}),
    ) as http:
        assert agent._request_local_pair("http://hub", "pair-key") == (
            200,
            {"email": "worker@example.com", "token": "session-token"},
        )

    http.assert_called_once_with(
        "POST",
        "http://hub/api/agent/local-pair-token",
        body={"secret": "pair-key"},
    )


def test_bat_launchers_are_ascii_only():
    r"""루트의 모든 .bat 은 ASCII 만 허용 — 임베디드 PowerShell 페이로드 포함.

    회귀: update_release.bat 의 한글 메시지가 표준 한국어 Windows(ACP=CP949)에서
    페이로드 추출을 깨뜨려(오독이 뒤따르는 ASCII 따옴표를 삼킴) 업데이트가 전멸했다
    (2026-08-14, "The term 'catch' is not recognized"). 빌드 PC 가 ACP=65001 이면
    재현되지 않아 수동 테스트로는 못 잡는다 — 이 테스트가 유일한 방어선이다.

    ★release\MVHub_Install.bat 도 본다. 그것도 자신을 읽어 PowerShell 페이로드를 뽑아내는
     같은 구조인데 루트가 아니라 glob 에서 빠져 있었다(코덱스 검토 2026-09-14).
    """
    targets = sorted(ROOT_DIR.glob("*.bat")) + [ROOT_DIR / "release" / "MVHub_Install.bat"]
    offenders: list[str] = []
    for bat in targets:
        if not bat.is_file():
            continue
        data = bat.read_bytes()
        bad_lines = sorted(
            {
                1 + data[:index].count(b"\n")
                for index, byte in enumerate(data)
                if byte > 0x7F
            }
        )
        if bad_lines:
            offenders.append(f"{bat.relative_to(ROOT_DIR)} lines {bad_lines[:5]}")
    assert offenders == [], (
        "비ASCII 문자가 든 .bat 발견 — 한글 UI 문구는 프론트(state 매핑)로 옮겨라: "
        + "; ".join(offenders)
    )


def test_refresh_tool_accepts_only_plain_snapshot_server_urls():
    """env 로 들어온 스냅샷 서버 주소는 http://host:port 만 통과한다(https·포트 생략·앞뒤 공백 거부)."""
    tool = _load_refresh_tool()
    assert tool.validate_snapshot_server_url("http://192.168.1.199:8011") == "http://192.168.1.199:8011"
    assert tool.validate_snapshot_server_url("http://192.168.1.199:8011/") == "http://192.168.1.199:8011"
    assert tool.validate_snapshot_server_url("http://mvhub-server:8011") == "http://mvhub-server:8011"
    unsafe = [
        'http://192.168.1.199:8011" & calc',
        "http://192.168.1.199:8011 --unsafe",
        " http://192.168.1.199:8011",
        "http://192.168.1.199:8011 ",
        "https://192.168.1.199:8011",
        "http://192.168.1.199",
        "ftp://192.168.1.199:8011",
        "http://192.168.1.199:8011/api",
        "http://192.168.1.199:8011?x=1",
        "http://user:pw@192.168.1.199:8011",
        "http://192.168.1.199:abc",
        "",
    ]
    for bad in unsafe:
        try:
            tool.validate_snapshot_server_url(bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted unsafe snapshot server url: {bad!r}")


def test_refresh_tool_cli_exits_2_on_bad_snapshot_url_without_touching_target(tmp_path):
    """bat 이 넘긴 주소가 형식 밖이면 네트워크·복사 전에 코드 2 로 끝나고 대상 폴더는 그대로다."""
    target = tmp_path / "data_test"
    target.mkdir()
    (target / "keep.txt").write_text("keep", encoding="utf-8")
    for bad in (
        'http://192.168.1.199:8011" & calc',
        " http://192.168.1.199:8011",  # 앞 공백 — CLI 가 strip 으로 살려 주면 안 된다
        "http://192.168.1.199:8011 ",
        "https://192.168.1.199:8011",
    ):
        result = subprocess.run(
            [sys.executable, str(REFRESH_TOOL_PATH), bad, str(target)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert result.returncode == 2, (bad, result.stdout + result.stderr)
        assert "snapshot server must be http://host:port" in result.stdout, bad
    assert (target / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["data_test"]


def test_test_dev_has_no_console_account_or_password_prompt():
    launcher = (ROOT_DIR / "test_dev.bat").read_text(encoding="utf-8")
    assert "set /p \"MVHUB_AGENT_EMAIL=" not in launcher
    assert "CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET" in launcher
    assert "Log in only in the browser" in launcher


def test_test_dev_starts_vite_only_after_backend_health_check():
    launcher = (ROOT_DIR / "test_dev.bat").read_text(encoding="utf-8")
    agent_launcher = (ROOT_DIR / "MV_agent.bat").read_text(encoding="utf-8")

    assert 'set "MVHUB_DEV_FRONTEND_DIR=%ROOT%frontend"' in launcher
    assert 'set "MVHUB_DEV_FRONTEND_PORT=%FRONTEND_PORT%"' in launcher
    assert "npm.cmd run dev" not in launcher
    assert "Test backend did not become healthy. Vite will not be started." in agent_launcher

    health_check = agent_launcher.index('curl -fsS -o nul "%HUB%/api/health"')
    hub_ready = agent_launcher.index("\n:hubup")
    start_dev_frontend = agent_launcher.index(
        "if defined MVHUB_DEV_FRONTEND_DIR (", hub_ready
    )
    start_dev_call = agent_launcher.index("call :start_dev_frontend", start_dev_frontend)
    browser_open = agent_launcher.index(
        'run_agent_session.py" --open-url "%MVHUB_OPEN_URL%"', start_dev_frontend
    )
    vite_subroutine = agent_launcher.index("\n:start_dev_frontend")
    port_preflight = agent_launcher.index('set "_DEV_EXISTING_PID="', vite_subroutine)
    port_in_use_error = agent_launcher.index(
        "is already in use by PID", port_preflight
    )
    vite_start = agent_launcher.index("npm.cmd run dev", vite_subroutine)
    assert health_check < hub_ready < start_dev_frontend < start_dev_call < browser_open
    assert vite_subroutine < port_preflight < port_in_use_error < vite_start


def test_code_stale_notice_points_at_the_updater_this_install_has():
    """릴리스 설치본에는 .git 도 update_git.bat 도 없다 — 그걸 실행하라고 안내하면 없는 파일로
    보내는 셈이고, 실제로 한 작업자가 옛 CLI 핀에 그대로 묶여 있었다(2026-09-03 현장 보고).
    git 클론(개발·서버)에는 git 경로를 그대로 안내한다."""
    launcher = (ROOT_DIR / "MV_agent.bat").read_text(encoding="utf-8")

    assert 'if exist "%ROOT%.git" set "MVHUB_UPDATE_HINT=update_git.bat"' in launcher
    assert 'set "MVHUB_UPDATE_HINT=update_release.bat' in launcher
    assert "Run:  %MVHUB_UPDATE_HINT%" in launcher
    # 안내 문구가 다시 한 경로로 굳지 않게 — 분기 밖에서 update_git.bat 을 직접 지시하지 않는다.
    assert "Run:  update_git.bat" not in launcher
    # 이 값은 if(...) 블록 안에서 전개되므로 괄호가 들어가면 cmd 파싱이 깨진다.
    hint = next(
        line for line in launcher.splitlines() if line.startswith('set "MVHUB_UPDATE_HINT=update_release.bat')
    )
    assert "(" not in hint and ")" not in hint


def test_agent_opens_browser_outside_the_cleanup_job():
    launcher = (ROOT_DIR / "MV_agent.bat").read_text(encoding="utf-8")
    guard = (ROOT_DIR / "run_agent_session.py").read_text(encoding="utf-8")

    assert 'run_agent_session.py" --open-url "%MVHUB_OPEN_URL%"' in launcher
    assert 'start "" "%MVHUB_OPEN_URL%"' not in launcher
    assert "CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW" in guard
    assert "url.dll,FileProtocolHandler" in guard


def test_test_dev_data_folder_can_be_shared_with_the_integration_room():
    # 통합 시험실 실사용 모드(Jay 2026-10-15) — dev 와 같은 데이터·같은 포트로 켠다. 한 번에 하나는 아래 포트 검사가 지킨다.
    launcher = (ROOT_DIR / "test_dev.bat").read_text(encoding="utf-8")
    assert 'if not defined MVHUB_DEV_DATA_DIR set "MVHUB_DEV_DATA_DIR=%ROOT%backend\\data_test"' in launcher
    assert 'set "CONTENT_HUB_DATA=%MVHUB_DEV_DATA_DIR%"' in launcher
    assert 'set "CONTENT_HUB_DB=%MVHUB_DEV_DATA_DIR%\\db\\content_hub.db"' in launcher
    assert launcher.index("MVHUB_DEV_DATA_DIR=") < launcher.index('call "%ROOT%MV_agent.bat"')
    assert "This prevents two generation agents from running at the same time." in launcher


def test_test_dev_safely_replaces_only_its_own_previous_session():
    launcher = (ROOT_DIR / "test_dev.bat").read_text(encoding="utf-8")
    helper = (ROOT_DIR / "tools" / "replace_dev_session.ps1").read_text(
        encoding="utf-8"
    )

    helper_call = launcher.index("replace_dev_session.ps1")
    frontend_guard = launcher.index('findstr /c:\":%FRONTEND_PORT% \"')
    backend_guard = launcher.index('findstr /c:\":%BACKEND_PORT% \"')
    assert helper_call < frontend_guard < backend_guard
    assert '-Root "%ROOT%."' in launcher
    assert "Find-SessionStopTarget" in helper
    assert "Validate every occupied port before stopping anything" in helper
    assert "run_agent_session.py" in helper
    assert "test_dev.bat" in helper
    assert "taskkill.exe" in helper
    assert "relatedPid" not in helper


def test_server_db_test_launchers_keep_live_and_local_data_isolated():
    push = (ROOT_DIR / "test_push-db.bat").read_text(encoding="utf-8")
    pull = (ROOT_DIR / "test_pull-db.bat").read_text(encoding="utf-8")
    local_server = (ROOT_DIR / "test_dev_server.bat").read_text(encoding="utf-8")

    assert not (ROOT_DIR / "test_server_dev.bat").exists()

    assert 'set "SRC=E:\\MV-hub-S\\backend\\data"' in push
    assert 'set "DST=%ROOT%backend\\data_test_push"' in push
    assert 'set "CONTENT_HUB_DB=%DST%\\db\\content_hub.db"' in push
    assert 'set "CONTENT_HUB_TEST_SNAPSHOT_EXPORT=1"' in push
    assert 'set "CONTENT_HUB_TEST_SNAPSHOT_STAGING=1"' in push
    assert "[guid]::NewGuid().ToString('N')" in push
    assert 'refresh_pm_test_data.py" "%SRC%" "%DST%"' in push
    assert 'set "PORT=8011"' in push

    assert 'set "SERVER=http://192.168.1.171:8011"' in pull
    assert 'set "DST=%ROOT%backend\\data_test"' in pull
    assert "PM_TEST_ADMIN_EMAIL" not in pull
    assert "192.168.1.171:8010" not in pull
    # 서버 이사 뒤 덮어쓰기: MVHUB_SNAPSHOT_SERVER > 기본값. 명령줄 인자(%~1)는 일부러 없다 —
    # %~1 은 파싱 시점에 확장돼 delayed-expansion 보호를 받지 못한다. 값은 !SERVER! 로만 쓰고,
    # 형식 검증(http://host:port)은 refresh_pm_test_data.py 가 한다.
    assert "setlocal EnableExtensions EnableDelayedExpansion" in pull
    assert 'if defined MVHUB_SNAPSHOT_SERVER set "SERVER=!MVHUB_SNAPSHOT_SERVER!"' in pull
    assert "%~1" not in pull
    assert pull.index('set "SERVER=http://192.168.1.171:8011"') < pull.index(
        'set "SERVER=!MVHUB_SNAPSHOT_SERVER!"'
    )
    assert "%SERVER%" not in pull
    assert 'refresh_pm_test_data.py" "!SERVER!" "%DST%"' in pull
    refresh_tool = REFRESH_TOOL_PATH.read_text(encoding="utf-8")
    assert "PM_TEST_SNAPSHOT_TOKEN" in refresh_tool
    assert "/api/auth/login" not in refresh_tool

    assert 'set "HOST=127.0.0.1"' in local_server
    assert 'set "PORT=8011"' in local_server
    assert 'set "TEST_DATA=%ROOT%backend\\data_test"' in local_server
    assert 'set "CONTENT_HUB_DB=%TEST_DB%"' in local_server
    assert 'call "%ROOT%MV_server.bat"' in local_server
    assert "MV_agent.bat" not in local_server
    assert "npm run dev" not in local_server


def test_pull_download_installs_every_db_from_snapshot_bundle(tmp_path, monkeypatch):
    source = tmp_path / "source"
    db_dir = source / "db"
    db_dir.mkdir(parents=True)
    with sqlite3.connect(db_dir / "content_hub.db") as conn:
        conn.execute("CREATE TABLE generation(id TEXT PRIMARY KEY)")
        conn.execute("INSERT INTO generation VALUES('g1')")
    with sqlite3.connect(db_dir / "manage_hub.db") as conn:
        conn.execute("CREATE TABLE team_generation_fact(id TEXT PRIMARY KEY)")
        conn.execute("INSERT INTO team_generation_fact VALUES('fact1')")
    with sqlite3.connect(db_dir / "content_hub_trash.db") as conn:
        conn.execute("CREATE TABLE trashed_generation(id TEXT PRIMARY KEY)")

    archive = create_test_snapshot_archive(source)
    bundle_bytes = archive.read_bytes()
    archive.unlink()
    tool = _load_refresh_tool()
    monkeypatch.setenv("PM_TEST_SNAPSHOT_TOKEN", "single-use-code")
    requested_urls: list[str] = []
    requested_codes: list[str | None] = []

    def fake_urlopen(request, timeout):
        requested_urls.append(request.full_url)
        headers = {name.lower(): value for name, value in request.header_items()}
        requested_codes.append(headers.get(SNAPSHOT_TOKEN_HEADER.lower()))
        return io.BytesIO(bundle_bytes)

    monkeypatch.setattr(tool.urllib.request, "urlopen", fake_urlopen)
    destination = tmp_path / "downloaded"

    tool.download_server_db("http://snapshot", destination)

    assert requested_urls == ["http://snapshot/api/db/export-test-snapshot"]
    assert requested_codes == ["single-use-code"]
    assert (destination / "db" / "content_hub.db").is_file()
    assert (destination / "db" / "manage_hub.db").is_file()
    assert (destination / "db" / "content_hub_trash.db").is_file()


def test_lan_staging_snapshot_has_no_login_capable_account(tmp_path, monkeypatch):
    from app.services import auth
    from app.services.db_scrub import DISABLED_PASSWORD_HASH, TEST_ADMIN_EMAIL

    source = tmp_path / "live"
    db_path = source / "db" / "content_hub.db"
    db_path.parent.mkdir(parents=True)
    with sqlite3.connect(db_path) as conn:
        conn.execute("CREATE TABLE generation(id TEXT PRIMARY KEY)")
        conn.execute(
            "CREATE TABLE account(email TEXT PRIMARY KEY, name TEXT, password_hash TEXT NOT NULL, "
            "status TEXT NOT NULL, global_role TEXT, approved_at TEXT, password_changed_at TEXT)"
        )
        conn.execute(
            "INSERT INTO account(email, name, password_hash, status, global_role) VALUES(?,?,?,?,?)",
            ("admin@company.com", "Admin", auth.hash_password("real-password"), "approved", "admin"),
        )

    tool = _load_refresh_tool()
    monkeypatch.setenv(SNAPSHOT_STAGING_ENV, "1")
    destination = tmp_path / "staging"
    tool.copy_snapshot(source, destination)

    with sqlite3.connect(destination / "db" / "content_hub.db") as conn:
        rows = dict(conn.execute("SELECT email, password_hash FROM account"))
    assert rows["admin@company.com"] == DISABLED_PASSWORD_HASH
    assert not auth.verify_password("real-password", rows["admin@company.com"])
    assert TEST_ADMIN_EMAIL not in rows


def test_pending_response_contains_every_field_the_agent_executes():
    fields = PendingRequestOut.model_fields
    assert {
        "id",
        "gen_id",
        "kind",
        "model",
        "prompt",
        "params",
        "references",
        "claim_phase",
    } <= fields.keys()
    assert fields["id"].is_required()
    assert fields["gen_id"].is_required()
    assert fields["params"].default_factory() == {}
    assert fields["references"].default_factory() == []


def test_gen_request_adapter_builds_claim_url_in_one_place():
    agent = _load_agent()
    with patch.object(agent, "_http", return_value=(200, [])) as http:
        account = agent._SubmissionAccount("worker@example.invalid")
        assert agent._claim_pending("http://hub/", "token-1", 16, "agent-1", account) == (200, [])

    call = http.call_args
    parsed = urlsplit(call.args[1])
    assert call.args[0] == "GET"
    assert parsed.path == "/api/gen-requests/pending"
    # submission-stage: 신 서버에서는 CLI 호출 전/후 상태를 분리한다.
    assert parse_qs(parsed.query) == {
        "limit": ["16"],
        "capability": ["workspace,submission-stage,asset-content,media-v2,audio-models-v1,video-voice-v1,kling-45-v2"],
        "agent_id": ["agent-1"],
    }
    assert call.kwargs == {"token": "token-1", "hf_email": account.email, "response_headers": {}}


def test_agent_pending_exists_uses_read_only_workspace_capable_route():
    agent = _load_agent()
    with patch.object(
        agent, "_http", return_value=(200, {"pending": True})
    ) as http, patch.object(agent, "_agent_instance_id", return_value="agent-1"):
        assert agent._pending_exists("http://hub", "token-1") is True

    call = http.call_args
    parsed = urlsplit(call.args[1])
    assert call.args[0] == "GET"
    assert parsed.path == "/api/gen-requests/pending-exists"
    assert parse_qs(parsed.query) == {
        "capability": ["workspace,submission-stage,asset-content,media-v2,audio-models-v1,video-voice-v1,kling-45-v2"],
        "agent_id": ["agent-1"],
    }
    assert call.kwargs == {"token": "token-1"}


def test_agent_separates_local_submit_workers_from_remote_in_flight_jobs():
    with patch.dict(
        os.environ,
        {"MVHUB_CLI_SUBMIT_WORKERS": "", "MVHUB_CLI_MAX_IN_FLIGHT": ""},
    ):
        agent = _load_agent()

    assert agent._SUBMIT_WORKERS == 8
    assert agent._MAX_IN_FLIGHT_JOBS == 64
    assert agent._SUBMIT_WORKERS < agent._MAX_IN_FLIGHT_JOBS
    assert agent._claim_capacity(submitting_count=0, active_count=0) == 8
    assert agent._claim_capacity(submitting_count=8, active_count=0) == 0
    assert agent._claim_capacity(submitting_count=0, active_count=63) == 1
    assert agent._claim_capacity(submitting_count=0, active_count=64) == 0


def test_agent_poll_uses_direct_get_as_authority():
    agent = _load_agent()
    active = {
        "job-running": {
            "rid": "request-running",
            "job_id": "job-running",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        },
        "job-done": {
            "rid": "request-done",
            "job_id": "job-done",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        },
    }
    direct_running = {"id": "job-running", "status": "running"}
    direct_done = {
        "id": "job-done",
        "status": "completed",
        "result_url": "https://result",
    }
    with patch.object(
        agent,
        "_run_cli_json",
        side_effect=[(direct_running, None), (direct_done, None)],
    ) as cli_json, patch.object(
        agent,
        "_report_reconcile",
        side_effect=[
            (200, {"outcome": "not_ready", "asset_saved": False}),
            (200, {"outcome": "applied", "asset_saved": True}),
        ],
    ) as reconcile:
        assert agent._poll_active_jobs("http://hub", "token-1", "higgsfield", active) == 1

    assert cli_json.call_args_list[0].args == ("higgsfield", "generate", "get", "job-running")
    # timeout 에 **상한**이 걸린다(2026-09-12). 종전 120초는 실측 최대(522ms)의 230배라
    # 순차 호출로 누적되면 한 패스가 끝없이 늘어졌다. 예산은 조회를 *시작할지*만 가르고,
    # 시작한 조회는 이 상한을 온전히 받는다 — 숫자 자체가 아니라 그 계약을 본다.
    timeout = cli_json.call_args_list[0].kwargs["timeout"]
    assert 0 < timeout <= agent._DIRECT_CHECK_TIMEOUT_SECONDS
    assert set(cli_json.call_args_list[0].kwargs) == {"timeout"}
    assert cli_json.call_count == 2
    reconcile.assert_any_call(
        "http://hub",
        "token-1",
        "request-done",
        direct_done,
    )
    assert list(active) == ["job-running"]


def test_agent_keeps_waiting_job_active_until_it_really_completes():
    """Higgsfield waiting은 종료가 아니라 대기 상태라 reconcile 하면 안 된다."""
    agent = _load_agent()
    active = {
        "job-waiting": {
            "rid": "request-waiting",
            "job_id": "job-waiting",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
    }
    direct = {"id": "job-waiting", "status": "waiting"}
    with patch.object(
        agent, "_run_cli_json", return_value=(direct, None)
    ), patch.object(
        agent, "_report_reconcile", return_value=(200, {"outcome": "not_ready"})
    ) as reconcile:
        assert agent._poll_active_jobs(
            "http://hub", "token-1", "higgsfield", active
        ) == 0

    reconcile.assert_called_once_with(
        "http://hub", "token-1", "request-waiting", direct
    )
    assert list(active) == ["job-waiting"]


def test_agent_syncs_unknown_and_refresh_job_ids_without_completed_history() -> None:
    agent = _load_agent()
    with patch.object(
        agent,
        "_http",
        return_value=(200, {"unknown": ["job-new"], "refresh": ["job-running"]}),
    ) as http:
        selected = agent._job_ids_to_sync(
            "http://hub", "token-1", ["job-done", "job-running", "job-new"]
        )

    assert selected == {"job-running", "job-new"}
    http.assert_called_once_with(
        "POST",
        "http://hub/api/ingest/known-jobs",
        token="token-1",
        body={"job_ids": ["job-done", "job-running", "job-new"]},
    )


def test_job_ids_to_sync_status_matrix_limits_get_fallback_to_route_missing() -> None:
    """R2 2-A 계약: GET 폴백은 구서버(404/405)만, 그 외 실패=None(보류) — 빈 set 과 구분."""
    agent = _load_agent()

    # 빈 입력: 서버 호출 자체가 없다(전량 목록 강요 금지).
    with patch.object(agent, "_http") as http:
        assert agent._job_ids_to_sync("http://hub", "t", []) == set()
    http.assert_not_called()

    # malformed 200(POST): 보류.
    with patch.object(agent, "_http", return_value=(200, {"unknown": "oops"})) as http:
        assert agent._job_ids_to_sync("http://hub", "t", ["j1"]) is None
    assert http.call_count == 1  # GET 확대 없음

    # 일시 장애(0·401·500·429): 전부 보류, GET 확대 없음.
    for status in (0, 401, 429, 500):
        with patch.object(agent, "_http", return_value=(status, {})) as http:
            assert agent._job_ids_to_sync("http://hub", "t", ["j1"]) is None
        assert http.call_count == 1

    # 구서버(404) → 정상 GET 폴백: 차집합 계산.
    with patch.object(
        agent,
        "_http",
        side_effect=[(404, {}), (200, {"job_ids": ["j1"]})],
    ) as http:
        assert agent._job_ids_to_sync("http://hub", "t", ["j1", "j2"]) == {"j2"}
    assert http.call_count == 2

    # 구서버(405) → GET 실패/깨진 응답: 전량 선택이 아니라 보류.
    for fallback in [(500, {}), (200, {"nope": 1}), (200, {"job_ids": "broken"})]:
        with patch.object(agent, "_http", side_effect=[(405, {}), fallback]) as http:
            assert agent._job_ids_to_sync("http://hub", "t", ["j1", "j2"]) is None
        assert http.call_count == 2


def test_idempotent_reports_back_off_on_transient_but_stop_on_4xx() -> None:
    """R2 3-B 계약: 0/5xx 는 짧은 지연 후 재시도(최대 3회), 4xx 는 지연 없이 즉시 중단."""
    agent = _load_agent()

    for transient in (0, 503):
        with (
            patch.object(agent, "_http", return_value=(transient, {})) as http,
            patch.object(agent.time, "sleep") as sleep,
        ):
            assert agent._begin_submission("http://hub", "t", "r1", "agent-1") is False
        assert http.call_count == 3
        assert sleep.call_count == 2  # 마지막 시도 뒤에는 안 쉰다
        assert all(0 < call.args[0] <= 2.0 for call in sleep.call_args_list)  # 상한 소

    with (
        patch.object(agent, "_http", return_value=(409, {})) as http,
        patch.object(agent.time, "sleep") as sleep,
    ):
        assert agent._begin_submission("http://hub", "t", "r1", "agent-1") is False
    assert http.call_count == 1  # 4xx 즉시 중단
    sleep.assert_not_called()

    # recovery-required 도 같은 계약.
    with (
        patch.object(agent, "_http", return_value=(500, {})) as http,
        patch.object(agent.time, "sleep") as sleep,
    ):
        assert agent._require_submission_recovery("http://hub", "t", "r1") is False
    assert http.call_count == 3
    assert sleep.call_count == 2

    # anchor 재시도: 503 은 지연 재시도, 409 는 즉시 1회 중단(outbox 유지).
    with (
        patch.object(agent, "_http", return_value=(503, {})) as http,
        patch.object(agent.time, "sleep") as sleep,
        patch.object(agent, "_outbox_remove") as outbox_remove,
    ):
        assert agent._anchor_with_retry("http://hub", "t", "me@x", "r1", "job-1") is False
    assert http.call_count == 3
    assert sleep.call_count == 2
    outbox_remove.assert_not_called()
    with (
        patch.object(agent, "_http", return_value=(409, {})) as http,
        patch.object(agent.time, "sleep") as sleep,
        patch.object(agent, "_outbox_remove") as outbox_remove,
    ):
        assert agent._anchor_with_retry("http://hub", "t", "me@x", "r1", "job-1") is False
    assert http.call_count == 1
    sleep.assert_not_called()
    outbox_remove.assert_not_called()


def test_account_cycle_snapshot_shares_cli_calls_within_one_cycle() -> None:
    """R3 3-A 계약: 한 연속 사이클 안에서 account status/workspace list 를 재조회하지 않고,
    사이클 경계·workspace set·재로그인에서 즉시 폐기한다."""
    agent = _load_agent()
    calls: list[tuple] = []

    def fake_cli_json(_cli, *args, **_kw):
        calls.append(args)
        if args[:2] == ("account", "status"):
            return {"email": "me@x.com", "plan": "team"}
        if args[:2] == ("workspace", "list"):
            return []
        return None

    with (
        patch.object(agent, "_cli_json", side_effect=fake_cli_json),
        patch.object(agent, "_cached_cli_version", return_value="1.1.23"),
    ):
        agent._begin_account_cycle()
        # 같은 사이클: email 3회 요청 → CLI 1회, full collect 2회 요청 → status+workspace 각 1회.
        assert agent._cycle_account_email("cli") == "me@x.com"
        assert agent._cycle_account_email("cli") == "me@x.com"
        agent._cycle_collect_account_status("cli")
        agent._cycle_collect_account_status("cli")
        assert agent._cycle_account_email("cli") == "me@x.com"
        status_calls = [c for c in calls if c[:2] == ("account", "status")]
        ws_calls = [c for c in calls if c[:2] == ("workspace", "list")]
        assert len(status_calls) == 2  # email 1 + collect 1 (그 이상 재조회 없음)
        assert len(ws_calls) == 1

        # 사이클 경계: 새 사이클은 새로 조회한다(35초 대기 경계 넘김 금지).
        calls.clear()
        agent._begin_account_cycle()
        agent._cycle_account_email("cli")
        assert [c for c in calls if c[:2] == ("account", "status")]

        # workspace set/재로그인 상당의 무효화: 다음 조회는 즉시 새로 나간다.
        calls.clear()
        agent._invalidate_account_cycle()
        agent._cycle_collect_account_status("cli")
        assert [c for c in calls if c[:2] == ("account", "status")]


@pytest.mark.parametrize("reply", [None, [], {}, {"email": 3}, {"email": " "}, {"email": "wrong"},
                                  {"email": "a@b\r\nX: unsafe"}])
def test_hf_bad_response_never_reuses_previous_cycle(reply):
    agent = _load_agent()
    with patch.object(agent, "_cli_json", side_effect=[{"email": "a@example.invalid"}, reply]):
        assert agent._cycle_account_email("cli") == "a@example.invalid"
        agent._begin_account_cycle()
        assert agent._cycle_account_email("cli") is None


def test_account_cycle_does_not_cache_transient_cli_failure() -> None:
    """코덱스 P2: 일시 CLI 실패(None)를 사이클에 고정하지 않는다 — 다음 호출이 재시도·복구."""
    agent = _load_agent()
    responses = [None, {"email": "me@x.com", "plan": "team"}]

    def flaky_cli_json(_cli, *args, **_kw):
        if args[:2] == ("account", "status"):
            return responses.pop(0) if responses else {"email": "me@x.com"}
        if args[:2] == ("workspace", "list"):
            return []
        return None

    with (
        patch.object(agent, "_cli_json", side_effect=flaky_cli_json),
        patch.object(agent, "_cached_cli_version", return_value="1.1.23"),
    ):
        agent._begin_account_cycle()
        assert agent._cycle_account_email("cli") is None  # 첫 시도 실패
        assert "email" not in agent._ACCT_CYCLE  # 실패는 미캐시
        assert agent._cycle_account_email("cli") == "me@x.com"  # 재시도로 복구
        assert agent._ACCT_CYCLE["email"] == "me@x.com"
        assert "email_failed" not in agent._ACCT_CYCLE

        agent._begin_account_cycle()
        with patch.object(agent, "_cli_account_email", return_value=None):
            assert agent._cycle_account_email("cli") is None
        agent._cycle_collect_account_status("cli")
        assert agent._ACCT_CYCLE["email"] == "me@x.com"
        assert "email_failed" not in agent._ACCT_CYCLE

    # collect 실패(acct 비-dict)도 캐시하지 않는다.
    with patch.object(agent, "_collect_account_status", return_value=(None, {"scope": "unknown"})):
        agent._begin_account_cycle()
        acct, _ws = agent._cycle_collect_account_status("cli")
        assert acct is None
        assert "acct" not in agent._ACCT_CYCLE


def test_periodic_account_report_always_collects_fresh_status() -> None:
    """코덱스 P2: 600초 주기 보고는 사이클 캐시를 쓰지 않는다 — 허브 UI 의 워크스페이스 전환
    (별도 프로세스)이 늦어도 다음 주기 보고에 반드시 반영되도록."""
    agent = _load_agent()
    agent._begin_account_cycle()
    agent._ACCT_CYCLE["acct"] = {"email": "stale@x.com"}
    agent._ACCT_CYCLE["workspace"] = {"scope": "unknown", "id": None, "name": None}
    with (
        patch.object(
            agent, "_collect_account_status", return_value=({"email": "fresh@x.com"}, {})
        ) as collect,
        patch.object(agent, "_http", return_value=(200, {})) as http,
    ):
        assert agent._report_account_status("http://hub", "t", "cli") is True
    collect.assert_called_once()  # 캐시 무시하고 fresh 수집
    assert http.call_count == 1


def test_agent_bat_checks_account_status_with_single_cli_call() -> None:
    """R3 3-A: MV_agent.bat 은 account status 를 검사·표시용으로 두 번 부르지 않는다(1회 캡처).
    81회차 F-C-04 부터 검사는 agent_push.py --startup-check 한 번이 맡는다 — 정상이면 CLI 1회
    (test_agent_startup_check 의 healthy-asks-once), 배치는 account status 를 직접 부르지 않는다."""
    bat = (AGENT_PATH.parent / "MV_agent.bat").read_text(encoding="ascii")
    code = [line for line in bat.splitlines() if not line.strip().startswith("REM")]
    assert not [line for line in code if 'call "%HF%" account status' in line]
    checks = [line for line in code if '"%ROOT%agent_push.py" --startup-check' in line]
    assert len(checks) == 1
    assert ">" in checks[0]  # 출력 캡처(표시용 재호출 없이 type 로 재사용)
    assert "2>&1" in checks[0]  # stderr 경고도 종전 표시 호출처럼 보존(코덱스 P3)
    assert 'type "%TEMP%\\mvhub_acct_status.tmp"' in bat


def test_agent_bat_capture_line_preserves_output_and_errorlevel_in_real_cmd() -> None:
    """코덱스 P3: 캡처 라인을 실제 cmd 로 실행 — stdout+stderr 보존과 errorlevel 판정을 함께 검증."""
    import os as os_module
    import subprocess
    import tempfile
    from pathlib import Path

    if os_module.name != "nt":
        return  # Windows cmd 전용 계약
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        tmp_path = Path(tmp)
        stub = tmp_path / "hf.cmd"
        stub.write_text(
            "@echo off\r\necho ACCOUNT-LINE\r\n>&2 echo WARN-LINE\r\nexit /b %HF_RC%\r\n",
            encoding="ascii",
        )
        capture = tmp_path / "mvhub_acct_status.tmp"
        probe = tmp_path / "probe.bat"
        probe.write_text(
            "\r\n".join(
                [
                    "@echo off",
                    "setlocal",
                    f'set "HF={stub}"',
                    f'call "%HF%" account status > "{capture}" 2>&1',
                    "if errorlevel 1 (echo BRANCH-FAIL) else (type \"" + str(capture) + "\")",
                ]
            ),
            encoding="ascii",
        )
        env = {**os_module.environ, "HF_RC": "0"}
        ok = subprocess.run(
            [os_module.environ.get("ComSpec", "cmd.exe"), "/d", "/c", "call", str(probe)],
            capture_output=True, text=True, timeout=15, env=env,
        )
        assert "ACCOUNT-LINE" in ok.stdout
        assert "WARN-LINE" in ok.stdout  # 2>&1 — stderr 경고 보존
        assert "BRANCH-FAIL" not in ok.stdout
        env["HF_RC"] = "1"
        fail = subprocess.run(
            [os_module.environ.get("ComSpec", "cmd.exe"), "/d", "/c", "call", str(probe)],
            capture_output=True, text=True, timeout=15, env=env,
        )
        assert "BRANCH-FAIL" in fail.stdout  # errorlevel 보존 → 실패 분기


def test_file_fingerprint_coalesces_concurrent_hashing() -> None:
    """R3 3-C 계약: 같은 파일 동시 해시는 1회 계산으로 합치고, 파일이 바뀌면 재계산한다."""
    import tempfile
    import threading
    from pathlib import Path

    agent = _load_agent()
    agent._fp_cache.clear()
    agent._fp_inflight.clear()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        target = Path(tmp) / "ref.png"
        target.write_bytes(b"payload-1" * 1000)
        compute_calls: list[str] = []
        started = threading.Event()
        release = threading.Event()
        original = agent._compute_file_fingerprint

        def slow_compute(path: str):
            compute_calls.append(path)
            started.set()
            release.wait(5)
            return original(path)

        results: list = []
        with patch.object(agent, "_compute_file_fingerprint", side_effect=slow_compute):
            threads = [
                threading.Thread(target=lambda: results.append(agent._file_fingerprint(str(target))))
                for _ in range(4)
            ]
            for t in threads:
                t.start()
            assert started.wait(5)
            release.set()
            for t in threads:
                t.join(10)

        assert len(results) == 4 and len({fp for fp in results}) == 1  # 동일 결과 공유
        assert len(compute_calls) == 1  # 전체 읽기 해시는 1회
        assert agent._fp_inflight == {}  # 선점 누수 없음

        # 파일 변경(mtime/size) → 키가 달라져 재계산.
        target.write_bytes(b"payload-2" * 2000)
        with patch.object(
            agent, "_compute_file_fingerprint", side_effect=original
        ) as recompute:
            fresh = agent._file_fingerprint(str(target))
        assert fresh is not None and fresh != results[0]
        assert recompute.call_count == 1

        # 실패(파일 소실)는 캐시되지 않는다.
        agent._fp_cache.clear()
        missing = str(Path(tmp) / "no-such.png")
        assert agent._file_fingerprint(missing) is None
        assert agent._fp_cache == {}


def test_file_fingerprint_mid_hash_change_returns_but_never_caches() -> None:
    """코덱스 P3: 해시 '도중' 파일이 바뀌면(stat 변화) 결과는 종전처럼 반환하되 재사용 캐시는 금지."""
    import os as os_module
    import tempfile
    import time as time_module
    from pathlib import Path

    agent = _load_agent()
    agent._fp_cache.clear()
    agent._fp_inflight.clear()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        target = Path(tmp) / "ref.png"
        target.write_bytes(b"before" * 500)
        original = agent._compute_file_fingerprint

        def mutating_compute(path: str):
            result = original(path)
            # 계산이 끝난 직후(반환 전) 파일이 바뀐 상황 재현 — mtime_ns 를 강제로 이동.
            stale = time_module.time() - 3600
            os_module.utime(path, (stale, stale))
            return result

        with patch.object(agent, "_compute_file_fingerprint", side_effect=mutating_compute):
            fp = agent._file_fingerprint(str(target))
        assert fp is not None  # 그 호출에는 종전 동작대로 반환
        assert agent._fp_cache == {}  # 변경 감지 → 재사용 금지
        assert agent._fp_inflight == {}


def test_missing_reference_reconcile_report_stops_immediately_on_4xx() -> None:
    """미부착 실패 보고도 4xx 는 지연 없이 즉시 중단(다음 재조정 사이클이 재평가)."""
    agent = _load_agent()
    tracked = {"rid": "r1", "job_id": "job-1", "expected_image_inputs": 1}
    with (
        patch.object(agent, "_provider_status_kind", return_value="success"),
        patch.object(agent, "_job_image_input_count", return_value=0),
        patch.object(agent, "_suppress_job"),
        patch.object(agent, "_report_reconcile", return_value=(409, {})) as report,
        patch.object(agent.time, "sleep") as sleep,
    ):
        ok = agent._finalize_tracked_job(
            "http://hub", "t", "cli", tracked, {"id": "job-1"}, detailed=True
        )
    assert ok is False
    assert report.call_count == 1
    sleep.assert_not_called()


def test_push_once_holds_cycle_without_ingest_when_sync_undetermined() -> None:
    """판별 보류(None)면 이번 사이클의 /api/ingest 전송을 하지 않는다(전량 재전송 방지)."""
    agent = _load_agent()
    calls: list[str] = []

    def fake_http(method, url, **kwargs):
        calls.append(url)
        return (0, {})  # known-jobs POST 실패 → 보류

    with (
        patch.object(agent, "_cli_json", return_value=[{"id": "j1"}]),
        patch.object(agent, "_http", side_effect=fake_http),
    ):
        agent.push_once("http://hub", "t", "cli", 100)

    assert [u for u in calls if u.endswith("/api/ingest")] == []  # ingest 미전송
    assert any(u.endswith("/api/ingest/known-jobs") for u in calls)


def test_agent_only_gets_terminal_job_detail_when_reference_validation_needs_it():
    agent = _load_agent()
    active = {
        "job-done": {
            "rid": "request-done",
            "job_id": "job-done",
            "expected_image_inputs": 1,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
    }
    detailed = {
        "id": "job-done",
        "status": "completed",
        "result_url": "https://result",
        "params": {"input_images": ["image-1"]},
    }

    with patch.object(
        agent,
        "_run_cli_json",
        return_value=(detailed, None),
    ) as cli_json, patch.object(
        agent,
        "_report_reconcile",
        return_value=(200, {"outcome": "applied", "asset_saved": True}),
    ) as reconcile:
        assert agent._poll_active_jobs("http://hub", "token-1", "higgsfield", active) == 1

    assert cli_json.call_args_list[0].args == (
        "higgsfield",
        "generate",
        "get",
        "job-done",
    )
    # timeout 에 **상한**이 걸린다(2026-09-12). 종전 120초는 실측 최대(522ms)의 230배라
    # 순차 호출로 누적되면 한 패스가 끝없이 늘어졌다. 예산은 조회를 *시작할지*만 가르고,
    # 시작한 조회는 이 상한을 온전히 받는다 — 숫자 자체가 아니라 그 계약을 본다.
    timeout = cli_json.call_args_list[0].kwargs["timeout"]
    assert 0 < timeout <= agent._DIRECT_CHECK_TIMEOUT_SECONDS
    assert set(cli_json.call_args_list[0].kwargs) == {"timeout"}
    reconcile.assert_called_once_with(
        "http://hub",
        "token-1",
        "request-done",
        detailed,
    )
    assert active == {}


def test_agent_does_not_launch_one_wait_process_per_remote_job():
    source = AGENT_PATH.read_text(encoding="utf-8")

    assert '"generate", "wait"' not in source
    assert "슬롯 비는 대로 채움" not in source
    assert "최대 {_MAX_CONCURRENCY}개 병렬" not in source
    assert 'os.environ.pop("MVHUB_SESSION_TOKEN", None)' in source


def test_agent_startup_refreshes_only_server_selected_jobs() -> None:
    """초기 cycle도 전량 재전송하지 않고 서버가 고른 진행중 항목만 동기화한다."""
    agent = _load_agent()
    with patch.object(agent, "execute_pending") as execute, patch.object(
        agent, "tracking_pass"
    ) as tracking, patch.object(agent, "push_once") as push, patch.object(
        agent, "_cycle_account_email", return_value="artist@example.com"
    ), patch.object(agent, "_restore_update_checkpoint"):
        agent._initial_cycle("http://hub", "token-1", "higgsfield", 100, False)

    execute.assert_called_once_with("http://hub", "token-1", "higgsfield")
    tracking.assert_called_once_with("http://hub", "token-1", "higgsfield")
    push.assert_called_once_with("http://hub", "token-1", "higgsfield", 100)


def test_agent_startup_keeps_no_push_mode_local() -> None:
    agent = _load_agent()
    with patch.object(agent, "execute_pending") as execute, patch.object(
        agent, "tracking_pass"
    ) as tracking, patch.object(agent, "push_once") as push, patch.object(
        agent, "_cycle_account_email", return_value="artist@example.com"
    ), patch.object(agent, "_restore_update_checkpoint"):
        agent._initial_cycle("http://hub", "token-1", "higgsfield", 100, True)

    execute.assert_called_once()
    tracking.assert_called_once()
    push.assert_not_called()


def test_agent_idle_rechecks_db_pending_without_signal() -> None:
    """서버 재시작으로 메모리 신호가 사라져도 다음 idle이 영속 큐를 집어간다."""
    agent = _load_agent()
    with patch.object(agent, "_pending_exists", return_value=True) as pending, patch.object(
        agent, "execute_pending"
    ) as execute:
        agent._execute_pending_for_watch_cycle(
            "http://hub", "token-1", "higgsfield", set()
        )

    pending.assert_called_once_with("http://hub", "token-1")
    execute.assert_called_once_with("http://hub", "token-1", "higgsfield")


def test_agent_has_no_removed_cycle_callback_references() -> None:
    """계정 전환/재로그인 분기도 현재 초기화 함수(_initial_cycle(server, ...))를 호출해야 한다.
    (종전 가드는 임의의 "cycle()" 부분 문자열 금지였는데, R3 3-A 의 _begin_account_cycle() 같은
    정당한 무인자 함수까지 오탐해 레거시 무인자 초기화 호출만 정확히 금지한다.)"""
    source = AGENT_PATH.read_text(encoding="utf-8")

    assert "_initial_cycle()" not in source
    assert "initial_cycle(server" in source  # 현재 시그니처 호출이 실제로 존재


def test_agent_syncs_unknown_and_refresh_job_ids_without_completed_history() -> None:
    agent = _load_agent()
    with patch.object(
        agent,
        "_http",
        return_value=(
            200,
            {"unknown": ["job-new"], "refresh": ["job-running"]},
        ),
    ) as http:
        selected = agent._job_ids_to_sync(
            "http://hub", "token-1", ["job-done", "job-running", "job-new"]
        )

    assert selected == {"job-running", "job-new"}
    http.assert_called_once_with(
        "POST",
        "http://hub/api/ingest/known-jobs",
        token="token-1",
        body={"job_ids": ["job-done", "job-running", "job-new"]},
    )


def test_execute_pending_claims_only_current_submit_worker_capacity(tmp_path, monkeypatch):
    agent = _load_agent()
    monkeypatch.setattr(agent, '_agent_state_path', lambda: str(tmp_path / 'agent_state.db'))
    request = {"id": "request-1", "model": "model-1", "references": []}
    tracked = {
        "rid": "request-1",
        "job_id": "job-1",
        "expected_image_inputs": 0,
        "deadline": float("inf"),
        "next_direct_check": 0.0,
    }
    claim_limits: list[int] = []

    def claim_once(_server, _token, limit, _agent_id, account):
        claim_limits.append(limit)
        return (200, [request] if len(claim_limits) == 1 else [])

    def finish_active(_server, _token, _cli, active, _account_email):
        active.clear()
        return 1

    with patch.object(agent, "_cli_account_email", return_value="user@example.com"), patch.object(
        agent, "_load_upload_cache", return_value={}
    ), patch.object(agent, "_claim_pending", side_effect=claim_once), patch.object(
        agent, "_resolve_ref", side_effect=AssertionError("no references")
    ), patch.object(agent, "_allowed_params", return_value=set()) as schema, patch.object(
        agent, "_submit_one", return_value=tracked
    ), patch.object(agent, "_poll_active_jobs", side_effect=finish_active):
        assert agent.execute_pending("http://hub", "token-1", "higgsfield") == 1

    # 스키마 조회는 워커(_submit_one) 안에서만 — 메인 루프가 60초 타임아웃 조회로 진행 조회를 막지 않는다(코덱스 1·2차).
    schema.assert_not_called()
    assert claim_limits
    assert claim_limits[0] == agent._SUBMIT_WORKERS
    assert max(claim_limits) <= agent._SUBMIT_WORKERS


def test_agent_switches_and_verifies_team_workspace_before_submit():
    agent = _load_agent()
    before = [
        {"id": "personal-1", "name": None, "is_selected": True},
        {"id": "team-1", "name": "MILLIONVOLT", "is_selected": False},
    ]
    after = [
        {"id": "personal-1", "name": None, "is_selected": False},
        {"id": "team-1", "name": "MILLIONVOLT", "is_selected": True},
    ]
    with patch.object(agent, "_run_cli_json", side_effect=[(before, None), (after, None)]), patch.object(
        agent, "_run_cli_command", return_value=None
    ) as command:
        resolved, error = agent._ensure_request_workspace(
            "higgsfield", {"scope": "team", "id": "team-1", "name": "MILLIONVOLT"}
        )

    # ★검증한 **실제 id** 를 돌려준다 — 호출부가 그 값을 생성 자식의 과금 공간으로 박는다.
    assert resolved == "team-1"
    assert error is None
    command.assert_called_once_with("higgsfield", "workspace", "set", "team-1", timeout=60)


def test_agent_resolves_personal_workspace_without_storing_its_cli_id():
    agent = _load_agent()
    workspaces = [
        {"id": "personal-1", "name": None, "is_selected": False},
        {"id": "team-1", "name": "MILLIONVOLT", "is_selected": True},
    ]
    after = [
        {"id": "personal-1", "name": None, "is_selected": True},
        {"id": "team-1", "name": "MILLIONVOLT", "is_selected": False},
    ]
    with patch.object(agent, "_run_cli_json", side_effect=[(workspaces, None), (after, None)]), patch.object(
        agent, "_run_cli_command", return_value=None
    ) as command:
        resolved, error = agent._ensure_request_workspace(
            "higgsfield", {"scope": "personal", "id": None, "name": None}
        )

    # 개인 공간도 **실제 id** 를 돌려준다. 요청·DB 계약(personal / id:null)은 그대로 두고,
    # CLI 호출에만 이 id 를 쓴다.
    assert resolved == "personal-1"
    assert error is None
    command.assert_called_once_with("higgsfield", "workspace", "set", "personal-1", timeout=60)


def test_agent_refuses_missing_team_workspace_without_falling_back():
    agent = _load_agent()
    workspaces = [{"id": "personal-1", "name": None, "is_selected": True}]
    with patch.object(agent, "_run_cli_json", return_value=(workspaces, None)), patch.object(
        agent, "_run_cli_command"
    ) as command:
        resolved, error = agent._ensure_request_workspace(
            "higgsfield", {"scope": "team", "id": "missing", "name": "OTHER"}
        )

    assert resolved is None
    assert "찾을 수 없습니다" in str(error)
    command.assert_not_called()


def test_agent_refuses_unknown_workspace_without_using_current_cli_selection():
    agent = _load_agent()
    with patch.object(agent, "_run_cli_json") as read_workspaces, patch.object(
        agent, "_run_cli_command"
    ) as command:
        resolved, error = agent._ensure_request_workspace("higgsfield", None)

    assert resolved is None
    assert "워크스페이스 정보가 없습니다" in str(error)
    assert "다시 선택" in str(error)
    read_workspaces.assert_not_called()
    command.assert_not_called()


def test_agent_unknown_workspace_fails_request_before_generate_create():
    agent = _load_agent()
    request = {
        "id": "request-unknown-workspace",
        "model": "nano-banana",
        "prompt": "test",
        "params": {},
        "references": [],
    }
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_run_cli_json"
    ) as run_cli_json, patch.object(agent, "_fail") as fail:
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            request,
            {},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result is None
    run_cli_json.assert_not_called()
    fail.assert_called_once()
    assert fail.call_args.args[:3] == (
        "http://hub",
        "token-1",
        "request-unknown-workspace",
    )
    assert "생성하지 않음" in fail.call_args.args[3]


def _submission_request(*, staged: bool = True):
    request = {
        "id": "request-1",
        "model": "nano-banana",
        "prompt": "test prompt",
        "params": {},
        "references": [],
        "workspace": {"scope": "personal", "id": None, "name": None},
    }
    if staged:
        request["claim_phase"] = "claimed"
    return request


def test_submit_reports_actual_reference_digest_in_mib_blocks(tmp_path, monkeypatch):
    """제출 직전 실제 임시 파일의 원시 SHA-256/bytes만 서버에 보낸다."""
    import builtins
    import hashlib

    agent = _load_agent()
    source = tmp_path / "reference.bin"
    payload = b"a" * (1024 * 1024) + b"tail"
    source.write_bytes(payload)
    reads: list[int] = []
    real_open = builtins.open

    class TrackedFile:
        def __init__(self, handle):
            self.handle = handle

        def read(self, size=-1):
            reads.append(size)
            return self.handle.read(size)

        def __enter__(self):
            self.handle.__enter__()
            return self

        def __exit__(self, *args):
            return self.handle.__exit__(*args)

    def tracked_open(path, *args, **kwargs):
        return TrackedFile(real_open(path, *args, **kwargs)) if str(path) == str(source) else real_open(path, *args, **kwargs)

    monkeypatch.setattr(agent, "open", tracked_open, raising=False)
    digest = agent._reference_digest(str(source))
    assert digest == {"sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload)}
    assert reads[:2] == [1024 * 1024, 1024 * 1024]


def test_submit_sends_reference_digest_with_begin_submission(tmp_path):
    import hashlib

    agent = _load_agent()
    source = tmp_path / "reference.png"
    payload = b"submitted-reference"
    source.write_bytes(payload)
    request = _submission_request()
    ref_value = "https://cdn.example/reference.png"
    request["references"] = [{"file_path": ref_value, "type": "image", "role": "@Image1"}]
    job_id = "12345678-1234-1234-1234-123456789abc"
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=True) as begin, patch.object(
        agent, "_run_cli_json", return_value=([job_id], None)
    ), patch.object(agent, "_outbox_add"), patch.object(agent, "_anchor_with_retry", return_value=True):
        assert agent._submit_one(
            "http://hub", "token-1", "higgsfield", "user@example.com", request,
            {ref_value: str(source)}, {}, agent.Lock(), agent.Lock(), "agent-1",
        )
    assert begin.call_args.args[4]["ref_digests"] == {
        ref_value: {"sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload)}
    }
    assert begin.call_args.args[4]["submitted_refs"] == [{
        "position": 0, "type": "image", "input_role": "@Image1", "role": "image",
        "sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload)}]
    assert begin.call_args.args[4]["arg_order"] == [0]


def test_submission_preserves_input_order_and_records_cli_grouping_separately(tmp_path):
    agent = _load_agent()
    image = tmp_path / "ref.png"
    start = tmp_path / "start.png"
    image.write_bytes(b"reference")
    start.write_bytes(b"start")
    request = _submission_request()
    request.update(model="seedance_2_5", references=[
        {"file_path": "ref", "type": "image", "role": "@Image1", "reference_id": "ref-1"},
        {"file_path": "start", "type": "image", "role": "@Start1", "reference_id": "ref-2"}])
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws", None)
    ), patch.object(agent, "_begin_submission", return_value=True) as begin, patch.object(
        agent, "_run_cli_json", return_value=(["12345678-1234-1234-1234-123456789abc"], None)
    ) as run, patch.object(agent, "_upload_for_media", return_value=({"id": "upload-1"}, True)), patch.object(
        agent, "_anchor_tracked_safe"
    ):
        assert agent._submit_one("http://hub", "token", "hf", "artist@example.com", request,
                                 {"ref": str(image), "start": str(start)}, {}, agent.Lock(), agent.Lock(), "agent")
    fingerprint = begin.call_args.args[4]
    assert fingerprint["arg_order"] == [1, 0]
    assert [ref["reference_id"] for ref in fingerprint["submitted_refs"]] == ["ref-1", "ref-2"]
    assert fingerprint["submitted_refs"][0]["upload_id"] == "upload-1"
    assert fingerprint["submitted_refs"][1]["role"] == "start_image"
    args = run.call_args.args
    assert args.index("--start-image") < args.index("--image-references")
    assert "file_path" not in str(fingerprint["submitted_refs"])


def test_happy_wan_full_reference_set_builds_a_fingerprint_the_server_accepts(tmp_path):
    """Codex 재확인 ②(2026-12-08): 에이전트가 50+10+10(70)으로 실제 만드는 제출 지문 네 칸이 서버 입력 검증을 통과한다 — 예전 상한 32 에선 422 로 대기."""
    from app.models import SubmissionFingerprintIn

    agent = _load_agent()
    refs, cache = [], {}
    for kind, count, ext in (("image", 50, "png"), ("video", 10, "mp4"), ("audio", 10, "wav")):
        for n in range(count):
            path = tmp_path / f"{kind}{n}.{ext}"
            path.write_bytes(f"{kind}-{n}".encode())
            key = f"https://cdn.example/{kind}{n}.{ext}"
            refs.append({"file_path": key, "type": kind, "role": f"@{kind.capitalize()}{n + 1}"})
            cache[key] = str(path)
    request = {**_submission_request(), "model": "happy_wan", "references": refs}
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws", None)
    ), patch.object(agent, "_begin_submission", return_value=True) as begin, patch.object(
        agent, "_run_cli_json", return_value=(["12345678-1234-1234-1234-123456789abc"], None)
    ), patch.object(agent, "_anchor_tracked_safe"):
        assert agent._submit_one("http://hub", "token", "hf", "artist@example.com", request,
                                 cache, {}, agent.Lock(), agent.Lock(), "agent")
    fingerprint = begin.call_args.args[4]
    assert [len(fingerprint[key]) for key in ("reference_roles", "submitted_refs", "arg_order", "ref_digests")] == [70] * 4
    SubmissionFingerprintIn(**fingerprint)  # 서버 begin-submission 입력 검증과 같은 모델


def test_staged_agent_gets_server_ack_before_paid_cli_create():
    agent = _load_agent()
    job_id = "12345678-1234-1234-1234-123456789abc"
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=True) as begin, patch.object(
        agent, "_run_cli_json", return_value=([job_id], None)
    ) as create, patch.object(agent, "_outbox_add") as outbox, patch.object(
        agent, "_anchor_with_retry", return_value=True
    ):
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            _submission_request(),
            {},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result and result["job_id"] == job_id
    begin.assert_called_once()
    assert begin.call_args.args[:4] == (
        "http://hub",
        "token-1",
        "request-1",
        "agent-1",
    )
    assert begin.call_args.args[4]["model"] == "nano-banana"
    assert len(begin.call_args.args[4]["prompt_sha256"]) == 64
    create.assert_called_once()
    outbox.assert_called_once_with(
        "http://hub", "user@example.com", "request-1", job_id
    )


def test_staged_agent_never_creates_when_begin_ack_is_missing():
    agent = _load_agent()
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=False), patch.object(
        agent, "_release_claim", return_value=True
    ) as release, patch.object(agent, "_run_cli_json") as create, patch.object(
        agent, "_fail"
    ) as fail:
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            _submission_request(),
            {},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result is None
    create.assert_not_called()
    fail.assert_not_called()
    release.assert_called_once_with("http://hub", "token-1", "request-1", "agent-1")


@pytest.mark.parametrize("resolution", ["1080p", "4k"])
def test_seedance_finish_keeps_draft_flags_and_original_mode_before_submission(resolution):
    agent = _load_agent()
    request = {**_submission_request(), "model": "seedance_2_5",
               "params": {"mode": "text_to_video", "draft": False, "draft_job_id": "remote-draft", "resolution": resolution}}
    with patch.object(agent, "_allowed_params", return_value={"mode", "resolution"}), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_begin_submission", return_value=False) as begin, \
         patch.object(agent, "_release_claim", return_value=True), \
         patch.object(agent, "_seedance_mode_for_refs") as normalize_mode, \
         patch.object(agent, "_run_cli_json") as create:
        agent._submit_one("http://hub", "token", "higgsfield", "user@example.com", request,
                          {}, {}, agent.Lock(), agent.Lock(), "agent")
    normalize_mode.assert_not_called()
    create.assert_not_called()
    fingerprint = begin.call_args.args[-1]
    assert fingerprint["params"] == request["params"]


@pytest.mark.parametrize("options,invalid", [
    ({"draft": True, "resolution": "480p"}, [{"draft": False}, {"draft_job_id": "other"}, {"resolution": "1080p"}]),
    ({"draft": False, "draft_job_id": "Job-A", "resolution": "1080p"},
     [{"draft_job_id": "Job-B"}, {"resolution": "4k"}, {"draft": True}]),
])
def test_kling_recovery_identity(options, invalid):
    agent = _load_agent()
    model = "kling_4_5_preview"
    request = {"submission_started_at": "2026-12-18 00:00:00",
               "fingerprint": agent._submission_fingerprint(model, "same", options, set(options), [])}
    job = {"id": "candidate", "job_type": model, "created_at": "2026-12-18T00:00:01Z"}

    def matches(params):
        return agent._matches_submission_fingerprint(request, {**job, "params": {"prompt": "same", **params}})

    assert matches(options) is True
    assert matches({}) is None
    for key in ("resolution", "draft_job_id" if options.get("draft_job_id") else "draft"):
        assert matches({k: v for k, v in options.items() if k != key}) is None
    for changes in invalid:
        assert matches({**options, **changes}) is False


@pytest.mark.parametrize("change", [{"resolution": "1080P"}, {"draft_job_id": "job-a"}])
def test_kling_recovery_case_only_is_inconclusive(change):
    agent = _load_agent()
    model = "kling_4_5_preview"
    options = {"draft": False, "draft_job_id": "Job-A", "resolution": "1080p"}
    request = {"submission_started_at": "2026-12-18 00:00:00",
               "fingerprint": agent._submission_fingerprint(model, "same", options, set(options), [])}
    job = {"id": "candidate", "job_type": model, "created_at": "2026-12-18T00:00:01Z",
           "params": {"prompt": "same", **options, **change}}
    assert agent._matches_submission_fingerprint(request, job) is None


def test_seedance_recovery_still_accepts_omitted_defaults():
    agent = _load_agent()
    options = {"draft": True, "resolution": "480p"}
    request = {"submission_started_at": "2026-12-18 00:00:00",
               "fingerprint": agent._submission_fingerprint("seedance_2_5", "same", options, set(options), [])}
    job = {"id": "candidate", "job_type": "seedance_2_5", "created_at": "2026-12-18T00:00:01Z",
           "params": {"prompt": "same", "resolution": "480p"}}
    assert agent._matches_submission_fingerprint(request, job)


def test_kling_fresh_keeps_draft_in_stale_schema():
    agent = _load_agent()
    params = {"resolution": "480p", "draft": True}
    request = {**_submission_request(), "model": "kling_4_5_preview", "params": params}
    with patch.object(agent, "_allowed_params", return_value={"resolution"}), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_begin_submission", return_value=False) as begin, \
         patch.object(agent, "_release_claim"), patch.object(agent, "_run_cli_json") as create:
        agent._submit_one("hub", "token", "fake-cli", "user@example.invalid", request,
                          {}, {}, agent.Lock(), agent.Lock(), "agent")
    assert begin.call_args.args[-1]["params"] == params
    create.assert_not_called()


def _kling_finish_submission(agent, params, prompt="test prompt"):
    request = {**_submission_request(), "model": "kling_4_5_preview", "params": params, "prompt": prompt,
               "references": [{"file_path": "ref", "type": "image", "role": "@Image1"}]}
    with patch.object(agent, "_allowed_params", return_value={"resolution", "prompt_mode"}), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_begin_submission", return_value=True) as begin, \
         patch.object(agent, "_seedance_mode_for_refs", return_value=(params, None)) as first, \
         patch.object(agent, "_reference_mode_for_refs", return_value=(params, None)) as second, \
         patch.object(agent, "_run_cli_json", return_value=(["12345678-1234-1234-1234-123456789abc"], None)) as create, \
         patch.object(agent, "_anchor_tracked_safe"), patch.object(agent, "_fail") as fail:
        tracked = agent._submit_one("hub", "token", "fake-cli", "user@example.invalid", request,
                                    {"ref": "https://example.invalid/input.png"}, {}, agent.Lock(), agent.Lock(), "agent")
    fail.assert_not_called()
    first.assert_not_called()
    second.assert_not_called()
    return request, tracked, begin.call_args.args[-1], create.call_args.args


@pytest.mark.parametrize("extra", [{}, {"prompt_mode": "director", "duration": 3, "aspect_ratio": "16:9"}])
def test_kling_finish_only_sends_original_and_resolution(extra):
    agent = _load_agent()
    params = {"draft": False, "draft_job_id": "remote", "resolution": "1080p"}
    request, tracked, fingerprint, args = _kling_finish_submission(agent, {**params, **extra})
    assert args == ("fake-cli", "generate", "create", request["model"], "--draft_job_id", "remote", "--resolution", "1080p")
    assert fingerprint["params"] == params
    assert fingerprint["prompt_sha256"] == hashlib.sha256(request["prompt"].encode()).hexdigest()
    assert fingerprint["submitted_refs"] == fingerprint["arg_order"] == fingerprint["reference_roles"] == []
    with patch.object(agent, "_resolve_ref") as resolve:
        agent._resolve_refs_for("hub", "token", [request])
    resolve.assert_not_called()
    assert tracked["expected_image_inputs"] == 0


def test_kling_finish_empty_medias_is_not_a_missing_image():
    agent = _load_agent()
    params = {"draft": False, "draft_job_id": "remote", "resolution": "1080p"}
    request, tracked, fingerprint, _ = _kling_finish_submission(agent, params)
    job = {"id": tracked["job_id"], "status": "completed", "job_type": request["model"],
           "result_url": "https://example.invalid/done.mp4", "params": {**params, "medias": []}}
    with patch.object(agent, "_report_reconcile", return_value=(200, {"outcome": "applied", "asset_saved": True})) as report, \
         patch.object(agent, "_suppress_job"):
        assert agent._finalize_tracked_job("hub", "token", "fake-cli", tracked, job, detailed=True)
        assert "force_fail_reason" not in report.call_args.kwargs
    from app.repo.gen_requests import _reference_delivery_check
    assert _reference_delivery_check(fingerprint["submitted_refs"], job)["status"] == "matched"


def test_agent_rejects_conflicting_draft_options_before_submission():
    agent = _load_agent()
    request = {**_submission_request(), "model": "seedance_2_5",
               "params": {"draft": True, "draft_job_id": "remote-draft"}}
    with patch.object(agent, "_allowed_params", return_value=set()), \
         patch.object(agent, "_fail") as fail, \
         patch.object(agent, "_begin_submission") as begin, \
         patch.object(agent, "_run_cli_json") as create:
        assert agent._submit_one("http://hub", "token", "higgsfield", "user@example.com", request,
                                 {}, {}, agent.Lock(), agent.Lock(), "agent") is None
    fail.assert_called_once()
    begin.assert_not_called()
    create.assert_not_called()


@pytest.mark.parametrize("prompt, blocked", [
    ("a" * 30_000, False),            # 길어도 한도 안이면 그대로 제출한다
    ("a" * 40_000, True),             # 2026-10-07 실제 증상: [WinError 206] → '제출 여부 불명'
    ("\U0001F600" * 16_400, True),    # 이모지는 UTF-16 두 칸 — len() 으로는 16,400자라 안 걸린다
], ids=["within-limit", "over-limit", "emoji-utf16"])
def test_too_long_command_fails_before_submission_instead_of_recovery(prompt, blocked):
    """윈도우 명령줄 한도를 넘으면 CLI 가 시작도 못 한다 — 서버 허가·create 전에 일반 실패로 끝낸다."""
    agent = _load_agent()
    request = _submission_request()
    request["prompt"] = prompt
    job_id = "12345678-1234-1234-1234-123456789abc"
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=True) as begin, patch.object(
        agent, "_run_cli_json", return_value=([job_id], None)
    ) as create, patch.object(agent, "_outbox_add"), patch.object(
        agent, "_anchor_with_retry", return_value=True
    ), patch.object(agent, "_fail") as fail:
        result = agent._submit_one(
            "http://hub", "token-1", "higgsfield", "user@example.com", request,
            {}, {}, agent.Lock(), agent.Lock(), "agent-1",
        )

    if not blocked:
        assert result and result["job_id"] == job_id
        fail.assert_not_called()
        return
    assert result is None
    begin.assert_not_called()
    create.assert_not_called()
    fail.assert_called_once()
    assert fail.call_args.args[:3] == ("http://hub", "token-1", "request-1")
    assert "너무 깁니다" in fail.call_args.args[3]


@pytest.mark.parametrize("reported", [True, False])
@pytest.mark.parametrize("cli_error", [
    None, "CLI 타임아웃",
    "CLI 타임아웃(stderr): 11111111-2222-4333-8444-555555555555",
    "CLI JSON 파싱 실패(stderr): 11111111-2222-4333-8444-555555555555",
    "CLI 실패: Invalid media UUID — cmd: --input https://cdn.example.com/a?token=FAKE_QUERY",
])
def test_missing_job_id_after_create_is_quarantined_not_failed_or_retried(reported, cli_error):
    agent = _load_agent()
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=True), patch.object(
        agent, "_run_cli_json", return_value=(None, cli_error)
    ) as create, patch.object(
        agent, "_require_submission_recovery", return_value=reported
    ) as recovery, patch.object(agent, "_fail") as fail, patch.object(
        agent, "_outbox_add"
    ) as outbox:
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            _submission_request(),
            {},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result is None
    create.assert_called_once()
    recovery.assert_called_once_with(
        "http://hub", "token-1", "request-1",
        agent._sanitize_diagnostic(cli_error or "잡 id를 확인하지 못했습니다").strip()[:700],
    )
    fail.assert_not_called()
    outbox.assert_not_called()


@pytest.mark.parametrize("cli_error,invalidate_expected", [
    ("Invalid media UUID", True),
    ("CLI 실패: Error: You've reached your monthly workspace group credit limit. Ask your workspace admin to increase the group limit or wait until it resets. — cmd: generate create --mode omni_reference --input ref", False),
    ("CLI 실패: Insufficient credits — cmd: --mode omni_reference", False),
    ("CLI 실패: Not authenticated — cmd: --input ref", False),
    ("Permission denied for media upload", False),
    ("CLI 실패: Unknown error — cmd: --mode omni_reference", False),
])
def test_reference_cache_only_cleared_for_reference_errors_without_create_retry(cli_error, invalidate_expected):
    agent = _load_agent()
    request = _submission_request()
    request.update(
        {
            "model": "seedance_2_0",
            "references": [
                {"file_path": "ref-1", "type": "image", "role": "@image1"}
            ],
        }
    )
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_upload_for_media", return_value=({"id": "stale-id"}, True)), patch.object(
        agent, "_begin_submission", return_value=True
    ), patch.object(
        agent, "_run_cli_json", return_value=(None, cli_error)
    ) as create, patch.object(
        agent, "_invalidate_upload_cache"
    ) as invalidate, patch.object(
        agent, "_require_submission_recovery", return_value=True
    ) as recovery:
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            request,
            {"ref-1": r"C:\refs\input.png"},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result is None
    create.assert_called_once()
    if invalidate_expected:
        invalidate.assert_called_once()
        assert invalidate.call_args.args[1] == r"C:\refs\input.png"
    else:
        invalidate.assert_not_called()
    recovery.assert_called_once_with("http://hub", "token-1", "request-1", create.return_value[1])


@pytest.mark.parametrize("case", json.loads(
    (ROOT_DIR / "frontend/tests/fixtures/generationErrorCases.json").read_text(encoding="utf-8")
), ids=lambda case: case["name"])
def test_cli_error_guidance_matches_frontend_contract(case):
    agent = _load_agent()
    assert agent._classify_cli_error(case["error"]) == case["code"]
    assert agent._should_invalidate_reference_cache(case["error"]) == case["invalidate"]


def test_cli_guidance_is_bilingual_without_copying_raw_error(capsys):
    agent = _load_agent()
    agent._print_cli_issue("Insufficient credits — cmd: --prompt PRIVATE_PROMPT")
    shown = capsys.readouterr().out
    assert "크레딧 부족 / Insufficient credits" in shown
    assert "PRIVATE_PROMPT" not in shown
    assert "미제출" not in shown


def test_old_server_response_without_claim_phase_keeps_legacy_submission_compatible():
    agent = _load_agent()
    job_id = "12345678-1234-1234-1234-123456789abc"
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission") as begin, patch.object(
        agent, "_run_cli_json", return_value=([job_id], None)
    ), patch.object(agent, "_outbox_add"), patch.object(
        agent, "_anchor_with_retry", return_value=True
    ):
        result = agent._submit_one(
            "http://hub",
            "token-1",
            "higgsfield",
            "user@example.com",
            _submission_request(staged=False),
            {},
            {},
            agent.Lock(),
            agent.Lock(),
            "agent-1",
        )

    assert result and result["job_id"] == job_id
    begin.assert_not_called()


def test_agent_failure_report_url_encodes_reason_and_authenticates():
    agent = _load_agent()
    reason = "한글 실패 (입력 이미지 없음)"
    with patch.object(agent, "_http", return_value=(200, {})) as http:
        agent._fail("http://hub", "token-1", "request-1", reason)

    call = http.call_args
    assert call.args[0] == "POST"
    parsed = urlsplit(call.args[1])
    assert parsed.path == "/api/gen-requests/request-1/fail"
    assert parse_qs(parsed.query) == {"reason": [reason]}
    assert call.kwargs == {"token": "token-1"}


def test_agent_submission_stage_adapters_match_server_contract():
    agent = _load_agent()
    with patch.object(agent, "_http", return_value=(200, {"applied": True})) as http:
        assert agent._begin_submission(
            "http://hub", "token-1", "request-1", "agent-1"
        ) is True
        assert agent._release_claim(
            "http://hub", "token-1", "request-1", "agent-1"
        ) is True
        assert agent._require_submission_recovery(
            "http://hub", "token-1", "request-1"
        ) is True

    begin_call, release_call, recovery_call = http.call_args_list
    begin_url = urlsplit(begin_call.args[1])
    assert begin_url.path == "/api/gen-requests/request-1/begin-submission"
    assert parse_qs(begin_url.query) == {"agent_id": ["agent-1"], "capability": ["media-v2,audio-models-v1,video-voice-v1,kling-45-v2"]}
    release_url = urlsplit(release_call.args[1])
    assert release_url.path == "/api/gen-requests/request-1/release-claim"
    assert parse_qs(release_url.query) == {"agent_id": ["agent-1"]}
    assert urlsplit(recovery_call.args[1]).path == (
        "/api/gen-requests/request-1/recovery-required"
    )
    assert begin_call.kwargs == {"token": "token-1", "timeout": 15, "hf_email": "", "response_headers": {}}
    assert release_call.kwargs == {"token": "token-1"}
    assert recovery_call.kwargs == {"token": "token-1", "timeout": 15}


def test_recovery_probe_read_adapter_rejects_create_by_structure():
    agent = _load_agent()
    with patch.object(agent, "_cli_json") as cli_json:
        try:
            agent._read_generate_json("higgsfield", "create", "model")
        except ValueError as exc:
            assert "금지된" in str(exc)
        else:
            raise AssertionError("읽기 전용 조사에서 create가 허용됨")
    cli_json.assert_not_called()


def test_recovery_probe_uniquely_matches_and_anchors_without_create():
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(
        "nano-banana", "same prompt", {"seed": 7}, {"seed"}, []
    )
    request = {
        "id": "request-1",
        "fingerprint": fingerprint,
        "submission_token": "current",
        "submission_started_at": "2026-08-20 00:00:00",
        "recovery_required_at": "2026-08-20 00:05:00",
    }
    job = {
        "id": "job-found",
        "job_type": "nano-banana",
        "created_at": "2026-08-20T00:00:10Z",
        "params": {"prompt": "same prompt", "seed": 7},
    }
    with patch.object(
        agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
    ), patch.object(
        agent, "_read_generate_json", return_value=[job]
    ) as read_jobs, patch.object(
        agent, "_report_recovery_probe", return_value={
            "applied": True,
            "outcome": "unique",
            "candidate_count": 1,
            "job_id": "job-found",
        }
    ) as report, patch.object(
        agent, "_anchor", return_value=True
    ) as anchor:
        assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 1

    read_jobs.assert_called_once_with(
        "higgsfield", "list", "--size", "100", timeout=120
    )
    report.assert_called_once_with(
        "http://hub", "token-1", "request-1", "unique", 1, "job-found", submission_token="current"
    )
    anchor.assert_called_once_with(
        "http://hub", "token-1", "request-1", "job-found", verifying=True, from_probe=True, submission_token="current"
    )


def test_stale_probe_report_does_not_anchor():
    agent = _load_agent()
    request = {"id": "rid", "submission_token": "old"}
    stale = {"applied": False, "outcome": "stale", "candidate_count": 0, "job_id": None}
    with patch.object(agent, "_read_generate_json", return_value=[{"id": "job"}]), \
         patch.object(agent, "_matches_submission_fingerprint", return_value=True), \
         patch.object(agent, "_http", return_value=(200, stale)) as http, patch.object(agent, "_anchor") as anchor:
        assert agent.recovery_probe_pass("hub", "token", "fake", prefetched=(200, {"requests": [request]})) == 0
        assert http.call_args.kwargs["body"] == {
            "outcome": "unique", "candidate_count": 1, "job_id": "job", "submission_token": "old",
        }
        assert agent._report_recovery_probe("hub", "token", "rid", "unique", 1, "job", submission_token="old") is None
        anchor.assert_not_called()


def test_outbox_replay_preserves_create_provenance():
    agent = _load_agent()
    request = {"id": "rid", "submission_token": "current", "recovery_probe_status": "unique",
               "recovery_probe_job_id": "job"}
    with patch.object(agent, "_http", return_value=(200, {"applied": True})) as http, \
         patch.object(agent, "_outbox_load", return_value=[{"rid": "rid", "job_id": "job"}]), \
         patch.object(agent, "_outbox_remove") as remove:
        agent.replay_outbox("hub", "token", "me@example.com")
        remove.assert_called_once()
        assert "body" not in http.call_args.kwargs
        assert agent.recovery_probe_pass("hub", "token", "fake", prefetched=(200, {"requests": [request]})) == 1
        assert http.call_args.kwargs["body"] == {"from_probe": True, "submission_token": "current"}


def test_recovery_probe_keeps_multiple_matches_on_hold():
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(
        "nano-banana", "same prompt", {}, set(), []
    )
    request = {
        "id": "request-1",
        "fingerprint": fingerprint,
        "submission_started_at": "2026-08-20 00:00:00",
        "recovery_required_at": "2026-08-20 00:05:00",
    }
    jobs = [
        {
            "id": f"job-{index}",
            "job_type": "nano-banana",
            "created_at": f"2026-08-20T00:00:{index + 10:02d}Z",
            "params": {"prompt": "same prompt"},
        }
        for index in range(2)
    ]
    with patch.object(
        agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
    ), patch.object(
        agent, "_read_generate_json", return_value=jobs
    ), patch.object(
        agent, "_report_recovery_probe", return_value={
            "applied": True,
            "outcome": "multiple",
            "candidate_count": 2,
            "job_id": None,
        }
    ) as report, patch.object(agent, "_anchor") as anchor:
        assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 0

    report.assert_called_once_with(
        "http://hub", "token-1", "request-1", "multiple", 2, None, submission_token=None
    )
    anchor.assert_not_called()


def test_recovery_probe_retries_only_persisted_unique_job_without_listing():
    agent = _load_agent()
    request = {
        "id": "request-1",
        "fingerprint": {},
        "recovery_probe_status": "unique",
        "recovery_probe_job_id": "job-recorded",
    }
    with patch.object(
        agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
    ), patch.object(agent, "_read_generate_json") as read_jobs, patch.object(
        agent, "_anchor", return_value=True
    ) as anchor:
        assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 1

    read_jobs.assert_not_called()
    anchor.assert_called_once_with(
        "http://hub", "token-1", "request-1", "job-recorded", verifying=True, from_probe=True, submission_token=None
    )


def test_recovery_probe_reports_unreachable_not_absence_when_latest_window_is_full():
    """창이 꽉 찼고 그 창이 제출 구간을 못 덮으면 '없음'을 확정하지 않고 'unreachable'(후보 0)을 보고한다(2026-11-26) —
    종전엔 보고 없이 보류해 매 패스 CLI 목록을 다시 사고 같은 줄을 찍었다."""
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(
        "nano-banana", "missing prompt", {}, set(), []
    )
    request = {
        "id": "request-1",
        "fingerprint": fingerprint,
        "submission_started_at": "2026-08-20 00:00:00",
        "recovery_required_at": "2026-08-20 00:05:00",
    }
    jobs = [
        {
            "id": f"other-{index}",
            "job_type": "nano-banana",
            "created_at": "2026-08-20T00:00:10Z",
            "params": {"prompt": f"other prompt {index}"},
        }
        for index in range(100)
    ]
    with patch.object(
        agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
    ), patch.object(agent, "_read_generate_json", return_value=jobs), patch.object(
        agent,
        "_report_recovery_probe",
        return_value={"applied": True, "outcome": "unreachable", "candidate_count": 0},
    ) as report, patch.object(agent, "_anchor") as anchor:
        assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 0

    report.assert_called_once_with(
        "http://hub", "token-1", "request-1", "unreachable", 0, None, submission_token=None
    )
    anchor.assert_not_called()


def test_recovery_probe_holds_without_reporting_when_times_cannot_be_compared():
    """시각을 하나라도 못 읽으면 창 밖이라 단정하지 않고 지금처럼 보류한다(보고 없음) — 일부 잡만으로 창 경계를
    잡으면 실제보다 짧아 덮는데도 unreachable 이 될 수 있다(2026-11-26 합의 검토)."""
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(
        "nano-banana", "missing prompt", {}, set(), []
    )
    jobs = [
        {
            "id": f"other-{index}",
            "job_type": "nano-banana",
            "created_at": "2026-08-20T00:00:10Z" if index else None,  # 한 건의 시각을 못 읽음
            "params": {"prompt": f"other prompt {index}"},
        }
        for index in range(100)
    ]
    # 시각 없는 한 건 + 제출보다 오래된 한 건 — 창이 덮어 보여도 시각 없는 잡은 지문 대조에서 빠지므로 '없음'을
    # 확정하지 않는다(Codex 독립 리뷰 중간 반례).
    covering = [dict(jobs[0])] + [dict(job) for job in jobs[1:]]
    covering[-1]["created_at"] = "2026-08-19T00:00:00Z"
    for submitted, listed in (
        ("2026-08-20 00:00:00", jobs),
        (None, jobs[1:] + [jobs[1]]),
        ("2026-08-20 00:00:00", covering),
    ):
        request = {
            "id": "request-1",
            "fingerprint": fingerprint,
            "submission_started_at": submitted,
            "recovery_required_at": "2026-08-20 00:05:00",
        }
        with patch.object(
            agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
        ), patch.object(agent, "_read_generate_json", return_value=listed), patch.object(
            agent, "_report_recovery_probe"
        ) as report:
            assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 0
        report.assert_not_called()


def test_suppressed_result_is_still_sent_to_library_ingest():
    agent = _load_agent()
    job = {
        "id": "job-invalid",
        "status": "completed",
        "job_type": "nano-banana",
        "created_at": "2026-08-20T00:00:10Z",
        "params": {"prompt": "paid result"},
    }
    cli_results = [
        [job],
        {"email": "user@example.com"},
        [],
        [],
    ]
    with patch.object(agent, "_cli_json", side_effect=cli_results), patch.object(
        agent, "_job_ids_to_sync", return_value={"job-invalid"}
    ), patch.object(agent, "_cached_models", return_value=[]), patch.object(
        agent, "_load_suppressed", return_value={"job-invalid"}
    ), patch.object(agent, "_dominant_uid", return_value="u-me"), patch.object(
        agent,
        "_http",
        return_value=(
            200,
            {
                "inserted": 1,
                "updated": 0,
                "unchanged": 0,
                "skipped": 0,
                "errors": 0,
                "linked_uid": "u-me",
            },
        ),
    ) as http:
        agent.push_once("http://hub", "token-1", "higgsfield", 100)

    ingest_call = http.call_args
    assert ingest_call.args[:2] == ("POST", "http://hub/api/ingest")
    assert ingest_call.kwargs["body"]["jobs"] == [job]


@pytest.mark.parametrize("detail", [
    "creator_uid_link_conflict", "creator_uid_link_reserved", "account identity mismatch",
])
@pytest.mark.parametrize("body_format", ["dict", "json", "text"])
@pytest.mark.parametrize("allow_relogin", [True, False])
def test_push_once_ingest_409_guidance(detail, body_format, allow_relogin, capsys):
    agent = _load_agent()
    body = {"detail": detail, "email": "user@example.com", "creator_uid": "user_private_uid"}
    if body_format == "json":
        body = json.dumps(body)
    elif body_format == "text":
        body = detail
    with patch.object(agent, "_cli_json", return_value=[]), patch.object(
        agent, "_job_ids_to_sync", return_value=set()
    ), patch.object(
        agent, "_cycle_collect_account_status", return_value=({"email": "user@example.com"}, None)
    ), patch.object(agent, "_load_txn_marks", return_value={}), patch.object(
        agent, "_collect_workspace_transactions", return_value=([], {})
    ), patch.object(agent, "_cached_models", return_value=[]), patch.object(
        agent, "_load_suppressed", return_value=set()
    ), patch.object(agent, "_http", return_value=(409, body)) as http, patch.object(
        agent, "offer_cli_relogin", return_value=False
    ) as relogin, patch.object(agent, "_save_txn_marks") as save_marks:
        agent.push_once("http://hub", "token-1", "higgsfield", 100, _allow_relogin=allow_relogin)

    output = capsys.readouterr().out
    http.assert_called_once()
    save_marks.assert_not_called()
    assert output.count("[보류]") == 1
    if detail.startswith("creator_uid_link_"):
        relogin.assert_not_called()
        assert "관리자에게 문의하세요(재로그인으로는 풀리지 않습니다)" in output
        assert "이미 다른 MV Hub 계정에 연결" in output
        assert f"(코드: {detail})" in output
        assert "user@example.com" not in output
        assert "user_private_uid" not in output
        assert "올바른 계정으로 허브에 로그인" not in output
    else:
        if allow_relogin:
            relogin.assert_called_once_with("higgsfield", detail)
        else:
            relogin.assert_not_called()
        assert f"[보류] 적재 실패(status=409): {detail}" in output
        assert "올바른 계정으로 허브에 로그인" in output


def test_submission_stage_adapters_retry_only_transient_response_loss():
    agent = _load_agent()
    with patch.object(
        agent,
        "_http",
        side_effect=[(0, "timeout"), (503, "restart"), (200, {"applied": True})],
    ) as http:
        assert agent._begin_submission(
            "http://hub", "token-1", "request-1", "agent-1"
        ) is True
    assert http.call_count == 3

    with patch.object(agent, "_http", return_value=(409, "lost lease")) as http:
        assert agent._begin_submission(
            "http://hub", "token-1", "request-1", "agent-1"
        ) is False
    http.assert_called_once()


def test_agent_anchor_and_reconcile_payloads_match_server_contract():
    agent = _load_agent()
    job = {"id": "job-1", "status": "done"}
    with patch.object(agent, "_http", return_value=(200, {})) as http:
        assert agent._anchor(
            "http://hub", "token-1", "request-1", "job-1", verifying=True
        )
        reconcile_status = agent._reconcile(
            "http://hub",
            "token-1",
            "request-1",
            job,
            force_fail_reason="레퍼런스 미부착",
        )

    assert reconcile_status == 200
    anchor_call, reconcile_call = http.call_args_list
    anchor_url = urlsplit(anchor_call.args[1])
    assert anchor_url.path == "/api/gen-requests/request-1/anchor"
    assert parse_qs(anchor_url.query) == {"job_id": ["job-1"], "verifying": ["true"]}
    assert anchor_call.kwargs == {"token": "token-1"}

    reconcile_url = urlsplit(reconcile_call.args[1])
    assert reconcile_url.path == "/api/gen-requests/request-1/reconcile"
    assert parse_qs(reconcile_url.query) == {"force_fail_reason": ["레퍼런스 미부착"]}
    assert reconcile_call.kwargs == {"token": "token-1", "body": {"job": job}}


def test_agent_anchor_keeps_outbox_when_server_rejects_a_live_request():
    # 서버가 applied=False + 살아있는 요청 상태를 주면 앵커는 실패로 취급해 outbox 에
    # 남겨 재전송해야 한다 — 예전엔 빈 200 만 보고 성공 처리해 유료 잡의 앵커가 유실됐다.
    agent = _load_agent()
    with patch.object(
        agent,
        "_http",
        return_value=(200, {"ok": True, "applied": False, "request_status": "submitting"}),
    ):
        assert agent._anchor("http://hub", "token-1", "request-1", "job-1") is False


def test_agent_anchor_drops_outbox_when_request_is_terminal_or_missing():
    agent = _load_agent()
    for status in ("done", "canceled", "failed", "missing"):
        with patch.object(
            agent,
            "_http",
            return_value=(200, {"ok": True, "applied": False, "request_status": status}),
        ):
            assert agent._anchor("http://hub", "token-1", "request-1", "job-1") is True
    # applied=True·구서버(빈 200)도 성공.
    for body in ({"ok": True, "applied": True}, {}):
        with patch.object(agent, "_http", return_value=(200, body)):
            assert agent._anchor("http://hub", "token-1", "request-1", "job-1") is True


def test_reconcile_pass_reads_candidates_and_reports_authoritative_job():
    agent = _load_agent()
    candidate = {"rid": "request-1", "gen_id": "gen-1", "job_id": "job-1"}
    http = MagicMock(
        side_effect=[
            (200, {"candidates": [candidate]}),
            (200, {"ok": True, "applied": True, "status": "done"}),
        ]
    )
    with patch.object(agent, "replay_outbox") as replay, patch.object(
        agent, "_http", http
    ), patch.object(
        agent, "_cli_json", return_value={"id": "job-1", "status": "done"}
    ) as cli_json:
        agent.reconcile_pass(
            "http://hub", "token-1", "higgsfield", account_email="user@example.com"
        )

    # outbox 재전송도 패스 예산을 나눠 받는다(2026-09-12) — 인자 수가 아니라
    # '올바른 서버·토큰·계정으로 한 번 부른다' 가 계약이다.
    replay.assert_called_once()
    assert replay.call_args.args[:3] == ("http://hub", "token-1", "user@example.com")
    # 재조정 조회에도 같은 상한이 걸린다(2026-09-12). 후보는 최대 200건인데 종전엔
    # 건당 120초라 순차 누적으로 한 패스가 끝없이 늘어질 수 있었다.
    assert cli_json.call_count == 1
    assert cli_json.call_args.args == ("higgsfield", "generate", "get", "job-1")
    assert 0 < cli_json.call_args.kwargs["timeout"] <= agent._DIRECT_CHECK_TIMEOUT_SECONDS
    assert set(cli_json.call_args.kwargs) == {"timeout"}
    assert http.call_args_list[0].args == (
        "GET",
        "http://hub/api/gen-requests/reconcile-candidates",
    )
    assert http.call_args_list[0].kwargs == {"token": "token-1"}
    assert http.call_args_list[1].args == (
        "POST",
        "http://hub/api/gen-requests/request-1/reconcile",
    )
    assert http.call_args_list[1].kwargs == {
        "token": "token-1",
        "body": {"job": {"id": "job-1", "status": "done"}},
    }


def test_list_waiting_but_direct_get_completed_finishes_after_server_ack():
    """이번 장애 재현: 목록의 오래된 waiting보다 개별 get 완료 결과를 우선한다."""
    agent = _load_agent()
    active = {
        "job-1": {
            "rid": "request-1",
            "job_id": "job-1",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
    }
    detailed = {
        "id": "job-1",
        "status": "completed",
        "result_url": "https://cdn.example/result.mp4",
    }
    with patch.object(
        agent, "_run_cli_json", return_value=(detailed, None)
    ), patch.object(
        agent,
        "_report_reconcile",
        return_value=(200, {"outcome": "applied", "asset_saved": True}),
    ):
        assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 1
    assert active == {}


def test_http_200_not_ready_never_removes_paid_job_from_tracking():
    agent = _load_agent()
    active = {
        "job-1": {
            "rid": "request-1",
            "job_id": "job-1",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
    }
    detailed = {
        "id": "job-1",
        "status": "completed",
        "result_url": "https://cdn.example/result.png",
    }
    with patch.object(agent, "_run_cli_json", return_value=(detailed, None)), patch.object(
        agent,
        "_report_reconcile",
        return_value=(200, {"outcome": "not_ready", "asset_saved": False}),
    ):
        assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 0
    assert list(active) == ["job-1"]


def test_completed_without_result_url_is_sanitized_and_kept_for_recheck():
    agent = _load_agent()
    active = {
        "job-1": {
            "rid": "request-1",
            "job_id": "job-1",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
    }
    detailed = {"id": "job-1", "status": "completed", "result_url": "not-a-url"}
    with patch.object(agent, "_run_cli_json", return_value=(detailed, None)), patch.object(
        agent,
        "_report_reconcile",
        return_value=(200, {"outcome": "not_ready", "asset_saved": False}),
    ) as report:
        assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 0
    assert report.call_args.args[3]["result_url"] is None
    assert list(active) == ["job-1"]


def test_unknown_provider_status_and_network_failure_are_non_terminal():
    agent = _load_agent()
    base = {
        "rid": "request-1",
        "job_id": "job-1",
        "expected_image_inputs": 0,
        "deadline": float("inf"),
        "next_direct_check": 0.0,
    }
    active = {"job-1": dict(base)}
    with patch.object(
        agent,
        "_run_cli_json",
        return_value=({"id": "job-1", "status": "brand_new_provider_state"}, None),
    ), patch.object(
        agent, "_report_reconcile", return_value=(200, {"outcome": "not_ready"})
    ) as report:
        assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 0
    report.assert_called_once()
    assert list(active) == ["job-1"]

    active["job-1"]["next_direct_check"] = 0.0
    with patch.object(
        agent, "_run_cli_json", return_value=(None, "timeout")
    ), patch.object(agent, "_fail") as fail:
        assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 0
    fail.assert_not_called()
    assert list(active) == ["job-1"]


def test_poll_cli_failure_logs_a_bounded_detail_without_reporting_or_finishing(capsys):
    agent = _load_agent()
    active = {
        "job-1": {
            "rid": "request-1", "job_id": "job-1", "deadline": float("inf"),
            "next_direct_check": 0.0,
        },
    }
    result = subprocess.CompletedProcess(
        [], 1,
        stdout='{"prompt":"private prompt","error":"quota exceeded"}\n' + "x" * 600,
        stderr="warning\n",
    )
    with patch.object(agent, "_run_with_tree_kill", return_value=result), patch.object(
        agent, "_http"
    ) as http, patch.object(agent, "_fail") as fail, patch.object(
        agent.time, "monotonic", return_value=100.0
    ):
        assert agent._poll_active_jobs("http://hub", "token", "hf", active) == 0
    lines = capsys.readouterr().out.splitlines()
    delay = int(agent._DIRECT_CHECK_RETRY_SECONDS)  # 실패 재시도는 정상 확인 간격과 따로(30초 바탕, 2026-11-07 속도 점검 2-A)
    assert lines[0] == f"  ⚠ 상태 조회 실패(job-1) — {delay}초 뒤 재시도"
    assert len(lines) == 2
    assert lines[1].startswith("    CLI 실패: warning ")
    assert len(lines[1]) == 304  # 들여쓰기 4칸 + 상세 300자
    assert "quota exceeded" in lines[1]
    assert "private prompt" not in lines[1]
    http.assert_not_called()
    fail.assert_not_called()
    assert list(active) == ["job-1"]
    assert active["job-1"]["check_failures"] == 1
    assert active["job-1"]["next_direct_check"] == 100.0 + delay


def test_sixty_four_jobs_are_direct_checked_in_fair_bounded_batches():
    agent = _load_agent()
    active = {
        f"job-{index:02d}": {
            "rid": f"request-{index:02d}",
            "job_id": f"job-{index:02d}",
            "expected_image_inputs": 0,
            "deadline": float("inf"),
            "next_direct_check": 0.0,
        }
        for index in range(64)
    }
    checked: list[str] = []

    def direct_get(_cli, _generate, _get, job_id, **_kwargs):
        checked.append(job_id)
        return {"id": job_id, "status": "running"}, None

    with patch.object(agent, "_run_cli_json", side_effect=direct_get), patch.object(
        agent, "_report_reconcile", return_value=(200, {"outcome": "not_ready"})
    ):
        for _ in range(8):
            assert agent._poll_active_jobs("http://hub", "token", "higgsfield", active) == 0

    assert len(checked) == 64
    assert len(set(checked)) == 64
    assert len(active) == 64


def test_agent_sqlite_state_is_isolated_by_server_and_account(tmp_path):
    with patch.dict(os.environ, {"LOCALAPPDATA": str(tmp_path)}):
        agent = _load_agent()
        agent._outbox_add("http://server-a", "a@example.com", "r-a", "job-a")
        agent._outbox_add("http://server-a", "b@example.com", "r-b", "job-b")
        agent._outbox_add("http://server-b", "a@example.com", "r-c", "job-c")

        assert agent._outbox_load("http://server-a", "a@example.com") == [
            {"rid": "r-a", "job_id": "job-a"}
        ]
        assert agent._outbox_load("http://server-a", "b@example.com") == [
            {"rid": "r-b", "job_id": "job-b"}
        ]
        assert agent._outbox_load("http://server-b", "a@example.com") == [
            {"rid": "r-c", "job_id": "job-c"}
        ]

        tracked = {
            "rid": "r-a",
            "job_id": "job-a",
            "expected_image_inputs": 0,
            "provider_status": "running",
            "check_failures": 0,
            "next_direct_check": 0.0,
            "deadline": float("inf"),
        }
        # 무한 deadline은 SQLite에 넣을 수는 있지만 복원 산술이 무한이 되므로 실사용 값으로 검증한다.
        tracked["deadline"] = agent.time.monotonic() + 3600
        agent._tracked_save("http://server-a", "a@example.com", tracked)
        assert set(agent._tracked_load("http://server-a", "a@example.com")) == {"job-a"}
        assert agent._tracked_load("http://server-a", "b@example.com") == {}


def test_collect_account_status_omits_workspaces_key_on_cli_failure():
    """workspace list 실패(비-list)면 workspaces 키 자체를 넣지 않는다 — 빈 배열 []는 서버의
    '불완전 보고 보존' 가드를 통과해 그 계정 멤버십 전체를 unavailable 로 밀어버린다."""
    agent = _load_agent()

    def fake_cli_json(cli, *args, **kwargs):
        if args[:2] == ("account", "status"):
            return {"email": "a@example.com"}
        return None  # workspace list 실패

    with patch.object(agent, "_cli_json", side_effect=fake_cli_json), patch.object(
        agent, "_cached_cli_version", return_value="1.1.23"
    ):
        acct, workspace = agent._collect_account_status("hf")
    assert "workspaces" not in acct
    assert workspace == {"scope": "unknown", "id": None, "name": None}


def test_report_account_status_posts_empty_jobs_and_survives_failures():
    """경량 상태 보고: jobs=[] 로 account_status 만 올리고, 409·예외 모두 False 로 삼킨다
    (상주 루프가 짧은 백오프로 재시도 — 이벤트 처리를 죽이지 않는 계약)."""
    agent = _load_agent()
    calls = {}

    def fake_http(method, url, token=None, body=None, **kwargs):
        calls["url"], calls["body"] = url, body
        return 200, {}

    ok_status = ({"email": "a@example.com", "workspaces": []}, None)
    with patch.object(agent, "_collect_account_status", return_value=ok_status), patch.object(
        agent, "_http", side_effect=fake_http
    ):
        assert agent._report_account_status("http://hub", "tok", "hf") is True
    assert calls["url"].endswith("/api/ingest")
    assert calls["body"]["jobs"] == []
    assert calls["body"]["account_status"] == ok_status[0]

    with patch.object(agent, "_collect_account_status", return_value=ok_status), patch.object(
        agent, "_http", return_value=(409, {"detail": "mismatch"})
    ):
        assert agent._report_account_status("http://hub", "tok", "hf") is False
    with patch.object(agent, "_collect_account_status", side_effect=OSError("boom")):
        assert agent._report_account_status("http://hub", "tok", "hf") is False


def test_recovery_probe_confirms_absence_when_full_window_covers_submission():
    """창이 포화(100건)여도 창의 가장 오래된 잡이 제출 시각 이전이면 '없음'을 확정한다 —
    이력이 늘 100건 이상인 계정에서 no_match 가 영구 보류돼 복구 카드가 안 풀리던 회귀 방지."""
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(
        "nano-banana", "missing prompt", {}, set(), []
    )
    request = {
        "id": "request-1",
        "fingerprint": fingerprint,
        "submission_started_at": "2026-08-20 12:00:00",
        "recovery_required_at": "2026-08-20 12:05:00",
    }
    jobs = [
        {
            "id": f"other-{index}",
            "job_type": "nano-banana",
            "created_at": "2026-08-19T00:00:00Z",  # 전부 제출 이전 → 창이 제출 구간을 포함
            "params": {"prompt": f"other prompt {index}"},
        }
        for index in range(100)
    ]
    with patch.object(
        agent, "_list_recovery_probes", return_value=(200, {"requests": [request]})
    ), patch.object(agent, "_read_generate_json", return_value=jobs), patch.object(
        agent,
        "_report_recovery_probe",
        return_value={"applied": True, "outcome": "no_match", "candidate_count": 0},
    ) as report, patch.object(agent, "_anchor") as anchor:
        assert agent.recovery_probe_pass("http://hub", "token-1", "higgsfield") == 0

    report.assert_called_once_with(
        "http://hub", "token-1", "request-1", "no_match", 0, None, submission_token=None
    )
    anchor.assert_not_called()


def test_test_dev_moves_off_windows_excluded_port_ranges():
    # 5173 이 Windows 예약 범위(예: Hyper-V 5141-5240)에 들어가면 listen 이 EACCES 로 죽는다 —
    # 런처는 포트를 확정하기 전에 pick_dev_port.ps1 로 빈 후보(3173, 3174, ...)로 옮겨야 한다.
    launcher = (ROOT_DIR / "test_dev.bat").read_text(encoding="utf-8")
    picker = ROOT_DIR / "tools" / "pick_dev_port.ps1"
    assert picker.exists()
    pick = launcher.index(r'tools\pick_dev_port.ps1" -Preferred %FRONTEND_PORT%')  # REM 설명이 아니라 실제 호출
    assert launcher.index('if not defined FRONTEND_PORT set "FRONTEND_PORT=5173"') < pick
    assert pick < launcher.index('set "FRONTEND_URL=http://127.0.0.1:%FRONTEND_PORT%"')
    assert pick < launcher.index('set "MVHUB_DEV_FRONTEND_PORT=%FRONTEND_PORT%"')
    if sys.platform != "win32":
        return

    def pick_port(ranges: str, preferred: int = 5173) -> str:
        proc = subprocess.run(
            [
                "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-File", str(picker), "-Preferred", str(preferred), "-Ranges", ranges,
            ],
            capture_output=True, text=True, timeout=60,
        )
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.strip()

    assert pick_port("1-2") == "5173"  # 예약 안 됨 → 원하는 포트 그대로
    assert pick_port("5141-5240") == "3173"  # 5173 예약 → 첫 후보
    assert pick_port("5141-5240,3173-3174") == "3175"  # 후보도 예약 → 다음 후보


def test_seedance_mode_follows_references_before_submit():
    """힉스필드 잡 기록(generate list)엔 mode 가 없어 재생성·레시피·모델 카드가 복사한 params 는 mode 가 빈다
    (2026-09-09 실측). CLI 기본 t2v 는 레퍼런스를 거부하므로 제출 직전에 레퍼런스 유무로 맞춘다."""
    agent = _load_agent()
    enum = {"t2v", "omni_reference", "video_edit", "video_extension"}
    ref = {"file_path": "https://cdn.example/a.png", "type": "image", "role": "@image1"}
    # 비었거나 t2v + 레퍼런스 → omni_reference (원본 dict 는 건드리지 않는다)
    src = {"duration": 12}
    fixed, note = agent._seedance_mode_for_refs("seedance_2_5", src, [ref], enum)
    assert fixed == {"duration": 12, "mode": "omni_reference"} and note
    assert src == {"duration": 12}
    fixed, _ = agent._seedance_mode_for_refs("seedance_2_5", {"mode": "t2v"}, [ref], enum)
    assert fixed["mode"] == "omni_reference"
    # 레퍼런스 없는 omni_reference → t2v
    fixed, _ = agent._seedance_mode_for_refs("seedance_2_5", {"mode": "omni_reference"}, [], enum)
    assert fixed["mode"] == "t2v"
    # 사용자가 고른 video_edit/video_extension 은 그대로. 시작 프레임만 있어도 omni 입력이다.
    same, note = agent._seedance_mode_for_refs("seedance_2_5", {"mode": "video_extension"}, [ref], enum)
    assert same["mode"] == "video_extension" and note is None
    start = {"file_path": "https://cdn.example/s.png", "type": "image", "role": "@start"}
    same, _ = agent._seedance_mode_for_refs("seedance_2_5", {}, [start], enum)
    assert same["mode"] == "omni_reference"
    # mode enum 에 omni_reference 가 없는 모델(seedance_2_0 fast 등)·비 seedance 는 손대지 않는다.
    same, _ = agent._seedance_mode_for_refs("seedance_2_0", {"mode": "fast"}, [ref], {"fast", "standard"})
    assert same == {"mode": "fast"}
    same, _ = agent._seedance_mode_for_refs("gpt_image_2", {}, [ref], enum)
    assert same == {}


def test_reference_mode_follows_references_for_kling_and_gemini():
    """Kling 4.0·Flash·Gemini Omni 는 text-to-video 에 참조를 붙이면 거절된다(2026-11-19 generate cost 실측).
    레퍼런스 유무로 제출 직전에 mode 를 맞추되, 사용자가 고른 edit·extend·video-edit 는 두고
    두 모드가 enum 에 없는 모델은 손대지 않는다."""
    agent = _load_agent()
    enum = {"text-to-video", "image-to-video", "reference-to-video", "video-edit"}
    ref = {"file_path": "https://cdn.example/a.png", "type": "image", "role": "@image1"}
    src = {"duration": 4}
    fixed, note = agent._reference_mode_for_refs(src, [ref], enum)
    assert fixed == {"duration": 4, "mode": "reference-to-video"} and note and src == {"duration": 4}
    for mode in ("text-to-video", "image-to-video", ""):
        assert agent._reference_mode_for_refs({"mode": mode}, [ref], enum)[0]["mode"] == "reference-to-video"
    # 레퍼런스가 없으면 text-to-video (Gemini 는 mode 가 필수라 비어 있어도 채운다)
    for mode in (None, "reference-to-video", "image-to-video"):
        params = {} if mode is None else {"mode": mode}
        assert agent._reference_mode_for_refs(params, [], enum)[0]["mode"] == "text-to-video"
    # 사용자가 고른 수정·이어붙이기 모드는 그대로
    edit_enum = enum | {"edit", "extend"}
    for mode in ("video-edit", "edit", "extend"):
        same, note = agent._reference_mode_for_refs({"mode": mode}, [ref], edit_enum)
        assert same["mode"] == mode and note is None
    # 파일 경로가 없는 껍데기 레퍼런스는 레퍼런스로 세지 않는다
    assert agent._reference_mode_for_refs({"mode": "text-to-video"}, [{"type": "image"}], enum)[1] is None
    # 두 모드가 enum 에 없는 모델(Seedance·kling_video_edit·이미지 모델)은 손대지 않는다
    for other in (set(), {"t2v", "omni_reference"}, {"pro", "std"}):
        same, note = agent._reference_mode_for_refs({"mode": "pro"}, [ref], other)
        assert same == {"mode": "pro"} and note is None


@pytest.mark.parametrize("refs, mode_in, mode_out", [
    ([{"file_path": "https://cdn.example/a.png", "type": "image", "role": "@Image1"}], "text-to-video", "reference-to-video"),
    ([], "reference-to-video", "text-to-video"),
])
def test_submit_one_sets_kling_mode_from_references_before_submission(refs, mode_in, mode_out):
    """제출 경로에서도 보정값이 제출 지문에 실린다(참조가 있으면 reference-to-video)."""
    agent = _load_agent()
    request = {**_submission_request(), "model": "kling4_0", "params": {"mode": mode_in, "duration": 4}, "references": refs}
    enum = {"text-to-video", "image-to-video", "reference-to-video", "video-edit"}
    cache = {ref["file_path"]: ref["file_path"] for ref in refs}
    with patch.object(agent, "_allowed_params", return_value={"mode", "duration"}), \
         patch.object(agent, "_param_enum", return_value=enum), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_begin_submission", return_value=False) as begin, \
         patch.object(agent, "_release_claim", return_value=True), \
         patch.object(agent, "_run_cli_json") as create:
        agent._submit_one("http://hub", "token", "higgsfield", "user@example.com", request,
                          cache, {}, agent.Lock(), agent.Lock(), "agent")
    create.assert_not_called()
    assert begin.call_args.args[-1]["params"]["mode"] == mode_out


def test_reference_rule_error_blocks_combinations_the_cli_rejects():
    """CLI 가 제출 때 거절하는 참조 조합(2026-11-19 generate cost 실측)을 제출 전에 막는다 — Kling·Gemini 오디오 참조 없음,
    MiniMax 오디오는 이미지·영상과 함께, Gemini 참조·이어붙이기는 10초까지(edit 은 15초까지)."""
    agent = _load_agent()
    image = {"file_path": "a.png", "type": "image", "role": "@Image1"}
    audio = {"file_path": "a.mp3", "type": "audio", "role": "@Audio1"}
    video = {"file_path": "a.mp4", "type": "video", "role": "@Video1"}
    for model in ("kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2"):
        assert agent._reference_rule_error(model, {}, [image, audio])
    for model in ("minimax_h3", "minimax_h3_max"):
        assert agent._reference_rule_error(model, {}, [audio])
        assert agent._reference_rule_error(model, {}, [image, audio]) is None
        assert agent._reference_rule_error(model, {}, [video, audio]) is None
    for model in ("wan3_0", "seedance_2_5"):
        assert agent._reference_rule_error(model, {}, [audio]) is None
    gemini = "gemini_omni_flash_1_2"
    assert agent._reference_rule_error(gemini, {"mode": "reference-to-video", "duration": 11}, [image])
    assert agent._reference_rule_error(gemini, {"mode": "reference-to-video", "duration": 10}, [image]) is None
    assert agent._reference_rule_error(gemini, {"mode": "extend", "duration": 15}, [video])
    assert agent._reference_rule_error(gemini, {"mode": "edit", "duration": 15}, [video]) is None
    assert agent._reference_rule_error(gemini, {"mode": "text-to-video", "duration": 15}, []) is None
    assert agent._reference_rule_error("kling4_0", {"mode": "reference-to-video", "duration": 30}, [image]) is None
    # MAGI-2(2026-11-27 CLI 규칙): 시작 프레임은 다른 참조와 못 섞는다 · 끝 프레임은 시작과 함께
    start = {"file_path": "s.png", "type": "image", "role": "@Start"}
    end = {"file_path": "e.png", "type": "image", "role": "@End"}
    assert agent._reference_rule_error("magi_2", {}, [start, image])
    assert agent._reference_rule_error("magi_2", {}, [end])
    assert agent._reference_rule_error("magi_2", {}, [start, end]) is None
    assert agent._reference_rule_error("magi_2", {}, [image, video, audio]) is None
    # Happy Wan·Prime(2026-12-08 견적·힉스필드 설명): 끝 프레임 단독은 된다 · 프레임과 참조는 못 섞는다
    for model in ("happy_wan", "happy_wan_prime"):
        assert agent._reference_rule_error(model, {}, [end]) is None
        assert agent._reference_rule_error(model, {}, [start, end]) is None
        assert agent._reference_rule_error(model, {}, [image, video, audio]) is None
        assert agent._reference_rule_error(model, {}, [start, image])
        assert agent._reference_rule_error(model, {}, [end, audio])
    # Kling 4.5 Preview(2026-12-18 힉스필드 설명·견적): 참고 이미지 여러 장 · 프레임과 못 섞음 · 끝 프레임 단독 가능 · 영상·오디오 없음
    k45 = "kling_4_5_preview"
    for ok in ([start], [end], [start, end], [image], [image, {**image, "file_path": "b.png"}], []):
        assert agent._reference_rule_error(k45, {}, ok) is None, ok
    for bad in ([start, image], [image, end]):
        assert "다른 레퍼런스와 함께 쓸 수 없습니다" in agent._reference_rule_error(k45, {}, bad), bad
    for bad in ([video], [image, audio]):
        assert "영상·오디오 레퍼런스를 받지 않습니다" in agent._reference_rule_error(k45, {}, bad), bad
    # 배포 1218d 리뷰 B-05 — 시작·끝 프레임은 한 장씩(끝 단독은 위에서 허용 그대로)
    for bad in ([start, {**start, "file_path": "b.png"}], [end, {**end, "file_path": "b.png"}], [start, end, {**end, "file_path": "b.png"}]):
        assert "한 장씩만" in agent._reference_rule_error(k45, {}, bad), bad


def test_reference_count_error_follows_the_measured_per_model_limits():
    """2026-11-19 실측: 개수 한도를 넘으면 CLI·힉스필드가 제출 허가 뒤에 거절해 '확인 필요' 기록이 남는다 — 제출 전에 막는다. 시작·끝 프레임은 이미지로 센다."""
    agent = _load_agent()
    def refs(image=0, video=0, audio=0, start=0, end=0):
        out = [{"file_path": f"i{n}", "type": "image", "role": f"@Image{n + 1}"} for n in range(image)]
        out += [{"file_path": "s", "type": "image", "role": "@Start"}] * start + [{"file_path": "e", "type": "image", "role": "@End"}] * end
        out += [{"file_path": f"v{n}", "type": "video", "role": f"@Video{n + 1}"} for n in range(video)]
        out += [{"file_path": f"a{n}", "type": "audio", "role": f"@Audio{n + 1}"} for n in range(audio)]
        return out
    cases = [
        ("kling4_0", refs(image=10), False), ("kling4_0", refs(image=10, start=1), True), ("kling4_0", refs(video=6), True),
        ("kling_4_0_flash", refs(image=9, start=1), False), ("gemini_omni_flash_1_2", refs(image=8), True), ("gemini_omni_flash_1_2", refs(video=3), False),
        ("wan3_0", refs(image=11), True), ("wan3_0_prime", refs(video=5), False), ("wan3_0", refs(audio=3, image=1), False),
        ("minimax_h3", refs(image=10), True), ("minimax_h3_max", refs(video=4), True), ("minimax_h3_max", refs(image=9, video=3, audio=3), True),
        ("minimax_h3_max", refs(image=1, audio=4), True),
        ("seedance_2_0", refs(image=9), False), ("seedance_2_0_mini", refs(image=8, start=1, end=1), True), ("seedance_2_0", refs(video=4), True),
        ("seedance_2_5", refs(image=30), False), ("seedance_2_5", refs(image=31), True),
        ("nano_banana_pro", refs(image=14), False), ("nano_banana_2_lite", refs(image=15), True),
        ("nano_banana_3", refs(image=14, video=10), False), ("nano_banana_3", refs(image=15), True), ("nano_banana_3", refs(video=11), True),
        ("seedream_5_5", refs(image=11), True), ("seedream_v5_lite", refs(image=16), False), ("gpt_image_2_6", refs(image=16), False),
        ("magi_2", refs(image=10, video=5, audio=5), False), ("magi_2", refs(image=11), True), ("magi_2", refs(audio=6, image=1), True),
        ("happy_wan", refs(image=50, video=10, audio=10), False), ("happy_wan", refs(image=51), True),
        ("happy_wan_prime", refs(video=11), True), ("happy_wan_prime", refs(audio=11, image=1), True),
        ("kling_4_5_preview", refs(image=10), False), ("kling_4_5_preview", refs(image=11), True),
        # Muse 2.0(2026-12-18 힉스필드 설명 값) — 화면 REF_COUNT_LIMITS 와 같다
        ("muse_image_2_0", refs(image=10), False), ("muse_image_2_0", refs(image=11), True),
        ("muse_video_2_0", refs(image=20, video=5, audio=5), False), ("muse_video_2_0", refs(image=21), True),
        ("muse_video_2_0", refs(video=6), True), ("muse_video_2_0", refs(audio=6, image=1), True),
        # 2026-12-29 견적: 2.6 이미지 31·합계 51, Flash 이미지 11·영상 6, MAGI-2.5 영상 11 을 거부
        ("seedance_2_6", refs(image=30, video=10, audio=10), False), ("seedance_2_6", refs(image=31), True), ("seedance_2_6", refs(video=11), True),
        ("seedance_2_6_flash", refs(image=10, video=5, audio=5), False), ("seedance_2_6_flash", refs(image=11), True),
        ("seedance_2_6_flash", refs(video=6), True), ("seedance_2_6_flash", refs(audio=6), True),
        ("magi_2_5", refs(image=50, video=10, audio=10), False), ("magi_2_5", refs(video=11), True),
        ("magi_2_5", refs(image=51), True), ("magi_2_5", refs(audio=11, image=1), True),  # 힉스필드 공식 글(12-28)
        # 모든 모델 공통 합계 70(서버 제출 허가 상한) — 한도 표에 없는 모델·종류 제한 없는 칸도
        ("gpt_image_2_6", refs(image=70), False), ("gpt_image_2_6", refs(image=71), True),
        ("seedance_2_5", refs(image=29, start=1, video=10, audio=10), False), ("seedance_2_5", refs(image=30, video=11, audio=10), True),
    ]
    for model, items, bad in cases:
        assert bool(agent._reference_count_error(model, items)) is bad, (model, [r["role"] for r in items][:3], len(items))
        assert bool(agent._reference_rule_error(model, {}, items)) is bad or bad is False, model
    assert "모두 합쳐 70개까지" in agent._reference_count_error("gpt_image_2_6", refs(image=71))
    assert agent._MAX_TOTAL_REFS == 70



def _rule_submit(model, params, roles=(), prompt="장면"):
    agent = _load_agent()
    refs = [
        {"file_path": f"ref-{index}", "type": "video" if role.startswith("@Video") else "audio" if role.startswith("@Audio") else "image",
         "role": role}
        for index, role in enumerate(roles)
    ]
    request = {**_submission_request(), "model": model, "params": params, "references": refs, "prompt": prompt}
    ref_id = "12345678-1234-1234-1234-123456789abc"
    cache = {ref["file_path"]: f"{ref_id[:-3]}{index:03d}" for index, ref in enumerate(refs)}
    if model in agent._OMNI_MODE_MODELS:
        modes = {"t2v", "omni_reference", "video_edit", "video_extension"}
    elif model in {"kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2"}:
        modes = {"text-to-video", "image-to-video", "reference-to-video", "video-edit", "edit", "extend"}
    else:
        modes = set()
    resolutions = {"720p", "1080p"} if model == "seedance_2_6_flash" else set()  # 빈 집합 = 스키마를 모름(검사 안 함)
    with patch.object(agent, "_allowed_params", return_value=set(params) | {"mode"}), \
         patch.object(agent, "_param_enum", side_effect=lambda _model, name: resolutions if name == "resolution" else modes), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws", None)), \
         patch.object(agent, "_begin_submission", return_value=True) as begin, \
         patch.object(agent, "_fail") as fail, \
         patch.object(agent, "_upload_for_media", return_value=({"id": ref_id}, False)) as upload, \
         patch.object(agent, "_run_cli_json", return_value=([ref_id], None)) as run, \
         patch.object(agent, "_anchor_tracked_safe"):
        result = agent._submit_one("http://hub", "token", "hf", "artist@example.com", request,
                                   cache, {}, agent.Lock(), agent.Lock(), "agent")
    if result is None:
        begin.assert_not_called()
        run.assert_not_called()
        upload.assert_not_called()
        fail.assert_called_once()
        return None, None, fail.call_args.args[-1]
    fail.assert_not_called()
    begin.assert_called_once()
    run.assert_called_once()
    return run.call_args.args, begin.call_args.args[-1], None


@pytest.mark.parametrize("model", ["seedance_2_0", "seedance_2_0_mini", "minimax_h3_max"])
def test_submit_stops_at_the_model_total_before_cli_or_upload(model):
    refs = ["@Image1"] * 6 + ["@Video1"] * 3 + ["@Audio1"] * 3
    _, fingerprint, error = _rule_submit(model, {}, refs)
    assert error is None and len(fingerprint["submitted_refs"]) == 12
    assert "모두 합쳐 12개까지" in _rule_submit(model, {}, refs + ["@Image7"])[2]


def test_submit_seedance_25_counts_frames_and_reports_kind_limit_first():
    refs = ["@Start"] + ["@Image1"] * 29 + ["@Video1"] * 10 + ["@Audio1"] * 10
    args, fingerprint, error = _rule_submit("seedance_2_5", {"mode": "t2v"}, refs)
    assert error is None and len(fingerprint["submitted_refs"]) == 50
    assert "--start-image" in args and args.count("--audio-references") == args.count("--video-references") == 10
    assert "영상 레퍼런스를 10개까지" in _rule_submit("seedance_2_5", {}, refs + ["@Video11"])[2]
    assert "오디오 레퍼런스를 10개까지" in _rule_submit("seedance_2_5", {}, refs + ["@Audio11"])[2]


@pytest.mark.parametrize("model", ["seedance_2_0", "seedance_2_0_mini"])
def test_seedance_audio_limits_and_visual_requirement_apply_before_upload(model):
    assert _rule_submit(model, {}, ["@Start"] + ["@Audio1"] * 3)[2] is None
    assert "3개까지" in _rule_submit(model, {}, ["@Start"] + ["@Audio1"] * 4)[2]
    assert "이미지나 영상" in _rule_submit(model, {}, ["@Audio1"])[2]


@pytest.mark.parametrize("model, edit, extend, multi_extend", [
    ("happy_wan", "video_edit", "video_extend", True),
    ("happy_wan_prime", "video_edit", "video_extend", True),
    ("gemini_omni_flash_1_2", "edit", "extend", False),
    ("muse_video_2_0", "video_edit", "video_extend", True),
])
def test_agent_uses_mode_specific_video_reference_rules(model, edit, extend, multi_extend):
    for mode, roles in ((edit, ["@Video1", "@Image1"]), (extend, ["@Video1"])):
        args, fingerprint, error = _rule_submit(model, {"mode": mode}, roles)
        assert error is None and fingerprint["params"]["mode"] == mode and "--video" in args
        assert _rule_submit(model, {"mode": mode}, [])[2]
    assert "정확히 1개" in _rule_submit(model, {"mode": edit}, ["@Video1", "@Video2"])[2]
    assert (_rule_submit(model, {"mode": extend}, ["@Video1", "@Video2"])[2] is None) is multi_extend
    if model != "muse_video_2_0":
        for role in ("@Image1", "@Audio1", "@Start"):
            assert "영상 레퍼런스만" in _rule_submit(model, {"mode": extend}, ["@Video1", role])[2]
    if model == "muse_video_2_0":
        args, _, error = _rule_submit(model, {"mode": extend}, ["@Image1", "@Video1", "@Audio1", "@Video2"])
        assert error is None and "--image" in args and "--audio" in args
        # CLI 는 첫 영상을 이어 간다 — 넣은 순서(1·3번째)가 그대로여야 한다
        assert [args[i + 1][-3:] for i, arg in enumerate(args) if arg == "--video"] == ["001", "003"]
        assert "1개 이상" in _rule_submit(model, {"mode": extend}, ["@Image1"])[2]
        assert "시작·끝" in _rule_submit(model, {"mode": extend}, ["@Video1", "@Start"])[2]
        assert "오디오" in _rule_submit(model, {"mode": edit}, ["@Video1", "@Audio1"])[2]
    else:
        assert "시작·끝" in _rule_submit(model, {"mode": edit}, ["@Video1", "@Start"])[2]


@pytest.mark.parametrize("model", ["kling4_0", "kling_4_0_flash"])
def test_kling_final_mode_checks_video_aspect_prompt_and_frames(model):
    assert _rule_submit(model, {"mode": "video-edit"}, ["@Video1"])[2] is None
    assert "1개 이상" in _rule_submit(model, {"mode": "video-edit"}, ["@Image1"])[2]
    assert "1개 이상" in _rule_submit(model, {"mode": "video-edit"}, ["@Start"])[2]
    assert _rule_submit(model, {"aspect_ratio": "16:9"})[2] is None
    assert "고정 비율" in _rule_submit(model, {"aspect_ratio": "auto"})[2]
    assert "프롬프트" in _rule_submit(model, {}, prompt="  ")[2]
    args, fingerprint, error = _rule_submit(model, {"aspect_ratio": "auto"}, ["@Start"], "(no text)")
    assert error is None and "--prompt" not in args and "--start-image" in args
    assert fingerprint["params"] == {"mode": "image-to-video", "aspect_ratio": "auto"}
    assert "한 장씩" in _rule_submit(model, {}, ["@Start", "@Start"])[2]


def test_seedance_final_mode_uses_frames_and_preserves_draft_finish():
    model = "seedance_2_5"
    args, fingerprint, error = _rule_submit(model, {"mode": "t2v", "extension_mode": "forward"}, ["@Start"])
    assert error is None and "--start-image" in args and "--extension_mode" not in args
    assert fingerprint["params"] == {"mode": "omni_reference"}
    for mode in ("video_edit", "video_extension"):
        assert "레퍼런스 모드" in _rule_submit(model, {"mode": mode, "extension_mode": "forward"}, ["@Start", "@Video1"])[2]
    assert "정확히 1개" in _rule_submit(model, {"mode": "video_edit"}, ["@Video1", "@Video2"])[2]
    assert _rule_submit(model, {"mode": "video_edit"}, ["@Video1"])[2] is None
    assert "1개 이상" in _rule_submit(model, {"mode": "video_extension", "extension_mode": "forward"})[2]
    assert "extension_mode" in _rule_submit(model, {"mode": "video_extension"}, ["@Video1"])[2]
    args, fingerprint, error = _rule_submit(model, {"mode": "video_extension", "extension_mode": "forward"}, ["@Video1", "@Video2"])
    assert error is None and args[args.index("--extension_mode") + 1] == fingerprint["params"]["extension_mode"] == "forward"
    draft = {"draft_job_id": "old-job", "draft": False, "resolution": "1080p"}
    args, fingerprint, error = _rule_submit(model, draft)
    assert error is None and fingerprint["params"] == draft and args[args.index("--draft_job_id") + 1] == "old-job"
    assert "동시에" in _rule_submit(model, {**draft, "draft": True})[2]


@pytest.mark.parametrize("model", ["seedance_2_6", "seedance_2_6_flash", "magi_2_5"])
def test_new_omni_models_follow_the_same_mode_rules(model):
    """2026-12-29 견적: 네 모델의 mode 규칙이 같다 — t2v 는 참고를 거부하고, 고치기는 영상 1개, 이어붙이기는 방향이 필수다."""
    image_flag = "--image" if model == "magi_2_5" else "--image-references"
    args, fingerprint, error = _rule_submit(model, {"mode": "t2v", "extension_mode": "forward"}, ["@Image1", "@Video1", "@Audio1"])
    assert error is None and image_flag in args and "--extension_mode" not in args
    assert fingerprint["params"] == {"mode": "omni_reference"}
    assert _rule_submit(model, {"mode": "omni_reference"})[1]["params"] == {"mode": "t2v"}  # 참고가 없으면 t2v
    args, _, error = _rule_submit(model, {}, ["@Start", "@End"])
    assert error is None and "--start-image" in args and "--end-image" in args
    for mode in ("video_edit", "video_extension"):
        assert _rule_submit(model, {"mode": mode, "extension_mode": "forward"}, ["@Start", "@Video1"])[2]
    assert "정확히 1개" in _rule_submit(model, {"mode": "video_edit"}, ["@Video1", "@Video2"])[2]
    assert _rule_submit(model, {"mode": "video_edit"}, ["@Video1", "@Image1"])[2] is None
    assert "extension_mode" in _rule_submit(model, {"mode": "video_extension"}, ["@Video1"])[2]
    args, _, error = _rule_submit(model, {"mode": "video_extension", "extension_mode": "forward"}, ["@Video1"])
    assert error is None and args[args.index("--extension_mode") + 1] == "forward"
    for duration in (4, 30, "4"):
        assert _rule_submit(model, {"duration": duration})[2] is None, duration
    for duration in (3, 31, 4.5, "길게"):
        assert "4~30초" in _rule_submit(model, {"duration": duration})[2], duration
    # 영상 고치기의 길이 칸은 결과에 안 쓰이지만 CLI 는 범위를 검사한다
    assert _rule_submit(model, {"mode": "video_edit", "duration": 30}, ["@Video1"])[2] is None
    assert "4~30초" in _rule_submit(model, {"mode": "video_edit", "duration": 31}, ["@Video1"])[2]


@pytest.mark.parametrize("model", ["seedance_2_5", "seedance_2_6", "seedance_2_6_flash", "magi_2_5"])
def test_omni_models_still_submit_when_the_schema_is_unknown(model):
    """스키마 조회가 잠깐 실패해도 참고가 t2v 로 새지 않고, 화질을 몰라 정상 요청을 막지도 않는다."""
    agent = _load_agent()
    ref_id = "12345678-1234-1234-1234-123456789abc"
    request = {**_submission_request(), "model": model, "params": {"resolution": "1080p", "duration": 4}, "prompt": "장면",
               "references": [{"file_path": "ref", "type": "image", "role": "@Image1"}]}
    with patch.object(agent, "_allowed_params", return_value=set()), patch.object(agent, "_param_enum", return_value=set()), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws", None)), \
         patch.object(agent, "_begin_submission", return_value=True), patch.object(agent, "_fail") as fail, \
         patch.object(agent, "_upload_for_media", return_value=({"id": ref_id}, False)), \
         patch.object(agent, "_run_cli_json", return_value=([ref_id], None)) as run, patch.object(agent, "_anchor_tracked_safe"):
        assert agent._submit_one("http://hub", "token", "hf", "artist@example.com", request, {"ref": ref_id}, {},
                                 agent.Lock(), agent.Lock(), "agent")
    fail.assert_not_called()
    args = run.call_args.args
    assert args[args.index("--mode") + 1] == "omni_reference" and args[args.index("--resolution") + 1] == "1080p"


def test_new_omni_models_keep_their_own_limits():
    assert "고를 수 없는 화질" in _rule_submit("seedance_2_6_flash", {"resolution": "4k"})[2]
    assert _rule_submit("seedance_2_6_flash", {"resolution": "1080p"})[2] is None
    # MAGI-2.5: 글이 늘 필수 · 프레임은 한 장씩이고 다른 참고와 못 섞는다 · 끝은 시작과 함께
    assert "프롬프트" in _rule_submit("magi_2_5", {}, ["@Image1"], "(no text)")[2]
    assert "한 장씩" in _rule_submit("magi_2_5", {}, ["@Start", "@Start"])[2]
    assert "함께 쓸 수 없습니다" in _rule_submit("magi_2_5", {}, ["@Start", "@Image1"])[2]
    assert _rule_submit("magi_2_5", {}, ["@End"])[2]
    assert _rule_submit("seedance_2_6", {}, ["@Start", "@Image1"])[2] is None  # Seedance 는 섞을 수 있다


@pytest.mark.parametrize("mode", ["video_edit", "video_extend"])
def test_prime_4k_dynamic_range_and_auto_reach_cli_and_fingerprint(mode):
    model = "happy_wan_prime"
    options = {"mode": mode, "resolution": "4k", "aspect_ratio": "auto", "dynamic_range": "hdr"}
    args, fingerprint, error = _rule_submit(model, options, ["@Video1"])
    assert error is None and fingerprint["params"] == options
    assert args[args.index("--aspect_ratio") + 1] == "auto"
    assert args[args.index("--dynamic_range") + 1] == "hdr"
    assert "auto" in _rule_submit(model, {**options, "aspect_ratio": "1:1"}, ["@Video1"])[2]
    args, fingerprint, error = _rule_submit(model, {**options, "resolution": "720p"}, ["@Video1"])
    assert error is None and "--dynamic_range" not in args and "dynamic_range" not in fingerprint["params"]


def test_agent_checks_resolution_ratios_and_prime_prompt_length():
    prime = "happy_wan_prime"
    for ratio in ("UHD", "DCI"):
        assert _rule_submit(prime, {"aspect_ratio": ratio, "resolution": "4k"})[2] is None
        assert "4K" in _rule_submit(prime, {"aspect_ratio": ratio, "resolution": "720p"})[2]
    assert _rule_submit(prime, {"resolution": "4k"}, prompt="가" * 20_000)[2] is None
    assert "20,000자" in _rule_submit(prime, {"resolution": "4k"}, prompt="가" * 20_001)[2]
    assert _rule_submit(prime, {"resolution": "720p"}, prompt="가" * 20_001)[2] is None
    assert _rule_submit("kling4_0", {"resolution": "720p", "dynamic_range": "sdr"})[2] is None
    assert _rule_submit("kling4_0", {"resolution": "1080p", "dynamic_range": "hdr"})[2] is None
    assert "SDR" in _rule_submit("kling4_0", {"resolution": "720p", "dynamic_range": "hdr"})[2]
    assert _rule_submit("seedance_2_0", {"resolution": "720p", "mode": "fast"})[2] is None
    assert "720p" in _rule_submit("seedance_2_0", {"resolution": "1080p", "mode": "fast"})[2]


@pytest.mark.parametrize("model", ["wan3_0", "wan3_0_prime"])
def test_wan_direct_duration_keeps_auto_and_checks_both_bounds(model):
    for duration in (-1, "2", 30):
        args, fingerprint, error = _rule_submit(model, {"duration": duration})
        assert error is None and fingerprint["params"]["duration"] == duration
        assert args[args.index("--duration") + 1] == str(duration)
    for duration in (1, "31", 2.5):
        assert "2~30초" in _rule_submit(model, {"duration": duration})[2]


def test_gemini_duration_checks_serialized_numbers_in_effective_modes():
    model = "gemini_omni_flash_1_2"
    for mode, roles in (("text-to-video", ["@Image1"]), ("extend", ["@Video1"]), ("image-to-video", ["@Start", "@End"])):
        assert _rule_submit(model, {"mode": mode, "duration": "10"}, roles)[2] is None
        assert "10초" in _rule_submit(model, {"mode": mode, "duration": "11"}, roles)[2]
    assert _rule_submit(model, {"mode": "edit", "duration": "15"}, ["@Video1"])[2] is None
    assert _rule_submit(model, {"mode": "image-to-video", "duration": "15"}, ["@Start"])[2] is None


@pytest.mark.parametrize("model", ["gpt_image_2_6", "gpt_image_2_6_flare"])
def test_agent_sends_gif_frames_and_rejects_svg_with_image(model):
    options = {"output_format": "gif", "frame_count": 5, "frame_duration_ms": 200}
    args, fingerprint, error = _rule_submit(model, options, ["@Image1"])
    assert error is None and fingerprint["params"] == options and "--frame_count" in args and "--frame_duration_ms" in args
    args, fingerprint, error = _rule_submit(model, {**options, "output_format": "png"}, ["@Image1"])
    assert error is None and fingerprint["params"] == {"output_format": "png"}
    assert "--frame_count" not in args and "--frame_duration_ms" not in args
    assert _rule_submit(model, {"output_format": "svg"})[2] is None
    assert "SVG" in _rule_submit(model, {"output_format": "svg"}, ["@Image1"])[2]


def test_agent_nano_banana_background_and_lite_direct_auto():
    for output in ("png", "webp", "jpg", "svg"):
        error = _rule_submit("nano_banana_3", {"output_format": output, "background": "transparent"})[2]
        assert (error is None) is (output in ("png", "webp"))
    lite = "nano_banana_2_lite"
    assert _rule_submit(lite, {"aspect_ratio": "auto"}, ["@Image1"])[2] is None
    assert _rule_submit(lite, {"aspect_ratio": "1:1"})[2] is None
    assert "auto" in _rule_submit(lite, {"aspect_ratio": "auto"})[2]


def test_submit_one_fails_gemini_reference_over_ten_seconds_before_the_cli():
    """제출 경로: 참조가 있는 Gemini 12초는 보정된 reference-to-video 로 10초 규칙에 걸려 CLI 를 부르기 전에 실패한다."""
    agent = _load_agent()
    ref = {"file_path": "https://cdn.example/a.png", "type": "image", "role": "@Image1"}
    request = {**_submission_request(), "model": "gemini_omni_flash_1_2",
               "params": {"mode": "text-to-video", "duration": 12}, "references": [ref]}
    enum = {"text-to-video", "image-to-video", "reference-to-video", "edit", "extend"}
    with patch.object(agent, "_allowed_params", return_value={"mode", "duration"}), \
         patch.object(agent, "_param_enum", return_value=enum), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_fail") as fail, \
         patch.object(agent, "_begin_submission") as begin, \
         patch.object(agent, "_run_cli_json") as create:
        assert agent._submit_one("http://hub", "token", "higgsfield", "user@example.com", request,
                                 {ref["file_path"]: ref["file_path"]}, {}, agent.Lock(), agent.Lock(), "agent") is None
    fail.assert_called_once()
    begin.assert_not_called()
    create.assert_not_called()


def _tiny_png(path, width, height):
    import struct as _s
    import zlib as _z

    def chunk(kind, data):
        return _s.pack(">I", len(data)) + kind + data + _s.pack(">I", _z.crc32(kind + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + b"\x80\x40\x20" * width for _ in range(height))
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", _s.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", _z.compress(raw)) + chunk(b"IEND", b""))


def test_image_size_reads_png_gif_jpeg_webp_headers(tmp_path):
    import struct as s
    agent = _load_agent()
    png = tmp_path / "a.png"
    _tiny_png(png, 300, 299)
    assert agent._image_size(str(png)) == (300, 299)
    gif = tmp_path / "a.gif"
    gif.write_bytes(b"GIF89a" + s.pack("<HH", 120, 80) + b"\x00" * 8)
    assert agent._image_size(str(gif)) == (120, 80)
    jpg = tmp_path / "a.jpg"  # SOI + APP0(짧은 마디) + SOF0(높이 200·가로 640)
    jpg.write_bytes(b"\xff\xd8" + b"\xff\xe0" + s.pack(">H", 4) + b"\x00\x00" + b"\xff\xc0" + s.pack(">H", 17) + b"\x08"
                    + s.pack(">HH", 200, 640) + b"\x03" + b"\x00" * 9)
    assert agent._image_size(str(jpg)) == (640, 200)
    vp8x = tmp_path / "x.webp"
    vp8x.write_bytes(b"RIFF" + b"\x00" * 4 + b"WEBP" + b"VP8X" + b"\x0a\x00\x00\x00" + b"\x00" * 4
                     + (511).to_bytes(3, "little") + (255).to_bytes(3, "little") + b"\x00" * 4)
    assert agent._image_size(str(vp8x)) == (512, 256)
    junk = tmp_path / "j.bin"
    junk.write_bytes(b"not an image")
    assert agent._image_size(str(junk)) is None
    assert agent._image_size(str(tmp_path / "missing.png")) is None


def test_kling_image_error_follows_the_measured_300px_floor(tmp_path):
    """2026-11-19 유료 실측: Kling 4.0·Flash 는 299×299 실패·300×300 성공(256×256 도 실패). 비율은 공식 가이드의 2:5~5:2."""
    agent = _load_agent()
    cases = {(299, 299): True, (300, 300): False, (256, 256): True, (1024, 768): False, (1024, 1024): False,
             (750, 300): False, (300, 750): False,   # 비율 2.5·0.4 는 경계 안
             (800, 300): True, (300, 800): True}      # 비율 2.67·0.375 는 밖
    for (w, h), bad in cases.items():
        path = tmp_path / f"{w}x{h}.png"
        _tiny_png(path, w, h)
        assert bool(agent._reference_image_error("kling4_0", str(path))) is bad, (w, h)
        assert bool(agent._reference_image_error("kling_4_0_flash", str(path))) is bad, (w, h)
    assert agent._reference_image_error("kling4_0", str(tmp_path / "missing.png")) is None  # 못 읽으면 막지 않는다


def test_reference_image_error_follows_the_measured_wan_240px_floor(tmp_path):
    """2026-11-19 유료 실측: Wan 3.0·Prime 은 224×224 실패·240×240 성공(128 도 실패). 비율 한도는 없다(그 한도는 Kling 만)."""
    agent = _load_agent()
    for model in ("wan3_0", "wan3_0_prime"):
        for (w, h), bad in {(128, 128): True, (224, 224): True, (240, 240): False, (1024, 240): False, (200, 1000): True}.items():
            path = tmp_path / f"{model}_{w}x{h}.png"
            _tiny_png(path, w, h)
            assert bool(agent._reference_image_error(model, str(path))) is bad, (model, w, h)
    small = tmp_path / "s.png"
    _tiny_png(small, 64, 64)
    for model in ("minimax_h3_max", "gemini_omni_flash_1_2", "seedance_2_0_mini", "nano_banana_pro"):  # 한도 표에 없는 모델은 막지 않는다
        assert agent._reference_image_error(model, str(small)) is None


@pytest.mark.parametrize("model, size, fails", [("kling4_0", 256, True), ("kling_4_0_flash", 299, True), ("kling_4_0_flash", 300, False),
                                                ("wan3_0", 224, True), ("wan3_0_prime", 224, True), ("wan3_0", 240, False),
                                                ("minimax_h3_max", 128, False)])
def test_submit_one_rejects_small_kling_images_before_the_cli(tmp_path, model, size, fails):
    agent = _load_agent()
    path = tmp_path / "ref.png"
    _tiny_png(path, size, size)
    ref = {"file_path": "https://cdn.example/a.png", "type": "image", "role": "@Image1"}
    request = {**_submission_request(), "model": model, "params": {"mode": "reference-to-video", "duration": 3}, "references": [ref]}
    enum = {"text-to-video", "image-to-video", "reference-to-video", "video-edit"}
    with patch.object(agent, "_allowed_params", return_value={"mode", "duration"}), \
         patch.object(agent, "_param_enum", return_value=enum), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_fail") as fail, \
         patch.object(agent, "_begin_submission", return_value=False), \
         patch.object(agent, "_release_claim", return_value=True), \
         patch.object(agent, "_run_cli_json"):
        agent._submit_one("http://hub", "token", "higgsfield", "user@example.com", request,
                          {ref["file_path"]: str(path)}, {}, agent.Lock(), agent.Lock(), "agent")
    assert fail.called is fails


def _frame_submit(agent, tmp_path, model, roles, params, enum=None, prompt=None, allowed=None, on_fail=None):
    """@Start·@End 역할 제출의 CLI 인자·실패 수·실제 begin 지문을 돌려준다."""
    refs, cache = [], {}
    for index, role in enumerate(roles):
        path = tmp_path / f"{model}_{index}.png"
        _tiny_png(path, 320, 320)
        refs.append({"file_path": f"ref{index}", "type": "image", "role": role, "reference_id": f"r{index}"})
        cache[f"ref{index}"] = str(path)
    request = {**_submission_request(), "model": model, "params": params, "references": refs}
    if prompt is not None:
        request["prompt"] = prompt
    enum = enum or {"text-to-video", "image-to-video", "reference-to-video", "video-edit"}
    with patch.object(agent, "_allowed_params", return_value={"mode", "duration"} if allowed is None else allowed), \
         patch.object(agent, "_param_enum", return_value=enum), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws", None)), \
         patch.object(agent, "_begin_submission", return_value=True) as begin, \
         patch.object(agent, "_fail", side_effect=on_fail) as fail, \
         patch.object(agent, "_run_cli_json", return_value=(["12345678-1234-1234-1234-123456789abc"], None)) as run, \
         patch.object(agent, "_anchor_tracked_safe"):
        agent._submit_one("http://hub", "token", "hf", "artist@example.com", request, cache, {}, agent.Lock(), agent.Lock(), "agent")
    return (list(run.call_args.args) if run.called else None), fail.call_count, (begin.call_args.args[4] if begin.called else None)


def test_submit_one_sends_frames_with_image_to_video_and_mixed_with_reference_for_kling(tmp_path):
    """시작·끝 프레임만이면 image-to-video, 프레임+참조가 함께면 reference-to-video(Kling 만 — 2026-11-19 견적)."""
    agent = _load_agent()
    args, failed, _ = _frame_submit(agent, tmp_path, "kling4_0", ["@Start", "@End"], {"mode": "text-to-video", "duration": 4})
    assert failed == 0
    assert args[args.index("--mode") + 1] == "image-to-video"
    assert "--start-image" in args and "--end-image" in args and "--image" not in args
    args, failed, _ = _frame_submit(agent, tmp_path, "kling_4_0_flash", ["@Start", "@Image1"], {"mode": "text-to-video", "duration": 4})
    assert failed == 0
    assert args[args.index("--mode") + 1] == "reference-to-video"
    assert "--start-image" in args and "--image" in args and "--end-image" not in args


def test_submit_one_drops_the_no_text_placeholder_only_where_the_cli_makes_the_prompt_optional(tmp_path):
    """화면이 빈 프롬프트에 채우는 "(no text)" 는 CLI 가 프롬프트를 선택으로 받는 조합에서만 인자에서 뺀다(model get 기준)."""
    agent = _load_agent()
    placeholder = "(no text)"
    enum = {"text-to-video", "image-to-video", "reference-to-video", "video-edit"}
    # 빼는 조합 — Kling·Flash 프레임만(image-to-video)·MiniMax H3 프레임
    for model, roles in (("kling4_0", ["@Start", "@End"]), ("kling_4_0_flash", ["@Start"]), ("minimax_h3", ["@Start", "@End"])):
        args, failed, fingerprint = _frame_submit(agent, tmp_path, model, roles, {"mode": "text-to-video", "duration": 5}, enum, placeholder)
        assert failed == 0 and "--prompt" not in args and placeholder not in args, model
        assert fingerprint["prompt_sha256"] == hashlib.sha256(b"").hexdigest(), model
        assert fingerprint["params"]["mode"] == "image-to-video", model
        request = {"fingerprint": fingerprint, "submission_started_at": 1000}
        job = {"id": "job", "job_type": model, "created_at": 1000, "params": fingerprint["params"]}
        assert agent._matches_submission_fingerprint(request, job), model
        for remote_prompt, matches in (("", True), (None, False), (0, False)):
            assert agent._matches_submission_fingerprint(
                request, {**job, "params": {**job["params"], "prompt": remote_prompt}}
            ) is matches, (model, remote_prompt)
    # 진짜 프롬프트는 그대로 간다
    for model, roles in (("kling4_0", ["@Start", "@End"]), ("kling_4_0_flash", ["@Start"]), ("minimax_h3", ["@Start", "@End"])):
        args, failed, fingerprint = _frame_submit(agent, tmp_path, model, roles, {"mode": "text-to-video", "duration": 5}, enum, "the apple turns")
        assert failed == 0 and args[args.index("--prompt") + 1] == "the apple turns", model
        assert fingerprint["prompt_sha256"] == hashlib.sha256(b"the apple turns").hexdigest(), model
        assert not agent._matches_submission_fingerprint(
            {"fingerprint": fingerprint, "submission_started_at": 1000},
            {"id": "job", "job_type": model, "created_at": 1000, "params": fingerprint["params"]},
        ), model
    # 그대로 두는 조합 — Kling 프레임+참조(reference-to-video 는 프롬프트 필수)·Gemini·Wan·H3 Max 는 필수
    for model in ("kling4_0", "kling_4_0_flash"):
        args, failed, fingerprint = _frame_submit(agent, tmp_path, model, ["@Start", "@Image1"], {"mode": "text-to-video", "duration": 5}, enum, placeholder)
        assert failed == 0 and args[args.index("--mode") + 1] == "reference-to-video" and args[args.index("--prompt") + 1] == placeholder
        assert fingerprint["prompt_sha256"] == hashlib.sha256(placeholder.encode()).hexdigest(), model
        assert fingerprint["params"]["mode"] == "reference-to-video", model
        assert not agent._matches_submission_fingerprint(
            {"fingerprint": fingerprint, "submission_started_at": 1000},
            {"id": "job", "job_type": model, "created_at": 1000, "params": fingerprint["params"]},
        ), model
    for model in ("wan3_0", "minimax_h3_max", "gemini_omni_flash_1_2"):
        args, _, _ = _frame_submit(agent, tmp_path, model, ["@Start", "@End"], {"mode": "text-to-video", "duration": 5}, enum, placeholder)
        assert args[args.index("--prompt") + 1] == placeholder, model


def test_submit_one_kling_4_5_preview_sends_frames_without_mode_and_drops_the_placeholder(tmp_path):
    """Kling 4.5 Preview(CLI 1.2.2: mode 칸 없음) — 프레임은 --start-image·--end-image, 역할 없는 그림은 --image(=참고 이미지, 12-18),
    프레임만이면 "(no text)" 를 빼고 복구 대조도 빈 프롬프트를 받는다. 참고 이미지가 있는데 글이 없으면 CLI 를 부르기 전에 막는다."""
    agent = _load_agent()
    no_mode = {"none"}  # 실제 스키마엔 mode 가 없어 _param_enum 이 mode 값을 못 준다 — Kling 4.0 식 모드 보정이 끼지 않게
    args, failed, fingerprint = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Start", "@End"], {"duration": 5}, no_mode, "(no text)")
    assert failed == 0 and "--mode" not in args and "--prompt" not in args
    assert "--start-image" in args and "--end-image" in args and "--image" not in args
    assert fingerprint["prompt_sha256"] == hashlib.sha256(b"").hexdigest()
    request = {"fingerprint": fingerprint, "submission_started_at": 1000}
    job = {"id": "job", "job_type": "kling_4_5_preview", "created_at": 1000, "params": fingerprint["params"]}
    assert agent._matches_submission_fingerprint(request, job)
    args, failed, _ = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1"], {"duration": 5}, no_mode, "a cat walks")
    assert failed == 0 and args[args.index("--prompt") + 1] == "a cat walks"
    assert "--image" in args and "--start-image" not in args
    args, failed, _ = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1", "@Image2"], {"duration": 5}, no_mode, "a cat walks")
    assert failed == 0 and args.count("--image") == 2 and "--start-image" not in args  # 참고 이미지 여러 장
    args, failed, _ = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Start", "@Image1"], {"duration": 5}, no_mode, "a cat walks")
    assert failed == 1 and args is None  # 프레임과 참고 이미지를 섞음(힉스필드 거절) — CLI 를 부르기 전에 막는다
    for prompt in ("(no text)", ""):
        args, failed, _ = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1"], {"duration": 5}, no_mode, prompt)
        assert failed == 1 and args is None, prompt  # 참고 이미지에 글 없음
    assert agent._reference_prompt_error("kling_4_5_preview", "(no text)", [{"role": "@Image1"}]) == "참고 이미지를 쓰면 프롬프트 글이 필요합니다"
    assert agent._reference_prompt_error("kling_4_5_preview", "(no text)", [{"role": "@Start"}]) is None
    assert agent._reference_prompt_error("kling4_0", "(no text)", [{"role": "@Image1"}]) is None
    # 배포 1218d 리뷰 F-03 — Muse 두 모델은 글이 늘 필수(참고만으로는 못 만든다)
    for model in ("muse_image_2_0", "muse_video_2_0"):
        for prompt in ("", "(no text)", "  "):
            assert agent._reference_prompt_error(model, prompt, [{"role": "@Image1"}]) == "이 모델은 프롬프트 글이 있어야 합니다", (model, prompt)
        assert agent._reference_prompt_error(model, "a cat", [{"role": "@Image1"}]) is None


def test_submit_one_kling_4_5_preview_prompt_mode_missing_from_schema_fails_before_begin(tmp_path):
    """배포 1218d 리뷰 B-04 — 받은 스키마에 prompt_mode 가 없는데 값이 있으면 조용히 빼지도(다른 모드로 과금) 억지로 보내지도
    (CLI 가 begin 뒤 거절 → '제출 여부 미확인') 않고 begin 전에 사유와 함께 끝낸다. 스키마에 있으면 --prompt_mode 로 나간다."""
    agent = _load_agent()
    no_mode = {"none"}
    params = {"duration": 5, "prompt_mode": "precision"}
    reasons = []
    args, failed, begun = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1"], params, no_mode, "a cat walks",
                                        on_fail=lambda *call: reasons.append(call[3]))
    assert failed == 1 and args is None and begun is None
    assert reasons == ["이 모델이 Generation mode 를 더는 받지 않습니다 — 업데이트가 필요합니다"]
    args, failed, begun = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1"], params, no_mode, "a cat walks",
                                        allowed={"mode", "duration", "prompt_mode"})
    assert failed == 0 and args[args.index("--prompt_mode") + 1] == "precision" and begun is not None
    # 스키마를 받지 못했으면(빈 집합) 거르지 않는 지금 규칙 그대로 — 막지 않고 보낸다
    args, failed, begun = _frame_submit(agent, tmp_path, "kling_4_5_preview", ["@Image1"], params, no_mode, "a cat walks", allowed=set())
    assert failed == 0 and args[args.index("--prompt_mode") + 1] == "precision" and begun is not None
    # 완성은 원본 번호·화질만 보낸다 — 남은 prompt_mode 때문에 막히지 않는다
    finish = {"draft_job_id": "12345678-1234-1234-1234-123456789abc", "resolution": "1080p", "draft": False, "prompt_mode": "precision"}
    args, failed, begun = _frame_submit(agent, tmp_path, "kling_4_5_preview", [], finish, no_mode, "fixed")
    assert failed == 0 and "--prompt_mode" not in args and args[args.index("--draft_job_id") + 1] == finish["draft_job_id"]


def test_agent_recovery_probe_calls_declare_kling_capability():
    """배포 1218d 리뷰 B-01 — 복구 조사 목록·보고에 kling-45-v2 를 실어 새 Kling 완성 대조를 아는 에이전트임을 알린다."""
    agent = _load_agent()
    with patch.object(agent, "_http", return_value=(200, {"requests": []})) as http:
        agent._list_recovery_probes("http://hub", "token-1")
    parsed = urlsplit(http.call_args.args[1])
    assert parsed.path == "/api/gen-requests/recovery-probes"
    assert parse_qs(parsed.query) == {"capability": ["kling-45-v2"]}
    with patch.object(agent, "_http", return_value=(200, {"applied": True})) as http:
        agent._report_recovery_probe("http://hub", "token-1", "rid", "unreachable", 0)
    parsed = urlsplit(http.call_args.args[1])
    assert parsed.path == "/api/gen-requests/rid/recovery-probe"
    assert parse_qs(parsed.query) == {"capability": ["kling-45-v2"]}


@pytest.mark.parametrize("model, params", [
    ("wan3_0", {"mode": "image-to-video"}),
    ("minimax_h3_max", {"mode": "image-to-video"}),
    ("gemini_omni_flash_1_2", {"mode": "image-to-video"}),
    ("kling4_0", {}),
    ("kling_4_0_flash", {}),
    ("kling4_0", {"mode": "reference-to-video"}),
    ("kling_4_0_flash", {"mode": "reference-to-video"}),
    ("voice_change", {}),
    ("dubbing", {}),
    ("seed_audio", {}),
    ("qwen_audio_tts", {}),
    ("elevenlabs_v4", {}),
    ("elevenlabs_v4_turbo", {}),
])
def test_missing_prompt_recovery_stays_rejected_outside_omission_combinations(model, params):
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(model, "", params, set(params), [])
    request = {"fingerprint": fingerprint, "submission_started_at": 1000}
    job = {"id": "job", "job_type": model, "created_at": 1000, "params": params}
    assert not agent._matches_submission_fingerprint(request, job)
    # 빈 해시 자체나 다른 대조 조건 때문이 아니라, prompt 누락을 거절하는지 확인한다.
    assert agent._matches_submission_fingerprint(request, {**job, "params": {**params, "prompt": ""}})


@pytest.mark.parametrize("model", ["elevenlabs_v4", "elevenlabs_v4_turbo"])
def test_missing_prompt_recovery_does_not_restore_rejected_multi_speaker_dialogue(model):
    agent = _load_agent()
    fingerprint = agent._submission_fingerprint(model, "\u200b", {}, set(), [])
    assert fingerprint["prompt_sha256"] == hashlib.sha256(b"").hexdigest()
    request = {"fingerprint": fingerprint, "submission_started_at": 1000}
    line = {"text": "\u200b", "voice_id": "voice-test", "voice_type": "default"}
    job = {"id": "job", "job_type": model, "created_at": 1000,
           "params": {"prompt": "", "dialogue": [line]}}
    assert agent._matches_submission_fingerprint(request, job)
    job["params"]["dialogue"] = [line, {**line, "voice_id": "other-voice"}]
    assert "prompt" not in agent.audio_stored_params(model, job["params"])
    assert not agent._matches_submission_fingerprint(request, job)


def test_submit_one_rejects_frame_combinations_the_cli_refuses_before_the_cli(tmp_path):
    agent = _load_agent()
    enum = {"text-to-video", "image-to-video", "reference-to-video", "edit", "extend"}
    for model, roles in (("gemini_omni_flash_1_2", ["@Start", "@Image1"]), ("kling_4_0_flash", ["@Start", "@End"]),
                         ("kling4_0", ["@End"]), ("wan3_0", ["@Start", "@Image1"]), ("minimax_h3", ["@Start", "@Image1"])):
        args, failed, _ = _frame_submit(agent, tmp_path, model, roles, {"mode": "text-to-video", "duration": 5}, enum)
        assert failed == 1 and args is None, (model, roles)
    # 허용 조합은 그대로 나간다: Wan·MiniMax 시작+끝, Gemini 시작+끝(10초 이하)
    for model, duration in (("wan3_0", 4), ("minimax_h3_max", 5), ("gemini_omni_flash_1_2", 10)):
        args, failed, _ = _frame_submit(agent, tmp_path, model, ["@Start", "@End"], {"mode": "text-to-video", "duration": duration}, enum)
        assert failed == 0 and "--start-image" in args and "--end-image" in args, model
    # Gemini 시작+끝 11초는 거절, 시작만 15초는 통과
    assert _frame_submit(agent, tmp_path, "gemini_omni_flash_1_2", ["@Start", "@End"], {"mode": "text-to-video", "duration": 11}, enum)[1] == 1
    args, failed, _ = _frame_submit(agent, tmp_path, "gemini_omni_flash_1_2", ["@Start"], {"mode": "text-to-video", "duration": 15}, enum)
    assert failed == 0 and args[args.index("--mode") + 1] == "image-to-video"


def test_param_enum_reads_model_get_cache_and_failure_is_not_frozen():
    """mode 보정은 스키마 enum 을 본다 — `model get` 은 _allowed_params 가 부른 한 번을 재사용하고(제출 경로 CLI
    호출 수 불변), 조회 실패는 캐시에 박제하지 않아 다음 제출에서 다시 조회된다(한 번 실패로 에이전트가 사는 동안
    스키마 필터·mode 보정이 꺼지면 이 버그가 그대로 재현된다)."""
    agent = _load_agent()
    calls: list = []
    schema = {"params": [{"name": "mode", "enum": ["t2v", "omni_reference"]}, {"name": "duration"}]}
    answers = [None, schema]  # 첫 호출 실패(None) → 두 번째 성공

    def fake_cli_json(cli, *args, timeout=120):
        calls.append(args)
        return answers.pop(0)

    agent._MODEL_PARAMS_CACHE.clear()
    agent._MODEL_PARAMS_FAIL_AT.clear()
    agent._PARAM_NAMES_CACHE.clear()
    with patch.object(agent, "_cli_json", fake_cli_json):
        assert agent._allowed_params("hf", "seedance_2_5") == set()  # 실패 → 필터 없음
        assert agent._param_enum("seedance_2_5", "mode") == set()  # 캐시 없음 → 보정 없음, CLI 재호출 없음
        assert agent._allowed_params("hf", "seedance_2_5") == set()  # 실패 직후(TTL 안) → 재조회 없음
        assert len(calls) == 1
        agent._MODEL_PARAMS_FAIL_AT.clear()  # TTL 이 지난 뒤
        assert agent._allowed_params("hf", "seedance_2_5") == {"mode", "duration"}  # 다음 제출: 재조회 성공
        assert agent._param_enum("seedance_2_5", "mode") == {"t2v", "omni_reference"}
        assert agent._param_enum("seedance_2_5", "duration") == set()
        assert agent._allowed_params("hf", "seedance_2_5") == {"mode", "duration"}  # 캐시 재사용
    assert len(calls) == 2 and all(a[:2] == ("model", "get") for a in calls)


def test_seedance_submit_adds_omni_mode_when_references_attached():
    """재현 버그(2026-09-09): 옛 생성물에서 복사한 params(mode 없음) + 레퍼런스 → 예전엔 --mode 없이 나가 CLI 기본 t2v 가
    "mode 't2v' does not accept reference media" 로 거절. 이제 generate create 명령줄과 제출 지문 모두 omni_reference."""
    agent = _load_agent()
    job_id = "12345678-1234-1234-1234-123456789abc"
    schema = {
        "params": [
            {"name": "mode", "enum": ["t2v", "omni_reference", "video_edit", "video_extension"], "default": "t2v"},
            {"name": "duration"},
            {"name": "resolution"},
            {"name": "image_references"},
        ]
    }
    request = _submission_request()
    request["model"] = "seedance_2_5"
    request["params"] = {"duration": 12, "resolution": "1080p"}
    request["references"] = [{"file_path": "https://cdn.example/ref.png", "type": "image", "role": "@image1"}]
    ref_cache = {"https://cdn.example/ref.png": "https://cdn.example/ref.png"}
    agent._MODEL_PARAMS_CACHE.clear()
    agent._PARAM_NAMES_CACHE.clear()
    with patch.object(agent, "_cli_json", return_value=schema) as model_get, patch.object(
        agent, "_upload_for_media", return_value=({"id": "11111111-1111-4111-8111-111111111111"}, False)
    ), patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), patch.object(
        agent, "_begin_submission", return_value=True
    ) as begin, patch.object(agent, "_run_cli_json", return_value=([job_id], None)) as create, patch.object(
        agent, "_outbox_add"
    ), patch.object(agent, "_anchor_with_retry", return_value=True):
        result = agent._submit_one(
            "http://hub", "token-1", "higgsfield", "user@example.com", request, ref_cache, {},
            agent.Lock(), agent.Lock(), "agent-1",
        )
    assert result and result["job_id"] == job_id
    model_get.assert_called_once()  # model get 한 번 — 보정이 CLI 호출을 더 만들지 않는다
    args = create.call_args.args
    assert args[1:4] == ("generate", "create", "seedance_2_5")
    assert args[args.index("--mode") + 1] == "omni_reference"
    assert args[args.index("--image-references") + 1] == "11111111-1111-4111-8111-111111111111"
    assert begin.call_args.args[4]["params"]["mode"] == "omni_reference"  # 제출 지문도 보정값

    # 반대: omni_reference 인데 레퍼런스가 없으면 t2v 로 내려 "requires reference media" 거절을 막는다.
    request["params"] = {"mode": "omni_reference", "duration": 12}
    request["references"] = []
    with patch.object(agent, "_cli_json", return_value=schema), patch.object(
        agent, "_ensure_request_workspace", return_value=("ws-test", None)
    ), patch.object(agent, "_begin_submission", return_value=True), patch.object(
        agent, "_run_cli_json", return_value=([job_id], None)
    ) as create, patch.object(agent, "_outbox_add"), patch.object(agent, "_anchor_with_retry", return_value=True):
        assert agent._submit_one(
            "http://hub", "token-1", "higgsfield", "user@example.com", request, {}, {},
            agent.Lock(), agent.Lock(), "agent-1",
        )
    args = create.call_args.args
    assert args[args.index("--mode") + 1] == "t2v"
    assert "--image-references" not in args


def test_model_get_failure_is_fetched_once_per_batch_and_retried_after_ttl():
    """코덱스 P2: 스키마 조회가 계속 실패하면 사전 조회 1회 + 워커 N회로 `model get`(60초 타임아웃)이 배치마다 반복돼
    제출·진행 조회가 늦어진다 → 실패는 TTL 동안 기억하고 같은 모델 동시 조회는 하나로 합친다."""
    import threading

    agent = _load_agent()
    calls: list = []
    gate = threading.Event()

    def slow_failing_cli_json(cli, *args, timeout=120):
        calls.append(args)
        gate.wait(2)  # 첫 조회가 느린 동안 다른 워커가 몰려도 각자 조회하지 않는다
        return None

    agent._MODEL_PARAMS_CACHE.clear()
    agent._MODEL_PARAMS_FAIL_AT.clear()
    agent._PARAM_NAMES_CACHE.clear()
    results: list = []
    with patch.object(agent, "_cli_json", slow_failing_cli_json):
        workers = [
            threading.Thread(target=lambda: results.append(agent._allowed_params("hf", "seedance_2_5")))
            for _ in range(8)
        ]
        for w in workers:
            w.start()
        gate.set()
        for w in workers:
            w.join(5)
        assert results == [set()] * 8
        assert len(calls) == 1  # 사전 조회 1회 + 워커 8회 → 1회
        assert agent._param_enum("seedance_2_5", "mode") == set()  # 실패 중엔 보정 없음(CLI 호출도 없음)
        assert len(calls) == 1

    # TTL 이 지나면 다시 조회하고, 성공하면 영구 캐시.
    schema = {"params": [{"name": "mode", "enum": ["t2v", "omni_reference"]}]}
    agent._MODEL_PARAMS_FAIL_AT["seedance_2_5"] -= agent._MODEL_PARAMS_FAIL_TTL + 1
    with patch.object(agent, "_cli_json", return_value=schema) as model_get:
        assert agent._allowed_params("hf", "seedance_2_5") == {"mode"}
        assert agent._param_enum("seedance_2_5", "mode") == {"t2v", "omni_reference"}
        assert agent._allowed_params("hf", "seedance_2_5") == {"mode"}
    model_get.assert_called_once()
    assert "seedance_2_5" not in agent._MODEL_PARAMS_FAIL_AT


def test_model_get_lookups_run_per_model_and_failures_are_reused_in_batch():
    """코덱스 2차 P2: 전역 락이면 모델 A·B 가 각각 60초 타임아웃일 때 직렬로 기다린 끝에 A 의 실패 TTL 이 만료돼
    재조회(최대 240초). 모델별 락 → A·B 조회가 동시에 진행되고, 각 모델의 실패는 자기 시각 기준 TTL 동안 재사용된다."""
    import threading

    agent = _load_agent()
    barrier = threading.Barrier(2, timeout=3)
    calls: list = []
    concurrent: list = []

    def failing_cli_json(cli, *args, timeout=120):
        calls.append(args[2])
        try:
            barrier.wait()  # 두 모델의 조회가 동시에 여기 들어와야 통과(직렬화면 타임아웃)
            concurrent.append(True)
        except threading.BrokenBarrierError:
            concurrent.append(False)
        return None

    agent._MODEL_PARAMS_CACHE.clear()
    agent._MODEL_PARAMS_FAIL_AT.clear()
    agent._PARAM_NAMES_CACHE.clear()
    with patch.object(agent, "_cli_json", failing_cli_json):
        workers = [threading.Thread(target=agent._allowed_params, args=("hf", m)) for m in ("model-a", "model-b")]
        for w in workers:
            w.start()
        for w in workers:
            w.join(10)
        assert sorted(calls) == ["model-a", "model-b"]
        assert concurrent == [True, True]
        # 같은 배치의 다른 워커: 실패를 재사용, 재조회 없음
        assert agent._allowed_params("hf", "model-a") == set()
        assert agent._allowed_params("hf", "model-b") == set()
        assert sorted(calls) == ["model-a", "model-b"]


@pytest.mark.parametrize("response_body", [b'{"ok": true, "applied": true}', b'{"ok": true}', b'{}'])
def test_recovery_reason_is_sanitized_in_actual_http_body_and_old_server_can_ignore_it(response_body):
    agent = _load_agent()
    raw_reason = (
        'Invalid media UUID https://cdn.example.com/a?Signature=FAKE_SIGNATURE '
        'token=FAKE_TOKEN ' + '진단' * 500
    )
    response = MagicMock()
    response.__enter__.return_value = response
    response.status = 200
    response.read.return_value = response_body
    with patch.object(agent._LOCAL_OPENER, "open", return_value=response) as urlopen:
        assert agent._require_submission_recovery("http://hub", "token-1", "request-1", raw_reason)
    request = urlopen.call_args.args[0]
    body = agent.json.loads(request.data)
    assert body == {"reason": agent._sanitize_diagnostic(raw_reason).strip()[:700]}
    assert len(body["reason"]) == 700
    assert "Invalid media UUID" in body["reason"]
    assert "FAKE_SIGNATURE" not in body["reason"]
    assert "FAKE_TOKEN" not in body["reason"]
    assert request.get_header("Authorization") == "Bearer token-1"
    assert request.get_header("Content-type") == "application/json"


@pytest.mark.parametrize("reason", [None, "", "  "])
def test_recovery_empty_reason_keeps_bodyless_agent_contract(reason):
    agent = _load_agent()
    with patch.object(agent, "_http", return_value=(200, {"ok": True})) as http:
        assert agent._require_submission_recovery("http://hub", "t", "r1", reason)
    assert http.call_args.kwargs == {"token": "t", "timeout": 15}


def test_k2_submit_recovery_http_body_masks_url_once_through_real_product_path():
    agent = _load_agent()
    raw_error = (
        'Invalid media https://FAKE_USER:FAKE_PASSWORD@cdn.example/a?Signature=FAKE_SIGNATURE#FAKE_FRAGMENT '
        'https://cdn.example/b?Signature=FAKE_SECOND '
        '{"prompt":"private words","token":"FAKE_TOKEN"}'
    )

    def run_cli(argv, **kwargs):
        if argv[1:3] == ["model", "get"]:
            return subprocess.CompletedProcess(argv, 0, '{"params":[]}', "")
        if argv[1:3] == ["workspace", "list"]:
            return subprocess.CompletedProcess(argv, 0, '[{"id":"ws-test","name":"","is_selected":true}]', "")
        assert argv[1:3] == ["generate", "create"]
        assert kwargs["env"]["HIGGSFIELD_WORKSPACE_ID"] == "ws-test"
        return subprocess.CompletedProcess(argv, 1, "", raw_error)

    response = MagicMock()
    response.__enter__.return_value = response
    response.status = 200
    response.read.return_value = b'{"ok":true,"applied":true}'
    # Only external process/HTTP IO is replaced: submission, CLI parsing, recovery and
    # HTTP request serialization all run their real implementations.
    with patch.object(agent, "_run_with_tree_kill", side_effect=run_cli) as run, patch.object(
        agent._LOCAL_OPENER, "open", return_value=response
    ) as urlopen:
        result = agent._submit_one(
            "http://hub", "token-1", "higgsfield", "user@example.com",
            _submission_request(), {}, {}, agent.Lock(), agent.Lock(), "agent-1",
        )

    assert result is None
    assert [call.args[0][1:3] for call in run.call_args_list] == [
        ["model", "get"], ["workspace", "list"], ["generate", "create"],
    ]
    assert [urlsplit(call.args[0].full_url).path for call in urlopen.call_args_list] == [
        "/api/gen-requests/request-1/begin-submission",
        "/api/gen-requests/request-1/recovery-required",
    ]
    body = agent.json.loads(urlopen.call_args.args[0].data)
    assert body == {"reason": (
        'CLI 실패: Invalid media https://<URL 자격정보 숨김>@cdn.example/a?<URL 쿼리 숨김>#<URL fragment 숨김> '
        'https://cdn.example/b?<URL 쿼리 숨김> '
        '{"prompt":"<프롬프트 13자>","token":<토큰 숨김>}'
        ' — cmd: generate create nano-banana --prompt <프롬프트 11자>'
    )}


@pytest.mark.parametrize("model,draft_job,error,created,expired", [
    ("kling_4_5_preview", "draft", "CLI 실패: Error: Completed Kling 4.5 Preview draft not found", None, False),
    ("kling_4_5_preview", "draft", "CLI 실패: Error: Completed Kling 4.5 Preview draft not found", ["12345678-1234-1234-1234-123456789abc"], False),
    ("seedance_2_5", "draft", "CLI 실패: Error: Seedance 2.5 draft has expired — cmd: generate create seedance_2_5", None, True),
    ("seedance_2_5", "draft", "CLI 실패: Seedance 2.5 draft has expired.", None, True),
    ("other", "draft", "CLI 실패: Error: Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", None, "CLI 실패: Error: Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", "draft", "CLI 타임아웃: Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", "draft", "CLI JSON 파싱 실패: Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", "draft", "CLI 실패: other error — cmd: --prompt Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", "draft", "CLI 실패: other error Seedance 2.5 draft has expired", None, False),
    ("seedance_2_5", "draft", "CLI 실패: Error: Seedance 2.5 draft has expiredXYZ", None, False),
    ("seedance_2_5", "draft", "CLI 실패: Error: Seedance 2.5 draft has expired", {"partial": True}, False),
    ("seedance_2_5", "draft", "CLI 실패: Error: Seedance 2.5 draft has expired", ["12345678-1234-1234-1234-123456789abc"], False),
])
def test_only_direct_draft_expiry_without_job_is_failed(model, draft_job, error, created, expired):
    agent = _load_agent()
    resolution = "1080p" if model == "kling_4_5_preview" else "4k"
    request = {**_submission_request(), "model": model, "params": {"draft": False, "resolution": resolution}}
    if draft_job:
        request["params"]["draft_job_id"] = draft_job
    with patch.object(agent, "_allowed_params", return_value={"resolution"}), \
         patch.object(agent, "_ensure_request_workspace", return_value=("ws-test", None)), \
         patch.object(agent, "_begin_submission", return_value=True), \
         patch.object(agent, "_run_cli_json", return_value=(created, error)) as create, \
         patch.object(agent, "_require_submission_recovery", return_value=True) as recovery, \
         patch.object(agent, "_fail") as fail, patch.object(agent, "_outbox_add"), \
         patch.object(agent, "_anchor_with_retry", return_value=True):
        result = agent._submit_one("http://hub", "token", "fake-cli", "user@example.com", request,
                                   {}, {}, agent.Lock(), agent.Lock(), "agent")
    create.assert_called_once()
    if expired:
        fail.assert_called_once_with("http://hub", "token", request["id"], agent._sanitize_diagnostic(error).strip()[:700])
        recovery.assert_not_called()
    elif isinstance(created, list):
        assert result and result["job_id"] == created[0]
        recovery.assert_not_called()
        fail.assert_not_called()
    else:
        recovery.assert_called_once()
        fail.assert_not_called()
