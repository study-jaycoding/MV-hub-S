"""비동기 유틸 — to_thread 의 non-abandon 변형(R7 코덱스 P1).

``asyncio.to_thread`` 를 그대로 await 하면 요청 task 취소 시 즉시 CancelledError 가
올라오고 스레드는 계속 돈다 — 호출자가 스레드가 아직 쓰는 임시파일·업로드 핸들을 먼저
정리하거나 lock 을 먼저 풀 수 있다. 자원 소유권이 스레드에 있는 구간은 이 변형으로
'스레드 완료까지 기다린 뒤' 취소를 다시 올린다(db_backup._store_backup_limited 선례).
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import anyio


async def to_thread_non_abandon(func, /, *args, on_cancel=None, executor=None, on_done=None, **kwargs):
    if executor is None:
        worker = asyncio.create_task(asyncio.to_thread(func, *args, **kwargs))
    else:
        context = contextvars.copy_context()
        if on_done is None:
            worker = asyncio.get_running_loop().run_in_executor(executor, functools.partial(context.run, func, *args, **kwargs))
        else:
            registered = threading.Event()
            def run():
                registered.wait()
                return context.run(func, *args, **kwargs)
            submitted = executor.submit(run)
            try:
                submitted.add_done_callback(lambda future: context.run(on_done, future))
                worker = asyncio.wrap_future(submitted)
            finally:
                registered.set()
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        if on_cancel is not None:
            with contextlib.suppress(Exception):
                on_cancel()  # 알림 실패도 스레드 정리 대기를 생략하지 않는다.
        # AnyIO의 지속 취소가 대기를 헛돌게 하지 않는다. 직접 task.cancel()은
        # 여전히 들어오므로 asyncio.shield도 유지해 스레드보다 먼저 정리하지 않는다.
        with anyio.CancelScope(shield=True):
            while not worker.done():
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await asyncio.shield(worker)
        if not worker.cancelled():
            worker.exception()  # 완료와 취소가 겹쳐도 예외를 회수한다. 취소가 우선이다.
        raise


async def to_traced_thread(stage, func, /, *args, executor=None, on_cancel=None, abandonable=False, **kwargs):
    """Diagnostic-only adapter; callers retain their original adapter when tracing is off."""
    from . import windows_drag
    queued = time.perf_counter_ns()
    def run():
        windows_drag.trace(stage + "_worker_wait", elapsed_ms=(time.perf_counter_ns()-queued)/1_000_000)
        with windows_drag.trace_span(stage + "_work"):
            return func(*args, **kwargs)
    with windows_drag.trace_span(stage + "_roundtrip"):
        if abandonable:
            return await asyncio.to_thread(run)
        return await to_thread_non_abandon(run, executor=executor, on_cancel=on_cancel)


_native_drag_executor = None
_native_drag_file_executor = None
_native_drag_executor_lock = threading.Lock()


def native_drag_executor():
    global _native_drag_executor
    with _native_drag_executor_lock:
        if _native_drag_executor is None:
            # One worker can remain in OLE; leave room for auth and context checks.
            _native_drag_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="native-drag")
        return _native_drag_executor


def stop_native_drag_executor():
    global _native_drag_executor, _native_drag_file_executor
    with _native_drag_executor_lock:
        executor, _native_drag_executor = _native_drag_executor, None
    if executor is not None:
        executor.shutdown(wait=True)
    # A still finishing prepare may submit its optional recheck. Drain its
    # executor first, then take the file executor it actually used.
    with _native_drag_executor_lock:
        files, _native_drag_file_executor = _native_drag_file_executor, None
    if files is not None:
        files.shutdown(wait=True, cancel_futures=True)


def native_drag_file_executor():
    """Optional file rechecks must never occupy the auth/OLE or shared workers."""
    global _native_drag_file_executor
    with _native_drag_executor_lock:
        if _native_drag_file_executor is None:
            _native_drag_file_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="drag-file-check")
        return _native_drag_file_executor


async def to_native_drag_thread(stage, func, /, *args, on_cancel=None, **kwargs):
    from . import windows_drag
    if not windows_drag.trace_enabled():
        return await to_thread_non_abandon(func, *args, executor=native_drag_executor(), on_cancel=on_cancel, **kwargs)
    queued = time.perf_counter_ns()
    def run():
        started = time.perf_counter_ns()
        windows_drag.trace("worker_wait", elapsed_ms=(started - queued) / 1_000_000)
        if stage == "helper":
            windows_drag.trace("helper_handoff", elapsed_ms=(started - queued) / 1_000_000)
        try:
            return func(*args, **kwargs)
        finally:
            windows_drag.trace("helper_complete" if stage == "helper" else stage,
                               elapsed_ms=(time.perf_counter_ns() - started) / 1_000_000)
    with windows_drag.trace_span("worker_roundtrip"):
        def completed(_future):
            at = time.perf_counter_ns()
            windows_drag.trace('worker_future_done', at_ns=at, elapsed_ms=(at-queued)/1_000_000)
        try:
            return await to_thread_non_abandon(run, executor=native_drag_executor(), on_cancel=on_cancel, on_done=completed)
        finally:
            at = time.perf_counter_ns()
            windows_drag.trace('worker_caller_resumed', at_ns=at, elapsed_ms=(at-queued)/1_000_000)
