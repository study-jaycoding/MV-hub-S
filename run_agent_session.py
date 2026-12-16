# -*- coding: utf-8 -*-
"""Run MV_agent.bat inside a Windows kill-on-close Job Object.

The batch launcher starts the local hub and (in dev mode) Vite in the
background. Console close events are not a reliable process-tree boundary on
Windows, so those children could survive after the visible CMD window closed.
Keeping the only Job handle in this foreground process gives Windows an exact
ownership boundary: normal return, Ctrl+C, or abrupt console termination closes
the handle and terminates every process created by the guarded launcher.
"""
from __future__ import annotations

import argparse
import contextlib
import ctypes
import hashlib
import importlib.util
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from pathlib import Path
from urllib.parse import urlsplit


CREATE_SUSPENDED = 0x00000004
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9
INFINITE = 0xFFFFFFFF


_STALE_LAUNCHER_CLEANUP = r"""
$ErrorActionPreference = "SilentlyContinue"
$launcher = $env:MVHUB_CLEANUP_LAUNCHER
$root = $env:MVHUB_CLEANUP_ROOT
$current = [int]$env:MVHUB_CLEANUP_CURRENT
$guardScript = Join-Path $root "run_agent_session.py"
$all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)

function Test-MvHubSessionProcess($process) {
    if (-not $process) { return $false }
    $executable = [string]$process.ExecutablePath
    $commandLine = [string]$process.CommandLine
    return (
        ($executable -and $executable.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) -or
        ($commandLine.IndexOf($guardScript, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    )
}

foreach ($candidate in $all) {
    $commandLine = [string]$candidate.CommandLine
    if (
        $candidate.ProcessId -eq $current -or
        $candidate.Name -ine "cmd.exe" -or
        $commandLine.IndexOf($launcher, [StringComparison]::OrdinalIgnoreCase) -lt 0
    ) {
        continue
    }

    $parent = $all | Where-Object { $_.ProcessId -eq $candidate.ParentProcessId } | Select-Object -First 1
    $hasSessionRelative = Test-MvHubSessionProcess $parent
    if (-not $hasSessionRelative) {
        foreach ($child in $all) {
            if ($child.ParentProcessId -eq $candidate.ProcessId -and (Test-MvHubSessionProcess $child)) {
                $hasSessionRelative = $true
                break
            }
        }
    }
    if (-not $hasSessionRelative) {
        Stop-Process -Id $candidate.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
"""


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]


def _configure_api():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.SetInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    kernel32.SetInformationJobObject.restype = wintypes.BOOL
    kernel32.CreateProcessW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.BOOL,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.LPCWSTR,
        ctypes.POINTER(STARTUPINFOW),
        ctypes.POINTER(PROCESS_INFORMATION),
    ]
    kernel32.CreateProcessW.restype = wintypes.BOOL
    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    kernel32.ResumeThread.argtypes = [wintypes.HANDLE]
    kernel32.ResumeThread.restype = wintypes.DWORD
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel32.TerminateProcess.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel32.TerminateJobObject.restype = wintypes.BOOL
    kernel32.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p]
    kernel32.QueryInformationJobObject.restype = wintypes.BOOL
    kernel32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
                                                          ctypes.POINTER(ctypes.c_size_t)]
    kernel32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t,
                                                  ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
    kernel32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
    return kernel32


def _create_suspended_process(kernel32, script: Path) -> PROCESS_INFORMATION:
    comspec = os.environ.get("ComSpec", str(Path(os.environ["SystemRoot"]) / "System32" / "cmd.exe"))
    command = subprocess.list2cmdline([comspec, "/d", "/c", "call", str(script)])
    startup = STARTUPINFOW(cb=ctypes.sizeof(STARTUPINFOW))
    child_env = os.environ.copy()
    child_env.pop('MVHUB_OPEN_LINK', None)
    child_env.pop('MVHUB_REGISTER_LINK', None)
    child_env.pop('MVHUB_UPDATE_WINDOW_NONCE', None)
    if _native_link_eligible():
        child_env['MVHUB_OPEN_LINK'] = '1'
    nonce = os.environ.get('MVHUB_EXECUTION_NONCE', '')
    if os.environ.get('MVHUB_ACTIVATION_CONTROL', '') and re.fullmatch(r'[0-9a-f]{32}', nonce):
        child_env['MVHUB_UPDATE_WINDOW_NONCE'] = nonce
    environment = ctypes.create_unicode_buffer('\0'.join(f'{key}={value}' for key, value in
                                                       sorted(child_env.items(), key=lambda pair: pair[0].upper())) + '\0\0')

    # Prefer leaving a possible parent job first. Some hosts disallow breakaway;
    # Windows 8+ nested jobs are then the safe fallback.
    errors: list[int] = []
    for flags in (
        CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB,
        CREATE_SUSPENDED,
    ):
        info = PROCESS_INFORMATION()
        command_buffer = ctypes.create_unicode_buffer(command)
        if kernel32.CreateProcessW(
            comspec,
            command_buffer,
            None,
            None,
            False,
            flags | 0x00000400,  # CREATE_UNICODE_ENVIRONMENT: only the child gets native-link opt-in
            environment,
            str(script.parent),
            ctypes.byref(startup),
            ctypes.byref(info),
        ):
            return info
        errors.append(ctypes.get_last_error())
    raise OSError(errors[-1], f"guarded launcher creation failed ({errors})")


def _close_stale_launcher_shells(script: Path) -> None:
    """Close only orphaned visible launchers left by a pre-fix release update."""
    if os.name != "nt":
        return

    root = str(script.parent.resolve()).rstrip("\\/") + "\\"
    env = os.environ.copy()
    env.update(
        {
            "MVHUB_CLEANUP_LAUNCHER": str(script.resolve()),
            "MVHUB_CLEANUP_ROOT": root,
            "MVHUB_CLEANUP_CURRENT": str(os.getppid()),
        }
    )
    powershell = str(
        Path(os.environ["SystemRoot"])
        / "System32"
        / "WindowsPowerShell"
        / "v1.0"
        / "powershell.exe"
    )
    try:
        subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", _STALE_LAUNCHER_CLEANUP],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        # Cleanup is compatibility polish, not a reason to block a valid launch.
        pass


# ── 앱 창 모드 ──────────────────────────────────────────────────────────────
# 수명 앵커를 "콘솔 창"에서 "브라우저 앱 창(전용 프로필)"으로 바꾼다.
#   · --app-probe  : 앱 창 모드 가능 여부(Edge/Chrome 존재)만 판정 — 성공 0 / 불가 3.
#   · --app-window : 앱 창을 띄우거나(있으면 입양) 실제 '보이는 창(HWND)'을 감시.
#                    창이 전부 닫히면 0 반환 → bat 종료 → Job 정리로 허브·에이전트 정지.
# 창(HWND)이 앵커다 — 브라우저 루트 프로세스는 창이 다 닫혀도 남을 수 있어(백그라운드 모드)
# PID 대기만으로는 종료를 놓친다(코덱스 검토 반영).

APP_EXIT_NO_BROWSER = 3  # Edge/Chrome 없음 — bat 이 기존(콘솔 표시) 방식으로 폴백
APP_EXIT_NO_WINDOW = 4  # 창이 제시간에 안 나타남/감시 실패 — 콘솔 복구 후 반환

_APP_WINDOW_CLASS_PREFIX = "Chrome_WidgetWin"
_APP_CLOSE_DEBOUNCE_SCANS = 3  # 연속 N 회(초) 창 0 이어야 '닫힘' 확정 — 순간 깜빡임 오인 방지
_APP_FIRST_WINDOW_TIMEOUT = 40.0
_APP_UPDATE_WINDOW_TTL = 120.0
_APP_BROWSER_CLEANUP_TIMEOUT = 15.0

ERROR_ALREADY_EXISTS = 183
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SW_HIDE = 0
SW_SHOW = 5
SW_RESTORE = 9

_launcher_mutex_handle = None  # 프로세스 수명 동안 유지 — GC 로 닫히면 mutex 가 풀린다


def _user32():
    # HWND 는 포인터 폭이다 — argtypes 가 없으면 ctypes 가 C int 로 넣다가 큰 핸들에서 OverflowError 를 낸다
    # (EnumWindows 콜백 안에서는 조용히 삼켜져 그 창이 목록에서 빠진다, 2026-11-05 실측).
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    HWND = wintypes.HWND
    user32.IsWindow.argtypes = [HWND]
    user32.IsWindowVisible.argtypes = [HWND]
    user32.IsIconic.argtypes = [HWND]
    user32.GetWindowThreadProcessId.argtypes = [HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.GetClassNameW.argtypes = [HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.argtypes = [HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.ShowWindow.argtypes = [HWND, ctypes.c_int]
    user32.SetForegroundWindow.argtypes = [HWND]
    user32.PostMessageW.argtypes = [HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SetPropW.argtypes = [HWND, wintypes.LPCWSTR, wintypes.HANDLE]
    user32.GetPropW.argtypes = [HWND, wintypes.LPCWSTR]
    user32.GetPropW.restype = wintypes.HANDLE
    return user32


def _install_root() -> Path:
    """이 설치의 루트 — 이 파일이 놓인 폴더."""
    return Path(__file__).resolve().parent


def _install_id() -> str:
    """설치 루트별 고유 id — 여러 설치(릴리스/저장소)가 프로필·mutex 를 공유하지 않게."""
    root = str(_install_root()).casefold()
    return hashlib.sha1(root.encode("utf-8")).hexdigest()[:10]


def _native_link_eligible() -> bool:
    root = _install_root()
    return (os.environ.get('CONTENT_HUB_AUTH', '0').strip().lower() not in {'1', 'true', 'yes', 'on'}
            and not (root / '.git').exists() and (root / 'open_link.py').is_file()
            and (root / 'runtime/python/pythonw.exe').is_file())


OPEN_LINK_LOCK_NAME = 'Local\\MVHubOpenLinkRegistration'  # same name in update_release_worker.bat


@contextlib.contextmanager
def _open_link_lock(timeout_ms: int = 2000, name: str = OPEN_LINK_LOCK_NAME):
    """Yield True while the registration lock is held; always released on exit.
    An abandoned mutex (owner died) counts as held, or a crashed holder would block cleanup forever."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.CreateMutexW(None, False, name)
    if not handle:
        yield False
        return
    held = kernel32.WaitForSingleObject(handle, timeout_ms) in (0, 0x80)  # WAIT_OBJECT_0, WAIT_ABANDONED
    try:
        yield held
    finally:
        if held:
            kernel32.ReleaseMutex(handle)
        kernel32.CloseHandle(handle)


def register_open_link(port: str, registry=None, lock=None) -> bool:
    """Normal launch only. Compare all HKCU values; failure must not block startup."""
    if not _native_link_eligible() or not re.fullmatch(r'[0-9]{1,5}', port) or not 1 <= int(port) <= 65535:
        return False
    try:
        if registry is None:
            import winreg as registry
        root = _install_root()
        command = f'"{root / "runtime/python/pythonw.exe"}" -I -S "{root / "open_link.py"}" --port {int(port)} "%1"'
        values = [(r'Software\Classes\mvhub', '', 'URL:MV Hub'),
                  (r'Software\Classes\mvhub', 'URL Protocol', ''),
                  (r'Software\Classes\mvhub\shell\open\command', '', command)]
        # The updater deletes a dangling registration under the same lock; skip rather than race it.
        with (lock or _open_link_lock)() as held:
            if not held:
                print('[info] Native link registration busy; retrying next launch.')
                return False
            for path, name, value in values:
                try:
                    with registry.OpenKey(registry.HKEY_CURRENT_USER, path) as key:
                        current = registry.QueryValueEx(key, name)
                except FileNotFoundError:
                    current = None
                if current != (value, registry.REG_SZ):
                    with registry.CreateKeyEx(registry.HKEY_CURRENT_USER, path, 0, registry.KEY_SET_VALUE) as key:
                        registry.SetValueEx(key, name, 0, registry.REG_SZ, value)
        return True
    except OSError:
        print('[info] Native link registration unavailable.')
        return False


def _read_install_record(path: Path):
    # read_bytes opens and closes at once: the worker's File.Replace retries only 2 seconds while a reader holds it.
    return json.loads(path.read_bytes().decode('utf-8-sig'))


def _boot_would_be_accepted() -> bool:
    """Normal boot: the non-update branch of Initialize-WorkerActivation (update_release_contract.ps1),
    which runs only after this launcher. A legacy journal (no format_version) needs its payload check,
    whose result is unknown here, so it does not register either."""
    root = _install_root()
    try:
        journal_path = root / 'update-journal.json'
        if journal_path.exists():
            journal = _read_install_record(journal_path)
            if not isinstance(journal, dict) or journal.get('format_version') != 1 \
                    or journal.get('phase') not in ('committed', 'rolled_back'):
                return False
            if journal['phase'] == 'rolled_back':
                return True  # the boot writes a fresh control after a rollback
        try:
            control = _read_install_record(root / '.install-activation.json')
        except FileNotFoundError:
            return True
        return (control.get('format_version') == 1 and control.get('state') in ('normal', 'activated')
                and bool(re.fullmatch(r'[0-9a-f]{32}', str(control.get('execution_nonce', '')))))
    except (OSError, ValueError, AttributeError):
        return False


def _update_boot_outcome(nonce: str) -> bool | None:
    """True once this update boot's own install committed, False once it was rolled back or superseded,
    None while pending or unreadable. Same chain as runtime_activation: control -> the journal it names.
    'activated' alone is not a commit: the worker writes it before the journal says committed."""
    root = _install_root().resolve()
    try:
        control = _read_install_record(root / '.install-activation.json')
        if control.get('execution_nonce') != nonce:
            return False  # a rollback restored the previous control, or another boot replaced it
        if control.get('state') != 'activated':
            return None
        run_id = control.get('run_id')
        path = Path(control['journal']).resolve()
        # Only the two places the worker names: the live journal, or this run's history copy. run_id is the
        # worker's Guid('N'); anything else (e.g. '../x') could steer the history path out of the root.
        if not isinstance(run_id, str) or not re.fullmatch(r'[0-9a-f]{32}', run_id) or path not in {
                (root / 'update-journal.json').resolve(), (root / '.install-journals' / f'{run_id}.json').resolve()}:
            return None
        journal = _read_install_record(path)
        if journal.get('execution_nonce') != nonce or journal.get('run_id') != run_id:
            return None
        phase = journal.get('phase')
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    if phase == 'committed':
        return True
    return False if phase in ('rolled_back', 'recovery_required') else None


def _register_after_update_commit(port: str, nonce: str, sleep=time.sleep) -> None:
    while (outcome := _update_boot_outcome(nonce)) is None:
        sleep(5)
    if outcome:
        register_open_link(port)


def _start_open_link_registration(port: str) -> None:
    """Called once this launcher owns its mutex, so a duplicate launch never registers. An update boot
    registers only after its own install commits: a first update rolled back by an updater without link
    cleanup would otherwise leave a link to files the old version lacks."""
    if os.environ.get('MVHUB_ACTIVATION_CONTROL', ''):
        nonce = os.environ.get('MVHUB_EXECUTION_NONCE', '')
        if nonce:  # without one the boot itself is refused
            threading.Thread(target=_register_after_update_commit, args=(port, nonce),
                             name='open-link-after-commit', daemon=True).start()
    elif _boot_would_be_accepted():
        register_open_link(port)


def _find_app_browser() -> tuple[str, str] | None:
    """앱 모드 지원 브라우저 탐색 — (이름, exe 절대경로). 기본 Chrome 우선, 다음 Edge(Jay 결정).
    env MVHUB_APP_BROWSER=chrome|edge 로 우선순위를 뒤집을 수 있다(선호 없으면 나머지로 폴백).

    ★한 번 쓰기 시작한 브라우저는 계속 쓴다(_read_pinned_browser). 프로필이 브라우저별로 갈리는데
     (_app_profile_dir), 캔버스 씬은 그 프로필의 localStorage 에 있다. 고정하지 않으면 나중에
     Chrome 을 깔거나 지운 것만으로 프로필이 바뀌어 작업물이 사라진 것처럼 보인다."""
    if os.name != "nt":
        return None
    import winreg

    def from_app_paths(exe: str) -> str | None:
        for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
                try:
                    with winreg.OpenKey(
                        hive,
                        rf"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}",
                        0,
                        winreg.KEY_READ | view,
                    ) as key:
                        value, _kind = winreg.QueryValueEx(key, None)
                        if value and Path(value).is_file():
                            return str(Path(value))
                except OSError:
                    continue
        return None

    def first_existing(paths: list[str]) -> str | None:
        for p in paths:
            if p and Path(p).is_file():
                return str(Path(p))
        return None

    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local = os.environ.get("LOCALAPPDATA", "")

    def find_edge() -> tuple[str, str] | None:
        exe = from_app_paths("msedge.exe") or first_existing(
            [
                str(Path(pf86) / "Microsoft" / "Edge" / "Application" / "msedge.exe"),
                str(Path(pf) / "Microsoft" / "Edge" / "Application" / "msedge.exe"),
                str(Path(local) / "Microsoft" / "Edge" / "Application" / "msedge.exe") if local else "",
            ]
        )
        return ("edge", exe) if exe else None

    def find_chrome() -> tuple[str, str] | None:
        exe = from_app_paths("chrome.exe") or first_existing(
            [
                str(Path(pf) / "Google" / "Chrome" / "Application" / "chrome.exe"),
                str(Path(pf86) / "Google" / "Chrome" / "Application" / "chrome.exe"),
                str(Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe") if local else "",
            ]
        )
        return ("chrome", exe) if exe else None

    # 우선순위: env 지정 > 고정된 브라우저 > 기본(Chrome→Edge). env 는 이번 실행만 바꾸고
    # 고정값은 건드리지 않는다 — 임시 우회가 영구 프로필 전환이 되면 안 된다.
    preferred = os.environ.get("MVHUB_APP_BROWSER", "").strip().lower()
    if preferred not in ("chrome", "edge"):
        preferred = _read_pinned_browser() or ""
    order = (find_edge, find_chrome) if preferred == "edge" else (find_chrome, find_edge)
    for finder in order:
        found = finder()
        if found:
            return found
    return None


def _mvhub_local_dir() -> Path:
    """이 PC 의 사용자별 MV Hub 보관함 — 앱 창 프로필·바로가기 표식·아이콘 사본이 여기 모인다."""
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    return base / "MVHub"


def _app_window_base() -> Path:
    return _mvhub_local_dir() / "app-window"


def _app_profile_dir(browser_name: str) -> Path:
    return _app_window_base() / f"{browser_name}-{_install_id()}"


def _pinned_browser_path() -> Path:
    """이 설치가 쓰기로 한 브라우저 이름을 적어 두는 곳(설치별 — 프로필과 같은 축)."""
    return _app_window_base() / f"preferred-{_install_id()}.txt"


def _read_pinned_browser() -> str | None:
    """고정된 브라우저 이름. 없거나 값이 이상하면 None(= 기본 우선순위로 탐색)."""
    try:
        # ValueError 는 UnicodeDecodeError 를 덮는다 — 깨진 바이트가 앱 실행을 막으면 안 된다.
        name = _pinned_browser_path().read_text(encoding="utf-8").strip().lower()
    except (OSError, ValueError):
        return None
    return name if name in ("chrome", "edge") else None


def _pin_browser(browser_name: str) -> None:
    """실제로 앱 창이 뜬 브라우저를 고정한다. 실패해도 실행을 막지 않는다(다음 기회에 다시 쓴다).
    ★승인된 창을 확인한 뒤에만 부른다 — 탐색 성공이나 spawn 성공만으로 고정을 갈아치우면,
     브라우저 업데이트로 exe 가 잠시 안 보이거나 창이 끝내 안 뜬 경우에도 프로필이 바뀐다."""
    if os.environ.get("MVHUB_APP_BROWSER", "").strip().lower() in ("chrome", "edge"):
        return  # env 로 이번 실행만 우회하는 중 — 임시 지정이 영구 선택을 바꾸면 안 된다
    if browser_name not in ("chrome", "edge") or _read_pinned_browser() == browser_name:
        return
    path = _pinned_browser_path()
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(browser_name, encoding="utf-8")
        os.replace(tmp, path)  # 원자 교체 — 동시 실행이 반쯤 쓴 파일을 읽지 않게
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _parse_command_line(command_line: str) -> list[str]:
    """Windows 규칙으로 커맨드라인 → 인자 리스트 (CommandLineToArgvW)."""
    if not command_line:
        return []
    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
    shell32.CommandLineToArgvW.restype = ctypes.POINTER(wintypes.LPWSTR)
    shell32.CommandLineToArgvW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
    argc = ctypes.c_int(0)
    argv = shell32.CommandLineToArgvW(command_line, ctypes.byref(argc))
    if not argv:
        return []
    try:
        return [argv[i] for i in range(argc.value)]
    finally:
        ctypes.windll.kernel32.LocalFree(argv)


def _powershell_rows(script: str) -> list | None:
    """PowerShell 조회의 행 목록 — 조회 실패(종료 코드·출력 누락·글자 해석·JSON)는 None.

    출력은 UTF-8 로 고정해 엄격히 읽는다 — 한국어 Windows 의 기본 출력(CP949)을 그냥 읽으면 읽기가 죽어
    stdout=None 이 '조회 성공·없음'으로 보였다. 0행은 '[]' 로 받아 출력 누락과 가른다. cmdlet 오류가
    non-terminating 으로 exit 0 이 되거나 '[]' 로 새지 않게 ErrorAction Stop 을 강제한다."""
    powershell = str(
        Path(os.environ["SystemRoot"]) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    )
    wrapped = (
        "$ErrorActionPreference='Stop'; "
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "$rows = @(" + script + "); "
        "if ($rows.Count) { $rows | ConvertTo-Json -Compress } else { '[]' }"
    )
    try:
        proc = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", wrapped],
            capture_output=True,
            timeout=15,
            creationflags=CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    try:
        data = json.loads(proc.stdout.decode("utf-8"))
    except ValueError:  # UnicodeDecodeError·JSONDecodeError 모두 ValueError
        return None
    return data if isinstance(data, list) else [data]


def _browser_processes(exe_basename: str) -> list[dict] | None:
    """해당 브라우저 프로세스의 {pid, exe, cmdline} 목록 — PowerShell CIM 1회 조회.

    반환 3상태(코덱스 합의): 목록=성공, []=성공했고 프로세스 없음, None=조회 실패.
    실패를 '없음'으로 합치면 앱 창이 떠 있는데 감시가 종료로 오판한다. 구조가
    예상과 다르거나 CommandLine 을 못 읽는 행(권한·종료 중)이 있으면 '우리 프로필이
    아님'을 증명할 수 없으므로 보수적으로 None."""
    rows = _powershell_rows(
        f"Get-CimInstance Win32_Process -Filter \"Name='{exe_basename}'\" -ErrorAction Stop | "
        "Select-Object ProcessId,ExecutablePath,CommandLine"
    )
    if rows is None:
        return None
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("ProcessId") or not row.get("CommandLine"):
            return None
        try:
            pid = int(row["ProcessId"])
        except (TypeError, ValueError):
            return None
        out.append(
            {
                "pid": pid,
                "exe": str(row.get("ExecutablePath") or ""),
                "cmdline": str(row["CommandLine"]),
            }
        )
    return out


def _profile_pids(
    browser_exe: str, profile: Path, *, verify_exe: bool = True
) -> tuple[set[int], set[int]] | None:
    """전용 프로필을 물고 있는 (루트 pid 집합, 전체 pid 집합) — 조회 실패면 None.
    루트 = --type= 인자가 없는 브라우저 프로세스(렌더러/GPU/crashpad 제외).
    verify_exe=False 면 실행파일 경로 대조 생략(basename 만 아는 호출측용)."""
    rows = _browser_processes(Path(browser_exe).name)
    if rows is None:
        return None
    want_profile = str(profile).casefold().rstrip("\\/")
    want_exe = str(Path(browser_exe)).casefold() if verify_exe else ""
    roots: set[int] = set()
    all_pids: set[int] = set()
    for row in rows:
        argv = _parse_command_line(row["cmdline"])
        profile_arg = None
        has_type = False
        for i, arg in enumerate(argv):
            if arg.startswith("--user-data-dir="):
                profile_arg = arg.split("=", 1)[1]
            elif arg == "--user-data-dir" and i + 1 < len(argv):
                profile_arg = argv[i + 1]
            elif arg.startswith("--type="):
                has_type = True
        if not profile_arg:
            continue
        if str(Path(profile_arg)).casefold().rstrip("\\/") != want_profile:
            continue
        exe = str(Path(row["exe"])).casefold() if row["exe"] else ""
        if want_exe and exe and exe != want_exe:
            continue
        all_pids.add(row["pid"])
        if not has_type:
            roots.add(row["pid"])
    return roots, all_pids


def _visible_app_hwnds(pids: set[int]) -> list[int]:
    """해당 프로세스들이 소유한 '보이는' 브라우저 최상위 창 목록."""
    if not pids:
        return []
    user32 = _user32()
    found: list[int] = []
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def callback(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        owner_pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner_pid))
        if owner_pid.value not in pids:
            return True
        buffer = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(hwnd, buffer, 64)
        if buffer.value.startswith(_APP_WINDOW_CLASS_PREFIX):
            found.append(int(hwnd) if hwnd else 0)
        return True

    user32.EnumWindows(WNDENUMPROC(callback), 0)
    return [h for h in found if h]


# 앱 창 판정: 제목이 이 접두로 시작하면 MV Hub 창(메인·Assets·Manage 모두 해당).
# DevTools("DevTools - …")·오류 페이지·Ctrl+N 새 탭은 접두가 달라 제외된다.
_APP_TITLE_PREFIX = "Millionvolt Hub"


def _approved_prop_name() -> str:
    """승인 표식 Window Property 이름 — 설치별로 달라 다른 설치의 창과 혼동 없음.
    property 는 창과 함께 소멸하고 프로세스 경계 너머에서 읽히므로, watcher·close
    helper·업데이트 후 새 watcher 가 같은 승인 정보를 공유한다(코덱스 합의)."""
    return f"MVHubAppWindow_{_install_id()}"


def _window_title(hwnd: int) -> str:
    user32 = _user32()
    buffer = ctypes.create_unicode_buffer(512)
    user32.GetWindowTextW(hwnd, buffer, 512)
    return buffer.value


def _is_app_title(title: str) -> bool:
    return title.startswith(_APP_TITLE_PREFIX)


def _mark_approved(hwnd: int) -> None:
    _user32().SetPropW(hwnd, _approved_prop_name(), wintypes.HANDLE(1))


def _is_marked_approved(hwnd: int) -> bool:
    return bool(_user32().GetPropW(hwnd, _approved_prop_name()))


def _classify_app_hwnds(pids: set[int]) -> tuple[list[int], list[int]]:
    """보이는 프로필 창을 (MV Hub 창, 그 외)로 분류.

    MV Hub 창 = 승인 property 보유 또는 제목 접두 일치. 제목이 일치하는 창에는
    property 를 심어 두므로, 이후 제목이 바뀌어도(업데이트 중 오류 페이지 등)
    창이 사라질 때까지 MV Hub 창으로 인식된다(스티키 승인)."""
    app: list[int] = []
    other: list[int] = []
    for hwnd in _visible_app_hwnds(pids):
        if _is_marked_approved(hwnd):
            app.append(hwnd)
        elif _is_app_title(_window_title(hwnd)):
            _mark_approved(hwnd)
            app.append(hwnd)
        else:
            other.append(hwnd)
    return app, other


def _spawn_app_window(browser_exe: str, profile: Path, url: str) -> subprocess.Popen:
    """앱 창 실행 — Job 밖(BREAKAWAY)이라 업데이트 재시작 중에도 창이 살아남는다.
    루트가 이미 있으면 이 호출은 기존 루트에 '창 하나 열어라' 명령만 전달하고 끝난다.
    반환 Popen 은 CIM 조회 실패 시 창 탐색의 보조 pid 로 쓴다(살아있을 때만 유효)."""
    profile.mkdir(parents=True, exist_ok=True)
    # appwin=1 — 프론트가 '앱 창'임을 알고 Host 콘솔에 '앱 종료' 버튼을 노출한다.
    # (X 닫기는 확인 없이 조용히 닫힘 — 일반 브라우저 탭·test_dev 에는 표식이 없다)
    url = url + ("&" if "?" in url else "?") + "appwin=1"
    return subprocess.Popen(
        [
            browser_exe,
            f"--app={url}",
            f"--user-data-dir={profile}",
            "--no-first-run",
            "--no-default-browser-check",
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
    )


def _console_window() -> int:
    return int(ctypes.windll.kernel32.GetConsoleWindow() or 0)


def _launched_as_one_shot(cmdcmdline: str) -> bool:
    """최초 cmd 의 기동 명령줄(MVHUB_CMDCMDLINE)에 /c 가 있으면 일회용 실행(더블클릭 등).
    /c 없음 = 사용자가 띄워 둔 대화형 cmd — 그 창을 숨기면 안 된다. /k 는 /c 와 함께
    있어도 유지형이므로 거부(코덱스 WARN). 값이 없거나 파싱 실패면 False(숨기지 않음)."""
    if not cmdcmdline:
        return False
    try:
        argv = _parse_command_line(cmdcmdline)
    except Exception:
        return False
    flags = {arg.casefold() for arg in argv}
    return "/c" in flags and "/k" not in flags


def _cmds_all_one_shot(cmdlines: list) -> bool:
    """콘솔에 붙은 cmd.exe 전부가 일회용(/c)인지 — 하나라도 명령줄이 없거나 /c 미포함
    (대화형·/k)·파싱 실패면 False(숨기지 않는 방향). 순수 함수 — 유닛 테스트 대상.
    배경: 대화형 cmd 에서 `cmd /c run.bat` 로 실행하면 안쪽 cmd 의 CMDCMDLINE 엔 /c 가
    있지만 콘솔엔 바깥 대화형 cmd 가 같이 붙어 있다 — 그 창을 숨기면 사용자 셸이 사라진다."""
    return all(bool(line) and _launched_as_one_shot(line) for line in cmdlines)


def _console_cmd_cmdlines(pids: list) -> list | None:
    """주어진 PID 들(콘솔의 cmd.exe)의 CommandLine — PowerShell CIM 1회 조회.
    반환: PID 순서의 리스트(미독 PID 는 None 자리) / 조회 실패는 None(숨기지 않는 방향).
    콘솔 숨김 직전 1회만 불려 CIM 비용은 수용된다."""
    if not pids:
        return []
    cond = " or ".join(f"ProcessId={int(p)}" for p in pids)
    rows = _powershell_rows(
        f"Get-CimInstance Win32_Process -Filter \"{cond}\" -ErrorAction Stop | "
        "Select-Object ProcessId,CommandLine"
    )
    if rows is None:
        return None
    # 조회는 성공했지만 행 없는 PID 는 아래에서 None 자리 — 미독으로 취급(fail-open)
    by_pid: dict[int, str | None] = {}
    for row in rows:
        if not isinstance(row, dict):
            return None
        try:
            pid = int(row.get("ProcessId"))
        except (TypeError, ValueError):
            return None
        line = row.get("CommandLine")
        by_pid[pid] = line if isinstance(line, str) else None
    return [by_pid.get(int(p)) for p in pids]


def _console_is_ours() -> bool:
    """이 콘솔에 사용자 셸(PowerShell 등)이 붙어 있으면 숨기지 않는다 —
    더블클릭 실행(콘솔=우리 전용)일 때만 숨김(코덱스 검토 반영).
    cmd.exe 는 bat 해석기라 프로세스 목록만으로는 대화형/일회용을 못 가른다 →
    ① bat 이 넘겨준 최초 기동 명령줄(MVHUB_CMDCMDLINE)의 /c 유무 +
    ② 콘솔에 붙은 **모든** cmd.exe 의 실제 명령줄이 /c 인지(CIM)로 판별한다.
    ②가 없으면 대화형 cmd 에서 `cmd /c run.bat` 실행 시 사용자 콘솔을 숨겼다.
    (정상 기동의 hub/agent 자식 cmd 는 전부 `start /b cmd /c` 라 ② 를 통과한다)"""
    if not _launched_as_one_shot(os.environ.get("MVHUB_CMDCMDLINE", "")):
        return False
    kernel32 = ctypes.windll.kernel32
    count = 64
    pids = (wintypes.DWORD * count)()
    got = kernel32.GetConsoleProcessList(pids, count)
    if not got:
        return False
    if int(got) > count:
        return False  # 목록 절단 — 못 본 프로세스가 사용자 셸일 수 있다(fail-open)
    foreign = {"powershell.exe", "pwsh.exe", "wt.exe", "windowsterminal.exe", "conemu64.exe"}
    cmd_pids: list[int] = []
    for i in range(int(got)):
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pids[i])
        if not handle:
            return False  # 신원 미상 프로세스 = 사용자 셸일 수 있다 — 숨기지 않음(코덱스 WARN)
        try:
            size = wintypes.DWORD(1024)
            buffer = ctypes.create_unicode_buffer(size.value)
            if not kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                return False  # 이름 미독도 동일 — fail-open
            name = Path(buffer.value).name.casefold()
            if name in foreign:
                return False
            if name == "cmd.exe":
                cmd_pids.append(int(pids[i]))
        finally:
            kernel32.CloseHandle(handle)
    if cmd_pids:
        lines = _console_cmd_cmdlines(cmd_pids)
        if lines is None or not _cmds_all_one_shot(lines):
            return False
    return True


def _set_console_visible(visible: bool) -> None:
    hwnd = _console_window()
    if hwnd:
        _user32().ShowWindow(hwnd, SW_SHOW if visible else SW_HIDE)


def _any_profile_app_hwnds() -> tuple[list[int], list[int], bool]:
    """두 브라우저의 전용 프로필에서 (MV Hub 창, 그 외 프로필 창, 전체 조회 성공 여부).
    조회 실패한 브라우저의 창은 판단 불가 — 호출측이 ok=False 로 알고 보수적으로 행동한다."""
    app: list[int] = []
    other: list[int] = []
    all_ok = True
    for name, exe_basename in (("edge", "msedge.exe"), ("chrome", "chrome.exe")):
        got = _profile_pids(exe_basename, _app_profile_dir(name), verify_exe=False)
        if got is None:
            all_ok = False
            continue
        _roots, all_pids = got
        found_app, found_other = _classify_app_hwnds(all_pids)
        app.extend(found_app)
        other.extend(found_other)
    return app, other, all_ok


_ASSETS_TITLE_PREFIX = _APP_TITLE_PREFIX + " — Assets"


def _wants_assets(url: str) -> bool:
    return "embed=assets" in urlsplit(url).query.split("&")


def _main_url(url: str) -> str:
    """embed 표시를 뺀 본창 주소."""
    parts = urlsplit(url)
    return parts._replace(query="&".join(p for p in parts.query.split("&") if p and not p.startswith("embed="))).geturl()


def _is_main_title(title: str) -> bool:
    # 별도 창(어셋·관리·Agent·캔버스)은 "Millionvolt Hub — …" 이거나 "… — 캔버스" 다
    return not title.startswith(_APP_TITLE_PREFIX + " — ") and not title.endswith(" — 캔버스")


def _focus_app_window() -> bool:
    """이미 떠 있는 MV Hub 승인 창을 앞으로 — 중복 실행 시 두 번째 런처가 호출.
    비승인 창(DevTools 등)만 남은 정리 구간을 '실행 중'으로 오판하지 않게 승인 창만 본다.
    여는 주소(MVHUB_OPEN_URL)가 어셋 창이면 어셋 창을, 아니면 본창을 앞으로(작게 내려 뒀으면 펼침). 그 종류가 없으면 같은 프로필에
    새로 연다 — 트레이 MV Assets 로 어셋 창만 쓰다가 MV Hub 를 켜도 본창이 뜬다(12-16)."""
    app, _other, _ok = _any_profile_app_hwnds()
    if not app:
        return False
    user32 = _user32()
    url = os.environ.get("MVHUB_OPEN_URL", "")
    assets = _wants_assets(url)
    for hwnd in app:
        title = _window_title(hwnd)
        if title.startswith(_ASSETS_TITLE_PREFIX) if assets else _is_main_title(title):
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)
            return True
    browser = _find_app_browser() if url else None
    if browser:
        try:
            _spawn_app_window(browser[1], _app_profile_dir(browser[0]), url)
            return True
        except OSError:
            pass  # 못 열었으면 떠 있는 창이라도 앞으로
    user32.SetForegroundWindow(app[0])
    return True


def close_app_windows() -> int:
    """MV Hub 로 승인된 창 전부에 WM_CLOSE 전송 — 앱 안의 '종료' 확인 후 백엔드가 호출.
    창이 닫히면 감시자가 평소의 정상 종료 절차(Job 정리 → 허브·에이전트 정지)를 밟는다.
    비승인 프로필 창(DevTools 등)은 건드리지 않고, 승인 창이 하나도 없거나 일부 브라우저
    조회가 실패해 전체를 못 봤으면 성공을 주장하지 않는다(오폭·오판 방지, 코덱스 합의)."""
    WM_CLOSE = 0x0010
    user32 = _user32()
    app, other, all_ok = _any_profile_app_hwnds()
    if not app:
        print(f"[close-app] no approved MV Hub window ({len(other)} other profile window(s) untouched)")
        return 1
    sent = [hwnd for hwnd in app if user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)]
    print(f"[close-app] WM_CLOSE sent to {len(sent)}/{len(app)} window(s)")
    # PostMessageW 성공은 '큐에 넣음'일 뿐 닫힘 보장이 아니다(브라우저가 확인창 등으로
    # 무시 가능) → 실제 소멸을 최대 8초 확인(승인 property 까지 재확인해 HWND 재사용
    # 오판 방지). 안 닫히면 실패(exit 1)로 돌려 백엔드가 409 → UI 고정을 막는다.
    # (재열거 없이 HWND 만 확인 — CIM 재조회는 최악 수십 초라 백엔드 45초 예산을 위협)
    deadline = time.monotonic() + 8.0
    remaining = list(app)  # 전송 실패 창도 포함해 승인 창 전체의 소멸을 확인해야 성공이다
    while remaining and time.monotonic() < deadline:
        time.sleep(0.4)
        remaining = [h for h in remaining if _approved_alive(h)]
    if remaining:
        print(f"[close-app] {len(remaining)} window(s) did not close")
    if not all_ok:
        # 일부 브라우저 조회 실패 — 그쪽의 승인 창을 놓쳤을 수 있어 성공을 주장하지 않는다
        print("[close-app] some browser queries failed - not claiming full success")
    return 0 if sent and not remaining and all_ok else 1


def acquire_launcher_mutex(port: str) -> bool:
    """포트+설치별 단일 실행 mutex — 두 번째 실행이 허브 포트를 뺏는 사고 방지.
    True=획득(계속 진행), False=이미 실행 중.
    ★use_last_error=True 필수 — ctypes.windll 은 GetLastError 를 보존하지 않아
    ERROR_ALREADY_EXISTS 감지가 조용히 무력화된다(실측으로 잡은 버그)."""
    global _launcher_mutex_handle
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    name = f"Local\\MVHub_Launcher_{port}_{_install_id()}"
    handle = kernel32.CreateMutexW(None, True, name)
    if not handle:
        return True  # mutex 를 못 만들 정도면 차단보다 진행이 낫다(종전 동작)
    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        kernel32.CloseHandle(handle)
        return False
    _launcher_mutex_handle = handle  # 프로세스 종료 시 자동 해제
    return True


class _WatchState:
    """앱 창 감시 상태 머신(순수 로직) — Win32 호출 없이 단위 테스트 가능하게 분리.

    승인은 스티키: 한 번 MV Hub 로 승인된 HWND 는 제목이 바뀌어도(업데이트 중 오류
    페이지 등) 창이 사라질 때까지 앵커다. 비승인(provisional) 창은 앵커도, 정상 종료
    판정 대상도 아니다. CIM 조회 실패는 종료 카운터에 반영하지 않는다(코덱스 합의)."""

    CIM_FAIL_SHOW_CONSOLE_AFTER = 30.0  # 초 — 이만큼 조회가 계속 실패하면 콘솔을 되살린다

    def __init__(self, now: float):
        self.approved: set[int] = set()
        self.approved_ever = False
        self.empty_scans = 0
        self.fail_since: float | None = None
        self.start = now

    def observe(self, newly_app: set[int], query_ok: bool, now: float, is_alive) -> str:
        """한 틱 관찰 → 행동: anchored(승인 창 존재) / waiting(첫 승인 대기) /
        fallback(첫 창 시한 초과) / hold(조회 실패 — 판정 유보) / hold_show_console
        (조회 장기 실패 — 사용자 제어권 회복) / empty(빈 스캔) / closed(종료 확정)."""
        self.approved = {h for h in self.approved if is_alive(h)} | set(newly_app)
        if self.approved:
            self.approved_ever = True
            self.empty_scans = 0
            self.fail_since = None
            return "anchored"
        if not query_ok:
            # 조회 실패는 첫 승인 전이라도 모든 시한 판정을 유보한다 — spawn 직후
            # CIM 이 죽었다고 fallback 하면 이미 띄운 앱 창이 고아가 된다(코덱스 BLOCK).
            if self.fail_since is None:
                self.fail_since = now
            if now - self.fail_since > self.CIM_FAIL_SHOW_CONSOLE_AFTER:
                return "hold_show_console"
            return "hold"
        self.fail_since = None
        if not self.approved_ever:
            return "fallback" if now - self.start > _APP_FIRST_WINDOW_TIMEOUT else "waiting"
        self.empty_scans += 1
        return "closed" if self.empty_scans >= _APP_CLOSE_DEBOUNCE_SCANS else "empty"


def _approved_alive(hwnd: int) -> bool:
    """승인 창 생존 판정 — 승인 property 까지 재확인해 HWND 재사용 오판을 막는다.
    property 는 원래 창과 함께 소멸하고 재사용된 새 HWND 에 상속되지 않는다."""
    user32 = _user32()
    return (
        bool(user32.IsWindow(hwnd))
        and bool(user32.IsWindowVisible(hwnd))
        and _is_marked_approved(hwnd)
    )


class _UpdateWindowSwap:
    """입양한 업데이트 창에만 한 번 닫기를 보내고, 교체 예약을 짧게 유지한다."""

    def __init__(self, nonce: str, execution_nonce: str, adopted: bool):
        self.nonce = nonce if adopted and nonce == execution_nonce and re.fullmatch(r'[0-9a-f]{32}', nonce) else ''
        self.old_hwnds: tuple[int, ...] = ()
        self.deadline: float | None = None

    def commit(self, outcome: bool | None, approved: set[int], now: float) -> tuple[int, ...]:
        if not self.nonce or outcome is None:
            return ()
        self.nonce = ''  # 롤백 또는 committed 관측 뒤에는 다시 닫지 않는다
        if outcome is True and approved:
            self.old_hwnds = tuple(sorted(approved))
            self.deadline = now + _APP_UPDATE_WINDOW_TTL
            return self.old_hwnds
        return ()

    def reserved(self, now: float) -> bool:
        return self.deadline is not None and now < self.deadline


def _wait_app_browser_settle(exe: str, profile: Path) -> tuple[set[int], set[int]] | None:
    # shortcut: CIM 한 번의 소요 시간은 막지 못한다. 조회 계약이 바뀌면 별도 실행 시한을 검토한다.
    deadline = time.monotonic() + _APP_BROWSER_CLEANUP_TIMEOUT
    while True:
        got = _profile_pids(exe, profile)
        if got is None or not got[1] or _visible_app_hwnds(got[1]):
            return got
        if time.monotonic() >= deadline:
            return got
        time.sleep(0.4)


def watch_app_window(url: str) -> int:
    """앱 창을 띄우고(있으면 입양) 승인된 MV Hub 창이 전부 닫힐 때까지 대기.
    승인 창 확인 후 (전용 콘솔일 때만) 콘솔을 숨기고, 비정상 종료 전엔 반드시 되살린다."""
    browser = _find_app_browser()
    if not browser:
        return APP_EXIT_NO_BROWSER
    name, exe = browser
    profile = _app_profile_dir(name)

    got = _profile_pids(exe, profile)
    if got is None:
        # 조회 실패 — 창을 띄우기 '전'에 앱창 모드를 포기해야 고아 창이 안 생긴다.
        return APP_EXIT_NO_WINDOW
    _roots, all_pids = got
    known_pids: set[int] = set(all_pids)  # CIM 실패 시 보조 탐색용 '마지막으로 안 pid'
    app, _other = _classify_app_hwnds(all_pids)
    swap = _UpdateWindowSwap(os.environ.get('MVHUB_UPDATE_WINDOW_NONCE', ''),
                             os.environ.get('MVHUB_EXECUTION_NONCE', ''), bool(app))
    spawn_proc: subprocess.Popen | None = None
    if not app:
        # MV Hub 창 없음 — 루트·비승인 창(DevTools 등)이 남아 있어도 --app 으로 새 창을 연다.
        spawn_proc = _spawn_app_window(exe, profile, url)
    pinned = False
    if app:
        # 이미 이 브라우저에 승인된 MV Hub 창이 있다 — 여기서 쓰고 있는 게 확실하므로 바로 고정.
        _pin_browser(name)
        pinned = True

    state = _WatchState(time.monotonic())
    hid_console = False
    try:
        while True:
            time.sleep(0.7 if not state.approved_ever else 1.0)
            if swap.reserved(time.monotonic()) and not any(
                _user32().IsWindow(h) and _is_marked_approved(h) for h in swap.old_hwnds
            ):
                if hid_console:
                    _set_console_visible(True)
                    hid_console = False
                got = _wait_app_browser_settle(exe, profile)
                if got is None:
                    continue  # 조회 실패 중에는 열지 않고 예약 안에서 다음 틱에 다시 본다
                _roots, all_pids = got
                app, _other = _classify_app_hwnds(all_pids)
                if not app and not swap.reserved(time.monotonic()):
                    swap.deadline = None
                    continue  # 정리 기다림 중 만료 — 이후 closed 는 평소대로 종료한다
                swap.deadline = None  # 재입양·spawn 어느 쪽이든 이번 한 번으로 끝낸다
                spawn_proc = None
                known_pids = set(all_pids) if app else set()
                if not app:
                    spawn_proc = _spawn_app_window(exe, profile, _main_url(url))  # 업데이트 뒤엔 본창으로(어셋 창만 띄워 시작했어도)
                state = _WatchState(time.monotonic())
                if app:
                    state.observe(set(app), True, time.monotonic(), _approved_alive)
                continue
            aux = set(known_pids)
            if spawn_proc is not None and spawn_proc.poll() is None:
                aux.add(spawn_proc.pid)
            app, _other = _classify_app_hwnds(aux)  # EnumWindows — 싼 경로(CIM 없음)
            query_ok = True
            if not app and not any(_approved_alive(h) for h in state.approved):
                # 창이 안 보임 — pid 집합이 낡았을 수 있으니(창이 새 루트로 열림) CIM 재조회.
                got = _profile_pids(exe, profile)
                if got is None:
                    query_ok = False  # 조회 실패 ≠ 창 없음 — 종료 판정을 유보한다
                else:
                    _roots, pids_now = got
                    # 성공 결과는 빈 집합도 권위 있다 — PID 재사용 오분류 방지(코덱스 WARN)
                    known_pids = set(pids_now)
                    app, _other = _classify_app_hwnds(set(pids_now) | (
                        {spawn_proc.pid} if spawn_proc is not None and spawn_proc.poll() is None else set()
                    ))
            action = state.observe(set(app), query_ok, time.monotonic(), _approved_alive)
            if swap.nonce:
                closing = swap.commit(_update_boot_outcome(swap.nonce), state.approved, time.monotonic())
                for hwnd in closing:
                    _user32().PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE — 사용자의 X 와 같은 경로
            if action == "anchored":
                if not pinned:
                    # ★새로 띄운 창은 '실제로 승인된 창이 떴을 때' 고정한다 — spawn 성공만 보고
                    #  고정하면 창이 끝내 안 떠 APP_EXIT_NO_WINDOW 로 물러날 때도 바뀐다(코덱스 P1).
                    #  anchored 는 매 틱 오므로 한 번만 쓴다.
                    _pin_browser(name)
                    pinned = True
                if not hid_console and _console_is_ours():
                    # 조회 회복 + 승인 창 존재가 함께 확인된 때만 (재)숨김
                    _set_console_visible(False)
                    hid_console = True
            elif action == "hold_show_console":
                if hid_console:
                    _set_console_visible(True)  # 장기 조회 실패 — 사용자 제어권 회복
                    hid_console = False
            elif action == "closed":
                if not swap.reserved(time.monotonic()):
                    return 0  # 승인 창 전부 닫힘 확정 → bat 종료 → Job 정리
            elif action == "fallback":
                return APP_EXIT_NO_WINDOW
            # waiting / hold / empty → 다음 틱
    except BaseException:
        if hid_console:
            _set_console_visible(True)
        raise


def open_browser_detached(url: str) -> None:
    """Open an HTTP(S) URL outside the agent cleanup Job Object.

    The guarded launcher intentionally owns the local hub, Vite and generation
    agent so closing its CMD window stops those services.  A browser is user UI,
    not a local service: launching its protocol handler with BREAKAWAY keeps the
    browser window/tab alive when that cleanup job closes.
    """
    parsed = urlsplit(str(url or "").strip())
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError("browser URL must be an absolute HTTP(S) URL")
    if os.name != "nt":
        raise OSError("detached browser launch is Windows-only")

    rundll32 = str(Path(os.environ["SystemRoot"]) / "System32" / "rundll32.exe")
    subprocess.Popen(  # noqa: S603 - fixed Windows protocol handler + validated URL
        [rundll32, "url.dll,FileProtocolHandler", parsed.geturl()],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
    )


def run_guarded(script: Path) -> int:
    if os.name != "nt":
        raise OSError("MV Hub agent session guard is Windows-only")
    script = script.resolve()
    if not script.is_file():
        raise FileNotFoundError(script)

    kernel32 = _configure_api()
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    info = PROCESS_INFORMATION()
    old_guard = os.environ.get("MVHUB_SESSION_GUARDED")
    os.environ["MVHUB_SESSION_GUARDED"] = "1"
    try:
        limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        # 평소 하위 프로세스는 전부 Job에 남겨 창을 닫을 때 정리한다. 단, 명시적으로
        # CREATE_BREAKAWAY_FROM_JOB을 요청한 검증된 업데이트 부트스트랩만 빠져나가 기존
        # 런처를 종료한 뒤 새 버전을 설치·재실행할 수 있게 한다.
        limits.BasicLimitInformation.LimitFlags = (
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
        )
        if not kernel32.SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            ctypes.byref(limits),
            ctypes.sizeof(limits),
        ):
            raise ctypes.WinError(ctypes.get_last_error())

        info = _create_suspended_process(kernel32, script)
        if not kernel32.AssignProcessToJobObject(job, info.hProcess):
            error = ctypes.get_last_error()
            kernel32.TerminateProcess(info.hProcess, 1)
            raise OSError(error, "could not assign the agent process tree to its cleanup job")
        if kernel32.ResumeThread(info.hThread) == 0xFFFFFFFF:
            error = ctypes.get_last_error()
            kernel32.TerminateProcess(info.hProcess, 1)
            raise OSError(error, "could not start the guarded agent process")

        kernel32.WaitForSingleObject(info.hProcess, INFINITE)
        exit_code = wintypes.DWORD(1)
        if not kernel32.GetExitCodeProcess(info.hProcess, ctypes.byref(exit_code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return int(exit_code.value) if exit_code.value <= 255 else 1
    finally:
        if old_guard is None:
            os.environ.pop("MVHUB_SESSION_GUARDED", None)
        else:
            os.environ["MVHUB_SESSION_GUARDED"] = old_guard
        # This is the cleanup action: closing the last job handle terminates any
        # hub, Vite, CLI, or agent descendant still alive.
        if job:
            kernel32.CloseHandle(job)
        if info.hThread:
            kernel32.CloseHandle(info.hThread)
        if info.hProcess:
            kernel32.CloseHandle(info.hProcess)


# ── 바탕화면 바로가기 ────────────────────────────────────────────────────────
# 설치 폴더를 열지 않고 아이콘 하나로 앱을 켠다(Jay 2026-09-14). 만드는 곳은 **여기 한 곳**이다
# — 설치기도 같은 함수를 부른다(--ensure-shortcut). 설치기가 PowerShell 로 같은 일을 따로
# 구현하면 _install_id() 의 casefold/resolve 규칙이 미묘하게 어긋나 표식이 갈린다(코덱스 P2).
#
# ★아이콘(.ico)은 설치 폴더가 아니라 %LOCALAPPDATA%\MVHub 의 **사본**을 가리킨다.
#  업데이트는 설치 폴더의 파일을 rename 으로 통째 교체하는데, 그 rename 이 잠금(win32 5/32/33)에
#  막히면 15초 재시도 뒤 **업데이트 전체가 롤백**된다(update_release_worker.bat 의
#  Move-PathWithRetry → Invoke-ComponentSwap → Undo-ComponentSwaps). 2026-09-02 에 백신이 방금
#  복사된 파일을 잠가 실제로 일어난 일이다. 아이콘은 셸이 아무 때나 읽는 파일이므로 교체 대상에서
#  빼 둔다 — 교체할 파일을 늘리지 않는 것 자체가 이득이다.
#  ※탐색기 자신은 표시 중에도 .ico 핸들을 붙잡지 않는다(2026-09-14 실측: 폴더를 열어 아이콘을
#   그리는 중에도 rename 3회 모두 성공). 위험 주체는 탐색기가 아니라 백신·인덱서다.
#
# ★이미 있는 바로가기가 **다른 설치**를 가리키면 손대지 않는다. 이름이 "MV Hub" 하나뿐이라
#  한 PC 에 설치 폴더가 둘이면 서로 덮어쓰는데, 그러면 같은 아이콘을 눌렀는데 다른 DB·다른
#  브라우저 프로필이 열린다 — "작업물이 사라졌다" 신고가 되는 바로 그 상황이다(_install_id 축).
#
# ★창 모드는 최소화가 아니라 **보통**이다. 최소화하면 기동 중 오류([ERROR] + pause)가 화면에
#  안 보여 "눌렀는데 아무 일도 없다"가 된다. 성공하면 어차피 앱 창이 뜬 뒤 콘솔이 스스로 숨는다.

SHORTCUT_NAME = "MV Hub"
ICON_FILE = "mvhub.ico"

_SHORTCUT_PS = r"""
$ErrorActionPreference = "Stop"
# 바탕화면은 Known Folder 로 찾는다 - OneDrive 등으로 옮겨져 있어도 실제 위치가 나온다.
# ($env:USERPROFILE\Desktop 을 짐작하면 리디렉션된 PC 에서 엉뚱한 곳에 만든다)
$desktop = $env:MVHUB_SC_DESKTOP
if (-not $desktop) { $desktop = [Environment]::GetFolderPath("DesktopDirectory") }
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) {
    Write-Output "no-desktop"
    exit 0
}
$link = Join-Path $desktop ($env:MVHUB_SC_NAME + ".lnk")
$shell = New-Object -ComObject WScript.Shell
if (Test-Path -LiteralPath $link) {
    $existing = $shell.CreateShortcut($link)
    if ([string]::Equals([string]$existing.TargetPath, $env:MVHUB_SC_TARGET,
                         [StringComparison]::OrdinalIgnoreCase)) {
        Write-Output "already-ours"
    } else {
        Write-Output "foreign"
    }
    exit 0
}
# 최종 이름으로 바로 저장하지 않는다. 저장이 실제로 됐는지 확인한 뒤 **덮어쓰지 않는 이동**으로
# 확정해야, 같은 순간에 다른 설치가 만든 바로가기를 지우지 않는다(File.Move 는 대상이 있으면 예외).
# 임시 이름은 **설치마다 고정**이다. 무작위로 하면 Save 와 Move 사이에서 강제 종료됐을 때
# 바탕화면에 잔재가 영영 쌓인다. 고정이면 다음 실행이 자기 것만 골라 치울 수 있다.
$temp = Join-Path $desktop $env:MVHUB_SC_TMPNAME
Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
try {
    $sc = $shell.CreateShortcut($temp)
    $sc.TargetPath = $env:MVHUB_SC_TARGET
    $sc.WorkingDirectory = $env:MVHUB_SC_ROOT
    $sc.IconLocation = $env:MVHUB_SC_ICON + ",0"
    $sc.WindowStyle = 1
    $sc.Description = $env:MVHUB_SC_NAME
    $sc.Save()
    if (-not (Test-Path -LiteralPath $temp)) {
        Write-Output "failed"
        exit 0
    }
    [System.IO.File]::Move($temp, $link)
    Write-Output "created"
}
catch {
    Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    Write-Output "failed"
}
"""

_SHORTCUT_DONE = ("created", "already-ours")


def _shortcut_mark_path() -> Path:
    """이 설치가 바로가기를 이미 만들었다는 표식 — 사용자가 지운 것을 매번 되살리지 않는다."""
    return _mvhub_local_dir() / f"shortcut-{_install_id()}.txt"


def _sync_shortcut_icon(root: Path) -> Path | None:
    """설치 폴더의 아이콘을 LOCALAPPDATA 로 복사하고 **사본 경로**를 돌려준다(없으면 None)."""
    source = root / ICON_FILE
    if not source.is_file():
        return None  # 아이콘을 안 담은 옛 패키지
    # 설치마다 따로 둔다. 한 파일을 공유하면 B 를 한 번 켜는 것만으로 **A 바로가기의 그림**이
    # B 것으로 바뀐다(소유권 판정은 실행 대상만 보므로 그때도 A 를 그대로 둔다).
    target = _mvhub_local_dir() / f"icon-{_install_id()}.ico"
    try:
        data = source.read_bytes()
        if not target.is_file() or target.read_bytes() != data:
            target.parent.mkdir(parents=True, exist_ok=True)
            # 곧바로 덮어쓰면 write_bytes 가 먼저 파일을 비우므로, 쓰다 실패하면 **빈 사본**이
            # 남는다. 그러면 아래 폴백이 그 깨진 것을 '쓸 만한 옛 사본'으로 돌려준다.
            staging = target.parent / (target.name + ".next")
            try:
                staging.write_bytes(data)
                os.replace(staging, target)
            finally:
                staging.unlink(missing_ok=True)
    except OSError:
        # 복사에 실패해도 쓸 만한 옛 사본이 있으면 그것으로 간다.
        return target if target.is_file() else None
    return target


def ensure_desktop_shortcut(desktop: Path | None = None) -> str:
    """바탕화면에 'MV Hub' 바로가기를 한 번 만든다. 무슨 일이 있었는지 사유를 돌려준다.

    desktop 은 **시험에서만** 넘긴다(실사용은 None → Known Folder). 환경변수가 아니라
    인자인 이유: 바깥 환경에 같은 이름이 떠 있다고 바로가기 자리가 바뀌면 안 된다.

    사유: created / already-ours / already-marked / foreign / dev-tree / no-icon /
    no-launcher / no-desktop / not-windows / failed.

    ★실패는 전부 삼킨다. 바로가기는 편의 기능이라 이것 때문에 앱이 안 뜨면 안 된다.
     PowerShell 호출에 시한(20초)을 거는 것도 같은 이유다 — 예외는 잡아도 '멈춰 있는'
     COM 호출은 못 잡는데, 그러면 앱 기동이 같이 멈춘다(코덱스 P1)."""
    if os.name != "nt":
        return "not-windows"
    mark: Path | None = None
    try:
        root = _install_root()
        if (root / ".git").exists():
            # 개발 저장소·워크트리 — 여기서 만들면 개발본이 대표 아이콘을 차지한다.
            # (.git 은 워크트리에서 파일, 클론에서 폴더라 exists 로 본다)
            return "dev-tree"
        mark = _shortcut_mark_path()
        # 아이콘 사본은 **표식과 상관없이 매번** 맞춘다. 나중 릴리스가 아이콘을 바꾸면
        # 기존 사용자의 바로가기도 따라가야 하는데, 그 바로가기가 가리키는 것은 사본이다.
        icon = _sync_shortcut_icon(root)
        if mark.exists():
            return "already-marked"
        launcher = root / "MV_agent.bat"
        if not launcher.is_file():
            return "no-launcher"
        if icon is None:
            return "no-icon"
        env = os.environ.copy()
        # 경로는 PowerShell 코드에 끼워 넣지 않고 **환경변수로** 넘긴다. 파일명에는 따옴표·$·
        # 백틱·괄호가 들어갈 수 있어 문자열로 조립하면 파싱이 깨지거나 주입이 된다(코덱스 P1).
        env.update(
            {
                "MVHUB_SC_NAME": SHORTCUT_NAME,
                "MVHUB_SC_TARGET": str(launcher),
                "MVHUB_SC_ROOT": str(root),
                "MVHUB_SC_ICON": str(icon),
                "MVHUB_SC_DESKTOP": str(desktop) if desktop else "",
                "MVHUB_SC_TMPNAME": f"MVHub-{_install_id()}.tmp.lnk",
            }
        )
        powershell = str(
            Path(os.environ["SystemRoot"])
            / "System32"
            / "WindowsPowerShell"
            / "v1.0"
            / "powershell.exe"
        )
        proc = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", _SHORTCUT_PS],
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=CREATE_NO_WINDOW,
            timeout=20,
            check=False,
        )
        lines = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
        outcome = lines[-1] if lines else "failed"
    except (OSError, subprocess.SubprocessError, KeyError, ValueError):
        return "failed"
    if outcome in _SHORTCUT_DONE and mark is not None:
        try:
            mark.parent.mkdir(parents=True, exist_ok=True)
            mark.write_text(outcome, encoding="utf-8")
        except OSError:
            pass  # 표식을 못 남겨도 바로가기는 이미 있다 — 다음 실행이 다시 확인할 뿐이다
    return outcome


# ── Claude Code 공식 설치 보장 ──────────────────────────────────────────────
# MV Hub 를 켤 때(승인된 부팅 뒤) 공식 Claude Code 가 없거나 안 돌면 공식 설치를 한다(Jay 11-10·11-12,
# docs/status/MVAgent_ClaudeCode업데이트_2026-11-10.md 2-v3 7판). 허브는 이 파일을 import 하지 않고 표식만
# 읽는다 — 표식 경로·상태 이름은 backend/app/services/agent_chat_process.py 와 같게 둔다(시험이 맞춘다).
# 설치 프로세스는 이 실행기가 쥔 설치 전용 Job 안에서만 돈다: 실행기가 끝나면 설치도 끝나고 표식은 started 로
# 남아 다음 켜짐에 바로 다시 한다. 실제 공식 설치기가 중간에 끊겼을 때 남는 상태는 미확인이다.

CLAUDE_INSTALL_SCRIPT = "$ProgressPreference='SilentlyContinue'; irm https://claude.ai/install.ps1 | iex"
CLAUDE_INSTALL_TIMEOUT = 15 * 60
CLAUDE_INSTALL_RETRY_AFTER_FAIL = 24 * 3600
CLAUDE_VERSION_TIMEOUT = 20.0
CLAUDE_VERSION_CAP = 4096
CLAUDE_SKIP_REASONS = ("service_account", "not_interactive", "elevated", "token_unknown")


class JOBOBJECT_BASIC_ACCOUNTING_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", ctypes.c_int64),
        ("TotalKernelTime", ctypes.c_int64),
        ("ThisPeriodTotalUserTime", ctypes.c_int64),
        ("ThisPeriodTotalKernelTime", ctypes.c_int64),
        ("TotalPageFaultCount", wintypes.DWORD),
        ("TotalProcesses", wintypes.DWORD),
        ("ActiveProcesses", wintypes.DWORD),
        ("TotalTerminatedProcesses", wintypes.DWORD),
    ]


def _official_claude() -> Path:
    return Path(os.environ.get("USERPROFILE") or Path.home()) / ".local" / "bin" / "claude.exe"


def _claude_marker_path() -> Path:
    return _mvhub_local_dir() / "claude-install.json"


def _claude_version(prefix: list[str], timeout: float = CLAUDE_VERSION_TIMEOUT,
                    cap: int = CLAUDE_VERSION_CAP, codex: bool = False) -> str | None:
    """정확한 경로로 `--version` — 종료 0 이고 첫 낱말이 숫자.숫자.숫자일 때만 판. 출력은 읽는 동안 cap 까지만 받는다."""
    try:
        proc = subprocess.Popen([*prefix, "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0)
    except OSError:
        return None
    out: list[bytes] = []
    reader = threading.Thread(target=lambda: out.append(proc.stdout.read(cap + 1)), daemon=True)
    began = time.monotonic()
    reader.start()
    reader.join(timeout)
    try:
        if reader.is_alive() or len(out[0]) > cap:
            return None
        code = proc.wait(max(0.0, timeout - (time.monotonic() - began)))
    except subprocess.TimeoutExpired:
        return None
    finally:
        if proc.poll() is None:
            proc.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(5)
        if not reader.is_alive():  # 읽는 스레드가 쥔 채로 닫으면 닫기가 멈춘다
            proc.stdout.close()
    words = out[0].decode("utf-8", "replace").split()
    if codex:
        return words[1] if code == 0 and len(words) == 2 and words[0] == "codex-cli" else None
    return words[0] if code == 0 and words and re.fullmatch(r"\d+\.\d+\.\d+", words[0]) else None


def _claude_token_problem() -> str | None:
    """설치는 대화형 일반 사용자 토큰에서만 — 서비스 계정·대화형 아님·상승 토큰(UAC 를 끈 관리자 포함)이면 그 까닭.
    조회가 하나라도 실패하면 token_unknown(원격 설치 스크립트를 모르는 권한으로 돌리지 않는다)."""
    if os.name != "nt":
        return "token_unknown"
    try:
        advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
        advapi32.GetTokenInformation.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
        advapi32.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
        advapi32.ConvertStringSidToSidW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p)]
        advapi32.CheckTokenMembership.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.POINTER(wintypes.BOOL)]
        token = wintypes.HANDLE()
        if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), 0x0008, ctypes.byref(token)):  # TOKEN_QUERY
            return "token_unknown"
        try:
            size = wintypes.DWORD()
            advapi32.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))  # TokenUser — 크기만 묻는다
            buffer = ctypes.create_string_buffer(max(size.value, 1))
            text = wintypes.LPWSTR()
            if not size.value or not advapi32.GetTokenInformation(token, 1, buffer, size, ctypes.byref(size)) \
                    or not advapi32.ConvertSidToStringSidW(ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0],
                                                           ctypes.byref(text)):
                return "token_unknown"
            user = text.value
            kernel32.LocalFree(text)
            elevated = wintypes.DWORD()  # TokenElevation(20).TokenIsElevated
            if not advapi32.GetTokenInformation(token, 20, ctypes.byref(elevated), ctypes.sizeof(elevated),
                                                ctypes.byref(size)):
                return "token_unknown"
        finally:
            kernel32.CloseHandle(token)
        interactive, member = ctypes.c_void_p(), wintypes.BOOL()
        if not advapi32.ConvertStringSidToSidW("S-1-5-4", ctypes.byref(interactive)):
            return "token_unknown"
        try:
            if not advapi32.CheckTokenMembership(None, interactive, ctypes.byref(member)):
                return "token_unknown"
        finally:
            kernel32.LocalFree(interactive)
    except (OSError, AttributeError, ValueError):
        return "token_unknown"
    return _classify_token(user, bool(member.value), bool(elevated.value))


def _classify_token(user_sid: str | None, interactive: bool, elevated: bool) -> str | None:
    if not user_sid:
        return "token_unknown"
    if user_sid in {"S-1-5-18", "S-1-5-19", "S-1-5-20"}:  # SYSTEM·LocalService·NetworkService
        return "service_account"
    if not interactive:
        return "not_interactive"
    return "elevated" if elevated else None


@contextlib.contextmanager
def _claude_install_lock():
    """사용자 프로필의 파일 잠금 — 같은 프로필을 쓰는 다른 Windows 세션·여러 실행기도 막힌다. 못 잡으면 False."""
    path = _mvhub_local_dir() / "claude-install.lock"
    try:
        import msvcrt
        path.parent.mkdir(parents=True, exist_ok=True)
        stream = open(path, "a+b")
    except (ImportError, OSError):
        yield False
        return
    try:
        stream.seek(0)
        try:
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            yield False
            return
        try:
            yield True
        finally:
            stream.seek(0)
            with contextlib.suppress(OSError):
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
    finally:
        stream.close()


def _read_claude_marker() -> dict:
    try:
        value = json.loads(_claude_marker_path().read_bytes().decode("utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _write_claude_marker(value: dict) -> bool:
    path = _claude_marker_path()
    temp = path.with_name(path.name + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp.write_text(json.dumps(value), encoding="utf-8")
        os.replace(temp, path)
        return True
    except OSError:
        return False


def _set_claude_status(status: str, **fields) -> bool:
    """상태·시각·종료 코드·판·까닭만 — 설치 출력 원문은 남기지 않는다. 건너뜀(last_skip)은 따로 둔다."""
    keep = {key: value for key, value in _read_claude_marker().items() if key == "last_skip"}
    return _write_claude_marker({**keep, "status": status, "at": int(time.time()), **fields})


def _claude_install_eligible(manual: bool = False) -> bool:
    """릴리스 설치(.git 없음·open_link.py·설치 표식)·공유 서버 아님·끄는 스위치 없음. 토큰은 잠금 안에서 본다."""
    root = _install_root()
    return (os.name == "nt"
            and os.environ.get("CONTENT_HUB_AUTH", "0").strip().lower() not in {"1", "true", "yes", "on"}
            and (manual or os.environ.get("MVHUB_CLAUDE_INSTALL", "").strip() != "0")
            and not (root / ".git").exists() and (root / "open_link.py").is_file()
            and (root / ".install-activation.json").is_file())


def _claude_install_decision() -> str:
    """install | ready | recent_failure | 건너뛴 까닭(CLAUDE_SKIP_REASONS). 중단된 started 는 바로 다시 한다."""
    if _claude_version([str(_official_claude())]):
        return "ready"
    marker = _read_claude_marker()
    at = marker.get("at")
    if marker.get("status") == "failed" and isinstance(at, (int, float)) \
            and 0 <= time.time() - at < CLAUDE_INSTALL_RETRY_AFTER_FAIL:
        return "recent_failure"
    return _claude_token_problem() or "install"


def _claude_install_command() -> tuple[str, str]:
    powershell = str(Path(os.environ["SystemRoot"]) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")
    return powershell, subprocess.list2cmdline(
        [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", CLAUDE_INSTALL_SCRIPT])


def _install_contract():
    source = _install_root() / "backend" / "app" / "services" / "agent_chat_install.py"
    spec = importlib.util.spec_from_file_location("mvhub_install_contract", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _codex_install_command() -> tuple[str, str]:
    powershell = _claude_install_command()[0]
    return powershell, subprocess.list2cmdline([powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-Command", "$ProgressPreference='SilentlyContinue'; irm https://chatgpt.com/codex/install.ps1 | iex"])


CLAUDE_JOB_CHECK_SECONDS = 10.0  # 끝남을 한 번 기다리는 길이 — 확인할 때까지 되풀이한다


def _job_empty(kernel32, job, wait: float = CLAUDE_JOB_CHECK_SECONDS) -> bool:
    accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
    deadline = time.monotonic() + wait
    while kernel32.QueryInformationJobObject(job, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None):
        if accounting.ActiveProcesses == 0:
            return True
        if time.monotonic() > deadline:
            return False
        time.sleep(0.1)
    return False  # 조회 실패 = 확인 못 함


def _hold_until_empty(kernel32, job) -> None:
    """Job 안 프로세스가 0개임을 확인할 때까지 끄고 기다린다 — 확인 못 한 채 돌아가면 부르는 쪽이 파일 잠금을 놓아 다른 실행기가
    겹쳐 설치할 수 있다(설치 독립 리뷰 P1). 실행기가 끝나면 Job 핸들이 닫혀 커널이 모두 끈다."""
    while True:
        kernel32.TerminateJobObject(job, 1)
        if _job_empty(kernel32, job):
            return
        time.sleep(1.0)


def _end_process(kernel32, handle) -> None:
    """Job 에 넣지 못한(멈춘 채인) 설치 프로세스 — 끝났음을 확인할 때까지 끈다. 재개하지 않았으니 자식은 없다."""
    while True:
        kernel32.TerminateProcess(handle, 1)
        if kernel32.WaitForSingleObject(handle, int(CLAUDE_JOB_CHECK_SECONDS * 1000)) == 0:
            return
        time.sleep(1.0)


@contextlib.contextmanager
def _installer_startup(kernel32):
    """입출력은 NUL, 상속 목록도 그 핸들 하나만. 콘솔 입력을 다시 만드는 Windows 동작을 피한다."""
    import msvcrt
    with open(os.devnull, "r+b") as stream:
        handle = msvcrt.get_osfhandle(stream.fileno())
        os.set_handle_inheritable(handle, True)
        size = ctypes.c_size_t()
        kernel32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
        attributes = ctypes.create_string_buffer(size.value)
        initialized = False
        try:
            if not kernel32.InitializeProcThreadAttributeList(attributes, 1, 0, ctypes.byref(size)):
                raise OSError("installer handles")
            initialized = True
            handles = (wintypes.HANDLE * 1)(handle)
            if not kernel32.UpdateProcThreadAttribute(attributes, 0, 0x20002, handles, ctypes.sizeof(handles), None, None):
                raise OSError("installer handles")
            startup = STARTUPINFOEXW()
            startup.StartupInfo.cb = ctypes.sizeof(startup)
            startup.StartupInfo.dwFlags = 0x100
            startup.StartupInfo.hStdInput = startup.StartupInfo.hStdOutput = startup.StartupInfo.hStdError = handle
            startup.lpAttributeList = ctypes.cast(attributes, ctypes.c_void_p)
            yield ctypes.cast(ctypes.byref(startup), ctypes.POINTER(STARTUPINFOW))
        finally:
            if initialized:
                kernel32.DeleteProcThreadAttributeList(attributes)
            os.set_handle_inheritable(handle, False)


def _drive_claude_installer(kernel32, job, info, application: str, line: str, workdir: Path,
                            timeout: float, env: dict | None = None) -> tuple[int | None, str | None]:
    limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    # 닫히면 모두 끔만 — run_guarded 의 탈출 허용(BREAKAWAY_OK)은 넣지 않는다(Codex v3 2차 P2).
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel32.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                                            ctypes.byref(limits), ctypes.sizeof(limits)):
        return None, "job"
    # Codex 환경만 별도 유니코드 블록으로 넘긴다.
    block = ctypes.create_unicode_buffer("\0".join(f"{key}={value}" for key, value in
             sorted(env.items(), key=lambda pair: pair[0].upper())) + "\0\0") if env is not None else None
    try:
        with _installer_startup(kernel32) as startup:
            if not kernel32.CreateProcessW(application, ctypes.create_unicode_buffer(line), None, None, True,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | 0x80000 | (0x400 if block is not None else 0), block, str(workdir),
                    startup, ctypes.byref(info)):
                return None, "start"
    except OSError:
        return None, "start"
    if not kernel32.AssignProcessToJobObject(job, info.hProcess):
        _end_process(kernel32, info.hProcess)
        return None, "job"
    if kernel32.ResumeThread(info.hThread) == 0xFFFFFFFF:
        _end_process(kernel32, info.hProcess)  # Job 안이라 아래 _hold_until_empty 도 한 번 더 본다
        return None, "start"
    if kernel32.WaitForSingleObject(info.hProcess, int(timeout * 1000)) != 0:
        return None, "timeout"
    code = wintypes.DWORD(1)
    if not kernel32.GetExitCodeProcess(info.hProcess, ctypes.byref(code)):
        return None, "start"
    return int(code.value), None


def _run_claude_installer(command: tuple[str, str] | None = None, timeout: float = CLAUDE_INSTALL_TIMEOUT,
                          kernel32=None, env: dict | None = None) -> tuple[int | None, str | None]:
    """설치 전용 Job 안에서 멈춘 채 생성 → 배정 → 재개. (종료 코드, 문제) — 문제는 job·start·timeout.
    창 없음·NUL 입출력 핸들만 상속·작업 폴더는 %LOCALAPPDATA%\\MVHub(설치 폴더를 붙잡지 않게)."""
    kernel32 = kernel32 or _configure_api()
    application, line = command or _claude_install_command()
    workdir = _mvhub_local_dir()
    workdir.mkdir(parents=True, exist_ok=True)
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return None, "job"
    info = PROCESS_INFORMATION()
    try:
        result = _drive_claude_installer(kernel32, job, info, application, line, workdir, timeout, env)
        # 남은 손자까지 끄고 0개를 확인한 뒤에야 돌려준다 — 부르는 쪽은 결과 판정까지 파일 잠금을 쥔다.
        _hold_until_empty(kernel32, job)
        return result
    finally:
        kernel32.CloseHandle(job)  # 예외로 빠져도 닫히면 모두 끔
        for handle in (info.hThread, info.hProcess):
            if handle:
                kernel32.CloseHandle(handle)


def ensure_claude_official(run=None) -> str:
    """결과 낱말: off·busy·ready·recent_failure·건너뛴 까닭·marker_failed·ok·failed. 앱 기동과 무관하게 배경에서 돈다."""
    if not _claude_install_eligible():
        return "off"
    with _claude_install_lock() as held:
        if not held:
            return "busy"  # 잠금을 못 잡은 실행기는 표식을 아예 쓰지 않는다
        if not _claude_install_eligible():  # 잠금 안에서 자격도 다시(설치 독립 리뷰 P2)
            return "off"
        decision = _claude_install_decision()
        if decision in CLAUDE_SKIP_REASONS:
            marker = _read_claude_marker()
            _write_claude_marker({**marker, "last_skip": {"reason": decision, "at": int(time.time())}})
            return decision
        if decision != "install":
            return decision
        if not _set_claude_status("started"):
            return "marker_failed"
        exit_code, problem = (run or _run_claude_installer)()
        version = _claude_version([str(_official_claude())]) if problem is None and exit_code == 0 else None
        if version:
            _set_claude_status("ok", exit_code=0, version=version)
            return "ok"
        _set_claude_status("failed", exit_code=exit_code,
                           reason=problem or ("exit" if exit_code != 0 else "version_check"))
        return "failed"


def _claude_install_quietly() -> None:
    try:
        ensure_claude_official()
    except Exception as exc:  # 배경 확인이 실행기를 흔들지 않게 — 잠금·Job 은 with·finally 가 놓는다
        print(f"[info] Claude Code install check stopped: {type(exc).__name__}")


def _claude_install_after_commit(nonce: str, sleep=time.sleep) -> None:
    while (outcome := _update_boot_outcome(nonce)) is None:
        sleep(5)
    if outcome:
        _claude_install_quietly()


def _start_claude_install() -> None:
    """승인된 부팅 뒤에만 — 업데이트 부팅은 그 설치가 committed 된 뒤, 롤백·대체면 하지 않는다. 앱 기동은 기다리지 않는다."""
    if os.environ.get("MVHUB_ACTIVATION_CONTROL", ""):
        nonce = os.environ.get("MVHUB_EXECUTION_NONCE", "")
        if nonce:
            threading.Thread(target=_claude_install_after_commit, args=(nonce,),
                             name="claude-install-after-commit", daemon=True).start()
    elif _boot_would_be_accepted():
        threading.Thread(target=_claude_install_quietly, name="claude-install", daemon=True).start()


def _request_valid(contract, request: dict, engine: str, generation: str) -> bool:
    return (set(request) == {"id", "engine", "install_id", "generation", "at"}
            and re.fullmatch(r"[a-f0-9]{32}", str(request.get("id", ""))) is not None
            and request.get("engine") == engine and request.get("generation") == generation
            and request.get("install_id") == _install_id()
            and isinstance(request.get("at"), int) and not isinstance(request["at"], bool)
            and 0 <= time.time() - request["at"] < CLAUDE_INSTALL_TIMEOUT + 120)


def _run_requested_install(contract, request: dict) -> None:
    engine = request["engine"]
    problem = None
    folder = contract.directory()
    result = {**request, "state": "failed", "reason": "install_failed"}
    try:
        # 자동 Claude 설치와 같은 사용자별 잠금. 0개 회수까지 설치 함수가 이 잠금을 유지한다.
        with contract.file_lock(_mvhub_local_dir() / f"{engine}-install.lock"):
            if not _claude_install_eligible(manual=True):
                result.update(state="skipped", reason="release_only")
            elif problem := _claude_token_problem():
                result.update(state="skipped", reason=problem)
            else:
                if engine == "claude":
                    version = _claude_version([str(_official_claude())])
                    if not version:
                        if not _set_claude_status("started"):
                            problem = "marker_failed"
                        else:
                            code, problem = _run_claude_installer()
                            if code != 0 and problem is None:
                                problem = "install_failed"
                            version = _claude_version([str(_official_claude())]) if code == 0 and not problem else None
                            _set_claude_status("ok" if version else "failed", reason=problem or (None if version else "install_failed"))
                else:
                    env = contract.installer_env()
                    exe = contract.official_codex()
                    version = _claude_version([str(exe)], codex=True)
                    update = contract.codex_home() / "packages" / "standalone" / "auto-update-version"
                    if version != env["CODEX_RELEASE"] or update.exists():
                        code, problem = _run_claude_installer(_codex_install_command(), env=env)
                        if code != 0 and problem is None:
                            problem = "install_failed"
                        version = _claude_version([str(exe)], codex=True) if code == 0 and not problem else None
                    if version != env["CODEX_RELEASE"] or update.exists():
                        version = None
                result.update(state="ok" if version else "failed", reason=None if version else problem or "version_check")
    except (OSError, ValueError):
        result.update(state="failed", reason="start")
    result["at"] = int(time.time())
    with contract.file_lock(folder / f"{engine}.request.lock"):
        current = contract.read(folder / f"{engine}.request.json")
        if current == request:
            contract.write(folder / f"{engine}.json", result)


def _start_install_requests(port: str):
    try:
        contract = _install_contract()
    except (OSError, ImportError):
        os.environ.pop("CONTENT_HUB_AGENT_INSTALL_GENERATION", None)
        return lambda: None  # backend 가 아직 없는 설치/복구 단계에서도 기존 실행기는 동작한다.
    generation = secrets.token_hex(16)
    os.environ.update(CONTENT_HUB_AGENT_INSTALL_ID=_install_id(), CONTENT_HUB_AGENT_INSTALL_PORT=str(port),
                      CONTENT_HUB_AGENT_INSTALL_GENERATION=generation)
    folder = contract.directory()
    stop = threading.Event()
    live = {"generation": generation, "pid": os.getpid(), "start": contract.process_start(os.getpid()),
            "release": _claude_install_eligible(manual=True), "ready": False}
    try:
        contract.write(folder / "launcher.json", live)
    except OSError:
        os.environ.pop("CONTENT_HUB_AGENT_INSTALL_GENERATION", None)
        return lambda: None  # 설치 통로 실패가 기존 앱 기동을 막지 않게 한다.

    def watch():
        workers = {}
        while not stop.is_set():
            try:
                nonce = os.environ.get("MVHUB_EXECUTION_NONCE", "")
                ready = (_update_boot_outcome(nonce) is True if os.environ.get("MVHUB_ACTIVATION_CONTROL")
                         else _boot_would_be_accepted())
                if ready != live["ready"]:
                    live["ready"] = ready
                    contract.write(folder / "launcher.json", live)
                if ready and live["release"]:
                    for engine in contract.ENGINES:
                        if engine in workers and workers[engine].is_alive():
                            continue
                        with contract.file_lock(folder / f"{engine}.request.lock"):
                            req = contract.read(folder / f"{engine}.request.json")
                            result = contract.read(folder / f"{engine}.json")
                            if not _request_valid(contract, req, engine, generation) or result.get("state") != "running" \
                                    or result.get("id") != req["id"]:
                                continue
                            worker = threading.Thread(target=_run_requested_install, args=(contract, req),
                                                      name=f"{engine}-requested-install", daemon=True)
                            workers[engine] = worker
                            worker.start()
            except (OSError, ValueError):
                pass  # 다음 조회에서 재확인한다. 출력·설치 명령은 기록하지 않는다.
            stop.wait(2)

    threading.Thread(target=watch, name="agent-install-requests", daemon=True).start()

    def close():
        stop.set()
        if contract.read(folder / "launcher.json").get("generation") == generation:
            (folder / "launcher.json").unlink(missing_ok=True)
    return close


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MV Hub agent process-tree guard")
    parser.add_argument("script", nargs="?", type=Path)
    parser.add_argument("--open-url", default="")
    parser.add_argument("--app-probe", action="store_true")
    parser.add_argument("--app-window", default="")
    parser.add_argument("--close-app-window", action="store_true")
    parser.add_argument("--ensure-shortcut", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.close_app_window:
            return close_app_windows()
        if args.ensure_shortcut:
            # 설치기가 설치를 끝낸 뒤 부르는 단독 모드 — 앱은 띄우지 않는다.
            outcome = ensure_desktop_shortcut()
            print(outcome)
            # 0 = **이 설치를** 여는 바로가기가 실제로 있다. 그 밖은 2 — 설치기가
            # 'MV_agent.bat 으로 시작하라'고 정직하게 안내해야 한다. 특히 foreign 은
            # 아이콘이 있긴 하지만 그것을 누르면 **다른 설치**가 열린다.
            return 0 if outcome in _SHORTCUT_DONE else 2
        if args.app_probe:
            # 앱 창 모드 가능? — Edge/Chrome 존재 판정만(빠름). 0=가능 / 3=불가.
            return 0 if _find_app_browser() else APP_EXIT_NO_BROWSER
        if args.app_window:
            parsed = urlsplit(args.app_window.strip())
            if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                raise ValueError("app window URL must be an absolute HTTP(S) URL")
            return watch_app_window(parsed.geturl())
        if args.open_url:
            if args.script is not None:
                parser.error("script and --open-url cannot be used together")
            open_browser_detached(args.open_url)
            return 0
        if args.script is None:
            parser.error("script is required unless --open-url is used")
        script = args.script.resolve()
        # 단일 실행 — 같은 포트·설치의 런처가 이미 살아 있으면 허브 포트를 뺏지 않고
        # 기존 앱 창만 앞으로 올린 뒤 조용히 끝낸다(코덱스 검토: split-ownership 방지).
        port = os.environ.get("CONTENT_HUB_PORT", "8010")
        if not acquire_launcher_mutex(port):
            if _focus_app_window():
                # 창이 실제로 있음 = 진짜 중복 실행 — 그 창만 앞으로 올리고 끝.
                print("[info] MV Hub is already running - switched to the existing window.")
                return 0
            # 창은 없는데 mutex 만 잡혀 있음 = 직전 세션이 종료 정리 중(창 닫힘 debounce +
            # Job 정리, 수 초). 바로 에러 내지 말고 정리가 끝나길 기다렸다 이어서 실행한다.
            print("[info] Waiting for the previous MV Hub session to finish closing...")
            deadline = time.time() + 20.0
            while time.time() < deadline:
                time.sleep(1.0)
                if acquire_launcher_mutex(port):
                    break
            else:
                print(
                    "[ERROR] Another MV Hub session is still running but no window was "
                    "found. Close it (Task Manager: python/cmd under MV Hub) and retry."
                )
                return 1
        _start_open_link_registration(port)
        close_install_requests = _start_install_requests(port)
        _start_claude_install()
        _close_stale_launcher_shells(script)
        ensure_desktop_shortcut()
        try:
            return run_guarded(script)
        finally:
            close_install_requests()
    except (OSError, ValueError) as exc:
        print(f"[ERROR] Agent session guard failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
