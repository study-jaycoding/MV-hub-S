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
  type DocumentArrays = { cards: SceneCard[]; groups: SceneGroup[] };
  let snapshot: MovePreviewSnapshot | null = null;
  let owner: object | null = null;
  let observed: DocumentArrays | null = null;
  let pending: DocumentArrays & { token: object; before: DocumentArrays | null } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    begin(token: object) {
      owner = token;
      pending = null;
      const visible = snapshot !== null;
      snapshot = null;
      if (visible) notify();
    },
    update(token: object, positions: MovePreviewSnapshot["positions"], rects: MovePreviewSnapshot["rects"], ejected = snapshot?.ejected ?? new Set<string>()) {
      if (owner !== token) return;
      snapshot = { token, positions: { ...positions }, rects: { ...rects }, ejected };
      notify();
    },
    close(token: object, cards: SceneCard[], groups: SceneGroup[]) {
      if (owner !== token) return;
      owner = null;
      if (snapshot?.token === token) pending = { token, cards, groups, before: observed };
    },
    acknowledge(cards: SceneCard[], groups: SceneGroup[]) {
      observed = { cards, groups };
      // 옛/부분 커밋은 기다리되, 다른 문서가 먼저 반영되면 닫힌 예고로 가리지 않는다.
      const superseded = pending?.before && ((cards !== pending.cards && cards !== pending.before.cards)
        || (groups !== pending.groups && groups !== pending.before.groups));
      if (pending && pending.token === snapshot?.token && ((pending.cards === cards && pending.groups === groups) || superseded)) {
        snapshot = null; pending = null; notify();
      }
    },
    clear() { const visible = snapshot !== null; owner = null; snapshot = null; pending = null; if (visible) notify(); },
  };
}
export type MovePreview = ReturnType<typeof createMovePreview>;

export interface MovePreviewSource<T> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): T | null;
}

/** GPU 끌기에서만 사용한다. 배치에 영향을 주는 사건 뒤 첫 읽기만 다시 잰다. */
export function captureMoveViewport(board: HTMLElement, zoom: () => number) {
  let rect = board.getBoundingClientRect(), scale = zoom(), dirty = false;
  const invalidate = () => { dirty = true; };
  window.addEventListener("scroll", invalidate, true);
  window.addEventListener("resize", invalidate);
  const observer = new ResizeObserver(invalidate);
  observer.observe(board);
  return {
    read() {
      if (dirty || scale !== zoom()) { rect = board.getBoundingClientRect(); scale = zoom(); dirty = false; }
      return rect;
    },
    dispose() {
      observer.disconnect();
      window.removeEventListener("scroll", invalidate, true);
      window.removeEventListener("resize", invalidate);
    },
  };
}
