"""캔버스 KT 노드의 'KT 입력' — 계정마다 하나인 전용 크롬 창에 KT 샷 화면을 열고 모델에 맞는 칸을 채운다. 윈도우 전용.

모델마다 쓰는 화면은 services/kt_screens 에 있다(설계: docs/status/캔버스_KT노드_v2_2026-12-23.md).
★이 파일은 생성 단추를 찾지도 누르지도 않는다(Jay 2026-12-23). 최종 확인을 거친 큐 등록만 services/kt_submit 이 then 으로 이어서 누른다.
칸을 못 찾거나 다시 읽은 값이 다르면 추측하지 않고 실패한다. 설계: docs/status/캔버스_KT입력_2026-12-23.md
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import socket
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import BinaryIO, Callable, Optional, Union

from websockets.exceptions import WebSocketException
from websockets.sync.client import connect

from .upload_limits import copy_stream_limited
from . import clean_feed_window, kt_screens

log = logging.getLogger(__name__)

KT_ORIGIN = "http://10.44.12.1:8080"
TOTAL_SECONDS = 75.0  # 창 띄우기부터 마지막 확인까지
IMAGE_CHUNK = 3 * 1024 * 1024  # 그림을 화면에 나눠 싣는 크기
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
_lock = threading.Lock()  # 작업 스레드가 끝까지 쥔다 — 화면이 기다리기를 그만둬도 두 작업이 한 탭을 만지지 않는다


class KtFillError(Exception):
    """사람에게 그대로 보일 실패 사유."""


class KtBusy(KtFillError):
    pass


class KtNotPressed(KtFillError):
    """명령을 보내기 전에 멈췄거나 화면에서 누르지 않았음이 확실하다."""


class KtMoved(KtNotPressed):
    """그 샷 화면이 아니어서 화면에서 아무것도 하지 않았다."""


def one_line_end(text: str) -> str:
    """KT 에 넣는 줄바꿈으로 맞춘다."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def busy() -> bool:
    return _lock.locked()


@dataclass(frozen=True)
class Media:
    kind: str
    ext: str
    sha256: str
    file: BinaryIO


@dataclass(frozen=True)
class KtFill:
    url: str
    model: str
    ratio: str
    duration: int
    resolution: str
    prompt: str
    image_role: str
    image: Optional[bytes] = None
    image_ext: str = "png"
    extras: dict[str, str] = field(default_factory=dict)  # 기본값이 아닌 추가 옵션만(kt_screens.EXTRAS)
    media: tuple[Media, ...] = ()


@dataclass(frozen=True)
class KtImageFill:
    url: str
    model: str
    ratio: str
    resolution: str
    format: str
    background: str
    prompt: str
    image: Optional[bytes] = None
    image_ext: str = "png"
    extras: dict[str, str] = field(default_factory=dict)  # 기본값이 아닌 추가 옵션만(kt_screens.EXTRAS)
    media: tuple[Media, ...] = ()


Spec = Union[KtFill, KtImageFill]


@dataclass(frozen=True)
class Library:
    project: str
    group: str
    ids: tuple[str, ...]


def library_media(spec: Spec) -> tuple[Media, ...]:
    if kt_screens.SCREENS[spec.model].name != "seedance":
        return ()
    if sum(item.kind == "image" for item in spec.media) > 1:
        return spec.media
    return tuple(item for item in spec.media if item.kind == "video")


def profile_dir(browser: str, account: str) -> Path:
    # MV 계정마다 다른 창 — 앞 계정의 KT 화면에 다음 계정의 값이 들어가지 않게
    owner = hashlib.sha1(account.encode("utf-8")).hexdigest()[:10]
    feed = clean_feed_window.profile_dir(browser)
    return feed.parent.parent / "kt" / f"{feed.name}-{owner}"


class _Tab:
    """브라우저 연결 하나와 그 안의 KT 탭 하나. 모든 기다림은 deadline 안에서 끝난다."""

    def __init__(self, ws, deadline: float, url: str = "", page: str = kt_screens.SEEDANCE_JS):
        self.ws, self.deadline, self.url, self.page, self.session, self._id = ws, deadline, url, page, None, 0
        self.heard: Optional[list] = None  # 목록이면 KT 화면의 통신 알림을 모은다

    def left(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise KtFillError("KT 화면이 제때 응답하지 않음")
        return left

    def _post(self, method: str, params: dict) -> int:
        try:
            self.left()
        except KtFillError as exc:
            raise KtNotPressed(str(exc)) from None
        self._id += 1
        message = {"id": self._id, "method": method, "params": params}
        if self.session:
            message["sessionId"] = self.session
        self.ws.send(json.dumps(message))
        return self._id

    def send(self, method: str, **params) -> dict:
        wanted = self._post(method, params)
        while True:
            try:
                message = json.loads(self.ws.recv(timeout=self.left()))
            except TimeoutError:
                raise KtFillError("KT 화면이 제때 응답하지 않음") from None
            if message.get("method") == "Page.javascriptDialogOpening":
                raise KtFillError("KT 화면에 확인할 창이 떠 있음")  # 사람이 볼 물음이라 누르지 않는다
            elif self.heard is not None and str(message.get("method")).startswith("Network."):
                self.heard.append((message["method"], message["params"]))
            elif message.get("id") == wanted:
                if "error" in message:
                    raise KtFillError("KT 창을 조작하지 못함")
                return message.get("result", {})

    def value(self, code: str, *args):
        # 읽기와 우리 것 치우기 말고는 그 샷 화면일 때만 — 사람이 다른 샷으로 옮겼으면 아무것도 건드리지 않는다
        return self.run(f"(kt => kt.{code}({', '.join(json.dumps(a) for a in args)}))({self.page})", anywhere=code in ("read", "drop"), away_ok=code == "ready")

    def run(self, body: str, *, anywhere: bool = False, away_ok: bool = False):
        if not anywhere:
            body = f"location.href === {json.dumps(self.url)} ? {body} : 'away'"
        got = self.send("Runtime.evaluate", expression=body, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in got:
            raise KtFillError("KT 화면이 예상과 다름")
        value = got.get("result", {}).get("value")
        if not away_ok and value == "away":
            raise KtMoved("KT 창이 다른 화면으로 바뀜")
        return value

    def until(self, code: str, seconds: float, done, *args) -> object:
        end = time.monotonic() + seconds
        while True:
            got = self.value(code, *args)
            if done(got) or time.monotonic() >= end:
                return got
            time.sleep(min(0.2, self.left()))


def _endpoint(profile: Path) -> Optional[str]:
    try:
        port, path = (profile / "DevToolsActivePort").read_text("utf-8").split()[:2]
        return f"ws://127.0.0.1:{int(port)}{path}" if path.startswith("/devtools/browser/") else None
    except (OSError, ValueError):
        return None


def _connect(profile: Path):
    url = _endpoint(profile)
    if not url:
        return None
    try:
        # 주소 끝의 고유 번호가 맞아야 이어진다 — 같은 포트를 다른 프로그램이 쓰고 있어도 엉뚱한 창을 잡지 않는다
        return connect(url, proxy=None, open_timeout=2, close_timeout=1, max_size=16 * 1024 * 1024)
    except (OSError, WebSocketException):
        return None


def _in_use(profile: Path) -> bool:
    """이 프로필을 쥔 크롬이 살아 있나 — 크롬은 lockfile 을 혼자 열어 두고, 끝나면 지운다."""
    lock = profile / "lockfile"
    if not lock.exists():
        return False
    try:
        lock.unlink()
        return False
    except OSError:
        return True


def _launch(exe: str, profile: Path, extra: tuple[str, ...] = ()) -> None:
    args = [exe, f"--user-data-dir={profile}", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", *extra, "about:blank"]
    options = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    try:
        # 앱 창처럼 허브의 Job 밖에 둔다 — 허브를 다시 켜도 사람이 보던 KT 창이 남는다
        subprocess.Popen(args, creationflags=CREATE_BREAKAWAY_FROM_JOB, **options)
    except PermissionError:
        subprocess.Popen(args, **options)  # 빠져나가기를 막은 실행(test_dev 등) — 창은 허브와 함께 닫힌다


def _open(exe: str, profile: Path, deadline: float, extra: tuple[str, ...]):
    profile.mkdir(parents=True, exist_ok=True)
    ws = _connect(profile)
    if ws:
        return ws
    if _in_use(profile):
        raise KtFillError("KT 창을 닫고 다시 눌러야 함")
    (profile / "DevToolsActivePort").unlink(missing_ok=True)
    _launch(exe, profile, extra)
    end = min(deadline, time.monotonic() + 20)
    while time.monotonic() < end:
        ws = _connect(profile)
        if ws:
            return ws
        time.sleep(0.2)
    raise KtFillError("KT 창이 열리지 않음")


def _claim(tab: _Tab, target: str) -> bool:
    """빈 탭을 먼저 잡은 쪽만 쓴다 — 같은 폴더에서 켠 다른 허브(같은 크롬)와 한 탭에 함께 채우지 않게. 그사이 닫힌 탭이면 거짓."""
    tab.session = None
    try:
        tab.session = tab.send("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        if tab.run("(location.href === 'about:blank' && window.name !== 'mvhub' && !!(window.name = 'mvhub'))", anywhere=True):  # name 은 새로 고쳐도 남는다
            tab.send("Page.enable")
            tab.send("Page.addScriptToEvaluateOnNewDocument",  # 휠은 userActivation 에 안 잡힌다 — 샷 화면이 열릴 때부터 적는다(clear)
                     source="addEventListener('wheel', () => { window.__mvhubWheel = true; }, { passive: true })")
            tab.send("Page.bringToFront")
            return True
    except KtFillError:
        pass
    tab.session = None
    return False


def _attach(tab: _Tab) -> None:
    """빈 탭이나 새 탭에만 채운다 — KT 가 열린 탭을 옮겨 쓰면 사람이 거기 넣던 값이 지워진다."""
    blank = [t["targetId"] for t in tab.send("Target.getTargets")["targetInfos"] if t["type"] == "page" and t["url"] == "about:blank"]
    for target in [*blank, None, None]:
        if _claim(tab, target or tab.send("Target.createTarget", url="about:blank")["targetId"]):
            break
    else:
        raise KtFillError("KT 창에 빈 탭을 열지 못함")


def clear(tab: _Tab) -> None:
    """접수가 확인된 탭을 비워 다음 요청이 다시 쓰게 한다. 사람이 누르거나 치거나 휠을 굴린 탭, 새로 고친 탭, 다른 화면으로 옮긴 탭은 남긴다."""
    tab.deadline = min(tab.deadline, time.monotonic() + 3)
    guard = threading.Timer(tab.left() + 1, _cut, (tab.ws,))  # 보내기에는 시한이 없다 — fill 의 것보다 먼저 끊는다
    guard.daemon = True
    guard.start()
    try:
        if tab.run("(window.__mvhubPressed && !window.__mvhubWheel && !navigator.userActivation.hasBeenActive ? (window.name = '', location.replace('about:blank'), true) : false)"):
            while tab.run("location.href", anywhere=True) != "about:blank":  # 비워지기 전에 잠금을 풀면 다음 요청이 새 탭을 연다
                time.sleep(0.05)
    finally:
        guard.cancel()


def _holds(tab: _Tab, want: dict) -> bool:
    """칸이 모두 want 이고 잠시 뒤에도 그대로인가 — 화면이 다시 그려지며 되돌린 값을 맞다고 하지 않게."""
    if tab.until("read", 3, lambda got: got == want) != want:
        return False
    time.sleep(0.5)
    return tab.value("read") == want


def _drive(tab: _Tab, spec: Spec, library: Optional[Library] = None) -> dict:
    """칸을 채우고, 마지막에 확인한 화면의 값을 돌려준다."""
    _attach(tab)
    if tab.send("Page.navigate", url=spec.url).get("errorText"):
        raise KtFillError("KT 사이트에 연결하지 못함")
    missing = tab.until("ready", 25, lambda got: got == "")
    if tab.value("read")["url"] != spec.url:
        raise KtFillError("KT 창에서 로그인한 뒤 다시 눌러야 함")
    if missing:
        raise KtFillError(f"KT 화면에서 '{missing}' 칸을 못 찾음")

    options, empty = kt_screens.options(spec), kt_screens.empty(spec)
    if "shown" in empty:
        now = tab.until("read", 10, lambda got: got["prompt"] != {"bad": True})  # 잠긴 칸(kt_screens 의 BAD)은 풀릴 때까지
        if now["prompt"] or any(now[key] != value for key, value in empty.items()):
            raise KtFillError("KT 화면에 남은 값이 있음")
    want = {**options, "prompt": one_line_end(spec.prompt), **empty, "picture": "", "url": spec.url}
    _set_all(tab, options)
    if spec.media:
        tab.page = kt_screens.media_page(kt_screens.SCREENS[spec.model])
        want["media"] = tab.value("read")["media"]
        rows, error = json.loads(want["media"])
        if rows or error:
            raise KtFillError("KT 화면에 남은 값이 있음")
    if library:
        # KT는 프로젝트 칸을 벗어날 때 참조를 초기화한다.
        tab.page = f"{kt_screens.LIBRARY_JS}({tab.page})"
        want.update(project=library.project, library="[]")
        if (not tab.until("writeProject", 10, bool, library.project)
                or not tab.value("commitProject", library.project)
                or tab.value("read")["project"] != library.project):
            raise KtFillError("KT 보관함 프로젝트나 입력값이 다름")
    if want["prompt"] and not tab.until("pastePrompt", 10, bool, want["prompt"]):  # KT 는 읽는 중에 프롬프트를 잠근다
        raise KtFillError("KT 프롬프트 칸을 쓸 수 없음")
    _settle(tab, want, options)
    if spec.image is None and not spec.media:
        return want

    # 다른 칸이 모두 맞은 뒤에만, 지금 그 샷 화면의 파일 칸에 넘긴다
    try:
        if spec.media:
            try:
                _give_media(tab, spec, want, options)
            except KtFillError as error:
                raise KtFillError(f"{error} · KT에 일부 파일이 남을 수 있음") from None
        else:
            _give_image(tab, spec, want, options)
    finally:
        try:
            tab.value("drop")
        except (KtFillError, OSError, WebSocketException):
            pass  # 연결이 끊겼으면 화면의 타이머가 지운다
    return want


def _set_all(tab: _Tab, options: dict) -> None:
    for field, value in options.items():
        if value is not None and not tab.until("set", 10, bool, field, value):  # 모델 목록은 화면이 뜬 뒤에 채워진다
            raise KtFillError(f"KT 화면이 {value} 값을 받지 않음")


def _settle(tab: _Tab, want: dict, options: dict) -> None:
    """어긋난 칸만 다시 넣고 모두 맞는지 본다. 모델이나 이미지를 받은 KT 가 다른 칸을 늦게 되돌릴 수 있어 두 번까지."""
    for _ in range(2):
        _set_all(tab, options)
        if _holds(tab, want):
            return
    raise KtFillError("KT에 들어간 값이 카드와 다름")


def _clean_stale_media() -> None:
    """허브가 강제로 꺼져 남은 우리 파일만 하루 뒤에 치운다. 다른 것이 든 폴더는 남는다."""
    root = Path(tempfile.gettempdir()).resolve()
    for folder in root.glob("mvhub-kt-media-????????"):
        try:
            # 다른 곳으로 이어진 폴더(심볼릭 링크·정션)는 건드리지 않는다
            if folder.is_symlink() or folder.resolve() != folder or time.time() - folder.stat().st_mtime < 86400:
                continue
            for file in folder.iterdir():
                if re.fullmatch(r"mvhub-[0-9a-f]{16}-\d+\.\w+", file.name):
                    file.unlink()
            folder.rmdir()
        except OSError:
            continue


def _copy_media(tab: _Tab, spec: Spec, names: list[str]) -> None:
    screen = kt_screens.SCREENS[spec.model]
    _clean_stale_media()
    with tempfile.TemporaryDirectory(prefix="mvhub-kt-media-", ignore_cleanup_errors=True) as folder:
        paths = []
        for item, name in zip(spec.media, names):
            path = Path(folder) / name
            item.file.seek(0)
            with path.open("xb") as out:
                copy_stream_limited(item.file, out, max_bytes=screen.image_bytes if item.kind == "image" else screen.video_bytes)
            paths.append(str(path))
        # KT 칸은 샷 주소를 다시 확인할 때까지 건드리지 않는다
        source = tab.send("Runtime.evaluate", expression=f"""location.href === {json.dumps(spec.url)} &&
            (window.__mvhubSource = Object.assign(document.createElement('input'), {{type:'file', multiple:true}}))""")
        node = source.get("result", {}).get("objectId")
        if not node:
            raise KtMoved("KT 창이 다른 화면으로 바뀜")
        try:
            tab.send("DOM.setFileInputFiles", objectId=node, files=paths)
            if not tab.value("copy", names):
                raise KtFillError("KT 참고 파일을 복사하지 못함")
        finally:
            tab.send("Runtime.releaseObject", objectId=node)


def _give_media(tab: _Tab, spec: Spec, want: dict, options: dict) -> None:
    screen = kt_screens.SCREENS[spec.model]
    names = [f"mvhub-{item.sha256[:16]}-{i}.{item.ext}" for i, item in enumerate(spec.media, 1)]
    images = sum(item.kind == "image" for item in spec.media)
    _copy_media(tab, spec, names)
    labels = []
    framed = getattr(spec, "image_role", None) == "first_frame"  # [시작, 끝] — 역할마다 한 장씩 넣는다
    batches = [("image", i, i + 1, role) for i, role in enumerate(kt_screens.FRAMES)] if framed else [
        ("image", 0, images, "reference_image"), ("video", images, len(names), "reference_video")]
    for kind, start, end, role in batches:
        if start == end:
            continue
        if screen.name == "kling":
            _set_all(tab, {"role": role})
            _settle(tab, want, options)  # 역할을 바꾸면 KT 가 다른 칸을 되돌릴 수 있다
        if not tab.until("giveBatch", 3, bool, kind, start, end, want, role):
            raise KtFillError("KT 참고 파일 칸을 확인하세요")
        for i, name in enumerate(names[start:end], 1):
            if screen.name == "nano":
                want["count"] = end
                labels.append("")
            elif screen.name == "seedream":
                labels.append(f"【Image {i}】")
            elif screen.name == "kling":
                labels.append(f"{name}|{kt_screens.ROLE_NAMES[role]}")
            elif screen.name == "fal":
                labels.append(f"{kt_screens.FAL_SLOTS[role]} 파일 선택|{name}")
            else:
                labels.append("")
        if screen.name == "seedance":
            if not tab.until("roleOpen", 5, bool):
                raise KtFillError("KT가 이미지를 받지 않음")
            want["role"] = "reference_image"
            _set_all(tab, {"role": "reference_image"})

        def matched(got):
            rows, error = json.loads(got["media"])
            return (isinstance(got["picture"], str) and not error and [row[0] for row in rows] == labels
                    and all(src != "invalid" and (src or i >= images or not screen.preview) for i, (_, src) in enumerate(rows)))

        got = tab.until("read", 30, matched)
        if not matched(got):
            raise KtFillError("KT 참고 파일 수나 순서가 다름")
        for key in ("media", "given", "picture"):
            if key in got:
                want[key] = got[key]
        _settle(tab, want, options)
        if not tab.value("verify", want["media"]) or tab.value("read") != want:
            raise KtFillError("KT에 다른 참고 파일이 들어가 있음")


def _give_image(tab: _Tab, spec: Spec, want: dict, options: dict) -> None:
    screen = kt_screens.SCREENS[spec.model]
    name = "mvhub" if screen.name in ("seedance", "nano") else "mvhub-" + hashlib.sha256(spec.image).hexdigest()[:16]
    name += "." + spec.image_ext
    if screen.name == "kling":
        _set_all(tab, {"role": spec.image_role})  # Kling 은 역할을 고른 뒤 넣는다
    for start in range(0, len(spec.image), IMAGE_CHUNK):
        tab.value("load", base64.b64encode(spec.image[start:start + IMAGE_CHUNK]).decode("ascii"), start == 0)
    if not tab.value("give", name, "image/" + spec.image_ext.replace("jpg", "jpeg")):
        raise KtFillError("KT 이미지 칸을 못 찾음")
    try:
        want.update(kt_screens.filled(spec, name))
        if screen.preview:
            want["picture"] = tab.until("picture", 20, bool)
            if not want["picture"] or (screen.name == "seedance" and not tab.until("roleOpen", 5, bool)):
                raise KtFillError("KT가 이미지를 받지 않음")
            if not tab.value("same", want["picture"]):
                raise KtFillError("KT에 다른 이미지가 들어가 있음")
        # KT 의 Seedance 는 이미지를 받으면 '첫 프레임'으로 두고 화면비를 자동으로 되돌린다 — 역할부터 고른다
        _settle(tab, want, {"role": spec.image_role, **options} if screen.name == "seedance" else options)
    except KtFillError as error:
        raise KtFillError(f"{error} · 이미지는 KT에 넘어갔을 수 있음") from None


def _give_assets(tab: _Tab, library: Library, media: tuple[Media, ...], want: dict, roles: tuple[str, ...]) -> None:
    if tab.until("read", 5, lambda got: got == want) != want:
        raise KtFillError("KT 보관함 프로젝트나 입력값이 다름")
    rows = []
    for item, asset_id in zip(media, library.ids, strict=True):
        kind = item.kind.title()
        label = "영상" if kind == "Video" else "이미지"
        number = sum(row[0] == kind for row in rows) + 1
        if not tab.until("writeId", 5, bool, asset_id, kind) or not tab.value("addAsset", asset_id, kind, want):
            raise KtFillError(f"{label} {number} · KT 보관함 입력 실패")
        rows.append([kind, asset_id, "reference_" + item.kind])
        want["library"] = json.dumps(rows, separators=(",", ":"))
        if tab.until("read", 3, lambda got: got == want) != want:
            raise KtFillError(f"{label} {number} · KT 보관함 순서나 상태가 다름")
    # 줄을 더하면 KT 가 앞 줄의 역할을 참조로 되돌린다.
    for i, (asset_id, role) in enumerate(zip(library.ids, roles)):
        if not tab.until("setRole", 5, bool, i, asset_id, role, want):
            raise KtFillError(f"이미지 {i + 1} · KT 보관함 입력 실패")
        rows[i][2] = role
        want["library"] = json.dumps(rows, separators=(",", ":"))
        if tab.until("read", 3, lambda got: got == want) != want:
            raise KtFillError(f"이미지 {i + 1} · KT 보관함 순서나 상태가 다름")
    if not _holds(tab, want):
        raise KtFillError("KT에 들어간 값이 카드와 다름")


def _cut(ws) -> None:
    try:
        ws.socket.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass  # 이미 닫힘


def fill(spec: Spec, account: str, *, then: Optional[Callable[[_Tab, dict], None]] = None, extra: tuple[str, ...] = (),
         library: Optional[Library] = None) -> None:
    """KT 창에 값을 채운다. 부르는 스레드가 끝까지 일한다.

    then = 다 맞은 뒤 같은 잠금 안에서 이어 할 일(kt_submit). extra = 시험이 창을 숨길 때 쓰는 크롬 인자.
    """
    media = library_media(spec)
    if len(media) != (len(library.ids) if library else 0):
        raise KtFillError("KT 보관함 순서나 상태가 다름")
    if not _lock.acquire(blocking=False):
        raise KtBusy("다른 KT 입력이 진행 중")
    try:
        browser = clean_feed_window.find_browser() if os.name == "nt" else None
        if not browser:
            raise KtFillError("이 PC에서 크롬을 찾지 못함")
        name, exe = browser
        deadline = time.monotonic() + (300 if spec.media else TOTAL_SECONDS)
        profile = profile_dir(name, account)
        ws = _open(exe, profile, deadline, extra)
        # 보내기에는 시한이 없다 — 크롬이 멈춰 받지 않으면 시한에 연결을 끊어 잠금이 풀리게 한다
        guard = threading.Timer(max(0.0, deadline + 1 - time.monotonic()), _cut, (ws,))
        guard.daemon = True
        guard.start()
        try:
            tab = _Tab(ws, deadline, spec.url, kt_screens.SCREENS[spec.model].page)
            if library:
                want = _drive(tab, replace(spec, media=spec.media[:-len(media)]), library)
                _give_assets(tab, library, media, want, kt_screens.FRAMES if spec.image_role == "first_frame" else ())
            else:
                want = _drive(tab, spec)
            if then:
                then(tab, want)
        finally:
            ws.close()
            guard.cancel()
    except (OSError, WebSocketException, KeyError, TypeError) as error:
        log.warning("KT 입력 실패: %s", type(error).__name__)  # 원문에는 프롬프트·경로가 섞일 수 있어 종류만
        raise KtFillError("KT 창과 연결이 끊김 · KT 화면 확인 필요") from None
    finally:
        _lock.release()
