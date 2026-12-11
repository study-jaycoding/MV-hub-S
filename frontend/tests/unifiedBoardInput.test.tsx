// @vitest-environment jsdom
import { act, useRef, useSyncExternalStore, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUnifiedBoard, type UnifiedHit, type UnifiedBox } from "../src/lib/useUnifiedBoard";

let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[];
let api: ReturnType<typeof useUnifiedBoard>;
let control = "button", part: UnifiedHit["part"] = "card", popup = false;
const model = {}, boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 }];
const calls = { capture: vi.fn(), down: vi.fn(), click: vi.fn(), dblclick: vi.fn(), geometry: vi.fn(), cancel: vi.fn(), pointer: vi.fn() };
function Board({ sceneId = "s", geometry = boxes }: { sceneId?: string; geometry?: UnifiedBox[] }) {
  const boardRef = useRef<HTMLDivElement>(null);
  api = useUnifiedBoard({ enabled: true, sceneId, model, boxes: geometry, pinned: new Set(), boardRef,
    hit: () => ({ id: "a", part }), blocked: () => false, popupOpen: () => popup, startGeometry: calls.geometry, cancelGesture: calls.cancel });
  const liveIds = useSyncExternalStore(api.store.subscribe, api.store.getSnapshot);
  useLayoutEffect(api.committed, [liveIds]);
  return <div className="board" ref={boardRef} onPointerDownCapture={api.pointerDown} onPointerUpCapture={api.pointerUp}
    onMouseDownCapture={e => { if (!api.mouseDown(e)) calls.capture(); }}
    onClickCapture={api.click} onDoubleClickCapture={api.click}>
    {[...liveIds].map(id => <div className="scene-card" data-id={id} key={id}>
      {control === "button" ? <button onMouseDown={e => { calls.down(); e.stopPropagation(); }} onClick={calls.click} onDoubleClick={calls.dblclick}>Run</button>
        : <input defaultValue="한글 abc" onMouseDown={e => { calls.down(); e.stopPropagation(); }} onClick={calls.click} onDoubleClick={calls.dblclick} />}
    </div>)}
  </div>;
}
const board = () => host.querySelector<HTMLElement>(".board")!;
const target = () => host.querySelector<HTMLElement>(control)!;
const frame = () => act(() => { frames.splice(0).forEach(fn => fn(performance.now())); });
function fire(el: HTMLElement | Window, type: string, init: MouseEventInit = {}) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: type.endsWith("up") || type === "click" ? 0 : 1, detail: 1, ...init });
  if (type.startsWith("pointer")) Object.defineProperty(e, "pointerId", { value: 17 });
  act(() => { el.dispatchEvent(e); });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = []; control = "button"; part = "card"; popup = false;
  for (const mock of Object.values(calls)) mock.mockClear();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn(() => target() ?? board()) });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  window.addEventListener("pointerdown", calls.pointer, true);
  act(() => root.render(<Board />));
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); window.removeEventListener("pointerdown", calls.pointer, true);
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("차가운 첫 누름: DOM 준비 후 한 번만 전달, up/click/dblclick 순서의 단추 명령 한 번", () => {
  fire(board(), "pointerdown");
  expect(target()).not.toBeNull(); expect(calls.pointer).toHaveBeenCalledTimes(1);
  fire(board(), "mousedown");
  fire(target(), "mouseup"); fire(board(), "click"); fire(board(), "dblclick", { detail: 2 });
  expect(calls.capture).toHaveBeenCalledTimes(1); expect(calls.down).toHaveBeenCalledTimes(1);
  expect(calls.click).toHaveBeenCalledTimes(1); expect(calls.dblclick).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ forwarded: 1, native: 0, duplicates: 0 });
  fire(board(), "click"); expect(calls.click).toHaveBeenCalledTimes(1);
});

it("준비 뒤 브라우저가 실제 단추로 mousedown을 보내면 원래 경로만 돈다", () => {
  fire(board(), "pointerdown"); fire(target(), "mousedown"); fire(target(), "mouseup"); fire(target(), "click");
  expect(calls.capture).toHaveBeenCalledTimes(1); expect(calls.down).toHaveBeenCalledTimes(1); expect(calls.click).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ native: 1, forwarded: 0, duplicates: 0 });
});

it("같은 누름이 다시 처리되면 검출하고 명령을 막는다", () => {
  fire(board(), "pointerdown"); fire(target(), "mousedown"); fire(target(), "mousedown");
  expect(calls.down).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(1);
});

it("전달된 글칸 누름은 초점을 얻고, 이미 산 글칸의 캐럿을 다시 설정하지 않는다", () => {
  control = "input";
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  const input = target() as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  input.setSelectionRange(2, 2);
  fire(input, "mouseup"); fire(input, "click"); act(() => vi.runOnlyPendingTimers());
  fire(input, "pointerdown"); fire(input, "mousedown");
  expect(input.selectionStart).toBe(2); expect(input.selectionEnd).toBe(2);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ forwarded: 1, native: 1, duplicates: 0 });
});

it.each(["out", "resize"] as const)("%s 기하는 공통 시작 함수만 한 번 부르고 포인터 번호를 재전송하지 않는다", kind => {
  part = kind;
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(calls.geometry).toHaveBeenCalledTimes(1); expect(calls.down).not.toHaveBeenCalled(); expect(calls.pointer).toHaveBeenCalledTimes(1);
  expect(calls.geometry.mock.calls[0][0]).toEqual({ id: "a", part: kind });
  expect(window.__mvhubUnifiedProbe).toMatchObject({ geometry: 1, forwarded: 0, native: 0 });
});

it.each(["blur", "pointercancel", "Escape", "scene", "missed-up", "lostpointercapture"])("%s 뒤 옛 전달 경로·유지 이유를 정리한다", kind => {
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  act(() => { (document.activeElement as HTMLElement)?.blur(); api.hover(null); api.onAtlasFrame("s", model, () => true); });
  if (kind === "scene") act(() => root.render(<Board sceneId="new" />));
  else if (kind === "Escape") act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  else if (kind === "missed-up") fire(window, "mousemove", { buttons: 0 });
  else act(() => window.dispatchEvent(new Event(kind)));
  act(() => vi.runOnlyPendingTimers()); frame();
  expect(api.ids.size).toBe(0);
  fire(board(), "click"); expect(calls.click).not.toHaveBeenCalled();
});

it("카드에서 연 팝업은 누름이 끝나도 유지하고 닫힌 뒤 내린다", () => {
  fire(board(), "pointerdown"); fire(board(), "mousedown"); popup = true;
  fire(target(), "mouseup"); fire(board(), "click");
  act(() => { (document.activeElement as HTMLElement)?.blur(); api.hover(null); vi.runOnlyPendingTimers(); api.onAtlasFrame("s", model, () => true); });
  frame(); expect(api.ids.size).toBe(1);
  popup = false; act(() => api.onAtlasFrame("s", model, () => true)); expect(api.ids.size).toBe(0);
});

it("끌어 놓은 누름은 버튼 명령으로 다시 실행하지 않는다", () => {
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  fire(window, "mousemove", { clientX: 60, clientY: 60 });
  fire(target(), "mouseup"); fire(board(), "click"); expect(calls.click).not.toHaveBeenCalled();
});

it("첫 누름 뒤 같은 카드의 다른 곳에서 놓으면 원래 단추를 실행하지 않는다", () => {
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card') });
  fire(board(), "mouseup"); fire(board(), "click"); expect(calls.click).not.toHaveBeenCalled();
});


it("3차 큰 메모 위 40장: 지나감·머묾 붙이기 0, 첫 누름은 기존 전달로 명령 1회", () => {
  const pile = [{ id: "a", x: 0, y: 0, w: 1000, h: 1000, z: 0 },
    ...Array.from({ length: 40 }, (_, i) => ({ id: `front-${i}`, x: 100 + i % 8 * 100, y: 100 + Math.floor(i / 8) * 100, w: 80, h: 80, z: i + 1 }))];
  act(() => root.render(<Board geometry={pile} />));
  act(() => api.onAtlasFrame("s", model, () => true));
  act(() => api.hover("a")); frame();
  expect(host.querySelectorAll(".scene-card")).toHaveLength(0);
  act(() => vi.advanceTimersByTime(1000)); frame(); expect(api.ids.size).toBe(0);
  fire(board(), "pointerdown"); expect(api.ids.size).toBe(41);
  fire(board(), "mousedown"); fire(target(), "mouseup"); fire(board(), "click");
  expect(calls.pointer).toHaveBeenCalledTimes(1); expect(calls.capture).toHaveBeenCalledTimes(1);
  expect(calls.click).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ forwarded: 1, duplicates: 0 });
  act(() => target().blur()); fire(window, "blur"); frame(); expect(api.ids.size).toBe(0);
});
