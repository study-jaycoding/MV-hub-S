"""화면을 눌러 보고서야 찾던 문제를 다시 확인한다 — 격리한 허브를 띄우고, 진짜 브라우저로 누르고, 치운다(1분 안팎).

    python tools/browser_measure/regress.py                       전체
    python tools/browser_measure/regress.py --only narrow         하나만(전체 통과가 아니다)
    python tools/browser_measure/regress.py --code <폴더>         옛 판의 코드·빌드로 — 고치기 전에는 '결함'이 나와야 한다

통과 / 결함(준비는 맞았는데 기준을 어김) / 낡음(대상을 못 찾음·준비가 안 맞음·예외·시간 초과).
종료 코드: 0 모두 통과 · 1 결함 · 2 낡음, 격리·정리 실패. 사용자 자료·팀 서버·유료 생성에 닿지 않는다(regress_env.py).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sqlite3
import sys
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import Page  # noqa: E402
from regress_env import COMMENTED, REPO, Rig  # noqa: E402
from walk import by_text  # noqa: E402

LIMIT = 75  # 시나리오 하나의 시간 제한(초)
CARD = "document.querySelector('.gen-cell .card')"
CARDS = "document.querySelectorAll('.gen-cell .card').length"
SELECTED = "document.querySelectorAll('.gen-cell .card.selected').length"
MODEL = {"display_name": "Nano Banana 3", "job_set_type": "nano_banana_3", "type": "image"}
PARAMS = {**MODEL, "params": [
    {"name": "prompt", "type": "string", "default": None, "required": True},
    {"name": "aspect_ratio", "type": "string", "default": "16:9", "required": False, "enum": ["1:1", "16:9", "9:16"]},
    {"name": "resolution", "type": "string", "default": "1k", "required": False, "enum": ["1k", "2k", "4k"]}]}
# CLI 가 답하던 것만 대신 답하고, 정한 응답을 늦추거나 끊는다(요청은 서버에 닿는다). 새로 고쳐도 남아야 하는 것은 localStorage 에 둔다.
INIT = """(() => {
  if (window.__rg) return;
  const rg = window.__rg = {log: [], frames: [], hold: false};
  try { localStorage.setItem('ch.workspaceContext', JSON.stringify({scope: 'personal', id: null, name: null})); } catch (e) { return; }
  const flag = k => localStorage.getItem('rg.' + k), wait = ms => new Promise(r => setTimeout(r, ms));
  const real = window.fetch.bind(window), js = v => new Response(JSON.stringify(v), {status: 200, headers: {'content-type': 'application/json'}});
  let last = -1;
  const frame = () => { const n = document.querySelectorAll('.gen-cell .card').length; if (n !== last) rg.frames.push(last = n); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...a) { super(...a); this.addEventListener('message', e => { if (/"type":"synced"/.test(e.data)) rg.log.push({path: 'synced'}); }); }
  };
  window.fetch = async (input, init) => {
    const url = new URL(String(input && input.url || input), location.href), path = url.pathname, method = ((init && init.method) || 'GET').toUpperCase();
    if (method === 'GET' && path === '/api/workspaces') return js([{id: '', name: null, plan_type: 'free', credits: 100, is_selected: true, user_role: 'owner'}]);
    if (method === 'GET' && path === '/api/models') return js([%s]);
    if (method === 'GET' && /^\\/api\\/models\\/.*params$/.test(path)) return js(%s);
    if (path === '/api/cost') return js({credits: 1});
    const row = {method, path, query: url.search, body: init && typeof init.body === 'string' ? init.body : null}; rg.log.push(row);
    const res = await real(input, init); row.status = res.status;
    if (path === '/api/auth/me' && flag('holdMe')) { for (let i = 0; i < 60 && !rg.frames.some(n => n); i++) await wait(100); row.cards = Math.max(...rg.frames); await wait(400); row.released = true; }
    if (method === 'POST' && /\\/comments$/.test(path)) while (rg.hold) await wait(50);
    if (method === 'POST' && path === '/api/gen-requests' && flag('cut')) { row.cut = true; throw new TypeError('Failed to fetch'); }
    return res;
  };
})()""" % (json.dumps(MODEL), json.dumps(PARAMS))


class Stale(Exception):
    """대상을 못 찾았거나 준비가 안 맞았다 — 통과도 결함 재현도 아니다."""


class Defect(Exception):
    """준비는 맞았는데 통과 기준을 어겼다."""


def need(value, why: str):
    if not value:
        raise Stale(why)
    return value


def must(value, why: str) -> None:
    if not value:
        raise Defect(why)


async def ready(pg: Page, js: str, why: str, timeout: float = 15) -> None:
    need(await pg.wait(js, timeout), why)


async def press(pg: Page, js: str, why: str, **kw) -> None:
    await ready(pg, js, f"{why} 이(가) 안 보임")
    need(await pg.click(js, **kw), f"{why} 을(를) 누르지 못함")
    await asyncio.sleep(0.35)


async def mouse(pg: Page, kind: str, x: float, y: float) -> None:
    down = kind == "mousePressed"
    await pg.send("Input.dispatchMouseEvent", type=kind, x=x, y=y, button="none" if kind == "mouseMoved" else "left", buttons=1 if down else 0, clickCount=0 if kind == "mouseMoved" else 1)


async def center(pg: Page, js: str) -> tuple[float, float]:
    x, y = await pg.eval(f"(() => {{ const r = ({js}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }})()")
    return x, y


async def escape(pg: Page) -> None:
    await pg.key("Escape", "Escape", vk=27)
    await asyncio.sleep(0.4)


async def library(pg: Page, base: str) -> None:
    await pg.goto(base, settle=0)
    await ready(pg, f"{CARDS} > 3", "카드가 안 뜸", 25)
    await asyncio.sleep(1)


# ── 시나리오 ────────────────────────────────────────────────────────────────
async def open_blink(pg: Page, rig: Rig) -> str:
    await library(pg, rig.url("H"))
    await ready(pg, "window.__rg.log.some(r => r.path === '/api/auth/me' && r.status === 200)", "계정 확인을 받지 못함")
    await pg.eval("localStorage.setItem('rg.holdMe', '1')")
    for n in range(1, 9):
        await pg.goto(rig.url("H"), settle=0)
        await ready(pg, "window.__rg.log.some(r => r.path === '/api/auth/me' && r.released)", "늦춘 계정 확인이 오지 않음")
        await asyncio.sleep(1)
        # 허브가 '새로 받으라'(synced)고 알린 뒤의 목록은 세지 않는다 — 팀 서버와 실시간 연결을 맺을 때 한 번 오는 정상 신호다
        me, frames, lists = await pg.eval("(() => { const log = window.__rg.log, at = log.findIndex(r => r.path === 'synced'), own = at < 0 ? log : log.slice(0, at);"
                                          " return [log.find(r => r.path === '/api/auth/me' && r.released), window.__rg.frames,"
                                          " own.filter(r => r.method === 'GET' && r.path === '/api/generations' && !/cursor=/.test(r.query)).length]; })()")
        need(me["status"] == 200 and me["cards"] > 0, f"계정 확인({me['status']})보다 카드가 먼저 뜨지 않음")
        first = next(i for i, count in enumerate(frames) if count)
        must(0 not in frames[first:], f"{n}번째 열 때 카드가 사라졌다 나옴 {frames}")
        must(lists == 1, f"{n}번째 열 때 첫 목록을 {lists}번 받음")
    return "8번 열어 깜빡임 0"


async def narrow(pg: Page, rig: Rig) -> str:
    await library(pg, rig.url("H"))
    if await pg.eval("!!document.querySelector('.sidebar-foot[hidden]')"):
        await press(pg, "document.querySelector('.sidebar-foot-toggle')", "왼쪽 아래 접기")
    for width in (1280, 1440, 1680, 1920):
        await pg.send("Emulation.setDeviceMetricsOverride", width=width, height=900, deviceScaleFactor=1, mobile=False)
        await asyncio.sleep(0.6)
        await ready(pg, "document.querySelector('.sl-dock')?.getBoundingClientRect().width > 100", "프롬프트 칸이 안 보임")
        for name, target in (("색 필터", ".sidebar-foot .af-dot"), ("전역 태그 +", ".auto-tag-add")):
            hit = need(await pg.eval(f"(() => {{ const e = document.querySelector('{target}'); if (!e) return null; e.scrollIntoView({{block: 'nearest'}}); const r = e.getBoundingClientRect();"
                                     " const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return {ok: !!at && e.contains(at), at: at ? at.className || at.tagName : '화면 밖'}; })()"), f"{name} 이(가) 없음")
            must(hit["ok"], f"폭 {width}: {name} 단추를 {str(hit['at'])[:40]} 이(가) 가림")
    return "네 폭에서 필터 단추가 눌림"


async def press_esc(pg: Page, rig: Rig) -> str:
    await library(pg, rig.url("H"))
    await press(pg, CARD, "첫 카드")
    need(await pg.eval(SELECTED) == 1, "카드가 하나만 골라지지 않음")
    x, y = await center(pg, CARD)
    await mouse(pg, "mousePressed", x, y)
    await asyncio.sleep(0.15)
    await escape(pg)
    await mouse(pg, "mouseReleased", x, y)
    await asyncio.sleep(0.6)
    must(await pg.eval(SELECTED) == 0, "누른 채 Esc 로 풀었는데 뗄 때 다시 골라짐")
    return "뗀 뒤 고른 것 0"


async def menu_delete(pg: Page, rig: Rig) -> str:
    await library(pg, rig.url("H"))
    await press(pg, by_text("캔버스"), "캔버스 탭")
    plus = "document.querySelector('.scene-add')"
    await ready(pg, f"{by_text('여기서 열기')} || {plus}", "캔버스 화면이 안 열림")
    if await pg.eval(f"!!({by_text('여기서 열기')})"):  # 앞 시나리오의 브라우저가 캔버스를 쥐고 있었다
        await press(pg, by_text("여기서 열기"), "여기서 열기")
        await ready(pg, plus, "캔버스를 넘겨받지 못함")
    if not await pg.wait("document.querySelector('.scene-board')", 2):
        await press(pg, plus, "탭 줄의 새 캔버스 +")
    await ready(pg, "document.querySelector('.scene-board')", "캔버스 판이 안 열림")
    await asyncio.sleep(1.5)
    x, y = await center(pg, "document.querySelector('.scene-board')")

    async def menu(at_x: float, at_y: float) -> bool:
        await mouse(pg, "mouseMoved", at_x, at_y)
        await asyncio.sleep(0.2)
        await pg.key("Tab", "Tab", vk=9)
        return await pg.wait("document.querySelector('.scene-nodepick button')", 3)

    for _ in range(5):  # 판이 아직 키를 받지 않으면 Tab 은 초점만 옮긴다 — 판을 다시 누르고 해 본다(여기까지는 준비다)
        await pg.click_xy(x, y)
        if await menu(x, y):
            break
    await press(pg, "[...document.querySelectorAll('.scene-nodepick button')].find(b => /Text/.test(b.innerText))", "글 카드 만들기")
    await escape(pg)
    count = "document.querySelectorAll('.scene-minimap-card').length"  # 판은 GPU 가 그려 카드 요소가 없다 — 작은 지도로 센다
    await ready(pg, f"{count} === 1", "글 카드가 안 생김")
    await mouse(pg, "mouseMoved", x, y)  # 카드는 마우스가 있던 자리에 가운데로 생긴다
    await asyncio.sleep(0.3)
    await pg.click_xy(x, y)
    await asyncio.sleep(0.5)
    need(await menu(x + 300, y - 150), "카드를 고른 뒤 노드 메뉴가 안 열림")  # 아래쪽은 프롬프트 칸이다
    await pg.key("Delete", "Delete", vk=46)
    await asyncio.sleep(0.8)
    must(await pg.eval(count) == 1, "메뉴가 열린 채 누른 Delete 가 뒤의 카드를 지움")
    if await pg.eval("!!document.querySelector('.scene-nodepick')"):
        await escape(pg)
    await mouse(pg, "mouseMoved", x + 300, y - 150)
    await pg.key("Delete", "Delete", vk=46)
    await asyncio.sleep(0.8)
    need(await pg.eval(count) == 0, "메뉴를 닫은 뒤의 Delete 도 듣지 않음 — 카드가 골라져 있지 않았다")
    return "메뉴 뒤의 카드가 남음(닫으면 지워짐)"


async def draw_window(pg: Page, rig: Rig, gen: str) -> None:
    """카드의 C → 작은 코멘트 창 → [편집] = 코멘트 그림 창."""
    await library(pg, rig.url("H"))
    card = f"document.querySelector('[data-id=\"{gen}\"] .card')"
    await ready(pg, card, f"카드 {gen} 이(가) 안 보임")
    x, y = await center(pg, card)
    await mouse(pg, "mouseMoved", x, y)
    await asyncio.sleep(0.6)  # 올리면 카드가 커지고 단추 자리가 바뀐다
    await press(pg, f"[...({card}).querySelectorAll('.card-cm')].find(b => b.innerText.trim() === 'C')", "코멘트 단추")
    await press(pg, "document.querySelector('.cmt-draw-btn')", "코멘트 창의 편집")
    await ready(pg, "document.querySelector('.cm-modal canvas.is-drawing')?.width > 100", "코멘트 그림 창이 안 열림")
    await asyncio.sleep(0.5)


def note(text: str, label: str) -> str:
    """그 글이고 그 단추(수정·삭제)가 있는 코멘트 줄 — 단추는 줄을 눌러야 보인다."""
    return (f"[...document.querySelectorAll('.cm-side .cmt-item')].find(e => e.querySelector('.cmt-text')?.textContent.trim() === {json.dumps(text)}"
            f" && [...e.querySelectorAll('.cmt-acts button')].some(b => b.textContent.trim() === {json.dumps(label)}))")


async def confirm_undo(pg: Page, rig: Rig) -> str:
    gen, text = COMMENTED
    await draw_window(pg, rig, gen)
    canvas = "document.querySelector('.cm-modal canvas.is-drawing')"
    ink = f"(() => {{ const c = {canvas}, d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; }})()"
    need(await pg.eval(ink) == 0, "그리기 전에 이미 획이 있음")
    x, y = await center(pg, canvas)
    await mouse(pg, "mouseMoved", x - 80, y)
    await mouse(pg, "mousePressed", x - 80, y)
    for step in range(1, 9):
        await pg.send("Input.dispatchMouseEvent", type="mouseMoved", x=x - 80 + step * 20, y=y + step * 4, button="left", buttons=1)
    await mouse(pg, "mouseReleased", x + 80, y + 32)
    await asyncio.sleep(0.4)
    drawn = need(await pg.eval(ink), "획이 그려지지 않음")
    await press(pg, f"({note(text, '삭제')})?.querySelector('.cmt-text')", "지난 코멘트")
    await press(pg, "[...document.querySelectorAll('.cm-side .cmt-acts button')].find(b => b.innerText.trim() === '삭제' && b.getBoundingClientRect().width)", "코멘트 삭제")
    await ready(pg, "document.querySelector('[role=alertdialog]')", "삭제 확인 창이 안 뜸", 5)
    await pg.key("z", "KeyZ", modifiers=2, vk=90)
    await asyncio.sleep(0.5)
    must(await pg.eval(ink) == drawn, "확인 창 뒤에서 Ctrl+Z 가 그린 획을 지움")
    await press(pg, "[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.innerText.trim() === '취소')", "확인 창의 취소")
    await pg.key("z", "KeyZ", modifiers=2, vk=90)
    await asyncio.sleep(0.5)
    must(await pg.eval(ink) == 0, "확인 창을 닫은 뒤 Ctrl+Z 가 듣지 않음")
    return "확인 창이 떠 있는 동안 획 그대로"


async def comment_close(pg: Page, rig: Rig) -> str:
    gen, text = "regress-37", "보내는 중에 닫기"
    await draw_window(pg, rig, gen)
    await press(pg, "document.querySelector('.cm-side input[name=cd]')", "코멘트 입력칸")
    await pg.type(text)
    await pg.eval("window.__rg.hold = true")
    await pg.key("Enter", "Enter", text="\r", vk=13)
    await ready(pg, "window.__rg.log.some(r => r.method === 'POST' && /\\/comments$/.test(r.path) && r.status < 300)", "코멘트가 서버에 닿지 않음", 8)
    await press(pg, "document.querySelector('.cm-modal .assets-x')", "닫기")
    await ready(pg, "document.querySelector('[role=alertdialog]')", "보내는 중 닫기 확인이 안 뜸", 5)
    await press(pg, "document.querySelector('[role=alertdialog] .host-exit-actions button')", "확인 창의 닫기")  # 옛 판은 글이 다르다
    await pg.eval("window.__rg.hold = false")
    await asyncio.sleep(1)
    must(not await pg.eval("!!document.querySelector('.cm-modal')"), "닫기를 골랐는데 창이 남음")
    await draw_window(pg, rig, gen)
    count = await pg.eval(f"[...document.querySelectorAll('.cm-side .cmt-text')].filter(e => e.innerText.trim() === {json.dumps(text)}).length")
    must(count == 1, f"다시 열었더니 그 글이 {count}개")
    for label in ("수정", "삭제"):
        must(await pg.eval(f"!!({note(text, label)})"), f"내가 쓴 글에 [{label}]이 없음")
    fixed = text + " 고침"
    texts = "[...document.querySelectorAll('.cm-side .cmt-text')].map(e => e.textContent.trim())"
    await press(pg, f"({note(text, '수정')}).querySelector('.cmt-text')", "쓴 글")
    await press(pg, f"[...({note(text, '수정')}).querySelectorAll('.cmt-acts button')].find(b => b.textContent.trim() === '수정')", "쓴 글의 수정")
    await press(pg, "document.querySelector('.cm-side .cmt-mini input[name=e]')", "수정 칸")
    await pg.key("End", "End", vk=35)
    await pg.type(" 고침")
    await pg.key("Enter", "Enter", text="\r", vk=13)
    must(await pg.wait(f"{texts}.includes({json.dumps(fixed)})", 5), "수정한 글이 보이지 않음")
    await press(pg, f"[...({note(fixed, '삭제')}).querySelectorAll('.cmt-acts button')].find(b => b.textContent.trim() === '삭제')", "쓴 글의 삭제")
    await press(pg, "[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.innerText.trim() !== '취소')", "삭제 확인")
    must(await pg.wait(f"!{texts}.some(t => t.startsWith({json.dumps(text)}))", 5), "삭제를 눌렀는데 글이 남음")
    await draw_window(pg, rig, gen)
    must(not await pg.eval(f"{texts}.some(t => t.startsWith({json.dumps(text)}))"), "지운 글이 다시 열자 나옴")
    return "다시 열어 그 글 1개, 고치고 지워짐"


async def gen_lost(pg: Page, rig: Rig) -> str:
    def rows() -> int:
        with closing(sqlite3.connect(f"{rig.database().as_uri()}?mode=ro", uri=True)) as conn:
            return conn.execute("SELECT COUNT(*) FROM gen_request").fetchone()[0]

    editor = "[...document.querySelectorAll('.sl-dock [contenteditable=true], [contenteditable=true]')].find(e => e.getBoundingClientRect().width > 200)"
    sent = "window.__rg.log.filter(r => r.method === 'POST' && r.path === '/api/gen-requests')"
    prompt = "종이배 회귀 시험"

    async def generate() -> None:
        if (await pg.eval(f"({editor} || {{}}).innerText || ''")).strip() != prompt:
            await press(pg, editor, "프롬프트 칸")
            await pg.type(prompt)
            await asyncio.sleep(0.5)
        if await pg.eval(f"!!({by_text('모델 선택', False)})"):
            await press(pg, by_text("모델 선택", False), "모델 고르기")
            await press(pg, by_text(MODEL["display_name"], False), "모델 이름")
            await escape(pg)
        await press(pg, "document.querySelector('button.sl-gen:not([disabled])')", "[Generate]")

    await library(pg, rig.url("H"))
    before = rows()
    await pg.eval("localStorage.setItem('rg.cut', '1')")
    await generate()
    await ready(pg, f"{sent}.some(r => r.cut)", "제출이 나가지 않음", 10)
    await asyncio.sleep(6)  # 앱이 스스로 다시 보내는 것까지 모두 끊는다
    first = await pg.eval(sent)
    need(all(r.get("cut") and r["status"] < 300 for r in first), f"첫 제출이 서버에 닿은 뒤 끊기지 않음 {[r.get('status') for r in first]}")
    need(rows() - before == 1, f"첫 제출 뒤 요청이 {rows() - before}줄")
    await pg.eval("localStorage.removeItem('rg.cut')")
    await library(pg, rig.url("H"))
    await generate()
    await ready(pg, f"{sent}.some(r => r.status)", "두 번째 제출이 나가지 않음", 10)
    await asyncio.sleep(1)
    again = await pg.eval(sent)
    keys = {json.loads(r["body"]).get("idempotency_key") for r in first + again}
    must(rows() - before == 1, f"다시 눌렀더니 요청이 {rows() - before}줄 — 두 번 결제될 수 있음")
    must(len(keys) == 1, f"같은 제출의 번호가 {len(keys)}가지")
    must(all(r["status"] < 300 for r in again), f"다시 누른 제출을 서버가 받지 않음 {[r['status'] for r in again]}")
    return f"{len(first)}번 끊고 다시 눌러 요청 1줄"


SCENARIOS = {"open-blink": open_blink, "narrow": narrow, "press-esc": press_esc, "menu-delete": menu_delete,
             "confirm-undo": confirm_undo, "comment-close": comment_close, "gen-lost": gen_lost}


# ── 실행 ────────────────────────────────────────────────────────────────────
def browser_args(rig: Rig) -> tuple[str, ...]:
    """이번 H·S 만 직접 열고 나머지는(이 PC 의 다른 포트·웹소켓 포함) 죽은 프록시로 — 나가기 전에 끊긴다."""
    own = ";".join(f"127.0.0.1:{port}" for port in rig.ports.values())
    return (f"--proxy-server=127.0.0.1:{rig.dead_port}",f"--proxy-bypass-list=<-loopback>;{own}")


def strays(pg: Page, rig: Rig) -> list[str]:
    own = {f"127.0.0.1:{port}" for port in rig.ports.values()}
    return sorted({f"{r['method']} {r['url'][:120]}" for r in pg._req.values() if urlsplit(r["url"]).scheme in ("http", "https", "ws", "wss") and urlsplit(r["url"]).netloc not in own})


async def check_browser(rig: Rig) -> None:
    """브라우저가 이 PC 의 다른 포트에 정말 못 닿는지 일부러 열어 본다."""
    async with Page(0, rig.work / "chrome" / "probe", args=browser_args(rig)) as pg:
        await pg.goto(rig.url("H"), settle=0)
        reached = await pg.eval(f"fetch('http://127.0.0.1:{rig.stray_port}/', {{mode: 'no-cors'}}).then(() => true, () => false)")
    if reached or rig.stray_touched():
        raise RuntimeError("격리 확인 실패: 브라우저가 이 PC 의 다른 포트에 닿았다")


async def run_one(name: str, rig: Rig, shots: Path | None) -> tuple[str, str, str, float]:
    started, pg = time.monotonic(), Page(0, rig.work / "chrome" / name, args=browser_args(rig))
    try:
        async with pg:
            await pg.send("Page.addScriptToEvaluateOnNewDocument", source=INIT)
            try:
                verdict, note = "통과", await asyncio.wait_for(SCENARIOS[name](pg, rig), LIMIT)
            except Defect as exc:
                verdict, note = "결함", str(exc)
            except Stale as exc:
                verdict, note = "낡음", str(exc)
            if shots and verdict != "통과":
                await pg.shot(shots / f"{name}.png")
    except Exception as exc:  # noqa: BLE001 — 예외·시간 초과는 결함 재현이 아니라 낡음이다
        verdict, note = "낡음", f"{type(exc).__name__}: {str(exc)[:300]}"
    rig.problems += [f"예상 밖의 차단(브라우저 {name}): {url}" for url in strays(pg, rig)]
    return name, verdict, note, time.monotonic() - started


async def run_all(names: list[str], rig: Rig, shots: Path | None, lanes: int) -> list[tuple[str, str, str, float]]:
    await check_browser(rig)
    gate = asyncio.Semaphore(lanes)

    async def lane(name: str):
        async with gate:
            result = await run_one(name, rig, shots)
            print(f"[{result[1]}] {name} ({result[3]:.0f}초) — {result[2]}", flush=True)
            return result

    # 허브 하나를 함께 쓴다: 목록 요청 수를 세는 것은 맨 앞에, 캔버스는 다른 브라우저가 가져가지 않게, 카드를 더하는 것은 맨 뒤에 혼자 돌린다
    results, alone = [], ("open-blink", "menu-delete", "gen-lost")
    for group in (["open-blink"], [name for name in SCENARIOS if name not in alone], ["menu-delete"], ["gen-lost"]):
        results += await asyncio.gather(*(lane(name) for name in group if name in names))
    return results


def exit_code(names: list[str], results: list[tuple[str, str, str, float]], problems: list[str]) -> int:
    verdicts = [r[1] for r in results]
    if problems or sorted(r[0] for r in results) != sorted(names) or not names or set(verdicts) - {"통과", "결함"}:
        return 2
    return 1 if "결함" in verdicts else 0


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--only", action="append", choices=tuple(SCENARIOS), help="이 시나리오만(여러 번 가능)")
    ap.add_argument("--code", type=Path, default=REPO, help="띄울 코드 폴더(기본: 이 저장소)")
    ap.add_argument("--shots", type=Path, help="통과하지 못한 화면을 저장할 폴더")
    ap.add_argument("--lanes", type=int, default=3, choices=range(1, 9), help="동시에 여는 브라우저 수")
    args = ap.parse_args(argv)
    names, results, rig = list(dict.fromkeys(args.only or SCENARIOS)), [], None
    started, problems = time.monotonic(), []
    try:
        rig = Rig(args.code)
        with rig:
            results = asyncio.run(run_all(names, rig, args.shots, args.lanes))
    except Exception as exc:  # noqa: BLE001 — 격리·기동 실패
        problems.append(f"{type(exc).__name__}: {exc}")
    problems += rig.problems if rig else []
    for problem in sorted(set(problems)):
        print(f"[격리·정리 실패] {problem}")
    code = exit_code(names, results, problems)
    counts = {v: sum(r[1] == v for r in results) for v in ("통과", "결함", "낡음")}
    print(f"{'전체' if set(names) == set(SCENARIOS) else '일부 실행(전체 통과가 아니다)'} {len(results)}/{len(names)} · "
          + " · ".join(f"{k} {n}" for k, n in counts.items()) + f" · {time.monotonic() - started:.0f}초 · 종료 코드 {code}")
    return code


if __name__ == "__main__":
    sys.exit(main())
