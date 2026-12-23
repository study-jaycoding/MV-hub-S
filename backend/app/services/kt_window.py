"""캔버스 KT 노드의 'KT 입력' — 계정마다 하나인 전용 크롬 창에 KT 샷 화면을 열고 Seedance 칸을 채운다. 윈도우 전용.

이미지 모델이면 Seedance 대신 Google 의 이미지 변환 칸을 채운다(설계: docs/status/캔버스_KT노드_v2_2026-12-23.md).
★이 파일은 생성 단추를 찾지도 누르지도 않는다(Jay 2026-12-23). 최종 확인을 거친 큐 등록만 services/kt_submit 이 then 으로 이어서 누른다.
칸을 못 찾거나 다시 읽은 값이 다르면 추측하지 않고 실패한다. 설계: docs/status/캔버스_KT입력_2026-12-23.md
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import socket
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional, Union

from websockets.exceptions import WebSocketException
from websockets.sync.client import connect

from . import clean_feed_window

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


class KtMoved(KtFillError):
    """그 샷 화면이 아니어서 화면에서 아무것도 하지 않았다."""


def one_line_end(text: str) -> str:
    """KT 에 넣는 줄바꿈으로 맞춘다."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def busy() -> bool:
    return _lock.locked()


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


@dataclass(frozen=True)
class KtImageFill:
    url: str
    model: str
    ratio: str
    resolution: str
    format: str
    background: str
    prompt: str
    image: bytes
    image_ext: str = "png"


Spec = Union[KtFill, KtImageFill]


def profile_dir(browser: str, account: str) -> Path:
    # MV 계정마다 다른 창 — 앞 계정의 KT 화면에 다음 계정의 값이 들어가지 않게
    owner = hashlib.sha1(account.encode("utf-8")).hexdigest()[:10]
    feed = clean_feed_window.profile_dir(browser)
    return feed.parent.parent / "kt" / f"{feed.name}-{owner}"


# 화면에서 쓰는 함수들. 생성 단추를 고르는 식은 두지 않는다 — 아무 단추도 탭도 누르지 않는다(Jay 2026-12-23).
_PAGE_JS = r"""(() => {
  const byLabel = name => document.querySelector(`[aria-label="Seedance ${name}"]`);
  const role = () => [...document.querySelectorAll('select')].find(s =>
    ['first_frame', 'last_frame', 'reference_image'].every(v => [...s.options].some(o => o.value === v)));
  const file = () => document.querySelector('button.seedance-drop-zone')?.parentElement?.querySelector('input[type=file]')
    ?? role()?.closest('.form-group')?.querySelector('input[type=file]');
  const text = value => value.replace(/\r\n?/g, '\n');
  const picture = () => role()?.closest('.form-group')?.querySelector('img[src^="blob:"]')?.src ?? '';  // 넣은 이미지의 미리보기
  const fields = { model: '모델', ratio: '화면비', duration: '영상 길이', resolution: '해상도' };
  return {
    ready() {
      for (const name of ['ByteDance', 'Seedance', '생성']) {
        const tab = [...document.querySelectorAll('[role=tab]')].find(t => t.textContent.trim() === name);
        if (!tab) return name + ' 탭';
        if (tab.getAttribute('aria-selected') !== 'true') return name + ' 탭 고르기';  // 사람이 고르기를 기다린다
      }
      for (const name of [...Object.values(fields), '프롬프트']) if (!byLabel(name)) return name;
      return role() && file() ? '' : '이미지';
    },
    set(field, value) {
      return this.put(field === 'role' ? role() : byLabel(fields[field]), value);
    },
    put(el, value) {
      if (!el || el.disabled) return false;
      if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === value)) return false;
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);  // React 가 바뀐 것을 알아보게
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    // KT 의 붙여넣기 처리에 맡긴다 — 글자 넣기(Input.insertText)·Enter 는 KT 가 줄바꿈을 빠뜨린다(2026-12-23 실측)
    pastePrompt(value) {
      this.paste(byLabel('프롬프트'), value);
    },
    paste(el, value) {
      const data = new DataTransfer();
      el.focus();
      getSelection().selectAllChildren(el);
      data.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    },
    roleOpen: () => !!role() && !role().disabled,
    picture,
    // 그림은 화면 메모리에 먼저 다 싣는다. 그래야 샷 주소 확인과 넘기기가 한 번에(사이에 다른 일이 끼지 않고) 끝난다
    load(chunk, first) {
      if (first) {
        this.drop();
        window.__mvhubImage = [];
        window.__mvhubTimer = setTimeout(this.drop, 90000);  // 연결이 끊겨 못 지워도 남지 않게
      }
      window.__mvhubImage.push(Uint8Array.from(atob(chunk), c => c.charCodeAt(0)));
      return window.__mvhubImage.length;
    },
    drop() { clearTimeout(window.__mvhubTimer); delete window.__mvhubImage; },
    give(name, type) { return this.hand(file(), name, type); },
    hand(input, name, type) {
      const data = new DataTransfer();
      if (!input) return false;
      data.items.add(new File(window.__mvhubImage, name, { type }));
      input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    // KT 가 보이는 그림이 넘긴 그림과 한 바이트도 다르지 않은가 — 그사이 사람이 다른 그림을 골랐으면 false
    async same(url) {
      const got = new Uint8Array(await (await fetch(url)).arrayBuffer()), sent = window.__mvhubImage;
      let at = 0;
      return got.length === sent.reduce((sum, part) => sum + part.length, 0) && sent.every(part => part.every(byte => byte === got[at++]));
    },
    read() {
      const prompt = byLabel('프롬프트');
      const got = Object.fromEntries(Object.entries(fields).map(([key, name]) => [key, byLabel(name)?.value ?? null]));
      return { ...got, prompt: prompt ? text(prompt.getAttribute('data-prompt-value') ?? prompt.innerText) : null,
        role: role() && !role().disabled ? role().value : null, picture: picture(), url: location.href };
    },
  };
})()"""

# 이미지 변환 화면(Google → Nano Banana → Image→Image). 이름은 2026-12-23 KT 화면에서 읽은 것이다.
#  다른 회사의 화면도 숨은 채 함께 있어 모든 칸을 이 화면(root) 안에서만, 정확히 하나일 때만 찾는다.
_IMAGE_JS = "(() => { const base = " + _PAGE_JS + r""";
  const only = list => list.length === 1 ? list[0] : null;
  const root = () => only([...document.querySelectorAll('[aria-label="Nano Banana 3 이미지 편집"]')])?.closest('.generate-panel-body');
  const all = css => [...(root()?.querySelectorAll(css) ?? [])];
  const byLabel = name => only(all(`[aria-label="${name}"]`));
  const drop = () => byLabel('레퍼런스 이미지 파일 드롭 영역');
  const file = () => only([...(drop()?.parentElement.querySelectorAll('input[type=file]') ?? [])].filter(i => i.accept === '.png,.jpg,.jpeg,.webp'));
  const fields = { operation: '이미지 작업', ratio: '화면비', resolution: '해상도', format: '출력 형식', background: '배경', grounding: '검색 참고' };
  const find = field => field === 'model' ? only(all('select').filter(s => [...s.options].some(o => o.value.startsWith('gemini-nano-banana-3')))) : byLabel(fields[field]);
  const count = () => Number(drop()?.parentElement.querySelector('.form-label')?.textContent.match(/\((\d+)\/\d+\)/)?.[1] ?? NaN);
  const picture = () => { const shown = [...(drop()?.querySelectorAll('img') ?? [])]; return shown.length === 1 && count() === 1 && shown[0].complete && shown[0].naturalWidth > 0 ? shown[0].src : ''; };
  const tab = name => only([...document.querySelectorAll('[role=tab]')].filter(t => t.textContent.trim() === name));
  const mode = () => only([...document.querySelectorAll('.veo-subtab')].filter(t => /^(🖼\uFE0F?→🖼\uFE0F? )?Image→Image$/.test(t.textContent.trim())));
  const press = el => { if (el.tagName === 'BUTTON' && !(el.type === 'submit' && el.form)) el.click(); };  // 폼을 보내는 단추나 링크면 누르지 않는다
  // 숨은 채 남은 이미지 화면이나 칸을 지금 화면으로 보지 않는다
  const seen = el => !!el?.checkVisibility({ checkVisibilityCSS: true });
  const shown = () => ['Google', 'Nano Banana'].every(name => tab(name)?.getAttribute('aria-selected') === 'true') && !!mode()?.classList.contains('active') && seen(root());
  const open = el => shown() && seen(el) ? el : null;
  return { ...base, picture,
    // 허브가 방금 연 이 탭에서만 세 탭을 고른다(Jay 2026-12-23). 다른 단추는 누르지 않는다
    ready() {
      for (const name of ['Google', 'Nano Banana']) {
        if (!tab(name)) return name + ' 탭';
        if (tab(name).getAttribute('aria-selected') !== 'true') { press(tab(name)); return name + ' 탭'; }
      }
      if (!mode()) return 'Image→Image 탭';
      if (!mode().classList.contains('active')) { press(mode()); return 'Image→Image 탭'; }
      if (!shown()) return '이미지 편집';
      if (!find('model')) return '모델';
      for (const name of [...Object.values(fields), '프롬프트', '출력 너비 (px)', '출력 높이 (px)', 'PDF·영상 참고 자료']) if (!byLabel(name)) return name;
      return file() ? '' : '이미지';
    },
    set(field, value) { return this.put(open(find(field)), value); },
    pastePrompt(value) { const el = open(byLabel('프롬프트')); if (el) this.paste(el, value); },
    give(name, type) { return this.hand(open(drop()) && file(), name, type); },  // 파일 칸 자체는 늘 숨어 있다
    read() {
      const prompt = byLabel('프롬프트');
      return { ...Object.fromEntries(['model', ...Object.keys(fields)].map(key => [key, find(key)?.value ?? null])),
        width: byLabel('출력 너비 (px)')?.value ?? null, height: byLabel('출력 높이 (px)')?.value ?? null, papers: byLabel('PDF·영상 참고 자료')?.files.length ?? null,
        prompt: prompt ? (prompt.getAttribute('data-prompt-value') ?? prompt.innerText).replace(/\r\n?/g, '\n') : null,
        count: count(), picture: picture(), shown: shown(), url: location.href };
    },
  };
})()"""


class _Tab:
    """브라우저 연결 하나와 그 안의 KT 탭 하나. 모든 기다림은 deadline 안에서 끝난다."""

    def __init__(self, ws, deadline: float, url: str = "", page: str = _PAGE_JS):
        self.ws, self.deadline, self.url, self.page, self.session, self._id = ws, deadline, url, page, None, 0
        self.heard: Optional[list] = None  # 목록이면 KT 화면의 통신 알림을 모은다

    def left(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise KtFillError("KT 화면이 제때 응답하지 않음")
        return left

    def _post(self, method: str, params: dict) -> int:
        self.left()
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


def _attach(tab: _Tab) -> None:
    """빈 탭이나 새 탭에만 채운다 — KT 가 열린 탭을 옮겨 쓰면 사람이 거기 넣던 값이 지워진다."""
    pages = [t for t in tab.send("Target.getTargets")["targetInfos"] if t["type"] == "page"]
    found = next((t for t in pages if t["url"] == "about:blank"), None)
    target = found["targetId"] if found else tab.send("Target.createTarget", url="about:blank")["targetId"]
    tab.session = tab.send("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
    tab.send("Page.enable")
    tab.send("Page.bringToFront")


def _holds(tab: _Tab, want: dict) -> bool:
    """칸이 모두 want 이고 잠시 뒤에도 그대로인가 — 화면이 다시 그려지며 되돌린 값을 맞다고 하지 않게."""
    if tab.until("read", 3, lambda got: got == want) != want:
        return False
    time.sleep(0.5)
    return tab.value("read") == want


def _drive(tab: _Tab, spec: Spec) -> dict:
    """칸을 채우고, 마지막에 확인한 화면의 값을 돌려준다."""
    image = isinstance(spec, KtImageFill)
    _attach(tab)
    if tab.send("Page.navigate", url=spec.url).get("errorText"):
        raise KtFillError("KT 사이트에 연결하지 못함")
    missing = tab.until("ready", 25, lambda got: got == "")
    if tab.value("read")["url"] != spec.url:
        raise KtFillError("KT 창에서 로그인한 뒤 다시 눌러야 함")
    if missing and missing.endswith(" 고르기"):
        raise KtFillError(f"KT 화면에서 {missing.removesuffix(' 고르기')}을 골라야 함")
    if missing:
        raise KtFillError(f"KT 화면에서 '{missing}' 칸을 못 찾음")

    want = {"model": spec.model, "ratio": spec.ratio, "resolution": spec.resolution}
    if image:
        clean = {"width": "", "height": "", "papers": 0, "count": 0, "shown": True}
        now = tab.value("read")
        if now["prompt"] or any(now[key] != value for key, value in clean.items()):
            raise KtFillError("KT 화면에 남은 값이 있음")
        want.update(operation="standard", format=spec.format, background=spec.background, grounding="off")
    else:
        want.update(duration=str(spec.duration))
    options = dict(want)
    _set_all(tab, options)
    want["prompt"] = one_line_end(spec.prompt)
    if want["prompt"]:
        tab.value("pastePrompt", want["prompt"])
    want.update(clean if image else {"role": None}, picture="", url=spec.url)
    if not _holds(tab, want):
        raise KtFillError("KT에 들어간 값이 카드와 다름")
    if spec.image is None:
        return want

    # 다른 칸이 모두 맞은 뒤에만, 지금 그 샷 화면의 파일 칸에 넘긴다
    try:
        _give_image(tab, spec, want, options)
    finally:
        try:
            tab.value("drop")
        except (KtFillError, OSError, WebSocketException):
            pass  # 연결이 끊겼으면 화면의 타이머가 지운다
    return want


def _set_all(tab: _Tab, options: dict) -> None:
    for field, value in options.items():
        if not tab.until("set", 10, bool, field, value):  # 모델 목록은 화면이 뜬 뒤에 채워진다
            raise KtFillError(f"KT 화면이 {value} 값을 받지 않음")


def _give_image(tab: _Tab, spec: Spec, want: dict, options: dict) -> None:
    image = isinstance(spec, KtImageFill)
    for start in range(0, len(spec.image), IMAGE_CHUNK):
        tab.value("load", base64.b64encode(spec.image[start:start + IMAGE_CHUNK]).decode("ascii"), start == 0)
    if not tab.value("give", f"mvhub.{spec.image_ext}", "image/" + spec.image_ext.replace("jpg", "jpeg")):
        raise KtFillError("KT 이미지 칸을 못 찾음")
    try:
        want.update({"count": 1} if image else {"role": spec.image_role}, picture=tab.until("picture", 20, bool))
        if not want["picture"] or not (image or tab.until("roleOpen", 5, bool)):
            raise KtFillError("KT가 이미지를 받지 않음")
        if not tab.value("same", want["picture"]):
            raise KtFillError("KT에 다른 이미지가 들어가 있음")
        # KT 는 이미지를 받으면 '첫 프레임'으로 두고 화면비를 자동으로 되돌린다 — 역할을 고른 뒤 화면비를 다시 넣는다
        if image:
            _set_all(tab, options)
        elif not tab.value("set", "role", spec.image_role) or not tab.until("set", 3, bool, "ratio", spec.ratio):
            raise KtFillError("KT에 들어간 값이 카드와 다름")
        if not _holds(tab, want):
            raise KtFillError("KT에 들어간 값이 카드와 다름")
    except KtFillError as error:
        raise KtFillError(f"{error} · 이미지는 KT에 넘어갔을 수 있음") from None


def _cut(ws) -> None:
    try:
        ws.socket.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass  # 이미 닫힘


def fill(spec: Spec, account: str, *, then: Optional[Callable[[_Tab, dict], None]] = None, extra: tuple[str, ...] = ()) -> None:
    """KT 창에 값을 채운다. 부르는 스레드가 끝까지 일한다.

    then = 다 맞은 뒤 같은 잠금 안에서 이어 할 일(kt_submit). extra = 시험이 창을 숨길 때 쓰는 크롬 인자.
    """
    if not _lock.acquire(blocking=False):
        raise KtBusy("다른 KT 입력이 진행 중")
    try:
        browser = clean_feed_window.find_browser() if os.name == "nt" else None
        if not browser:
            raise KtFillError("이 PC에서 크롬을 찾지 못함")
        name, exe = browser
        deadline = time.monotonic() + TOTAL_SECONDS
        profile = profile_dir(name, account)
        ws = _open(exe, profile, deadline, extra)
        # 보내기에는 시한이 없다 — 크롬이 멈춰 받지 않으면 시한에 연결을 끊어 잠금이 풀리게 한다
        guard = threading.Timer(max(0.0, deadline + 1 - time.monotonic()), _cut, (ws,))
        guard.daemon = True
        guard.start()
        try:
            tab = _Tab(ws, deadline, spec.url, _IMAGE_JS if isinstance(spec, KtImageFill) else _PAGE_JS)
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
