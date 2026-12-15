"""bring_forward — 다른 프로세스가 띄운 창(MV Board)을 대신 앞으로 올리기. 실제 창은 건드리지 않는다(가짜 Win32)."""
import pytest

from app.services import app_windows

HUB, BOARD, OTHER = 11, 22, 33


class FakeApi:
    def __init__(self, appear_after=0, foreground=HUB, iconic=False, activates=True):
        self.calls, self.polls = [], 0
        self.appear_after, self.front, self.iconic, self.activates = appear_after, foreground, iconic, activates
        self.pids_seen = []

    def titled(self, title, pids):
        self.pids_seen.append((title, pids))
        self.polls += 1
        return [(BOARD, self.iconic)] if self.polls > self.appear_after else []

    def foreground(self):
        return self.front

    def unminimize(self, hwnd):
        self.calls.append(("unminimize", hwnd))

    def activate(self, hwnd):
        self.calls.append(("activate", hwnd))
        if self.activates:
            self.front = hwnd
        return self.activates

    def lift(self, hwnd):
        self.calls.append(("lift", hwnd))


def run(api, clicked=HUB, wait=1.0):
    return app_windows.bring_forward("MV Board", lambda: {7}, clicked, api=api, wait=wait, step=0.001)


def test_waits_for_window_then_activates_with_board_pids():
    api = FakeApi(appear_after=3)
    assert run(api) == "activated"
    assert api.calls == [("activate", BOARD)]
    assert api.polls == 4 and api.pids_seen[-1] == ("MV Board", {7})


def test_minimized_window_is_restored_before_activation():
    api = FakeApi(iconic=True)
    assert run(api) == "activated"
    assert api.calls == [("unminimize", BOARD), ("activate", BOARD)]


def test_lock_falls_back_to_lift_so_it_is_at_least_on_top():
    api = FakeApi(activates=False)
    assert run(api) == "lifted"
    assert api.calls == [("activate", BOARD), ("lift", BOARD)]


@pytest.mark.parametrize("front,expected", [(BOARD, "already"), (OTHER, "moved")])
def test_board_already_front_or_user_moved_away_is_left_alone(front, expected):
    api = FakeApi(foreground=front)
    assert run(api) == expected
    assert api.calls == []


def test_unknown_click_window_still_activates():
    api = FakeApi(foreground=OTHER)
    assert run(api, clicked=0) == "activated"


def test_missing_window_gives_up_without_touching_anything():
    api = FakeApi(appear_after=10**9)
    assert run(api, wait=0.02) == "missing"
    assert api.calls == []
