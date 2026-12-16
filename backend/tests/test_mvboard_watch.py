from queue import Queue
from types import SimpleNamespace

from app.services import app_windows, mvboard_watch


def test_one_watcher_until_last_subscription(monkeypatch):
    windows = [(1, 9), (2, 9)]
    scans = Queue()
    def scan(name):
        result = windows.copy() if windows is not None else None
        scans.put(result)
        return result
    monkeypatch.setattr(app_windows, "visible_windows_by_exe", scan)
    monkeypatch.setattr(app_windows, "window_still_visible", lambda h, p: (h, p) in (windows or []))
    watcher = mvboard_watch.BoardWatch()
    events = Queue()
    def first(value, seq):
        events.put(("a", value, seq))
    def second(value, seq):
        events.put(("b", value, seq))
    try:
        assert watcher._thread is None
        watcher.subscribe(first)
        thread = watcher._thread
        assert events.get(timeout=1) == ("a", True, 1)
        assert scans.get(timeout=1) == windows
        windows.pop()
        watcher.subscribe(second)
        assert events.get(timeout=1) == ("b", True, 2)
        assert watcher._thread is thread and scans.empty()
        watcher.unsubscribe(first)
        windows = None
        watcher.launched()
        # 두 번째 조회까지 왔으면 첫 실패를 처리한 뒤다.
        assert scans.get(timeout=1) is None
        assert scans.get(timeout=1) is None
        assert events.empty()
        windows = []
        assert events.get(timeout=1) == ("b", False, 3)
        windows = [(3, 8)]
        watcher.launched()
        assert events.get(timeout=1) == ("b", True, 4)
        watcher.unsubscribe(second)
        thread.join(1)
        assert not thread.is_alive()
    finally:
        watcher.stop()


def test_board_closes_with_unreadable_window_still_visible(monkeypatch):
    visible = {1, 2}
    api = SimpleNamespace(
        WNDENUMPROC=lambda callback: callback,
        user32=SimpleNamespace(
            EnumWindows=lambda callback, _: callback(1, 0) and callback(2, 0),
            IsWindowVisible=visible.__contains__,
        ),
        owner=lambda hwnd: hwnd,
        image_name={1: "MV Board.exe"}.get,
    )
    monkeypatch.setattr(app_windows, "_window_api", lambda: api)
    watcher = mvboard_watch.BoardWatch()
    events = Queue()
    try:
        watcher.subscribe(lambda running, seq: events.put((running, seq)))
        assert events.get(timeout=1) == (True, 1)
        visible.remove(1)
        assert events.get(timeout=1) == (False, 2)
    finally:
        watcher.stop()
