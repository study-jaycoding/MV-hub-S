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
MAX_SELECTIONS = 200
MAX_LINE_BYTES = 900 * 1024
ACTIVE_SECONDS = 3.0
IDLE_POLL_SECONDS = 0.25
SHAPE_SECONDS = 0.25  # 타임라인이 바뀌었는지 가볍게 보는 가장 짧은 간격
GATE_SECONDS = 0.1  # 스캔 중 문을 기다리는 시간 — 같은 PC 의 다른 허브가 잠깐(40ms 안팎) 읽는 것 때문에 스캔을 버리지 않게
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
    def __init__(self, resolve):
        self.resolve = resolve
        self.project_id = ""
        self.items = []
        self.steps = self._scan()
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
                    if usage:
                        mark = parse_mvhub_clip_metadata(clip.GetThirdPartyMetadata(MVHUB_METADATA_KEY))
                        path = clip.GetClipProperty("File Path")
                        if not isinstance(path, str):
                            raise RuntimeError
                        if path or mark:
                            self.items.append({"file_path": path, **(mark or {})})
                yield
        return bins, clips

    def _scan(self):
        before = yield from self._walk(self._project(), True)
        after = yield from self._walk(self._project(), False)
        if before != after:
            raise RuntimeError
        return {"resolve_project_id": self.project_id, "name": str(self._project().GetName() or ""), "items": self.items}

    def step(self, gate):
        if not gate.acquire(GATE_SECONDS):
            raise RuntimeError
        started = time.monotonic()
        try:
            deadline = started + 0.035
            self._project()
            for _ in range(100):
                if time.monotonic() >= deadline:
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
    scan_number = 0
    next_scan = time.monotonic() + 3.0
    # 정기 스캔 사이에 타임라인이 바뀌면 다음 스캔을 앞당긴다(docs/status/다빈치표시_빠르게_2026-12-22.md).
    base = basis = None  # base = 마지막 성공한 스캔이 시작할 때의 타임라인 모양, basis = 도는 스캔의 것
    last = None  # 지금 프로젝트의 마지막 결과
    started = next_shape = quick_at = 0.0  # quick_at 전에는 앞당기지 않는다
    quick = retried = False
    opened = None  # 지금 열린 프로젝트
    while True:
        if time.monotonic() - last_beat >= BEAT_SECONDS:
            print(BEAT_LINE, flush=True)
            last_beat = time.monotonic()
        try:
            if not gate.acquire(0.0 if scan is None else GATE_SECONDS):
                if scan is not None:
                    next_scan = quick_at = time.monotonic() + max(3.0, scan.work * 10)
                    scan = None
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
            next_scan = quick_at = max(next_scan, now + max(3.0, scan.work * 10 if scan else 0.0))
            opened, base, last, scan = project_id, None, None, None
        elif scan is None and (now >= next_scan or scan_number and now >= next_shape):
            shape = timeline_shape(resolve, gate)
            ended = time.monotonic()
            # 편집 직후의 긴 기다림이 다음 확인까지 미루지 않게 1초를 넘기지 않는다.
            next_shape = ended + min(1.0, max(SHAPE_SECONDS, (ended - now) * 10))
            if shape and shape[0] != opened:  # 방금 다른 프로젝트로 바뀌었다 — 다음 바퀴가 새로 시작한다
                opened = shape = None
                next_scan = max(next_scan, ended + 3.0)
            if shape and (base is None or (shape[1] == base[1] and shape[2] != base[2])):
                base = shape  # 타임라인 탭만 바뀐 것은 편집이 아니다
            edited = bool(shape and shape != base and ended >= quick_at)
            if now >= next_scan and not shape and not retried:
                # 한 번 못 읽었다고 기준 없이 스캔하면 바로 뒤의 편집을 놓친다 — 한 번만 조금 뒤에 다시 읽는다.
                retried, next_scan, next_shape = True, ended + SHAPE_SECONDS, ended + SHAPE_SECONDS
            elif edited or now >= next_scan:
                scan = UsageScan(resolve)
                scan_number += 1
                started, basis, quick, retried = ended, shape, edited, False
        if scan is not None:
            try:
                report = scan.step(gate) if not payload.get("connection_state") else None
                done = report is not None or payload.get("connection_state")
            except Exception:
                done, report = True, None
            if report is not None and report["resolve_project_id"] != opened:
                done, report = True, None
            if done:
                ended, pause = time.monotonic(), scan.work * 3
                # 줄어든 결과는 3초 넘게 떨어져 한 번 더 같아야 지운다(UsageRecorder). 그 한 번만 덜 쉬고 읽는다.
                shrunk = report is not None and last is not None and len(report["items"]) < len(last)
                rest = ended + max(3.0, pause if shrunk else scan.work * 10)
                quick_at = rest if report is None else ended + pause * quick
                # 앞당겨 읽은 결과가 그대로면 잡혀 있던 정기 스캔을 미루지 않는다 — 뺀 것의 두 번째 읽기나 늦게 바뀐 사용 값이 거기서 잡힌다.
                kept = quick and started < next_scan and report is not None and report["items"] == last
                next_scan = max(quick_at, min(next_scan, rest)) if kept else rest
                scan = None
                if report is not None:
                    base, last = basis, report["items"]
                    for line in usage_lines(report, scan_number, started, ended):
                        print(line, flush=True)
            interval = max(0.0, (POLL_SECONDS if scan else interval) - (time.monotonic() - now))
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
