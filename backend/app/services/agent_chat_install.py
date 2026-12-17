"""설치 요청/결과 파일 계약. 실행기도 이 파일을 읽으므로 최상위 import 는 표준 라이브러리만 쓴다."""
from __future__ import annotations

import contextlib
import ctypes
import json
import os
import re
import secrets
import time
from ctypes import wintypes
from pathlib import Path

ENGINES = ("claude", "codex")
FAIL_REASONS = {"download", "disk", "permission", "install_failed", "start", "marker_failed", "timeout",
                "job", "version_check", "release_unavailable", "interrupted"}
SKIP_REASONS = {"service_account", "not_interactive", "elevated", "token_unknown", "other_user",
                "shared_server", "release_only", "launcher_missing", "boot_pending"}


class RequestBusy(RuntimeError):
    pass


def local_dir() -> Path:
    return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "MVHub"


def directory() -> Path | None:
    install_id = os.environ.get("CONTENT_HUB_AGENT_INSTALL_ID", "")
    port = os.environ.get("CONTENT_HUB_AGENT_INSTALL_PORT", "")
    if not re.fullmatch(r"[a-f0-9]{10}", install_id) or not re.fullmatch(r"[0-9]{1,5}", port):
        return None
    return local_dir() / "agent-install" / install_id / port


def read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{secrets.token_hex(12)}.tmp")
    try:
        temp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


@contextlib.contextmanager
def file_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as stream:
        # 기존 Claude 자동 설치도 빈 파일의 첫 바이트를 잠근다. 잠금 전에 그 바이트를 쓰면 서로 충돌한다.
        stream.seek(0)
        if os.name == "nt":
            import msvcrt
            while True:
                try:
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as exc:
                    if exc.errno not in (13, 36):
                        raise
                    time.sleep(0.1)
        else:
            import fcntl
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            stream.seek(0)
            if os.name == "nt":
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def process_start(pid: int) -> int | None:
    if os.name != "nt" or not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return None
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        return None
    try:
        code = wintypes.DWORD()
        stamps = [wintypes.FILETIME() for _ in range(4)]
        if not kernel.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != 259:
            return None
        if kernel.GetProcessTimes(handle, *(ctypes.byref(stamp) for stamp in stamps)):
            return (stamps[0].dwHighDateTime << 32) | stamps[0].dwLowDateTime
        return None
    finally:
        kernel.CloseHandle(handle)


def launcher() -> dict:
    folder = directory()
    value = read(folder / "launcher.json") if folder else {}
    generation = os.environ.get("CONTENT_HUB_AGENT_INSTALL_GENERATION")
    if not generation or value.get("generation") != generation:
        return {}
    start = value.get("start")
    return value if isinstance(start, int) and start > 0 and process_start(value.get("pid")) == start else {}


def status(engine: str) -> dict | None:
    folder = directory()
    if not folder:
        return None
    data = read(folder / f"{engine}.json")
    req = read(folder / f"{engine}.request.json")
    if not req or any(data.get(key) != req.get(key) for key in ("id", "engine", "install_id", "generation")):
        return None
    if not re.fullmatch(r"[a-f0-9]{32}", str(req.get("id", ""))) or req.get("engine") != engine:
        return None
    state, reason = data.get("state"), data.get("reason")
    if state not in {"running", "failed", "skipped", "ok"}:
        return None
    if state == "skipped" and (not launcher() or req["generation"] != os.environ.get("CONTENT_HUB_AGENT_INSTALL_GENERATION")):
        return None
    if state == "running" and (not launcher() or req["generation"] != os.environ.get("CONTENT_HUB_AGENT_INSTALL_GENERATION")):
        state, reason = "failed", "interrupted"
    if state == "failed" and reason not in FAIL_REASONS:
        reason = "install_failed"
    if state == "skipped" and reason not in SKIP_REASONS:
        reason = "token_unknown"
    return {"id": req["id"], "state": state, "reason": reason, "at": data.get("at", 0)}


CODEX_MIN_VERSION = "0.162.0-alpha.17.2"


def codex_version_key(version: str | None) -> tuple:
    """정식 > 같은 숫자의 시험판. alpha.10 과 alpha.9 등 숫자 조각은 숫자로 비교한다."""
    if not isinstance(version, str) or len(version) > 256:
        return ()
    match = re.fullmatch(r"([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9.-]+)?", version)
    if not match:
        return ()
    major, minor, patch, preview = match.groups()
    parts = tuple((0, int(part)) if part.isdigit() else (1, part) for part in (preview or "").split("."))
    return int(major), int(minor), int(patch), not preview, parts


def codex_supported(version: str | None) -> bool:
    return codex_version_key(version) >= codex_version_key(CODEX_MIN_VERSION)


def installer_env(base: dict | None = None) -> dict:
    env = dict(os.environ if base is None else base)
    for key in list(env):
        if key.upper() in {"CODEX_INSTALL_DIR", "CODEX_RELEASE", "CODEX_NON_INTERACTIVE"}:
            env.pop(key)
    env.update(CODEX_NON_INTERACTIVE="1")  # 판을 지정하지 않으면 공식 설치기가 최신 판을 받는다.
    return env


def official_codex() -> Path:
    return local_dir().parent / "Programs" / "OpenAI" / "Codex" / "bin" / "codex.exe"


def codex_home() -> Path:
    return Path(os.environ.get("CODEX_HOME") or Path(os.environ.get("USERPROFILE") or Path.home()) / ".codex")
