import asyncio
import json
import ssl
import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response
from websockets.datastructures import Headers
from test_shared_transport import certificates, required_tls
from app.services import shared_transport
from types import SimpleNamespace

from app.main import _websocket_session_token
from app.services.remote_realtime import (
    RemoteRealtimeBridge,
    RemoteRealtimeEvent,
    decode_event,
    relay_event,
    websocket_uri,
)


@pytest.mark.parametrize('secure', [False, True])
@pytest.mark.parametrize('other_host', [False, True])
def test_real_handshake_redirect_does_not_resend_secrets(required_tls, monkeypatch, secure, other_host):
    monkeypatch.setattr(shared_transport, 'TLS_REQUIRED', secure)
    async def scenario():
        seen = []
        context = None
        if secure:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(str(required_tls[1]), str(required_tls[0]))
        async def redirect(connection, request):
            seen.append((request.path, request.headers.get('Authorization'), request.headers.get('Cookie')))
            host = 'localhost' if other_host else '127.0.0.1'
            port = connection.local_address[1]
            location = f'{"wss" if secure else "ws"}://{host}:{port}/target'
            return Response(302, 'Found', Headers({'Location': location}), b'')
        async def handler(ws):
            pytest.fail('redirect handshake must not open a websocket')
        async with serve(handler, '127.0.0.1', 0, ssl=context, process_request=redirect) as server:
            base = f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}'
            bridge = RemoteRealtimeBridge(lambda: (base, 'synthetic'), lambda event: None)
            with pytest.raises(InvalidStatus):
                await bridge._consume((base, 'synthetic'))
        assert seen == [('/ws', 'Bearer synthetic', 'ch_session=synthetic')]
    asyncio.run(scenario())


class FakeNotifier:
    def __init__(self):
        self.library = []
        self.domains = []

    def notify_mutation(self, account_uid=None, origin=None, source="local"):
        self.library.append((account_uid, origin, source))

    def notify_domain(self, event_type, origin=None, source="local"):
        self.domains.append((event_type, origin, source))


class FakeSocket:
    def __init__(self, messages):
        self.messages = list(messages)

    async def recv(self):
        if self.messages:
            return self.messages.pop(0)
        await asyncio.Future()


class FakeConnection:
    def __init__(self, socket=None, error=None):
        self.socket = socket
        self.error = error

    async def __aenter__(self):
        if self.error:
            raise self.error
        return self.socket

    async def __aexit__(self, exc_type, exc, tb):
        return False


def test_websocket_uri_never_contains_token_and_preserves_base_path():
    assert websocket_uri("http://server.test:8010") == "ws://server.test:8010/ws"
    assert websocket_uri("https://hub.test/base/") == "wss://hub.test/base/ws"
    assert "secret" not in websocket_uri("https://hub.test")


def test_decode_allows_only_data_less_change_events_and_validates_origins():
    raw = json.dumps(
        {
            "type": "synced",
            "origins": [
                {"client_id": "client_test_123", "mutation_id": "mutation_test_123"}
            ],
        }
    )
    assert decode_event(raw) == RemoteRealtimeEvent(
        "synced", (("client_test_123", "mutation_test_123"),)
    )
    assert decode_event(json.dumps({"type": "progress", "result_url": "secret"})) is None
    assert decode_event(json.dumps({"type": "queued", "id": "private"})) is None
    assert decode_event("not-json") is None

    # 허용된 신호라도 출처가 손상되면 일부만 믿지 않고 안전한 전체 reload로 바꾼다.
    malformed = decode_event(
        json.dumps(
            {
                "type": "assets_changed",
                "origins": [{"client_id": "bad", "mutation_id": "also-bad"}],
            }
        )
    )
    assert malformed == RemoteRealtimeEvent("assets_changed", None)


def test_relay_maps_remote_domains_to_local_manager_contract():
    notifier = FakeNotifier()
    origin = ("client_test_123", "mutation_test_123")
    relay_event(RemoteRealtimeEvent("synced", (origin,)), notifier)
    relay_event(RemoteRealtimeEvent("assets_changed", None), notifier)
    relay_event(RemoteRealtimeEvent("manage_changed", (origin,)), notifier)
    assert notifier.library == [(None, origin, "remote")]
    assert notifier.domains == [
        ("assets_changed", None, "remote"),
        ("manage_changed", origin, "remote"),
    ]


def test_websocket_auth_prefers_bearer_without_putting_token_in_query():
    ws = SimpleNamespace(
        headers={"authorization": "Bearer bridge-token"},
        cookies={"ch_session": "cookie-token"},
        query_params={"token": "query-token"},
    )
    assert _websocket_session_token(ws, "ch_session") == "bridge-token"


def test_bridge_sends_secret_only_in_headers_and_reacts_to_config_change():
    async def scenario():
        current = [("https://hub.test", "test.jwt.token")]
        calls = []
        received = []

        def connect(uri, **kwargs):
            calls.append((uri, kwargs))
            payload = json.dumps({"type": "manage_changed"})
            return FakeConnection(FakeSocket([payload]))

        def handle(event):
            received.append(event)
            current[0] = None

        bridge = RemoteRealtimeBridge(
            lambda: current[0],
            handle,
            connect_factory=connect,
            config_poll_seconds=0.01,
            connected_config_poll_seconds=0.01,
        )
        await bridge._consume(("https://hub.test", "test.jwt.token"))
        return bridge.stats(), calls, received

    stats, calls, received = asyncio.run(scenario())
    uri, kwargs = calls[0]
    assert uri == "wss://hub.test/ws"
    assert "test.jwt.token" not in uri
    assert kwargs["additional_headers"]["Authorization"] == "Bearer test.jwt.token"
    assert kwargs["additional_headers"]["Cookie"] == "ch_session=test.jwt.token"
    assert received == [RemoteRealtimeEvent("manage_changed", None)]
    assert stats["relayed_events"] == 1
    assert stats["connected"] is False


def test_bridge_reconnects_after_failure_and_stop_cleans_task():
    async def scenario():
        current = [("http://hub.test", "token")]
        delivered = asyncio.Event()
        calls = 0

        def connect(uri, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return FakeConnection(error=OSError("offline"))
            return FakeConnection(FakeSocket([json.dumps({"type": "synced"})]))

        seen = []

        def handle(event):
            seen.append(event)
            if len(seen) >= 6:  # 따라잡기 5건(첫 시도가 실패했다 — 53회차) + 실제 synced 1건
                current[0] = None
                delivered.set()

        bridge = RemoteRealtimeBridge(
            lambda: current[0],
            handle,
            connect_factory=connect,
            config_poll_seconds=0.01,
            connected_config_poll_seconds=0.01,
            min_backoff_seconds=0,
            max_backoff_seconds=0,
        )
        bridge.start()
        bridge.start()  # 중복 start가 연결을 두 개 만들면 안 된다.
        await asyncio.wait_for(delivered.wait(), timeout=1)
        await bridge.stop()
        return bridge.stats(), calls

    stats, calls = asyncio.run(scenario())
    assert calls == 2
    assert stats["reconnect_attempts"] == 1
    assert stats["relayed_events"] == 1
    # 첫 시도가 실패했다가 나중에 붙었다 — 그 사이 다른 PC 의 변경을 놓쳤으므로 따라잡는다(53회차: 전엔 0 이라
    #  완료 카드만 있는 캔버스처럼 주기 조회가 없는 화면은 다음 신호까지 옛 상태였다. 브라우저 progressSocket 과 같은 계약).
    assert stats["catchup_reloads"] == 1
    assert stats["state"] == "stopped"
    assert stats["connected"] is False


def test_bridge_reconnect_after_established_connection_fires_catchup_reload():
    """★코덱스 P1 — 브리지가 끊긴 동안의 신호는 복구 불가(서버에 cursor 없음)이므로,
    '실제로 연결됐다가 끊긴' 재연결이면 세 도메인에 출처 없는 reload 를 한 번씩 흘려
    로컬 브라우저가 전체 재조회로 따라잡아야 한다(브라우저 progressSocket 과 같은 계약)."""

    async def scenario():
        current = [("http://hub.test", "token")]
        received = []
        done = asyncio.Event()
        calls = 0

        class DyingSocket(FakeSocket):
            async def recv(self):
                raise OSError("connection lost")

        def connect(uri, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return FakeConnection(DyingSocket([]))  # 연결은 됐다가 곧 죽는다
            return FakeConnection(FakeSocket([json.dumps({"type": "synced"})]))

        def handle(event):
            received.append(event)
            if len(received) >= 6:  # catch-up 5건 + 실제 synced 1건
                current[0] = None
                done.set()

        bridge = RemoteRealtimeBridge(
            lambda: current[0],
            handle,
            connect_factory=connect,
            config_poll_seconds=0.01,
            connected_config_poll_seconds=0.01,
            min_backoff_seconds=0,
            max_backoff_seconds=0,
        )
        bridge.start()
        await asyncio.wait_for(done.wait(), timeout=1)
        await bridge.stop()
        return received, bridge.stats()

    received, stats = asyncio.run(scenario())
    catchup = received[:5]
    assert len(received) == 6
    assert {event.event_type for event in catchup} == {
        "synced",
        "assets_changed",
        "manage_changed", "team_changed", "team_comments_changed",
    }
    assert all(event.origins is None for event in catchup)
    assert stats["catchup_reloads"] == 1


def test_bridge_does_not_retry_same_token_after_policy_rejection():
    class PolicyRejected(Exception):
        code = 1008

    async def scenario():
        current = [("http://hub.test", "expired-token")]
        delivered = asyncio.Event()
        calls = []

        def connect(uri, **kwargs):
            calls.append(current[0][1])
            if current[0][1] == "expired-token":
                return FakeConnection(error=PolicyRejected())
            return FakeConnection(FakeSocket([json.dumps({"type": "synced"})]))

        def handle(event):
            current[0] = None
            delivered.set()

        bridge = RemoteRealtimeBridge(
            lambda: current[0],
            handle,
            connect_factory=connect,
            config_poll_seconds=0.01,
            connected_config_poll_seconds=0.01,
            min_backoff_seconds=0,
            max_backoff_seconds=0,
        )
        bridge.start()
        await asyncio.sleep(0.06)
        calls_before_login = list(calls)
        state_before_login = bridge.stats()["state"]
        current[0] = ("http://hub.test", "fresh-token")
        await asyncio.wait_for(delivered.wait(), timeout=1)
        await bridge.stop()
        return calls_before_login, state_before_login, calls, bridge.stats()

    calls_before_login, state_before_login, calls, stats = asyncio.run(scenario())
    assert calls_before_login == ["expired-token"]
    assert state_before_login == "auth_required"
    assert calls == ["expired-token", "fresh-token"]
    assert stats["reconnect_attempts"] == 1


def test_bridge_sends_app_level_text_heartbeat(monkeypatch):
    # 서버 유령 수거(90초 무수신 1001)는 텍스트 수신만 살아있음으로 치므로, 브리지는
    # 프로토콜 ping 과 별개로 브라우저와 같은 텍스트 "ping" 하트비트를 보내야 한다.
    from app.services import remote_realtime as rr

    monkeypatch.setattr(rr, "_HEARTBEAT_SECONDS", 0.02)

    async def scenario():
        current = [("https://hub.test", "tok")]
        sent = []

        class HeartbeatSocket(FakeSocket):
            async def send(self, data):
                sent.append(data)
                if len(sent) >= 3:
                    current[0] = None  # 두 번 확인했으면 설정 변경으로 종료시킨다

        def connect(uri, **kwargs):
            return FakeConnection(HeartbeatSocket([]))

        bridge = RemoteRealtimeBridge(
            lambda: current[0],
            lambda event: None,
            connect_factory=connect,
            config_poll_seconds=0.01,
            connected_config_poll_seconds=0.01,
        )
        await bridge._consume(("https://hub.test", "tok"))
        return sent

    sent = asyncio.run(scenario())
    assert json.loads(sent[0]) == {"type": "team_watch", "version": 1}
    assert len(sent) >= 3
    assert all(message == "ping" for message in sent[1:])


@pytest.mark.parametrize("replacement", [None, ("https://hub.test", "other"), ("https://new.test", "token")])
def test_team_watch_matches_live_config_and_drops_late_status(replacement):
    async def scenario():
        config = ("https://hub.test", "token")
        current = [config]
        statuses, sent = [], []
        notifier = FakeNotifier()
        status = json.dumps({"type": "team_watch_status", "version": 1, "ready": True})
        idle = asyncio.Event()

        async def on_status(ready):
            statuses.append(ready)

        class Socket(FakeSocket):
            async def send(self, data):
                sent.append(json.loads(data))

            async def recv(self):
                if self.messages:
                    return await super().recv()
                idle.set()
                await release.wait()
                return status

        release = asyncio.Event()
        sock = Socket([status] + [json.dumps({"type": kind, "id": "discard", "origins": [{}]})
                                 for kind in ("team_changed", "team_comments_changed")])
        bridge = RemoteRealtimeBridge(lambda: current[0], lambda event: relay_event(event, notifier),
                                      on_team_status=on_status, connect_factory=lambda *a, **k: FakeConnection(sock))
        assert not await bridge.team_ready()
        task = asyncio.create_task(bridge._consume(config))
        await asyncio.wait_for(idle.wait(), 1)
        assert sent == [{"type": "team_watch", "version": 1}]
        assert await bridge.team_ready()
        assert notifier.domains == [("team_changed", None, "remote"), ("team_comments_changed", None, "remote")]
        current[0] = replacement
        assert not await bridge.team_ready()
        current[0] = config
        release.set()
        await asyncio.wait_for(task, 1)
        assert statuses == [True, False]
        assert not await bridge.team_ready()

    asyncio.run(scenario())


def test_team_watch_disconnect_and_legacy():
    async def scenario(supported):
        statuses = []

        async def on_status(ready):
            statuses.append(ready)

        config = ("https://hub.test", "token")

        class Socket(FakeSocket):
            async def recv(self):
                if self.messages:
                    return await super().recv()
                assert await bridge.team_ready() is supported
                raise OSError("offline")

        socket = Socket([json.dumps({"type": "team_watch_status", "version": 1, "ready": True})] if supported else [])
        bridge = RemoteRealtimeBridge(lambda: config, lambda _: None, on_team_status=on_status,
                                      connect_factory=lambda *a, **k: FakeConnection(socket))
        with pytest.raises(OSError):
            await bridge._consume(config)
        assert statuses == ([True, False] if supported else [])
        assert not await bridge.team_ready()

    for supported in (True, False):
        asyncio.run(scenario(supported))
