"""이 PC의 MV Board 설치·실행. 파일 작업은 라우터의 작업 스레드에서 한다."""
from __future__ import annotations

from functools import lru_cache
import base64
import importlib.util
import json
import logging
import os
from pathlib import Path
import subprocess
import threading
import time

from . import app_windows, release_update, mvboard_connection
from .asset_registry_scan import _process_alive

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parents[3]
_verified_installation = None
_verification_lock = threading.Lock()


@lru_cache(maxsize=1)
def core():
    spec = importlib.util.spec_from_file_location("mvhub_mvboard_update", ROOT / "tools/mvboard_update.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def home():
    override = os.environ.get("MVHUB_MVBOARD_HOME")
    local = os.environ.get("LOCALAPPDATA")
    if not override and not local:
        raise ValueError("사용자 설치 폴더를 찾지 못했습니다")
    path = Path(override) if override else Path(local) / "MVBoard"
    if not path.is_absolute():
        raise ValueError("설치 폴더는 절대 경로여야 합니다")
    return path


def source():
    override = os.environ.get("MVHUB_MVBOARD_SOURCE")
    value = override or release_update.install_source(ROOT)
    if value.lower().startswith(("http://", "https://")) or not Path(value).is_absolute():
        raise ValueError("MV Board 설치 원본은 폴더 경로여야 합니다")
    return Path(value) if override else Path(value) / "mvboard"


def running_exes():
    if os.name != "nt":
        return []
    # 고정된 조회 명령만 실행한다. 설치 경로·브라우저 입력은 명령에 넣지 않는다.
    script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); @(Get-Process -Name 'MV Board' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.Path) { $_.Path } else { '?' } }) | ConvertTo-Json -Compress"
    result = subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"),
                             "-NoProfile", "-NonInteractive", "-Command", script],
                            capture_output=True, timeout=15, creationflags=0x08000000)
    if result.returncode:
        raise ValueError("MV Board 실행 상태를 확인하지 못했습니다")
    raw = result.stdout.decode("utf-8-sig").strip()
    paths = json.loads(raw) if raw else []
    paths = [paths] if isinstance(paths, str) else paths
    if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
        raise ValueError("MV Board 실행 상태를 확인하지 못했습니다")
    return paths


def board_process_running(exe_name):
    """Board 자동 업데이트 직전 확인: 이름이 exe_name 인 프로세스가 있는가(폴더 무관). 모르면 None.

    PowerShell·NAS·파일 없이 Toolhelp 스냅샷만 본다(resolve_bridge._resolve_process_running 과 같은 방식).
    경로까지 보는 확인(다시 열기 필요 판정)은 running_exes 가 full 조회에서 맡는다.
    """
    ids = process_ids(exe_name)
    return None if ids is None else bool(ids)


def process_ids(exe_name):
    """이름이 exe_name 인 프로세스 id 집합. 모르면 None."""
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    for walk in (kernel32.Process32FirstW, kernel32.Process32NextW):
        walk.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
        walk.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    entry = PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(entry)
    handle = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if not handle or handle == ctypes.c_void_p(-1).value:
        return None
    ids = set()
    try:
        found = kernel32.Process32FirstW(handle, ctypes.byref(entry))
        while found:
            if entry.szExeFile.casefold() == exe_name.casefold():
                ids.add(int(entry.th32ProcessID))
            found = kernel32.Process32NextW(handle, ctypes.byref(entry))
        return ids if ids or ctypes.get_last_error() == 18 else None  # ERROR_NO_MORE_FILES 만 정상 끝
    finally:
        kernel32.CloseHandle(handle)


def _register_windows(entry):
    """사용자 바로가기·OpenWith만 등록한다. Windows UserChoice는 수정하지 않는다."""
    if os.name != "nt":
        raise ValueError("Windows에서만 설치할 수 있습니다")
    import winreg
    env = os.environ.copy()
    env.update(MVBOARD_EXE=entry["exe"], MVBOARD_ICON=entry["icon"])
    script = ("$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; "
              "$p=Join-Path ([Environment]::GetFolderPath('Programs')) 'MV Board.lnk'; "
              "$l=$s.CreateShortcut($p); $l.TargetPath=$env:MVBOARD_EXE; "
              "$l.WorkingDirectory=Split-Path $env:MVBOARD_EXE; $l.IconLocation=$env:MVBOARD_ICON; $l.Save()")
    result = subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"),
                             "-NoProfile", "-NonInteractive", "-Command", script],
                            env=env, capture_output=True, timeout=30, creationflags=0x08000000)
    if result.returncode:
        raise ValueError("시작 메뉴 바로가기를 만들지 못했습니다")
    values = {"MVBoard.Document": "MV Board 파일", "MVBoard.Document\\DefaultIcon": entry["icon"],
              "MVBoard.Document\\shell\\open\\command": f'"{entry["exe"]}" "%1"'}
    for key, value in values.items():
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\" + key) as handle:
            winreg.SetValueEx(handle, "", 0, winreg.REG_SZ, value)
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\.mvboard\\OpenWithProgids") as handle:
        winreg.SetValueEx(handle, "MVBoard.Document", 0, winreg.REG_NONE, b"")
    try:
        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, ".mvboard") as handle:
            winreg.QueryValueEx(handle, "")
    except FileNotFoundError:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\.mvboard") as handle:
            winreg.SetValueEx(handle, "", 0, winreg.REG_SZ, "MVBoard.Document")


def _shortcut_path():
    import ctypes
    path = ctypes.create_unicode_buffer(260)
    if ctypes.windll.shell32.SHGetFolderPathW(None, 2, None, 0, path):  # CSIDL_PROGRAMS
        raise OSError("시작 메뉴 위치를 확인할 수 없습니다")
    # Windows가 지정한 Programs 폴더의 리디렉션만 허용한다. 바로가기 자체의 링크는 거부한다.
    programs = Path(path.value)
    if not programs.is_absolute():
        raise OSError("시작 메뉴 위치를 확인할 수 없습니다")
    return core().plain(programs.resolve(strict=True) / "MV Board.lnk")


class _WindowsRegistration:
    __call__ = staticmethod(_register_windows)
    # 대상은 고정한다. 복구 파일에서 경로나 값 이름을 받아 쓰지 않는다.
    keys = {
        r"Software\Classes\MVBoard.Document": "",
        r"Software\Classes\MVBoard.Document\DefaultIcon": "",
        r"Software\Classes\MVBoard.Document\shell": None,
        r"Software\Classes\MVBoard.Document\shell\open": None,
        r"Software\Classes\MVBoard.Document\shell\open\command": "",
        r"Software\Classes\.mvboard": "",
        r"Software\Classes\.mvboard\OpenWithProgids": "MVBoard.Document",
    }

    def snapshot(self):
        import winreg
        shortcut = _shortcut_path()
        before = {"shortcut": base64.b64encode(core().read(shortcut)).decode() if shortcut.exists() else None,
                  "values": {}, "absent": []}
        for path, name in self.keys.items():
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
                    if name is not None:
                        try:
                            value, kind = winreg.QueryValueEx(key, name)
                        except FileNotFoundError:
                            continue
                        if isinstance(value, bytes):
                            value = {"bytes": base64.b64encode(value).decode()}
                        before["values"][path] = [kind, value]
            except FileNotFoundError:
                before["absent"].append(path)
        return before

    def restore(self, before):
        import winreg
        shortcut = _shortcut_path()
        if before["shortcut"] is None:
            shortcut.unlink(missing_ok=True)
        else:
            shortcut.write_bytes(base64.b64decode(before["shortcut"], validate=True))
        for path, name in reversed(self.keys.items()):
            saved = before["values"].get(path)
            if saved is not None:
                kind, value = saved
                if isinstance(value, dict):
                    value = base64.b64decode(value["bytes"], validate=True)
                with winreg.CreateKey(winreg.HKEY_CURRENT_USER, path) as key:
                    winreg.SetValueEx(key, name, 0, kind, value)
                continue
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path, 0, winreg.KEY_READ | winreg.KEY_SET_VALUE) as key:
                    if name is not None:
                        try:
                            winreg.DeleteValue(key, name)
                        except FileNotFoundError:
                            pass
                    empty = winreg.QueryInfoKey(key)[:2] == (0, 0)
                if empty and path in before["absent"]:
                    winreg.DeleteKey(winreg.HKEY_CURRENT_USER, path)
            except FileNotFoundError:
                pass


integrate = _WindowsRegistration()


def _installation_fingerprint(module, folder, local):
    receipt, files = module.installed_files(Path(local["exe"]).parent)
    stamps = []
    for path, _ in files:
        info = path.stat()
        stamps.append((str(path), info.st_size, info.st_mtime_ns))
    return (str(folder), module.read(folder / "current.json"), receipt, tuple(stamps))


def _verify_installation(module, folder, local):
    global _verified_installation
    with _verification_lock:
        fingerprint = _installation_fingerprint(module, folder, local)
        if _verified_installation == fingerprint:
            return
        _verified_installation = None
        module.local_entry(folder, local, True)
        if _installation_fingerprint(module, folder, local) != fingerprint:
            raise module.Error("검사 중 설치 파일이 바뀌었습니다. 다시 확인하세요")
        # shortcut: 크기·수정 시각을 보존한 변조는 감지 못 함, 강제 검증이 필요할 때 캐시 우회 추가.
        _verified_installation = fingerprint


def source_status():
    module = core()
    result = {"state": "unpublished", "server": None, "local": None, "running": None}
    try:
        result["server"] = module.published(source())
        if result["server"]:
            result["state"] = "not_installed"
    except module.Error:
        result.update(state="damaged", message="팀 공개 정보가 손상됐습니다")
    except (OSError, ValueError, release_update.ReleaseUpdateError):
        result.update(state="unavailable", message="팀 공개판을 확인할 수 없습니다")
    return result


def status(scope="full", indicator=False):
    if scope == "source":
        return source_status()
    module = core()
    result = {"state": "not_installed", "server": None, "local": None, "running": None}
    folder = home()
    local = None
    try:
        local = module.current(folder)
        if local:
            result["local"] = {"version": local["version"], "manifest_sha256": local["manifest_sha256"],
                               "previous_version": (local.get("previous") or {}).get("version")}
            result["state"] = "installed"
    except (OSError, ValueError) as exc:
        result.update(state="damaged", message="설치 정보가 손상됐습니다. 공개판으로 다시 설치해 주세요")
        ver = module.current_version(folder)
        if ver:
            result["local"] = {"version": ver, "previous_version": None, "damaged": True}
    if scope == "local":
        if indicator:
            windows = app_windows.visible_windows_by_exe(module.EXE_NAME)
            result["window_visible"] = None if windows is None else bool(windows)
        elif result["state"] == "installed":
            result["running"] = board_process_running(module.EXE_NAME)
        return result
    active = module.installation_active(folder)
    try:
        progress = module.decode(module.read(folder / "install-progress.json"))
        if (type(progress.get("pid")) is int and 0 < progress["pid"] <= 0xFFFFFFFF
                and isinstance(progress.get("at"), (int, float))
                and progress.get("stage") in ("copying", "checking")
                and type(progress.get("percent")) is int and 0 <= progress["percent"] <= 100
                and ((progress["pid"] == os.getpid() and active)
                     or (progress["pid"] != os.getpid() and 0 <= time.time() - progress["at"] < 5
                         and _process_alive(progress["pid"])))):
            return {**result, "state": "installing", "progress": {"stage": progress["stage"], "percent": progress["percent"]}}
    except (OSError, ValueError):
        pass
    if active:
        return {**result, "state": "installing"}
    paths = []
    if local:
        try:
            _verify_installation(module, folder, local)
        except (OSError, ValueError):
            result["state"] = "damaged"
            result["local"]["damaged"] = True
            local = None
    if local:
        try:
            paths = [path for path in running_exes() if path == "?" or Path(path).is_relative_to(folder / "app")]
            result["running"] = None if "?" in paths else bool(paths)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            result["running"] = None
    remote = source_status()
    result["server"] = remote["server"]
    if remote["state"] in ("damaged", "unavailable"):
        result.update(state=remote["state"], message=remote["message"])
    elif result["state"] != "damaged":
        result["state"] = "unpublished" if result["server"] is None else "not_installed"
    if local and result["server"]:
        result["state"] = "up_to_date" if module.ref(local) == result["server"] else "update_available"
        if local["version"] == result["server"]["version"] and module.ref(local) != result["server"]:
            result.update(state="damaged", message="같은 버전의 공개 내용이 달라 설치할 수 없습니다")
    if local and result["running"] is not None and paths and any(os.path.normcase(path) != os.path.normcase(local["exe"]) for path in paths):
        result["state"] = "restart_required"
    elif local and local.get("previous") and result["state"] == "up_to_date":
        result["state"] = "rollback_available"
    return result


def install(manifest_sha256, expect_current, integration=None, cancelled=None):
    core().install(source(), home(), manifest_sha256, expect_current, integration or integrate, cancelled)
    return {"ok": True}


def rollback(expect_current, integration=None):
    core().rollback(home(), expect_current, integration or integrate)
    return {"ok": True}


def bring_board_forward(exe_name):
    """백엔드는 앞 창이 아니라 보드가 스스로 앞에 못 온다(작업 표시줄만 깜빡임) — 창이 뜨면 대신 올린다. 응답은 기다리지 않는다."""
    try:
        api = app_windows.Win32()
        clicked = api.foreground()  # 방금 보드 탭을 누른 Hub 창
    except Exception:  # 앞으로 올리기 실패는 실행 결과와 무관
        log.warning("MV Board 창을 앞으로 올리지 못했습니다", exc_info=True)
        return

    def visible_pids():
        return {pid for _, pid in app_windows.visible_windows_by_exe(exe_name, api) or []}

    def run():
        try:
            log.info("MV Board 창 앞으로: %s", app_windows.bring_forward("MV Board", visible_pids, clicked, api=api))
        except Exception:  # 앞으로 올리기 실패는 실행 결과와 무관
            log.warning("MV Board 창을 앞으로 올리지 못했습니다", exc_info=True)

    threading.Thread(target=run, name="mvboard-front", daemon=True).start()


def launch(spawn=None, *, hub_url, account=None, front=None):
    module = core()
    folder = home()
    local = module.current(folder)
    if not local:
        raise ValueError("MV Board를 먼저 설치하세요")
    env = os.environ.copy()
    env.pop("ELECTRON_RUN_AS_NODE", None)
    def start(environment):
        env.update(environment)
        # Job 분리가 거부되면 오류를 돌려준다. Job 안에서 다시 띄우지 않는다.
        (spawn or subprocess.Popen)([local["exe"]], cwd=str(Path(local["exe"]).parent), env=env,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    creationflags=0x01000000 | 0x00000008 | 0x00000200 if os.name == "nt" else 0,
                                    close_fds=True, start_new_session=os.name != "nt")
    mvboard_connection.issue(hub_url, account, before_register=start)
    if front or (spawn is None and os.name == "nt"):  # 시험(spawn 주입)은 실제 창을 건드리지 않는다
        (front or bring_board_forward)(Path(local["exe"]).name)
    return {"ok": True}
