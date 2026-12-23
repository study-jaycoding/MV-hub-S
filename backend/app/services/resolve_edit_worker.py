"""호환 Python에서 타임라인을 바꾸지 않고 사용 클립만 읽는다."""
from __future__ import annotations

import json
import sys
import time

from .resolve_bridge import _connect_resolve, _panel_usage, _strict_list, _uid
from .resolve_selection_worker import _metadata


RESULT_PREFIX = "MVHUB_RESOLVE_EDIT="


def _describe(clip):
    path = clip.GetClipProperty("File Path")
    return {"file_path": path if isinstance(path, str) else "", **(_metadata(clip) or {})}


def _tracks(timeline):
    for kind in ("video", "audio"):
        for index in range(1, timeline.GetTrackCount(kind) + 1):
            enabled = timeline.GetIsTrackEnabled(kind, index)
            if not isinstance(enabled, bool):
                raise RuntimeError
            for item in _strict_list(lambda: timeline.GetItemListInTrack(kind, index)):
                yield item, enabled


def _timeline_steps(connect, timeline_id):
    resolve = connect()
    manager = resolve.GetProjectManager()
    project = manager.GetCurrentProject()
    if project is None:
        return {"error": "다빈치에서 프로젝트를 열어 주세요"}
    pid = _uid(project)
    if project.IsRenderingInProgress() is not False:
        return {"error": "다빈치 렌더가 끝나면 다시 시도해 주세요"}
    timelines = {}
    for index in range(1, project.GetTimelineCount() + 1):
        timeline = project.GetTimelineByIndex(index)
        timelines[_uid(timeline)] = timeline
        yield
    current = project.GetCurrentTimeline()
    selected = timeline_id or (_uid(current) if current else next(iter(timelines), None))
    if selected not in timelines:
        return {"error": "다빈치에서 타임라인을 확인해 주세요"}
    direct, other, candidates = {}, {}, []
    compound = False
    incomplete = False
    unknown = 0
    nested = set()
    for item, track_enabled in _tracks(timelines[selected]):
        yield
        clip = item.GetMediaPoolItem()
        if clip is None:
            incomplete = True
            continue
        enabled = track_enabled and item.GetClipEnabled()
        if not isinstance(enabled, bool):
            raise RuntimeError
        uid = _uid(clip)
        if not enabled:
            other[uid] = clip
            continue
        kind = str(clip.GetClipProperty("Type") or "").lower()
        desc = _describe(clip)
        timeline_of = getattr(clip, "GetTimeline", None)
        if kind in ("timeline", "타임라인") or (not desc["file_path"] and callable(timeline_of) and timeline_of()):
            nested.add(uid)
            other[uid] = clip
        elif ("compound" in kind or "fusion" in kind or "복합" in kind or "퓨전" in kind
              or (not desc["file_path"] and not desc.get("generation_id") and _panel_usage(clip))):
            compound = True
            other[uid] = clip
        else:
            direct[uid] = desc
    try:
        # 꺼진 클립과 다른 타임라인에만 있는 클립도 Usage에 포함된다.
        for tid, timeline in timelines.items():
            if tid != selected:
                for item, _ in _tracks(timeline):
                    yield
                    clip = item.GetMediaPoolItem()
                    if clip is not None:
                        other[_uid(clip)] = clip
                    else:
                        incomplete = True
    except Exception:
        # 다른 타임라인을 다 읽지 못하면 이미 확인한 직접 사용만 허용한다.
        incomplete = True
        compound = False
    if compound:
        incomplete = True  # 복합 클립 안의 사용 여부는 추정이다.
        pending = [project.GetMediaPool().GetRootFolder()]
        seen = set()
        while pending:
            yield
            folder = pending.pop()
            uid = _uid(folder)
            if uid in seen:
                raise RuntimeError
            seen.add(uid)
            pending.extend(_strict_list(folder.GetSubFolderList))
            for clip in _strict_list(folder.GetClipList):
                yield
                cid = _uid(clip)
                if cid in direct or cid in other:
                    continue
                usage = _panel_usage(clip)
                if usage is None:
                    unknown += 1
                elif usage:
                    desc = _describe(clip)
                    if desc["file_path"] or desc.get("generation_id"):
                        candidates.append(desc)
    excluded = []
    for clip in other.values():
        yield
        try:
            excluded.append(_describe(clip))
        except Exception:
            incomplete = True
            candidates.clear()
    names = []
    for tid, timeline in timelines.items():
        yield
        names.append({"id": tid, "name": timeline.GetName()})
    result = {"resolve_project_id": pid, "timeline_id": selected, "unknown": unknown, "nested": len(nested),
              "timelines": names,
              "direct": list(direct.values()), "compound": candidates,
              "other": excluded, "incomplete": incomplete}
    end = manager.GetCurrentProject()
    if _uid(end) != pid or _uid(timelines[selected]) != selected:
        return {"error": "다빈치 프로젝트나 타임라인이 바뀌었습니다"}
    if end.IsRenderingInProgress() is not False:
        return {"error": "다빈치 렌더가 끝나면 다시 시도해 주세요"}
    return result


def read_timeline(connect, timeline_id, gate):
    # 긴 목록을 읽는 동안 선택 감시와 패널 작업에도 문을 내준다.
    steps = _timeline_steps(connect, timeline_id)
    while True:
        if not gate.acquire(8.0):
            return {"error": "다빈치가 다른 작업 중입니다. 잠시 후 다시 시도해 주세요"}
        try:
            deadline = time.monotonic() + 0.035
            for _ in range(100):
                try:
                    next(steps)
                except StopIteration as end:
                    return end.value
                if time.monotonic() >= deadline:
                    break
        finally:
            gate.release()
        time.sleep(0.008)


def main():
    from .win_job import resolve_mutation_gate

    try:
        timeline_id = json.load(sys.stdin)["timeline_id"]
        result = read_timeline(_connect_resolve, timeline_id, resolve_mutation_gate())
    except Exception:
        result = {"error": "다빈치 연결과 열린 타임라인을 확인해 주세요"}
    print(RESULT_PREFIX + json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
