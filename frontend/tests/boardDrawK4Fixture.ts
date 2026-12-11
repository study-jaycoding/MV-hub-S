import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext, type Ctx2D } from "../src/lib/boardCanvasDraw";
import type { BoardKindContext } from "../src/lib/boardDraw/types";
import { buildGpuScene } from "../src/features/canvas/gpu/gpuScene";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";

export function context(cards: SceneCard[], edges: SceneEdge[] = [], patch: Partial<BoardBuildContext> = {}): BoardBuildContext {
  return { workspaceId: "ws", fill: true, cardsById: new Map(cards.map(c => [c.id, c])), resolvedEdges: edges, genData: {},
    filters: {} as BoardBuildContext["filters"], folderSel: null, modelBlocked: () => false,
    waiting: () => false, genMissing: () => false, genKnown: () => true, disabled: () => false,
    hideFailed: false, lastViewedCardId: null, logo: "/logo.svg", refStatus: () => undefined, refHeldTitle: () => undefined,
    kinds: { sceneId: "s", cards, edges, refParents: {}, translate: text => text,
      render: { rowSelection: { listId: "", cids: new Set() }, reorderFrom: null, showRenderBar: false } } as BoardKindContext, ...patch };
}
export const box = { id: "card", x: 0, y: 0, w: 150, h: 130 };
export const model = (card: SceneCard, ctx: BoardBuildContext, w = 150, h = 130) => buildGpuScene({
  cards: [{ card, w, h }], build: ctx,
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([card.id]), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", linkedPorts: () => "",
});

export function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  let state: Record<string, unknown> = { globalAlpha: 1 };
  const stack: Record<string, unknown>[] = [];
  const g = new Proxy({}, {
    get(_target, key: string) {
      if (key === "measureText") return (s: string) => ({ width: s.length * 6 });
      if (key === "save") return () => { stack.push({ ...state }); };
      if (key === "restore") return () => { state = stack.pop()!; };
      if (key in state) return state[key];
      return (...args: unknown[]) => { calls.push([key, ...args]); };
    },
    set(_target, key: string, value) { state[key] = value; calls.push([key, value]); return true; },
  }) as Ctx2D;
  return { g, calls, texts: () => calls.filter(c => c[0] === "fillText").map(c => c[1]) };
}
