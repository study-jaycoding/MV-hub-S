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
const setDragImage = vi.fn();
const noop = () => {};
const generations = ["g3", "g1", "g2"].map(id => ({ id, prompt: id, status: "done", model: "test", created_at: "2026-12-04",
  assets: [{ id: "a"+id, type: "image", file_path: "/media/"+id+".png" }], tags: [], auto_tags: [], references: [], params: {}, is_mine: true } as unknown as Generation));
beforeEach(() => {
  setDragImage.mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  const data = Object.fromEntries(generations.map(generation => [generation.id, generation]));
  fixture.data = { genData: data, genDataRef: { current: data }, setGenData() {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.querySelectorAll("body > canvas").forEach(canvas => canvas.remove());
  document.documentElement.style.removeProperty("--accent"); document.documentElement.style.removeProperty("--accent-ink");
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function show(ids: string[], canvas = false) {
  const props: ComponentProps<typeof ThumbnailGrid> = { generations, selectedIds: new Set(ids), tab: "my", scale: 1, fill: true,
    layout: "grid", groupByDate: false, dimDeleted: false, onSelectedChange: noop, onToggleSelect: noop, onSetSource: noop, onSetTags: noop,
    onOpenComments: noop, onRegenerate: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop,
    onImport: noop, onRestore: noop, onInfo: noop, onPreview: noop };
  act(() => root.render(<><ThumbnailGrid {...props} />{canvas && <SceneBoard scene={{ id: "multi-drag-canvas", name: "S", cards: [], groups: [], edges: [], created_at: 0 } as never} onChange={() => {}} />}</>));
}
function drag(id: string, grip = false, imageSetter: typeof setDragImage | null = setDragImage) {
  const data: Record<string,string> = {};
  const transfer = { setData: (type: string, value: string) => { data[type] = value; }, getData: (type: string) => data[type] ?? "", effectAllowed: "", setDragImage: imageSetter ?? undefined };
  const event = new MouseEvent("dragstart", { bubbles: true, clientX: 85, clientY: 110 }); Object.defineProperty(event, "dataTransfer", { value: transfer });
  const cell = host.querySelector(`[data-id="${id}"]`)!;
  act(() => cell.querySelector(grip ? ".card-drag-grip" : ".card")!.dispatchEvent(event));
  return data;
}
function imageContext() {
  const gradient = { addColorStop: vi.fn() };
  const context = { fillStyle: "" as string | typeof gradient, strokeStyle: "", lineWidth: 0, font: "", textAlign: "", textBaseline: "",
    createLinearGradient: vi.fn(() => gradient), fillRect: vi.fn(), strokeRect: vi.fn(),
    scale: vi.fn(), beginPath: vi.fn(), roundRect: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
    save: vi.fn(), clip: vi.fn(), restore: vi.fn(), drawImage: vi.fn(), arc: vi.fn(), fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 24 })) };
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(context as unknown as CanvasRenderingContext2D);
  return context;
}
it.each([1,1.5,2])("여러 장 끌기 모양은 탐색기식 120px 판과 파란 장수 상자다 (DPR=%s)", ratio => {
  vi.useFakeTimers(); vi.stubGlobal("devicePixelRatio", ratio);
  show(["hidden-b", "g2", "hidden-a", "g3"]);
  const context = imageContext();
  expect(drag("g2")[DRAG_TYPES.generationList]).toBe("g3,g2,hidden-b,hidden-a");
  expect(setDragImage).toHaveBeenCalledTimes(1);
  const [canvas, x, y] = setDragImage.mock.calls[0];
  expect(canvas).toBeInstanceOf(HTMLCanvasElement);
  expect([x,y]).toEqual([60,110]);
  expect([canvas.width, canvas.height, canvas.style.width, canvas.style.height]).toEqual([120*ratio,120*ratio,"120px","120px"]);
  expect(context.scale).toHaveBeenCalledWith(ratio,ratio);
  expect(context.roundRect).toHaveBeenCalledExactlyOnceWith(0,0,120,120,6);
  expect(context.drawImage).not.toHaveBeenCalled();
  const gradient = context.createLinearGradient.mock.results[0].value;
  expect(gradient.addColorStop.mock.calls).toEqual([[0,"rgba(112,116,118,.92)"],[1,"rgba(86,100,110,.92)"]]);
  expect(context.fillRect).toHaveBeenCalledWith(43,49,34,22);
  expect(context.fillStyle).toBe("#fff");
  expect(context.fillText).toHaveBeenCalledWith("4", expect.any(Number), expect.any(Number));
  expect(canvas.parentElement).toBe(document.body);
  expect(canvas.style.position).toBe("fixed");
  expect([canvas.style.left,canvas.style.top,canvas.style.pointerEvents]).toEqual(["-10000px","-10000px","none"]);
  act(() => vi.runOnlyPendingTimers()); expect(canvas.isConnected).toBe(false);
});
it("선택 전체를 화면 순서, 숨은 선택은 선택 순서로 싣고 대표는 끈 카드다", () => {
  show(["hidden-b", "g2", "hidden-a", "g3"]);
  expect(drag("g2")).toEqual({ [DRAG_TYPES.generationList]: "g3,g2,hidden-b,hidden-a", [DRAG_TYPES.generation]: "g2" });
});
it.each([{ ids: ["g1"] }, { ids: ["g1","g3"] }, { ids: [] as string[] }])("고르지 않은 카드·단일 선택은 한 장 (%j)", ({ ids }) => {
  show(ids); imageContext(); expect(drag(ids.length === 1 ? "g1" : "g2")).toEqual({ [DRAG_TYPES.generation]: ids.length === 1 ? "g1" : "g2" });
  expect(setDragImage).not.toHaveBeenCalled();
});
it("여럿 골라도 프롬프트 손잡이는 단건 형식만 싣는다", () => {
  show(["g1","g2"]); imageContext(); expect(drag("g2", true)).toEqual({ [DRAG_TYPES.generation]: "g2" });
  expect(setDragImage).not.toHaveBeenCalled();
});
it("2D 문맥이 없어도 생성물 목록을 그대로 싣는다", () => {
  show(["g1","g2"]); imageContext(); vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
  expect(drag("g2")).toEqual({ [DRAG_TYPES.generationList]: "g1,g2", [DRAG_TYPES.generation]: "g2" });
  expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith("2d");
  expect(setDragImage).not.toHaveBeenCalled();
});
it("장수 상자는 최소 20px이고 오디오는 그림을 새로 받거나 그리지 않는다", () => {
  const asset = generations[2].assets[0], previous = asset.type;
  try {
    asset.type = "audio"; show(["g2","hidden"]); const context = imageContext();
    context.measureText.mockReturnValue({width:4});
    const image = document.createElement("img");
    Object.defineProperties(image,{complete:{value:true},naturalWidth:{value:100},naturalHeight:{value:100}});
    host.querySelector('[data-id="g2"] .card-thumb')!.append(image);
    drag("g2"); expect(context.drawImage).not.toHaveBeenCalled(); expect(context.fillRect).toHaveBeenCalledWith(50,49,20,22);
  } finally { asset.type = previous; }
});
it("로드된 그림과 영상만 cover로 그리고 뒤 장은 화면 순서로 겹친다", () => {
  show(["g2","g1","g3"]); const context = imageContext();
  const putImage = (id: string, loaded: boolean, logo = false) => {
    const image = document.createElement("img"); if (logo) image.className = "gen-comfy-logo";
    Object.defineProperties(image, { complete: { value: loaded }, naturalWidth: { value: loaded ? 100 : 0 }, naturalHeight: { value: 100 } });
    host.querySelector(`[data-id="${id}"] .card-thumb`)!.append(image); return image;
  };
  putImage("g2",true,true); putImage("g2",false);
  const waitingVideo = document.createElement("video");
  Object.defineProperty(waitingVideo,"readyState",{ value: 1 });
  const video = document.createElement("video");
  Object.defineProperties(video, { readyState: { value: 2 }, videoWidth: { value: 400 }, videoHeight: { value: 100 } });
  host.querySelector('[data-id="g2"] .card-thumb')!.append(waitingVideo,video);
  const first = putImage("g3",true), second = putImage("g1",true);
  document.documentElement.style.setProperty("--accent", "#aabbcc"); document.documentElement.style.setProperty("--accent-ink", "#112233");
  const colors: (string | typeof context.fillStyle)[] = []; context.fillRect.mockImplementation(() => { colors.push(context.fillStyle); });
  drag("g2");
  expect(context.drawImage.mock.calls).toEqual([[second,10,20,84,84], [first,14,23,84,84], [video,18,89,84,21]]);
  expect(context.strokeRect.mock.calls.slice(0,3)).toEqual([[10,20,84,84],[14,23,84,84],[18,89,84,21]]);
  expect(colors[colors.length-1]).toBe("#0078d7"); expect(context.fillStyle).toBe("#fff");
});
it.each(["context", "drawing", "setter", "missing"])("%s를 쓸 수 없어도 끌기 목록과 정리를 유지한다", failure => {
  vi.useFakeTimers(); show(["g1","g2"]); const context = imageContext();
  const fail = () => { throw new Error("unavailable"); };
  if (failure === "context") vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(fail);
  if (failure === "drawing") context.roundRect.mockImplementation(fail);
  if (failure === "setter") setDragImage.mockImplementation(fail);
  expect(drag("g2", false, failure === "missing" ? null : setDragImage)).toEqual({ [DRAG_TYPES.generationList]: "g1,g2", [DRAG_TYPES.generation]: "g2" });
  if (failure !== "setter") expect(setDragImage).not.toHaveBeenCalled();
  act(() => vi.runOnlyPendingTimers()); expect(document.querySelector("body > canvas")).toBeNull();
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
