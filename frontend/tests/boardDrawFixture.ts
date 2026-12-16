import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext, type Ctx2D } from "../src/lib/boardCanvasDraw";
import type { BoardKindContext } from "../src/lib/boardDraw/types";
import { buildGpuScene } from "../src/features/canvas/gpu/gpuScene";
import type { SceneCard } from "../src/lib/scenes";

export const box = { id: "card", x: 0, y: 0, w: 260, h: 180 };
export function context(kinds: Partial<BoardKindContext> = {}): BoardBuildContext {
  return {
    workspaceId: "ws", fill: true, cardsById: new Map(), resolvedEdges: [], genData: {},
    filters: {} as BoardBuildContext["filters"], folderSel: null, modelBlocked: () => false, waiting: () => false,
    genMissing: () => false, genKnown: () => true, disabled: () => false, hideFailed: false, lastViewedCardId: null,
    logo: "/logo.svg", refStatus: () => undefined, refHeldTitle: () => undefined,
    kinds: { sceneId: "s", cards: [], edges: [], refParents: {}, translate: text => text,
      view: () => ({ clips: [], texts: [], inputTexts: [] }),
      page: () => ({ page: undefined, childCount: 0, nodeCount: 0, generationCount: 0, preview: null }),
      comfy: () => { throw new Error("K3에서 Comfy 문맥을 읽으면 안 됨"); },
      render: { rowSelection: { listId: "", cids: new Set() }, reorderFrom: null, showRenderBar: false }, ...kinds },
  };
}
export function scene(card: SceneCard, ctx = context(), size = box, selected = true) {
  return buildGpuScene({ cards: [{ card, w: size.w, h: size.h }], build: ctx,
    boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
    selected: new Set(selected ? [card.id] : []), glow: new Set(), offServer: new Set(), listKind: () => null,
    lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", linkedPorts: () => "" });
}
export function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const state: Record<string, unknown> = { globalAlpha: 1 };
  const g = new Proxy(state, {
    get(target, key: string) {
      if (key === "measureText") return (text: string) => ({ width: [...text].length * 6 });
      if (key in target) return target[key];
      return (...args: unknown[]) => { calls.push([key, ...args]); };
    },
    set(target, key: string, value) { target[key] = value; calls.push([key, value]); return true; },
  }) as unknown as Ctx2D;
  return { g, calls, texts: () => calls.filter(c => c[0] === "fillText").map(c => c[1]) };
}
