import type { BoardHitShape } from "../../../lib/boardDraw/types";
import { strokePointHit } from "../../../lib/sceneStroke";

export interface HitBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  hitShape?: BoardHitShape;
  hitScale?: number;
  transparentBody?: boolean;
  hitExtras?: readonly { x: number; y: number; w: number; h: number }[];
}

export interface HitRect { l: number; t: number; r: number; b: number }
export interface HitIndex {
  readonly cell: number;
  readonly cells: Map<string, HitBox[]>;
  readonly boxes: readonly HitBox[];
  readonly large: HitBox[];
  readonly byId: ReadonlyMap<string, HitBox>;
  readonly order: ReadonlyMap<HitBox, number>;
}

/** 전체 절대 위치 표에서 실제 이동만 고른다. 이름표/포트 등 추가 영역도 같은 양만큼 옮긴다. */
export function hitPositionChanges(ix: HitIndex, positions?: ReadonlyMap<string, { x: number; y: number }>): HitBox[] {
  const changed: HitBox[] = [];
  if (positions) for (const [id, point] of positions) {
    const box = ix.byId.get(id);
    if (!box || (box.x === point.x && box.y === point.y)) continue;
    const dx = point.x - box.x, dy = point.y - box.y;
    changed.push({ ...box, ...point, hitExtras: box.hitExtras?.map(extra => ({ ...extra, x: extra.x + dx, y: extra.y + dy })) });
  }
  return changed;
}

const hitSources = new WeakMap<HitIndex, readonly HitBox[]>();

function buckets(box: HitBox, cell: number): string[] | null {
  const areas = [box, ...(box.hitExtras ?? [])];
  const left = Math.floor(Math.min(...areas.map(b => b.x)) / cell), top = Math.floor(Math.min(...areas.map(b => b.y)) / cell);
  const right = Math.floor(Math.max(...areas.map(b => b.x + b.w)) / cell), bottom = Math.floor(Math.max(...areas.map(b => b.y + b.h)) / cell);
  if (![left, top, right, bottom].every(Number.isSafeInteger) || (right - left + 1) * (bottom - top + 1) > 4096) return null;
  const keys: string[] = [];
  for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) keys.push(x + "," + y);
  return keys;
}

/** 같은 모습의 현재 기하만 반영한다. 추가·삭제·순서는 모습 재구성에서 처리한다. */
export function updateHitIndex(ix: HitIndex, boxes: readonly HitBox[]): void {
  for (const next of boxes) {
    const box = ix.byId.get(next.id);
    if (!box) continue;
    const sameExtras = box.hitExtras === next.hitExtras || (box.hitExtras?.length ?? 0) === (next.hitExtras?.length ?? 0)
      && (box.hitExtras ?? []).every((b, i) => { const n = next.hitExtras![i]; return b.x === n.x && b.y === n.y && b.w === n.w && b.h === n.h; });
    if (box.x === next.x && box.y === next.y && box.w === next.w && box.h === next.h && sameExtras) { Object.assign(box, next); continue; }
    if (![next.x, next.y, next.w, next.h].every(Number.isFinite) || next.w < 0 || next.h < 0) throw new RangeError("invalid hit box");
    const before = buckets(box, ix.cell);
    if (before) for (const key of before) {
      const list = ix.cells.get(key); if (!list) continue;
      const index = list.indexOf(box); if (index >= 0) list.splice(index, 1);
      if (!list.length) ix.cells.delete(key);
    }
    else { const index = ix.large.indexOf(box); if (index >= 0) ix.large.splice(index, 1); }
    Object.assign(box, next);
    const after = buckets(box, ix.cell);
    if (after) for (const key of after) { const list = ix.cells.get(key) ?? []; list.push(box); ix.cells.set(key, list); }
    else ix.large.push(box);
  }
}

/** Mutates previous boxes/buckets in place; callers must own the index. A matching patch updates only changed bodies and extra-area buckets. */
export function refreshHitIndex(previous: HitIndex | null | undefined, boxes: readonly HitBox[], positions?: ReadonlyMap<string, { x: number; y: number }>, patch?: { base: readonly HitBox[]; cards: readonly HitBox[]; order?: readonly Pick<HitBox, "id" | "z">[] }): HitIndex {
  const partial = !!previous && !!patch && hitSources.get(previous) === patch.base;
  const next = (partial ? patch!.cards : boxes).map(box => {
    const point = positions?.get(box.id);
    const x = point ? point.x : box.x, y = point ? point.y : box.y;
    // GPU 색·굽기 자료는 판정에 쓰지 않는다. 생략된 판정 필드도 명시해 이전 값을 지운다.
    return { id: box.id, x, y, w: box.w, h: box.h, z: box.z,
      hitShape: box.hitShape, hitScale: box.hitScale, transparentBody: box.transparentBody,
      hitExtras: x !== box.x || y !== box.y ? box.hitExtras?.map(extra => ({ ...extra,
        x: extra.x + x - box.x, y: extra.y + y - box.y })) : box.hitExtras };
  });
  if (partial) {
    for (const box of next) if (![box.x, box.y, box.w, box.h, box.z].every(Number.isFinite) || box.w < 0 || box.h < 0)
      throw new RangeError("invalid hit box");
    if (patch!.order && (patch!.order.length !== previous!.boxes.length || new Set(patch!.order.map(card => card.id)).size !== previous!.boxes.length
      || patch!.order.some(card => !previous!.byId.has(card.id) || !Number.isFinite(card.z)))) throw new RangeError("invalid hit order");
    updateHitIndex(previous!, next);
    if (patch!.order) {
      const ordered = patch!.order.map(card => { const box = previous!.byId.get(card.id)!; box.z = card.z; return box; });
      const ix = { ...previous!, boxes: ordered, order: new Map(ordered.map((box, i) => [box, i])) };
      hitSources.set(ix, boxes); return ix;
    }
    hitSources.set(previous!, boxes);
    return previous!;
  }
  if (!previous || previous.boxes.length !== next.length || next.some(box => !previous.byId.has(box.id))) {
    const ix = buildHitIndex(next); hitSources.set(ix, boxes); return ix;
  }
  for (const box of next) if (![box.x, box.y, box.w, box.h, box.z].every(Number.isFinite) || box.w < 0 || box.h < 0)
    throw new RangeError("invalid hit box");
  // 선택 포트 추가·제거도 해당 격자만 고친다. 생략된 extras는 지워야 옛 격자에서 빠진다.
  updateHitIndex(previous, next);
  const ordered = next.map(box => previous.byId.get(box.id)!);
  const ix = { ...previous, boxes: ordered, order: new Map(ordered.map((box, i) => [box, i])) };
  hitSources.set(ix, boxes); return ix;
}

export function buildHitIndex(boxes: HitBox[], cell = 256): HitIndex {
  if (!Number.isFinite(cell) || cell <= 0) throw new RangeError("cell must be positive and finite");
  const cells = new Map<string, HitBox[]>();
  const large: HitBox[] = [];
  for (const box of boxes) {
    if (![box.x, box.y, box.w, box.h, box.z].every(Number.isFinite) || box.w < 0 || box.h < 0)
      throw new RangeError("invalid hit box");
    const keys = buckets(box, cell);
    if (!keys) large.push(box);
    else for (const key of keys) { const list = cells.get(key) ?? []; list.push(box); cells.set(key, list); }
  }
  return { cell, cells, boxes: [...boxes], large, byId: new Map(boxes.map(box => [box.id, box])), order: new Map(boxes.map((box, i) => [box, i])) };
}

export function hitTop(ix: HitIndex, x: number, y: number, ranks?: ReadonlyMap<string, number>): HitBox | null {
  let top: HitBox | null = null;
  const test = (box: HitBox) => {
    // 같은 순서이면 나중에 그린 카드가 위에 오도록 원래 입력 순서를 보존한다.
    const extra = box.hitExtras?.some(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    const z = ranks?.get(box.id) ?? box.z, topZ = top ? ranks?.get(top.id) ?? top.z : -Infinity;
    if ((extra || (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h)) && (!top || z > topZ ||
      (z === topZ && ix.order.get(box)! > ix.order.get(top)!))) {
      const shape = box.hitShape, scale = box.hitScale ?? 1;
      if (extra || shape?.kind !== "path" || strokePointHit(shape.segments, (x - box.x) / scale, (y - box.y) / scale, shape.width)) top = box;
    }
  };
  (ix.cells.get(Math.floor(x / ix.cell) + "," + Math.floor(y / ix.cell)) ?? []).forEach(test);
  ix.large.forEach(test);
  return top;
}

export function queryRect(ix: HitIndex, r: HitRect): HitBox[] {
  if (![r.l, r.t, r.r, r.b].every(Number.isFinite) || r.l > r.r || r.t > r.b) return [];
  const found = new Set<HitBox>();
  const left = Math.floor(r.l / ix.cell), top = Math.floor(r.t / ix.cell);
  const right = Math.floor(r.r / ix.cell), bottom = Math.floor(r.b / ix.cell);
  const add = (box: HitBox) => {
    if (box.x <= r.r && box.x + box.w >= r.l && box.y <= r.b && box.y + box.h >= r.t) found.add(box);
  };
  // 화면 맞춤처럼 빈 칸이 아주 많은 질의는 전체 카드 수까지만 읽는다.
  if (![left, top, right, bottom].every(Number.isSafeInteger) || (right - left + 1) * (bottom - top + 1) > ix.cells.size) ix.boxes.forEach(add);
  else for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++)
    (ix.cells.get(x + "," + y) ?? []).forEach(add);
  ix.large.forEach(add);
  return [...found];
}

export function isOccluded(ix: HitIndex, box: HitBox): boolean {
  return queryRect(ix, { l: box.x, t: box.y, r: box.x + box.w, b: box.y + box.h }).some((other) =>
    !other.transparentBody && other.hitShape?.kind !== "path" && other.id !== box.id && other.z > box.z && box.w > 0 && box.h > 0 && other.w > 0 && other.h > 0 &&
    other.x < box.x + box.w && other.x + other.w > box.x &&
    other.y < box.y + box.h && other.y + other.h > box.y,
  );
}
