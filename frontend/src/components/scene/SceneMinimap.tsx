import type { MovePreviewSource } from "../../features/canvas/api";
// 캔버스 우측 상단 네비게이터(미니맵) — 줌 막대의 지도 단추로 켜고 끈다(켜면 늘 보임, Jay 2026-12-01).
//  · 노드 배치와 현재 보는 영역(뷰포트 박스)을 축소해서 보여준다. 상자 크기는 늘 같다(막대 폭 × 130, Jay 12-03 ⑫ C).
//  · 칸 = 회색 상자 + 종류 색 테두리(⑪ B 와 같은 모양), 고른 칸 = 라임, 카드끼리 이은 선, 그리기는 실제 선(Jay 12-03 ⑫ C).
//  · 칸이 충분히 크면 칸 안에 종류 아이콘(Jay 2026-11-02 · 12-03 12px 부터). 보는 영역은 바깥을 어둡게(Jay 12-03 C-3).
//  · 클릭/드래그로 그 위치로 화면 이동.
// 성능: 팬/줌은 부모가 리렌더 없이 처리하므로, 뷰포트 박스·표시여부는 update() 로 DOM 을 직접 갱신하고
//       부모의 applyTransform 이 매 팬/줌마다 이 update() 를 호출한다(updateRef 로 연결).
import { useMemo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, CSSProperties, MutableRefObject, RefObject } from "react";
import { useSceneZoomPct } from "../../lib/sceneZoomStore";
import { linkCurveXRange, minimapViewBox } from "../../lib/sceneViewport";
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
  // 그리기 카드 — 선 모양(카드 x·y 기준 좌표)과 색. 있으면 칸 대신 선으로 그린다
  stroke?: { path: string; color: string };
}
// 그룹 상자 — 판의 그룹 자리(펼침 = 테두리, 접힘 = 막대)와 색(없으면 라임, Jay 12-04 ⑰ A)
export interface MinimapGroup {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
  collapsed?: boolean;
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
const MM_BOX_H = 130; // 막대가 있으면 상자 높이도 고정(테두리 포함) — 전엔 내용 비율 따라 납작해졌다(Jay 12-03 ⑫ C)
const MM_INSET = 4; // 고정 상자 안쪽 여백 — 가장자리 칸이 테두리에 붙지 않게
const MM_ICON_MIN = 12; // 칸의 짧은 쪽이 이보다 작으면 아이콘 없이 테두리만(px, Jay 12-03 ⑫ C — 전엔 10)
const MM_ICON_MAX = 14; // 칸이 커져도 아이콘은 이 크기까지
const MM_TINY = 5; // 칸의 짧은 쪽이 이보다 작으면 테두리가 안 보여 종류 색으로 채운다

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
  movePreview?: MovePreviewSource<{ boxes: MinimapBox[]; groups?: readonly MinimapGroup[]; bounds: MinimapBounds }>;
  boxes: MinimapBox[];
  // 카드끼리 이은 선(보낸 카드 오른쪽 가운데 → 받는 카드 왼쪽 가운데 곡선, ⑪ B 와 같은 모양)
  edges?: readonly { from: string; to: string }[];
  // 그룹 상자 — 칸·선 밑에 그룹 색 옅은 면 + 테두리
  groups?: readonly MinimapGroup[];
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
  // 줌 막대 왼쪽 바깥에 붙는 것(GPU 준비 알약, Jay 12-16) — 막대 안 자식이라 막대 배율을 같이 따른다
  prepSlot?: ReactNode;
}

export function SceneMinimap({
  movePreview,
  boxes,
  edges = [],
  groups = [],
  bounds,
  selected,
  scrollRef,
  panRef,
  zoomRef,
  updateRef,
  onNavigate,
  zoom,
  prepSlot,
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
  const [, repaintMove] = useState(0);
  const baseShown = useRef(true);
  useLayoutEffect(() => {
    if (!mapOn || !movePreview) return;
    let frame: number | null = null;
    const stop = movePreview.subscribe(() => {
      if (!movePreview.getSnapshot()) {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (!baseShown.current) repaintMove(n => n + 1);
      } else if (frame === null) frame = requestAnimationFrame(() => { frame = null; repaintMove(n => n + 1); });
    });
    return () => { stop(); if (frame !== null) cancelAnimationFrame(frame); };
  }, [mapOn, movePreview]);
  const moving = mapOn ? movePreview?.getSnapshot() : null;
  const sameRect = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  const settled = !moving || (bounds.minX === moving.bounds.minX && bounds.minY === moving.bounds.minY
    && bounds.maxX === moving.bounds.maxX && bounds.maxY === moving.bounds.maxY
    && boxes.length === moving.boxes.length && boxes.every((box, i) => {
      const old = moving.boxes[i];
      return box === old || (box.id === old.id && box.kind === old.kind && sameRect(box, old)
        && box.stroke?.path === old.stroke?.path && box.stroke?.color === old.stroke?.color);
    }) && (!moving.groups || (groups.length === moving.groups.length && groups.every((group, i) => {
      const old = moving.groups![i];
      return group === old || (group.id === old.id && sameRect(group, old) && group.color === old.color && group.collapsed === old.collapsed);
    }))));
  // 확정 렌더가 이미 같은 그림을 칠했다면 미리보기 종료로 한 번 더 렌더하지 않는다.
  useLayoutEffect(() => { baseShown.current = settled; });
  if (moving) { boxes = moving.boxes; groups = moving.groups ?? groups; bounds = moving.bounds; }
  const dragCleanupRef = useRef<(() => void) | null>(null);
  // 드래그 중 언마운트(씬 전환·카드 삭제로 미니맵 사라짐)돼도 window 리스너가 남지 않게 정리.
  useEffect(() => () => dragCleanupRef.current?.(), []);

  // 거꾸로 이은 선이 카드 밖으로 굽은 만큼 가로 범위를 넓힌다(묶음 리뷰 6 B2). 곡선 모양은 배율과 무관 — 굽힘 = 가로 거리의 반(아래 4px 하한은 여백이 덮음)
  const hasZoom = !!zoom;
  const { wMinX, wMinY, scale, boxW, boxH, offX, offY, clipW, clipH } = useMemo(() => {
    let spanMinX = bounds.minX, spanMaxX = bounds.maxX, spanMinY = bounds.minY, spanMaxY = bounds.maxY;
    // 그룹 상자(머리·여백·수동 크기)가 카드보다 넓으면 그만큼 넓힌다 — 잘리지 않게
    for (const g of groups) {
      spanMinX = Math.min(spanMinX, g.x); spanMaxX = Math.max(spanMaxX, g.x + g.w);
      spanMinY = Math.min(spanMinY, g.y); spanMaxY = Math.max(spanMaxY, g.y + g.h);
    }
    if (edges.length) {
      const boxOf = new Map(boxes.map((b) => [b.id, b] as const));
      for (const edge of edges) {
        const a = boxOf.get(edge.from), c = boxOf.get(edge.to);
        if (!a || !c) continue;
        const [from, to] = linkCurveXRange(a.x + a.w, c.x, Math.abs(c.x - a.x - a.w) / 2);
        spanMinX = Math.min(spanMinX, from); spanMaxX = Math.max(spanMaxX, to);
      }
    }
    // 여백 포함 월드 → 미니맵 스케일. 콘텐츠가 미니맵 박스 안에 다 들어가도록 축소만.
    const wMinX = spanMinX - MM_PAD;
    const wMinY = spanMinY - MM_PAD;
    const worldW = spanMaxX - spanMinX + MM_PAD * 2;
    const worldH = spanMaxY - spanMinY + MM_PAD * 2;
    // 막대가 있으면 상자 = 막대 폭 × MM_BOX_H 고정(테두리 포함), 내용은 안쪽 여백 안에 가로·세로 가운데(Jay 12-03 ⑫ C).
    //  카드·보는 영역·누른 자리 환산을 같은 만큼 민다(offX·offY). 카드는 테두리(1px) 안쪽 기준. 막대가 없으면 전처럼 내용 크기.
    const innerW = MM_BAR_W - 2 - MM_INSET * 2;
    const innerH = MM_BOX_H - 2 - MM_INSET * 2;
    const scale = hasZoom ? Math.min(innerW / worldW, innerH / worldH) : Math.min(MM_MAX_W / worldW, MM_MAX_H / worldH);
    const boxW = hasZoom ? MM_BAR_W : Math.max(40, worldW * scale);
    const boxH = hasZoom ? MM_BOX_H : Math.max(30, worldH * scale);
    const offX = hasZoom ? MM_INSET + (innerW - worldW * scale) / 2 : 0;
    const offY = hasZoom ? MM_INSET + (innerH - worldH * scale) / 2 : 0;
    // 보는 영역 상자를 자를 칸 — 막대가 있으면 테두리 안쪽 전체
    const clipW = hasZoom ? boxW - 2 : boxW;
    const clipH = hasZoom ? boxH - 2 : boxH;

    return { wMinX, wMinY, scale, boxW, boxH, offX, offY, clipW, clipH };
  }, [boxes, edges, groups, bounds, hasZoom]);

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
    const left = (vwl - wMinX) * scale + offX;
    const top = (vwt - wMinY) * scale + offY;
    const box = minimapViewBox(left, top, left + (vp.width / z) * scale, top + (vp.height / z) * scale, clipW, clipH);
    const x = box.x;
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
      wy: wMinY + ((clientY - top) / k - offY) / scale,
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

  // 카메라 감시·탐색 핸들러는 매 렌더 최신으로 두고, 같은 배치의 카드/선 JSX만 재사용한다.
  const movePlacements = useMemo(() => movePreview ? new WeakMap<object, { left: number; top: number; width: number; height: number }>() : null, [movePreview, wMinX, wMinY, scale, offX, offY]);
  const moveNodes = useMemo(() => movePreview ? new WeakMap<object, ReactNode>() : null, [movePreview, movePlacements, selected]);
  const content = useMemo(() => {
    // 카드·그룹 → 미니맵 칸(테두리 안쪽 px)
    const placement = (b: { x: number; y: number; w: number; h: number }) => ({
      left: (b.x - wMinX) * scale + offX, top: (b.y - wMinY) * scale + offY,
      width: Math.max(2, b.w * scale), height: Math.max(2, b.h * scale),
    });
    const place = movePlacements ? (b: Parameters<typeof placement>[0]) => {
      const old = movePlacements.get(b);
      if (old) return old;
      const at = placement(b);
      movePlacements.set(b, at);
      return at;
    } : placement;
    const byId = new Map(boxes.map((b) => [b.id, place(b)] as const));
    const r = (v: number) => Math.round(v * 10) / 10;
    let links = "";
    for (const edge of edges) {
      const a = byId.get(edge.from), c = byId.get(edge.to);
      if (!a || !c) continue;
      const x1 = r(a.left + a.width), y1 = r(a.top + a.height / 2), x2 = r(c.left), y2 = r(c.top + c.height / 2);
      const bend = r(Math.max(4, Math.abs(x2 - x1) / 2));
      links += `M${x1} ${y1}C${r(x1 + bend)} ${y1} ${r(x2 - bend)} ${y2} ${x2} ${y2}`;
    }
    const strokes = boxes.filter((b) => b.stroke);
    const lines = (links || strokes.length > 0) && (
      <svg className="scene-minimap-lines" width={clipW} height={clipH} aria-hidden="true">
        {links && <path className="link" d={links} />}
        {strokes.map((b) => {
          const at = byId.get(b.id)!;
          const sel = selected.has(b.id);
          return <path key={b.id} className={sel ? "sel" : undefined} d={b.stroke!.path} style={sel ? undefined : { stroke: b.stroke!.color }}
            transform={`translate(${r(at.left)} ${r(at.top)}) scale(${scale})`} vectorEffect="non-scaling-stroke" />;
        })}
      </svg>
    );

    const cardNode = (b: MinimapBox) => {
      if (b.stroke) return null; // 그리기는 위 선 그림에
      const { left, top, width, height } = place(b);
      const short = Math.min(width, height);
      // 짝수 크기라야 칸 가운데서 반 픽셀 치우치지 않는다
      const iconSize = Math.min(MM_ICON_MAX, Math.floor(short / 2) * 2);
      return (
        <div
          key={b.id}
          className={
            "scene-minimap-card k-" + b.kind + (selected.has(b.id) ? " sel" : "") + (short < MM_TINY ? " tiny" : "")
          }
          style={{ left, top, width, height }}
        >
          {short >= MM_ICON_MIN && <SceneNodeIcon kind={b.kind} size={iconSize} stroke={iconSize <= 10 ? 3 : 2.6} />}
        </div>
      );
    };
    const renderCard = moveNodes ? (b: MinimapBox) => {
      const cached = moveNodes.get(b);
      if (cached) return cached;
      const node = cardNode(b);
      moveNodes.set(b, node);
      return node;
    } : cardNode;
    return <>
      {groups.map((g) => (
        <div key={"g" + g.id} className={"scene-minimap-group" + (g.collapsed ? " bar" : "")}
          style={{ ...place(g), ...(g.color ? { "--gc": g.color } : null) } as CSSProperties} />
      ))}
      {lines}
      {boxes.map(renderCard)}
    </>;
  }, [boxes, edges, groups, selected, wMinX, wMinY, scale, offX, offY, clipW, clipH, movePreview, movePlacements, moveNodes]);

  return (
    <>
      {zoom && (
        // 누름은 보드(범위 선택·팬)와 미니맵 이동으로 보내지 않고, 초점도 옮기지 않는다(보드 단축키가 그대로 듣게)
        // 미니맵이 열려 있으면(.open) 막대는 늘 원래 크기·또렷, 닫혀 있으면 평소 작게·흐리게(scene.css, Jay 12-02)
        <div className={"scene-minimap-zoom" + (open ? " open" : "")} style={{ width: MM_BAR_W }} onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}>
          {prepSlot}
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
        style={{ width: boxW, height: boxH, display: "none" }}
        onMouseDown={onDown}
        title="네비게이터 — 클릭·드래그로 이동"
      >
        {content}
        <div className="scene-minimap-view" ref={viewRef} />
      </div>
    </>
  );
}
