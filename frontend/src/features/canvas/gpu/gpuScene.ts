import { comfyRoleBindings } from "../../../lib/comfyWorkflow";
// GPU 판의 그릴 모델(순수) — SceneBoard 의 자료를 카드 그림 굽기 요청·카드 사각형·선·점·그룹 틀·이름표로 바꾼다
//  (docs/status/캔버스_GPU판설계_2026-11-11.md 「1단계 구현 설계」). 카드 모습은 boardCanvasDraw 가 그리고, 여기서는
//  모습 열쇠(위치를 뺀 그릴 것의 JSON)로 다시 구울지만 가른다 — 위치·선택 테두리·카메라는 열쇠 밖이다.
//  색·굵기는 styles/scene.css·history.css 의 값을 옮겨 적었다(바꾸면 같이 바꿀 것).
import type { buildBoardItem, boardItemSources, drawBoardItem, BoardBuildContext, BoardItem } from "../../../lib/boardCanvasDraw";
import { variantBadgeText, type SceneCard } from "../../../lib/scenes";
import { comfyInputPorts, comfyPortDelta, comfyBound } from "../../../lib/sceneEdges";
import type { AtlasRequest } from "./cardAtlas";
import type { GpuCardPatch, GpuCardInstance, GpuDot, GpuLine, GpuQuad, GpuRect } from "./gpuRenderer";
import type { BoardDrawRules } from "../../../lib/boardDraw/types";

export type Rgba = [number, number, number, number];

const ACCENT = "#c4e84a"; // --accent(styles/base.css) — 연결선·끝 점·틀·그룹 기본색
const MUTED = "#8b909c"; // --muted(styles/base.css)
const REST_RIM: Rgba = [1, 1, 1, 0.1]; // 노드 평소 틀 = scene.css .scene-card 의 rgba(255, 255, 255, 0.1)(Jay 12-04 시안 C)
const SEL_RIM_ALPHA = 0.5; // 고름·방금 생성 틀 = scene.css .scene-card.sel·.glow 의 자기 색 50%(Jay 12-04 투명도 시안 ③)
const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';

/** '#rrggbb'·'#rgb' → 0..1 RGBA. 읽을 수 없는 색은 강조색. */
export function hexRgba(hex: string, alpha = 1): Rgba {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = /^[0-9a-f]{6}$/i.test(h) ? parseInt(h, 16) : 0xc4e84a;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

/** 카드 종류의 틀 색(--pc). 리스트는 모은 종류(lk-*)의 색. */
export function cardColor(card: SceneCard, listKind: string | null): string {
  switch (card.kind) {
    case "reference": return "#7fa9ff";
    case "model": return "#ffb84d";
    case "text": return "#b57aff";
    case "set": return "#e8c341";
    case "list":
      return listKind === "set" ? "#e8c341" : listKind === "reference" ? "#7fa9ff" : listKind === "text" ? "#b57aff" : listKind === "empty" ? "#8a909a"
        : listKind === "mixed" || listKind === "invalid" ? "#ff6b6b" : ACCENT;
    default: return ACCENT;
  }
}

// ── 연결선 ─────────────────────────────────────────────────────────────────────────
/** SVG path(M·L·C·Q — sceneEdges의 연결선·무선 짝)를 점 목록으로 편다. */
export function flattenPath(d: string, segments = 16, tolerance?: number): number[] {
  const tok = d.replace(/,/g, " ").trim().split(/\s+/);
  const pts: number[] = [];
  const cubic = (ax: number, ay: number, bx: number, by: number, dx: number, dy: number, ex: number, ey: number, depth = 0): void => {
    if (![ax, ay, bx, by, dx, dy, ex, ey].every(Number.isFinite)) { pts.push(ex, ey); return; }
    const distance = (x: number, y: number) => {
      const vx = ex - ax, vy = ey - ay, t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)));
      return Math.hypot(x - ax - t * vx, y - ay - t * vy);
    };
    // Convex-hull distance bounds the curve/chord error; keep at least the legacy subdivision count.
    // shortcut: depth 12 caps pathological coordinates at 4096 segments; revisit if real scenes reach that limit.
    if (depth >= 12 || (2 ** depth >= segments && Math.max(distance(bx, by), distance(dx, dy)) <= tolerance!)) { pts.push(ex, ey); return; }
    const abx = (ax + bx) / 2, aby = (ay + by) / 2, bdx = (bx + dx) / 2, bdy = (by + dy) / 2, dex = (dx + ex) / 2, dey = (dy + ey) / 2;
    const leftx = (abx + bdx) / 2, lefty = (aby + bdy) / 2, rightx = (bdx + dex) / 2, righty = (bdy + dey) / 2;
    const mx = (leftx + rightx) / 2, my = (lefty + righty) / 2;
    cubic(ax, ay, abx, aby, leftx, lefty, mx, my, depth + 1);
    cubic(mx, my, rightx, righty, dex, dey, ex, ey, depth + 1);
  };
  let i = 0, cx = 0, cy = 0;
  const num = () => Number(tok[i++]);
  while (i < tok.length) {
    const cmd = tok[i++];
    if (cmd === "M" || cmd === "L") {
      cx = num(); cy = num();
      pts.push(cx, cy);
    } else if (cmd === "C") {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x3 = num(), y3 = num();
      if (tolerance && tolerance > 0) cubic(cx, cy, x1, y1, x2, y2, x3, y3);
      else for (let s = 1; s <= segments; s++) {
        const t = s / segments, u = 1 - t;
        pts.push(u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
      }
      cx = x3; cy = y3;
    } else if (cmd === "Q") {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num();
      if (tolerance && tolerance > 0) cubic(cx, cy, cx + (x1 - cx) * 2 / 3, cy + (y1 - cy) * 2 / 3, x2 + (x1 - x2) * 2 / 3, y2 + (y1 - y2) * 2 / 3, x2, y2);
      else for (let s = 1; s <= segments; s++) {
        const t = s / segments, u = 1 - t;
        pts.push(u * u * cx + 2 * u * t * x1 + t * t * x2, u * u * cy + 2 * u * t * y1 + t * t * y2);
      }
      cx = x2; cy = y2;
    } else break; // 모르는 명령 — 여기까지만(지금 만드는 path 에는 없다)
  }
  return pts;
}

export interface LineStyle { color: Rgba; width: number; dash: number; gap: number }

/** .scene-edge 클래스 문자열 → 색·굵기·대시. CSS 와 같은 순서로 덮는다(같은 특정성이라 뒤 규칙이 이긴다). 굵기·대시는 월드 단위(SVG 가 카메라 층 안). */
export function edgeStyle(cls: string): LineStyle {
  const has = new Set(cls.split(/\s+/));
  let color = ACCENT, width = 2.4, opacity = 0.85, dash = 0, gap = 0;
  const set = (c: string | null, w: number | null, o: number | null, d?: [number, number]) => {
    if (c) color = c;
    if (w != null) width = w;
    if (o != null) opacity = o;
    if (d) [dash, gap] = d;
  };
  if (has.has("ref")) set("#7fa9ff", 2.2, 0.9);
  if (has.has("refg")) set("#7fa9ff", null, null);
  if (has.has("model")) set("#ffb84d", 2.2, 0.9);
  if (has.has("text")) set("#b57aff", 2.2, 0.9);
  if (has.has("set")) set("#e8c341", 2.2, 0.9);
  if (has.has("idle")) set("#464b55", 1.2, 0.5, [0, 0]);
  if (has.has("onsel")) set(null, 1.6, 0.999);
  if (has.has("pending")) set("#8a8f98", null, 0.85, [6, 5]);
  if (has.has("cut")) set("#f2777c", 3, 1, [0, 0]);
  if (has.has("bridge")) set("#8a8f98", 1.2, 0.6, [2, 6]);
  if (has.has("trace")) set("#ff4d5e", 3, 0.999, [8, 6]);
  if (has.has("invalid")) set("#fb7185", null, 1, [6, 5]);
  if (has.has("rw-ghost")) set("#8a8f98", 1.4, 0.35, [3, 5]);
  return { color: hexRgba(color, opacity), width, dash, gap };
}

/** .scene-dot 클래스 → 채움색(테두리 #14161a 2px, 반지름 5 — 월드 단위). */
export function dotColor(cls: string): Rgba {
  const has = new Set(cls.split(/\s+/));
  if (has.has("mix")) return hexRgba("#ffffff");
  if (has.has("idle")) return hexRgba("#464b55");
  if (has.has("ref")) return hexRgba("#7fa9ff");
  if (has.has("model")) return hexRgba("#ffb84d");
  if (has.has("text")) return hexRgba("#b57aff");
  if (has.has("set")) return hexRgba("#e8c341");
  return hexRgba(ACCENT);
}

// ── 입력·출력 ────────────────────────────────────────────────────────────────────────
export interface GpuSceneCard { card: SceneCard; w: number; h: number }
/** dim = 스포트라이트에서 맞는 카드를 품지 않은 그룹(흐림) */
export interface GpuSceneGroup { id: string; x: number; y: number; w: number; h: number; color: string | null; name: string; count: number; collapsed: boolean; locked?: boolean; selected: boolean; dim?: boolean }
/** 스포트라이트(Jay 2026-12-03 시안 A) — 맞는 카드는 그 자리에서 1.35배·위로 3px(scene.css .scene-card.spot-hit 와 같은 값) */
export const SPOT_SCALE = 1.35;
export const SPOT_LIFT = 3;
export function spotlightPoint(box: { x: number; y: number; w: number; h: number }, point: { x: number; y: number }) {
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  return { x: cx + (point.x - cx) * SPOT_SCALE, y: cy + (point.y - cy) * SPOT_SCALE - SPOT_LIFT };
}
export interface GpuSceneSpot { color: string | null; hit: ReadonlySet<string> }
/** 카드 몸통 그리기(lib/boardCanvasDraw) — SceneBoard 가 넘긴다. 여기서 값으로 import 하면 canvas api 를 쓰는 lib 모듈(sceneBackup 등)이
 *  무거운 그리기 모듈까지 불러와 첫 import 가 1.1→1.7초로 늘었다(11-11 실측, 공책 시험이 전체 시험에서 시간 초과) */
export interface BoardDraw { kinds: ReadonlySet<string>; build: typeof buildBoardItem; sources: typeof boardItemSources; draw: typeof drawBoardItem }
export interface GpuSceneInput {
  /** 그리는 순서(뒤가 앞) = DOM 의 카드 순서. 숨김·접힘은 SceneBoard 가 이미 뺀 목록 */
  cards: readonly GpuSceneCard[];
  boardDraw: BoardDraw;
  build: BoardBuildContext;
  selected: ReadonlySet<string>;
  reserveSelection?: boolean;
  /** 방금 생성됨(라임 빛) */
  glow: ReadonlySet<string>;
  /** 서버에 없는 레퍼런스가 든 카드(고르면 빨간 테두리) */
  offServer: ReadonlySet<string>;
  listKind: (cardId: string) => string | null;
  /** 연결선 — path 와 .scene-edge 클래스 문자열(DOM SVG 와 같은 계산) */
  lines: ReadonlyArray<{ id?: string; d: string; cls: string }>;
  /** 연결선 끝 점 — 좌표와 .scene-dot 클래스 */
  dots: ReadonlyArray<{ x: number; y: number; cls: string }>;
  groups: readonly GpuSceneGroup[];
  variantCount: (card: SceneCard) => number;
  folderChip: (card: SceneCard) => string | undefined;
  refTypeLabel: (card: SceneCard) => string;
  /** 선이 닿은 포트(카드 틀 data-linked 와 같은 값: out · in · in-<칸>) — 없으면 포트를 그리지 않는다(시험용 최소 입력) */
  linkedPorts?: (cardId: string) => string | undefined;
  /** 생성 카드 입력 칸의 세로 어긋남(SceneBoard laneDelta)·포트가 카드 밖으로 나간 거리(PORT_GAP) */
  laneDelta?: (lane: PortLane, card: SceneCard) => number;
  portGap?: number;
  /** 스포트라이트 — hit 카드는 color(null = 강조색) 테두리·빛·그림자와 1.35배 떠오름(딸린 조각도 같이), 나머지 카드와 그 조각은 흐림.
   *  그룹 틀은 groups[].dim, 선·끝 점은 클래스의 'spot-rest' 로 따로 받는다(DOM 과 같은 판정을 SceneBoard 가 한 번 한다) */
  spot?: GpuSceneSpot | null;
}
export type PortLane = "model" | "ref" | "text" | "set";
const GEN_LANES: PortLane[] = ["model", "ref", "text", "set"];
const LANE_COLOR: Record<PortLane, string> = { model: "#ffb84d", ref: "#7fa9ff", text: "#b57aff", set: "#e8c341" };
export interface GpuSceneModel {
  requests: AtlasRequest[];
  cards: GpuCardInstance[];
  lines: GpuLine[];
  rects: GpuRect[];
  dots: GpuDot[];
  quads: GpuQuad[];
  /** 지원하지 않는 종류라 그릴 수 없는 카드 — 하나라도 있으면 GPU 판에 들어가지 않는다(gpuMode) */
  undrawable: string[];
}

export interface GpuScenePatch extends GpuCardPatch { requests: AtlasRequest[]; removed: ReadonlySet<string> }
const scenePatches = new WeakMap<GpuSceneModel, GpuScenePatch>();
export const gpuScenePatch = (model: GpuSceneModel | null) => model ? scenePatches.get(model) : undefined;

const LABEL: Record<string, string> = { model: "Model", list: "List", text: "Text" };

/** 모습 열쇠 — 정렬된 JSON 을 53비트 해시(cyrb53)+길이로 줄인다. 아틀라스가 조작 중 매 프레임 열쇠를 견주는데, 긴 글 카드는 JSON 이 수천 자라
 *  글자 그대로 견주면 그것만으로 프레임을 먹는다. 같은 값이면 같은 열쇠(충돌 확률은 2^-53 수준 — 생기면 그 카드만 옛 그림). */
export function appearanceKey(v: unknown): string {
  const s = stableKey(v);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" + s.length.toString(36);
}

/** 정렬된 JSON — 같은 값이면 같은 글. */
export function stableKey(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableKey).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stableKey(o[k])).join(",") + "}";
}

/** 위치를 뺀 그릴 것 — 굽기는 (0,0) 에서 한다. 열쇠에 id 는 넣지 않는다(같은 모습이면 같은 열쇠). */
function atOrigin(item: BoardItem): BoardItem {
  return { ...item, x: 0, y: 0 };
}

/** hideLow = 25% 이하 단순화(data-lod-low)에서 숨기는 조각 — 결과 수 배지·폴더 이름표·회색 끝 점. GPU 판이 그릴 때 거른다(모델을 다시 만들지 않게). */
//  place = 그려 놓을 상자가 구운 크기와 다를 때(스포트라이트로 커진 카드의 조각) — 굽기는 w·h 그대로
type TextQuad = { group?: string; id: string; x: number; y: number; w: number; h: number; key: string; draw: AtlasRequest["draw"]; hideLow?: boolean; owner?: string; dim?: boolean;
  place?: { x: number; y: number; w: number; h: number } };

function measure(text: string, size: number, weight: number): number {
  // 굽기 전 크기 어림 — 이름표 상자 폭(실제 글은 굽는 캔버스의 measureText 로 그린다). 한글은 대략 1em, 그 밖은 0.6em.
  let w = 0;
  for (const ch of text) w += /[ㄱ-힝]/.test(ch) ? size : size * (weight >= 700 ? 0.62 : 0.56);
  return Math.ceil(w);
}

function pillQuad(id: string, text: string, x: number, y: number, opts: { size: number; weight: number; padX: number; padY: number; radius: number; bg: string; fg: string; border?: string }): TextQuad {
  const w = measure(text, opts.size, opts.weight) + opts.padX * 2;
  const h = Math.ceil(opts.size * 1.5) + opts.padY * 2;
  return {
    id, x, y, w, h,
    key: appearanceKey(["pill", text, opts]),
    draw: (g) => {
      const r = Math.min(opts.radius, h / 2);
      g.beginPath();
      g.moveTo(r, 0);
      g.arcTo(w, 0, w, h, r);
      g.arcTo(w, h, 0, h, r);
      g.arcTo(0, h, 0, 0, r);
      g.arcTo(0, 0, w, 0, r);
      g.closePath();
      g.fillStyle = opts.bg;
      g.fill();
      if (opts.border) {
        g.strokeStyle = opts.border;
        g.lineWidth = 1;
        g.stroke();
      }
      g.font = `${opts.weight} ${opts.size}px ${FONT}`;
      g.fillStyle = opts.fg;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(text, w / 2, h / 2 + 0.5);
    },
  };
}

/** 결과 수 배지(.scene-multi-badge) — 어두운 알약 + 테두리 1.5px + 겹친 장 아이콘 14px + 숫자 · 높이 26(Jay 12-01).
 *  평소 = 흰 테두리(42%)·흰 글자, 고른 카드 = 라임(시안 5 — GPU 그림엔 마우스 올림 상태가 없어 고름만). */
function multiBadgeQuad(id: string, text: string, lit: boolean): TextQuad {
  const h = 26, w = 9 + 14 + 5 + measure(text, 12.5, 800) + 11;
  const ink = lit ? ACCENT : "#e9ecf1";
  return {
    id, x: 0, y: 0, w, h,
    key: appearanceKey(["multi-badge", text, lit]),
    draw: (g) => {
      g.beginPath(); g.roundRect(0.75, 0.75, w - 1.5, h - 1.5, h / 2);
      g.fillStyle = "#1c1e21"; g.fill();
      g.strokeStyle = lit ? "rgba(196,232,74,0.8)" : "rgba(255,255,255,0.42)"; g.lineWidth = 1.5; g.stroke();
      // ViewIcons.ResultStackIcon 과 같은 그림(24 칸)을 14px 로
      g.save(); g.translate(9, (h - 14) / 2); g.scale(14 / 24, 14 / 24);
      g.strokeStyle = ink; g.lineWidth = 2.1; g.lineCap = "round"; g.lineJoin = "round";
      g.beginPath(); g.roundRect(3, 7, 13, 13, 2.5); g.stroke();
      g.beginPath(); g.moveTo(8, 4); g.lineTo(18.5, 4); g.arcTo(21, 4, 21, 6.5, 2.5); g.lineTo(21, 17); g.stroke();
      g.restore();
      g.font = `800 12.5px ${FONT}`; g.fillStyle = ink; g.textAlign = "left"; g.textBaseline = "middle";
      g.fillText(text, 9 + 14 + 5, h / 2 + 0.5);
    },
  };
}

/** ListCard.InputCount와 같은 숫자·색·구분자. 바탕 없이 오른쪽 위에 놓는다. */
function inputCountQuad(id: string, parts: NonNullable<BoardDrawRules["inputCounts"]>): TextQuad {
  const colors = { image: "#7fa9ff", video: ACCENT, audio: "#d8b4fe", text: "#f3f4f6", asset: "#7fd48c", library: "#e8c341", tagset: MUTED };
  const w = parts.reduce((sum, [, n]) => sum + String(n).length * 13, 0) + (parts.length - 1) * 19;
  return { id, x: 0, y: 0, w, h: 26, hideLow: true, key: appearanceKey(["input-count", parts]), draw(g) {
    g.save(); g.textAlign = "left"; g.textBaseline = "middle";
    g.font = `800 13px ${FONT}`;
    const widths = parts.map(([, n]) => g.measureText(String(n)).width);
    g.font = `600 13px ${FONT}`;
    const separator = g.measureText("/").width + 6;
    let x = w - widths.reduce((sum, width) => sum + width, 0) - (parts.length - 1) * separator;
    const scale = g.getTransform?.()?.a ?? 1;
    g.shadowColor = "rgba(0,0,0,.9)"; g.shadowBlur = 3 * scale; g.shadowOffsetY = scale;
    parts.forEach(([kind, n], i) => {
      if (i) { g.font = `600 13px ${FONT}`; g.fillStyle = "#6c717b"; g.fillText("/", x + 3, 13); x += separator; }
      g.font = `800 13px ${FONT}`; g.fillStyle = colors[kind]; g.fillText(String(n), x, 13); x += widths[i];
    });
    g.restore();
  } };
}

/** RenderCard의 아래 실행 막대. 보기 모드에서는 그림만이고 실행은 편집 판이 맡는다. */
const RENDER_BAR_BLEED = 36;
function renderBarQuad(id: string, bar: NonNullable<BoardDrawRules["renderBar"]>): TextQuad {
  const text = `Render ▶ ${bar.count}`, bw = Math.max(16, measure(String(bar.batch), 12, 800));
  const go = measure(text, 12, 800) + 28, w = 10 + 22 * 2 + bw + 14 + go, h = 32;
  return { id, x: 0, y: 0, w: w + 2 * RENDER_BAR_BLEED, h: h + 2 * RENDER_BAR_BLEED, key: appearanceKey(["render-bar", bar]), draw(g) {
    g.save(); g.fillStyle = "#14171c"; g.strokeStyle = "rgba(255,255,255,.13)"; g.lineWidth = 1;
    const scale = g.getTransform?.()?.a ?? 1;
    g.translate(RENDER_BAR_BLEED, RENDER_BAR_BLEED);
    g.shadowColor = "rgba(0,0,0,.5)"; g.shadowBlur = 18 * scale; g.shadowOffsetY = 6 * scale;
    g.beginPath(); g.roundRect(.5, .5, w - 1, h - 1, 16); g.fill(); g.shadowColor = "transparent"; g.stroke();
    for (const [x, plus] of [[5, false], [5 + 22 + 4 + bw + 4, true]] as const) {
      g.fillStyle = "#23262d"; g.beginPath(); g.arc(x + 11, 16, 11, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#f3f4f6"; g.lineWidth = 2; g.lineCap = "round";
      g.beginPath(); g.moveTo(x + 7, 16); g.lineTo(x + 15, 16);
      if (plus) { g.moveTo(x + 11, 12); g.lineTo(x + 11, 20); } g.stroke();
    }
    g.font = `800 12px ${FONT}`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = "#f3f4f6";
    g.fillText(String(bar.batch), 31 + bw / 2, 16);
    if (!bar.count) g.globalAlpha = .4;
    g.fillStyle = ACCENT; g.beginPath(); g.roundRect(w - go - 5, 5, go, 22, 11); g.fill();
    g.fillStyle = "#131806"; g.fillText(text, w - go / 2 - 5, 16); g.restore();
  } };
}

/** SceneBoard 자료 → GPU 판 모델. 같은 입력이면 같은 출력(시험 가능). */
export function buildGpuScene(input: GpuSceneInput): GpuSceneModel {
  const requests: AtlasRequest[] = [];
  const cards: GpuCardInstance[] = [];
  const rects: GpuRect[] = [];
  const quads: GpuQuad[] = [];
  const undrawable: string[] = [];
  const textQuads: TextQuad[] = [];

  // 그룹 틀(.scene-group) — 면은 그룹 색 13%(고르면 20%), 테두리는 고를 때만 밝힌 2px. 접힌 막대는 어두운 면.
  for (const gv of input.groups) {
    const gc = gv.color || ACCENT;
    rects.push({
      // .scene-group — 평소 면 10% + 테두리 1px 45%, 고름 = 밝힌 선 2px(1px + 외곽선 1px) + 면 14%(Jay 12-01)
      group: gv.id, x: gv.x, y: gv.y, w: gv.w, h: gv.h, radius: gv.collapsed ? 10 : 8,
      fill: gv.collapsed ? [20 / 255, 22 / 255, 26 / 255, 0.92] : hexRgba(gc, gv.selected ? 0.14 : 0.1),
      border: gv.selected ? lighten(hexRgba(gc), 0.3) : hexRgba(gc, 0.45),
      previewBorder: { on: lighten(hexRgba(gc), 0.3), off: hexRgba(gc, 0.45) },
      borderWidth: gv.selected ? 2 : 1,
      ...(gv.dim ? { dim: true } : null),
    });
    if (gv.collapsed) textQuads.push({
      id: "group-folded:" + gv.id, group: gv.id, x: gv.x + 10, y: gv.y, w: Math.max(1, gv.w - 20), h: gv.h, ...(gv.dim ? { dim: true } : null),
      key: appearanceKey(["group-folded", gv.count, gv.w, gv.h]),
      // 오른쪽 끝 정렬 — 왼쪽은 안쪽 이름표 자리(Jay 12-11, DOM .scene-group-folded 와 같게)
      draw: g => { g.font = `500 12px ${FONT}`; g.fillStyle = MUTED; g.textBaseline = "middle"; g.textAlign = "right"; g.fillText(`카드 ${gv.count}장 접힘`, Math.max(1, gv.w - 20), gv.h / 2); },
    });
  }

  const bd = input.boardDraw;
  input.cards.forEach(({ card, w, h }, z) => {
    if (!bd.kinds.has(card.kind)) {
      undrawable.push(card.id);
      return;
    }
    const item = bd.build(card, { id: card.id, x: card.x, y: card.y, w, h }, input.build);
    if (!item) {
      undrawable.push(card.id);
      return;
    }
    const own = { rects: rects.length, quads: quads.length, text: textQuads.length }; // 이 카드에 딸린 조각이 시작하는 자리(스포트라이트가 같이 흐리고 키운다)
    const body = atOrigin(item);
    const { id: _id, ...shape } = body; // 열쇠엔 id 를 넣지 않는다
    const rules = item.kind === "registered" ? item.rules : undefined;
    requests.push({
      id: card.id, key: appearanceKey(item.kind === "registered" ? [item.cardKind, w, h, item.appearance] : shape), w, h,
      sources: bd.sources(item),
      draw: (g, imageOf) => bd.draw(g as never, body, imageOf),
    });
    const sel = input.selected.has(card.id);
    const glow = input.glow.has(card.id);
    const pc = rules?.color ?? cardColor(card, card.kind === "list" ? input.listKind(card.id) : null);
    const isHead = card.kind === "head";
    const noBorder = isHead || rules?.border === "none" || rules?.transparentBody;
    // 평소 틀: 제목은 틀이 없고, 최종(★) 결과는 그림 안 금색 틀이 그 자리라(DOM 도 .final 은 금색) 흰 틀을 얹지 않는다
    const rest: Rgba = item.kind === "generation" && item.final ? [0, 0, 0, 0] : REST_RIM;
    const border: Rgba = noBorder ? [0, 0, 0, 0] : sel && input.offServer.has(card.id) ? hexRgba("#ff6b6b", SEL_RIM_ALPHA) : sel || glow ? hexRgba(pc, SEL_RIM_ALPHA) : rest;
    cards.push({ id: card.id, x: card.x, y: card.y, w, h, radius: rules?.radius ?? (isHead || rules?.transparentBody ? 0 : card.kind === "set" ? 14 : 12), border, borderWidth: noBorder ? 0 : 2, hidden: false, z,
      previewBorder: { on: noBorder ? [0, 0, 0, 0] : hexRgba(input.offServer.has(card.id) ? "#ff6b6b" : pc, SEL_RIM_ALPHA), off: noBorder ? [0, 0, 0, 0] : glow ? hexRgba(pc, SEL_RIM_ALPHA) : rest },
      ...(rules ? { transparentBody: rules.transparentBody, hitShape: rules.hitShape, inputCounts: rules.inputCounts, ...(sel ? { renderBar: rules.renderBar } : {}) } : {}) });
    // 카드에 딸린 조각(빛·바깥선·포트·이름표·배지)은 owner 로 그 카드와 같은 높이에 그린다 — 뒤 카드의 조각이 앞 카드 위로 올라오지 않게(DOM 은 카드의 자식)
    const owner = card.id;
    if (sel && rules?.inputCounts?.length) {
      const q = inputCountQuad("inputs:" + card.id, rules.inputCounts);
      q.x = card.x + w - q.w; q.y = card.y - 34; q.owner = owner; textQuads.push(q);
    }
    if (sel && rules?.renderBar) {
      const q = renderBarQuad("render-bar:" + card.id, rules.renderBar);
      cards[cards.length - 1].hitExtras = [{ x: card.x + (w - q.w) / 2 + RENDER_BAR_BLEED, y: card.y + h, w: q.w - 2 * RENDER_BAR_BLEED, h: 40 }];
      q.x = card.x + (w - q.w) / 2; q.y = card.y + h + 8 - RENDER_BAR_BLEED; q.owner = owner; textQuads.push(q);
    }
    if (rules?.bleed) {
      const b = rules.bleed, id = "bleed:" + card.id, bw = w + b.left + b.right, bh = h + b.top + b.bottom;
      requests.push({ id, key: appearanceKey(["bleed", card.kind, w, h, b.appearance, sel]), w: bw, h: bh, sources: [],
        draw: g => b.draw(g, { id: "", x: b.left, y: b.top, w, h }, sel) });
      quads.push({ id, x: card.x - b.left, y: card.y - b.top, w: bw, h: bh, owner, under: !b.over });
    }
    if (glow && !noBorder) {
      // .scene-card.glow::after — 노드 색 빛(멈춰 있는 26px 번짐을 바깥 띠 두 겹으로)
      rects.push({ x: card.x - 6, y: card.y - 6, w: w + 12, h: h + 12, radius: 18, fill: [0, 0, 0, 0], border: hexRgba(pc, 0.45), borderWidth: 6, owner });
      rects.push({ x: card.x - 14, y: card.y - 14, w: w + 28, h: h + 28, radius: 26, fill: [0, 0, 0, 0], border: hexRgba(pc, 0.18), borderWidth: 8, owner });
    }
    if (isHead && sel) {
      // .scene-card-head.sel — 점선 바깥선(1.5px·3px 띄움)을 옅은 실선으로
      rects.push({ x: card.x - 4.5, y: card.y - 4.5, w: w + 9, h: h + 9, radius: 2, fill: [0, 0, 0, 0], border: [1, 1, 1, 0.35], borderWidth: 1.5, owner });
    }
    // 연결점(.scene-port) — 고른 카드: 모든 포트의 빈 고리(지름 16·테두리 2, 노드색 — 생성 카드 입력은 칸 색). 고르지 않은 생성 카드: 입력이 하나라도
    //  이어졌을 때 선이 없는 입력 칸만 회색 작은 빈 원(지름 10·테두리 1.5, 단순화에서 숨김). 선이 닿은 포트는 끝 점(dots)이 가운데를 채운다.
    if (input.linkedPorts && !isHead && (!rules?.ports || rules.ports === "legacy")) {
      const gap = input.portGap ?? 24;
      const cy = card.y + h / 2;
      const lanes: Array<PortLane | null> = card.kind === "generation" ? GEN_LANES : card.kind === "text" || card.kind === "list" ? [null] : [];
      const ring = (x: number, y: number, r: number, color: string, bw: number, hideLow = false) =>
        rects.push({ x: x - r, y: y - r, w: r * 2, h: r * 2, radius: r, fill: [0, 0, 0, 0], border: hexRgba(color), borderWidth: bw, owner, ...(hideLow ? { hideLow } : null) });
      const dy = (lane: PortLane | null) => (lane && input.laneDelta ? input.laneDelta(lane, card) : 0);
      if (sel) {
        if (card.kind === "comfy" && comfyBound(card.comfyCfg))
          // 고정 칸(칸 점을 켠 미디어 칸) 입력점 = 노드 색(라임, 시안 v3) · 레퍼런스(자동)·글은 레인 색 — scene.css 의 [data-comfy-input] 규칙과 같다
          for (const port of comfyInputPorts(card.comfyCfg)) {
            const y = cy + comfyPortDelta(card, port.key);
            const color = port.enabled === false ? "#5d636e" : card.comfyCfg?.inputBindingVersion === 1 && port.lane === "ref" && port.type !== "auto" ? pc : LANE_COLOR[port.lane];
            ring(card.x - gap, y, 8, color, 2);
            if (comfyRoleBindings(card.comfyCfg)) {
              const label = pillQuad(`comfy-port:${card.id}:${port.key}`, port.label, 0, 0,
                { size: 10, weight: 700, padX: 4, padY: 1, radius: 3, bg: "#14161b", fg: color });
              label.x = card.x - gap - 16 - label.w; label.y = y - label.h / 2; label.owner = owner;
              textQuads.push(label);
            }
          }
        if (card.kind === "comfy" && !comfyBound(card.comfyCfg))
          ring(card.x - gap, cy + comfyPortDelta(card, "$set"), 8, LANE_COLOR.set, 2);
        for (const lane of lanes) ring(card.x - gap, cy + dy(lane), 8, lane ? LANE_COLOR[lane] : pc, 2);
        ring(card.x + w + gap, cy, 8, card.kind === "set" ? LANE_COLOR.set : pc, 2);
      } else if (card.kind === "generation") {
        const linked = new Set((input.linkedPorts(card.id) ?? "").split(" "));
        if (linked.has("in")) for (const lane of GEN_LANES) if (!linked.has("in-" + lane)) ring(card.x - gap, cy + dy(lane), 5, "#5d636e", 1.5, true);
      }
    }
    if (input.linkedPorts && sel && rules?.ports && rules.ports !== "legacy") {
      for (const port of rules.ports) {
        const gap = input.portGap ?? 24;
        const x = port.side === "in" ? card.x - gap : card.x + w + gap;
        const y = card.y + h / 2 + (port.dy ?? 0);
        const color = port.enabled === false ? "#5d636e" : port.color ?? pc;
        rects.push({ x: x - 8, y: y - 8, w: 16, h: 16, radius: 8, fill: [0, 0, 0, 0], border: hexRgba(color), borderWidth: 2, owner });
        if (port.label) {
          const q = pillQuad(`port:${card.id}:${port.side}:${port.key ?? ""}`, port.label, 0, 0,
            { size: 10, weight: 700, padX: 4, padY: 1, radius: 3, bg: "#14161b", fg: color });
          q.x = port.side === "in" ? x - 16 - q.w : x + 16; q.y = y - q.h / 2; q.owner = owner;
          textQuads.push(q);
        }
      }
    }
    // 카드 밖 조각 — 고른 카드의 이름표(.scene-card-hd-float: 위로 8px, 13px)·결과 수(겹친 장 + n, 위 8px 가운데 — 이름표와 같은 줄)·폴더 이름표(아래 변 가운데)
    const label = rules?.label !== undefined ? rules.label : card.kind === "reference" ? input.refTypeLabel(card) : LABEL[card.kind];
    if (label && typeof label !== "string" && (sel || label.always)) {
      const id = "label:" + card.id;
      requests.push({ id, key: appearanceKey(["kind-label", card.kind, label.w, label.h, label.appearance]), w: label.w, h: label.h,
        sources: label.sources, minScreenScale: label.minScreenScale, draw: (g, imageOf) => label.draw(g, imageOf) });
      quads.push({ id, x: card.x, y: card.y - 8 - label.h, w: label.w, h: label.h, owner, minScreenScale: label.minScreenScale });
    } else if (sel && typeof label === "string" && label) {
      const q = pillQuad("label:" + card.id, label, card.x, 0, {
        size: 13, weight: 800, padX: 11, padY: 5, radius: 8, bg: mixRgbaCss(pc, 0.12, [12, 14, 18, 0.94]), fg: pc,
      });
      q.y = card.y - 8 - q.h;
      q.owner = owner;
      textQuads.push(q);
    }
    if (sel && card.kind === "generation") {
      const logo = input.build.logo;
      // DOM .scene-node-icon-label 과 같은 수치 — 좌우 6px·로고 22px·여백 −3/−2 = 알약 30×26, 로고 (4,2)(Jay 12-01, 묶음 리뷰 3 A3)
      requests.push({ id: "label:" + card.id, key: appearanceKey(["new-icon", pc, logo]), w: 30, h: 26, sources: [logo],
        draw: (g, image) => {
          g.fillStyle = mixRgbaCss(pc, 0.12, [12, 14, 18, 0.94]); g.beginPath(); g.roundRect(0, 0, 30, 26, 8); g.fill();
          const source = image(logo); if (source) g.drawImage(source, 4, 2, 22, 22);
        } });
      quads.push({ id: "label:" + card.id, x: card.x, y: card.y - 34, w: 30, h: 26, owner });
    }
    if (card.kind === "generation" || rules?.resultCount) {
      const n = rules?.resultCount ?? input.variantCount(card); // 배지에 띄울 수 — 0 이면 없음(scenes.variantBadgeCount, DOM 배지와 같은 규칙)
      if (n > 0) {
        const q = multiBadgeQuad("multi:" + card.id, variantBadgeText(n), sel);
        q.x = card.x + w / 2 - q.w / 2;
        q.y = card.y - 8 - q.h; // .scene-multi-badge — 이름표와 같은 줄(카드 위 8px)
        q.hideLow = !sel; // 고른 카드는 단순화에서도 보인다(scene.css :not(.sel))
        q.owner = owner;
        textQuads.push(q);
      }
      const chip = input.folderChip(card);
      if (chip && item.kind === "generation" && item.state === "done") {
        const q = pillQuad("folder:" + card.id, chip, 0, 0, { size: 11, weight: 600, padX: 10, padY: 2, radius: 9, bg: "rgba(8,9,12,0.34)", fg: "rgba(255,255,255,0.9)", border: "rgba(255,255,255,0.14)" });
        q.w = Math.min(q.w, Math.max(0, w - 16));
        q.x = card.x + w / 2 - q.w / 2;
        q.y = card.y + h - q.h - (item.color || item.final ? 9 : 0);
        q.hideLow = !sel;
        q.owner = owner;
        textQuads.push(q);
      }
    }
    if (input.reserveSelection) {
      // 선택 때 생기는 조각 자리까지 예약해 뒤 카드의 버퍼 주소를 유지한다(그림은 미리 굽지 않는다).
      let extra = 0;
      if (!sel) {
        extra += Number(isHead) + Number(!!rules?.inputCounts?.length) + Number(!!rules?.renderBar);
        extra += Number(!!label && !(typeof label !== "string" && label.always)) + Number(card.kind === "generation");
        if (input.linkedPorts && !isHead) {
          if (!rules?.ports || rules.ports === "legacy") {
            extra += 1 + (card.kind === "generation" ? GEN_LANES.length : card.kind === "text" || card.kind === "list" ? 1 : 0);
            if (card.kind === "comfy") extra += comfyBound(card.comfyCfg)
              ? comfyInputPorts(card.comfyCfg).length * (comfyRoleBindings(card.comfyCfg) ? 2 : 1) : 1;
          } else extra += rules.ports.reduce((n, port) => n + 1 + Number(!!port.label), 0);
        }
      }
      cards[cards.length - 1].selectionSlots = 1 + rects.length - own.rects + quads.length - own.quads + textQuads.length - own.text + extra
        + (input.spot?.hit.has(card.id) && !noBorder ? 5 : 0);
    }
    if (input.spot) {
      const inst = cards[cards.length - 1];
      if (!input.spot.hit.has(card.id)) {
        // 안 맞는 카드 — 몸통과 딸린 조각 모두 흑백·7%(scene.css .scene-card.spot-rest)
        inst.dim = true;
        for (const r of rects.slice(own.rects)) r.dim = true;
        for (const q of quads.slice(own.quads)) q.dim = true;
        for (const q of textQuads.slice(own.text)) q.dim = true;
      } else {
        // 맞는 카드(.scene-card.spot-hit) — 필터 색 2px 테두리 + 빛(0 0 18px) + 아래 그림자(0 10px 24px), 그다음 카드 가운데 기준으로 딸린 조각까지 1.35배·위로 3px
        const fc = input.spot.color ?? ACCENT;
        if (!rules?.transparentBody && rules?.border !== "none") {
          inst.border = hexRgba(fc);
          inst.previewBorder = { on: inst.border, off: inst.border };
          inst.borderWidth = 2;
          rects.push({ x: card.x - 6, y: card.y - 6, w: w + 12, h: h + 12, radius: 18, fill: [0, 0, 0, 0], border: hexRgba(fc, 0.45), borderWidth: 6, owner });
          rects.push({ x: card.x - 14, y: card.y - 14, w: w + 28, h: h + 28, radius: 26, fill: [0, 0, 0, 0], border: hexRgba(fc, 0.18), borderWidth: 8, owner });
          for (const [grow, dy, a] of [[-2, 6, 0.35], [4, 8, 0.2], [10, 10, 0.12]] as const)
            rects.push({ x: card.x - grow, y: card.y + dy, w: w + grow * 2, h: h + grow, radius: 12 + grow, fill: [0, 0, 0, a], border: [0, 0, 0, 0], borderWidth: 0, owner, under: true });
        }
        const lift = <T extends { x: number; y: number; w: number; h: number }>(b: T): T =>
          ({ ...b, ...spotlightPoint({ ...card, w, h }, b), w: b.w * SPOT_SCALE, h: b.h * SPOT_SCALE });
        if (inst.hitExtras) inst.hitExtras = inst.hitExtras.map(lift);
        Object.assign(inst, lift(inst), { radius: inst.radius * SPOT_SCALE, borderWidth: inst.borderWidth * SPOT_SCALE, hitScale: SPOT_SCALE });
        for (let i = own.rects; i < rects.length; i++) rects[i] = { ...lift(rects[i]), radius: rects[i].radius * SPOT_SCALE, borderWidth: rects[i].borderWidth * SPOT_SCALE };
        for (let i = own.quads; i < quads.length; i++) quads[i] = lift(quads[i]);
        for (const q of textQuads.slice(own.text)) q.place = lift({ x: q.x, y: q.y, w: q.w, h: q.h });
      }
    }
  });

  for (const q of textQuads) {
    requests.push({ id: q.id, key: q.key, w: q.w, h: q.h, sources: [], draw: q.draw });
    const at = q.place ?? q;
    quads.push({ ...(q.group ? { group: q.group } : {}), id: q.id, x: at.x, y: at.y, w: at.w, h: at.h, ...(q.hideLow ? { hideLow: true } : null), ...(q.owner ? { owner: q.owner } : null), ...(q.dim ? { dim: true } : null) });
  }

  return { requests, cards, ...buildGpuConnections(input), rects, quads, undrawable };
}

/** 선택에 따라 생기는 포트·이름표·bleed까지 바뀐 카드만 만들고 나머지 굽기 요청을 보존한다. */
export function patchGpuSceneSelection(model: GpuSceneModel, input: GpuSceneInput, selected: ReadonlySet<string>, order: readonly string[]): GpuSceneModel {
  const changed = new Set(input.cards.filter(({ card }) => selected.has(card.id) !== input.selected.has(card.id)).map(({ card }) => card.id));
  const patch = patchGpuSceneCards(model, { ...input, selected, build: { ...input.build, isSelected: id => selected.has(id) } }, changed, order);
  if (patch !== model) scenePatches.delete(patch); // 선택 전환은 예약 슬롯과 전체 구성원이 확인된 아래 경로만 부분 갱신한다.
  if (!input.reserveSelection || patch === model) return patch;
  const capacity = new Map(model.cards.map(card => [card.id, card.selectionSlots]));
  const result = { ...patch, cards: patch.cards.map(card => card.selectionSlots === capacity.get(card.id) ? card : { ...card, selectionSlots: capacity.get(card.id) }) };
  const members = new Set(model.cards.map(card => card.id));
  if (result.cards.length === model.cards.length && result.cards.every(card => members.delete(card.id))) {
    const removed = new Set([...changed, ...model.quads.filter(q => q.owner && changed.has(q.owner)).map(q => q.id)]);
    const requests = new Set([...changed, ...result.quads.filter(q => q.owner && changed.has(q.owner)).map(q => q.id)]);
    scenePatches.set(result, { base: model.cards, cards: result.cards.filter(card => changed.has(card.id)), order: result.cards,
      rects: result.rects.filter(r => r.owner && changed.has(r.owner)), quads: result.quads.filter(q => q.owner && changed.has(q.owner)),
      requests: result.requests.filter(r => requests.has(r.id)), removed });
  }
  return result;
}

/** 내용·측정이 바뀐 카드(그 내용을 읽는 카드 포함)의 조각만 교체한다. */
export function patchGpuSceneCards(model: GpuSceneModel, input: GpuSceneInput, changed: ReadonlySet<string>, order: readonly string[]): GpuSceneModel {
  if (!changed.size) return model;
  const patch = buildGpuScene({ ...input, cards: input.cards.filter(({ card }) => changed.has(card.id)), groups: [], lines: [], dots: [] });
  const requests = new Set([...changed, ...model.quads.filter(q => q.owner && changed.has(q.owner)).map(q => q.id)]);
  const boxes = new Map([...model.cards, ...patch.cards].map(card => [card.id, card]));
  const result = { ...model,
    cards: order.flatMap((id, z) => { const card = boxes.get(id); return card ? [card.z === z ? card : { ...card, z }] : []; }),
    requests: [...model.requests.filter(r => !requests.has(r.id)), ...patch.requests],
    rects: [...model.rects.filter(r => !r.owner || !changed.has(r.owner)), ...patch.rects],
    quads: [...model.quads.filter(q => !q.owner || !changed.has(q.owner)), ...patch.quads],
    undrawable: [...model.undrawable.filter(id => !changed.has(id)), ...patch.undrawable],
  };
  if (result.cards.length === model.cards.length && order.length === model.cards.length && order.every((id, i) => id === model.cards[i].id && result.cards[i].id === id))
    scenePatches.set(result, { base: model.cards, cards: result.cards.filter(card => changed.has(card.id)),
      rects: patch.rects, quads: patch.quads, requests: patch.requests, removed: requests });
  return result;
}

type ConnectionInput = Pick<GpuSceneInput, "lines" | "dots"> & { curveTolerance?: number };
type Connections = { lines: GpuLine[]; dots: GpuDot[] };
const connectionSources = new WeakMap<Connections, ConnectionInput>();
export function buildGpuConnections(input: ConnectionInput, previous?: Connections): Connections {
  const before = previous && connectionSources.get(previous);
  const oldIds = input.curveTolerance && before ? new Map(before.lines.map((line, i) => [line.id, i])) : undefined;
  const lines: GpuLine[] = input.lines.map(({ id, d, cls }, index) => {
    const i = id && oldIds ? oldIds.get(id) : index;
    if (before && i !== undefined && before.curveTolerance === input.curveTolerance && before.lines[i]?.id === id && before.lines[i]?.d === d && before.lines[i].cls === cls) return previous!.lines[i];
    const st = edgeStyle(cls);
    return { ...(input.curveTolerance && id ? { id } : {}), points: new Float32Array(flattenPath(d, 16, input.curveTolerance)), color: /\bspot-rest\b/.test(cls) ? dimRgba(st.color) : st.color, width: st.width, dash: st.dash, gap: st.gap };
  });
  const dots: GpuDot[] = input.dots.map((p, i) => before?.dots[i]?.x === p.x && before.dots[i].y === p.y && before.dots[i].cls === p.cls
    ? previous!.dots[i] : ({ x: p.x, y: p.y, r: 5, fill: dotColor(p.cls), border: hexRgba("#14161a"),
      ...(/\bidle\b/.test(p.cls) ? { hideLow: true } : null), ...(/\bspot-rest\b/.test(p.cls) ? { dim: true } : null) }));
  if (input.curveTolerance && previous && lines.length === previous.lines.length && dots.length === previous.dots.length
    && lines.every((line, i) => line === previous.lines[i]) && dots.every((dot, i) => dot === previous.dots[i])) return previous;
  const result = { lines, dots };
  connectionSources.set(result, input);
  return result;
}

/** 스포트라이트 흐림(.spot-rest — grayscale + opacity .07)을 선 색에 — 모양은 셰이더 표식(dim)으로 같은 값을 낸다 */
function dimRgba(c: Rgba): Rgba {
  const l = c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;
  return [l, l, l, c[3] * 0.07];
}

function lighten(c: Rgba, k: number): Rgba {
  return [c[0] + (1 - c[0]) * k, c[1] + (1 - c[1]) * k, c[2] + (1 - c[2]) * k, c[3]];
}

/** color-mix(in srgb, <hex> k, rgba(base)) 근사 */
function mixRgbaCss(hex: string, k: number, base: [number, number, number, number]): string {
  const [r, g, b] = hexRgba(hex);
  return `rgba(${Math.round((r * k + (base[0] / 255) * (1 - k)) * 255)},${Math.round((g * k + (base[1] / 255) * (1 - k)) * 255)},${Math.round((b * k + (base[2] / 255) * (1 - k)) * 255)},${(base[3] * (1 - k) + k).toFixed(3)})`;
}
