// 어셋 [그래프] 보기 — 지금 보이는 카드를 키워드(파일 이름 조각)·태그로 잇는 그래프(설계 docs/status/에셋그래프_2026-11-25.md, Jay 시안 v1~v11).
//  자료 = assetGraphModel, 배치 = assetGraphLayout(결정적), 기억 = assetGraphStore. 이 파일은 그리기와 조작만 맡는다.
//  조작: 휠 = 확대(커서 기준) · 가운데 버튼 끌기 = 화면 이동 · 빈 곳 왼쪽 끌기 = 사각 선택 · 카드 클릭(Ctrl/Shift = 더하기) · 카드 끌기 = 옮기기(그 자리 기억, 고른 카드 여럿이면 같이) ·
//   카드 두 번 클릭 = 폴더 들어가기/파일 크게 보기 · 키워드·태그 클릭 = 이어진 카드만 남기고 흐리게(Ctrl/Shift = 여럿, 다시 누르기·빈 곳·Esc = 풀기) · # = 고른 카드에 태그 ·
//   키워드·태그 끌기 = 그 점에 속한(주 이음) 카드와 같이 옮기기 · Ctrl+Z / Ctrl+Shift+Z·Ctrl+Y = 조절판 값·옮긴 자리 되돌리기/다시 하기 ·
//   A 누른 채 왼쪽 끌기 = 고른 카드(없으면 누른 키워드·태그의 카드)를 끄는 방향으로 한 줄 정리(후디니식) ·
//   H(자동 정렬, 캔버스와 같은 지정) = 고른 것 둘레로 정렬 · I = 고른 카드 안으로 · U = 한 단계 밖으로 · 가운데 누르기 = 키워드·태그만 또렷하게(Jay 11-26) ·
//   카드를 판 밖으로 끌기 = 원본 끌어내기(캔버스·프롬프트·바탕화면) · 카드 우클릭 = 크게 보기·정보·원본 복사·원본 위치·다운로드 · Ctrl+A = 전부 고르기(Jay 11-27).
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { DragEvent } from "react";
import { useGpuMode } from "../../../lib/theme";
import type { AssetGraphGpuHandle, AssetGraphGpuProps } from "./AssetGraphGpu";
import type { GraphGpuInput } from "./assetGraphGpuScene";
import { filesFromDataTransfer } from "../../../lib/media";
import { useDragEndReset } from "../../../lib/useDragEndReset";
import { acceptsAssetFiles, acceptsAssetGenerations, assetDroppedGenerationIds, type AssetImportPlaced } from "../useAssetDropImport";
import { createPortal } from "react-dom";
import { api, type GraphNoteGroup, type GraphNotesData, type GraphNotesPlace } from "../../../api";
import { getAccountNamespace } from "../../../lib/accountScope";
import { hubHasFeature, subscribeHubFeatures } from "../../../lib/hubFeatures";
import { memoBackground } from "../../../lib/sceneMemo";
import { strokeGeometry } from "../../../lib/sceneStroke";
import { STORAGE_KEYS } from "../../../lib/storageKeys";
import { EMPTY_NOTES, openGraphNotes } from "./assetGraphNotes";
import { GROUP_MAX, GROUP_PATH_MAX, GraphGroupBar, GraphGroupPanel, GroupNameInput, assignCards, createGroup, deleteGroup, sameMembership, updateGroup, type GroupOps } from "./GraphGroupControls";
import { GraphNotesLayer, type GraphNotesHandle } from "./GraphNotesLayer";
import { downloadOne } from "../../../lib/download";
import { clampMenuPosition } from "../../../lib/folderContextMenu";
import type { SpotlightAssetDragItem } from "../../../lib/spotlightAssetRefs";
import { useT } from "../../../lib/i18n";
import { reportSourceLocationError } from "../../../lib/sourceLocationFeedback";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../../lib/useOutsideMouseDown";
import { backgroundKeysBlocked, dropFocusAfterPress, isTypingTarget, useLooseKeys } from "../../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../../lib/keyHandled";
import { boardShown, cameraAt, centerOf, readQuickmark, sameCamera, useQuickmarkKeys, writeQuickmark, type Quickmark, type QuickmarkArea, type QuickmarkCenter, type QuickmarkNotice } from "../../../lib/quickmarks";
import { QuickmarkToast } from "../../common/QuickmarkToast";
import { CARD_MENU_ICON } from "../../common/CardMenu";
import { SceneToolRail, type DrawSettings, type SceneRailTool } from "../../scene/SceneToolRail";
import { alignNodes, alignWayOf, type AlignWay } from "../../../lib/sceneLayout";
import { minimapViewBox } from "../../../lib/sceneViewport";
import { FrameCornersIcon, MapIcon, StepIcon } from "../../common/ViewIcons";
import type { GraphCardShape } from "../../common/ViewControls";
import { matchShortcut } from "../../../lib/shortcuts";
import type { Store } from "../../../lib/storage";
import type { AssetMeta, AssetNode } from "../../../types";
import { ASSET_COLOR_BY_KEY } from "../../common/ColorFilterDots";
import { EMPTY_ASSET_META } from "../assetsViewModel";
import { FolderCardCoverContent } from "../../FolderCardVisuals";
import { FolderIcon } from "../../FolderIcon";
import { MediaThumbnail } from "../../MediaThumbnail";
import { TagEditor } from "../../TagEditor";
import { GRAPH_DOM_MAX_CARDS, NONE_ANCHOR_ID, keywordModel, litFrom, tagModel, groupModel, type GraphAnchor, type GraphCard, type GraphLink } from "./assetGraphModel";
import { homeAnchors, layoutGraph, type GraphLayout, type Point } from "./assetGraphLayout";
import {
  DEFAULT_GRAPH_SETTINGS, EMPTY_GRAPH_PLACE, KEYWORD_COUNT_MAX, readGraphPlace, readGraphSettings, writeGraphPlace, writeGraphSettings,
  type GraphPlaceState, type GraphSettings, type GraphView,
} from "./assetGraphStore";

export interface AssetGraphViewProps {
  importDir?: string;
  onImportFiles?: (files: File[], dir: string, onPlaced?: AssetImportPlaced) => Promise<void>;
  onImportGenerations?: (ids: string[], dir: string, onPlaced?: AssetImportPlaced) => Promise<void>;
  notesPlace?: GraphNotesPlace;
  project: string;
  place: string; // 기억의 열쇠 — 바뀌면 부모가 key 로 새로 그린다
  store: Store;
  centerLabel: string;
  dirSegments: string[];
  cards: GraphCard[];
  meta: Record<string, AssetMeta>;
  scale: number;
  fit: "cover" | "contain";
  /** 카드 모양(Jay 12-09 — 보기 창 Layout). 없으면 wide(16:9). 폴더 카드는 늘 16:9 */
  cardShape?: GraphCardShape;
  tagResetSignal: number;
  onEnter: (path: string) => void;
  onPreview: (file: AssetNode) => void;
  onSetTags: (path: string, next: string[], previous: string[]) => void;
  onAddTags: (paths: string[], names: string[]) => void;
  onRemoveTags: (paths: string[], names: string[]) => void;
  // 격자와 같은 파일 표시·단축키(Jay 11-26 시안) — R·G·B 컬러 띠 · D 비활성 · S 소스 · C 코멘트. 폴더 카드는 격자처럼 없다.
  disabled?: ReadonlySet<string>;
  onColor?: (paths: string[], color: string) => void;
  onToggleDisabled?: (paths: string[]) => void;
  onSource?: (paths: string[]) => void; // S 키 = 고른 파일 소스 등록(격자 sourceAssets)
  onToggleSource?: (path: string) => void; // S 단추 = 그 파일 소스 켜기/끄기(격자 카드 S 단추)
  onComment?: (path: string) => void;
  /** 폴더 내용(어셋 창이 읽은 트리) — 이것이 바뀌며 처음 보는 카드가 생기면 새 레퍼런스(필터로 다시 보이는 카드는 아니다). Jay 11-26 */
  treeKey?: unknown;
  // 격자 카드에서 되던 것(Jay 11-27 J1~J5)
  /** 카드를 판 밖으로 끌면 원본 끌기(허브 Windows 끌기) — 허브가 열 수 있을 때만 준다. 없으면 끌어내기 대신 '격자에서' 안내(J3) */
  onExportDrag?: (items: SpotlightAssetDragItem[]) => void;
  onInfo?: (file: AssetNode, x: number, y: number) => void;
  onCopyFiles?: (paths: string[]) => void; // 원본 복사(허브 파일 클립보드) — 붙일 곳에서 Ctrl+V
  onResolveFiles?: (paths: string[]) => void; // 파일 카드 메뉴의 ◆ 다빈치로 보내기(Jay 12-14) — 원본 복사와 같은 묶음
  /** 카드 썸네일 폭 = 그 자리 격자가 같은 파일에 쓰는 폭(Jay 11-27 A안) — 전엔 320 고정이라 격자(256/512)와 주소가 달라 서버가 새로 줄이고 캐시도 따로였다.
   *  없으면 256(서버가 미리 굽는 폭 — backend thumbs.THUMB_WIDTHS) */
  thumbPx?: number;
  /** 퀵마크(lib/quickmarks, Jay 12-02) — 프로젝트마다 번호 5개. scope = 저장 범위(계정 안에서 프로젝트), at = 지금 폴더(정규화). 없으면 끈다. */
  quickmark?: { scope: string; at: string };
  /** 다른 폴더의 퀵마크 — 부모가 그 폴더로 들어가며 새 그래프에 시작 화면을 준다. missing = 폴더 없음, refused = 못 떠남(까닭은 부모 쪽 알림) */
  onQuickmarkFolder?: (n: number, mark: Quickmark) => "moved" | "missing" | "refused";
  /** 다른 폴더 퀵마크로 들어왔을 때의 시작 화면 — 판 크기를 잰 뒤 쓰고 onQuickmarkStarted 로 알린다(부모가 그때 지운다 — 미리 영구로 적지 않는다) */
  quickmarkStart?: { seq: number; n: number; center: QuickmarkCenter; sub?: string } | null;
  onQuickmarkStarted?: (seq: number) => void;
}

const CARD_BASE_W = 170;
const PANEL_W = 258;
const RAIL_W = 54; // 왼쪽 도구 막대 자리(scene.css .scene-tool-rail left 12 + 폭 42) — 판 가운데 기준 넷(맞추기·줌·지도·퀵마크)에서 뺀다
const LAYOUT_ASPECT = 1.45; // 창 크기와 상관없이 같은 모양 — 다시 열 때 그대로여야 한다
const DRAG_PX = 4;
const ZOOM_MAX = 2.6;
export const graphZoomMin = (gpu: boolean) => gpu ? 0.02 : 0.12;
const QUICKMARK_GLIDE_MS = 260; // 같은 폴더 퀵마크 이동 — 캔버스 맞춤(250ms)과 같은 느낌
// 줌 막대·지도·점 격자(Jay 12-02 — 캔버스와 같은 모양·규칙). 지도 = 막대 폭 × 130 고정, 내용은 안쪽 여백 안 가로·세로 가운데
//  (캔버스 SceneMinimap 의 MM_BAR_W·MM_BOX_H·MM_INSET·MM_TINY 와 같은 값 — 캔버스 12-03 ⑫ C, 어셋 지도는 Jay 12-04 맞춤)
const ZOOM_STEP = 1.2;
const MAP_W = 205, MAP_H = 130, MAP_INSET = 4, MAP_PAD = 60, MAP_TINY = 5;
const GRID_PX = 22;
// 점 격자 층은 한 칸 안에서만 민다 — 바탕 위치를 화면 이동마다 바꾸면 판 전체를 다시 칠한다(캔버스 useSceneViewport 와 같은 방식)
const gridShift = (v: number, cell: number) => {
  const dpr = window.devicePixelRatio || 1;
  return Math.round((((v % cell) + cell) % cell) * dpr) / dpr;
};
const paintGrid = (el: HTMLElement | null, v: GraphView) => {
  if (!el) return;
  const cell = GRID_PX * v.z;
  el.style.backgroundSize = `${cell}px ${cell}px`;
  el.style.transform = `translate(${gridShift(v.x, cell)}px, ${gridShift(v.y, cell)}px)`;
};
const HISTORY_MAX = 100;
const CHAIN_MS = 1000; // 같은 막대를 이어 움직인 것은 되돌리기 한 번
const ALIGN_PX = 12; // A 끌기 — 이만큼 움직여야 방향을 정한다
const CENTER_ID = "@center"; // 고른 목록(selected)에서 '가운데(폴더 이름)를 눌렀다'는 표 — 점 id 와 겹치지 않는다(kw:·tag:·@none)
const ALIGN_GAP = 16;
const NO_GROUPS: GraphNoteGroup[] = [];

type Press =
  | { kind: "pan"; id: number; sx: number; sy: number; vx: number; vy: number }
  // box = 누를 때 잰 판의 화면 사각형 — 끄는 커서가 그 밖으로 나가면 끌어내기(이동마다 재지 않는다)
  // notes = 고른 노트도 같이 끈다(Jay 12-04 '같이 옮기기')
  // dropOn = 끄는 동안 올라선 그룹 알약(묶기 = 그룹일 때만, 놓으면 넣기·빼기)
  | { kind: "card"; id: number; cardId: string; sx: number; sy: number; ox: number; oy: number; bx: number; by: number; moved: boolean; additive: boolean; group: string[] | null; notes: boolean; box: Box; paint?: DragPaint; dropOn?: string }
  // 고른 노트(여럿이거나 카드와 함께)를 잡은 끌기 — 고른 카드(cards)와 노트를 같이 민다. 누르기만 하면 그 노트 하나만
  | { kind: "notes"; id: number; noteId: string; sx: number; sy: number; wx: number; wy: number; cards: string[]; moved: boolean; paint?: DragPaint }
  | { kind: "anchor"; id: number; anchorId: string; sx: number; sy: number; wx: number; wy: number; moved: boolean; additive: boolean; paint?: DragPaint }
  | { kind: "marquee"; id: number; sx: number; sy: number; x: number; y: number; additive: boolean; moved: boolean }
  | { kind: "align"; id: number; sx: number; sy: number; ref: string; targets: string[]; way: string; dots: boolean } // dots = 점(키워드·태그)을 줄 세운다
  | { kind: "center"; id: number; sx: number; sy: number; additive: boolean };
/** 되돌리기 한 칸 — 조절판 값(열림·접힘은 빼고 되살린다)과 옮긴 카드·점 자리. 확대·화면 이동·고른 점은 넣지 않는다(보는 것이지 바꾼 것이 아니다). */
interface GraphSnap { settings: GraphSettings; pins: Record<string, Point>; anchors: Record<string, Point>; notes: GraphNotesData }

/** 점이 차지하는 자리 — 글자 크기(text, 조절판 '텍스트 크기')만큼 이름 부분을 키운다(배치·맞추기가 커진 글자를 피하게). */
const anchorSize = (label: string, kind: string, count: number, text = 1) =>
  kind === "keyword"
    ? { w: Math.max(dotR(count) * 2, ((label.length + 3) * 13 + 6) * text), h: dotR(count) * 2 + 22 * text }
    : { w: ((label.length + 3) * 14 + 30) * text, h: 36 * text };
const centerSizeOf = (label: string, text: number) => ({ w: Math.max(70, label.length * 15 * text + 60), h: 34 * text });
/** 점 크기 = 그 키워드를 함께 쓰는 카드 수(많을수록 크게, Jay 11-25). */
const dotR = (count: number) => Math.min(24, 3 + (Math.max(1, count) - 1) * 2);
const isUndoKey = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && !e.altKey && /^[zy]$/i.test(e.key);
// 물리 키도 본다 — 한글 입력 상태의 keyup 은 글자로 오지 않는다(keydown 만 lib/keyGate 가 글자로 읽어 준다, 캔버스 가위 Y 와 같다)
const isAlignKey = (e: KeyboardEvent) => !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "a" || e.key === "A" || e.code === "KeyA");
/** I = 고른 카드 안으로(폴더 들어가기·파일 크게 보기 — 두 번 클릭과 같다) · U = 한 단계 밖으로(어셋 창의 Backspace 와 같다) — Jay 11-26 */
const isDiveKey = (e: KeyboardEvent, letter: "i" | "u") => !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === letter;
/** 고른 파일 카드에 격자와 같은 표시 — R·G·B 컬러 · D 비활성 · S 소스 · C 코멘트(Jay 11-26) */
/** 원본 위치 열기는 이 PC 에서 띄운 앱에서만 — 원격 접속이면 서버 PC 의 탐색기가 열린다(어셋 폴더 트리 메뉴와 같은 기준, 최종 판정은 백엔드 로컬 가드) */
const canOpenFolder = () => ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
const isMarkKey = (e: KeyboardEvent) => !e.ctrlKey && !e.metaKey && !e.altKey && (e.key.toLowerCase() in ASSET_COLOR_BY_KEY || /^[dsc]$/i.test(e.key));
/** Ctrl+A = 보이는 카드 전부 고르기(격자와 같다, Jay 11-27) — 한글 입력 상태도 물리 키로 */
const isSelectAllKey = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === "a" || e.code === "KeyA");
const isGraphActionKey = (e: KeyboardEvent) => e.key === "#" || isAlignKey(e) || isDiveKey(e, "i") || isDiveKey(e, "u")
  || matchShortcut(e, "boardArrange") || isMarkKey(e) || isSelectAllKey(e);
type Box = { left: number; top: number; right: number; bottom: number };
const outsideBox = (box: Box, x: number, y: number) => x < box.left || x > box.right || y < box.top || y > box.bottom;
const CARD_MENU_W = 240;
const CARD_MENU_ROW_H = 32;
const menuIcon = (d: string) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
const MENU_ICON = {
  open: menuIcon("M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"),
  info: menuIcon("M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 11v6M12 7.5v.5"),
  copy: menuIcon("M10 8h10v12H10zM16 8V4H4v12h4"),
  folder: menuIcon("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"),
  download: menuIcon("M12 4v11M7 10l5 5 5-5M5 20h14"),
};

/** H(자동 정렬) — center 를 가운데 칸으로 두고 카드 칸(cellW×cellH) 격자의 고리마다(안쪽부터 8·16·24…칸) 둘러 놓는다(Jay 11-26
 *  "선택한 것을 기준으로 주변으로"). 가까이 있던 카드가 안쪽 고리, 고리 안에서는 지금 방향 순서(12시부터 시계 방향) — 선이 덜 엇갈린다.
 *  마지막 고리는 칸을 고르게 건너뛰어 한쪽에 몰리지 않게. 자리 = 카드 가운데. */
function ringAround(center: Point, ids: string[], at: Map<string, Point>, cellW: number, cellH: number): Record<string, Point> {
  const turn = (p: Point) => (Math.atan2(p.y - center.y, p.x - center.x) + Math.PI * 2.5) % (Math.PI * 2); // 12시 = 0, 화면에서 시계 방향
  const far = (id: string) => Math.hypot(at.get(id)!.x - center.x, at.get(id)!.y - center.y);
  const order = ids.filter((id) => at.has(id)).sort((a, b) => far(a) - far(b) || (a < b ? -1 : 1));
  const out: Record<string, Point> = {};
  for (let ring = 1, index = 0; index < order.length; ring++) {
    const cells: Point[] = [];
    for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) === ring) cells.push({ x: center.x + i * cellW, y: center.y + j * cellH });
    }
    cells.sort((a, b) => turn(a) - turn(b));
    const take = order.slice(index, index + cells.length).sort((a, b) => turn(at.get(a)!) - turn(at.get(b)!));
    take.forEach((id, n) => { out[id] = cells[take.length === cells.length ? n : Math.floor((n * cells.length) / take.length)]; });
    index += take.length;
  }
  return out;
}

/** A 를 누른 채 끈 방향으로 한 줄 — 캔버스와 같은 계산(lib/sceneLayout alignNodes). 그래프 자리는 가운데라 좌상단으로 바꿔 넘긴다(크기 = 카드 또는 점). */
function alignLine(ref: string, targets: string[], at: Map<string, Point>, way: AlignWay, size: (id: string) => { w: number; h: number }): Record<string, Point> {
  const nodes = targets.filter((id) => at.has(id)).map((id) => { const s = size(id); return { id, x: at.get(id)!.x - s.w / 2, y: at.get(id)!.y - s.h / 2, ...s }; });
  return Object.fromEntries(Object.entries(alignNodes(nodes, ref, way, ALIGN_GAP)).map(([id, p]) => { const s = size(id); return [id, { x: p.x + s.w / 2, y: p.y + s.h / 2 }]; }));
}

function linkLine(link: GraphLink, from: Point, to: Point, a: GraphAnchor, lit: Set<string> | null, isTag: boolean, linkWidth: number) {
  const on = !lit || (lit.has(link.card) && lit.has(link.anchor));
  const second = isTag && !link.primary;
  const color = lit ? (on ? (isTag ? a.color : "#c8f04a") : "#ffffff") : isTag || a.id === NONE_ANCHOR_ID ? a.color : "#ffffff";
  return <line key={`${link.card}|${link.anchor}`} data-c={link.card} data-a={link.anchor} x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke={color}
    strokeOpacity={lit ? (on ? 0.85 : 0.03) : isTag ? (second ? 0.7 : 0.55) : a.id === NONE_ANCHOR_ID ? 0.18 : 0.2}
    strokeWidth={(lit && on ? 1.8 : 1.1) * linkWidth}
    strokeDasharray={second || a.id === NONE_ANCHOR_ID ? "5 5" : undefined} />;
}

// 배치가 바뀌면 새 자리로 미끄러진다(Jay 11-26 A안) — 끝 자리는 배치 그대로라 다시 열어도 같은 모양이다.
const GLIDE_MS = 400;
const GLIDE_EASE = "cubic-bezier(0.33, 1, 0.68, 1)"; // ≈ 1-(1-k)³ 끝에서 느려짐(자리 잡는 느낌)
/** '움직임 줄이기'가 꺼진 것이 확인될 때만 — matchMedia·Element.animate 가 없는 곳(jsdom 시험)은 곧장 끝 자리 */
const canGlide = () => typeof window.matchMedia === "function" && typeof Element.prototype.animate === "function"
  && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 배치 a → b 의 e(0~1) 자리. a 에 없던 카드·점·상자는 b 자리 그대로(새로 생긴 것은 미끄러지지 않는다). */
function mixLayout(a: GraphLayout, b: GraphLayout, e: number): GraphLayout {
  const mix = (q: number, p: number) => q + (p - q) * e;
  const points = (from: Map<string, Point>, to: Map<string, Point>) => new Map([...to].map(([id, p]) => {
    const q = from.get(id);
    return [id, q ? { x: mix(q.x, p.x), y: mix(q.y, p.y) } : p];
  }));
  const was = new Map(a.boxes.map((box) => [box.anchor, box]));
  return { cards: points(a.cards, b.cards), anchors: points(a.anchors, b.anchors), boxes: b.boxes.map((box) => {
    const q = was.get(box.anchor);
    return q ? { anchor: box.anchor, x0: mix(q.x0, box.x0), y0: mix(q.y0, box.y0), x1: mix(q.x1, box.x1), y1: mix(q.y1, box.y1) } : box;
  }) };
}

const viewTransform = (v: GraphView) => `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
// translate·scale 를 따로 섞는다 — 브라우저가 같은 모양의 transform 두 개 사이를 섞는 방식과 같다
const mixView = (a: GraphView, b: GraphView, e: number): GraphView => ({ x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e, z: a.z + (b.z - a.z) * e });

function layoutMoved(a: GraphLayout, b: GraphLayout) {
  const far = (from: Map<string, Point>, to: Map<string, Point>) => [...to].some(([id, p]) => {
    const q = from.get(id);
    return !!q && Math.abs(q.x - p.x) + Math.abs(q.y - p.y) > 0.5;
  });
  return far(a.cards, b.cards) || far(a.anchors, b.anchors);
}

/** 카드·점은 브라우저 애니메이션(transform)으로 옛 자리 → 끝 자리(React 가 이미 그린 left/top). 합성기가 옮겨서 판을 다시 칠하지 않는다 —
 *  left/top 을 프레임마다 바꾸면 400장 판 전체를 다시 칠해 프레임마다 50~80ms 였다(실측 11-26, 합성기 쪽은 17ms). */
function slideTo(root: HTMLElement, before: GraphLayout, now: GraphLayout, skipCards = false): Animation[] {
  const out: Animation[] = [];
  const slide = (el: HTMLElement, from: Point | undefined, to: Point | undefined, tail: string) => {
    if (!from || !to || Math.abs(from.x - to.x) + Math.abs(from.y - to.y) < 0.5) return;
    out.push(el.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)${tail}` }, { transform: tail.trim() || "none" }],
      { duration: GLIDE_MS, easing: GLIDE_EASE, ...(skipCards ? { fill: "both" as const } : {}) }));
  };
  if (!skipCards) for (const el of root.querySelectorAll<HTMLElement>("[data-graph-card]")) slide(el, before.cards.get(el.dataset.graphCard!), now.cards.get(el.dataset.graphCard!), "");
  // 점은 CSS 가 가운데 맞춤(translate -50%)을 쓴다 — 덮지 않게 뒤에 붙인다
  for (const el of root.querySelectorAll<HTMLElement>("[data-graph-anchor]")) slide(el, before.anchors.get(el.dataset.graphAnchor!), now.anchors.get(el.dataset.graphAnchor!), " translate(-50%, -50%)");
  return out;
}

/** 카드 애니메이션의 진행(곡선 포함 0~1) — 브라우저가 아직 시작 안 했으면 0(400장은 첫 프레임이 길다), 끝났거나 없으면 null.
 *  선이 이것을 따른다: 첫 프레임부터 시간을 따로 세면 선이 카드보다 앞서거나 늦어 40~136px 벌어졌다(실측 11-26). */
const glideProgress = (anims: Animation[]) => anims[0]?.effect?.getComputedTiming().progress ?? null;

/** 선·묶음 상자는 SVG 좌표라 프레임마다 직접 고친다(카드가 제 층으로 떠 있는 동안이라 가볍다). 끝 프레임 = React 가 그린 값. */
function paintEdges(root: HTMLElement, at: GraphLayout) {
  for (const el of root.querySelectorAll<SVGLineElement>("line[data-a]")) {
    const to = at.anchors.get(el.dataset.a!), from = el.dataset.c === undefined ? undefined : at.cards.get(el.dataset.c);
    if (to) { el.setAttribute("x2", String(to.x)); el.setAttribute("y2", String(to.y)); }
    if (from) { el.setAttribute("x1", String(from.x)); el.setAttribute("y1", String(from.y)); }
  }
  const boxes = new Map(at.boxes.map((box) => [box.anchor, box]));
  for (const el of root.querySelectorAll<SVGRectElement>("rect[data-b]")) {
    const box = boxes.get(el.dataset.b!);
    if (!box) continue;
    el.setAttribute("x", String(box.x0)); el.setAttribute("y", String(box.y0));
    el.setAttribute("width", String(box.x1 - box.x0)); el.setAttribute("height", String(box.y1 - box.y0));
  }
}

/** 끄는 동안 직접 옮긴 DOM(Jay 11-27 — 이동마다 판 전체를 다시 그리지 않게). saved = 처음 옮기기 전 값(카드·점 left/top, 선·상자 속성) —
 *  놓기·끌어내기·취소 때 되돌린 뒤 상태를 바꾼다. React 는 바뀐 값만 다시 쓰므로 그대로인 값(제자리로 돌아가는 카드)은 우리가 되돌려야 한다. */
type DragDom = { cards: Map<string, HTMLElement>; anchors: Map<string, HTMLElement>; lines: SVGLineElement[]; rects: Map<string, SVGRectElement> };
type DragPaint = { saved: Map<Element, Record<string, string>>; dom: DragDom | null; at?: GraphLayout; restoreGpu?: () => void };
type Painted = Pick<GraphLayout, "cards" | "anchors" | "boxes">;

function dragDom(root: HTMLElement): DragDom {
  const cards = new Map<string, HTMLElement>(), anchors = new Map<string, HTMLElement>(), rects = new Map<string, SVGRectElement>();
  for (const el of root.querySelectorAll<HTMLElement>("[data-graph-card]")) cards.set(el.dataset.graphCard!, el);
  for (const el of root.querySelectorAll<HTMLElement>("[data-graph-anchor]")) anchors.set(el.dataset.graphAnchor!, el);
  for (const el of root.querySelectorAll<SVGRectElement>("rect[data-b]")) rects.set(el.dataset.b!, el);
  return { cards, anchors, lines: [...root.querySelectorAll<SVGLineElement>("line[data-a]")], rects };
}

function restorePaint(paint: DragPaint | undefined) {
  if (!paint) return;
  for (const [el, values] of paint.saved) {
    for (const [name, value] of Object.entries(values)) {
      if (name === "left" || name === "top") (el as HTMLElement).style.setProperty(name, value);
      else el.setAttribute(name, value);
    }
  }
  paint.saved.clear();
  paint.restoreGpu?.();
}

/** 카드 한 장 — 값이 같으면 다시 그리지 않는다(고르기·끌기·흐리게는 바뀐 카드만). */
type CardOp = (id: string) => void;
const stopPress = (e: { stopPropagation: () => void }) => e.stopPropagation(); // 단추 누르기가 카드 고르기·끌기로 가지 않게

// Masonry 카드의 그림 비율(`프로젝트|경로` → 가로 ÷ 세로) — 다시 열어도 정사각에서 줄어드는 모습을 또 보이지 않게 모듈에 둔다.
//  격자 쪽 기억(AssetsView)을 쓰면 그래프 → AssetsView import 순환이라 따로 둔다.
//  shortcut: 지우지 않고 쌓인다(경로 하나에 숫자 하나). 수십만 장을 다루게 되면 그때 덜어 낸다.
const graphCoverRatios = new Map<string, number>();
// Masonry 카드 틀의 가장 좁은 폭 = S·T·C 단추 셋이 들어가는 폭(7 + 26×3 + 6×2 + 7, generations.css .card-tl·.card-sf) — 더 좁은 그림은 틀 안에 전체로(contain, Codex 12-09 ③)
const FRAME_MIN_W = 104;
/** 칸(w × cellH) 가운데 놓일 카드 틀 — 그리기와 사각 선택이 같이 쓴다(Codex 12-09 ②). r = 표지 비율(null = CSS 기본 16:9) */
function cardFrame(kind: GraphCard["kind"], shape: GraphCardShape, w: number, cellH: number, ratio: number) {
  if (kind === "folder" || shape === "wide") return { w, h: Math.round(w * 9 / 16) + 2, r: null };
  if (shape === "square") return { w, h: cellH, r: 1 };
  const r = Math.min(4, Math.max(ratio, (Math.min(w, FRAME_MIN_W) - 2) / (w - 2)));
  return r >= 1 ? { w, h: Math.round((w - 2) / r + 2), r } : { w: Math.round((w - 2) * r + 2), h: w, r };
}
const coverRatioOf = (project: string, card: GraphCard) => card.kind === "file" ? graphCoverRatios.get(`${project}|${card.file.path}`) ?? 1 : 1;

const GraphCardItem = memo(function GraphCardItem({ card, project, x, y, w, cellH, shape, thumbPx, tone, sel, dim, dragging, title, unit, meta, off, onS, onT, onC, dots, fresh }: {
  card: GraphCard; project: string; x: number; y: number; w: number; tone?: string; sel: boolean; dim: boolean; dragging: boolean; title: string; unit: string;
  cellH: number; shape: GraphCardShape; // 칸 = w × cellH(배치가 쓰는 크기). 카드는 칸 가운데에 제 모양으로(Jay 12-09)
  thumbPx: number; // 썸네일 폭 = 그 자리 격자가 같은 파일에 쓰는 폭(AssetsView 가 넘김) — 같은 주소라 서버가 미리 구운 판·브라우저 캐시를 같이 쓴다
  meta?: AssetMeta; off?: boolean; onS?: CardOp; onT?: CardOp; onC?: CardOp; // 파일 카드만 — 격자 카드(AssetCell)의 S·T·C·컬러 띠·비활성과 같다
  dots?: boolean; // 조절판 'S·T·C 표시' 끔(Jay 11-27) — 단추 대신 S·T·C 자리 원, 켜진 것만 색
  fresh?: boolean; // 새로 들어온 레퍼런스 — NEW(누르거나 폴더를 다시 열 때까지)
}) {
  const cover = card.kind === "folder" ? card.group.files[0] : card.file;
  const tap = (op?: CardOp) => (e: React.MouseEvent) => { e.stopPropagation(); op?.(card.id); };
  // Masonry — 썸네일이 뜨면 그림 비율을 잰다(어셋 파일에는 비율 정보가 없다). 배치는 칸 그대로라 다시 돌지 않는다.
  const coverKey = cover ? `${project}|${cover.path}` : "";
  const masonry = shape === "masonry" && card.kind === "file";
  const [ratio, setRatio] = useState(() => graphCoverRatios.get(coverKey) ?? 1);
  const coverRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = coverRef.current;
    if (!masonry || !el) return;
    const take = (media: EventTarget | null) => {
      if (!(media instanceof HTMLImageElement) || !media.naturalWidth || !media.naturalHeight) return;
      const next = Math.max(0.25, Math.min(4, media.naturalWidth / media.naturalHeight)); // 격자 Masonry 와 같은 한도
      graphCoverRatios.set(coverKey, next);
      setRatio(next);
    };
    el.querySelectorAll("img").forEach((img) => { if (img.complete) take(img); }); // 이 효과보다 먼저 뜬 것(캐시)
    const onLoad = (e: Event) => take(e.target);
    el.addEventListener("load", onLoad, true); // load 는 올라오지 않는다 — 잡기 단계로
    return () => el.removeEventListener("load", onLoad, true);
  }, [masonry, coverKey]);
  // 칸 안 모양 — Wide·폴더 = 16:9(CSS 기본), Square = 정사각, Masonry = 그림 비율(늘 그림 전체 = agv-whole, Fill 잠김이라 cover 면 4:1 넘는 그림이 잘렸다 — Codex 12-09 ①)
  const { w: boxW, h: boxH, r } = cardFrame(card.kind, shape, w, cellH, graphCoverRatios.get(coverKey) ?? ratio);
  // 고른 카드는 태그 색 테두리를 쓰지 않는다 — 글자 위 style 이 .sel 의 라임 테두리를 덮어 태그 묶기에서 고른 표시가 안 보였다(Jay 11-26)
  return <article data-graph-card={card.id}
    className={"cut-card ep-card ep-grid assets-folder-card agv-card" + (masonry ? " agv-whole" : "") + (sel ? " sel" : "") + (dim ? " dim" : "") + (dragging ? " dragging" : "") + (off ? " deactivated" : "") + (fresh ? " fresh" : "")}
    style={{ left: x, top: y, width: boxW, ...(boxW !== w || boxH !== cellH ? { marginLeft: (w - boxW) / 2, marginTop: (cellH - boxH) / 2 } : {}),
      ...(tone && !sel ? { borderColor: tone, boxShadow: `0 0 0 1.5px ${tone}88, 0 6px 18px rgba(0,0,0,.45)` } : {}) }}
    title={title}>
    {meta && dots && <div className="agv-dots" aria-hidden="true">
      <i className={meta.is_source ? "on" : undefined} />
      <i className={meta.tags.length ? "on" : undefined} />
      <i className={meta.has_unread ? "alert" : meta.comment_count ? "read" : undefined} />
    </div>}
    {meta && !dots && <div className="card-tl" onPointerDown={stopPress} onDoubleClick={stopPress}>
      <button type="button" className={"card-sf" + (meta.is_source ? " on" : "")} onClick={tap(onS)}
        title={meta.is_source ? `소스: @${meta.source_name || ""} · 클릭=해제` : "소스로 등록 (s)"}>S</button>
      <button type="button" className={"card-cm" + (meta.tags.length ? " on" : "")} onClick={tap(onT)}
        title={meta.tags.length ? `태그: ${meta.tags.join(", ")} · 클릭=태그 편집 (#)` : "태그 입력 (#)"}>T</button>
      <button type="button" className={"card-cm" + (meta.has_unread ? " alert" : "")} onClick={tap(onC)}
        title={meta.comment_count ? `코멘트 ${meta.comment_count}개${meta.has_unread ? " · 미확인" : ""}` : "코멘트 (c)"}>C</button>
    </div>}
    <span className="ep-cover" ref={coverRef} style={r === null ? undefined : { aspectRatio: String(r) }}>
      {cover && cover.type !== "audio"
        ? <MediaThumbnail thumb={api.assetThumbUrl(project, cover.path, thumbPx, cover.version)} isVideo={false} alt={cover.name}
            fallback={<span className="assets-folder-placeholder"><FolderIcon /></span>} />
        : <span className="assets-folder-placeholder"><FolderIcon width={36} height={30} /></span>}
      {card.kind === "folder"
        ? <FolderCardCoverContent heading={card.group.category} name={card.group.category.toLowerCase() === card.name.toLowerCase() ? "" : card.name}
            summary={`${card.group.files.length}${unit}`}>{null}</FolderCardCoverContent>
        : <span className="ep-cap"><b title={card.name}>{card.name}</b></span>}
    </span>
    {meta?.color && <div className="card-colorbar" style={{ background: meta.color }} title="컬러 마커" />}
    {fresh && <span className="agv-new">NEW</span>}
  </article>;
});

export function AssetGraphView(props: AssetGraphViewProps) {
  const { project, place, store, centerLabel, dirSegments, cards, meta, scale, fit, cardShape = "wide", tagResetSignal, thumbPx = 256 } = props;
  const t = useT();
  const boxRef = useRef<HTMLDivElement>(null);
  const gpuMode = useGpuMode();
  const gpuWanted = gpuMode && cards.length > GRAPH_DOM_MAX_CARDS;
  const [gpuFailure, setGpuFailure] = useState<string | null>(null);
  const [Gpu, setGpu] = useState<React.ComponentType<AssetGraphGpuProps> | null>(null);
  const gpu = gpuWanted && !gpuFailure;
  const zoomMin = graphZoomMin(gpu);
  const clampGraphZoom = (z: number) => Math.max(zoomMin, Math.min(ZOOM_MAX, z));
  const gpuRef = useRef<AssetGraphGpuHandle | null>(null);
  const gestureBase = useRef<GraphLayout | null>(null);
  const [overlay, setOverlay] = useState<string | null>(null);
  const [undrawable, setUndrawable] = useState<ReadonlySet<string>>(() => new Set());
  const [ratioVersion, setRatioVersion] = useState(0);
  const overlayHeld = useRef(false), overlayBlocked = useRef(false), hoverFrame = useRef(0);
  useEffect(() => {
    if (!gpuWanted) { setGpuFailure(null); return; }
    let alive = true;
    void import("./AssetGraphGpu").then(module => { if (alive) setGpu(() => module.AssetGraphGpu); })
      .catch(() => { if (alive) setGpuFailure("import"); });
    return () => { alive = false; };
  }, [gpuWanted]);
  useEffect(() => {
    const end = () => { overlayHeld.current = false; };
    window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end); window.addEventListener("dragend", end);
    return () => { cancelAnimationFrame(hoverFrame.current); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); window.removeEventListener("dragend", end); };
  }, []);
  const onGpuUndrawable = useCallback((id: string) => setUndrawable(previous => new Set([...previous, id])), []);
  const [savedSettings, setSettingsState] = useState<GraphSettings>(() => readGraphSettings(store));
  const restored = useRef<GraphPlaceState>(readGraphPlace(store, place));
  const [selected, setSelected] = useState<string[]>(restored.current.selected); // 고른 키워드·태그 점(Ctrl/Shift 로 여럿)
  const [pins, setPins] = useState<Record<string, Point>>(restored.current.pins);
  const [anchorPins, setAnchorPins] = useState<Record<string, Point>>(restored.current.anchors);
  const [view, setView] = useState<GraphView | null>(restored.current.view);
  // 고른 카드도 자리마다 기억 — I 로 들어갔다 U 로 나오면 그래프를 새로 그리는데(자리 = key), 전에는 고른 것이 풀려 I 를 다시 못 눌렀다(Jay 11-26)
  const [picked, setPicked] = useState<Set<string>>(() => new Set(restored.current.picked));
  const [focusCard, setFocusCard] = useState<string | null>(() => { const list = restored.current.picked ?? []; return list.length ? list[list.length - 1] : null; });
  const [tagging, setTagging] = useState<{ focus: string; others: string[] } | null>(null);
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const [groupDrag, setGroupDrag] = useState<{ ids: string[]; dx: number; dy: number } | null>(null); // 고른 카드 여러 장을 같이 끄는 중
  const [anchorDrag, setAnchorDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [alignHeld, setAlignHeld] = useState(false); // A 를 누르고 있나
  const [railTool, setRailTool] = useState<SceneRailTool>("select");
  const notesEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature("asset_graph_notes_v1"));
  const groupsEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature("asset_graph_groups_v1"));
  const settings = savedSettings.groupBy === "group" && !groupsEnabled ? { ...savedSettings, groupBy: "keyword" as const } : savedSettings;
  const [renaming, setRenaming] = useState<string | null>(null); // 이름을 고치는 그룹 알약(점 id `grp:…`)
  // 카드를 끄는 동안 올라선 그룹 알약(놓으면 넣기·빼기) — 들어가고 나올 때만 바꾼다(안내 자리는 tipRef 로 직접 옮긴다)
  const [dropOn, setDropOn] = useState<{ id: string; text: string; x: number; y: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [groupNotice, setGroupNotice] = useState<{ text: string; seq: number } | null>(null);
  const saveFailure = useRef<Set<string>>(new Set());
  const savePlace = useCallback((state: GraphPlaceState) => {
    const result = writeGraphPlace(store, place, state);
    if (result === "ok") { saveFailure.current.clear(); return; }
    if (saveFailure.current.has(result)) return;
    saveFailure.current.add(result);
    setGroupNotice({ seq: Date.now(), text: t(result === "budget"
      ? "자리를 저장하지 못했습니다 — 옮기거나 고른 카드가 너무 많습니다"
      : "자리를 저장하지 못했습니다 — 브라우저 저장 공간이 부족합니다") });
  }, [store, place, t]);
  const account = getAccountNamespace();
  const notesKey = JSON.stringify(props.notesPlace ?? { workspace_id: "", project, dir: dirSegments.join("/"), view: "files" });
  const notesSession = useMemo(() => openGraphNotes(account, JSON.parse(notesKey) as GraphNotesPlace), [account, notesKey]);
  const notesState = useSyncExternalStore(notesSession.subscribe, notesSession.snapshot);
  const notes = notesEnabled ? notesState.data : EMPTY_NOTES;
  const notesDisabled = !notesEnabled || !notesState.ready || notesState.corrupt;
  const notesRef = useRef<GraphNotesHandle>(null);
  // 판에 고른 카드가 있나(노트층이 물음 — 고른 노트를 잡으면 판이 카드와 같이 끈다). 값은 아래 배치 뒤에 매번 적는다.
  const pickedLive = useRef(0);
  const notesGrouped = useCallback(() => pickedLive.current > 0, []);
  const [noteSizes, setNoteSizes] = useState<{ id: string; w: number; h: number }[]>([]);
  const onNoteBounds = useCallback((bounds: { id: string; w: number; h: number }[]) => {
    setNoteSizes(previous => JSON.stringify(previous) === JSON.stringify(bounds) ? previous : bounds);
  }, []);
  const [drawSettings, setDrawSettings] = useState<DrawSettings>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.sceneDrawSettings) || "null");
      return { tool: raw?.tool === "eraser" ? "eraser" : "pen", width: raw?.width === 6 ? 6 : 2, color: /^#[0-9a-f]{6}$/i.test(raw?.color) ? raw.color : "#ffffff" };
    } catch { return { tool: "pen", width: 2, color: "#ffffff" }; }
  });
  const [memoColor, setMemoColor] = useState(() => {
    try { return memoBackground(localStorage.getItem(STORAGE_KEYS.sceneMemoColor)); } catch { return memoBackground(null); }
  });
  const chooseTool = useCallback((tool: SceneRailTool) => { notesRef.current?.finish(); setRailTool(tool); }, []);
  const selectNote = useCallback(() => { setPicked(new Set()); setSelected([]); setTagging(null); }, []);
  useEffect(() => { if (notesEnabled) void notesSession.load(); }, [notesEnabled, notesSession]);
  useLayoutEffect(() => { if (notesDisabled) setRailTool(tool => tool === "hand" ? tool : "select"); }, [notesDisabled, notesSession]);
  useLayoutEffect(() => { setRailTool("select"); setNoteSizes([]); }, [notesSession]);
  const [alignDrag, setAlignDrag] = useState<Record<string, Point> | null>(null); // A 끌기 중 줄 세운 자리(미리 보기)
  const [alignDots, setAlignDots] = useState<Record<string, Point> | null>(null); // 가운데를 고른 A 끌기 — 줄 세운 점 자리(미리 보기)
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hint, setHint] = useState(() => !!(restored.current.view || restored.current.selected.length
    || Object.keys(restored.current.pins).length || Object.keys(restored.current.anchors).length));
  const press = useRef<Press | null>(null);

  // 되돌리기 — 이 폴더의 그래프를 여는 동안만(폴더를 옮기면 새로 시작). 바꾸기 직전의 상태를 쌓는다.
  const latest = useRef<GraphSnap>({ settings: savedSettings, pins, anchors: anchorPins, notes });
  latest.current = { settings: savedSettings, pins, anchors: anchorPins, notes };
  const history = useRef({ undo: [] as GraphSnap[], redo: [] as GraphSnap[], chain: null as string | null, at: 0 });
  const remember = useCallback((chain: string | null = null) => {
    const h = history.current, now = Date.now();
    // 글쓰기·사용자 색 고르기는 끝날 때(chainEnd)까지 한 칸 — 고르기 창을 연 채 1초 넘게 생각해도 갈라지지 않게
    if (chain && h.chain === chain && (/^(note-text|group-color|note-stroke):/.test(chain) || now - h.at < CHAIN_MS)) { h.at = now; return; }
    h.undo.push(latest.current);
    if (h.undo.length > HISTORY_MAX) h.undo.shift();
    h.redo = []; h.chain = chain; h.at = now;
  }, []);
  const breakChain = useCallback(() => { history.current.chain = null; }, []);
  useLayoutEffect(() => { history.current = { undo: [], redo: [], chain: null, at: 0 }; }, [notesSession, notesState.reset]);
  const changeNotes = useCallback((data: GraphNotesData, chain?: string) => {
    remember(chain); latest.current = { ...latest.current, notes: data }; notesSession.edit(data);
    setView(previous => previous ?? lastShownRef.current);
  }, [remember, notesSession]);
  // 미끄러지는 중(아래 '미끄러지기')에 조절판 값이 바뀌면 카드를 그 자리에 잠깐 세운다 — 400장은 다시 배치하는 동안(약 60ms) 화면 일이 멈추는데
  //  카드는 합성기에서 혼자 가고 선은 멈춰 110px 까지 벌어졌다(실측 11-26). 새 배치가 오면 선 자리에서 이어 가고, 배치가 안 바뀌었으면 다음 프레임에 다시 간다.
  const seenRef = useRef<GraphLayout | null>(null), lastShownRef = useRef<GraphView | null>(null);
  const noteZoom = useCallback(() => lastShownRef.current?.z ?? 1, []);
  const noteToWorld = useCallback((x: number, y: number) => {
    const box = boxRef.current?.getBoundingClientRect(), camera = lastShownRef.current;
    return { x: (x - (box?.left ?? 0) - (camera?.x ?? 0)) / (camera?.z ?? 1), y: (y - (box?.top ?? 0) - (camera?.y ?? 0)) / (camera?.z ?? 1) };
  }, []);
  const glideRef = useRef<{ raf: number; from: GraphLayout; to: GraphLayout; anims: Animation[]; fromView: GraphView | null; toView: GraphView | null; progress?: number } | null>(null);
  const applySettings = useCallback((make: (prev: GraphSettings) => GraphSettings) => {
    const glide = glideRef.current;
    if (glide && !gpu) {
      glide.anims.forEach((a) => a.pause());
      requestAnimationFrame(() => { if (glideRef.current === glide) glide.anims.forEach((a) => a.play()); });
    }
    setSettingsState((prev) => { const next = make(prev); writeGraphSettings(store, next); return next; });
  }, [store, gpu]);
  /** chain = 막대 이름 — 같은 막대를 이어 움직이면 되돌리기 한 칸. 조절판 열기·접기는 되돌리기에 넣지 않는다. */
  const setSettings = useCallback((patch: Partial<GraphSettings>, chain?: string) => {
    const now = latest.current.settings;
    if ((Object.keys(patch) as (keyof GraphSettings)[]).every((key) => now[key] === patch[key])) return;
    if (!("panelOpen" in patch) && !("panelMini" in patch) && !("sections" in patch) && !("mapOpen" in patch)) remember(chain ?? null); // 지도 켜고 끔도 열기·접기처럼 되돌리기 밖
    applySettings((prev) => ({ ...prev, ...patch }));
  }, [remember, applySettings]);
  /** from 의 마지막 칸을 되살리고 지금 상태를 to 에 쌓는다 — 되돌리기·다시 하기가 같은 길. 되살릴 것이 없으면 false. */
  const travel = (redo = false) => {
    notesRef.current?.finish();
    breakChain();
    // Finishing an IME draft can replace redo; read the stacks only afterwards.
    const h = history.current, from = redo ? h.redo : h.undo, to = redo ? h.undo : h.redo;
    const snap = from.pop();
    if (!snap) return false;
    to.push(latest.current);
    applySettings((prev) => ({ ...snap.settings, panelOpen: prev.panelOpen, panelMini: prev.panelMini, sections: prev.sections, mapOpen: prev.mapOpen }));
    setPins(snap.pins);
    setAnchorPins(snap.anchors);
    if (!notesDisabled && snap.notes !== notesSession.snapshot().data) notesSession.edit(snap.notes);
    latest.current = snap;
    return true;
  };

  // 창 크기 — 맞추기와 화면 좌표에만 쓴다(배치 모양은 창과 무관)
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!hint) return;
    const timer = window.setTimeout(() => setHint(false), 2600);
    return () => window.clearTimeout(timer);
  }, [hint]);

  const tooMany = cards.length > GRAPH_DOM_MAX_CARDS && !gpu;
  const model = useMemo(() => {
    if (tooMany) return { cards: [], anchors: [], links: [] };
    return settings.groupBy === "group" ? groupModel(cards, notes.groups, notes.members)
      : settings.groupBy === "tag" ? tagModel(cards, meta)
      : keywordModel(cards, dirSegments, settings.keywordCount, settings.linkKeywords, settings.depth);
  }, [cards, meta, dirSegments, settings.groupBy, settings.keywordCount, settings.linkKeywords, settings.depth, tooMany, notes.groups, notes.members]);
  const hasFolders = cards.some((card) => card.kind === "folder");
  // 칸 크기 = 배치·겹침·정렬·지도가 쓰는 크기. Square·Masonry = 정사각 칸(Masonry 카드는 그 안에서 그림 비율대로 줄어든다, Jay 12-09)
  const cardW = Math.round(CARD_BASE_W * scale), cardH = cardShape === "wide" ? Math.round(cardW * 9 / 16) + 2 : cardW;
  const textSize = settings.textSize;
  const centerSize = centerSizeOf(centerLabel, textSize);
  const anchorById = useMemo(() => new Map(model.anchors.map((anchor) => [anchor.id, anchor])), [model]);
  const forces = { center: settings.center, repel: settings.repel, linkStrength: settings.linkStrength, linkDistance: settings.linkDistance };
  const forcesKey = JSON.stringify(forces);
  // 배치는 카드·점·이음의 모양이 같으면 다시 계산하지 않는다 — 태그·색을 저장하면 목록이 새로 만들어져(meta → files) 키워드 묶기에서도
  //  400장 배치를 한 번 더 돌렸다(실측 11-25, 저장마다 메인 스레드 약 50ms). 크기를 정하는 값(이름·종류·수)은 열쇠에 넣는다.
  const layoutKey = useMemo(() => [
    model.cards.map((c) => c.id).join("\n"),
    model.anchors.map((a) => `${a.id}\t${a.kind}\t${a.label}\t${a.count}`).join("\n"),
    model.links.map((l) => `${l.card}\t${l.anchor}\t${l.primary ? 1 : 0}`).join("\n"),
  ].join("\f"), [model]);
  // 옮긴 점 자리는 묶기마다 따로 적는다(열쇠 `묶기|점 id`) — '키워드 없음'과 '태그 없음'이 같은 점 id 다.
  const pinPrefix = `${settings.groupBy}|`;
  const modeAnchorPins = useMemo(() => Object.fromEntries(Object.entries(anchorPins)
    .filter(([key]) => key.startsWith(pinPrefix)).map(([key, point]) => [key.slice(pinPrefix.length), point])), [anchorPins, pinPrefix]);
  // 새 레퍼런스(Jay 11-26) — 폴더 내용이 바뀌며(treeKey) 처음 보는 카드가 생기면, 원래 보이던 카드·점은 이번 계산에 그 자리로 붙잡고(hold)
  //  새 카드만 빈 곳에 놓는다. 붙잡은 자리는 아래 효과가 고정 자리로 적는다(다시 열어도 같은 모양). 새 카드는 NEW(누르거나 폴더를 다시 열 때까지).
  //  필터·검색으로 다시 보이는 카드는 폴더 내용이 그대로라 새것이 아니다. 렌더 중 상태 고치기 = React 의 '앞 값과 다르면 맞추기' 방식.
  const [seen, setSeen] = useState(() => ({ tree: props.treeKey, cards, ids: new Set(cards.map((c) => c.id)) }));
  const [hold, setHold] = useState<{ cards: Record<string, Point>; anchors: Record<string, Point> } | null>(null);
  const [importPlaces, setImportPlaces] = useState<Record<string, Point>>({});
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const lastLayoutRef = useRef<GraphLayout | null>(null);
  if (seen.tree !== props.treeKey || seen.cards !== cards) {
    const ids = new Set(cards.map((c) => c.id)), last = lastLayoutRef.current;
    const arrived = seen.tree !== props.treeKey ? cards.filter((c) => !seen.ids.has(c.id)).map((c) => c.id) : [];
    setSeen({ tree: props.treeKey, cards, ids });
    const freshArrivals = last && seen.ids.size ? arrived : arrived.filter(id => Object.prototype.hasOwnProperty.call(importPlaces, id));
    if (freshArrivals.length) setFresh((prev) => new Set([...prev, ...freshArrivals]));
    if (arrived.length && last && seen.ids.size) {
      setHold({ cards: Object.fromEntries([...last.cards].filter(([id]) => ids.has(id))), anchors: Object.fromEntries(last.anchors) });
    }
  }
  const layout = useMemo(() => layoutGraph(model, settings.groupBy, {
    card: { w: cardW, h: cardH }, center: centerSize, aspect: LAYOUT_ASPECT, forces, pins, anchorPins: modeAnchorPins, still: !settings.forceOn,
    anchor: (id) => { const a = anchorById.get(id); return a ? anchorSize(a.label, a.kind, a.count, textSize) : { w: 40, h: 30 }; },
    ...((hold || Object.keys(importPlaces).length) ? { hold: { cards: { ...hold?.cards, ...importPlaces }, anchors: hold?.anchors ?? {} } } : {}),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [layoutKey, settings.groupBy, cardW, cardH, centerLabel, forcesKey, pins, modeAnchorPins, textSize, settings.forceOn, hold, importPlaces]);
  useEffect(() => { lastLayoutRef.current = layout; }, [layout]);
  const home = useMemo(() => homeAnchors(model), [model]);
  // 고른 점이 지금 자료에 없으면(키워드 수를 줄였다·태그를 아직 못 읽었다) 없는 것처럼 그린다 — 지우지는 않는다.
  //  지우면 다시 열 때 태그·파일 목록이 늦게 와서 기억한 고름이 풀렸다(실측 11-25).
  const liveSelected = useMemo(() => selected.filter((id) => anchorById.has(id)), [selected, anchorById]);
  // 가운데(폴더 이름)를 누르면 키워드·태그만 또렷하게(Jay 11-26 시안) — 고른 목록에 가운데 표(CENTER_ID)를 넣어 기억·Esc·빈 곳 풀기를 같이 쓴다
  const centerOn = selected.includes(CENTER_ID);
  // 밝게 둘 것 = 고른 점마다 바로 이어진 카드를 모두 합친 것(여럿 고르면 합집합). 가운데를 고르면 점(키워드·태그)이 전부 — 카드는 흐리게.
  //  '깊이'는 11-26 부터 폴더 안 몇 단계까지 키워드를 볼지라서(Jay) 밝히는 범위는 한 다리로 둔다.
  const lit = useMemo(() => {
    if (!liveSelected.length && !centerOn) return null;
    const out = new Set<string>();
    if (centerOn) for (const a of model.anchors) out.add(a.id);
    for (const id of liveSelected) for (const key of litFrom(model, id, 1) ?? []) out.add(key);
    return out;
  }, [model, liveSelected, centerOn]);
  // 점을 끄는 동안 — 그 점과 그 점에 속한(주 이음) 카드·묶음 상자를 같이 민다. 놓으면 점 자리를 고정하고 배치를 다시 돈다.
  //  끄는 동안의 직접 그리기(paintDrag)와 놓을 때 '보이던 자리'(seenRef)도 같은 계산을 쓴다.
  const groupMoves = useCallback((ids: readonly string[], dx: number, dy: number): Record<string, Point> => Object.fromEntries(ids.flatMap((cardId) => {
    const p = (gestureBase.current ?? layout).cards.get(cardId);
    return p ? [[cardId, { x: p.x + dx, y: p.y + dy }]] : [];
  })), [layout]);
  const previewOf = useCallback((moved: Record<string, Point> | null, dotMoves: Record<string, { dx: number; dy: number }>): GraphLayout => {
    // 줄 맞추기(A 끌기) 미리 보기 · 고른 카드 여러 장 끌기 — 그 카드들만 다른 자리에
    const base = gpu && gestureBase.current ? gestureBase.current : layout;
    if (moved) {
      const cards = new Map(base.cards);
      for (const [cardId, point] of Object.entries(moved)) cards.set(cardId, point);
      // 태그 송이 상자도 옮긴 카드를 감싸게 — 배치와 같은 규칙(점 + 그 송이 카드 + 16)
      const boxes = base.boxes.map((box) => {
        const ids = model.cards.filter((c) => home.get(c.id) === box.anchor).map((c) => c.id);
        const at = base.anchors.get(box.anchor), a = anchorById.get(box.anchor);
        if (!at || !a || !ids.some((id) => moved[id])) return box;
        const s = anchorSize(a.label, a.kind, a.count, textSize);
        const rects = [{ x: at.x, y: at.y, w: s.w, h: s.h }, ...ids.map((id) => ({ ...cards.get(id)!, w: cardW, h: cardH }))];
        return { anchor: box.anchor, x0: Math.min(...rects.map((r) => r.x - r.w / 2)) - 16, y0: Math.min(...rects.map((r) => r.y - r.h / 2)) - 16,
          x1: Math.max(...rects.map((r) => r.x + r.w / 2)) + 16, y1: Math.max(...rects.map((r) => r.y + r.h / 2)) + 16 };
      });
      return { cards, anchors: base.anchors, boxes };
    }
    // 점을 옮기는 미리 보기 — 점 끌기(하나) 또는 점 줄 세우기(가운데를 고른 A 끌기, 여럿). 그 점에 속한 카드·묶음 상자도 같은 만큼
    if (!Object.keys(dotMoves).length) return layout;
    const cards = new Map(base.cards), anchors = new Map(base.anchors);
    for (const [cardId, point] of base.cards) { const d = dotMoves[home.get(cardId) ?? ""]; if (d) cards.set(cardId, { x: point.x + d.dx, y: point.y + d.dy }); }
    for (const [id, d] of Object.entries(dotMoves)) { const at = base.anchors.get(id); if (at) anchors.set(id, { x: at.x + d.dx, y: at.y + d.dy }); }
    const boxes = base.boxes.map((box) => { const d = dotMoves[box.anchor]; return d ? { ...box, x0: box.x0 + d.dx, x1: box.x1 + d.dx, y0: box.y0 + d.dy, y1: box.y1 + d.dy } : box; });
    return { cards, anchors, boxes };
  }, [gpu, layout, home, model, anchorById, cardW, cardH, textSize]);
  const shownLayout = useMemo(() => previewOf(
    alignDrag ?? (groupDrag ? groupMoves(groupDrag.ids, groupDrag.dx, groupDrag.dy) : null),
    anchorDrag ? { [anchorDrag.id]: { dx: anchorDrag.dx, dy: anchorDrag.dy } }
      : alignDots ? Object.fromEntries(Object.entries(alignDots).flatMap(([id, p]) => {
        const at = layout.anchors.get(id);
        return at ? [[id, { dx: p.x - at.x, dy: p.y - at.y }]] : [];
      }))
      : {},
  ), [previewOf, groupMoves, layout, alignDrag, groupDrag, anchorDrag, alignDots]);

  const panelShown = settings.panelOpen && !settings.panelMini; // 접힌 아이콘 막대(12-04)는 판을 거의 안 가린다 — 닫힌 것과 같이 판 전체 기준
  // 화면 맞추기 — 카드·점·묶음 상자를 모두 넣는다(조절판이 가리는 오른쪽은 뺀다)
  const fitView = useCallback((): GraphView | null => {
    if (!size.w || !size.h) return null;
    const xs: number[] = [-centerSize.w / 2, centerSize.w / 2], ys: number[] = [-centerSize.h / 2, centerSize.h / 2];
    for (const point of layout.cards.values()) { xs.push(point.x - cardW / 2, point.x + cardW / 2); ys.push(point.y - cardH / 2, point.y + cardH / 2); }
    for (const [id, point] of layout.anchors) { const a = anchorById.get(id); const s = a ? anchorSize(a.label, a.kind, a.count, textSize) : { w: 40, h: 30 }; xs.push(point.x - s.w / 2, point.x + s.w / 2); ys.push(point.y - s.h / 2, point.y + s.h / 2); }
    for (const box of layout.boxes) { xs.push(box.x0, box.x1); ys.push(box.y0, box.y1); }
    for (const note of notes.items) {
      const measured = noteSizes.find(size => size.id === note.id);
      xs.push(note.x, note.x + (measured?.w || note.w || 176)); ys.push(note.y, note.y + (measured?.h || note.h || 44));
    }
    const hidden = (panelShown ? Math.min(PANEL_W, size.w * 0.35) : 0) + RAIL_W;
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const z = Math.max(zoomMin, Math.min(1.2, (size.w - hidden - 60) / Math.max(1, maxX - minX), (size.h - 60) / Math.max(1, maxY - minY)));
    return { z, x: RAIL_W + (size.w - hidden) / 2 - ((minX + maxX) / 2) * z, y: size.h / 2 - ((minY + maxY) / 2) * z };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h, layout, cardW, cardH, anchorById, panelShown, centerLabel, textSize, notes, noteSizes, zoomMin]);
  const rawView = view ?? fitView();
  const shown = rawView && rawView.z < zoomMin ? { z: zoomMin,
    x: size.w / 2 - (size.w / 2 - rawView.x) * zoomMin / rawView.z,
    y: size.h / 2 - (size.h / 2 - rawView.y) * zoomMin / rawView.z } : rawView;

  // 기억 — 고른 점·카드·화면·옮긴 자리가 바뀌면 조금 뒤에 적는다(끄는 동안 매번 쓰지 않게). 고른 카드는 누른 차례, 마지막 = I 가 들어갈 카드.
  //  그 전에 자리를 떠나면(I·U 로 들어가고 나오기) 떠날 때 바로 적는다 — 기다리던 것이 지워져 방금 고른 카드를 잊었다.
  const placeNow: GraphPlaceState = { selected, view, pins, anchors: anchorPins,
    picked: focusCard && picked.has(focusCard) ? [...[...picked].filter((id) => id !== focusCard), focusCard] : [...picked] };
  const placeRef = useRef(placeNow);
  placeRef.current = placeNow;
  const pickedKey = placeNow.picked!.join("\n");
  useEffect(() => {
    const timer = window.setTimeout(() => savePlace(placeRef.current), 300);
    return () => window.clearTimeout(timer);
  }, [savePlace, selected, view, pins, anchorPins, pickedKey]);
  useEffect(() => () => savePlace(placeRef.current), [savePlace]);

  // 판 위 그림(선·점·카드)은 화면 이동·확대로는 다시 만들지 않는다 — 바뀌는 것은 판의 transform 뿐이다.
  //  다시 만들면 400장에서 한 걸음마다 메인 스레드 약 10ms 였다(실측 11-25). 끄는 동안도 다시 만들지 않는다 — 움직이는 것만 paintDrag 가 직접 옮긴다.
  const isTag = settings.groupBy !== "keyword";
  const staticLinks = useMemo(() => gpu ? [] : model.links.map((link) => {
    const from = shownLayout.cards.get(link.card), to = shownLayout.anchors.get(link.anchor), a = anchorById.get(link.anchor);
    return from && to && a ? linkLine(link, from, to, a, lit, isTag, settings.linkWidth) : null;
  }), [model, shownLayout, anchorById, lit, isTag, settings.linkWidth, gpu]);
  /** 끄는 동안 — 움직이는 카드·점과 거기 이어진 선·바뀐 묶음 상자만 DOM 에서 직접 옮긴다(이동마다 React 커밋 없음, Jay 11-27).
   *  next = 미리 보기 자리(previewOf 와 같은 계산). 처음 옮기는 요소는 원래 값을 paint.saved 에 적는다. */
  const paintDrag = (paint: DragPaint, next: Painted, cardIds: readonly string[], anchorIds: readonly string[]) => {
    if (gpu || paint.at) {
      const current = paint.at ?? gpuRef.current?.read() ?? shownLayout;
      const at = { ...current, cards: new Map([...current.cards, ...next.cards]), anchors: new Map([...current.anchors, ...next.anchors]),
        boxes: next.boxes.length ? next.boxes : current.boxes };
      paint.at = at;
      gpuRef.current?.paint(at, new Set(cardIds), false);
      paint.restoreGpu ??= () => gpuRef.current?.paint(layout, new Set(), false);
    }
    const root = boxRef.current;
    if (!root) return;
    const probe = cardIds.length ? paint.dom?.cards.get(cardIds[0]) : paint.dom?.anchors.get(anchorIds[0]);
    if (!paint.dom || !probe?.isConnected) paint.dom = dragDom(root); // 처음이거나 React 가 요소를 새로 만들었으면 다시 찾는다
    const { saved } = paint, dom = paint.dom;
    const keep = (el: Element, names: string[], read: (name: string) => string) => {
      if (!saved.has(el)) saved.set(el, Object.fromEntries(names.map((name) => [name, read(name)])));
    };
    for (const id of cardIds) {
      const el = dom.cards.get(id), at = next.cards.get(id);
      if (!el || !at) continue;
      keep(el, ["left", "top"], (name) => el.style.getPropertyValue(name));
      el.style.left = `${at.x - cardW / 2}px`;
      el.style.top = `${at.y - cardH / 2}px`;
    }
    for (const id of anchorIds) {
      const el = dom.anchors.get(id), at = next.anchors.get(id);
      if (!el || !at) continue;
      keep(el, ["left", "top"], (name) => el.style.getPropertyValue(name));
      el.style.left = `${at.x}px`;
      el.style.top = `${at.y}px`;
    }
    const movedCards = new Set(cardIds), movedAnchors = new Set(anchorIds);
    for (const el of dom.lines) {
      const c = el.dataset.c, a = el.dataset.a!;
      const from = c !== undefined && movedCards.has(c) ? next.cards.get(c) : undefined, to = movedAnchors.has(a) ? next.anchors.get(a) : undefined;
      if (!from && !to) continue;
      keep(el, ["x1", "y1", "x2", "y2"], (name) => el.getAttribute(name) ?? "");
      if (from) { el.setAttribute("x1", String(from.x)); el.setAttribute("y1", String(from.y)); }
      if (to) { el.setAttribute("x2", String(to.x)); el.setAttribute("y2", String(to.y)); }
    }
    const before = new Map(shownLayout.boxes.map((box) => [box.anchor, box]));
    for (const box of next.boxes) {
      const was = before.get(box.anchor), el = dom.rects.get(box.anchor);
      if (!el || (was && was.x0 === box.x0 && was.y0 === box.y0 && was.x1 === box.x1 && was.y1 === box.y1)) continue;
      keep(el, ["x", "y", "width", "height"], (name) => el.getAttribute(name) ?? "");
      el.setAttribute("x", String(box.x0)); el.setAttribute("y", String(box.y0));
      el.setAttribute("width", String(box.x1 - box.x0)); el.setAttribute("height", String(box.y1 - box.y0));
    }
  };
  // 카드 S·T·C 단추 — 카드는 memo 라 늘 같은 함수를 주고, 할 일은 지금 값으로 한다. T = 그 카드에 태그 입력(고른 카드에 들어 있으면 고른 것 전부, # 와 같다)
  const cardOps = useRef<{ s: CardOp; t: CardOp; c: CardOp }>({ s: () => {}, t: () => {}, c: () => {} });
  cardOps.current = {
    s: (id) => props.onToggleSource?.(id),
    c: (id) => props.onComment?.(id),
    t: (id) => {
      const group = picked.has(id) ? [...picked].filter((other) => model.cards.some((c) => c.id === other)) : [id];
      if (!picked.has(id)) setPicked(new Set([id]));
      setFocusCard(id);
      setTagging({ focus: id, others: group.filter((other) => other !== id) });
    },
  };
  // 그룹 일(조절판 [그룹] 칸·고른 그룹 막대·알약 이름 칸) — 칸·막대에는 늘 같은 함수를 주고, 할 일은 지금 자료로 한다(cardOps 와 같은 방식)
  const groupMode = groupsEnabled && !notesDisabled && settings.groupBy === "group";
  const noticeLongPath = () => setGroupNotice({ text: t("경로가 1000자를 넘는 카드는 그룹에 넣지 않았습니다"), seq: Date.now() });
  const unpin = (ids: readonly string[]) => setPins((prev) => { const drop = new Set(ids); return Object.fromEntries(Object.entries(prev).filter(([id]) => !drop.has(id))); });
  const groupOps = useRef<GroupOps>(null!);
  groupOps.current = {
    // 만들기 = 고른(보이는) 카드를 새 그룹에, 없으면 빈 그룹 — 넣은 카드는 고정을 풀어 새 송이로 간다. 카드 자리와 자료가 되돌리기 한 칸
    create: (name) => {
      if ((notes.groups ?? []).length >= GROUP_MAX) return;
      const chosen = [...picked].filter((id) => layout.cards.has(id)), ids = chosen.filter((id) => [...id].length <= GROUP_PATH_MAX);
      if (ids.length !== chosen.length) noticeLongPath();
      const made = createGroup(notes, name, ids), chain = `group-make:${Date.now()}`;
      remember(chain);
      if (ids.length) unpin(ids);
      changeNotes(made.data, chain);
      setSelected([`grp:${made.id}`]);
    },
    recolor: (id, color, chain) => {
      const group = (notes.groups ?? []).find((item) => item.id === id);
      if (group && group.color.toLowerCase() !== color) changeNotes(updateGroup(notes, { ...group, color }), chain);
    },
    chainEnd: breakChain,
    rename: (id, name) => {
      const group = (notes.groups ?? []).find((item) => item.id === id);
      if (group && group.name !== name) changeNotes(updateGroup(notes, { ...group, name }));
    },
    remove: (id) => {
      changeNotes(deleteGroup(notes, id));
      setSelected((prev) => prev.filter((key) => key !== `grp:${id}`));
      setRenaming((prev) => (prev === `grp:${id}` ? null : prev));
    },
    select: (id) => setSelected([`grp:${id}`]),
    startRename: (id) => { setSelected([`grp:${id}`]); setRenaming(`grp:${id}`); },
  };
  const groupCalls = useMemo<GroupOps>(() => ({
    create: (name) => groupOps.current.create(name), recolor: (id, color, chain) => groupOps.current.recolor(id, color, chain),
    chainEnd: () => groupOps.current.chainEnd(), rename: (id, name) => groupOps.current.rename(id, name), remove: (id) => groupOps.current.remove(id),
    select: (id) => groupOps.current.select(id), startRename: (id) => groupOps.current.startRename(id),
  }), []);
  // 알약 안 이름 칸 — 저장·취소 뒤 초점은 판으로(판 단축키가 다시 듣게)
  const endRename = useCallback(() => { setRenaming(null); boxRef.current?.focus({ preventScroll: true }); }, []);
  const renameLive = groupMode && renaming && anchorById.has(renaming) ? renaming : null;
  const onCardS = useCallback((id: string) => cardOps.current.s(id), []);
  const onCardT = useCallback((id: string) => cardOps.current.t(id), []);
  const onCardC = useCallback((id: string) => cardOps.current.c(id), []);
  const [fileDrop, setFileDrop] = useState<{ folder?: string; name: string; x: number; y: number; count: number | null } | null>(null);
  const disabled = props.disabled;
  const gpuCards = useMemo(() => !gpu ? [] : model.cards.map(card => {
    const point = shownLayout.cards.get(card.id)!;
    const frame = cardFrame(card.kind, cardShape, cardW, cardH, coverRatioOf(project, card));
    const anchor = isTag ? anchorById.get(home.get(card.id) ?? "") : undefined;
    return { card, box: { x: point.x - frame.w / 2, y: point.y - frame.h / 2, w: frame.w, h: frame.h + (card.kind === "file" && meta[card.id]?.color ? 14 : 0) },
      meta: card.kind === "file" ? meta[card.id] ?? EMPTY_ASSET_META : undefined,
      selected: picked.has(card.id), dim: !!lit && !lit.has(card.id), fresh: fresh.has(card.id), disabled: !!disabled?.has(card.id),
      tone: anchor && anchor.id !== NONE_ANCHOR_ID ? anchor.color : undefined };
  // ratioVersion is the decoder's original-size notification; layout itself does not change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [gpu, model, shownLayout, cardShape, cardW, cardH, project, isTag, anchorById, home, meta, picked, lit, fresh, disabled, ratioVersion]);
  const gpuInput = useMemo<GraphGpuInput>(() => ({ project, model, layout: shownLayout, cards: gpuCards, thumbPx,
    contain: cardShape === "masonry" || fit === "contain", nameOn: settings.nameOn, stcOn: settings.stcOn, unit: t("건"),
    isTag, lit, centerOn, linkWidth: settings.linkWidth, fileDrop: fileDrop?.folder,
    accent: boxRef.current ? getComputedStyle(boxRef.current).getPropertyValue("--accent").trim() || "#c8f04a" : "#c8f04a" }),
    [project, model, shownLayout, gpuCards, thumbPx, cardShape, fit, settings.nameOn, settings.stcOn, t, isTag, lit, centerOn, settings.linkWidth, fileDrop?.folder]);
  const gpuHidden = useMemo(() => new Set([...undrawable, ...(overlay ? [overlay] : [])]), [undrawable, overlay]);
  const gpuDragging = useMemo(() => new Set(groupDrag?.ids ?? (drag ? [drag.id] : anchorDrag ? model.cards.filter(c => home.get(c.id) === anchorDrag.id).map(c => c.id) : [])), [drag, groupDrag, anchorDrag, model, home]);
  const livePress = press.current;
  const displayLayout = livePress && "paint" in livePress ? livePress.paint?.at : undefined;
  useLayoutEffect(() => {
    const p = press.current;
    if (p && "paint" in p && p.paint?.at) paintDrag(p.paint, p.paint.at, [...gpuDragging], anchorDrag ? [anchorDrag.id] : []);
  // Only a new DOM/GPU surface needs restoring; movement paints directly.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpu, model]);
  const onGpuSize = useCallback((src: string, size: { w: number; h: number }) => {
    if (cardShape !== "masonry") return;
    const ratio = Math.max(.25, Math.min(4, size.w / size.h));
    let changed = false;
    for (const card of model.cards) if (card.kind === "file" && api.assetThumbUrl(project, card.file.path, thumbPx, card.file.version) === src) {
      const key = `${project}|${card.file.path}`;
      if (graphCoverRatios.get(key) !== ratio) { graphCoverRatios.set(key, ratio); changed = true; }
    }
    if (changed) setRatioVersion(n => n + 1);
  }, [cardShape, model, project, thumbPx]);
  const eventCard = (event: { target: EventTarget | null; clientX: number; clientY: number }): string | null => {
    const target = event.target;
    if (railTool === "hand" || !(target instanceof Element)) return null;
    const dom = target.closest<HTMLElement>("[data-graph-card]");
    if (dom) return dom.dataset.graphCard ?? null;
    if (!gpu || !(target === boxRef.current || target.matches(".agv-world, .agv-grid, [data-graph-gpu]"))) return null;
    const point = noteToWorld(event.clientX, event.clientY);
    return gpuRef.current?.hit(point.x, point.y) ?? null;
  };
  const queueHover = (event: { target: EventTarget | null; clientX: number; clientY: number }) => {
    if (!gpu || overlayHeld.current || overlayBlocked.current || press.current) return;
    const focused = document.activeElement?.closest<HTMLElement>("[data-graph-card]");
    if (focused && focused.dataset.graphCard === overlay) return;
    cancelAnimationFrame(hoverFrame.current);
    const point = { target: event.target, clientX: event.clientX, clientY: event.clientY };
    hoverFrame.current = requestAnimationFrame(() => {
      if (!overlayHeld.current && !overlayBlocked.current && !press.current) setOverlay(eventCard(point));
    });
  };
  useLayoutEffect(() => {
    if (!gpu || !overlay) return;
    const point = gpuRef.current?.read().cards.get(overlay);
    const node = [...boxRef.current!.querySelectorAll<HTMLElement>("[data-graph-card]")].find(el => el.dataset.graphCard === overlay);
    if (point && node) { node.style.left = `${point.x - cardW / 2}px`; node.style.top = `${point.y - cardH / 2}px`; }
  });
  const groups = notes.groups ?? NO_GROUPS;
  // 조절판 [그룹] 칸 — 조절판은 memo 라 칸도 바뀐 것이 있을 때만 새로 만든다(끄는 중·확대 중에 조절판을 다시 그리지 않게)
  const groupCounts = useMemo(() => new Map(model.anchors.map((a) => [a.id, a.count])), [model]);
  const groupBlock = useMemo(() => (groupsEnabled && !notesDisabled ? <GraphGroupPanel groups={groups} counts={groupCounts} ops={groupCalls} /> : null),
    [groupsEnabled, notesDisabled, groups, groupCounts, groupCalls]);
  useEffect(() => {
    if (!groupNotice) return;
    const timer = window.setTimeout(() => setGroupNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [groupNotice]);
  const world = useMemo(() => {
    const unit = t("건"), openHint = t("더블클릭: 폴더 열기");
    const center = centerSizeOf(centerLabel, textSize);
    const layout = shownLayout;
    const grouped = groupDrag ? new Set(groupDrag.ids) : null;
    return <>
      {!gpu && <svg className="agv-edges" width="1" height="1" aria-hidden="true">
        {layout.boxes.map((box) => {
          const a = anchorById.get(box.anchor);
          const on = !lit || lit.has(box.anchor);
          const none = box.anchor === NONE_ANCHOR_ID;
          const color = on ? a?.color ?? "#8a8f9a" : "#8a8f9a";
          return <rect key={box.anchor} data-b={box.anchor} x={box.x0} y={box.y0} width={box.x1 - box.x0} height={box.y1 - box.y0} rx={16}
            fill={color} fillOpacity={(none ? 0.04 : 0.08) * (lit ? (on ? 1.8 : 0.25) : 1)}
            stroke={color} strokeOpacity={Math.min(0.9, (none ? 0.3 : 0.38) * (lit ? (on ? 1.8 : 0.25) : 1))}
            strokeDasharray={none ? "6 6" : undefined} />;
        })}
        {model.anchors.map((a) => {
          const p = layout.anchors.get(a.id);
          if (!p) return null;
          const on = !lit || lit.has(a.id);
          return <line key={`c-${a.id}`} data-a={a.id} x1={0} y1={0} x2={p.x} y2={p.y} stroke={a.id === NONE_ANCHOR_ID ? "#8a8f9a" : isTag ? a.color : "#c8f04a"}
            strokeOpacity={lit ? (on ? 0.85 : 0.03) : a.id === NONE_ANCHOR_ID ? 0.22 : 0.4} strokeWidth={(centerOn ? 2.4 : 1.4) * settings.linkWidth}
            strokeDasharray={a.id === NONE_ANCHOR_ID ? "5 5" : undefined} />;
        })}
        {staticLinks}
      </svg>}
      {model.anchors.map((a) => {
        const p = layout.anchors.get(a.id);
        if (!p) return null;
        const state = (!lit ? "" : liveSelected.includes(a.id) ? " sel" : lit.has(a.id) ? (centerOn ? " lit" : "") : " dim") + (anchorDrag?.id === a.id ? " dragging" : "");
        if (a.kind === "keyword") {
          const r = dotR(a.count);
          return <div key={a.id} className={"agv-kw" + state} data-graph-anchor={a.id} style={{ left: p.x, top: p.y }}
            title={t("{label} — 카드 {n}장이 함께 씀 · 누르면 이어진 카드만").replace("{label}", a.label).replace("{n}", String(a.count))}>
            <i style={{ width: r * 2, height: r * 2 }} />
            <span>{a.label} <b>{a.count}</b></span>
          </div>;
        }
        const editing = renameLive === a.id ? groups.find((group) => `grp:${group.id}` === a.id) : undefined;
        return <div key={a.id} className={"agv-tag" + (a.kind === "none" ? " none" : "") + state + (dropOn?.id === a.id ? " drop" : "")} data-graph-anchor={a.id}
          style={{ left: p.x, top: p.y, "--c": a.color } as CSSProperties}>
          {editing
            ? <GroupNameInput group={editing} groups={groups} onSave={(name) => { groupCalls.rename(editing.id, name); endRename(); }} onCancel={endRename} />
            : a.kind === "none" ? t(a.label) : a.label} <b>{a.count}</b>
        </div>;
      })}
      <div className={"agv-center" + (centerOn ? " sel" : "")} data-graph-center="" title={t("누르면 키워드·태그만 또렷하게")}
        style={{ left: -center.w / 2, top: -center.h / 2, width: center.w }}>
        <FolderIcon width={16 * textSize} height={13 * textSize} />{centerLabel}<small>{cards.length}</small>
      </div>
      {model.cards.filter(card => !gpu || card.id === overlay || undrawable.has(card.id)).map((card) => {
        const p = drag && drag.id === card.id ? drag : layout.cards.get(card.id);
        if (!p) return null;
        const anchor = isTag ? anchorById.get(home.get(card.id) ?? "") : undefined;
        return <GraphCardItem key={card.id} card={card} project={project} x={p.x - cardW / 2} y={p.y - cardH / 2} w={cardW} cellH={cardH} shape={cardShape} thumbPx={thumbPx}
          tone={anchor && anchor.id !== NONE_ANCHOR_ID ? anchor.color : undefined} sel={picked.has(card.id)} dim={!!lit && !lit.has(card.id)}
          dragging={drag?.id === card.id || !!grouped?.has(card.id)} title={card.kind === "folder" ? `${card.group.folder.path} — ${openHint}` : card.file.name} unit={unit}
          {...(card.kind === "file" ? { meta: meta[card.id] ?? EMPTY_ASSET_META, off: !!disabled?.has(card.id), onS: onCardS, onT: onCardT, onC: onCardC, dots: !settings.stcOn } : {})}
          fresh={fresh.has(card.id)} />;
      })}
    </>;
  }, [model, shownLayout, anchorById, lit, liveSelected, centerOn, textSize, picked, drag, anchorDrag, groupDrag, staticLinks, home, isTag, settings.linkWidth, cardW, cardH, centerLabel, cards.length, project, t,
    meta, disabled, onCardS, onCardT, onCardC, fresh, settings.stcOn, thumbPx, renameLive, groups, groupCalls, endRename, dropOn?.id, cardShape, gpu, overlay, undrawable]);

  // 장력·정렬(H·A)·놓기·되돌리기로 배치가 바뀌면 지금 보이는 자리 → 새 자리로 미끄러진다. 끄는 중(미리 보기)엔 곧장 따라가고,
  //  미끄러지는 중에 끌기를 시작하거나 배치가 또 바뀌면 그 자리에서 이어 간다.
  const glideLayoutRef = useRef<GraphLayout | null>(null);
  useLayoutEffect(() => {
    const newResult = glideLayoutRef.current !== layout;
    glideLayoutRef.current = layout;
    // Drag/preview cleanup can commit before the new placement. Keep the visible
    // release position until a new result has reached the child's layout effect.
    // Metadata renders must also leave an already-running glide alone.
    if (gpu && !newResult) return;
    const el = boxRef.current;
    const now = drag ? { ...shownLayout, cards: new Map(shownLayout.cards).set(drag.id, { x: drag.x, y: drag.y }) } : shownLayout;
    const glide = glideRef.current, gone = glide ? glide.progress ?? glideProgress(glide.anims) ?? 1 : 1; // 하던 미끄러지기가 간 만큼
    const before = glide ? mixLayout(glide.from, glide.to, gone) : seenRef.current;
    const viewBefore = glide?.fromView && glide.toView ? mixView(glide.fromView, glide.toView, gone) : lastShownRef.current;
    seenRef.current = now;
    lastShownRef.current = shown;
    if (glide) { cancelAnimationFrame(glide.raf); glide.anims.forEach((a) => a.cancel()); glideRef.current = null; gpuRef.current?.requestFrame(); }
    const worldEl = el?.querySelector<HTMLElement>(".agv-world");
    const gridEl = el?.querySelector<HTMLElement>(".agv-grid") ?? null; // 점 격자도 판과 같이 미끄러진다(Jay 12-02)
    if (!el || !before || drag || shownLayout !== layout || !canGlide() || !layoutMoved(before, now)) {
      if (glide && el) paintEdges(el, now); // 하다 만 선·화면을 React 가 그린 값으로(카드·점은 애니메이션을 지우면 제자리)
      if (glide?.fromView && worldEl && shown) { worldEl.style.transform = viewTransform(shown); paintGrid(gridEl, shown); }
      return;
    }
    let start = -1;
    const anims = slideTo(el, before, now, gpu);
    // GPU cards and DOM anchors share the same clock. Keep anchors at the old
    // position too, until the first actual callback (RAF's timestamp may be stale).
    if (gpu) for (const animation of anims) { animation.pause(); animation.currentTime = 0; }
    const cardsMoving = [...now.cards].some(([id, p]) => { const q = before.cards.get(id); return q && Math.abs(q.x - p.x) + Math.abs(q.y - p.y) > .5; });
    // 화면 맞춤(아직 끌거나 확대하지 않음)이면 새 배치에 다시 맞춘 화면도 같이 미끄러진다 — 아니면 확대가 먼저 툭 바뀌고 카드만 갔다(11-26 찍은 화면).
    //  판은 선처럼 프레임마다 직접 바꾼다: 브라우저 애니메이션으로 판을 움직이면 400장에서 첫 프레임이 470~580ms 였다(직접은 최대 117ms, 실측 11-26).
    const fromView = worldEl && !view && shown && viewBefore && viewTransform(viewBefore) !== viewTransform(shown) ? viewBefore : null;
    const toView = fromView ? shown : null;
    const paintView = (progress: number | null) => {
      // 미끄러지는 중에 사용자가 화면을 움직였으면(지금 화면 ≠ 맞춘 화면) 판은 손대지 않는다
      if (!worldEl || !fromView || !toView || viewTransform((gpu ? shownRef.current : lastShownRef.current) ?? toView) !== viewTransform(toView)) return;
      const v = progress === null ? toView : mixView(fromView, toView, progress);
      worldEl.style.transform = viewTransform(v);
      paintGrid(gridEl, v);
      gpuRef.current?.camera(v);
      if (gpu) lastShownRef.current = v;
    };
    const paintLayout = (at: GraphLayout, sliding: boolean) => {
      paintEdges(el, at);
      if (!gpu) return;
      gpuRef.current?.paint(at, new Set(), sliding && cardsMoving);
      seenRef.current = at;
      for (const node of el.querySelectorAll<HTMLElement>("[data-graph-card]")) {
        const point = at.cards.get(node.dataset.graphCard!);
        if (point) { node.style.left = `${point.x - cardW / 2}px`; node.style.top = `${point.y - cardH / 2}px`; }
      }
    };
    const step = (time: number) => {
      const clock = gpu ? performance.now() : time;
      if (start < 0) {
        start = clock;
        // Release the paused transform animations once. Seeking 55 paused
        // animations every frame prevents their normal compositor progression.
        // The default document timeline shares performance.now()'s origin.
        if (gpu) for (const animation of anims) { animation.play(); animation.startTime = start; }
      }
      // RAF stamps can lag even on the second callback after a blocked commit.
      // GPU progress must use the same live clock as its start.
      const elapsed = Math.max(0, clock - start);
      // 선·판은 카드 애니메이션의 진행을 그대로 따른다. 3배가 지나도 안 끝나면 끝 자리로.
      const progress = gpu ? Math.min(1, 1 - Math.pow(1 - Math.min(1, elapsed / GLIDE_MS), 3)) : glideProgress(anims);
      const finished = progress === null || (gpu && progress >= 1) || elapsed > GLIDE_MS * 3;
      paintLayout(finished ? now : mixLayout(before, now, progress!), !finished && (!gpu || progress! > 0));
      paintView(finished ? null : progress);
      if (finished) anims.forEach((a) => a.cancel());
      glideRef.current = finished ? null : { raf: requestAnimationFrame(step), from: before, to: now, anims, fromView, toView, progress: progress ?? 1 };
    };
    paintLayout(before, !gpu); // GPU waits at the old position with glide=0 until movement starts.
    paintView(0);
    glideRef.current = { raf: requestAnimationFrame(step), from: before, to: now, anims, fromView, toView, progress: 0 };
  // shown·view 는 배치가 바뀐 그 그림의 값을 읽기만 한다 — 화면 이동·확대만으로는 미끄러지기를 다시 시작하지 않는다
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownLayout, layout, drag]);
  // 바로 앞 그림의 화면(lastShownRef) — 위 미끄러지기가 먼저 읽고 여기서 지금 값으로 바꾼다(효과는 적힌 차례대로 돈다)
  useLayoutEffect(() => { if (!gpu || !glideRef.current?.fromView || view) lastShownRef.current = shown; });
  // 노트 서식 막대가 따라갈 판 화면 — 노트층은 화면 이동·확대에 다시 그리지 않으므로 값 대신 알림으로 넘긴다
  //  shortcut: 배치 미끄러지기(paintView)가 직접 바꾸는 판 움직임은 알리지 않음 — 막대가 끝에서 한 번 옮겨 간다, 거슬리면 paintView 에서도 알릴 것
  const cameraListeners = useRef(new Set<(ms: number) => void>());
  const noteCamera = useMemo(() => ({
    subscribe: (listener: (ms: number) => void) => { cameraListeners.current.add(listener); return () => { cameraListeners.current.delete(listener); }; },
    getSnapshot: () => lastShownRef.current ?? { x: 0, y: 0, z: 1 },
  }), []);
  useLayoutEffect(() => { cameraListeners.current.forEach(listener => listener(0)); }, [shown?.x, shown?.y, shown?.z]);
  useEffect(() => () => {
    const glide = glideRef.current;
    if (glide) { cancelAnimationFrame(glide.raf); glide.anims.forEach((a) => a.cancel()); }
  }, []);

  // 휠 = 확대(커서 기준) — 수동 리스너라야 기본 스크롤을 막을 수 있다. 리스너는 한 번만 붙이고 지금 값은 ref 로 읽는다:
  //  화면이 바뀔 때마다 떼고 붙이면 크롬이 '휠을 막는 곳'을 다시 그리느라 판 전체를 다시 칠했다(400장 이동 한 걸음 약 6ms — 실측 11-25).
  const shownRef = useRef<GraphView | null>(null);
  shownRef.current = shown;
  const drawn = !tooMany && cards.length > 0;
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const current = shownRef.current;
      if (!current) return;
      if ((e.target as Element).closest?.(".agv-panel, .agv-tagpop, .agv-groupbar")) return; // 조절판·태그 칸 위 휠은 그 칸의 스크롤(Codex 리뷰 11-26)
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const z = Math.max(zoomMin, Math.min(ZOOM_MAX, current.z * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
      const next = { z, x: cx - (cx - current.x) * (z / current.z), y: cy - (cy - current.y) * (z / current.z) };
      shownRef.current = next; // 다시 그리기 전에 휠이 또 와도 이어서 확대
      setView(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [drawn, zoomMin]);

  const toWorld = (clientX: number, clientY: number) => {
    const el = boxRef.current, current = gpu ? lastShownRef.current : shown;
    if (!el || !current) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return { x: (clientX - rect.left - current.x) / current.z, y: (clientY - rect.top - current.y) / current.z };
  };
  useDragEndReset(!!fileDrop, () => setFileDrop(null));
  const importAlive = useRef(true);
  useEffect(() => { importAlive.current = true; return () => { importAlive.current = false; }; }, []);
  useLayoutEffect(() => {
    const nodes = boxRef.current?.querySelectorAll<HTMLElement>("[data-graph-card]") ?? [];
    for (const node of nodes) node.toggleAttribute("data-file-drop", node.dataset.graphCard === fileDrop?.folder);
    return () => { for (const node of nodes) node.removeAttribute("data-file-drop"); };
  }, [fileDrop]);
  const fileDropTarget = (event: DragEvent) => {
    const id = eventCard(event);
    const card = cards.find(card => card.id === id);
    return card?.kind === "folder" ? { folder: card.group.folder.path, name: card.name } : { name: centerLabel };
  };
  const onFileOver = (event: DragEvent) => {
    if (!(props.onImportFiles && acceptsAssetFiles(event.dataTransfer)) && !(props.onImportGenerations && acceptsAssetGenerations(event.dataTransfer))) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy";
    const rect = event.currentTarget.getBoundingClientRect();
    setFileDrop({ ...fileDropTarget(event), x: event.clientX - rect.left, y: event.clientY - rect.top,
      count: acceptsAssetGenerations(event.dataTransfer) ? null : Array.from(event.dataTransfer.items ?? []).filter(item => item.kind === "file").length || event.dataTransfer.files.length });
  };
  const onFileDrop = (event: DragEvent) => {
    if (!(props.onImportFiles && acceptsAssetFiles(event.dataTransfer)) && !(props.onImportGenerations && acceptsAssetGenerations(event.dataTransfer))) return;
    event.preventDefault(); event.stopPropagation(); setFileDrop(null);
    const files = filesFromDataTransfer(event.dataTransfer);
    const ids = acceptsAssetGenerations(event.dataTransfer) ? assetDroppedGenerationIds(event.dataTransfer) : [];
    if (!files.length && !ids.length) return;
    const target = fileDropTarget(event), point = toWorld(event.clientX, event.clientY);
    const accountAtDrop = getAccountNamespace(), step = cardW + ALIGN_GAP;
    if (target.folder === undefined) holdView();
    const placed: AssetImportPlaced | undefined = target.folder === undefined ? items => {
      if (!importAlive.current || accountAtDrop !== getAccountNamespace()) return;
      setImportPlaces(previous => ({ ...previous, ...Object.fromEntries(items.map(item => [item.path, { x: point.x + item.index * step, y: point.y }])) }));
    } : undefined;
    const directory = target.folder ?? props.importDir ?? "";
    if (acceptsAssetFiles(event.dataTransfer)) void props.onImportFiles?.(files, directory, placed);
    else void props.onImportGenerations?.(ids, directory, placed);
  };
  const cardPos = (id: string) => (drag && drag.id === id ? drag : shownLayout.cards.get(id));
  /** 판 좌표 (x, y) 아래의 그룹 알약·'그룹 없음' 알약 — 크기는 배치와 같은 계산 */
  const dropAnchorAt = (x: number, y: number) => model.anchors.find((a) => {
    const at = layout.anchors.get(a.id);
    if ((a.kind !== "group" && a.kind !== "none") || !at) return false;
    const s = anchorSize(a.label, a.kind, a.count, textSize);
    return Math.abs(x - at.x) <= s.w / 2 && Math.abs(y - at.y) <= s.h / 2;
  });
  /** 끈 카드를 그룹에 넣기(groupId) · 빼기(null) — 놓은 카드는 고정을 풀어 새 송이로 간다. 자료와 카드 자리가 되돌리기 한 칸. 경로가 긴 카드는 건너뛰고 알린다. */
  const dropIntoGroup = (ids: readonly string[], groupId: string | null) => {
    const ok = ids.filter((id) => [...id].length <= GROUP_PATH_MAX);
    if (ok.length !== ids.length) noticeLongPath();
    const same = sameMembership(notes, ok, groupId);
    if (!ok.length || (same && !ok.some((id) => Object.prototype.hasOwnProperty.call(pins, id)))) return;
    const chain = `group-drop:${Date.now()}`;
    remember(chain);
    unpin(ok);
    if (!same) changeNotes(assignCards(notes, ok, groupId), chain);
  };
  // 끌기를 시작하면 화면을 그 자리에 세운다 — '화면에 맞추기' 상태로 두면 놓은 뒤 다시 맞추느라 화면 전체가 확대·축소된다
  const holdView = () => { const current = gpu ? lastShownRef.current : shown; if (!view && current) setView(current); };

  // 줌 막대·지도(Jay 12-02 — 캔버스와 같은 모양·규칙). 판 가운데 = 조절판이 가린 오른쪽을 뺀 가운데(화면 맞추기와 같은 기준).
  const hiddenW = panelShown ? Math.min(PANEL_W, size.w * 0.35) : 0;
  const boardMidX = RAIL_W + (size.w - hiddenW - RAIL_W) / 2; // 왼쪽 막대·오른쪽 조절판을 뺀 가운데
  const zoomStep = (dir: 1 | -1) => {
    if (!shown) return;
    const z = Math.max(zoomMin, Math.min(ZOOM_MAX, shown.z * (dir > 0 ? ZOOM_STEP : 1 / ZOOM_STEP)));
    const cx = boardMidX, cy = size.h / 2;
    setView({ z, x: cx - (cx - shown.x) * (z / shown.z), y: cy - (cy - shown.y) * (z / shown.z) });
  };
  // 지도 — 열려 있을 때만 잰다. 카드·점·묶음 상자·가운데를 넣고, 테두리 안쪽 여백 안에 가로·세로 가운데로(캔버스 SceneMinimap 의 offX·offY).
  const mapGeo = useMemo(() => {
    if (!settings.mapOpen) return null;
    const xs: number[] = [-centerSize.w / 2, centerSize.w / 2], ys: number[] = [-centerSize.h / 2, centerSize.h / 2];
    for (const p of shownLayout.cards.values()) { xs.push(p.x - cardW / 2, p.x + cardW / 2); ys.push(p.y - cardH / 2, p.y + cardH / 2); }
    for (const p of shownLayout.anchors.values()) { xs.push(p.x); ys.push(p.y); }
    for (const box of shownLayout.boxes) { xs.push(box.x0, box.x1); ys.push(box.y0, box.y1); }
    // 노트(메모·제목·표·그린 선)도 — 크기는 판에서 잰 값(맞춤 보기와 같은 기본값)
    const noteBoxes = notes.items.map(note => {
      const measured = noteSizes.find(item => item.id === note.id), w = measured?.w || note.w || 176, h = measured?.h || note.h || 44;
      xs.push(note.x, note.x + w); ys.push(note.y, note.y + h);
      return { note, w, h };
    });
    const x0 = Math.min(...xs) - MAP_PAD, y0 = Math.min(...ys) - MAP_PAD;
    const worldW = Math.max(...xs) + MAP_PAD - x0, worldH = Math.max(...ys) + MAP_PAD - y0;
    const innerW = MAP_W - 2 - MAP_INSET * 2, innerH = MAP_H - 2 - MAP_INSET * 2, scale = Math.min(innerW / worldW, innerH / worldH);
    return { x0, y0, scale, offX: MAP_INSET + (innerW - worldW * scale) / 2, offY: MAP_INSET + (innerH - worldH * scale) / 2, noteBoxes };
  }, [settings.mapOpen, shownLayout, cardW, cardH, centerSize.w, centerSize.h, notes, noteSizes]);
  // 지도 안 그림은 배치가 바뀔 때만 다시 만든다 — 화면 이동·확대로 바뀌는 것은 보는 영역 상자뿐
  //  이음선(카드 ↔ 키워드·태그 점, 판처럼 곧은 선)은 path 하나로 칸 밑에 — 캔버스 미니맵의 연결선과 같은 회색
  const mapItems = useMemo(() => {
    if (!mapGeo) return null;
    const { x0, y0, scale, offX, offY } = mapGeo;
    const mx = (x: number) => (x - x0) * scale + offX, my = (y: number) => (y - y0) * scale + offY;
    const r = (v: number) => Math.round(v * 10) / 10;
    let links = "";
    for (const link of model.links) {
      const c = shownLayout.cards.get(link.card), a = shownLayout.anchors.get(link.anchor);
      if (c && a) links += `M${r(mx(c.x))} ${r(my(c.y))}L${r(mx(a.x))} ${r(my(a.y))}`;
    }
    const w = Math.max(2, cardW * scale), h = Math.max(2, cardH * scale), tiny = Math.min(w, h) < MAP_TINY ? " tiny" : "";
    // 묶음 상자·점 색(Jay 12-04 ⑰ A) — 판이 상자를 그리는 점(태그·그룹)만, '없음' 점은 상자 없이 회색 점 그대로
    const boxed = (id: string) => id !== NONE_ANCHOR_ID && anchorById.has(id);
    return <>
      {shownLayout.boxes.map((box) => boxed(box.anchor) && <i key={"b" + box.anchor} className="agv-map-box"
        style={{ left: mx(box.x0), top: my(box.y0), width: Math.max(2, (box.x1 - box.x0) * scale), height: Math.max(2, (box.y1 - box.y0) * scale), "--gc": anchorById.get(box.anchor)!.color } as CSSProperties} />)}
      {links && <svg className="agv-map-lines" width={MAP_W - 2} height={MAP_H - 2} aria-hidden="true"><path d={links} /></svg>}
      {[...shownLayout.cards].map(([id, p]) => <i key={"c" + id} className={"agv-map-card" + tiny + (picked.has(id) ? " sel" : "")}
        style={{ left: mx(p.x - cardW / 2), top: my(p.y - cardH / 2), width: w, height: h }} />)}
      {[...shownLayout.anchors].map(([id, p]) => {
        const kind = anchorById.get(id)?.kind, colored = kind === "group" || kind === "tag";
        return <i key={"a" + id} className={"agv-map-dot" + (colored ? " c" : "")}
          style={{ left: mx(p.x), top: my(p.y), ...(colored ? { "--gc": anchorById.get(id)!.color } : null) } as CSSProperties} />;
      })}
      {mapGeo.noteBoxes.map(({ note, w: nw, h: nh }) => note.kind === "stroke" ? null : <i key={"n" + note.id}
        className={`agv-map-card k-${note.kind}` + (Math.min(nw * scale, nh * scale) < MAP_TINY ? " tiny" : "")}
        style={{ left: mx(note.x), top: my(note.y), width: Math.max(2, nw * scale), height: Math.max(2, nh * scale) }} />)}
      {mapGeo.noteBoxes.some(({ note }) => note.kind === "stroke") && <svg className="agv-map-lines" width={MAP_W - 2} height={MAP_H - 2} aria-hidden="true">
        {mapGeo.noteBoxes.map(({ note }) => note.kind === "stroke" && <path key={note.id} className="stroke" d={strokeGeometry(note).path} style={{ stroke: note.color }}
          transform={`translate(${r(mx(note.x))} ${r(my(note.y))}) scale(${scale})`} vectorEffect="non-scaling-stroke" />)}
      </svg>}
      <i className={"agv-map-center" + (centerOn ? " sel" : "")} style={{ left: mx(-centerSize.w / 2), top: my(-centerSize.h / 2),
        width: Math.max(3, centerSize.w * scale), height: Math.max(2, centerSize.h * scale) }} />
    </>;
  }, [mapGeo, model.links, shownLayout, picked, centerOn, cardW, cardH, centerSize.w, centerSize.h, anchorById]);
  const mapView = mapGeo && shown ? minimapViewBox(
    (-shown.x / shown.z - mapGeo.x0) * mapGeo.scale + mapGeo.offX, (-shown.y / shown.z - mapGeo.y0) * mapGeo.scale + mapGeo.offY,
    ((size.w - shown.x) / shown.z - mapGeo.x0) * mapGeo.scale + mapGeo.offX, ((size.h - shown.y) / shown.z - mapGeo.y0) * mapGeo.scale + mapGeo.offY,
    MAP_W - 2, MAP_H - 2) : null;
  // 지도 누르기·끌기 = 그 자리를 판 가운데로. 누를 때 지도 사각형을 잰다(CSS 로 줄인 배율 k·테두리 폭까지 — 캔버스 SceneMinimap 과 같은 환산)
  const mapPress = useRef<{ left: number; top: number; k: number } | null>(null);
  // 누름 끝 — 지도 밖에서 놓아도(창의 pointerup·cancel) 끝낸다. 남으면 단추를 안 누른 채 지도에 들어와도 화면이 움직였다(Codex 리뷰 중간 1)
  const endMapPress = useRef<() => void>(() => { mapPress.current = null; });
  const startMapPress = (press: { left: number; top: number; k: number }) => {
    endMapPress.current();
    const end = () => { mapPress.current = null; window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); };
    endMapPress.current = end;
    mapPress.current = press;
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };
  useEffect(() => () => endMapPress.current(), []);
  const mapGo = (clientX: number, clientY: number) => {
    const p = mapPress.current, cur = shownRef.current;
    if (!p || !mapGeo || !cur) return;
    const wx = mapGeo.x0 + ((clientX - p.left) / p.k - mapGeo.offX) / mapGeo.scale, wy = mapGeo.y0 + ((clientY - p.top) / p.k - mapGeo.offY) / mapGeo.scale;
    const next = { z: cur.z, x: boardMidX - wx * cur.z, y: size.h / 2 - wy * cur.z };
    shownRef.current = next;
    setView(next);
  };
  // 고정 자리는 기본값 원 기준으로 적는다(GraphLayout.frame) — 장력으로 원이 커지고 작아지면 옮긴 점·카드도 같이 따라간다(Jay 11-26).
  //  점 = 지금 자리 ÷ scale, 카드 = 지금 자리 − (제 점의 지금 자리 − 기본값 자리). anchorAt = 제 점이 같이 옮겨 가는 자리(점과 같이 놓을 때).
  const frame = layout.frame;
  const dotRef = (p: Point): Point => (frame ? { x: p.x / frame.scale, y: p.y / frame.scale } : p);
  const cardRef = (id: string, p: Point, anchorAt?: Point): Point => {
    const homeId = home.get(id) ?? "", now = anchorAt ?? layout.anchors.get(homeId), ref = anchorAt ? dotRef(anchorAt) : frame?.anchors.get(homeId);
    return now && ref ? { x: p.x - (now.x - ref.x), y: p.y - (now.y - ref.y) } : p;
  };
  const cardsRef = (placed: Record<string, Point>) => Object.fromEntries(Object.entries(placed).map(([id, p]) => [id, cardRef(id, p)]));
  pickedLive.current = [...picked].filter((id) => layout.cards.has(id)).length;
  // 같이 끈 카드를 모두 그 자리에 고정(여러 장 끌기·노트와 같이 끌기)
  const pinMoved = (ids: readonly string[], dx: number, dy: number) => setPins((prev) => {
    const next = { ...prev };
    for (const cardId of ids) { const at = (gestureBase.current ?? layout).cards.get(cardId); if (at) next[cardId] = cardRef(cardId, { x: at.x + dx, y: at.y + dy }); }
    return next;
  });
  // 가운데를 고른 화면(점만 또렷)에서는 A·H 가 점(키워드·태그)을 옮긴다 — 고른 카드가 2장 이상이면 전처럼 카드(Jay 11-26)
  const dotMode = () => centerOn && [...picked].filter((id) => layout.cards.has(id)).length < 2;
  const dotIds = () => model.anchors.map((a) => a.id).filter((id) => layout.anchors.has(id));
  const dotSize = (id: string) => { const a = anchorById.get(id); return a ? anchorSize(a.label, a.kind, a.count, textSize) : { w: 40, h: 30 }; };
  /** 점을 놓는다 — 점 자리 고정 + 그 점에 속한 카드 중 이미 고정된 것은 점과 같은 만큼(안 고정된 카드는 다시 배치되며 따라온다) */
  const placeDots = (placed: Record<string, Point>) => {
    remember();
    setAnchorPins((prev) => ({ ...prev, ...Object.fromEntries(Object.entries(placed).map(([id, p]) => [pinPrefix + id, dotRef(p)])) }));
    setPins((prev) => {
      const next = { ...prev };
      for (const [cardId, point] of layout.cards) {
        const homeId = home.get(cardId) ?? "", to = placed[homeId], at = layout.anchors.get(homeId);
        if (to && at && cardId in prev) next[cardId] = cardRef(cardId, { x: point.x + to.x - at.x, y: point.y + to.y - at.y }, to);
      }
      return next;
    });
  };
  // 새 레퍼런스가 들어와 붙잡아 둔 자리(위 hold) → 고정 자리로 적는다. 이 배치의 frame 으로 바꾸므로 다음 계산에서도 같은 자리에 나온다(되돌리기 칸은 아니다 — 내가 한 일이 아니다)
  useEffect(() => {
    if (!hold) return;
    setAnchorPins((prev) => ({ ...prev, ...Object.fromEntries(Object.entries(hold.anchors).map(([id, p]) => [pinPrefix + id, dotRef(p)])) }));
    setPins((prev) => ({ ...prev, ...Object.fromEntries(Object.entries(hold.cards).map(([id, p]) => [id, cardRef(id, p)])) }));
    setHold(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold, layout]);
  useEffect(() => {
    const visible = Object.entries(importPlaces).filter(([id]) => layout.cards.has(id));
    if (!visible.length) return;
    setPins(previous => ({ ...previous, ...Object.fromEntries(visible.map(([id, point]) => [id, cardRef(id, point)])) }));
    setImportPlaces(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !layout.cards.has(id))));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importPlaces, layout]);
  // NEW 는 그 카드를 누르면(골라지면) 지운다
  useEffect(() => {
    if ([...picked].some((id) => fresh.has(id))) setFresh((prev) => new Set([...prev].filter((id) => !picked.has(id))));
  }, [picked, fresh]);
  /** H(가운데를 고른 화면) — 점들을 가운데 둘레에 같은 간격으로, 지금 도는 순서 그대로 12시부터 시계 방향. 반지름 = 지금 평균(점 알약이 안 겹칠 만큼은 넓게) */
  const arrangeDots = (): Record<string, Point> | null => {
    const ids = dotIds();
    if (ids.length < 2) return null;
    const turn = (id: string) => { const p = layout.anchors.get(id)!; return (Math.atan2(p.y, p.x / LAYOUT_ASPECT) + Math.PI * 2.5) % (Math.PI * 2); };
    const sorted = [...ids].sort((a, b) => turn(a) - turn(b));
    const avg = ids.reduce((sum, id) => { const p = layout.anchors.get(id)!; return sum + Math.hypot(p.x / LAYOUT_ASPECT, p.y); }, 0) / ids.length;
    const need = ids.length * (Math.max(...ids.map((id) => dotSize(id).w)) + 24) / (Math.PI * (1 + LAYOUT_ASPECT));
    const r = Math.max(avg, need), step = (Math.PI * 2) / ids.length;
    return Object.fromEntries(sorted.map((id, i) => [id, { x: Math.cos(i * step - Math.PI / 2) * r * LAYOUT_ASPECT, y: Math.sin(i * step - Math.PI / 2) * r }]));
  };
  // H — 고른 것 둘레로 정렬: 고른 카드 2장 이상이면 마지막에 누른 카드(없으면 첫 장) 둘레에 나머지를, 아니면 고른 키워드·태그마다
  //  그 점에 속한(주 이음) 카드를 그 점 둘레에. 기준(카드·점)은 그 자리. 놓은 자리는 고정(카드 끌기와 같다).
  const arrangeAround = (): Record<string, Point> | null => {
    const cellW = cardW + ALIGN_GAP, cellH = cardH + ALIGN_GAP;
    const live = [...picked].filter((id) => layout.cards.has(id));
    if (live.length >= 2) {
      const hub = focusCard && live.includes(focusCard) ? focusCard : live[0], at = layout.cards.get(hub)!;
      return { [hub]: { x: at.x, y: at.y }, ...ringAround(at, live.filter((id) => id !== hub), layout.cards, cellW, cellH) };
    }
    const out: Record<string, Point> = {};
    for (const id of liveSelected) {
      const at = layout.anchors.get(id);
      if (at) Object.assign(out, ringAround(at, model.cards.filter((c) => home.get(c.id) === id).map((c) => c.id), layout.cards, cellW, cellH));
    }
    return Object.keys(out).length ? out : null;
  };
  // A 끌기 대상 — 고른 카드(2장 이상), 없으면 고른 키워드·태그(여럿이면 전부)에 속한(주 이음) 카드
  const alignTargets = (): string[] => {
    const live = [...picked].filter((id) => layout.cards.has(id));
    if (live.length >= 2) return live;
    return model.cards.filter((c) => liveSelected.includes(home.get(c.id) ?? "") && layout.cards.has(c.id)).map((c) => c.id);
  };
  // 끌어내기·원본 복사에 실을 파일 — 폴더 카드는 뺀다(허브 원본 끌기는 파일만 받는다, Jay J2). 순서 = 보이는 카드 순서(격자처럼)
  const exportItems = (ids: string[]): SpotlightAssetDragItem[] => {
    const wanted = new Set(ids);
    return model.cards.flatMap((c) => (c.kind === "file" && wanted.has(c.id)
      ? [{ project, path: c.file.path, name: c.file.name, type: c.file.type }] : []));
  };

  // ── 퀵마크(Jay 12-02, docs/status/캔버스_퀵마크_2026-12-02.md) — Alt+1~5 = 지금 화면 저장 · 1~5 = 그 화면으로. 프로젝트마다 번호 5개, 번호에 폴더도 적는다.
  //  저장·복원은 조절판이 가린 오른쪽을 뺀 영역의 가운데(화면 맞춤과 같은 영역). 같은 폴더는 미끄러지고, 다른 폴더는 부모가 들어가며 시작 화면을 준다.
  const [quickmarkNotice, setQuickmarkNotice] = useState<QuickmarkNotice | null>(null);
  const quickmarkSeq = useRef(0);
  const notifyQuickmark = (kind: QuickmarkNotice["kind"], n: number, sub?: string, text?: string) =>
    setQuickmarkNotice({ kind, n, sub, text, seq: ++quickmarkSeq.current });
  const quickmarkArea = (): QuickmarkArea | null => {
    if (!size.w || !size.h) return null;
    return { width: size.w - RAIL_W - (panelShown ? Math.min(PANEL_W, size.w * 0.35) : 0), height: size.h };
  };
  // 공용 계산(quickmarks)은 영역이 0 에서 시작한다 — 왼쪽 막대 자리만큼 카메라를 옮겨 넘기고 받는다
  const quickmarkCenter = (camera: GraphView, area: QuickmarkArea) => centerOf({ ...camera, x: camera.x - RAIL_W }, area);
  const quickmarkCamera = (center: QuickmarkCenter, area: QuickmarkArea): GraphView => {
    const camera = cameraAt(center, area, clampGraphZoom);
    return { ...camera, x: camera.x + RAIL_W };
  };
  // 같은 폴더 이동 — 프레임마다 setView(휠·팬과 같은 길이라 좌표 계산이 늘 실제 화면을 본다). 다른 조작(휠·끌기·맞춤·줌 막대)이 화면을 바꾸면 그쪽이 이긴다.
  const quickmarkGlide = useRef<number | null>(null);
  const stopQuickmarkGlide = () => {
    if (quickmarkGlide.current === null) return;
    cancelAnimationFrame(quickmarkGlide.current);
    quickmarkGlide.current = null;
  };
  useEffect(() => () => { if (quickmarkGlide.current !== null) cancelAnimationFrame(quickmarkGlide.current); }, []); // 폴더를 떠나면(새로 그림) 멈춘다
  const glideViewTo = (to: GraphView) => {
    stopQuickmarkGlide();
    const from = shownRef.current;
    if (!from) { setView(to); return; }
    shownRef.current = from;
    setView(from); // 맞춤 상태(view 없음)여도 지금 화면에서 출발 — 맞춘 화면은 그릴 때마다 새 값이라 아래 '누가 바꿨나' 비교가 틀린다
    let last: GraphView = from;
    const start = performance.now();
    const step = (now: number) => {
      if (shownRef.current !== last) { quickmarkGlide.current = null; return; }
      const k = Math.min(1, (now - start) / QUICKMARK_GLIDE_MS), e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      last = k < 1 ? mixView(from, to, e) : to;
      shownRef.current = last;
      setView(last);
      quickmarkGlide.current = k < 1 ? requestAnimationFrame(step) : null;
    };
    quickmarkGlide.current = requestAnimationFrame(step);
  };
  // 다른 폴더 퀵마크로 들어왔다 — 판 크기를 잰 뒤 칠하기 전에 그 화면으로(한 번 알림). StrictMode 의 두 번 실행에도 같은 화면이다.
  const startNoticed = useRef<number | null>(null);
  const quickmarkStart = props.quickmarkStart;
  useLayoutEffect(() => {
    const area = quickmarkStart ? quickmarkArea() : null;
    if (!quickmarkStart || !area) return;
    setView(quickmarkCamera(quickmarkStart.center, area));
    if (startNoticed.current !== quickmarkStart.seq) {
      startNoticed.current = quickmarkStart.seq;
      notifyQuickmark("jump", quickmarkStart.n, quickmarkStart.sub);
    }
    props.onQuickmarkStarted?.(quickmarkStart.seq);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickmarkStart?.seq, size.w, size.h]);
  useQuickmarkKeys(
    () => !!props.quickmark && !tagging && boardShown(boxRef.current),
    ({ n, save }) => {
      const qm = props.quickmark;
      if (!qm || press.current || glideRef.current) return; // 끄는 중·배치가 미끄러지는 중 — 키만 먹고 쉰다(Codex 3차)
      const area = quickmarkArea(), current = shownRef.current;
      if (save) {
        if (!area || !current) return;
        if (!writeQuickmark(qm.scope, n, { at: qm.at, ...quickmarkCenter(current, area) })) { notifyQuickmark("warn", n, undefined, `Quickmark ${n} not saved`); return; }
        notifyQuickmark("set", n, dirSegments.length ? centerLabel : undefined);
        return;
      }
      const mark = readQuickmark(qm.scope, n);
      if (!mark) { notifyQuickmark("empty", n); return; }
      if (mark.at === qm.at) {
        if (area && current) {
          const to = quickmarkCamera(mark, area);
          if (!sameCamera(to, current)) glideViewTo(to);
        }
        notifyQuickmark("jump", n);
        return;
      }
      if (props.onQuickmarkFolder?.(n, mark) === "missing") notifyQuickmark("warn", n, undefined, `Quickmark ${n}: folder not found`);
    },
  );

  const finishGpuGlide = () => {
    if (!gpu) return;
    const glide = glideRef.current;
    if (glide) {
      cancelAnimationFrame(glide.raf); glide.anims.forEach(a => a.cancel()); glideRef.current = null; gpuRef.current?.requestFrame();
      // Keep the displayed camera when taking over an automatic fit.
      if (glide.fromView && lastShownRef.current) setView(lastShownRef.current);
      seenRef.current = layout; gpuRef.current?.paint(layout, new Set(), false);
      for (const node of boxRef.current?.querySelectorAll<HTMLElement>("[data-graph-card]") ?? []) {
        const point = layout.cards.get(node.dataset.graphCard!);
        if (point) { node.style.left = `${point.x - cardW / 2}px`; node.style.top = `${point.y - cardH / 2}px`; }
      }
    }
    gestureBase.current = layout;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest(".agv-panel, .agv-tagpop, .agv-groupbar, .agv-name-edit, .agv-zoom, .agv-open, .agv-mini, .scene-tool-rail, .scene-palette, .scene-draw-palette, .agv-notes-status")) return;
    stopQuickmarkGlide();
    if (notesRef.current?.press(e)) return;
    gestureBase.current = null;
    // 고른 노트는 남긴다 — Ctrl/Shift 누르기·범위(더하기), 고른 노트를 잡은 누름(노트층이 넘김), 고른 카드를 잡은 누름(같이 끌 수 있다, 누르기만이면 놓을 때 푼다)
    const noteEl = target.closest<HTMLElement>("[data-graph-note]"), pressedCard = eventCard(e);
    const keepNotes = e.ctrlKey || e.metaKey || e.shiftKey || !!noteEl || (!!pressedCard && picked.has(pressedCard));
    if (railTool === "select") { if (!keepNotes) notesRef.current?.clear(); breakChain(); }
    boxRef.current?.focus({ preventScroll: true });
    if (e.button === 1 || (e.button === 0 && railTool === "hand")) {
      e.preventDefault();
      const current = gpu ? lastShownRef.current : shown;
      if (!current) return;
      if (gpu) setView(current);
      press.current = { kind: "pan", id: e.pointerId, sx: e.clientX, sy: e.clientY, vx: current.x, vy: current.y };
    } else if (e.button === 0) {
      const cardId = eventCard(e);
      const anchorEl = target.closest<HTMLElement>("[data-graph-anchor]");
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const dots = alignHeld && dotMode();
      const targets = !alignHeld ? [] : dots ? dotIds() : alignTargets();
      if (noteEl && railTool === "select") {
        const world = toWorld(e.clientX, e.clientY);
        press.current = { kind: "notes", id: e.pointerId, noteId: noteEl.dataset.graphNote!, sx: e.clientX, sy: e.clientY, wx: world.x, wy: world.y,
          cards: [...picked].filter((cardId) => layout.cards.has(cardId)), moved: false };
      } else if (targets.length >= 2) {
        // 기준 = 누른 카드·점(대상이면), 아니면 누른 곳에서 가장 가까운 대상
        const world = toWorld(e.clientX, e.clientY), under = dots ? anchorEl?.dataset.graphAnchor : cardId;
        const at = dots ? layout.anchors : layout.cards;
        const far = (id: string) => { const p = at.get(id)!; return Math.hypot(p.x - world.x, p.y - world.y); };
        const ref = under && targets.includes(under) ? under : targets.reduce((best, id) => (far(id) < far(best) ? id : best));
        press.current = { kind: "align", id: e.pointerId, sx: e.clientX, sy: e.clientY, ref, targets, way: "", dots };
      } else if (target.closest("[data-graph-center]")) {
        press.current = { kind: "center", id: e.pointerId, sx: e.clientX, sy: e.clientY, additive };
      } else if (cardId) {
        const id = cardId, pos = (gpuRef.current?.read() ?? layout).cards.get(id);
        if (gpu) { overlayHeld.current = true; setOverlay(id); }
        if (!pos) return;
        const world = toWorld(e.clientX, e.clientY);
        // 고른 카드(2장 이상) 중 하나를 잡으면 고른 카드 전부를 같이 끈다(Jay 11-26 — 전에는 잡은 한 장만 움직였다). 고르지 않은 카드는 그 한 장만.
        const live = [...picked].filter((cardId) => layout.cards.has(cardId));
        // 고른 노트가 있으면 고른 카드 한 장이어도 같이 끈다(Jay 12-04)
        const notes = picked.has(id) && !!notesRef.current?.selection().length;
        const group = picked.has(id) && (live.length >= 2 || notes) ? live : null;
        const r = boxRef.current!.getBoundingClientRect();
        press.current = { kind: "card", id: e.pointerId, cardId: id, sx: e.clientX, sy: e.clientY, ox: world.x - pos.x, oy: world.y - pos.y,
          bx: pos.x, by: pos.y, moved: false, additive, group, notes, box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
      } else if (anchorEl) {
        const world = toWorld(e.clientX, e.clientY);
        press.current = { kind: "anchor", id: e.pointerId, anchorId: anchorEl.dataset.graphAnchor!, sx: e.clientX, sy: e.clientY, wx: world.x, wy: world.y, moved: false, additive };
      } else {
        const rect = boxRef.current!.getBoundingClientRect();
        press.current = { kind: "marquee", id: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX - rect.left, y: e.clientY - rect.top, additive, moved: false };
      }
    } else return;
    // 카드·점은 아직 잡지 않는다 — 잡으면 click·dblclick 의 대상이 판으로 바뀌어 '두 번 클릭 = 들어가기'를 못 받는다(끌기 시작할 때 잡는다)
    if (press.current && ["pan", "marquee", "align"].includes(press.current.kind)) e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    queueHover(e);
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    if (p.kind === "pan") {
      const current = shown;
      if (current) setView({ z: current.z, x: p.vx + e.clientX - p.sx, y: p.vy + e.clientY - p.sy });
    } else if (p.kind === "card" || p.kind === "anchor") {
      if (!p.moved && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_PX) return;
      const starting = !p.moved;
      if (starting) {
        finishGpuGlide();
        if (gpu && p.kind === "card") {
          const end = layout.cards.get(p.cardId);
          if (end) { p.ox += p.bx - end.x; p.oy += p.by - end.y; p.bx = end.x; p.by = end.y; }
        }
        e.currentTarget.setPointerCapture?.(e.pointerId); holdView();
      }
      p.moved = true;
      if (p.kind === "card" && props.onExportDrag && outsideBox(p.box, e.clientX, e.clientY)) {
        const items = exportItems(p.group ?? [p.cardId]);
        if (items.length) {
          // 판 밖 = 끌어내기(Jay 11-27 J1) — 끄는 상태를 여기서 비우고 카드는 제자리(고정 안 함). 원본 끌기가 마우스를 가져가 pointerup 이
          //  안 올 수 있다 — 남겨 두면 놓은 뒤 마우스를 움직일 때 카드가 따라온다(마우스 pointerId 는 늘 같다).
          press.current = null; gpuRef.current?.requestFrame();
          restorePaint(p.paint); // 직접 옮긴 카드·선을 제자리로
          if (p.notes) notesRef.current?.cancelMove(); // 노트는 판 밖으로 나가지 않는다 — 제자리
          setDrag(null);
          setGroupDrag(null);
          setDropOn(null);
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          gpuRef.current?.paint(layout, new Set(), false);
          overlayHeld.current = false;
          props.onExportDrag(items);
          return;
        }
      }
      // 끄는 상태는 시작할 때 한 번만(끄는 표시·판 밖 안내) — 자리는 바꾸지 않은 채로 세워 React 가 그린 자리와 직접 옮긴 자리가 다투지 않게.
      //  그 뒤 이동은 움직이는 것만 직접 옮긴다(이동마다 판 전체를 다시 그리던 것 — Jay 11-27 '끄는 중 끊김').
      const world = toWorld(e.clientX, e.clientY), paint = (p.paint ??= { saved: new Map(), dom: null });
      if (p.kind === "card" && groupMode) {
        // 그룹 알약 위에 올라섰나(놓으면 넣기·'그룹 없음'이면 빼기) — 끄는 카드가 알약을 덮으니 판 좌표로 잰다. 바뀔 때만 다시 그리고, 안내는 커서를 따라 직접 옮긴다
        const hit = dropAnchorAt(world.x, world.y), tipX = e.clientX - p.box.left + 16, tipY = e.clientY - p.box.top + 18;
        if (hit?.id !== p.dropOn) {
          p.dropOn = hit?.id;
          setDropOn(hit ? { id: hit.id, x: tipX, y: tipY, text: hit.kind === "none" ? t("놓으면 그룹에서 빼기") : t("놓으면 '{name}'에 넣기").replace("{name}", hit.label) } : null);
        } else if (hit && tipRef.current) { tipRef.current.style.left = `${tipX}px`; tipRef.current.style.top = `${tipY}px`; }
      }
      if (p.kind === "card" && p.group) {
        if (starting) setGroupDrag({ ids: p.group, dx: 0, dy: 0 });
        paintDrag(paint, previewOf(groupMoves(p.group, world.x - p.ox - p.bx, world.y - p.oy - p.by), {}), p.group, []);
        if (p.notes) notesRef.current?.paintMove(world.x - p.ox - p.bx, world.y - p.oy - p.by);
      } else if (p.kind === "card") {
        if (starting) setDrag({ id: p.cardId, x: p.bx, y: p.by });
        paintDrag(paint, { cards: new Map([[p.cardId, { x: world.x - p.ox, y: world.y - p.oy }]]), anchors: new Map(), boxes: [] }, [p.cardId], []);
      } else {
        if (starting) setAnchorDrag({ id: p.anchorId, dx: 0, dy: 0 });
        const members = [...layout.cards.keys()].filter((cardId) => home.get(cardId) === p.anchorId);
        paintDrag(paint, previewOf(null, { [p.anchorId]: { dx: world.x - p.wx, dy: world.y - p.wy } }), members, [p.anchorId]);
      }
    } else if (p.kind === "notes") {
      if (!p.moved && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_PX) return;
      const starting = !p.moved;
      if (starting) { finishGpuGlide(); e.currentTarget.setPointerCapture?.(e.pointerId); holdView(); }
      p.moved = true;
      const world = toWorld(e.clientX, e.clientY), dx = world.x - p.wx, dy = world.y - p.wy;
      if (p.cards.length) {
        if (starting) setGroupDrag({ ids: p.cards, dx: 0, dy: 0 });
        paintDrag((p.paint ??= { saved: new Map(), dom: null }), previewOf(groupMoves(p.cards, dx, dy), {}), p.cards, []);
      }
      notesRef.current?.paintMove(dx, dy);
    } else if (p.kind === "align") {
      // 방향은 끄는 동안 계속 바뀔 수 있다 — 가로·세로 중 많이 움직인 쪽, 그 부호. 바뀔 때만 다시 그린다.
      const way: AlignWay | "" = alignWayOf(e.clientX - p.sx, e.clientY - p.sy, ALIGN_PX) ?? "";
      if (way === p.way) return;
      p.way = way;
      if (way) { finishGpuGlide(); holdView(); }
      if (p.dots) {
        // 점은 크기가 제각각이라 가장 큰 점 크기로 줄 세운다 — 가운데가 한 줄에 맞고 간격이 고르다(크기대로면 윗변만 맞아 들쭉날쭉)
        const box = { w: Math.max(...p.targets.map((id) => dotSize(id).w)), h: Math.max(...p.targets.map((id) => dotSize(id).h)) };
        setAlignDots(way ? alignLine(p.ref, p.targets, layout.anchors, way, () => box) : null);
      } else setAlignDrag(way ? alignLine(p.ref, p.targets, layout.cards, way, () => ({ w: cardW, h: cardH })) : null);
    } else if (p.kind === "marquee") {
      if (!p.moved && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_PX) return;
      p.moved = true;
      const rect = boxRef.current!.getBoundingClientRect();
      setMarquee({ x0: p.x, y0: p.y, x1: e.clientX - rect.left, y1: e.clientY - rect.top });
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    overlayHeld.current = false;
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    press.current = null; gpuRef.current?.requestFrame();
    if (p.kind === "card") {
      // 자리는 놓는 순간의 마우스로 정한다 — 끄는 상태(drag·groupDrag)는 마지막 이동을 아직 안 그렸을 수 있다. 빠르게 끌면 그 그림보다
      //  놓기가 먼저 와서 덜 간 자리에 고정되거나, 상태가 비어 '누르기'로 처리돼 고정 없이 끄는 자리만 남았다(Jay 11-27). 끌기 여부는 누르기 기록으로.
      const world = toWorld(e.clientX, e.clientY);
      if (p.dropOn) setDropOn(null);
      // 넣을 그룹도 놓는 순간의 자리로 다시 잰다 — 마지막 이동 때 올라섰던 알약을 벗어나 놓았는데 그 그룹으로 들어가지 않게
      const dropTo = p.moved && groupMode ? dropAnchorAt(world.x, world.y)?.id : undefined;
      if (dropTo) {
        // 그룹 알약에 놓았다 = 넣기('그룹 없음'이면 빼기, Jay 12-04 ⑯-2) — 놓은 자리에서 새 송이로 미끄러진다. 같이 끈 노트는 제자리
        const ids = p.group ?? [p.cardId], dx = world.x - p.ox - p.bx, dy = world.y - p.oy - p.by;
        seenRef.current = previewOf(groupMoves(ids, dx, dy), {});
        restorePaint(p.paint);
        setDrag(null);
        setGroupDrag(null);
        if (p.notes) notesRef.current?.cancelMove();
        dropIntoGroup(ids, dropTo === NONE_ANCHOR_ID ? null : dropTo.slice(4));
        return;
      }
      if (p.moved && p.group) {
        // 같이 끈 카드는 모두 그 자리에 고정 — 되돌리기 한 칸
        const ids = p.group, dx = world.x - p.ox - p.bx, dy = world.y - p.oy - p.by;
        // 미끄러지기의 '보이던 자리'를 놓은 자리로 — 끄는 동안은 다시 그리지 않아 옛 자리가 남아 있다(놓자마자 옛 자리에서 다시 미끄러져 오지 않게)
        seenRef.current = previewOf(groupMoves(ids, dx, dy), {});
        restorePaint(p.paint); // 직접 옮긴 값을 걷고 — 곧바로 아래 상태로 React 가 놓은 자리를 그린다(그 사이 화면 칠하기 없음)
        setGroupDrag(null);
        // 같이 끈 노트도 같은 이음 이름으로 저장 — remember 가 1초 안의 같은 이름을 한 칸으로 묶는다(되돌리기 한 번에 카드·노트 모두)
        const chain = p.notes ? `group-move:${Date.now()}` : null;
        remember(chain);
        pinMoved(ids, dx, dy);
        if (chain) notesRef.current?.commitMove(dx, dy, chain);
        return;
      }
      if (p.moved) {
        // 옮긴 카드는 그 자리에 고정 — 다른 카드는 그것을 피해 다시 놓인다(다시 열어도 같은 모양)
        const at = { x: world.x - p.ox, y: world.y - p.oy };
        seenRef.current = { ...shownLayout, cards: new Map(shownLayout.cards).set(p.cardId, at) };
        restorePaint(p.paint);
        remember();
        setPins((prev) => ({ ...prev, [p.cardId]: cardRef(p.cardId, at) }));
        setDrag(null);
        return;
      }
      setFocusCard(p.cardId);
      if (!p.additive) notesRef.current?.clear(); // 누르기만 = 그 카드 하나만(눌렀을 때 남겨 둔 노트 고름도 푼다)
      setPicked((prev) => {
        if (!p.additive) return new Set([p.cardId]);
        const next = new Set(prev);
        if (next.has(p.cardId)) next.delete(p.cardId); else next.add(p.cardId);
        return next;
      });
    } else if (p.kind === "notes") {
      if (!p.moved) { notesRef.current?.only(p.noteId); return; } // 누르기만 = 그 노트 하나만(카드 고름도 푼다 — 캔버스와 같음)
      const world = toWorld(e.clientX, e.clientY), dx = world.x - p.wx, dy = world.y - p.wy, chain = `group-move:${Date.now()}`;
      if (p.cards.length) {
        seenRef.current = previewOf(groupMoves(p.cards, dx, dy), {});
        restorePaint(p.paint);
        setGroupDrag(null);
      }
      remember(chain); // 카드 고정과 노트 저장이 한 칸(위 카드 끌기와 같음)
      if (p.cards.length) pinMoved(p.cards, dx, dy);
      notesRef.current?.commitMove(dx, dy, chain);
    } else if (p.kind === "anchor") {
      if (!p.moved) {
        // 누르기 = 그 점 하나만(혼자 골라져 있으면 풀기) · Ctrl/Shift 누르기 = 더하기/빼기(카드 고르기와 같다)
        if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_PX) setSelected((prev) => p.additive
          ? (prev.includes(p.anchorId) ? prev.filter((id) => id !== p.anchorId) : [...prev, p.anchorId])
          : (prev.length === 1 && prev[0] === p.anchorId ? [] : [p.anchorId]));
        return;
      }
      // 점과 같이 끌려온 카드도 보이는 그 자리에 고정한다(카드를 끌어 놓을 때와 같다). 고정하지 않으면 배치를 다시 돌 때 키워드가 여럿인
      //  카드가 다른 키워드 쪽으로 끌려가 놓자마자 튀었다(격리 실측 11-26: CH 에서 평균 204px·최대 453px). 나머지 카드만 다시 놓인다.
      //  자리는 카드처럼 놓는 순간의 마우스로(anchorDrag 는 마지막 이동을 아직 안 그렸을 수 있다 — Jay 11-27).
      const base = gestureBase.current ?? layout;
      const world = toWorld(e.clientX, e.clientY), id = p.anchorId, dx = world.x - p.wx, dy = world.y - p.wy, at = base.anchors.get(id);
      if (at && (dx || dy)) seenRef.current = previewOf(null, { [id]: { dx, dy } }); // 놓자마자 옛 자리에서 다시 미끄러져 오지 않게(카드와 같다)
      restorePaint(p.paint);
      setAnchorDrag(null);
      if (!at || (!dx && !dy)) return;
      remember();
      const to = { x: at.x + dx, y: at.y + dy };
      setAnchorPins((prev) => ({ ...prev, [pinPrefix + id]: dotRef(to) }));
      setPins((prev) => {
        const next = { ...prev };
        for (const [cardId, point] of base.cards) if (home.get(cardId) === id) next[cardId] = cardRef(cardId, { x: point.x + dx, y: point.y + dy }, to);
        return next;
      });
    } else if (p.kind === "center") {
      // 가운데 누르기 = 키워드·태그만 또렷하게(다시 누르기 = 풀기) · Ctrl/Shift = 고른 점에 더하기/빼기 — 키워드 누르기와 같은 규칙
      if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) >= DRAG_PX) return;
      setSelected((prev) => p.additive
        ? (prev.includes(CENTER_ID) ? prev.filter((id) => id !== CENTER_ID) : [...prev, CENTER_ID])
        : (prev.length === 1 && prev[0] === CENTER_ID ? [] : [CENTER_ID]));
    } else if (p.kind === "align") {
      // 줄 세운 자리에 고정(카드 끌기와 같다) — Ctrl+Z 로 되돌린다. 점이면 점 자리를 고정
      const placed = p.dots ? alignDots : alignDrag;
      setAlignDrag(null);
      setAlignDots(null);
      if (!placed) return;
      if (p.dots) { placeDots(placed); return; }
      remember();
      setPins((prev) => ({ ...prev, ...cardsRef(placed) }));
    } else if (p.kind === "marquee") {
      setMarquee(null);
      if (!p.moved) { // 빈 곳 클릭 = 풀기
        setSelected([]);
        if (!p.additive) setPicked(new Set());
        return;
      }
      const current = shown;
      if (!current) return;
      const rect = boxRef.current!.getBoundingClientRect();
      const x1 = e.clientX - rect.left, y1 = e.clientY - rect.top;
      const [ax, bx] = [Math.min(p.x, x1), Math.max(p.x, x1)], [ay, by] = [Math.min(p.y, y1), Math.max(p.y, y1)];
      const hit = model.cards.filter((c) => {
        const pos = (gpuRef.current?.read() ?? layout).cards.get(c.id);
        if (!pos) return false;
        // 칸이 아니라 보이는 카드 틀로 — Masonry·Square 폴더 카드는 칸보다 작다(Codex 12-09 ②)
        const frame = cardFrame(c.kind, cardShape, cardW, cardH, coverRatioOf(project, c));
        const cx = current.x + pos.x * current.z, cy = current.y + pos.y * current.z, hw = frame.w * current.z / 2, hh = frame.h * current.z / 2;
        return cx + hw >= ax && cx - hw <= bx && cy + hh + (gpu && c.kind === "file" && meta[c.id]?.color ? 14 * current.z : 0) >= ay && cy - hh <= by;
      }).map((c) => c.id);
      setPicked((prev) => new Set([...(p.additive ? prev : []), ...hit]));
      if (hit.length) setFocusCard(hit[hit.length - 1]);
      // 노트도 같은 범위로(Jay 12-04) — 월드 좌표로 넘긴다
      notesRef.current?.pick({ x0: (ax - current.x) / current.z, y0: (ay - current.y) / current.z, x1: (bx - current.x) / current.z, y1: (by - current.y) / current.z }, p.additive);
    }
  };

  const cancelPress = () => {
    const p = press.current;
    if (p?.kind === "card" || p?.kind === "anchor" || p?.kind === "notes") restorePaint(p.paint);
    if (p && boxRef.current?.hasPointerCapture?.(p.id)) boxRef.current.releasePointerCapture(p.id);
    notesRef.current?.cancelMove(); press.current = null; gpuRef.current?.requestFrame(); gestureBase.current = null; overlayHeld.current = false;
    if (!glideRef.current) gpuRef.current?.paint(layout, new Set(), false);
    setDrag(null); setGroupDrag(null); setAnchorDrag(null); setDropOn(null); setAlignDrag(null); setAlignDots(null); setMarquee(null);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-graph-anchor]")?.dataset.graphAnchor;
    if (groupMode && anchor?.startsWith("grp:")) { groupCalls.startRename(anchor.slice(4)); return; } // 그룹 알약 두 번 클릭 = 이름 고치기
    const cardId = eventCard(e);
    const card = model.cards.find((c) => c.id === cardId);
    if (!card) return;
    if (card.kind === "folder") props.onEnter(card.group.folder.path);
    else props.onPreview(card.file);
  };

  // 카드 오른쪽 누르기 = 그 카드를 고르고 그 자리에 목록 메뉴(Jay 11-27 J4 — 격자 카드 단추 ⓘ·📋·📂·⤓ 를 모은 것, 크게 보기 우클릭 메뉴 모양).
  //  파일 = 크게 보기·정보·원본 복사(고른 파일 전부)·원본 위치 열기·다운로드, 폴더 = 들어가기·원본 위치 열기. 원본 위치는 이 PC 앱에서만. 점·빈 곳은 브라우저 메뉴.
  const [cardMenu, setCardMenu] = useState<{ card: GraphCard; copy: string[]; x: number; y: number } | null>(null);
  overlayBlocked.current = !!tagging || !!renaming || !!cardMenu;
  const cardMenuRef = useRef<HTMLDivElement>(null);
  const closeCardMenu = (refocus: boolean) => {
    setCardMenu(null);
    if (refocus) boxRef.current?.focus({ preventScroll: true }); // 초점을 그래프로 — 안 그러면 body 로 빠져 그래프 단축키가 안 듣는다
  };
  useEscapeClose(() => closeCardMenu(true), !!cardMenu, true, true);
  useOutsideMouseDown(cardMenuRef, () => closeCardMenu(false), !!cardMenu, undefined, true);
  const onContextMenu = (e: React.MouseEvent) => {
    const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-graph-anchor]")?.dataset.graphAnchor;
    if (groupMode && anchor?.startsWith("grp:")) { // 그룹 알약 우클릭 = 그 그룹을 고르고 위 막대(누르기와 같다)
      e.preventDefault(); notesRef.current?.finish(); setTagging(null); setCardMenu(null);
      setSelected([anchor]); return;
    }
    const cardId = eventCard(e);
    const card = model.cards.find((c) => c.id === cardId);
    if (!card) return;
    if (gpu) setOverlay(card.id);
    e.preventDefault();
    const group = picked.has(card.id) ? [...picked] : [card.id];
    if (!picked.has(card.id)) setPicked(new Set([card.id]));
    setFocusCard(card.id);
    setCardMenu({ card, copy: exportItems(group).map((item) => item.path), x: e.clientX, y: e.clientY });
  };

  // 키 — Esc = 태그 입력 닫기 → 고른 점 풀기 → 고른 카드 풀기 · # = 고른 카드에 태그 · Ctrl+Z = 되돌리기 · Ctrl+Shift+Z·Ctrl+Y = 다시 하기 ·
  //  A 누르고 있기 = 끌어서 줄 맞추기(뗄 때는 아래 keyup)
  const onKey = (e: KeyboardEvent) => {
    // Ctrl+A 는 앱의 글자 긁기 막이(keyGate usePageSelectAllGuard)가 늘 preventDefault 한다 — 노트가 먹는 때(편집·부분 선택)는 blocksKeys 가 막는다
    if ((e.defaultPrevented && !isSelectAllKey(e)) || (notesRef.current?.blocksKeys() && !isUndoKey(e))) return;
    if (isTypingTarget(e.target) || e.isComposing || backgroundKeysBlocked()) return;
    if (isAlignKey(e)) {
      if (!alignHeld) setAlignHeld(true);
      e.preventDefault();
    } else if (isSelectAllKey(e)) {
      const all = model.cards.map((c) => c.id);
      if (!all.length) return;
      e.preventDefault();
      markKeyHandled(e);
      setPicked(new Set(all));
      setFocusCard((prev) => (prev && all.includes(prev) ? prev : all[all.length - 1]));
    } else if (isDiveKey(e, "i")) {
      // 고른 카드 = 마지막에 누른 카드(고른 것 중), 한 장만 골랐으면 그것
      const id = focusCard && picked.has(focusCard) ? focusCard : picked.size === 1 ? [...picked][0] : null;
      const card = id ? model.cards.find((c) => c.id === id) : undefined;
      if (!card || e.repeat) return;
      e.preventDefault();
      markKeyHandled(e);
      if (card.kind === "folder") props.onEnter(card.group.folder.path);
      else props.onPreview(card.file);
    } else if (isDiveKey(e, "u")) {
      if (!dirSegments.length || e.repeat) return;
      e.preventDefault();
      markKeyHandled(e);
      props.onEnter(dirSegments.slice(0, -1).join("/"));
    } else if (matchShortcut(e, "boardArrange")) { // 자동 정렬(기본 H — 캔버스와 같은 지정) = 고른 것 둘레로(가운데를 골랐으면 점들을 가운데 둘레로)
      if (e.repeat || press.current) return;
      const dots = dotMode() ? arrangeDots() : null, placed = dots ? null : arrangeAround();
      if (!dots && !placed) return;
      e.preventDefault();
      markKeyHandled(e);
      if (dots) { placeDots(dots); return; }
      remember();
      setPins((prev) => ({ ...prev, ...cardsRef(placed!) }));
    } else if (isUndoKey(e)) {
      const redo = e.key.toLowerCase() === "y" || e.shiftKey;
      if (press.current || !travel(redo)) return; // 끄는 중이거나 되살릴 것이 없으면 둔다
      e.preventDefault();
      markKeyHandled(e);
    } else if (e.key === "Escape") {
      if (isKeyHandled(e)) return;
      if (railTool !== "select") setRailTool("select"); // 캔버스처럼 Esc 는 먼저 손 → 선택
      else if (tagging) setTagging(null);
      else if (liveSelected.length || centerOn) setSelected([]);
      else if (picked.size) setPicked(new Set());
      else return;
      markKeyHandled(e);
      e.preventDefault();
    } else if (e.key === "#") {
      const ids = [...picked].filter((id) => model.cards.some((c) => c.id === id));
      if (!ids.length) return;
      e.preventDefault();
      markKeyHandled(e);
      const focus = focusCard && ids.includes(focusCard) ? focusCard : ids[ids.length - 1];
      setTagging({ focus, others: ids.filter((id) => id !== focus) });
    } else if (isMarkKey(e)) {
      // 격자와 같다 — 고른 파일 카드에 바로 저장되고 카드에 바로 보인다. 폴더 카드는 격자처럼 뺀다. 누르고 있어도 한 번만(D 가 껐다 켰다 하지 않게)
      const files = [...picked].filter((id) => model.cards.some((c) => c.id === id && c.kind === "file"));
      if (!files.length) return;
      e.preventDefault();
      markKeyHandled(e);
      if (e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === "d") props.onToggleDisabled?.(files);
      else if (k === "s") props.onSource?.(files);
      else if (k === "c") props.onComment?.(focusCard && files.includes(focusCard) ? focusCard : files[files.length - 1]);
      else props.onColor?.(files, ASSET_COLOR_BY_KEY[k]);
    }
  };
  useLooseKeys(boxRef, onKey, (e) => e.key === "Escape" || isUndoKey(e) || isGraphActionKey(e));
  // A 를 뗐다·창을 떠났다(떠난 사이에 뗀 키는 keyup 이 오지 않는다) — 초점이 어디에 있든 window 에서 받는다
  useEffect(() => {
    const up = (e: KeyboardEvent) => { if (e.key === "a" || e.key === "A" || e.code === "KeyA") setAlignHeld(false); };
    const leave = () => setAlignHeld(false);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", leave);
    return () => { window.removeEventListener("keyup", up); window.removeEventListener("blur", leave); };
  }, []);

  const resetAll = useCallback(() => {
    remember(); // 기본값으로 되돌린 것도 Ctrl+Z 로 되살린다(조절판 값·옮긴 자리)
    applySettings((prev) => ({ ...DEFAULT_GRAPH_SETTINGS, sections: { ...DEFAULT_GRAPH_SETTINGS.sections }, mapOpen: prev.mapOpen }));
    setPins({}); setAnchorPins({}); setSelected([]); setView(null);
    savePlace(EMPTY_GRAPH_PLACE);
  }, [savePlace, remember, applySettings]);

  if (tooMany) {
    return <div className="agv agv-empty" ref={boxRef}>
      <div className="agv-empty-card">
        {t("카드 {n}장 — 그래프는 {max}장까지 그립니다. 폴더로 들어가거나 필터·검색으로 줄이세요.").replace("{n}", String(cards.length)).replace("{max}", String(GRAPH_DOM_MAX_CARDS))}
        <p>{gpuFailure ? `${t("GPU로 그리지 못했습니다 — 400장까지만 그립니다")} (${gpuFailure})`
          : t("설정 ▸ 화면 'GPU 모드'를 켜면 모두 그립니다")}</p>
      </div>
      <QuickmarkToast notice={quickmarkNotice} />
    </div>;
  }

  const labelsOn = settings.textOn; // 켜면 확대와 상관없이 늘 보인다(11-26 — 전에는 '텍스트 표시 시작점'으로 멀리서 숨겼다)
  const anchorCount = model.anchors.filter((a) => a.id !== NONE_ANCHOR_ID).length;
  const tagFocusPos = tagging ? cardPos(tagging.focus) : null;
  // 카드를 끄는 동안 — 판 밖으로 끌면 끌어내기라는 안내(Jay 11-27). 끌어낼 수 있으면 판 테두리 라임
  const movingIds = groupDrag?.ids ?? (drag ? [drag.id] : null);
  const exportCount = movingIds ? exportItems(movingIds).length : 0;
  const exportable = !!props.onExportDrag && exportCount > 0;
  // 고른 그룹 알약(하나만) 위 막대 — 알약을 끄는 동안은 숨긴다
  const barId = groupMode && liveSelected.length === 1 && liveSelected[0].startsWith("grp:") && anchorDrag?.id !== liveSelected[0] ? liveSelected[0] : null;
  const barGroup = barId ? groups.find((group) => `grp:${group.id}` === barId) : undefined;
  const barAt = barId ? shownLayout.anchors.get(barId) : undefined, barAnchor = barId ? anchorById.get(barId) : undefined;
  const menuRows: { key: string; label: string; icon: ReactNode; kbd?: string; run: () => void; resolve?: boolean }[] = [];
  if (cardMenu) {
    const { card, copy, x, y } = cardMenu;
    if (card.kind === "folder") menuRows.push({ key: "enter", label: t("들어가기"), icon: MENU_ICON.open, kbd: "I", run: () => props.onEnter(card.group.folder.path) });
    else {
      const file = card.file, { onInfo, onCopyFiles } = props;
      menuRows.push({ key: "preview", label: t("크게 보기"), icon: MENU_ICON.open, kbd: "I", run: () => props.onPreview(file) });
      if (onInfo) menuRows.push({ key: "info", label: t("정보"), icon: MENU_ICON.info, run: () => onInfo(file, x, y) });
      if (onCopyFiles && copy.length) menuRows.push({ key: "copy", label: copy.length > 1 ? t("원본 복사 · {n}장").replace("{n}", String(copy.length)) : t("원본 복사"),
        icon: MENU_ICON.copy, kbd: t("붙이기 Ctrl+V"), run: () => onCopyFiles(copy) });
    }
    if (canOpenFolder()) menuRows.push({ key: "reveal", label: t("원본 위치 열기"), icon: MENU_ICON.folder, run: () => { api.revealAsset(project, card.id).catch(reportSourceLocationError); } });
    if (card.kind === "file") menuRows.push({ key: "download", label: t("다운로드"), icon: MENU_ICON.download, run: () => { void downloadOne(api.assetFileUrl(project, card.file.path), card.file.name); } });
    const { onResolveFiles } = props; // ◆ 다빈치로 보내기(Jay 12-14) — 원본 복사와 같은 묶음
    if (card.kind === "file" && onResolveFiles && copy.length) menuRows.push({ key: "resolve", resolve: true, icon: CARD_MENU_ICON.resolve,
      label: copy.length > 1 ? t("다빈치로 보내기 · {n}장").replace("{n}", String(copy.length)) : t("다빈치로 보내기"), run: () => onResolveFiles(copy) });
  }
  return (
    <div className={"agv" + (!cards.length && !notesEnabled ? " agv-empty" : "") + (labelsOn ? "" : " agv-nolabel") + (settings.nameOn ? "" : " agv-noname") + (fit === "contain" ? " agv-contain" : "") + (alignHeld ? " agv-align" : "") + (movingIds && exportable ? " agv-export" : "") + (railTool === "hand" ? " agv-hand" : "")} ref={boxRef} tabIndex={0}
      style={{ "--agv-text": textSize } as CSSProperties}
      onPointerDownCapture={e => { const id = (e.target as Element).closest<HTMLElement>("[data-graph-card]")?.dataset.graphCard;
        if (gpu && id) { overlayHeld.current = true; setOverlay(id); } }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={cancelPress}
      onPointerLeave={() => { cancelAnimationFrame(hoverFrame.current); if (!overlayHeld.current && !overlayBlocked.current && !press.current && !document.activeElement?.closest("[data-graph-card]")) setOverlay(null); }}
      onDoubleClick={onDoubleClick} onContextMenu={onContextMenu} onKeyDown={(e) => onKey(e.nativeEvent)} onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
      onDragEnter={onFileOver} onDragOver={onFileOver} onDrop={onFileDrop}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFileDrop(null); }}
      aria-label={t("어셋 그래프")}>
      {/* 점 격자 — 바탕색 그대로 그 위에, 간격 22px × 배율·화면 이동만큼 한 칸 안에서 민다(Jay 12-02 — 캔버스와 같음) */}
      <div className="agv-grid" aria-hidden="true" style={shown ? { backgroundSize: `${GRID_PX * shown.z}px ${GRID_PX * shown.z}px`,
        transform: `translate(${gridShift(shown.x, GRID_PX * shown.z)}px, ${gridShift(shown.y, GRID_PX * shown.z)}px)` } : undefined} />
      {!cards.length && !notesEnabled && <div className="agv-empty-card">{t("이 폴더에 보이는 카드가 없습니다.")}</div>}
      {gpu && Gpu && shown && <Gpu sceneId={JSON.stringify([project, place])} input={gpuInput} layoutResult={layout}
        view={shown} width={size.w} height={size.h} hidden={gpuHidden} dragging={gpuDragging} handle={gpuRef} displayLayout={displayLayout}
        interacting={() => !!press.current || !!glideRef.current}
        onFailure={reason => { cancelPress(); setGpuFailure(reason); }} onUndrawable={onGpuUndrawable} onSize={onGpuSize} />}
      {fileDrop && <div className={fileDrop.folder === undefined ? "agv-file-drop-ghost" : "agv-file-drop-hint"}
        style={{ left: fileDrop.x + 12, top: fileDrop.y + 12 }} role="status">
        {fileDrop.folder === undefined
          ? (fileDrop.count === null ? t("여기에 넣기") : t("여기에 {n}개 / 지금 폴더 {folder}").replace("{n}", String(fileDrop.count)).replace("{folder}", fileDrop.name))
          : (fileDrop.count === null ? t("{folder}에 넣기") : t("{folder}에 넣기 · {n}개")).replace("{folder}", fileDrop.name).replace("{n}", String(fileDrop.count))}
      </div>}
      {shown && (
        <div className="agv-world" style={{ transform: viewTransform(shown) }}>{cards.length || notesEnabled ? world : null}
          {notesEnabled && <GraphNotesLayer key={`${account}:${notesKey}`} ref={notesRef} data={notes} session={notesSession} disabled={notesDisabled} reset={notesState.reset}
            tool={railTool} drawSettings={drawSettings} memoColor={memoColor} onTool={chooseTool} onChange={changeNotes}
            onSelect={selectNote} onBounds={onNoteBounds} toWorld={noteToWorld} zoom={noteZoom} onBreakChain={breakChain} isGraphKey={isGraphActionKey}
            board={boxRef} camera={noteCamera} grouped={notesGrouped} />}
        </div>
      )}
      {/* 캔버스와 같은 왼쪽 도구 막대 — 노트(그리기·메모·제목·표)·페이지·노드 추가는 숨김, 선택·손·되돌리기·다시 4단추(설계 v3 §5) */}
      <SceneToolRail tool={railTool} notes={notesEnabled} notesDisabled={notesDisabled} page={false} label={t("그래프 도구")}
        onTool={chooseTool} drawSettings={drawSettings} onDrawSettings={value => { setDrawSettings(value); try { localStorage.setItem(STORAGE_KEYS.sceneDrawSettings, JSON.stringify(value)); } catch { /* optional preference */ } }}
        memoColor={memoColor} onMemoColor={value => { setMemoColor(value); try { localStorage.setItem(STORAGE_KEYS.sceneMemoColor, value); } catch { /* optional preference */ } }}
        onUndo={() => { if (!press.current) travel(); }}
        onRedo={() => { if (!press.current) travel(true); }} />
      {barGroup && barAt && barAnchor && shown && <GraphGroupBar key={barGroup.id} group={barGroup} renaming={renameLive === barAnchor.id} ops={groupCalls}
        left={shown.x + barAt.x * shown.z} top={shown.y + (barAt.y - anchorSize(barAnchor.label, barAnchor.kind, barAnchor.count, textSize).h / 2) * shown.z - 8} />}
      {dropOn && <div ref={tipRef} className="agv-droptip" style={{ left: dropOn.x, top: dropOn.y }}>{dropOn.text}</div>}
      {groupNotice && <div key={groupNotice.seq} className="agv-restore agv-group-notice" role="status">{groupNotice.text}</div>}
      {notesEnabled && (notesState.error || notesState.corrupt || notesState.overLimit) && <div className="agv-notes-status" role="status" onPointerDown={event => event.stopPropagation()}>
        {t(notesState.corrupt ? "캔버스 노트를 읽을 수 없어 편집을 잠갔습니다" : notesState.error === "revision" ? "다른 창에서 이 판이 바뀌었습니다"
          : notesState.error === "account" ? "계정이 바뀌어 캔버스 노트 저장을 멈췄습니다" : notesState.error === "restore" ? "복원된 자료와 달라 캔버스 노트 저장을 멈췄습니다"
          : notesState.error ? "캔버스 노트를 저장하지 못했습니다. 이 창에 초안을 보관하고 있습니다" : "캔버스 노트가 저장 한도를 넘었습니다. 내용을 줄여 주세요")}
        {notesState.error === "network" && <button onClick={notesSession.retry}>{t("다시")}</button>}
        {notesState.error === "revision" && <>
          <button disabled={notesState.corrupt} onClick={notesSession.overwrite}>{t("이 창 것으로 덮기")}</button>
          <button onClick={notesSession.reload}>{t("다른 창 것 불러오기")}</button>
        </>}
      </div>}
      <QuickmarkToast notice={quickmarkNotice} />
      {marquee && <div className="agv-marquee" style={{ left: Math.min(marquee.x0, marquee.x1), top: Math.min(marquee.y0, marquee.y1),
        width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0) }} />}
      {hint && <div className="agv-restore">⟲ {t("마지막으로 본 그대로 열림")}{liveSelected.length || centerOn ? <> · <b>{[...(centerOn ? [centerLabel] : []), ...liveSelected.map((id) => anchorById.get(id)!.label)].join(", ")}</b></> : null}</div>}
      {movingIds && <div className="agv-restore agv-drag-hint">
        {!props.onExportDrag ? t("이 창에서는 그래프 밖으로 끌어낼 수 없습니다 — 격자 보기에서 끌어 주세요")
          : !exportCount ? t("폴더 카드는 끌어낼 수 없습니다 — 폴더로 들어가 파일을 끌어 주세요")
          : <>{t("밖으로 끌어 놓으면 캔버스·프롬프트·바탕화면으로")} <b>{t("원본 복사 · 파일 {n}장").replace("{n}", String(exportCount))}</b></>}
      </div>}
      {tagging && tagFocusPos && shown && (
        <div className="agv-tagpop" style={{ left: shown.x + tagFocusPos.x * shown.z - 115, top: shown.y + (tagFocusPos.y + cardH / 2) * shown.z + 10 }}
          onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <TagEditor
            tags={meta[tagging.focus]?.tags ?? []}
            onChange={(next, previous) => props.onSetTags(tagging.focus, next, previous)}
            onBulkAdd={tagging.others.length ? (names) => props.onAddTags(tagging.others, names) : undefined}
            onBulkRemove={tagging.others.length ? (names) => props.onRemoveTags(tagging.others, names) : undefined}
            selectedCount={tagging.others.length + 1}
            onClose={() => setTagging(null)}
            resetSignal={tagResetSignal}
          />
        </div>
      )}
      <div className="agv-stat">
        {t("카드")} {cards.length} · {t(settings.groupBy === "group" ? "그룹" : isTag ? "태그" : "키워드")} {anchorCount} · {t("이음")} {model.links.length}
        {picked.size ? <> · {t("고름")} {picked.size} — <b>#</b> {t("태그")}</> : null}
      </div>
      {/* 줌 막대 [− 배율 + | 맞춤 지도] + 같은 넓이의 지도(바로 위) — 캔버스 줌 막대와 같은 모양·규칙(Jay 12-02). 누름은 판(고르기·이동)으로 보내지 않고
          초점도 옮기지 않는다(판 단축키가 그대로 듣게). 지도가 닫혀 있으면 평소 작게·흐리게, 마우스·초점·지도 열림이면 또렷(CSS) */}
      <div className={"agv-zoom" + (settings.mapOpen ? " open" : "")} onMouseDown={(e) => e.preventDefault()}>
        {mapGeo && <div className="agv-map" style={{ height: MAP_H }} title={t("지도 — 누르거나 끌어 이동")}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            const el = e.currentTarget, rect = el.getBoundingClientRect(), k = el.offsetWidth ? rect.width / el.offsetWidth : 1;
            startMapPress({ left: rect.left + el.clientLeft * k, top: rect.top + el.clientTop * k, k });
            el.setPointerCapture?.(e.pointerId);
            mapGo(e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (!mapPress.current) return;
            if (!(e.buttons & 1)) { endMapPress.current(); return; } // 왼쪽 단추를 뗀 채 들어온 움직임 = 끝난 누름
            e.stopPropagation(); mapGo(e.clientX, e.clientY);
          }}
          onPointerUp={(e) => { e.stopPropagation(); endMapPress.current(); }}
          onPointerCancel={() => endMapPress.current()}>
          {mapItems}
          {mapView && <span className="agv-map-view" style={{ transform: `translate(${mapView.x}px, ${mapView.y}px)`, width: mapView.w, height: mapView.h }} />}
        </div>}
        <div className="agv-zoombar">
          <button type="button" title={t("축소")} aria-label={t("축소")} onClick={() => zoomStep(-1)}><StepIcon size={12} stroke={2.4} /></button>
          <span className="agv-zoompct">{Math.round((shown?.z ?? 1) * 100)}%</span>
          <button type="button" title={t("확대")} aria-label={t("확대")} onClick={() => zoomStep(1)}><StepIcon plus size={12} stroke={2.4} /></button>
          <span className="agv-zoomsep" />
          <button type="button" className="agv-fit" title={t("화면에 맞추기")} aria-label={t("화면에 맞추기")} onClick={() => setView(null)}><FrameCornersIcon /></button>
          <button type="button" className="agv-maptoggle" title={t(settings.mapOpen ? "지도 닫기" : "지도 열기")} aria-label={t(settings.mapOpen ? "지도 닫기" : "지도 열기")}
            aria-pressed={settings.mapOpen} onClick={() => { endMapPress.current(); setSettings({ mapOpen: !settings.mapOpen }); }}><MapIcon /></button>
        </div>
      </div>
      {settings.panelOpen
        ? (settings.panelMini
          ? <GraphMiniBar forceOn={settings.forceOn} t={t}
              onOpen={(only) => setSettings({ panelMini: false, sections: { connect: !only || only === "connect", display: !only || only === "display", force: !only || only === "force" } })} />
          : <GraphPanel settings={settings} setSettings={setSettings} onReset={resetAll} onSliderPress={breakChain} hasFolders={hasFolders} groupsEnabled={groupsEnabled} groupBlock={groupBlock} t={t} />)
        : <button type="button" className="agv-open" title={t("그래프 조절판")} onClick={() => setSettings({ panelOpen: true, panelMini: false })}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="3.2" /><path d="M12 2.5v2.2M12 19.3v2.2M21.5 12h-2.2M4.7 12H2.5M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6M18.7 18.7l-1.6-1.6M6.9 6.9L5.3 5.3" /></svg>
          </button>}
      {cardMenu && createPortal(
        <div ref={cardMenuRef} className="preview-menu agv-card-menu card-menu" role="menu"
          style={clampMenuPosition(cardMenu.x, cardMenu.y, window.innerWidth, window.innerHeight, CARD_MENU_W, 46 + menuRows.length * CARD_MENU_ROW_H + 9)}
          // 포털이라도 React 이벤트는 그래프 판으로 올라간다 — 단추를 누르면 판이 초점을 가져가 메뉴가 '초점이 밖으로'로 닫혀 클릭이 안 됐다(격리 크롬 실측)
          onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
          <div className="folder-ctx-name" title={cardMenu.card.id}>
            {cardMenu.card.kind === "folder" ? cardMenu.card.name : cardMenu.card.file.name}
            {cardMenu.card.kind === "file" && cardMenu.copy.length > 1 ? <small> · {t("고른 파일 {n}장").replace("{n}", String(cardMenu.copy.length))}</small> : null}
          </div>
          {menuRows.map((row, index) => (
            <button key={row.key} type="button" role="menuitem" autoFocus={index === 0} className={"preview-menu-item" + (row.resolve ? " card-menu-resolve" : "")} data-menu={row.key}
              onClick={() => { closeCardMenu(true); row.run(); }}>
              {row.icon}{row.label}{row.kbd ? <kbd>{row.kbd}</kbd> : null}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

// ---------- 조절판 — MV-ch 그래프 조절판을 줄인 것(Jay 시안 검토: 연결 · 표시 · 장력) ----------
type SectionKey = keyof GraphSettings["sections"];
const caret = <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 6l6 6-6 6" /></svg>;

const GraphPanel = memo(function GraphPanel({ settings, setSettings, onReset, onSliderPress, hasFolders, groupsEnabled, groupBlock, t }: {
  settings: GraphSettings; setSettings: (patch: Partial<GraphSettings>, chain?: string) => void; onReset: () => void; onSliderPress: () => void;
  hasFolders: boolean; // 폴더 카드가 없으면(전체 보기·파일만) 깊이는 뜻이 없어 흐리게
  t: (text: string) => string;
  groupsEnabled: boolean;
  groupBlock: ReactNode; // [그룹] 칸 — 묶기 = 그룹일 때 묶기 밑에(Jay 12-04 ⑯-2)
}) {
  // 막대를 새로 누르면 되돌리기 칸을 새로 연다 — 한 번 끈 것 = 한 칸(키보드 방향키는 1초 안이면 이어 붙인다)
  const pressSlider = (el: HTMLElement) => { onSliderPress(); dropFocusAfterPress(el); };
  const toggle = (key: SectionKey) => setSettings({ sections: { ...settings.sections, [key]: !settings.sections[key] } });
  const head = (key: SectionKey, label: string, tools = false, extra: ReactNode = null) => (
    <header onClick={() => toggle(key)}>
      <span className="ar">{caret}</span><b>{t(label)}</b>{extra}
      {tools && <>
        <button type="button" title={t("기본값으로 되돌리기 — 이 폴더에서 옮긴 카드 자리도")} onClick={(e) => { e.stopPropagation(); onReset(); }}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 12a9 9 0 1 0 2.6-6.3" /><path d="M3 4v5h5" /></svg>
        </button>
        {/* 접기(Jay 12-04 시안 B) — 연결·표시·장력 아이콘 막대로. 닫기(✕ = 톱니 하나)와 다르다 */}
        <button type="button" title={t("조절판 접기")} aria-label={t("조절판 접기")} onClick={(e) => { e.stopPropagation(); setSettings({ panelMini: true }); }}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 12h12" /></svg>
        </button>
        <button type="button" title={t("조절판 닫기")} onClick={(e) => { e.stopPropagation(); setSettings({ panelOpen: false }); }}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </>}
    </header>
  );
  const range = (label: string, key: keyof GraphSettings, min: number, max: number, step: number, fmt: (v: number) => string, tip?: string, off = false, locked = false) => (
    <div className={"agv-row" + (off ? " off" : "")} title={tip ? t(tip) : undefined}>
      <span>{t(label)}</span>
      <div className="agv-sl"><b>{fmt(settings[key] as number)}</b>
        <input type="range" min={min} max={max} step={step} value={settings[key] as number} aria-label={t(label)} disabled={locked}
          onChange={(e) => setSettings({ [key]: Number(e.target.value) } as Partial<GraphSettings>, key)}
          onPointerDown={(e) => pressSlider(e.currentTarget)} />
      </div>
    </div>
  );
  const two = (v: number) => v.toFixed(2);
  const countValue = settings.keywordCount === 0 ? KEYWORD_COUNT_MAX + 1 : settings.keywordCount;
  return (
    <div className="agv-panel" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <section className={"agv-sec" + (settings.sections.connect ? " open" : "")}>
        {head("connect", "연결", true)}
        <div className="agv-b">
          <div className={"agv-row" + (settings.groupBy !== "keyword" || !hasFolders ? " off" : "")}
            title={t("키워드를 폴더 안 몇 단계까지 볼지 — 1 = 지금 보이는 카드 이름만, 2 = 폴더 바로 안 파일까지, 3 = 그 안 폴더의 파일까지")}>
            <span>{t("깊이")} <small>{t("폴더 안 몇 단계")}</small></span>
            <div className="agv-sl"><b>{settings.depth}</b>
              <span className="agv-steps">{[1, 2, 3].map((d) => <button type="button" key={d} className={d === settings.depth ? "on" : ""}
                aria-label={`${t("깊이")} ${d}`} onClick={() => setSettings({ depth: d })} />)}</span>
            </div>
          </div>
          <div className={"agv-row tg" + (settings.groupBy !== "keyword" ? " off" : "")}>
            <span>{t("키워드로 잇기")}</span>
            <button type="button" role="switch" aria-checked={settings.linkKeywords} className={"agv-sw" + (settings.linkKeywords ? " on" : "")}
              onClick={() => setSettings({ linkKeywords: !settings.linkKeywords })}><i /></button>
          </div>
          <div className={"agv-row" + (settings.groupBy !== "keyword" ? " off" : "")} title={t("함께 쓰는 카드가 많은 키워드부터 몇 개를 점으로 둘지 — 오른쪽 끝 = 전부")}>
            <span>{t("키워드 수")} <small>{t("많이 쓰인 순")}</small></span>
            <div className="agv-sl"><b>{settings.keywordCount === 0 ? t("전부") : settings.keywordCount}</b>
              <input type="range" min={1} max={KEYWORD_COUNT_MAX + 1} step={1} value={countValue} aria-label={t("키워드 수")}
                onChange={(e) => { const v = Number(e.target.value); setSettings({ keywordCount: v > KEYWORD_COUNT_MAX ? 0 : v }, "keywordCount"); }}
                onPointerDown={(e) => pressSlider(e.currentTarget)} />
            </div>
          </div>
          <div className="agv-row">
            <span>{t("묶기")}</span>
            <div className="agv-seg" role="group" aria-label={t("묶기")}>
              {(["keyword", "tag", ...(groupsEnabled ? ["group" as const] : [])] as const).map((key) => <button type="button" key={key} aria-pressed={settings.groupBy === key}
                className={settings.groupBy === key ? "on" : ""} onClick={() => setSettings({ groupBy: key })}>{t(key === "keyword" ? "키워드" : key === "tag" ? "태그" : "그룹")}</button>)}
            </div>
          </div>
          {settings.groupBy === "group" && groupBlock}
        </div>
      </section>
      <section className={"agv-sec" + (settings.sections.display ? " open" : "")}>
        {head("display", "표시")}
        <div className="agv-b">
          {/* 텍스트 표시 = 켜기/끄기(키워드로 잇기와 같은 단추) · 텍스트 크기 = 키워드·태그·가운데 이름(끄면 흐리게) — Jay 11-26 시안 */}
          {/* S·T·C 표시(Jay 11-27 시안 v3) — 앞칸 폭 = 안 보이는 '파일명' 글자 폭이라 '표시'가 아래 줄과 같은 자리에서 시작한다(글꼴이 바뀌어도) */}
          <div className="agv-row tg">
            <span><span className="agv-lab3"><span className="w" aria-hidden="true">{t("파일명")}</span><span className="s" aria-hidden="true"><span>S</span><span>·</span><span>T</span><span>·</span><span>C</span></span></span> {t("표시")}</span>
            <button type="button" role="switch" aria-checked={settings.stcOn} aria-label={t("S·T·C 표시")} title={t("끄면 카드의 S·T·C 단추 대신 왼쪽 위 작은 원 — 켜진 것만 색")}
              className={"agv-sw" + (settings.stcOn ? " on" : "")} onClick={() => setSettings({ stcOn: !settings.stcOn })}><i /></button>
          </div>
          <div className="agv-row tg">
            <span>{t("파일명 표시")}</span>
            <button type="button" role="switch" aria-checked={settings.nameOn} aria-label={t("파일명 표시")} className={"agv-sw" + (settings.nameOn ? " on" : "")}
              onClick={() => setSettings({ nameOn: !settings.nameOn })}><i /></button>
          </div>
          <div className="agv-row tg">
            <span>{t("텍스트 표시")}</span>
            <button type="button" role="switch" aria-checked={settings.textOn} aria-label={t("텍스트 표시")} className={"agv-sw" + (settings.textOn ? " on" : "")}
              onClick={() => setSettings({ textOn: !settings.textOn })}><i /></button>
          </div>
          {range("텍스트 크기", "textSize", 0.5, 3, 0.05, two, "키워드·태그·가운데 폴더 이름의 글자 크기", !settings.textOn)}
          {range("링크 두께", "linkWidth", 0.1, 5, 0.05, two)}
        </div>
      </section>
      {/* 장력 켜기/끄기 = 머리 오른쪽 단추(Jay 11-26 시안) — 끄면 힘 계산 없이 처음 자리 + 겹침 풀기만, 막대 손잡이는 회색으로 잠긴다 */}
      <section className={"agv-sec" + (settings.sections.force ? " open" : "") + (settings.forceOn ? "" : " force-off")}>
        {head("force", "장력", false,
          <button type="button" role="switch" aria-checked={settings.forceOn} aria-label={t("장력 켜기/끄기")} title={t("장력 켜기/끄기")}
            className={"agv-sw" + (settings.forceOn ? " on" : "")} onClick={(e) => { e.stopPropagation(); setSettings({ forceOn: !settings.forceOn }); }}><i /></button>)}
        <div className="agv-b">
          {range("중심 장력", "center", 0, 1, 0.01, two, "높일수록 키워드·태그 원이 가운데로 조인다", false, !settings.forceOn)}
          {range("반발력", "repel", 0, 20, 0.05, two, "다른 묶음의 카드끼리 미는 힘", false, !settings.forceOn)}
          {range("링크 장력", "linkStrength", 0, 1, 0.01, two, "카드가 이어진 점으로 끌리는 힘", false, !settings.forceOn)}
          {range("링크 거리", "linkDistance", 30, 500, 1, (v) => String(Math.round(v)), "카드가 점에서 떨어지는 거리", false, !settings.forceOn)}
        </div>
      </section>
    </div>
  );
});

// ---------- 접힌 조절판 — 연결·표시·장력 아이콘 막대(Jay 12-04 시안 B). 모양·작아짐·흐림 = 줌 막대와 같음(CSS .agv-mini) ----------
// 아이콘 = 그 칸만 펼친 조절판, 마지막 = 세 칸 다 펼침. 누름이 판 초점을 가져가지 않게(판 단축키가 그대로 듣게) 줌 막대처럼 mousedown 기본 동작을 막는다.
function GraphMiniBar({ forceOn, onOpen, t }: { forceOn: boolean; onOpen: (only: SectionKey | null) => void; t: (text: string) => string }) {
  const item = (only: SectionKey | null, label: string, icon: ReactNode, on = false) => (
    <button type="button" title={t(label)} aria-label={t(label)} className={on ? "on" : undefined} onClick={() => onOpen(only)}>{icon}</button>
  );
  const svg = (body: ReactNode, join = false) => (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin={join ? "round" : undefined}>{body}</svg>
  );
  return (
    <div className="agv-mini" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.preventDefault()}>
      <div className="agv-minibar">
        {item("connect", "연결 칸 열기", svg(<><circle cx="6" cy="6" r="2.4" /><circle cx="18" cy="8" r="2.4" /><circle cx="10" cy="18" r="2.4" /><path d="M8.2 7l7.5.8M7 8.2l2.2 7.6M16.6 10l-4.9 6.3" /></>))}
        {item("display", "표시 칸 열기", svg(<><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" /><circle cx="12" cy="12" r="2.8" /></>, true))}
        {item("force", "장력 칸 열기", svg(<><circle cx="12" cy="12" r="2.6" /><path d="M12 3v3.5M12 17.5V21M3 12h3.5M17.5 12H21" /><path d="M9.8 4.8L12 3l2.2 1.8M9.8 19.2L12 21l2.2-1.8M4.8 9.8L3 12l1.8 2.2M19.2 9.8L21 12l-1.8 2.2" /></>), forceOn)}
        <span className="agv-zoomsep" />
        {item(null, "모두 펼치기", svg(<rect x="5" y="5" width="14" height="14" rx="2.5" />, true))}
      </div>
    </div>
  );
}
