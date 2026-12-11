// @vitest-environment jsdom
import { act, cloneElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ComfyCard } from "../src/components/scene/cards/ComfyCard";
import { comfyMeasure, readComfyLayout } from "../src/features/canvas/gpu/comfyMeasure";
import { createGpuMeasureItem, type GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";
import type { SceneCard } from "../src/lib/scenes";
import { CARD_H } from "../src/lib/sceneDerive";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const noop = () => {};
it("Comfy 높이가 없을 때도 SceneBoard의 기본 높이와 같다", () => {
  const c: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0 };
  const ctx = { widthOf: () => 200, legacyNode: () => null } as GpuMeasureContext;
  expect(comfyMeasure.create(c, ctx).style?.height).toBe(CARD_H);
  expect(comfyMeasure.create({ ...c, h: 240 }, ctx).style?.height).toBe(240);
});
const rect = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: noop }) as DOMRect;

it("실제 ComfyCard 읽기 본문을 공급받으면 저장 없이 글 줄·실패·그림 좌표를 카드 단위로 읽는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  const card: SceneCard = { id: "c", kind: "comfy", x: 900, y: 800, w: 200, h: 180,
    comfyCfg: { content: "{}", status: "failed", error: "원인", outputs: [{ kind: "text", text: "가나다라마바사아자차" }, { kind: "image", url: "/still.png" }] } };
  const before = JSON.stringify(card), write = vi.fn();
  const node = <ComfyCard mode="read" card={card} sel={false} toolbar={null} fill={false} width={200} height={180}
    runtimeRunning={false} runningLocal={false} runningScope="" loadingWorkflow={false} laneDelta={() => 0} getNodePreview={() => noop}
    graph={{ cards: [card], cardsById: new Map([[card.id, card]]), edges: [], refParents: {}, genData: {}, missingIds: new Set() }}
    hist={{ typeFilter: "all", sharedOnly: false, commentOnly: false, finalOnly: false, colorFilter: undefined, tagFilter: undefined,
      disabledIds: new Set(), folderSel: null, sConfirm: null, onSClick: noop, onSConfirmYes: noop, onSConfirmNo: noop }}
    tagEdit={{ cardId: null, nodeGenId: null, enabled: false, hasAutoTags: false, autoTagOptions: [], applyCardTags: write, applyCardAutoTags: write, close: noop }}
    actions={{ applyComfyApi: async () => false, pickComfyFile: write, enterComfy: noop, setComfyModalId: noop, refreshComfy: async () => {},
      setComfyParam: write, flushPending: write, runComfy: async () => false, setCardMenu: noop, setCardBatch: write,
      onOutPortDown: noop, onResizeDown: noop, requestFit: write }} />;
  const request = comfyMeasure.create(card, { widthOf: () => 200, legacyNode: () => node } as GpuMeasureContext);
  expect(request).toMatchObject({ className: "scene-card-comfy", width: 200, style: { height: 180 } });
  expect(createGpuMeasureItem(card, { build: { fill: false, workspaceId: "w" }, widthOf: () => 200,
    kindSig: () => "comfy-measure", legacyNode: () => node } as GpuMeasureContext)?.node).toBe(node);
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    await act(async () => root.render(request.node));
    expect(host.querySelector(".scene-comfynode-outtext-body")?.textContent).toBe("가나다라마바사아자차");
    expect(host.querySelector(".scene-comfynode-fail .why")?.textContent).toBe("원인");
    expect(host.querySelector(".scene-comfynode-pop, .scene-comfynode-loading")).toBeNull();
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(rect(100, 200, 400, 360));
    Object.defineProperties(host, { offsetWidth: { value: 200 }, offsetHeight: { value: 180 } });
    for (const el of host.querySelectorAll<HTMLElement>(".scene-comfynode-outtext-body, .scene-comfynode-fail, .scene-comfynode-fail > *, .scene-comfynode-preview"))
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(120, 216, 360, 80));
    vi.spyOn(document, "createRange").mockImplementation(() => {
      let offset = 0;
      return { setStart: (_node: Node, start: number) => { offset = start; }, setEnd: noop,
        getBoundingClientRect: () => rect(138 + (offset % 8) * 12, 230 + Math.floor(offset / 8) * 28, 12, 28) } as unknown as Range;
    });
    const measured = readComfyLayout(host).comfy;
    expect(measured.texts[0].box).toEqual({ x: 10, y: 8, w: 180, h: 40 });
    expect(measured.texts[0].lines).toEqual([
      { text: "가나다라마바사아", x: 19, y: 15, h: 14 }, { text: "자차", x: 19, y: 29, h: 14 },
    ]);
    expect(measured.previews).toHaveLength(1);
    expect(measured.failTexts).toHaveLength(4);
    await act(async () => root.render(cloneElement(node, { card: { ...card, comfyCfg: { ...card.comfyCfg, status: "done", outputs: [] } } })));
    expect(write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(card)).toBe(before);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
