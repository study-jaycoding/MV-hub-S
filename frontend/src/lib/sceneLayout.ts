// 선택 노드 정렬(auto-arrange, H) — 연결 흐름(소스=왼쪽 → 타깃=오른쪽)에 따라 열(column)을 나누고,
// 열 안에서는 현재 세로순서(y)를 보존해 가지런히 배치한다. 열끼리는 세로 가운데를 맞춘다(11-26).
//  · 순서를 흐트리지 않음: 가로=연결 깊이, 세로=현재 y 순서.
//  · 위치에 맞게: 선택영역의 좌상단을 앵커로 삼아 대략 제자리에서 정돈된다.
// 순수 함수(부수효과 없음) — 각 노드의 새 좌표만 계산해 반환. 테스트 대상.
export interface LayoutNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface LayoutLink {
  from: string;
  to: string;
}

export type AlignWay = "x+" | "x-" | "y+" | "y-";

/** 선택 노드끼리의 연결 깊이 — 소스로부터 가장 긴 경로. 사이클은 방문 표시로 막는다(back-edge 는 깊이 0 취급).
 *  선택 밖으로 나가는 연결은 보지 않는다. linked = 선택 안에 연결이 하나라도 있나. 자동 정렬(arrangeNodes)·줄 맞추기(alignNodes)가 같이 쓴다. */
function linkDepths(ids: Set<string>, links: LayoutLink[]): { depth: Map<string, number>; linked: boolean } {
  const preds = new Map<string, Set<string>>();
  for (const id of ids) preds.set(id, new Set());
  let linked = false;
  for (const l of links) {
    if (l.from === l.to) continue;
    if (ids.has(l.from) && ids.has(l.to)) { preds.get(l.to)!.add(l.from); linked = true; }
  }
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const calc = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // 사이클 방어
    visiting.add(id);
    let d = 0;
    for (const p of preds.get(id)!) d = Math.max(d, calc(p) + 1);
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const id of ids) calc(id);
  return { depth, linked };
}

const FLOW_COL_GAP = 60; // 연결 흐름 열 사이(선·점 자리) — 자동 정렬의 열 간격과 같다
const FLOW_STACK_GAP = 28; // 같은 열 노드 사이 — 자동 정렬의 행 간격과 같다

/** 줄 맞추기 — 후디니식 'A 누른 채 끌기'(Jay 11-26, SideFX network/layout). 캔버스와 어셋 그래프가 같이 쓴다. 기준 노드는 그 자리.
 *  · 고른 노드끼리 연결이 없으면: 나머지가 끄는 방향(way) 쪽으로 가까운 것부터(지금 순서 그대로) 기준 옆에 gap 을 두고 한 줄로 붙는다.
 *    가로 줄은 윗변을, 세로 줄은 왼변을 기준에 맞춘다(크기가 다른 카드도 가지런히).
 *  · 연결이 있으면(links — 캔버스): 연결 순서대로 열을 둔다(소스 → 받는 쪽 — 자동 정렬의 깊이와 같다). 같은 열은 끄는 방향과 직각으로 지금 순서대로
 *    쌓고, 모든 열을 같은 가운데 줄에 맞춘다 — 입력 둘이 위아래로, 받는 리스트가 그 가운데 옆에(Jay 11-26 이미지 2). **나머지 카드는 늘 끄는 방향 쪽에**
 *    선다 — 받는 카드를 누르고 위로 끌면 입력이 위에, 입력을 누르고 오른쪽으로 끌면 받는 카드가 오른쪽에(Jay 11-26: 전에는 흐름 방향을 끄는 방향에
 *    고정해, 받는 카드에서 위로 끌면 입력이 아래로 갔다).
 *  좌표 = 좌상단. 순수 함수. */
export function alignNodes(
  nodes: LayoutNode[], refId: string, way: AlignWay, gap = 40, links: LayoutLink[] = [],
): Record<string, { x: number; y: number }> {
  const ref = nodes.find((node) => node.id === refId);
  if (!ref) return {};
  const horizontal = way[0] === "x", dir = way[1] === "+" ? 1 : -1;
  const { depth, linked } = linkDepths(new Set(nodes.map((node) => node.id)), links);
  if (linked) return alignFlow(nodes, ref, horizontal, dir, depth);
  const along = (node: LayoutNode) => (horizontal ? node.x : node.y);
  const size = (node: LayoutNode) => (horizontal ? node.w : node.h);
  const others = nodes.filter((node) => node.id !== refId)
    .sort((a, b) => (along(a) - along(b)) * dir || (a.id < b.id ? -1 : 1));
  const out: Record<string, { x: number; y: number }> = { [ref.id]: { x: ref.x, y: ref.y } };
  let edge = dir > 0 ? along(ref) + size(ref) : along(ref); // 다음 노드가 붙을 변
  for (const node of others) {
    const at = dir > 0 ? edge + gap : edge - gap - size(node);
    out[node.id] = horizontal ? { x: at, y: ref.y } : { x: ref.x, y: at };
    edge = dir > 0 ? at + size(node) : at;
  }
  return out;
}

/** 연결 흐름 줄 맞추기(alignNodes 의 연결 있는 길) — 흐름 축 위의 거리(m)와 가로지르는 축(c)으로 먼저 놓고, 나머지 카드가 기준의 반대편에 오면
 *  거울로 뒤집은 뒤(나머지는 늘 끄는 방향 쪽), 기준 노드가 제자리에 오게 통째로 옮긴다. 열 안에서는 흐름 방향의 앞 변을 맞춘다. */
function alignFlow(nodes: LayoutNode[], ref: LayoutNode, horizontal: boolean, dir: number, depth: Map<string, number>) {
  const main = (node: LayoutNode) => (horizontal ? node.w : node.h);
  const crossSize = (node: LayoutNode) => (horizontal ? node.h : node.w);
  const crossAt = (node: LayoutNode) => (horizontal ? node.y : node.x);
  const cols = new Map<number, LayoutNode[]>();
  for (const node of nodes) {
    const d = depth.get(node.id) ?? 0;
    cols.set(d, [...(cols.get(d) ?? []), node]);
  }
  const placed = new Map<string, { m: number; c: number }>();
  let m = 0;
  for (const key of [...cols.keys()].sort((a, b) => a - b)) {
    const col = cols.get(key)!.sort((a, b) => crossAt(a) - crossAt(b) || (a.id < b.id ? -1 : 1));
    let c = -(col.reduce((sum, node) => sum + crossSize(node), 0) + FLOW_STACK_GAP * (col.length - 1)) / 2; // 열을 가운데 줄(0)에 맞춘다
    for (const node of col) {
      placed.set(node.id, { m, c });
      c += crossSize(node) + FLOW_STACK_GAP;
    }
    m += Math.max(...col.map(main)) + FLOW_COL_GAP;
  }
  // 나머지 카드가 기준보다 흐름의 앞쪽(m 이 큰 쪽)에 많은가 — 끄는 방향과 다르면 뒤집는다. 같은 열뿐이면(평균 0) 끄는 방향으로 흐른다.
  const mid = (node: LayoutNode) => placed.get(node.id)!.m + main(node) / 2;
  const others = nodes.filter((node) => node !== ref);
  const lean = Math.sign(others.reduce((sum, node) => sum + mid(node) - mid(ref), 0)) || 1;
  const mirrored = lean !== dir;
  const real = (node: LayoutNode) => {
    const p = placed.get(node.id)!, along = mirrored ? -(p.m + main(node)) : p.m;
    return horizontal ? { x: along, y: p.c } : { x: p.c, y: along };
  };
  const origin = real(ref), dx = ref.x - origin.x, dy = ref.y - origin.y;
  return Object.fromEntries(nodes.map((node) => { const r = real(node); return [node.id, { x: r.x + dx, y: r.y + dy }]; }));
}

/** 끈 거리(dx·dy, 화면 픽셀)로 줄 방향 — 가로·세로 중 많이 움직인 쪽과 그 부호. threshold 안이면 아직 없음(null). */
export function alignWayOf(dx: number, dy: number, threshold = 12): AlignWay | null {
  if (Math.hypot(dx, dy) < threshold) return null;
  return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "x+" : "x-") : (dy > 0 ? "y+" : "y-");
}

export function arrangeNodes(
  nodes: LayoutNode[],
  links: LayoutLink[],
  opts: { colGap?: number; rowGap?: number; grid?: number } = {},
): Record<string, { x: number; y: number }> {
  if (!nodes.length) return {};
  const nonNegative = (value: number | undefined, fallback: number) =>
    Number.isFinite(value) && value! >= 0 ? value! : fallback;
  const positive = (value: number | undefined, fallback: number) =>
    Number.isFinite(value) && value! > 0 ? value! : fallback;
  const finite = (value: number, fallback = 0) => Number.isFinite(value) ? value : fallback;
  const colGap = nonNegative(opts.colGap, 60); // 열 사이 가로 간격
  const rowGap = nonNegative(opts.rowGap, 28); // 같은 열 노드 사이 세로 간격
  const grid = positive(opts.grid, 22); // 최종 좌표를 이 격자에 스냅
  const snap = (v: number) => {
    const snapped = Math.round(finite(v) / grid) * grid;
    return finite(snapped);
  };
  // 직접 편집된 localStorage·외부 도구가 NaN/Infinity/0 크기를 넣어도 정렬 결과가 전파되지 않게
  // 계산용 입력만 안전화한다. 원본 노드 객체는 바꾸지 않는다.
  const safeNodes = nodes.map((node) => ({
    ...node,
    x: finite(node.x),
    y: finite(node.y),
    w: positive(node.w, 1),
    h: positive(node.h, 1),
  }));

  const ids = new Set(safeNodes.map((n) => n.id));
  const byId = new Map(safeNodes.map((n) => [n.id, n]));
  // 깊이(열) = 소스로부터 가장 긴 경로 — 선택 노드끼리의 연결만(linkDepths)
  const { depth } = linkDepths(ids, links);

  // 열별 그룹핑(가로 = 연결 깊이).
  const cols = new Map<number, string[]>();
  for (const id of ids) {
    const d = depth.get(id)!;
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d)!.push(id);
  }
  const colKeys = [...cols.keys()].sort((a, b) => a - b);

  // 앵커 = 현재 선택의 좌상단(격자 스냅) → 대략 제자리에서 정렬.
  const anchorX = snap(Math.min(...safeNodes.map((n) => n.x)));
  const anchorY = snap(Math.min(...safeNodes.map((n) => n.y)));

  const out: Record<string, { x: number; y: number }> = {};
  // ★열 안을 '행(row)'으로 묶는다: 세로로 겹치는(=가로로 나란한) 카드는 같은 행에 두어 윗변을 맞추고
  //  왼→오른쪽으로 편다. 세로로 떨어져 있으면 다음 행 → 예전처럼 세로로 쌓인다(연결 흐름과 호환).
  //  간격은 '누적 좌표'가 아니라 '한 칸 이동량(step)'을 격자에 스냅해 균일하게 만든다(anchor·step 이
  //  모두 격자 배수라 좌표도 항상 격자에 맞고, 같은 크기 카드는 간격이 완전히 균일해진다).
  let colX = anchorX;
  for (const k of colKeys) {
    // 세로(y→x) 순으로 훑으며, 앞 행과 세로로 겹치면 같은 행에 붙인다.
    const sorted = [...cols.get(k)!].sort((a, b) => {
      const A = byId.get(a)!, B = byId.get(b)!;
      return A.y - B.y || A.x - B.x || (a < b ? -1 : 1);
    });
    const rows: string[][] = [];
    let rowBottom = -Infinity;
    for (const id of sorted) {
      const n = byId.get(id)!;
      if (rows.length && n.y < rowBottom) {
        rows[rows.length - 1].push(id); // 앞 행과 세로로 겹침 → 같은 행(가로 나란)
        rowBottom = Math.max(rowBottom, n.y + n.h);
      } else {
        rows.push([id]); // 세로로 떨어짐 → 새 행
        rowBottom = n.y + n.h;
      }
    }
    let rowY = anchorY;
    let colRight = colX;
    for (const row of rows) {
      row.sort((a, b) => byId.get(a)!.x - byId.get(b)!.x || (a < b ? -1 : 1));
      let cellX = colX;
      let rowH = 0;
      for (const id of row) {
        const n = byId.get(id)!;
        out[id] = { x: cellX, y: rowY }; // 같은 행 = 같은 y(윗변 정렬), 왼→오른쪽 배치
        rowH = Math.max(rowH, n.h);
        colRight = Math.max(colRight, finite(cellX + n.w, cellX));
        cellX = snap(cellX + snap(n.w + colGap)); // step 스냅 → 좌표가 항상 격자 정렬
      }
      rowY = snap(rowY + snap(rowH + rowGap)); // 행 높이는 그 행 최고 카드 기준
    }
    colX = snap(colRight + colGap); // 다음 열 = 이 열의 오른쪽 끝 + 간격
  }
  // 열마다 세로 가운데를 맞춘다 — 가장 높은 열의 가운데 줄에(Jay 11-26 이미지 2: 받는 카드가 입력 카드 묶음의 가운데 옆에). 전에는 열마다 윗변이
  //  같아 받는 카드가 입력의 맨 위에 붙었다. 가장 높은 열은 그대로라 앵커(좌상단)와 멱등(다시 정렬해도 그대로)이 유지된다. 이동량도 격자에 스냅.
  const colIds = colKeys.map((k) => cols.get(k)!);
  const heightOf = (list: string[]) => Math.max(...list.map((id) => out[id].y + byId.get(id)!.h)) - anchorY;
  const tallest = Math.max(...colIds.map(heightOf));
  for (const list of colIds) {
    const shift = snap((tallest - heightOf(list)) / 2);
    if (shift) for (const id of list) out[id] = { x: out[id].x, y: out[id].y + shift };
  }
  return out;
}
