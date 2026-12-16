export const SCENE_MIN_ZOOM = 0.05;
export const SCENE_MAX_ZOOM = 2.5;
// 뷰포트 밖 이 canvas px 까지는 카드를 유지한다(가장자리 팝인 완화). 다이얼: 줄이면 메모리↓·팝인↑
export const SCENE_CULL_MARGIN = 1500;
// 보이는 범위(viewRect)는 네 변 중 하나가 이 canvas px 넘게 움직일 때만 새로 잡는다 — 팬·줌마다
// SceneBoard 전체를 다시 그리지 않게. 여백의 1/3 이라 갱신 전에도 나머지 2/3 가 팝인을 막는다.
export const SCENE_CULL_REFRESH_DISTANCE = SCENE_CULL_MARGIN / 3;
// 툴바에 보이는 % 가 이 값 이하이면 카드의 작은 조각을 숨긴다(Jay 2026-09-29 시안 승인, scene.css '멀리서 볼 때 단순화').
export const SCENE_LOD_PCT = 25;

export interface SceneCamera {
  z: number;
  x: number;
  y: number;
}

/** 내용 층의 미확정 이동량. 카메라·격자·저장 좌표와 분리한다. */
export function createSceneContentOffset() {
  let point = { x: 0, y: 0 };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => point,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (x: number, y: number) => {
      if (point.x === x && point.y === y) return;
      point = { x, y }; listeners.forEach(listener => listener());
    },
  };
}
export type SceneContentOffset = ReturnType<typeof createSceneContentOffset>;

export interface SceneViewportSize {
  width: number;
  height: number;
}

export interface SceneWorldRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SceneViewRect {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** 씬 패널의 왼쪽 자리(보드 px) — 탭 왼쪽에 맞추고, 오른쪽으로 넘치면 탭 오른쪽 끝에 맞춘다. 탭이 보드 밖이어도 패널은 보드 안에 둔다(보드가 더 좁으면 왼쪽을 지킨다). */
export function sceneIoPanelLeft(tabLeft: number, tabRight: number, boardWidth: number, panelWidth: number): number {
  const fits = tabLeft + panelWidth <= boardWidth - 8;
  return Math.max(8, Math.min(fits ? tabLeft : tabRight - panelWidth, boardWidth - panelWidth - 8));
}

/** 미니맵의 '보는 영역' 상자(미니맵 px) — 지도 안으로 자르고 정수 px 로 반올림한다(2026-09-29). 25% 이하에서는 상자가
 *  지도 가장자리에서 잘려 걸음마다 크기가 0.2px 씩 바뀌었고, 그때마다 미니맵을 다시 칠했다(60걸음 133ms → 상자만 숨기면
 *  12ms 실측). 조금이라도 보이면 최소 1px — 반올림으로 0 이 되어 테두리가 사라지지 않게(Codex).
 *  ★폭·높이는 '잘린 실제 크기'를 반올림한다. 양 끝을 따로 반올림해 빼면 상자가 옮겨지기만 해도 50·51px 로 번갈아 바뀌어
 *  (37%·88% 처럼 잘리지 않는 배율에서도) 걸음마다 다시 칠했다(실측 37% Paint 16 → 107ms). */
export function minimapViewBox(
  left: number,
  top: number,
  right: number,
  bottom: number,
  mapW: number,
  mapH: number,
): { x: number; y: number; w: number; h: number } {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
  const [cl, ct, cr, cb] = [clamp(left, mapW), clamp(top, mapH), clamp(right, mapW), clamp(bottom, mapH)];
  const size = (from: number, to: number) => (to > from ? Math.max(1, Math.round(to - from)) : 0);
  const [w, h] = [size(cl, cr), size(ct, cb)];
  // 크기를 정한 뒤 위치를 지도 안으로 다시 넣는다 — 오른쪽·아래 끝에 1px 미만만 걸친 상자가 반올림으로 지도 밖(x=폭)에
  //  놓여 안 보이지 않게(Codex).
  const place = (from: number, span: number, max: number) => Math.max(0, Math.min(Math.round(from), max - span));
  return { x: place(cl, w, mapW), y: place(ct, h, mapH), w, h };
}

/** 카드끼리 이은 선 곡선(x1 → x1+bend … x2-bend → x2)의 실제 가로 끝 — 거꾸로(오른쪽→왼쪽) 이은 선은 카드 밖으로 굽는다(묶음 리뷰 6 B2).
 *  조절점까지 넣으면 그림이 쓸데없이 작아져, 곡선 x(t) 의 극값(미분 = 2차식의 근)만 더한다. 목록·페이지 미리보기(sceneKeep)와 판 미니맵이 같이 쓴다 */
export function linkCurveXRange(x1: number, x2: number, bend: number): [number, number] {
  const p1 = x1 + bend, p2 = x2 - bend;
  const at = (t: number) => (1 - t) ** 3 * x1 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * x2;
  const a = -x1 + 3 * p1 - 3 * p2 + x2, b = 2 * (x1 - 2 * p1 + p2), c = p1 - x1; // x'(t)/3 = a t² + b t + c
  const disc = b * b - 4 * a * c;
  const roots = Math.abs(a) < 1e-9 ? (b ? [-c / b] : []) : disc < 0 ? [] : [(-b + Math.sqrt(disc)) / (2 * a), (-b - Math.sqrt(disc)) / (2 * a)];
  const xs = [x1, x2, ...roots.filter(t => t > 0 && t < 1).map(at)];
  return [Math.min(...xs), Math.max(...xs)];
}

/** 씬 파일·저장본에서 온 확대값을 화면이 만들 수 있는 범위로 맞춘다 — 범위 밖(z:3·z:0·NaN)이면 점 격자 층의 64px 여백
 *  가정(최대 22px×2.5)이 깨지고, 0 이면 격자 계산이 NaN 이 된다(Codex 2026-09-29). */
export function clampSceneZoom(z: number | undefined): number {
  return Number.isFinite(z) ? Math.min(SCENE_MAX_ZOOM, Math.max(SCENE_MIN_ZOOM, z as number)) : 1;
}

export function clientToScenePoint(
  clientX: number,
  clientY: number,
  viewportLeft: number,
  viewportTop: number,
  camera: SceneCamera,
) {
  return {
    x: (clientX - viewportLeft - camera.x) / camera.z,
    y: (clientY - viewportTop - camera.y) / camera.z,
  };
}

export function sceneViewRect(
  camera: SceneCamera,
  viewport: SceneViewportSize,
): SceneViewRect {
  return {
    l: -camera.x / camera.z,
    t: -camera.y / camera.z,
    r: (viewport.width - camera.x) / camera.z,
    b: (viewport.height - camera.y) / camera.z,
  };
}

export function sameSceneViewRect(
  left: SceneViewRect | null,
  right: SceneViewRect,
  eps = SCENE_CULL_REFRESH_DISTANCE,
) {
  return (
    !!left &&
    Math.abs(left.l - right.l) <= eps &&
    Math.abs(left.t - right.t) <= eps &&
    Math.abs(left.r - right.r) <= eps &&
    Math.abs(left.b - right.b) <= eps
  );
}

/** 보이는 범위 ± 여백 = 컬링 범위 — 카드·연결선 컬링이 함께 쓰는 단 하나의 기준 사각형. */
export function sceneCullRect(view: SceneViewRect, margin = SCENE_CULL_MARGIN): SceneViewRect {
  return { l: view.l - margin, t: view.t - margin, r: view.r + margin, b: view.b + margin };
}

/** 컬링 다시 확정 판정의 자료 — 한 렌더의 묶음. cards = 숨기지 않았고 늘 그리는 카드(keepIds)가 아닌 카드의 사각형,
 *  edges = 일반 연결선의 끝점 상자(그리기와 같은 edgeEnds 결과, 컬링 전 전부). */
export interface SceneCullItems {
  cards: readonly SceneWorldRect[];
  edges: readonly SceneViewRect[];
}

/** 화면을 끄는 동안 컬링 범위를 다시 확정해야 하나 — 새 컬링 범위와 겹치는데 지금 확정한 범위와는 안 겹치는(=새로 붙여야 할)
 *  카드·연결선이 하나라도 있으면 참. 나가기만 하는 것은 다음 확정까지 붙여 두면 되니 거짓이다(2026-11-10 격리 실측: 그릴 대상이
 *  그대로인 다시 그리기가 끄는 동안 덜컥거림의 큰 몫이었다). 겹침 판정은 SceneBoard 의 카드·연결선 컬링 식과 같다. */
export function sceneCullNeedsCommit(committed: SceneViewRect | null, next: SceneViewRect, items: SceneCullItems): boolean {
  if (!committed) return true;
  const hitCard = (c: SceneWorldRect, r: SceneViewRect) => c.x <= r.r && c.x + c.w >= r.l && c.y <= r.b && c.y + c.h >= r.t;
  const hitBox = (e: SceneViewRect, r: SceneViewRect) => !(e.r < r.l || e.l > r.r || e.b < r.t || e.t > r.b);
  return (
    items.cards.some((c) => hitCard(c, next) && !hitCard(c, committed)) ||
    items.edges.some((e) => hitBox(e, next) && !hitBox(e, committed))
  );
}

/** 컬링 대상 집합이 달라졌나 — 들어오는 것뿐 아니라 빠지는 카드·연결선도 센다. 줌을 쉬었을 때 한 번 정리할지 정한다
 *  (확대하면 빠지기만 해서 sceneCullNeedsCommit 은 거짓이지만, 그대로 두면 화면 밖 카드가 계속 붙어 있다). */
export function sceneCullSetChanged(committed: SceneViewRect | null, next: SceneViewRect, items: SceneCullItems): boolean {
  if (!committed) return true;
  const hitCard = (c: SceneWorldRect, r: SceneViewRect) => c.x <= r.r && c.x + c.w >= r.l && c.y <= r.b && c.y + c.h >= r.t;
  const hitBox = (e: SceneViewRect, r: SceneViewRect) => !(e.r < r.l || e.l > r.r || e.b < r.t || e.t > r.b);
  return (
    items.cards.some((c) => hitCard(c, next) !== hitCard(c, committed)) ||
    items.edges.some((e) => hitBox(e, next) !== hitBox(e, committed))
  );
}

/** 커서 아래 월드 좌표를 고정한 채 한 단계 확대하거나 축소한다. */
export function zoomSceneCameraAt(
  camera: SceneCamera,
  cursorX: number,
  cursorY: number,
  deltaY: number,
  minZoom = SCENE_MIN_ZOOM,
  maxZoom = SCENE_MAX_ZOOM,
): SceneCamera {
  const nextZoom = Math.min(
    maxZoom,
    Math.max(minZoom, camera.z * (deltaY < 0 ? 1.1 : 1 / 1.1)),
  );
  if (nextZoom === camera.z) return camera;
  const ratio = nextZoom / camera.z;
  return {
    z: nextZoom,
    x: cursorX - (cursorX - camera.x) * ratio,
    y: cursorY - (cursorY - camera.y) * ratio,
  };
}

export function centerSceneCamera(
  camera: SceneCamera,
  viewport: SceneViewportSize,
  worldX: number,
  worldY: number,
): SceneCamera {
  return {
    z: camera.z,
    x: viewport.width / 2 - worldX * camera.z,
    y: viewport.height / 2 - worldY * camera.z,
  };
}

export function panSceneCamera(
  camera: SceneCamera,
  deltaX: number,
  deltaY: number,
): SceneCamera {
  return { z: camera.z, x: camera.x + deltaX, y: camera.y + deltaY };
}

/** 월드 사각형들이 화면 안에 여백을 두고 들어오도록 카메라를 계산한다. */
export function frameSceneRects(
  rects: readonly SceneWorldRect[],
  viewport: SceneViewportSize,
  maxZoom: number,
  padding = 0.82,
  minZoom = SCENE_MIN_ZOOM,
): SceneCamera | null {
  if (!rects.length) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of rects) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }

  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const zoom = Math.min(
    maxZoom,
    Math.max(
      minZoom,
      Math.min((viewport.width * padding) / width, (viewport.height * padding) / height),
    ),
  );
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return {
    z: zoom,
    x: viewport.width / 2 - centerX * zoom,
    y: viewport.height / 2 - centerY * zoom,
  };
}
