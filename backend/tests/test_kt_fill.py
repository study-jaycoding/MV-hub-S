"""KT 입력(services/kt_window · routers/kt) — 기록 docs/status/캔버스_KT입력_2026-12-23.md. 진짜 KT 에는 접속하지 않는다."""

from __future__ import annotations

import io
import json
import os
import threading
import time
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from app import mutation_notify
from app.deps import expected_account_differs
from app import active_account
from app.routers import _proxy
from app.routers import kt as router_mod
from app.services import clean_feed_window, kt_window, request_guards

SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3"
SPEC = {"url": SHOT, "model": "dreamina-seedance-2-5-260628", "ratio": "16:9", "duration": 5, "resolution": "480p", "prompt": "노을", "image_role": "reference_image"}
ACCOUNT = {"X-MVHub-Expect-Account": "local"}


def _png() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (8, 8), "red").save(out, "PNG")
    return out.getvalue()


# ── 라우터 ──
@pytest.fixture
def api(monkeypatch):
    calls = []
    monkeypatch.setattr(kt_window, "fill", lambda spec, account: calls.append((spec, account)))
    monkeypatch.setattr(router_mod, "os", SimpleNamespace(name="nt"))
    monkeypatch.setattr(router_mod, "expected_account_differs", lambda request, owner: request.headers["X-MVHub-Expect-Account"] != "local")
    monkeypatch.setattr(_proxy, "is_shared_team_server", lambda: False)
    monkeypatch.setattr(request_guards, "local_machine_hosts", lambda: frozenset({"127.0.0.1", "::1", "localhost"}))
    app = FastAPI()
    app.include_router(router_mod.router)
    between = []  # 인증한 뒤 본문을 다 받기 전에 일어나는 일

    @app.middleware("http")
    async def authenticated(request, call_next):
        request.state.account_epoch = active_account.account_epoch()
        [happen() for happen in between]
        return await call_next(request)

    def post(spec=SPEC, headers=ACCOUNT, client="127.0.0.1", image=None, media=(), path="/api/app-windows/kt-fill", **form):
        http = TestClient(app, base_url="http://127.0.0.1:8010", client=(client, 50000))
        return http.post(path, data={"spec": json.dumps(spec), **form}, headers=headers, files=([("image", image)] if image else []) + [("media", item) for item in media])

    def get(path, headers=ACCOUNT, client="127.0.0.1"):
        return TestClient(app, base_url="http://127.0.0.1:8010", client=(client, 50000)).get(path, headers=headers)

    return SimpleNamespace(post=post, get=get, calls=calls, between=between)


def test_route_passes_checked_values_and_real_image_kind(api):
    assert api.post(image=("이름.exe", _png(), "text/plain")).json() == {"ok": True}
    spec, _account = api.calls[0]
    assert (spec.url, spec.duration, spec.prompt, spec.image, spec.image_ext) == (SHOT, 5, "노을", _png(), "png")


def test_route_refuses_other_pc_other_site_and_other_account(api):
    assert api.post(client="192.168.1.50").status_code == 403
    assert api.post(headers={**ACCOUNT, "Origin": "https://evil.test"}).status_code == 403
    assert api.post(headers={}).status_code == 409
    assert api.post(headers={"X-MVHub-Expect-Account": "acct:other@x.test"}).status_code == 409
    assert api.calls == []


@pytest.mark.parametrize("change", ["posix", "team"])
def test_route_is_off_on_team_server_and_other_os(api, monkeypatch, change):
    if change == "posix":
        monkeypatch.setattr(router_mod, "os", SimpleNamespace(name="posix"))
    else:
        monkeypatch.setattr(_proxy, "is_shared_team_server", lambda: True)
    assert api.post().status_code == 409 and api.calls == []


@pytest.mark.parametrize("patch", [
    {"url": SHOT + "/edit"}, {"url": SHOT + "\n"}, {"url": SHOT.replace("10.44.12.1", "10.44.12.1.evil.test")}, {"url": "file:///C:/a"},
    {"model": "other"}, {"ratio": "2:1"}, {"duration": 3}, {"duration": "5"}, {"resolution": "8k"}, {"image_role": "last_frame"}, {"prompt": " \n"}, {"prompt": "a" * 20_001}, {"dynamic_range": "hdr"},
])
def test_route_refuses_bad_values(api, patch):
    assert api.post({**SPEC, **patch}).status_code == 422 and api.calls == []


@pytest.mark.parametrize(("change", "want"), [
    ({"extras": {"stage": "draft", "seed": "0", "audio": "on"}}, {"stage": "draft", "seed": "0"}), ({"extras": {"seed": ""}}, {}), ({"extras": {"seed": "4294967295"}}, {"seed": "4294967295"}),
    ({"extras": {"seed": "4294967296"}}, None), ({"extras": {"seed": "-2"}}, None), ({"extras": {"seed": "007"}}, None), ({"extras": {"seed": 7}}, None), ({"extras": {"seed": "7\n"}}, None),
    ({"extras": {"stage": "draft"}, "resolution": "720p"}, None), ({"extras": {"bitrate": "high"}}, None), ({"extras": {"other": "on"}}, None), ({"extras": {"audio": True}}, None),
])
def test_route_checks_options_and_drops_defaults(api, change, want):
    got = api.post({**SPEC, **change})
    assert (got.status_code, [spec.extras for spec, _account in api.calls]) == ((200, [want]) if want is not None else (422, []))


def test_route_refuses_fake_image_and_reports_reason(api, monkeypatch):
    assert api.post(image=("a.png", b"<svg/>", "image/png")).status_code == 422 and api.calls == []

    def fail(kind):
        def run(spec, account):
            raise kind("까닭")
        return run
    monkeypatch.setattr(kt_window, "fill", fail(kt_window.KtBusy))
    assert api.post().status_code == 409
    monkeypatch.setattr(kt_window, "fill", fail(kt_window.KtFillError))
    assert (api.post().status_code, api.post().json()["detail"]) == (502, "까닭")


def test_path_stays_on_this_pc_and_does_not_refresh_library():
    assert _proxy.is_local_path("/api/app-windows/kt-fill")
    assert mutation_notify.notification_domains("POST", "/api/app-windows/kt-fill", 200) == ()


def test_signed_in_hub_uses_the_requests_own_account(api, monkeypatch):
    """로그인을 켠 이 PC 의 허브(test_dev) — 활성 계정 DB 가 아니라 요청의 로그인이 계정이다."""
    from app import config
    from app.routers import auth
    monkeypatch.setattr(config, "AUTH_ENABLED", True)
    monkeypatch.setattr(router_mod, "expected_account_differs", expected_account_differs)
    me = {"X-MVHub-Expect-Account": "acct:me@x.test"}
    assert api.post(headers=me).status_code == 401
    monkeypatch.setattr(router_mod, "current_account", lambda request: {"email": "me@x.test"})

    def revoked(account):
        raise HTTPException(401, "로그인이 필요합니다")
    monkeypatch.setattr(router_mod, "assert_account_current", revoked)
    assert api.post(headers=me).status_code == 401 and api.calls == []  # 받는 사이 막힌 계정
    monkeypatch.setattr(router_mod, "assert_account_current", lambda account: None)
    assert api.post(headers=me).status_code == 200 and api.calls[0][1] == "me@x.test"
    assert api.post(headers={"X-MVHub-Expect-Account": "acct:you@x.test"}).status_code == 409
    monkeypatch.setattr(auth.repo, "count_accounts", lambda: 1)
    monkeypatch.setattr(auth, "AUTH_ENABLED", True)
    monkeypatch.setattr(auth, "is_shared_team_server", lambda: False)
    assert {"kt_fill_v1", "kt_options_v1", "kt_set_v1", "kt_library_v1", "kt_frames_v1"} <= set(auth.auth_config()["features"]) or os.name != "nt"
    monkeypatch.setattr(auth, "is_shared_team_server", lambda: True)
    assert "kt_fill_v1" not in auth.auth_config()["features"]


def test_each_account_has_its_own_window():
    assert kt_window.profile_dir("chrome", "a@x.test") != kt_window.profile_dir("chrome", "b@x.test")


# ── 가짜 KT 화면을 진짜 크롬(숨김)으로 채운다 ──
# React 처럼 상태를 따로 두고 주기적으로 화면을 상태로 되돌린다 — 이벤트 없이 값만 바꾸면 사라진다.
PAGE = """<!doctype html><meta charset=utf-8><title>fake</title><script>window.mode = location.pathname.split('/')[2]</script>
<div id=tabs></div><div class=seedance-workspace><div id=body></div><button id=go>Seedance 생성 큐 추가</button></div><script>
const state = {model: 'dreamina-seedance-2-0-260128', ratio: 'adaptive', duration: '-1', resolution: '480p', role: 'first_frame', prompt: '', file: '', stage: 'draft', bitrate: 'standard', tier: 'flex', seed: '7', audio: false, last_frame: true, watermark: true, task: mode === '11' ? 'edit' : 'auto'};
const report = kind => navigator.sendBeacon('/' + kind, JSON.stringify(state));
go.onclick = () => report('generate');
const picked = {ByteDance: true, Seedance: mode !== '5', '생성': true};
const drawTabs = () => { tabs.innerHTML = Object.entries(picked).map(([n, on]) => `<button type=button role=tab aria-selected=${on}>${n}</button>`).join('');
  tabs.querySelectorAll('button').forEach(b => b.onclick = () => { if (picked[b.textContent]) report('generate'); picked[b.textContent] = true; drawTabs(); }); if (picked.Seedance) draw(); };
const select = (key, label, values) => `<select data-key=${key} ${label ? `aria-label="Seedance ${label}"` : ''}>${values.map(v => `<option>${v}</option>`).join('')}</select>`;
let drawn = false;
function draw() {
  if (drawn || mode === '7') return; drawn = true;
  body.innerHTML = select('model', '모델', ['dreamina-seedance-2-0-260128']) +
    '<div class=form-group><span></span><button class="drop-zone seedance-drop-zone">이미지 선택</button><input type=file hidden>' + select('role', '', ['first_frame', 'last_frame', 'reference_image']) + '</div>' +
    '<div contenteditable=true style="white-space:pre-wrap" aria-label="Seedance 프롬프트" data-prompt-value=""></div>' + select('ratio', '화면비', ['adaptive', '16:9']) +
    '<input type=number data-key=duration aria-label="Seedance 영상 길이">' + select('resolution', '해상도', ['480p', '720p', '1080p']) + '<div id=more></div>';
  if (['41', '42', '43', '44', '45'].includes(mode)) {
    body.insertAdjacentHTML('beforeend', '<input id=clips type=file multiple hidden accept=".mp4,.mov"><select id=seedance-video-asset-group aria-label="첨부 저장 Group"><option>one</option></select>');
    const group = document.getElementById('seedance-video-asset-group');
    if (mode !== '44') group.add(new Option(mode === '42' ? 'two' : 'base'));
    document.getElementById('clips').onchange = e => {
      prompt.textContent = prompt.textContent.replace(/【Video (\d+)】/g, (_, n) => `【Video ${+n + e.target.files.length}】`); prompt.oninput();  // KT 는 넣은 영상 수만큼 앞의 번호를 민다
      body.querySelector('[data-key=role]').innerHTML = '<option>reference_image</option>';  // 역할도 하나만 남긴다
      for (const file of e.target.files) body.insertAdjacentHTML('beforeend', `<div class="seedance-local-video-row ${mode === '43' ? 'invalid' : ''}"><button>【Video ${mode === '45' ? 1 : body.querySelectorAll('.seedance-local-video-row').length + 1}】</button>${file.name}</div>`);
    };
  }
  if (mode === '15') setTimeout(() => { const img = new Image(); img.src = URL.createObjectURL(new Blob(['x'])); body.querySelector('span').append(img); body.querySelector('[data-key=role]').hidden = true; }, 200);
  if (mode === '12') { body.insertAdjacentHTML('beforebegin', '<div hidden><button role=tab aria-selected=false onclick="report(`generate`)">생성</button><input type=number value=5 aria-label="Seedance 영상 길이"></div>'); }
  setTimeout(() => body.querySelector('[data-key=model]').add(new Option('dreamina-seedance-2-5-260628')), 600);  // 목록이 늦게 온다
  const prompt = body.querySelector('[contenteditable]'), shown = body.querySelector('span'), file = body.querySelector('[type=file]');
  prompt.onpaste = e => { e.preventDefault(); prompt.textContent = e.clipboardData.getData('text/plain'); prompt.oninput(); };  // KT 처럼 붙여넣기를 직접 처리한다
  prompt.oninput = () => { state.prompt = prompt.textContent; prompt.dataset.promptValue = state.prompt; };
  file.onchange = async () => { const name = file.files[0].name, size = (await file.files[0].arrayBuffer()).byteLength; if (mode !== '8') { state.file = name + ':' + size; state.ratio = 'adaptive'; const img = new Image(); img.src = URL.createObjectURL(file.files[0]); shown.append(img); if (mode === '4') setTimeout(() => img.remove(), 400); if (mode === '13') setTimeout(() => shown.append(img.cloneNode()), 300); if (mode === '14') setTimeout(() => shown.insertAdjacentHTML('beforeend', '<div class=seedance-reference-row></div>'), 300); if (mode === '2') img.src = URL.createObjectURL(new Blob(['other'])); } };  // KT 처럼 화면비를 되돌린다
  body.querySelectorAll('[data-key]').forEach(el => el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => { if (!(mode === '9' && el.dataset.key === 'ratio')) state[el.dataset.key] = el.value; }));
  // 모델마다 다른 칸. 생성 단계만 이름표가 칸과 묶여 있고, 생성 단계를 바꾸면 해상도도 바뀐다(draft 면 480p 로 잠김)
  const group = (key, name, inner) => `<div class=form-group><label class=form-label ${key === 'stage' ? 'for=stage' : ''}>${name}</label>${inner}</div>`;
  const pick = (key, values) => `<select id=${key} data-more=${key}>${values.map(v => `<option value="${v}">${v || 'Default'}</option>`).join('')}</select>`;
  const box = (key, name) => `<label><input type=checkbox data-more=${key}>${name}</label>`;
  let shownFor = '';
  const drawMore = () => {
    if (shownFor === state.model) return; shownFor = state.model;
    const old = state.model.includes('2-0');
    more.innerHTML = (old ? group('bitrate', '비트레이트 모드', pick('bitrate', ['high', 'standard'])) + group('tier', 'Service Tier', pick('tier', ['', 'flex']))
      : group('stage', '생성 단계', pick('stage', ['normal', 'draft'])) + `<select data-more=task aria-label="Seedance 참조 작업 유형"><option>auto</option><option>edit</option></select>`)
      + group('seed', 'Seed', `<input type=number data-more=seed max=${mode === '16' ? 100 : 4294967295}>`) + box('audio', '오디오 생성') + box('last_frame', '마지막 프레임') + box('watermark', '워터마크') + (mode === '17' ? box('watermark', '워터마크') : '')
      + (mode === '19' ? '<label><input type=checkbox checked>다른 것</label>' : '');
    if (mode === '20') more.querySelector('[data-more=seed]').type = 'checkbox';
    more.querySelectorAll('[data-more]').forEach(el => el.addEventListener(el.type === 'number' ? 'input' : 'change', () => {
      if (mode === '18' && el.dataset.more === 'watermark') { state.pressed = (state.pressed ?? 0) + 1; setTimeout(() => { state.watermark = !state.watermark; }, 3700); return; }  // 늦게 바뀌는 화면
      state[el.dataset.more] = el.type === 'checkbox' ? el.checked : el.value;
      if (el.dataset.more === 'stage') state.resolution = el.value === 'draft' ? '480p' : '1080p'; }));
  };
  setInterval(() => { drawMore(); more.querySelectorAll('[data-more]').forEach(el => { if (el.type === 'checkbox') el.checked = state[el.dataset.more]; else el.value = state[el.dataset.more]; });
    body.querySelector('[data-key=resolution]').disabled = state.stage === 'draft' && !state.model.includes('2-0');
    body.querySelectorAll('[data-key]').forEach(el => { el.value = state[el.dataset.key]; }); body.querySelector('[data-key=role]').disabled = !state.file; report('state'); }, 50);
}
if (mode === '3') setTimeout(() => history.pushState(0, '', '/projects/3/sequences/1/shots/2'), 500);
if (mode === '6') history.replaceState(0, '', '/login'); else drawTabs();
</script>"""


@pytest.fixture
def fake_kt(monkeypatch, tmp_path):
    if os.name != "nt" or not clean_feed_window.find_browser():
        pytest.skip("윈도우와 크롬이 있어야 한다")
    seen = {"generate": 0, "state": {}, "page": PAGE, "api": {}}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            found = seen["api"].get(self.path) if self.path.startswith("/api/") else None
            if isinstance(found, tuple):
                code, location = found
                self.send_response(code)
                if location:
                    self.send_header("Location", location)
                self.end_headers()
                return
            body = seen["page"].encode() if found is None else found if isinstance(found, bytes) else json.dumps(found).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/api/seedance/asset-library/assets/upload":
                seen["upload"](self.headers["Content-Type"], raw)
            else:
                body = json.loads(raw)
            if self.path.startswith("/api/"):  # 가짜 KT 큐(test_kt_submit). None 이면 답 없이 끊는다
                answer = seen["post"](self.path)
                if answer:
                    out = json.dumps(answer[1]).encode()
                    self.send_response(answer[0]); self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                return
            if self.path == "/generate":
                seen["generate"] += 1
            else:
                seen["state"] = body
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_port}"
    profile = tmp_path / "kt"
    monkeypatch.setattr(kt_window, "KT_ORIGIN", origin)
    monkeypatch.setattr(kt_window, "profile_dir", lambda browser, account: profile)

    def spec(shot=1, **change):
        base = kt_window.KtFill(url=f"{origin}/projects/{shot}/sequences/1/shots/1", model="dreamina-seedance-2-5-260628", ratio="16:9", duration=5,
                                resolution="480p", prompt="  첫째 줄\n둘째 \"줄\"\n\n  끝\u00a0\n", image_role="reference_image", image=_png())
        return replace(base, **change)

    try:
        yield SimpleNamespace(seen=seen, spec=spec, profile=profile, fill=lambda one: kt_window.fill(one, "local", extra=("--headless=new",)))
    finally:
        ws = kt_window._connect(profile)
        if ws:
            kt_window._Tab(ws, time.monotonic() + 5)._post("Browser.close", {})
            ws.close()
        end = time.monotonic() + 10
        while kt_window._in_use(profile) and time.monotonic() < end:
            time.sleep(0.1)
        server.shutdown()
        server.server_close()


def _settled(fake, **want):
    end = time.monotonic() + 3
    while True:  # 앞서 채운 탭도 자기 상태를 계속 보낸다 — 맞는 것을 본 그때의 값을 돌려준다
        got = fake.seen["state"]
        if all(got.get(k) == v for k, v in want.items()) or time.monotonic() >= end:
            return got
        time.sleep(0.02)


def test_fills_every_field_reuses_window_and_never_generates(fake_kt):
    fake_kt.fill(fake_kt.spec())
    size = len(_png())
    want = {"model": "dreamina-seedance-2-5-260628", "ratio": "16:9", "duration": "5", "resolution": "480p", "role": "reference_image", "prompt": "  첫째 줄\n둘째 \"줄\"\n\n  끝\u00a0\n"}
    got = _settled(fake_kt, **want)
    assert {k: got[k] for k in want} == want and got["file"].endswith(f".png:{size}")
    assert {k: got[k] for k in DEFAULTS} == DEFAULTS  # 카드에서 안 고른 옵션은 KT 에 남아 있던 값이 아니라 기본값이다
    port = (fake_kt.profile / "DevToolsActivePort").read_text()
    # 같은 창에 다시 — 앞 그림이 남지 않는다
    fake_kt.fill(fake_kt.spec(image=None, duration=9))
    assert _settled(fake_kt, duration="9", file="")["file"] == ""
    assert (fake_kt.profile / "DevToolsActivePort").read_text() == port
    assert fake_kt.seen["generate"] == 0


DEFAULTS = {"stage": "normal", "seed": "", "audio": True, "last_frame": False, "watermark": False}


def test_seedance_options_are_filled_and_checked(fake_kt, monkeypatch):
    fake_kt.fill(fake_kt.spec(extras={"stage": "draft", "seed": "-1", "audio": "off", "last_frame": "on", "watermark": "on"}))
    want = {"stage": "draft", "resolution": "480p", "seed": "-1", "audio": False, "last_frame": True, "watermark": True, "role": "reference_image"}
    got = _settled(fake_kt, **want)
    assert {k: got[k] for k in want} == want
    fake_kt.fill(fake_kt.spec(resolution="1080p"))  # 생성 단계가 해상도를 바꾼 뒤에 해상도를 넣는다
    assert _settled(fake_kt, resolution="1080p")["stage"] == "normal"
    old = "dreamina-seedance-2-0-260128"
    fake_kt.fill(fake_kt.spec(model=old, extras={"bitrate": "standard", "tier": "flex", "seed": "4294967295"}))
    want = {"model": old, "bitrate": "standard", "tier": "flex", "seed": "4294967295", "audio": True, "watermark": False}
    got = _settled(fake_kt, **want)
    assert {k: got[k] for k in want} == want
    fake_kt.fill(fake_kt.spec(model=old, image=None, resolution="720p"))
    want = {"model": old, "bitrate": "high", "tier": "", "seed": "", "resolution": "720p"}
    got = _settled(fake_kt, **want)
    assert {k: got[k] for k in want} == want
    fake_kt.fill(fake_kt.spec(18))  # 켜져 있던 워터마크가 늦게 꺼져도 한 번만 누른다
    assert _settled(fake_kt, pressed=1, watermark=False).get("pressed") == 1
    real_until = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real_until(self, code, min(seconds, 1.5), done, *args))
    with pytest.raises(kt_window.KtFillError, match="카드와 다름"):  # 카드가 모르는 체크 상자가 켜져 있음
        fake_kt.fill(fake_kt.spec(19))
    with pytest.raises(kt_window.KtFillError, match="42 값을 받지 않음"):  # Seed 묶음의 칸이 숫자 칸이 아님
        fake_kt.fill(fake_kt.spec(20, extras={"seed": "42"}))
    with pytest.raises(kt_window.KtFillError, match="101 값을 받지 않음"):  # KT 가 더 작은 수만 받는 화면
        fake_kt.fill(fake_kt.spec(16, extras={"seed": "101"}))
    with pytest.raises(kt_window.KtFillError, match="값을 받지 않음"):  # 같은 이름의 칸이 둘
        fake_kt.fill(fake_kt.spec(17))
    assert fake_kt.seen["generate"] == 0


def test_open_tabs_are_left_alone(fake_kt):
    first, other = fake_kt.spec(image=None), fake_kt.spec(10, image=None)
    fake_kt.fill(first)
    fake_kt.fill(other)
    fake_kt.fill(replace(first, prompt="다시"))  # 같은 샷도 새 탭 — 앞 탭은 그대로다
    ws = kt_window._connect(fake_kt.profile)
    tab = kt_window._Tab(ws, time.monotonic() + 5)
    pages = [t for t in tab.send("Target.getTargets")["targetInfos"] if t["type"] == "page"]
    assert sorted(t["url"] for t in pages) == sorted([first.url, first.url, other.url])
    prompts = set()
    for page in pages:
        tab.session = None
        tab.session = tab.send("Target.attachToTarget", targetId=page["targetId"], flatten=True)["sessionId"]
        prompts.add((page["url"], tab.value("read")["prompt"]))
    ws.close()
    assert prompts == {(first.url, first.prompt), (first.url, "다시"), (other.url, other.prompt)}


def test_questions_on_screen_are_left_to_the_person():
    sent = []
    ws = SimpleNamespace(send=lambda raw: sent.append(json.loads(raw)["method"]),
                         recv=lambda timeout: json.dumps({"method": "Page.javascriptDialogOpening", "params": {"type": "beforeunload"}}))
    with pytest.raises(kt_window.KtFillError, match="확인할 창"):
        kt_window._Tab(ws, time.monotonic() + 5).send("Page.enable")
    assert sent == ["Page.enable"]


def test_failures_say_why_and_can_be_retried(fake_kt, monkeypatch):
    real_until = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real_until(self, code, min(seconds, 1.5), done, *args))
    for shot, reason in [(6, "로그인"), (7, "'모델' 칸을 못 찾음"), (9, "카드와 다름"), (8, "이미지를 받지 않음 · 이미지는 KT에 넘어갔을 수 있음"),
                         (11, "카드와 다름"), (4, "카드와 다름 · 이미지는"), (13, "KT"), (14, "카드와 다름"), (2, "다른 이미지가 들어가 있음"), (3, "다른 화면으로 바뀜")]:
        with pytest.raises(kt_window.KtFillError, match=reason):
            fake_kt.fill(fake_kt.spec(shot))
    with pytest.raises(kt_window.KtFillError, match="21:9"):
        fake_kt.fill(fake_kt.spec(ratio="21:9"))
    with pytest.raises(kt_window.KtFillError, match="카드와 다름"):  # 글만 보내는데 그림이 붙고 역할 칸은 숨음
        fake_kt.fill(fake_kt.spec(15, image=None))
    fake_kt.fill(fake_kt.spec())
    fake_kt.fill(fake_kt.spec(5, duration=7))  # 다른 탭으로 열렸으면 모델에 맞는 탭을 고른다
    assert _settled(fake_kt, duration="7")["duration"] == "7" and fake_kt.seen["generate"] == 0
    fake_kt.fill(fake_kt.spec(12, duration=8))  # 같은 이름의 숨은 칸과 탭은 쓰지 않는다
    assert _settled(fake_kt, duration="8")["duration"] == "8" and fake_kt.seen["generate"] == 0


def test_picture_is_sent_in_parts_and_only_to_its_shot(fake_kt, monkeypatch):
    monkeypatch.setattr(kt_window, "IMAGE_CHUNK", 10)
    fake_kt.fill(fake_kt.spec())
    assert _settled(fake_kt, role="reference_image")["file"].endswith(f":{len(_png())}")
    # 그림을 다 실은 뒤 넘기기 직전에 샷이 바뀌면 넘기지 않는다
    real = kt_window._Tab.value

    def moved(self, code, *args):
        if code == "give":
            self.send("Runtime.evaluate", expression="history.pushState(0, '', '/projects/1/sequences/1/shots/2')")
        return real(self, code, *args)
    monkeypatch.setattr(kt_window._Tab, "value", moved)
    with pytest.raises(kt_window.KtFillError, match="다른 화면으로 바뀜$"):
        fake_kt.fill(fake_kt.spec())
    assert _settled(fake_kt, file="")["file"] == ""
    monkeypatch.undo()
    ws = kt_window._connect(fake_kt.profile)  # 실패해도 실어 둔 그림은 화면에 남지 않는다
    tab = kt_window._Tab(ws, time.monotonic() + 5)
    target = next(t for t in tab.send("Target.getTargets")["targetInfos"] if t["type"] == "page" and t["url"].endswith("/shots/2"))
    tab.session = tab.send("Target.attachToTarget", targetId=target["targetId"], flatten=True)["sessionId"]
    left = tab.send("Runtime.evaluate", expression="[location.pathname, typeof window.__mvhubImage]", returnByValue=True)["result"]["value"]
    ws.close()
    assert left == ["/projects/1/sequences/1/shots/2", "undefined"]


def test_stuck_browser_cannot_hold_the_lock(monkeypatch):
    from websockets.sync.client import connect
    from websockets.sync.server import serve
    free = threading.Event()
    with serve(lambda ws: free.wait(20), "127.0.0.1", 0, max_queue=1) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.socket.getsockname()[1]

        def flood(tab, spec):
            while True:
                tab.ws.send("x" * 1_000_000)
        monkeypatch.setattr(clean_feed_window, "find_browser", lambda: ("chrome", "x"))
        monkeypatch.setattr(kt_window, "os", SimpleNamespace(name="nt"))
        monkeypatch.setattr(kt_window, "_open", lambda *args: connect(f"ws://127.0.0.1:{port}", proxy=None, close_timeout=1))
        monkeypatch.setattr(kt_window, "_drive", flood)
        monkeypatch.setattr(kt_window, "TOTAL_SECONDS", 0.5)
        began = time.monotonic()
        with pytest.raises(kt_window.KtFillError, match="연결이 끊김"):
            kt_window.fill(kt_window.KtFill(**SPEC), "local")
        free.set()
        server.shutdown()
    assert time.monotonic() - began < 8 and not kt_window._lock.locked()


def test_second_fill_is_refused_while_one_runs(monkeypatch):
    with kt_window._lock:
        with pytest.raises(kt_window.KtBusy):
            kt_window.fill(kt_window.KtFill(**SPEC), "local")
    monkeypatch.setattr(clean_feed_window, "find_browser", lambda: None)
    with pytest.raises(kt_window.KtFillError, match="크롬"):
        kt_window.fill(kt_window.KtFill(**SPEC), "local")
    assert not kt_window._lock.locked()
