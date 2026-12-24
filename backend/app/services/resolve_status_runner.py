"""Resolve 검사·가져오기를 별도 프로세스에서 실행하는 부모 계층.

fusionscript(C 확장)는 Resolve 버전에 따라 호환되는 파이썬이 다르고, 비호환이면
예외 없이 프로세스가 즉시 죽을 수 있다(0xC0000005 — Resolve 21 + Python 3.14
실측). 그래서 ①fusionscript 를 쓰는 모든 작업을 자식 프로세스로 격리해 백엔드가
함께 죽지 않게 하고 ②내장 런타임이 실패하면 PC에 설치된 다른 64비트 Python으로
자동 재시도한 뒤 성공한 인터프리터를 기억한다.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from . import resolve_bridge, resolve_lock
from .resolve_bridge import resolve_process_running
from .resolve_import_worker import RESULT_PREFIX as IMPORT_RESULT_PREFIX
from .resolve_library_list_worker import RESULT_PREFIX as LIBRARY_LIST_RESULT_PREFIX
from .resolve_mutation_guard import MUTATION_BUSY_EXIT
from .resolve_project_open_worker import RESULT_PREFIX as PROJECT_OPEN_RESULT_PREFIX
from .resolve_probe import RESULT_PREFIX
from .resolve_python_registry import parse_python_version, registry_python_installations
from .resolve_timeline import new_result as new_timeline_result
from .resolve_timeline_worker import RESULT_PREFIX as TIMELINE_RESULT_PREFIX
from .win_job import ChildOutcomeUnknown, PreviousChildUnconfirmed, run_in_job

# 다른 프로세스의 변경 자식이 아직 Resolve 를 바꾸는 중(죽은 허브가 남긴 가져오기·같은 PC 의 다른 MV Hub) — 겹치지 않게 시작하지 않았다.
# 그 변경이 멈춘 채 끝나지 않으면 이 답이 계속된다 — 그 프로세스가 끝나야 풀린다(안내에 방법을 적는다).
BUSY_ELSEWHERE_MESSAGE = (
    "다른 MV Hub 작업이 아직 DaVinci Resolve 를 바꾸는 중입니다. 끝난 뒤 다시 시도해 주세요. "
    "계속 이 안내가 나오면 MV Hub 를 모두 닫았다가 다시 열어 주세요."
)


_BACKEND_DIR = Path(__file__).resolve().parents[2]
_STATUS_TIMEOUT_SECONDS = max(
    1.0, float(os.environ.get("CONTENT_HUB_RESOLVE_STATUS_TIMEOUT_SECONDS", "8"))
)
# 폴백 인터프리터가 우리 코드(resolve_bridge)를 실행할 수 있는 최소 버전.
# Resolve 메뉴 스크립트 하한(3.6)과는 다른 기준이다.
_FALLBACK_MIN_VERSION = (3, 9)
# 같은 검사가 짧은 간격으로 몰리면(상태 폴링 등) 직전 결과를 재사용해
# 인터프리터 선택 직렬화로 요청이 밀리는 것을 막는다.
_SELECT_REUSE_SECONDS = 1.0

_SELECT_LOCK = threading.Lock()
_RESOLVE_MUTATION_LOCK = threading.Lock()
# 마지막으로 fusionscript 로드에 성공한 인터프리터 경로 (프로세스 수명 캐시).
_working_interpreter: str | None = None
# 직전 선택 결과: (monotonic 시각, 인터프리터, 검사 결과, 실패 설명)
_last_selection: tuple[float, str | None, dict[str, Any] | None, str] | None = None
# 패널 읽기 전용. 프로젝트·빈은 매번 패널 자식이 새로 읽는다.
_PANEL_REUSE_SECONDS = 15.0
_panel_selection: tuple[float, str, tuple] | None = None

# ── 앱이 Resolve 를 켜는 동안(켜기 창) ──
# 켜지는 중인 Resolve 에는 스크립트 API 를 부르지 않는다 — 상태 조회·선택 감시·가져오기·라이브러리 목록·
# 다른 열기 모두(Codex P1, Jay 2026-09-22 B안). 예외는 그 켜기를 부른 열기뿐이고, 켤 때 받은 일회용
# launch_id 로 가린다. 열기가 Resolve 의 답을 받으면 바로 끝나고, 아니면 90초 뒤 저절로 끝난다.
# 켜다 죽었으면(작업 목록에 없음) 그 자리에서 끝낸다.
LAUNCH_WINDOW_SECONDS = 90.0
# 켠 직후 작업 목록에 아직 안 보일 수 있는 틈(추정) — 이 안에서는 '안 보임'을 '꺼짐'으로 읽지 않는다.
_LAUNCH_GRACE_SECONDS = 10.0
LAUNCHING_MESSAGE = "DaVinci Resolve 를 켜는 중입니다. 잠시 뒤 다시 시도하세요."
_launch_lock = threading.Lock()
_launch_started: float | None = None
_launch_id = ""


class ResolveLaunching(Exception):
    """켜기 창 중이라 Resolve API 를 부르지 않았다."""


def _launch_state() -> tuple[float, str] | None:
    """(창 나이, launch_id). 창이 없거나 만료됐으면 None(만료면 비운다)."""
    global _launch_started, _launch_id
    with _launch_lock:
        if _launch_started is None:
            return None
        age = time.monotonic() - _launch_started
        if age >= LAUNCH_WINDOW_SECONDS:
            _launch_started, _launch_id = None, ""
            return None
        return age, _launch_id


def launch_window_active() -> bool:
    return _launch_state() is not None


def _blocked_by_launch(launch_id: str) -> bool:
    state = _launch_state()
    return state is not None and not (launch_id and launch_id == state[1])


def begin_launch_window() -> str:
    """창을 열고 그 launch_id 를 돌려준다. 진행 중인 Resolve 검사가 끝난 뒤에 연다 — 검사 시작과 켜기가
    같은 잠금으로 줄을 선다(Codex P1)."""
    global _launch_started, _launch_id
    with _SELECT_LOCK, _launch_lock:
        _launch_started, _launch_id = time.monotonic(), uuid.uuid4().hex
        return _launch_id


def end_launch_window() -> None:
    global _launch_started, _launch_id
    with _launch_lock:
        _launch_started, _launch_id = None, ""


def end_launch_window_if_closed(running: bool | None) -> None:
    """켠 지 조금 지났는데 작업 목록에 Resolve 가 없으면 켜다 죽은 것 — 창을 닫아 다시 켤 수 있게(Codex P1)."""
    if running is not False:
        return
    state = _launch_state()
    if state is not None and state[0] >= _LAUNCH_GRACE_SECONDS:
        end_launch_window()


def _unavailable(
    message: str, *, process_running: bool = True, status: str | None = None
) -> dict[str, Any]:
    return {
        "status": status or ("api_unavailable" if process_running else "not_running"),
        "connected": False,
        "process_running": process_running,
        "project_open": False,
        "project_id": "",
        "project_name": "",
        "resolve_version": "",
        "resolve_product": "",
        "message": message,
    }


def _no_interpreter_message(failure: str) -> str:
    return (
        "DaVinci Resolve 연결 부품(fusionscript)을 실행할 수 있는 Python을 찾지 못했습니다. "
        "64비트 Python(3.9 이상)을 '모든 사용자'용으로 설치한 뒤 다시 확인하세요. "
        f"(시도한 결과: {failure})"
    )


PREVIOUS_CHILD_MESSAGE = (
    "앞서 실행한 Resolve 확인 프로세스가 아직 끝나지 않아 새로 실행하지 않았습니다. "
    "잠시 뒤 다시 시도하고, 계속되면 MV Hub 를 다시 시작하세요"
)


class _PreviousChildStillEnding(subprocess.TimeoutExpired):
    """앞선 자식 트리의 종료를 확인하지 못해 검사를 띄우지 않았다 — 인터프리터 문제가 아니므로 다음 후보로 돌지 않고,
    '응답 없음'과 같은 길(호출자의 TimeoutExpired 처리)로 원인을 알린다. 허브를 다시 시작하면 조회 자식은 OS 가 끝낸다."""

    def __str__(self) -> str:
        return PREVIOUS_CHILD_MESSAGE


def _timeout_message(seconds: float | None = None, *, exc: BaseException | None = None) -> str:
    if isinstance(exc, _PreviousChildStillEnding):
        return PREVIOUS_CHILD_MESSAGE
    seconds = _STATUS_TIMEOUT_SECONDS if seconds is None else seconds
    return (
        f"DaVinci Resolve가 {seconds:g}초 안에 응답하지 않았습니다. "
        "작업을 저장하고 Resolve를 다시 실행하세요"
    )


NOT_RUNNING_MESSAGE = "DaVinci Resolve가 실행 중이지 않습니다. 먼저 Resolve를 켜세요."


def _resolve_is_closed() -> bool:
    """Resolve가 꺼진 게 확실한가.

    꺼져 있으면 검사 프로세스가 scriptapp 재시도로 13초쯤 붙잡히는데 부모는 8초만
    기다린다 — 그래서 진짜 이유 대신 '시간 초과'가 나갔다(2026-09-22 실측). 목록·상태
    경로는 이미 이 관문을 쓰고 있었고, 열기·가져오기만 빠져 있었다. 확인 자체는 0.3초다.
    """
    return resolve_process_running() is False


def _fallback_interpreters() -> list[str]:
    """내장 런타임이 fusionscript와 비호환일 때 시도할 시스템 Python 목록."""
    rows: list[tuple[bool, tuple[int, int], str]] = []
    for item in registry_python_installations():
        version = parse_python_version(str(item.get("version") or ""))
        if item.get("bits") != 64 or version is None or version < _FALLBACK_MIN_VERSION:
            continue
        rows.append((item.get("scope") != "all_users", version, str(item.get("path") or "")))
    # 모든 사용자 설치 우선, 같은 범위면 높은 버전 우선.
    rows.sort(key=lambda row: (row[0], (-row[1][0], -row[1][1]), row[2]))
    return [path for _current_user, _version, path in rows if path]


def _candidate_interpreters() -> list[str]:
    candidates = [sys.executable, *_fallback_interpreters()]
    unique: list[str] = []
    seen: set[str] = set()
    for candidate in candidates:
        key = os.path.normcase(os.path.normpath(candidate))
        if key in seen:
            continue
        seen.add(key)
        unique.append(candidate)
    cached = _working_interpreter
    if cached and cached in unique:
        unique.remove(cached)
        unique.insert(0, cached)
    return unique


def _run_child(
    interpreter: str, module: str, *, timeout: float | None, input_text: str | None = None, mutation: bool = False
) -> subprocess.CompletedProcess[str]:
    """Resolve 자식을 돌린다. mutation = Resolve 를 바꾸는 자식(가져오기·타임라인·프로젝트 열기·패널 변경).

    자식 트리는 호출마다의 Job 이 소유한다(win_job.run_in_job) — 제한 시간을 넘기면 직접 자식만이 아니라 트리째 끝내고 확인한다.
    · 바꾸는 자식은 문지기(resolve_mutation_guard)를 거쳐 돈다 — 사는 동안 이름 붙은 뮤텍스를 쥐어, 다른 프로세스(죽은 허브가 남긴
      변경 자식·같은 PC 의 다른 허브)의 변경·선택 읽기와 겹치지 않는다. 이미 진행 중이면 대상은 시작하지 않고 MUTATION_BUSY_EXIT 로 끝난다.
      허브가 죽어도 끝까지 돈다(도중에 끊으면 프로젝트가 반쯤 바뀐 채 남는다) — 제한 시간 때만 끝낸다.
    · 읽기만 하는 자식(상태 조회·목록·패널 읽기)은 허브가 죽으면 OS 가 끝낸다.
    Job 을 만들거나 넣지 못하면 OSError — 호출자가 '실행할 수 없음'으로 답한다(Job 없이 조용히 돌리지 않는다).
    """
    # 레지스트리에 등록된 Python 만 실행하며 환경은 기존 probe 와 동일하게 상속한다.
    # 같은 Windows 사용자 계정 안이 신뢰 경계라 레지스트리 조작 방어는 하지 않는다.
    child_env = os.environ.copy()
    child_env["PYTHONIOENCODING"] = "utf-8"
    # 폴백 인터프리터가 앱 폴더에 다른 버전 바이트코드 캐시를 쌓지 않게 한다.
    child_env["PYTHONDONTWRITEBYTECODE"] = "1"
    if module == "app.services.resolve_probe":
        # None 응답 재시도(한 번 약4초)가 8초 검사 예산을 소진하지 않게 한다. 쓰기 재시도는 유지.
        child_env["CONTENT_HUB_RESOLVE_CONNECT_ATTEMPTS"] = "1"
    args = [interpreter, "-m", "app.services.resolve_mutation_guard", module] if mutation else [interpreter, "-m", module]
    options: dict[str, Any] = dict(
        cwd=_BACKEND_DIR, text=True, encoding="utf-8", errors="replace", env=child_env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return run_in_job(args, input_text=input_text, timeout=timeout, kill_on_close=not mutation, **options)


def _parse_result(stdout: str, prefix: str) -> dict[str, Any] | None:
    for line in reversed(stdout.splitlines()):
        if not line.startswith(prefix):
            continue
        try:
            result = json.loads(line.removeprefix(prefix))
        except json.JSONDecodeError:
            return None
        return result if isinstance(result, dict) else None
    return None


def _tail_text(value: str, limit: int = 2000) -> str:
    """오류 결과에 박아 넣는 자식 출력이 응답·manifest를 부풀리지 않게 꼬리만 남긴다."""
    text = value.strip()
    if len(text) <= limit:
        return text
    return "…" + text[-limit:]


def _failure_detail(completed: subprocess.CompletedProcess[str]) -> str:
    stderr_lines = [line for line in completed.stderr.strip().splitlines() if line.strip()]
    if stderr_lines:
        return stderr_lines[-1].strip()
    return f"검사 프로세스 종료 코드 {completed.returncode}"


def _probe_with(interpreter: str) -> tuple[dict[str, Any] | None, str]:
    """(검사 결과, 실패 설명). 결과가 None이면 이 인터프리터로는 연결이 불가능하다.

    시간 초과(TimeoutExpired)는 인터프리터 문제가 아니라 Resolve 응답 문제이므로
    잡지 않고 올려보내 호출자가 그대로 사용자에게 보고하게 한다. 비호환 크래시는
    1초 안팎으로 빨리 죽으므로, 8초 벽에 닿는 건 사실상 Resolve API 멈춤뿐이다
    (여기서 다음 후보로 회전하면 진짜 멈춤을 'Python 없음'으로 오진하게 된다).
    """
    try:
        completed = _run_child(
            interpreter, "app.services.resolve_probe", timeout=_STATUS_TIMEOUT_SECONDS
        )
    except subprocess.TimeoutExpired:
        raise
    except PreviousChildUnconfirmed as exc:
        raise _PreviousChildStillEnding(interpreter, 0) from exc  # 후보를 돌아 'Python 없음'으로 오진하지 않는다
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f"{interpreter}: 실행 실패({exc})"
    result = _parse_result(completed.stdout, RESULT_PREFIX)
    if result is None:
        # fusionscript 비호환 크래시(0xC0000005 등)는 JSON 결과 없이 죽는다.
        return None, f"{interpreter}: {_failure_detail(completed)}"
    if result.get("status") == "python_incompatible":
        return None, f"{interpreter}: {result.get('message') or 'fusionscript 비호환'}"
    return result, ""


def _panel_interpreter_key(interpreter: str) -> tuple | None:
    """같은 Resolve와 같은 API 후보 파일임을 확인할 수 있을 때만 비교할 값을 만든다."""
    try:
        pids = resolve_bridge.resolve_process_pids()
        if not pids or len(pids) != 1:
            return None
        started = resolve_lock.process_started_at_filetime(pids[0])
        if not started:
            return None
        env = tuple(os.environ.get(name) for name in (
            "CONTENT_HUB_RESOLVE_SCRIPT_API", "RESOLVE_SCRIPT_API", "PROGRAMDATA",
            "CONTENT_HUB_RESOLVE_SCRIPT_LIB", "RESOLVE_SCRIPT_LIB", "CONTENT_HUB_RESOLVE_INSTALL_DIR",
            "ProgramW6432", "PROGRAMFILES", "PROGRAMFILES(X86)",
        ))
        api = resolve_bridge.resolve_api_environment()
        # _prepare_resolve_api는 첫 후보 외에도 유효한 RESOLVE_SCRIPT_LIB를 그대로 쓸 수 있다.
        modules = [Path(folder) / "DaVinciResolveScript.py" for folder in api["module_candidates"]]
        files = {}
        for path in [Path(interpreter), *modules, *map(Path, api["library_candidates"])]:
            try:
                info = path.stat()
            except FileNotFoundError:
                continue  # 설치되지 않은 선택 후보
            if stat.S_ISREG(info.st_mode):
                files[str(path)] = (info.st_size, info.st_mtime_ns)
        required = [str(Path(interpreter)), *api["existing_module_paths"]]
        if api["library_path"]:
            required.append(api["library_path"])
        if any(path not in files for path in required):
            return None
        return pids[0], started, env, api, files
    except (OSError, ValueError, RuntimeError):
        return None  # 접근 거절·잘못된 경로·홈 디렉터리 확인 실패 등은 재사용만 포기한다.


def _select_interpreter(
    *, launch_id: str = "", panel_read: bool = False
) -> tuple[str | None, dict[str, Any] | None, str]:
    """fusionscript 로드에 성공하는 인터프리터를 골라 (경로, 검사 결과, 실패 설명)을 반환한다.

    켜기 창 중이면 검사하지 않고 ResolveLaunching — 모든 Resolve API 호출이 여기를 지나므로 관문도 한 곳이다.
    창의 launch_id 를 가진 호출(그 켜기를 부른 열기)만 지나간다.
    """
    global _working_interpreter, _last_selection, _panel_selection
    failures: list[str] = []
    with _SELECT_LOCK:
        if _blocked_by_launch(launch_id):
            raise ResolveLaunching(LAUNCHING_MESSAGE)
        # 공용 결과에는 검사 당시의 PID·파일 정보가 없다. 패널 기록을 버렸으면 1초 안에도 새로 검사한다.
        if panel_read and _panel_selection is not None:
            stamp, interpreter, key = _panel_selection
            # 폴백 Python은 파일이 남아 있어도 등록이 해제되거나 다른 후보로 교체될 수 있다.
            if (
                interpreter == _working_interpreter
                and (interpreter == sys.executable or interpreter in _candidate_interpreters())
                and _panel_interpreter_key(interpreter) == key
                and time.monotonic() - stamp < _PANEL_REUSE_SECONDS
            ):
                return interpreter, None, ""
            _panel_selection = None
        last = None if panel_read else _last_selection
        if last is not None and time.monotonic() - last[0] < _SELECT_REUSE_SECONDS:
            _stamp, interpreter, result, failure = last
            # 호출자가 결과를 변형해도 캐시가 오염되지 않게 복사본을 준다.
            return interpreter, (dict(result) if result is not None else None), failure
        for candidate in _candidate_interpreters():
            key = _panel_interpreter_key(candidate) if panel_read else None
            result, failure = _probe_with(candidate)
            if result is not None:
                _working_interpreter = candidate
                result.setdefault("python_executable", candidate)
                _last_selection = (time.monotonic(), candidate, dict(result), "")
                if key is not None and result.get("connected") is True and _panel_interpreter_key(candidate) == key:
                    _panel_selection = (_last_selection[0], candidate, key)
                return candidate, result, ""
            failures.append(failure)
            if candidate == _working_interpreter:
                _working_interpreter = None
        joined = "; ".join(failures)
        _last_selection = (time.monotonic(), None, None, joined)
    return None, None, joined


def resolve_connection_status_bounded() -> dict[str, Any]:
    """별도 검사 프로세스를 실행하고 제한 시간 초과 시 안전한 상태를 반환한다."""
    running = resolve_process_running()
    # 켜는 중이면 작업 목록만 보고 Resolve API 는 부르지 않는다. 켜다 죽었으면 창을 닫고 '꺼짐'을 알린다.
    end_launch_window_if_closed(running)
    if launch_window_active():
        return _unavailable(LAUNCHING_MESSAGE, status="starting")
    if running is False:
        return _unavailable(
            "DaVinci Resolve가 실행 중이지 않습니다", process_running=False
        )
    try:
        _interpreter, result, failure = _select_interpreter()
    except subprocess.TimeoutExpired as exc:
        return _unavailable(_timeout_message(exc=exc))
    except ResolveLaunching:
        return _unavailable(LAUNCHING_MESSAGE, status="starting")
    if result is not None:
        return result
    return _unavailable(_no_interpreter_message(failure), status="python_incompatible")


def resolve_compatible_interpreter() -> tuple[str | None, str]:
    """장기 실행 Resolve 자식이 쓸 호환 Python과 실패 설명을 반환한다.

    선택 감시도 import와 같은 ABI 경계를 지켜야 하므로 자체적으로 fusionscript를
    불러오지 않고, 이미 검증된 인터프리터 선택 관문만 재사용한다.
    """
    if resolve_process_running() is False:
        return None, "DaVinci Resolve가 실행 중이지 않습니다"
    try:
        interpreter, _result, failure = _select_interpreter()
    except subprocess.TimeoutExpired as exc:
        return None, _timeout_message(exc=exc)
    except ResolveLaunching:
        return None, LAUNCHING_MESSAGE
    return interpreter, failure


def _import_unavailable(message: str, *, error_code: str) -> dict[str, Any]:
    """부모 계층 실패도 error_code 를 반드시 싣는다(명세 §C 전달 경로)."""
    return {
        "status": "unavailable",
        "error_code": error_code,
        "project_name": "",
        "target_root": "",
        "total": 0,
        "imported": 0,
        "skipped": 0,
        "error_count": 0,
        "error": message,
        "items": [],
    }


def _project_open_unavailable(message: str, *, error_code: str) -> dict[str, Any]:
    return {
        "status": "unavailable",
        "error_code": error_code,
        "error": message,
    }


@contextmanager
def resolve_mutation_slot(*, blocking: bool = True):
    """Resolve 상태를 바꾸는 부모 작업을 한 번에 하나만 허용한다."""
    acquired = _RESOLVE_MUTATION_LOCK.acquire(blocking=blocking)
    try:
        yield acquired
    finally:
        if acquired:
            _RESOLVE_MUTATION_LOCK.release()


def run_resolve_import_isolated(manifest: dict[str, Any]) -> dict[str, Any]:
    """가져오기를 호환 인터프리터의 자식 프로세스로 실행한다 (fusionscript 크래시 격리).

    가져오기 자체에는 시간 제한을 두지 않는다. 강제 종료가 Media Pool 재정렬
    (임시 Bin 이동·재생성) 도중을 끊으면 워커 안의 복구 코드가 실행되지 못해
    프로젝트 구조가 중간 상태로 남을 수 있기 때문이다. 이는 기존 in-process
    실행과 같은 동작이다. 인터프리터 선택 검사만 8초 제한을 갖는다.
    """
    result = _run_import_child(
        "app.services.resolve_import_worker", IMPORT_RESULT_PREFIX, manifest, "가져오기"
    )
    if isinstance(result, tuple):
        return _import_unavailable(result[0], error_code=result[1])
    # 자식 결과는 브리지가 항상 error_code 를 실어 보낸다. 여기서 키를 덧붙이지 않는다
    # (부모가 결과를 그대로 전달한다는 기존 계약 유지).
    return result


def _run_import_child(
    module: str, prefix: str, payload: dict[str, Any], label: str
) -> dict[str, Any] | tuple[str, str]:
    """가져오기 계열 자식(제한 시간 없음)을 호환 인터프리터로 돌린다. 자식의 결과, 또는 (설명, error_code)."""
    if _resolve_is_closed():
        return NOT_RUNNING_MESSAGE, "not_running"
    with resolve_mutation_slot():
        try:
            interpreter, _status, failure = _select_interpreter()
        except subprocess.TimeoutExpired as exc:
            return _timeout_message(exc=exc), "api_unavailable"
        except ResolveLaunching:
            return LAUNCHING_MESSAGE, "launching"
        if interpreter is None:
            return _no_interpreter_message(failure), "python_incompatible"
        try:
            completed = _run_child(
                interpreter,
                module,
                timeout=None,
                input_text=json.dumps(payload, ensure_ascii=True),
                mutation=True,
            )
        except PreviousChildUnconfirmed:
            # 인터프리터 선택이 재사용돼 검사를 건너뛴 경우 여기서 처음 만난다 — 시작하지 않았다. 검사에서 만났을 때와 같은 답.
            return PREVIOUS_CHILD_MESSAGE, "api_unavailable"
        except ChildOutcomeUnknown as exc:
            # 자식은 시작됐고 결과만 못 받았다 — 이미 무언가 했을 수 있다. '실행하지 못함'(spawn_failed)으로 답하면 화면이
            # '만들지 못했다'로 보여 다시 보내게 된다 → 결과 없이 죽은 자식과 같은 '확인 필요'로 답한다.
            return f"Resolve {label} 결과를 확인하지 못했습니다: {exc}", "child_crashed"
        except (OSError, subprocess.SubprocessError) as exc:
            return f"Resolve {label} 프로세스를 실행할 수 없습니다: {exc}", "spawn_failed"
        if completed.returncode == MUTATION_BUSY_EXIT:
            return BUSY_ELSEWHERE_MESSAGE, "resolve_busy"  # 대상은 시작하지 않았다 — 부수효과 없음
        result = _parse_result(completed.stdout, prefix)
        if result is None:
            detail = (
                _tail_text(completed.stderr)
                or f"{label} 프로세스 종료 코드 {completed.returncode}"
            )
            # 자식이 결과 없이 죽었으면 부수효과 발생 여부를 알 수 없다 — 상위가
            # 자동 재실행하지 않도록 child_crashed 로 구분한다.
            return (
                f"Resolve {label} 결과를 읽을 수 없습니다: {detail}",
                "child_crashed" if completed.returncode else "invalid_child_result",
            )
        return result


def run_resolve_timeline_isolated(
    manifest: dict[str, Any], plan: dict[str, Any]
) -> dict[str, Any]:
    """원본 가져오기에 이어 새 타임라인을 짓는다(타임라인 Resolve 보내기) — ``{"import": …, "timeline": …}``.

    가져오기와 같은 길이다(자식 프로세스·제한 시간 없음·Resolve 를 바꾸는 작업은 한 번에 하나). 자식에 닿지 못했으면
    두 결과 모두 unavailable 이고, 자식이 결과 없이 죽었으면 어디까지 했는지 모른다 — 다시 보내기 전에 Resolve 를 확인해야 한다.
    """
    result = _run_import_child(
        "app.services.resolve_timeline_worker",
        TIMELINE_RESULT_PREFIX,
        {"manifest": manifest, "timeline": plan},
        "타임라인 보내기",
    )
    if isinstance(result, tuple):
        message, code = result
        return {
            "import": _import_unavailable(message, error_code=code),
            "timeline": new_timeline_result(status="unavailable", error=message, error_code=code),
        }
    imported = result.get("import")
    timeline = result.get("timeline")
    if not isinstance(imported, dict) or not isinstance(timeline, dict):
        message = "Resolve 타임라인 보내기 결과를 읽을 수 없습니다"
        return {
            "import": _import_unavailable(message, error_code="invalid_child_result"),
            "timeline": new_timeline_result(status="unavailable", error=message, error_code="invalid_child_result"),
        }
    return {"import": imported, "timeline": timeline}


def run_resolve_project_open_isolated(
    payload: dict[str, Any], *, launch_id: str = ""
) -> dict[str, Any]:
    """프로젝트 전환을 호환 인터프리터의 자식 프로세스에서 실행한다.

    launch_id = 이 열기가 부른 켜기의 번호 — 켜기 창 중에는 이것이 맞는 열기만 Resolve 에 닿는다.
    """
    if _resolve_is_closed():
        return _project_open_unavailable(NOT_RUNNING_MESSAGE, error_code="not_running")
    with resolve_mutation_slot(blocking=False) as acquired:
        if not acquired:
            return _project_open_unavailable(
                "Resolve에서 다른 가져오기나 연결 작업이 진행 중입니다.",
                error_code="resolve_busy",
            )
        try:
            interpreter, _status, failure = _select_interpreter(launch_id=launch_id)
        except subprocess.TimeoutExpired as exc:
            return _project_open_unavailable(
                _timeout_message(exc=exc), error_code="api_unavailable"
            )
        except ResolveLaunching:
            # 다른 화면·탭이 켠 Resolve 가 아직 켜지는 중 — 기다리면 풀린다(라우트가 503).
            return _project_open_unavailable(LAUNCHING_MESSAGE, error_code="launching")
        if interpreter is None:
            return _project_open_unavailable(
                _no_interpreter_message(failure), error_code="python_incompatible"
            )
        try:
            completed = _run_child(
                interpreter,
                "app.services.resolve_project_open_worker",
                timeout=120,
                input_text=json.dumps(payload, ensure_ascii=True),
                mutation=True,
            )
        except subprocess.TimeoutExpired:
            return _project_open_unavailable(
                "Resolve 프로젝트가 120초 안에 열리지 않았습니다.",
                error_code="open_timeout",
            )
        except PreviousChildUnconfirmed:
            return _project_open_unavailable(PREVIOUS_CHILD_MESSAGE, error_code="api_unavailable")  # 시작하지 않았다
        except ChildOutcomeUnknown as exc:
            return _project_open_unavailable(
                f"Resolve 프로젝트 열기 결과를 확인하지 못했습니다: {exc}",
                error_code="child_crashed",  # 시작된 뒤 결과만 못 받았다 — 실행하지 못한 것(spawn_failed)이 아니다
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return _project_open_unavailable(
                f"Resolve 프로젝트 열기 프로세스를 실행할 수 없습니다: {exc}",
                error_code="spawn_failed",
            )
        if completed.returncode == MUTATION_BUSY_EXIT:
            return _project_open_unavailable(BUSY_ELSEWHERE_MESSAGE, error_code="resolve_busy")
        result = _parse_result(completed.stdout, PROJECT_OPEN_RESULT_PREFIX)
        if result is not None:
            return result
        detail = _tail_text(completed.stderr) or f"프로세스 종료 코드 {completed.returncode}"
        return _project_open_unavailable(
            f"Resolve 프로젝트 열기 결과를 읽을 수 없습니다: {detail}",
            error_code="child_crashed" if completed.returncode else "invalid_child_result",
        )


# 패널 읽기(current-bin 8초·inventory 20초 제한)만 — 패널 자식이 리졸브 프로젝트를 읽은 지 10초 안이면 켜짐 확인(0.38초, 11-12 실측)을
#  건너뛴다. 쓰기는 늘 확인한다(쓰기 자식은 시간 제한이 없어 리졸브가 막 꺼진 뒤 건너뛰면 잠금을 쥔 채 오래 기다린다 — Codex).
_PANEL_ALIVE_SECONDS = 10.0
_panel_alive_at: float | None = None


def _note_panel_alive(result: dict[str, Any] | None, *, failed: bool = False) -> None:
    global _panel_alive_at, _panel_selection
    _panel_alive_at = time.monotonic() if result and result.get("resolve_project_id") else None
    if failed or not result or result.get("state") in ("unavailable", "unknown"):
        _panel_selection = None


def panel_timing_on() -> bool:
    return bool(os.environ.get("CONTENT_HUB_PANEL_TIMING_LOG", ""))


def note_panel_timing(**fields: Any) -> None:
    """진단용 — CONTENT_HUB_PANEL_TIMING_LOG 에 경로가 있을 때만 JSONL 한 줄 덧붙인다(없으면 아무것도 안 함).
    어떤 실패도 삼킨다 — 진단 기록이 패널 결과·원래 예외를 바꾸지 않게."""
    if not panel_timing_on():
        return
    try:
        with open(os.environ["CONTENT_HUB_PANEL_TIMING_LOG"], "a", encoding="utf-8") as stream:
            stream.write(json.dumps({"t": round(time.time(), 3), **fields}, ensure_ascii=False, default=str) + "\n")
    except Exception:  # noqa: BLE001 - 위 docstring
        pass


def _elapsed_ms(start: float | None, end: float | None) -> int | None:
    return round((end - start) * 1000) if start is not None and end is not None else None


def run_resolve_panel_isolated(payload: dict[str, Any], *, before_start=None) -> dict[str, Any]:
    """패널도 같은 변경 잠금을 쓴다 — 대기는 30초, 시작한 변경 자식은 끝까지 기다린다."""
    marks: dict[str, float] = {"start": time.perf_counter()}  # perf_counter — 시험이 monotonic 을 순서대로 흉내 내므로 그 값을 쓰지 않는다
    result: Any = None
    try:
        result = _run_resolve_panel_isolated(payload, before_start=before_start, marks=marks)
        return result
    finally:
        note_panel_timing(where="child", op=payload.get("operation"), ms=_elapsed_ms(marks["start"], time.perf_counter()),
                          lock_ms=_elapsed_ms(marks["start"], marks.get("lock")),
                          child_ms=_elapsed_ms(marks.get("child"), marks.get("child_end")),
                          closed_ms=_elapsed_ms(0, marks.get("closed")),
                          select_ms=_elapsed_ms(0, marks.get("select")),
                          before_ms=_elapsed_ms(0, marks.get("before")),
                          state=result.get("state") if isinstance(result, dict) else None)


def _run_resolve_panel_isolated(payload: dict[str, Any], *, before_start=None, marks: dict[str, float]) -> dict[str, Any]:
    global _panel_selection

    def measured(name, call):
        started = time.perf_counter()
        try:
            return call()
        finally:
            marks[name] = marks.get(name, 0) + time.perf_counter() - started

    reading = payload["operation"] in {"current-bin", "inventory"}
    failed_state = "unknown" if payload["operation"] == "adopt" else "unavailable"
    deadline = time.monotonic() + 30
    while True:
        with resolve_mutation_slot(blocking=False) as acquired:
            if acquired:
                marks["lock"] = time.perf_counter()
                if before_start:
                    rejected = measured("before", before_start)
                    if rejected:
                        return rejected
                recent = reading and _panel_alive_at is not None and time.monotonic() - _panel_alive_at < _PANEL_ALIVE_SECONDS
                if not recent and measured("closed", _resolve_is_closed):
                    _panel_selection = None
                    message = LAUNCHING_MESSAGE if reading and launch_window_active() else NOT_RUNNING_MESSAGE
                    return {"state": "unavailable", "details": message}
                try:
                    select = (lambda: _select_interpreter(panel_read=True)) if reading else _select_interpreter
                    interpreter, _status, failure = measured("select", select)
                except subprocess.TimeoutExpired as exc:
                    return {"state": "unavailable", "details": _timeout_message(exc=exc)}
                except ResolveLaunching as exc:
                    return {"state": "unavailable", "details": str(exc)}
                if not interpreter:
                    return {"state": "unavailable", "details": _no_interpreter_message(failure)}
                if before_start:
                    rejected = measured("before", before_start)
                    if rejected:
                        return rejected
                marks["child"] = time.perf_counter()
                try:
                    completed = _run_child(
                        interpreter, "app.services.resolve_panel_worker",
                        timeout=(20 if payload["operation"] == "inventory" else 8) if reading else None,
                        input_text=json.dumps(payload, ensure_ascii=True),
                        mutation=not reading,
                    )
                except subprocess.TimeoutExpired:
                    _note_panel_alive(None)
                    return {"state": failed_state, "details": _timeout_message(20 if payload["operation"] == "inventory" else 8)}
                except PreviousChildUnconfirmed:
                    _note_panel_alive(None)
                    return {"state": "unavailable", "details": PREVIOUS_CHILD_MESSAGE}  # 시작하지 않았다 — adopt 도 '결과 확인 필요'가 아니다
                except (OSError, subprocess.SubprocessError) as exc:
                    _note_panel_alive(None)
                    return {"state": failed_state, "details": str(exc)}
                finally:
                    marks["child_end"] = time.perf_counter()
                if completed.returncode == MUTATION_BUSY_EXIT:
                    _panel_selection = None
                    return {"state": "busy"}  # 다른 프로세스의 변경이 진행 중 — 이 변경은 시작하지 않았다
                result = _parse_result(completed.stdout, "MVHUB_RESOLVE_PANEL=")
                read_failed = reading and (result or {}).get("state") != "ok"
                _note_panel_alive(result, failed=completed.returncode != 0 or read_failed)
                return result or {"state": failed_state,
                                  "details": _tail_text(completed.stderr) or "자식 실행 결과를 확인하지 못했습니다"}
        if reading or time.monotonic() >= deadline:
            return {"state": "busy"}
        time.sleep(0.05)


def read_edit_timeline(timeline_id):
    from .resolve_edit_worker import RESULT_PREFIX

    try:
        interpreter, _ = resolve_compatible_interpreter()
        if not interpreter:
            return {"error": "다빈치를 켜고 연결을 확인해 주세요"}
        child = _run_child(interpreter, "app.services.resolve_edit_worker", timeout=30,
                           input_text=json.dumps({"timeline_id": timeline_id}))
        if not child.returncode:
            result = _parse_result(child.stdout, RESULT_PREFIX)
            if result:
                return result
    except subprocess.TimeoutExpired:
        return {"error": "다빈치 응답이 늦습니다. 잠시 후 다시 시도해 주세요"}
    except (PreviousChildUnconfirmed, OSError, subprocess.SubprocessError):
        pass
    return {"error": "다빈치 연결과 열린 타임라인을 확인해 주세요"}


def _library_list_failed(error_code: str) -> dict[str, Any]:
    return {"status": "failed", "error_code": error_code, "names": []}


def run_resolve_library_list_isolated() -> dict[str, Any]:
    """Resolve에 등록된 Disk 라이브러리 이름만 읽는다.

    mutation slot 은 잡지 않는다 — 부르는 쪽(연결 창)이 이미 쥔 채로 Connect 뒤 등록을
    확인하는 데 쓰기 때문이다(잡으면 자기 자신과 부딪힌다). 실패는 예외 대신
    status="failed"로 돌려주며, 호출자는 '확인하지 못함'으로 다룬다.
    """
    if _resolve_is_closed():
        return _library_list_failed("not_running")
    try:
        interpreter, _status, _failure = _select_interpreter()
    except subprocess.TimeoutExpired:
        return _library_list_failed("api_unavailable")
    except ResolveLaunching:
        return _library_list_failed("launching")
    if interpreter is None:
        return _library_list_failed("python_incompatible")
    try:
        completed = _run_child(
            interpreter, "app.services.resolve_library_list_worker", timeout=30
        )
    except subprocess.TimeoutExpired:
        return _library_list_failed("list_timeout")
    except PreviousChildUnconfirmed:
        return _library_list_failed("api_unavailable")
    except (OSError, subprocess.SubprocessError):
        return _library_list_failed("spawn_failed")
    result = _parse_result(completed.stdout, LIBRARY_LIST_RESULT_PREFIX)
    if result is None:
        return _library_list_failed(
            "child_crashed" if completed.returncode else "invalid_child_result"
        )
    return result
