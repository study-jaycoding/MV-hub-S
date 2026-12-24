"""폴더를 깊이 훑을 때 하위 폴더 목록을 몇 개씩 앞서 읽는다.

NAS 에서는 폴더 하나를 여는 왕복 시간이 폴더 수만큼 쌓인다(963개 폴더 0.92초 → 8개씩 0.23초, 2026-12-24 실측).
훑는 순서·상한·실패 판정은 부르는 쪽이 그대로 갖고, 여기서는 목록을 읽는 시점만 앞당긴다.

ThreadPoolExecutor 를 쓰지 않는 이유: 멈춘 NAS 에서 취소한 작업이 대기열에 쌓이고, 파이썬이 끝날 때 붙잡힌 읽기를
기다려 앱이 안 꺼진다. 여기서는 할 일을 훑기마다 들고 있고, 읽는 스레드는 데몬이다.
"""

from __future__ import annotations

import os
import threading
from concurrent.futures import Future
from pathlib import Path
from typing import Callable, Optional

# 앱 전체에서 앞서 읽는 스레드 수. 모두 붙잡혀 있으면 각 훑기는 전처럼 직접 읽는다.
_SLOTS = threading.BoundedSemaphore(8)
_MAX_AHEAD = 4096  # 한 훑기가 앞서 들고 있을 폴더 수 상한 — 훑기가 상한에서 멈추는 거대한 폴더에서 헛읽기를 묶는다

Listing = tuple[list["os.DirEntry[str]"], Optional[OSError]]


def _read(path: Path | str) -> Listing:
    """(읽은 항목, 실패). 도중에 끊기면 그때까지 읽은 것과 실패를 함께 준다."""
    entries: list[os.DirEntry[str]] = []
    try:
        with os.scandir(path) as scan:
            for entry in scan:
                entries.append(entry)
    except OSError as exc:
        return entries, exc
    return entries, None


class ScanAhead:
    """`with ScanAhead(descend) as ahead: ahead.read(폴더)` — descend(항목)=True 인 하위 폴더를 앞서 읽는다."""

    def __init__(self, descend: Callable[["os.DirEntry[str]"], bool]):
        self._descend = descend
        self._lock = threading.Lock()
        self._waiting: dict[str, str] = {}  # 아직 아무도 안 읽은 폴더(넣은 순서)
        self._started: dict[str, Future[Listing]] = {}

    def __enter__(self) -> "ScanAhead":
        return self

    def __exit__(self, *_exc) -> None:
        with self._lock:
            self._waiting.clear()

    def read(self, directory: Path | str) -> Listing:
        key = str(Path(directory))
        with self._lock:
            self._waiting.pop(key, None)  # 아직 시작하지 않은 폴더는 직접 읽는다 — 차례로 읽는 것보다 늦어지지 않는다
            future = self._started.pop(key, None)
        listing = _read(directory) if future is None else future.result()
        found: dict[str, str] = {}
        for entry in listing[0]:
            try:
                if self._descend(entry):
                    found[str(Path(entry.path))] = entry.path
            except OSError:
                continue  # 종류를 못 읽은 항목 — 실패로 세는 것은 훑는 쪽이 한다
        with self._lock:
            for child, path in found.items():
                if len(self._waiting) + len(self._started) >= _MAX_AHEAD:
                    break
                self._waiting[child] = path
            helpers = len(self._waiting)
        for _ in range(helpers):
            if not _SLOTS.acquire(blocking=False):
                break
            try:
                threading.Thread(target=self._work, name="scan-ahead", daemon=True).start()
            except RuntimeError:  # 스레드를 더 못 만든다 — 직접 읽으면 된다
                _SLOTS.release()
                break
        return listing

    def _work(self) -> None:
        try:
            while True:
                with self._lock:
                    if not self._waiting:
                        return
                    key = next(iter(self._waiting))
                    path = self._waiting.pop(key)
                    future = self._started[key] = Future()
                try:
                    future.set_result(_read(path))
                except BaseException as exc:  # 기다리는 훑기가 영원히 멈추지 않게 그대로 넘긴다
                    future.set_exception(exc)
        finally:
            _SLOTS.release()
