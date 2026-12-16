import asyncio
import threading
import time
from contextlib import nullcontext

import pytest

from app import active_account, main as app_main
from app.services.remote_realtime import ConfigStatus, RemoteRealtimeBridge


CONFIG = ("https://hub.test", "test-token")


class _Socket:
    async def recv(self):
        await asyncio.Future()


def _bridge(provider, connections, **options):
    def connect(uri, **kwargs):
        connections.put_nowait((uri, kwargs["additional_headers"]["Authorization"]))
        return nullcontext(_Socket())

    return RemoteRealtimeBridge(provider, lambda _: None, connect_factory=connect, **options)


def _start(bridge):
    # 실제 Event 대기 진입을 관찰한다. 설정 함수가 반환되기 전과 구분한다.
    waiting = asyncio.Event()
    bridge.start()
    wait = bridge._config_changed.wait

    async def observed_wait():
        assert not bridge._config_changed.is_set()
        waiting.set()
        return await wait()

    bridge._config_changed.wait = observed_wait
    return waiting


def test_only_an_empty_worker_token_marks_no_token(monkeypatch):
    monkeypatch.setattr(app_main._proxy, "is_worker_hub", lambda: False)
    monkeypatch.setattr(app_main._proxy, "token", lambda: None)
    assert app_main._remote_realtime_config() is None
    monkeypatch.setattr(app_main._proxy, "is_worker_hub", lambda: True)
    for token in (None, ""):
        monkeypatch.setattr(app_main._proxy, "token", lambda: token)
        assert app_main._remote_realtime_config() is ConfigStatus.NO_TOKEN


def test_invalidate_rereads_and_only_connects_with_token(monkeypatch):
    token = None
    reads = []

    def read_token():
        reads.append(time.monotonic())
        return token

    monkeypatch.setattr(app_main._proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(app_main._proxy, "token", read_token)
    monkeypatch.setattr(app_main._proxy, "base_url", lambda: CONFIG[0])

    async def scenario():
        nonlocal token
        connections = asyncio.Queue()
        bridge = _bridge(app_main._remote_realtime_config, connections)
        waiting = _start(bridge)
        try:
            await asyncio.wait_for(waiting.wait(), 1)
            for expected, token in enumerate((None, "", CONFIG[1]), start=2):
                waiting.clear()
                start = time.monotonic()
                await bridge.invalidate()
                if token:
                    assert await asyncio.wait_for(connections.get(), 1) == (
                        "wss://hub.test/ws", "Bearer test-token"
                    )
                else:
                    await asyncio.wait_for(waiting.wait(), 1)
                    assert connections.empty()
                assert len(reads) == expected
                assert 0 <= reads[-1] - start <= 1
                print(f"invalidate to read: {reads[-1] - start:.4f}s")
        finally:
            await bridge.stop()

    asyncio.run(scenario())


def test_invalidate_during_read_is_not_lost():
    release = threading.Event()

    async def scenario():
        loop = asyncio.get_running_loop()
        reading = asyncio.Event()
        connections = asyncio.Queue()

        def provider():
            if release.is_set():
                return CONFIG
            loop.call_soon_threadsafe(reading.set)
            release.wait(2)
            return ConfigStatus.NO_TOKEN

        bridge = _bridge(provider, connections)
        bridge.start()
        try:
            await asyncio.wait_for(reading.wait(), 1)
            await bridge.invalidate()
            release.set()
            await asyncio.wait_for(connections.get(), 1)
        finally:
            release.set()
            await bridge.stop()

    asyncio.run(scenario())


def test_token_without_invalidate_connects_on_first_fallback():
    async def scenario():
        current = ConfigStatus.NO_TOKEN
        connections = asyncio.Queue()
        bridge = _bridge(lambda: current, connections, no_token_poll_seconds=0.1)
        waiting = _start(bridge)
        try:
            await asyncio.wait_for(waiting.wait(), 1)
            waiting.clear()
            current = CONFIG
            await asyncio.wait_for(connections.get(), 0.5)
            assert not waiting.is_set()
        finally:
            await bridge.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("case", ["busy"] * 3 + ["error", "whitespace", "newline", "wrong_type"])
def test_unavailable_config_retries_in_one_second(monkeypatch, case):
    reads = []

    def token():
        if len(reads) == 1 and case != "busy":
            if case == "error":
                raise OSError("read failed")
            return {"whitespace": "  ", "newline": "a\nb", "wrong_type": 0}[case]
        return CONFIG[1]

    monkeypatch.setattr(app_main._proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(app_main._proxy, "token", token)
    monkeypatch.setattr(app_main._proxy, "base_url", lambda: CONFIG[0])

    async def scenario():
        loop = asyncio.get_running_loop()
        attempted = asyncio.Event()
        connections = asyncio.Queue()

        def provider():
            reads.append(time.monotonic())
            try:
                return app_main._remote_realtime_config()
            finally:
                loop.call_soon_threadsafe(attempted.set)

        bridge = _bridge(provider, connections)
        try:
            with active_account.transition_lock if case == "busy" else nullcontext():
                bridge.start()
                await asyncio.wait_for(attempted.wait(), 1)
            await asyncio.wait_for(connections.get(), 1.5)
            assert len(reads) == 2
            delay = reads[1] - reads[0]
            assert 0.95 <= delay <= 1.5
            print(f"{case} to retry: {delay:.4f}s")
        finally:
            await bridge.stop()

    asyncio.run(scenario())


def test_no_token_invalidates_team_and_stops_config_comparisons():
    async def scenario():
        bridge = RemoteRealtimeBridge(lambda: ConfigStatus.NO_TOKEN, lambda _: None)
        bridge._session = object()
        bridge._confirmed = CONFIG
        assert not await bridge.team_ready()
        assert bridge._confirmed is None
        assert bridge._session is None
        await asyncio.wait_for(bridge._wait_until_config_change(CONFIG), 0.5)
        await asyncio.wait_for(bridge._wait_or_config_change(15, CONFIG), 0.5)

    asyncio.run(scenario())


def test_stop_and_restart_interrupt_no_token_wait():
    bridge = RemoteRealtimeBridge(lambda: ConfigStatus.NO_TOKEN, lambda _: None)

    async def scenario():
        waiting = _start(bridge)
        await asyncio.wait_for(waiting.wait(), 1)
        start = time.monotonic()
        await asyncio.wait_for(bridge.stop(), 0.5)
        assert time.monotonic() - start < 0.5
        assert bridge.stats()["state"] == "stopped"

    asyncio.run(scenario())
    asyncio.run(scenario())


@pytest.mark.parametrize("result", [None, ConfigStatus.NO_TOKEN])
def test_idle_reads_in_300_virtual_seconds(monkeypatch, result):
    # None 경로는 변경 전과 같은 1초 간격이다. 두 경로 모두 대기 시간만 가상으로 보낸다.
    elapsed = reads = 0

    def provider():
        nonlocal reads
        reads += 1
        return result

    async def advance(seconds):
        nonlocal elapsed
        elapsed += seconds
        if elapsed >= 300:
            raise asyncio.CancelledError

    async def expire(wait, timeout):
        wait.close()
        assert timeout == 30
        await advance(timeout)
        raise asyncio.TimeoutError

    async def scenario():
        bridge = RemoteRealtimeBridge(provider, lambda _: None)
        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "sleep", advance)
            patch.setattr(asyncio, "wait_for", expire)
            with pytest.raises(asyncio.CancelledError):
                await bridge._run()

    asyncio.run(scenario())
    print(f"{result}: {reads} reads in {elapsed}s")
    if result is None:
        assert reads == 300
    else:
        assert 1 <= reads <= 12
