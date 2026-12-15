"""로컬 구독자가 있을 때만 보이는 MV Board 창을 감시한다."""
from __future__ import annotations

import threading
import time

from . import app_windows, mvboard_install


class BoardWatch:
    def __init__(self):
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._listeners = {}
        self._thread = None
        self._launch_until = 0.0
        self._seq = 0

    def subscribe(self, listener):
        with self._lock:
            self._listeners[listener] = None
            self._wake.set()
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="mvboard-watch", daemon=True)
                self._thread.start()

    def unsubscribe(self, listener):
        with self._lock:
            self._listeners.pop(listener, None)
            if not self._listeners:
                self._wake.set()

    def launched(self):
        with self._lock:
            self._launch_until = time.monotonic() + 5
            self._wake.set()

    def stop(self):
        with self._lock:
            self._listeners.clear()
            self._launch_until = 0
            self._wake.set()
            thread = self._thread
        if thread:
            thread.join(timeout=1)

    @staticmethod
    def _sample(windows):
        if windows:
            remaining = [(h, p) for h, p in windows if app_windows.window_still_visible(h, p)]
            if remaining:
                return remaining
        return app_windows.visible_windows_by_exe(mvboard_install.core().EXE_NAME)

    def _run(self):
        windows = []
        while True:
            with self._lock:
                if not self._listeners:
                    self._thread = None
                    return
                self._wake.clear()
                listeners = list(self._listeners)
            try:
                result = self._sample(windows)
            except Exception:
                result = None
            with self._lock:
                if result is not None:
                    windows = result
                    running = bool(windows)
                    if running:
                        self._launch_until = 0
                    for listener in listeners:
                        if listener not in self._listeners or self._listeners[listener] == running:
                            continue
                        self._seq += 1
                        self._listeners[listener] = running
                        try:
                            listener(running, self._seq)  # 이벤트 루프에 예약만 한다.
                        except RuntimeError:  # 종료된 이벤트 루프
                            self._listeners.pop(listener, None)
                if not self._listeners:
                    self._thread = None
                    return
                delay = 0.075 if windows else 0.1 if time.monotonic() < self._launch_until else 2
            self._wake.wait(delay)


watch = BoardWatch()
