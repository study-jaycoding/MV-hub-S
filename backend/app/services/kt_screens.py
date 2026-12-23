"""KT 화면에서 칸을 찾고 채우는 함수(JS)와 KT 모델 표 — services/kt_window 가 허브가 방금 연 KT 탭에서만 쓴다.

칸은 이름으로, 정확히 하나일 때만 찾는다. 생성 단추를 고르는 식은 여기 두지 않는다(services/kt_submit 만 안다).
설계: docs/status/캔버스_KT노드_v2_2026-12-23.md
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Optional

# Seedance 화면. 생성 단추를 고르는 식은 두지 않는다. 누르는 것은 허브가 방금 연 탭에서 모델에 맞는 탭뿐이다(Jay 2026-12-23).
SEEDANCE_JS = r"""(() => {
  // 숨은 채 남은 같은 이름의 칸이나 탭을 쓰지 않는다 — 보이는 것이 정확히 하나일 때만
  const one = (from, css, test = () => true) => {
    const found = [...(from?.querySelectorAll(css) ?? [])].filter(el => el.checkVisibility({ checkVisibilityCSS: true }) && test(el));
    return found.length === 1 ? found[0] : null;
  };
  // 못 쓰는 칸인가 — 모든 화면이 이 기준 하나만 쓴다. 저 자신뿐 아니라 감싼 묶음이 잠긴 것도 본다
  const locked = el => el.matches(':disabled') || el.readOnly === true || !!el.closest('[aria-disabled=true],[aria-readonly=true],[inert]');
  // 고르거나 숫자를 적는 칸의 값. 없는 칸은 null, 종류가 다르거나 잠겼거나 받는 범위를 벗어났으면 어떤 값과도 같지 않은 글자
  const valued = (el, value = el?.value) => !el ? null
    : !el.matches('select,input[type=number]') || locked(el) || !el.validity.valid || (el.tagName === 'SELECT' && (!el.selectedOptions[0] || locked(el.selectedOptions[0]))) ? '(못 씀)' : value;
  const area = () => one(document, '.seedance-workspace');
  const byLabel = name => one(area(), `[aria-label="Seedance ${name}"]`);
  // 역할 칸은 그림마다 하나다 — Library 의 그림이 더 붙으면 둘이 되어 못 찾는다
  const role = () => one(area(), 'select', s => ['first_frame', 'last_frame', 'reference_image'].every(v => [...s.options].some(o => o.value === v)));
  const file = () => area()?.querySelector('button.seedance-drop-zone')?.parentElement?.querySelector('input[type=file]')
    ?? role()?.closest('.form-group')?.querySelector('input[type=file]');
  const text = value => value.replace(/\r\n?/g, '\n');
  const pictures = () => [...(area()?.querySelectorAll('img[src^="blob:"]') ?? [])];  // 넣은 이미지의 미리보기 — 역할 칸이 안 보여도 센다
  const picture = () => pictures().length === 1 ? pictures()[0].src : '';
  const fields = { model: '모델', ratio: '화면비', duration: '영상 길이', resolution: '해상도' };
  const named = el => (el.getAttribute('aria-label') ?? el.labels?.[0]?.textContent ?? '').trim();
  // 비트레이트·Service Tier·Seed 의 이름표는 칸과 묶여 있지 않다 — 한 묶음(.form-group)의 이름표 글이 정확히 같고 그 종류의 칸이 하나이고, 칸에 제 이름이 있으면 그것도 같을 때만(KT 의 Seed·비트레이트·Service Tier 에는 제 이름이 없다)
  const grouped = key => {
    const box = one(area(), '.form-group', g => g.querySelector(':scope > .form-label')?.textContent.trim() === groups[key]);
    const el = one(box, key === 'seed' ? 'input[type=number]' : 'select', el => el.closest('.form-group') === box);
    return el && ['', groups[key]].includes(named(el)) ? el : null;
  };
  const groups = { stage: '생성 단계', bitrate: '비트레이트 모드', tier: 'Service Tier', seed: 'Seed' };
  const toggles = { audio: '오디오 생성', last_frame: '마지막 프레임', watermark: '워터마크' };
  const toggle = key => one(area(), 'input[type=checkbox]', el => named(el) === toggles[key]);
  // draft 는 KT 가 해상도를 480p 로 두고 잠근다 — 잠긴 칸을 맞다고 보는 것은 이때뿐이다
  const draftSize = () => valued(grouped('stage')) === 'draft' && !!byLabel('해상도')?.matches('select:disabled') && byLabel('해상도').value === '480p';
  // 카드에 없는데 결과나 비용을 바꾸는 값이나 첨부가 있지 않은가 — 모델에 따라 칸이 없을 수 있다
  const plain = () => !!area() && pictures().length < 2 && !area().querySelector('.seedance-reference-row,.seedance-local-video-row')
    && ![...area().querySelectorAll('input[type=checkbox]')].some(el => el.checked && el.checkVisibility({ checkVisibilityCSS: true }) && !Object.values(toggles).includes(named(el)))
    && [...area().querySelectorAll('[aria-label="Seedance 참조 작업 유형"]')].every(el => el.value === 'auto');
  return {
    named, area, locked, valued,
    press(el) { if (!locked(el) && el.tagName === 'BUTTON' && !(el.type === 'submit' && el.form)) el.click(); },  // 폼을 보내는 단추나 링크면 누르지 않는다
    ready() {
      for (const name of ['ByteDance', 'Seedance', '생성']) {
        const tab = one(document, '[role=tab]', t => t.textContent.trim() === name);
        if (!tab) return name + ' 탭';
        if (tab.getAttribute('aria-selected') !== 'true') { this.press(tab); return name + ' 탭'; }
      }
      for (const name of [...Object.values(fields), '프롬프트']) if (!byLabel(name)) return name;
      return role() && file() ? '' : '이미지';
    },
    set(field, value) {
      if (toggles[field]) return this.flip(field, toggle(field), value);
      const el = field === 'role' ? role() : groups[field] ? grouped(field) : byLabel(fields[field]);
      if (field === 'resolution' && draftSize()) return value === '480p';
      if (field === 'seed' && el?.max && Number(value) > Number(el.max)) return false;
      return this.put(el, value);
    },
    // 켜고 끄는 칸 — 체크 상자나 KT 의 스위치만
    toggled(el) {
      if (!el) return null;
      const now = el.matches('input[type=checkbox]') ? String(el.checked) : el.matches('button.toggle-switch[type=button][role=switch]') ? el.getAttribute('aria-checked') : '';
      return locked(el) || !['true', 'false'].includes(now) ? '(못 씀)' : now === 'true' ? 'on' : 'off';
    },
    // 칸마다 이 화면에서 한 번만 누른다 — 늦게 바뀌는 것을 기다리지 않고 또 누르면 도로 꺼진다
    flip(key, el, value) {
      const now = this.toggled(el), pressed = window.__mvhubFlipped ??= {};
      if (now === value) return true;
      if (pressed[key] || !['on', 'off'].includes(now)) return false;
      pressed[key] = true;
      el.click();
      return true;
    },
    put(el, value) {
      if (!el?.matches('select,input[type=number]') || locked(el)) return false;
      if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === value && !locked(o))) return false;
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
      if (!el || locked(el)) return;  // 못 넣은 것은 다시 읽어 견줄 때 드러난다
      const data = new DataTransfer();
      el.focus();
      getSelection().selectAllChildren(el);
      data.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    },
    roleOpen: () => !!role() && !locked(role()),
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
      if (!input || locked(input)) return false;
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
      const got = Object.fromEntries(Object.entries(fields).map(([key, name]) => [key, key === 'resolution' && draftSize() ? '480p' : valued(byLabel(name))]));
      for (const key of Object.keys(groups)) got[key] = valued(grouped(key));
      for (const key of Object.keys(toggles)) got[key] = this.toggled(toggle(key));
      return { ...got, prompt: prompt ? text(prompt.getAttribute('data-prompt-value') ?? prompt.innerText) : null,
        role: this.roleOpen() ? valued(role()) : null, picture: picture(), plain: plain(), url: location.href };
    },
  };
})()"""

# 이미지 화면(Google → Nano Banana → Image→Image, 글만이면 Text→Image). 이름은 2026-12-23 KT 화면에서 읽은 것이다.
#  다른 회사의 화면도 숨은 채 함께 있어 모든 칸을 이 화면(root) 안에서만, 정확히 하나일 때만 찾는다.
IMAGE_JS = "(() => { const base = " + SEEDANCE_JS + r""";
  const words = false;  // 글만으로 만들기 화면이면 true 로 바꿔 쓴다(IMAGE_TEXT_JS)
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
  const mode = () => only([...document.querySelectorAll('.veo-subtab')].filter(t => (words ? /^(✏\uFE0F? )?Text→Image$/ : /^(🖼\uFE0F?→🖼\uFE0F? )?Image→Image$/).test(t.textContent.trim())));
  // 숨은 채 남은 이미지 화면이나 칸을 지금 화면으로 보지 않는다
  const seen = el => !!el?.checkVisibility({ checkVisibilityCSS: true });
  const shown = () => ['Google', 'Nano Banana'].every(name => tab(name)?.getAttribute('aria-selected') === 'true') && !!mode()?.classList.contains('active') && seen(root());
  const open = el => shown() && seen(el) ? el : null;
  return { ...base, picture, area: root,
    ready() {
      for (const name of ['Google', 'Nano Banana']) {
        if (!tab(name)) return name + ' 탭';
        if (tab(name).getAttribute('aria-selected') !== 'true') { base.press(tab(name)); return name + ' 탭'; }
      }
      const last = words ? 'Text→Image 탭' : 'Image→Image 탭';
      if (!mode()) return last;
      if (!mode().classList.contains('active')) { base.press(mode()); return last; }
      if (!shown()) return '이미지 편집';
      if (!find('model')) return '모델';
      for (const name of [...Object.values(fields), '프롬프트', '출력 너비 (px)', '출력 높이 (px)', 'PDF·영상 참고 자료', ...(words ? ['이미지 수 입력'] : [])]) if (!byLabel(name)) return name;
      return file() ? '' : '이미지';
    },
    set(field, value) { return this.put(open(find(field)), value); },
    pastePrompt(value) { const el = open(byLabel('프롬프트')); if (el) this.paste(el, value); },
    give(name, type) { return this.hand(open(drop()) && file(), name, type); },  // 파일 칸 자체는 늘 숨어 있다
    read() {
      const prompt = byLabel('프롬프트');
      return { ...Object.fromEntries(['model', ...Object.keys(fields)].map(key => [key, base.valued(find(key))])),
        width: byLabel('출력 너비 (px)')?.value ?? null, height: byLabel('출력 높이 (px)')?.value ?? null, papers: byLabel('PDF·영상 참고 자료')?.files.length ?? null,
        ...(words ? { amount: byLabel('이미지 수 입력')?.value ?? null } : {}),
        prompt: prompt ? (prompt.getAttribute('data-prompt-value') ?? prompt.innerText).replace(/\r\n?/g, '\n') : null,
        count: count(), picture: picture(), shown: shown(), url: location.href };
    },
  };
})()"""

IMAGE_TEXT_JS = IMAGE_JS.replace("const words = false;", "const words = true;", 1)

# 나머지 화면(Seedream·Kling·fal) — 이름과 구조는 2026-12-23 KT 화면과 그 코드에서 읽은 것이고 SETUP 에 모아 둔다.
#  다른 회사의 화면이 숨은 채 함께 있어, 지금 보이는 판 하나 안에서만 정확히 하나일 때만 찾는다.
_FORM_JS = "(() => { const base = " + SEEDANCE_JS + r""";
  const setup = SETUP;
  const only = list => list.length === 1 ? list[0] : null;
  const seen = el => !!el?.checkVisibility({ checkVisibilityCSS: true });
  const panel = () => only([...document.querySelectorAll(setup.panel)].filter(p => seen(p) && (!setup.owns || [...p.querySelectorAll('select')].some(s => base.named(s) === setup.owns))));
  const all = css => [...(panel()?.querySelectorAll(css) ?? [])];
  const tab = name => only([...document.querySelectorAll('[role=tab],.veo-subtab')].filter(t => seen(t) && t.textContent.trim() === name));
  const picked = name => tab(name)?.getAttribute('aria-selected') === 'true' || !!tab(name)?.classList.contains('active');
  const shown = () => setup.tabs.every(picked) && !!panel();
  const field = key => shown() ? only(all('select,input[type=number]').filter(el => seen(el) && base.named(el) === setup.fields[key])) : null;
  // 선택지의 값이 번호인 칸(texts)은 화면에 보이는 글로 고르고 읽는다
  const value = key => base.valued(field(key), setup.texts?.includes(key) ? field(key)?.selectedOptions[0]?.text.trim() : undefined);
  // 체크 상자는 이름표로, 스위치는 제 이름(aria-label)으로만 찾는다
  const toggle = key => shown() ? only(all('input[type=checkbox],button.toggle-switch[aria-label]').filter(el => seen(el) && base.named(el) === setup.toggles[key])) : null;
  const prompt = () => shown() ? only(all('.resizable-prompt-input').filter(seen)) : null;
  // 넣은 그림마다 한 줄 — 이름과 역할이 함께 나온다
  const given = () => all(setup.rows).map(row => [...row.querySelectorAll(setup.row)].map(el => el.textContent.trim()).join('|'));
  const picture = () => { const got = setup.preview ? all(setup.preview) : []; return got.length === 1 && got[0].complete && got[0].naturalWidth > 0 ? got[0].src : ''; };
  return { ...base, picture, area: panel,
    ready() {
      for (const name of setup.tabs) {
        if (!tab(name)) return name + ' 탭';
        if (!picked(name)) { base.press(tab(name)); return name + ' 탭'; }
      }
      if (!panel()) return setup.tabs[0];
      if (!field('model')) return setup.fields.model;
      return prompt() ? '' : '프롬프트';
    },
    set(key, value) {
      if (setup.toggles?.[key]) return this.flip(key, toggle(key), value);
      const el = field(key);
      if (!setup.texts?.includes(key)) return this.put(el, value);
      const found = [...(el?.options ?? [])].filter(o => o.text.trim() === value);
      return found.length === 1 && this.put(el, found[0].value);
    },
    pastePrompt(value) {
      const el = prompt();
      if (el?.tagName !== 'TEXTAREA' || base.locked(el)) return this.paste(el, value);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    give(name, type) { const input = shown() ? only(all(setup.file)) : null; return this.hand(input, name, type); },
    read() {
      const el = prompt();
      return { ...Object.fromEntries(Object.keys(setup.fields).filter(key => key !== 'role').map(key => [key, value(key)])),
        ...Object.fromEntries(Object.keys(setup.toggles ?? {}).map(key => [key, this.toggled(toggle(key))])),
        prompt: el ? (el.tagName === 'TEXTAREA' ? el.value : el.getAttribute('data-prompt-value') ?? el.innerText).replace(/\r\n?/g, '\n') : null,
        given: given().join('\n'), ticks: all('input[type=checkbox]').filter(box => seen(box) && box.checked && !Object.values(setup.toggles ?? {}).includes(base.named(box))).length, picture: picture(), shown: shown(), url: location.href };
    },
  };
})()"""


def _form(**setup) -> str:
    return _FORM_JS.replace("SETUP", json.dumps(setup, ensure_ascii=False), 1)


_SEEDREAM_JS = _form(
    tabs=["ByteDance", "Seedream", "생성·편집"], panel=".seedream-panel",
    fields={"model": "모델", "sizing": "크기 방식", "resolution": "해상도", "format": "파일 형식", "tuning": "프롬프트 최적화", "background": "배경"},
    file=".ref-images-section input[type=file]", rows=".seedream-reference-row", row=".seedance-reference-token", preview=".seedream-reference-row .seedream-reference-preview img",
    toggles={"watermark": "AI 워터마크"},
)
_KLING_JS = _form(
    tabs=["Kling"], panel=".kling-panel",
    fields={"model": "Kling 모델", "operation": "생성 방식", "resolution": "해상도", "range": "다이내믹 레인지", "duration": "영상 길이 (초)", "ratio": "화면비", "style": "프롬프트 모드", "role": "추가할 입력 역할"},
    file='[aria-label="Kling 참조 파일"]', rows=".kling-reference-list > li", row="strong,strong + span", preview=".kling-reference-list > li > img",
    toggles={"watermark": "워터마크 결과도 생성"},
)
_FAL_JS = _form(
    tabs=["fal.ai", "Image → Video"], panel=".generate-panel", owns="fal.ai 모델",
    fields={"model": "fal.ai 모델", "resolution": "Resolution", "ratio": "Aspect Ratio", "timing": "Duration 형식", "duration": "Duration"}, texts=["resolution", "ratio", "timing"],
    file='[aria-label="Reference Image URLs 파일 선택"],[aria-label="Start Image URL 파일 선택"]', rows=".fal-media-input li", row="span[title]", preview="",
)

_WIDE = ("adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9")
_KLING_RATIOS = ("adaptive", "16:9", "9:16", "1:1", "21:9")
_NANO_RATIOS = ("auto", "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9")
# KT 의 Seedream 에는 비율 칸이 없다. 4K 만 가로·세로 두 크기가 있다
SEEDREAM_4K = {"16:9": "3840x2160", "9:16": "2160x3840"}
# 모델마다 더 고를 수 있는 값 — 맨 앞이 기본값. 화면(sceneKt.ts 의 KT_EXTRAS)의 표와 같아야 한다. seed 는 글자로 적은 정수다
EXTRAS = {
    "stage": ("normal", "draft"), "bitrate": ("high", "standard"), "tier": ("default", "flex"), "audio": ("on", "off"), "last_frame": ("off", "on"),
    "watermark": ("off", "on"), "seed": ("",), "range": ("sdr", "hdr"), "style": ("director", "precision"), "grounding": ("off", "web", "image", "web_image"),
}
SEED_MAX = 2**32 - 1
_ROLE_NAMES = {"first_frame": "첫 프레임", "reference_image": "참조 이미지"}


@dataclass(frozen=True)
class Screen:
    """KT 모델 하나가 쓰는 화면과 받는 값. 화면(frontend/src/lib/sceneKt.ts)의 표와 같아야 한다."""
    name: str
    page: str
    category: str  # KT 모델 목록의 갈래이자 큐에 적히는 작업 종류
    ratios: tuple[str, ...]
    resolutions: tuple[str, ...]
    seconds: tuple[int, int] = (0, 0)
    roles: tuple[str, ...] = ()  # 그림을 넣을 수 있는 역할. 이미지 모델은 늘 레퍼런스다
    picture: Optional[bool] = None  # True = 꼭 있어야 함, False = 넣을 수 없음, None = 있어도 없어도
    files: tuple[str, ...] = ("png", "jpg", "webp", "gif", "bmp", "tiff")
    preview: bool = True  # 넣은 그림을 화면이 보여 주는가. 아니면 그림 지문을 담은 파일 이름으로 확인한다
    extras: tuple[str, ...] = ()  # EXTRAS 가운데 이 모델에 있는 칸


_I2V = "image-to-video"
_BOTH = ("reference_image", "first_frame")
_WEB = ("png", "jpg", "webp")
_HD = ("480p", "720p", "1080p")
_SEEDANCE_EXTRAS = ("audio", "last_frame", "watermark", "seed")
SCREENS = {
    "dreamina-seedance-2-5-260628": Screen("seedance", SEEDANCE_JS, _I2V, _WIDE, (*_HD, "4k"), (4, 30), _BOTH, extras=("stage", *_SEEDANCE_EXTRAS)),
    "dreamina-seedance-2-0-260128": Screen("seedance", SEEDANCE_JS, _I2V, _WIDE, (*_HD, "4k"), (4, 15), _BOTH, extras=("bitrate", "tier", *_SEEDANCE_EXTRAS)),
    "kling-v4": Screen("kling", _KLING_JS, _I2V, _KLING_RATIOS, ("720p", "1080p", "4k"), (3, 30), _BOTH, files=("png", "jpg"), extras=("range", "watermark")),
    "kling-v4-flash": Screen("kling", _KLING_JS, _I2V, _KLING_RATIOS, ("720p",), (3, 20), _BOTH, files=("png", "jpg"), extras=("watermark",)),
    "kling-v4-5-preview": Screen("kling", _KLING_JS, _I2V, _WIDE, ("480p", "1080p"), (3, 42), ("first_frame",), files=("png", "jpg"), extras=("style", "watermark")),
    "alibaba/happy-wan/image-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, _HD, (2, 45), ("first_frame",), True, _WEB, False),
    "alibaba/happy-wan/reference-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, _HD, (2, 45), ("reference_image",), True, _WEB, False),
    "alibaba/happy-wan/prime/image-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, (*_HD, "4k"), (2, 45), ("first_frame",), True, _WEB, False),
    "alibaba/happy-wan/prime/reference-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, (*_HD, "4k"), (2, 45), ("reference_image",), True, _WEB, False),
    "gemini-nano-banana-3:i2i": Screen("nano", IMAGE_JS, "image-to-image", _NANO_RATIOS, ("1K", "2K", "4K", "8K"), picture=True, files=_WEB, extras=("grounding",)),
    "gemini-nano-banana-3": Screen("nano", IMAGE_TEXT_JS, "text-to-image", _NANO_RATIOS, ("1K", "2K", "4K", "8K"), picture=False, extras=("grounding",)),
    "dola-seedream-5-5-261028": Screen("seedream", _SEEDREAM_JS, "text-to-image", ("auto", *SEEDREAM_4K), ("1K", "1.5K", "2K", "4K"), files=_WEB, extras=("watermark",)),
}


def chosen(screen: Screen, given: dict[str, str], resolution: str) -> dict[str, str]:
    """고른 추가 값에서 기본값을 뺀 것 — 안 고른 요청과 같은 지문이 되게. 이 모델에 없는 값이면 ValueError."""
    for key, value in given.items():
        known = key in screen.extras and value in EXTRAS[key]
        if key == "seed" and key in screen.extras and re.fullmatch(r"-1|0|[1-9][0-9]{0,9}", value):
            known = int(value) <= SEED_MAX
        if not known:
            raise ValueError("이 모델에 없는 옵션")
    if given.get("stage") == "draft" and resolution != "480p":
        raise ValueError("draft 는 480p 만")
    if given.get("range") == "hdr" and resolution == "720p":
        raise ValueError("HDR 은 1080p·4k 만")
    return {key: value for key, value in given.items() if value != EXTRAS[key][0]}


def options(spec) -> dict[str, Optional[str]]:
    """화면의 칸마다 넣을 값, 넣는 순서대로. None = 이 모델에는 그 칸이 없다."""
    screen = SCREENS[spec.model]
    extra = {key: spec.extras.get(key, EXTRAS[key][0]) if key in screen.extras else None for key in EXTRAS}
    if screen.name == "nano":
        return {"model": spec.model, "ratio": spec.ratio, "resolution": spec.resolution, "operation": "standard", "format": spec.format, "background": spec.background, "grounding": extra["grounding"]}
    if screen.name == "seedream":
        size = SEEDREAM_4K[spec.ratio] if spec.resolution == "4K" else spec.resolution
        return {"model": spec.model, "sizing": "tier", "resolution": size, "format": spec.format, "tuning": "standard", "background": spec.background, "watermark": extra["watermark"]}
    if screen.name == "kling":
        preview = spec.model == "kling-v4-5-preview"
        frame = spec.image is not None and spec.image_role == "first_frame"
        operation = "text" if spec.image is None else "image" if frame else "omni"
        # 4.5 는 첫 프레임을 넣으면 화면비 칸이 사라진다(그림의 비율을 따른다)
        return {"model": spec.model, "operation": operation, "resolution": spec.resolution, "range": extra["range"],
                "duration": str(spec.duration), "ratio": None if preview and frame else spec.ratio, "style": extra["style"], "watermark": extra["watermark"]}
    if screen.name == "fal":
        return {"model": spec.model, "resolution": spec.resolution, "ratio": spec.ratio, "timing": "정수", "duration": str(spec.duration)}
    # 생성 단계를 바꾸면 KT 가 해상도를 되돌린다 — 해상도보다 먼저 넣는다
    return {"model": spec.model, "stage": extra["stage"], "ratio": spec.ratio, "resolution": spec.resolution, "duration": str(spec.duration), "bitrate": extra["bitrate"],
            "tier": "" if extra["tier"] == "default" else extra["tier"], **{key: extra[key] for key in _SEEDANCE_EXTRAS}}


def empty(spec) -> dict:
    """그림을 넣기 전 화면의 나머지 값."""
    screen = SCREENS[spec.model]
    if screen.name == "seedance":
        return {"role": None, "plain": True}
    if screen.name == "nano":
        return {"width": "", "height": "", "papers": 0, "count": 0, "shown": True, **({} if screen.picture else {"amount": "1"})}
    return {"given": "", "ticks": 0, "shown": True}


def filled(spec, file_name: str) -> dict:
    """그림을 넣은 뒤 달라지는 값."""
    name = SCREENS[spec.model].name
    return {"seedance": lambda: {"role": spec.image_role}, "nano": lambda: {"count": 1}, "seedream": lambda: {"given": "【Image 1】"},
            "kling": lambda: {"given": f"{file_name}|{_ROLE_NAMES[spec.image_role]}"}, "fal": lambda: {"given": f"1. {file_name}"}}[name]()
