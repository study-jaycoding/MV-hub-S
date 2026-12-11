import { buildHitIndex, updateHitIndex, queryRect } from "../features/canvas/api";
import type { UnifiedBox } from "./useUnifiedBoard";

type PaintRect = Pick<UnifiedBox, "x" | "y" | "w" | "h">;
const overlaps = (a: PaintRect, b: PaintRect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const envelope = (rects: readonly PaintRect[]) => {
  const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
  return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y };
};

/** scene.css의 보이는 조각만 쓴다. 투명한 포트 잡기 영역·조각 사이 빈 모서리는 그림이 아니다. */
export function unifiedCardBox(box: UnifiedBox, options: {
  scale: number; shadow: boolean; glow: boolean; selected: boolean;
  fragments: readonly PaintRect[]; ports: readonly { x: number; y: number }[];
}): UnifiedBox {
  const { scale, fragments } = options;
  const surface = [box, ...fragments];
  const paint = [...surface];
  if (options.shadow) {
    // box-shadow 0 3px 12px. 흐린 가장자리는 blur의 1.5배까지 보수적으로 잡는다.
    const blur = 18 * scale;
    paint.push({ x: box.x - blur, y: box.y + 3 * scale - blur, w: box.w + blur * 2, h: box.h + blur * 2 });
  }
  if (options.glow) {
    const reach = (26 * 1.5 + 7) * scale; // .glow::after: 0 0 26px 7px
    paint.push({ x: box.x - reach, y: box.y - reach, w: box.w + reach * 2, h: box.h + reach * 2 });
  }
  const rings = options.ports.map(p => ({ x: p.x - 8 * scale, y: p.y - 8 * scale, w: 16 * scale, h: 16 * scale }));
  if (options.selected) paint.push(...rings);
  const hoverPaint = [...paint, ...options.ports.map(p => {
    const radius = 8 * 1.35 * scale; // .scene-port:hover만 1.35배
    return { x: p.x - radius, y: p.y - radius, w: radius * 2, h: radius * 2 };
  })];
  return { ...box, surface, paint, hoverPaint };
}

/** 모습이 바뀔 때 색인을 만들고, 위치는 해당 격자 칸만 고친다. 올릴 때는 겹친 이웃만 따라간다. */
export function createUnifiedStack(boxes: readonly UnifiedBox[]) {
  const index = buildHitIndex(boxes.map(box => ({ ...box, ...envelope([box, ...(box.hoverPaint ?? box.paint ?? [])]) })));
  const byId = new Map(boxes.map(box => [box.id, box]));
  const order = new Map(boxes.map((box, i) => [box.id, i]));
  const neighbors = new Map<string, UnifiedBox[]>();
  const stack = (seeds: ReadonlySet<string>, hoverId: string | null = null, limit = Infinity): Set<string> => {
    const live = new Set<string>();
    const queue = [...seeds].flatMap(id => byId.get(id) ?? []);
    for (let i = 0; i < queue.length; i++) {
      const box = queue[i];
      if (live.has(box.id)) continue;
      live.add(box.id);
      if (live.size > limit) return live; // 지나감은 상한 초과만 알면 된다. 누름·초점은 상한 없이.
      const hovered = box.id === hoverId;
      const key = JSON.stringify([box.id, hovered]);
      let front = neighbors.get(key);
      if (!front) {
        const paint = (hovered ? box.hoverPaint : box.paint) ?? [box];
        const bounds = envelope(paint);
        front = queryRect(index, { l: bounds.x, t: bounds.y, r: bounds.x + bounds.w, b: bounds.y + bounds.h })
          .filter(other => other.z > box.z || (other.z === box.z && order.get(other.id)! > order.get(box.id)!))
          .map(other => byId.get(other.id)!)
          .filter(other => paint.some(back => (other.surface ?? [other]).some(part => overlaps(back, part))));
        neighbors.set(key, front);
      }
      for (const other of front) if (!live.has(other.id)) queue.push(other);
    }
    return live;
  };
  return Object.assign(stack, { update(next: readonly UnifiedBox[], ranks?: ReadonlyMap<string, number> | null) {
    let changed = false;
    const geometry: UnifiedBox[] = [];
    next.forEach((base, i) => {
      const old = byId.get(base.id), z = ranks?.get(base.id) ?? base.z;
      if (order.get(base.id) !== i) { order.set(base.id, i); changed = true; }
      if (old === base && old.z === z) return;
      const box = base.z === z ? base : { ...base, z };
      if (old && old.x === box.x && old.y === box.y && old.w === box.w && old.h === box.h
        && old.surface === box.surface && old.paint === box.paint && old.hoverPaint === box.hoverPaint) {
        if (old.z !== z) { index.byId.get(box.id)!.z = z; changed = true; }
      } else { geometry.push({ ...box, ...envelope([box, ...(box.hoverPaint ?? box.paint ?? [])]) }); changed = true; }
      byId.set(box.id, box);
    });
    if (geometry.length) updateHitIndex(index, geometry);
    if (changed) neighbors.clear();
  } });
}

export function createUnifiedBoardStore() {
  let ids: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => ids,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    publish(next: ReadonlySet<string>) {
      if (ids.size === next.size && [...ids].every(id => next.has(id))) return;
      ids = next;
      listeners.forEach(listener => listener());
    },
  };
}
export type UnifiedBoardStore = ReturnType<typeof createUnifiedBoardStore>;
