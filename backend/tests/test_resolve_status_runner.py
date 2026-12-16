"""Resolve 검사·가져오기 러너의 제한 시간·인터프리터 폴백·결과 파싱 검증."""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from unittest import mock

from app.services import resolve_status_runner
from app.services.resolve_import_worker import RESULT_PREFIX as IMPORT_RESULT_PREFIX
from app.services.resolve_project_open_worker import (
    RESULT_PREFIX as PROJECT_OPEN_RESULT_PREFIX,
)
from app.services.resolve_probe import RESULT_PREFIX


def _completed(stdout: str = "", returncode: int = 0, stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(["python"], returncode, stdout=stdout, stderr=stderr)


def _probe_json(payload: dict) -> str:
    return RESULT_PREFIX + json.dumps(payload) + "\n"


class ResolveStatusRunnerTests(unittest.TestCase):
    def setUp(self):
        resolve_status_runner._working_interpreter = None
        resolve_status_runner._last_selection = None

    def test_only_status_probe_limits_connection_attempts_in_child_environment(self):
        with mock.patch.dict(resolve_status_runner.os.environ, {"CONTENT_HUB_RESOLVE_CONNECT_ATTEMPTS": "3"}), \
                mock.patch.object(resolve_status_runner.subprocess, "run", return_value=_completed()) as run:
            resolve_status_runner._run_child("python", "app.services.resolve_probe", timeout=8)
            self.assertEqual(run.call_args.kwargs["env"]["CONTENT_HUB_RESOLVE_CONNECT_ATTEMPTS"], "1")
            self.assertEqual(resolve_status_runner.os.environ["CONTENT_HUB_RESOLVE_CONNECT_ATTEMPTS"], "3")
            resolve_status_runner._run_child("python", "app.services.resolve_panel_worker", timeout=None)
            self.assertEqual(run.call_args.kwargs["env"]["CONTENT_HUB_RESOLVE_CONNECT_ATTEMPTS"], "3")
            self.assertIsNone(run.call_args.kwargs["timeout"])

    def test_panel_read_timeout_uses_actual_limit_without_command_details(self):
        for operation, seconds in (("current-bin", 8), ("inventory", 20)):
            with self.subTest(operation=operation), \
                    mock.patch.object(resolve_status_runner, "resolve_mutation_slot") as slot, \
                    mock.patch.object(resolve_status_runner, "_resolve_is_closed", return_value=False), \
                    mock.patch.object(resolve_status_runner, "_select_interpreter", return_value=(sys.executable, {}, "")), \
                    mock.patch.object(resolve_status_runner, "_run_child", side_effect=subprocess.TimeoutExpired(["private-command"], seconds)):
                slot.return_value.__enter__.return_value = True
                result = resolve_status_runner.run_resolve_panel_isolated({"operation": operation})
                self.assertEqual(result["state"], "unavailable")
                self.assertIn(f"{seconds}초", result["details"])
                self.assertNotIn("private-command", result["details"])

    def test_panel_timing_log_only_when_env_set_and_never_changes_result(self):
        import os
        import tempfile
        done = _completed("MVHUB_RESOLVE_PANEL=" + json.dumps({"state": "ok", "resolve_project_id": "r"}) + "\n")
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(resolve_status_runner, "_panel_alive_at", None), \
                mock.patch.object(resolve_status_runner, "resolve_mutation_slot") as slot, \
                mock.patch.object(resolve_status_runner, "_resolve_is_closed", return_value=False), \
                mock.patch.object(resolve_status_runner, "_select_interpreter", return_value=(sys.executable, {}, "")), \
                mock.patch.object(resolve_status_runner, "_run_child", return_value=done):
            slot.return_value.__enter__.return_value = True
            path = os.path.join(folder, "timing.jsonl")
            with mock.patch.dict(resolve_status_runner.os.environ, {}):
                resolve_status_runner.os.environ.pop("CONTENT_HUB_PANEL_TIMING_LOG", None)
                self.assertEqual(resolve_status_runner.run_resolve_panel_isolated({"operation": "prestage"})["state"], "ok")
            self.assertFalse(os.path.exists(path))  # 꺼져 있으면 파일을 만들지 않는다
            with mock.patch.dict(resolve_status_runner.os.environ, {"CONTENT_HUB_PANEL_TIMING_LOG": path}):
                self.assertEqual(resolve_status_runner.run_resolve_panel_isolated({"operation": "prestage"})["state"], "ok")
            with open(path, encoding="utf-8") as stream:
                rows = [json.loads(line) for line in stream]
            self.assertEqual(len(rows), 1)
            self.assertEqual({key: rows[0][key] for key in ("where", "op", "state")}, {"where": "child", "op": "prestage", "state": "ok"})
            for key in ("ms", "lock_ms", "child_ms", "closed_ms", "select_ms"):
                self.assertIsInstance(rows[0][key], int)
            self.assertIsNone(rows[0]["before_ms"])
            with mock.patch.dict(resolve_status_runner.os.environ, {"CONTENT_HUB_PANEL_TIMING_LOG": folder}):  # 폴더 = 쓸 수 없는 경로
                self.assertEqual(resolve_status_runner.run_resolve_panel_isolated({"operation": "prestage"})["state"], "ok")
            # 기록이 OSError 밖의 예외로 실패해도 결과는 그대로, 원래 예외도 그대로 올라간다
            with mock.patch.dict(resolve_status_runner.os.environ, {"CONTENT_HUB_PANEL_TIMING_LOG": path}), \
                    mock.patch("builtins.open", side_effect=ValueError("diagnostic")):
                self.assertEqual(resolve_status_runner.run_resolve_panel_isolated({"operation": "prestage"})["state"], "ok")
                with mock.patch.object(resolve_status_runner, "_run_child", side_effect=RuntimeError("original")), \
                        self.assertRaisesRegex(RuntimeError, "original"):
                    resolve_status_runner.run_resolve_panel_isolated({"operation": "prestage"})

    def test_panel_phase_timing_sums_guards_and_marks_skipped_phases_null(self):
        runner = resolve_status_runner
        clock = [0.0]

        def elapsed(seconds, result):
            clock[0] += seconds
            return result

        done = _completed('MVHUB_RESOLVE_PANEL={"state":"ok","resolve_project_id":"r"}\n')
        with mock.patch.object(runner, "_panel_alive_at", None), \
                mock.patch.object(runner, "resolve_mutation_slot") as slot, \
                mock.patch.object(runner.time, "perf_counter", side_effect=lambda: clock[0]), \
                mock.patch.object(runner, "_resolve_is_closed", side_effect=lambda: elapsed(.2, False)), \
                mock.patch.object(runner, "_select_interpreter", side_effect=lambda **kw: elapsed(.3, (sys.executable, {}, ""))), \
                mock.patch.object(runner, "_run_child", side_effect=lambda *_a, **_k: elapsed(.5, done)) as child, \
                mock.patch.object(runner, "note_panel_timing") as note:
            slot.return_value.__enter__.return_value = True
            self.assertEqual(runner.run_resolve_panel_isolated({"operation": "stage"}, before_start=lambda: elapsed(.1, None))["state"], "ok")
            self.assertEqual({key: note.call_args.kwargs[key] for key in ("closed_ms", "select_ms", "before_ms", "child_ms", "ms")},
                             {"closed_ms": 200, "select_ms": 300, "before_ms": 200, "child_ms": 500, "ms": 1200})
            runner.run_resolve_panel_isolated({"operation": "current-bin"})
            self.assertIsNone(note.call_args.kwargs["closed_ms"])  # 최근 살아 있음 읽기
            self.assertIsNone(note.call_args.kwargs["before_ms"])
            child.reset_mock()
            result = runner.run_resolve_panel_isolated({"operation": "stage"}, before_start=lambda: elapsed(.1, {"state": "stale"}))
            self.assertEqual(result["state"], "stale")
            self.assertEqual(note.call_args.kwargs["before_ms"], 100)
            for field in ("closed_ms", "select_ms", "child_ms"):
                self.assertIsNone(note.call_args.kwargs[field])
            child.assert_not_called()
            with mock.patch.object(runner, "_select_interpreter", side_effect=RuntimeError("original")), \
                    self.assertRaisesRegex(RuntimeError, "original"):
                runner.run_resolve_panel_isolated({"operation": "stage"})
            self.assertIsInstance(note.call_args.kwargs["select_ms"], int)
            self.assertIsNone(note.call_args.kwargs["child_ms"])

    def test_panel_interpreter_timeout_uses_status_message_without_command_details(self):
        with (
            mock.patch.object(resolve_status_runner, "_resolve_is_closed", return_value=False),
            mock.patch.object(resolve_status_runner, "_select_interpreter", side_effect=subprocess.TimeoutExpired(["private-command"], 8)),
            mock.patch.object(resolve_status_runner, "_run_child") as child,
        ):
            result = resolve_status_runner.run_resolve_panel_isolated({"operation": "inventory"})
        self.assertEqual(result, {"state": "unavailable", "details": resolve_status_runner._timeout_message()})
        self.assertIn("8초", result["details"])
        self.assertNotIn("private-command", result["details"])
        child.assert_not_called()

    def test_unconfirmed_probe_blocks_panel_and_project_open_without_fallback(self):
        for action in ("panel", "project"):
            with self.subTest(action=action), \
                    mock.patch.object(resolve_status_runner, "_resolve_is_closed", return_value=False), \
                    mock.patch.object(resolve_status_runner, "_candidate_interpreters", return_value=["py-a", "py-b"]), \
                    mock.patch.object(resolve_status_runner, "_last_selection", None), \
                    mock.patch.object(resolve_status_runner, "run_in_job", side_effect=resolve_status_runner.PreviousChildUnconfirmed("blocked")) as run:
                if action == "panel":
                    result = resolve_status_runner.run_resolve_panel_isolated({"operation": "adopt"})
                    self.assertEqual(result, {"state": "unavailable", "details": resolve_status_runner.PREVIOUS_CHILD_MESSAGE})
                else:
                    result = resolve_status_runner.run_resolve_project_open_isolated({"library_names": ["L"]})
                    self.assertEqual(result["error_code"], "api_unavailable")
                    self.assertEqual(result["error"], resolve_status_runner.PREVIOUS_CHILD_MESSAGE)
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0], ["py-a", "-m", "app.services.resolve_probe"])

    def test_cached_interpreter_keeps_panel_unstarted_and_unknown_outcomes_distinct(self):
        for error, state in (
            (resolve_status_runner.PreviousChildUnconfirmed("blocked"), "unavailable"),
            (resolve_status_runner.ChildOutcomeUnknown("pipe broken"), "unknown"),
        ):
            with self.subTest(state=state), \
                    mock.patch.object(resolve_status_runner, "_resolve_is_closed", return_value=False), \
                    mock.patch.object(resolve_status_runner, "_last_selection", (resolve_status_runner.time.monotonic(), "py", {}, "")), \
                    mock.patch.object(resolve_status_runner, "_candidate_interpreters") as candidates, \
                    mock.patch.object(resolve_status_runner, "run_in_job", side_effect=error) as run:
                result = resolve_status_runner.run_resolve_panel_isolated({"operation": "adopt"})
                self.assertEqual(result["state"], state)
                if state == "unavailable":
                    self.assertEqual(result["details"], resolve_status_runner.PREVIOUS_CHILD_MESSAGE)
                else:
                    self.assertIn("pipe broken", result["details"])
                candidates.assert_not_called()
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0][-1], "app.services.resolve_panel_worker")

    def test_timeout_returns_actionable_unavailable_status(self):
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(["python"], 8),
            ),
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "api_unavailable")
        self.assertIn("응답하지 않았습니다", result["message"])

    def test_probe_json_is_parsed_even_with_other_stdout(self):
        expected = {
            "status": "ready",
            "connected": True,
            "project_name": "편집 프로젝트",
        }
        completed = _completed("Resolve log\n" + _probe_json(expected))
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(resolve_status_runner.subprocess, "run", return_value=completed),
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result, {**expected, "python_executable": sys.executable})

    def test_closed_resolve_returns_immediately_without_starting_probe(self):
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=False),
            mock.patch.object(resolve_status_runner.subprocess, "run") as run,
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "not_running")
        self.assertFalse(result["process_running"])
        run.assert_not_called()

    def test_incompatible_runtime_falls_back_to_system_python(self):
        # 내장 런타임(첫 후보)이 fusionscript 비호환이면 레지스트리 Python으로 재시도한다.
        incompatible = _completed(
            _probe_json({"status": "python_incompatible", "message": "fusionscript 비호환"})
        )
        ready = _completed(_probe_json({"status": "ready", "connected": True}))
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner,
                "_candidate_interpreters",
                return_value=[r"C:\mvhub\python.exe", r"C:\Python311\python.exe"],
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", side_effect=[incompatible, ready]
            ) as run,
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["python_executable"], r"C:\Python311\python.exe")
        self.assertEqual(
            resolve_status_runner._working_interpreter, r"C:\Python311\python.exe"
        )
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args_list[1].args[0][0], r"C:\Python311\python.exe")

    def test_hard_crash_without_json_also_rotates_interpreters(self):
        # Resolve 21 + 내장 3.14 실측: JSON 없이 0xC0000005 로 즉사한다.
        crashed = _completed("", returncode=3221225477)
        ready = _completed(_probe_json({"status": "ready", "connected": True}))
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner,
                "_candidate_interpreters",
                return_value=[r"C:\mvhub\python.exe", r"C:\Python311\python.exe"],
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", side_effect=[crashed, ready]
            ),
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["python_executable"], r"C:\Python311\python.exe")

    def test_all_incompatible_interpreters_report_install_guidance(self):
        crashed = _completed("", returncode=3221225477)
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner,
                "_candidate_interpreters",
                return_value=[r"C:\mvhub\python.exe", r"C:\Python311\python.exe"],
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", side_effect=[crashed, crashed]
            ),
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "python_incompatible")
        self.assertFalse(result["connected"])
        self.assertIn("모든 사용자", result["message"])
        self.assertIn("64비트 Python", result["message"])
        self.assertIsNone(resolve_status_runner._working_interpreter)

    def test_cached_working_interpreter_is_tried_first(self):
        with mock.patch.object(
            resolve_status_runner,
            "_fallback_interpreters",
            return_value=[r"C:\Python311\python.exe"],
        ):
            resolve_status_runner._working_interpreter = r"C:\Python311\python.exe"
            candidates = resolve_status_runner._candidate_interpreters()

        self.assertEqual(candidates[0], r"C:\Python311\python.exe")
        self.assertIn(sys.executable, candidates)

    def test_burst_status_calls_reuse_recent_probe_result(self):
        # 상태 폴링이 짧은 간격으로 몰려도 검사 프로세스를 매번 새로 띄우지 않는다.
        ready = _completed(_probe_json({"status": "ready", "connected": True}))
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=ready
            ) as run,
        ):
            first = resolve_status_runner.resolve_connection_status_bounded()
            second = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(run.call_count, 1)
        self.assertEqual(first["status"], "ready")
        self.assertEqual(second["status"], "ready")

    def test_failing_cached_interpreter_is_forgotten(self):
        crashed = _completed("", returncode=3221225477)
        resolve_status_runner._working_interpreter = r"C:\Python311\python.exe"
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True),
            mock.patch.object(
                resolve_status_runner,
                "_candidate_interpreters",
                return_value=[r"C:\Python311\python.exe"],
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=crashed
            ),
        ):
            result = resolve_status_runner.resolve_connection_status_bounded()

        self.assertEqual(result["status"], "python_incompatible")
        self.assertIsNone(resolve_status_runner._working_interpreter)


class ResolveImportRunnerTests(unittest.TestCase):
    def setUp(self):
        resolve_status_runner._working_interpreter = None
        resolve_status_runner._last_selection = None
        # 열기·가져오기 앞에 'Resolve 켜져 있나' 관문이 생겼다 — 이 PC 의 Resolve 상태가 결과를 바꾸지 않게 고정한다.
        running = mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True)
        running.start()
        self.addCleanup(running.stop)

    def test_worker_result_json_is_returned(self):
        imported = {"status": "complete", "total": 1, "imported": 1}
        completed = _completed(
            "log line\n" + IMPORT_RESULT_PREFIX + json.dumps(imported) + "\n"
        )
        with (
            mock.patch.object(
                resolve_status_runner,
                "_select_interpreter",
                return_value=(r"C:\Python311\python.exe", {"status": "ready"}, ""),
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=completed
            ) as run,
        ):
            result = resolve_status_runner.run_resolve_import_isolated({"items": []})

        self.assertEqual(result, imported)
        command = run.call_args.args[0]
        self.assertEqual(command[0], r"C:\Python311\python.exe")
        self.assertEqual(command[-1], "app.services.resolve_import_worker")
        self.assertEqual(json.loads(run.call_args.kwargs["input"]), {"items": []})

    def test_no_compatible_interpreter_returns_unavailable_result(self):
        with mock.patch.object(
            resolve_status_runner,
            "_select_interpreter",
            return_value=(None, None, "3.14 크래시"),
        ):
            result = resolve_status_runner.run_resolve_import_isolated({"items": []})

        self.assertEqual(result["status"], "unavailable")
        self.assertIn("64비트 Python", result["error"])

    def test_worker_crash_without_json_is_reported_not_raised(self):
        crashed = _completed("", returncode=3221225477, stderr="")
        with (
            mock.patch.object(
                resolve_status_runner,
                "_select_interpreter",
                return_value=(r"C:\Python311\python.exe", {"status": "ready"}, ""),
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=crashed
            ),
        ):
            result = resolve_status_runner.run_resolve_import_isolated({"items": []})

        self.assertEqual(result["status"], "unavailable")
        self.assertIn("3221225477", result["error"])

    def test_import_worker_runs_without_time_limit(self):
        # 시간 초과로 워커를 강제 종료하면 Media Pool 재정렬 도중의 복구 코드가
        # 실행되지 못하므로, 가져오기 자식 프로세스에는 timeout을 걸지 않는다.
        imported = {"status": "complete", "total": 1, "imported": 1}
        completed = _completed(IMPORT_RESULT_PREFIX + json.dumps(imported) + "\n")
        with (
            mock.patch.object(
                resolve_status_runner,
                "_select_interpreter",
                return_value=(r"C:\Python311\python.exe", {"status": "ready"}, ""),
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=completed
            ) as run,
        ):
            resolve_status_runner.run_resolve_import_isolated({"items": []})

        self.assertIsNone(run.call_args.kwargs["timeout"])

    def test_long_worker_stderr_is_truncated_in_error_result(self):
        crashed = _completed("", returncode=1, stderr="x" * 10000)
        with (
            mock.patch.object(
                resolve_status_runner,
                "_select_interpreter",
                return_value=(r"C:\Python311\python.exe", {"status": "ready"}, ""),
            ),
            mock.patch.object(
                resolve_status_runner.subprocess, "run", return_value=crashed
            ),
        ):
            result = resolve_status_runner.run_resolve_import_isolated({"items": []})

        self.assertEqual(result["status"], "unavailable")
        self.assertLess(len(result["error"]), 2200)


class ResolveProjectOpenRunnerTests(unittest.TestCase):
    def setUp(self):
        resolve_status_runner._working_interpreter = None
        resolve_status_runner._last_selection = None
        # 열기·가져오기 앞에 'Resolve 켜져 있나' 관문이 생겼다 — 이 PC 의 Resolve 상태가 결과를 바꾸지 않게 고정한다.
        running = mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True)
        running.start()
        self.addCleanup(running.stop)

    def test_project_open_uses_isolated_worker_with_bounded_timeout(self):
        opened = {
            "status": "complete",
            "project_name": "Target",
            "already_open": False,
        }
        completed = _completed(PROJECT_OPEN_RESULT_PREFIX + json.dumps(opened) + "\n")
        payload = {
            "library_name": "MVHub - Test",
            "project_name": "Target",
            "folder_parts": [],
        }
        with (
            mock.patch.object(
                resolve_status_runner,
                "_select_interpreter",
                return_value=(r"C:\Python311\python.exe", {"status": "ready"}, ""),
            ),
            mock.patch.object(
                resolve_status_runner,
                "_run_child",
                return_value=completed,
            ) as run,
        ):
            result = resolve_status_runner.run_resolve_project_open_isolated(payload)

        self.assertEqual(result, opened)
        run.assert_called_once_with(
            r"C:\Python311\python.exe",
            "app.services.resolve_project_open_worker",
            timeout=120,
            input_text=json.dumps(payload, ensure_ascii=True),
            mutation=True,  # 프로젝트 열기는 Resolve 를 바꾼다 — 문지기(resolve_mutation_guard)를 거친다
        )

    def test_project_open_failure_does_not_include_import_counters(self):
        with mock.patch.object(
            resolve_status_runner,
            "_select_interpreter",
            return_value=(None, None, "incompatible"),
        ):
            result = resolve_status_runner.run_resolve_project_open_isolated({})

        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["error_code"], "python_incompatible")
        self.assertNotIn("imported", result)

    def test_project_open_does_not_wait_behind_an_existing_resolve_mutation(self):
        self.assertTrue(resolve_status_runner._RESOLVE_MUTATION_LOCK.acquire(blocking=False))
        try:
            result = resolve_status_runner.run_resolve_project_open_isolated({})
        finally:
            resolve_status_runner._RESOLVE_MUTATION_LOCK.release()

        self.assertEqual(result["error_code"], "resolve_busy")


class ResolveClosedGateTests(unittest.TestCase):
    """Resolve 가 꺼져 있으면 검사 프로세스를 띄우지 않고 바로 이유를 돌려준다(2026-09-22).

    꺼진 상태의 검사 프로세스는 13초쯤 걸리는데 부모는 8초만 기다려, 진짜 이유 대신
    '8초 안에 응답하지 않았습니다' 가 나갔다.
    """

    def setUp(self):
        resolve_status_runner._working_interpreter = None
        resolve_status_runner._last_selection = None
        closed = mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=False)
        closed.start()
        self.addCleanup(closed.stop)

    def test_project_open_reports_not_running_without_spawning(self):
        with mock.patch.object(resolve_status_runner.subprocess, "run") as run:
            result = resolve_status_runner.run_resolve_project_open_isolated({"library_names": ["X"]})

        run.assert_not_called()
        self.assertEqual(result["error_code"], "not_running")
        self.assertIn("실행 중이지 않습니다", result["error"])

    def test_import_reports_not_running_without_spawning(self):
        with mock.patch.object(resolve_status_runner.subprocess, "run") as run:
            result = resolve_status_runner.run_resolve_import_isolated({"items": []})

        run.assert_not_called()
        self.assertEqual(result["error_code"], "not_running")

    def test_library_list_reports_not_running_without_spawning(self):
        with mock.patch.object(resolve_status_runner.subprocess, "run") as run:
            result = resolve_status_runner.run_resolve_library_list_isolated()

        run.assert_not_called()
        self.assertEqual(result, {"status": "failed", "error_code": "not_running", "names": []})

    def test_unknown_process_state_still_tries_the_probe(self):
        # tasklist 자체가 실패하면(None) 꺼졌다고 단정하지 않는다 — 예전처럼 검사를 돌린다.
        with (
            mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=None),
            mock.patch.object(resolve_status_runner, "_select_interpreter", return_value=(None, None, "x")),
        ):
            result = resolve_status_runner.run_resolve_project_open_isolated({"library_names": ["X"]})

        self.assertEqual(result["error_code"], "python_incompatible")


class ResolveLibraryListRunnerTests(unittest.TestCase):
    def setUp(self):
        resolve_status_runner._working_interpreter = None
        resolve_status_runner._last_selection = None
        running = mock.patch.object(resolve_status_runner, "resolve_process_running", return_value=True)
        running.start()
        self.addCleanup(running.stop)

    def test_list_worker_result_is_returned(self):
        from app.services.resolve_library_list_worker import RESULT_PREFIX as LIST_PREFIX

        listed = {"status": "complete", "names": ["FUSION", "MVHub - 뻘뻘뻘"]}
        with (
            mock.patch.object(resolve_status_runner, "_select_interpreter", return_value=(sys.executable, {}, "")),
            mock.patch.object(
                resolve_status_runner.subprocess,
                "run",
                return_value=_completed("noise\n" + LIST_PREFIX + json.dumps(listed) + "\n"),
            ) as run,
        ):
            result = resolve_status_runner.run_resolve_library_list_isolated()

        self.assertEqual(result, listed)
        self.assertEqual(run.call_args.args[0][-1], "app.services.resolve_library_list_worker")

    def test_list_does_not_take_the_mutation_slot(self):
        # 연결 창 쪽이 슬롯을 잡기 전에 묻는다 — 슬롯을 잡으면 다른 작업 중일 때 괜히 '모름'이 된다.
        with (
            resolve_status_runner.resolve_mutation_slot(),
            mock.patch.object(resolve_status_runner, "_select_interpreter", return_value=(sys.executable, {}, "")),
            mock.patch.object(resolve_status_runner.subprocess, "run", return_value=_completed("")),
        ):
            result = resolve_status_runner.run_resolve_library_list_isolated()

        self.assertEqual(result["error_code"], "invalid_child_result")


if __name__ == "__main__":
    unittest.main()
