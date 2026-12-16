"""앱 창이 연 별도 창(Assets·관리 — window.open)을 앱 창 위로 올린다 — 초점은 앱 창에 그대로(윈도우 전용).

기록 docs/status/별도창_앞으로_2026-10-26.md. 웹은 초점 없이 다른 창을 올리지 못해(opener 의 창.focus() 도 누름이 없으면 아무 일 없음 — 0단계 실측)
로컬 허브가 한다. 찾기 = 맨 앞 창(방금 focus 받은 앱 창 — 제목이 앱 창 제목)과 같은 프로세스의, 제목이 별도 창 제목인 보이는 최상위 창.
올리기 = TOPMOST 로 올렸다가 바로 NOTOPMOST — 다른 프로세스의 HWND_TOP 은 맨 앞 창 바로 밑에 놓여 앱 창에 가려진다(실측).
"""

from __future__ import annotations

import ctypes
import ntpath
from functools import lru_cache
import time
from typing import Any, Optional

HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SW_SHOWNOACTIVATE = 4
SW_RESTORE = 9
# NOSIZE · NOMOVE · NOACTIVATE · ASYNCWINDOWPOS(크롬 창 스레드가 바빠도 허브가 기다리지 않는다)
SWP_LIFT = 0x0001 | 0x0002 | 0x0010 | 0x4000

Window = tuple[int, int, str]  # (hwnd, pid, 제목)


def title_matches(text: str, title: str) -> bool:
    return text == title or text.startswith(title + " - ")  # 일반 크롬 창은 제목 뒤에 " - Chrome" 을 붙인다(앱 창·그 팝업은 안 붙임)


def pick(windows: list[Window], foreground: int, main: str, titles: list[str]) -> list[int]:
    """windows = 보이고 최소화 안 된 최상위 창(위 → 아래). 올릴 창(위 → 아래) — 맨 앞 창이 앱 창이 아니면 없다(그새 다른 데로 갔다)."""
    top = next((w for w in windows if w[0] == foreground), None)
    if top is None or not title_matches(top[2], main):
        return []
    return [hwnd for hwnd, pid, text in windows if hwnd != foreground and pid == top[1] and any(title_matches(text, t) for t in titles)]


class Win32:
    def __init__(self) -> None:
        from ctypes import wintypes as W

        self.W = W
        u = self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.WNDENUMPROC = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
        u.EnumWindows.argtypes = [self.WNDENUMPROC, W.LPARAM]
        u.IsWindowVisible.argtypes = [W.HWND]
        u.IsIconic.argtypes = [W.HWND]
        u.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
        u.GetWindowThreadProcessId.restype = W.DWORD
        u.GetWindowTextW.argtypes = [W.HWND, W.LPWSTR, ctypes.c_int]
        u.GetForegroundWindow.restype = W.HWND
        u.SetWindowPos.argtypes = [W.HWND, W.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, W.UINT]
        u.SetWindowPos.restype = W.BOOL
        u.ShowWindowAsync.argtypes = [W.HWND, ctypes.c_int]
        u.ShowWindowAsync.restype = W.BOOL
        u.SetForegroundWindow.argtypes = [W.HWND]
        u.SetForegroundWindow.restype = W.BOOL
        u.BringWindowToTop.argtypes = [W.HWND]
        u.BringWindowToTop.restype = W.BOOL
        u.AttachThreadInput.argtypes = [W.DWORD, W.DWORD, W.BOOL]
        u.AttachThreadInput.restype = W.BOOL
        u.IsGUIThread.argtypes = [W.BOOL]
        u.IsGUIThread.restype = W.BOOL
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel32.GetCurrentThreadId.restype = W.DWORD

        k = self.kernel32
        k.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
        k.OpenProcess.restype = W.HANDLE
        k.QueryFullProcessImageNameW.argtypes = [W.HANDLE, W.DWORD, W.LPWSTR, ctypes.POINTER(W.DWORD)]
        k.QueryFullProcessImageNameW.restype = W.BOOL
        k.CloseHandle.argtypes = [W.HANDLE]

    def owner(self, hwnd: int) -> int:
        pid = self.W.DWORD()
        self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def image_name(self, pid: int) -> str | None:
        handle = self.kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            length = self.W.DWORD(32768)
            path = ctypes.create_unicode_buffer(length.value)
            if self.kernel32.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(length)):
                return ntpath.basename(path.value)
            return None
        finally:
            self.kernel32.CloseHandle(handle)

    def windows(self) -> list[Window]:
        found: list[Window] = []

        def each(hwnd, _):
            if self.user32.IsWindowVisible(hwnd) and not self.user32.IsIconic(hwnd):
                owner = self.W.DWORD()
                self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
                title = ctypes.create_unicode_buffer(256)
                self.user32.GetWindowTextW(hwnd, title, 256)
                found.append((int(hwnd), int(owner.value), title.value))
            return True

        self.user32.EnumWindows(self.WNDENUMPROC(each), 0)
        return found

    def foreground(self) -> int:
        return int(self.user32.GetForegroundWindow() or 0)

    def lift(self, hwnd: int) -> None:
        for after in (HWND_TOPMOST, HWND_NOTOPMOST):
            self.user32.SetWindowPos(hwnd, self.W.HWND(after), 0, 0, 0, 0, SWP_LIFT)

    def titled(self, title: str, pids: Optional[set[int]] = None) -> list[tuple[int, bool]]:
        """제목이 title 인 보이는 최상위 창(최소화 포함) — (hwnd, 최소화됨). pids 를 주면 그 프로세스 창만."""
        found: list[tuple[int, bool]] = []

        def each(hwnd, _):
            if self.user32.IsWindowVisible(hwnd):
                if pids is not None:
                    owner = self.W.DWORD()
                    self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
                    if owner.value not in pids:
                        return True
                text = ctypes.create_unicode_buffer(256)
                self.user32.GetWindowTextW(hwnd, text, 256)
                if title_matches(text.value, title):
                    found.append((int(hwnd), bool(self.user32.IsIconic(hwnd))))
            return True

        self.user32.EnumWindows(self.WNDENUMPROC(each), 0)
        return found

    def restore(self, hwnd: int) -> None:
        """Restore without activating or waiting for the browser's UI thread."""
        self.user32.ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE)

    def unminimize(self, hwnd: int) -> None:
        self.user32.ShowWindowAsync(hwnd, SW_RESTORE)

    def activate(self, hwnd: int) -> bool:
        """앞 창으로 만들고 초점을 준다. 앞창 잠금이면 앞 창 스레드에 입력을 잠깐 붙여 넘겨받는다(windows_drag 와 같은 방식)."""
        u = self.user32
        if u.SetForegroundWindow(hwnd) and self.foreground() == hwnd:
            return True
        mine = int(self.kernel32.GetCurrentThreadId())
        front = int(u.GetWindowThreadProcessId(u.GetForegroundWindow(), None))
        u.IsGUIThread(True)  # 붙이려면 이 스레드에도 메시지 큐가 있어야 한다
        joined = bool(front and front != mine and u.AttachThreadInput(mine, front, True))
        try:
            u.BringWindowToTop(hwnd)
            u.SetForegroundWindow(hwnd)
        finally:
            if joined:
                u.AttachThreadInput(mine, front, False)
        return self.foreground() == hwnd


_api: Optional[Win32] = None


@lru_cache(maxsize=1)
def _window_api():
    return Win32()


def window_still_visible(hwnd: int, pid: int, api=None) -> bool | None:
    try:
        api = api or _window_api()
        if not api.user32.IsWindowVisible(hwnd):
            return False
        owner = api.owner(hwnd)
        return owner == pid if owner else None
    except (OSError, AttributeError):
        return None


def visible_windows_by_exe(exe_name: str, api=None) -> list[tuple[int, int]] | None:
    """실행 파일명이 일치하는 보이는 최상위 창. 이름을 못 읽는 창은 건너뛰고 열거 실패 시 None."""
    try:
        api = api or _window_api()
        handles = []

        def collect(hwnd, _):
            handles.append(int(hwnd))
            return True

        if not api.user32.EnumWindows(api.WNDENUMPROC(collect), 0):
            return None
        names = {}
        hits = []
        for hwnd in handles:
            if not api.user32.IsWindowVisible(hwnd):
                continue
            pid = api.owner(hwnd)
            if pid and pid not in names:
                names[pid] = api.image_name(pid)
            name = names.get(pid)
            if name is not None and name.casefold() == exe_name.casefold():
                hits.append((hwnd, pid))
        return hits
    except (OSError, AttributeError):
        return None


def find_marked(marker: str, api: Any = None) -> list[tuple[int, bool]]:
    """Lookup only: a late worker can never raise a window after its request ended."""
    global _api
    if api is None:
        _api = _api or Win32()
        api = _api
    deadline = time.monotonic() + 0.6
    while True:
        hits = api.titled(marker)
        if hits or time.monotonic() >= deadline:
            return hits
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))


def lift_marked(hits: list[tuple[int, bool]], api: Any = None, active=None) -> None:
    global _api
    if not hits:
        return
    if api is None:
        _api = _api or Win32()
        api = _api
    for hwnd, iconic in hits:
        if active is not None and not active():
            return
        if iconic:
            api.restore(hwnd)
        if active is not None and not active():
            return
        api.lift(hwnd)


def raise_marked(marker: str, api: Any = None, tries: int = 6, wait: float = 0.1) -> int:
    """Slack 창을 비동기·비활성 복원 후 올린다(초점은 전용 링크 처리기가 담당). 올린 창 수.
    크롬이 새 제목을 창에 반영하는 데 잠깐 걸려 몇 번 다시 본다. 보통 브라우저 탭이면 그 탭이 앞 탭이 아닌 한 창 제목이 아니라 못 찾는다(0)."""
    global _api
    if api is None:
        _api = _api or Win32()
        api = _api
    for attempt in range(tries):
        hits = api.titled(marker)
        if hits:
            for hwnd, iconic in hits:
                if iconic:
                    api.restore(hwnd)
                api.lift(hwnd)
            return len(hits)
        if attempt < tries - 1:
            time.sleep(wait)
    return 0


def bring_forward(title: str, pids, clicked: int, api: Any = None, wait: float = 15.0, step: float = 0.1) -> str:
    """방금 다른 프로세스를 띄운 뒤, 그 창(pids() 프로세스의 제목 title 창)이 뜨면 앞으로 올리고 초점을 준다.
    띄운 쪽이 앞 창이 아니면(Hub 백엔드) 새 창이 앞창 잠금에 걸려 작업 표시줄만 깜빡인다 — 그 대신이다.
    clicked = 누를 때의 맨 앞 창. 그새 사용자가 다른 창으로 갔으면 빼앗지 않는다."""
    api = api or Win32()
    deadline = time.monotonic() + wait
    while not (hits := api.titled(title, pids())):
        if time.monotonic() >= deadline:
            return "missing"
        time.sleep(step)
    hwnd, iconic = hits[0]
    now = api.foreground()
    if now == hwnd:
        return "already"
    if clicked and now != clicked:
        return "moved"
    if iconic:
        api.unminimize(hwnd)
    if api.activate(hwnd):
        return "activated"
    api.lift(hwnd)  # 초점은 못 줘도 위에는 보이게
    return "lifted"


def raise_over_foreground(main: str, titles: list[str], api: Any = None, restore: bool = False) -> int:
    """올린 창 수. 아래 것부터 올려 별도 창끼리의 앞뒤는 그대로 둔다.
    restore = 단추로 그 창을 부른 것 — 작게 내려 둔 창도 펼쳐 올린다(앱으로 돌아올 때의 올리기는 내려 둔 창을 그대로 둔다)."""
    global _api
    if api is None:
        _api = _api or Win32()
        api = _api
    windows, front = api.windows(), api.foreground()
    if restore:
        top = next((w for w in windows if w[0] == front), None)
        if top is None or not title_matches(top[2], main):
            return 0
        found = [hit for title in titles for hit in api.titled(title, {top[1]}) if hit[0] != front]
        lift_marked(found, api)
        return len(found)
    hits = pick(windows, front, main, titles)
    for hwnd in reversed(hits):
        api.lift(hwnd)
    return len(hits)
