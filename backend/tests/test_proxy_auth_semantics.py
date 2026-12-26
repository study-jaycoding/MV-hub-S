"""공유 서버 401이 실제 세션 만료일 때만 저장 토큰을 지우는 계약."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import threading
from unittest import mock

import pytest
from fastapi import HTTPException
from starlette.requests import Request
from starlette.responses import Response

from app import main as main_app
from app.routers import _proxy, mcp_v2, publish


class _AuthProbeHandler(BaseHTTPRequestHandler):
    me_status = 200

    def do_GET(self):  # noqa: N802 — stdlib handler contract
        status = self.me_status if self.path == "/api/auth/me" else 401
        payload = b'{"email":"member@example.com"}' if status == 200 else b'{"detail":"denied"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, _format, *_args):
        return


def _request(path: str = "/api/manage/summary") -> Request:
    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "headers": [],
            "client": ("127.0.0.1", 1234),
            "server": ("127.0.0.1", 8012),
        },
        receive,
    )


@pytest.fixture(autouse=True)
def _clear_probe_cache():
    _proxy._AUTH_PROBE_CACHE.clear()
    _proxy._AUTH_PROBE_IN_FLIGHT.clear()
    yield
    _proxy._AUTH_PROBE_CACHE.clear()
    _proxy._AUTH_PROBE_IN_FLIGHT.clear()


@pytest.fixture
def auth_probe_server():
    _AuthProbeHandler.me_status = 200
    server = ThreadingHTTPServer(("127.0.0.1", 0), _AuthProbeHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", _AuthProbeHandler
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_proxy_json_preserves_token_when_me_confirms_session():
    stored = {"shared_server_token": "token-a"}

    def setting(key, value=mock.sentinel.read):
        if value is mock.sentinel.read:
            return stored.get(key)
        stored[key] = value

    raw = mock.Mock(side_effect=[(401, {"detail": "request denied"}), (200, {"email": "a"})])
    with (
        mock.patch.object(_proxy, "token", return_value="token-a"),
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", raw),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: setting(key)),
        mock.patch.object(_proxy.repo, "set_setting", side_effect=setting),
        pytest.raises(HTTPException) as raised,
    ):
        _proxy.proxy_json("GET", "/api/manage/summary")

    assert raised.value.status_code == 401
    assert raised.value.detail == "request denied"
    assert raised.value.headers == {_proxy.AUTH_STATE_HEADER: _proxy.AUTH_STATE_PRESERVED}
    assert stored["shared_server_token"] == "token-a"


def test_proxy_json_keeps_normal_identity_and_adds_scoped_super_token_separately():
    raw = mock.Mock(return_value=(200, {"ok": True}))
    with (
        mock.patch.object(_proxy, "token", return_value="normal-token"),
        mock.patch.object(_proxy, "elevation_token", return_value="scoped-token"),
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", raw),
    ):
        _proxy.proxy_json(
            "PUT",
            "/api/generations/workspace/batch",
            body={"generation_ids": ["g1"]},
            use_super_admin=True,
        )

    call = raw.call_args
    assert call.kwargs["token"] == "normal-token"
    assert call.kwargs["super_token"] == "scoped-token"


def test_proxy_json_clears_only_current_token_when_me_confirms_expiry():
    stored = {"shared_server_token": "token-a"}
    raw = mock.Mock(side_effect=[(401, {"detail": "denied"}), (401, {"detail": "login required"})])

    with (
        mock.patch.object(_proxy, "token", return_value="token-a"),
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", raw),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ),
        pytest.raises(HTTPException) as raised,
    ):
        _proxy.proxy_json("GET", "/api/manage/summary")

    assert raised.value.detail == "공유 서버 로그인이 만료됐습니다(다시 로그인)"
    assert raised.value.headers == {_proxy.AUTH_STATE_HEADER: _proxy.AUTH_STATE_INVALID}
    assert stored["shared_server_token"] is None


def test_auth_probe_failure_preserves_login_instead_of_guessing_expiry():
    stored = {"shared_server_token": "token-a"}
    raw = mock.Mock(
        side_effect=[
            (401, {"detail": "denied"}),
            HTTPException(status_code=502, detail="offline"),
        ]
    )
    with (
        mock.patch.object(_proxy, "token", return_value="token-a"),
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", raw),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ),
        pytest.raises(HTTPException) as raised,
    ):
        _proxy.proxy_json("GET", "/api/manage/summary")

    assert raised.value.headers == {_proxy.AUTH_STATE_HEADER: _proxy.AUTH_STATE_PRESERVED}
    assert stored["shared_server_token"] == "token-a"


def test_late_invalid_response_does_not_clear_new_login():
    stored = {"shared_server_token": "token-b"}
    with (
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", return_value=(401, {"detail": "expired"})),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ) as set_setting,
    ):
        state = _proxy._handle_auth_failure(
            "shared_server_token", "token-a", "/api/manage/summary"
        )

    assert state == _proxy.AUTH_STATE_PRESERVED
    assert stored["shared_server_token"] == "token-b"
    set_setting.assert_not_called()


def test_many_401s_share_one_me_probe():
    with (
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", return_value=(200, {"email": "a"})) as raw,
        mock.patch.object(_proxy.repo, "get_setting", return_value="token-a"),
    ):
        with ThreadPoolExecutor(max_workers=32) as pool:
            states = list(
                pool.map(
                    lambda _index: _proxy._handle_auth_failure(
                        "shared_server_token", "token-a", "/api/manage/summary"
                    ),
                    range(100),
                )
            )

    assert states == [_proxy.AUTH_STATE_PRESERVED] * 100
    raw.assert_called_once()


def test_parallel_401_does_not_wait_for_slow_auth_probe():
    started = threading.Event()
    release = threading.Event()

    def slow_probe(*_args, **_kwargs):
        started.set()
        assert release.wait(timeout=2)
        return 200, {"email": "a"}

    with (
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "raw_request", side_effect=slow_probe) as raw,
        ThreadPoolExecutor(max_workers=1) as pool,
    ):
        first = pool.submit(_proxy._probe_token_state, "token-a")
        assert started.wait(timeout=1)
        # 첫 확인이 네트워크를 기다리는 동안 두 번째 요청은 즉시 판정 불가로 보존된다.
        assert _proxy._probe_token_state("token-a") == "unknown"
        release.set()
        assert first.result(timeout=1) == "valid"

    raw.assert_called_once()


@pytest.mark.parametrize("path,delegating", [
    ("/api/assets/tree", True), ("/media/here.jpg", True), ("/api/manage/tasks", False),
])
def test_local_get_does_not_wait_for_account_transition(monkeypatch, tmp_path, path, delegating):
    (tmp_path / "here.jpg").write_bytes(b"local")
    monkeypatch.setattr(_proxy, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(_proxy, "proxying", lambda: delegating)
    held, release = threading.Event(), threading.Event()

    def transition():
        with _proxy.active_account.transition_lock:
            held.set()
            release.wait(5)

    async def get():
        try:
            local = mock.AsyncMock(return_value="local")
            return await asyncio.wait_for(_proxy.data_proxy_middleware(_request(path), local), 1)
        finally:
            release.set()

    with ThreadPoolExecutor(1) as worker:
        lock_holder = worker.submit(transition)
        assert held.wait(2)
        assert asyncio.run(get()) == "local"
        lock_holder.result()


@pytest.mark.parametrize("method,path,change", [
    ("POST", "/api/manage/tasks", "account"),
    ("PATCH", "/api/manage/tasks", "server"),
    ("DELETE", "/api/manage/tasks", "logout"),
    ("POST", "/api/projects", "token"),
    ("GET", "/api/manage/tasks", "account"),
    ("POST", "/api/manage/tasks", "unchanged"),
])
def test_relay_account_switch_while_waiting_for_lock(monkeypatch, method, path, change):
    from app.services import shared_connection

    current = ["http://first.invalid", "first"]
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "proxying", lambda: bool(current[1]))
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: current[0])
    monkeypatch.setattr(_proxy, "_stored_token", lambda: current[1])
    monkeypatch.setattr(_proxy.repo, "get_settings", lambda keys: {
        shared_connection.K_URL: current[0], shared_connection.K_TOKEN: current[1],
    })
    waiting = threading.Event()
    lock = _proxy.active_account.transition_lock

    class ObservedLock:
        def __enter__(self):
            waiting.set()
            return lock.__enter__()

        def __exit__(self, *args):
            return lock.__exit__(*args)

    monkeypatch.setattr(_proxy.active_account, "transition_lock", ObservedLock())
    reply = io.BytesIO(b"{}")
    reply.status, reply.headers = 200, Message()
    upstream = mock.Mock(return_value=reply)
    monkeypatch.setattr(_proxy, "_open", upstream)
    local = mock.AsyncMock(return_value=Response(status_code=200))
    request = _request(path)
    request.scope["method"] = method
    with ThreadPoolExecutor(1) as worker:
        with lock:
            pending = worker.submit(asyncio.run, _proxy.data_proxy_middleware(request, local))
            assert waiting.wait(3)
            if change in ("account", "server"):
                current[0] = "http://second.invalid"
            if change in ("account", "token"):
                current[1] = "second"
            if change == "logout":
                current[1] = None
        response = pending.result(timeout=5)
    if method == "GET" or change == "unchanged":
        assert response.status_code == 200
        upstream.assert_called_once()
        sent = upstream.call_args.args[0]
        assert sent.full_url == current[0] + path
        assert sent.get_header("Authorization") == "Bearer " + current[1]
    else:
        assert response.status_code == 409
        assert json.loads(response.body) == {"detail": "계정이나 서버 연결이 바뀌어 보내지 않았습니다. 다시 시도하세요"}
        upstream.assert_not_called()
    local.assert_not_awaited()


def test_write_detects_switch_immediately_after_first_settings_read(monkeypatch):
    from app.services import shared_connection

    values = {shared_connection.K_URL: "http://first.invalid", shared_connection.K_TOKEN: "first"}

    def read(keys):
        snapshot = {key: values[key] for key in keys}
        values[shared_connection.K_TOKEN] = "second"
        return snapshot

    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "proxying", lambda: bool(_proxy.token()))
    monkeypatch.setattr(_proxy.repo, "get_setting", lambda key: read([key])[key])
    monkeypatch.setattr(_proxy.repo, "get_settings", read)
    forward = mock.AsyncMock(return_value=Response(status_code=200))
    monkeypatch.setattr(_proxy, "_forward", forward)
    request = _request("/api/manage/tasks")
    request.scope["method"] = "POST"
    response = asyncio.run(_proxy.data_proxy_middleware(request, mock.AsyncMock()))
    assert response.status_code == 409
    forward.assert_not_awaited()


def test_local_login_skips_relay_connection_check(monkeypatch):
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy.repo, "get_settings", mock.Mock(side_effect=AssertionError))
    request = _request("/api/shared-server/login")
    request.scope["method"] = "POST"
    local = mock.AsyncMock(return_value="local")
    assert asyncio.run(_proxy.data_proxy_middleware(request, local)) == "local"


def test_relay_rechecks_delegation_before_pinning(monkeypatch):
    monkeypatch.setattr(_proxy, "proxying", mock.Mock(side_effect=[True, False]))
    pair = mock.Mock(return_value=("http://hub.invalid", "test"))
    monkeypatch.setattr(_proxy, "_connection_pair", pair)
    monkeypatch.setattr(_proxy, "_forward", mock.AsyncMock(return_value="forwarded"))
    local = mock.AsyncMock(return_value="local")
    assert asyncio.run(_proxy.data_proxy_middleware(_request(), local)) == "local"
    pair.assert_not_called()


@pytest.mark.parametrize("stream", [False, True])
def test_relay_keeps_connection_across_switch_and_late_401(monkeypatch, stream):
    from urllib.error import HTTPError

    current = ["http://first.invalid", "first"]
    request = _request("/api/manage/save-finals/content/id" if stream else "/api/manage/tasks")
    if not stream:
        request.scope["method"] = "POST"

    def switch(*_args):
        current[:] = ["http://second.invalid", "second"]
        return False

    async def receive():
        switch()
        return {"type": "http.request", "body": b"{}", "more_body": False}

    request._receive = receive
    if stream:
        forward = _proxy._forward_stream

        async def switch_before_stream(req):
            switch()
            return await forward(req)

        monkeypatch.setattr(_proxy, "_forward_stream", switch_before_stream)
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: current[0])
    monkeypatch.setattr(_proxy, "_stored_token", lambda: current[1])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_connection", lambda: tuple(current))
    monkeypatch.setattr(_proxy.repo, "get_setting", lambda key: current[1])
    clear = mock.Mock()
    monkeypatch.setattr(_proxy.repo, "set_setting", clear)
    probe = mock.Mock(return_value=_proxy.AUTH_STATE_INVALID)
    monkeypatch.setattr(_proxy, "_probe_token_state", probe)
    upstream = mock.Mock(side_effect=HTTPError("unused", 401, "", Message(), io.BytesIO(b"{}")))
    monkeypatch.setattr(_proxy, "_open", upstream)
    response = asyncio.run(_proxy.data_proxy_middleware(request, mock.AsyncMock()))
    sent = upstream.call_args.args[0]
    assert sent.full_url == "http://first.invalid" + request.url.path
    assert sent.get_header("Authorization") == "Bearer first"
    probe.assert_called_once_with("first", "http://first.invalid")
    clear.assert_not_called()
    assert response.status_code == 401
    assert response.headers[_proxy.AUTH_STATE_HEADER] == _proxy.AUTH_STATE_PRESERVED


@pytest.mark.parametrize("path", ["/api/projects", "/api/assets/comments", "/api/generations/g/comments",
                                  "/api/generation-comments/c/seen", "/api/shared-server/backup-replica/run"])
def test_router_relay_pins_local_account_and_upstream_before_parsing(monkeypatch, path):
    current = ["first"]
    account = _proxy.active_account
    monkeypatch.setattr(account.config, "AUTH_ENABLED", False)
    monkeypatch.setattr(account, "_read_pointer", lambda: {"email": current[0], "uid": "uid-" + current[0]})
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://" + current[0] + ".invalid")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: current[0])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_connection", lambda: (_proxy._stored_base_url(), current[0]))
    send = mock.Mock(return_value=(200, {}))
    monkeypatch.setattr(_proxy, "raw_request", send)
    request = _request(path)
    request.scope["method"] = "POST"

    async def call_next(req):
        current[0] = "second"
        await req.body()
        await asyncio.to_thread(_proxy.proxy_json, "POST", path, body={})
        return account.account_key(), account.active_uid()

    result = asyncio.run(_proxy.data_proxy_middleware(request, call_next))
    assert send.call_args.args[1] == "http://first.invalid" + path
    assert send.call_args.kwargs["token"] == "first"
    assert result == ("first", "uid-first")
    assert account.account_key() == "second" and _proxy._PINNED_CONNECTION.get() is None


@pytest.mark.parametrize("stream", [False, True])
def test_relay_io_uses_own_pool_and_request_context(monkeypatch, stream):
    threads = []
    pin = ("http://first.invalid", "first")

    def record():
        threads.append((threading.current_thread().name, _proxy._PINNED_CONNECTION.get()))

    class Reply(io.BytesIO):
        status = 200
        headers = Message()

        def read(self, *args):
            record()
            return super().read(*args)

    def opened(req, timeout):
        record()
        return Reply(b"data")

    async def relay():
        with _proxy.pinned_connection(pin):
            if stream:
                response = await _proxy._forward_stream(_request())
                return b"".join([chunk async for chunk in response.body_iterator])
            return (await _proxy._forward(_request())).body

    monkeypatch.setattr(_proxy, "_open", opened)
    assert asyncio.run(relay()) == b"data"
    assert len(threads) >= 2
    assert all(name.startswith("proxy-relay") and context == pin for name, context in threads)


def test_blocked_stream_does_not_queue_api_relay(monkeypatch):
    _proxy.stop_relay_executor()
    monkeypatch.setattr(_proxy, "ThreadPoolExecutor", lambda **kw: ThreadPoolExecutor(1, **kw))
    release = threading.Event()

    async def relay():
        loop = asyncio.get_running_loop()
        reading = asyncio.Event()

        class Reply(io.BytesIO):
            status = 200
            headers = Message()

            def read(self, *args):
                if args:
                    loop.call_soon_threadsafe(reading.set)
                    release.wait(5)
                return super().read(*args)

        monkeypatch.setattr(_proxy, "_open", lambda *a, **kw: Reply(b"data"))
        with _proxy.pinned_connection(("http://hub.invalid", "test")):
            stream = await _proxy._forward_stream(_request("/media/slow.mp4"))
            chunk = asyncio.create_task(anext(stream.body_iterator))
            try:
                await asyncio.wait_for(reading.wait(), 2)
                response = await asyncio.wait_for(_proxy._forward(_request()), 1)
                assert response.body == b"data"
            finally:
                release.set()
                await chunk
                await stream.body_iterator.aclose()

    try:
        asyncio.run(relay())
    finally:
        _proxy.stop_relay_executor()


def test_forward_marks_request_401_without_clearing_valid_session():
    request = _request()

    async def to_thread(func, *args):
        if func is _proxy._handle_auth_failure:
            return _proxy.AUTH_STATE_PRESERVED
        return 401, b'{"detail":"request denied"}', "application/json"

    with (
        mock.patch.object(_proxy, "_relay_io", side_effect=to_thread),
        mock.patch.object(_proxy, "base_url", return_value="http://server.test"),
        mock.patch.object(_proxy, "token", return_value="token-a"),
    ):
        response = asyncio.run(_proxy._forward(request))

    assert response.status_code == 401
    assert response.headers[_proxy.AUTH_STATE_HEADER] == _proxy.AUTH_STATE_PRESERVED


def test_me_401_is_authoritative_without_recursive_probe():
    stored = {"shared_server_token": "token-a"}
    with (
        mock.patch.object(_proxy, "_probe_token_state") as probe,
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ),
    ):
        state = _proxy._handle_auth_failure("shared_server_token", "token-a", "/api/auth/me")

    assert state == _proxy.AUTH_STATE_INVALID
    assert stored["shared_server_token"] is None
    probe.assert_not_called()


def test_auth_middleware_marks_missing_session_as_invalid():
    called = False

    async def call_next(_request):
        nonlocal called
        called = True
        return Response(status_code=200)

    with (
        mock.patch.object(main_app, "AUTH_ENABLED", True),
        mock.patch.object(main_app, "session_token", return_value=None),
    ):
        response = asyncio.run(main_app.auth_enforcement(_request(), call_next))

    assert response.status_code == 401
    assert response.headers[_proxy.AUTH_STATE_HEADER] == _proxy.AUTH_STATE_INVALID
    assert called is False


def test_auth_middleware_marks_route_401_as_preserved_for_valid_session():
    async def call_next(_request):
        return Response(status_code=401)

    account = {
        "email": "member@example.com",
        "status": "approved",
        "password_changed_at": None,
    }
    with (
        mock.patch.object(main_app, "AUTH_ENABLED", True),
        mock.patch.object(main_app, "session_token", return_value="valid-token"),
        mock.patch.object(main_app.auth_svc, "verify_token", return_value="member@example.com"),
        mock.patch.object(main_app.repo, "get_account", return_value=account),
    ):
        response = asyncio.run(main_app.auth_enforcement(_request(), call_next))

    assert response.status_code == 401
    assert response.headers[_proxy.AUTH_STATE_HEADER] == _proxy.AUTH_STATE_PRESERVED


def test_real_http_401_keeps_valid_token_after_me_confirmation(auth_probe_server):
    server_url, _handler = auth_probe_server
    stored = {"shared_server_token": "token-a"}
    with (
        mock.patch.object(_proxy, "base_url", return_value=server_url),
        mock.patch.object(_proxy, "token", return_value="token-a"),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ),
        pytest.raises(HTTPException) as raised,
    ):
        _proxy.proxy_json("GET", "/api/denied")

    assert raised.value.headers == {_proxy.AUTH_STATE_HEADER: _proxy.AUTH_STATE_PRESERVED}
    assert stored["shared_server_token"] == "token-a"


def test_real_http_401_clears_token_only_after_me_401(auth_probe_server):
    server_url, handler = auth_probe_server
    handler.me_status = 401
    stored = {"shared_server_token": "token-a"}
    with (
        mock.patch.object(_proxy, "base_url", return_value=server_url),
        mock.patch.object(_proxy, "token", return_value="token-a"),
        mock.patch.object(_proxy.repo, "get_setting", side_effect=lambda key: stored.get(key)),
        mock.patch.object(
            _proxy.repo, "set_setting", side_effect=lambda key, value: stored.__setitem__(key, value)
        ),
        pytest.raises(HTTPException) as raised,
    ):
        _proxy.proxy_json("GET", "/api/denied")

    assert raised.value.headers == {_proxy.AUTH_STATE_HEADER: _proxy.AUTH_STATE_INVALID}
    assert stored["shared_server_token"] is None


@pytest.fixture
def captured_upstream(monkeypatch):
    requests = []
    class Reply(io.BytesIO):
        status = 200
        def __init__(self):
            super().__init__(b'{"email":"member@example.test"}')
            self.headers = Message()
            self.headers["Content-Type"] = "application/json"
    def open_request(request, *, timeout):
        requests.append((request, timeout))
        return Reply()
    monkeypatch.setattr(_proxy, "_open", open_request)
    monkeypatch.setattr(_proxy, "base_url", lambda: "http://server.test")
    monkeypatch.setattr(_proxy, "token", lambda: "test-session-token")
    return requests


def _assert_own_relay_marker(request):
    values = [value for name, value in request.header_items() if name.lower() == "x-mvhub-relayed"]
    assert values == ["1"]


@pytest.mark.parametrize("caller", ["raw_request", "publish", "probe", "mcp"])
def test_common_auth_callers_mark_actual_upstream_request(captured_upstream, caller):
    if caller == "raw_request":
        result = _proxy.raw_request("POST", "http://server.test/api/auth/login", token="test-session-token", body={"email": "member@example.test"})
        assert result == (200, {"email": "member@example.test"})
    elif caller == "publish":
        result = publish._http_json("POST", "http://server.test/api/auth/access", token="test-session-token", body={"email": "member@example.test"})
        assert result == (200, {"email": "member@example.test"})
    elif caller == "probe":
        assert _proxy._probe_token_state("test-session-token") == "valid"
    else:
        assert mcp_v2._upstream_me("http://server.test", "test-session-token") == {"email": "member@example.test"}
    assert len(captured_upstream) == 1
    request, timeout = captured_upstream[0]
    assert request.get_header("Authorization") == "Bearer test-session-token"
    if caller in ("raw_request", "publish"):
        assert request.get_method() == "POST"
        assert json.loads(request.data) == {"email": "member@example.test"}
        assert timeout == 60
    else:
        assert request.get_method() == "GET" and request.full_url == "http://server.test/api/auth/me"
        assert request.data is None
        assert timeout == (_proxy._AUTH_PROBE_TIMEOUT_SECONDS if caller == "probe" else 5)
    _assert_own_relay_marker(request)


@pytest.mark.parametrize("incoming_marker", [None, "0", "true", "11", "1"])
def test_forward_uses_own_marker_instead_of_browser_header(captured_upstream, incoming_marker):
    request = _request("/api/auth/me")
    if incoming_marker is not None:
        request.scope["headers"] = [(b"x-mvhub-relayed", incoming_marker.encode())]
    assert not request.url.path.startswith(_proxy._STREAM_PREFIX)
    response = asyncio.run(_proxy._forward(request))
    assert response.status_code == 200 and json.loads(response.body) == {"email": "member@example.test"}
    assert len(captured_upstream) == 1
    upstream, timeout = captured_upstream[0]
    assert upstream.full_url == "http://server.test/api/auth/me" and timeout == 120
    assert upstream.get_header("Authorization") == "Bearer test-session-token"
    _assert_own_relay_marker(upstream)
