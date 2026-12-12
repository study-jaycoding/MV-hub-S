import type { SceneCard, SceneGroup } from "../../lib/scenes";

type Point = { x: number; y: number };
type Rect = Point & { w: number; h: number };
export interface MovePreviewSnapshot {
  token: object;
  positions: Readonly<Record<string, Point>>;
  rects: Readonly<Record<string, Rect>>;
  ejected: ReadonlySet<string>;
}

/** 문서와 별개인 한 세션의 표시 좌표. 확정된 배열이 실제 커밋될 때까지 마지막 그림을 둔다. */
export function createMovePreview() {
  let snapshot: MovePreviewSnapshot | null = null;
  let pending: { token: object; cards: SceneCard[]; groups: SceneGroup[] } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    begin(token: object) {
      pending = null;
      snapshot = { token, positions: {}, rects: {}, ejected: new Set() };
      notify();
    },
    update(token: object, positions: MovePreviewSnapshot["positions"], rects: MovePreviewSnapshot["rects"], ejected = snapshot?.ejected ?? new Set<string>()) {
      if (snapshot?.token !== token) return;
      snapshot = { token, positions: { ...positions }, rects: { ...rects }, ejected };
      notify();
    },
    close(token: object, cards: SceneCard[], groups: SceneGroup[]) {
      if (snapshot?.token === token) pending = { token, cards, groups };
    },
    acknowledge(cards: SceneCard[], groups: SceneGroup[]) {
      if (pending && pending.token === snapshot?.token && pending.cards === cards && pending.groups === groups) {
        snapshot = null; pending = null; notify();
      }
    },
    clear() { snapshot = null; pending = null; notify(); },
  };
}
export type MovePreview = ReturnType<typeof createMovePreview>;

export interface MovePreviewSource<T> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): T | null;
}
