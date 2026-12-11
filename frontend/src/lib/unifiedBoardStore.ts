import { buildHitIndex, queryRect } from "../features/canvas/api";
import type { UnifiedBox } from "./useUnifiedBoard";

/** 카드 위치가 바뀔 때만 색인을 만든다. 올릴 때는 겹친 이웃만 따라간다. */
export function createUnifiedStack(boxes: readonly UnifiedBox[]) {
  const index = buildHitIndex([...boxes]);
  const byId = new Map(boxes.map(box => [box.id, box]));
  const neighbors = new Map<string, UnifiedBox[]>();
  return (seeds: ReadonlySet<string>): Set<string> => {
    const live = new Set<string>();
    const queue = [...seeds].flatMap(id => byId.get(id) ?? []);
    for (let i = 0; i < queue.length; i++) {
      const box = queue[i];
      if (live.has(box.id)) continue;
      live.add(box.id);
      let front = neighbors.get(box.id);
      if (!front) {
        front = queryRect(index, { l: box.x, t: box.y, r: box.x + box.w, b: box.y + box.h }).filter(other =>
          (other.z > box.z || (other.z === box.z && index.order.get(other)! > index.order.get(box)!)) &&
          other.x < box.x + box.w && other.x + other.w > box.x && other.y < box.y + box.h && other.y + other.h > box.y);
        neighbors.set(box.id, front);
      }
      for (const other of front) if (!live.has(other.id)) queue.push(other);
    }
    return live;
  };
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
