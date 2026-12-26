"""앱 부팅 백그라운드 작업과 예외 종료 cleanup 수명주기 회귀."""

from __future__ import annotations

import asyncio
import threading
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app import main
from app.routers import _telemetry
from app.services import asset_watcher, history_autofill, media_cache


@pytest.fixture
def heartbeat_application(monkeypatch):
    import mimetypes
    from app.services import async_tools, thumbs, windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(mimetypes,'inited',True)
    monkeypatch.setattr(windows_drag,'start_background',lambda:None)
    monkeypatch.setattr(windows_drag,'stop',lambda:None)
    monkeypatch.setattr(async_tools,'native_drag_executor',lambda:None)
    monkeypatch.setattr(async_tools,'stop_native_drag_executor',lambda:None)
    monkeypatch.setattr(media_cache,'stop_remote_downloads',lambda:None)
    monkeypatch.setattr(thumbs,'stop_web_thumb_executor',lambda:None)
    monkeypatch.setattr(main,'_stop_clean_feed',AsyncMock())
    @asynccontextmanager
    async def application(_app):
        yield
    monkeypatch.setattr(main,'_application_lifespan',application)
    yield
    assert not main._native_drag_heartbeats


@pytest.mark.parametrize('flag',[None,'0'])
def test_heartbeat_off_creates_no_task_timer_clock_or_coroutine(monkeypatch,flag):
    if flag is None: monkeypatch.delenv('MVHUB_DRAG_TRACE',raising=False)
    else: monkeypatch.setenv('MVHUB_DRAG_TRACE',flag)
    fail = lambda *_args,**_kwargs: pytest.fail('trace-off heartbeat did work')
    monkeypatch.setattr(main.asyncio,'create_task',fail)
    monkeypatch.setattr(main.asyncio,'get_running_loop',fail)
    monkeypatch.setattr(main,'_native_drag_loop_heartbeat',fail)
    monkeypatch.setattr(main.time,'perf_counter_ns',fail)
    assert main._start_native_drag_heartbeat() is None


def test_heartbeat_records_qpc_gap_delay_and_request_zero_without_catching_up(monkeypatch):
    from app.services import windows_drag
    times = iter([1_000_000_000,1_010_000_000,1_037_000_000])
    monkeypatch.setattr(main.time,'perf_counter_ns',lambda:next(times))
    records, waits = [], []
    monkeypatch.setattr(windows_drag,'trace',lambda stage,events,**values:records.append((stage,events,values)))
    async def sleep(interval):
        waits.append(interval)
        if len(waits)==3: raise asyncio.CancelledError()
    monkeypatch.setattr(main.asyncio,'sleep',sleep)
    with pytest.raises(asyncio.CancelledError): asyncio.run(main._native_drag_loop_heartbeat())
    assert waits==[.01,.01,.01]
    assert records==[
        ('loop_heartbeat',[{'interval_ms':10.0,'delay_ms':0}],{'request_id':0,'at_ns':1_010_000_000,'elapsed_ms':10.0}),
        ('loop_heartbeat',[{'interval_ms':27.0,'delay_ms':17.0}],{'request_id':0,'at_ns':1_037_000_000,'elapsed_ms':27.0}),
    ]


def test_lifespan_heartbeat_is_shared_across_nested_entry_and_reaped_before_reentry(heartbeat_application,monkeypatch):
    from app.services import windows_drag
    beats, tasks = [], []
    original = asyncio.create_task
    def create(coro,**kwargs):
        task = original(coro,**kwargs)
        if kwargs.get('name')=='native-drag-loop-heartbeat': tasks.append(task)
        return task
    monkeypatch.setattr(main.asyncio,'create_task',create)
    monkeypatch.setattr(windows_drag,'trace',lambda stage,*args,**kwargs:beats.append(stage))
    async def wait_for_beat(previous):
        async with asyncio.timeout(2):
            while len(beats)<=previous: await asyncio.sleep(.002)
    async def scenario():
        loop = asyncio.get_running_loop()
        async with main.lifespan(main.app):
            task = main._native_drag_heartbeats[loop][0]
            async with main.lifespan(main.app):
                assert main._native_drag_heartbeats[loop]==(task,2)
                assert len(tasks)==1
                await wait_for_beat(0)
            assert not task.done() and main._native_drag_heartbeats[loop]==(task,1)
            await wait_for_beat(len(beats))
        assert task.done() and not main._native_drag_heartbeats
        async with main.lifespan(main.app):
            assert len(tasks)==2 and tasks[1] is not task
            await wait_for_beat(len(beats))
        assert all(task.done() for task in tasks)
    asyncio.run(scenario())


@pytest.mark.parametrize('failure',['startup','running','task_creation'])
def test_lifespan_heartbeat_cleanup_covers_startup_running_and_task_creation_errors(heartbeat_application,monkeypatch,failure):
    import inspect
    tasks, rejected = [], []
    original = asyncio.create_task
    def create(coro,**kwargs):
        if kwargs.get('name')=='native-drag-loop-heartbeat' and failure=='task_creation':
            rejected.append(coro)
            raise RuntimeError('task_creation')
        task = original(coro,**kwargs)
        if kwargs.get('name')=='native-drag-loop-heartbeat': tasks.append(task)
        return task
    monkeypatch.setattr(main.asyncio,'create_task',create)
    @asynccontextmanager
    async def application(_app):
        if failure=='startup': raise RuntimeError('startup')
        yield
    monkeypatch.setattr(main,'_application_lifespan',application)
    async def scenario():
        with pytest.raises(RuntimeError,match=failure):
            async with main.lifespan(main.app):
                await asyncio.sleep(.015)
                raise RuntimeError('running')
        assert not main._native_drag_heartbeats and all(task.done() for task in tasks)
        assert all(inspect.getcoroutinestate(coro)==inspect.CORO_CLOSED for coro in rejected)
    asyncio.run(scenario())


def test_heartbeat_keeps_loop_running_behind_blocked_output_then_cancels_before_log_drain(heartbeat_application,monkeypatch):
    import json
    import logging
    from app.services import operational_logging, windows_drag
    entered, release = threading.Event(), threading.Event()
    rows = []
    class Sink(logging.Handler):
        def emit(self,record):
            if record.getMessage()=='block':
                entered.set()
                assert release.wait(4)
            rows.append(json.loads(operational_logging.JsonLineFormatter().format(record)))
    root = logging.getLogger()
    monkeypatch.setattr(root,'handlers',[Sink()])
    monkeypatch.setattr(root,'level',logging.INFO)
    monkeypatch.setattr(root,'_cache',{})
    monkeypatch.setattr(windows_drag._log,'handlers',[])
    monkeypatch.setattr(windows_drag._log,'level',logging.INFO)
    monkeypatch.setattr(windows_drag._log,'disabled',False)
    monkeypatch.setattr(windows_drag._log,'propagate',True)
    monkeypatch.setattr(windows_drag._log,'_cache',{})
    async def scenario():
        context = main.lifespan(main.app)
        await context.__aenter__()
        state = operational_logging._QUEUED_OUTPUT
        task = main._native_drag_heartbeats[asyncio.get_running_loop()][0]
        stopping = None
        try:
            root.info('block')
            async with asyncio.timeout(2):
                while not entered.is_set() or state.queue.qsize()<2: await asyncio.sleep(.002)
            assert not rows and not task.done()
            stopping = asyncio.create_task(context.__aexit__(None,None,None))
            async with asyncio.timeout(2):
                while not state.closing: await asyncio.sleep(.002)
            assert task.done() and not stopping.done() and not rows
        finally:
            release.set()
            if stopping is None: await context.__aexit__(None,None,None)
            else: await stopping
        beats = [row['drag_trace'] for row in rows if 'drag_trace' in row]
        assert len(beats)>=2
        assert all(beat['stage']=='loop_heartbeat' and beat['request_id']==0 for beat in beats)
        assert all(beat['at_ns']>0 and beat['elapsed_ms']==beat['events'][0]['interval_ms'] for beat in beats)
        assert operational_logging._QUEUED_OUTPUT is None and not main._native_drag_heartbeats
    asyncio.run(scenario())


@pytest.mark.parametrize('enabled', [False, True])
@pytest.mark.parametrize('frontend', [b'1797000000000:3', b'account/private-path', b'1:2\nsecret'])
def test_native_trace_links_frontend_segments_to_server_request_only_when_enabled(monkeypatch, enabled, frontend):
    from app.services import windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if enabled else '0')
    events = []
    monkeypatch.setattr(windows_drag, 'trace', lambda stage, entries=None, **kwargs:
        events.append((stage, entries, windows_drag._trace_request.get())))
    async def app(scope, receive, send):
        await send({'type':'http.response.start', 'status':200, 'headers':[]})
        await send({'type':'http.response.body', 'body':b'ok'})
    async def receive():
        return {'type':'http.request', 'body':b'', 'more_body':False}
    async def send(message):
        pass
    asyncio.run(main._NativeDragTraceMiddleware(app, stage='http', root=True)(
        {'type':'http', 'method':'POST', 'path':'/api/assets/native-drag-generations',
         'headers':[(b'x-mvhub-drag-trace-request', frontend)]}, receive, send))
    linked = [entry for entry in events if entry[0] == 'frontend_request']
    if enabled and frontend == b'1797000000000:3':
        assert len(linked) == 1 and linked[0][2] > 0
        assert linked[0][1] == [{'frontend_request_id':'1797000000000:3'}]
    else:
        assert linked == []


def test_mimetypes_initialization_runs_off_loop_once_before_serving(monkeypatch):
    import mimetypes
    from app.services import async_tools, thumbs, windows_drag
    entered, release = threading.Event(), threading.Event()
    calls = []
    monkeypatch.setattr(mimetypes, 'inited', False)
    def initialize():
        calls.append(threading.get_ident())
        entered.set()
        assert release.wait(3)
        mimetypes.inited = True
    monkeypatch.setattr(mimetypes, 'init', initialize)
    monkeypatch.setattr(windows_drag, 'start_background', lambda: None)
    monkeypatch.setattr(windows_drag, 'stop', lambda: None)
    monkeypatch.setattr(async_tools, 'native_drag_executor', lambda: None)
    monkeypatch.setattr(async_tools, 'stop_native_drag_executor', lambda: None)
    monkeypatch.setattr(thumbs, 'stop_web_thumb_executor', lambda: None)
    monkeypatch.setattr(main, '_stop_clean_feed', AsyncMock())
    @asynccontextmanager
    async def application(_app):
        assert mimetypes.inited
        yield
    monkeypatch.setattr(main, '_application_lifespan', application)
    async def scenario():
        loop_thread = threading.get_ident()
        async def serve():
            async with main.lifespan(main.app):
                assert mimetypes.inited
        first = asyncio.create_task(serve())
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            await asyncio.sleep(.01)
            assert not first.done() and calls == [calls[0]] and calls[0] != loop_thread
        finally:
            release.set()
        await first
        await serve()
        assert len(calls) == 1
    asyncio.run(scenario())


@pytest.mark.parametrize('failure', [None, 'startup', 'running'])
def test_lifespan_restores_access_and_root_handlers_after_reentry_or_failure(monkeypatch, failure):
    import logging
    from app.services import async_tools, operational_logging, thumbs, windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    root, access = logging.getLogger(), logging.getLogger('uvicorn.access')
    rows = []
    class Sink(logging.Handler):
        def emit(self, record):
            rows.append(record.getMessage())
    sink, access_sink = Sink(), Sink()
    monkeypatch.setattr(root, 'handlers', [sink])
    monkeypatch.setattr(root, 'level', logging.INFO)
    monkeypatch.setattr(access, 'handlers', [access_sink])
    monkeypatch.setattr(access, 'level', logging.INFO)
    monkeypatch.setattr(access, 'propagate', False)
    monkeypatch.setattr(windows_drag, 'start_background', lambda: None)
    monkeypatch.setattr(windows_drag, 'stop', lambda: None)
    monkeypatch.setattr(async_tools, 'native_drag_executor', lambda: None)
    monkeypatch.setattr(async_tools, 'stop_native_drag_executor', lambda: None)
    monkeypatch.setattr(thumbs, 'stop_web_thumb_executor', lambda: None)
    monkeypatch.setattr(main, '_stop_clean_feed', AsyncMock())
    @asynccontextmanager
    async def application(_app):
        if failure == 'startup':
            raise RuntimeError('startup')
        yield
    monkeypatch.setattr(main, '_application_lifespan', application)
    async def scenario():
        for _ in range(2):
            async def serve():
                async with main.lifespan(main.app):
                    root.info('stage')
                    access.info('access')
                    if failure == 'running':
                        raise RuntimeError('running')
            if failure:
                with pytest.raises(RuntimeError, match=failure):
                    await serve()
            else:
                await serve()
            assert root.handlers == [sink] and access.handlers == [access_sink]
            assert operational_logging._QUEUED_OUTPUT is None
    asyncio.run(scenario())
    assert rows.count('stage') == rows.count('access') == (0 if failure == 'startup' else 2)
    root.info('after')
    assert rows[-1] == 'after'


@pytest.mark.parametrize("failure", [None, "startup", "running"])
def test_native_drag_helper_is_started_and_reaped_even_on_lifespan_failure(monkeypatch, failure):
    from app.services import windows_drag
    events = []

    @asynccontextmanager
    async def application(_app):
        if failure == "startup":
            raise RuntimeError("startup")
        yield

    monkeypatch.setattr(main, "_application_lifespan", application)
    monkeypatch.setattr(main, "_stop_clean_feed", AsyncMock())
    monkeypatch.setattr(main, "log_event", lambda *args, **kwargs: None)
    monkeypatch.setattr(windows_drag, "start_background", lambda: events.append("start"))
    monkeypatch.setattr(windows_drag, "stop", lambda: events.append("stop"))
    relay = main._proxy._relay_executor()
    stream = main._proxy._relay_executor(stream=True)

    async def run():
        async with main.lifespan(main.app):
            events.append("running")
            if failure == "running":
                raise RuntimeError("running")
    if failure:
        with pytest.raises(RuntimeError, match=failure):
            asyncio.run(run())
    else:
        asyncio.run(run())
    assert events == (["start", "stop"] if failure == "startup" else ["start", "running", "stop"])
    with pytest.raises(RuntimeError, match="shutdown"):
        relay.submit(lambda: None)
    with pytest.raises(RuntimeError, match="shutdown"):
        stream.submit(lambda: None)


def test_worker_backup_bootstrap_leaves_readiness_and_waits_for_copy_on_cancel():
    started = threading.Event()
    release = threading.Event()

    def slow_bootstrap() -> None:
        started.set()
        release.wait(timeout=2)

    async def scenario() -> None:
        with patch.object(
            main, "queue_latest_local_backup", side_effect=slow_bootstrap
        ), patch.object(main.periodic_worker_backup, "start") as worker_start:
            task = main._start_worker_backup_bootstrap()
            assert await asyncio.to_thread(started.wait, 1)
            assert not task.done()  # readiness 경로는 이 작업을 await하지 않는다.
            task.cancel()
            await asyncio.sleep(0.01)
            assert not task.done()  # 취소 뒤에도 실제 executor 작업 종료를 기다린다.
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            worker_start.assert_called_once_with()

    try:
        asyncio.run(scenario())
    finally:
        release.set()


def test_lifespan_injected_exception_still_runs_cleanup_in_original_order(tmp_path):
    cleanup_order: list[str] = []

    def async_cleanup(name: str):
        async def run() -> None:
            cleanup_order.append(name)

        return run

    fake_repo = SimpleNamespace(
        ensure_default_worker=lambda: None,
        sweep_expired_generation_claims=lambda: [],
        fail_orphaned_jobs=lambda: 0,
        reconcile_duplicates=lambda: 0,
        creator_uid_remap_plan=lambda: {
            "total_acct_rows": 0,
            "changes": [],
            "unmapped": [],
        },
        migrate_all_acct_to_creator_uid=lambda: 0,
        migrate_legacy_soft_deleted=lambda: 0,
        reconcile_with_main=lambda: 0,
        backfill_creator_uids=lambda: 0,
        link_accounts_to_creators=lambda: 0,
    )

    async def scenario() -> None:
        with ExitStack() as stack:
            stack.enter_context(patch.object(main, "repo", fake_repo))
            stack.enter_context(patch.object(main, "AUTH_ENABLED", False))
            stack.enter_context(patch.object(main, "MANAGE_ENABLED", False))
            stack.enter_context(patch.object(main, "EXTERNAL_RECOVERY_ENABLED", False))
            stack.enter_context(patch.object(main, "_METRICS_LOG_INTERVAL", 0))
            stack.enter_context(
                patch.object(
                    main,
                    "configure_operational_logging",
                    return_value=Path(tmp_path) / "runtime.jsonl",
                )
            )
            stack.enter_context(patch.object(main, "log_event"))
            stack.enter_context(patch.object(main, "init_db"))
            stack.enter_context(patch.object(main, "ensure_dirs"))
            stack.enter_context(patch.object(main, "_should_bootstrap_admin", return_value=False))
            stack.enter_context(patch.object(main.comfy, "recover_interrupted_run_jobs"))
            stack.enter_context(patch.object(media_cache, "migrate_sharding", return_value=0))
            stack.enter_context(patch("threading.Thread", return_value=MagicMock()))
            stack.enter_context(patch.object(main.periodic_sync, "start"))
            stack.enter_context(patch.object(main.periodic_backup, "start"))
            stack.enter_context(patch.object(main.periodic_sweeper, "start"))
            stack.enter_context(patch.object(main.periodic_media_preservation, "start"))
            stack.enter_context(patch.object(main.periodic_share_state_reconciler, "start"))
            stack.enter_context(patch.object(main, "configure_share_state_router_deps"))
            stack.enter_context(patch.object(main._proxy, "is_worker_hub", return_value=False))
            stack.enter_context(patch.object(asset_watcher, "start"))
            stack.enter_context(
                patch.object(asset_watcher, "stop", side_effect=lambda: cleanup_order.append("asset"))
            )
            stack.enter_context(patch.object(_telemetry, "bind_telemetry_loop"))
            stack.enter_context(
                patch.object(
                    _telemetry,
                    "unbind_telemetry_loop",
                    side_effect=lambda _loop: cleanup_order.append("telemetry-unbind"),
                )
            )
            stack.enter_context(
                patch.object(history_autofill, "startup_history_audit", AsyncMock(return_value=None))
            )
            stack.enter_context(patch.object(history_autofill, "bind_history_loop"))
            stack.enter_context(
                patch.object(
                    history_autofill,
                    "stop_history_imports",
                    side_effect=async_cleanup("history"),
                )
            )
            stack.enter_context(
                patch.object(
                    history_autofill,
                    "unbind_history_loop",
                    side_effect=lambda _loop: cleanup_order.append("history-unbind"),
                )
            )
            stack.enter_context(
                patch.object(
                    main,
                    "shutdown_request_estimates",
                    side_effect=async_cleanup("estimates"),
                )
            )
            stack.enter_context(
                patch.object(main.periodic_backup, "stop", side_effect=async_cleanup("backup"))
            )
            stack.enter_context(
                patch.object(
                    main.periodic_worker_backup,
                    "stop",
                    side_effect=async_cleanup("worker-backup"),
                )
            )
            stack.enter_context(
                patch.object(main.periodic_sweeper, "stop", side_effect=async_cleanup("sweeper"))
            )
            stack.enter_context(
                patch.object(
                    main.periodic_share_state_reconciler,
                    "stop",
                    side_effect=async_cleanup("share-state"),
                )
            )
            stack.enter_context(
                patch.object(
                    main.periodic_media_preservation,
                    "stop",
                    side_effect=async_cleanup("media-preservation"),
                )
            )
            stack.enter_context(patch.object(main.remote_realtime_bridge, "start"))
            stack.enter_context(
                patch.object(
                    main.remote_realtime_bridge,
                    "stop",
                    side_effect=async_cleanup("remote-realtime"),
                )
            )

            with pytest.raises(RuntimeError, match="injected"):
                async with main._application_lifespan(main.app):
                    raise RuntimeError("injected")

    asyncio.run(scenario())
    assert cleanup_order == [
        "estimates",
        "backup",
        "worker-backup",
        "sweeper",
        "share-state",
        "media-preservation",
        "remote-realtime",
        # 텔레메트리를 예약할 수 있는 생산자(동기화·이력 보충)를 먼저 멈춘다 — 뒤에 멈추면 그들이
        # 끝나면서 드레인을 다시 예약하고 루프 연결까지 되살린다(2026-09-11 코덱스 리뷰).
        "history",
        "telemetry-unbind",
        "history-unbind",
        "asset",
    ]


def test_read_only_copy_server_starts_nothing_that_reaches_outside_the_copy(tmp_path):
    """서버 이사 연습·복원 드릴(READ_ONLY) — 사본 DB 의 경로로 운영 Comfy 입력 폴더를 청소하거나(청소기),
    NAS 를 훑거나(대장), CDN 을 받거나(media 보존), CLI 동기화를 돌리지 않는다. 자동 백업은 사본 폴더 안이라 그대로."""
    fake_repo = SimpleNamespace(
        ensure_default_worker=lambda: None,
        sweep_expired_generation_claims=lambda: [],
        fail_orphaned_jobs=lambda: 0,
        reconcile_duplicates=lambda: 0,
        creator_uid_remap_plan=lambda: {"total_acct_rows": 0, "changes": [], "unmapped": []},
        migrate_all_acct_to_creator_uid=lambda: 0,
        migrate_legacy_soft_deleted=lambda: 0,
        reconcile_with_main=lambda: 0,
        backfill_creator_uids=lambda: 0,
        link_accounts_to_creators=lambda: 0,
    )
    started: dict[str, MagicMock] = {}

    async def scenario() -> None:
        with ExitStack() as stack:
            for name, value in (
                ("repo", fake_repo),
                ("AUTH_ENABLED", True),
                ("READ_ONLY", True),
                ("MANAGE_ENABLED", False),
                ("EXTERNAL_RECOVERY_ENABLED", False),
                ("MEDIA_PRESERVATION_ENABLED", True),
                ("ASSET_REGISTRY_ENABLED", True),
                ("_METRICS_LOG_INTERVAL", 0),
            ):
                stack.enter_context(patch.object(main, name, value))
            stack.enter_context(
                patch.object(main, "configure_operational_logging", return_value=Path(tmp_path) / "runtime.jsonl")
            )
            for name in ("log_event", "init_db", "ensure_dirs", "configure_share_state_router_deps"):
                stack.enter_context(patch.object(main, name))
            stack.enter_context(patch.object(main, "_should_bootstrap_admin", return_value=False))
            stack.enter_context(patch.object(main, "shutdown_request_estimates", AsyncMock()))
            stack.enter_context(patch.object(main.comfy, "recover_interrupted_run_jobs"))
            stack.enter_context(patch.object(media_cache, "migrate_sharding", return_value=0))
            stack.enter_context(patch("threading.Thread", return_value=MagicMock()))
            stack.enter_context(patch.object(main._proxy, "is_worker_hub", return_value=False))
            for label, service in (
                ("sync", main.periodic_sync),
                ("backup", main.periodic_backup),
                ("sweeper", main.periodic_sweeper),
                ("media", main.periodic_media_preservation),
                ("share", main.periodic_share_state_reconciler),
                ("registry", main.asset_registry_controller),
            ):
                started[label] = stack.enter_context(patch.object(service, "start"))
                stack.enter_context(patch.object(service, "stop", AsyncMock()))
            stack.enter_context(patch.object(asset_watcher, "start"))
            stack.enter_context(patch.object(asset_watcher, "stop"))
            stack.enter_context(patch.object(_telemetry, "bind_telemetry_loop"))
            stack.enter_context(patch.object(_telemetry, "unbind_telemetry_loop"))
            stack.enter_context(
                patch.object(history_autofill, "startup_history_audit", AsyncMock(return_value=None))
            )
            stack.enter_context(patch.object(history_autofill, "bind_history_loop"))
            stack.enter_context(patch.object(history_autofill, "stop_history_imports", AsyncMock()))
            stack.enter_context(patch.object(history_autofill, "unbind_history_loop"))

            async with main._application_lifespan(main.app):
                pass

    asyncio.run(scenario())
    for label in ("sync", "sweeper", "media", "registry"):
        assert not started[label].called, label
    assert started["backup"].called


def test_read_only_pending_never_claims(monkeypatch):
    from fastapi.testclient import TestClient
    from app.routers import gen_requests

    monkeypatch.setattr(main, "READ_ONLY", True)
    monkeypatch.setattr(gen_requests, "_require_account", lambda request: {"email": "local"})
    monkeypatch.setattr(gen_requests.agent_signals, "touch", MagicMock())
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: True)
    claim = AsyncMock(return_value=[])
    monkeypatch.setattr(gen_requests, "_pending_for_account", claim)
    client = TestClient(main.app, client=("127.0.0.1", 50000))
    for suffix in ("", "/"):
        response = client.get("/api/gen-requests/pending" + suffix, follow_redirects=False)
        assert response.status_code == 403 and "읽기 전용" in response.json()["detail"]
    claim.assert_not_awaited()
    assert client.get("/api/gen-requests/pending-exists").json() == {"pending": False}
    monkeypatch.setattr(main, "READ_ONLY", False)
    assert client.get("/api/gen-requests/pending").status_code == 200
    claim.assert_awaited_once()


def test_read_only_server_refuses_changes_but_lets_people_sign_in(monkeypatch):
    """저장·미러(렌더 폴더 쓰기·이동)·push·설정 변경은 403, 로그인 예외는 정확한 (메서드, 경로) 쌍만."""
    from fastapi.testclient import TestClient

    order = [item.kwargs["dispatch"].__name__ if item.kwargs.get("dispatch") else item.cls.__name__ for item in main.app.user_middleware]
    assert order.index("read_only_guard") < order.index("data_proxy")  # 프록시가 서버로 넘기기 전에 막는다
    client = TestClient(main.app, client=("127.0.0.1", 50000))
    monkeypatch.setattr(main, "READ_ONLY", True)
    for method, path in (
        ("POST", "/api/manage/save-finals?project_id=p"),
        ("POST", "/api/manage/save-finals/mirror?project_id=p"),
        ("DELETE", "/api/anything"),
        ("PATCH", "/api/auth/accounts/a@b.c/status"),
        ("PUT", "/api/auth/access"),  # 예외는 POST 만
    ):
        response = client.request(method, path)
        assert response.status_code == 403, (method, path)
        assert "읽기 전용" in response.json()["detail"]
    assert client.post("/api/auth/access", json={}).status_code == 422  # 예외 — 라우터까지 간다(본문 검사)
    assert client.post("/api/generations/resolve-used", json={"used": []}).status_code == 200
    assert client.put("/api/generations/resolve-used", json={"used": []}).status_code == 403
    assert client.get("/api/no-such-route").status_code == 404  # 읽기는 그대로

    monkeypatch.setattr(main, "READ_ONLY", False)
    response = client.post("/api/no-such-route")
    assert response.status_code != 403 and "읽기 전용" not in str(response.json().get("detail"))
