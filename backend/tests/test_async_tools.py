"""R7(코덱스 P1) — to_thread_non_abandon: 취소 시 스레드 완료를 기다린 뒤 취소 전파."""
from __future__ import annotations

import asyncio
import contextvars
from concurrent.futures import ThreadPoolExecutor
import gc
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import anyio

from app.services import async_tools
from app.services.async_tools import to_thread_non_abandon


class ToThreadNonAbandonTests(unittest.TestCase):
    def test_native_trace_off_collects_no_timing_or_new_stage(self):
        from app.services import windows_drag
        with patch.dict('os.environ', {'MVHUB_DRAG_TRACE':'0'}), \
                patch.object(async_tools.time, 'perf_counter_ns', side_effect=AssertionError('clock while disabled')), \
                patch.object(windows_drag, 'trace', side_effect=AssertionError('stage while disabled')), \
                patch.object(windows_drag, 'trace_span', side_effect=AssertionError('span while disabled')):
            self.assertEqual(asyncio.run(async_tools.to_native_drag_thread('lookup', lambda: 7)), 7)

    def test_completion_callback_observes_finished_future_off_the_loop_with_context(self):
        marker = contextvars.ContextVar('future-callback-context', default=None)
        async def scenario():
            owner = threading.get_ident()
            with ThreadPoolExecutor(max_workers=2) as pool:
                for _ in range(30):
                    calls = []
                    def work():
                        calls.append('work')
                        return 17
                    def done(future):
                        self.assertTrue(future.done())
                        self.assertEqual(future.result(), 17)
                        self.assertNotEqual(threading.get_ident(), owner)
                        self.assertEqual(marker.get(), 'copied')
                        calls.append('done')
                    token = marker.set('copied')
                    try:
                        self.assertEqual(await to_thread_non_abandon(work, executor=pool, on_done=done), 17)
                        calls.append('resume')
                        self.assertEqual(calls, ['work', 'done', 'resume'])
                    finally:
                        marker.reset(token)
        asyncio.run(scenario())

    def test_native_trace_orders_future_done_and_caller_resume_on_success_error_and_cancel(self):
        from app.services import windows_drag
        for mode in ('success', 'error', 'cancel'):
            with self.subTest(mode=mode):
                records = []
                entered, release = threading.Event(), threading.Event()
                def trace(stage, events=None, **fields):
                    records.append((stage, fields, threading.get_ident(), windows_drag._trace_request.get(),
                                    windows_drag._trace_parent.get()))
                def work():
                    entered.set()
                    if mode == 'cancel':
                        assert release.wait(3)
                    if mode == 'error':
                        raise ValueError('fixture failure')
                    return 3
                async def scenario():
                    owner = threading.get_ident()
                    task = asyncio.create_task(async_tools.to_native_drag_thread('lookup', work))
                    try:
                        if mode == 'cancel':
                            while not entered.is_set():
                                await asyncio.sleep(.001)
                            task.cancel()
                            await asyncio.sleep(.01)
                            self.assertFalse(task.done())
                            release.set()
                            with self.assertRaises(asyncio.CancelledError):
                                await task
                        elif mode == 'error':
                            with self.assertRaises(ValueError):
                                await task
                        else:
                            self.assertEqual(await task, 3)
                    finally:
                        release.set()
                    future = next(row for row in records if row[0] == 'worker_future_done')
                    resumed = next(row for row in records if row[0] == 'worker_caller_resumed')
                    self.assertLessEqual(future[1]['at_ns'], resumed[1]['at_ns'])
                    self.assertNotEqual(future[2], owner)
                    self.assertEqual(resumed[2], owner)
                    self.assertEqual(future[3:], resumed[3:])
                    self.assertGreater(future[3], 0)
                    self.assertGreater(future[4], 0)
                with patch.dict('os.environ', {'MVHUB_DRAG_TRACE':'1'}), patch.object(windows_drag, 'trace', trace):
                    with windows_drag.trace_request():
                        asyncio.run(scenario())

    def test_native_pool_bypasses_blocked_default_and_occupied_drag_worker(self):
        default_busy, drag_busy, release = threading.Event(), threading.Event(), threading.Event()
        def block(entered):
            entered.set()
            assert release.wait(4)
        async def scenario():
            loop = asyncio.get_running_loop()
            loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
            blocked = loop.run_in_executor(None, block, default_busy)
            drag = asyncio.create_task(async_tools.to_native_drag_thread('helper', block, drag_busy))
            try:
                async def ready():
                    while not (default_busy.is_set() and drag_busy.is_set()): await asyncio.sleep(.001)
                await asyncio.wait_for(ready(), 2)
                thread = await asyncio.wait_for(async_tools.to_native_drag_thread('lookup', lambda:threading.current_thread().name), 1)
                self.assertTrue(thread.startswith('native-drag'))
            finally:
                release.set()
                await asyncio.gather(blocked,drag)
        asyncio.run(scenario())

    def test_executor_variant_copies_actual_account_database_and_connection_context(self):
        from app import active_account, db
        from app.services import shared_connection
        variables = [active_account._override, active_account._uid_override, db._share_operation, shared_connection.PINNED_CONNECTION]
        values = ['account_a', ('uid_a',), (('account_a','uid_a'),7), ('http://fixture.invalid','test-only')]
        async def scenario():
            tokens = [variable.set(value) for variable,value in zip(variables,values)]
            try:
                with ThreadPoolExecutor(max_workers=2) as pool:
                    result = await to_thread_non_abandon(lambda:[variable.get() for variable in variables], executor=pool)
                    self.assertEqual(result,values)
                    self.assertEqual(pool.submit(lambda:[variable.get() for variable in variables]).result(),[None]*4)
            finally:
                for variable,token in reversed(list(zip(variables,tokens))): variable.reset(token)
        asyncio.run(scenario())

    def test_executor_variant_repeated_cancel_waits_and_notifies_before_cleanup(self):
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()
        notified = []
        def work():
            entered.set(); assert release.wait(4); finished.set()
        async def scenario():
            with ThreadPoolExecutor(max_workers=2) as pool:
                task = asyncio.create_task(to_thread_non_abandon(work, executor=pool, on_cancel=lambda:notified.append(True)))
                try:
                    while not entered.is_set(): await asyncio.sleep(.001)
                    task.cancel(); await asyncio.sleep(.01); task.cancel(); await asyncio.sleep(.01)
                    self.assertFalse(task.done())
                    self.assertEqual(notified,[True])
                finally:
                    release.set()
                    with self.assertRaises(asyncio.CancelledError): await task
                self.assertTrue(finished.is_set())
        asyncio.run(scenario())

    def test_native_executor_anyio_cancellation_waits_for_thread_before_scope_closes(self):
        entered,release,finished = threading.Event(),threading.Event(),threading.Event()
        scopes = []
        def work():
            entered.set(); assert release.wait(4); finished.set()
        async def target():
            with anyio.CancelScope() as scope:
                scopes.append(scope)
                await async_tools.to_native_drag_thread('lookup',work)
            self.assertTrue(finished.is_set())
        async def scenario():
            task = asyncio.create_task(target())
            try:
                while not entered.is_set(): await asyncio.sleep(.001)
                scopes[0].cancel(); await asyncio.sleep(.03)
                self.assertFalse(task.done())
            finally:
                release.set(); await asyncio.wait_for(task,2)
            self.assertTrue(scopes[0].cancelled_caught)
        anyio.run(scenario)

    def test_native_executor_shutdown_joins_and_next_lifespan_can_recreate(self):
        first = async_tools.native_drag_executor()
        first.submit(lambda:None).result()
        async_tools.stop_native_drag_executor()
        self.assertTrue(all(not thread.is_alive() for thread in first._threads))
        second = async_tools.native_drag_executor()
        self.assertIsNot(first,second)
        self.assertEqual(second.submit(lambda:42).result(),42)
    def test_cancel_callback_failure_still_waits_for_worker(self):
        started, release, finished = threading.Event(), threading.Event(), threading.Event()
        def worker():
            started.set()
            release.wait(3)
            finished.set()
        def notify():
            release.set()
            raise RuntimeError("notification failed")
        async def scenario():
            task = asyncio.create_task(to_thread_non_abandon(worker, on_cancel=notify))
            self.assertTrue(await asyncio.to_thread(started.wait, 2))
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertTrue(finished.is_set())
        asyncio.run(scenario())

    def test_cancellation_waits_for_thread_completion(self):
        started = threading.Event()
        finished = threading.Event()

        def slow_worker():
            started.set()
            # 스레드가 자원(임시파일 등)을 쓰는 구간 — 취소가 이걸 방치하면 안 된다
            threading.Event().wait(0.15)
            finished.set()
            return "done"

        async def scenario():
            task = asyncio.ensure_future(to_thread_non_abandon(slow_worker))
            await asyncio.to_thread(started.wait, 1.0)  # 스레드 진입 확인
            task.cancel()
            cancelled = False
            try:
                await task
            except asyncio.CancelledError:
                cancelled = True
            # ★핵심 계약: 취소가 전파된 시점에 스레드는 이미 완료돼 있다(non-abandon).
            #  순정 to_thread 는 여기서 finished 가 아직 False 였다(코덱스 재현).
            return cancelled, finished.is_set()

        cancelled, thread_done = asyncio.run(scenario())
        self.assertTrue(cancelled)
        self.assertTrue(thread_done)

    def test_repeated_cancellation_still_waits_for_thread(self):
        """코덱스 재확인 P1 — 대기 중 두 번째 취소가 와도 worker 를 방치하지 않는다."""
        started = threading.Event()
        finished = threading.Event()

        def slow_worker():
            started.set()
            threading.Event().wait(0.15)
            finished.set()

        async def scenario():
            task = asyncio.ensure_future(to_thread_non_abandon(slow_worker))
            await asyncio.to_thread(started.wait, 1.0)
            task.cancel()
            await asyncio.sleep(0.02)
            task.cancel()  # 반복 취소 — 종전엔 worker 가 취소돼 helper 가 먼저 반환했다
            await asyncio.sleep(0.02)
            task.cancel()
            cancelled = False
            try:
                await task
            except asyncio.CancelledError:
                cancelled = True
            return cancelled, finished.is_set()

        cancelled, thread_done = asyncio.run(scenario())
        self.assertTrue(cancelled)
        self.assertTrue(thread_done)

    def test_normal_path_returns_result_and_propagates_errors(self):
        async def scenario():
            result = await to_thread_non_abandon(lambda: "값")
            try:
                await to_thread_non_abandon(self._boom)
            except RuntimeError as exc:
                return result, str(exc)
            return result, None

        result, error = asyncio.run(scenario())
        self.assertEqual(result, "값")
        self.assertEqual(error, "스레드 오류")

    def test_arguments_and_context_are_preserved(self):
        marker = contextvars.ContextVar("thread_marker", default="unset")

        def worker(value, *, suffix):
            return value + suffix, marker.get()

        async def scenario():
            token = marker.set("caller")
            try:
                return await to_thread_non_abandon(worker, "a", suffix="b")
            finally:
                marker.reset(token)

        self.assertEqual(asyncio.run(scenario()), ("ab", "caller"))

    def test_anyio_level_cancellation_wait_is_bounded(self):
        started = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        cleanup = []
        scopes = []
        waits = []

        def worker():
            started.set()
            release.wait(3)
            finished.set()

        def shield(task):
            waits.append(1)
            return asyncio.shield(task)

        # AnyIO와 시험 실행기 자체의 asyncio는 바꾸지 않는다.
        proxy = SimpleNamespace(create_task=asyncio.create_task, to_thread=asyncio.to_thread,
                                shield=shield, CancelledError=asyncio.CancelledError)

        async def target():
            with anyio.CancelScope() as scope:
                scopes.append(scope)
                try:
                    await to_thread_non_abandon(worker)
                finally:
                    cleanup.append(finished.is_set())

        async def scenario():
            task = asyncio.create_task(target())
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                scopes[0].cancel()
                await asyncio.sleep(0.1)
                pending = not task.done()
                wait_count = len(waits)
            finally:
                release.set()
                await asyncio.wait_for(task, 3)
            return pending, wait_count

        with patch.object(async_tools, "asyncio", proxy):
            pending, wait_count = asyncio.run(scenario())
        self.assertTrue(pending)
        self.assertLessEqual(wait_count, 20, "cancelled scope is busy-waiting")
        self.assertTrue(scopes[0].cancelled_caught)
        self.assertEqual(cleanup, [True])

    def test_worker_failure_during_cancellation_is_retrieved(self):
        for use_anyio in (False, True):
            with self.subTest(use_anyio=use_anyio):
                started = threading.Event()
                release = threading.Event()
                finished = threading.Event()
                scopes = []
                cleanup = []
                failure = RuntimeError("worker failed after cancellation")

                def worker():
                    started.set()
                    release.wait(3)
                    finished.set()
                    raise failure

                async def call():
                    try:
                        await to_thread_non_abandon(worker)
                    finally:
                        cleanup.append(finished.is_set())

                async def target():
                    if use_anyio:
                        with anyio.CancelScope() as scope:
                            scopes.append(scope)
                            await call()
                    else:
                        await call()

                async def scenario():
                    loop = asyncio.get_running_loop()
                    errors = []
                    old_handler = loop.get_exception_handler()
                    loop.set_exception_handler(lambda _loop, context: errors.append(context))
                    task = asyncio.create_task(target())
                    try:
                        self.assertTrue(await asyncio.to_thread(started.wait, 1))
                        if use_anyio:
                            scopes[0].cancel()
                        else:
                            task.cancel("stop")
                        await asyncio.sleep(0.01)
                        self.assertFalse(task.done())
                    finally:
                        release.set()
                    try:
                        if use_anyio:
                            await asyncio.wait_for(task, 3)
                            self.assertTrue(scopes[0].cancelled_caught)
                        else:
                            with self.assertRaises(asyncio.CancelledError) as caught:
                                await asyncio.wait_for(task, 3)
                            self.assertEqual(caught.exception.args, ("stop",))
                        del task
                        gc.collect()
                        await asyncio.sleep(0)
                        # Python 3.14 shield는 회수한 예외도 이 메시지로 알린다.
                        # 미회수 예외 등 다른 오류는 허용하지 않는다.
                        for error in errors:
                            self.assertEqual(error.get("message"),
                                             "RuntimeError exception in shielded future")
                            self.assertIs(error.get("exception"), failure)
                    finally:
                        loop.set_exception_handler(old_handler)

                asyncio.run(scenario())
                self.assertEqual(cleanup, [True])

    @staticmethod
    def _boom():
        raise RuntimeError("스레드 오류")


if __name__ == "__main__":
    unittest.main()
