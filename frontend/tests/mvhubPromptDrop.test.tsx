// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred, installPromptBoundaryMocks, mountPrompt, required, settle, type PromptProps } from "./seedanceRenderHarness";
import { DRAG_TYPES } from "../src/lib/dragTypes";

let boundary: ReturnType<typeof installPromptBoundaryMocks>;
let view: Awaited<ReturnType<typeof mountPrompt>> | undefined;
const identity = { hub_id: "fixturehub", account_id: "" };
let currentIdentity: typeof identity | null = identity;
const asset = { kind: "asset", project: "P", path: "hub.png", name: "Hub", type: "image" };
const sound = { kind: "url", url: "https://fixture.invalid/sound.wav", name: "sound", type: "audio" };
const gen = { kind: "generation", generation_id: "g", file_path: "/media/picked.mp4", name: "picked", type: "video" };
const marker = (items: unknown[], patch = {}) => JSON.stringify({ v: 1, ...identity, items, board_local: 0, ...patch });
// Fixed wire fixture shared with test_native_generation_drag.py and mvhubDropReceivers.test.tsx.
const CANVAS_NATIVE_FORMAT_TYPES = [
  "application/x-ch-genlist",
  "application/x-ch-gen",
  "application/x-mvhub-canvas-drag",
  "application/x-mvhub-items",
  "application/x-mvhub-drag-origin"
] as const;
function nativeCanvasDrop(items: object[], marked = true, envelopePatch = {}, origin = "fixturehub") {
  const rows = items as { kind: string; generation_id?: string }[];
  const ids = [...new Set(rows.flatMap(item => item.generation_id ? [item.generation_id] : []))];
  const mixed = rows.some(item => item.kind !== "generation");
  const types = CANVAS_NATIVE_FORMAT_TYPES.filter(type =>
    (marked || type !== DRAG_TYPES.canvasDrag) && (!mixed || type !== DRAG_TYPES.generationList && type !== DRAG_TYPES.generation));
  const payload: Record<string, string> = {
    [DRAG_TYPES.generationList]: ids.join(","), [DRAG_TYPES.generation]: ids[0] ?? "",
    [DRAG_TYPES.canvasDrag]: "1", [DRAG_TYPES.hubOrigin]: origin,
    [DRAG_TYPES.hubItems]: JSON.stringify({ v: 1, ...identity, items, ...envelopePatch }),
  };
  const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
    dataTransfer: { types: [...types, "Files"], files: [new File(["original"], "hub.mp4", { type: "video/mp4" })], items: [],
      getData: (type: string) => types.includes(type as typeof types[number]) ? payload[type] ?? "" : "" },
  });
  act(() => { required(view!.container, ".sl-reftray").dispatchEvent(event); });
}
function drop(raw: string | null, files: File[] = [], target = ".sl-panel", legacy?: Record<string,string>) {
  const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
    dataTransfer: { types: [...(raw === null ? [] : [DRAG_TYPES.hubItems]), ...(legacy ? Object.keys(legacy) : [DRAG_TYPES.generation, DRAG_TYPES.asset]), "Files"], files, items: [],
      getData: (key: string) => key === DRAG_TYPES.hubItems ? raw ?? "" : legacy ? legacy[key] ?? "" : key === DRAG_TYPES.generation ? "wrong" : JSON.stringify([asset]) },
  });
  act(() => { required(view!.container, target).dispatchEvent(event); });
}
const names = () => [...view!.container.querySelectorAll(".sl-reftray-item")].map(item => item.textContent);
async function localDrag() {
  const { runLocalNativeDrag } = await import("../src/lib/mvhubDrop");
  const controller = new AbortController();
  let finish!: () => void;
  const pending = runLocalNativeDrag(controller.signal, () => new Promise<void>(resolve => { finish = resolve; }));
  return { controller, async finish() { finish(); await pending; } };
}

beforeEach(() => {
  vi.resetModules(); localStorage.clear();
  currentIdentity = identity;
  boundary = installPromptBoundaryMocks();
  vi.doMock("../src/lib/mvboard", () => ({ useMvboardDropIdentity: () => () => currentIdentity }));
  Object.assign(boundary.api, {
    assetThumbUrl: () => "/thumb", assetFileUrl: () => "/file", assetTree: vi.fn().mockResolvedValue({ children: [] }),
    uploadReferenceFiles: vi.fn().mockResolvedValue({ saved: [{ project: "imports", path: "local.png", name: "local", type: "image" }], skipped: [] }),
  });
});
afterEach(() => { view?.dispose(); view = undefined; expect(boundary.fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

it("prompt/tray D wins over every legacy format; local first N imports once and cached Hub file does not", async () => {
  view = await mountPrompt({ expanded: true });
  const files = [new File(["local"], "local.png", { type: "image/png" }), new File(["Hub"], "hub.png", { type: "image/png" })];
  drop(marker([asset, sound], { board_local: 1 }), files, ".sl-reftray");
  await settle();
  expect((boundary.api as any).uploadReferenceFiles).toHaveBeenCalledWith([files[0]], expect.anything());
  expect(boundary.api.getGeneration).not.toHaveBeenCalled();
  expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(3);
});

it.each(["{", marker([asset], { hub_id: "otherhub" }), marker([asset], { board_local: null })])("invalid/foreign D never falls back to files or legacy refs", async raw => {
  view = await mountPrompt({ expanded: true });
  drop(raw, [new File(["x"], "fallback.png", { type: "image/png" })]); await settle();
  expect(names()).toEqual([]); expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled();
  expect(view.container.textContent).toMatch(/Hub|표시/);
});

it("dragenter accepts copy before any payload read", async () => {
  view = await mountPrompt();
  const dataTransfer = { types: [DRAG_TYPES.hubItems], getData: vi.fn(), dropEffect: "none" };
  const event = Object.assign(new Event("dragenter", { bubbles: true, cancelable: true }), { dataTransfer });
  act(() => { required(view!.container, ".sl-panel").dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true); expect(dataTransfer.dropEffect).toBe("copy"); expect(dataTransfer.getData).not.toHaveBeenCalled();
});

it("generation reuse uses its selected output type, then keeps mixed asset/url references", async () => {
  boundary.api.getGeneration.mockResolvedValue({ id: "g", prompt: "reused", display_prompt: null, model: "seedance_2_5", params: {}, references: [], tags: [],
    assets: [{ type: "image", file_path: "/media/first.png" }, { type: "video", file_path: gen.file_path }] });
  view = await mountPrompt({ expanded: true });
  drop(marker([asset, gen, sound])); await settle();
  expect(boundary.api.getGeneration).toHaveBeenCalledWith("g");
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe("reused");
  expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(2);
});
it("local import completion keeps both skipped-media and first-generation-only notices", async () => {
  boundary.api.getGeneration.mockResolvedValue({ id:"g", prompt:"reused", display_prompt:null, model:"seedance_2_5", params:{}, references:[], tags:[],
    assets:[{ type:"video", file_path:gen.file_path }] });
  view = await mountPrompt({ expanded:true });
  drop(marker([gen, { ...gen, generation_id:"second" }, { ...asset, type:"text" }, sound], { board_local:1 }),
    [new File(["local"], "local.png", { type:"image/png" })]);
  await settle();
  expect((boundary.api as any).uploadReferenceFiles).toHaveBeenCalledTimes(1);
  expect(boundary.api.getGeneration).toHaveBeenCalledTimes(1);
  expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(2);
  expect(view.container.textContent).toContain("1개는 이미지·영상·오디오가 아니라");
  expect(view.container.textContent).toContain("첫 생성물 한 개만");
});
it("a delayed mixed drop cannot add refs after leaving and returning to its original binding", async () => {
  const pending = deferred<any>(); boundary.api.getGeneration.mockReturnValue(pending.promise);
  const binding = (key: string) => ({ key, promptKey:null, prompt:"", refs:[], modelKey:"m",
    model:{ model:"nano_banana_flash", type:"image", params:{} } }) as NonNullable<PromptProps["trayBinding"]>;
  view = await mountPrompt({ expanded:true, trayBinding:binding("a") });
  drop(marker([gen, asset, sound])); await settle();
  await view.render({ trayBinding:binding("b") }); await view.render({ trayBinding:binding("a") });
  await act(async () => { pending.resolve({ id:"g", prompt:"old", display_prompt:null, model:"seedance_2_5", params:{}, references:[], tags:[],
    assets:[{ type:"video", file_path:gen.file_path }] }); });
  await settle();
  expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(0);
});

it("this Hub's origin without legacy formats (canvas body drag) adds every card as a reference in drop order, without reuse or copies", async () => {
  boundary.api.getGeneration.mockImplementation(async id => ({ id, prompt:`reuse-${id}`, display_prompt:null, model:"nano_banana_flash", params:{}, references:[], tags:[],
    assets:[{ type:"image", file_path:"/media/first.png" }, { type:"video", file_path:gen.file_path }] }));
  view = await mountPrompt({ expanded:true });
  const items = [{ ...gen, generation_id:"g1" }, asset, { ...gen, generation_id:"g2" }];
  drop(marker(items), [new File(["original"], "hub.mp4", { type:"video/mp4" })], ".sl-reftray", { [DRAG_TYPES.hubOrigin]:"fixturehub" }); await settle();
  expect(boundary.api.getGeneration.mock.calls.map(call => call[0])).toEqual(["g1", "g2"]);
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe("");
  const refs = names();
  expect(refs).toHaveLength(3);
  expect(refs[0]).toContain("g1"); expect(refs[1]).toContain("Hub"); expect(refs[2]).toContain("g2");
  expect(view.container.textContent).not.toContain("첫 생성물 한 개만");
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each([1, 4])("server canvas formats with legacy types add %s card references without prompt reuse or copies", async count => {
  const items = Array.from({ length: count }, (_, index) => ({ ...gen, generation_id: `g${index + 1}`, file_path: `/media/g${index + 1}.mp4` }));
  boundary.api.getGeneration.mockImplementation(async id => ({ id, prompt:`reuse-${id}`, model:"seedance_2_5", params:{}, references:[], tags:[],
    assets:[{ type:"video", file_path:`/media/${id}.mp4` }] }));
  view = await mountPrompt({ expanded:true });
  nativeCanvasDrop(items); await settle();
  expect(boundary.api.getGeneration.mock.calls.map(call => call[0])).toEqual(items.map(item => item.generation_id));
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe("");
  expect(names()).toEqual(items.map(item => expect.stringContaining(item.generation_id)));
  expect(view.container.textContent).not.toContain("첫 생성물 한 개만");
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it("server mixed canvas formats preserve generation/asset/url order without reuse", async () => {
  boundary.api.getGeneration.mockResolvedValue({ id:"g", prompt:"must not reuse", model:"seedance_2_5", params:{}, references:[], tags:[],
    assets:[{ type:"video", file_path:gen.file_path }] });
  view = await mountPrompt({ expanded:true });
  nativeCanvasDrop([gen, asset, sound, gen]); await settle();
  expect(names()).toHaveLength(4);
  expect(names()[1]).toContain("Hub"); expect(names()[2]).toContain("sound");
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe("");
  expect(view.container.textContent).not.toContain("첫 생성물 한 개만");
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each([false, true])("legacy prompt reuse remains when canvas marker is absent or origin differs (wrong origin=%s)", async wrongOrigin => {
  boundary.api.getGeneration.mockImplementation(async id => ({ id, prompt:`reuse-${id}`, model:"seedance_2_5", params:{}, references:[], tags:[],
    assets:[{ type:"video", file_path:gen.file_path }] }));
  view = await mountPrompt({ expanded:true });
  nativeCanvasDrop([{ ...gen, generation_id:"g1" }, { ...gen, generation_id:"g2" }], wrongOrigin, {}, wrongOrigin ? "otherhub" : "fixturehub");
  await settle();
  expect(boundary.api.getGeneration).toHaveBeenCalledExactlyOnceWith("g1");
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe("reuse-g1");
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each(["hub", "account"])("canvas marker cannot bypass D identity validation for foreign %s", async scope => {
  view = await mountPrompt({ expanded:true });
  nativeCanvasDrop([gen], true, scope === "hub" ? { hub_id:"otherhub" } : { account_id:"other@example.test" }); await settle();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled(); expect(names()).toEqual([]);
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it("canvas marker cannot bypass unresolved identity without an active local drag", async () => {
  currentIdentity = null;
  view = await mountPrompt({ expanded:true });
  nativeCanvasDrop([gen]); await settle();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled(); expect(names()).toEqual([]);
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("아직 확인");
});

it.each(["hub", "board", "wrong-origin", "no-D"])("%s chooses the correct prompt representative", async origin => {
  boundary.api.getGeneration.mockImplementation(async id => ({ id, prompt:`reuse-${id}`, display_prompt:null, model:"nano_banana_flash", params:{}, references:[], tags:[],
    assets:[{ type:"image", file_path:"/media/first.png" }, { type:"video", file_path:gen.file_path }] }));
  view = await mountPrompt({ expanded:true });
  const items = [{ ...gen, generation_id:"g1" }, { ...gen, generation_id:"g2" }];
  const legacy = { ...(origin === "board" ? {} : { [DRAG_TYPES.hubOrigin]:origin === "wrong-origin" ? "otherhub" : "fixturehub" }),
    [DRAG_TYPES.generation]:"g2", [DRAG_TYPES.generationList]:"g1,g2" };
  drop(origin === "no-D" ? null : marker(items), [new File(["original"], "hub.mp4", { type:"video/mp4" })], ".sl-reftray", legacy); await settle();
  const representative = origin === "hub" || origin === "no-D" ? "g2" : "g1";
  expect(boundary.api.getGeneration).toHaveBeenCalledExactlyOnceWith(representative);
  expect(required(view.container, '[contenteditable="true"]').textContent).toBe(`reuse-${representative}`);
  if (origin === "hub") expect(view.container.textContent).not.toContain("첫 생성물 한 개만");
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each(["{", marker([asset], { hub_id:"otherhub" }), marker([asset], { account_id:"other@example.test" })])("Hub origin cannot bypass malformed or foreign D", async raw => {
  view = await mountPrompt({ expanded:true });
  drop(raw, [new File(["x"], "hub.png", { type:"image/png" })], ".sl-panel",
    { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.generation]:"g2", [DRAG_TYPES.asset]:JSON.stringify([asset]) });
  await settle(); expect(boundary.api.getGeneration).not.toHaveBeenCalled();
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled(); expect(names()).toEqual([]);
});

it("same-Hub legacy asset list is appended together after D validation", async () => {
  const changed = vi.fn();
  const binding = { key:"a", promptKey:null, prompt:"", refs:[], modelKey:"m", model:{ model:"nano_banana_flash", type:"image", params:{} } } as NonNullable<PromptProps["trayBinding"]>;
  view = await mountPrompt({ expanded:true, trayBinding:binding, onTrayBindingRefsChange:changed }); changed.mockClear();
  const items = [asset, { ...asset, name:"second", path:"second.png" }];
  drop(marker(items), items.map(item => new File([item.path], item.path, { type:"image/png" })), ".sl-reftray", { [DRAG_TYPES.hubOrigin]:"fixturehub", [DRAG_TYPES.asset]:JSON.stringify(items) }); await settle();
  expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(2); expect(changed).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls[0][0].map((ref: any) => ref.file_path)).toEqual(["asset:P|hub.png","asset:P|second.png"]);
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
});

it.each(["generation","asset"])("identity not ready retains this window's pending Hub-origin %s gesture with original Files", async kind => {
  currentIdentity = null;
  boundary.api.getGeneration.mockResolvedValue({ id:"g2", prompt:"grabbed", display_prompt:null, model:"nano_banana_flash", params:{}, references:[], tags:[], assets:[{ type:"image", file_path:"/media/a.png" }] });
  view = await mountPrompt({ expanded:true });
  const active = await localDrag();
  const items = kind === "generation" ? [gen] : [asset];
  const legacy = kind === "generation" ? { [DRAG_TYPES.generation]:"g2" } : { [DRAG_TYPES.asset]:JSON.stringify([asset]) };
  drop(marker(items), [new File(["original"], "hub.png", { type:"image/png" })], ".sl-panel", { [DRAG_TYPES.hubOrigin]:"fixturehub", ...legacy });
  await settle();
  if (kind === "generation") expect(boundary.api.getGeneration).toHaveBeenCalledExactlyOnceWith("g2");
  else expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(1);
  expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled(); expect(view.container.textContent).not.toContain("아직 확인하지 못했어요");
  await active.finish();
});

it.each(["board","wrong-origin","no-legacy","malformed"])("identity not ready refuses %s D even during this window's drag", async mode => {
  currentIdentity = null; view = await mountPrompt({ expanded:true });
  const active = await localDrag();
  const legacy = { ...(mode === "board" ? {} : { [DRAG_TYPES.hubOrigin]:mode === "wrong-origin" ? "otherhub" : "fixturehub" }),
    ...(mode === "no-legacy" ? {} : { [DRAG_TYPES.generation]:"g2", [DRAG_TYPES.asset]:JSON.stringify([asset]) }) };
  drop(mode === "malformed" ? "{" : marker([gen]), [new File(["original"], "hub.png", { type:"image/png" })], ".sl-panel", legacy); await settle();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled(); expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled(); expect(names()).toEqual([]);
  await active.finish();
});
it.each(["other-window","other-hub","other-account","finished","cancelled"])("identity not ready refuses %s matching markers without an active local request", async mode => {
  currentIdentity = null; view = await mountPrompt({ expanded:true });
  const active = mode === "finished" || mode === "cancelled" ? await localDrag() : null;
  if (mode === "finished") await active!.finish();
  if (mode === "cancelled") active!.controller.abort();
  const hub = mode === "other-hub" ? "otherhub" : "fixturehub";
  drop(marker([gen], { hub_id:hub, account_id:mode === "other-account" ? "other@example.test" : "" }),
    [new File(["original"], "hub.png", { type:"image/png" })], ".sl-panel", { [DRAG_TYPES.hubOrigin]:hub, [DRAG_TYPES.generation]:"g2" });
  await settle();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled(); expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled(); expect(names()).toEqual([]);
  expect(view.container.textContent).toContain("아직 확인");
  if (mode === "cancelled") await active!.finish();
});
it.each(["hub", "account"])("known identity still rejects a matching origin from foreign %s during a local request", async scope => {
  view = await mountPrompt({ expanded:true });
  const active = await localDrag();
  const hub = scope === "hub" ? "otherhub" : "fixturehub";
  drop(marker([gen], { hub_id:hub, account_id:scope === "account" ? "other@example.test" : "" }), [new File(["original"], "hub.png", { type:"image/png" })], ".sl-panel",
    { [DRAG_TYPES.hubOrigin]:hub, [DRAG_TYPES.generation]:"g2" }); await settle();
  expect(boundary.api.getGeneration).not.toHaveBeenCalled(); expect((boundary.api as any).uploadReferenceFiles).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain(scope === "hub" ? "다른 Hub" : "다른 계정");
  await active.finish();
});
