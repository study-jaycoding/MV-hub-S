// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { isResultNativeDragActive } from "../src/lib/useSceneCardMove";
import { prepareNativeGenerationDrag } from "../src/components/assets/exportDrag";
import * as exportDrag from "../src/components/assets/exportDrag";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { loadSceneHistory } from "../src/lib/sceneUndoStore";
import { HttpError, setApiPause } from "../src/lib/http";
import { setAccountScope } from "../src/lib/accountScope";
import { APP_EVENTS } from "../src/lib/appEvents";
import type { GpuBoardProps } from "../src/features/canvas/gpu/GpuBoard";
import { saveGpuBoard } from "../src/lib/theme";
import { CARD_W, CARD_H } from "../src/lib/sceneDerive";
import { snapSceneGrid } from "../src/lib/sceneInteractions";
import { onPeekDropAdded } from "../src/lib/peekDragOut";
import * as assetRelink from "../src/lib/sceneAssetRelink";
import * as dragTrace from "../src/lib/assetsApi";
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
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((yes,no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
let root: Root, host: HTMLDivElement, frames: (() => void)[], patches: any[], sequence = 0, sceneId: string;
let finish: ReturnType<typeof deferred<{ dropped: boolean; reason?: string }>>;
const gen = (id: string, genId: string, kind = "generation") => ({ id, kind, genId, genIds: [genId, "old"], x: 110, y: 110, status: "done" });
beforeEach(() => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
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
    if (!prepare && !options?.cacheOnly) return finish.promise;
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
  act(() => root.unmount()); host.remove(); setApiPause(null); setAccountScope(null); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const card = (id = "c") => host.querySelector<HTMLElement>(`.scene-card[data-id="${id}"]`)!;
const at = () => [card().style.left, card().style.top];
async function show(cards: object[] = [gen("c", "g")], groups: object[] = [], camera?: { z: number; x: number; y: number }, onSelectionGens?: (generations: any[]) => void, onLocalRefsAdded?: () => void, onCommit?: () => void) {
  await act(async () => { root.render(<SceneBoard scene={{ id: sceneId, name: "S", created_at: 0, cards, groups, edges: [], camera } as never}
    onChange={patch => { patches.push(patch); onCommit?.(); }} onSelectionGens={onSelectionGens} onLocalRefsAdded={onLocalRefsAdded} />); });
}
async function grab() { await act(async () => { card().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 120, clientY: 120 })); }); }
async function move(x: number, flush = true) {
  await act(async () => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: 130, buttons: 1 }));
    if (flush) frames.splice(0).forEach(callback => callback());
  });
}
async function up(x = 930) { await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: 130 })); }); }
const executions = () => vi.mocked(api.nativeGenerationDrag).mock.calls.filter(([, prepare,,, options]) => !prepare && !options?.cacheOnly);
// 캔버스는 카드가 보이는 파일 하나를 고른 결과로 보낸다(Jay 12-11)
const picked = (call: ReturnType<typeof executions>[number]) => (call[4]?.generationAssets ?? []).map(pick => pick.generation_id);

it.each([false,true].flatMap(unified=>[
  {unified,count:1,age:9_000,inside:6_001,checks:2},
  ...[1,100].map(count=>({unified,count,age:6_000,inside:0,checks:0})),
]))("held registration at $age ms: move $count cards for $inside ms (unified=$unified)",async ({unified,count,age,inside,checks})=>{
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout","setInterval","clearInterval"]});
  vi.setSystemTime(new Date("2026-12-16T00:00:00Z"));
  const generationIds=Array.from({length:count},(_,index)=>`held-${index}`);
  const generationAssets=generationIds.map(generation_id=>({generation_id,file_path:`/media/${generation_id}.png`}));
  for(const pick of generationAssets) fixture.data.genData[pick.generation_id]={id:pick.generation_id,status:"completed",
    assets:[{id:pick.generation_id+"-a",type:"image",file_path:pick.file_path}]};
  const leases=new Map<string,number>(), consumed=new Set<string>(), files:number[]=[];
  vi.mocked(api.nativeGenerationDrag).mockImplementation(async (_ids,prepare,_time,_signal,options)=>{
    const id=options!.dragId!;
    if(options?.discardPrepared) { consumed.add(id); leases.delete(id); return {ready:false,files:0}; }
    if(prepare || options?.cacheOnly) {
      if(!consumed.has(id)) leases.set(id,Date.now()+15_000);
      return {ready:true,files:count};
    }
    files.push(!consumed.has(id) && (leases.get(id) ?? 0)>Date.now() ? count : 0);
    consumed.add(id); leases.delete(id);
    return {dropped:true};
  });
  const handle=prepareNativeGenerationDrag([],undefined,{generationAssets});
  await act(async()=>{await Promise.resolve();});
  await vi.advanceTimersByTimeAsync(age);
  vi.spyOn(exportDrag,"prepareNativeGenerationDrag").mockReturnValue(handle);
  await showMoveBoard(unified,count,[],generationIds);
  const original=unified ? {...fixture.props!.positions!.get("c")} : at();
  await move(140);
  await act(async()=>{await vi.advanceTimersByTimeAsync(inside);});
  const calls=vi.mocked(api.nativeGenerationDrag).mock.calls;
  expect(calls.filter(call=>call[1] && !call[4]?.discardPrepared)).toHaveLength(1);
  expect(calls.filter(call=>call[4]?.cacheOnly && !call[4]?.discardPrepared)).toHaveLength(checks);
  const beforeEdge=calls.length;
  await move(901,false);
  expect(executions()).toHaveLength(1);
  expect(executions()[0][4]?.generationAssets).toEqual(generationAssets);
  expect(files).toEqual([count]);
  // Only the start and its existing next-id refresh can follow the boundary.
  expect(calls.slice(beforeEdge).some(call=>call[1] && !call[4]?.discardPrepared)).toBe(false);
  if(unified) expect(fixture.props!.positions!.get("c")).toEqual(original);
  else expect(at()).toEqual(original);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  const afterStart=calls.length;
  await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
  expect(calls).toHaveLength(afterStart);
});

it.each(["mouseup","blur","escape","unmount"])("held-handle renewal is disposed with the canvas input session: %s",async ending=>{
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout","setInterval","clearInterval"]});
  await showMoveBoard(false,1);
  await move(140);
  if(ending==="mouseup") await up(180);
  else await act(async()=>{
    if(ending==="unmount") root.unmount();
    else if(ending==="blur") window.dispatchEvent(new Event("blur"));
    else document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",code:"Escape",bubbles:true}));
  });
  const calls=vi.mocked(api.nativeGenerationDrag).mock.calls.length;
  await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
  expect(api.nativeGenerationDrag).toHaveBeenCalledTimes(calls);
  expect(executions()).toHaveLength(0);
});

it("capabilities 응답을 막아도 지원 브라우저의 첫 시작 요청은 한 번 보낸다", async () => {
  const caps = deferred<{supported:boolean}>();
  vi.mocked(api.nativeAssetDragCapabilities).mockReturnValue(caps.promise);
  await show(); await grab(); await move(140); await move(901,false); await move(940,false);
  expect(executions()).toHaveLength(1);
  await act(async () => caps.resolve({supported:true}));
  expect(executions()).toHaveLength(1);
});

it.each(["unsupported","failed"])("capabilities가 %s이면 이후 낙관적 시작을 끈다", async ending => {
  const caps = deferred<{supported:boolean}>();
  vi.mocked(api.nativeAssetDragCapabilities).mockReturnValue(caps.promise);
  await show();
  await act(async () => ending === "failed" ? caps.reject(new Error("capabilities failed")) : caps.resolve({supported:false}));
  await grab(); await move(140); await move(901,false); await up();
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
});

it.each(["unsupported","not_ready"])("확인 전 시작의 %s 응답도 기존 안내와 되돌림을 쓴다", async reason => {
  vi.mocked(api.nativeAssetDragCapabilities).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.nativeGenerationDrag).mockImplementation(async (_ids,prepare) => {
    if (reason === "unsupported") throw new HttpError(400,"unsupported");
    return prepare ? {ready:true} : {dropped:false,reason:"not_ready",message:"helper not ready"};
  });
  await show(); const origin = at(); await grab(); await move(140); await move(901,false);
  expect(at()).toEqual(origin); expect(fixture.flash).toHaveBeenCalled();
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
});

it("고른 source_url은 원래 순서의 대표와 달라도 재끌기에 그대로 남는다", async () => {
  const url = "https://fixture.invalid/second.mp4";
  fixture.data.genData.g.assets.push({ id: "second", type: "video", file_path: "/media/second.mp4", source_url: url });
  await show([{ ...gen("c", "g"), selected_output: { generation_id: "g", file_path: url } }]);
  await grab(); await move(140); await move(940);
  expect(executions()[0][4]?.generationAssets).toEqual([{ generation_id: "g", file_path: url }]);
  expect(executions()[0][4]?.orderedItems).toEqual([{ kind: "generation", generation_id: "g", file_path: url }]);
});

it("같은 생성물의 서로 다른 파일은 조회 한 번을 공유하고 각각 고른 파일과 자리를 지킨다", async () => {
  const first = deferred<any>();
  vi.spyOn(api, "getGeneration").mockReturnValueOnce(first.promise);
  await show([]);
  const items = ["/media/first.png", "/media/second.mp4"].map(file_path => ({ kind: "generation", generation_id: "g", file_path, name: "picked", type: file_path.endsWith("png") ? "image" : "video" }));
  const board = host.querySelector(".scene-board")!;
  const dataTransfer = { types: [DRAG_TYPES.hubItems], files: [], items: [], getData: () => JSON.stringify({ v: 1, hub_id: "fixturehub", account_id: "", items }) };
  await act(async () => { board.dispatchEvent(Object.assign(new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })); });
  const resolved = { ...fixture.data.genData.g, assets: items.map((item, index) => ({ id: String(index), file_path: item.file_path, type: item.type })) };
  await act(async () => { first.resolve(resolved); await Promise.resolve(); });
  const cards = patches.at(-1)?.cards;
  expect(cards).toHaveLength(2);
  expect([...cards].sort((a,b) => a.x-b.x).map(card => card.selected_output.file_path)).toEqual(items.map(item => item.file_path));
  expect(vi.mocked(api.getGeneration)).toHaveBeenCalledTimes(1);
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
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(2);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"z", code:"KeyZ", ctrlKey:true, bubbles:true, cancelable:true })); });
  expect(host.querySelectorAll(".scene-card")).toHaveLength(0);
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

it("판 경계 안에서는 이동하고 놓을 때 기존 저장 경로로 끝낸다", async () => {
  await show(); const before = at(); await grab(); await move(899); await up(899);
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

it("결과가 있는 KT 카드도 캔버스 밖으로 끌어 꺼낸다 — 결과가 없으면 전처럼 카드만 움직인다", async () => {
  await show([gen("c", "g", "kt")]);
  await grab(); await move(140); await move(940);
  expect(picked(executions()[0])).toEqual(["g"]);
});

it("결과가 없는 KT 카드는 꺼내지 않는다", async () => {
  await show([{ id: "c", kind: "kt", x: 110, y: 110 }]);
  await grab(); await move(140); await move(940); await up();
  expect(executions()).toHaveLength(0);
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
  vi.mocked(api.nativeGenerationDrag).mockImplementation((_ids, preparing, _time, _signal, options) => options?.cacheOnly
    ? Promise.resolve({ready:true,files:1}) : preparing ? prepare.promise : finish.promise);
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
  const origin = at(); await grab(); await move(150); await up(150);
  expect(at()).not.toEqual(origin);
});

async function dropPicked(file_path = "/media/a.png", generation_id = "g") {
  const item = { kind:"generation", generation_id, file_path, type:"image", name:"picked" };
  const dataTransfer = { types:[DRAG_TYPES.hubItems], files:[], items:[],
    getData:() => JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", items:[item] }) };
  await act(async () => host.querySelector(".scene-board")!.dispatchEvent(Object.assign(
    new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })));
}

async function dropHubItems(items: object[]) {
  const dataTransfer = { types:[DRAG_TYPES.hubItems], files:[], items:[],
    getData:() => JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", items }) };
  await act(async () => host.querySelector(".scene-board")!.dispatchEvent(Object.assign(
    new MouseEvent("drop", { bubbles:true, cancelable:true, clientX:300, clientY:200 }), { dataTransfer })));
}
async function dropGenerationItems(picks: { generation_id: string; file_path: string }[]) {
  return dropHubItems(picks.map(pick => ({ kind:"generation", ...pick, type:"image", name:"picked" })));
}

it("mixed D generations, assets and URLs preserve document order and snapped reference positions in one commit", async () => {
  const selected = vi.fn(), references = vi.fn(), added = vi.fn(), stop = onPeekDropAdded(added);
  const merge = vi.fn(); fixture.data.setGenData = merge;
  const get = vi.spyOn(api,"getGeneration");
  const upload = vi.spyOn(api,"uploadReferenceFiles");
  const items = [
    { kind:"generation", generation_id:"g", file_path:"/media/a.png", name:"g", type:"image" },
    { kind:"asset", project:"P", path:"first.png", name:"first", type:"image" },
    { kind:"url", url:"https://fixture.invalid/sound.wav", name:"sound", type:"audio" },
    { kind:"generation", generation_id:"h", file_path:"/media/a.png", name:"h", type:"image" },
    { kind:"asset", project:"P", path:"last.mp4", name:"last", type:"video" },
  ];
  try {
    await show([], [], { z:1,x:0,y:0 }, selected, references);
    await dropHubItems(items);
    expect(get).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled(); expect(patches).toHaveLength(1);
    const cards = patches[0].cards;
    expect(cards.map((card: any) => card.kind === "generation" ? card.genId : card.refs[0].file_path))
      .toEqual(["g","asset:P|first.png","https://fixture.invalid/sound.wav","h","asset:P|last.mp4"]);
    expect(cards.map((card: any, index: number) => ({ x:card.x,y:card.y }))).toEqual(items.map((item, index) => {
      const x = 300-CARD_W/2+index*(CARD_W+20), y = 200-CARD_H/2;
      return item.kind === "generation" ? {x:Math.round(x),y:Math.round(y)} : {x:snapSceneGrid(x),y:snapSceneGrid(y)};
    }));
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(5);
    expect(selected).toHaveBeenCalledTimes(1); expect(selected.mock.calls[0][0]).toHaveLength(2);
    expect(merge).toHaveBeenCalledTimes(1); expect(added).toHaveBeenCalledTimes(1); expect(references).toHaveBeenCalledTimes(1);
    act(() => root.unmount()); root = createRoot(host);
    expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
  } finally { stop(); }
});

it("mixed D waits for missing generation data without saving references and preserves rejected-item gaps", async () => {
  const h = fixture.data.genData.h; delete fixture.data.genData.h;
  const pending = deferred<any>();
  const get = vi.spyOn(api,"getGeneration").mockImplementation(id => id === "h" ? pending.promise : Promise.resolve(fixture.data.genData.g));
  const references = vi.fn(), added = vi.fn(), stop = onPeekDropAdded(added);
  try {
    await show([], [], { z:1,x:0,y:0 }, undefined, references);
    await dropHubItems([
      { kind:"asset", project:"P", path:"first.png", name:"first", type:"image" },
      { kind:"generation", generation_id:"g", file_path:"/media/a.png", name:"g", type:"image" },
      { kind:"generation", generation_id:"g", file_path:"/media/rejected.png", name:"invalid", type:"image" },
      { kind:"url", url:"https://fixture.invalid/sound.wav", name:"sound", type:"audio" },
      { kind:"generation", generation_id:"h", file_path:"/media/a.png", name:"h", type:"image" },
    ]);
    expect(get.mock.calls.map(call => call[0])).toEqual(["g","h"]);
    expect(patches).toHaveLength(0); expect(references).not.toHaveBeenCalled(); expect(added).not.toHaveBeenCalled();
    expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
    expect(host.querySelectorAll(".scene-import-ghost")).toHaveLength(1);
    await act(async () => pending.resolve(h));
    expect(patches).toHaveLength(1);
    const cards = patches[0].cards;
    expect(cards.map((card: any) => card.kind === "generation" ? card.genId : card.refs[0].file_path))
      .toEqual(["asset:P|first.png","g","https://fixture.invalid/sound.wav","h"]);
    expect(cards.map((card: any) => card.x)).toEqual([0,1,3,4].map((index, order) => {
      const x = 300-CARD_W/2+index*(CARD_W+20); return order === 0 || order === 2 ? snapSceneGrid(x) : Math.round(x);
    }));
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(4);
    expect(host.querySelector(".scene-import-ghost")).toBeNull();
    expect(references).toHaveBeenCalledTimes(1); expect(added).toHaveBeenCalledTimes(1);
    expect(fixture.flash).toHaveBeenCalledWith(expect.stringContaining("1개"));
    act(() => root.unmount()); root = createRoot(host);
    expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
  } finally { stop(); }
});

it("asset and URL D items without generations append once in original snapped slots", async () => {
  const references = vi.fn(), merge = vi.fn(); fixture.data.setGenData = merge;
  const get = vi.spyOn(api,"getGeneration"), upload = vi.spyOn(api,"uploadReferenceFiles");
  await show([], [], {z:1,x:0,y:0}, undefined, references);
  await dropHubItems([
    {kind:"url",url:"https://fixture.invalid/sound.wav",name:"sound",type:"audio"},
    {kind:"asset",project:"P",path:"image.png",name:"image",type:"image"},
  ]);
  expect(get).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled(); expect(merge).not.toHaveBeenCalled();
  expect(patches).toHaveLength(1);
  expect(patches[0].cards.map((card: any) => card.refs[0].file_path)).toEqual(["https://fixture.invalid/sound.wav","asset:P|image.png"]);
  expect(patches[0].cards.map((card: any) => ({x:card.x,y:card.y}))).toEqual([0,1].map(index => ({
    x:snapSceneGrid(300-CARD_W/2+index*(CARD_W+20)),y:snapSceneGrid(200-CARD_H/2),
  })));
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(2); expect(references).toHaveBeenCalledTimes(1);
  act(() => root.unmount()); root = createRoot(host);
  expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
});

it.each(["asset","url"])("100 $s-only D items append, select and register in one operation", async kind => {
  const references = vi.fn(), merge = vi.fn(); fixture.data.setGenData = merge;
  const forced = vi.spyOn(assetRelink,"forceRefsAsk").mockImplementation(() => {});
  const get = vi.spyOn(api,"getGeneration"), upload = vi.spyOn(api,"uploadReferenceFiles");
  const items = Array.from({length:100}, (_,index) => kind === "asset"
    ? {kind:"asset",project:"P",path:`${index}.png`,name:`${index}`,type:"image"}
    : {kind:"url",url:`https://fixture.invalid/${index}.wav`,name:`${index}`,type:"audio"});
  await show([], [], {z:1,x:0,y:0}, undefined, references); forced.mockClear();
  await dropHubItems(items);
  expect(patches).toHaveLength(1); expect(patches[0].cards).toHaveLength(100);
  expect(patches[0].cards.map((card: any) => card.refs[0].file_path)).toEqual(items.map((item: any) =>
    kind === "asset" ? `asset:P|${item.path}` : item.url));
  expect(patches[0].cards.map((card: any) => ({x:card.x,y:card.y}))).toEqual(items.map((_,index) => ({
    x:snapSceneGrid(300-CARD_W/2+index*(CARD_W+20)),y:snapSceneGrid(200-CARD_H/2),
  })));
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(100);
  expect(references).toHaveBeenCalledTimes(1); expect(forced).toHaveBeenCalledTimes(1);
  expect(forced.mock.calls[0][1]).toHaveLength(100);
  expect(get).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled(); expect(merge).not.toHaveBeenCalled();
  act(() => root.unmount()); root = createRoot(host);
  expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
});

it.each(["P|/a.png","P|middle:colon"])("D receiver acceptance cannot bypass command rejection (%s)", async project => {
  const references = vi.fn(), forced = vi.spyOn(assetRelink,"forceRefsAsk").mockImplementation(() => {});
  const added = vi.fn(), stop = onPeekDropAdded(added);
  try {
    await show([{id:"keep",kind:"text",text:"selected",x:110,y:110}], [], {z:1,x:0,y:0}, undefined, references);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"a",code:"KeyA",ctrlKey:true,bubbles:true})));
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(1); forced.mockClear();
    await dropHubItems([{kind:"asset",project,path:"tail.png",name:"bad",type:"image"}]);
    expect(patches).toHaveLength(0); expect(host.querySelectorAll(".scene-card")).toHaveLength(1);
    expect(host.querySelector('.scene-card[data-id="keep"]')?.classList.contains("sel")).toBe(true);
    expect(references).not.toHaveBeenCalled(); expect(forced).not.toHaveBeenCalled(); expect(added).not.toHaveBeenCalled();
    expect(fixture.flash).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("1개"));
    act(() => root.unmount()); root = createRoot(host);
    expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  } finally { stop(); }
});

it.each([false,true])("D skip notice combines non-media and command rejection once (cache miss=%s)", async missing => {
  const generation = fixture.data.genData.g;
  const pending = deferred<any>();
  const get = vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  if (missing) delete fixture.data.genData.g;
  await show([]);
  await dropHubItems([
    {kind:"asset",project:"P",path:"notes.txt",name:"not media",type:"text"},
    {kind:"asset",project:"P|/a.png",path:"tail.png",name:"command rejected",type:"image"},
    {kind:"generation",generation_id:"g",file_path:"/media/a.png",name:"g",type:"image"},
  ]);
  if (missing) {
    expect(fixture.flash).not.toHaveBeenCalled();
    expect(patches).toHaveLength(0);
    expect(host.querySelectorAll(".scene-import-ghost")).toHaveLength(1);
    await act(async () => pending.resolve(generation));
    expect(get).toHaveBeenCalledExactlyOnceWith("g");
  } else expect(get).not.toHaveBeenCalled();
  expect(fixture.flash).toHaveBeenCalledExactlyOnceWith("2개는 미디어가 없거나 불러오지 못해 넣지 않았습니다.");
  expect(patches).toHaveLength(1);
  expect(patches[0].cards.map((card: any) => card.genId)).toEqual(["g"]);
  expect(host.querySelector(".scene-import-ghost")).toBeNull();
});

it.each([1,100])("D diagnostics correlate checks, synchronous commit, attached IDs and layout (%s cards)", async count => {
  await show([]);
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  const output = vi.spyOn(console,"info").mockImplementation(() => {});
  const get = vi.spyOn(api,"getGeneration");
  await dropGenerationItems(Array.from({length:count},() => ({generation_id:"g",file_path:"/media/a.png"})));
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(count);
  for (let i=0;i<2;i++) await act(async () => { frames.splice(0).forEach(callback => callback()); });
  const rows = output.mock.calls.filter(([label,entry]) => label === "native_drag" && entry.stage === "frontend_drop").map(([,entry]) => entry);
  expect(rows.length).toBeGreaterThan(0);
  expect(new Set(rows.map(row => row.request_id)).size).toBe(1);
  expect(rows.every(row => row.time_origin_ms === performance.timeOrigin)).toBe(true);
  const segments = rows.flatMap(row => row.segments);
  const names = segments.map(segment => segment.stage);
  const ordered = ["drop_begin","envelope_check_begin","envelope_check_end","cache_check_begin","cache_check_end",
    "cards_prepared","commit_begin","reducer_begin","reducer_end","apply_begin","sync_store_begin","sync_store_end",
    "apply_end","commit_end","command_result","drop_handler_end","react_layout_commit"];
  expect(ordered.map(name => names.indexOf(name))).toEqual([...ordered.map(name => names.indexOf(name))].sort((a,b) => a-b));
  for (const name of ordered) expect(names.filter(stage => stage === name)).toHaveLength(1);
  expect(segments.every(segment => Number.isFinite(segment.at_ms))).toBe(true);
  const ids = patches[0].cards.map((card: any) => card.id);
  expect(segments.find(segment => segment.stage === "command_result").card_ids).toEqual(ids);
  expect(segments.filter(segment => segment.stage === "dom_attached").map(segment => segment.card_id)).toEqual(ids);
  expect(segments.find(segment => segment.stage === "react_layout_commit").count).toBe(0);
  for (const name of ["receiver_dispatch_begin", "receiver_dispatch_end", "gen_data_merge_begin", "gen_data_merge_end",
    "selection_begin", "selection_end", "react_layout_begin", "height_measure", "render_counts", "dom_summary", "next_frame", "next_frame_2"])
    expect(names).toContain(name);
  expect(names.indexOf("react_layout_begin")).toBeLessThan(names.indexOf("height_measure"));
  expect(names.indexOf("height_measure")).toBeLessThan(names.indexOf("react_layout_commit"));
  expect(names.indexOf("react_layout_commit")).toBeLessThan(names.indexOf("next_frame"));
  expect(names.indexOf("next_frame")).toBeLessThan(names.indexOf("next_frame_2"));
  expect(segments.find(segment => segment.stage === "dom_summary").dom_count).toBe(count);
  expect(segments.find(segment => segment.stage === "render_counts"))
    .toMatchObject({kind_counts:{generation:count},shape:"legacy",ratio_unmeasured:0});
  const renderCounts = segments.filter(segment => segment.stage === "render_counts");
  expect(renderCounts).toHaveLength(1);
  expect(Number.isFinite(renderCounts[0].elapsed_work_ms)).toBe(true);
  expect(renderCounts[0].elapsed_work_ms).toBeGreaterThanOrEqual(0);
  expect(segments.find(segment => segment.stage === "height_measure").height_reads).toBeGreaterThanOrEqual(count*2);
  expect(segments.filter(segment => segment.stage === "height_measure").every(segment =>
    segment.width_reads === 0 && segment.elapsed_work_ms >= 0)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("/media/");
  expect(patches).toHaveLength(1); expect(get).not.toHaveBeenCalled();
  expect(host.querySelectorAll(".scene-card.sel").length).toBe(host.querySelectorAll(".scene-card").length);
});

it("disabled D diagnostics allocate no trace context and do not call command or DOM trace producers", async () => {
  await show([]);
  const spies = (["beginNativeDropTrace","traceNativeDropSegment","registerNativeDropTrace","finishNativeDropTrace",
    "withNativeDropTrace","traceNativeDropDom","traceNativeDropReactCommit", "traceNativeDropReactBegin",
    "traceNativeDropObservation", "hasNativeDropTrace", "needsNativeDropRenderCounts", "nativeDropScopeTraces", "clearNativeDropTraces"] as const).map(name => vi.spyOn(dragTrace,name));
  const output = vi.spyOn(console,"info").mockImplementation(() => {});
  await dropGenerationItems([{generation_id:"g",file_path:"/media/a.png"}]);
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled(); expect(patches).toHaveLength(1);
});

it("D diagnostics add no height or rectangle reads and preserve the one-commit result", async () => {
  const height = vi.spyOn(HTMLElement.prototype,"offsetHeight","get").mockReturnValue(130);
  const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  const samples: {height:number;rect:number}[] = [];
  vi.spyOn(console,"info").mockImplementation(() => {});
  for (const enabled of [false,true]) {
    act(() => root.unmount()); root=createRoot(host); sceneId=`native-result-${++sequence}`; patches=[];
    vi.stubGlobal("__MVHUB_DRAG_TRACE__",enabled);
    await show([]);
    for(let i=0;i<4;i++) await act(async () => {frames.splice(0).forEach(callback=>callback());});
    const beforeHeight=height.mock.calls.length, beforeRect=rect.mock.calls.length;
    await dropGenerationItems(Array.from({length:100},()=>({generation_id:"g",file_path:"/media/a.png"})));
    for(let i=0;i<4;i++) await act(async () => {frames.splice(0).forEach(callback=>callback());});
    samples.push({height:height.mock.calls.length-beforeHeight,rect:rect.mock.calls.length-beforeRect});
    expect(patches).toHaveLength(1); expect(patches[0].cards).toHaveLength(100);
  }
  expect(samples[0].height).toBeGreaterThan(0);
  expect(samples[1]).toEqual(samples[0]);
});

it("D frame diagnostics cancel on unmount and retain no scope for another account", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  const output=vi.spyOn(console,"info").mockImplementation(()=>{}), owner={};
  const trace=dragTrace.beginNativeDropTrace(1);
  dragTrace.registerNativeDropTrace(owner,trace,["new"],[],{sceneKey:"same-scene",authKey:"A"});
  expect(dragTrace.nativeDropScopeTraces("same-scene","B",owner)).toEqual([]);
  expect(dragTrace.nativeDropScopeTraces("same-scene","A",{})).toEqual([]);
  expect(dragTrace.nativeDropScopeTraces("same-scene","A",owner)).toEqual([trace]);
  dragTrace.traceNativeDropDom(owner,"new"); dragTrace.traceNativeDropReactCommit(owner,[{id:"new"}]);
  dragTrace.clearNativeDropTraces(owner);
  await act(async()=>{for(let i=0;i<3;i++)frames.splice(0).forEach(callback=>callback());});
  const names=output.mock.calls.filter(([label])=>label==="native_drag").flatMap(([,entry])=>entry.segments.map((s:any)=>s.stage));
  expect(names).not.toContain("next_frame"); expect(names).not.toContain("next_frame_2");
  expect(dragTrace.nativeDropScopeTraces("same-scene","A",owner)).toEqual([]);
});

it("D render counts stop after each committed drop and overlapping drops keep separate samples", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  const output=vi.spyOn(console,"info").mockImplementation(()=>{}), owner={};
  const first=dragTrace.beginNativeDropTrace(1), second=dragTrace.beginNativeDropTrace(2);
  dragTrace.registerNativeDropTrace(owner,first,["first"],[]);
  expect(dragTrace.needsNativeDropRenderCounts(owner,[{id:"old"}])).toBe(false);
  expect(dragTrace.needsNativeDropRenderCounts(owner,[{id:"first"}])).toBe(true);
  dragTrace.traceNativeDropObservation(owner,"render_counts",{elapsed_work_ms:3},[{id:"first"}]);
  dragTrace.traceNativeDropReactCommit(owner,[{id:"first"}]);
  expect(dragTrace.needsNativeDropRenderCounts(owner,[{id:"first"}])).toBe(false);
  dragTrace.registerNativeDropTrace(owner,second,["second"],[{id:"first"}]);
  const both=[{id:"first"},{id:"second"}];
  expect(dragTrace.needsNativeDropRenderCounts(owner,[{id:"first"}])).toBe(false);
  expect(dragTrace.needsNativeDropRenderCounts(owner,both)).toBe(true);
  dragTrace.traceNativeDropObservation(owner,"render_counts",{elapsed_work_ms:5},both);
  dragTrace.traceNativeDropReactCommit(owner,both);
  expect(dragTrace.needsNativeDropRenderCounts(owner,both)).toBe(false);
  dragTrace.clearNativeDropTraces(owner);
  await Promise.resolve();
  const rows=output.mock.calls.filter(([label])=>label==="native_drag").map(([,entry])=>entry);
  for(const [trace,elapsed] of [[first,3],[second,5]] as const) {
    const counts=rows.filter(row=>row.request_id===trace.request_id).flatMap(row=>row.segments).filter(s=>s.stage==="render_counts");
    expect(counts).toHaveLength(1); expect(counts[0].elapsed_work_ms).toBe(elapsed);
  }
});

it("D diagnostics count masonry keep reasons from the committed render without measuring ratios", async () => {
  await act(async()=>root.render(<SceneBoard scene={{id:sceneId,name:"S",created_at:0,cards:[],groups:[],edges:[]} as never}
    cardShape="masonry" onChange={patch=>patches.push(patch)} />));
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  const output=vi.spyOn(console,"info").mockImplementation(()=>{});
  await dropHubItems([
    ...Array.from({length:99},()=>({kind:"generation",generation_id:"g",file_path:"/media/a.png",name:"g",type:"image"})),
    {kind:"url",url:"https://fixture.invalid/a.png",name:"reference",type:"image"},
  ]);
  const segments=output.mock.calls.filter(([label])=>label==="native_drag").flatMap(([,entry])=>entry.segments);
  expect(segments.filter(s=>s.stage==="render_counts")).toEqual(expect.arrayContaining([
    expect.objectContaining({shape:"masonry",ratio_unmeasured:100,kind_counts:{generation:99,reference:1},
      keep_reasons:expect.objectContaining({selected:100,masonry_ratio:99,unmeasured:100})}),
  ]));
  expect(patches).toHaveLength(1); expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(100);
});

it("D diagnostic output failure leaves the document commit and selection intact", async () => {
  await show([]);
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  vi.spyOn(console,"info").mockImplementation(() => {throw new Error("diagnostic sink failed");});
  await dropGenerationItems([{generation_id:"g",file_path:"/media/a.png"}]);
  expect(patches).toHaveLength(1); expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(1);
  expect(dragTrace.activeNativeDropTrace).toBeUndefined();
});

it("D DOM tracing survives an unrelated synchronous layout and rejects existing-ID observations before receipt", async () => {
  const output = vi.spyOn(console,"info").mockImplementation(() => {});
  const owner = {}, trace = dragTrace.beginNativeDropTrace(1);
  dragTrace.registerNativeDropTrace(owner,trace,["existing","new","rejected"],[{id:"existing"}]);
  dragTrace.traceNativeDropDom(owner,"existing");
  dragTrace.traceNativeDropReactCommit(owner,[{id:"existing"}]); // flushSync of an earlier edit
  dragTrace.traceNativeDropDom(owner,"new");
  dragTrace.traceNativeDropReactCommit(owner,[{id:"existing"},{id:"new"}]); // actual D snapshot, before receipt
  dragTrace.finishNativeDropTrace(owner,trace,["new"]);
  await Promise.resolve();
  const segments = output.mock.calls.filter(([label]) => label === "native_drag").flatMap(([,entry]) => entry.segments);
  expect(segments.filter(segment => segment.stage === "dom_attached").map(segment => segment.card_id)).toEqual(["new"]);
  expect(segments.filter(segment => segment.stage === "react_layout_commit")).toEqual([expect.objectContaining({count:0})]);
  expect(segments.find(segment => segment.stage === "command_result").card_ids).toEqual(["new"]);
});

it("overlapping D diagnostics remain separate and synchronous tracing restores its owner after exceptions", async () => {
  const output = vi.spyOn(console,"info").mockImplementation(() => {});
  const owner = {}, first = dragTrace.beginNativeDropTrace(1), second = dragTrace.beginNativeDropTrace(2);
  dragTrace.registerNativeDropTrace(owner,first,["first"],[]);
  dragTrace.registerNativeDropTrace(owner,second,["second"],[]);
  dragTrace.withNativeDropTrace(first,() => {
    expect(dragTrace.activeNativeDropTrace).toBe(first);
    expect(() => dragTrace.withNativeDropTrace(second,() => {throw new Error("fixture");})).toThrow("fixture");
    expect(dragTrace.activeNativeDropTrace).toBe(first);
  });
  expect(dragTrace.activeNativeDropTrace).toBeUndefined();
  dragTrace.finishNativeDropTrace(owner,first,["first"]);
  dragTrace.finishNativeDropTrace(owner,second,["second"]);
  dragTrace.traceNativeDropDom(owner,"first");
  dragTrace.traceNativeDropReactCommit(owner,[{id:"first"}]);
  dragTrace.traceNativeDropDom(owner,"second");
  dragTrace.traceNativeDropReactCommit(owner,[{id:"first"},{id:"second"}]);
  await Promise.resolve();
  const rows = output.mock.calls.filter(([label]) => label === "native_drag").map(([,entry]) => entry);
  for (const [trace,id] of [[first,"first"],[second,"second"]] as const) {
    const segments = rows.filter(row => row.request_id === trace.request_id).flatMap(row => row.segments);
    expect(segments.filter(segment => segment.stage === "dom_attached").map(segment => segment.card_id)).toEqual([id]);
    expect(segments.filter(segment => segment.stage === "react_layout_commit")).toHaveLength(1);
  }
});

it("D skip notice includes unsupported items when all generation reads fail validation", async () => {
  const pending = deferred<any>();
  delete fixture.data.genData.g;
  vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  await show([]);
  await dropHubItems([
    {kind:"asset",project:"P",path:"notes.txt",name:"not media",type:"text"},
    {kind:"generation",generation_id:"g",file_path:"/media/a.png",name:"g",type:"image"},
  ]);
  expect(fixture.flash).not.toHaveBeenCalled();
  await act(async () => pending.resolve({id:"g",assets:[]}));
  expect(fixture.flash).toHaveBeenCalledExactlyOnceWith("2개는 미디어가 없거나 불러오지 못해 넣지 않았습니다.");
  expect(patches).toHaveLength(0);
  expect(host.querySelector(".scene-import-ghost")).toBeNull();
});

it("selection, reference tokens and skip counts use only accepted mixed D cards", async () => {
  const references = vi.fn(), forced = vi.spyOn(assetRelink,"forceRefsAsk").mockImplementation(() => {});
  const added = vi.fn(), stop = onPeekDropAdded(added);
  try {
    await show([], [], {z:1,x:0,y:0}, undefined, references); forced.mockClear();
    await dropHubItems([
      {kind:"asset",project:"P|/a.png",path:"tail.png",name:"bad slash",type:"image"},
      {kind:"generation",generation_id:"g",file_path:"/media/a.png",name:"g",type:"image"},
      {kind:"asset",project:"P",path:"good.png",name:"good",type:"image"},
      {kind:"asset",project:"P|middle:colon",path:"tail.png",name:"bad colon",type:"image"},
      {kind:"url",url:"https://fixture.invalid/sound.wav",name:"sound",type:"audio"},
    ]);
    expect(patches).toHaveLength(1);
    expect(patches[0].cards.map((card: any) => card.kind === "generation" ? card.genId : card.refs[0].file_path))
      .toEqual(["g","asset:P|good.png","https://fixture.invalid/sound.wav"]);
    expect(patches[0].cards.map((card: any) => card.x)).toEqual([1,2,4].map((index,order) => {
      const x=300-CARD_W/2+index*(CARD_W+20); return order ? snapSceneGrid(x) : Math.round(x);
    }));
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(3);
    expect(forced).toHaveBeenCalledExactlyOnceWith(expect.anything(),["asset:P|good.png","https://fixture.invalid/sound.wav"]);
    expect(references).toHaveBeenCalledTimes(1); expect(added).toHaveBeenCalledTimes(1);
    expect(fixture.flash).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("2개"));
  } finally { stop(); }
});

it.each([false,true])("command-rejected generations never send a Peek added event (reference accepted=%s)", async reference => {
  fixture.data.genData[" "] = {...fixture.data.genData.g,id:" "};
  const added = vi.fn(), stop = onPeekDropAdded(added), references = vi.fn();
  try {
    await show([], [], {z:1,x:0,y:0}, undefined, references);
    await dropHubItems([{kind:"generation",generation_id:" ",file_path:"/media/a.png",name:"blank id",type:"image"},
      ...(reference ? [{kind:"asset",project:"P",path:"good.png",name:"good",type:"image"}] : [])]);
    expect(added).not.toHaveBeenCalled(); expect(references).toHaveBeenCalledTimes(reference ? 1 : 0);
    expect(patches).toHaveLength(reference ? 1 : 0);
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(reference ? 1 : 0);
    expect(fixture.flash).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("1개"));
    if (reference) expect(patches[0].cards.map((card: any) => card.kind)).toEqual(["reference"]);
  } finally { stop(); }
});

it.each(["account","connection","scene"])("a synchronous onChange %s handoff prevents post-commit selection and reference events", async ending => {
  const references = vi.fn(), forced = vi.spyOn(assetRelink,"forceRefsAsk").mockImplementation(() => {});
  const added = vi.fn(), stop = onPeekDropAdded(added);
  const { configureOperationContext } = await import("../src/app/operationContext");
  const afterCommit = () => {
    if (ending === "account") setAccountScope("next@fixture.invalid");
    else if (ending === "connection") configureOperationContext({key:`${sceneId}-handoff`,serverOrigin:"https://next.fixture.invalid",authority:"local",ready:true});
    else {
      sceneId += "-handoff";
      flushSync(() => root.render(<SceneBoard scene={{id:sceneId,name:"next",created_at:0,cards:[],edges:[],groups:[]} as never}
        onChange={patch => patches.push(patch)} onLocalRefsAdded={references} />));
    }
  };
  try {
    await show([], [], {z:1,x:0,y:0}, undefined, references, afterCommit); forced.mockClear();
    await dropHubItems([
      {kind:"generation",generation_id:"g",file_path:"/media/a.png",name:"g",type:"image"},
      {kind:"asset",project:"P",path:"good.png",name:"good",type:"image"},
    ]);
    expect(patches).toHaveLength(1); // The old document accepted the operation before handing off.
    expect(references).not.toHaveBeenCalled(); expect(forced).not.toHaveBeenCalled(); expect(added).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(0);
  } finally { stop(); }
});

it("100 cached Board generations commit once, select all and create exactly one Undo step", async () => {
  const ids = Array.from({ length:100 }, (_, index) => `batch-${index}`);
  const cached = Object.fromEntries(ids.map(id => [id, { ...fixture.data.genData.g, id }]));
  fixture.data.genDataRef.current = fixture.data.genData = cached;
  const merge = vi.fn(); fixture.data.setGenData = merge;
  const selected = vi.fn(), added = vi.fn(), stop = onPeekDropAdded(added);
  const get = vi.spyOn(api,"getGeneration");
  try {
    await show([], [], { z:1, x:0, y:0 }, selected);
    await dropGenerationItems(ids.map(generation_id => ({ generation_id, file_path:"/media/a.png" })));
    expect(get).not.toHaveBeenCalled(); expect(patches).toHaveLength(1);
    expect(patches[0].cards.map((card: any) => card.genId)).toEqual(ids);
    expect(patches[0].cards.map((card: any) => ({ x:card.x, y:card.y }))).toEqual(ids.map((_, index) => ({
      x:Math.round(300 - CARD_W/2 + index*(CARD_W+20)), y:Math.round(200-CARD_H/2),
    })));
    expect(selected.mock.calls.at(-1)![0]).toHaveLength(100);
    expect(selected).toHaveBeenCalledTimes(1); expect(merge).toHaveBeenCalledTimes(1);
    expect(added).toHaveBeenCalledTimes(1); expect(host.querySelector(".scene-import-ghost")).toBeNull();
    act(() => root.unmount()); root = createRoot(host);
    expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
    expect(loadSceneHistory(sceneId)?.undo[0].cards).toHaveLength(0);
  } finally { stop(); }
});

it("one generation's distinct picked files remain two ordered cards in one commit", async () => {
  fixture.data.genData.g.assets.push({ id:"second", type:"image", file_path:"/media/second.png" });
  const picks = ["/media/second.png", "/media/a.png"].map(file_path => ({ generation_id:"g", file_path }));
  const get = vi.spyOn(api,"getGeneration");
  await show([]); await dropGenerationItems(picks);
  expect(get).not.toHaveBeenCalled(); expect(patches).toHaveLength(1);
  expect(patches[0].cards.map((card: any) => card.selected_output)).toEqual(picks);
  expect(patches[0].cards[1].x-patches[0].cards[0].x).toBe(CARD_W+20);
});

it.each(["forward","reverse"].flatMap(order => ["replace","both","reject","wrong-id","bad-array","bad-entry","empty"].map(mode => ({order,mode}))))(
  "one canonical generation row owns cached/fresh output choices ($order/$mode)", async ({order,mode}) => {
    const cached = fixture.data.genData.g;
    const second = {id:"second",type:"image",file_path:"/media/second.png"};
    const pending = deferred<any>(); const get = vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
    const paths = order === "forward" ? ["/media/a.png",second.file_path] : [second.file_path,"/media/a.png"];
    await show([], [], {z:1,x:0,y:0});
    await dropGenerationItems(paths.map(file_path => ({generation_id:"g",file_path})));
    expect(get).toHaveBeenCalledExactlyOnceWith("g"); expect(patches).toHaveLength(0);
    expect(host.querySelectorAll(".scene-import-ghost")).toHaveLength(1);
    let response = {...cached,assets:mode === "both" ? [...cached.assets,second] : [second]};
    if (mode === "wrong-id") response = {...response,id:"other"};
    if (mode === "bad-array") response = {...response,assets:null};
    if (mode === "bad-entry") response = {...response,assets:[null]};
    if (mode === "empty") response = {...response,assets:[]};
    await act(async () => mode === "reject" ? pending.reject(new Error("fixture read failed")) : pending.resolve(response));
    const allowed = mode === "both" ? paths : mode === "replace" ? [second.file_path] : mode === "empty" ? [] : ["/media/a.png"];
    const expected = paths.filter(path => allowed.includes(path));
    expect(patches).toHaveLength(expected.length ? 1 : 0);
    const cards = patches.at(-1)?.cards ?? [];
    expect(cards.map((card: any) => card.selected_output.file_path)).toEqual(expected);
    expect(cards.map((card: any) => card.x)).toEqual(expected.map(path => Math.round(300-CARD_W/2+paths.indexOf(path)*(CARD_W+20))));
    const loaded = fixture.data.genDataRef.current.g;
    for (const card of cards) {
      expect(loaded.assets.some((asset: any) => asset.file_path === card.selected_output.file_path || asset.source_url === card.selected_output.file_path)).toBe(true);
    }
    expect(host.querySelector(".scene-import-ghost")).toBeNull();
  });

it.each([undefined,null])("canonical rows retain source_url-only media without requiring file_path=%s", async file_path => {
  const pending = deferred<any>(); vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  const url = "https://fixture.invalid/second.png";
  const response = {...fixture.data.genData.g,assets:[{id:"second",type:"image",file_path,source_url:url},{id:"meta",type:"metadata"}]};
  await show([]);
  await dropGenerationItems([{generation_id:"g",file_path:"/media/a.png"},{generation_id:"g",file_path:url}]);
  await act(async () => pending.resolve(response));
  expect(patches).toHaveLength(1);
  expect(patches[0].cards.map((card: any) => card.selected_output.file_path)).toEqual([url]);
});

it("mixed cache hits, misses and rejected picks preserve original slots and commit once", async () => {
  const response = { ...fixture.data.genData.h, assets:[{ id:"h", type:"image", file_path:"/media/h.png" }] };
  delete fixture.data.genData.h;
  const pending = deferred<any>();
  const get = vi.spyOn(api,"getGeneration").mockImplementation(id => id === "h" ? pending.promise : Promise.resolve(fixture.data.genData.g));
  const added = vi.fn(), stop = onPeekDropAdded(added);
  try {
    await show([], [], { z:1, x:0, y:0 });
    await dropGenerationItems([
      { generation_id:"g", file_path:"/media/a.png" }, { generation_id:"g", file_path:"/media/rejected.png" },
      { generation_id:"h", file_path:"/media/h.png" }, { generation_id:"old", file_path:"/media/a.png" },
    ]);
    expect(get.mock.calls.map(call => call[0])).toEqual(["g","h"]);
    expect(patches).toHaveLength(0); expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
    expect(host.querySelectorAll(".scene-import-ghost")).toHaveLength(1);
    expect(host.querySelector(".scene-import-ghost")?.textContent).toContain("불러오는 중");
    await act(async () => pending.resolve(response));
    expect(patches).toHaveLength(1);
    expect(patches[0].cards.map((card: any) => card.genId)).toEqual(["g","h","old"]);
    expect(patches[0].cards.map((card: any) => card.x)).toEqual([0,2,3].map(index => Math.round(300-CARD_W/2+index*(CARD_W+20))));
    expect(patches[0].cards.map((card: any) => card.selected_output.file_path)).toEqual(["/media/a.png","/media/h.png","/media/a.png"]);
    expect(host.querySelector(".scene-import-ghost")).toBeNull(); expect(added).toHaveBeenCalledTimes(1);
    expect(fixture.flash).toHaveBeenCalledWith(expect.stringContaining("1개"));
    act(() => root.unmount()); root = createRoot(host);
    expect(loadSceneHistory(sceneId)?.undo).toHaveLength(1);
  } finally { stop(); }
});

it("out-of-order generation reads keep mixed D ordering and per-item output choices", async () => {
  const first = deferred<any>(), second = deferred<any>();
  vi.spyOn(api,"getGeneration").mockImplementation(id => id === "g" ? first.promise : second.promise);
  const g = fixture.data.genData.g, h = fixture.data.genData.h;
  fixture.data.genDataRef.current = fixture.data.genData = {};
  await show([]);
  await dropHubItems([
    { kind:"generation", generation_id:"g", file_path:"/media/a.png", name:"g", type:"image" },
    { kind:"asset", project:"P", path:"first.png", name:"first", type:"image" },
    { kind:"generation", generation_id:"h", file_path:"/media/a.png", name:"h", type:"image" },
    { kind:"url", url:"https://fixture.invalid/sound.wav", name:"sound", type:"audio" },
  ]);
  await act(async () => second.resolve(h));
  expect(patches).toHaveLength(0);
  await act(async () => first.resolve(g));
  expect(patches).toHaveLength(1);
  expect(patches[0].cards.map((card: any) => card.kind === "generation" ? card.genId : card.refs[0].file_path))
    .toEqual(["g","asset:P|first.png","h","https://fixture.invalid/sound.wav"]);
  expect(patches[0].cards[2].x-patches[0].cards[0].x).toBe(2*(CARD_W+20));
});

it.each(["account","connection","scene"])("a mixed hit/miss batch cannot commit after %s changes", async ending => {
  const response = fixture.data.genData.h;
  delete fixture.data.genData.h;
  const pending = deferred<any>(); vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  await show([]);
  await dropHubItems([
    { kind:"generation", generation_id:"g", file_path:"/media/a.png", name:"g", type:"image" },
    { kind:"asset", project:"P", path:"first.png", name:"first", type:"image" },
    { kind:"generation", generation_id:"h", file_path:"/media/a.png", name:"h", type:"image" },
    { kind:"url", url:"https://fixture.invalid/sound.wav", name:"sound", type:"audio" },
  ]);
  expect(patches).toHaveLength(0); expect(host.querySelectorAll(".scene-import-ghost")).toHaveLength(1);
  if (ending === "account") await act(async () => {
    setAccountScope("other@fixture.invalid"); window.dispatchEvent(new Event(APP_EVENTS.accountUpdated));
  });
  else if (ending === "connection") {
    const { configureOperationContext } = await import("../src/app/operationContext");
    await act(async () => configureOperationContext({ key:sceneId,serverOrigin:"https://other.fixture.invalid",authority:"local",ready:true }));
    await show([]);
  } else { sceneId += "-next"; await show([]); }
  await act(async () => pending.resolve(response));
  expect(patches).toHaveLength(0); expect(host.querySelector(".scene-import-ghost")).toBeNull();
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
});

it("D 캐시 적중은 조회와 자리표시 없이 같은 작업에서 고른 파일 카드를 만든다", async () => {
  const get = vi.spyOn(api, "getGeneration");
  await show([]);
  await dropPicked();
  expect(get).not.toHaveBeenCalled();
  expect(host.querySelector(".scene-import-ghost")).toBeNull();
  expect(patches.at(-1).cards[0].selected_output.file_path).toBe("/media/a.png");
});

it.each([true,false])("캐시 검사 실패는 조회하고 서버에서도 다른 파일이면 거절한다 (서버 승인=%s)", async accepted => {
  const path = "/media/other.png";
  const response = { ...fixture.data.genData.g, assets:accepted ? [{ id:"other", type:"image", file_path:path }] : fixture.data.genData.g.assets };
  const get = vi.spyOn(api,"getGeneration").mockResolvedValue(response);
  await show([]); await dropPicked(path);
  expect(get).toHaveBeenCalledExactlyOnceWith("g");
  expect(host.querySelectorAll(".scene-card")).toHaveLength(accepted ? 1 : 0);
  expect(host.querySelector(".scene-import-ghost")).toBeNull();
  if (!accepted) expect(patches).toHaveLength(0);
});

it.each(["account","connection"])("캐시 자료가 바뀌기 전 %s 전환이 와도 옛 자료로 놓지 않는다", async ending => {
  const pending = deferred<any>();
  const get = vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  await show([]);
  if (ending === "account") await act(async () => {
    setAccountScope("review@fixture.invalid"); window.dispatchEvent(new Event(APP_EVENTS.accountUpdated));
  });
  else {
    const { configureOperationContext } = await import("../src/app/operationContext");
    await act(async () => configureOperationContext({key:sceneId,serverOrigin:`https://${sceneId}.fixture.invalid`,authority:"local",ready:true}));
  }
  await show([]); await dropPicked();
  expect(get).toHaveBeenCalledExactlyOnceWith("g");
  expect(host.querySelectorAll(".scene-card")).toHaveLength(0);
  await act(async () => pending.resolve(fixture.data.genData.g));
});

it.each(["success","failure","rejected","scene","scene-return","account","connection","unmount"])("캐시 없는 생성물의 자리표시는 즉시 나타나고 %s 때 사라진다", async ending => {
  const pending = deferred<any>();
  const value = fixture.data.genData.g;
  fixture.data.genDataRef.current = fixture.data.genData = {};
  vi.spyOn(api,"getGeneration").mockReturnValue(pending.promise);
  await show([]); await dropPicked();
  const ghost = host.querySelector<HTMLElement>(".scene-import-ghost")!;
  expect(ghost.textContent).toContain("불러오는 중");
  expect(parseFloat(ghost.style.left) + parseFloat(ghost.style.width)/2).toBe(300);
  expect(patches).toHaveLength(0);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  if (ending === "scene" || ending === "scene-return") {
    const original = sceneId; sceneId += "-other"; await show([]);
    if (ending === "scene-return") { sceneId = original; await show([]); }
  }
  if (ending === "account") await act(async () => { setAccountScope("other@example.test"); window.dispatchEvent(new Event(APP_EVENTS.accountUpdated)); });
  if (ending === "connection") {
    const { configureOperationContext } = await import("../src/app/operationContext");
    await act(async () => { configureOperationContext({ key:"other", serverOrigin:"https://fixture.invalid", authority:"local", ready:true }); });
    await show([]);
  }
  if (ending === "unmount") { act(() => root.unmount()); root = createRoot(host); }
  if (["scene","scene-return","account","connection","unmount"].includes(ending)) expect(host.querySelector(".scene-import-ghost")).toBeNull();
  await act(async () => ending === "rejected" ? pending.reject(new Error("fixture failure")) : pending.resolve(ending === "failure" ? { ...value, assets:[] } : value));
  expect(host.querySelector(".scene-import-ghost")).toBeNull();
  if (ending === "success") {
    expect(patches.at(-1).cards).toHaveLength(1);
    expect(JSON.stringify(patches)).not.toContain("loading");
  } else expect(patches).toHaveLength(0);
});

it("selected_output가 있으면 생성물 자료 없이 첫 끌기를 준비한다", async () => {
  fixture.data.genDataRef.current = fixture.data.genData = {};
  await show([{ ...gen("c","g"), selected_output:{ generation_id:"g", file_path:"/media/first.png" } }]);
  await grab(); await move(140);
  expect(vi.mocked(api.nativeGenerationDrag).mock.calls[0][4]?.generationAssets).toEqual([{ generation_id:"g", file_path:"/media/first.png" }]);
  await move(901,false);
  expect(executions()).toHaveLength(1);
});

it("다른 생성물의 selected_output는 첫 끌기 준비에 쓰지 않는다", async () => {
  fixture.data.genDataRef.current = fixture.data.genData = {};
  await show([{ ...gen("c","g"), selected_output:{ generation_id:"other", file_path:"/media/foreign.png" } }]);
  await grab(); await move(140); await move(901,false); await up();
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
  expect(at()).toEqual(["110px","110px"]);
  expect(patches).toHaveLength(0);
});

it("문턱의 준비가 null이면 경계에서 최신 selected_output로 한 번 재준비한다", async () => {
  fixture.data.genDataRef.current = fixture.data.genData = {};
  await show(); await grab(); await move(140);
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
  await show([{ ...gen("c","g"), selected_output:{ generation_id:"g", file_path:"/media/new.png" } }]);
  await move(901,false); await move(950,false); await up();
  expect(executions()).toHaveLength(1);
  expect(vi.mocked(api.nativeGenerationDrag).mock.calls.filter(call => call[1])).toHaveLength(1);
  expect(executions()[0][4]?.generationAssets).toEqual([{ generation_id:"g", file_path:"/media/new.png" }]);
});

it.each([false,true])("선택 순서로 최신 카드를 준비한다 (경계 재준비=%s)", async retry => {
  const cards = [gen("c","g"),gen("b","h"),gen("a","old")];
  if (retry) fixture.data.genDataRef.current = fixture.data.genData = {};
  await show(cards);
  for (const id of ["a","c","b"]) await act(async () => {
    card(id).dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0,ctrlKey:true,clientX:120,clientY:120}));
    window.dispatchEvent(new MouseEvent("mouseup",{clientX:120,clientY:120}));
  });
  const latest = cards.map(c => ({...c,selected_output:{generation_id:c.genId,file_path:`/media/latest-${c.genId}.png`}}));
  if (!retry) await show(latest);
  await grab(); await move(140);
  if (retry) {
    expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
    await show(latest);
  }
  await move(901,false);
  expect(executions()).toHaveLength(1);
  expect(executions()[0][4]?.generationAssets).toEqual(["old","g","h"].map(id => ({generation_id:id,file_path:`/media/latest-${id}.png`})));
});

const variants = [false,true].flatMap(unified => [1,100].map(count => ({ unified, count })));
async function showMoveBoard(unified: boolean, count: number, groups: object[] = [], generationIds?: string[]) {
  localStorage.setItem("mvhub.canvas.unifiedBoard", unified ? "1" : "0");
  const cards = Array.from({ length:count }, (_,index) => count > 1 && !index && !generationIds
    ? { id:"c", kind:"text", text:"T", x:110, y:110, w:180, h:140 }
    : { ...gen(index ? `c${index}` : "c", generationIds?.[index] ?? "g"), x:110 + index*220 });
  await show(cards, groups, { z:1, x:0, y:0 });
  if (count > 1) await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"a", code:"KeyA", ctrlKey:true, bubbles:true })));
  if (unified) {
    await act(async () => saveGpuBoard(true));
    for (let i=0;i<8;i++) await act(async () => frames.splice(0).forEach(callback => callback()));
    await act(async () => { const p = fixture.props!; p.onAtlasFrame?.(p.sceneId,p.model,() => true); });
    if (count === 1 || generationIds) {
      await act(async () => fixture.props!.onHover("c"));
      for (let i=0;i<8;i++) await act(async () => frames.splice(0).forEach(callback => callback()));
    }
  }
  const target = unified && count > 1 && !generationIds ? host.querySelector(".scene-board")! : card();
  await act(async () => {
    const down = new MouseEvent("pointerdown", { bubbles:true, button:0, clientX:120, clientY:120 });
    Object.defineProperty(down,"pointerId",{ value:17 }); target.dispatchEvent(down);
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles:true, button:0, clientX:120, clientY:120 }));
  });
  return cards;
}

it.each([false, true])("화면 밖 선택 카드가 섞인 내부 이동은 좌표·그룹·Undo를 보존한다 (unified=%s)", async unified => {
  const ids = Array.from({ length:100 }, (_, i) => i ? `c${i}` : "c");
  const groups = [{ id:"group", name:"G", cardIds:ids, rect:{x:66,y:44,w:330,h:330} }];
  const original = await showMoveBoard(unified, 100, groups);
  for (let i=0;i<4;i++) await act(async () => { frames.splice(0).forEach(callback => callback()); });
  if (!unified) expect(card("c99")).toBeNull();
  await move(340); await up(340);
  const committed = patches.at(-1)!;
  expect(committed.cards.map((item: {id:string;x:number;y:number}) => [item.id,item.x,item.y]))
    .toEqual(original.map(item => [item.id,item.x+220,item.y]));
  expect(committed.groups.map((group: {id:string;cardIds:string[];rect:{x:number}}) => [group.id,group.cardIds,group.rect.x]))
    .toEqual([["group",ids,286]]);
  expect(executions()).toHaveLength(0);
  if (!unified) expect(card("c99")).toBeNull();
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"z",code:"KeyZ",ctrlKey:true,bubbles:true })); });
  expect(patches.at(-1).cards.map((item: {id:string;x:number;y:number}) => [item.id,item.x,item.y]))
    .toEqual(original.map(item => [item.id,item.x,item.y]));
  expect(patches.at(-1).groups[0]).toMatchObject({cardIds:ids,rect:{x:66,y:44}});
});

it("기록 꺼짐은 경계에 계측 객체·시각·추가 레이아웃 읽기를 만들지 않는다", async () => {
  await showMoveBoard(false, 1);
  await move(140);
  const scope = vi.spyOn(dragTrace, "traceNativeDragEdge");
  const segment = vi.spyOn(dragTrace, "traceNativeDragSegment");
  const now = vi.spyOn(performance, "now");
  const output = vi.spyOn(console, "info").mockImplementation(() => {});
  const bounds = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  bounds.mockClear();
  const implementation = vi.mocked(api.nativeGenerationDrag).getMockImplementation()!;
  vi.mocked(api.nativeGenerationDrag).mockImplementation((...args) => {
    if (!args[1] && !args[4]?.cacheOnly) {
      expect(now).not.toHaveBeenCalled();
      expect(bounds).toHaveBeenCalledTimes(1); // Existing boundary read only, before cleanup.
    }
    return implementation(...args);
  });
  await act(async () => {
    const event = new MouseEvent("mousemove", {clientX:901,clientY:130,buttons:1});
    Object.defineProperty(event, "timeStamp", { get: () => { throw new Error("trace-only property read"); } });
    window.dispatchEvent(event);
  });
  expect(executions()).toHaveLength(1);
  expect(scope).not.toHaveBeenCalled();
  expect(segment).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
});

it.each([1,100])("기록 켬은 포인터부터 실제 fetch까지 순서대로 같은 요청에 잇는다 (%s장)", async count => {
  const sent: RequestInit[] = [];
  vi.mocked(api.nativeGenerationDrag).mockImplementation(dragTrace.assetsApi.nativeGenerationDrag);
  vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => {
    if(typeof init?.body !== "string") return new Response("{}",{status:200});
    const body = JSON.parse(init!.body as string);
    if(!("started_at_ms" in body)) return new Response("{}",{status:200});
    sent.push(init!);
    return new Response(JSON.stringify(body.prepare || body.cache_only ? { ready:true, files:count } : { dropped:false }), {status:200});
  }));
  await showMoveBoard(false, count);
  await move(140);
  vi.stubGlobal("__MVHUB_DRAG_TRACE__", true);
  const output = vi.spyOn(console, "info").mockImplementation(() => {});
  await act(async () => {
    const event = new MouseEvent("mousemove", {clientX:901,clientY:130,buttons:1});
    Object.defineProperty(event, "timeStamp", { value:1 });
    window.dispatchEvent(event);
  });
  expect(executions()).toHaveLength(1);
  const rows = output.mock.calls.filter(([label, entry]) => label === "native_drag" && entry.stage === "frontend_edge_to_fetch");
  expect(rows).toHaveLength(1);
  const trace = rows[0][1];
  expect(trace.cards).toBe(count);
  expect(trace.segments.map((entry: {stage: string}) => entry.stage)).toEqual([
    "pointer_event", "callback_enter", "boundary_begin", "boundary_end", "reprepare_begin", "reprepare_end",
    "discard_begin", "discard_end", "json_begin", "json_end", "fetch",
  ]);
  expect(trace.segments[0].at_ms).toBe(1);
  const startRequest=sent.find(init=>{
    const body=JSON.parse(init.body as string); return !body.prepare && !body.cache_only;
  });
  expect(startRequest?.headers).toHaveProperty("X-MVHub-Drag-Trace-Request", trace.request_id);
  for(const init of sent.filter(init=>JSON.parse(init.body as string).cache_only)) {
    expect(init.headers).not.toHaveProperty("X-MVHub-Drag-Trace-Request");
  }
  expect(JSON.stringify(trace)).not.toContain("/media/");
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
});

it.each(variants)("경계 첫 1px에서 프레임 없이 요청 한 번 (unified=$unified, 선택=$count)", async ({unified,count}) => {
  await showMoveBoard(unified,count);
  await move(140); await move(900,false);
  expect(executions()).toHaveLength(0);
  await move(901,false);
  expect(executions()).toHaveLength(1);
  await move(940,false); await up();
  expect(executions()).toHaveLength(1);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
});

it.each(variants)("입력 소유권 해제 뒤 시각 정리 전에 시작 요청을 보낸다 (unified=$unified, 선택=$count)", async ({unified,count}) => {
  await showMoveBoard(unified,count);
  const board = host.querySelector<HTMLElement>(".scene-board")!;
  const release = vi.fn(); board.releasePointerCapture = release;
  await move(140);
  expect(board.classList.contains("dragging")).toBe(true);
  const implementation = vi.mocked(api.nativeGenerationDrag).getMockImplementation()!;
  let sent = 0;
  vi.mocked(api.nativeGenerationDrag).mockImplementation((...args) => {
    if (!args[1] && !args[4]?.cacheOnly) {
      sent++;
      // Listener teardown and pointer release already happened. Repaint/rollback has not.
      expect(release).toHaveBeenCalledTimes(1);
      expect(board.classList.contains("dragging")).toBe(true);
      expect(isResultNativeDragActive()).toBe(true);
    }
    return implementation(...args);
  });
  await move(901,false);
  expect(sent).toBe(1);
  expect(board.classList.contains("dragging")).toBe(false);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  await move(940,false); await up();
  expect(sent).toBe(1);
});

it.each(variants.flatMap(variant => ["mouseup","blur","lost","lost-first-outside"].map(ending => ({ ...variant, ending }))))(
  "내보낼 자료 없는 몸통의 밖 종료는 좌표·그룹·기록 복구 ($unified/$count/$ending)", async ({unified,count,ending}) => {
  fixture.data.genDataRef.current = fixture.data.genData = {};
  const ids = Array.from({ length:count }, (_,i) => i ? `c${i}` : "c");
  const groups = [{ id:"group", name:"G", cardIds:ids, rect:{x:66,y:44,w:330,h:330} }];
  const original = await showMoveBoard(unified,count,groups);
  await move(160);
  // 끝나기 전의 내부 이동이 저장·되돌리기 단계가 되지 않도록 한다.
  if (ending !== "lost-first-outside") { await move(901,false); await move(950,false); }
  expect(fixture.flash).toHaveBeenCalledTimes(ending === "lost-first-outside" ? 0 : 1);
  if (ending === "mouseup") await up();
  else await act(async () => window.dispatchEvent(ending === "blur" ? new Event("blur")
    : new MouseEvent("mousemove",{ clientX:960,clientY:130,buttons:0 })));
  expect(api.nativeGenerationDrag).not.toHaveBeenCalled();
  expect(patches).toHaveLength(0);
  expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  const positions = fixture.props?.positions;
  if (unified) for (const item of original) expect(positions?.get(item.id)).toEqual({ x:item.x,y:item.y });
  else {
    // Selection no longer mounts offscreen fixed-size generation cards. A new
    // internal move pins every target again, letting the DOM check all restored
    // coordinates without writing a document or adding an undo step.
    if (original.some(item => !card(item.id))) { await grab(); await move(160); }
    for (const item of original) expect([parseFloat(card(item.id).style.left),parseFloat(card(item.id).style.top)]).toEqual([item.x,item.y]);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape",code:"Escape",bubbles:true })));
    expect(patches).toHaveLength(0);
    expect(loadSceneHistory(sceneId)?.undo ?? []).toHaveLength(0);
  }
  expect(host.querySelector<HTMLElement>(".scene-group")?.style.left).toBe("66px");
});
