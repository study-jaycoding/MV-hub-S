// @vitest-environment jsdom
import { act, useRef } from "react";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSceneClipboardDrop } from "../src/lib/useSceneClipboardDrop";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { api } from "../src/api";
import { flashMsg } from "../src/lib/flash";
import { runLocalNativeDrag } from "../src/lib/mvhubDrop";
import * as dragTrace from "../src/lib/assetsApi";

const fixture = vi.hoisted(() => ({ identity: { hub_id: "fixturehub", account_id: "" } as { hub_id: string; account_id: string } | null }));
vi.mock("../src/lib/mvboard", () => ({ useMvboardDropIdentity: () => () => fixture.identity }));
vi.mock("../src/lib/flash", () => ({ flashMsg: vi.fn() }));
vi.mock("../src/api", () => ({ api: { uploadReferenceFiles: vi.fn(), assetThumbUrl: () => "thumb", assetFileUrl: () => "file" } }));

const asset = { kind: "asset", project: "P", path: "hub.png", name: "Hub", type: "image" };
const generation = { kind: "generation", generation_id: "g", file_path: "/media/picked.png", name: "picked", type: "image" };
const url = { kind: "url", url: "https://fixture.invalid/sound.wav", name: "sound", type: "audio" };
let root: Root, host: HTMLDivElement, handlers: ReturnType<typeof useSceneClipboardDrop>;
const additions = vi.fn(() => ({ createdCardIds: ["new"], connectedTargetIds: [] }));
const generations = vi.fn();
const mixedDrops = vi.fn();
const selected = vi.fn();
const localRefs = vi.fn();
function Host({ sceneId = "s", grouped = false }: { sceneId?: string; grouped?: boolean }) {
  const target = useRef({}).current;
  const sceneIdRef = useRef(sceneId); sceneIdRef.current = sceneId;
  handlers = useSceneClipboardDrop({ document: { target, addReferences: additions, pasteNodes: vi.fn() } as never,
    frozenRef: useRef(false), sceneIdRef, cardsRef: useRef([]), edgesRef: useRef([]), selectedRef: useRef(new Set<string>()),
    lastMouseRef: useRef({ x: 0, y: 0, over: true }), scrollRef: useRef(null), setSelected: selected,
    toCanvas: (x, y) => ({ x, y }), cardWidth: 100, cardHeight: 100, onDropGenerations: generations,
    onDropHubItems: grouped ? mixedDrops : undefined, onLocalRefsAdded: localRefs });
  return null;
}
function event(raw: string, files: File[] = [], others: Record<string, string> = {}) {
  const board = document.createElement("div");
  const transfer = { types: [DRAG_TYPES.hubItems, ...Object.keys(others), ...(files.length ? ["Files"] : [])], files, items: [],
    getData: vi.fn((key: string) => key === DRAG_TYPES.hubItems ? raw : others[key] ?? ""), dropEffect: "none" };
  return { target: board, currentTarget: board, clientX: 10, clientY: 20, dataTransfer: transfer,
    preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.DragEvent;
}
const marker = (items = [asset], patch = {}) => JSON.stringify({ v: 1, hub_id: "fixturehub", account_id: "", items, board_local: 0, ...patch });
function localDrag() {
  const controller = new AbortController();
  let finish!: () => void;
  const pending = runLocalNativeDrag(controller.signal, () => new Promise<void>(resolve => { finish = resolve; }));
  return { controller, async finish() { finish(); await pending; } };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.identity = { hub_id: "fixturehub", account_id: "" };
  additions.mockClear(); generations.mockClear(); mixedDrops.mockReset(); selected.mockClear(); localRefs.mockClear(); vi.mocked(flashMsg).mockClear();
  vi.mocked(api.uploadReferenceFiles).mockReset().mockResolvedValue({ saved: [], skipped: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); act(() => root.render(<Host />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("accepts D before reading data or checking scene DOM, even before identity is ready", () => {
  fixture.identity = null;
  const over = event("invalid");
  const calls: string[] = [];
  over.preventDefault = () => { calls.push("prevent"); };
  Object.defineProperty(over.dataTransfer, "dropEffect", { set: value => calls.push(value), get: () => "copy" });
  Object.defineProperty(over, "target", { get: () => { calls.push("target"); return host; } });
  act(() => handlers.onDragOver(over));
  expect(calls.slice(0, 2)).toEqual(["prevent", "copy"]);
  expect(over.dataTransfer.getData).not.toHaveBeenCalled();
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
});

it("D takes precedence over legacy/assets/Files and imports only the original first N files", async () => {
  const local = new File(["local"], "local.png", { type: "image/png" });
  const cached = new File(["Hub"], "hub.png", { type: "image/png" });
  const drop = event(marker([asset, generation, url] as never, { board_local: 1 }), [local, cached], { [DRAG_TYPES.asset]: "invalid", [DRAG_TYPES.generation]: "wrong" });
  await act(async () => { handlers.onDrop(drop); await Promise.resolve(); });
  expect(api.uploadReferenceFiles).toHaveBeenCalledWith([local], expect.anything());
  expect(generations).toHaveBeenCalledWith(["g"], { x: 130, y: 20 }, [generation]);
  expect(additions.mock.calls.map(call => (call as unknown as [any[]])[0][0].file_path)).toEqual(["asset:P|hub.png", url.url]);
  expect(drop.dataTransfer.getData).toHaveBeenCalledTimes(1);
});

it.each(["malformed", "foreign", "account", "unready", "board_local"])("%s D is explained without file fallback", async reason => {
  if (reason === "unready") fixture.identity = null;
  const raw = reason === "malformed" ? "{" : marker([asset], reason === "foreign" ? { hub_id: "otherhub" }
    : reason === "account" ? { account_id: "other@example.test" } : reason === "board_local" ? { board_local: 2 } : {});
  const drop = event(raw, [new File(["x"], "fallback.png", { type: "image/png" })], { [DRAG_TYPES.asset]: JSON.stringify([asset]) });
  await act(async () => { handlers.onDrop(drop); });
  expect(additions).not.toHaveBeenCalled(); expect(generations).not.toHaveBeenCalled();
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled(); expect(flashMsg).toHaveBeenCalled();
});

it("unsupported media is skipped with a count", () => {
  act(() => handlers.onDrop(event(marker([{ ...asset, type: "text" }]))));
  expect(additions).not.toHaveBeenCalled(); expect(flashMsg).toHaveBeenCalledWith(expect.stringContaining("1개는 이미지"));
});
it("disabled D diagnostics do not read the event timestamp or call trace producers", () => {
  const begin = vi.spyOn(dragTrace,"beginNativeDropTrace");
  const segment = vi.spyOn(dragTrace,"traceNativeDropSegment");
  const output = vi.spyOn(console,"info").mockImplementation(() => {});
  const drop = event(marker());
  Object.defineProperty(drop,"timeStamp",{get:() => {throw new Error("trace-only timestamp read");}});
  act(() => handlers.onDrop(drop));
  expect(begin).not.toHaveBeenCalled(); expect(segment).not.toHaveBeenCalled(); expect(output).not.toHaveBeenCalled();
  expect(additions).toHaveBeenCalledTimes(1);
});
it("local import placeholders appear after the Hub-reference slots", async () => {
  let finish!: (value: { saved: []; skipped: [] }) => void;
  vi.mocked(api.uploadReferenceFiles).mockReturnValue(new Promise(resolve => { finish=resolve; }));
  const drop = event(marker([asset], { board_local:1 }), [new File(["local"], "local.png", { type:"image/png" })]);
  act(() => handlers.onDrop(drop));
  expect(handlers.pendingImports[0].x).toBe(130);
  await act(async () => { finish({ saved:[], skipped:[] }); });
});

it.each(["resolve","reject","scene"])("generation completion clears its transient placeholder (%s)", async ending => {
  let resolve!: () => void, reject!: (error: Error) => void;
  generations.mockReturnValueOnce(new Promise<void>((yes,no) => { resolve=yes; reject=no; }));
  act(() => handlers.onDrop(event(marker([generation] as never))));
  expect(handlers.pendingImports).toEqual([expect.objectContaining({ sceneId:"s",x:10,y:20,loading:true,error:null })]);
  expect(additions).not.toHaveBeenCalled();
  if (ending === "scene") {
    act(() => root.render(<Host sceneId="other" />));
    expect(handlers.pendingImports).toHaveLength(0);
  }
  await act(async () => ending === "reject" ? reject(new Error("fixture failure")) : resolve());
  expect(handlers.pendingImports).toHaveLength(0);
  expect(additions).not.toHaveBeenCalled();
});

it("validated same-Hub native generations use one legacy genlist callback despite multi-output D", () => {
  const items = [generation, { ...generation, file_path:"/media/second.png" }, { ...generation, generation_id:"g2" }];
  const files = items.map((item,index) => new File([item.file_path], `original-${index}.png`, { type:"image/png" }));
  const drop = event(marker(items as never), files, { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.generationList]:"g,g2", [DRAG_TYPES.generation]:"g2" });
  act(() => handlers.onDrop(drop));
  expect(generations).toHaveBeenCalledExactlyOnceWith(["g","g2"], { x:10, y:20 });
  expect(additions).not.toHaveBeenCalled(); expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
  expect(vi.mocked(drop.dataTransfer.getData).mock.calls[0]).toEqual([DRAG_TYPES.hubItems]);
});

it.each([1, 4])("server canvas marker leaves the Hub canvas's legacy grabbed-first unique-generation route unchanged (%s cards)", count => {
  const source = readFileSync(new NodeURL("./mvhubPromptDrop.test.tsx", import.meta.url), "utf8");
  const types = JSON.parse(source.match(/const CANVAS_NATIVE_FORMAT_TYPES = (\[.*?\]) as const;/s)![1]) as string[];
  const items = count === 1 ? [generation] : [generation, { ...generation, file_path:"/media/second.png" },
    { ...generation, generation_id:"g2" }, { ...generation, generation_id:"g3" }];
  const ids = count === 1 ? ["g"] : ["g2", "g", "g3"];
  const payload: Record<string, string> = {
    [DRAG_TYPES.generationList]:ids.join(","), [DRAG_TYPES.generation]:ids[0], [DRAG_TYPES.canvasDrag]:"1",
    [DRAG_TYPES.hubItems]:JSON.stringify({ v:1, hub_id:"fixturehub", account_id:"", items }), [DRAG_TYPES.hubOrigin]:"fixturehub",
  };
  const drop = event(payload[DRAG_TYPES.hubItems], [new File(["original"], "hub.png", {type:"image/png"})], payload);
  Object.assign(drop.dataTransfer, {types:[...types,"Files"]});
  act(() => root.render(<Host grouped />));
  act(() => handlers.onDrop(drop));
  expect(generations).toHaveBeenCalledExactlyOnceWith(ids, {x:10,y:20});
  expect(mixedDrops).not.toHaveBeenCalled(); expect(additions).not.toHaveBeenCalled();
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
});

it("validated same-Hub assets keep one batch, selection update and reference registration", () => {
  const items = [asset, { ...asset, path:"second.png", name:"second" }];
  const files = items.map(item => new File([item.path], item.path, { type:"image/png" }));
  act(() => handlers.onDrop(event(marker(items), files, { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.asset]:JSON.stringify(items) })));
  expect(additions).toHaveBeenCalledTimes(1);
  expect((additions.mock.calls[0] as unknown as [any[]])[0].map(ref => ref.file_path)).toEqual(["asset:P|hub.png","asset:P|second.png"]);
  expect(selected).toHaveBeenCalledTimes(1); expect(localRefs).toHaveBeenCalledTimes(1);
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each(["malformed", "foreign", "account"])("a Hub origin cannot bypass %s D validation", reason => {
  const raw = reason === "malformed" ? "{" : marker([asset], reason === "foreign" ? { hub_id:"otherhub" } : { account_id:"other@example.test" });
  act(() => handlers.onDrop(event(raw, [new File(["x"], "hub.png", { type:"image/png" })],
    { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.asset]:JSON.stringify([asset]), [DRAG_TYPES.generation]:"g2" })));
  expect(additions).not.toHaveBeenCalled(); expect(generations).not.toHaveBeenCalled(); expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
  expect(flashMsg).toHaveBeenCalled();
});

it.each(["no-origin", "wrong-origin", "no-legacy"])("%s retains D item semantics", mode => {
  const items = [generation, { ...generation, file_path:"/media/second.png" }];
  const others = mode === "no-legacy" ? { [DRAG_TYPES.hubOrigin]:"fixturehub" }
    : { ...(mode === "wrong-origin" ? { [DRAG_TYPES.hubOrigin]:"otherhub" } : {}), [DRAG_TYPES.generation]:"g2" };
  act(() => handlers.onDrop(event(marker(items as never), [], others)));
  expect(generations).toHaveBeenCalledExactlyOnceWith(["g","g"], { x:10, y:20 }, items,
    [{ x:10, y:20 }, { x:130, y:20 }]);
});

it("100 generation D items keep their original centers and enter the document callback once", () => {
  const items = Array.from({ length:100 }, (_, index) => ({ ...generation, generation_id:`g${index}` }));
  act(() => handlers.onDrop(event(marker(items as never))));
  expect(generations).toHaveBeenCalledExactlyOnceWith(items.map(item => item.generation_id), { x:10, y:20 }, items,
    items.map((_, index) => ({ x:10 + index*120, y:20 })));
  expect(additions).not.toHaveBeenCalled(); expect(api.uploadReferenceFiles).not.toHaveBeenCalled();
});

it("a grouped receiver receives mixed D entries once after validation without legacy document calls", () => {
  act(() => root.render(<Host grouped />));
  act(() => handlers.onDrop(event(marker([generation,asset,url] as never))));
  expect(mixedDrops).toHaveBeenCalledTimes(1);
  const [items, point, positions] = mixedDrops.mock.calls[0];
  expect(items).toEqual([generation,
    {kind:"reference",ref:expect.objectContaining({file_path:"asset:P|hub.png",origin:"asset",type:"image"})},
    {kind:"reference",ref:expect.objectContaining({file_path:url.url,origin:"asset",type:"audio"})},
  ]);
  expect(point).toEqual({x:10,y:20}); expect(positions).toEqual([10,130,250].map(x => ({x,y:20})));
  expect(generations).not.toHaveBeenCalled(); expect(additions).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled(); expect(localRefs).not.toHaveBeenCalled();
});

it("a grouped mixed drop tracks one transient placeholder until the whole operation completes", async () => {
  let finish!: () => void;
  mixedDrops.mockReturnValue(new Promise<void>(resolve => { finish=resolve; }));
  act(() => root.render(<Host grouped />));
  act(() => handlers.onDrop(event(marker([asset,generation,url] as never))));
  expect(handlers.pendingImports).toEqual([expect.objectContaining({sceneId:"s",x:10,y:20,count:3,loading:true})]);
  expect(additions).not.toHaveBeenCalled(); expect(generations).not.toHaveBeenCalled();
  await act(async () => finish()); expect(handlers.pendingImports).toHaveLength(0);
});

it.each(["malformed","foreign","account"])("grouped receiver cannot bypass %s D validation", reason => {
  act(() => root.render(<Host grouped />));
  const raw = reason === "malformed" ? "{" : marker([generation,asset] as never,
    reason === "foreign" ? {hub_id:"otherhub"} : {account_id:"other@fixture.invalid"});
  act(() => handlers.onDrop(event(raw)));
  expect(mixedDrops).not.toHaveBeenCalled(); expect(generations).not.toHaveBeenCalled(); expect(additions).not.toHaveBeenCalled();
  expect(flashMsg).toHaveBeenCalled();
});
it("origin without D leaves the existing generation gesture unchanged", () => {
  const drop = event("", [], { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.generation]:"g2" });
  Object.assign(drop.dataTransfer, { types:drop.dataTransfer.types.filter(type => type !== DRAG_TYPES.hubItems) });
  act(() => handlers.onDrop(drop));
  expect(generations).toHaveBeenCalledExactlyOnceWith(["g2"], { x:10, y:20 });
});

it.each(["generation","asset"])("uncached identity permits this window's pending Hub %s legacy gesture with Files", async kind => {
  fixture.identity = null;
  const active = localDrag();
  const item = kind === "generation" ? generation : asset;
  const legacy = kind === "generation" ? { [DRAG_TYPES.generation]:"g2", [DRAG_TYPES.generationList]:"g,g2" }
    : { [DRAG_TYPES.asset]:JSON.stringify([asset]) };
  act(() => handlers.onDrop(event(marker([item] as never), [new File(["original"], "hub.png", { type:"image/png" })],
    { [DRAG_TYPES.hubOrigin]:"fixturehub", ...legacy })));
  if (kind === "generation") expect(generations).toHaveBeenCalledExactlyOnceWith(["g","g2"], { x:10, y:20 });
  else expect(additions).toHaveBeenCalledTimes(1);
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled(); expect(flashMsg).not.toHaveBeenCalled();
  await active.finish();
});

it.each(["board","wrong-origin","no-legacy","malformed"])("uncached identity refuses %s D even during this window's drag", async mode => {
  fixture.identity = null;
  const active = localDrag();
  const others = { ...(mode === "board" ? {} : { [DRAG_TYPES.hubOrigin]:mode === "wrong-origin" ? "otherhub" : "fixturehub" }),
    ...(mode === "no-legacy" ? {} : { [DRAG_TYPES.generation]:"g2" }) };
  act(() => handlers.onDrop(event(mode === "malformed" ? "{" : marker([generation] as never),
    [new File(["original"], "hub.png", { type:"image/png" })], others)));
  expect(generations).not.toHaveBeenCalled(); expect(additions).not.toHaveBeenCalled();
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled(); expect(flashMsg).toHaveBeenCalled();
  await active.finish();
});

it.each(["other-window","other-hub","other-account","finished","cancelled"])("uncached identity refuses %s matching markers without an active local request", async mode => {
  fixture.identity = null;
  const active = mode === "finished" || mode === "cancelled" ? localDrag() : null;
  if (mode === "finished") await active!.finish();
  if (mode === "cancelled") active!.controller.abort();
  const hub = mode === "other-hub" ? "otherhub" : "fixturehub";
  act(() => handlers.onDrop(event(marker([generation] as never, { hub_id:hub, account_id:mode === "other-account" ? "other@example.test" : "" }),
    [new File(["original"], "hub.png", { type:"image/png" })], { [DRAG_TYPES.hubOrigin]:hub, [DRAG_TYPES.generation]:"g2" })));
  expect(generations).not.toHaveBeenCalled(); expect(additions).not.toHaveBeenCalled();
  expect(api.uploadReferenceFiles).not.toHaveBeenCalled(); expect(flashMsg).toHaveBeenCalledWith(expect.stringContaining("아직 확인"));
  if (mode === "cancelled") await active!.finish();
});

it.each(["hub", "account"])("known identity rejects foreign %s even during a local request with matching markers", async scope => {
  const active = localDrag();
  const hub = scope === "hub" ? "otherhub" : "fixturehub";
  act(() => handlers.onDrop(event(marker([generation] as never, { hub_id:hub, account_id:scope === "account" ? "other@example.test" : "" }), [],
    { [DRAG_TYPES.hubOrigin]:hub, [DRAG_TYPES.generation]:"g2" })));
  expect(generations).not.toHaveBeenCalled(); expect(flashMsg).toHaveBeenCalledWith(expect.stringContaining(scope === "hub" ? "다른 Hub" : "다른 계정"));
  await active.finish();
});

it("URL 영상 드롭은 원본을 포스터로 저장하지 않는다", async () => {
  const movie = { ...url, type: "video", url: "https://fixture.invalid/movie.mp4" };
  await act(async () => { handlers.onDrop(event(marker([movie] as never))); });
  const ref = (additions.mock.calls[0] as unknown as [any[]])[0][0];
  expect(ref.file_path).toBe(movie.url);
  expect(ref.thumb).toBeFalsy();
});
