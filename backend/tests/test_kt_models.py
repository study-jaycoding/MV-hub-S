"""KT 와 MV Hub 에 모두 있는 모델 — 화면마다 채우고 한 번 등록한다. 가짜 KT 만 쓴다. 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md"""

from __future__ import annotations

import hashlib
import io
import json
import os
import struct
import time
from dataclasses import replace

import pytest
from PIL import Image

from app.routers import kt
from app.services import kt_catalog, kt_screens, kt_submit, kt_window
from test_mp4_picture import box, moov, mp4, trak
from test_kt_fill import SPEC as VIDEO
from test_kt_fill import _png, _settled, api, fake_kt  # noqa: F401

# 실제 화면에서 읽은 이름과 구조. 세 회사의 판이 늘 함께 있고 고른 것만 보인다.
PAGE = """<!doctype html><meta charset=utf-8><script>window.mode = location.pathname.split('/')[2]</script>
<button role=tab>ByteDance</button><button role=tab>Kling</button><button role=tab>fal.ai</button><div id=subs></div>
<div id=root></div><script>
const TABS = {Kling: [], 'fal.ai': ['Text → Image', 'Image → Video'], ByteDance: ['Seedance', 'Seedream', '레이어 분해', '생성·편집']};
const KLING = ['kling-v4', 'kling-v4-flash', 'kling-v4-5-preview'], FAL = ['', 'prime/'].flatMap(p => ['image', 'reference'].map(k => `alibaba/happy-wan/${p}${k}-to-video`));
const state = {provider: mode === '2' ? 'ByteDance' : 'Kling', sub: '', last: '', model: '', prompt: '', files: [], clicks: [], values: {}, on: {'워터마크 결과도 생성': true, 'AI 워터마크': true}};
let made = 0;  // 판마다 같은 이름의 칸이 있어 id 는 따로
const report = kind => navigator.sendBeacon('/' + kind, JSON.stringify(state));
const pick = (name, values, by = 'label') => { const ids = values.map(v => v.split('=')[0]); if (!ids.includes(state.values[name])) state.values[name] = ids[0];
  return by === 'aria' ? `<select data-key="${name}" aria-label="${name}">${values.map(v => `<option value="${v.split('=')[0]}">${v.split('=').pop()}</option>`).join('')}</select>` : `<label for="f-${++made}">${name}</label><select id="f-${made}" data-key="${name}">${values.map(v => `<option>${v}</option>`).join('')}</select>`; };
const seconds = to => Array.from({length: to - 2}, (_, i) => String(i + 3));
const words = name => `<div class="resizable-prompt-input" contenteditable=true aria-label="${name}" style="white-space:pre-wrap" data-prompt-value=""></div>`;
const panels = {
  Kling() {
    const model = state.values['Kling 모델'] || KLING[0], preview = model === KLING[2], flash = model === KLING[1];
    const rows = state.files.map(f => `<li>${f.role === "reference_video" ? "" : `<img src="${f.url}">`}<div><strong>${f.name}</strong><span>${{first_frame: '첫 프레임', last_frame: '끝 프레임', reference_image: '참조 이미지', reference_video: '참조 영상'}[f.role]}</span><button type=button>제거</button></div></li>`).join('');
    const kind = state.values['생성 방식'];
    return `<div class="generate-panel kling-panel"><div class=generate-panel-body>${pick('Kling 모델', ['', ...KLING])}${pick('생성 방식', ['auto', 'text', 'image', ...(preview ? [] : ['omni'])])}${words('Kling 프롬프트')}
      ${kind === 'text' ? '' : pick('추가할 입력 역할', ['first_frame', 'last_frame', ...(kind === 'omni' ? ['reference_image', 'reference_video'] : [])])}<input type=file multiple hidden aria-label="Kling 참조 파일" accept=".png,.jpg,.jpeg"><ul class=kling-reference-list>${rows}</ul>
      ${pick('해상도', flash ? ['720p'] : preview ? ['1080p', '480p'] : ['1080p', '720p', '4k'])}${preview || flash ? '' : (mode === '8' ? '<label>다이내믹 레인지<input type=checkbox data-key="다이내믹 레인지"></label>' : pick('다이내믹 레인지', ['hdr', 'sdr']))}${pick('영상 길이 (초)', seconds(preview ? 42 : flash ? 20 : 30))}
      ${preview && kind === 'image' ? '' : pick('화면비', ['16:9', 'adaptive', '9:16'])}${preview ? pick('프롬프트 모드', ['precision', 'director']) : ''}
      <label><button type=${mode === '6' ? 'submit' : 'button'} role=switch class=toggle-switch data-on="워터마크 결과도 생성" ${mode === '7' ? '' : 'aria-label="워터마크 결과도 생성"'} aria-checked=true><i></i></button>워터마크 결과도 생성</label></div><div class=generate-panel-footer><button id=go>🚀 비디오 생성</button></div></div>`;
  },
  'fal.ai'() {
    const model = state.values['fal.ai 모델'] || FAL[1], one = model.includes('image-to');
    const list = (video, end = false) => state.files.filter(f => f.video === video && f.end === end).map((f, i) => `<li><span title="${f.name}">${i + 1}. ${f.name}</span><button type=button>제거</button></li>`).join('');
    return `<div class=generate-panel><div class=generate-panel-body>${pick('fal.ai 모델', FAL, 'aria')}<fieldset class=fal-media-input><ul>${list(false)}</ul><input type=file multiple aria-label="${one ? 'Start Image URL' : 'Reference Image URLs'} 파일 선택"></fieldset>
      ${one ? (mode === '44' ? '' : '<fieldset class=fal-media-input><ul>' + list(false, true) + '</ul><input type=file aria-label="End Image URL 파일 선택"></fieldset>') : '<fieldset class=fal-media-input><ul>' + list(true) + '</ul><input type=file multiple aria-label="Reference Video URLs 파일 선택"></fieldset>'}<textarea class="form-textarea resizable-prompt-input"></textarea>${pick('Resolution', ['2=1080p', '-1=선택', '0=480p', ...(mode === '5' ? ['1=768p'] : ['1=720p']), ...(model.includes('prime') ? ['3=4k'] : [])], 'aria')}
      ${pick('Aspect Ratio', ['0=adaptive', '-1=선택', '1=21:9', '2=16:9', '3=4:3', '4=1:1', '5=3:4', '6=9:16'], 'aria')}${pick('Duration 형식', ['1=자동 (null)', '0=정수'], 'aria')}<input type=number aria-label=Duration data-key=Duration></div><div class=generate-panel-footer><button id=go>🚀 비디오 생성</button></div></div>`;
  },
  ByteDance() {
    const rows = state.files.map((f,i) => `<div class="nano-reference-row seedream-reference-row"><button type=button class=seedream-reference-preview><img src="${f.url}"></button><button type=button class=seedance-reference-token>【Image ${i+1}】</button></div>`).join('');
    return `<div class="generate-panel seedream-panel"><div class=generate-panel-body>${pick('모델', ['dola-seedream-5-5-261028'])}${pick('크기 방식', ['custom', 'tier'])}<div class=ref-images-section><input type=file multiple hidden></div>${rows}
      ${words('프롬프트')}${pick('해상도', ['2K', '1K', '3840x2160'])}${pick('파일 형식', ['jpeg', 'png'])}${pick('프롬프트 최적화', ['standard'])}${pick('배경', ['opaque', 'auto'])}<label><input type=checkbox data-on="AI 워터마크">AI 워터마크</label>${mode === '3' ? '<label><input type=checkbox checked>다른 것</label>' : ''}<button id=go>이미지 생성 큐 추가</button></div></div>`;
  },
};
function draw() {
  document.querySelectorAll('body > [role=tab]').forEach(t => { t.setAttribute('aria-selected', t.textContent === state.provider); t.onclick = () => { state.clicks.push(t.textContent); state.provider = t.textContent; draw(); }; });
  subs.innerHTML = TABS[state.provider].map(n => `<button role=tab aria-selected=${[state.sub, state.last].includes(n)}>${n}</button>`).join('');
  subs.querySelectorAll('button').forEach(t => t.onclick = () => { state.clicks.push(t.textContent); state[/레이어|생성/.test(t.textContent) ? 'last' : 'sub'] = t.textContent; draw(); });
  root.innerHTML = Object.keys(panels).map(name => `<div class=preserved-workspace ${name === state.provider ? '' : 'hidden'}>${panels[name]()}</div>`).join('');
  const here = root.querySelector('.preserved-workspace:not([hidden])'), prompt = here.querySelector('.resizable-prompt-input');
  prompt.onpaste = e => { e.preventDefault(); state.prompt = e.clipboardData.getData('text/plain'); show(); };
  prompt.oninput = () => { state.prompt = prompt.value; };
  here.querySelectorAll('input[type=file]').forEach(input => input.onchange = () => {
    const role = state.values['추가할 입력 역할'];
    const files = [...input.files].map(f => ({name: f.name, size: f.size, url: URL.createObjectURL(f), role, video: f.name.endsWith('.mp4'), end: input.ariaLabel?.startsWith('End') !== (mode === '45') && !!input.ariaLabel?.includes('Image URL 파일')}));
    if (mode === '41') files.reverse();
    if (mode === '42' && files.length === 2) files[1].url = files[0].url;
    state.files.push(...files);
    if (mode === '43' && state.files.length === 2) [state.files[0].role, state.files[1].role] = [state.files[1].role, state.files[0].role];
    if (mode === '4') state.files.push(state.files[0]);
    draw();
  });
  here.querySelectorAll('[data-key]').forEach(el => el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => { state.values[el.dataset.key] = el.value; if (el.dataset.key === 'fal.ai 모델') state.files = []; if (/모델|방식|추가할 입력 역할/.test(el.dataset.key)) draw(); }));
  here.querySelectorAll('[data-on]').forEach(el => el.onclick = () => { state.on[el.dataset.on] = !state.on[el.dataset.on]; state.clicks.push(el.dataset.on); if (mode === '6') report('generate'); });
  here.querySelector('#go').onclick = async () => { report('generate'); await fetch('/api/generation-jobs/rating-status'); fetch('/api/generation-jobs/form', {method: 'POST', body: '{}'}); };
  here.querySelectorAll('li button,.generate-panel-body > button:not(#go)').forEach(b => b.onclick = () => report('generate'));
  show();
}
function show() {
  const here = root.querySelector('.preserved-workspace:not([hidden])'), prompt = here.querySelector('.resizable-prompt-input');
  const input = here.querySelector('[aria-label="Kling 참조 파일"]');
  if (input) input.accept = state.values['추가할 입력 역할'] === 'reference_video' ? '.mp4,.mov' : '.png,.jpg,.jpeg';
  here.querySelectorAll('[data-key]').forEach(el => { el.value = state.values[el.dataset.key] ?? ''; });
  here.querySelectorAll('[data-on]').forEach(el => { const on = state.on[el.dataset.on]; if (el.type === 'checkbox') el.checked = on; else el.setAttribute('aria-checked', on); });
  if (prompt.tagName === 'TEXTAREA') prompt.value = state.prompt; else if (prompt.dataset.promptValue !== state.prompt) prompt.dataset.promptValue = prompt.textContent = state.prompt;
}
draw(); setInterval(() => { show(); report('state'); }, 50);
</script>"""

SD2, FALS = "dreamina-seedance-2-0-260128", "alibaba/happy-wan/"
KLING = [
    ("kling-v4", "reference_image", {"생성 방식": "omni", "해상도": "720p", "다이내믹 레인지": "sdr", "영상 길이 (초)": "7", "화면비": "9:16"}),
    ("kling-v4-flash", None, {"생성 방식": "text", "해상도": "720p", "영상 길이 (초)": "7", "화면비": "9:16"}),
    ("kling-v4-5-preview", "first_frame", {"생성 방식": "image", "해상도": "480p", "영상 길이 (초)": "7", "프롬프트 모드": "director"}),
    (FALS + "image-to-video", "first_frame", {"Resolution": "1", "Aspect Ratio": "0", "Duration 형식": "0", "Duration": "7"}),
    (FALS + "prime/reference-to-video", "reference_image", {"Resolution": "3", "Aspect Ratio": "6", "Duration 형식": "0", "Duration": "7"}),
]
SIZE = {"kling-v4-5-preview": "480p", FALS + "prime/reference-to-video": "4k"}


@pytest.fixture
def queue(fake_kt, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(kt_submit, "folder", lambda account: tmp_path / "attempts")
    jobs = {"jobs": [], "recent_terminal_jobs": []}
    fake_kt.seen.update(page=PAGE, api={"/api/generation-jobs?limit=200": jobs, "/api/generation-jobs/rating-status": {}})

    def submit(spec, job_type):
        def post(path):
            jobs["jobs"].append({"id": len(jobs["jobs"]) + 1, "status": "queued", "shot_id": 1, "model_id": spec.model, "job_type": job_type, "result_json": None, "result_version_ids": []})
            return 200, {"id": len(jobs["jobs"]), "status": "queued"}
        fake_kt.seen["post"] = post
        return kt_submit.submit(spec, "local", lambda: None, extra=("--headless=new",))
    fake_kt.submit, fake_kt.jobs = submit, jobs
    return fake_kt


def _url(shot=1):
    return f"{kt_window.KT_ORIGIN}/projects/{shot}/sequences/1/shots/1"


def _with_files(queue, prompt, count):
    """파일은 프롬프트 뒤에 들어가고 상태는 조금 늦게 온다 — 다 들어간 것을 본 그때의 상태를 준다."""
    end = time.monotonic() + 3
    while True:
        got = _settled(queue, prompt=prompt)
        if len(got["files"]) == count or time.monotonic() >= end:
            return got
        time.sleep(0.02)


@pytest.mark.parametrize(("model", "role", "want"), KLING)
def test_video_models_are_filled_and_registered_once(queue, model, role, want):
    ratio = "adaptive" if role == "first_frame" else "9:16"
    spec = kt_window.KtFill(url=_url(), model=model, ratio=ratio, duration=7, resolution=SIZE.get(model, "720p"), prompt="노을\n둘째", image_role=role or "reference_image", image=_png() if role else None)
    queue.fill(spec)
    got = _with_files(queue, spec.prompt, bool(role))
    assert {key: got["values"].get(key) for key in want} == want and queue.seen["generate"] == 0
    assert [(one["name"].startswith("mvhub-"), one["size"]) for one in got["files"]] == ([(True, len(_png()))] if role else [])
    if model.startswith("kling"):
        assert got["on"]["워터마크 결과도 생성"] is False and got["clicks"].count("워터마크 결과도 생성") == 1  # 켜져 있던 것을 한 번만 눌러 끈다
    if model.startswith("kling") and role:
        assert got["files"][0]["role"] == role
    first = queue.submit(spec, "image-to-video")
    assert (first["state"], first["job_id"]) == ("accepted", 1)
    assert queue.submit(spec, "image-to-video")["existing"] is True and len(queue.jobs["jobs"]) == 1
    # 영상의 결과는 목록이 아니라 하나로 온다
    queue.jobs["jobs"][0].update(status="succeeded", result_json={"id": 6, "generation_params": {"generation_job_id": 1}}, result_version_ids=[6])
    assert kt_submit.look("local", first["id"])["state"] == "done"


def _options(model, extras, resolution="1080p", shot=1):
    role = "first_frame" if model == "kling-v4-5-preview" else "reference_image"
    return kt_window.KtFill(url=_url(shot), model=model, ratio="adaptive", duration=7, resolution=resolution, prompt="노을", image_role=role, extras=extras)


def test_model_options_are_filled_and_checked_again_before_pressing(queue, monkeypatch):
    for spec, want in [(_options("kling-v4", {"range": "hdr", "watermark": "on"}), {"다이내믹 레인지": "hdr"}), (_options("kling-v4-5-preview", {"style": "precision", "watermark": "on"}), {"프롬프트 모드": "precision"})]:
        queue.fill(spec)
        end = time.monotonic() + 3
        while queue.seen["state"]["values"].get("Kling 모델") != spec.model and time.monotonic() < end:
            time.sleep(0.02)
        got = queue.seen["state"]
        assert {key: got["values"][key] for key in want} == want and got["on"]["워터마크 결과도 생성"] is True
    real = kt_window._Tab.run

    # 다 확인한 뒤 누르기 직전에 사람이 스위치를 바꾸거나 KT 가 잠금
    for change in ("state.on['워터마크 결과도 생성'] = true; show()", "document.querySelectorAll('.toggle-switch').forEach(el => { el.disabled = true; })",
                   "document.querySelectorAll('.toggle-switch').forEach(el => { const box = document.createElement('fieldset'); box.disabled = true; el.replaceWith(box); box.append(el); })",
                   "document.querySelectorAll('[data-key=\"다이내믹 레인지\"] option').forEach(el => { el.disabled = true; })"):
        def touched(self, body, **options):
            if "'pressed '" in body:
                self.send("Runtime.evaluate", expression=change)
            return real(self, body, **options)
        monkeypatch.setattr(kt_window._Tab, "run", touched)
        with pytest.raises(kt_window.KtFillError, match="화면이 바뀜"):
            queue.submit(_options("kling-v4", {}), "image-to-video")
    monkeypatch.setattr(kt_window._Tab, "run", real)
    until = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: until(self, code, min(seconds, 1.5), done, *args))
    for shot in (6, 7, 8):  # 폼을 보내는 단추, 제 이름이 없는 스위치, 고르는 칸이 아닌 다이내믹 레인지는 건드리지 않는다
        with pytest.raises(kt_window.KtFillError, match="값을 받지 않음"):
            queue.fill(_options("kling-v4", {}, shot=shot))
    assert queue.seen["generate"] == 0 and queue.jobs["jobs"] == []


def test_options_change_the_fingerprint_and_defaults_do_not():
    spec = kt_window.KtFill(url="u", model="kling-v4", ratio="adaptive", duration=5, resolution="1080p", prompt="가", image_role="reference_image")
    before = {"url": "u", "model": "kling-v4", "ratio": "adaptive", "duration": 5, "resolution": "1080p", "prompt": "가", "image_role": "reference_image", "image": None, "image_ext": "png"}
    assert kt_submit._fingerprint(spec) == hashlib.sha256(json.dumps(before, sort_keys=True).encode()).hexdigest()  # 앞 판이 남긴 기록과 같다
    one, two = {"range": "hdr", "watermark": "on"}, {"watermark": "on", "range": "hdr"}
    got = [kt_submit._fingerprint(replace(spec, extras=extras)) for extras in ({}, one, two, {"range": "hdr"})]
    assert got[1] == got[2] and len(set(got)) == 3


def test_numbered_choices_are_picked_by_the_words_on_screen(queue, monkeypatch):
    real = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real(self, code, min(seconds, 2), done, *args))
    with pytest.raises(kt_window.KtFillError, match="720p"):  # 번호 1 의 뜻이 바뀐 화면
        queue.fill(kt_window.KtFill(url=_url(5), model=FALS + "image-to-video", ratio="adaptive", duration=7, resolution="720p", prompt="가", image_role="first_frame", image=_png()))
    assert queue.seen["generate"] == 0


def test_seedream_picks_its_tab_size_and_registers(queue):
    base = dict(model="dola-seedream-5-5-261028", format="png", background="auto", prompt="【Image 1】 노을", image=_png())
    spec = kt_window.KtImageFill(url=_url(2), ratio="16:9", resolution="4K", **base)
    assert queue.submit(spec, "text-to-image")["state"] == "accepted" and queue.seen["generate"] == 1
    got = _settled(queue, prompt=spec.prompt)
    assert got["clicks"] == ["Seedream", "생성·편집", "AI 워터마크"] and got["on"]["AI 워터마크"] is False
    assert {key: got["values"][key] for key in ("크기 방식", "해상도", "파일 형식", "배경")} == {"크기 방식": "tier", "해상도": "3840x2160", "파일 형식": "png", "배경": "auto"}
    for shot, reason in [(3, "남은 값"), (4, "이미지를 받지 않음")]:  # 모르는 칸이 켜져 있음, 그림이 둘
        with pytest.raises(kt_window.KtFillError, match=reason):
            queue.fill(kt_window.KtImageFill(url=_url(shot), ratio="auto", resolution="2K", **base))
    assert queue.seen["generate"] == 1


# 채운 화면의 칸을 하나씩 어긋나게 해 본다: 종류, 제 이름, 잠김, 유효성. 다시 읽기가 알아채고 그 칸에 쓰지도 않아야 한다.
# 칸은 화면 식의 도움 없이 가짜 화면의 표시(data-*)로 찾는다. 모든 화면이 같은 기준인지 한 표로 본다
_BREAK = r"""
  const attr = (name, value) => el => { const old = el.getAttribute(name); el.setAttribute(name, value); return () => old === null ? el.removeAttribute(name) : el.setAttribute(name, old); };
  const wrap = (tag, name) => el => { const box = document.createElement(tag); box.setAttribute(name, 'true'); el.replaceWith(box); box.append(el); return () => box.replaceWith(el); };
  const swap = (tag, type) => el => { const other = document.createElement(tag); for (const a of el.attributes) other.setAttribute(a.name, a.value); if (type) other.type = type; other.value = el.value; el.replaceWith(other); return () => other.replaceWith(el); };
  const locks = {disabled: attr('disabled', ''), readonly: attr('readonly', ''), 'aria-disabled': attr('aria-disabled', 'true'), 'aria-readonly': attr('aria-readonly', 'true'),
    fieldset: wrap('fieldset', 'disabled'), 'aria-disabled 묶음': wrap('div', 'aria-disabled'), inert: wrap('div', 'inert')};
  const names = {'aria-label': attr('aria-label', '다른 값'), 'aria-labelledby': el => { const text = document.createElement('i'); text.id = 'other-name'; text.textContent = '다른 값'; document.body.append(text); const undo = attr('aria-labelledby', 'other-name')(el); return () => { undo(); text.remove(); }; }};
"""
_FIELDS = r"""(kt => {
  const want = %s, marks = %s, bad = [];""" + _BREAK + r"""
  const wrong = () => { const got = kt.read(); return Object.keys(want).filter(key => got[key] !== want[key]); };
  const others = {type: el => el.matches('select') ? swap('input', 'number')(el) : el.matches('textarea') ? swap('input', 'text')(el) : el.matches('[contenteditable]') ? attr('contenteditable', 'false')(el) : attr('type', {number: 'text', checkbox: 'radio', button: 'submit', file: 'text'}[el.type])(el),
    option: el => { const one = el.selectedOptions[0]; one.disabled = true; return () => { one.disabled = false; }; }, invalid: el => { el.setCustomValidity('x'); return () => el.setCustomValidity(''); }};
  const fits = (el, name) => name === 'readonly' ? el.matches('input,textarea') : name === 'option' ? el.matches('select') : name === 'invalid' ? !!el.setCustomValidity && !el.matches('button,[type=file]') : !(el.isContentEditable && ['disabled', 'fieldset'].includes(name));
  if (wrong().length) return ['처음부터 다름 ' + wrong()];
  const here = [...kt.area().querySelectorAll('*')].filter(el => el.type === 'file' || el.checkVisibility());
  const find = key => key === 'prompt' ? here.find(el => el.matches('[contenteditable],textarea')) : key === 'file' ? here.find(el => el.type === 'file' && !/^PDF/.test(el.ariaLabel)) : key === 'model' && !marks.model && !here.some(el => el.dataset.key === 'model') ? here.find(el => /gemini/.test(el.textContent) && el.matches('select'))
    : here.find(el => [el.dataset.key, el.dataset.more, el.dataset.on].includes(marks[key] ?? key));
  for (const key of [...Object.keys(want).filter(key => want[key] !== null && !['url', 'plain', 'picture', 'given', 'ticks', 'shown', 'count', 'width', 'height', 'papers', 'amount'].includes(key)), 'file']) {
    const first = find(key);
    if (!first) { bad.push(key + ' 못 찾음'); continue; }
    for (const [name, change] of Object.entries({...locks, ...names, ...others})) {
      if (!fits(first, name)) continue;
      const undo = change(first), el = find(key) ?? first, before = el.value;
      let wrote = 0;
      const count = e => { wrote++; e.stopImmediatePropagation(); e.preventDefault(); }, kinds = ['input', 'change', 'click', 'paste'];
      const seen = wrong().length > 0;
      kinds.forEach(kind => el.addEventListener(kind, count, true));
      window.__mvhubFlipped = {};
      if (key === 'prompt') kt.pastePrompt(want.prompt);
      else if (key === 'file') { kt.load(btoa('x'), true); kt.give('x.png', 'image/png'); kt.drop(); }
      else kt.set(key, {on: 'off', off: 'on'}[want[key]] ?? want[key]);
      kinds.forEach(kind => el.removeEventListener(kind, count, true));
      const touched = wrote > 0 || el.value !== before;
      undo();
      // 파일 칸을 이름이나 종류로 찾는 화면은 어긋나면 칸이 없다 — 쓰지 않는 것만 본다. 고치려는 값이 지금 범위를 벗어난 것은 쓰기를 막지 않는다
      if ((!seen && !(key === 'file' && !(name in locks))) || (touched && !(name === 'invalid' && !['on', 'off'].includes(want[key])))) bad.push(`${key} · ${name}${seen ? '' : ' · 못 알아챔'}${touched ? ' · 씀' : ''}`);
      if (wrong().length) return [...bad, `되돌리지 못함 ${key} ${name} ${wrong()}`];
    }
  }
  for (const el of [...document.querySelectorAll('[role=tab],.veo-subtab')].filter(el => el.checkVisibility()))
    for (const [name, change] of Object.entries({...locks, ...names})) {
      if (name === 'readonly' || name === 'aria-readonly') continue;
      let wrote = 0;
      const count = e => { wrote++; e.stopImmediatePropagation(); }, undo = change(el);
      el.addEventListener('click', count, true); kt.press(el); el.removeEventListener('click', count, true);
      undo();
      if (wrote) bad.push(`탭 ${el.textContent} · ${name} · 씀`);
    }
  return bad;
})(%s)"""
_BUTTON = r"""(() => {""" + _BREAK + r"""
  window.__undo?.();
  const change = {...locks, ...names}[%s];
  window.__undo = change?.(document.querySelector('.preserved-workspace:not([hidden]) #go') ?? document.querySelector('#go'));
})()"""
_KLING_MARKS = {"model": "Kling 모델", "operation": "생성 방식", "resolution": "해상도", "range": "다이내믹 레인지", "duration": "영상 길이 (초)", "ratio": "화면비", "style": "프롬프트 모드", "watermark": "워터마크 결과도 생성"}
_MARKS = {
    "kling-v4": _KLING_MARKS, "kling-v4-5-preview": _KLING_MARKS,
    FALS + "reference-to-video": {"model": "fal.ai 모델", "resolution": "Resolution", "ratio": "Aspect Ratio", "timing": "Duration 형식", "duration": "Duration"},
    "dola-seedream-5-5-261028": {"model": "모델", "sizing": "크기 방식", "resolution": "해상도", "format": "파일 형식", "tuning": "프롬프트 최적화", "background": "배경", "watermark": "AI 워터마크"},
}


@pytest.mark.parametrize("model", ["dreamina-seedance-2-5-260628", SD2, "kling-v4", "kling-v4-5-preview", FALS + "reference-to-video", "dola-seedream-5-5-261028", "gemini-nano-banana-3:i2i"])
def test_every_field_that_does_not_fit_is_noticed_and_left_alone(queue, model):
    from test_kt_fill import PAGE as SEEDANCE
    from test_kt_image import PAGE as NANO
    if model.startswith("dreamina"):
        queue.seen["page"] = SEEDANCE
        spec = queue.spec(model=model, resolution="720p", extras={"seed": "7"})
    elif model.startswith(("dola", "gemini")):
        nano = model.startswith("gemini")
        queue.seen["page"] = NANO if nano else PAGE
        spec = kt_window.KtImageFill(url=_url(1 if nano else 2), model=model, ratio="16:9" if nano else "auto", resolution="2K", format="png", background="auto", prompt="가", image=_png())
    else:
        first = model == "kling-v4-5-preview"
        spec = kt_window.KtFill(url=_url(), model=model, ratio="adaptive", duration=7, resolution="1080p", prompt="가", image_role="first_frame" if first else "reference_image", image=_png())
    bad = []

    def look(tab, want):
        bad.extend(tab.run(_FIELDS % (json.dumps(want), json.dumps(_MARKS.get(model, {})), tab.page)))
        for name in ("disabled", "aria-disabled", "fieldset", "aria-disabled 묶음", "inert", "aria-label", "aria-labelledby"):  # 생성 단추
            tab.run(_BUTTON % json.dumps(name))
            if (got := tab.run(kt_submit._press_code(tab, spec, want))) != "button":
                bad.append(f"생성 단추 · {name} · {got}")
    kt_window.fill(spec, "local", then=look, extra=("--headless=new",))
    assert bad == []
    assert queue.seen["generate"] == 0


def test_fields_named_like_the_real_kt_are_filled(queue):
    """실제 KT 기록의 이름 그대로 — 이름표가 안 묶인 Seed·역할·모델, 빈칸이 앞에 붙은 체크 상자, 범위를 벗어난 채 시작하는 길이."""
    from test_kt_fill import PAGE as SEEDANCE
    queue.seen["page"] = SEEDANCE.replace("data-more=${key}>${name}</label>", "data-more=${key}> ${name}</label>").replace("<input type=number data-key=duration ", "<input type=number data-key=duration min=4 max=30 step=1 ")
    assert " min=4 " in queue.seen["page"] and "> ${name}</label>" in queue.seen["page"]
    queue.fill(queue.spec(resolution="720p"))
    want = {"duration": "5", "seed": "", "role": "reference_image", "watermark": False}  # 역할은 그림을 넣은 뒤 마지막에 바뀐다 — 함께 기다린다
    got = _settled(queue, **want)
    assert {key: got[key] for key in want} == want and queue.seen["generate"] == 0


def test_locked_prompt_is_waited_for(queue):
    """KT 는 모델 목록을 읽는 동안 프롬프트를 잠근다 — 풀릴 때까지 기다렸다 넣는다."""
    show = "  if (prompt.tagName === 'TEXTAREA') prompt.value"
    queue.seen["page"] = PAGE.replace(show, "  const open = performance.now() > 3000; prompt.contentEditable = open; if (open) prompt.removeAttribute('aria-disabled'); else prompt.setAttribute('aria-disabled', 'true');\n" + show)
    assert "const open" in queue.seen["page"]
    queue.fill(_options("kling-v4-flash", {}, resolution="720p"))
    assert _settled(queue, prompt="노을")["prompt"] == "노을"


def test_locked_prompt_never_looks_like_the_wanted_words(queue):
    """못 쓰는 칸이라는 표시는 사람이 적을 수 있는 글과 같아지지 않는다."""
    def look(tab, want):
        tab.run("document.querySelectorAll('.resizable-prompt-input,[contenteditable]').forEach(el => { el.setAttribute('aria-disabled', 'true'); el.dataset.promptValue = '다른 글'; })")
        assert tab.run(kt_submit._press_code(tab, spec, want)) == "changed"
    spec = kt_window.KtFill(url=_url(), model="kling-v4-flash", ratio="16:9", duration=7, resolution="720p", prompt="(못 씀)", image_role="reference_image")
    kt_window.fill(spec, "local", then=look, extra=("--headless=new",))
    assert queue.seen["generate"] == 0


def test_seedance_registers_with_its_own_button(queue):
    from test_kt_fill import PAGE as SEEDANCE
    queue.seen["page"] = SEEDANCE.replace("go.onclick = () => report('generate');", "go.onclick = async () => { report('generate'); await fetch('/api/generation-jobs/rating-status'); fetch('/api/generation-jobs/form', {method: 'POST', body: '{}'}); };")
    spec = queue.spec(model=SD2)
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    assert (queue.seen["generate"], len(queue.jobs["jobs"]), _settled(queue, model=SD2)["model"]) == (1, 1, SD2)


# ── 라우터 — 모델마다 받는 값 ──
@pytest.mark.parametrize(("change", "picture", "ok"), [
    ({"model": SD2, "duration": 15}, True, True), ({"model": SD2, "duration": 16}, True, False),
    ({"model": "kling-v4-5-preview", "image_role": "first_frame", "duration": 42, "ratio": "adaptive"}, True, True), ({"model": "kling-v4-5-preview", "image_role": "first_frame"}, True, False), ({"model": "kling-v4-5-preview"}, True, False), ({"model": "kling-v4-5-preview"}, False, True),
    ({"model": "kling-v4", "ratio": "4:3", "resolution": "1080p"}, False, False), ({"model": "kling-v4", "resolution": "1080p"}, "webp", False),
    ({"model": FALS + "image-to-video", "image_role": "first_frame", "ratio": "adaptive"}, True, True), ({"model": FALS + "image-to-video"}, True, False),
    ({"model": FALS + "reference-to-video"}, False, False), ({"model": FALS + "reference-to-video", "prompt": ""}, True, False), ({"model": FALS + "reference-to-video", "resolution": "4k"}, True, False),
    ({"model": "kling-v4", "resolution": "1080p", "extras": {"range": "hdr"}}, False, True), ({"model": "kling-v4", "resolution": "720p", "extras": {"range": "hdr"}}, False, False),
    ({"model": "kling-v4-flash", "resolution": "720p", "extras": {"range": "sdr"}}, False, False), ({"model": "kling-v4-5-preview", "extras": {"style": "precision"}}, False, True), ({"model": FALS + "reference-to-video", "extras": {"watermark": "on"}}, True, False),
    ({"model": "alibaba/happy-wan/us/prime/reference-to-video"}, True, False),
])
def test_route_checks_each_video_model(api, monkeypatch, change, picture, ok):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda spec: None)
    raw = _png()
    if picture == "webp":
        out = io.BytesIO()
        Image.new("RGB", (8, 8)).save(out, "WEBP")
        raw = out.getvalue()
    got = api.post({**VIDEO, **change}, image=("a", raw, "image/png") if picture else None)
    assert (got.status_code, len(api.calls)) == ((200, 1) if ok else (422, 0))


@pytest.mark.parametrize(("change", "picture", "ok"), [
    ({}, True, True), ({}, False, True), ({"resolution": "4K", "ratio": "9:16"}, False, True), ({"resolution": "4K"}, False, False), ({"ratio": "16:9"}, False, False),
    ({"model": "gemini-nano-banana-3", "resolution": "1K"}, False, True), ({"model": "gemini-nano-banana-3", "resolution": "1K"}, True, False),
    ({"extras": {"watermark": "on"}}, False, True), ({"extras": {"grounding": "web"}}, False, False), ({"model": "gemini-nano-banana-3", "resolution": "1K", "extras": {"grounding": "web_image"}}, False, True),
])
def test_route_checks_each_image_model(api, monkeypatch, change, picture, ok):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda spec: None)
    spec = {"kind": "image", "url": VIDEO["url"], "model": "dola-seedream-5-5-261028", "ratio": "auto", "resolution": "2K", "format": "png", "background": "auto", "prompt": "노을", **change}
    assert (api.post(spec, image=("a", _png(), "image/png") if picture else None).status_code == 200) == ok


def test_role_without_a_picture_is_the_same_request(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda spec: None)
    for role in ("first_frame", "reference_image"):
        assert api.post({**VIDEO, "model": "kling-v4", "resolution": "720p", "image_role": role}).status_code == 200
    assert len({kt_submit._fingerprint(spec) for spec, _account in api.calls}) == 1


def test_model_list_check_uses_the_size_kt_shows(fake_kt):  # noqa: F811
    model = {"id": "dola-seedream-5-5-261028", "supported_aspect_ratios": None, "supported_resolutions": ["2K", "3840x2160"]}
    fake_kt.seen["api"] = {"/api/generate/models?category=text-to-image": [model]}
    spec = lambda ratio, size: kt_window.KtImageFill(url=_url(), model=model["id"], ratio=ratio, resolution=size, format="png", background="auto", prompt="가")  # noqa: E731
    kt_catalog.check(spec("16:9", "4K"))
    with pytest.raises(kt_window.KtFillError, match="비율이나 해상도"):
        kt_catalog.check(spec("9:16", "4K"))
    fake_kt.seen["api"] = {"/api/generate/models?category=image-to-video": [{"id": FALS + "image-to-video", "supported_aspect_ratios": None, "supported_resolutions": ["720p"]}]}
    kt_catalog.check(kt_window.KtFill(url=_url(), model=FALS + "image-to-video", ratio="adaptive", duration=7, resolution="720p", prompt="가", image_role="first_frame", image=_png()))


def _clip(seconds=3, fps=24, size=(1280, 720)):
    frames = seconds * fps
    track = trak(b"vide", frames, fps, [(frames, 1)])
    if size:
        header = box("tkhd", bytes(76), struct.pack(">HHHH", size[0], 0, size[1], 0))
        track = box("trak", header, track[8:])
    return mp4(moov(track))


def test_media_route_and_old_fingerprints(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt.kt_library, "prepare", lambda *_: None)
    monkeypatch.setattr(kt_window, "KT_ORIGIN", "http://127.0.0.1:1")
    monkeypatch.setattr(kt_window, "fill", lambda spec, account, **kw: api.calls.append((spec, account)))
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    image = ("a.png", _png(), "image/png")
    video = ("b.mp4", _clip(), "video/mp4")
    assert api.post(VIDEO, image=image).status_code == 200
    old = api.calls[-1][0]
    before = {**VIDEO, "image": hashlib.sha256(image[1]).hexdigest(), "image_ext": "png"}
    assert kt_submit._fingerprint(old) == hashlib.sha256(json.dumps(before, sort_keys=True).encode()).hexdigest()
    assert api.post({**VIDEO, "media": ["image"]}, media=[image]).status_code == 200
    assert api.calls[-1][0] == old
    spec = {**VIDEO, "media": ["image", "video", "video"], "prompt": "【Video 2】"}
    assert api.post(spec, media=[image, video, video]).status_code == 200
    got = api.calls[-1][0]
    assert [item.kind for item in got.media] == spec["media"]
    assert got.media[1].sha256 == hashlib.sha256(video[1]).hexdigest()
    changed = ("c.mov", _clip(5), "video/quicktime")
    keys = {kt_submit._fingerprint(got)}
    for files in ([image, video, changed], [image, changed, video]):
        assert api.post(spec, media=files).status_code == 200
        keys.add(kt_submit._fingerprint(api.calls[-1][0]))
    assert len(keys) == 3
    assert api.post(spec, media=[image, video]).status_code == 422
    assert api.post(spec, image=image, media=[image, video, video]).status_code == 422
    assert api.post({**spec, "image_role": "first_frame", "ratio": "adaptive"}, media=[image, video, video]).status_code == 422
    assert api.post({**spec, "prompt": "【Video 3】"}, media=[image, video, video]).status_code == 422
    assert len(api.calls) == 5


@pytest.mark.parametrize("model,kinds,file,status", [
    (SD2, ["image"] * 10, ("a.png", _png()), 422),
    (VIDEO["model"], ["image"] * 31, ("a.png", _png()), 422),
    (SD2, ["video"] * 4, ("a.mp4", _clip()), 422),
    (SD2, ["video"] * 3, ("a.mp4", _clip(6)), 422),
    (SD2, ["video"] * 3, ("a.mov", _clip(5)), 200),
    (SD2, ["video"], ("a.mp4", _clip(1)), 422),
    (VIDEO["model"], ["video"], ("a.mp4", _clip(1)), 422),
    (SD2, ["video"], ("a.gif", _clip()), 422),
    (SD2, ["video"], ("a.mp4", _png()), 422),
    (SD2, ["image"], ("a.jpg", _png()), 200),
    ("kling-v4", ["image"] * 2, ("a.jpg", _png()), 200),  # 이름이 아니라 진짜 형식을 본다
    ("kling-v4", ["video"] * 6, ("a.mp4", _clip()), 422),
    ("kling-v4", ["video"], ("a.mp4", _clip()), 200),
    (FALS + "reference-to-video", ["video"], ("a.mp4", _clip(5, 20)), 422),
    (FALS + "reference-to-video", ["video"], ("a.mp4", _clip(1)), 422),
    (FALS + "reference-to-video", ["video"] * 2, ("a.mp4", _clip(23)), 422),
])
def test_media_limits(api, monkeypatch, model, kinds, file, status):  # noqa: F811
    monkeypatch.setattr(kt.kt_library, "prepare", lambda *_: None)
    monkeypatch.setattr(kt_window, "KT_ORIGIN", "http://127.0.0.1:1")
    monkeypatch.setattr(kt_window, "fill", lambda spec, account, **kw: api.calls.append((spec, account)))
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    assert api.post({**VIDEO, "model": model, "resolution": "720p", "media": kinds}, media=[file] * len(kinds)).status_code == status
    if status == 200 and model == "kling-v4":
        assert kt_screens.options(api.calls[0][0])["operation"] == "omni"


def test_nano_total_and_file_limits(api, monkeypatch):  # noqa: F811
    from test_kt_image import SPEC
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    monkeypatch.setattr(kt, "MIB", 1)
    file = ("a.png", _png())
    assert api.post({**SPEC, "media": ["image"] * 3}, media=[file] * 3).status_code == 413
    screen = kt_screens.SCREENS[SPEC["model"]]
    monkeypatch.setitem(kt_screens.SCREENS, SPEC["model"], replace(screen, image_bytes=5))
    assert api.post(SPEC, image=file).status_code == 413
    assert not api.calls


def _media(kind, data):
    return kt_window.Media(kind, "png" if kind == "image" else "mp4", hashlib.sha256(data).hexdigest(), io.BytesIO(data))


@pytest.mark.parametrize("model,schema", [
    ("kling-v4", {"kling_capabilities": {"roles_by_operation": {"omni": [
        {"role": "reference_image", "max_count": 10}, {"role": "reference_video", "max_count": 5}]}, "max_total_inputs": 2}}),
    (FALS + "reference-to-video", {"media_fields": [{"media_type": "image", "max_items": 50}, {"media_type": "video", "max_items": 2}]}),
    (SD2, None),
])
def test_lower_catalog_limits_stop_before_filling(monkeypatch, model, schema):
    def get(path):
        if path.startswith("/api/generate/models"):
            return [{"id": model, "generation_constraints": {} if schema else {"max_reference_videos": 2}}]
        assert path.endswith("/schema") and (not model.startswith("alibaba") or "alibaba%2F" in path)
        return schema

    monkeypatch.setattr(kt_catalog, "get", get)
    with pytest.raises(kt_window.KtFillError, match="상한"):
        kt_catalog.check(kt_window.KtFill(**{**VIDEO, "model": model, "media": (_media("video", _clip()),) * 3}))
    kt_catalog.check(kt_window.KtFill(**{**VIDEO, "model": model, "media": (_media("video", _clip()),) * 2}))  # 줄어든 상한 안이면 막지 않는다


def test_one_picture_keeps_typed_marks_as_before(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    image = ("a.png", _png(), "image/png")
    assert api.post({**VIDEO, "prompt": "【Image 1】 이 걷는다"}, image=image).status_code == 200
    assert api.post({**VIDEO, "prompt": "【Image 1】", "image_role": "first_frame", "ratio": "adaptive"}, image=image).status_code == 200


def test_only_old_leftover_folders_are_cleaned(tmp_path, monkeypatch):
    monkeypatch.setattr(kt_window.tempfile, "tempdir", str(tmp_path))
    ours = "mvhub-0123456789abcdef-1.mp4"
    for name, file in (("mvhub-kt-media-aaaaaaaa", ours), ("mvhub-kt-media-bbbbbbbb", ours), ("mvhub-kt-media-cccccccc", "note.txt"), ("mvhub-kt-20261224", ours)):
        (tmp_path / name).mkdir()
        (tmp_path / name / file).write_bytes(b"x")
        if not name.endswith("b"):
            os.utime(tmp_path / name, (time.time() - 90000,) * 2)
    kt_window._clean_stale_media()
    assert sorted(p.name for p in tmp_path.iterdir()) == ["mvhub-kt-20261224", "mvhub-kt-media-bbbbbbbb", "mvhub-kt-media-cccccccc"]
    assert (tmp_path / "mvhub-kt-media-cccccccc" / "note.txt").exists()


@pytest.mark.skipif(os.name != "nt", reason="정션은 Windows 에만 있다")
def test_leftover_cleanup_never_follows_a_junction(tmp_path, monkeypatch):
    import _winapi
    temp, outside = tmp_path / "temp", tmp_path / "outside"
    temp.mkdir(), outside.mkdir()
    file = outside / "mvhub-0123456789abcdef-1.mp4"
    file.write_bytes(b"x")
    os.utime(outside, (time.time() - 90000,) * 2)
    _winapi.CreateJunction(str(outside), str(temp / "mvhub-kt-media-aaaaaaaa"))
    monkeypatch.setattr(kt_window.tempfile, "tempdir", str(temp))
    kt_window._clean_stale_media()
    assert file.exists() and (temp / "mvhub-kt-media-aaaaaaaa").exists()


def test_every_kling_picture_has_the_same_size_limit():
    assert {screen.image_bytes for screen in kt_screens.SCREENS.values() if screen.name == "kling"} == {30 * 1024 * 1024}


@pytest.mark.parametrize("fail", [False, True])
def test_browser_copies_files_before_temp_cleanup(fail, tmp_path, monkeypatch):
    from pathlib import Path
    monkeypatch.setattr(kt_window.tempfile, "tempdir", str(tmp_path))
    files = []
    copies = []

    class Tab:
        url = "local"

        def send(self, method, **kwargs):
            if method == "DOM.setFileInputFiles":
                files.extend(map(Path, kwargs["files"]))
            return {"result": {"objectId": "source"}}

        def value(self, code, names):
            assert code == "copy"
            copies.extend(p.read_bytes() for p in files)
            return not fail

    spec = kt_window.KtFill(**VIDEO, media=(_media("image", _png()), _media("video", _clip())))
    try:
        kt_window._copy_media(Tab(), spec, ["a.png", "b.mp4"])
        assert not fail
    except kt_window.KtFillError:
        assert fail
    assert not list(tmp_path.iterdir()) and copies == [_png(), _clip()]


def test_media_submit_never_repeats_uncertain_click(api, monkeypatch, tmp_path):  # noqa: F811
    from types import SimpleNamespace
    presses = []
    tab = SimpleNamespace(send=lambda *args, **kwargs: None, left=lambda: 150, deadline=time.monotonic() + 150, page="",
                          run=lambda code: presses.append(code) or "pressed 1")
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "folder", lambda _: tmp_path)
    monkeypatch.setattr(kt.kt_library, "prepare", lambda *_: None)
    monkeypatch.setattr(kt_window, "KT_ORIGIN", "http://127.0.0.1:1")
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    monkeypatch.setattr(kt_submit, "_accepted", lambda *_: None)
    monkeypatch.setattr(kt_window, "fill", lambda *args, then, **kw: then(tab, {}))

    def send(seconds, again=""):
        return api.post({**VIDEO, "media": ["image", "video"]}, path="/api/app-windows/kt-submit", again=again,
                        media=[("a.png", _png()), ("b.mp4", _clip(seconds))]).json()
    first = send(3)
    assert first["state"] == "unknown"
    assert send(3, first["id"])["existing"] and len(presses) == 1
    assert send(4)["id"] != first["id"] and len(presses) == 2
    tab.left = lambda: 100  # 영상을 올리고 답을 기다릴 시간이 모자라면 누르지 않는다
    assert send(5)["state"] == "failed" and len(presses) == 2


def test_partial_batch_stops_at_failed_video_input(monkeypatch):
    spec = kt_window.KtFill(**{**VIDEO, "model": "kling-v4"}, media=(_media("image", _png()), _media("video", _clip())))
    monkeypatch.setattr(kt_window, "_copy_media", lambda *_: None)
    monkeypatch.setattr(kt_window, "_settle", lambda *_: None)
    given = []
    label = f"mvhub-{spec.media[0].sha256[:16]}-1.png|참조 이미지"
    snapshot = {"picture": "blob:1", "media": json.dumps([[[label, "blob:1"]], False])}

    class Tab:
        def until(self, code, seconds, done, *args):
            if code == "giveBatch":
                given.append(args[0])
                return args[0] == "image"
            return self.value(code, *args)

        def value(self, code, *args):
            return snapshot if code == "read" else True

    with pytest.raises(kt_window.KtFillError, match="파일 칸"):
        kt_window._give_media(Tab(), spec, {}, {})
    assert given == ["image", "video"]


def _pictures():
    out = io.BytesIO()
    Image.new("RGB", (8, 8), "blue").save(out, "PNG")
    return _media("image", _png()), _media("image", out.getvalue())


@pytest.mark.parametrize("model", ["kling-v4", "kling-v4-flash", FALS + "reference-to-video", FALS + "prime/reference-to-video"])
def test_multiple_files_on_fake_video_form(queue, model):
    files = (*_pictures(), _media("video", _clip()), _media("video", _clip(4)))
    spec = queue.spec(model=model, resolution="720p", image=None, media=files, prompt="Image 2" if model.startswith(FALS) else "【Video 2】")
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    assert queue.submit(spec, "image-to-video")["existing"]
    assert len(queue.jobs["jobs"]) == 1
    got = _with_files(queue, spec.prompt, len(files))["files"]
    assert [item["name"] for item in got] == [f"mvhub-{item.sha256[:16]}-{i}.{item.ext}" for i, item in enumerate(files, 1)]


@pytest.mark.parametrize("nano", [True, False])
def test_multiple_files_on_fake_image_form(queue, nano):
    from test_kt_image import PAGE as NANO, SPEC
    if nano:
        queue.seen["page"] = NANO
    spec = kt_window.KtImageFill(url=_url(1 if nano else 2), model=SPEC["model"] if nano else "dola-seedream-5-5-261028",
                                 ratio="16:9" if nano else "auto", resolution="1K", format="png",
                                 background="auto", prompt="【Image 2】", media=_pictures())
    queue.fill(spec)
    assert queue.seen["generate"] == 0


@pytest.mark.parametrize("shot", [41, 42])
def test_changed_order_or_picture_stops_before_press(queue, shot, monkeypatch):
    spec = queue.spec(shot, model="kling-v4", resolution="720p", image=None, media=_pictures())
    real = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real(self, code, min(2, seconds), done, *args))
    with pytest.raises(kt_window.KtFillError, match="순서|다른 참고"):
        queue.submit(spec, "image-to-video")
    assert queue.seen["generate"] == 0 and queue.jobs["jobs"] == []


def _frames(model, shot=1):
    return kt_window.KtFill(url=_url(shot), model=model, ratio="adaptive", duration=7, resolution=SIZE.get(model, "720p"), prompt="노을", image_role="first_frame", media=_pictures())


@pytest.mark.parametrize("model", ["kling-v4", "kling-v4-5-preview", FALS + "image-to-video", FALS + "prime/image-to-video"])
def test_start_and_end_pictures_go_to_their_own_places(queue, model):
    spec = _frames(model)
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    assert queue.submit(spec, "image-to-video")["existing"] and len(queue.jobs["jobs"]) == 1
    got = _with_files(queue, spec.prompt, 2)
    assert [item["name"] for item in got["files"]] == [f"mvhub-{item.sha256[:16]}-{i}.png" for i, item in enumerate(spec.media, 1)]
    if model.startswith("kling"):
        assert [item["role"] for item in got["files"]] == ["first_frame", "last_frame"] and got["values"]["생성 방식"] == "image"
        assert ("ratio" in kt_screens.options(spec) and kt_screens.options(spec)["ratio"] is None) == (model != "kling-v4")
    else:
        assert [item["end"] for item in got["files"]] == [False, True]


@pytest.mark.parametrize("model,shot", [("kling-v4", 43), ("kling-v4-5-preview", 43), (FALS + "image-to-video", 44), (FALS + "image-to-video", 45)])
def test_swapped_or_missing_end_place_stops_before_press(queue, monkeypatch, model, shot):
    real = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real(self, code, min(2, seconds), done, *args))
    with pytest.raises(kt_window.KtFillError, match="순서|파일 칸"):
        queue.submit(_frames(model, shot), "image-to-video")
    assert queue.seen["generate"] == 0 and queue.jobs["jobs"] == []


def test_single_start_picture_in_the_end_place_is_not_sent(queue):
    with pytest.raises(kt_window.KtFillError, match="카드와 다름"):
        queue.submit(replace(_frames(FALS + "image-to-video", 45), image=_png(), media=()), "image-to-video")
    assert queue.seen["generate"] == 0 and queue.jobs["jobs"] == []


@pytest.mark.parametrize("change", ["state.values['생성 방식'] = 'omni'; draw()", "state.files.reverse(); draw()", "state.files[1].role = 'first_frame'; draw()", "state.files.pop(); draw()"])
def test_changed_frames_right_before_press_are_not_sent(queue, monkeypatch, change):
    real = kt_window._Tab.run

    def touched(self, body, **options):
        if "'pressed '" in body:
            self.send("Runtime.evaluate", expression=change)
        return real(self, body, **options)
    monkeypatch.setattr(kt_window._Tab, "run", touched)
    with pytest.raises(kt_window.KtFillError, match="화면이 바뀜"):
        queue.submit(_frames("kling-v4"), "image-to-video")
    assert queue.seen["generate"] == 0 and queue.jobs["jobs"] == []


def test_frames_route_counts_and_fingerprints(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    first, last = [("a.png", item.file.getvalue()) for item in _pictures()]
    base = {**VIDEO, "ratio": "adaptive", "resolution": "720p", "image_role": "first_frame"}

    def send(model, files, **change):
        return api.post({**base, "model": model, "media": ["image"] * len(files), **change}, media=files).status_code
    for model in ("kling-v4", FALS + "image-to-video"):
        assert send(model, [first, last]) == 200 and send(model, [first] * 3) == 422
    assert send("kling-v4-5-preview", [first, last], resolution="1080p") == 200
    assert send("kling-v4-flash", [first, last]) == 422
    api.calls.clear()
    assert (send("kling-v4", [first, last]), send("kling-v4", [last, first]), send("kling-v4", [first, last], image_role="reference_image")) == (200,) * 3
    assert len({kt_submit._fingerprint(spec) for spec, _account in api.calls}) == 3


def test_every_model_has_a_button_and_no_screen_code_mentions_it():
    for screen in kt_screens.SCREENS.values():
        assert kt_submit._BUTTONS[screen.category if screen.name == "nano" else screen.name]
        assert "생성 큐 추가" not in screen.page and "비디오 생성" not in screen.page
