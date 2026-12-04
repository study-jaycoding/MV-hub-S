// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { isResultNativeDragActive } from "../src/lib/useSceneCardMove";
import { prepareNativeGenerationDrag } from "../src/components/assets/exportDrag";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { loadSceneHistory } from "../src/lib/sceneUndoStore";

const fixture = vi.hoisted(() => ({ data: {} as any, supported: true, capable: true, flash: vi.fn() }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/lib/flash", () => ({ flashMsg: fixture.flash }));
vi.mock("../src/components/assets/exportDrag", async original => ({
  ...await original<typeof import("../src/components/assets/exportDrag")>(),
  nativeDragBrowserSupported: () => fixture.supported,
}));

const noop = () => {};
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
let root: Root, host: HTMLDivElement, frames: (() => void)[], patches: any[], sequence = 0, sceneId: string;
let finish: ReturnType<typeof deferred<{ dropped: boolean; reason?: string }>>;
const gen = (id: string, genId: string, kind = "generation") => ({ id, kind, genId, genIds: [genId, "old"], x: 110, y: 110, status: "done" });
beforeEach(() => {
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
  vi.spyOn(api, "nativeGenerationDrag").mockImplementation(async (ids, prepare) => prepare
    ? { ready: true, files: ids.length, generation_ids: ids, items: ids.map(generation_id => ({ generation_id, files: 1, state: "ready" })) }
    : finish.promise);
  const data = Object.fromEntries(["g", "h", "old"].map(id => [id, { id, status: "completed", assets: [{ id: id + "-a", type: "image", file_path: "/media/a.png" }] }]));
  fixture.data = { genData: data, genDataRef: { current: data }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {} };
  localStorage.clear(); sessionStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { finish.resolve({ dropped: false }); await Promise.resolve(); });
  act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const card = (id = "c") => host.querySelector<HTMLElement>(`.scene-card[data-id="${id}"]`)!;
const at = () => [card().style.left, card().style.top];
async function show(cards: object[] = [gen("c", "g")], groups: object[] = []) {
  await act(async () => { root.render(<SceneBoard scene={{ id: sceneId, name: "S", created_at: 0, cards, groups, edges: [] } as never}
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

it.each([false, true])("판 밖 전환은 좌표·선택을 복구하고 undo 없이 끝낸다 (mouseup 밀린 걸음=%s)", async pending => {
  await show(); const before = at(); await grab(); await move(140);
  expect(api.nativeGenerationDrag).toHaveBeenCalledTimes(1);
  expect(host.querySelector(".scene-result-drag-hint")).not.toBeNull();
  await move(913, !pending); if (pending) await up();
  expect(executions()).toHaveLength(1); expect(executions()[0][0]).toEqual(["g"]);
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
  expect(executions()[0][0]).toEqual(["g", "h"]);
  expect(host.querySelector(".scene-canvas")?.getAttribute("data-layer-move")).toBeNull();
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

it.each(["pending", "failed", "busy", "expired"])("%s일 때 한 번만 요청하고 카드는 원위치", async mode => {
  if (mode === "pending") vi.mocked(api.nativeGenerationDrag).mockImplementation(() => new Promise(() => {}));
  if (mode === "failed") vi.mocked(api.nativeGenerationDrag).mockRejectedValue(new Error("prepare failed"));
  if (mode === "busy") vi.mocked(api.nativeGenerationDrag).mockImplementation(async (ids, prepare) => {
    if (!prepare) throw new Error("409 busy"); return { ready: true };
  });
  if (mode === "expired") finish.resolve({ dropped: false, reason: "expired" });
  await show(); const before = at(); await grab(); await move(140); await move(940); await move(950); await up();
  expect(at()).toEqual(before); expect(executions().length).toBeLessThanOrEqual(1); expect(fixture.flash).toHaveBeenCalled();
});

it("101개는 준비·실행을 보내지 않고 알린다", async () => {
  const drag = prepareNativeGenerationDrag(Array.from({ length: 101 }, (_, i) => String(i)));
  await drag.start(); expect(api.nativeGenerationDrag).not.toHaveBeenCalled(); expect(fixture.flash).toHaveBeenCalled();
});

it("씬을 떠나면 준비·실행 요청을 취소한다", async () => {
  await show(); await grab(); await move(140); const signal = vi.mocked(api.nativeGenerationDrag).mock.calls[0][3];
  sceneId += "-other"; await show(); expect(signal.aborted).toBe(true);
});
