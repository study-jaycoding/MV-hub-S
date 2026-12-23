"""DaVinci Resolve Media Pool 선택을 읽는 장기 실행 자식 프로세스.

fusionscript는 ABI 불일치가 부모 서버까지 죽일 수 있어 이 프로세스 안에서만 불러온다.
선택 변경·사용 목록·생존 신호를 서로 다른 접두어로 stdout에 보낸다.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from collections import Counter
from typing import Any

from .resolve_bridge import (
    MVHUB_METADATA_KEY,
    _clip_file_path,
    _connect_resolve,
    _panel_usage,
    _strict_list,
    _uid,
    parse_mvhub_clip_metadata,
)


RESULT_PREFIX = "MVHUB_RESOLVE_SELECTION="
USAGE_PREFIX = "MVHUB_RESOLVE_USAGE="
QUICK_PREFIX = "MVHUB_RESOLVE_QUICK="
MAX_SELECTIONS = 200
MAX_LINE_BYTES = 900 * 1024
ACTIVE_SECONDS = 3.0
IDLE_POLL_SECONDS = 0.25
QUICK_SECONDS = 0.1  # 달라진 클립을 화면에 먼저 알리려고 타임라인을 보는 간격
SHAPE_SECONDS = 0.25  # 타임라인이 바뀌었는지 가볍게 보는 가장 짧은 간격
GATE_SECONDS = 0.1  # 스캔 중 문을 기다리는 시간 — 같은 PC 의 다른 허브가 잠깐(40ms 안팎) 읽는 것 때문에 스캔을 버리지 않게
RECHECK_SECONDS = 0.3  # 뺀 클립을 한 번 더 확인하기까지 두는 틈
SURE_SECONDS = 3.0  # 까닭 모를 감소가 있은 뒤 이만큼은 뺀 것도 빠르게 지우지 않는다
POLL_SECONDS = max(
    0.05, float(os.environ.get("CONTENT_HUB_RESOLVE_SELECTION_POLL_SECONDS", "0.05"))
)


def _media_id(clip: Any) -> str:
    getter = getattr(clip, "GetMediaId", None)
    if not callable(getter):
        return ""
    try:
        return str(getter() or "")
    except Exception:  # noqa: BLE001 - Resolve 버전별 미지원은 경로 식별로 폴백한다.
        return ""


def _metadata(clip: Any) -> dict[str, str] | None:
    getter = getattr(clip, "GetThirdPartyMetadata", None)
    if not callable(getter):
        return None
    try:
        return parse_mvhub_clip_metadata(getter(MVHUB_METADATA_KEY))
    except Exception:  # noqa: BLE001 - 선택 감시는 보조 기능이라 메타데이터 오류를 격리한다.
        return None


def selected_snapshot(
    resolve: Any, previous: tuple[str, ...] | None = None
) -> tuple[tuple[str, ...], dict[str, Any]]:
    """선택 식별자는 매번 읽되, 변경된 선택만 상세 정보를 조회한다."""
    manager = resolve.GetProjectManager()
    if not manager:
        return ("no_manager",), {
            "selected_count": 0,
            "connection_state": "no_manager",
        }
    project = manager.GetCurrentProject()
    if not project:
        return ("no_project",), {
            "selected_count": 0,
            "connection_state": "no_project",
        }
    media_pool = project.GetMediaPool()
    clips = list(media_pool.GetSelectedClips() or []) if media_pool else []
    project_uid_getter = getattr(project, "GetUniqueId", None)
    try:
        resolve_project_id = (
            str(project_uid_getter() or "") if callable(project_uid_getter) else ""
        )
    except Exception:  # noqa: BLE001
        resolve_project_id = ""
    selected_count = len(clips)
    clips = clips[:MAX_SELECTIONS]
    media_ids = [_media_id(clip) for clip in clips]
    fallback_paths = [
        _clip_file_path(clip) if not media_id else ""
        for clip, media_id in zip(clips, media_ids)
    ]
    identities = tuple(sorted(
        media_id or path for media_id, path in zip(media_ids, fallback_paths)
    ))
    fingerprint = (resolve_project_id, str(selected_count), *identities)
    if fingerprint == previous:
        return fingerprint, {"selected_count": selected_count}
    selections = []
    for clip, media_id, fallback_path in zip(clips, media_ids, fallback_paths):
        item: dict[str, Any] = {
            "media_id": media_id,
            "file_path": _clip_file_path(clip) if media_id else fallback_path,
            "resolve_project_id": resolve_project_id,
        }
        if metadata := _metadata(clip):
            item.update(metadata)
        selections.append(item)
    if selected_count == 1:
        # 예전 단일 선택 포맷도 그대로 읽을 수 있게 유지한다.
        payload = {"selected_count": 1, **selections[0]}
    else:
        payload = {"selected_count": selected_count, "selections": selections}
        if selected_count > MAX_SELECTIONS:
            payload["truncated"] = True
    return fingerprint, payload


def serialize_selection(payload: dict[str, Any]) -> str:
    """긴 UNC/한글 경로도 로컬 파이프 상한을 넘지 않게 부분 선택으로 표시한다."""
    bounded = dict(payload)
    while True:
        line = RESULT_PREFIX + json.dumps(bounded, ensure_ascii=True, separators=(",", ":"))
        if len(line) <= MAX_LINE_BYTES:
            return line
        items = bounded.get("selections")
        if isinstance(items, list) and items:
            bounded["selections"] = items[: len(items) // 2]
            bounded["truncated"] = True
        else:
            bounded = {"selected_count": payload.get("selected_count", 0), "selections": [], "truncated": True}


class UsageScan:
    def __init__(self, resolve, last=None):
        """last = 같은 프로젝트의 앞 스캔. 그 뒤 타임라인에서 뺀 것이 분명한 항목을 가린다."""
        self.resolve = resolve
        self.project_id = ""
        self.items = []
        self.used = {}  # 클립 ID → (사용 횟수, 클립, 보고 항목)
        self.unused = set()  # 사용 0 을 실제로 읽은 클립 ID
        self.unmarked = set()  # 쓰고 있는데 이름표가 없는 클립 ID
        self.held = None  # () = 읽는 도중 편집해서 견줄 수는 없지만 이 타임라인을 계속 보고 있었다
        self.sighted = False  # 놓인 항목과 앞뒤의 모양을 다 읽었는지(held 는 다음 스캔이 가져가며 비운다)
        self.blind = 0  # 다 읽은 스캔 뒤로 다 읽지 못한 스캔이 잇달아 몇 번째인지. 다 읽은 적이 없으면 3부터 센다(보통 스캔처럼 다룬다)
        self.unsure = 0.0  # 까닭 모를 감소나 타임라인 전환을 마지막으로 본 시각
        self.tab, self.moved = None, False  # 지금 타임라인과, 읽는 도중 그것이나 놓인 항목이 바뀌었는지
        self.away = False  # 읽는 도중 다른 타임라인에 다녀왔는지 — 거기 다시 놓았어도 다음 읽기에서 보이지 않는다
        last_held = None
        if last:  # 이 스캔이 실패하면 그사이 탭을 옮긴 것도 잊는다 — 앞 스캔의 기준은 한 번만 쓴다(첫 조각이 돌기 전에 버려져도).
            last_held, last.held = last.held, None
        self.steps = self._scan(last, last_held)
        self.work = 0.0

    def _project(self):
        project = self.resolve.GetProjectManager().GetCurrentProject()
        uid = _uid(project)
        if not uid.strip() or (self.project_id and uid != self.project_id) or project.IsRenderingInProgress() is not False:
            raise RuntimeError
        self.project_id = uid
        return project

    def _walk(self, project, collect):
        bins, clips = {}, {}
        pending = [("", project.GetMediaPool().GetRootFolder())]
        while pending:
            parent, folder = pending.pop()
            uid = _uid(folder)
            if not uid.strip() or uid in bins:
                raise RuntimeError
            bins[uid] = parent
            pending.extend((uid, child) for child in _strict_list(folder.GetSubFolderList))
            yield
            for clip in _strict_list(folder.GetClipList):
                clip_id = _uid(clip)
                if not clip_id.strip() or clip_id in clips:
                    raise RuntimeError
                clips[clip_id] = uid
                if collect:
                    usage = _panel_usage(clip)
                    if usage is None:
                        raise RuntimeError
                    if not usage:
                        self.unused.add(clip_id)
                    # 지금 타임라인에 놓여 있으면 쓰는 것이다. 편집 직후 사용 값이 아직 0 일 수 있다.
                    if usage or self.held and self.held[1][clip_id]:
                        mark = parse_mvhub_clip_metadata(clip.GetThirdPartyMetadata(MVHUB_METADATA_KEY))
                        path = clip.GetClipProperty("File Path")
                        if not isinstance(path, str):
                            raise RuntimeError
                        if not mark:
                            self.unmarked.add(clip_id)
                        if path or mark:
                            self.items.append({"file_path": path, **(mark or {})})
                            self.used[clip_id] = usage, clip, self.items[-1]
                yield
        return bins, clips

    def _held(self, project):
        """(지금 타임라인, 풀 클립마다 놓인 항목 수). 못 읽으면 None — 빠르게 지우기만 포기하고 스캔은 그대로 한다."""
        try:
            timeline, held = project.GetCurrentTimeline(), Counter()
            for kind in ("video", "audio"):
                for index in range(1, _count(timeline.GetTrackCount(kind)) + 1):
                    for item in _strict_list(lambda: timeline.GetItemListInTrack(kind, index)):
                        clip = item.GetMediaPoolItem()
                        held[_uid(clip) if clip else f"item:{_uid(item)}"] += 1  # 풀에 없는 항목(제목 등)은 바뀐 것을 알게 항목마다 센다
                        yield
                    yield
            return _uid(timeline), held
        except Exception:  # noqa: BLE001
            return None

    def _removed(self, last, last_held):
        """앞 스캔 뒤에 뺀 것이 분명한 항목. 하나라도 설명되지 않으면 None(기록기가 천천히 확인한다)."""
        if last_held is None or not self.held or last.tab != self.held[0]:
            return None  # 사라진 것이 없어도 그렇다 — 견줄 기준이 없던 때부터 SURE_SECONDS 를 센다
        if not self.unused.isdisjoint(self.held[1]):
            return None  # 놓여 있는데 사용이 0 이다 — 지금 읽은 사용 값을 믿을 수 없다
        # 같은 결과물의 다른 클립이 알아볼 수 없게 됐으면, 이 뒤에 뺀 클립의 결과물도 쓰는 중일 수 있다.
        if any(clip_id in self.used and self.used[clip_id][2] != row[2] for clip_id, row in last.used.items()):
            return None
        gone = {clip_id: row for clip_id, row in last.used.items() if clip_id not in self.used}
        if not gone:
            return []
        if not last_held:
            return None  # 앞 스캔 도중에 편집했다
        # 방금 다른 클립을 잘못 읽었을 때도 같다. 사용 값은 읽기 초반의 것일 수 있어 끝이 아니라 시작부터 잰다.
        if self.begun - last.unsure < SURE_SECONDS or gone.keys() - self.unused:
            return None
        before, now = last_held[1], self.held[1]
        # 새로 놓인 항목이 있으면(복합 클립으로 묶기·바꿔치기) 뺀 것인지 알 수 없다. 앞의 사용 횟수가 이 타임라인에 놓인 수와
        # 같아야 다른 타임라인이나 복합 클립에서 쓰지 않던 것이다.
        if now - before or any(before[clip_id] != row[0] for clip_id, row in gone.items()):
            return None
        recheck = time.monotonic() + RECHECK_SECONDS
        while time.monotonic() < recheck:
            yield
        if (yield from self._held(self._project())) != self.held:
            self.moved = True  # 그사이 다시 놓았을 수 있다 — 이 결과로는 느린 확인도 이어 세지 않는다
            return None
        for _, clip, _ in gone.values():
            if _panel_usage(clip) != 0:
                return None
            yield
        return [{**item, "removed": True} for _, _, item in gone.values()]

    def _scan(self, last, last_held):
        self.begun = time.monotonic()
        self.held = yield from self._held(self._project())
        self.laid = self.held[1] if self.held else None  # held 와 달리 비우지 않는다(QuickUsage)
        self.sighted = bool(self.held)
        before = yield from self._walk(self._project(), True)
        after = yield from self._walk(self._project(), False)
        if before != after:
            raise RuntimeError
        self.items.sort(key=repr)  # 순서만 다른 결과를 작업자·감시기·기록기 어디서도 다른 결과로 보지 않게
        removed = (yield from self._removed(last, last_held)) if last else None
        if self.moved:
            self.held = removed = None
        self.unsure = time.monotonic() if removed is None else last.unsure
        return {"resolve_project_id": self.project_id, "name": str(self._project().GetName() or ""), "items": self.items + (removed or [])}

    def step(self, gate):
        if not gate.acquire(GATE_SECONDS):
            raise RuntimeError
        started = time.monotonic()
        try:
            deadline = started + 0.035
            project = self._project()
            try:
                tab = _uid(project.GetCurrentTimeline())
            except Exception:  # noqa: BLE001 - 열린 타임라인이 없을 수 있다.
                tab = ""
            self.away = self.away or self.tab not in (None, tab)
            self.moved = self.moved or self.away
            self.tab = tab
            for n in range(100):
                if n and time.monotonic() >= deadline:  # 앞의 조회만으로 시간이 다 가도 한 걸음은 나아간다
                    break
                try:
                    next(self.steps)
                except StopIteration as end:
                    return end.value
        except Exception as exc:
            raise RuntimeError from exc
        finally:
            self.work += time.monotonic() - started
            gate.release()
        return None


def usage_lines(report, scan, started=0.0, finished=0.0):
    """started·finished = 읽기 시작·끝. 줄어든 결과를 지울지는 기록기가 이 간격으로 정한다."""
    header = {"complete": True, "scan": scan, "started": started, "finished": finished,
              "resolve_project_id": report["resolve_project_id"], "name": report["name"]}
    encode = lambda value: json.dumps(value, ensure_ascii=True, separators=(",", ":"))
    size = MAX_LINE_BYTES - len(USAGE_PREFIX) - len(encode(header)) - 64
    groups, used = [[]], 0
    for item in report["items"]:
        length = len(encode(item)) + 1
        if length > size:
            return []
        if used + length > size:
            groups.append([])
            used = 0
        groups[-1].append(item)
        used += length
    lines = [USAGE_PREFIX + encode({**header, "part": n, "total": len(groups), "items": items})
             for n, items in enumerate(groups, 1)]
    return lines if all(len(line) <= MAX_LINE_BYTES for line in lines) else []


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError
    return value


def timeline_shape(resolve, gate):
    """(프로젝트, 타임라인 수, 지금 타임라인, 항목 수의 트랙별 목록). 못 읽거나 렌더 중이면 None — 바뀐 근거로 쓰지 않는다."""
    try:
        if not gate.acquire(GATE_SECONDS):
            return None
        try:
            # 편집 직후의 멈춤은 이 첫 호출이 기다린다(포기하면 편집을 놓친다). 그 뒤로도 오래 걸리면 그만두고 문을 놓는다.
            project = resolve.GetProjectManager().GetCurrentProject()
            deadline = time.monotonic() + 0.1

            def read(call, *args):
                if time.monotonic() >= deadline:
                    raise TimeoutError
                return call(*args)

            if read(project.IsRenderingInProgress) is not False:
                return None
            timeline, tracks = read(project.GetCurrentTimeline), []
            for kind in ("video", "audio") if timeline else ():
                for index in range(1, _count(read(timeline.GetTrackCount, kind)) + 1):
                    tracks.append(len(_strict_list(lambda: read(timeline.GetItemListInTrack, kind, index))))
            return read(_uid, project), _count(read(project.GetTimelineCount)), read(_uid, timeline) if timeline else "", tracks
        finally:
            gate.release()
    except Exception:  # noqa: BLE001 - 보조 확인이다. 정기 스캔은 그대로 돈다.
        return None


class QuickUsage:
    """지금 타임라인에서 달라진 클립만 읽어 화면에 먼저 알린다. 기록으로 확정하는 것은 UsageScan 이다."""

    def __init__(self, resolve):
        self.resolve = resolve
        self.project = self.tab = ""
        self.tracks = {}  # (종류, 번호) → {항목 ID: (풀 클립 ID, 클립)}
        self.own = {}  # 클립 ID → (읽은 시각, 사용 횟수가 이 타임라인에 놓인 수와 같았는지)
        self.last = None
        self.marks = {}  # 방금 넣은 클립 ID → 보고 항목
        self.waiting = {}  # 뺀 것으로 보이는 클립 ID → (다시 볼 시각, 클립, 보고 항목)
        self.work = None
        self.spent = self.next = 0.0

    def step(self, gate, last):
        """문을 한 번 쥐는 동안만 읽는다. 알릴 것이 있으면 돌려준다."""
        started = time.monotonic()
        if self.work is None and started < self.next:
            return None
        try:
            ready = gate.acquire(GATE_SECONDS)
        except OSError:
            ready = False  # 문의 고장은 선택을 읽는 쪽이 판단한다
        if not ready:
            self.next = time.monotonic() + QUICK_SECONDS
            return None
        result, rest = None, 0.0
        try:
            started = time.monotonic()
            if self.work is None:
                self.work, self.spent = self._look(last), 0.0
            next(self.work)
            while time.monotonic() < started + 0.035:
                next(self.work)
        except StopIteration as end:
            self.work, result = None, end.value
        except Exception:  # noqa: BLE001 - 먼저 보여 주는 보조 읽기다. 정기 스캔은 그대로 돈다.
            self.work, rest = None, 1.0
        finally:
            gate.release()
        ended = time.monotonic()
        self.spent += ended - started
        self.next = ended + max(rest, min(1.0, max(QUICK_SECONDS, self.spent * 3)))
        return result

    def _lists(self, timeline):
        lists = {}
        for kind in ("video", "audio"):
            for index in range(1, _count(timeline.GetTrackCount(kind)) + 1):
                yield
                lists[kind, index] = _strict_list(lambda: timeline.GetItemListInTrack(kind, index))
            yield
        return lists

    def _look(self, last):
        at, manager = time.monotonic(), self.resolve.GetProjectManager()
        yield
        project = manager.GetCurrentProject()
        yield
        uid = _uid(project)
        yield
        if project.IsRenderingInProgress() is not False:
            raise RuntimeError
        if uid != self.project:
            self.__init__(self.resolve)
            self.project = uid
            return {"resolve_project_id": uid, "at": at, "items": []}  # 앞 프로젝트에서 먼저 알린 것을 버리게 한다
        self._learn(last)
        yield
        timeline = project.GetCurrentTimeline()
        yield
        tab = _uid(timeline)
        yield
        if tab != self.tab:  # 다른 타임라인은 견줄 것이 없다
            self.tab = ""
            self.tracks, self.waiting = {}, {}
        lists = yield from self._lists(timeline)
        changed = [key for key in lists.keys() | self.tracks.keys() if len(lists.get(key, ())) != len(self.tracks.get(key, ()))]
        added, gone = {}, {}
        if changed:
            before = {item_id: row for key in changed for item_id, row in self.tracks.get(key, {}).items()}
            now = {}
            for key in changed:
                if key not in lists:
                    continue
                now[key] = rows = {}
                for item in lists[key]:
                    item_id = _uid(item)
                    if item_id not in before:
                        yield
                        clip = item.GetMediaPoolItem()
                        yield
                        added[item_id] = _uid(clip) if clip else "", clip
                    rows[item_id] = before.get(item_id) or added[item_id]
                    yield
                if len(rows) != len(lists[key]):
                    raise RuntimeError
            again = yield from self._lists(timeline)
            manager = self.resolve.GetProjectManager()
            yield
            project_now = manager.GetCurrentProject()
            yield
            project_now = _uid(project_now)
            yield
            timeline_now = project.GetCurrentTimeline()
            yield
            if (project_now != uid or _uid(timeline_now) != tab
                    or {key: len(rows) for key, rows in again.items()} != {key: len(rows) for key, rows in lists.items()}):
                return None  # 읽는 도중 또 바뀌었다 — 견줄 것은 그대로 두고 다시 읽는다
            yield
            kept = {item_id for rows in now.values() for item_id in rows}
            gone = {item_id: row for item_id, row in before.items() if item_id not in kept}
            self.tracks = {key: now[key] if key in now else self.tracks.get(key, {}) for key in lists}
        if self.tab != tab:
            self.tab = tab
            return None
        placed = Counter(clip_id for rows in self.tracks.values() for clip_id, _ in rows.values())
        if added:
            self.waiting.clear()  # 묶기·바꿔치기일 수 있다 — 뺀 것은 정기 스캔이 확인한다
        if len(added) + len(gone) > MAX_SELECTIONS:
            return None
        items = []
        for clip_id, clip in dict(added.values()).items():
            if clip_id and (item := (yield from self._item(clip))):
                yield
                self.own[clip_id] = at, _panel_usage(clip) == placed[clip_id]
                self.marks[clip_id] = item
                items.append({**item, "clip": clip_id, "used": True})
            yield
        if gone and not added:
            for clip_id, clip in dict(gone.values()).items():
                if clip_id and not placed[clip_id] and self.own.get(clip_id, (0, False))[1] and _panel_usage(clip) == 0:
                    yield
                    item = yield from self._item(clip)
                    if item and not self._elsewhere(clip_id, item, last, placed):
                        self.waiting[clip_id] = time.monotonic() + RECHECK_SECONDS, clip, item
                yield
        for clip_id, (due, clip, item) in list(self.waiting.items()):
            if time.monotonic() >= due:
                del self.waiting[clip_id]
                if not placed[clip_id] and _panel_usage(clip) == 0:
                    items.append({**item, "clip": clip_id, "used": False})
                yield
        return {"resolve_project_id": uid, "at": at, "items": items} if items else None

    @staticmethod
    def _item(clip):
        try:
            mark = parse_mvhub_clip_metadata(clip.GetThirdPartyMetadata(MVHUB_METADATA_KEY))
            yield
            path = clip.GetClipProperty("File Path")
        except Exception:  # noqa: BLE001 - 풀에서 지운 클립일 수 있다.
            return None
        return {"file_path": path, **(mark or {})} if isinstance(path, str) and (path or mark) else None

    def _learn(self, last):
        """전체 읽기가 본 사용 횟수를 받아 둔다. 놓인 수보다 적으면 읽는 도중 뺀 것이라 앞서 안 것을 그대로 둔다."""
        if last is None or last is self.last:
            return
        self.last = last
        for clip_id, (usage, _, _) in last.used.items():
            if last.begun > self.own.get(clip_id, (float("-inf"),))[0] and last.laid is not None and usage >= last.laid[clip_id]:
                self.own[clip_id] = last.begun, usage == last.laid[clip_id]

    def _elsewhere(self, clip_id, item, last, placed):
        """같은 결과물의 다른 클립을 쓰고 있을 수 있는지. 놓인 클립 가운데 무엇인지 모르는 것이 있으면 그렇다고 본다."""
        if last is None or any(other and count and other not in last.used and other not in self.marks for other, count in placed.items()):
            return True
        others = [row[2] for other, row in last.used.items() if other != clip_id]
        others += [mark for other, mark in self.marks.items() if other != clip_id and placed[other]]
        return any(item.get(key) and item.get(key) == other.get(key)
                   for other in others for key in ("file_path", "generation_id", "job_id"))


class _NoGate:
    def acquire(self, wait_seconds: float = 0.0) -> bool:
        return True

    def release(self) -> None:
        pass


# 살아 있다는 신호 — 바퀴를 돌 때마다(문을 쥐지 않은 자리에서) 이 간격으로 한 줄 낸다. 부모(선택 감시)는 이 줄이 끊기면
# (= Resolve 호출이 돌아오지 않는다 — 그동안 변경 문을 쥐고 있다) 작업자를 Job 째 끝낸다. 작업자 안의 스레드로 감시하지 않는 이유:
# 네이티브 호출이 GIL 을 쥔 채 멈추면 같은 프로세스의 파이썬 스레드는 돌지 못한다(Codex 실측).
BEAT_LINE = "MVHUB_RESOLVE_BEAT"
BEAT_SECONDS = 2.0


def main(gate: Any = None) -> int:
    """gate = Resolve 변경과 겹치지 않게 쥐는 문(win_job.NamedMutex). Resolve 를 건드리는 동안만 쥔다 — 다른 프로세스(다른 허브·죽은 허브가
    남긴 변경 자식)가 Resolve 를 바꾸는 중이면 그 바퀴는 읽지 않고, 읽는 중에는 변경이 시작되지 않는다. 같은 허브의 변경은 부모가
    이 작업자를 먼저 거둔다(쥔 채 끝나면 OS 가 푼다). 쥔 채 멈추면 신호(BEAT_LINE)가 끊겨 부모가 끝낸다."""
    gate = gate or _NoGate()
    try:
        if not gate.acquire(2.0):
            return 2  # 변경이 진행 중 — 부모가 백오프 뒤 다시 띄운다
    except OSError:
        return 2
    try:
        resolve = _connect_resolve()
    except Exception:  # noqa: BLE001 - 부모가 백오프 후 새 호환 자식을 띄운다.
        return 2
    finally:
        gate.release()
    previous: tuple[str, ...] | None = None
    no_manager_count = 0
    last_change = float("-inf")
    last_beat = float("-inf")
    scan = None
    quick_usage, owed = QuickUsage(resolve), False  # owed = 빠른 읽기에 밀린 전체 읽기를 이번 바퀴에 먼저 한다
    scan_number = 0
    next_scan = time.monotonic() + 3.0
    # 정기 스캔 사이에 타임라인이 바뀌면 다음 스캔을 앞당긴다(docs/status/다빈치표시_빠르게_2026-12-22.md).
    base = basis = None  # base = 마지막 성공한 스캔이 시작할 때의 타임라인 모양, basis = 도는 스캔의 것
    last = None  # 지금 프로젝트의 마지막 성공한 스캔
    started = next_shape = quick_at = 0.0  # quick_at 전에는 앞당기지 않는다
    quick = retried = False
    opened = None  # 지금 열린 프로젝트
    locked = None  # 다른 프로세스가 문을 쥐어 못 보기 시작한 시각
    while True:
        if time.monotonic() - last_beat >= BEAT_SECONDS:
            print(BEAT_LINE, flush=True)
            last_beat = time.monotonic()
        try:
            if not gate.acquire(GATE_SECONDS if scan or last else 0.0):  # 견줄 기준이 있으면 다른 허브가 한 걸음(35ms) 읽는 것은 기다린다
                if scan is not None:
                    next_scan = time.monotonic() + max(3.0, scan.work * 10)
                    quick_at = max(quick_at, next_scan)
                    scan = None
                locked = locked or time.monotonic()
                time.sleep(max(0.5, POLL_SECONDS))  # 다른 프로세스가 Resolve 를 바꾸는 중 — 이 바퀴는 읽지 않는다
                continue
        except OSError:
            return 3
        try:
            fingerprint, payload = selected_snapshot(resolve, previous=previous)
        except Exception:  # noqa: BLE001 - 연결이 끊기면 부모가 새로 probe한다.
            return 3
        finally:
            gate.release()
        now = time.monotonic()
        if locked and now - locked >= 1.0 and last:  # 그사이의 편집을 못 봤다 — 아래의 타임라인 전환과 같다
            last.held, last.unsure = None, now
            scan_number += 1
        locked = None
        if fingerprint != previous:
            last_change = now
            print(
                serialize_selection(payload),
                flush=True,
            )
            previous = fingerprint
        if payload.get("connection_state") == "no_manager":
            no_manager_count += 1
            if no_manager_count >= 20:
                return 4
        else:
            no_manager_count = 0
        # 연결/프로젝트가 없을 때는 기존 0.5초 대기와 약 10초 재연결 허용을 보존한다.
        interval = POLL_SECONDS
        if payload.get("connection_state"):
            interval = max(0.5, interval)
        elif now - last_change >= ACTIVE_SECONDS:
            interval = max(IDLE_POLL_SECONDS, interval)
        project_id = "" if payload.get("connection_state") else fingerprint[0]
        if project_id != opened or not project_id:
            # 바꾸거나 다시 연 프로젝트는 다 열릴 틈을 두고 정기 스캔부터 한다. 앞 프로젝트의 기준은 버린다.
            next_scan = max(next_scan, now + max(3.0, scan.work * 10 if scan else 0.0))
            quick_at = max(quick_at, next_scan)
            if last:
                scan_number += 1  # 아래와 같다 — 돌아왔을 때 기다리던 확인을 이어 세지 않는다
            opened, base, last, scan = project_id, None, None, None
        elif scan is None and (now >= next_scan or scan_number and now >= next_shape):
            shape = timeline_shape(resolve, gate)
            ended = time.monotonic()
            # 편집 직후의 긴 기다림이 다음 확인까지 미루지 않게 1초를 넘기지 않는다.
            next_shape = ended + min(1.0, max(SHAPE_SECONDS, (ended - now) * 10))
            if shape and shape[0] != opened:  # 방금 다른 프로젝트로 바뀌었다 — 다음 바퀴가 새로 시작한다
                opened = shape = None
                next_scan = max(next_scan, ended + 3.0)
            if last and (not shape or base is None or shape[1:3] != base[1:3]):
                # 다른 타임라인에 다녀온 사이 옮기거나 새로 놓았을 수 있다 — 사라진 것을 뺀 것으로 보지 않는다.
                last.held, last.unsure = None, ended
            if shape and base and shape[1:3] != base[1:3]:
                scan_number += 1  # 번호를 건너뛰면 기록기도 기다리던 확인을 처음부터 다시 한다
            if shape and (base is None or (shape[1] == base[1] and shape[2] != base[2])):
                base = (*shape[:3], None) if last and base is None else shape  # 타임라인 탭만 바뀐 것은 편집이 아니다. 앞 읽기를 내내 못 봤으면 한 번 더 읽는다
            edited = bool(shape and shape != base and ended >= quick_at)
            if now >= next_scan and not shape and not retried:
                # 한 번 못 읽었다고 기준 없이 스캔하면 바로 뒤의 편집을 놓친다 — 한 번만 조금 뒤에 다시 읽는다.
                retried, next_scan, next_shape = True, ended + SHAPE_SECONDS, ended + SHAPE_SECONDS
            elif edited or now >= next_scan:
                scan = UsageScan(resolve, last)
                scan_number += 1
                started, basis, quick, retried = ended, shape, edited, False
        before, found, scanning = time.monotonic(), None, scan is not None
        if payload.get("connection_state"):  # 프로젝트가 닫혔다 — 읽던 것과 먼저 보인 표시를 버린다
            if quick_usage.project:
                found = {"resolve_project_id": "", "at": before, "items": []}
            quick_usage.__init__(resolve)
        elif not owed or not scanning:
            found = quick_usage.step(gate, last)
        if found:
            line = QUICK_PREFIX + json.dumps(found, ensure_ascii=True, separators=(",", ":"))
            if len(line) <= MAX_LINE_BYTES:
                print(line, flush=True)
        owed = scanning and quick_usage.work is None and time.monotonic() - before >= 0.015  # 한 바퀴에 이어서 읽어 선택 신호를 늦추지 않는다
        if scanning and quick_usage.work is None and not owed:
            try:
                report = scan.step(gate) if not payload.get("connection_state") else None
                done = report is not None or payload.get("connection_state")
            except Exception:
                done, report = True, None
            if report is not None and report["resolve_project_id"] != opened:
                done, report = True, None
            if done:
                ended, pause = time.monotonic(), scan.work * 3
                # 뺀 것이 분명하지 않은 감소는 3초 넘게 떨어져 한 번 더 같아야 지운다(UsageRecorder). 그 한 번만 덜 쉬고 읽는다.
                shrunk = report is not None and last is not None and len(scan.items) < len(last.items)
                rest = ended + max(3.0, pause if shrunk else scan.work * 10)
                quick_at = max(quick_at, rest if report is None else ended + pause * quick)
                # 앞당겨 읽은 결과가 그대로면 잡혀 있던 정기 스캔을 미루지 않는다 — 뺀 것의 두 번째 읽기나 늦게 바뀐 사용 값이 거기서 잡힌다.
                kept = quick and started < next_scan and report is not None and last is not None and scan.items == last.items
                next_scan = max(ended + scan.work, min(next_scan, rest)) if kept else rest  # 그래도 읽은 만큼은 쉰다
                if report is not None:
                    shape = timeline_shape(resolve, gate)
                    if not shape or shape != basis or scan.held and sum(scan.held[1].values()) != sum(shape[3]):
                        # 읽는 도중 편집했거나 그랬는지 볼 수 없다 — 놓인 항목과 사용 값이 서로 다른 때의 것일 수 있다.
                        report["items"] = scan.items  # 뺀 것으로 확인한 것도 그 뒤에 다시 놓았을 수 있다
                        if shape and basis and shape[:3] == basis[:3] and scan.held:
                            scan.held = ()
                        else:
                            scan.held, scan.unsure = None, ended
                        if shape and (shape[2] != scan.tab or basis and shape[1:3] != basis[1:3]):
                            scan.moved = scan.away = True
                        if shape and basis:
                            scan.moved = True
                        else:
                            scan.sighted = False
                        # 끝을 잇달아 못 읽을 때는 한 번만 더 읽는다. 늘 그러면 쉬지 않고 읽게 된다.
                        if not basis or shape[:3] == basis[:3] if shape else basis and (last is None or last.sighted):
                            basis = *(shape or basis)[:3], None  # 어느 모양과도 다르다 — 바로 되돌려 같아 보여도 한 번 더 읽는다
                    scan.blind = 0 if scan.sighted else last.blind + 1 if last else 3
                    doubt = scan.moved or last and (scan.tab != last.tab or scan.unmarked - last.unmarked)
                    # 처음 다 못 읽은 스캔의 결과가 앞과 같으면 보내지 않는다. 둘째 확인으로 세지도, 세던 확인을 지우지도 않는다.
                    if scan.blind == 1 and not doubt and scan.items == last.items:
                        report = None
                        scan_number -= 1
                    elif doubt or scan.blind in (1, 2):
                        if scan.blind == 2:
                            next_scan = max(next_scan, ended + 3.0)  # 다시 세기 시작했으니 다음 정기 스캔이 둘째 확인이 될 만큼 떨어뜨린다
                        scan_number += 1  # 위와 같다 — 읽는 도중이나 모양을 못 읽은 사이에 옮겼거나, 다시 놓았는지 이번에는 알 수 없다
                    base, last = basis, scan
                    if shape and shape[0] != opened:
                        opened = None  # 그새 다른 프로젝트로 바뀌었다 — 다음 바퀴가 새로 시작한다
                    for line in usage_lines(report, scan_number, started, ended) if report else ():
                        print(line, flush=True)
                    if scan.away:
                        scan_number += 1  # 다녀오기 전에 읽은 값일 수 있어 첫 번째 확인으로도 세지 않는다
                scan = None
        if scanning or quick_usage.project:
            interval = max(0.0, (POLL_SECONDS if scan else interval) - (time.monotonic() - now))
        if quick_usage.work or quick_usage.tab:
            interval = min(interval, 0.005 if quick_usage.work else max(0.005, quick_usage.next - time.monotonic()))
        time.sleep(interval)


def _exit_when_stdin_closes(stream: Any = None, leave: Any = os._exit) -> threading.Thread | None:
    """부모(허브)가 쥔 stdin 파이프가 닫히면 바로 끝낸다 — 허브가 강제 종료돼 terminate 를 못 보내도 고아로 남아 Resolve 를 계속 읽지 않게.

    선택이 안 바뀌면 stdout 에 쓰지 않아 부모가 죽은 것을 달리 알 길이 없다. 읽기 전용 자식이라 os._exit 로 끊는다(지금도 부모가 terminate 로 끊는다).
    """
    source = stream if stream is not None else getattr(sys.stdin, "buffer", None)
    if source is None:
        return None  # stdin 없이 띄운 실행 — 닫힘 신호가 없으니 감시하지 않는다(바로 끝내면 작업자가 아예 못 돈다)

    def watch() -> None:
        try:
            while source.read(4096):
                pass
        except (OSError, ValueError):
            pass
        leave(0)

    thread = threading.Thread(target=watch, name="parent-stdin-watch", daemon=True)
    thread.start()
    return thread


if __name__ == "__main__":
    _exit_when_stdin_closes()  # Resolve 연결보다 먼저 — 연결이 오래 걸리는 사이 부모가 죽어도 끝난다
    from . import win_job

    try:
        _gate: Any = win_job.resolve_mutation_gate()
    except OSError:
        raise SystemExit(2)  # 문을 만들 수 없으면 읽지 않는다 — 부모가 백오프 뒤 다시 띄운다
    raise SystemExit(main(_gate))
