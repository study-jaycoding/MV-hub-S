// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThumbnailGrid } from "../src/components/ThumbnailGrid";
import { FolderTreeView } from "../src/components/common/FolderTreeView";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { onPeekGenerationDragEnd } from "../src/lib/peekDragOut";
import { isResultNativeDragActive } from "../src/lib/useSceneCardMove";
import { HttpError, setApiPause } from "../src/lib/http";
import type { Generation } from "../src/types";
import { prepareNativeGenerationDrag } from "../src/components/assets/exportDrag";
import { readHubDrop } from "../src/lib/mvhubDrop";

const mocks = vi.hoisted(() => ({ native: vi.fn(), capabilities: vi.fn(), flash: vi.fn(), dropped: vi.fn() }));
vi.mock("../src/api", () => ({ api: { nativeGenerationDrag: mocks.native, nativeAssetDragCapabilities: mocks.capabilities, thumbOrRaw: (path: string) => path } }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flash }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (value: string) => value }));
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex() {} })); return <>{props.data.map(props.children)}</>;
  }) };
});
let host: HTMLDivElement, root: Root;
const noop = () => {};
const gens = (ids: string[]) => ids.map(id => ({ id, prompt: id, status: "done", model: "test", created_at: "2026-12-04",
  assets: [{ id: "a"+id, type: "image", file_path: "/media/"+id+".png" }], tags: [], auto_tags: [], references: [], params: {}, is_mine: true } as unknown as Generation));
const ready = { ready: true, files: 2, items: [{ generation_id: "g1", files: 1 }, { generation_id: "g2", files: 1 }] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("location", { hostname: "127.0.0.1" }); vi.spyOn(navigator,"userAgent","get").mockReturnValue("Windows Chrome/135");
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype,"clientWidth","get").mockReturnValue(1200);
  mocks.native.mockReset().mockImplementation(async (_ids, prepare, _time, _signal, options) => options?.cacheOnly || prepare ? ready : { dropped: true });
  mocks.capabilities.mockReset().mockResolvedValue({ supported: true }); mocks.flash.mockReset(); mocks.dropped.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setApiPause(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function show(ids = ["g2","g1"], allow = true, all = ["g1","g2"]) {
  const props: ComponentProps<typeof ThumbnailGrid> = { generations: gens(all), selectedIds: new Set(ids), tab: "my", scale: 1, fill: true,
    layout: "grid", groupByDate: false, dimDeleted: false, allowNativeDrag: allow, onSelectedChange: noop, onToggleSelect: noop, onSetSource: noop, onSetTags: noop,
    onOpenComments: noop, onRegenerate: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop,
    onImport: noop, onRestore: noop, onInfo: noop, onPreview: noop };
  await act(async () => { root.render(<><ThumbnailGrid {...props} /><FolderTreeView nodes={[{ name:"Folder",path:"folder" }]} onSelect={noop} onDropFolder={mocks.dropped} /></>); });
}
async function pointer(id = "g2", grip = false, button = 0) {
  await act(async () => { host.querySelector(`[data-id="${id}"] ${grip ? ".card-drag-grip" : ".card"}`)!
    .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button })); });
}
async function drag(id = "g2", grip = false) {
  const data: Record<string,string> = {};
  const transfer = { setData: (key: string, value: string) => { data[key] = value; }, getData: (key: string) => data[key] ?? "", effectAllowed: "copy", dropEffect: "none" };
  const event = new Event("dragstart", { bubbles: true, cancelable: true }); Object.defineProperty(event,"dataTransfer",{ value:transfer });
  await act(async () => { host.querySelector(`[data-id="${id}"] ${grip ? ".card-drag-grip" : ".card"}`)!.dispatchEvent(event); });
  return { event, transfer, data };
}
async function end(effect = "none") {
  const event = new Event("dragend",{ bubbles:true }); Object.defineProperty(event,"dataTransfer",{ value:{ dropEffect:effect } });
  await act(async () => { host.querySelector(".gen-grid")!.dispatchEvent(event); });
}
const downloads = () => mocks.native.mock.calls.filter(call => call[1] === true);
const executions = () => mocks.native.mock.calls.filter(call => call[1] === false && !call[4]?.cacheOnly);
const localDrop = () => readHubDrop({ types:[DRAG_TYPES.hubItems, DRAG_TYPES.hubOrigin, DRAG_TYPES.generation], files:[], items:[],
  getData:(type:string) => type === DRAG_TYPES.hubItems ? JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", board_local:0,
    items:[{ kind:"generation", generation_id:"g1", file_path:"/media/g1.png", name:"picked", type:"image" }] })
    : type === DRAG_TYPES.hubOrigin ? "fixturehub" : "g1",
} as unknown as DataTransfer, null, [DRAG_TYPES.generation]);

it.each(["result", "error", "cancel"])("only the executing generation request owns the local identity exception until %s", async ending => {
  let finish!: (value: { dropped:boolean }) => void, fail!: (error: Error) => void;
  mocks.native.mockImplementation((_ids, prepare, _time, _signal, options) => prepare || options?.cacheOnly
    ? new Promise(() => {}) : new Promise((resolve,reject) => { finish=resolve; fail=reject; }));
  const handle = prepareNativeGenerationDrag(["g1"], undefined, { cacheOnly:true });
  expect(localDrop).toThrow("아직 확인");
  const pending = handle.start();
  expect(localDrop().fromHub).toBe(true);
  if (ending === "cancel") { handle.cancel(); expect(localDrop).toThrow("아직 확인"); }
  if (ending === "error") fail(new Error("offline"));
  else finish({ dropped:ending === "result" });
  await pending; handle.cancel();
  expect(localDrop).toThrow("아직 확인");
});

it("클릭만으로 받지 않고 같은 묶음의 끝난 캐시 확인을 재사용한다", async () => {
  await show(); await pointer(); window.dispatchEvent(new Event("pointerup")); await pointer();
  expect(mocks.native).toHaveBeenCalledTimes(1); expect(downloads()).toHaveLength(0);
  expect(mocks.native.mock.calls[0][4]).toEqual({ cacheOnly:true, grabbedId:"g2" });
});
it("클릭으로 끝난 미완료 확인과 다른 카드의 확인은 취소한다", async () => {
  mocks.native.mockReturnValue(new Promise(() => {})); await show(); await pointer();
  const first = mocks.native.mock.calls[0][3] as AbortSignal; window.dispatchEvent(new Event("pointerup")); expect(first.aborted).toBe(true);
  await pointer(); const second = mocks.native.mock.lastCall![3] as AbortSignal; await pointer("g1"); expect(second.aborted).toBe(true);
  expect(downloads()).toHaveLength(0);
});
it("준비된 선택 순서와 집은 id로 Windows 끌기 한 번, finally 끝 알림, 캔버스 C 표시는 꺼져 있다", async () => {
  const ended = vi.fn(), off = onPeekGenerationDragEnd(ended);
  try {
    await show(); await pointer(); const { event } = await drag(); expect(event.defaultPrevented).toBe(true);
    expect(executions()).toHaveLength(1); expect(executions()[0][0]).toEqual(["g1","g2"]);
    expect(executions()[0][4]).toEqual({ grabbedId:"g2", cacheOnly:false });
    expect(ended).toHaveBeenCalledTimes(1); expect(isResultNativeDragActive()).toBe(false);
    const data: Record<string,string> = { [DRAG_TYPES.generationList]:"g1,g2",[DRAG_TYPES.generation]:"g2" };
    const drop = new Event("drop",{ bubbles:true,cancelable:true }); Object.defineProperty(drop,"dataTransfer",{ value:{ types:[...Object.keys(data),"Files"], getData:(key:string)=>data[key] ?? "", dropEffect:"none" } });
    await act(async () => { host.querySelector(".folder-tree-row")!.dispatchEvent(drop); });
    expect(mocks.dropped.mock.calls[0][0]).toBe("folder");
    expect(mocks.dropped.mock.calls[0][1].dataTransfer.getData(DRAG_TYPES.generationList)).toBe("g1,g2");
  } finally { off(); }
});
it("캐시 원본이 없어도 기다림 없이 Windows 표시 끌기를 요청한다", async () => {
  mocks.native.mockImplementation(async (_ids, prepare, _time, _signal, options) => options?.cacheOnly || prepare
    ? { ready:false,files:0 } : { dropped:true,missing:2 });
  await show(); await pointer(); const first = await drag();
  expect(first.event.defaultPrevented).toBe(true); expect(downloads()).toHaveLength(1); expect(executions()).toHaveLength(1);
  expect(mocks.flash).toHaveBeenCalledWith(expect.stringContaining("2개는 아직 이 PC"));
});
it("준비 조회가 끝나지 않아도 실제 끌기는 즉시 요청한다", async () => {
  mocks.native.mockImplementation((_ids, prepare, _time, _signal, options) => options?.cacheOnly || prepare
    ? new Promise(() => {}) : Promise.resolve({ dropped:false,reason:"not_ready" }));
  await show(); await pointer(); expect((await drag()).event.defaultPrevented).toBe(true);
  expect(executions()).toHaveLength(1); expect(downloads()).toHaveLength(1);
  expect(mocks.flash).toHaveBeenCalledWith(expect.stringContaining("도우미가 준비 중"));
});
it("첫 표시 끌기가 끝나도 사전 받기는 남고, 완료 뒤 두 번째 끌기는 파일을 쓴다", async () => {
  let prepared!: (value: typeof ready) => void;
  let cached = false;
  mocks.native.mockImplementation((_ids, prepare, _time, _signal, options) => options?.cacheOnly
    ? Promise.resolve({ ready:cached, files:cached ? 2 : 0 })
    : prepare ? new Promise(resolve => { prepared = value => { cached = true; resolve(value); }; })
    : Promise.resolve({ dropped:true, files:cached ? 2 : 0, missing:cached ? 0 : 2 }));
  await show(); await pointer(); await drag();
  const prepSignal = downloads()[0][3] as AbortSignal;
  expect(prepSignal.aborted).toBe(false); expect(executions()).toHaveLength(1);
  await act(async () => { prepared(ready); });
  await pointer(); await drag();
  expect(downloads()).toHaveLength(1); expect(executions()).toHaveLength(2);
  expect(mocks.flash).toHaveBeenCalledTimes(1);
  expect(prepSignal.aborted).toBe(false);
});
it("실제 끌기의 선택은 누른 뒤 바뀐 현재 묶음이다", async () => {
  await show(); await pointer(); await show(["g2"]); const result = await drag();
  expect(result.event.defaultPrevented).toBe(true); expect(executions()[0][0]).toEqual(["g2"]);
});
it.each(["failed", "overLimit"])("캐시 확인 %s는 기다림 없이 현재 계약으로 처리한다", async state => {
  mocks.native.mockImplementation(async (_ids, prepare, _time, _signal, options) => {
    if (options?.cacheOnly || prepare) throw state === "overLimit" ? new HttpError(422,"limit") : new Error("offline");
    return {dropped:true};
  });
  await show(); await pointer(); expect((await drag()).event.defaultPrevented).toBe(true);
  expect(executions()).toHaveLength(1);
});
it.each(["409","expired","error"])("Windows 요청의 %s에도 끝 알림과 안내를 보낸다", async reason => {
  mocks.native.mockImplementation(async (_ids, _prepare, _time, _signal, options) => {
    if (options?.cacheOnly) return ready;
    if (reason === "expired") return { dropped:false,reason:"expired" };
    throw new Error(reason === "409" ? "이미 파일을 끌고 있습니다" : "offline");
  });
  const ended=vi.fn(), off=onPeekGenerationDragEnd(ended);
  try { await show(); await pointer(); expect((await drag()).event.defaultPrevented).toBe(true); expect(ended).toHaveBeenCalledOnce(); expect(mocks.flash).toHaveBeenCalled(); }
  finally { off(); }
});
it("Windows 요청이 시작된 뒤 손을 떼도 취소하지 않는다", async () => {
  let finish!: (value: {dropped:boolean}) => void;
  mocks.native.mockImplementation((_ids,prepare,_time,_signal,options) => options?.cacheOnly || prepare ? Promise.resolve(ready) : new Promise(resolve => { finish=resolve; }));
  await show(); await pointer(); await drag(); const signal=executions()[0][3] as AbortSignal;
  window.dispatchEvent(new MouseEvent("mouseup")); window.dispatchEvent(new Event("pointerup")); expect(signal.aborted).toBe(false);
  await act(async () => { finish({dropped:true}); });
});
it.each(["결과 창", "손잡이", "다른 브라우저", "capabilities false"])("%s에서는 기존 끌기를 유지한다", async mode => {
  if (mode === "다른 브라우저") vi.spyOn(navigator,"userAgent","get").mockReturnValue("Windows Firefox/135");
  if (mode === "capabilities false") mocks.capabilities.mockResolvedValue({ supported:false });
  await show(undefined,mode !== "결과 창"); await pointer("g2",mode === "손잡이");
  expect((await drag("g2",mode === "손잡이")).event.defaultPrevented).toBe(false); expect(mocks.native).not.toHaveBeenCalled();
});
it.each([false,true])("dataTransfer 없는 dragend는 Windows 끌기가 꺼져 있거나 대체 끌기 중이어도 안전하다 (enabled=%s)", async enabled => {
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
  window.addEventListener("error",onError);
  try {
    await show(undefined,enabled); await drag();
    await act(async () => { host.querySelector(".gen-grid")!.dispatchEvent(new Event("dragend",{bubbles:true})); });
    expect(errors).toEqual([]); expect(mocks.flash).not.toHaveBeenCalled(); expect(executions()).toHaveLength(enabled ? 1 : 0);
  } finally { window.removeEventListener("error",onError); }
});
it.each([100,101])("선택 %s개는 100개까지만 확인과 Windows 끌기를 허용한다", async count => {
  const ids=Array.from({length:count},(_,index)=>"g"+index); await show(ids,true,ids); await pointer("g2"); const result=await drag();
  expect(result.event.defaultPrevented).toBe(true);
  if (count===101) { expect(mocks.native).not.toHaveBeenCalled(); await end(); expect(mocks.flash).toHaveBeenCalledWith("한 번에 100개까지 끌어낼 수 있습니다"); }
});
