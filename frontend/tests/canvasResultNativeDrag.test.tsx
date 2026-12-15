// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { isResultNativeDragActive } from "../src/lib/useSceneCardMove";
import { prepareNativeGenerationDrag } from "../src/components/assets/exportDrag";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { loadSceneHistory } from "../src/lib/sceneUndoStore";
import { HttpError, setApiPause } from "../src/lib/http";
import { setAccountScope } from "../src/lib/accountScope";
import { APP_EVENTS } from "../src/lib/appEvents";
import type { GpuBoardProps } from "../src/features/canvas/gpu/GpuBoard";
import { saveGpuBoard } from "../src/lib/theme";
vi.mock("../src/lib/mvboard", () => ({ useMvboardDropIdentity: () => () => ({ hub_id: "fixturehub", account_id: "" }) }));

const fixture = vi.hoisted(() => ({ data: {} as any, supported: true, capable: true, flash: vi.fn(), props: null as GpuBoardProps | null }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/lib/flash", () => ({ flashMsg: fixture.flash }));
vi.mock("../src/components/assets/exportDrag", async original => ({
  ...await original<typeof import("../src/components/assets/exportDrag")>(),
  nativeDragBrowserSupported: () => fixture.supported,
}));
vi.mock("../src/features/canvas/gpu/GpuBoard", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/GpuBoard")>();
  function FakeGpuBoard(props: GpuBoardProps) {
    fixture.props = props;
    useEffect(() => {
      if (props.phase === "preparing") props.dispatch({ type: "prepared", token: props.token });
      if (props.phase === "probing") props.dispatch({ type: "probe", token: props.token, medianMs: 1 });
      if (props.phase === "probing" && props.activationPending) props.dispatch({ type: "activate", token: props.token });
    }, [props.phase, props.token, props.activationPending]);
    return <canvas className="scene-gpu-board" />;
  }
  return { ...real, GpuBoard: FakeGpuBoard };
});
beforeAll(async () => { await import("../src/features/canvas/gpu/GpuBoard"); });

const noop = () => {};
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
let root: Root, host: HTMLDivElement, frames: (() => void)[], patches: any[], sequence = 0, sceneId: string;
let finish: ReturnType<typeof deferred<{ dropped: boolean; reason?: string }>>;
const gen = (id: string, genId: string, kind = "generation") => ({ id, kind, genId, genIds: [genId, "old"], x: 110, y: 110, status: "done" });
beforeEach(() => {
  setApiPause(null);
  setAccountScope(null);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("No network in this test"))));
  frames = []; patches = []; sceneId = `native-result-${++sequence}`;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = noop; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const x = parseFloat(this.style.left) || 0, y = parseFloat(this.style.top) || 0;
    const w = this.matches(".scene-board") ? 900 : parseFloat(this.style.width) || 0;
    const h = this.matches(".scene-board") ? 600 : parseFloat(this.style.height) || 0;
    return { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: noop } as DOMRect;
  });
  fixture.supported = fixture.capable = true; fixture.flash.mockReset();
  finish = deferred();
  vi.spyOn(api, "nativeAssetDragCapabilities").mockImplementation(async () => ({ supported: fixture.capable }));
  vi.spyOn(api, "nativeGenerationDrag").mockImplementation(async (ids, prepare, _time, _signal, options) => {
    if (!prepare) return finish.promise;
    const all = [...ids, ...(options?.generationAssets ?? []).map(pick => pick.generation_id)];
    return { ready: true, files: all.length + (options?.assets?.length ?? 0) + (options?.urls?.length ?? 0), generation_ids: all,
      items: all.map(generation_id => ({ generation_id, files: 1, state: "ready" })) };
  });
  const data = Object.fromEntries(["g", "h", "old"].map(id => [id, { id, status: "completed", assets: [{ id: id + "-a", type: "image", file_path: "/media/a.png" }] }]));
  fixture.data = { genData: data, genDataRef: { current: data }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {} };
  localStorage.clear(); sessionStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { finish.resolve({ dropped: false }); await Promise.resolve(); });
  act(() => root.unmount()); host.remove(); setApiPause(null); setAccountScope(null); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const card = (id = "c") => host.querySelector<HTMLElement>(`.scene-card[data-id="${id}"]`)!;
const at = () => [card().style.left, card().style.top];
async function show(cards: object[] = [gen("c", "g")], groups: object[] = [], camera?: { z: number; x: number; y: number }) {
  await act(async () => { root.render(<SceneBoard scene={{ id: sceneId, name: "S", created_at: 0, cards, groups, edges: [], camera } as never}
    onChange={patch => { patches.push(patch); }} />); });
}
async function grab() { await act(async () => { card().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 120, clientY: 120 })); }); }
async function move(x: number, flush = true) {
  await act(async () => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: 130, buttons: 1 }));
    if (flush) frames.splice(0).forEach(callback => callback());
  });
}
async function up() { await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { clientX: 930, clientY: 130 })); }); }
const executions = () => vi.mocked(api.nativeGenerationDrag).mock.calls.filter(([, prepare]) => !prepare);
// 캔버스는 카드가 보이는 파일 하나를 고른 결과로 보낸다(Jay 12-11)
const picked = (call: ReturnType<typeof executions>[number]) => (call[4]?.generationAssets ?? []).map(pick => pick.generation_id);

it("고른 source_url은 원래 순서의 대표와 달라도 재끌기에 그대로 남는다", async () => {
  const url = "https://fixture.invalid/second.mp4";
  fixture.data.genData.g.assets.push({ id: "second", type: "video", file_path: "/media/second.mp4", source_url: url });
  await show([{ ...gen("c", "g"), selected_output: { generation_id: "g", file_path: url } }]);
  await grab(); await move(140); await move(940);
  expect(executions()[0][4]?.generationAssets).toEqual([{ generation_id: "g", file_path: url }]);
  expect(executions()[0][4]?.orderedItems).toEqual([{ kind: "generation", generation_id: "g", file_path: url }]);
});

it("같은 생성물의 서로 다른 파일을 놓고 조회가 역순 완료돼도 각각 고른 파일과 자리를 지킨다", async () => {
  const first = deferred<any>(), second = deferred<any>();
  vi.spyOn(api, "getGeneration").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await show([]);
  const items = ["/media/first.png", "/media/second.mp4"].map(file_path => ({ kind: "generation", generation_id: "g", file_path, name: "picked", type: file_path.endsWith("png") ? "image" : "video" }));
  const board = host.querySelector(".scene-board")!;
  const dataTransfer = { types: [DRAG_TYPES.hubItems], files: [], items: [], getData: () => JSON.stringify({ v: 1, hub_id: "fixturehub", account_id: "", items }) };
  await act(async () => { board.dispatchEvent(Object.assign(new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })); });
  const resolved = { ...fixture.data.genData.g, assets: items.map((item, index) => ({ id: String(index), file_path: item.file_path, type: item.type })) };
  await act(async () => { second.resolve(resolved); await Promise.resolve(); });
  await act(async () => { first.resolve(resolved); await Promise.resolve(); });
  const cards = patches.at(-1)?.cards;
  expect(cards).toHaveLength(2);
  expect([...cards].sort((a,b) => a.x-b.x).map(card => card.selected_output.file_path)).toEqual(items.map(item => item.file_path));
  expect(vi.mocked(api.getGeneration)).toHaveBeenCalledTimes(2);
});

it.each([true,false])("native payload Hub origin=%s preserves generation-card grouping and its hint", async internal => {
  const upload = vi.spyOn(api,"uploadReferenceFiles").mockResolvedValue({ saved:[], skipped:[] });
  const generation = { ...fixture.data.genData.g, assets:[{ id:"a", type:"image", file_path:"/media/first.png" }, { id:"b", type:"image", file_path:"/media/second.png" }] };
  fixture.data.genData.g = generation; vi.spyOn(api,"getGeneration").mockResolvedValue(generation);
  await show([]);
  const items = generation.assets.map((asset: any) => ({ kind:"generation", generation_id:"g", file_path:asset.file_path, name:"result", type:asset.type }));
  const data = { [DRAG_TYPES.hubItems]:JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", items }),
    ...(internal ? { [DRAG_TYPES.hubOrigin]:"fixturehub" } : {}), [DRAG_TYPES.generationList]:"g", [DRAG_TYPES.generation]:"g" };
  const files = generation.assets.map((asset: any,index: number) => new File([asset.file_path], `original-${index}.png`, { type:"image/png" }));
  const dataTransfer = { types:[...Object.keys(data),"Files"], files, items:[], getData:vi.fn((type:string) => data[type as keyof typeof data] ?? ""), dropEffect:"none" };
  const board = host.querySelector(".scene-board")!;
  await act(async () => { board.dispatchEvent(Object.assign(new MouseEvent("dragover", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })); });
  expect(dataTransfer.dropEffect).toBe("copy"); expect(dataTransfer.getData).not.toHaveBeenCalled();
  if (internal) expect(host.querySelector(".scene-drop-hint-pill")?.textContent).toBe("생성 카드로 넣기");
  await act(async () => { board.dispatchEvent(Object.assign(new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })); });
  expect(host.querySelectorAll(".scene-card")).toHaveLength(internal ? 1 : 2);
  expect(patches.at(-1).cards).toHaveLength(internal ? 1 : 2);
  if (internal) expect(patches.at(-1).cards[0].selected_output).toBeUndefined();
  else expect(patches.at(-1).cards.map((card: any) => card.selected_output.file_path)).toEqual(items.map((item: any) => item.file_path));
  expect(upload).not.toHaveBeenCalled();
});

it.each([true,false])("native asset payload Hub origin=%s keeps its selection and undo boundary", async internal => {
  const upload = vi.spyOn(api,"uploadReferenceFiles").mockResolvedValue({ saved:[], skipped:[] });
  await show([]);
  const items = ["one.png","two.png"].map(path => ({ kind:"asset", project:"P", path, name:path, type:"image" }));
  const data = { [DRAG_TYPES.hubItems]:JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", items }),
    ...(internal ? { [DRAG_TYPES.hubOrigin]:"fixturehub" } : {}), [DRAG_TYPES.asset]:JSON.stringify(items) };
  const files = items.map(item => new File([item.path], item.path, { type:"image/png" }));
  const dataTransfer = { types:[...Object.keys(data),"Files"], files, items:[], getData:(type:string) => data[type as keyof typeof data] ?? "" };
  await act(async () => { host.querySelector(".scene-board")!.dispatchEvent(Object.assign(new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })); });
  expect(host.querySelectorAll(".scene-card")).toHaveLength(2);
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(internal ? 2 : 1);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"z", code:"KeyZ", ctrlKey:true, bubbles:true, cancelable:true })); });
  expect(host.querySelectorAll(".scene-card")).toHaveLength(internal ? 0 : 1);
  expect(upload).not.toHaveBeenCalled();
});

it.each(["native", "body", "partial-body"])("하나의 판 %s도 Windows 끌기로 넘어가면 이동을 한 번 버리고 GPU 결과 표시를 쓴다", async route => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const texts = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, kind: "text", text: "T", x: 110 + i * 240, y: 110, w: 180, h: 140 }));
  const cards = [{ ...gen("c", "g"), x: 600, y: 400 }, ...texts, ...(route === "partial-body" ? [{ id: "still", kind: "text", text: "still", x: 3000, y: 0 }] : [])];
  await show(cards, [], { z: 1, x: 0, y: 0 });
  if (route !== "native") await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true })));
  if (route === "partial-body") await act(async () => {
    card("still").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, ctrlKey: true, button: 0, clientX: 3000, clientY: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, ctrlKey: true, clientX: 3000, clientY: 0 }));
  });
  const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { frames.splice(0).forEach(callback => callback()); }); };
  await act(async () => saveGpuBoard(true)); await flush();
  await act(async () => { const p = fixture.props!; p.onAtlasFrame?.(p.sceneId, p.model, () => true); });
  if (route === "native") { await act(async () => fixture.props!.onHover("c")); await flush(); }
  const board = host.querySelector<HTMLElement>(".scene-board")!;
  const target = route === "native" ? card() : board;
  expect(target).not.toBeNull();
  const x = route === "native" ? 640 : 140, y = route === "native" ? 440 : 140;
  await act(async () => {
    const down = new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: y }); Object.defineProperty(down, "pointerId", { value: 17 });
    target.dispatchEvent(down); target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: x, clientY: y }));
  });
  await move(x + 30); await flush();
  if (route === "partial-body") {
    expect(fixture.props!.moveDrawing?.getSnapshot()?.positions.get("t0")?.x).not.toBe(110);
    expect(patches).toHaveLength(0);
  }
  const model = fixture.props!.model;
  expect(api.nativeGenerationDrag).toHaveBeenCalledTimes(1);
  await move(940); await flush();
  expect(executions()).toHaveLength(1); expect(isResultNativeDragActive()).toBe(true);
  expect(fixture.props!.resultExportIds).toEqual(new Set(["c"]));
  expect(fixture.props!.model).toBe(model);
  expect(fixture.props!.positions!.get("c")).toEqual({ x: 600, y: 400 });
  if (route !== "native") expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
  const saved = patches.length;
  await move(500); await up(); await act(async () => window.dispatchEvent(new Event("blur"))); await flush();
  expect(executions()).toHaveLength(1); expect(patches).toHaveLength(saved);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  await act(async () => finish.resolve({ dropped: false })); await flush();
  expect(fixture.props!.resultExportIds?.size ?? 0).toBe(0); expect(isResultNativeDragActive()).toBe(false);
});

it("그룹 머리를 판 밖으로 끌어도 두 판 모두 파일 내보내기 없이 같은 이동을 저장한다", async () => {
  const results: any[][] = [];
  for (const unified of [false, true]) {
    if (unified) { act(() => root.unmount()); root = createRoot(host); patches = []; }
    localStorage.setItem("mvhub.canvas.unifiedBoard", unified ? "1" : "0");
    const cards = [gen("c", "g"), { id: "t", kind: "text", text: "T", x: 400, y: 110, w: 180, h: 140 }];
    await show(cards, [{ id: "group", name: "G", cardIds: ["c", "t"] }], { z: 1, x: 0, y: 0 });
    if (unified) {
      await act(async () => saveGpuBoard(true));
      for (let i = 0; i < 8; i++) await act(async () => { frames.splice(0).forEach(callback => callback()); });
      await act(async () => { const p = fixture.props!; p.onAtlasFrame?.(p.sceneId, p.model, () => true); });
    }
    const header = host.querySelector<HTMLElement>(".scene-group-hd")!;
    expect(header).not.toBeNull();
    await act(async () => {
      const down = new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 140, clientY: 140 });
      Object.defineProperty(down, "pointerId", { value: 17 });
      header.dispatchEvent(down);
      header.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 140, clientY: 140 }));
    });
    await move(170); await move(940); await up();
    expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
    expect(isResultNativeDragActive()).toBe(false);
    expect(patches).toHaveLength(1);
    expect(patches[0].cards.map(({ id, x, y }: any) => ({ id, x, y }))).not.toEqual(cards.map(({ id, x, y }) => ({ id, x, y })));
    results.push(patches);
  }
  expect(results[1]).toEqual(results[0]);
});

it.each([false, true])("판 밖 전환은 좌표·선택을 복구하고 undo 없이 끝낸다 (mouseup 밀린 걸음=%s)", async pending => {
  await show(); const before = at(); await grab(); await move(140);
  expect(api.nativeGenerationDrag).toHaveBeenCalledTimes(1);
  // 끄는 동안 알약·판 라임 테두리는 띄우지 않는다(Jay 12-15 A)
  expect(host.querySelector(".scene-result-drag-hint")).toBeNull();
  expect(host.querySelector(".scene-board")?.hasAttribute("data-result-drag")).toBe(false);
  await move(913, !pending); if (pending) await up();
  expect(executions()).toHaveLength(1); expect(executions()[0][0]).toEqual([]);
  expect(executions()[0][4]).toMatchObject({ generationAssets: [{ generation_id: "g", file_path: "/media/a.png" }] });
  expect(at()).toEqual(before); expect(isResultNativeDragActive()).toBe(true);
  expect(card().hasAttribute("data-result-export")).toBe(true);
  expect(host.querySelector(".scene-board")?.classList.contains("dragging")).toBe(false);
  await move(500); await up(); expect(at()).toEqual(before); expect(executions()).toHaveLength(1);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
});

it("12px 안에서는 이동하고 놓을 때 기존 저장 경로로 끝낸다", async () => {
  await show(); const before = at(); await grab(); await move(912); await up();
  expect(executions()).toHaveLength(0); expect(at()).not.toEqual(before);
});

it.each(["browser", "capability", "no-result"])("%s 조건에서는 원래 카드 이동을 유지한다", async mode => {
  fixture.supported = mode !== "browser"; fixture.capable = mode !== "capability";
  await show([mode === "no-result" ? { id: "c", kind: "text", text: "hello", x: 110, y: 110 } : gen("c", "g")]);
  const before = at(); await grab(); await move(940); await up();
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled(); expect(at()).not.toEqual(before);
});

it("Comfy와 생성의 지금 genId만, 섞어 고른 글 카드는 빼고 준비한다", async () => {
  await show([gen("c", "g", "comfy"), { ...gen("d", "h"), x: 400 }, { id: "text", kind: "text", text: "T", x: 600, y: 110 }]);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true })); });
  await grab(); await move(140); await move(940);
  expect(picked(executions()[0])).toEqual(["g", "h"]);
  expect(host.querySelector(".scene-canvas")?.getAttribute("data-layer-move")).toBeNull();
});

it("생성 카드는 보이는 파일 하나만, 레퍼런스 카드는 어셋·결과 파일·주소로 나눠 보낸다", async () => {
  fixture.data.genData.g.assets.push({ id: "g-b", type: "image", file_path: "/media/b.png" });
  const reference = { id: "r", kind: "reference", x: 400, y: 110, refs: [
    { file_path: "asset:P|refs/a.png", type: "image" },
    { file_path: "https://cdn.invalid/from-result.png", type: "image", source_gen_id: "h" },
    { file_path: "https://cdn.invalid/web.mp4", type: "video" },
    { file_path: "asset-sync:" + "a".repeat(32), type: "image" },
  ] };
  await show([gen("c", "g"), reference]);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true })); });
  await grab(); await move(140); await move(940);
  expect(executions()[0][4]).toMatchObject({
    generationAssets: [{ generation_id: "g", file_path: "/media/a.png" }, { generation_id: "h", file_path: "https://cdn.invalid/from-result.png" }],
    assets: [{ project: "P", path: "refs/a.png" }], urls: ["https://cdn.invalid/web.mp4"] });
});

it("같은 창 판은 genlist·gen·Files 모두를 거절하고 다른 받는 곳은 막지 않는다", async () => {
  await show(); await grab(); await move(140); await move(940);
  const board = host.querySelector(".scene-board")!;
  const transfer = { types: [DRAG_TYPES.generationList, DRAG_TYPES.generation, "Files"],
    getData: (type: string) => type === DRAG_TYPES.generationList ? "g,h" : "g", dropEffect: "copy",
    files: [new File(["image"], "original.png")], items: [] };
  const send = (type: string) => { const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer }); board.dispatchEvent(event); };
  const before = host.querySelectorAll(".scene-card").length;
  await act(async () => { send("dragover"); send("drop"); });
  expect(transfer.dropEffect).toBe("none"); expect(host.querySelectorAll(".scene-card")).toHaveLength(before);
  expect((host.querySelector(".scene-drop-hint") as HTMLElement).hidden).toBe(true);
  await act(async () => { finish.resolve({ dropped: false }); });
  expect(isResultNativeDragActive()).toBe(false);
});

it("라이브러리 Windows 입력의 생성 형식+Files는 생성 카드 안내와 생성 카드로 받는다", async () => {
  await show([]);
  const board=host.querySelector(".scene-board")!;
  const transfer={types:[DRAG_TYPES.generationList,DRAG_TYPES.generation,"Files"],
    getData:(type:string)=>type===DRAG_TYPES.generationList?"g,h":"g",dropEffect:"none",
    files:[new File(["image"],"original.png",{type:"image/png"})],items:[{kind:"file",type:"image/png"}]};
  const send=(type:string)=>board.dispatchEvent(Object.assign(new MouseEvent(type,{bubbles:true,cancelable:true,clientX:300,clientY:200}),{dataTransfer:transfer}));
  await act(async()=>{send("dragover");});
  expect(host.querySelector(".scene-drop-hint-pill")?.textContent).toBe("생성 카드로 넣기");
  await act(async()=>{send("drop");}); expect(host.querySelectorAll(".scene-card")).toHaveLength(2);
});

it.each(["pending", "failed", "busy", "expired"])("%s일 때 한 번만 요청하고 카드는 원위치", async mode => {
  if (mode === "pending") vi.mocked(api.nativeGenerationDrag).mockImplementation((_ids, prepare) => prepare ? new Promise(() => {}) : finish.promise);
  if (mode === "failed") vi.mocked(api.nativeGenerationDrag).mockRejectedValue(new Error("prepare failed"));
  if (mode === "busy") vi.mocked(api.nativeGenerationDrag).mockImplementation(async (ids, prepare) => {
    if (!prepare) throw new Error("409 busy"); return { ready: true };
  });
  if (mode === "expired") finish.resolve({ dropped: false, reason: "expired" });
  await show(); const before = at(); await grab(); await move(140); await move(940); await move(950); await up();
  expect(at()).toEqual(before); expect(executions().length).toBeLessThanOrEqual(1); if (mode !== "pending") expect(fixture.flash).toHaveBeenCalled();
});

it("101개는 준비·실행을 보내지 않고 알린다", async () => {
  const drag = prepareNativeGenerationDrag(Array.from({ length: 101 }, (_, i) => String(i)));
  await drag.start(); expect(api.nativeGenerationDrag).not.toHaveBeenCalled(); expect(fixture.flash).toHaveBeenCalled();
});

it("씬을 떠나면 준비·실행 요청을 취소한다", async () => {
  await show(); await grab(); await move(140); const signal = vi.mocked(api.nativeGenerationDrag).mock.calls[0][3];
  sceneId += "-other"; await show(); expect(signal.aborted).toBe(true);
});

it("같은 파일을 가리키는 카드 여럿은 한 번만 보내고, 목록마다 100개 안이면 합이 넘어도 서버에 맡긴다", async () => {
  const ref = (id: string, x: number) => ({ id, kind: "reference", x, y: 300, refs: [{ file_path: "asset:P|same.png", type: "image" }] });
  await show([gen("c", "g"), { ...gen("d", "g"), x: 400 }, ref("r1", 110), ref("r2", 400)]);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true })); });
  await grab(); await move(140); await move(940);
  expect(executions()[0][4]).toMatchObject({ generationAssets: [{ generation_id: "g", file_path: "/media/a.png" }], assets: [{ project: "P", path: "same.png" }] });
  const many = prepareNativeGenerationDrag(Array.from({ length: 60 }, (_, i) => `g${i}`), undefined,
    { urls: Array.from({ length: 60 }, (_, i) => `https://cdn.invalid/${i}.png`) });
  expect(many.status).not.toBe("overLimit"); many.cancel();
});

it("준비가 끝나지 않아도 원본을 기다리지 않고 표시 끌기를 즉시 보낸다", async () => {
  const prepare = deferred<{ ready: boolean; files: number }>();
  vi.mocked(api.nativeGenerationDrag).mockImplementation((_ids, preparing) => preparing ? prepare.promise : finish.promise);
  await show(); const before = at(); await grab(); await move(140); await move(940); await up();
  expect(at()).toEqual(before); expect(executions()).toHaveLength(1);
  expect(picked(executions()[0])).toEqual(["g"]);
  await act(async () => { finish.resolve({ dropped:false }); });
  const preparation = vi.mocked(api.nativeGenerationDrag).mock.calls[0][3];
  expect(preparation.aborted).toBe(false);
  await act(async () => { prepare.resolve({ ready:true, files:1 }); });
  await grab(); await move(140); await move(940); await up();
  expect(executions()).toHaveLength(2);
  expect(vi.mocked(api.nativeGenerationDrag).mock.calls.filter(call => call[1])).toHaveLength(1);
  expect(preparation.aborted).toBe(false);
});
it("명시적 취소는 서로 다른 사전 받기·끌기 신호를 모두 끊는다", async () => {
  vi.mocked(api.nativeGenerationDrag).mockImplementation((_ids, prepare) => prepare ? new Promise(() => {}) : finish.promise);
  const drag = prepareNativeGenerationDrag(["g"]);
  const started = drag.start();
  const signals = vi.mocked(api.nativeGenerationDrag).mock.calls.map(call => call[3]);
  expect(signals).toHaveLength(2); expect(signals[0]).not.toBe(signals[1]);
  drag.cancel(); expect(signals.every(signal => signal.aborted)).toBe(true);
  finish.resolve({ dropped:false }); await started;
});
it.each(["leave", "pause", "account"])("표시 끌기 진행 중 %s는 준비·실행을 끊는다", async ending => {
  vi.mocked(api.nativeGenerationDrag).mockImplementation((_ids, prepare) => prepare ? new Promise(() => {}) : finish.promise);
  await show(); await grab(); await move(140); await move(940); await up();
  const signal = vi.mocked(api.nativeGenerationDrag).mock.calls[0][3];
  expect(signal.aborted).toBe(false);
  if (ending === "leave") { sceneId += "-other"; await show(); }
  else if (ending === "pause") setApiPause("hub");
  else { setAccountScope("other@example.test"); window.dispatchEvent(new Event(APP_EVENTS.accountUpdated)); }
  expect(signal.aborted).toBe(true);
});

it("출력 합 101개의 422는 문구와 무관하게 실행을 막고 개수 안내를 띄운다", async () => {
  vi.mocked(api.nativeGenerationDrag).mockRejectedValue(new HttpError(422, "too_many_outputs"));
  await show(); const before = at(); await grab(); await move(140); await move(940); await up();
  expect(executions()).toHaveLength(0); expect(at()).toEqual(before);
  expect(fixture.flash).toHaveBeenCalledWith("한 번에 100개까지 끌어낼 수 있습니다");
});

it("원본 0개 준비 뒤에는 안내와 라임 테두리를 모두 끈다", async () => {
  vi.mocked(api.nativeGenerationDrag).mockResolvedValue({ ready: false, files: 0 });
  await show(); await grab(); await move(140);
  expect(host.querySelector(".scene-result-drag-hint")).toBeNull();
  expect(host.querySelector(".scene-board")?.hasAttribute("data-result-drag")).toBe(false);
});

it("GPU 보기에서는 Windows 끌기를 시작하지 않고 기존 보기·편집 모드 동작을 유지한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(undefined, undefined, { z: 0.5, x: 0, y: 0 });
  await act(async () => { for (let i = 0; i < 4; i++) frames.splice(0).forEach(callback => callback()); });
  const board = host.querySelector<HTMLElement>(".scene-board")!;
  expect(board.dataset.gpu).toBe("gpu"); expect(host.querySelectorAll(".scene-card")).toHaveLength(0);
  const before = patches.length;
  await act(async () => { board.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 120, clientY: 120 })); });
  await move(940); await up();
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled(); expect(patches).toHaveLength(before);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", bubbles: true })); });
  const origin = at(); await grab(); await move(150); await up();
  expect(at()).not.toEqual(origin);
});
