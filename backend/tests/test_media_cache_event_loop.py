"""미디어 보존의 DB 반영이 **서버 전체를 멈추지 않는다.**

★왜(2026-09-12 코덱스 감사): `_cache_generation_media_outcome` 은 `async def` 인데
 마지막 DB 반영을 동기로 직접 불렀다. 그 안은 `BEGIN IMMEDIATE`(`repo/generations.py`)이고
 SQLite 는 쓰기 잠금을 **동기로** 기다린다(`db.py` 의 `busy_timeout = 5000`).
 경합이 나면 그 대기 동안 **이 요청만이 아니라 이벤트 루프 위의 모든 요청이 선다.**
 코덱스 실측: 150ms 지연 주입 시 10ms 뒤 실행 예정이던 heartbeat 가 **150.58ms** 에 실행.

가짜는 두 경계에만 둔다 — 실제 다운로드(`media_cache.cache_url_result`)와
실제 DB 쓰기(`repo.apply_generation_media_cache_updates`). 그 사이 판정·취소 처리는
제품 코드 그대로 돈다.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
import threading
import unittest
from unittest.mock import patch
import pytest

from app import repo
from app.services import media_cache
from app.services.media_cache import MediaCacheResult
from app.usecases import generation_media_cache

NEW_PATH = "/media/cached/new.png"


@pytest.fixture
def download_admission(tmp_path, monkeypatch):
    media_cache.stop_remote_downloads()
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', tmp_path / 'limited')
    monkeypatch.setattr(media_cache, '_LOCKS', {})
    monkeypatch.setattr(media_cache, '_LOCK_REFS', {})
    monkeypatch.setattr(media_cache, '_LOCKS_GUARD', asyncio.Lock())
    monkeypatch.setattr(media_cache, '_THUMB_FAILURES', {})
    assert media_cache._DOWNLOAD_AVAILABLE == 2
    assert media_cache._DOWNLOAD_WEB_WAITERS == 0
    yield
    media_cache.stop_remote_downloads()
    assert media_cache._DOWNLOAD_AVAILABLE == 2
    assert media_cache._DOWNLOAD_WEB_WAITERS == 0
    assert not media_cache._LOCKS and not media_cache._LOCK_REFS


async def _until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(.001)


async def _web_source(url):
    with media_cache.web_download_request():
        return await media_cache.cache_thumb_source(url)


async def _background_source(url):
    with media_cache.background_download_request():
        return await media_cache.cache_url(url)


def test_download_limit_combines_original_and_thumb_sources(download_admission, monkeypatch):
    release = threading.Event()
    guard = threading.Lock()
    active, peak, calls = 0, 0, []
    def download(url, path, *_):
        nonlocal active, peak
        with guard:
            active += 1
            peak = max(peak, active)
            calls.append(url)
        try:
            assert release.wait(3)
            path.write_bytes(b'fixture')
        finally:
            with guard:
                active -= 1
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        jobs = [asyncio.create_task((_web_source if index % 2 else _background_source)(
            f'https://fixture.invalid/mixed-{index}.png')) for index in range(6)]
        try:
            await _until(lambda: active == 2)
            await asyncio.sleep(.02)
            assert peak == 2 and len(calls) == 2
        finally:
            release.set()
        assert all(await asyncio.gather(*jobs))
        assert peak == 2 and len(calls) == 6
    asyncio.run(scenario())


def test_download_waiters_keep_cache_hits_and_shared_workers_free(download_admission, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    probe = FastAPI()
    @probe.get('/probe')
    def synchronous_probe():
        return {'free': True}
    release, entered = threading.Event(), []
    url = 'https://fixture.invalid/same.png'
    cached = 'https://fixture.invalid/cached.png'
    path = media_cache._local_path(media_cache.local_rel_for(cached))
    path.parent.mkdir(parents=True)
    path.write_bytes(b'already')
    def download(source, target, *_):
        entered.append(source)
        assert release.wait(3)
        target.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
        jobs = [asyncio.create_task(_web_source(source)) for source in
                (url, 'https://fixture.invalid/other.png')]
        try:
            await _until(lambda: len(entered) == 2)
            duplicate = asyncio.create_task(_web_source(url))
            jobs.append(duplicate)
            await asyncio.sleep(.01)
            assert media_cache._DOWNLOAD_AVAILABLE == 0
            assert media_cache._DOWNLOAD_WEB_WAITERS == 0  # duplicate still owns no URL lock/slot
            assert await asyncio.wait_for(asyncio.to_thread(lambda: 'free'), .5) == 'free'
            async with AsyncClient(transport=ASGITransport(app=probe), base_url='http://fixture') as client:
                response = await asyncio.wait_for(client.get('/probe'), .5)
                assert response.status_code == 200 and response.json() == {'free': True}
            assert await asyncio.wait_for(media_cache.cache_url(cached), .5) == media_cache.local_rel_for(cached)
        finally:
            release.set()
        assert all(await asyncio.gather(*jobs))
        assert entered.count(url) == 1
    asyncio.run(scenario())


def test_download_web_waiter_precedes_queued_prewarm(download_admission, monkeypatch):
    entered = []
    releases = {name: threading.Event() for name in ('a', 'b', 'queued', 'web')}
    def download(url, path, *_):
        name = Path(url).stem
        entered.append(name)
        assert releases[name].wait(3)
        path.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        jobs = [asyncio.create_task(_background_source(f'https://fixture.invalid/{name}.png')) for name in ('a','b')]
        try:
            await _until(lambda: len(entered) == 2)
            jobs.append(asyncio.create_task(_background_source('https://fixture.invalid/queued.png')))
            await asyncio.sleep(.02)
            jobs.append(asyncio.create_task(_web_source('https://fixture.invalid/web.png')))
            await _until(lambda: media_cache._DOWNLOAD_WEB_WAITERS == 1)
            releases['a'].set()
            await _until(lambda: 'web' in entered)
            assert 'queued' not in entered
        finally:
            for event in releases.values():
                event.set()
        await asyncio.gather(*jobs)
    asyncio.run(scenario())


def test_download_retry_releases_slot_and_rechecks_before_attempt(download_admission, monkeypatch):
    failed, other = threading.Event(), threading.Event()
    calls, checks = [], []
    monkeypatch.setattr(media_cache, '_RETRY_BACKOFF', .15)
    def download(url, path, *_):
        calls.append(url)
        if url.endswith('/retry.png') and calls.count(url) == 1:
            failed.set()
            raise OSError('retry fixture')
        if url.endswith('/other.png'):
            other.set()
        path.write_bytes(b'fixture')
    def before():
        assert media_cache._DOWNLOAD_AVAILABLE < 2
        checks.append(True)
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        job = asyncio.create_task(media_cache.cache_url('https://fixture.invalid/retry.png', before_download=before))
        await _until(failed.is_set)
        await asyncio.sleep(.01)
        assert media_cache._DOWNLOAD_AVAILABLE == 2
        assert await _web_source('https://fixture.invalid/other.png')
        assert other.is_set() and not job.done()
        assert await job
        assert len(checks) == 2
    asyncio.run(scenario())


@pytest.mark.parametrize('error_base', [Exception, RuntimeError])
@pytest.mark.parametrize('background', [False, True])
@pytest.mark.parametrize('guard_attempt', [1, 2])
@pytest.mark.parametrize('retired', [False, True])
def test_retry_guard_exception_escapes_unchanged_without_another_download(download_admission, monkeypatch, error_base, background, guard_attempt, retired):
    class Changed(error_base):
        pass
    error = Changed('stale request')
    checks, downloads = [], []
    def guard():
        checks.append(True)
        if len(checks) == guard_attempt:
            if retired:
                monkeypatch.setattr(media_cache, '_DOWNLOAD_GENERATION', media_cache._DOWNLOAD_GENERATION + 1)
            raise error
    def download(*_):
        downloads.append(True)
        raise OSError('transient first attempt')
    async def no_recovery(*_):
        pytest.fail('guard failure was converted into cache recovery')
    monkeypatch.setattr(media_cache, '_RETRY_BACKOFF', 0)
    monkeypatch.setattr(media_cache, '_download_once', download)
    monkeypatch.setattr(media_cache, '_wait_for_complete_file', no_recovery)
    async def scenario():
        scope = media_cache.background_download_request if background else media_cache.web_download_request
        with scope():
            with pytest.raises(Changed) as caught:
                await media_cache.cache_url('https://fixture.invalid/guard-retry.png', before_download=guard)
        assert caught.value is error
        assert len(checks) == guard_attempt and len(downloads) == guard_attempt - 1
        assert media_cache._DOWNLOAD_AVAILABLE == 2
    asyncio.run(scenario())


def test_background_admission_waiters_leave_small_shared_pool_and_web_cache_hits_free(download_admission, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    occupied = [media_cache._DownloadLease(threading.Event()) for _ in range(2)]
    for lease in occupied:
        lease.acquire()
    cached_url = 'https://fixture.invalid/web-hit.png'
    cached = media_cache._local_path(media_cache.thumb_source_rel_for(cached_url))
    cached.parent.mkdir(parents=True)
    cached.write_bytes(b'already')
    downloads = []
    def download(url, target, *_):
        downloads.append(url)
        target.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
        jobs = [asyncio.create_task(_background_source(f'https://fixture.invalid/background-{index}.png'))
                for index in range(8)]
        try:
            await _until(lambda: len(media_cache._LOCKS) == 8 and media_cache._BACKGROUND_DOWNLOAD_EXECUTOR is not None)
            assert downloads == []
            assert await asyncio.wait_for(asyncio.to_thread(lambda: 'free'), .5) == 'free'
            assert await asyncio.wait_for(_web_source(cached_url), .5) == media_cache.thumb_source_rel_for(cached_url)
            assert not any(job.done() for job in jobs)
        finally:
            for lease in occupied:
                lease.close()
        assert all(await asyncio.gather(*jobs)) and len(downloads) == 8
    asyncio.run(scenario())


@pytest.mark.parametrize('phase', ['waiting', 'running', 'failure'])
def test_download_cancellation_and_failure_return_admission(download_admission, monkeypatch, phase):
    release, entered = threading.Event(), threading.Event()
    occupied = [media_cache._DownloadLease(threading.Event()) for _ in range(2)] if phase == 'waiting' else []
    for lease in occupied:
        lease.acquire()
    def download(_url, path, *_):
        entered.set()
        if phase == 'failure':
            raise media_cache.MediaCachePermanentError('fixture')
        assert release.wait(3)
        path.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    async def scenario():
        job = asyncio.create_task(_web_source('https://fixture.invalid/cancel.png'))
        try:
            if phase == 'failure':
                assert await job is None
            else:
                await _until((lambda: media_cache._DOWNLOAD_WEB_WAITERS == 1) if phase == 'waiting' else entered.is_set)
                job.cancel()
                if phase == 'running':
                    await asyncio.sleep(.01)
                    assert not job.done() and media_cache._DOWNLOAD_AVAILABLE == 1
                release.set()
                with pytest.raises(asyncio.CancelledError):
                    await job
        finally:
            release.set()
            for lease in occupied:
                lease.close()
    asyncio.run(scenario())


def test_download_shutdown_cancels_queued_waiters_and_allows_reentry(download_admission):
    from fastapi import HTTPException
    occupied = [media_cache._DownloadLease(threading.Event()) for _ in range(2)]
    for lease in occupied:
        lease.acquire()
    async def scenario():
        jobs = [asyncio.create_task(_web_source(f'https://fixture.invalid/shutdown-{index}.png')) for index in range(4)]
        jobs += [asyncio.create_task(_background_source(f'https://fixture.invalid/shutdown-background-{index}.png'))
                 for index in range(4)]
        try:
            await _until(lambda: media_cache._DOWNLOAD_WEB_WAITERS == 4 and len(media_cache._LOCKS) == 8)
            stopping = asyncio.create_task(asyncio.to_thread(media_cache.stop_remote_downloads))
            await _until(lambda: media_cache._DOWNLOAD_STOPPING)
            for lease in occupied:
                lease.close()
            await stopping
            results = await asyncio.gather(*jobs, return_exceptions=True)
            assert all(isinstance(result, HTTPException) and result.status_code == 503 for result in results)
        finally:
            for lease in occupied:
                lease.close()
        assert media_cache._WEB_DOWNLOAD_EXECUTOR is None
        assert media_cache._BACKGROUND_DOWNLOAD_EXECUTOR is None
        assert not media_cache._DOWNLOAD_STOPPING
    asyncio.run(scenario())


def test_download_shutdown_without_web_pool_drains_running_and_rejects_old_background(download_admission, monkeypatch):
    entered, release, stopped = threading.Event(), threading.Event(), threading.Event()
    calls = []
    def download(url, target, *_):
        calls.append(url)
        entered.set()
        assert release.wait(3)
        target.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    stale = media_cache._DownloadLease(threading.Event())
    async def scenario():
        from fastapi import HTTPException
        job = asyncio.create_task(_background_source('https://fixture.invalid/active.png'))
        await _until(entered.is_set)
        def shutdown():
            media_cache.stop_remote_downloads()
            stopped.set()
        stopping = asyncio.create_task(asyncio.to_thread(shutdown))
        try:
            await _until(lambda: media_cache._DOWNLOAD_STOPPING)
            await asyncio.sleep(.01)
            assert not stopped.is_set() and media_cache._WEB_DOWNLOAD_EXECUTOR is None
        finally:
            release.set()
        assert await job
        await stopping
        with pytest.raises(HTTPException) as error:
            stale.acquire()
        assert error.value.status_code == 503 and len(calls) == 1
        stale.close()
    asyncio.run(scenario())


@pytest.mark.parametrize('background', [False, True])
def test_download_executor_retired_between_selection_and_submission_returns_503(download_admission, monkeypatch, background):
    from concurrent.futures import ThreadPoolExecutor
    from fastapi import HTTPException
    executor = ThreadPoolExecutor(max_workers=1)
    executor.shutdown()
    def retired_executor():
        media_cache.stop_remote_downloads()
        return executor
    monkeypatch.setattr(media_cache, '_background_download_executor' if background else '_web_download_executor', retired_executor)
    async def scenario():
        with pytest.raises(HTTPException) as error:
            await (_background_source if background else _web_source)('https://fixture.invalid/retired.png')
        assert error.value.status_code == 503
    asyncio.run(scenario())


@pytest.mark.parametrize('mode', ['cached', 'stat-miss', 'mkdir', 'write-gate'])
@pytest.mark.parametrize('source', ['thumb', 'original'])
def test_source_cache_slow_filesystem_and_write_gate_leave_loop_free(tmp_path, monkeypatch, mode, source):
    from app import db
    root = tmp_path / 'media'
    url = 'https://fixture.invalid/loop-io.png'
    rel = media_cache.thumb_source_rel_for(url) if source == 'thumb' else media_cache.local_rel_for(url)
    target = root / rel.removeprefix('/media/')
    target.parent.mkdir(parents=True)
    if mode == 'cached':
        target.write_bytes(b'cached')
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', root)
    monkeypatch.setattr(media_cache, '_LOCKS', {})
    monkeypatch.setattr(media_cache, '_LOCK_REFS', {})
    monkeypatch.setattr(media_cache, '_LOCKS_GUARD', asyncio.Lock())
    entered, release = threading.Event(), threading.Event()
    marker = ContextVar('cache-io-test', default=None)
    threads = []
    def block():
        threads.append(threading.get_ident())
        assert marker.get() == 'copied'
        entered.set()
        assert release.wait(3)
    original_stat, original_mkdir = Path.stat, Path.mkdir
    def stat(path, *args, **kwargs):
        if path == target and mode in ('cached', 'stat-miss') and not entered.is_set():
            block()
        return original_stat(path, *args, **kwargs)
    def mkdir(path, *args, **kwargs):
        if path == target.parent and mode == 'mkdir' and not entered.is_set():
            block()
        return original_mkdir(path, *args, **kwargs)
    @contextmanager
    def write_gate():
        if mode == 'write-gate' and not entered.is_set():
            block()
        yield
    monkeypatch.setattr(Path, 'stat', stat)
    monkeypatch.setattr(Path, 'mkdir', mkdir)
    monkeypatch.setattr(db, 'share_operation_write', write_gate)
    monkeypatch.setattr(media_cache, '_download', lambda _url, path, *_: path.write_bytes(b'download'))
    async def scenario():
        token = marker.set('copied')
        loop_thread = threading.get_ident()
        task = asyncio.create_task(media_cache.cache_thumb_source(url) if source == 'thumb' else media_cache.cache_url(url))
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            await asyncio.sleep(.01)
            assert not task.done() and threads[0] != loop_thread
        finally:
            release.set()
            marker.reset(token)
        assert await asyncio.wait_for(task, 3) == rel
        assert not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


def test_cancelled_cache_waits_for_write_gate_before_releasing_url_lock(tmp_path, monkeypatch):
    from app import db
    root = tmp_path / 'media'
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', root)
    monkeypatch.setattr(media_cache, '_LOCKS', {})
    monkeypatch.setattr(media_cache, '_LOCK_REFS', {})
    monkeypatch.setattr(media_cache, '_LOCKS_GUARD', asyncio.Lock())
    entered, release = threading.Event(), threading.Event()
    downloaded = []
    @contextmanager
    def write_gate():
        entered.set()
        assert release.wait(3)
        yield
    monkeypatch.setattr(db, 'share_operation_write', write_gate)
    monkeypatch.setattr(media_cache, '_download', lambda *_: downloaded.append(True))
    async def scenario():
        url = 'https://fixture.invalid/cancel.png'
        rel = media_cache.thumb_source_rel_for(url)
        task = asyncio.create_task(media_cache.cache_thumb_source(url))
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            task.cancel()
            await asyncio.sleep(.01)
            assert not task.done() and media_cache._LOCKS[rel].locked()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert downloaded == [] and not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


@pytest.fixture
def batched_cache(tmp_path, monkeypatch):
    root = tmp_path / 'media'
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', root)
    monkeypatch.setattr(media_cache, '_LOCKS', {})
    monkeypatch.setattr(media_cache, '_LOCK_REFS', {})
    monkeypatch.setattr(media_cache, '_LOCKS_GUARD', asyncio.Lock())
    return 'https://fixture.invalid/batched.png', '/media/test/batched.png', root / 'test' / 'batched.png'


@pytest.mark.parametrize('enabled', [False, True])
def test_cache_trace_phases_preserve_result_and_do_no_trace_work_when_disabled(download_admission, monkeypatch, caplog, enabled):
    import logging
    from app.services import windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if enabled else '0')
    caplog.set_level(logging.INFO, logger=windows_drag.__name__)
    url, rel = 'https://fixture.invalid/trace.png?token=private', '/media/trace/result.png'
    monkeypatch.setattr(media_cache, '_download_once', lambda _url, path, *_: path.write_bytes(b'fixture'))
    if not enabled:
        def forbidden(*_a, **_k):
            pytest.fail('trace-only work while disabled')
        monkeypatch.setattr(media_cache, '_traced_cache_call', forbidden)
        monkeypatch.setattr(media_cache, 'to_traced_thread', forbidden)
        original_time = media_cache.time
        class Clock:
            perf_counter_ns = staticmethod(forbidden)
            def __getattr__(self, key):
                return getattr(original_time, key)
        monkeypatch.setattr(media_cache, 'time', Clock())
    guards = []
    with windows_drag.trace_request():
        result = asyncio.run(media_cache._cache_http_url_result(url, rel, before_download=lambda: guards.append(True)))
    assert result.path == rel and result.status == 'cached' and guards == [True]
    assert (media_cache.MEDIA_DIR / 'trace/result.png').read_bytes() == b'fixture'
    messages = [record.getMessage() for record in caplog.records if record.name == windows_drag.__name__]
    if enabled:
        for stage in ['cache_probe_roundtrip', 'cache_probe_worker_wait', 'cache_probe_work', 'cache_url_lock',
                      'cache_download_roundtrip', 'download_slot', 'cache_recheck', 'cache_before_download',
                      'cache_mkdir', 'download_attempt', 'cache_download_verify']:
            assert any('stage=' + stage + ' ' in message for message in messages), stage
        assert all('private' not in message and 'fixture.invalid' not in message and 'result.png' not in message for message in messages)
    else:
        assert not messages


@pytest.mark.parametrize('phase', ['slot', 'url'])
def test_cache_trace_separates_download_slot_and_same_url_wait(download_admission, monkeypatch, caplog, phase):
    import logging
    import re
    from app.services import windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    caplog.set_level(logging.INFO, logger=windows_drag.__name__)
    url, rel = 'https://fixture.invalid/wait.png', '/media/trace/wait.png'
    entered, release = threading.Event(), threading.Event()
    calls = []
    def download(_url, path, *_):
        calls.append(True)
        entered.set()
        if phase == 'url':
            assert release.wait(3)
        path.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache, '_download_once', download)
    occupied = [media_cache._DownloadLease(threading.Event()) for _ in range(2)] if phase == 'slot' else []
    for lease in occupied:
        lease.acquire()
    async def scenario():
        jobs = []
        try:
            jobs.append(asyncio.create_task(media_cache._cache_http_url_result(url, rel)))
            if phase == 'url':
                await _until(entered.is_set)
                jobs.append(asyncio.create_task(media_cache._cache_http_url_result(url, rel)))
            stage = 'download_slot_enter' if phase == 'slot' else 'cache_url_lock_enter'
            await _until(lambda: sum('stage=' + stage + ' ' in r.getMessage() for r in caplog.records) >= (2 if phase == 'url' else 1))
            await asyncio.sleep(.03)
        finally:
            for lease in occupied:
                lease.close()
            release.set()
        assert all(result.path == rel for result in await asyncio.gather(*jobs))
    with windows_drag.trace_request():
        asyncio.run(scenario())
    assert calls == [True]
    stage = 'download_slot' if phase == 'slot' else 'cache_url_lock'
    waits = [float(match.group(1)) for record in caplog.records
             if (match := re.search('stage=' + stage + r' .*elapsed_ms=([\d.]+)', record.getMessage()))]
    assert max(waits) >= 20


@pytest.mark.parametrize('enabled', [False, True])
def test_cache_trace_keeps_cache_lookup_abandonable(download_admission, monkeypatch, enabled):
    from app.services import windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if enabled else '0')
    entered, release = threading.Event(), threading.Event()
    def lookup(_url):
        entered.set()
        assert release.wait(3)
        return None
    monkeypatch.setattr(media_cache, 'cached_rel_for', lookup)
    async def scenario():
        task = asyncio.create_task(media_cache.cache_url_result('https://fixture.invalid/cancel.png'))
        try:
            await _until(entered.is_set)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, .2)
            assert not release.is_set()
        finally:
            release.set()
    with windows_drag.trace_request():
        asyncio.run(scenario())


def test_batched_cache_order_single_locked_worker_and_no_write_gate_during_download(batched_cache, monkeypatch):
    from app import db
    url, rel, target = batched_cache
    entered, release, maintenance = threading.Event(), threading.Event(), threading.Event()
    sequence, dispatches = [], []
    gate_active = [False]
    marker = ContextVar('batch-context', default=None)
    original_gate, original_mkdir, original_thread = db.share_operation_write, Path.mkdir, media_cache.to_thread_non_abandon
    @contextmanager
    def write_gate():
        with original_gate():
            gate_active[0] = True
            sequence.append(('gate-enter',threading.get_ident()))
            try:
                yield
            finally:
                gate_active[0] = False
                sequence.append(('gate-exit',threading.get_ident()))
    def mkdir(path, *args, **kwargs):
        if path == target.parent:
            assert gate_active[0]
            sequence.append(('mkdir',threading.get_ident()))
        return original_mkdir(path, *args, **kwargs)
    def guard():
        assert marker.get() == 'copied' and not gate_active[0]
        assert media_cache._LOCKS[rel].locked()
        sequence.append(('guard',threading.get_ident()))
    def download(_url, path):
        assert not gate_active[0] and marker.get() == 'copied'
        sequence.append(('download',threading.get_ident()))
        entered.set()
        assert release.wait(3)
        path.write_bytes(b'fixture')
    def quota(path, **kwargs):
        assert kwargs == {'newly_created':True,'known_size':7}
        sequence.append(('quota',threading.get_ident()))
        return 7
    async def dispatched(func, *args, **kwargs):
        dispatches.append((func.__name__, bool(media_cache._LOCKS.get(rel) and media_cache._LOCKS[rel].locked())))
        return await original_thread(func, *args, **kwargs)
    monkeypatch.setattr(db, 'share_operation_write', write_gate)
    monkeypatch.setattr(Path, 'mkdir', mkdir)
    monkeypatch.setattr(media_cache, '_download', download)
    monkeypatch.setattr(media_cache, '_enforce_preserved_quota', quota)
    monkeypatch.setattr(media_cache, 'to_thread_non_abandon', dispatched)
    def probe():
        with db.maintenance_gate():
            maintenance.set()
    async def scenario():
        token = marker.set('copied')
        with db.pinned_share_operation((('',None),db.pool_epoch())):
            task = asyncio.create_task(media_cache._cache_http_url_result(
                url,rel,enforce_preserved_quota=True,before_download=guard))
            try:
                async with asyncio.timeout(2):
                    while not entered.is_set():
                        await asyncio.sleep(.001)
                await asyncio.wait_for(asyncio.to_thread(probe), 1)
                assert maintenance.is_set() and not task.done()
            finally:
                release.set()
                marker.reset(token)
            result = await task
        assert result == MediaCacheResult(rel,'cached',bytes_added=7)
        assert dispatches == [('_is_complete_file',False),('_cache_http_url_locked',True)]
        labels = [label for label,_ in sequence]
        assert labels.index('guard') < labels.index('mkdir') < labels.index('gate-exit') < labels.index('download') < labels.index('quota')
        assert len({owner for _,owner in sequence}) == 1
        assert not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


@pytest.mark.parametrize('phase',['download','validation'])
def test_batched_cache_cancellation_drains_worker_before_unlock_and_skips_later_steps(batched_cache, monkeypatch, phase):
    url, rel, target = batched_cache
    entered, release, downloaded = threading.Event(), threading.Event(), threading.Event()
    def download(_url, path):
        path.write_bytes(b'fixture')
        downloaded.set()
        if phase == 'download':
            entered.set()
            assert release.wait(3)
    original_size = media_cache._complete_file_size
    def size(path):
        if phase == 'validation' and downloaded.is_set() and not entered.is_set():
            entered.set()
            assert release.wait(3)
        return original_size(path)
    monkeypatch.setattr(media_cache, '_download', download)
    monkeypatch.setattr(media_cache, '_complete_file_size', size)
    monkeypatch.setattr(media_cache, '_enforce_preserved_quota',lambda *_a,**_k:pytest.fail('quota after cancellation'))
    async def scenario():
        task = asyncio.create_task(media_cache._cache_http_url_result(url,rel,enforce_preserved_quota=True))
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            task.cancel()
            await asyncio.sleep(.01)
            assert not task.done() and media_cache._LOCKS[rel].locked()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not media_cache._LOCKS and not media_cache._LOCK_REFS
        assert (await media_cache._cache_http_url_result(url,rel)).status == 'already'
    asyncio.run(scenario())


def test_batched_guard_failure_is_not_converted_or_followed_by_mkdir(batched_cache, monkeypatch):
    url, rel, target = batched_cache
    failure = OSError('fixture guard rejection')
    def reject():
        raise failure
    monkeypatch.setattr(media_cache,'_prepare_cache_target',lambda *_:pytest.fail('mkdir after rejected guard'))
    monkeypatch.setattr(media_cache,'_download',lambda *_:pytest.fail('download after rejected guard'))
    async def scenario():
        with pytest.raises(OSError) as caught:
            await media_cache._cache_http_url_result(url,rel,before_download=reject)
        assert caught.value is failure
        assert not target.parent.exists() and not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


def test_batched_same_url_requests_keep_one_download_and_one_guard(batched_cache, monkeypatch):
    url, rel, _ = batched_cache
    entered, release = threading.Event(), threading.Event()
    downloads, guards = [], []
    def download(_url,path):
        downloads.append(True)
        entered.set()
        assert release.wait(3)
        path.write_bytes(b'fixture')
    monkeypatch.setattr(media_cache,'_download',download)
    async def scenario():
        tasks = [asyncio.create_task(media_cache._cache_http_url_result(url,rel,before_download=lambda:guards.append(True)))
                 for _ in range(4)]
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            await asyncio.sleep(.01)
            assert not any(task.done() for task in tasks)
        finally:
            release.set()
        results = await asyncio.gather(*tasks)
        assert sorted(result.status for result in results) == ['already']*3 + ['cached']
        assert downloads == guards == [True]
        assert not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


def _generation() -> dict:
    """보존 대상이 하나 있는 생성물 — 경로가 바뀌므로 DB 반영이 실제로 일어난다."""
    return {
        "id": "gen-1",
        "assets": [
            {
                "id": "asset-1",
                "file_path": "https://cdn.invalid/old.png",
                "type": "image",
            }
        ],
        "references": [],
    }


async def _fake_download(url):
    return MediaCacheResult(NEW_PATH, "cached", bytes_added=10)


class EventLoopStallTests(unittest.IsolatedAsyncioTestCase):
    async def _run_with_writer(self, writer):
        with (
            patch.object(media_cache, "cache_url_result", new=_fake_download),
            patch.object(generation_media_cache.media_cache, "cache_url_result", new=_fake_download),
            patch.object(repo, "apply_generation_media_cache_updates", new=writer),
        ):
            return await generation_media_cache._cache_generation_media_outcome(_generation())

    async def test_a_slow_db_write_does_not_delay_other_work(self):
        """★이 시험이 이 파일의 이유다 — 느린 쓰기 동안에도 다른 일이 제때 돌아야 한다."""
        BLOCK = 0.30
        seen: list = []

        def slow_writer(updates, **kwargs):
            import time

            seen.append(list(updates))
            time.sleep(BLOCK)  # 쓰기 잠금 대기를 흉내 낸다(동기 대기 — 루프를 잡는다면 여기서 잡힌다)

        loop = asyncio.get_running_loop()
        started = loop.time()
        heartbeat_lag: list[float] = []

        async def heartbeat():
            # 10ms 뒤에 깨어나야 한다. 루프가 막히면 BLOCK 만큼 밀린다.
            await asyncio.sleep(0.01)
            heartbeat_lag.append(loop.time() - started)

        beat = asyncio.create_task(heartbeat())
        await self._run_with_writer(slow_writer)
        await beat

        self.assertEqual(len(seen), 1)  # 쓰기가 실제로 일어났다
        self.assertTrue(heartbeat_lag, "heartbeat 가 아예 안 돌았다")
        self.assertLess(
            heartbeat_lag[0],
            BLOCK / 2,
            f"이벤트 루프가 막혔다 — heartbeat 가 {heartbeat_lag[0]:.3f}s 에 실행(기대 ≈0.01s)",
        )

    async def test_the_write_still_happens_and_carries_the_right_rows(self):
        """스레드로 옮기느라 반영 내용이 달라지면 안 된다."""
        captured: dict = {}

        def writer(updates, **kwargs):
            captured["updates"] = list(updates)
            captured["kwargs"] = kwargs

        out = await self._run_with_writer(writer)
        self.assertEqual(len(captured["updates"]), 1)
        kind, media_id, path, thumb, source = captured["updates"][0]
        self.assertEqual((kind, media_id, path), ("asset", "asset-1", NEW_PATH))
        self.assertEqual(thumb, NEW_PATH)  # 이미지라 썸네일도 같은 경로
        self.assertEqual(source, "https://cdn.invalid/old.png")
        # 기존 계약: 갱신 함수는 호출부가 주입한다(배치 문맥 유지)
        self.assertIs(captured["kwargs"]["asset_updater"], repo.update_asset_cache)
        self.assertIs(captured["kwargs"]["reference_updater"], repo.update_reference_cache)
        self.assertEqual(out.result["cached"], 1)

    async def test_nothing_to_write_does_not_touch_the_database(self):
        """반영할 게 없으면 스레드도 트랜잭션도 열지 않는다."""
        called: list = []

        async def already(url):
            return MediaCacheResult("https://cdn.invalid/old.png", "already")

        with (
            patch.object(generation_media_cache.media_cache, "cache_url_result", new=already),
            patch.object(
                repo,
                "apply_generation_media_cache_updates",
                new=lambda *a, **k: called.append(a),
            ),
        ):
            await generation_media_cache._cache_generation_media_outcome(_generation())
        self.assertEqual(called, [])

    async def test_a_writer_failure_still_surfaces(self):
        """스레드로 옮겼다고 예외가 삼켜지면 실패를 못 본다."""

        def boom(updates, **kwargs):
            raise RuntimeError("디스크 가득")

        with self.assertRaises(RuntimeError):
            await self._run_with_writer(boom)


if __name__ == "__main__":
    unittest.main()
