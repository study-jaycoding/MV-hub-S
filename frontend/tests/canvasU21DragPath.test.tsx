// @vitest-environment jsdom
import { act, useRef, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUnifiedBoard } from "../src/lib/useUnifiedBoard";

// DOM event dispatch checks the handoff contract; native compatibility mouse/click
// generation after unmount still needs the separately planned Chromium measurement.
let host: HTMLDivElement, root: Root, api: ReturnType<typeof useUnifiedBoard>;
let frames: FrameRequestCallback[], model: object, sceneId: string;
let eligible: boolean, blocked: boolean, popup: boolean, enabled: boolean;
let pinned: Set<string>, targets: string[];
const boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 }];
const started = vi.fn(), native = vi.fn(), clicked = vi.fn(), doubled = vi.fn();
function Board() {
  const boardRef = useRef<HTMLDivElement>(null);
  api = useUnifiedBoard({ enabled, sceneId, model, boxes, pinned, boardRef,
    hit: () => ({ id: "a", part: "card" }), blocked: () => blocked, popupOpen: () => popup,
    startGeometry: vi.fn(), cancelGesture: vi.fn(),
    gpuBody: (_hit, event) => eligible && !(event.target as Element).closest("button,input") ? targets : null,
    startBody: (id, event) => {
      started(id, (event.target as Element).isConnected, boardRef.current!.contains(event.target as Node), event.ctrlKey, event.shiftKey);
      boardRef.current!.focus();
    },
  });
  const live = useSyncExternalStore(api.store.subscribe, api.store.getSnapshot);
  return <div ref={boardRef} className="board" tabIndex={-1} onPointerDownCapture={api.pointerDown}
    onMouseDownCapture={api.mouseDown} onClickCapture={api.click} onDoubleClickCapture={api.click}>
    {[...live].map(id => <div key={id} className="scene-card" data-id={id}>
      <div className="body" onMouseDown={native} onClick={clicked} onDoubleClick={doubled}>가나다</div>
      <input /><button onMouseDown={native}>copy</button>
    </div>)}
  </div>;
}
const board = () => host.querySelector<HTMLElement>(".board")!;
const body = () => host.querySelector<HTMLElement>(".body")!;
const render = () => act(() => root.render(<Board />));
const frame = () => act(() => { frames.splice(0).forEach(fn => fn(0)); });
function fire(target: EventTarget, type: string, opts: MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1, detail: 1, ...opts });
  if (type.startsWith("pointer")) Object.defineProperty(event, "pointerId", { value: 17 });
  act(() => { target.dispatchEvent(event); });
  return event;
}
function hover() {
  act(() => { api.onAtlasFrame(sceneId, model, () => true); api.hover("a"); }); frame();
  expect(body()).not.toBeNull();
  return body();
}
beforeEach(() => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = []; model = {}; sceneId = "s"; eligible = enabled = true; blocked = popup = false; pinned = new Set(); targets = ["a"];
  for (const mock of [started, native, clicked, doubled]) mock.mockClear();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => body() ?? board() });
  render();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([{}, { ctrlKey: true }, { shiftKey: true }])("U21: 호버 자식은 mousedown 인수·startBody까지 붙고 한 번만 시작한다 %j", modifiers => {
  const target = hover();
  fire(target, "pointerdown", modifiers); render(); frame();
  expect(target.isConnected).toBe(true); expect(api.isGpuBody()).toBe(false); expect(started).not.toHaveBeenCalled();
  const down = fire(target, "mousedown", modifiers);
  expect(started.mock.calls).toEqual([["a", true, true, !!modifiers.ctrlKey, !!modifiers.shiftKey]]);
  expect(down.defaultPrevented).toBe(true); expect(native).not.toHaveBeenCalled();
  expect(target.isConnected).toBe(true); expect(document.activeElement).toBe(board());
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 1, geometry: 1, native: 0, forwarded: 0, duplicates: 0 });
  fire(board(), "click"); expect(clicked).not.toHaveBeenCalled();
  fire(target, "dblclick", { detail: 2 }); expect(doubled).toHaveBeenCalledTimes(1);
});

it.each(["focus", "composition", "scroll", "popup", "dialog", "pinned", "model", "unready", "locked", "deleted", "multiple", "blocked"])(
  "U21: 예약 뒤 %s 변경이면 DOM 경로를 보존한다", reason => {
    const target = hover(); fire(target, "pointerdown");
    if (reason === "focus") act(() => host.querySelector<HTMLInputElement>("input")!.focus());
    if (reason === "composition") fire(target, "compositionstart");
    if (reason === "scroll") { target.scrollTop = 1; fire(target, "scroll"); }
    if (reason === "popup") popup = true;
    if (reason === "dialog") { const dialog = document.createElement("div"); dialog.setAttribute("role", "dialog"); target.append(dialog); }
    if (reason === "pinned") pinned = new Set(["a"]);
    if (reason === "model") model = {};
    if (reason === "unready") act(() => api.onAtlasFrame(sceneId, model, () => false));
    if (reason === "locked" || reason === "deleted") eligible = false;
    if (reason === "multiple") targets = ["a", "b"];
    if (reason === "blocked") blocked = true;
    render(); fire(target, "mousedown");
    expect(started).not.toHaveBeenCalled(); expect(native).toHaveBeenCalledTimes(1); expect(target.isConnected).toBe(true);
    expect(api.isGpuBody()).toBe(false);
  });

it.each(["scene", "off", "cancel"])("U21: 예약 뒤 %s는 다음 누름으로 GPU 예약을 넘기지 않는다", reason => {
  const target = hover(); fire(target, "pointerdown");
  if (reason === "scene") sceneId = "next";
  if (reason === "off") enabled = false;
  if (reason === "cancel") fire(window, "pointercancel");
  render(); fire(board(), "mousedown");
  expect(started).not.toHaveBeenCalled(); expect(api.isGpuBody()).toBe(false);
});

it("U21: 본문 밖 단추는 호버 후에도 원래 mousedown을 받는다", () => {
  hover(); const button = host.querySelector("button")!;
  fire(button, "pointerdown"); fire(button, "mousedown");
  expect(native).toHaveBeenCalledTimes(1); expect(started).not.toHaveBeenCalled(); expect(button.isConnected).toBe(true);
});

it("U21b: a click leaves the hovered DOM attached after the press expires", () => {
  const target = hover();
  fire(target, "pointerdown"); fire(target, "mousedown"); fire(window, "mouseup", { buttons: 0 });
  fire(target, "click"); act(() => vi.runOnlyPendingTimers()); frame();
  expect(target.isConnected).toBe(true); expect(api.ids.has("a")).toBe(true);
  expect(started).toHaveBeenCalledTimes(1); expect(native).not.toHaveBeenCalled();
});

it("U21c: a retained DOM candidate runs the protection scan only when claimed", () => {
  const target = hover(), scan = vi.spyOn(board(), "querySelector");
  const scans = () => scan.mock.calls.filter(([selector]) => selector.includes("scene-tagpop")).length;
  fire(target, "pointerdown");
  expect(scans()).toBe(0); expect(target.isConnected).toBe(true);
  fire(target, "mousedown"); frame();
  expect(scans()).toBe(1); expect(started).toHaveBeenCalledTimes(1);
});
