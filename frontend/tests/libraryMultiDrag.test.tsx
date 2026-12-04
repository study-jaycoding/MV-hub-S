// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThumbnailGrid } from "../src/components/ThumbnailGrid";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import type { Generation } from "../src/types";
import { SceneBoard } from "../src/components/scene/SceneBoard";
const fixture = vi.hoisted(() => ({ data: {} as any }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));

vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex() {} })); return <>{props.data.map(props.children)}</>;
  }) };
});
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (value: string) => value }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
let host: HTMLDivElement, root: Root;
const noop = () => {};
const generations = ["g3", "g1", "g2"].map(id => ({ id, prompt: id, status: "done", model: "test", created_at: "2026-12-04",
  assets: [{ id: "a"+id, type: "image", file_path: "/media/"+id+".png" }], tags: [], auto_tags: [], references: [], params: {}, is_mine: true } as unknown as Generation));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  const data = Object.fromEntries(generations.map(generation => [generation.id, generation]));
  fixture.data = { genData: data, genDataRef: { current: data }, setGenData() {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function show(ids: string[], canvas = false) {
  const props: ComponentProps<typeof ThumbnailGrid> = { generations, selectedIds: new Set(ids), tab: "my", scale: 1, fill: true,
    layout: "grid", groupByDate: false, dimDeleted: false, onSelectedChange: noop, onToggleSelect: noop, onSetSource: noop, onSetTags: noop,
    onOpenComments: noop, onRegenerate: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop,
    onImport: noop, onRestore: noop, onInfo: noop, onPreview: noop };
  act(() => root.render(<><ThumbnailGrid {...props} />{canvas && <SceneBoard scene={{ id: "multi-drag-canvas", name: "S", cards: [], groups: [], edges: [], created_at: 0 } as never} onChange={() => {}} />}</>));
}
function drag(id: string, grip = false) {
  const data: Record<string,string> = {};
  const transfer = { setData: (type: string, value: string) => { data[type] = value; }, getData: (type: string) => data[type] ?? "", effectAllowed: "" };
  const event = new Event("dragstart", { bubbles: true }); Object.defineProperty(event, "dataTransfer", { value: transfer });
  const cell = host.querySelector(`[data-id="${id}"]`)!;
  act(() => cell.querySelector(grip ? ".card-drag-grip" : ".card")!.dispatchEvent(event));
  return data;
}
it("선택 전체를 화면 순서, 숨은 선택은 선택 순서로 싣고 대표는 끈 카드다", () => {
  show(["hidden-b", "g2", "hidden-a", "g3"]);
  expect(drag("g2")).toEqual({ [DRAG_TYPES.generationList]: "g3,g2,hidden-b,hidden-a", [DRAG_TYPES.generation]: "g2" });
});
it.each([{ ids: ["g1"] }, { ids: ["g1","g3"] }, { ids: [] as string[] }])("고르지 않은 카드·단일 선택은 한 장 (%j)", ({ ids }) => {
  show(ids); expect(drag(ids.length === 1 ? "g1" : "g2")).toEqual({ [DRAG_TYPES.generation]: ids.length === 1 ? "g1" : "g2" });
});
it("여럿 골라도 프롬프트 손잡이는 단건 형식만 싣는다", () => {
  show(["g1","g2"]); expect(drag("g2", true)).toEqual({ [DRAG_TYPES.generation]: "g2" });
});
it("실제 캔버스 받는 길에 두 장을 놓으면 생성물 카드 두 장이 생긴다", async () => {
  show(["g1","g2"], true);
  const data = drag("g2");
  const transfer = { types: Object.keys(data), getData: (kind: string) => data[kind] ?? "", files: [], items: [], dropEffect: "none" };
  const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 300, clientY: 200 });
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  await act(async () => { host.querySelector(".scene-board")!.dispatchEvent(event); });
  expect(host.querySelectorAll(".scene-card")).toHaveLength(2);
});
