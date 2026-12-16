"""실제 Resolve 대신 대역 자식과 임시 API 파일로 패널 읽기 검사를 센다."""

import ctypes
import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services import resolve_bridge, resolve_lock, resolve_status_runner as runner
from app.services.resolve_panel_worker import RESULT_PREFIX as PANEL_PREFIX


def panel(operation="current-bin", **kwargs):
    return runner.run_resolve_panel_isolated({"operation": operation}, **kwargs)


@pytest.fixture
def fake(tmp_path, monkeypatch):
    files = [tmp_path / name for name in (
        "python.exe", "Modules/DaVinciResolveScript.py", "other/Modules/DaVinciResolveScript.py",
        "hub.dll", "resolve.dll", "install/fusionscript.dll",
    )]
    for path in files:
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(b"fake")
    python, module, other, hub, lib, install = files
    monkeypatch.setenv("CONTENT_HUB_RESOLVE_SCRIPT_API", str(module.parent))
    monkeypatch.setenv("RESOLVE_SCRIPT_API", str(other.parent))
    monkeypatch.setenv("CONTENT_HUB_RESOLVE_SCRIPT_LIB", str(hub))
    monkeypatch.setenv("RESOLVE_SCRIPT_LIB", str(lib))
    monkeypatch.setenv("CONTENT_HUB_RESOLVE_INSTALL_DIR", str(install.parent))
    monkeypatch.setattr(resolve_bridge, "_script_module_candidates", lambda: [module.parent, other.parent])
    monkeypatch.setattr(resolve_bridge, "_script_library_candidates", lambda: [hub, lib, install])
    state = SimpleNamespace(
        now=10.0, pids=[42], started="123", running=True, connected=True, project="first",
        files=files, interpreter=str(python), probes=0, panels=0, error=None,
    )
    for name in ("_panel_selection", "_panel_alive_at", "_last_selection", "_working_interpreter", "_launch_started"):
        monkeypatch.setattr(runner, name, None)
    monkeypatch.setattr(runner, "_launch_id", "")
    monkeypatch.setattr(runner, "time", SimpleNamespace(monotonic=lambda: state.now, perf_counter=runner.time.perf_counter))
    monkeypatch.setattr(runner, "resolve_process_running", lambda: state.running)
    monkeypatch.setattr(resolve_bridge, "resolve_process_pids", lambda: state.pids)
    monkeypatch.setattr(resolve_lock, "process_started_at_filetime", lambda pid: state.started)
    monkeypatch.setattr(runner, "_candidate_interpreters", lambda: [state.interpreter])

    def child(interpreter, module, **kwargs):
        assert interpreter == state.interpreter
        if module == "app.services.resolve_probe":
            state.probes += 1
            stdout = runner.RESULT_PREFIX + json.dumps({"connected": state.connected, "project_id": state.project})
        else:
            assert module == "app.services.resolve_panel_worker"
            state.panels += 1
            if isinstance(state.error, Exception):
                raise state.error
            if state.error is not None:
                stdout = state.error
            else:
                stdout = PANEL_PREFIX + json.dumps({"state": "ok", "resolve_project_id": state.project})
        return subprocess.CompletedProcess([interpreter], 0, stdout, "")

    monkeypatch.setattr(runner, "_run_child", child)
    return state


def test_reuse_path_only_and_expire_from_probe_not_last_read(fake):
    assert panel()["resolve_project_id"] == "first"
    fake.project = "second"
    fake.now += 2
    assert panel("inventory")["resolve_project_id"] == "second"
    fake.now += 12.99
    assert panel()["resolve_project_id"] == "second"
    assert (fake.probes, fake.panels) == (1, 3)
    fake.now = 25
    panel()
    assert (fake.probes, fake.panels) == (2, 4)


@pytest.mark.parametrize("field,value", [
    ("connected", False), ("pids", []), ("pids", [42, 43]), ("pids", None), ("started", ""),
])
def test_no_verified_identity_never_seeds_reuse(fake, field, value):
    setattr(fake, field, value)
    panel()
    panel()
    assert (fake.probes, fake.panels) == (2, 2)


@pytest.mark.parametrize("field,value", [
    ("pids", []), ("pids", [42, 43]), ("pids", None), ("pids", [43]), ("started", "124"), ("started", ""),
])
def test_identity_change_bypasses_shared_second(fake, field, value):
    panel()
    setattr(fake, field, value)
    panel()
    assert fake.probes == 2


def test_closed_check_discards_even_if_identity_looks_same_on_return(fake):
    panel()
    fake.running = False
    assert panel("stage")["details"] == runner.NOT_RUNNING_MESSAGE
    fake.running = True
    panel()
    assert (fake.probes, fake.panels) == (2, 2)


def test_restart_during_probe_cannot_validate_new_process(fake, monkeypatch):
    def start(pid):
        assert pid == 42
        return "before" if not fake.probes else "after"

    monkeypatch.setattr(resolve_lock, "process_started_at_filetime", start)
    panel()
    panel()
    assert fake.probes == 2


def test_changed_interpreter_path_even_when_old_file_still_exists(fake, tmp_path):
    panel()
    replacement = tmp_path / "other.exe"
    replacement.write_bytes(b"fake")
    fake.interpreter = str(replacement)
    panel()
    assert fake.probes == 2


def test_shared_selection_cannot_seed_panel_after_environment_change(fake, monkeypatch):
    runner.resolve_connection_status_bounded()
    monkeypatch.setenv("RESOLVE_SCRIPT_LIB", str(fake.files[3]))
    panel()
    assert fake.probes == 2


@pytest.mark.parametrize("index", range(6), ids=["python", "module", "other-module", "hub", "resolve", "install"])
@pytest.mark.parametrize("change", ["size", "mtime", "denied"])
def test_each_file_is_checked_even_when_first_library_stays_the_same(fake, index, change, monkeypatch):
    panel()
    path = fake.files[index]
    original = path.stat()
    if change == "denied":
        real_stat = Path.stat

        def denied(self, *args, **kwargs):
            if self == path:
                raise PermissionError("unreadable")
            return real_stat(self, *args, **kwargs)

        monkeypatch.setattr(Path, "stat", denied)
    else:
        if change == "size":
            path.write_bytes(b"larger")
        delta = 0 if change == "size" else 2_000_000_000
        os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns + delta))
    panel()
    assert fake.probes == 2


@pytest.mark.parametrize("name", [
    "CONTENT_HUB_RESOLVE_SCRIPT_API", "RESOLVE_SCRIPT_API", "CONTENT_HUB_RESOLVE_SCRIPT_LIB",
    "RESOLVE_SCRIPT_LIB", "CONTENT_HUB_RESOLVE_INSTALL_DIR", "PROGRAMDATA",
    "ProgramW6432", "PROGRAMFILES", "PROGRAMFILES(X86)",
])
def test_raw_environment_change_even_with_same_candidate_lists(fake, monkeypatch, name):
    panel()
    monkeypatch.setenv(name, os.environ.get(name, "") + " ")
    panel()
    assert fake.probes == 2


def test_api_environment_changed_with_same_files(fake, monkeypatch):
    panel()
    libraries = fake.files[3:]
    monkeypatch.setattr(resolve_bridge, "_script_library_candidates", lambda: libraries[::-1])
    panel()
    assert fake.probes == 2


@pytest.mark.parametrize("error", [
    subprocess.TimeoutExpired("panel", 8), OSError("spawn"), subprocess.SubprocessError("failed"),
    runner.PreviousChildUnconfirmed("blocked"), "", PANEL_PREFIX + "{",
    PANEL_PREFIX + '{"state":"unavailable","resolve_project_id":"first"}',
    PANEL_PREFIX + '{"state":"api_unavailable"}',
])
def test_failure_then_immediate_retry_must_probe(fake, error):
    panel()
    fake.error = error
    fake.now += 0.1
    assert panel("inventory")["state"] != "ok"
    assert fake.probes == 1
    fake.error = None
    fake.now += 0.1
    assert panel()["state"] == "ok"
    assert (fake.probes, fake.panels) == (2, 3)


@pytest.mark.parametrize("warm", [False, True])
def test_launch_gate_under_select_lock_before_any_child(fake, monkeypatch, warm):
    if warm:
        panel()
    original = runner._blocked_by_launch

    def blocked(launch_id):
        assert runner._SELECT_LOCK.locked()
        return original(launch_id)

    monkeypatch.setattr(runner, "_blocked_by_launch", blocked)
    runner.begin_launch_window()
    assert panel() == {"state": "unavailable", "details": runner.LAUNCHING_MESSAGE}
    assert (fake.probes, fake.panels) == (int(warm), int(warm))


def test_lock_and_second_context_check_still_block_cached_read(fake):
    panel()
    with runner.resolve_mutation_slot():
        assert panel() == {"state": "busy"}
    checks = iter([None, {"state": "account_changed"}])
    assert panel(before_start=lambda: next(checks)) == {"state": "account_changed"}
    assert (fake.probes, fake.panels) == (1, 1)


def test_launch_before_process_is_visible(fake):
    runner.begin_launch_window()
    fake.running = False
    assert panel() == {"state": "unavailable", "details": runner.LAUNCHING_MESSAGE}
    assert (fake.probes, fake.panels) == (0, 0)


def test_write_and_status_use_only_normal_one_second_cache(fake):
    panel()
    fake.now += 1
    panel("adopt")
    assert fake.probes == 2
    fake.now += 1
    fake.project = "second"
    assert runner.resolve_connection_status_bounded()["project_id"] == "second"
    assert fake.probes == 3
    fake.now += 0.5
    runner.resolve_connection_status_bounded()
    assert fake.probes == 3


@pytest.mark.skipif(os.name != "nt", reason="Windows Toolhelp")
@pytest.mark.parametrize("error,expected", [(18, [12, 34]), (5, None)])
def test_pid_snapshot_needs_complete_walk_and_never_uses_tasklist(monkeypatch, error, expected):
    kernel = Mock()
    kernel.CreateToolhelp32Snapshot.return_value = 7
    rows = iter([("resolve.exe", 12), ("other.exe", 23), ("RESOLVE.EXE", 34)])

    def walk(handle, pointer):
        row = next(rows, None)
        if row is None:
            ctypes.set_last_error(error)
            return False
        pointer._obj.szExeFile, pointer._obj.th32ProcessID = row
        return True

    kernel.Process32FirstW.side_effect = kernel.Process32NextW.side_effect = walk
    monkeypatch.setattr(ctypes, "WinDLL", Mock(return_value=kernel))
    tasklist = Mock()
    monkeypatch.setattr(subprocess, "run", tasklist)
    assert resolve_bridge.resolve_process_pids() == expected
    kernel.CloseHandle.assert_called_once_with(7)
    tasklist.assert_not_called()
