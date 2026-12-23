"""호환 Python에서 타임라인을 바꾸지 않고 사용 클립만 읽는다."""
from __future__ import annotations

import json
import sys
import time

from .resolve_bridge import (MVHUB_METADATA_KEY, _connect_resolve, _panel_usage, _strict_list, _uid,
                             parse_mvhub_clip_metadata)


RESULT_PREFIX = "MVHUB_RESOLVE_EDIT="


def _describe(clip):
    path = clip.GetClipProperty("File Path")
    if not isinstance(path, str):
        raise RuntimeError
    getter = getattr(clip, "GetThirdPartyMetadata", None)
    raw = getter(MVHUB_METADATA_KEY) if callable(getter) else None
    return {"file_path": path, "clip_name": str(clip.GetClipProperty("Clip Name") or ""),
            "marked": bool(raw), **(parse_mvhub_clip_metadata(raw) or {})}


def _kind(clip, desc):
    kind = str(clip.GetClipProperty("Type") or "").lower()
    timeline_of = getattr(clip, "GetTimeline", None)
    if kind in ("timeline", "타임라인") or (not desc["file_path"] and callable(timeline_of) and timeline_of()):
        return "timeline"
    if any(label in kind for label in ("title", "generator", "제목", "타이틀", "생성기")):
        return "source"
    if ("compound" in kind or "fusion" in kind or "복합" in kind or "퓨전" in kind
            or (kind in ("", "?") and not desc["file_path"] and not desc["marked"] and _panel_usage(clip))):
        return "compound"
    return "source"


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
    timeline_count = project.GetTimelineCount()
    for index in range(1, timeline_count + 1):
        timeline = project.GetTimelineByIndex(index)
        uid = _uid(timeline)
        if uid in timelines:
            raise RuntimeError
        timelines[uid] = timeline
        yield
    current = project.GetCurrentTimeline()
    selected = timeline_id or (_uid(current) if current else next(iter(timelines), None))
    if selected not in timelines:
        return {"error": "다빈치에서 타임라인을 확인해 주세요"}
    direct, other, candidates, pool_only = {}, {}, [], []
    compound = selected_compound = incomplete = False
    nested = set()
    for tid in [selected, *(key for key in timelines if key != selected)]:
        try:
            for item, track_enabled in _tracks(timelines[tid]):
                yield
                clip = item.GetMediaPoolItem()
                if clip is None:  # 제목·생성기에는 원본 클립이 없다.
                    continue
                enabled = tid == selected and track_enabled and item.GetClipEnabled()
                if not isinstance(enabled, bool):
                    raise RuntimeError
                uid = _uid(clip)
                desc = _describe(clip)
                kind = _kind(clip, desc)
                if kind == "compound":
                    compound = True
                    selected_compound |= enabled
                elif kind == "timeline" and enabled:
                    nested.add(uid)  # 안쪽 타임라인도 아래와 같은 방법으로 직접 읽는다.
                if enabled and kind == "source":
                    direct[uid] = desc
                else:
                    other[uid] = desc
        except Exception:
            if tid == selected:
                raise
            incomplete = True
            break

    # 어느 트랙에서든 복합 클립이 보이면 풀에만 남은 원본도 보호한다.
    # 선택한 타임라인에 있는 복합 클립의 Usage 양수만 수동 지정 대상으로 보여 준다.
    if compound and not incomplete:
        try:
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
                    desc = _describe(clip)
                    if selected_compound and _panel_usage(clip) and (desc["file_path"] or desc.get("generation_id")):
                        candidates.append(desc)
                    else:
                        pool_only.append(desc)
        except Exception:
            incomplete = True
            candidates.clear()
            pool_only.clear()
    names = []
    for tid, timeline in timelines.items():
        yield
        names.append({"id": tid, "name": timeline.GetName()})
    result = {"resolve_project_id": pid, "timeline_id": selected, "nested": len(nested),
              "timelines": names,
              "direct": list(direct.values()), "compound": candidates,
              "other": list(other.values()), "pool_only": pool_only, "incomplete": incomplete}
    end = manager.GetCurrentProject()
    if _uid(end) != pid or _uid(timelines[selected]) != selected or end.GetTimelineCount() != timeline_count:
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
