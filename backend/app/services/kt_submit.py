"""KT 창에 채운 이미지·영상 요청을 KT 생성 큐에 **한 번만** 등록하고 그 작업을 따라간다. 기본 켜짐(Jay 2026-12-24) — CONTENT_HUB_KT_SUBMIT=0 이면 끔.

값과 그림의 지문이 곧 기록 파일 이름이다 — 창·허브가 여럿이거나 다시 켜도 같은 값은 한 번만 누른다.
눌렀는지·접수됐는지 모르면 '접수 모름'(unknown)으로 남기고 다시 누르지 않는다.
설계: docs/status/캔버스_KT노드_v2_2026-12-23.md
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urlsplit

from . import clean_feed_window, kt_catalog, kt_library, kt_screens, kt_window
from .atomic_io import atomic_write_text

log = logging.getLogger(__name__)

# KT 화면 코드가 큐에 등록할 때 쓰는 두 주소(2026-12-23 읽음). 모델은 본문의 target_path 로 갈린다
_ROUTES = {"/api/generation-jobs/form", "/api/generation-jobs/json"}
# 화면마다 생성 단추의 글자 — 그 화면의 판 안에서 보이는 것이 정확히 하나일 때만 누른다
_BUTTONS = {
    "seedance": r"^Seedance 생성 큐 추가$", "seedream": r"^이미지 생성 큐 추가$", "kling": r"^(🚀 )?비디오 생성$", "fal": r"^(🚀 )?비디오 생성$",
    "image-to-image": r"^(🖼\uFE0F? )?이미지 변환$", "text-to-image": r"^(✨ )?이미지 생성$",
}
_SOURCE = "mvhub-press.js"  # 누르는 식의 이름 — 브라우저가 남기는 요청의 호출 기록에서 이 이름을 찾는다
_JOBS = "/api/generation-jobs?limit=200"
ANSWER_SECONDS = 20  # 누른 뒤 KT 의 답을 기다리는 시간. 이만큼 남지 않았으면 누르지 않는다
VIDEO_ANSWER_SECONDS = 120  # shortcut: 영상을 KT 로 올리는 시간까지 넉넉히 잡은 값, 접수 모름이 나오면 실제 속도를 재서 고친다
ID = re.compile(r"[0-9a-f]{64}-[0-9]{1,4}")
_KNOWN = ("accepted", "done", "failed")  # KT 작업 번호를 확인한 기록

# 비교와 누르기를 한 번에 — 사이에 사람이나 화면이 값을 바꿀 틈이 없다
_PRESS_JS = r"""(kt => {
  // 앞서 나간 요청과 시각으로 갈리게 잠깐 멈춘다 — 이 식이 도는 동안 화면은 다른 요청을 시작하지 못한다
  const from = Date.now();
  while (Date.now() < from + 20);
  const want = %s, got = kt.read();
  if (Object.keys(got).length !== Object.keys(want).length || Object.keys(want).some(key => got[key] !== want[key])) return 'changed';
  const found = [...(kt.area()?.querySelectorAll('button') ?? [])].filter(b => /%s/.test(b.textContent.trim()) && b.checkVisibility({ checkVisibilityCSS: true }));
  if (found.length !== 1 || !kt.pressable(found[0]) || found[0].getAttribute('aria-busy') === 'true') return 'button';
  window.__mvhubPressed = true;  // 이 문서에서 눌렀다(kt_window.clear)
  found[0].click();
  return 'pressed ' + (from + 10);
})(%s)
//# sourceURL=%s
"""


def enabled() -> bool:
    return os.name == "nt" and os.environ.get("CONTENT_HUB_KT_SUBMIT", "1") != "0"


def folder(account: str) -> Path:
    # KT 창 프로필 옆 — 이 PC 의 다른 설치본이 누른 것도 함께 막는다. DB 백업에는 들어가지 않는다(옮길 자료가 아니다)
    owner = hashlib.sha256(account.strip().lower().encode("utf-8")).hexdigest()[:16]
    return clean_feed_window.profile_dir("any").parent.parent / "kt" / "attempts" / owner


def _press_code(tab: kt_window._Tab, spec: kt_window.Spec, want: dict) -> str:
    screen = kt_screens.SCREENS[spec.model]
    return _PRESS_JS % (json.dumps(want), _BUTTONS[screen.category if screen.name == "nano" else screen.name], tab.page, _SOURCE)


def _fingerprint(spec: kt_window.Spec) -> str:
    values = {**vars(spec), "prompt": kt_window.one_line_end(spec.prompt), "image": spec.image and hashlib.sha256(spec.image).hexdigest()}
    if spec.media:
        values["media"] = [(item.kind, item.sha256) for item in spec.media]
    else:
        del values["media"]
    if not values["extras"]:
        del values["extras"]  # 추가 옵션이 없던 판의 기록과 같은 지문 — 이미 등록한 요청을 다시 누르지 않게
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode("utf-8")).hexdigest()


def _patient(action):
    """Windows 는 다른 조회가 같은 기록을 읽거나 바꾸는 순간 거절한다 — 1초까지 다시 하고, 그래도 안 되면 그 오류를 낸다."""
    end = time.monotonic() + 1
    while True:
        try:
            return action()
        except PermissionError:
            if time.monotonic() >= end:
                raise
            time.sleep(0.01)


def _read(path: Path) -> dict:
    try:
        found = json.loads(_patient(lambda: path.read_text("utf-8")))
        if "context" in found:
            link = found["context"]
            if (not isinstance(link, dict) or link.get("kind") not in ("image", "video")
                    or not all(isinstance(link.get(k), str) for k in ("database", "card_id", "scene_id", "model", "prompt"))
                    or not isinstance(link.get("workspace"), dict) or not isinstance(link.get("params"), dict)
                    or type(link.get("shot_id")) is not int):
                return {"state": "unknown"}
            if found["state"] == "done":
                files = found.get("files")
                if not isinstance(files, list) or not files or not all(
                    isinstance(item, dict) and type(item.get("id")) is int and item["id"] > 0
                    and isinstance(item.get("path"), str) and item["path"].strip() for item in files
                ):
                    return {"state": "unknown"}
        if found["state"] in _KNOWN and type(found["job_id"]) is int and found["job_id"] > 0:
            return found
    except PermissionError:
        return {"state": "unknown", "denied": True}  # 못 읽었을 뿐이다 — 조회는 이것을 '접수 모름'으로 답하지 않는다
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {"state": "unknown"}  # 누르는 중에 끊긴 기록과 깨진 기록도 여기로


def _latest(home: Path, fingerprint: str) -> Optional[Path]:
    return max(home.glob(f"{fingerprint}-*.json"), key=lambda path: int(path.stem.rsplit("-", 1)[1]), default=None)


def check_unsubmitted(spec: kt_window.Spec, account: str) -> None:
    if _latest(folder(account), _fingerprint(spec)):
        raise kt_window.KtFillError("이미 보낸 요청 · KT 화면 확인 필요")


def _jobs() -> list[dict]:
    try:
        found = kt_catalog.get(_JOBS)
        jobs = [*found["jobs"], *found["recent_terminal_jobs"]]
        if all(type(job["id"]) is int for job in jobs):
            return jobs
    except (KeyError, TypeError):
        pass
    raise kt_window.KtFillError("KT 작업 목록을 못 읽음")


def submit(spec: kt_window.Spec, account: str, recheck: Callable[[], None], again: str = "", *, extra: tuple[str, ...] = (),
           context: Optional[dict] = None, check_account: Optional[Callable[[], None]] = None) -> dict:
    """KtFillError·recheck 의 예외 = 누르지 않았다. 그 밖에는 기록을 돌려준다(existing = 이번에 누르지 않은 앞 기록).

    again = 사람이 '한 번 더'를 승인한 앞 기록 번호. 그 기록이 이 값의 마지막이고 KT 작업 번호가 있을 때만 다음 번호로 누른다.
    다른 값의 기록 번호면(그림 파일이 바뀐 경우) 없는 것으로 본다. 이 값의 번호인데 기록이 없으면 누르지 않는다.
    """
    home, fingerprint = folder(account), _fingerprint(spec)
    home.mkdir(parents=True, exist_ok=True)
    busy = kt_window.KtBusy  # 화면은 이것만 저절로 다시 보낸다

    def next_path() -> tuple[Path, bool]:
        """(이번에 만들 기록, False) 또는 (막는 앞 기록, True)"""
        latest = _latest(home, fingerprint)
        if not latest and again.startswith(fingerprint):
            raise kt_window.KtFillError("앞 요청 기록을 못 찾음")
        if latest and not (latest.stem == again and _read(latest)["state"] in _KNOWN):
            return latest, True
        return home / f"{fingerprint}-{int(latest.stem.rsplit('-', 1)[1]) + 1 if latest else 1}.json", False

    def show(path: Path, *, in_window: bool = False) -> dict:
        record = _read(path)
        if not in_window and record["state"] == "unknown" and kt_window.busy():
            raise busy("다른 KT 입력이 진행 중")
        return {"id": path.stem, "existing": True, **_public(record)}

    path, taken = next_path()
    if taken:
        return show(path)
    if kt_window.busy():
        raise kt_window.KtBusy("다른 KT 입력이 진행 중")
    library = None
    if kt_window.library_media(spec):
        kt_catalog.check(spec)

        busy = kt_window.KtFillError  # 보관함에 올린 뒤에는 저절로 다시 보내 또 올리지 않게

        def before_upload():
            (check_account or recheck)()
            if next_path()[1]:
                raise kt_window.KtFillError("이미 보낸 요청 · KT 화면 확인 필요")

        try:
            library = kt_library.prepare(spec, before_upload)
        except kt_window.KtFillError:
            path, taken = next_path()
            if taken:
                return show(path)
            raise
        recheck()
        path, taken = next_path()
        if taken:
            return show(path)
    wait = VIDEO_ANSWER_SECONDS if any(item.kind == "video" for item in spec.media) else ANSWER_SECONDS
    out: dict = {}  # 채워져 있으면 눌렀거나(눌렀을 수 있거나) 앞 기록을 찾은 것

    def press(tab: kt_window._Tab, want: dict) -> None:
        tab.heard = []
        tab.send("Network.enable", maxPostDataSize=1)
        # 요청마다 어떤 동작에서 나왔는지 끝까지 남기게 한다(기다린 뒤 보내는 요청도)
        tab.send("Runtime.enable")
        tab.send("Runtime.setMaxCallStackSizeToCapture", size=200)
        tab.send("Debugger.enable")
        tab.send("Debugger.setAsyncCallStackDepth", maxDepth=32)
        newest = max((job["id"] for job in _jobs()), default=0)
        if library:
            kt_library.verify(spec, library)
        if tab.left() < wait + 2:
            raise kt_window.KtFillError("KT 화면이 느려 멈춤")
        recheck()
        if _asked(tab):
            raise kt_window.KtFillError("KT 화면에서 다른 요청이 진행 중")
        path, taken = next_path()
        if taken:
            out.update(show(path, in_window=True))
            return
        try:
            with open(path, "x", encoding="utf-8") as file:  # 있으면 실패 — 여러 곳에서 동시에 눌러도 하나만 지나간다
                file.write('{"state": "submitting"}')
                file.flush()
                os.fsync(file.fileno())
        except FileExistsError:
            out.update(show(path, in_window=True))
            return
        try:
            recheck()  # 예약하는 사이 계정이 바뀌었을 수 있다
            code = _press_code(tab, spec, want)
            if tab.left() < wait + 2:  # 팀 권한 확인 뒤에도 접수 답을 기다릴 시간이 필요하다
                raise kt_window.KtFillError("KT 화면이 느려 멈춤")
        except Exception:
            path.unlink()
            raise
        end = time.monotonic() + wait
        try:
            pressed = tab.run(code)
        except kt_window.KtNotPressed:
            path.unlink()
            raise
        except Exception as error:  # 눌렸을 수도 있다 — 기록을 남겨 다시 누르지 않는다
            log.warning("KT 생성 요청 확인 못함: %s", type(error).__name__)
            pressed = None
        if pressed in ("changed", "button"):
            path.unlink()
            raise kt_window.KtFillError("누르기 직전에 KT 화면이 바뀜" if pressed == "changed" else "KT의 생성 단추를 누를 수 없음")
        out.update(id=path.stem, existing=False, state="unknown")
        if not pressed:
            return
        try:
            job = _accepted(tab, spec, newest, end, int(pressed.split()[1]))
            if job is not None:
                record = {"state": "accepted", "job_id": job}
                _patient(lambda: atomic_write_text(path, json.dumps({**record, **({"context": context} if context else {})})))
                out.update(record)
        except Exception as error:
            log.warning("KT 접수 확인 못함: %s", type(error).__name__)
        if out["state"] == "accepted":
            try:
                kt_window.clear(tab)
            except Exception as error:  # 접수는 이미 기록했다 — 못 비운 탭은 남기고 다음 요청이 새 탭을 연다
                log.warning("KT 탭을 비우지 못함: %s", type(error).__name__)

    try:
        kt_window.fill(spec, account, then=press, extra=extra, library=library)
    except kt_window.KtFillError as error:
        if not out:
            if isinstance(error, kt_window.KtBusy):
                raise busy(str(error)) from None
            raise  # 누른 뒤 창 연결을 닫다 난 오류는 결과를 바꾸지 않는다
    return out


def _ours(initiator: dict) -> bool:
    """우리가 누른 식에서 이어진 요청인가. 기록이 끊겼으면 아니라고 본다(접수 모름)."""
    stack = initiator.get("stack")
    while stack:
        if any(frame.get("url") == _SOURCE for frame in stack.get("callFrames", [])):
            return True
        stack = stack.get("parent")
    return False


def _asked(tab: kt_window._Tab) -> dict[str, list]:
    """지켜보기 시작한 뒤 이 탭이 보낸 등록 요청 — {요청: [보낸 시각(ms), 답 상태, 끝남, 우리가 누른 것]}"""
    tab.send("Runtime.evaluate", expression="0")  # 그사이 온 알림을 받는다
    asked: dict[str, list] = {}
    for name, event in tab.heard:
        if name == "Network.requestWillBeSent":
            url = urlsplit(event["request"]["url"])
            if event["request"]["method"] == "POST" and f"{url.scheme}://{url.netloc}" == kt_window.KT_ORIGIN and url.path in _ROUTES:
                asked[event["requestId"]] = [event["wallTime"] * 1000, None, False, _ours(event["initiator"])]
        elif event.get("requestId") in asked:
            if name == "Network.responseReceived":
                asked[event["requestId"]][1] = event["response"]["status"]
            elif name == "Network.loadingFinished":
                asked[event["requestId"]][2] = True
    return asked


def _accepted(tab: kt_window._Tab, spec: kt_window.Spec, newest: int, end: float, pressed_at: int) -> Optional[int]:
    """누른 뒤 이 탭이 보낸 등록 요청 하나와 그 답의 번호가 KT 작업 목록과 맞을 때만 번호를 준다. 하나라도 애매하면 None."""
    while True:
        asked = _asked(tab)
        if len(asked) > 1 or time.monotonic() >= end:
            return None
        if asked and all(finished for _at, _status, finished, _mine in asked.values()):
            break
        time.sleep(0.2)
    (request, (sent_at, status, _finished, mine)), = asked.items()
    if not mine or sent_at < pressed_at or not status or not 200 <= status < 300:
        return None
    answer = tab.send("Network.getResponseBody", requestId=request)
    if answer.get("base64Encoded"):
        return None
    body = json.loads(answer["body"])
    # 화면 코드는 답의 id 를 쓴다. 실제 답은 아직 본 적이 없다 — 번호로 보이는 값을 모으되, 작업 목록에서 확인된 하나만 쓴다
    parts = [part for part in (body, body.get("job")) if isinstance(part, dict)]
    named = {part.get(key) for part in parts for key in ("id", "job_id", "generation_job_id") if type(part.get(key)) is int}
    if len(named) != 1:
        return None
    job_type = kt_screens.SCREENS[spec.model].category
    shot = int(spec.url.rsplit("/", 1)[1])
    while True:
        mine = [job["id"] for job in _jobs() if job["id"] in named and job["id"] > newest
                and (job.get("shot_id"), job.get("model_id"), job.get("job_type")) == (shot, spec.model, job_type)]
        alone = len(_asked(tab)) == 1  # 확인하는 사이 등록 요청이 더 나갔으면 어느 것인지 모른다
        if not alone or time.monotonic() >= end:
            return None
        if mine:
            return mine[0]
        time.sleep(0.3)


def _public(record: dict) -> dict:
    return {key: record[key] for key in ("state", "job_id") if key in record}


def _results(job: dict, context: dict) -> list[dict]:
    raw = job["result_json"]
    items = [raw] if isinstance(raw, dict) else raw
    if len(set(job["result_version_ids"])) != len(items):
        return []
    # 모델은 작업에서만 본다 — 결과에는 꼬리 없는 이름이 온다(작업 gemini-nano-banana-3:i2i, 결과 gemini-nano-banana-3, 실제 KT 2026-12-23)
    if job.get("model_id", context["model"]) != context["model"] or any(
            item.get("shot_id", context["shot_id"]) != context["shot_id"] for item in [job, *items]):
        return []
    files = []
    for item in items:
        path = item.get("file_path")
        if item.get("file_type") != context["kind"] or not isinstance(path, str) or not path.strip() or "://" in path:
            return []
        files.append({"id": item["id"], "path": path})
    return files


def _job(number):
    answer = kt_catalog.get(f"/api/generation-jobs/{number}")
    job = answer.get("job", answer) if isinstance(answer, dict) else {}
    if not isinstance(job, dict) or type(job.get("id")) is not int or job["id"] != number:
        return {}
    return job


def elapsed_seconds(job):
    try:
        timestamps = job["started_at"], job["finished_at"]
        if not all(isinstance(value, str) and len(value) > 10 and value[10] in "T " for value in timestamps):
            return None
        start, end = map(datetime.fromisoformat, timestamps)
        seconds = (end - start).total_seconds()
        return seconds if seconds >= 0 else None
    except (KeyError, TypeError, ValueError, OverflowError):
        return None


def look(account: str, attempt: str, *, register=None, resume=False) -> Optional[dict]:
    """새 접수는 번호로 묻고, 완료 응답을 먼저 보존한다. 등록 전 종료돼도 다시 이을 수 있다."""
    path = folder(account) / f"{attempt}.json"
    if not ID.fullmatch(attempt) or not path.exists():
        return None
    record = _read(path)
    if record.get("denied"):
        raise PermissionError("KT 접수 기록을 못 읽음")  # 화면은 오류면 다시 묻고, '접수 모름'이면 더 묻지 않는다
    context = record.get("context")
    if record["state"] == "accepted":
        number, job = record["job_id"], {}
        try:
            if context:
                job = _job(number)
            else:  # 옛 접수는 작업 공간·주인을 추측해 등록하지 않는다
                job = next((job for job in _jobs() if job["id"] == number), {})
            state = _outcome(job, number)
            if context and state == "done":
                files = _results(job, context)
                if files:
                    record["files"] = files
                    seconds = elapsed_seconds(job)
                    if seconds is not None:
                        record["elapsed_seconds"] = seconds
                else:
                    state = None
        except kt_catalog.Offline:
            if resume:
                raise
            state = None
        except (kt_window.KtFillError, KeyError, TypeError):
            state = None
        if state:
            def settle() -> dict:
                now = json.loads(path.read_text("utf-8"))
                if now["state"] != "accepted":
                    return now  # 기다리는 사이 다른 조회가 끝냈다 — 그 판정을 덮지 않는다
                atomic_write_text(path, json.dumps({**record, "state": state}))
                return {**record, "state": state}

            record = _patient(settle)
    reply = {"id": attempt, "existing": True, **_public(record)}
    if record["state"] == "accepted" and job.get("status") in (None, "succeeded"):
        reply["unasked"] = True  # 답을 못 받았거나 끝났는데 결과 정보가 덜 왔다 — 도는 것을 본 것이 아니다
    if register and context and record["state"] == "done":
        reply["gen_ids"] = register(attempt, record)
    return reply


def _outcome(job: dict, number: int) -> Optional[str]:
    if job.get("status") in ("failed", "cancelled"):
        return "failed"
    if job.get("status") != "succeeded":
        return None
    try:
        results = job["result_json"]
        results = [results] if isinstance(results, dict) else results  # 영상은 목록이 아니라 하나로 온다(2026-12-23 읽음)
        jobs, ids = [item["generation_params"]["generation_job_id"] for item in results], job["result_version_ids"]
        exact = all(type(one) is int and one > 0 for one in [*jobs, *ids, *(item["id"] for item in results)])  # True 는 1 이 아니다
        return "done" if exact and jobs and set(jobs) == {number} and [item["id"] for item in results] == ids else None
    except (KeyError, TypeError):
        return None
