"""KT 화면에서 칸을 찾고 채우는 함수(JS)와 KT 모델 표 — services/kt_window 가 허브가 방금 연 KT 탭에서만 쓴다.

칸은 이름으로, 정확히 하나일 때만 찾는다. 생성 단추를 고르는 식은 여기 두지 않는다(services/kt_submit 만 안다).
설계: docs/status/캔버스_KT노드_v2_2026-12-23.md
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Optional

from .upload_limits import MIB, REFERENCE_UPLOAD_MAX_BYTES

# Seedance 화면. 생성 단추를 고르는 식은 두지 않는다. 누르는 것은 허브가 방금 연 탭에서 모델에 맞는 탭뿐이다(Jay 2026-12-23).
SEEDANCE_JS = r"""(() => {
  // 숨은 채 남은 같은 이름의 칸이나 탭을 쓰지 않는다 — 보이는 것이 정확히 하나일 때만
  const one = (from, css, test = () => true) => {
    const found = [...(from?.querySelectorAll(css) ?? [])].filter(el => el.checkVisibility({ checkVisibilityCSS: true }) && test(el));
    return found.length === 1 ? found[0] : null;
  };
  // ── 칸 하나의 규칙. 읽기와 쓰기가 모두 이 자리만 쓴다 ──
  // spot = { el, kind, names }: 찾은 요소, 그 칸이어야 하는 종류, 가질 수 있는 제 이름('' = KT 가 이름을 달지 않은 칸)
  const kinds = { select: 'select', number: 'input[type=number]', check: 'input[type=checkbox]', switch: 'button.toggle-switch[type=button][role=switch]',
    text: 'input:not([type]),input[type=text]', file: 'input[type=file]', prompt: 'textarea,[contenteditable]:not([contenteditable=false])', button: 'button' };
  const named = el => ((el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => id && document.getElementById(id)?.textContent.trim()).filter(Boolean).join(' ')
    || el.getAttribute('aria-label')?.trim() || [...(el.labels ?? [])].map(label => label.textContent.trim()).join(' ')).trim();
  // 저 자신뿐 아니라 감싼 묶음이 잠긴 것도 본다
  const locked = el => el.matches(':disabled') || el.readOnly === true || !!el.closest('[aria-disabled=true],[aria-readonly=true],[inert]');
  const known = ({ el, kind, names }) => !!el && el.matches(kinds[kind]) && names.includes(named(el));
  const fits = spot => known(spot) && !locked(spot.el);
  const button = el => ({ el, kind: 'button', names: ['', el?.textContent.trim()] });
  // 칸의 값. 없는 칸은 null, 규칙에 어긋나거나 지금 값이 유효하지 않으면 어떤 값과도 같지 않은 글자
  const BAD = { bad: true };  // 글이 아니라서 어떤 값이나 사람이 적은 글과도 같아지지 않는다
  const valued = (spot, value = spot.el?.value) => !spot.el ? null
    : !fits(spot) || spot.el.validity?.valid === false || (spot.kind === 'select' && (!spot.el.selectedOptions[0] || locked(spot.el.selectedOptions[0]))) ? BAD : value;
  const area = () => one(document, '.seedance-workspace');
  const byLabel = name => one(area(), `[aria-label="Seedance ${name}"]`);
  // 역할 칸은 그림마다 하나다 — Library 의 그림이 더 붙으면 둘이 되어 못 찾는다
  // 영상이 함께 있으면 KT 는 선택지를 reference_image 하나만 남긴다
  const role = () => one(area(), 'select', s => ['first_frame,last_frame,reference_image', 'reference_image'].includes([...s.options].map(o => o.value).filter(Boolean).sort().join()));
  const file = () => area()?.querySelector('button.seedance-drop-zone')?.parentElement?.querySelector('input[type=file]')
    ?? role()?.closest('.form-group')?.querySelector('input[type=file]');
  const text = value => value.replace(/\r\n?/g, '\n');
  const pictures = () => [...(area()?.querySelectorAll('img[src^="blob:"]') ?? [])];  // 넣은 이미지의 미리보기 — 역할 칸이 안 보여도 센다
  const picture = () => pictures().length === 1 ? pictures()[0].src : '';
  const fields = { model: '모델', ratio: '화면비', duration: '영상 길이', resolution: '해상도' };
  // 비트레이트·Service Tier·Seed 의 이름표는 칸과 묶여 있지 않다 — 한 묶음(.form-group)의 이름표 글이 정확히 같고 그 종류의 칸이 하나일 때만
  const grouped = key => {
    const box = one(area(), '.form-group', g => g.querySelector(':scope > .form-label')?.textContent.trim() === groups[key]);
    return one(box, key === 'seed' ? kinds.number : kinds.select, el => el.closest('.form-group') === box);
  };
  const groups = { stage: '생성 단계', bitrate: '비트레이트 모드', tier: 'Service Tier', seed: 'Seed' };
  const toggles = { audio: '오디오 생성', last_frame: '마지막 프레임', watermark: '워터마크' };
  const toggle = key => one(area(), 'input[type=checkbox]', el => named(el) === toggles[key]);
  const spot = key => key === 'role' ? { el: role(), kind: 'select', names: [''] }
    : key === 'prompt' ? { el: byLabel('프롬프트'), kind: 'prompt', names: ['Seedance 프롬프트'] }
    : key === 'file' ? { el: file(), kind: 'file', names: [''] }
    : groups[key] ? { el: grouped(key), kind: key === 'seed' ? 'number' : 'select', names: ['', groups[key]] }
    : toggles[key] ? { el: toggle(key), kind: 'check', names: [toggles[key]] }
    : { el: byLabel(fields[key]), kind: key === 'duration' ? 'number' : 'select', names: ['Seedance ' + fields[key]] };
  // draft 는 KT 가 해상도를 480p 로 두고 잠근다 — 잠긴 칸을 맞다고 보는 것은 이때뿐이다
  const draftSize = () => valued(spot('stage')) === 'draft' && known(spot('resolution')) && spot('resolution').el.matches(':disabled') && spot('resolution').el.value === '480p';
  // 카드에 없는데 결과나 비용을 바꾸는 값이나 첨부가 있지 않은가 — 모델에 따라 칸이 없을 수 있다
  const plain = (videos, library) => !!area() && pictures().length < 2
    && !area().querySelector(library ? '.seedance-source-preview,.seedance-reference-error' : '.seedance-reference-row')
    && (videos || !area().querySelector('.seedance-local-video-row'))
    && ![...area().querySelectorAll('input[type=checkbox]')].some(el => el.checked && el.checkVisibility({ checkVisibilityCSS: true }) && !Object.values(toggles).includes(named(el)))
    && [...area().querySelectorAll('[aria-label="Seedance 참조 작업 유형"]')].every(el => el.value === 'auto');
  return {
    named, area, valued, fits, fileSpot: () => spot("file"),
    pressable: el => fits(button(el)),
    press(el) { if (fits(button(el)) && !(el.type === 'submit' && el.form)) el.click(); },  // 폼을 보내는 단추나 링크면 누르지 않는다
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
      if (toggles[field]) return this.flip(field, spot(field), value);
      if (field === 'resolution' && draftSize()) return value === '480p';
      if (field === 'seed' && grouped('seed')?.max && Number(value) > Number(grouped('seed').max)) return false;
      return this.put(spot(field), value);
    },
    // 켜고 끄는 칸 — 체크 상자나 KT 의 스위치만
    toggled(at) {
      const now = at.kind === 'check' ? String(at.el?.checked) : at.el?.getAttribute('aria-checked');
      return valued(at, { true: 'on', false: 'off' }[now] ?? BAD);
    },
    // 칸마다 이 화면에서 한 번만 누른다 — 늦게 바뀌는 것을 기다리지 않고 또 누르면 도로 꺼진다
    flip(key, at, value) {
      const now = this.toggled(at), pressed = window.__mvhubFlipped ??= {};
      if (now === value) return true;
      if (pressed[key] || !['on', 'off'].includes(now)) return false;
      pressed[key] = true;
      at.el.click();
      return true;
    },
    // 지금 값이 유효하지 않은 것은 막지 않는다 — 범위를 벗어난 길이를 고쳐 넣는 일이 있다. 넣은 값은 다시 읽어 견준다
    put(at, value) {
      const el = at.el;
      if (!fits(at)) return false;
      if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === value && !locked(o))) return false;
      if (el.value === value) return true;  // 같은 값을 다시 알리면 KT 의 fal 은 넣은 그림을 비운다(2026-12-23 실측)
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);  // React 가 바뀐 것을 알아보게
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    // KT 의 붙여넣기 처리에 맡긴다 — 글자 넣기(Input.insertText)·Enter 는 KT 가 줄바꿈을 빠뜨린다(2026-12-23 실측)
    pastePrompt(value) { return this.paste(spot('prompt'), value); },
    paste(at, value) {
      const el = at.el, data = new DataTransfer();
      if (!fits(at)) return false;
      if (el.tagName === 'TEXTAREA') {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      el.focus();
      getSelection().selectAllChildren(el);
      data.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    },
    words: at => valued(at, at.el && text(at.el.tagName === 'TEXTAREA' ? at.el.value : at.el.getAttribute('data-prompt-value') ?? at.el.innerText)),
    // 넣은 그림 — 그림 칸이 규칙에 어긋나면 맞다고 하지 않는다
    pictured: (at, shown) => at.el && !fits(at) ? BAD : shown,
    roleOpen: () => !!role() && !locked(role()),  // 그림을 넣기 전에는 KT 가 잠가 둔다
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
    give(name, type) { return this.hand(spot('file'), name, type); },
    hand(at, name, type) {
      const data = new DataTransfer();
      if (!fits(at)) return false;
      data.items.add(new File(window.__mvhubImage, name, { type }));
      at.el.files = data.files;
      at.el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    // KT 가 보이는 그림이 넘긴 그림과 한 바이트도 다르지 않은가 — 그사이 사람이 다른 그림을 골랐으면 false
    async same(url) {
      const got = new Uint8Array(await (await fetch(url)).arrayBuffer()), sent = window.__mvhubImage;
      let at = 0;
      return got.length === sent.reduce((sum, part) => sum + part.length, 0) && sent.every(part => part.every(byte => byte === got[at++]));
    },
    read(videos = false, library = false) {
      const got = Object.fromEntries([...Object.keys(fields), ...Object.keys(groups)].map(key => [key, key === 'resolution' && draftSize() ? '480p' : valued(spot(key))]));
      for (const key of Object.keys(toggles)) got[key] = this.toggled(spot(key));
      return { ...got, prompt: this.words(spot('prompt')), role: this.roleOpen() ? valued(spot('role')) : null, picture: this.pictured(spot('file'), picture()), plain: plain(videos, library), url: location.href };
    },
  };
})()"""

# 이미지 화면(Google → Nano Banana → Image→Image, 글만이면 Text→Image). 이름은 2026-12-23 KT 화면에서 읽은 것이다.
#  다른 회사의 화면도 숨은 채 함께 있어 모든 칸을 이 화면(root) 안에서만, 정확히 하나일 때만 찾는다.
IMAGE_JS = "(() => { const base = " + SEEDANCE_JS + r""";
  const words = false;  // 글만으로 만들기 화면이면 true 로 바꿔 쓴다(IMAGE_TEXT_JS)
  const only = list => list.length === 1 ? list[0] : null;
  // 샷의 최신 버전이 이미지면 KT 가 보기 화면에도 같은 이름의 칸을 둔다(2026-12-24 확인) — 생성 패널 안의 것만 센다
  const root = () => only([...document.querySelectorAll('.generate-panel-body [aria-label="Nano Banana 3 이미지 편집"]')])?.closest('.generate-panel-body');
  const all = css => [...(root()?.querySelectorAll(css) ?? [])];
  const byLabel = name => only(all(`[aria-label="${name}"]`));
  const drop = () => byLabel('레퍼런스 이미지 파일 드롭 영역');
  const file = () => only([...(drop()?.parentElement.querySelectorAll('input[type=file]') ?? [])].filter(i => i.accept === '.png,.jpg,.jpeg,.webp'));
  const fields = { operation: '이미지 작업', ratio: '화면비', resolution: '해상도', format: '출력 형식', background: '배경', grounding: '검색 참고' };
  const find = field => field === 'model' ? only(all('select').filter(s => [...s.options].some(o => o.value.startsWith('gemini-nano-banana-3')))) : byLabel(fields[field]);
  const spot = key => key === 'prompt' ? { el: byLabel('프롬프트'), kind: 'prompt', names: ['프롬프트'] }
    : key === 'file' ? { el: file(), kind: 'file', names: [''] }
    : { el: find(key), kind: 'select', names: key === 'model' ? ['', '모델'] : [fields[key]] };
  const count = () => Number(drop()?.parentElement.querySelector('.form-label')?.textContent.match(/\((\d+)\/\d+\)/)?.[1] ?? NaN);
  const picture = () => { const shown = [...(drop()?.querySelectorAll('img') ?? [])]; return shown.length === 1 && count() === 1 && shown[0].complete && shown[0].naturalWidth > 0 ? shown[0].src : ''; };
  const tab = name => only([...document.querySelectorAll('[role=tab]')].filter(t => t.textContent.trim() === name));
  const mode = () => only([...document.querySelectorAll('.veo-subtab')].filter(t => (words ? /^(✏\uFE0F? )?Text→Image$/ : /^(🖼\uFE0F?→🖼\uFE0F? )?Image→Image$/).test(t.textContent.trim())));
  // 숨은 채 남은 이미지 화면이나 칸을 지금 화면으로 보지 않는다
  const seen = el => !!el?.checkVisibility({ checkVisibilityCSS: true });
  const shown = () => ['Google', 'Nano Banana'].every(name => tab(name)?.getAttribute('aria-selected') === 'true') && !!mode()?.classList.contains('active') && seen(root());
  const open = at => ({ ...at, el: shown() && seen(at.kind === 'file' ? drop() : at.el) ? at.el : null });  // 파일 칸 자체는 늘 숨어 있다
  return { ...base, picture, area: root, fileSpot: () => open(spot("file")),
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
    set(field, value) { return this.put(open(spot(field)), value); },
    pastePrompt(value) { return this.paste(open(spot('prompt')), value); },
    give(name, type) { return this.hand(open(spot('file')), name, type); },
    read() {
      return { ...Object.fromEntries(['model', ...Object.keys(fields)].map(key => [key, base.valued(spot(key))])),
        width: byLabel('출력 너비 (px)')?.value ?? null, height: byLabel('출력 높이 (px)')?.value ?? null, papers: byLabel('PDF·영상 참고 자료')?.files.length ?? null,
        ...(words ? { amount: byLabel('이미지 수 입력')?.value ?? null } : {}),
        prompt: this.words(spot('prompt')), count: count(), picture: this.pictured(spot('file'), picture()), shown: shown(), url: location.href };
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
  // 체크 상자는 이름표로, 스위치는 제 이름(aria-label)으로만 찾는다
  const toggle = key => shown() ? only(all('input[type=checkbox],button.toggle-switch[aria-label]').filter(el => seen(el) && base.named(el) === setup.toggles[key])) : null;
  const prompt = () => shown() ? only(all('.resizable-prompt-input').filter(seen)) : null;
  const spot = key => key === 'prompt' ? { el: prompt(), kind: 'prompt', names: [setup.prompt] }
    : key === 'file' ? { el: shown() ? only(all(setup.file)) : null, kind: 'file', names: setup.files }
    : setup.toggles?.[key] ? { el: toggle(key), kind: setup.toggle, names: [setup.toggles[key]] }
    : { el: field(key), kind: setup.numbers?.includes(key) ? 'number' : 'select', names: [setup.fields[key]] };
  // 선택지의 값이 번호인 칸(texts)은 화면에 보이는 글로 고르고 읽는다
  const value = key => base.valued(spot(key), setup.texts?.includes(key) ? field(key)?.selectedOptions?.[0]?.text.trim() : undefined);
  // 넣은 그림마다 한 줄 — 이름과 역할이 함께 나온다. 역할이 칸으로 갈리는 화면(slot)은 어느 칸인지도 읽는다
  const given = () => all(setup.rows).map(row => [...(setup.slot ? [row.closest(setup.slot)?.querySelector('input[type=file]')?.getAttribute('aria-label') ?? ''] : []),
    ...[...row.querySelectorAll(setup.row)].map(el => el.textContent.trim())].join('|'));
  const picture = () => { const got = setup.preview ? all(setup.preview) : []; return got.length === 1 && got[0].complete && got[0].naturalWidth > 0 ? got[0].src : ''; };
  return { ...base, picture, area: panel, fileSpot: () => spot("file"),
    ready() {
      for (const name of setup.tabs) {
        if (!tab(name)) return name + ' 탭';
        if (!picked(name)) { base.press(tab(name)); return name + ' 탭'; }
      }
      if (!panel()) return setup.tabs[0];
      if (!field('model')) return setup.fields.model;
      return prompt() ? '' : '프롬프트';
    },
    selectedRole: () => value("role"),
    set(key, value) {
      if (setup.toggles?.[key]) return this.flip(key, spot(key), value);
      if (!setup.texts?.includes(key)) return this.put(spot(key), value);
      const found = [...(field(key)?.options ?? [])].filter(o => o.text.trim() === value);
      return found.length === 1 && this.put(spot(key), found[0].value);
    },
    pastePrompt(value) { return this.paste(spot('prompt'), value); },
    give(name, type) { return this.hand(spot('file'), name, type); },
    read() {
      return { ...Object.fromEntries(Object.keys(setup.fields).filter(key => key !== 'role').map(key => [key, value(key)])),
        ...Object.fromEntries(Object.keys(setup.toggles ?? {}).map(key => [key, this.toggled(spot(key))])),
        prompt: this.words(spot('prompt')),
        given: given().join('\n'), ticks: all('input[type=checkbox]').filter(box => seen(box) && box.checked && !Object.values(setup.toggles ?? {}).includes(base.named(box))).length, picture: this.pictured(spot('file'), picture()), shown: shown(), url: location.href };
    },
  };
})()"""


_MEDIA_JS = r"""((base, model) => {
  const all = css => [...(base.area()?.querySelectorAll(css) ?? [])];
  const only = els => els.length === 1 ? els[0] : null;
  const visual = el => el instanceof HTMLImageElement && (!el.complete || !el.naturalWidth) ? 'invalid' : el?.currentSrc || el?.src || '';
  const group = () => ({ el: only(all('#seedance-video-asset-group')), kind: 'select', names: ['첨부 저장 Group'] });
  const errors = () => all('.seedance-reference-error,.seedance-local-video-row.invalid,.kling-reference-list .invalid,.fal-media-input .invalid,.ref-images-section .invalid,[role=alert]')
    .some(el => el.classList.contains('invalid') || el.textContent.trim());
  const rows = () => {
    if (model === 'nano') return all('.ref-images-section [aria-label="레퍼런스 이미지 파일 드롭 영역"] img').map(el => ['', visual(el)]);
    if (model === 'seedream') return all('.seedream-reference-row').map(row =>
      [row.querySelector('.seedance-reference-token')?.textContent.trim(), visual(row.querySelector('.seedream-reference-preview img'))]);
    if (model === 'seedance') return [
      ...all('img[src^="blob:"]').map(el => ['', visual(el)]),
      ...all('.seedance-local-video-row').map(row => [row.textContent.match(/【Video \d+】|mvhub-[\da-f]+-\d+\.(mp4|mov)/g)?.join('|') ?? '', visual(row.querySelector('video'))]),
    ];
    if (model === 'kling') return all('.kling-reference-list > li').map(row => [
      [...row.querySelectorAll('strong,strong + span')].map(el => el.textContent.trim()).join('|'), visual(row.querySelector('img,video'))]);
    return all('.fal-media-input li').map(row => [
      row.closest('.fal-media-input').querySelector('input[type=file]')?.getAttribute('aria-label') + '|' + row.querySelector('span[title]')?.title,
      visual(row.querySelector('img,video'))]);
  };
  // Group 칸은 화면이 뜬 뒤 저절로 채워진다 — 영상이 있을 때만 본다
  const details = () => JSON.stringify([rows(), errors(), all('.seedance-local-video-row').length ? base.valued(group()) : null]);
  const target = (kind, role) => {
    if (model === 'fal') {
      const label = { first_frame: 'Start Image URL', last_frame: 'End Image URL', reference_image: 'Reference Image URLs', reference_video: 'Reference Video URLs' }[role] + ' 파일 선택';
      return { el: only(all('input[type=file][aria-label="' + label + '"]')), kind: 'file', names: [label] };
    }
    if (model === 'seedance' && kind === 'video') return {
      el: only(all('input[type=file][multiple]').filter(el => ['.mp4','.mov'].every(ext => el.accept.split(',').map(s => s.trim()).includes(ext)))),
      kind: 'file', names: [''] };
    return base.fileSpot();
  };
  return { ...base,
    read(videos = true, library = false) { return { ...base.read(videos, library), media: details() }; },
    chooseGroup() {
      const at = group();
      if (!base.fits(at)) return null;
      const choices = [...at.el.options].filter(o => o.value && !o.disabled);
      const pick = only(choices) || only(choices.filter(o => o.value === 'base' || o.text.trim() === 'base'));
      return pick && base.put(at, pick.value) ? pick.value : null;
    },
    async copy(names) {
      const files = [...window.__mvhubSource.files];
      delete window.__mvhubSource;
      if (files.length !== names.length) return false;
      window.__mvhubTimer = setTimeout(this.drop, 310000);
      window.__mvhubFiles = [];
      for (const [i, file] of files.entries()) {
        if (file.name !== names[i]) return false;
        // 사람이 나중에 눌러도 임시 경로를 다시 읽지 않게 한다
        const copy = await new Response(file.stream()).blob();
        if (copy.size !== file.size) return false;
        window.__mvhubFiles.push(new File([copy], file.name, { type: file.type }));
      }
      return true;
    },
    giveBatch(kind, start, end, before, role) {
      const current = this.read();
      if (Object.keys(before).some(key => current[key] !== before[key])) return false;
      if (model === 'kling' && base.selectedRole() !== role) return false;
      const at = target(kind, role);
      if (!base.fits(at) || (!at.el.multiple && end - start > 1) || errors()) return false;
      const data = new DataTransfer();
      for (const file of window.__mvhubFiles.slice(start, end)) {
        const accept = at.el.accept.toLowerCase().split(',').map(s => s.trim());
        if (at.el.accept && !accept.some(a => a === kind + '/*' || a === file.type || (a.startsWith('.') && file.name.endsWith(a)))) return false;
        data.items.add(file);
      }
      at.el.files = data.files;
      at.el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    async verify(snapshot) {
      for (const [i, [, src]] of JSON.parse(snapshot)[0].entries()) {
        if (!src) continue;
        if (!/^(blob:|data:)/.test(src)) return false;
        const shown = await (await fetch(src)).blob(), sent = window.__mvhubFiles[i];
        if (shown.size !== sent.size) return false;
        const step = 1024 * 1024;
        for (let pos = 0; pos < sent.size; pos += step) {
          const part = async blob => new Uint8Array(await blob.slice(pos, pos + step).arrayBuffer());
          const a = await part(shown), b = await part(sent);
          if (!a.every((byte, j) => byte === b[j])) return false;
        }
      }
      return details() === snapshot;
    },
    drop() { clearTimeout(window.__mvhubTimer); delete window.__mvhubSource; delete window.__mvhubFiles; },
  };
})"""


# ID로 넣은 줄은 이름 칸에도 ID가 나온다. 실제 이름과 상태는 허브가 KT에서 다시 읽는다.
LIBRARY_JS = r"""(base => {
  const all = (from, css) => [...(from?.querySelectorAll(css) ?? [])];
  const one = (from, css) => {
    const els = all(from, css);
    return els.length === 1 && els[0].checkVisibility({ checkVisibilityCSS: true }) ? els[0] : null;
  };
  const field = (name, kind) => ({ el: one(base.area(), '.seedance-manual-asset [aria-label="' + name + '"]'), kind, names: [name] });
  const project = () => {
    const box = all(base.area(), '.seedance-model-row .form-group').filter(g => g.querySelector('.form-label')?.textContent.trim() === 'Asset Project');
    const el = box.length === 1 && one(box[0], 'input,select');
    return {el, kind: el?.tagName === 'SELECT' ? 'select' : 'text', names: ['']};
  };
  // 참조는 ID 만, 프레임은 'ID|역할' — 역할이 다르면 맞는 줄로 보지 않는다
  const rows = () => all(base.area(), '.seedance-reference-row').map((row, i) => {
    const id = one(row, '.seedance-reference-name > span:not(.seedance-reference-state)')?.textContent;
    const token = one(row, 'button.seedance-reference-token');
    const role = base.valued({ el: one(row, 'select'), kind: 'select', names: [id + ' 역할'] });
    return id && row.classList.contains('available') && !row.querySelector('.seedance-reference-state')
      && one(row, '.seedance-reference-name-button')?.textContent === id && ['reference_image', 'first_frame', 'last_frame'].includes(role)
      && token && base.pressable(token) && token.textContent === '【Image ' + (i + 1) + '】' ? id + (role === 'reference_image' ? '' : '|' + role) : null;
  });
  return { ...base,
    read() { return { ...base.read(!!base.giveBatch, true), project: base.valued(project()), library: JSON.stringify(rows()) }; },
    writeProject(value) {
      const at = project();
      if (!base.fits(at) || !base.read().plain) return false;
      at.el.focus();
      return document.activeElement === at.el && base.put(at, value);
    },
    commitProject(value) {
      const at = project();
      if (base.valued(at) !== value || document.activeElement !== at.el) return false;
      at.el.blur();
      return document.activeElement !== at.el;
    },
    writeId(id) {
      return base.put(field('Asset 타입', 'select'), 'Image') && base.put(field('Asset ID', 'text'), id);
    },
    addAsset(id, before) {
      const now = this.read(), button = field('Asset ID 추가', 'button');
      if (Object.keys(before).some(k => before[k] !== now[k]) || base.valued(field('Asset 타입', 'select')) !== 'Image'
          || base.valued(field('Asset ID', 'text')) !== id || !base.fits(button) || button.el.type !== 'button') return false;
      button.el.click();
      return true;
    },
    setRole(i, id, role, before) {
      const now = this.read();
      if (Object.keys(before).some(k => before[k] !== now[k])) return false;
      return base.put({ el: one(all(base.area(), '.seedance-reference-row')[i], 'select'), kind: 'select', names: [id + ' 역할'] }, role);
    },
  };
})"""


def media_page(screen) -> str:
    return f"{_MEDIA_JS}({screen.page}, {json.dumps(screen.name)})"


def _form(**setup) -> str:
    return _FORM_JS.replace("SETUP", json.dumps(setup, ensure_ascii=False), 1)


_SEEDREAM_JS = _form(
    tabs=["ByteDance", "Seedream", "생성·편집"], panel=".seedream-panel",
    fields={"model": "모델", "sizing": "크기 방식", "resolution": "해상도", "format": "파일 형식", "tuning": "프롬프트 최적화", "background": "배경"},
    file=".ref-images-section input[type=file]", rows=".seedream-reference-row", row=".seedance-reference-token", preview=".seedream-reference-row .seedream-reference-preview img",
    toggles={"watermark": "AI 워터마크"}, toggle="check", prompt="프롬프트", files=[""],
)
_KLING_JS = _form(
    tabs=["Kling"], panel=".kling-panel",
    fields={"model": "Kling 모델", "operation": "생성 방식", "resolution": "해상도", "range": "다이내믹 레인지", "duration": "영상 길이 (초)", "ratio": "화면비", "style": "프롬프트 모드", "role": "추가할 입력 역할"},
    file='[aria-label="Kling 참조 파일"]', rows=".kling-reference-list > li", row="strong,strong + span", preview=".kling-reference-list > li > img",
    toggles={"watermark": "워터마크 결과도 생성"}, toggle="switch", prompt="Kling 프롬프트", files=["Kling 참조 파일"],
)
_FAL_JS = _form(
    tabs=["fal.ai", "Image → Video"], panel=".generate-panel", owns="fal.ai 모델",
    fields={"model": "fal.ai 모델", "resolution": "Resolution", "ratio": "Aspect Ratio", "timing": "Duration 형식", "duration": "Duration"}, texts=["resolution", "ratio", "timing"], numbers=["duration"],
    prompt="", files=["Reference Image URLs 파일 선택", "Start Image URL 파일 선택"],
    file='[aria-label="Reference Image URLs 파일 선택"],[aria-label="Start Image URL 파일 선택"]', rows=".fal-media-input li", row="span[title]", slot=".fal-media-input", preview="",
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
ROLE_NAMES = {"first_frame": "첫 프레임", "last_frame": "끝 프레임", "reference_image": "참조 이미지", "reference_video": "참조 영상"}
FAL_SLOTS = {"first_frame": "Start Image URL", "last_frame": "End Image URL", "reference_image": "Reference Image URLs", "reference_video": "Reference Video URLs"}
FRAMES = ("first_frame", "last_frame")  # 첫 프레임 역할에 이미지 두 장이면 이 순서다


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
    images: int = 1
    ends: bool = False  # 시작 프레임과 함께 끝 프레임도 받는다
    videos: int = 0
    image_bytes: int = REFERENCE_UPLOAD_MAX_BYTES
    video_bytes: int = 0
    video_seconds: tuple[int, int] = (0, 0)
    preview: bool = True  # 넣은 그림을 화면이 보여 주는가. 아니면 그림 지문을 담은 파일 이름으로 확인한다
    extras: tuple[str, ...] = ()  # EXTRAS 가운데 이 모델에 있는 칸


_I2V = "image-to-video"
_BOTH = ("reference_image", "first_frame")
_WEB = ("png", "jpg", "webp")
_HD = ("480p", "720p", "1080p")
_SEEDANCE_EXTRAS = ("audio", "last_frame", "watermark", "seed")
SCREENS = {
    "dreamina-seedance-2-5-260628": Screen("seedance", SEEDANCE_JS, _I2V, _WIDE, (*_HD, "4k"), (4, 30), _BOTH, ends=True, images=30, videos=10, video_bytes=200_000_000, video_seconds=(2, 30), extras=("stage", *_SEEDANCE_EXTRAS)),
    "dreamina-seedance-2-0-260128": Screen("seedance", SEEDANCE_JS, _I2V, _WIDE, (*_HD, "4k"), (4, 15), _BOTH, ends=True, images=9, videos=3, video_bytes=200_000_000, video_seconds=(0, 15), extras=("bitrate", "tier", *_SEEDANCE_EXTRAS)),
    "kling-v4": Screen("kling", _KLING_JS, _I2V, _KLING_RATIOS, ("720p", "1080p", "4k"), (3, 30), _BOTH, ends=True, files=("png", "jpg"), images=10, videos=5, image_bytes=30 * MIB, video_bytes=300 * MIB, extras=("range", "watermark")),
    "kling-v4-flash": Screen("kling", _KLING_JS, _I2V, _KLING_RATIOS, ("720p",), (3, 20), _BOTH, files=("png", "jpg"), images=10, videos=5, image_bytes=30 * MIB, video_bytes=300 * MIB, extras=("watermark",)),
    "kling-v4-5-preview": Screen("kling", _KLING_JS, _I2V, _WIDE, ("480p", "1080p"), (3, 42), ("first_frame",), ends=True, files=("png", "jpg"), image_bytes=30 * MIB, extras=("style", "watermark")),
    "alibaba/happy-wan/image-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, _HD, (2, 45), ("first_frame",), True, _WEB, ends=True, preview=False),
    "alibaba/happy-wan/reference-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, _HD, (2, 45), ("reference_image",), True, _WEB, images=50, videos=10, video_bytes=100_000_000, video_seconds=(2, 45), preview=False),
    "alibaba/happy-wan/prime/image-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, (*_HD, "4k"), (2, 45), ("first_frame",), True, _WEB, ends=True, preview=False),
    "alibaba/happy-wan/prime/reference-to-video": Screen("fal", _FAL_JS, _I2V, _WIDE, (*_HD, "4k"), (2, 45), ("reference_image",), True, _WEB, images=50, videos=10, video_bytes=100_000_000, video_seconds=(2, 45), preview=False),
    "gemini-nano-banana-3:i2i": Screen("nano", IMAGE_JS, "image-to-image", _NANO_RATIOS, ("1K", "2K", "4K", "8K"), picture=True, files=_WEB, images=14, image_bytes=50 * MIB, extras=("grounding",)),
    "gemini-nano-banana-3": Screen("nano", IMAGE_TEXT_JS, "text-to-image", _NANO_RATIOS, ("1K", "2K", "4K", "8K"), picture=False, images=0, extras=("grounding",)),
    "dola-seedream-5-5-261028": Screen("seedream", _SEEDREAM_JS, "text-to-image", ("auto", *SEEDREAM_4K), ("1K", "1.5K", "2K", "4K"), files=_WEB, images=10, image_bytes=30 * MIB, extras=("watermark",)),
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
        frame = spec.image_role == "first_frame" and (spec.image is not None or bool(spec.media))
        operation = "text" if spec.image is None and not spec.media else "image" if frame else "omni"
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
            "kling": lambda: {"given": f"{file_name}|{ROLE_NAMES[spec.image_role]}"}, "fal": lambda: {"given": f"{FAL_SLOTS[spec.image_role]} 파일 선택|1. {file_name}"}}[name]()
