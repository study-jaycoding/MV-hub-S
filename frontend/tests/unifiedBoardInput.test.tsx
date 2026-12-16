// @vitest-environment jsdom
import { act, useRef, useSyncExternalStore, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUnifiedBoard, type UnifiedHit, type UnifiedBox } from "../src/lib/useUnifiedBoard";

let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[];
let api: ReturnType<typeof useUnifiedBoard>;
let control = "button", part: UnifiedHit["part"] = "card", popup = false;
const model = {}, boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 }];
const calls = { hit: vi.fn(), capture: vi.fn(), down: vi.fn(), click: vi.fn(), menu: vi.fn(), dblclick: vi.fn(), geometry: vi.fn(), cancel: vi.fn(), pointer: vi.fn(), body: vi.fn() };
function Board({ sceneId = "s", geometry = boxes, gpuBody = false, movingIds = ["a"], pinned = new Set<string>() }: { sceneId?: string; geometry?: UnifiedBox[]; gpuBody?: boolean; movingIds?: string[]; pinned?: Set<string> }) {
  const boardRef = useRef<HTMLDivElement>(null);
  api = useUnifiedBoard({ enabled: true, sceneId, model, boxes: geometry, pinned, boardRef,
    hit: () => { calls.hit(); return { id: "a", part }; }, blocked: () => false, popupOpen: () => popup, startGeometry: calls.geometry, cancelGesture: calls.cancel,
    gpuBody: gpuBody ? () => movingIds : undefined,
    startBody: (id, event) => { calls.capture(); calls.body(id, event); } });
  const liveIds = useSyncExternalStore(api.store.subscribe, api.store.getSnapshot);
  useLayoutEffect(api.committed, [liveIds]);
  return <div className="board" ref={boardRef} onPointerDownCapture={api.pointerDown} onPointerUpCapture={api.pointerUp}
    onMouseDownCapture={e => { if (!api.mouseDown(e)) calls.capture(); }}
    onClickCapture={api.click} onDoubleClickCapture={api.click} onContextMenuCapture={api.contextMenu}>
    {[...liveIds].map(id => <div className="scene-card" data-id={id} key={id} onContextMenu={calls.menu}>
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
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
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

it.each([false, true])("차가운 우클릭은 선택·끌기 없이 메뉴 한 번(미리 pointerdown=%s)", pointer => {
  if (pointer) fire(board(), "pointerdown", { button: 2, buttons: 2 });
  fire(board(), "contextmenu", { button: 2, buttons: 0 });
  expect(calls.menu).toHaveBeenCalledTimes(1);
  expect(calls.down).not.toHaveBeenCalled(); expect(calls.geometry).not.toHaveBeenCalled(); expect(calls.body).not.toHaveBeenCalled();
});

it("GPU 선 누름은 카드 DOM을 붙이지 않고 공통 조작을 한 번 시작한다", () => {
  part = "edge";
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(api.ids.size).toBe(0); expect(calls.geometry).toHaveBeenCalledTimes(1);
  expect(calls.geometry.mock.calls[0][0]).toEqual({ id: "a", part: "edge" });
  fire(board(), "mousedown"); expect(calls.geometry).toHaveBeenCalledTimes(1);
});

it("같은 누름이 다시 처리되면 검출하고 명령을 막는다", () => {
  fire(board(), "pointerdown"); fire(target(), "mousedown"); fire(target(), "mousedown");
  expect(calls.down).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(1);
});

const pileBoxes = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i ? `front${i}` : "a", x: 0, y: 0, w: 100, h: 100, z: i }));
it.each(["Escape", "blur", "pointercancel"])("DOM 길 %s는 기존 키·끌기 세션보다 먼저 버리지 않는다", ending => {
  fire(board(), "pointerdown"); fire(target(), "mousedown");
  const next = vi.fn(() => calls.cancel.mock.calls.length);
  const type = ending === "Escape" ? "keydown" : ending;
  window.addEventListener(type, next);
  try {
    act(() => window.dispatchEvent(ending === "Escape" ? new KeyboardEvent("keydown", { key: ending }) : new Event(type)));
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.results[0].value).toBe(0);
    expect(calls.cancel).not.toHaveBeenCalled();
  } finally { window.removeEventListener(type, next); }
});

it.each(["body", "group"])("GPU %s 끌기 중 휠은 DOM 승격·취소 없이 기존 줌 경로에 남긴다", route => {
  const geometry = pileBoxes(10);
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  if (route === "body") { fire(board(), "pointerdown"); fire(board(), "mousedown"); }
  else act(() => expect(api.beginGroup(["a"])).toBe(true));
  const zoom = vi.fn(); window.addEventListener("wheel", zoom);
  try {
    act(() => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 30, clientY: 30, deltaY: 120, ctrlKey: true })));
    expect(zoom).toHaveBeenCalledTimes(1);
    expect(api.isGpuBody()).toBe(true); expect(api.ids.size).toBe(0);
    expect(calls.cancel).not.toHaveBeenCalled();
  } finally { window.removeEventListener("wheel", zoom); }
});

it.each(["body", "group"].flatMap(route => [-1, 20].map(z => [route, z] as const)))("GPU %s 중 먼 유지 카드는 허용하고 현재 겹침에 들어오면 취소한다(z=%i)", (route, z) => {
  let geometry = [...pileBoxes(10), { id: "far", x: 600, y: 0, w: 100, h: 100, z }];
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  if (route === "body") { fire(board(), "pointerdown"); fire(board(), "mousedown"); }
  else act(() => expect(api.beginGroup(["a"])).toBe(true));
  act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(["far"])} />));
  expect(api.isGpuBody()).toBe(true); expect(calls.cancel).not.toHaveBeenCalled();
  expect(api.ids).toEqual(new Set(["far"]));
  geometry = geometry.map(box => box.id === "far" ? { ...box, x: 0 } : box);
  act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(["far"])} />));
  expect(api.isGpuBody()).toBe(false); expect(calls.cancel).toHaveBeenCalledTimes(1);
  expect(api.ids.has("far")).toBe(true);
});

it.each(["body", "group"])("GPU %s의 Windows 내보내기 취소 뒤 blur·휠·다음 누름에 옛 경로가 남지 않는다", route => {
  const geometry = [...pileBoxes(10), { id: "far", x: 600, y: 0, w: 100, h: 100, z: 20 }];
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  if (route === "body") { fire(board(), "pointerdown"); fire(board(), "mousedown"); }
  else act(() => expect(api.beginGroup(["a"])).toBe(true));
  act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(["far"])} />));
  act(() => { calls.cancel(); api.cancel(); }); frame();
  expect(api.isGpuBody()).toBe(false); expect(api.ids).toEqual(new Set(["far"]));
  fire(window, "blur");
  act(() => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, clientX: 30, clientY: 30, deltaY: 120, ctrlKey: true })));
  expect(calls.cancel).toHaveBeenCalledTimes(1); expect(api.isGpuBody()).toBe(false);
  act(() => { root.render(<Board geometry={geometry} gpuBody />); api.hover(null); }); frame();
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(api.isGpuBody()).toBe(true); expect(calls.body).toHaveBeenCalledTimes(route === "body" ? 2 : 1);
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
});

it("빠른 새 GPU 몸통 누름 앞의 끝맺음이 새 이동 대상의 유지 이유 판정을 지우지 않는다", () => {
  const geometry = pileBoxes(10);
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown");
  act(() => api.endGroup()); // SceneBoard의 공통 endMoveGesture는 앞 카드 끌기 끝에도 호출된다.
  fire(board(), "mousedown");
  act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(["front9"])} />));
  expect(calls.cancel).toHaveBeenCalledTimes(1); expect(api.isGpuBody()).toBe(false);
});

it.each([false, true])("pinned가 처음부터 있으면 DOM, 끄는 중 생기면 이동 취소 후 DOM(늦음=%s)", late => {
  const geometry = pileBoxes(10);
  act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(late ? [] : ["front9"])} />));
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(api.isGpuBody()).toBe(late); expect(calls.body).toHaveBeenCalledTimes(late ? 1 : 0);
  if (late) {
    act(() => root.render(<Board geometry={geometry} gpuBody pinned={new Set(["front9"])} />));
    expect(calls.cancel).toHaveBeenCalledTimes(1); expect(api.isGpuBody()).toBe(false);
    fire(board(), "mousedown"); expect(calls.body).toHaveBeenCalledTimes(1);
  }
  expect(api.ids.has("front9")).toBe(true);
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
});

it("그룹은 hover만 내려서 GPU로 옮기며 pinned·미준비면 처음부터 DOM", () => {
  act(() => root.render(<Board geometry={pileBoxes(10)} />));
  act(() => api.onAtlasFrame("s", model, () => true));
  act(() => api.hover("front9")); frame(); expect(api.ids.size).toBe(1);
  act(() => expect(api.beginGroup(["a"])).toBe(true)); expect(api.ids.size).toBe(0);
  act(() => api.endGroup());
  act(() => root.render(<Board geometry={pileBoxes(10)} pinned={new Set(["front9"])} />));
  expect(api.beginGroup(["a"])).toBe(false);
  act(() => root.render(<Board geometry={pileBoxes(10)} />));
  act(() => api.onAtlasFrame("s", model, () => false));
  expect(api.beginGroup(["a"])).toBe(false);
});

it("범위 미리보기에서 pinned 뒤 카드가 선택되어 앞으로 오면 같은 DOM 순서로 올린다", () => {
  act(() => root.render(<Board geometry={pileBoxes(10)} pinned={new Set(["front9"])} />));
  act(() => api.onAtlasFrame("s", model, () => true));
  expect(api.ids).toEqual(new Set(["front9"]));
  act(() => api.preview([...pileBoxes(10).slice(1).map(box => box.id), "a"]));
  expect(api.ids).toEqual(new Set(["front9", "a"]));
  act(() => api.preview(null));
  expect(api.ids).toEqual(new Set(["front9"]));
});

it("카드 다음 즉시 그룹 누름은 앞 기록을 재사용하지 않고 pointercancel은 그룹 이동을 버린다", () => {
  act(() => root.render(<Board geometry={pileBoxes(10)} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown"); fire(board(), "mousedown"); fire(board(), "mouseup");
  const group = document.createElement("div"); group.className = "scene-group-grab"; board().append(group);
  fire(group, "pointerdown"); fire(group, "mousedown");
  expect(calls.body).toHaveBeenCalledTimes(1); expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
  act(() => expect(api.beginGroup(["a"])).toBe(true));
  fire(window, "pointercancel"); expect(calls.cancel).toHaveBeenCalledTimes(1); expect(api.isGpuBody()).toBe(false);
  group.remove();
});
it.each([1, 2, 8, 9])("U17/U21 이동 대상 %i장: 새 승격 또는 이미 붙은 한 장은 GPU", count => {
  const geometry = pileBoxes(count).map((box, i) => ({ ...box, x: i * 300 }));
  act(() => root.render(<Board geometry={geometry} gpuBody movingIds={geometry.map(box => box.id)} />));
  act(() => { api.onAtlasFrame("s", model, () => true); api.hover("a"); }); frame();
  expect(api.ids.size).toBe(1);
  const card = host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!;
  fire(card, "pointerdown");
  fire(count > 1 ? board() : card, "mousedown");
  expect(api.ids.size).toBe(count === 1 ? 1 : 0); // U21b keeps the hovered card until the first preview.
  expect(calls.body).toHaveBeenCalledTimes(1);
});

it("U17 두 장 모두 이미 산 카드이면 기존 DOM 경로다", () => {
  const geometry = pileBoxes(2);
  act(() => root.render(<Board geometry={geometry} gpuBody movingIds={geometry.map(box => box.id)} />));
  act(() => { api.onAtlasFrame("s", model, () => true); api.hover("a"); }); frame();
  expect(api.ids.size).toBe(2);
  const card = host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!;
  fire(card, "pointerdown"); fire(card, "mousedown");
  expect(api.isGpuBody()).toBe(false); expect(api.ids.size).toBe(2);
  expect(calls.body).not.toHaveBeenCalled();
});

it.each(["unready", "focus", "composition", "scroll", "popup", "pinned"])("U17 작은 선택도 %s 보호가 있으면 DOM을 유지한다", reason => {
  const geometry = pileBoxes(2).map((box, i) => ({ ...box, x: i * 300 }));
  act(() => root.render(<Board geometry={geometry} gpuBody movingIds={geometry.map(box => box.id)}
    pinned={new Set(reason === "pinned" ? ["a"] : [])} />));
  act(() => { api.onAtlasFrame("s", model, id => reason !== "unready" || id === "a"); api.hover("a"); }); frame();
  const card = host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!;
  if (reason === "focus") act(() => target().focus());
  if (reason === "composition") act(() => target().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  if (reason === "scroll") act(() => { card.scrollTop = 10; card.dispatchEvent(new Event("scroll")); });
  if (reason === "popup") popup = true;
  fire(card, "pointerdown"); fire(card, "mousedown");
  expect(api.isGpuBody()).toBe(false); expect(api.ids.has("a")).toBe(true);
  expect(calls.body).not.toHaveBeenCalled();
});

it.each([8, 9, 41])("몸통 후보 K 경계 %i: 준비된 큰 연쇄는 누름·지나감·놓기에도 DOM 0", count => {
  act(() => { root.render(<Board geometry={pileBoxes(count)} gpuBody />); });
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(api.ids.size).toBe(0); expect(calls.body).toHaveBeenCalledTimes(1); expect(calls.capture).toHaveBeenCalledTimes(1);
  act(() => api.hover("front1")); frame(); expect(api.ids.size).toBe(0);
  fire(board(), "pointerup"); fire(board(), "mouseup"); fire(board(), "click");
  expect(api.ids.size).toBe(0); expect(calls.click).not.toHaveBeenCalled();
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 1, geometry: 1, forwarded: 0, duplicates: 0 });
  expect(calls.pointer).toHaveBeenCalledTimes(1);
});

it("GPU 몸통 더블클릭만 DOM을 올려 기존 동작 한 번, 빠른 다음 누름도 새 기록 한 개", () => {
  act(() => root.render(<Board geometry={pileBoxes(41)} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown"); fire(board(), "mousedown"); fire(board(), "mouseup"); fire(board(), "click");
  fire(board(), "pointerdown"); fire(board(), "mousedown"); fire(board(), "mouseup"); fire(board(), "click");
  expect(calls.body).toHaveBeenCalledTimes(2); expect(api.ids.size).toBe(0);
  fire(board(), "dblclick", { detail: 2 });
  expect(calls.dblclick).toHaveBeenCalledTimes(1); expect(calls.click).not.toHaveBeenCalled();
  expect(api.ids.size).toBe(41); expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
});

it("GPU 그림 미준비·입력 초점·팝업이 있으면 큰 몸통도 기존 DOM 경로를 유지한다", () => {
  const geometry = pileBoxes(41);
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(api.ids.size).toBe(41); expect(calls.body).not.toHaveBeenCalled();
  fire(board(), "mouseup"); act(() => vi.runOnlyPendingTimers());
  act(() => { api.onAtlasFrame("s", model, () => true); target().focus(); }); frame();
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(calls.body).not.toHaveBeenCalled();
  fire(board(), "mouseup"); act(() => vi.runOnlyPendingTimers());
  popup = true; act(() => (document.activeElement as HTMLElement).blur());
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(calls.body).not.toHaveBeenCalled(); expect(api.ids.size).toBe(41);
});

it.each(["blur", "pointercancel", "Escape", "scene", "missed-up"])("GPU 몸통 %s 정리 — blur는 기존 확정 경로를 막지 않는다", kind => {
  const geometry = pileBoxes(41);
  act(() => root.render(<Board geometry={geometry} gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  if (kind === "scene") act(() => root.render(<Board sceneId="next" geometry={geometry} gpuBody />));
  else if (kind === "Escape") act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  else if (kind === "missed-up") fire(window, "mousemove", { buttons: 0 });
  else fire(window, kind);
  frame();
  expect(api.isGpuBody()).toBe(false); expect(api.ids.size).toBe(0);
  expect(calls.cancel).toHaveBeenCalledTimes(kind === "pointercancel" || kind === "Escape" ? 1 : 0);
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

it("DOM 카드 휠에는 좌표 검색이 필요 없다", () => {
  act(() => api.hover("a")); frame();
  for (let i = 0; i < 20; i++) act(() => { target().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 })); });
  expect(calls.hit).not.toHaveBeenCalled();
});
it("맨 위로 휠을 돌려도 이어지는 GPU 몸체 이동을 막지 않는다", () => {
  act(() => root.render(<Board gpuBody />));
  act(() => api.onAtlasFrame("s", model, () => true));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => {
    const el = target();
    el.style.overflowY = "auto";
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 300 });
    el.scrollBy = vi.fn();
    return el;
  } });
  act(() => { board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1 })); });
  act(() => api.hover(null)); frame();
  fire(board(), "pointerdown"); fire(board(), "mousedown");
  expect(calls.body).toHaveBeenCalledTimes(1);
});
