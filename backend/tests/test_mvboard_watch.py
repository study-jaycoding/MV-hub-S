from queue import Queue

from app.services import app_windows, mvboard_watch


def test_one_watcher_until_last_subscription(monkeypatch):
    windows = [(1, 9), (2, 9)]
    scans = []
    def scan(name):
        scans.append(name)
        return windows.copy() if windows is not None else None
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
        windows.pop()
        watcher.subscribe(second)
        assert events.get(timeout=1) == ("b", True, 2)
        assert watcher._thread is thread and len(scans) == 1
        watcher.unsubscribe(first)
        windows = None
        watcher.launched()
        # 조회 실패는 꺼짐을 보내지 않는다.
        import time
        time.sleep(.18)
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
