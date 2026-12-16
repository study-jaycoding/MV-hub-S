"""Isolated Pillow/ASGI concurrency checks; no server, NAS or paid generation."""
import asyncio
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
import sys
import threading

import anyio
from fastapi import FastAPI, HTTPException
import httpx
from PIL import Image
import pytest

from app.routers import assets, library
from app.services import media_cache, thumbs


async def wait_event(event):
    async with asyncio.timeout(2):
        while not event.is_set():
            await asyncio.sleep(.001)


def assert_slots_free():
    assert thumbs._IMAGE_THUMB_SLOTS.web_waiters == 0
    assert thumbs._IMAGE_THUMB_SLOTS.acquire(blocking=False)
    try:
        assert thumbs._IMAGE_THUMB_SLOTS.acquire(blocking=False)
        try:
            assert not thumbs._IMAGE_THUMB_SLOTS.acquire(blocking=False)
        finally:
            thumbs._IMAGE_THUMB_SLOTS.release()
    finally:
        thumbs._IMAGE_THUMB_SLOTS.release()
    assert not thumbs._THUMB_LOCK_REFS


@pytest.fixture
def pictures(tmp_path, monkeypatch):
    root = tmp_path / 'media'
    root.mkdir()
    paths = []
    for index in range(8):
        path = root / f'{index}.png'
        Image.new('RGB', (80, 60), (index, 20, 30)).save(path)
        paths.append(path)
    monkeypatch.setattr(thumbs, 'MEDIA_DIR', root)
    monkeypatch.setattr(thumbs, 'THUMB_DIR', tmp_path / 'thumbs')
    monkeypatch.setattr(assets, '_safe_project_dir', lambda project, request: root if project == 'P' else None)
    monkeypatch.setattr(assets, '_safe_project_resolve', lambda project, directory, path: directory / path)
    app = FastAPI()
    app.include_router(assets.router)
    app.include_router(library.router)
    @app.get('/probe')
    def sync_probe():
        return {'ok': True}
    yield paths, app
    thumbs.stop_web_thumb_executor()
    assert_slots_free()


class ImageGate:
    def __init__(self, monkeypatch, *, blocked=True, failures=()):
        self.lock = threading.Lock()
        self.release, self.one, self.two = [threading.Event() for _ in range(3)]
        self.active = self.peak = self.calls = 0
        self.releases, self.started_events, self.started = {}, {}, []
        self.failures = set(failures)
        if not blocked:
            self.release.set()
        original = Image.open
        @contextmanager
        def opening(path, *args, **kwargs):
            with self.lock:
                self.active += 1
                self.calls += 1
                self.started.append(Path(path))
                if Path(path) in self.started_events:
                    self.started_events[Path(path)].set()
                self.peak = max(self.peak, self.active)
                self.one.set()
                if self.active == 2:
                    self.two.set()
            try:
                assert self.releases.get(Path(path), self.release).wait(5)
                if Path(path) in self.failures:
                    raise OSError('fixture decode failure')
                with original(path, *args, **kwargs) as image:
                    yield image
            finally:
                with self.lock:
                    self.active -= 1
        monkeypatch.setattr(Image, 'open', opening)


def web_url(path, kind):
    if kind == 'asset':
        return '/api/assets/thumb', {'project': 'P', 'path': path.name, 'w': 256}
    return '/api/media-thumb', {'src': '/media/' + path.name, 'w': 256}


async def web_get(client, path, kind='media'):
    url, params = web_url(path, kind)
    return await client.get(url, params=params)


@pytest.mark.parametrize('configured,expected', [(None, 1), ('2', 2), ('4', 4), ('0', 1), ('-2', 1)])
def test_remote_prewarm_default_and_explicit_concurrency(configured, expected):
    env = dict(os.environ)
    env.pop('CONTENT_HUB_REMOTE_THUMB_CONCURRENCY', None)
    if configured is not None:
        env['CONTENT_HUB_REMOTE_THUMB_CONCURRENCY'] = configured
    result = subprocess.run(
        [sys.executable, '-B', '-c', 'from app.services import thumbs; print(thumbs.REMOTE_THUMB_CONCURRENCY)'],
        cwd=Path(__file__).resolve().parents[1], env=env, capture_output=True, text=True, check=True, timeout=15,
    )
    assert int(result.stdout.strip()) == expected


@pytest.fixture
def remote_prewarm(pictures, monkeypatch):
    paths, app = pictures
    monkeypatch.setattr(thumbs, 'REMOTE_THUMB_CONCURRENCY', 1)
    monkeypatch.setattr(thumbs, '_REMOTE_PREWARM_SEM', asyncio.Semaphore(1))
    monkeypatch.setattr(thumbs, '_warm_memo', OrderedDict())
    monkeypatch.setattr(thumbs, '_warm_inflight', {})
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', paths[0].parent)
    monkeypatch.setattr(media_cache, '_LOCKS', {})
    monkeypatch.setattr(media_cache, '_LOCK_REFS', {})
    monkeypatch.setattr(media_cache, '_LOCKS_GUARD', asyncio.Lock())
    monkeypatch.setattr(media_cache, '_THUMB_SOURCE_STATE', {})
    monkeypatch.setattr(media_cache, '_THUMB_FAILURES', {})
    return paths, app


def test_remote_prewarm_one_is_global_across_multiple_lists(remote_prewarm, monkeypatch):
    active = peak = 0
    calls = []
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        async def source(url):
            nonlocal active, peak
            calls.append(url)
            active += 1
            peak = max(peak, active)
            entered.set()
            try:
                await release.wait()
                return None
            finally:
                active -= 1
        monkeypatch.setattr(media_cache, 'cache_thumb_source', source)
        urls = [f'https://fixture.invalid/list-{i}.png' for i in range(9)]
        tasks = [asyncio.create_task(thumbs.prewarm_remote_thumbs(urls[i:i+3])) for i in (0, 3, 6)]
        try:
            await asyncio.wait_for(entered.wait(), 2)
            await asyncio.sleep(.01)
            assert active == peak == len(calls) == 1
        finally:
            release.set()
            await asyncio.wait_for(asyncio.gather(*tasks), 3)
        assert peak == 1 and set(calls) == set(urls) and len(calls) == 9
        assert not thumbs._warm_inflight
    asyncio.run(scenario())


@pytest.mark.parametrize('phase', ['source', 'decode'])
def test_remote_prewarm_failure_releases_claims_for_retry(remote_prewarm, monkeypatch, phase):
    paths, _ = remote_prewarm
    url = 'https://fixture.invalid/retry.png'
    failed = False
    original = thumbs.ensure_thumb
    async def source(_url):
        nonlocal failed
        if phase == 'source' and not failed:
            failed = True
            raise OSError('fixture source failure')
        return '/media/' + paths[0].name
    def ensure(*args):
        nonlocal failed
        if phase == 'decode' and not failed:
            failed = True
            raise OSError('fixture decode failure')
        return original(*args)
    monkeypatch.setattr(media_cache, 'cache_thumb_source', source)
    monkeypatch.setattr(thumbs, 'ensure_thumb', ensure)
    async def scenario():
        assert await thumbs.prewarm_remote_thumbs([url]) == 0
        assert not thumbs._warm_inflight and not thumbs._warm_memo
        assert await asyncio.wait_for(thumbs.prewarm_remote_thumbs([url]), 2) == 2
        assert set(thumbs._warm_memo) == {(url, 256), (url, 512)}
        assert not thumbs._warm_inflight
    asyncio.run(scenario())


@pytest.mark.parametrize('phase', ['active', 'waiting'])
def test_remote_prewarm_cancellation_releases_claims_and_semaphore(remote_prewarm, monkeypatch, phase):
    paths, _ = remote_prewarm
    first, second = 'https://fixture.invalid/first.png', 'https://fixture.invalid/second.png'
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        async def source(_url):
            entered.set()
            await release.wait()
            return '/media/' + paths[0].name
        monkeypatch.setattr(media_cache, 'cache_thumb_source', source)
        task = asyncio.create_task(thumbs.prewarm_remote_thumbs([first]))
        waiting = None
        try:
            await asyncio.wait_for(entered.wait(), 2)
            if phase == 'waiting':
                waiting = asyncio.create_task(thumbs.prewarm_remote_thumbs([second]))
                async with asyncio.timeout(2):
                    while (second, 512) not in thumbs._warm_inflight:
                        await asyncio.sleep(.001)
            cancelled = waiting if waiting else task
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled
            rejected = second if waiting else first
            assert all(url != rejected for url, _ in thumbs._warm_inflight)
        finally:
            release.set()
            await asyncio.gather(task, *([waiting] if waiting else []), return_exceptions=True)
        assert not thumbs._warm_inflight
        await asyncio.wait_for(thumbs.prewarm_remote_thumbs([rejected]), 2)
        assert (rejected, 256) in thumbs._warm_memo
    asyncio.run(scenario())


@pytest.mark.parametrize('phase', ['download', 'decode'])
def test_blocked_remote_prewarm_leaves_other_url_web_miss_free(remote_prewarm, monkeypatch, phase):
    paths, app = remote_prewarm
    remote, visible = 'https://fixture.invalid/remote.png', 'https://fixture.invalid/visible.png'
    data = paths[0].read_bytes()
    entered, release = threading.Event(), threading.Event()
    downloads = []
    gate = ImageGate(monkeypatch, blocked=False)
    target = thumbs._media_target(media_cache.thumb_source_rel_for(remote))
    if phase == 'decode':
        gate.releases[target] = release
        gate.started_events[target] = entered
    def download(url, target, *_args):
        downloads.append(url)
        if url == remote and phase == 'download':
            entered.set()
            assert release.wait(3)
        target.write_bytes(data)
    monkeypatch.setattr(media_cache, '_download', download)
    async def scenario():
        task = asyncio.create_task(thumbs.prewarm_remote_thumbs([remote]))
        try:
            await wait_event(entered)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
                response = await asyncio.wait_for(client.get('/api/media-thumb', params={'src':visible, 'w':256}), 2)
            assert response.status_code == 200 and not task.done()
        finally:
            release.set()
            await asyncio.wait_for(task, 3)
        assert sorted(downloads) == sorted([remote, visible])
        assert gate.peak <= 2 and not thumbs._warm_inflight
        assert not media_cache._LOCKS and not media_cache._LOCK_REFS
    asyncio.run(scenario())


def test_remote_prewarm_and_same_url_web_miss_download_once(remote_prewarm, monkeypatch):
    paths, app = remote_prewarm
    url = 'https://fixture.invalid/shared.png'
    data = paths[0].read_bytes()
    entered, release = threading.Event(), threading.Event()
    downloads = []
    gate = ImageGate(monkeypatch, blocked=False)
    def download(source, target, *_args):
        downloads.append(source)
        entered.set()
        assert release.wait(3)
        target.write_bytes(data)
    monkeypatch.setattr(media_cache, '_download', download)
    async def scenario():
        task = asyncio.create_task(thumbs.prewarm_remote_thumbs([url]))
        web = None
        try:
            await wait_event(entered)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
                web = asyncio.create_task(client.get('/api/media-thumb', params={'src':url, 'w':256}))
                rel = media_cache.thumb_source_rel_for(url)
                async with asyncio.timeout(2):
                    while media_cache._LOCK_REFS.get(rel, 0) < 2:
                        await asyncio.sleep(.001)
                assert downloads == [url] and not web.done()
                release.set()
                response, _made = await asyncio.wait_for(asyncio.gather(web, task), 3)
                assert response.status_code == 200
        finally:
            release.set()
            await asyncio.gather(task, *([web] if web else []), return_exceptions=True)
        assert downloads == [url] and gate.calls == 2
        assert set(thumbs._warm_memo) == {(url, 256), (url, 512)}
        assert not thumbs._warm_inflight and not media_cache._LOCK_REFS and not media_cache._LOCKS
    asyncio.run(scenario())


def test_six_web_misses_generate_at_most_two_images(pictures, monkeypatch):
    paths, app = pictures
    gate = ImageGate(monkeypatch)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            tasks = [asyncio.create_task(web_get(client, path, 'asset' if i % 2 else 'media')) for i, path in enumerate(paths[:6])]
            try:
                await wait_event(gate.two)
                await asyncio.sleep(.03)
                assert gate.calls == gate.peak == 2
                assert not any(task.done() for task in tasks)
            finally:
                gate.release.set()
                responses = await asyncio.wait_for(asyncio.gather(*tasks), 3)
            assert all(response.status_code == 200 for response in responses)
            assert gate.calls == 6 and gate.peak == 2
            assert responses[1].headers['cross-origin-resource-policy'] == 'same-origin'
    asyncio.run(scenario())


def test_cached_web_and_sync_thumbnails_bypass_busy_generation_slots(pictures, monkeypatch):
    paths, app = pictures
    cached = thumbs.ensure_thumb(paths[0], 256)
    gate = ImageGate(monkeypatch)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            tasks = [asyncio.create_task(web_get(client, path)) for path in paths[1:5]]
            try:
                await wait_event(gate.two)
                for kind in ('media', 'asset'):
                    response = await asyncio.wait_for(web_get(client, paths[0], kind), .5)
                    assert response.status_code == 200
                assert await asyncio.wait_for(asyncio.to_thread(thumbs.ensure_thumb, paths[0], 256), .5) == cached
                assert gate.calls == 2
            finally:
                gate.release.set()
                await asyncio.wait_for(asyncio.gather(*tasks), 3)
    asyncio.run(scenario())


def test_waiting_web_remote_and_mcp_style_misses_leave_shared_workers_free(pictures, monkeypatch):
    paths, app = pictures
    gate = ImageGate(monkeypatch)
    monkeypatch.setattr(thumbs, '_warm_memo', OrderedDict())
    monkeypatch.setattr(thumbs, '_warm_inflight', {})
    async def remote_source(_):
        return '/media/' + paths[0].name
    monkeypatch.setattr(media_cache, 'cache_thumb_source', remote_source)
    async def scenario():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=4))
        monkeypatch.setattr(thumbs, '_REMOTE_PREWARM_SEM', asyncio.Semaphore(1))
        limiter = anyio.to_thread.current_default_thread_limiter()
        previous = limiter.total_tokens
        limiter.total_tokens = 1
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            remote = asyncio.create_task(thumbs.prewarm_remote_thumbs(['https://fixture.invalid/a.png'], widths=(256,)))
            # MCP also calls ensure_thumb from a bounded to_thread caller.
            mcp = asyncio.create_task(asyncio.to_thread(thumbs.ensure_thumb, paths[1], 256))
            tasks = []
            try:
                await wait_event(gate.two)
                tasks = [asyncio.create_task(web_get(client, path, 'asset' if i % 2 else 'media')) for i, path in enumerate(paths[2:8])]
                await asyncio.sleep(.03)
                assert await asyncio.wait_for(asyncio.to_thread(lambda: 'other work'), .5) == 'other work'
                response = await asyncio.wait_for(client.get('/probe'), .5)
                assert response.status_code == 200 and response.json() == {'ok': True}
                # Queued web requests must not hold their file locks while waiting for a slot.
                assert len(thumbs._THUMB_LOCK_REFS) == 2
                assert gate.calls == 2
            finally:
                gate.release.set()
                await asyncio.wait_for(asyncio.gather(remote, mcp, *tasks), 4)
                limiter.total_tokens = previous
    asyncio.run(scenario())


def test_waiting_video_posters_leave_default_and_anyio_pools_free(pictures, monkeypatch):
    paths, app = pictures
    videos = [paths[0].parent / f'{i}.mp4' for i in range(7)]
    for path in videos:
        path.write_bytes(b'fixture video')
    monkeypatch.setattr(thumbs, '_ffmpeg_bin', lambda: 'fixture-ffmpeg')
    monkeypatch.setattr(thumbs, '_FFMPEG_SEM', threading.Semaphore(3))
    cache = thumbs.cache_path(videos[-1], 256)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(b'fixture cached poster')
    lock, release, three = threading.Lock(), threading.Event(), threading.Event()
    active = peak = calls = 0
    def ffmpeg(command, **_):
        nonlocal active, peak, calls
        with lock:
            active += 1; calls += 1; peak = max(peak, active)
            if active == 3: three.set()
        try:
            assert release.wait(5)
            Path(command[-1]).write_bytes(b'fixture generated poster')
        finally:
            with lock: active -= 1
    monkeypatch.setattr(thumbs.subprocess, 'run', ffmpeg)
    async def scenario():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
        limiter = anyio.to_thread.current_default_thread_limiter()
        previous = limiter.total_tokens; limiter.total_tokens = 1
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            tasks = [asyncio.create_task(web_get(client, path, 'asset' if i % 2 else 'media')) for i,path in enumerate(videos[:6])]
            try:
                await wait_event(three)
                assert await asyncio.wait_for(asyncio.to_thread(lambda:'auth/proxy worker'), .5) == 'auth/proxy worker'
                assert (await asyncio.wait_for(client.get('/probe'), .5)).status_code == 200
                for kind in ('asset','media'):
                    assert (await asyncio.wait_for(web_get(client,videos[-1],kind), .5)).status_code == 200
                assert peak == calls == 3
            finally:
                release.set()
                results = await asyncio.wait_for(asyncio.gather(*tasks), 3)
                limiter.total_tokens = previous
            assert all(result.status_code == 200 for result in results)
            assert calls == 6 and peak == 3 and active == 0
    asyncio.run(scenario())


def test_waiting_web_miss_gets_a_slot_before_queued_prewarm(pictures, monkeypatch):
    paths, _ = pictures
    gate = ImageGate(monkeypatch, blocked=False)
    release_first, release_second, release_web, web_started, queued = [threading.Event() for _ in range(5)]
    gate.releases = {paths[0]:release_first, paths[1]:release_second, paths[3]:release_web}
    gate.started_events[paths[3]] = web_started
    async def scenario():
        with ThreadPoolExecutor(max_workers=3) as pool:
            loop = asyncio.get_running_loop()
            prewarm = [loop.run_in_executor(pool,thumbs.ensure_thumb,path,256) for path in paths[:2]]
            web = None
            try:
                await wait_event(gate.two)
                def background():
                    queued.set()
                    return thumbs.ensure_thumb(paths[2],256)
                prewarm.append(loop.run_in_executor(pool,background))
                await wait_event(queued)
                web = asyncio.create_task(thumbs.ensure_thumb_async(paths[3],256))
                async with asyncio.timeout(2):
                    while thumbs._IMAGE_THUMB_SLOTS.web_waiters != 1:
                        await asyncio.sleep(.001)
                release_first.set()
                await wait_event(web_started)
                assert paths[2] not in gate.started
                release_web.set()
                assert isinstance(await asyncio.wait_for(prewarm[2],2),Path)
            finally:
                release_first.set(); release_second.set(); release_web.set()
                await asyncio.wait_for(asyncio.gather(*prewarm, *([web] if web else [])),3)
            assert gate.started.index(paths[3]) < gate.started.index(paths[2])
            assert gate.peak == 2
    asyncio.run(scenario())


@pytest.mark.parametrize('cancel_index', [0, 2])
def test_cancel_keeps_real_generation_owned_and_leaks_no_slot(pictures, monkeypatch, cancel_index):
    paths, _ = pictures
    gate = ImageGate(monkeypatch)
    async def scenario():
        tasks = [asyncio.create_task(thumbs.ensure_thumb_async(path, 256)) for path in paths[:2]]
        try:
            await wait_event(gate.two)
            tasks.append(asyncio.create_task(thumbs.ensure_thumb_async(paths[2], 256)))
            async with asyncio.timeout(2):
                while thumbs._IMAGE_THUMB_SLOTS.web_waiters != 1:
                    await asyncio.sleep(.001)
            tasks[cancel_index].cancel()
            await asyncio.sleep(.03)
            assert not tasks[cancel_index].done()
            assert gate.calls == gate.peak == 2
        finally:
            gate.release.set()
            results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 3)
        assert isinstance(results[cancel_index], asyncio.CancelledError)
        assert sum(isinstance(result, Path) for result in results) == 2
        assert gate.active == 0 and gate.peak == 2
    asyncio.run(scenario())


def test_generation_failure_releases_slots_for_following_requests(pictures, monkeypatch):
    paths, _ = pictures
    gate = ImageGate(monkeypatch, blocked=False, failures=paths[:2])
    async def scenario():
        assert await asyncio.gather(*(thumbs.ensure_thumb_async(path, 256) for path in paths[:2])) == [None, None]
        results = await asyncio.wait_for(asyncio.gather(*(thumbs.ensure_thumb_async(path, 256) for path in paths[2:])), 3)
        assert all(isinstance(result, Path) for result in results)
        assert gate.active == 0 and gate.peak <= 2
    asyncio.run(scenario())


def test_executor_shutdown_waits_for_real_generation_then_can_restart(pictures, monkeypatch):
    paths, _ = pictures
    gate = ImageGate(monkeypatch)
    async def scenario():
        tasks = [asyncio.create_task(thumbs.ensure_thumb_async(path, 256)) for path in paths[:2]]
        shutdown = None
        try:
            await wait_event(gate.two)
            shutdown = asyncio.create_task(asyncio.to_thread(thumbs.stop_web_thumb_executor))
            await asyncio.sleep(.03)
            assert not shutdown.done()
        finally:
            gate.release.set()
            await asyncio.wait_for(asyncio.gather(*tasks), 3)
            if shutdown is not None:
                await asyncio.wait_for(shutdown, 3)
        assert isinstance(await thumbs.ensure_thumb_async(paths[2], 256), Path)
        assert gate.peak == 2
    asyncio.run(scenario())


def test_image_shutdown_cancels_queued_web_requests_without_waiter_or_slot_leak(pictures, monkeypatch):
    paths, _ = pictures
    gate = ImageGate(monkeypatch)
    async def scenario():
        tasks = [asyncio.create_task(thumbs.ensure_thumb_async(path, 256)) for path in paths[:6]]
        shutdown = None
        try:
            await wait_event(gate.two)
            async with asyncio.timeout(2):
                while thumbs._IMAGE_THUMB_SLOTS.web_waiters != 4:
                    await asyncio.sleep(.001)
            shutdown = asyncio.create_task(asyncio.to_thread(thumbs.stop_web_thumb_executor))
            async with asyncio.timeout(2):
                while sum(task.done() for task in tasks) != 4:
                    await asyncio.sleep(.001)
            assert gate.calls == 2 and gate.active == 2
            assert thumbs._IMAGE_THUMB_SLOTS.web_waiters == 0
            assert not shutdown.done()
        finally:
            gate.release.set()
            results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 3)
            if shutdown is not None:
                await asyncio.wait_for(shutdown, 3)
        assert sum(isinstance(result, Path) for result in results) == 2
        errors = [result for result in results if isinstance(result, HTTPException)]
        assert len(errors) == 4 and all(error.status_code == 503 for error in errors)
        assert gate.calls == 2 and not thumbs._WEB_THUMB_STOPPING
    asyncio.run(scenario())


def test_video_shutdown_cancels_queue_returns_503_and_only_waits_for_running_posters(pictures, monkeypatch):
    paths, app = pictures
    videos = [paths[0].parent / f'shutdown-{index}.mp4' for index in range(7)]
    for path in videos:
        path.write_bytes(b'fixture video')
    monkeypatch.setattr(thumbs, '_ffmpeg_bin', lambda: 'fixture-ffmpeg')
    monkeypatch.setattr(thumbs, '_FFMPEG_SEM', threading.BoundedSemaphore(3))
    lock, release, three = threading.Lock(), threading.Event(), threading.Event()
    calls = 0
    def ffmpeg(command, **_):
        nonlocal calls
        with lock:
            calls += 1
            if calls == 3:
                three.set()
        assert release.wait(5)
        Path(command[-1]).write_bytes(b'fixture poster')
    monkeypatch.setattr(thumbs.subprocess, 'run', ffmpeg)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            tasks = [asyncio.create_task(web_get(client, path, 'asset' if i % 2 else 'media')) for i,path in enumerate(videos[:6])]
            shutdown = None
            try:
                await wait_event(three)
                async with asyncio.timeout(2):
                    while thumbs._WEB_VIDEO_EXECUTOR._work_queue.qsize() != 3:
                        await asyncio.sleep(.001)
                shutdown = asyncio.create_task(asyncio.to_thread(thumbs.stop_web_thumb_executor))
                async with asyncio.timeout(2):
                    while sum(task.done() for task in tasks) != 3:
                        await asyncio.sleep(.001)
                queued = [task.result() for task in tasks if task.done()]
                assert all(response.status_code == 503 and response.headers['retry-after'] == '1' for response in queued)
                assert calls == 3 and not shutdown.done()
                late = await asyncio.wait_for(web_get(client, videos[-1], 'asset'), .5)
                assert late.status_code == 503 and calls == 3
            finally:
                release.set()
                responses = await asyncio.wait_for(asyncio.gather(*tasks), 3)
                if shutdown is not None:
                    await asyncio.wait_for(shutdown, 3)
            assert sorted(response.status_code for response in responses) == [200]*3 + [503]*3
            assert calls == 3 and not thumbs._WEB_THUMB_STOPPING
            for _ in range(3):
                assert thumbs._FFMPEG_SEM.acquire(blocking=False)
            try:
                assert not thumbs._FFMPEG_SEM.acquire(blocking=False)
            finally:
                for _ in range(3):
                    thumbs._FFMPEG_SEM.release()
    asyncio.run(scenario())


def test_submission_racing_with_executor_shutdown_returns_503(pictures):
    paths, _ = pictures
    executor = thumbs._web_thumb_executor()
    thumbs.stop_web_thumb_executor()
    async def scenario():
        with pytest.raises(HTTPException) as caught:
            await thumbs._run_web_thumb(lambda *_: pytest.fail('retired executor ran work'), paths[0], 256, executor)
        assert caught.value.status_code == 503
    asyncio.run(scenario())


def test_same_key_two_web_and_two_prewarm_threads_finish_without_deadlock(pictures, monkeypatch):
    paths, app = pictures
    gate = ImageGate(monkeypatch)
    async def scenario():
        with ThreadPoolExecutor(max_workers=2) as pool:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
                loop = asyncio.get_running_loop()
                prewarm = [loop.run_in_executor(pool, thumbs.ensure_thumb, paths[0], 256) for _ in range(2)]
                web = [asyncio.create_task(web_get(client, paths[0], kind)) for kind in ('asset', 'media')]
                try:
                    await wait_event(gate.one)
                    await asyncio.sleep(.03)
                    assert gate.calls == 1
                finally:
                    gate.release.set()
                    results = await asyncio.wait_for(asyncio.gather(*prewarm, *web), 3)
                assert results[0] == results[1] and all(response.status_code == 200 for response in results[2:])
                assert gate.calls == 1
    asyncio.run(scenario())


def test_web_path_checks_and_source_stats_run_off_loop(pictures, monkeypatch):
    paths, app = pictures
    owner = threading.get_ident()
    seen = set()
    original_is_file = Path.is_file
    def is_file(path):
        if path == paths[0]:
            assert threading.get_ident() != owner
            seen.add('stat')
        return original_is_file(path)
    monkeypatch.setattr(Path, 'is_file', is_file)
    def project_dir(project, request):
        assert threading.get_ident() != owner
        seen.add('project')
        return paths[0].parent
    monkeypatch.setattr(assets, '_safe_project_dir', project_dir)
    original_target = thumbs._media_target
    def media_target(src):
        assert threading.get_ident() != owner
        seen.add('media')
        return original_target(src)
    monkeypatch.setattr(thumbs, '_media_target', media_target)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1') as client:
            for kind in ('asset', 'media'):
                assert (await web_get(client, paths[0], kind)).status_code == 200
    asyncio.run(scenario())
    assert seen == {'stat', 'project', 'media'}


@pytest.mark.parametrize('phase', ['resolve', 'cache'])
@pytest.mark.parametrize('cancel', [False, True])
def test_remote_prewarm_metadata_is_off_loop_and_cancel_drains(pictures, monkeypatch, phase, cancel):
    paths, _ = pictures
    monkeypatch.setattr(thumbs, '_warm_memo', OrderedDict())
    monkeypatch.setattr(thumbs, '_warm_inflight', {})
    async def source(_url):
        return '/media/' + paths[0].name
    monkeypatch.setattr(media_cache, 'cache_thumb_source', source)
    entered, release = threading.Event(), threading.Event()
    seen = []
    attr = '_media_target' if phase == 'resolve' else 'cache_path'
    original = getattr(thumbs, attr)
    def metadata(*args):
        seen.append(threading.get_ident())
        if not entered.is_set():
            entered.set()
            assert release.wait(3)
        return original(*args)
    monkeypatch.setattr(thumbs, attr, metadata)
    async def scenario():
        loop_thread = threading.get_ident()
        task = asyncio.create_task(thumbs.prewarm_remote_thumbs(['https://fixture.invalid/remote.png']))
        try:
            await wait_event(entered)
            if cancel:
                task.cancel()
            await asyncio.sleep(.01)
            assert not task.done() and all(thread != loop_thread for thread in seen)
        finally:
            release.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            assert await task == 2
        assert not thumbs._warm_inflight
    asyncio.run(scenario())
