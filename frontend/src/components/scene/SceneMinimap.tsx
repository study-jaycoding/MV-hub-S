// 캔버스 우측 상단 네비게이터(미니맵) — 줌 막대의 지도 단추로 켜고 끈다(켜면 늘 보임, Jay 2026-12-01).
//  · 노드 배치(레퍼런스=파랑/생성=회색/선택=라임)와 현재 보는 영역(뷰포트 박스)을 축소해서 보여준다.
//  · 칸이 충분히 크면 칸 안에 종류 아이콘, 작으면 색만(Jay 2026-11-02).
//  · 클릭/드래그로 그 위치로 화면 이동.
// 성능: 팬/줌은 부모가 리렌더 없이 처리하므로, 뷰포트 박스·표시여부는 update() 로 DOM 을 직접 갱신하고
//       부모의 applyTransform 이 매 팬/줌마다 이 update() 를 호출한다(updateRef 로 연결).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MutableRefObject, RefObject } from "react";
import { useSceneZoomPct } from "../../lib/sceneZoomStore";
import { minimapViewBox } from "../../lib/sceneViewport";
import type { SceneCardKind } from "../../lib/scenes";
import type { SceneNodePreview as SceneNodePreviewData } from "../../lib/sceneKeep";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { addWindowMouseDrag, dragLost, removeWindowMouseDrag } from "../../lib/windowDrag";
import { FrameCornersIcon, MapIcon, StepIcon } from "../common/ViewIcons";
import { SceneNodeIcon } from "./SceneNodeIcon";

export interface MinimapBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: SceneCardKind;
}
export interface MinimapBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const MM_MAX_W = 180; // 미니맵 최대 폭(px)
const MM_MAX_H = 130; // 미니맵 최대 높이(px)
const MM_PAD = 60; // 콘텐츠 주변 여백(캔버스 좌표)
// 줌 막대 폭 — 미니맵 상자를 이 폭으로 맞추고 카드는 가운데에 둔다(Jay 2026-12-01 "지도 넓이 = 막대 넓이"). 막대 안 칸 폭(scene.css
//  .scene-minimap-zoom)의 합: 여백 4×2 + 단추 32×4 + 비율 48 + 나눔선 1+4×2 + 간격 2×5 + 테두리 1×2 = 205. 칸을 바꾸면 같이 바꾼다.
const MM_BAR_W = 205;
const MM_ICON_MIN = 10; // 칸의 짧은 쪽이 이보다 작으면 아이콘 없이 색만(px, 더 작으면 100% 화면에서 읽히지 않는다)
const MM_ICON_MAX = 14; // 칸이 커져도 아이콘은 이 크기까지

/** 캔버스 목록 카드·판 위 페이지 카드의 미리보기 그림(Jay 12-03 시안 ⑪ B) — 회색 둥근 상자 + 회색 선, 종류는 테두리 색(scene.css) */
export function SceneNodePreview({ preview }: { preview: SceneNodePreviewData }) {
  return <svg className="scene-node-preview" viewBox={preview.viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
    {preview.links && <path className="link" d={preview.links} vectorEffect="non-scaling-stroke" />}
    {preview.boxes.map(([kind, d]) => <path key={kind} className={`k-${kind}`} d={d} vectorEffect="non-scaling-stroke" />)}
  </svg>;
}

// 줌 막대의 비율 — 휠 확대 때 이 글자만 다시 그린다(미니맵·보드는 그대로)
function ZoomPct() {
  return <>{useSceneZoomPct()}%</>;
}

interface Props {
  boxes: MinimapBox[];
  bounds: MinimapBounds;
  selected: Set<string>;
  scrollRef: RefObject<HTMLDivElement>;
  panRef: MutableRefObject<{ x: number; y: number }>;
  zoomRef: MutableRefObject<number>;
  // 부모의 applyTransform 이 매 팬/줌마다 여기 담긴 update() 를 호출 → 뷰포트 박스 즉시 갱신. slide = 가운데 버튼으로 끄는 중(slidePan).
  updateRef: MutableRefObject<((slide?: boolean) => void) | null>;
  // 미니맵의 한 지점(캔버스 좌표)을 화면 중앙으로. commit=드래그 종료 시 카메라 저장.
  onNavigate: (worldX: number, worldY: number, commit: boolean) => void;
  // 미니맵 위에 떠 있는 줌 막대 [− 비율 + | 맞춤 | 지도](Jay 2026-12-01 힉스필드식 — 전엔 미니맵에 붙어 같이 숨었다). 늘 보인다.
  zoom?: { onFit: () => void; onStep: (dir: 1 | -1) => void };
}

export function SceneMinimap({
  boxes,
  bounds,
  selected,
  scrollRef,
  panRef,
  zoomRef,
  updateRef,
  onNavigate,
  zoom,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  // 지도 켜고 끔 — 이 PC 에 기억, 처음엔 켬. 막대가 없으면(지도 단추도 없으면) 늘 켬.
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEYS.sceneMinimapOpen) !== "0"; } catch { return true; }
  });
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    try { localStorage.setItem(STORAGE_KEYS.sceneMinimapOpen, next ? "1" : "0"); } catch { /* 기억 실패는 켜고 끄기를 막지 않는다 */ }
  };
  const mapOn = open || !zoom;
  const dragCleanupRef = useRef<(() => void) | null>(null);
  // 드래그 중 언마운트(씬 전환·카드 삭제로 미니맵 사라짐)돼도 window 리스너가 남지 않게 정리.
  useEffect(() => () => dragCleanupRef.current?.(), []);

  // 여백 포함 월드 → 미니맵 스케일. 콘텐츠가 미니맵 박스 안에 다 들어가도록 축소만.
  const wMinX = bounds.minX - MM_PAD;
  const wMinY = bounds.minY - MM_PAD;
  const worldW = bounds.maxX - bounds.minX + MM_PAD * 2;
  const worldH = bounds.maxY - bounds.minY + MM_PAD * 2;
  const scale = Math.min(MM_MAX_W / worldW, MM_MAX_H / worldH);
  const mmW = Math.max(40, worldW * scale);
  const mmH = Math.max(30, worldH * scale);
  // 막대가 있으면 상자를 막대 폭에 맞춘다 — 넓힌 만큼 카드·보는 영역·누른 자리 환산을 가운데로 민다(offX).
  //  카드는 테두리(1px×2) 안쪽에 놓이니 가운데도 안쪽 폭으로 잰다.
  const boxW = zoom ? Math.max(mmW + 2, MM_BAR_W) : mmW;
  const offX = zoom ? (boxW - 2 - mmW) / 2 : 0;

  // 보드(뷰포트) 크기 — 크기 감시가 알려 준 값을 기억한다. update() 에서 clientWidth 를 읽으면 렌더마다(아래 layout effect) 막 붙은
  //  카드 전부의 배치를 그 자리에서 강제로 계산했다(70회차 격리 실측: 세션 첫 씬 열기 긴 작업 108ms 중 이 함수 자기 시간 65ms).
  //  감시의 알림은 배치가 끝난 뒤(그리기 전)에 와서 그때 읽는 값은 이미 계산돼 있다. 모르는 동안(첫 알림 전)은 갱신하지 않는다.
  const vpRef = useRef<{ width: number; height: number } | null>(null);
  //  보드는 이 미니맵의 조상이라 처음 붙을 때는 자식(이 컴포넌트)의 effect 가 보드 ref 가 붙기 전에 돈다 — 그때 한 번만 보고 말면
  //  감시가 영영 안 걸려 미니맵이 계속 숨었다(Codex 70회차 리뷰 P2). 커밋마다 지금 보드가 감시 중인 것과 같은지 보고, 다르면 다시 건다.
  const watchRef = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);
  useEffect(() => {
    const sc = scrollRef.current;
    if (watchRef.current?.el === sc || typeof ResizeObserver === "undefined") return;
    watchRef.current?.ro.disconnect();
    watchRef.current = null;
    if (!sc) return;
    const ro = new ResizeObserver(() => {
      vpRef.current = { width: sc.clientWidth, height: sc.clientHeight };
      updateRef.current?.();
    });
    ro.observe(sc);
    watchRef.current = { el: sc, ro };
  });
  // 끊을 때 기억도 지운다 — StrictMode 는 정리 뒤 effect 를 다시 돌리는데, 남아 있으면 '이미 감시 중'으로 보고 다시 안 건다(Codex 재리뷰 P2)
  useEffect(() => () => {
    watchRef.current?.ro.disconnect();
    watchRef.current = null;
  }, []);

  // 상자 transform 에 지금 들어 있는 자리 — 끄는 동안은 여기서부터 translate 로만 민다
  const shownBoxRef = useRef<{ x: number; y: number } | null>(null);
  // 표시여부(지도 켬)와 뷰포트 박스를 DOM 에 직접 반영 — 리렌더 없이 팬/줌에 반응.
  //  팬은 매 프레임 불리므로 바뀐 값만 쓰고, 박스 이동은 transform 으로 한다(위치·크기를 매번 쓰면 보드를 다시 칠했다).
  //  보드 크기를 알기 전(첫 크기 알림 전)에는 보이지 않는다 — 보는 영역 상자를 놓을 수 없다.
  const update = (slide = false) => {
    const wrap = wrapRef.current;
    const view = viewRef.current;
    const vp = vpRef.current;
    if (!wrap || !view || !vp) return;
    const display = mapOn ? "block" : "none";
    if (wrap.style.display !== display) wrap.style.display = display;
    const z = zoomRef.current;
    const pan = panRef.current;
    // 현재 보는 영역(뷰포트)을 월드로 환산 → 미니맵 좌표. 미니맵 박스 안으로 자르고 정수 px 로(minimapViewBox) —
    //  바뀐 값만 쓴다. 소수 px 로 걸음마다 쓰면 25% 이하에서 미니맵을 매번 다시 칠했다.
    const vwl = -pan.x / z;
    const vwt = -pan.y / z;
    const left = (vwl - wMinX) * scale;
    const top = (vwt - wMinY) * scale;
    const box = minimapViewBox(left, top, left + (vp.width / z) * scale, top + (vp.height / z) * scale, mmW, mmH);
    const x = box.x + offX;
    const shown = shownBoxRef.current;
    if (slide && shown) {
      // 보드를 가운데 버튼으로 끄는 동안 — 상자도 합성기만으로 민다(useSceneViewport.slidePan). 상자를 transform 으로 옮기면 화면 전체
      //  레이어 합치기가 되살아났다(2026-11-10 주입 실측). 크기(화면 끝에서 잘리는 폭·높이)는 손 뗄 때(slide 없이 부를 때) 맞춘다.
      view.toggleAttribute("data-layer-move", true);
      const shift = `${x - shown.x}px ${box.y - shown.y}px`;
      if (view.style.translate !== shift) view.style.translate = shift;
      return;
    }
    if (view.hasAttribute("data-layer-move")) {
      view.style.translate = "";
      view.toggleAttribute("data-layer-move", false);
    }
    const transform = `translate(${x}px, ${box.y}px)`;
    if (view.style.transform !== transform) view.style.transform = transform;
    shownBoxRef.current = { x, y: box.y };
    const width = box.w + "px";
    const height = box.h + "px";
    if (view.style.width !== width) view.style.width = width;
    if (view.style.height !== height) view.style.height = height;
  };

  // 매 렌더마다 최신 geometry 를 담은 update() 를 부모 ref 에 연결(+ 즉시 1회 반영).
  useLayoutEffect(() => {
    updateRef.current = update;
    update(!!viewRef.current?.hasAttribute("data-layer-move")); // 보드를 끄는 중에 다시 그려지면 민 채로 둔다 — 접는 것은 부모(applyTransform)
    return () => {
      if (updateRef.current === update) updateRef.current = null;
    };
  });

  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    e.stopPropagation(); // 보드의 마퀴/팬 시작 방지
    e.preventDefault();
    // ★rect 를 드래그 시작 시점에 캐시 — 끄는 도중 미니맵이 숨겨져도(getBoundingClientRect=0)
    //   좌표가 튀지 않게. 미니맵은 고정 위치라 드래그 내내 이 rect 로 변환해도 정확하다.
    const rect = wrap.getBoundingClientRect();
    // CSS 로 줄여 그린 배율(막대 있는 미니맵 0.9, Jay 12-02) — 화면 px 를 미니맵 px 로 되돌린다. 레이아웃 폭을 모르면(0) 1
    const k = wrap.offsetWidth ? rect.width / wrap.offsetWidth : 1;
    // 카드는 테두리 안쪽 기준으로 그려진다 — rect 는 테두리 바깥이라 테두리 폭도 뺀다(Codex 리뷰 01a22f70 중간: 빼지 않으면 1/scale 어긋남)
    const left = rect.left + wrap.clientLeft * k;
    const top = rect.top + wrap.clientTop * k;
    const at = (clientX: number, clientY: number) => ({
      wx: wMinX + ((clientX - left) / k - offX) / scale,
      wy: wMinY + (clientY - top) / k / scale,
    });
    const start = at(e.clientX, e.clientY);
    onNavigate(start.wx, start.wy, false);
    // rAF 코얼레싱 — mousemove 를 프레임당 1회로 합쳐 onNavigate 폭주 방지.
    let raf = 0;
    let last: { x: number; y: number } | null = null;
    const move = (ev: MouseEvent) => {
      last = { x: ev.clientX, y: ev.clientY };
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!last) return;
        const p = at(last.x, last.y);
        onNavigate(p.wx, p.wy, false);
      });
    };
    const teardown = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      removeWindowMouseDrag(move, up);
      dragCleanupRef.current = null;
    };
    // mouseup 을 놓친 끌기(창 blur·단추를 뗀 채 온 움직임 — lib/windowDrag)는 정리만 한다 — 뗀 자리를 모른다. 리스너가 남지 않게.
    const up = (ev: Event) => {
      teardown();
      if (dragLost(ev)) return;
      const p = at((ev as MouseEvent).clientX, (ev as MouseEvent).clientY);
      onNavigate(p.wx, p.wy, true);
    };
    dragCleanupRef.current = teardown;
    addWindowMouseDrag(move, up);
  };

  return (
    <>
      {zoom && (
        // 누름은 보드(범위 선택·팬)와 미니맵 이동으로 보내지 않고, 초점도 옮기지 않는다(보드 단축키가 그대로 듣게)
        // 미니맵이 열려 있으면(.open) 막대는 늘 원래 크기·또렷, 닫혀 있으면 평소 작게·흐리게(scene.css, Jay 12-02)
        <div className={"scene-minimap-zoom" + (open ? " open" : "")} style={{ width: MM_BAR_W }} onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}>
          <button type="button" title="축소" aria-label="축소" onClick={() => zoom.onStep(-1)}>
            <StepIcon size={12} stroke={2.4} />
          </button>
          <span className="scene-minimap-pct"><ZoomPct /></span>
          <button type="button" title="확대" aria-label="확대" onClick={() => zoom.onStep(1)}>
            <StepIcon plus size={12} stroke={2.4} />
          </button>
          <span className="scene-minimap-sep" />
          <button type="button" title="전체가 보이게 맞춤 — 선택이 있으면 선택 중심 (단축키 f)" aria-label="화면 맞춤" onClick={zoom.onFit}>
            <FrameCornersIcon />
          </button>
          <button type="button" className="scene-minimap-toggle" title={open ? "미니맵 닫기" : "미니맵 열기"}
            aria-label={open ? "미니맵 닫기" : "미니맵 열기"} aria-pressed={open} onClick={toggleOpen}>
            <MapIcon />
          </button>
        </div>
      )}
      <div
        className={"scene-minimap" + (zoom ? " has-zoom" : "")}
        ref={wrapRef}
        style={{ width: boxW, height: mmH, display: "none" }}
        onMouseDown={onDown}
        title="네비게이터 — 클릭·드래그로 이동"
      >
        {boxes.map((b) => {
          const width = Math.max(2, b.w * scale);
          const height = Math.max(2, b.h * scale);
          const short = Math.min(width, height);
          // 짝수 크기라야 칸 가운데서 반 픽셀 치우치지 않는다
          const iconSize = Math.min(MM_ICON_MAX, Math.floor(short / 2) * 2);
          return (
            <div
              key={b.id}
              className={
                "scene-minimap-card k-" + b.kind + (selected.has(b.id) ? " sel" : "")
              }
              style={{
                left: (b.x - wMinX) * scale + offX,
                top: (b.y - wMinY) * scale,
                width,
                height,
              }}
            >
              {short >= MM_ICON_MIN && <SceneNodeIcon kind={b.kind} size={iconSize} stroke={iconSize <= 10 ? 3 : 2.6} />}
            </div>
          );
        })}
        <div className="scene-minimap-view" ref={viewRef} />
      </div>
    </>
  );
}
