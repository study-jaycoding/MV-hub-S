"""KT 창에 채운 이미지·영상 요청을 KT 생성 큐에 **한 번만** 등록하고 그 작업을 따라간다. 기본 꺼짐(CONTENT_HUB_KT_SUBMIT=1 일 때만).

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
from dataclasses import asdict
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urlsplit

from . import clean_feed_window, kt_catalog, kt_screens, kt_window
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
  found[0].click();
  return 'pressed ' + (from + 10);
})(%s)
//# sourceURL=%s
"""


def enabled() -> bool:
    return os.name == "nt" and os.environ.get("CONTENT_HUB_KT_SUBMIT") == "1"


def folder(account: str) -> Path:
    # KT 창 프로필 옆 — 이 PC 의 다른 설치본이 누른 것도 함께 막는다. DB 백업에는 들어가지 않는다(옮길 자료가 아니다)
    owner = hashlib.sha256(account.encode("utf-8")).hexdigest()[:16]
    return clean_feed_window.profile_dir("any").parent.parent / "kt" / "attempts" / owner


def _press_code(tab: kt_window._Tab, spec: kt_window.Spec, want: dict) -> str:
    screen = kt_screens.SCREENS[spec.model]
    return _PRESS_JS % (json.dumps(want), _BUTTONS[screen.category if screen.name == "nano" else screen.name], tab.page, _SOURCE)


def _fingerprint(spec: kt_window.Spec) -> str:
    values = {**asdict(spec), "prompt": kt_window.one_line_end(spec.prompt), "image": spec.image and hashlib.sha256(spec.image).hexdigest()}
    if not values["extras"]:
        del values["extras"]  # 추가 옵션이 없던 판의 기록과 같은 지문 — 이미 등록한 요청을 다시 누르지 않게
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode("utf-8")).hexdigest()


def _read(path: Path) -> dict:
    try:
        found = json.loads(path.read_text("utf-8"))
        if found["state"] in _KNOWN and type(found["job_id"]) is int and found["job_id"] > 0:
            return {"state": found["state"], "job_id": found["job_id"]}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {"state": "unknown"}  # 누르는 중에 끊긴 기록과 깨진 기록도 여기로


def _latest(home: Path, fingerprint: str) -> Optional[Path]:
    return max(home.glob(f"{fingerprint}-*.json"), key=lambda path: int(path.stem.rsplit("-", 1)[1]), default=None)


def _jobs() -> list[dict]:
    try:
        found = kt_catalog.get(_JOBS)
        jobs = [*found["jobs"], *found["recent_terminal_jobs"]]
        if all(type(job["id"]) is int for job in jobs):
            return jobs
    except (KeyError, TypeError):
        pass
    raise kt_window.KtFillError("KT 작업 목록을 못 읽음")


def submit(spec: kt_window.Spec, account: str, recheck: Callable[[], None], again: str = "", *, extra: tuple[str, ...] = ()) -> dict:
    """KtFillError·recheck 의 예외 = 누르지 않았다. 그 밖에는 기록을 돌려준다(existing = 이번에 누르지 않은 앞 기록).

    again = 사람이 '한 번 더'를 승인한 앞 기록 번호. 그 기록이 이 값의 마지막이고 KT 작업 번호가 있을 때만 다음 번호로 누른다.
    다른 값의 기록 번호면(그림 파일이 바뀐 경우) 없는 것으로 본다. 이 값의 번호인데 기록이 없으면 누르지 않는다.
    """
    home, fingerprint = folder(account), _fingerprint(spec)
    home.mkdir(parents=True, exist_ok=True)

    def next_path() -> tuple[Path, bool]:
        """(이번에 만들 기록, False) 또는 (막는 앞 기록, True)"""
        latest = _latest(home, fingerprint)
        if not latest and again.startswith(fingerprint):
            raise kt_window.KtFillError("앞 요청 기록을 못 찾음")
        if latest and not (latest.stem == again and _read(latest)["state"] in _KNOWN):
            return latest, True
        return home / f"{fingerprint}-{int(latest.stem.rsplit('-', 1)[1]) + 1 if latest else 1}.json", False

    def show(path: Path) -> dict:
        return {"id": path.stem, "existing": True, **_read(path)}

    if kt_window.busy():
        raise kt_window.KtBusy("다른 KT 입력이 진행 중")
    path, taken = next_path()
    if taken:
        return show(path)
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
        if tab.left() < ANSWER_SECONDS + 2:
            raise kt_window.KtFillError("KT 화면이 느려 멈춤")
        recheck()
        if _asked(tab):
            raise kt_window.KtFillError("KT 화면에서 다른 요청이 진행 중")
        path, taken = next_path()
        if taken:
            out.update(show(path))
            return
        try:
            with open(path, "x", encoding="utf-8") as file:  # 있으면 실패 — 여러 곳에서 동시에 눌러도 하나만 지나간다
                file.write('{"state": "submitting"}')
                file.flush()
                os.fsync(file.fileno())
        except FileExistsError:
            out.update(show(path))
            return
        try:
            recheck()  # 예약하는 사이 계정이 바뀌었을 수 있다
        except Exception:
            path.unlink()
            raise
        end = time.monotonic() + ANSWER_SECONDS
        try:
            pressed = tab.run(_press_code(tab, spec, want))
        except kt_window.KtMoved:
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
                atomic_write_text(path, json.dumps(record))
                out.update(record)
        except Exception as error:
            log.warning("KT 접수 확인 못함: %s", type(error).__name__)

    try:
        kt_window.fill(spec, account, then=press, extra=extra)
    except kt_window.KtFillError:
        if not out:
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


def look(account: str, attempt: str) -> Optional[dict]:
    """기록의 지금 상태. KT 에는 묻기만 한다. 없는 번호면 None."""
    path = folder(account) / f"{attempt}.json"
    if not ID.fullmatch(attempt) or not path.exists():
        return None
    record = _read(path)
    if record["state"] == "accepted":
        try:
            job = next((job for job in _jobs() if job["id"] == record["job_id"]), {})
            state = _outcome(job, record["job_id"])
        except kt_window.KtFillError:
            state = None  # 이번에 못 읽었을 뿐이다 — 접수된 것은 그대로다
        if state:
            record["state"] = state
            atomic_write_text(path, json.dumps(record))  # KT 목록에서 밀려나도 남게
    return {"id": attempt, "existing": True, **record}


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
