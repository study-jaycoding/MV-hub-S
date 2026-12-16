"""어셋 [그래프] 실측 — 격리 허브·헤드리스 크롬(실제 GPU)·CDP 진짜 입력. 결과는 숫자만 JSON 줄로 낸다.

계약: docs/status/어셋그래프_한계없이GPU_2026-12-14.md 「측정 방법 고정」. 이 파일을 바꾸면 계약의 SHA256 도 다시 합의한다.
한 회차 = 같은 프로필로 새 페이지 + graph.places 비움 + 그 설정값만 저장(나머지는 앱 기본값) → [그래프] 첫 열기(기록)
  → [전체] → 두 번째 열기(판정) → 화면 맞추기 → 휠 20걸음 → 가운데 단추 이동 30걸음 → 카드 끌기 30걸음 → 놓기. 입력 간격 16ms.
프레임 = rAF 간격 p95 · 단계당 메인 = CDP TaskDuration 증가 ÷ 걸음 수(첫 입력 직전 ~ 마지막 입력 뒤 두 프레임).
GPU 다시 그림 = 입력 구간의 프레임마다 data-drawn 을 읽어, 바뀐 프레임 수 ÷ min(입력 수, 프레임 수) ≥ 0.8.
놓기 = 뗌 → 놓기 결과 배치 세대(data-layout-gen)를 그린 프레임(data-drawn ≥ data-gen) 뒤 두 프레임.
미끄러짐 = data-glide 가 1 인 프레임끼리의 간격만(멈춘 프레임은 넣지 않는다). DOM 판(기준 재기용) = 놓기 끝부터 450ms 안의 프레임.
프레임마다 도는 수집기는 수집마다 고유 번호를 갖고, 끝내면 번호를 올려 앞 수집기의 예약된 콜백이 새 배열에 쓰지 못한다.
회차 판정: ok / retry(입력·준비 문제 — 설정 안 먹음·카메라 안 움직임·카드 못 찾음·고르기 수 다름 → 다시 잰다)
  / fail(제품 실패 — 시간 초과·기대한 판이 아님·카드 수 다름·썸네일 실패·GPU 가 조작 중 계속 그리지 않음·점 수 모자람·
  놓은 카드가 그 자리에 없음·핀 없음·미끄러짐 안 끝남).
판정 = fail 이 하나라도 있으면 FAIL, ok 가 rounds 개 모이면 지표별 중앙값으로 기준과 견줌(PASS/FAIL), 모자라거나 미끄러짐이 한 번도 없으면 UNDECIDED.

서버: 기본·전체 키워드·지도·전체 고르기는 S(AUTH 켬, --base). 태그 48개(tags48)는 H(AUTH 끔, --base-h) — S 의 그림 폴더(imp/cap)는
  등록 프로젝트가 아니라 파일 정보(태그)를 읽지 못한다(/api/assets/meta 403). H 는 그 검사를 건너뛴다.
쓰기: 격리 허브(127.0.0.1)에만. tags48 은 H 의 복사 폴더(scale<N>t)에 태그를 단다. 실사용 허브·공유 서버 금지.
쓰는 법: python asset_graph_measure.py --work <격리 iso 폴더> --expect gpu --sizes 1000,2000 --rounds 3 --configs default,allkw,tags48,map,selall
"""
import argparse
import asyncio
import json
import re
import http.client
import math
import shutil
import statistics
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import Page  # noqa: E402
from walk import login  # noqa: E402
from servers import MARKER, isolation_problems  # noqa: E402

GPU = "document.querySelector('canvas[data-graph-gpu]')"
DRAWN = f"(()=>{{const g={GPU};return g?+g.dataset.drawn:-1}})()"
# 프레임 수집기 — [시각, 그린 세대]. 수집마다 window.__fid 를 올리고, 콜백은 자기 번호가 지금 번호일 때만 쓴다.
FRAMES_ON = f"""(()=>{{const id=window.__fid=(window.__fid||0)+1;window.__f=[];
  (function l(t){{if(window.__fid!==id)return;window.__f.push([t,{DRAWN}]);requestAnimationFrame(l)}})(performance.now());return true}})()"""
FRAMES_OFF = """(()=>{window.__fid=(window.__fid||0)+1;const f=window.__f,d=[];let draws=0;
 for(let i=1;i<f.length;i++){d.push(f[i][0]-f[i-1][0]);if(f[i][1]!==f[i-1][1])draws++}d.sort((a,b)=>a-b);
 const q=p=>d.length?+d[Math.min(d.length-1,Math.floor(p*d.length))].toFixed(1):null;return {n:d.length,p50:q(.5),p95:q(.95),max:d.length?+d[d.length-1].toFixed(1):null,draws,gpu:f.length>0&&f[0][1]>=0}})()"""
TWO_FRAMES = "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(performance.now()))))"
MARKS = f"(()=>{{const g={GPU};if(!g)return null;const n=k=>+(g.dataset[k]||0);return {{gen:n('gen'),drawn:n('drawn'),layout:n('layoutGen'),glide:n('glide'),expected:n('expected'),scene:n('scene'),visible:n('visible'),ready:n('visibleReady'),failed:n('visibleFailed')}}}})()"
WORLD = "document.querySelector('.agv-world')?.style.transform||''"
WATCH_ON = f"""(()=>{{const id=window.__wid=(window.__wid||0)+1;window.__w=[];
  (function l(){{if(window.__wid!==id)return;window.__w.push({WORLD});requestAnimationFrame(l)}})();return true}})()"""
WATCH_OFF = "(()=>{window.__wid=(window.__wid||0)+1;return new Set(window.__w).size>2})()"  # 동작 중 카메라가 실제로 바뀌었나(서로 다른 transform 3개 이상)
SEG = "document.querySelector('.lib-cut-seg button:nth-child({})')"  # 2 = 전체, 3 = 그래프
SETTINGS = "ch.assets.graph.settings"
PLACES = "ch.assets.graph.places"
TOKEN_HEADERS = "(()=>{const t=localStorage.getItem('ch.auth.token');return t?{Authorization:'Bearer '+t}:{}})()"  # 토큰은 페이지 안에서만 쓴다
REDRAW_MIN = 0.8
ANCHORS_MIN = {"allkw": 48, "tags48": 48}  # 점 많음 설정의 최소 점 수(전체 키워드 = 가짜 그림 이름에서 55개, 태그 = 48개)
CONFIGS = {  # 저장할 그래프 설정값(이것만 — 빠진 값은 앱이 기본값으로 채운다)·전체 고르기·폴더 접미사·서버
    "default": ({}, False, "", "S"),
    "allkw": ({"keywordCount": 0}, False, "", "S"),
    "tags48": ({"groupBy": "tag"}, False, "t", "H"),
    "map": ({"mapOpen": True}, False, "", "S"),
    "selall": ({}, True, "", "S"),
}
BARS = {  # 계약 gpu-interact·gpu-open-drop — 줌·이동·끌기 = 기준 실행(이 도구로 HEAD 400장 기본 설정 ok 5회차, agbench\result_base5.txt)의 지표별 가장 나쁜 값 · 열기·놓기·미끄러짐 = 고정 기준
    "zoom_p95": 16.9, "zoom_main": 19.12, "pan_p95": 33.3, "pan_main": 29.36, "drag_p95": 33.4, "drag_main": 27.23,
    "open2_ms": 1500, "thumbs2_ms": 5000, "drop_ms": 1000, "glide_p95": 33.4,
}


async def task_ms(pg) -> float:
    m = await pg.send("Performance.getMetrics")
    return next(x["value"] for x in m["metrics"] if x["name"] == "TaskDuration") * 1000


async def seq(pg, steps, events):
    """입력 목록을 16ms 간격으로 보내고 프레임 간격·단계당 메인·카메라 움직임·GPU 다시 그림 비율을 낸다."""
    await pg.eval(WATCH_ON)
    await pg.eval(FRAMES_ON)
    t0 = await task_ms(pg)
    for ev in events:
        await pg.send("Input.dispatchMouseEvent", **ev)
        await asyncio.sleep(0.016)
    await pg.eval(TWO_FRAMES)
    t1 = await task_ms(pg)
    fr = await pg.eval(FRAMES_OFF)
    fr["main_per_step"] = round((t1 - t0) / steps, 2)
    fr["camera_moved"] = await pg.eval(WATCH_OFF)
    fr["redraw"] = round(fr["draws"] / max(1, min(steps, fr["n"])), 2) if fr["gpu"] else None
    return fr


async def board_center(pg):
    return await pg.eval("(()=>{const w=document.querySelector('.agv-world');if(!w)return null;const r=w.parentElement.getBoundingClientRect();return {x:r.x+r.width*0.42,y:r.y+r.height/2}})()")


async def card_at(pg, x, y, covered=False):
    """포인터를 그 점에 두고 두 프레임 뒤 그 점의 카드(DOM 카드든 GPU 판의 덧카드든). covered = 점·가운데가 위에 있으면 {covered:true}(D7 — 그 위가 누르는 대상)."""
    await pg.send("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y)
    return await pg.eval(f"""new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>{{const t=document.elementFromPoint({x},{y}),e=t?.closest('[data-graph-card]');
      if(!e)return r({json.dumps(covered)}&&t?.closest('.agv-kw,.agv-tag,.agv-center')?{{covered:true}}:null);const b=e.getBoundingClientRect();r(b.width<3?null:{{x:b.x+b.width/2,y:b.y+b.height/2,id:e.dataset.graphCard}})}})))""")


async def find_card(pg):
    """판 가운데 둘레를 돌며 카드 위 점을 찾는다. 가운데가 비면(태그 묶기 = 고리 모양) 가운데에 가까운 점(키워드·태그) 둘레를 찾는다."""
    c = await board_center(pg)
    if not c:
        return None
    for ring in range(14):
        for i in range(max(1, ring * 8)):
            a = 2 * math.pi * i / max(1, ring * 8)
            hit = await card_at(pg, c["x"] + math.cos(a) * ring * 14, c["y"] + math.sin(a) * ring * 14)
            if hit:
                return hit
    anchors = await pg.eval(f"""[...document.querySelectorAll('[data-graph-anchor]')].map(e=>e.getBoundingClientRect()).map(b=>({{x:b.x+b.width/2,y:b.y+b.height/2,r:Math.max(b.width,b.height)/2}}))
      .sort((a,b)=>Math.hypot(a.x-{c['x']},a.y-{c['y']})-Math.hypot(b.x-{c['x']},b.y-{c['y']})).slice(0,6)""")
    for an in anchors:
        for ring in range(1, 8):
            for i in range(ring * 6):
                a = 2 * math.pi * i / (ring * 6)
                hit = await card_at(pg, an["x"] + math.cos(a) * (an["r"] + ring * 8), an["y"] + math.sin(a) * (an["r"] + ring * 8))
                if hit:
                    return hit
    return None


async def wait_open(pg, n):
    """[그래프] 단추부터: GPU = expected≥n·scene==expected·drawn==gen, DOM = 카드 n장. 그다음 썸네일(GPU = 화면 안 ready, DOM = img.complete). 시간 초과는 ms:-1·ok:false."""
    opened = await pg.eval(f"""new Promise(res=>{{const N={n};(function c(){{const g={GPU};const el=performance.now()-window.__t0;
      if(g){{const d=g.dataset;if(+d.expected>=N&&+d.scene===+d.expected&&+d.drawn===+d.gen)return requestAnimationFrame(()=>requestAnimationFrame(()=>res({{ms:Math.round(performance.now()-window.__t0),mode:'gpu',cards:+d.scene}})))}}
      else{{const k=document.querySelectorAll('[data-graph-card]').length;if(k>=N)return requestAnimationFrame(()=>requestAnimationFrame(()=>res({{ms:Math.round(performance.now()-window.__t0),mode:'dom',cards:k}})))}}
      if(el>120000)return res({{ms:-1,mode:g?'gpu':'dom',cards:-1,note:(document.querySelector('.agv')?.textContent||'').slice(0,80)}});setTimeout(c,5)}})()}})""")
    thumbs = await pg.eval(f"""new Promise(res=>{{const t0=performance.now();(function c(){{const g={GPU};const late=performance.now()-t0>90000;
      if(g){{const d=g.dataset;const ok=+d.visible>0&&+d.visibleReady===+d.visible&&+d.visibleFailed===0&&+d.drawn===+d.gen;
        if(ok||late)return res({{ok,visible:+d.visible,ready:+d.visibleReady,failed:+d.visibleFailed,from_click:Math.round(performance.now()-window.__t0)}});return setTimeout(c,20)}}
      const im=[...document.querySelectorAll('.agv-world img')];const done=im.filter(i=>i.complete).length;const ok=im.length>0&&done===im.length;
      if(ok||late)return res({{ok,img:im.length,done,from_click:Math.round(performance.now()-window.__t0)}});setTimeout(c,100)}})()}})""")
    return {**opened, "thumbs": thumbs}


async def open_graph(pg, n):
    await pg.eval("window.__t0=performance.now();true")
    await pg.click(SEG.format(3))
    return await wait_open(pg, n)


def checked_path(work, path):
    if not path.resolve().is_relative_to(work.resolve()) or any(
        p.is_symlink() or p.is_junction() for p in (path, *path.parents)
    ):
        raise ValueError("격리 작업 폴더를 벗어나는 경로입니다")
    return path


def expected_server(work, name, base):
    marker = json.loads(checked_path(work, work / MARKER).read_text("utf-8"))
    pids = json.loads(checked_path(work, work / "pids.json").read_text("utf-8"))
    info = marker.get("servers", {}).get(name, {})
    port, nonce, pid = info.get("port"), info.get("nonce"), pids.get(name)
    if (marker.get("work") != str(work.resolve()) or type(pid) is not int or pid <= 0
            or type(port) is not int or not 0 < port < 65536 or port in (8010, 8012, 5173)
            or base != f"http://127.0.0.1:{port}/" or not re.fullmatch("[0-9a-f]{32}", nonce or "")):
        raise ValueError("격리 서버의 작업 폴더와 실행 기록을 확인하세요")
    return port, pid, nonce


def check_ready(ready, expected):
    runtime = ready.get("runtime") or {}
    if (ready.get("status") != "ready" or runtime.get("process_id") != expected[1]
            or runtime.get("execution_nonce") != expected[2]):
        raise ValueError("실행 중인 서버가 격리 서버와 다릅니다")


def check_server(work, name, base):
    expected = expected_server(work, name, base)
    conn = http.client.HTTPConnection("127.0.0.1", expected[0], timeout=5)
    try:
        conn.request("GET", "/api/ready")
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("격리 서버를 확인할 수 없습니다")
        check_ready(json.loads(response.read()), expected)
    finally:
        conn.close()
    if isolation_problems(name, expected[0]):
        raise ValueError("서버 격리 검사가 실패했습니다")


async def check_page(pg, work, name, base):
    expected = expected_server(work, name, base)
    if await pg.eval("location.origin") != base[:-1]:
        raise ValueError("브라우저가 다른 서버에 연결됐습니다")
    ready = await pg.eval("fetch('/api/ready',{redirect:'error',cache:'no-store'}).then(r=>r.json())")
    check_ready(ready, expected)


async def prepare_tags(pg, work, n, base):
    """tags48 용 — H 의 scale<N> 을 scale<N>t 로 복사하고 파일마다 tag00~tag47 중 하나를 단다(H 에만 쓰기). 다시 읽어 태그가 붙은 파일 수를 돌려준다."""
    src = work / "H" / "assets" / "imports" / f"scale{n}"
    dst = src.with_name(f"scale{n}t")
    await check_page(pg, work, "H", base)
    if not checked_path(work, src).is_dir():
        raise ValueError("격리 복사 원본을 확인하세요")
    for folder in (src, dst):
        checked_path(work, folder)
        for child in folder.rglob("*"):
            checked_path(work, child)
    if not dst.exists():
        shutil.copytree(src, dst)
    urls = await pg.eval("performance.getEntriesByType('resource').map(e=>e.name).filter(u=>u.includes('/api/assets/tree?'))")
    project = parse_qs(urlparse(urls[-1]).query)["project"][0]
    if not urls[-1].startswith(base + "api/assets/tree?") or project not in ("imports", "imp/cap"):
        raise ValueError("격리 imports 폴더만 측정할 수 있습니다")
    q = "'?project='+encodeURIComponent(" + json.dumps(project) + ")"
    tree = await pg.eval(f"fetch('/api/assets/tree'+{q}+'&fresh=1',{{headers:{TOKEN_HEADERS}}}).then(r=>r.json())")
    paths = []

    def walk(node):
        if isinstance(node, dict):
            p = node.get("path")
            if isinstance(p, str) and p.lower().endswith(".jpg"):
                prefix = ("imports/" if project == "imp/cap" else "") + f"scale{n}t/"
                relative = p.replace("\\", "/")
                if relative.startswith(prefix):
                    target = checked_path(dst, dst / relative[len(prefix):])
                    if not target.is_file() or ".." in relative.split("/"):
                        raise ValueError("격리 태그 파일 경로를 확인하세요")
                    paths.append(p)
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    walk(tree)
    paths = sorted(set(paths))
    if len(paths) != n:
        raise ValueError("태그 대상 파일 수가 다릅니다")
    for i in range(0, len(paths), 500):
        items = [{"path": p, "tags": [f"tag{(i + k) % 48:02d}"]} for k, p in enumerate(paths[i:i + 500])]
        await check_page(pg, work, "H", base)
        status = await pg.eval(f"""fetch({json.dumps(base+"api/assets/tags/batch")},{{mode:'same-origin',redirect:'error',method:'PUT',headers:{{'Content-Type':'application/json',...{TOKEN_HEADERS}}},
          body:{json.dumps(json.dumps({"project": project, "items": items}))}}}).then(r=>r.status)""")
        if status != 200:
            raise ValueError("태그 저장에 실패했습니다")
    meta = await pg.eval(f"fetch('/api/assets/meta'+{q},{{headers:{TOKEN_HEADERS}}}).then(r=>r.json())")
    tagged = {k for k, v in meta.items() if f"scale{n}t/" in k.replace("\\", "/") and isinstance(v, dict) and v.get("tags")} if isinstance(meta, dict) else set()
    tags = {t for k, v in meta.items() if k in tagged for t in v["tags"]} if tagged else set()
    if len(tagged) != n or len(tags) != 48:
        raise ValueError("태그 확인에 실패했습니다")
    return len(tagged)


def place_state():
    return f"(()=>{{const p=JSON.parse(localStorage.getItem('{PLACES}')||'{{}}');return Object.values(p)}})()"


async def one_round(pg, base, n, config, expect):
    patch, select_all, suffix, _ = CONFIGS[config]
    retry, fail = [], []
    await pg.eval(f"(()=>{{localStorage.removeItem('{PLACES}');localStorage.setItem('{SETTINGS}',{json.dumps(json.dumps(patch))});return true}})()")
    await pg.goto(base + "?embed=assets", settle=5)
    folder = f"scale{n}{suffix}"
    await pg.click(f"[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==={json.dumps(folder)})")
    await asyncio.sleep(3)
    if await pg.eval(SEG.format(3) + "?.getAttribute('aria-pressed')==='true'"):
        await pg.click(SEG.format(2))
        await asyncio.sleep(2)
    out = {"open1": await open_graph(pg, n)}
    await asyncio.sleep(1)
    await pg.click(SEG.format(2))
    await asyncio.sleep(2)
    out["open2"] = o = await open_graph(pg, n)
    saved = json.loads(await pg.eval(f"localStorage.getItem('{SETTINGS}')||'{{}}'"))
    if any(saved.get(k) != v for k, v in patch.items()):  # 설정이 안 먹었으면 다른 검사 전에 다시 잰다
        return {**out, "status": "retry", "reasons": ["settings"]}
    if o["ms"] < 0 or o["mode"] != expect or o["cards"] != n:
        fail.append(f"open2 {o['mode']} {o['cards']} {o['ms']}ms")
    if not o["thumbs"]["ok"]:
        fail.append("thumbs")
    # 점(키워드·태그) DOM 수 — 태그는 카드보다 늦게 오므로(파일 정보) 점 많음 설정은 15초까지 기다린 뒤 판이 다시 그려지길 기다린다
    need = ANCHORS_MIN.get(config, 0)
    out["anchors"] = await pg.eval(f"""new Promise(r=>{{const t0=performance.now();(function c(){{const k=document.querySelectorAll('[data-graph-anchor]').length;
      if(k>={need}||performance.now()-t0>15000)return r(k);setTimeout(c,50)}})()}})""")
    if out["anchors"] < need:
        fail.append(f"anchors {out['anchors']}<{need}")
    elif expect == "gpu":
        await pg.eval(f"new Promise(r=>{{const t0=performance.now();(function c(){{const g={GPU};if(!g||+g.dataset.drawn===+g.dataset.gen||performance.now()-t0>10000)return r(true);setTimeout(c,10)}})()}})")
    if fail:
        return {**out, "status": "fail", "reasons": fail}
    await asyncio.sleep(1)
    await pg.click("document.querySelector('.agv-fit')")
    await asyncio.sleep(0.8)
    if select_all:
        await pg.eval("document.querySelector('.agv')?.focus();true")
        await pg.key("a", code="KeyA", modifiers=2, vk=65)
        await asyncio.sleep(1)
        picked = await pg.eval(place_state() + ".map(s=>(s&&s.picked||[]).length).reduce((a,b)=>Math.max(a,b),0)")
        out["picked"] = picked
        if picked != n:
            retry.append(f"picked {picked}")
    c = await board_center(pg)
    out["zoom"] = await seq(pg, 20, [{"type": "mouseWheel", "x": c["x"], "y": c["y"], "deltaX": 0, "deltaY": (-100 if i < 10 else 100)} for i in range(20)])
    pan = [{"type": "mousePressed", "x": c["x"], "y": c["y"], "button": "middle", "buttons": 4, "clickCount": 1}]
    pan += [{"type": "mouseMoved", "x": c["x"] + (12 * (i + 1) if i < 15 else 12 * (30 - i)), "y": c["y"] + 4 * (i % 15), "button": "middle", "buttons": 4} for i in range(30)]
    pan += [{"type": "mouseReleased", "x": c["x"], "y": c["y"], "button": "middle", "buttons": 0, "clickCount": 1}]
    out["pan"] = await seq(pg, 30, pan)
    for k in ("zoom", "pan"):
        if not out[k]["camera_moved"]:
            retry.append(f"{k} camera")
        if expect == "gpu" and not (out[k]["redraw"] or 0) >= REDRAW_MIN:
            fail.append(f"{k} redraw {out[k]['redraw']}")
    card = await find_card(pg)
    if not card:
        retry.append("no card")
    else:
        await pg.send("Input.dispatchMouseEvent", type="mousePressed", x=card["x"], y=card["y"], button="left", buttons=1, clickCount=1)
        moves = [{"type": "mouseMoved", "x": card["x"] + 6 * (i + 1), "y": card["y"] + 3 * (i + 1), "button": "left", "buttons": 1} for i in range(30)]
        out["drag"] = await seq(pg, 30, moves)
        if expect == "gpu" and not (out["drag"]["redraw"] or 0) >= REDRAW_MIN:
            fail.append(f"drag redraw {out['drag']['redraw']}")
        end = (card["x"] + 180, card["y"] + 90)
        before = await pg.eval(MARKS) or {}
        # 뗀 뒤 프레임마다 [시각, 미끄러지는 중] — 놓기 결과 세대 그림 대기와 미끄러짐 구간을 같은 기록에서 나눈다(고유 번호 수집기)
        await pg.eval(f"""(()=>{{const id=window.__gid=(window.__gid||0)+1;window.__g=[];window.__d0=performance.now();window.__dd=undefined;
          (function l(t){{if(window.__gid!==id)return;const g={GPU};window.__g.push([t,g?+(g.dataset.glide||0):-1]);requestAnimationFrame(l)}})(performance.now());return true}})()""")
        await pg.send("Input.dispatchMouseEvent", type="mouseReleased", x=end[0], y=end[1], button="left", buttons=0, clickCount=1)
        L0 = before.get("layout", 0)
        dropped = await pg.eval(f"""new Promise(r=>{{(function c(){{const g={GPU};const el=performance.now()-window.__d0;
          if({json.dumps(expect)}==='dom'&&!g)return requestAnimationFrame(()=>requestAnimationFrame(()=>{{window.__dd=performance.now();r(Math.round(window.__dd-window.__d0))}}));
          if(g&&+g.dataset.layoutGen>{L0}&&+g.dataset.drawn>=+g.dataset.gen)return requestAnimationFrame(()=>requestAnimationFrame(()=>{{window.__dd=performance.now();r(Math.round(window.__dd-window.__d0))}}));
          if(el>30000)return r(-1);setTimeout(c,2)}})()}})""")
        # 미끄러짐이 끝날 때까지(최대 3초): GPU = 놓기 결과 세대를 그린 뒤라 미끄러짐이 있으면 이미 1 — 지금 0 이면 끝(없었으면 바로), DOM = 놓기 끝(__dd)부터 450ms
        glide = await pg.eval(f"""new Promise(r=>{{const t0=performance.now();(function c(){{const g=window.__g,last=g[g.length-1];
          const done={json.dumps(expect)}==='dom'?performance.now()-window.__dd>450:!!(last&&last[1]===0);
          if(!done&&performance.now()-t0<3000)return setTimeout(c,20);window.__gid=(window.__gid||0)+1;
          const d=[];for(let i=1;i<g.length;i++){{const inGlide={json.dumps(expect)}==='dom'?(g[i-1][0]>=window.__dd&&g[i][0]-window.__dd<=450):(g[i-1][1]===1&&g[i][1]===1);if(inGlide)d.push(g[i][0]-g[i-1][0])}}
          d.sort((a,b)=>a-b);const q=p=>d.length?+d[Math.min(d.length-1,Math.floor(p*d.length))].toFixed(1):null;r({{n:d.length,p95:q(.95),max:d.length?+d[d.length-1].toFixed(1):null,ended:done}})}})()}})""")
        out["drop"] = {"two_frames_ms": dropped, "glide": glide}
        if dropped < 0:
            fail.append("drop timeout")
        if expect == "gpu" and not glide["ended"]:
            fail.append("glide not ended")
        await asyncio.sleep(0.5)  # 자리 기록은 바뀐 뒤 300ms 에 적힌다
        # 핀 = 놓은 자리(카드 중심, 화면 4px 안) — 화면 점 → 판 좌표는 .agv-world 의 translate(Xpx, Ypx) scale(Z)·transform-origin 0 0
        pin = await pg.eval(f"""(()=>{{const w=document.querySelector('.agv-world'),m=/translate\\(([-\\d.e]+)px, ([-\\d.e]+)px\\) scale\\(([-\\d.e]+)\\)/.exec(w?.style.transform||'');
          if(!m)return null;const r=w.parentElement.getBoundingClientRect(),z=+m[3],want={{x:({end[0]}-r.x-(+m[1]))/z,y:({end[1]}-r.y-(+m[2]))/z}};
          const p={place_state()}.map(s=>s&&s.pins&&s.pins[{json.dumps(card['id'])}]).find(Boolean);return {{saved:!!p,off:p?Math.round(Math.hypot(p.x-want.x,p.y-want.y)*z*10)/10:null}}}})()""")
        shown = await card_at(pg, end[0] + 1, end[1], covered=True)
        out["pin"], out["shown"] = pin, shown
        if not (pin and pin["saved"]):
            fail.append(f"no pin {pin}")
        elif pin["off"] > 4:
            fail.append(f"pin off {pin['off']}px")
        if not shown or (shown.get("id") != card["id"] and not shown.get("covered")):
            fail.append(f"dropped card not shown at pointer {shown}")
        await pg.key("Escape")
    out["status"] = "fail" if fail else "retry" if retry else "ok"
    out["reasons"] = fail or retry
    return out


PICK = {
    "zoom_p95": lambda r: r["zoom"]["p95"], "zoom_main": lambda r: r["zoom"]["main_per_step"],
    "pan_p95": lambda r: r["pan"]["p95"], "pan_main": lambda r: r["pan"]["main_per_step"],
    "drag_p95": lambda r: r["drag"]["p95"], "drag_main": lambda r: r["drag"]["main_per_step"],
    "open2_ms": lambda r: r["open2"]["ms"], "thumbs2_ms": lambda r: r["open2"]["thumbs"]["from_click"],
    "drop_ms": lambda r: r["drop"]["two_frames_ms"], "glide_p95": lambda r: r["drop"]["glide"]["p95"],
}


def verdict(rounds, want):
    if any(r["status"] == "fail" for r in rounds):
        return {"verdict": "FAIL", "why": [r["reasons"] for r in rounds if r["status"] == "fail"]}
    ok = [r for r in rounds if r["status"] == "ok"][:want]
    if len(ok) < want:
        return {"verdict": "UNDECIDED", "ok_rounds": len(ok)}
    med, worst = {}, {}
    for k, f in PICK.items():
        vals = [f(r) for r in ok if f(r) is not None]  # 미끄러짐이 없던 회차(값 없음)는 그 지표에서만 뺀다
        med[k] = statistics.median(vals) if vals else None
        worst[k] = max(vals) if vals else None
    if med["glide_p95"] is None:  # 어느 회차도 미끄러지지 않았으면 미끄러짐 기준을 잰 것이 아니다
        return {"verdict": "UNDECIDED", "median": med, "worst": worst, "why": "no glide"}
    over = [k for k, v in med.items() if v is not None and BARS[k] is not None and v > BARS[k]]
    return {"verdict": "FAIL" if over else "PASS", "median": med, "worst": worst, "over": over}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", required=True, type=Path)
    ap.add_argument("--base", default="http://127.0.0.1:8562/")
    ap.add_argument("--base-h", default="http://127.0.0.1:8561/")
    ap.add_argument("--expect", choices=("gpu", "dom"), required=True)
    ap.add_argument("--sizes", default="1000,2000")
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--configs", default="default")
    ap.add_argument("--tag", default="A")
    a = ap.parse_args()
    bases = {"S": a.base, "H": a.base_h}
    if a.expect != "dom" and not all(BARS[k] is not None for k in BARS):
        raise ValueError("기준 실행 값이 BARS 에 없습니다")
    for name in {"S", *(CONFIGS[c][3] for c in a.configs.split(","))}:
        check_server(a.work, name, bases[name])
    checked_path(a.work, a.work / "chrome_profile")
    creds = json.loads(checked_path(a.work, a.work / "S" / "creds.json").read_text(encoding="utf-8"))
    async with Page(0, a.work / "chrome_profile", (1600, 1000)) as pg:
        await pg.send("Performance.enable")
        print("login", await login(pg, a.base, creds, verify=lambda: check_page(pg, a.work, "S", a.base)), flush=True)
        for config in a.configs.split(","):
            base = bases[CONFIGS[config][3]]
            await pg.goto(base + "?embed=assets", settle=5)
            for n in map(int, a.sizes.split(",")):
                if config == "tags48":
                    print(json.dumps({"tags_set": await prepare_tags(pg, a.work, n, base)}), flush=True)
                rounds = []
                while len(rounds) < a.rounds + 2 and sum(r["status"] == "ok" for r in rounds) < a.rounds:
                    await check_page(pg, a.work, CONFIGS[config][3], base)
                    r = await one_round(pg, base, n, config, a.expect)
                    rounds.append(r)
                    if r["status"] == "fail":
                        break
                print(json.dumps({"tag": a.tag, "config": config, "n": n, "expect": a.expect, **verdict(rounds, a.rounds), "rounds": rounds}, ensure_ascii=False), flush=True)
        d = pg.drain()
        print("mutations", sorted(set(m.split("?")[0] for m in d["mutations"])))
        print("errors", [(x["status"], x["url"].split("/api/")[-1][:40]) for x in d["network"]][:10])


if __name__ == "__main__":
    asyncio.run(main())
