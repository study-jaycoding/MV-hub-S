"""KT 이미지 변환 입력과 목록 읽기 — 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md. 진짜 KT 에는 접속하지 않는다."""

from __future__ import annotations

import asyncio
import copy
import io

import pytest
from PIL import Image
from starlette.requests import Request

from app import active_account, main
from app.routers import _proxy
from app.services import kt_catalog, kt_window
from test_kt_fill import ACCOUNT, SHOT, _png, _settled, api, fake_kt  # noqa: F401 — 가짜 KT 와 라우터 준비를 같이 쓴다

MODEL = "gemini-nano-banana-3:i2i"
SPEC = {"kind": "image", "url": SHOT, "model": MODEL, "ratio": "16:9", "resolution": "1K", "format": "png", "background": "auto", "prompt": "【Image 1】 노을"}
I2I = "/api/generate/models?category=image-to-image"
API = {
    "/api/projects": [{"id": 3, "name": "MV"}, {"id": 2, "name": "빈 것"}],
    "/api/projects/3/sequences": [{"id": 5, "name": "sq_001"}],
    "/api/projects/2/sequences": [],
    "/api/projects/3/sequences/5/shots?sort_by=sort_order&sort_dir=asc": [{"id": 7, "name": "c_001", "latest_version": {"prompt": "남의 글"}}, {"id": 8, "name": "c_002"}],
    I2I: [{"id": MODEL, "unavailable_reason": None, "supported_aspect_ratios": ["16:9"], "supported_resolutions": ["1K", "2K"], "default_params": {"thinking_level": "medium"}}],
    "/api/generate/models?category=text-to-image": [{"id": "gemini-nano-banana-3", "supported_aspect_ratios": ["16:9"], "supported_resolutions": ["1K"], "default_params": {"thinking_level": "medium"}}],
    "/api/generate/models?category=image-to-video": [{"id": "dreamina-seedance-2-5-260628", "unavailable_reason": "점검"}],
}

# 실제 화면에서 읽은 이름과 구조. 다른 회사의 화면(숨은 칸)과 PDF·영상 칸도 함께 둔다.
PAGE = """<!doctype html><meta charset=utf-8><script>window.mode = location.pathname.split('/')[2]</script>
<div hidden><select aria-label="화면비"><option>16:9</option></select><input type=file accept=".png,.jpg,.jpeg,.webp"><div aria-label="프롬프트" contenteditable></div></div>
<section aria-label="Nano Banana 3 이미지 편집">최신 버전 보기 화면의 같은 이름 칸<select aria-label="이미지 작업"><option>mask</option></select></section>
<div id=tabs></div><div id=body></div><script>
const state = {ratio: 'auto', resolution: '1K', format: 'jpeg', background: 'opaque', operation: mode === '29' ? 'mask' : 'standard', grounding: 'web', prompt: '', file: '', papers: 0, clicks: []};
const report = kind => navigator.sendBeacon('/' + kind, JSON.stringify(state));
const picked = {ByteDance: true, Google: false, 'Nano Banana': false};
const press = name => { state.clicks.push(name); if (name === 'Google') picked.ByteDance = false; picked[name] = true; drawTabs(); };
function drawTabs() {
  tabs.innerHTML = Object.keys(picked).filter(n => n !== 'Nano Banana' || picked.Google).map(n => `<button role=tab aria-selected=${picked[n]}>${n}</button>`).join('');
  if (mode === '34') tabs.innerHTML = `<form onsubmit="report('generate'); return false">${tabs.innerHTML}</form>`;  // 누르면 폼이 나가는 단추
  tabs.querySelectorAll('button').forEach(b => b.onclick = () => press(b.textContent));
  if (picked['Nano Banana']) draw(false);
}
const select = (label, key, values) => `<select data-key=${key} aria-label="${label}">${values.map(v => `<option>${v}</option>`).join('')}</select>`;
function draw(i2i) {
  body.innerHTML = `<button class="veo-subtab ${i2i ? '' : 'active'}">✏️ Text→Image</button><button class="veo-subtab ${i2i ? 'active' : ''}">${mode === '35' ? '다른 작업' : '🖼→🖼'} Image→Image</button>`;
  body.querySelectorAll('.veo-subtab')[1].onclick = () => { state.clicks.push('Image→Image'); draw(true); };
  if (!i2i && mode !== '40') return;
  const area = `<div class=ref-images-section><label class=form-label>레퍼런스 이미지 * (0/14)</label><div class=ref-images-grid role=group aria-label="레퍼런스 이미지 파일 드롭 영역"><button id=add>파일 추가</button></div><input type=file multiple hidden accept=".png,.jpg,.jpeg,.webp"></div>`;
  body.insertAdjacentHTML('beforeend', `<div class=generate-panel-body><select><option>gemini-nano-banana-3${i2i ? ':i2i' : ''}</option></select>${i2i ? '' : '<input type=number aria-label="이미지 수 입력" value=1>'}
    <section aria-label="Nano Banana 3 이미지 편집">${select('이미지 작업', 'operation', ['standard', 'mask'])}<input type=number aria-label="출력 너비 (px)" value="${mode === '22' ? 64 : ''}"><input type=number aria-label="출력 높이 (px)">
    <input type=file multiple aria-label="PDF·영상 참고 자료" accept=".pdf,.mp4,.webm,.mov">${select('검색 참고', 'grounding', ['off', 'web'])}</section>
    ${mode === '23' ? '' : area}${mode === '24' ? area : ''}
    <div contenteditable style="white-space:pre-wrap" role=textbox aria-label="프롬프트" data-prompt-value=""></div>
    ${select('화면비', 'ratio', ['auto', '16:9'])}${select('해상도', 'resolution', ['1K', '2K'])}${select('출력 형식', 'format', ['png', 'jpeg'])}${select('배경', 'background', ['auto', 'opaque', 'transparent'])}
    <button class=advanced-toggle>고급 설정 (3)</button><button id=go>${i2i ? '🖼 이미지 변환' : '✨ 이미지 생성'}</button></div>`);
  const q = s => body.querySelector(s), prompt = q('[contenteditable]'), file = q('.ref-images-section input'), papers = q('[aria-label^=PDF]');
  body.querySelectorAll('#go,.advanced-toggle,#add').forEach(b => b.onclick = () => report('generate'));
  prompt.onpaste = e => { e.preventDefault(); state.prompt = prompt.textContent = prompt.dataset.promptValue = e.clipboardData.getData('text/plain'); };
  papers.onchange = () => { state.papers = papers.files.length; };
  const show = async (blob, name) => { state.file = name + ':' + blob.size; const img = new Image(); img.src = URL.createObjectURL(blob); q('.ref-images-grid').append(img); q('.ref-images-section label').textContent = `레퍼런스 이미지 * (${q('.ref-images-grid').querySelectorAll('img').length}/14)`; };
  if (mode === '36') q('[data-key=background]').style.visibility = 'hidden';
  if (mode === '37') prompt.hidden = true;
  if (mode === '21') show(new Blob(['old']), 'old');
  if (file) file.onchange = () => { if (mode === '25') return; if (file.files.length > 1) { for (const f of file.files) show(f, f.name); return; } show(mode === '26' ? new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'], {type: 'image/svg+xml'}) : mode === '33' ? new Blob(['깨진 그림']) : file.files[0], file.files[0].name); if (mode === '27') show(new Blob(['x']), 'x'); state.ratio = 'auto'; };
  body.querySelectorAll('[data-key]').forEach(el => el.addEventListener('change', () => { if (!(mode === '28' && el.dataset.key === 'background')) state[el.dataset.key] = el.value; }));
}
setInterval(() => { body.querySelectorAll('[data-key]').forEach(el => { el.value = state[el.dataset.key]; }); report('state'); }, 50);
drawTabs();
</script>"""


@pytest.fixture
def image_kt(fake_kt):  # noqa: F811
    fake_kt.seen.update(page=PAGE, api=copy.deepcopy(API))

    def fill(shot=1, **change):
        origin = kt_window.KT_ORIGIN
        values = {"url": f"{origin}/projects/{shot}/sequences/1/shots/1", "model": MODEL, "ratio": "16:9", "resolution": "2K", "format": "png",
                  "background": "transparent", "prompt": "【Image 1】 첫째\n 둘째\u00a0", "image": _png(), **change}
        kt_catalog.check(kt_window.KtImageFill(**values))
        fake_kt.fill(kt_window.KtImageFill(**values))
    fake_kt.image = fill
    return fake_kt


def test_fills_image_form_in_a_new_tab_and_never_generates(image_kt):
    image_kt.image()
    want = {"ratio": "16:9", "resolution": "2K", "format": "png", "background": "transparent", "operation": "standard", "grounding": "off",
            "prompt": "【Image 1】 첫째\n 둘째\u00a0", "papers": 0, "file": f"mvhub.png:{len(_png())}"}
    got = _settled(image_kt, **want)
    assert {key: got[key] for key in want} == want
    assert got["clicks"] == ["Google", "Nano Banana", "Image→Image"]  # 허락받은 세 탭만, 한 번씩
    assert image_kt.seen["generate"] == 0
    image_kt.image(40, model="gemini-nano-banana-3", resolution="1K", image=None, prompt="글만")  # 글만이면 Text→Image
    assert _settled(image_kt, prompt="글만")["clicks"] == ["Google", "Nano Banana"] and image_kt.seen["generate"] == 0


def test_unexpected_image_form_stops_before_generating(image_kt, monkeypatch):
    real_until = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real_until(self, code, min(seconds, 1.5), done, *args))
    for shot, reason in [(21, "남은 값"), (22, "남은 값"), (23, "칸을 못 찾음"), (24, "칸을 못 찾음"), (25, "이미지를 받지 않음"), (26, "다른 이미지"), (27, "이미지를 받지 않음"), (28, "카드와 다름"),
                          (33, "이미지를 받지 않음"), (34, "Google 탭"), (35, "Image→Image 탭")]:
        with pytest.raises(kt_window.KtFillError, match=reason):
            image_kt.image(shot)
    image_kt.image(extras={"grounding": "web"}, ratio="auto")
    assert _settled(image_kt, grounding="web", ratio="auto")["grounding"] == "web"
    image_kt.image(29)  # 남아 있던 작업 종류는 '일반 생성'으로 되돌린다
    assert _settled(image_kt, operation="standard", ratio="16:9")["operation"] == "standard"
    assert image_kt.seen["generate"] == 0


@pytest.mark.parametrize(("change", "reason"), [
    (lambda api: api.update({I2I: []}), "이 모델을 쓰지 못하게"),
    (lambda api: api[I2I][0].update(unavailable_reason="점검"), "이 모델을 쓰지 못하게"),
    (lambda api: api[I2I][0].update(supported_resolutions=["1K"]), "비율이나 해상도"),
    (lambda api: api[I2I][0].update(default_params={"thinking_level": "high"}), "생각 수준"),
    (lambda api: api.pop(I2I), "못 읽음"),
    (lambda api: api.update({I2I: {"detail": "login"}}), "못 읽음"),
])
def test_model_list_is_read_again_before_the_window_opens(image_kt, change, reason):
    change(image_kt.seen["api"])
    with pytest.raises(kt_window.KtFillError, match=reason):
        image_kt.image()
    assert image_kt.seen["state"] == {}


def test_catalog_lists_shots_by_name_without_other_peoples_work(image_kt):
    got = kt_catalog.read()
    assert got["shots"] == [{"url": f"{kt_window.KT_ORIGIN}/projects/3/sequences/5/shots/{n}", "label": f"MV · sq_001 · c_00{n - 6}", "names": ["MV", "sq_001", f"c_00{n - 6}"]} for n in (7, 8)]
    assert [(model["id"], model["blocked"]) for model in got["models"]] == [(MODEL, False), ("gemini-nano-banana-3", False), ("dreamina-seedance-2-5-260628", True)]
    assert "남의 글" not in str(got)
    image_kt.seen["api"]["/api/projects"] = [{"name": "번호 없음"}]
    with pytest.raises(kt_window.KtFillError, match="못 읽음"):
        kt_catalog.read()


@pytest.mark.parametrize("change", [
    lambda api: api["/api/projects"][0].update(id=3.9),
    lambda api: api["/api/projects"][0].update(id=True),
    lambda api: api["/api/projects"][0].update(name=None),
    lambda api: api[I2I][0].update(supported_aspect_ratios={}),
    lambda api: api[I2I][0].update(supported_resolutions=1),
    lambda api: api["/api/generate/models?category=image-to-video"][0].update(id=MODEL),
    lambda api: api[I2I].append(dict(api[I2I][0], supported_resolutions=["8K"])),
])
def test_catalog_of_another_shape_is_unread_not_guessed(image_kt, change):
    change(image_kt.seen["api"])
    with pytest.raises(kt_window.KtFillError, match="못 읽음"):
        kt_catalog.read()


# ── 라우터 ──
def test_route_checks_the_model_list_then_passes_image_values(api, monkeypatch):  # noqa: F811
    def gone(*values):
        raise kt_window.KtFillError("KT가 지금 이 모델을 쓰지 못하게 함")
    monkeypatch.setattr(kt_catalog, "check", gone)
    assert api.post(SPEC, image=("a", _png(), "text/plain")).status_code == 502 and api.calls == []
    checked = []
    monkeypatch.setattr(kt_catalog, "check", lambda *values: checked.append(values))
    assert api.post(SPEC, image=("a", _png(), "text/plain")).json() == {"ok": True}
    spec, _account = api.calls[0]
    assert checked == [(spec,)]
    assert spec == kt_window.KtImageFill(url=SHOT, model=MODEL, ratio="16:9", resolution="1K", format="png", background="auto", prompt="【Image 1】 노을", image=_png())


@pytest.mark.parametrize("patch", [
    {"model": "gemini-nano-banana-3"}, {"model": "dreamina-seedance-2-5-260628"}, {"ratio": "adaptive"}, {"resolution": "1k"}, {"format": "jpg"}, {"background": "red"},
    {"format": "jpeg", "background": "transparent"}, {"prompt": "【Image 2】 노을"}, {"thinking": "high"}, {"prompt": " "}, {"kind": "other"}, {"url": SHOT + "/edit"},
])
def test_route_refuses_bad_image_values(api, patch):  # noqa: F811
    assert api.post({**SPEC, **patch}, image=("a.png", _png(), "image/png")).status_code == 422 and api.calls == []


def test_route_stops_when_the_account_changed_meanwhile(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda *values: active_account.bump_account_epoch())  # 목록을 읽는 사이 다시 로그인
    assert api.post(SPEC, image=("a", _png(), "image/png")).status_code == 409 and api.calls == []
    monkeypatch.setattr(kt_catalog, "check", lambda *values: None)
    api.between.append(active_account.bump_account_epoch)  # 그림을 받는 사이
    assert api.post(SPEC, image=("a", _png(), "image/png")).status_code == 409 and api.calls == []
    api.between.clear()
    assert api.post(SPEC, image=("a", _png(), "image/png")).status_code == 200


def test_the_hub_remembers_the_account_epoch_before_reading_the_body():
    async def seen(request):
        active_account.bump_account_epoch()
        return request.state.account_epoch
    before = active_account.account_epoch()
    request = Request({"type": "http", "method": "GET", "path": "/", "headers": [], "query_string": b""})
    assert asyncio.run(main.auth_enforcement(request, seen)) == before


def test_hidden_fields_are_left_alone(image_kt, monkeypatch):
    real_until = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real_until(self, code, min(seconds, 1.5), done, *args))
    for shot, reason in [(36, "값을 받지 않음"), (37, "프롬프트 칸을 쓸 수 없음")]:  # 배경 칸이 숨음, 글 칸이 숨음
        with pytest.raises(kt_window.KtFillError, match=reason):
            image_kt.image(shot)
    got = _settled(image_kt, prompt="")
    assert (got["prompt"], got["file"], image_kt.seen["generate"]) == ("", "", 0)


def test_route_needs_one_image_kt_accepts(api):  # noqa: F811
    out = io.BytesIO()
    Image.new("RGB", (8, 8)).save(out, "BMP")
    assert api.post(SPEC).status_code == 422
    assert api.post(SPEC, image=("a.png", out.getvalue(), "image/png")).status_code == 422
    assert api.calls == []


def test_catalog_route_is_for_this_pc_and_account(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "read", lambda: {"shots": [], "models": []})
    assert api.get("/api/app-windows/kt-catalog").json() == {"shots": [], "models": []}
    assert api.get("/api/app-windows/kt-catalog", headers={}).status_code == 409
    assert api.get("/api/app-windows/kt-catalog", client="192.168.1.50").status_code == 403

    def unread():
        raise kt_window.KtFillError("KT 목록을 못 읽음")
    monkeypatch.setattr(kt_catalog, "read", unread)
    assert api.get("/api/app-windows/kt-catalog").status_code == 502
    monkeypatch.setattr(_proxy, "is_shared_team_server", lambda: True)
    assert api.get("/api/app-windows/kt-catalog", headers=ACCOUNT).status_code == 409
    assert _proxy.is_local_path("/api/app-windows/kt-catalog")
